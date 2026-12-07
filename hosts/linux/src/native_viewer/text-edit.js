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
  function textFor(target, descriptor) {
    const field = descriptor?.parameters?.fields?.[target.slot];
    return field?.kind === 'text' && typeof field.value === 'string' ? field.value : undefined;
  }
  function matchesFeedback(descriptor) {
    return isCurrent(feedback.target, descriptor) && feedback.text !== undefined
      && textFor(feedback.target, descriptor) === feedback.text;
  }
  function observed(descriptor) {
    // The follow owner calls this on each admitted read, even when GTK
    // coalesces its status projections. A different disclosure ends continuity.
    if (!blocked && feedback && !matchesFeedback(descriptor)) feedback = null;
  }
  function navigated() {
    if (!blocked) feedback = null;
  }
  function refreshed(descriptor) {
    if (!blocked || (canAct() && isCurrent(blocked, descriptor))) { blocked = null; feedback = null; }
  }
  async function activate(handle, intent, epoch) {
    if (blocked || running || !canAct() || intent?.kind !== 'edit-field' || !epoch) return;
    const descriptor = inspector(handle);
    if (descriptor?.kind !== 'inspector' || descriptor.parameters.writable?.length !== 1
        || !sameSubject(descriptor.subject, shell.navigationState().current) || epochFor(handle, descriptor) !== epoch) return;
    const target = {handle, subject:descriptor.subject, slot:descriptor.parameters.writable[0]};
    let readError = null;
    function record(result, presented) {
      feedback = {target, result, text:textFor(target, presented)};
      if (result === 'uncertain' || result.endsWith('-read-failed')) blocked = target;
    }
    async function reconcile(acknowledgement, read) {
      try {
        if (canAct() && sameSubject(target.subject, shell.navigationState().current)) {
          const refreshed = await read();
          if (canAct() && isCurrent(target, refreshed)) {
            // Capture the actual command receipt before the shell releases its
            // edit barrier and delivers an independently admitted follow read.
            record(acknowledgement, refreshed);
            return;
          }
        }
      } catch (error) { readError = error; }
      record(acknowledgement + '-read-failed', descriptor);
    }
    running = true;
    feedback = null;
    try {
      await shell.handleEditField({surfaceHandle:handle, key:intent.key, text:intent.text, commandId:nativeTextCommand,
        commandRouter, onEdited(ack) {
          if (ack === null) return;
          if (ack?.objectId !== target.subject.objectId) { record('uncertain', descriptor); return; }
          return reconcile('confirmed', shell.inspectSelected);
        }, onEditError(error, {reread}) {
          if (error?.name === 'CommandConflictError') return reconcile('conflict', reread);
          record(error?.name === 'CommandAuthorizationError' ? 'denied' : 'uncertain', descriptor);
        }});
      if (readError?.name === 'RendererResourceLostError') throw readError;
    } finally { running = false; }
  }
  function status() {
    if (blocked) {
      return sameSubject(blocked.subject, shell.navigationState().current) ? feedback.result : 'refresh-original';
    }
    return feedback && matchesFeedback(inspector(feedback.target.handle)) ? feedback.result : 'available';
  }
  return Object.freeze({activate, navigated, observed, refreshed, status, needsRefresh:() => Boolean(blocked)});
}
