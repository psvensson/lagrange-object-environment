// Native composition only: ordinary Environment owners perform every semantic
// read/navigation/presentation. The host supplies transport and renderer ports.
import {createImageReadConnection} from 'image-read-connection';
import {createRemoteImageClientAdapter} from 'image-client-adapter';
import {createCompositor} from 'compositor';
import {createEnvironmentShell} from 'environment-shell';
import {createObjectNavigator} from 'object-navigator';
import {createCommandRegistry} from 'command-registry';
import {createPresentationRegistry} from 'presentation-registry';
import {createSelectionModel} from 'selection-model';
import {createObjectInspectorProvider, createUnavailableRefProvider, createUnauthorizedRefProvider} from 'object-presentation-providers';
import {createProjectBrowser, createProjectSubject, createProjectPresentationProvider} from 'project-browser';
import {createThemeResolver} from 'theme-resolver';
import {RendererResourceLostError} from 'renderer-errors';
import {referencesOfValue} from 'portable-runtime';
import {createNativeReadRequest} from 'native/read-transport';

export function createNativeViewer({rendererAdapter, nativeStyle, imageId, projectId, memberKey}) {
  const connection = createImageReadConnection({request:createNativeReadRequest()});
  const adapter = createRemoteImageClientAdapter({connection});
  const themes = createThemeResolver({readObject: request => adapter.readObject(request)});
  const presentations = createPresentationRegistry();
  presentations.register(createProjectPresentationProvider());
  presentations.register(createObjectInspectorProvider());
  presentations.register(createUnavailableRefProvider());
  presentations.register(createUnauthorizedRefProvider());
  const navigator = createObjectNavigator({adapter, presentationRegistry:presentations,
    commandRegistry:createCommandRegistry(), referencesOfValue});
  const compositor = createCompositor({rendererAdapter});
  const shell = createEnvironmentShell({navigator, selectionModel:createSelectionModel(), compositor,
    writableSlots:adapter.writableSlots});
  const browser = createProjectBrowser({adapter, presentationRegistry:presentations, compositor});
  let handler = null;
  let activationError = null;
  let pendingMember = memberKey;
  let closed = false;
  let closure = null;
  const unsubscribe = shell.bindIntents({
    adapter:{onIntent(callback) { handler = callback; return () => { handler = null; }; }},
    inspectorNavigation:true,
    activationBindings:[{viewId:browser.viewId, resolveItem:browser.resolveItem}],
    onActivateError(error) { activationError = error; },
  });
  const handles = () => ({project:compositor.surfaceHandleForView(browser.viewId),
    inspector:compositor.surfaceHandleForView(shell.inspectorViewId)});
  const ready = () => ({kind:'ready', handles:handles(), navigation:shell.navigationState()});
  function readFailure(error) {
    if (error instanceof RendererResourceLostError) throw error;
    return {kind:'read-failed'};
  }
  async function performActivation(surfaceHandle, intent) {
    activationError = null;
    await handler?.(intent, surfaceHandle);
    if (activationError !== null) throw activationError;
  }
  async function activate(surfaceHandle, intent) {
    if (closed) throw new Error('Viewer closed.');
    try {
      await performActivation(surfaceHandle, intent);
      return ready();
    } catch (error) { return readFailure(error); }
  }
  async function traverse(move) {
    if (closed) throw new Error('Viewer closed.');
    try {
      await move();
      return ready();
    } catch (error) { return readFailure(error); }
  }
  function close() {
    if (closed) return closure;
    closed = true;
    connection.close();
    unsubscribe();
    const retired = nativeStyle.retire();
    // Invoke canonical destruction before any await: it owns view admission
    // and the already-admitted operation drain. No replacement lifecycle here.
    const destroyed = compositor.destroy();
    closure = Promise.allSettled([retired, destroyed]).then(results => {
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    });
    return closure;
  }
  async function refresh() {
    if (closed) throw new Error('Viewer closed.');
    let resolved;
    try {
      // The server selects the actual authority and read Block independently
      // for every request. This composition supplies neither and never follows.
      resolved = await themes.resolveCatalogDefault({imageId});
    } catch {
      await nativeStyle.setResolvedTokens(null);
      return {kind:'theme-failed'};
    }
    // Style errors are terminal and escape the recoverable data/read catches.
    await nativeStyle.setResolvedTokens(resolved.tokens);
    if (compositor.viewStatus(shell.inspectorViewId) === null) {
      await compositor.openView({viewId:shell.inspectorViewId,
        viewDescriptor:{kind:'canvas',width:480,height:600},
        presentationDescriptor:{kind:'inspector',subject:null,parameters:{fields:{},references:[]}}});
    }
    try {
      const opened = browser.activeSubject() === null
        ? await browser.open(createProjectSubject({imageId,projectId}), {
          viewDescriptor:{kind:'canvas',width:320,height:600},
        }) : await browser.refresh();
      // Only the explicit requested member is initially activated; retain that
      // request across a failed read, without copying the browser's view state.
      if (pendingMember !== undefined) {
        const ordinal = opened.presentationDescriptor.parameters.project.members
          .findIndex(({key}) => key === pendingMember);
        if (ordinal < 0) throw new Error('Requested Project member is unavailable.');
        await performActivation(handles().project, {kind:'activate-item',key:ordinal});
        pendingMember = undefined;
      } else {
        await shell.inspectSelected();
      }
      return ready();
    } catch (error) { return readFailure(error); }
  }
  // Assembly is synchronous. The worker retains this composition before the
  // first asynchronous read so a recoverable initial failure can be retried.
  return Object.freeze({handles, activate, refresh, close,
    goBack: () => traverse(shell.goBack), goForward: () => traverse(shell.goForward)});
}
