// The native Session owns gesture admission and feedback. The shell binds the
// editable ordinal and transient version. Only its routed command can write.
export const nativeTextCommand = 'native-edit-text';

function sameSubject(a, b) {
  return a?.kind === 'ref' && b?.kind === 'ref' && a.imageId === b.imageId && a.objectId === b.objectId;
}

export function createNativeTextEditor({shell, compositor, commandRouter, epochFor, canAct}) {
  let feedback = null, blocked = null, running = false;
  function inspector(handle) {
    const view = compositor.viewForSurfaceHandle(handle);
    return view?.viewId === shell.inspectorViewId ? view.presentationDescriptor : null;
  }
  function isCurrent(target, descriptor) {
    return descriptor?.kind === 'inspector' && descriptor === inspector(target.handle)
      && sameSubject(descriptor.subject, target.subject) && sameSubject(shell.navigationState().current, target.subject)
      && descriptor.parameters.writable?.length === 1 && descriptor.parameters.writable[0] === target.slot
      && Boolean(epochFor(target.handle, descriptor));
  }
  function refreshed(descriptor) {
    if (blocked && canAct() && isCurrent(blocked, descriptor)) { blocked = null; feedback = null; }
  }
  async function activate(handle, intent, epoch) {
    if (blocked || running || !canAct() || intent?.kind !== 'edit-field' || !epoch) return;
    const descriptor = inspector(handle);
    if (descriptor?.kind !== 'inspector' || descriptor.parameters.writable?.length !== 1
        || !sameSubject(descriptor.subject, shell.navigationState().current) || epochFor(handle, descriptor) !== epoch) return;
    const target = {handle, subject:descriptor.subject, slot:descriptor.parameters.writable[0]};
    let result = null, readError = null, presented = descriptor;
    async function reconcile(acknowledgement, read) {
      result = acknowledgement + '-read-failed';
      try {
        if (!canAct() || !sameSubject(target.subject, shell.navigationState().current)) return;
        const refreshed = await read();
        if (canAct() && isCurrent(target, refreshed)) {
          result = acknowledgement;
          presented = refreshed;
        }
      } catch (error) { readError = error; }
    }
    running = true;
    feedback = null;
    try {
      await shell.handleEditField({surfaceHandle:handle, key:intent.key, text:intent.text, commandId:nativeTextCommand,
        commandRouter, onEdited(ack) {
          if (ack === null) return;
          if (ack?.objectId !== target.subject.objectId) { result = 'uncertain'; return; }
          return reconcile('confirmed', shell.inspectSelected);
        }, onEditError(error, {reread}) {
          if (error?.name === 'CommandConflictError') return reconcile('conflict', reread);
          result = error?.name === 'CommandAuthorizationError' ? 'denied' : 'uncertain';
        }});
      if (result === 'uncertain' || result?.endsWith('-read-failed')) blocked = target;
      if (result) feedback = {target, result, descriptor:presented};
      if (readError?.name === 'RendererResourceLostError') throw readError;
    } finally { running = false; }
  }
  function status() {
    if (blocked) {
      return sameSubject(blocked.subject, shell.navigationState().current) ? feedback.result : 'refresh-original';
    }
    if (feedback && (inspector(feedback.target.handle) !== feedback.descriptor
        || !sameSubject(feedback.target.subject, shell.navigationState().current))) feedback = null;
    return feedback?.result ?? 'available';
  }
  return Object.freeze({activate, refreshed, status, needsRefresh:() => Boolean(blocked)});
}
