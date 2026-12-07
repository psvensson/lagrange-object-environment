// Native composition only: ordinary Environment owners perform every semantic
// read/navigation/presentation. The host supplies transport and renderer ports.
import {createImageReadConnection} from 'image-read-connection';
import {createRemoteImageClientAdapter} from 'image-client-adapter';
import {Session} from 'model';
import {createSessionThemeLifecycle, nativeThemeCanRecover} from 'session-theme-lifecycle';
import {createCompositor} from 'compositor';
import {createEnvironmentShell, selectedFollowCanRecover} from 'environment-shell';
import {createObjectNavigator} from 'object-navigator';
import {createNativeTextEditor, nativeTextCommand} from 'native/text-edit';
import {createCommandRouter} from 'command-router';
import {createCommandRegistry} from 'command-registry';
import {createPresentationRegistry} from 'presentation-registry';
import {createSelectionModel} from 'selection-model';
import {createObjectInspectorProvider, createTextSlotMutationCommand, createUnavailableRefProvider, createUnauthorizedRefProvider} from 'object-presentation-providers';
import {createProjectBrowser, createProjectSubject, createProjectPresentationProvider, projectFollowCanRecover} from 'project-browser';
import {createThemeResolver} from 'theme-resolver';
import {RendererResourceLostError} from 'renderer-errors';
import {referencesOfValue} from 'portable-runtime';
import {createNativeReadRequest} from 'native/read-transport';

export function createNativeViewer(options) {
  const {live = false, editText = false, imageId} = options;
  const connection = createImageReadConnection({request:createNativeReadRequest(), imageId, authenticatedSession:live, textSlotEditing:editText});
  const adapter = createRemoteImageClientAdapter({connection});
  const themes = createThemeResolver({readObject: request => adapter.readObject(request)});
  if (live) return createLiveViewer({...options, connection, adapter, themes});
  return createStaticViewer({...options, connection, adapter, themes});
}

function createPanes(adapter, compositor, editorOptions) {
  const commands = createCommandRegistry();
  const presentations = createPresentationRegistry();
  presentations.register(createProjectPresentationProvider());
  presentations.register(createObjectInspectorProvider());
  presentations.register(createUnavailableRefProvider());
  presentations.register(createUnauthorizedRefProvider());
  const navigator = createObjectNavigator({adapter, presentationRegistry:presentations,
    commandRegistry:commands, referencesOfValue});
  const shell = createEnvironmentShell({navigator, selectionModel:createSelectionModel(), compositor,
    writableSlots:adapter.writableSlots});
  const browser = createProjectBrowser({adapter, presentationRegistry:presentations, compositor});
  let handler = null;
  let activationError = null;
  const unsubscribe = shell.bindIntents({
    adapter:{onIntent(callback) { handler = callback; return () => { handler = null; }; }},
    inspectorNavigation:true,
    activationBindings:[{viewId:browser.viewId, resolveItem:browser.resolveItem}],
    onActivateError(error) { activationError = error; },
  });
  const handles = () => ({project:compositor.surfaceHandleForView(browser.viewId),
    inspector:compositor.surfaceHandleForView(shell.inspectorViewId)});
  let editor;
  if (editorOptions) {
    commands.register(createTextSlotMutationCommand({id:nativeTextCommand, title:'Edit text', mutation:adapter.textSlotMutation}));
    const commandRouter = createCommandRouter({compositor, commandRegistry:commands, dispatch:adapter.dispatch,
      authorityProvider:() => null});
    editor = createNativeTextEditor({shell, compositor, commandRouter, ...editorOptions});
  }
  const ready = () => ({...(editor ? {edit:editor.status()} : {}), kind:'ready', handles:handles(), navigation:shell.navigationState()});
  function readFailure(error) {
    if (error instanceof RendererResourceLostError) throw error;
    return {kind:'read-failed'};
  }
  async function performActivation(surfaceHandle, intent, isCurrent) {
    activationError = null;
    const result = await handler?.(intent, surfaceHandle, isCurrent);
    if (activationError !== null) throw activationError;
    return result;
  }
  async function openInspector() {
    if (compositor.viewStatus(shell.inspectorViewId) === null) {
      await compositor.openView({viewId:shell.inspectorViewId,
        viewDescriptor:{kind:'canvas',width:480,height:600},
        presentationDescriptor:{kind:'inspector',subject:null,parameters:{fields:{},references:[]}}});
    }
  }
  return {shell, browser, editor, handles, ready, readFailure, openInspector, performActivation, unsubscribe};
}

function createStaticViewer({rendererAdapter, nativeStyle, adapter, connection, themes, imageId, projectId, memberKey}) {
  const compositor = createCompositor({rendererAdapter});
  const {shell, browser, handles, ready, readFailure, openInspector, performActivation, unsubscribe} = createPanes(adapter, compositor);
  let pendingMember = memberKey, closed = false, closure = null;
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
    await openInspector();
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

// An authenticated Session owns one renderer and one connection. Each semantic
// owner supplies a separate retirement receipt for its lease on the shared feed.
function createLiveViewer({rendererAdapter, nativeStyle, imageId, projectId, memberKey,
  connection, adapter, themes, epochFor, publishStatus, hostClosing, isStyleRetirementRefusal, editText}) {
  const subject = createProjectSubject({imageId, projectId});
  const attempts = new Map();
  const foregroundDrains = new Set(), foregroundErrors = [];
  let lifecycle, panes, pendingMember = memberKey;
  let closed = false, closure, admitted = false, commandFailure = null, terminal = null, revision = 0;
  let current = {revision, result:{kind:'read-failed'}};
  const ending = () => closed || hostClosing();
  const options = {openObservation:adapter.openObservation, imageId};

  function publish(result) {
    if (!ending()) {
      current = {revision: ++revision, result};
      publishStatus(JSON.stringify(current));
    }
    return current;
  }
  function failTerminal(error) {
    if (!terminal) terminal = {error};
    return publish({kind:'terminal'});
  }
  function result() {
    if (terminal) return {kind:'terminal'};
    for (const [kind, attempt] of attempts) {
      if (attempt.failed) return {kind:display(kind)};
    }
    if (commandFailure) return {kind:commandFailure};
    return admitted ? panes.ready() : null;
  }
  function changed() {
    const value = result();
    if (value) publish(value);
  }
  connection.signal.addEventListener('abort', () => {
    if (!ending()) failTerminal(connection.signal.reason);
  }, {once:true});

  // Install watchers before awaiting ready. The owner classifies independent
  // cleanup errors after done. Matching thrown values cannot prove recovery.
  function watch(kind, start, recoverable) {
    const entry = {failed:false, handle:null, settled:null};
    const present = () => !ending() && attempts.get(kind) === entry;
    attempts.set(kind, entry);
    let handle;
    try {
      handle = entry.handle = start({
        ...options, signal:connection.signal,
        onUpdate(descriptor) {
          if (!present()) return;
          if (kind === 'selection') panes.editor?.observed(descriptor);
          changed();
        },
        onError() { if (present()) { entry.failed = true; changed(); } },
      });
    } catch (error) {
      failTerminal(error);
      throw error;
    }
    entry.settled = handle.done.then(() => {}, error => {
      if (recoverable(handle) && !(error instanceof RendererResourceLostError)) {
        entry.failed = true;
        if (present()) changed();
      } else {
        failTerminal(error);
        throw error;
      }
    });
    entry.settled.catch(() => {});
    return entry;
  }
  async function stop(entry) {
    if (!entry?.handle) return;
    entry.handle.stop();
    await entry.settled;
  }
  async function bootstrap() {
    if (lifecycle) return;
    const {principal} = await connection.openSession();
    if (ending()) return;
    lifecycle = createSessionThemeLifecycle({session:new Session({principal}), rendererAdapter, nativeStyle,
      hostClosing, isStyleRetirementRefusal, themeResolver:themes, onThemeError() {
        const theme = attempts.get('theme-failed');
        if (theme && !ending()) { theme.failed = true; changed(); }
      }});
    panes = createPanes(adapter, lifecycle.compositor, editText ? {epochFor,
      canAct:() => !ending() && admitted && result()?.kind === 'ready'} : null);
  }
  const themeKind = 'theme-failed';
  // Project and selected failures have separate attempt custody but one public
  // read-failed status, independent of how each underlying error is spelled.
  function display(kind) { return kind === themeKind ? kind : 'read-failed'; }
  async function waitReady(entry) {
    try { return await entry.handle.ready; }
    catch (error) {
      await entry.settled;
      throw error;
    }
  }
  // The Compositor's retirement token joins admitted renderer work. The
  // caller still owns its actual outcome, including a failure after GTK Close.
  function foreground(work) {
    const operation = Promise.resolve().then(() => ending() ? null : work()).catch(error => {
      if (error instanceof RendererResourceLostError && !lifecycle.compositor.refusedByDestruction(error)) {
        foregroundErrors.push(error);
        failTerminal(error);
      }
      throw error;
    });
    const drain = operation.then(() => {}, () => {});
    foregroundDrains.add(drain);
    drain.then(() => foregroundDrains.delete(drain));
    return operation;
  }
  async function activateCurrent(handle, intent, epoch) {
    if (!epoch || !admitted || result()?.kind !== 'ready') return null;
    if (intent?.kind === 'edit-field') return panes.editor?.activate(handle, intent, epoch);
    return panes.performActivation(handle, intent, descriptor =>
      !ending() && admitted && result()?.kind === 'ready' && epochFor(handle, descriptor) === epoch);
  }
  async function refresh() {
    if (ending() || terminal) return current;
    admitted = false;
    commandFailure = null;
    let stage = 'read-failed';
    try {
      await bootstrap();
      if (ending()) return current;
      stage = themeKind;
      await stop(attempts.get(themeKind));
      if (ending() || terminal) return current;
      const theme = watch(themeKind, () => lifecycle.start({selection:{kind:'catalog-default', imageId},
        openObservation:adapter.openObservation}), nativeThemeCanRecover);
      await waitReady(theme);
      if (ending() || terminal || theme.failed) return current;
      stage = 'read-failed';
      await foreground(panes.openInspector);
      if (ending() || terminal) return current;
      const project = attempts.get('project'), selection = attempts.get('selection');
      if (!project || project.failed) {
        await stop(project);
        if (ending() || terminal) return current;
        await waitReady(watch('project', live => panes.browser.open(subject,
          {viewDescriptor:{kind:'canvas',width:320,height:600}, live}), projectFollowCanRecover));
      // ProjectBrowser retains the result of its explicit refresh in this
      // generation's actual done receipt, even when close interrupts presentOn.
      } else await panes.browser.refresh();
      if (ending() || terminal) return current;
      let selectedRead;
      if (!selection || selection.failed) {
        await stop(selection);
        if (ending() || terminal) return current;
        await waitReady(watch('selection', live => panes.shell.followSelected(live), selectedFollowCanRecover));
        if (panes.editor?.needsRefresh()) selectedRead = await foreground(() => panes.shell.inspectSelected());
      } else selectedRead = await foreground(() => panes.shell.inspectSelected());
      if (ending() || terminal) return current;
      admitted = true;
      panes.editor?.refreshed(selectedRead);
      if (pendingMember !== undefined && result()?.kind === 'ready') {
        const handle = panes.handles().project;
        const descriptor = lifecycle.compositor.viewForSurfaceHandle(handle)?.presentationDescriptor;
        const epoch = descriptor && epochFor(handle, descriptor);
        const ordinal = descriptor?.parameters.project.members.findIndex(({key}) => key === pendingMember);
        if (!epoch || ordinal === undefined || ordinal < 0 ||
            !await foreground(() => activateCurrent(handle, {kind:'activate-item', key:ordinal}, epoch))) {
          throw new Error('Requested Project member was unavailable at activation');
        }
        pendingMember = undefined;
      }
    } catch (error) {
      if (ending()) return current;
      if (error instanceof RendererResourceLostError || terminal || connection.signal.aborted) return failTerminal(error);
      commandFailure = stage;
    }
    changed();
    return current;
  }
  async function navigate(move) {
    if (ending() || result()?.kind !== 'ready') return current;
    try {
      // A stale gesture or unavailable traversal does not establish a visit.
      if (await foreground(move)) panes.editor?.navigated();
    }
    catch (error) {
      if (ending()) return current;
      if (error instanceof RendererResourceLostError || connection.signal.aborted) return failTerminal(error);
      commandFailure = 'read-failed';
    }
    changed();
    return current;
  }
  function close() {
    if (closure) return closure;
    let resolve, reject;
    closure = new Promise((yes, no) => { resolve = yes; reject = no; });
    closure.catch(() => {});
    closed = true;
    panes?.unsubscribe();
    // C1 close already stops and joins the Theme attempt. Its native error
    // must not be counted again through the same attempt's done observer.
    const retirements = [stop(attempts.get('project')), stop(attempts.get('selection'))];
    const destroying = lifecycle ? lifecycle.close() : (async () => {
      try { await nativeStyle.retire(); } finally { await rendererAdapter.destroyAll(); }
    })();
    connection.close();
    Promise.allSettled([...retirements, destroying, ...foregroundDrains]).then(results => {
      const errors = [...foregroundErrors, ...results.filter(r => r.status === 'rejected').map(r => r.reason)];
      if (errors.length === 1) reject(errors[0]);
      else if (errors.length) reject(new AggregateError(errors, 'Live viewer teardown failed', {cause:errors[0]}));
      else resolve();
    });
    return closure;
  }
  return Object.freeze({refresh, close, activate:(handle, intent, epoch) => navigate(() => activateCurrent(handle, intent, epoch)),
    goBack:() => navigate(() => panes.shell.goBack()), goForward:() => navigate(() => panes.shell.goForward())});
}
