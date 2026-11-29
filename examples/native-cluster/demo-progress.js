// Human launch feedback only. Session/cohort callbacks retain all phase,
// readiness, deadline and process-custody authority.
import {performance} from 'node:perf_hooks';
import {finished} from 'node:stream';

const REMINDER_MS = 5_000;
const CANCELLATION = 'Cancellation requested; waiting for session cleanup';
const unavailable = () => new Error('Native demo progress output is no longer writable');
const seconds = (milliseconds) => (Math.max(0, milliseconds) / 1000).toFixed(1);

// The output contract is process.stdout or an ordinary Node22 Writable with
// normal close emission/auto-destruction. This is not a generic adapter for
// custom delayed _destroy implementations with emitClose/autoDestroy disabled.
// onFailure is a nonthrowing notification; main delegates it to its controller.
export function createDemoProgress({output = process.stdout, onFailure = () => {},
  now = () => performance.now()} = {}) {
  const started = now();
  let lastReport, cancellation = false;
  let admissionOpen = true, closeStarted = false, settled = false;
  let firstOutputError, failureNotified = false;
  let pendingWrites = 0, streamReceiptSeen = false, needsStreamReceipt = false;
  let interval, removeObservation;
  let resolveClose, rejectClose;
  const closed = new Promise((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
  closed.catch(() => {}); // Observe without changing the caller's rejected result.

  function clearReminder() {
    if (interval !== undefined) {
      clearInterval(interval);
      interval = undefined;
    }
  }

  function fail(error) {
    firstOutputError ??= error;
    admissionOpen = false;
    clearReminder();
    if (!failureNotified) {
      failureNotified = true;
      onFailure(firstOutputError);
    }
  }

  function rejectUnusableOutput() {
    const error = output.errored ?? ((output.destroyed || output.closed ||
      output.writableEnded || output.writable === false) ? unavailable() : null);
    if (!error) return false;
    // These public properties fence admission, but do not mean that the
    // corresponding error/close event has been emitted. finished owns that.
    needsStreamReceipt = true;
    fail(error);
    return true;
  }

  function settle() {
    if (!closeStarted || settled || pendingWrites !== 0) return;
    if (!streamReceiptSeen) rejectUnusableOutput();
    if (needsStreamReceipt && !streamReceiptSeen) return;
    settled = true;
    removeObservation();
    if (firstOutputError) rejectClose(firstOutputError);
    else resolveClose();
  }

  // Install before even inspecting an already errored/destroyed output. The
  // returned cleanup removes every owned error/close/finish/end listener.
  removeObservation = finished(output, {readable: false, writable: true}, (error) => {
    streamReceiptSeen = true;
    if (error) fail(error);
    else if (admissionOpen) fail(unavailable());
    settle(); // A close receipt does not release held write callbacks.
  });

  function writeLine(text, at = now()) {
    if (firstOutputError || rejectUnusableOutput()) { settle(); return; }
    pendingWrites++;
    let completed = false;
    function complete(error, needsReceipt) {
      if (completed) return;
      completed = true;
      pendingWrites--;
      if (error) {
        needsStreamReceipt ||= needsReceipt;
        fail(error);
      }
      settle();
    }
    try {
      output.write(`[${seconds(at - started)}s] ${text}\n`, (error) => complete(error, true));
    } catch (error) {
      // A before-admission throw has no invented future error event. Earlier
      // admitted writes and any real unusable stream state still retain custody.
      complete(error, false);
    }
  }

  if (!rejectUnusableOutput()) {
    interval = setInterval(() => {
      if (!admissionOpen) return;
      const at = now();
      if (cancellation) writeLine(CANCELLATION, at);
      else if (lastReport && !lastReport.text.startsWith('Ready:')) {
        writeLine(`Still waiting for the session; last reported stage: ${lastReport.text}; ` +
          `reported ${seconds(at - lastReport.at)}s ago`, at);
      }
    }, REMINDER_MS);
  }

  return Object.freeze({
    stage(text) {
      if (!admissionOpen) return;
      const at = now();
      lastReport = {text, at};
      cancellation = false;
      writeLine(text, at);
    },
    cancellationRequested() {
      if (!admissionOpen) return;
      cancellation = true;
      writeLine(CANCELLATION);
    },
    close({succeeded = false, cancelled = false} = {}) {
      if (closeStarted) return closed;
      closeStarted = true;
      admissionOpen = false;
      clearReminder();
      // Only this terminal write may pass the presentation admission fence.
      // Its callback and error event have exactly the same custody as stages.
      if (!firstOutputError) {
        writeLine(cancelled
          ? (succeeded ? 'Demo cancellation finished'
            : 'Demo session ended after cancellation; inspect the reported error')
          : (succeeded ? 'Demo session closed' : 'Demo session failed'));
      }
      settle();
      return closed;
    },
  });
}
