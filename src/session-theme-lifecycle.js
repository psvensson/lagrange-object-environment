import {Session} from './model.js';
import {themeStartupFailureFor} from './theme-resolver.js';
import {createCompositor, RENDERER_ADAPTER_METHODS} from './compositor.js';

// Custody belongs to this interaction owner, not Session.state or a host's
// convention. Weak identities neither retain clients nor map principals.
const recoverableAttempts = new WeakSet();
export const nativeThemeCanRecover = attempt => recoverableAttempts.has(attempt);
const claimedSessions = new WeakSet();
const claimedAdapters = new WeakSet();

class SessionThemeCancelledError extends Error {
  constructor(message = 'Session Theme startup was cancelled by close') {
    super(message);
    this.name = 'SessionThemeCancelledError';
  }
}

function failureResult(errors, message) {
  return errors.length === 1 ? errors[0]
    : new AggregateError(errors, message, {cause: errors[0]});
}

function callSynchronous(callback, label, value) {
  const result = callback(value);
  if (result !== null && (typeof result === 'object' || typeof result === 'function')
      && typeof result.then === 'function') {
    // Detection is not cancellation of arbitrary effects the invalid callback
    // already scheduled. Observe its eventual rejection, but never await it.
    Promise.resolve(result).catch(() => {});
    throw new TypeError(`${label} must be synchronous and must not return a thenable`);
  }
}

function observedRejection(error) {
  const result = Promise.reject(error);
  result.catch(() => {});
  return result;
}

function dispatchFollow(themeResolver, options, callbacks) {
  const {selection, authority, blockId, openObservation} = options ?? {};
  const common = {authority, blockId, openObservation, ...callbacks};
  if (selection && !Array.isArray(selection) && Object.hasOwn(selection, 'kind')
      && Object.keys(selection).length === 2) {
    if (selection.kind === 'catalog-default' && Object.hasOwn(selection, 'imageId')) {
      return themeResolver.followCatalogDefault({...common, imageId: selection.imageId});
    }
    if (selection.kind === 'explicit' && Object.hasOwn(selection, 'themeRef')) {
      return themeResolver.followTheme({...common, themeRef: selection.themeRef});
    }
  }
  throw new TypeError('Theme selection must be catalog-default/imageId or explicit/themeRef');
}

/**
 * Own one Session's Theme follow and its teardown ordering.
 * ThemeResolver still owns every read and observation; Compositor still owns
 * every view. The private raw compositor cannot bypass this owner's close.
 */
function createSessionThemeLifecycle({session, rendererAdapter, nativeStyle, themeResolver, onThemeError, hostClosing = () => false,
  isStyleRetirementRefusal = error => error?.name === 'NativeStylePortError' && error.code === 'closed'} = {}) {
  if (!(session instanceof Session)) throw new TypeError('SessionThemeLifecycle requires a Session');
  const native = nativeStyle !== undefined;
  if (!rendererAdapter || typeof rendererAdapter !== 'object') throw new TypeError('A renderer adapter is required');
  if (native && (!nativeStyle || typeof nativeStyle !== 'object' || nativeStyle === rendererAdapter
      || typeof nativeStyle.setResolvedTokens !== 'function' || typeof nativeStyle.retire !== 'function')) {
    throw new TypeError('Native Session Theme requires a separate acknowledged style control');
  }
  if (!native && typeof rendererAdapter.setResolvedTokens !== 'function') {
    throw new TypeError('SessionThemeLifecycle requires a synchronous renderer setResolvedTokens');
  }
  if (!themeResolver || typeof themeResolver.followTheme !== 'function'
      || typeof themeResolver.followCatalogDefault !== 'function') {
    throw new TypeError('SessionThemeLifecycle requires the ThemeResolver follow controls');
  }
  if (typeof onThemeError !== 'function') throw new TypeError('onThemeError must be a synchronous function');
  if (claimedSessions.has(session) || claimedAdapters.has(rendererAdapter) || claimedAdapters.has(nativeStyle)) {
    throw new TypeError('Session, renderer adapter or style control already belongs to a Theme lifecycle');
  }
  // Logical destruction must fence admissions synchronously. Defer only the
  // concrete renderer teardown, inside this interaction owner's six-op port.
  // Other methods preserve the actual adapter as receiver and add no await.
  let lifecycle;
  const rendererPort = Object.fromEntries(RENDERER_ADAPTER_METHODS.map(method => {
    const operation = rendererAdapter[method];
    // Do not let our barrier disguise a missing/nonfunction actual operation:
    // the canonical Compositor constructor still validates all six methods.
    if (typeof operation !== 'function') return [method, operation];
    if (method !== 'destroyAll') return [method, operation.bind(rendererAdapter)];
    return [method, async function destroyRendererAfterFollow() {
      // rawCompositor.destroy has ALREADY closed admissions before this can
      // invoke abort listeners or wait for any pending follow work.
      const retirement = lifecycle.retireBeforeDestroy();
      if (retirement) await retirement;
      // Retirement records follow failures without throwing them through the
      // renderer's error boundary. Only actual renderer failures cross here.
      await operation.call(rendererAdapter);
    }];
  }));
  const rawCompositor = createCompositor({rendererAdapter: rendererPort});
  lifecycle = native
    ? acknowledgedLifecycle(rawCompositor, nativeStyle, themeResolver, onThemeError, hostClosing, isStyleRetirementRefusal)
    : synchronousLifecycle(rawCompositor, rendererAdapter, themeResolver, onThemeError);
  claimedSessions.add(session);
  claimedAdapters.add(rendererAdapter);
  if (native) claimedAdapters.add(nativeStyle);
  const {close, start} = lifecycle;
  const compositor = Object.freeze({...rawCompositor, destroy: close});
  return Object.freeze(native ? {compositor, start, close} : {compositor, start, done: lifecycle.done, close});
}

function synchronousLifecycle(rawCompositor, rendererAdapter, themeResolver, onThemeError) {
  const setResolvedTokens = rendererAdapter.setResolvedTokens.bind(rendererAdapter);

  const controller = new AbortController();
  let started = false;
  let initialized = false;
  let retirement = null;
  let closePromise = null;
  let failureErrors = null;
  let followFailure;
  let followSettled = false;
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  done.catch(() => {});

  // This callback is always synchronous, including when the host reporter
  // throws or calls close. Record the original BEFORE any reentrant host code.
  function fail(error) {
    if (failureErrors) return;
    failureErrors = [error];
    controller.abort();
    try {
      callSynchronous(setResolvedTokens, 'setResolvedTokens', null);
    } catch (withdrawalError) {
      failureErrors.push(withdrawalError);
    }
    try {
      callSynchronous(onThemeError, 'onThemeError',
        failureResult(failureErrors, 'Theme failure and style withdrawal failed'));
    } catch (reporterError) {
      failureErrors.push(reporterError);
    }
    followFailure = failureResult(failureErrors, 'Session Theme following failed');
  }

  function appendRetirementFailure(error) {
    failureErrors.push(error);
    followFailure = failureResult(failureErrors, 'Session Theme following failed');
  }

  function settleFollow() {
    if (followSettled) return;
    followSettled = true;
    if (failureErrors) rejectDone(followFailure);
    else resolveDone();
  }

  function onUpdate(resolved) {
    if (closePromise || failureErrors) return;
    try {
      callSynchronous(setResolvedTokens, 'setResolvedTokens', resolved.tokens);
      if (!closePromise && !failureErrors) initialized = true;
    } catch (error) {
      fail(error);
    }
  }

  function start(options = {}) {
    if (started || closePromise) {
      return observedRejection(new TypeError('Session Theme lifecycle can only be started once before close'));
    }
    started = true;
    // Store the bootstrap/retirement promises before invoking injected code.
    // Close waits on these, NEVER on the public start result (which may reject
    // cancellation or report a failure while retirement is still finishing).
    let attempt;
    const bootstrap = Promise.resolve().then(() => {
      if (closePromise) return null;
      attempt = dispatchFollow(themeResolver, options, {signal: controller.signal, onUpdate, onError: fail});
      return attempt;
    });
    bootstrap.catch(() => {});
    retirement = bootstrap.then(following => following?.done, error => {
      const parts = themeStartupFailureFor(attempt, error);
      if (parts) {
        fail(parts.original);
        appendRetirementFailure(parts.retirement);
      } else fail(error);
    })
      .then(() => {
        if (!closePromise && !failureErrors) fail(new Error('Theme follow ended unexpectedly'));
        settleFollow();
      }, error => {
        // A cleanup/worker failure is still observable, even during close.
        // Preserve a prior Theme/reporting error rather than replacing it.
        if (failureErrors) appendRetirementFailure(error);
        else fail(error);
        settleFollow();
      });
    retirement.catch(() => {});

    const result = bootstrap.then(async following => {
      // A lease can terminate after the first accepted style, before this
      // continuation sees the handle. Let the follow publish its actual error.
      // A recorded startup failure must join retirement even if reporting
      // triggered close. Only a clean caller-requested close may return
      // cancellation promptly while the retirement receipt is still pending.
      if (failureErrors || (following?.signal?.aborted && !closePromise)) await retirement;
      // A reporter-triggered close is cleanup AFTER the recorded failure; it
      // must not relabel that failure as caller-requested cancellation.
      if (failureErrors) throw followFailure;
      if (closePromise) throw new SessionThemeCancelledError();
      if (!initialized || following?.signal?.aborted) {
        fail(new Error('Theme follow did not establish an active initial style'));
        await retirement;
        throw followFailure;
      }
    }, async () => {
      await retirement;
      throw followFailure;
    });
    result.catch(() => {});
    return result;
  }

  function close() {
    if (closePromise) return closePromise;
    let resolveClose;
    let rejectClose;
    closePromise = new Promise((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
    // A synchronous reporter may call close without returning/awaiting it.
    // Observe rejection immediately while returning the original Promise.
    closePromise.catch(() => {});
    // Call immediately, not from a later continuation: Compositor is the sole
    // admission owner and must reject same-turn post-close view requests.
    const closing = rawCompositor.destroy().then(() => {
      if (failureErrors) throw followFailure;
    }, teardownError => {
      // Compositor retains the existing typed renderer-error mapping.
      throw failureResult([...(failureErrors ?? []), teardownError], 'Session Theme teardown failed');
    });
    // Compositor has fenced admissions, but an already-admitted renderer
    // operation may keep its drain pending. Stop following now, independently
    // of that drain. The delegate's abort is idempotent and preserves its
    // immediate timing when there was no pending composition operation.
    controller.abort();
    closing.then(resolveClose, rejectClose);
    return closePromise;
  }

  function retireBeforeDestroy() {
    controller.abort();
    if (retirement) return retirement;
    settleFollow();
  }
  return {start, done, close, retireBeforeDestroy};
}

function receipt() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return {promise, resolve, reject};
}

// NativeStylePort returns the result of the actual GTK operation. A missing
// receipt cannot establish readiness, withdrawal, or a terminal port fence.
async function acknowledge(invoke) {
  const operation = invoke();
  if (typeof operation?.then !== 'function') throw new TypeError('Native style operation requires an acknowledgment');
  await operation;
}

function acknowledgedLifecycle(rawCompositor, nativeStyle, themeResolver, onThemeError, hostClosing, isStyleRetirementRefusal) {
  if (typeof hostClosing !== 'function' || typeof isStyleRetirementRefusal !== 'function') {
    throw new TypeError('Native close fence and style refusal queries must be functions');
  }
  let active = null;
  let terminal = null;
  let closing = null;
  let retirement = null;
  const portErrors = [];

  function start(options) {
    if (closing) throw new TypeError('Native Session Theme lifecycle is closing');
    if (terminal) throw terminal.reason;
    if (active) throw new TypeError('Previous native Theme attempt must retire before starting');

    const ready = receipt();
    const done = receipt();
    const controller = new AbortController();
    const attempt = Object.freeze({ready: ready.promise, done: done.promise, stop});
    active = attempt;
    let stopped = false;
    let applied = false;
    let applying;
    let handling;
    let dataFailure;
    let following;
    const styleErrors = [];
    const cleanupErrors = [];

    function stop() {
      if (!stopped) {
        stopped = true;
        try { controller.abort(); }
        catch (error) {
          cleanupErrors.push(error);
          try { following?.stop(); } catch (stopError) { cleanupErrors.push(stopError); }
        }
      }
      return attempt.done;
    }

    function cancelledByPortRetirement(error) {
      // Only a rejection of THIS setter is inspected. NativeStylePort cancels
      // queued work with closed; a claimed GTK call keeps its actual result.
      return (closing || hostClosing()) && isStyleRetirementRefusal(error);
    }

    function update(resolved) {
      if (stopped || closing || hostClosing() || dataFailure) return;
      applying = acknowledge(() => nativeStyle.setResolvedTokens(resolved.tokens)).then(() => {
        applied = true;
      }, error => {
        if (!cancelledByPortRetirement(error)) styleErrors.push(error);
        stop();
      });
      return applying;
    }

    function failedRead(error) {
      if (dataFailure) return;
      dataFailure = {error};
      // ThemeResolver may interrupt its wait for update when the lease fails.
      // Keep custody of the actual port receipt even after the resolver exits.
      handling = (async () => {
        if (applying) await applying;
        if (closing || hostClosing() || styleErrors.length) return;
        try { await acknowledge(() => nativeStyle.setResolvedTokens(null)); }
        catch (withdrawError) {
          if (!cancelledByPortRetirement(withdrawError)) styleErrors.push(withdrawError);
          return;
        }
        if (!closing && !hostClosing()) {
          try { callSynchronous(onThemeError, 'onThemeError', error); }
          catch (reportError) { styleErrors.push(reportError); }
        }
      })();
    }

    async function run() {
      if (stopped) return;
      // Preserve exact follow identity for the resolver's compound startup
      // failure. Independent retirement errors prevent any future Refresh.
      const bootstrap = dispatchFollow(themeResolver, options, {
        signal: controller.signal, onUpdate: update,
        onError(error) { if (active === attempt) failedRead(error); },
      });
      try { following = await bootstrap; }
      catch (error) {
        const parts = themeStartupFailureFor(bootstrap, error);
        failedRead(parts ? parts.original : error);
        if (parts) cleanupErrors.push(parts.retirement);
        return;
      }
      if (!stopped && !dataFailure && !following.signal.aborted) {
        if (applied) ready.resolve();
        else {
          cleanupErrors.push(new Error('Theme follow did not establish an acknowledged initial style'));
          stop();
        }
      }
      try { await following.done; }
      catch (error) { cleanupErrors.push(error); }
      if (!stopped && !dataFailure && cleanupErrors.length === 0) failedRead(new Error('Theme follow ended unexpectedly'));
    }

    async function finish() {
      try { await run(); }
      catch (error) { cleanupErrors.push(error); stop(); }
      stop();
      if (applying) await applying;
      if (handling) await handling;
      const errors = [...(dataFailure ? [dataFailure.error] : []), ...styleErrors, ...cleanupErrors];
      active = null; // Only now can another attempt acquire a fresh anchor.
      if (errors.length) {
        const reason = failureResult(errors, 'Native Session Theme attempt failed');
        if (styleErrors.length || cleanupErrors.length) terminal = {reason, errors};
        else recoverableAttempts.add(attempt);
        ready.reject(reason);
        done.reject(reason);
      } else {
        ready.reject(new SessionThemeCancelledError('Native Session Theme attempt stopped before readiness'));
        done.resolve();
      }
    }
    // Publish the stable handle before dispatching user-supplied operations.
    Promise.resolve().then(finish);
    return attempt;
  }

  function retireBeforeDestroy() {
    if (retirement) return retirement.promise;
    retirement = receipt();
    // Fence the actual port before abort listeners can reenter. Its receipt can
    // settle independently of a claimed setter's failure or an admitted view.
    const retired = acknowledge(() => nativeStyle.retire()).catch(error => { portErrors.push(error); });
    const joined = active?.stop();
    Promise.allSettled([retired, joined]).then(retirement.resolve);
    return retirement.promise;
  }

  function close() {
    if (closing) return closing.promise;
    closing = receipt();
    const destroyed = rawCompositor.destroy(); // synchronously fences views
    retireBeforeDestroy(); // also when an admitted renderer operation is held
    async function finishClose() {
      const teardownErrors = [];
      try { await destroyed; } catch (error) { teardownErrors.push(error); }
      const errors = [...(terminal?.errors ?? []), ...portErrors, ...teardownErrors];
      if (terminal && !portErrors.length && !teardownErrors.length) throw terminal.reason;
      if (errors.length) throw failureResult(errors, 'Native Session Theme teardown failed');
    }
    finishClose().then(closing.resolve, closing.reject);
    return closing.promise;
  }

  return {start, close, retireBeforeDestroy};
}

export {createSessionThemeLifecycle, SessionThemeCancelledError};
