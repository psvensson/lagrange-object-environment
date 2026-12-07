// Exercise the production guest assembly with actual transport and GTK ports.
// Host controls only the point at which a concrete renderer receipt returns.
import {createNativeViewer} from 'native/viewer-session';
import {RendererResourceLostError} from 'renderer-errors';

function gate() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return {wait, release};
}

export async function runLiveRace(mode) {
  const started = gate(), release = gate(), replacement = gate();
  let hold = null, changing = false, currentProject, oldDescriptor, interrupted;
  const independent = new RendererResourceLostError('Compositor has been destroyed');
  const renderer = {
    ...actualRenderer,
    async createSurface(descriptor) {
      const handle = await actualRenderer.createSurface(descriptor);
      if (hold === 'create' || hold === 'compensate') {
        started.release();
        await release.wait;
        if (hold === 'create') throw independent;
      }
      return handle;
    },
    async destroySurface(handle) {
      await actualRenderer.destroySurface(handle);
      if (hold === 'compensate') throw independent;
    },
    async attachPresentation(handle, descriptor) {
      await actualRenderer.attachPresentation(handle, descriptor);
      if (descriptor.parameters?.project) {
        currentProject = {handle, descriptor};
        if (changing && descriptor !== oldDescriptor) replacement.release();
      }
      if (hold === 'attach' || (hold === 'present' && descriptor.kind === 'inspector') ||
          (hold === 'project' && descriptor.parameters?.project)) {
        started.release();
        await release.wait;
        if (mode.endsWith('error')) throw independent;
      }
    },
  };
  function epochFor(handle, descriptor) {
    const epoch = actualEpoch(handle, descriptor);
    if (mode === 'member' && !interrupted && epoch && descriptor === currentProject?.descriptor) {
      // The port can already be detaching the concrete realization while the
      // Compositor still reports its last acknowledged descriptor. Invalidate
      // precisely that receipt between --member capture and shell admission.
      interrupted = actualRenderer.detachPresentation(handle);
      retargetProject();
    }
    return epoch;
  }
  const viewer = createNativeViewer({live:true, imageId:'i', projectId:'p',
    ...(mode === 'member' || mode.startsWith('present') ? {memberKey:'root'} : {}),
    rendererAdapter:renderer, nativeStyle:actualStyle, isStyleRetirementRefusal:actualStyleClosed,
    hostClosing:() => false, epochFor, publishStatus() {}});
  if (mode === 'gesture') {
    const opened = await viewer.refresh();
    const event = JSON.parse(await takeGtkGesture(opened.result.handles.project));
    oldDescriptor = currentProject.descriptor;
    changing = true;
    retargetProject();
    await replacement.wait;
    // The Rust owner already validated the real emitted epoch before this
    // Project change reused key zero for a conflicting target.
    const stale = await viewer.activate(event.handle, event.intent, event.epoch);
    const fresh = JSON.parse(await takeGtkGesture(event.handle));
    const selected = await viewer.activate(fresh.handle, fresh.intent, fresh.epoch);
    await viewer.close();
    return [stale.result.navigation.current, selected.result.navigation.current?.objectId];
  }
  if (mode === 'member') {
    const missed = await viewer.refresh();
    await interrupted;
    const retried = await viewer.refresh();
    await viewer.close();
    return [missed.result.kind, retried.result.navigation.current?.objectId];
  }
  if (mode.startsWith('present') || mode.startsWith('project')) await viewer.refresh();
  hold = mode.split('-')[0];
  const operation = viewer.refresh();
  await started.wait;
  const closure = viewer.close();
  let retired = false;
  closure.then(() => { retired = true; }, () => { retired = true; });
  await Promise.resolve();
  const early = retired;
  release.release();
  await operation;
  let outcome;
  try { await closure; outcome = 'clean'; }
  catch (error) { outcome = error === independent ? 'actual' : error.message; }
  return [early, outcome];
}
