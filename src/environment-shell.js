/**
 * EnvironmentShell — the selection -> inspector-presentation orchestration
 * owner (docs/ownership.md). This is the first USEFUL composed environment: an
 * authorized root/reference NAVIGATOR pane beside a generic INSPECTOR pane,
 * arranged in a split composition.
 *
 * OWNERSHIP (narrow, fenced): the shell owns THREE descriptor-local couplings:
 *  (1) "navigate an object and update the selected inspector Presentation",
 *      including bounded transient Back/Forward and one ordered read/present
 *      lane (SelectionModel owns selection; Compositor owns views; neither
 *      couples these owners or keeps the shell's navigation history);
 *  (2) "route a renderer {kind:'edit-field', key, text} through ONE table of
 *      EDIT BINDINGS (keyed by logical viewId: a PURE consumer-owned field
 *      resolver + a consumer-owned transient-token supplier; the Compositor
 *      resolves the emitted handle to the live view) to CommandRouter" (the
 *      edit-field row in docs/ownership.md; Bead 6lm). The inspector is one
 *      binding, built internally (key -> writable slot; the shell's own paired
 *      token; the olm barrier). It does NOT dispatch, build Commands, or own
 *      value semantics — CommandRouter retains semantic-intent -> Command/
 *      authority/dispatch ownership.
 *  (3) "resolve a renderer activate-item key against the CURRENT LIVE descriptor
 *      of its bound source view, then select the resulting ref". The descriptor-
 *      local resolver is injected by that view's semantic owner; the shell owns
 *      only renderer action -> selection orchestration. Bindings (rows 64/65)
 *      name LOGICAL VIEWS; the Compositor alone maps a renderer's transient
 *      surface handle to the live view at interaction time (Bead 4o8).
 * The shell does NOT:
 *  - read the image directly (every read goes through ObjectNavigator.navigate,
 *    which owns the unauthorized-ref/unavailable-ref materialization);
 *  - own authority (threaded per-call, never retained in a visit);
 *  - own presentation/command discovery (the registries, via ObjectNavigator);
 *  - own the composition tree, focus, or rendering.
 * It is a HEADLESS, renderer-independent core: it consumes ObjectNavigator /
 * SelectionModel / Compositor through their public APIs and never imports DOM.
 * The displayed inspector's versionToken is TRANSIENT concurrency state, paired
 * with the exact live descriptor and full selected identity after read->present.
 *
 * THE SEMANTIC LOOP:
 *   known root ref
 *     -> openWorkspace: navigate(root) -> navigator-view presents the refs
 *   user activates ref B (a SELECTION gesture, NOT a command dispatch)
 *     -> selectObject(B): SelectionModel.select(B) + focusView(navigator-view)
 *        -> inspector-view presentOn(navigate(B)'s descriptor)
 *   B mutates externally
 *     -> authorized observation (metadata-only) filtered to the selected ref
 *        -> re-navigate(B) under per-call authority -> presentOn again
 * The durable refs ARE the identities; there is NO shadow browser object model.
 */

import {assertDataRepresentable} from './compositor.js';
import {selectionKey} from './selection-model.js';

const NAVIGATOR_VIEW_ID = 'navigator-view';
const INSPECTOR_VIEW_ID = 'inspector-view';
const HISTORY_LIMIT = 64;

class UnsupportedNavigationTargetError extends TypeError {
  constructor() {
    super('Object navigation requires an ordinary object reference.');
    this.name = 'UnsupportedNavigationTargetError';
  }
}

// A visit is identity only. In particular, a pinned locator cannot silently
// become a current read: historical navigation remains Bead eqq.
function navigationRef(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UnsupportedNavigationTargetError();
  }
  const {kind, objectId, imageId} = value;
  if (kind !== 'ref' || typeof objectId !== 'string' || objectId.length === 0
      || (imageId !== undefined && typeof imageId !== 'string')) {
    throw new UnsupportedNavigationTargetError();
  }
  // Retain the public Images ordinary-ref serialization order while copying
  // only identity data; callers may supply those fields in any order.
  return Object.freeze({kind: 'ref', ...(imageId === undefined ? {} : {imageId}), objectId});
}

function resolveNavigatorItem(presentationDescriptor, key) {
  const references = presentationDescriptor?.parameters?.references;
  if (!Array.isArray(references)
      || !Number.isSafeInteger(key) || key < 0 || key >= references.length) {
    return null;
  }
  const ref = references[key];
  if (!ref || typeof ref.objectId !== 'string') return null;
  return ref;
}

// Project an ObjectNavigator navigate result's Presentation to the
// presentationDescriptor the Compositor consumes: {kind, subject, parameters}.
// `parameters` carries the presentation's context (fields + references) as
// data. For the navigator pane we re-kind the inspector Presentation to
// 'navigator' (same data, different realization kind).
function toDescriptor(presentation, {kind = null} = {}) {
  return {
    kind: kind ?? presentation.kind,
    subject: presentation.subject,
    parameters: presentation.context ?? {},
  };
}

const FOLLOW_STOPPED = Symbol('stopped selected follow');

// Only waits which do not own a presentation or callback may detach. The
// operation's eventual rejection is still observed after its caller retires.
async function whileFollowing(signal, operation) {
  if (signal.aborted) return FOLLOW_STOPPED;
  let wake;
  const stopped = new Promise(resolve => { wake = resolve; });
  function abort() { wake(FOLLOW_STOPPED); }
  signal.addEventListener('abort', abort, {once: true});
  try {
    return await Promise.race([stopped, operation()]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const recoverableSelectedReceipts = new WeakSet();
export const selectedFollowCanRecover = attempt => recoverableSelectedReceipts.has(attempt.done);

function createEnvironmentShell({navigator, selectionModel, compositor, writableSlots = []}) {
  if (!navigator || typeof navigator.navigate !== 'function') {
    throw new TypeError('createEnvironmentShell requires an ObjectNavigator (navigate)');
  }
  if (!selectionModel || typeof selectionModel.select !== 'function') {
    throw new TypeError('createEnvironmentShell requires a SelectionModel');
  }
  if (!compositor || typeof compositor.openView !== 'function') {
    throw new TypeError('createEnvironmentShell requires a Compositor');
  }
  // The host-neutral writable-slot set, threaded from the ImageClientAdapter's
  // mutation field map (adapter.writableSlots — the SINGLE owner). The shell
  // injects it into each inspector descriptor so the SemanticUi projector marks
  // exactly those fields editable. The shell never duplicates the mutation map.
  const writable = Object.freeze([...writableSlots]);

  // All navigation/token state is transient. Visits contain only frozen refs;
  // the one current receipt proves which descriptor the inspector admitted.
  // Neither previous presentations nor authority/read bindings enter history.
  let visits = [];
  let cursor = -1;
  let currentPresentation = null;
  let inFlightPresentation = null;
  let inspectorVersionToken = null;
  let inspectorTokenReceipt = null;
  function pairInspectorToken(token, receipt) {
    inspectorVersionToken = token;
    inspectorTokenReceipt = receipt;
  }
  function clearInspectorToken() {
    pairInspectorToken(null, null);
  }
  function invalidateCurrentPresentation() {
    if (inFlightPresentation) inFlightPresentation.invalidated = true;
    currentPresentation = null;
    visits = [];
    cursor = -1;
    clearInspectorToken();
  }
  function liveCurrentPresentation() {
    const live = compositor.liveView(INSPECTOR_VIEW_ID);
    const pending = inFlightPresentation;
    if (pending) {
      if (pending.invalidated || pending.signal?.aborted
          || selectionKey(selectionModel.selectedSubject()) !== pending.key
          || !live
          || (live.presentationDescriptor !== pending.before && live.presentationDescriptor !== pending.descriptor)) {
        invalidateCurrentPresentation();
        return null;
      }
      // Compositor can publish this operation's descriptor before its Promise
      // reaches our continuation. Keep the ledger, but publish no current
      // receipt/token until the shell's guarded completion admits it.
      if (live.presentationDescriptor === pending.descriptor) return null;
    }
    if (currentPresentation && live?.presentationDescriptor !== currentPresentation.descriptor) {
      invalidateCurrentPresentation();
    }
    return currentPresentation;
  }
  function navigationState() {
    const receipt = liveCurrentPresentation();
    return Object.freeze({
      current: receipt?.ref ?? null,
      canBack: receipt !== null && cursor > 0,
      canForward: receipt !== null && cursor < visits.length - 1,
    });
  }
  // The actual renderer uses field iteration order for gesture ordinals. Keep
  // the admitted ordered data alongside this one transient receipt, so later
  // mutation of a provider's nested values cannot change what was realized.
  function inspectorData(descriptor, token) {
    if (descriptor.kind !== 'inspector' || typeof token !== 'string' || !token) return null;
    return JSON.stringify(assertDataRepresentable(descriptor, 'presentationDescriptor'));
  }
  function stillShowsData(receipt, token) {
    try { return inspectorData(receipt.descriptor, token) === receipt.data; }
    catch { return false; } // a mutated, invalid old descriptor must be replaced
  }
  function commitPresentation(ref, descriptor, token, data, previous, {mode, index} = {}) {
    const key = selectionKey(ref);
    if (mode === 'root' || previous === null || currentPresentation !== previous
        || (mode === 'reread' && previous.key !== key)) {
      visits = [ref];
      cursor = 0;
    } else if (mode === 'traverse') {
      cursor = index;
    } else if (mode === 'visit' && previous.key !== key) {
      visits = [...visits.slice(0, cursor + 1), ref].slice(-HISTORY_LIMIT);
      cursor = visits.length - 1;
    }
    currentPresentation = Object.freeze({ref, key, descriptor, data});
    pairInspectorToken(token, currentPresentation);
  }

  // --- EDIT/OBSERVATION ORDERING BARRIER (the olm fix; single-owner) ---------
  // The shell owns BOTH the transient token pairing AND the observation->reread
  // coupling, so it alone owns their ordering. Without a barrier, followSelected's
  // busy-poll observes an edit's OWN committed write and its reread re-pairs the
  // token to N+1 over the in-flight edit's captured token (N) -> a FRESH token
  // conflicts (Bead olm). The barrier DEFERS (never drops) the follow's reread
  // until the edit settles, then runs it as the follow's reread — preserving
  // mutation -> observation -> reread.
  //
  // editInFlight: a COUNT (not a boolean) so two overlapping edits can't have the
  //   first completion clear the guard while the second is still active. NOTE:
  //   overlapping edits on the SAME object are EXPECTED to conflict on the
  //   second's CAS (correct optimistic concurrency) — the count protects the
  //   TOKEN PAIRING, it does NOT serialize edits.
  // The inspector lane orders all transitions, including public navigation,
  //   Refresh, follow reads and deferred drains. Internal helpers never enqueue.
  // deferredObservation: ONE pending follow read with its original ref/full key,
  //   authority, readBlockId and abort signal. A settling edit must not lend its
  //   context to that read. Error-settlement leaves recovery to the edit's own
  //   explicit reread callback, which is invoked outside this lane.
  let editInFlight = 0;
  let deferredObservation = null;
  let laneActive = false;
  const waitingReads = new Set();

  function nextRead() {
    const next = waitingReads.values().next();
    if (next.done) {
      laneActive = false;
      return;
    }
    const start = next.value;
    waitingReads.delete(start);
    start();
  }

  // One FIFO for every inspector transition. Before admission, a stopped
  // follow can unlink its request, including the closure holding its read
  // authority, even when a foreground operation never settles.
  function enqueueReread(fn, signal = null) {
    return new Promise((resolve, reject) => {
      function cancel() {
        waitingReads.delete(start);
        resolve(FOLLOW_STOPPED);
      }
      function start() {
        signal?.removeEventListener('abort', cancel);
        Promise.resolve().then(fn).then(resolve, reject).then(nextRead);
      }
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener('abort', cancel, {once: true});
      waitingReads.add(start);
      if (!laneActive) {
        laneActive = true;
        Promise.resolve().then(nextRead);
      }
    });
  }

  // A selected-object operation already admitted to the lane. Capture the
  // displayed descriptor as well as selection: an external replacement during
  // the read must not be overwritten or inherit the old descriptor's token.
  async function readSelectedInLane(ref, {authority = null, readBlockId}, transition, signal = null) {
    const key = selectionKey(ref);
    const previous = liveCurrentPresentation();
    const before = compositor.liveView(INSPECTOR_VIEW_ID)?.presentationDescriptor;
    const echoReceipt = transition.passive && previous?.key === key && previous.descriptor === before
      && previous === inspectorTokenReceipt ? previous : null;
    const stillSelected = () => !signal?.aborted
      && selectionKey(selectionModel.selectedSubject()) === key;
    function revokeReadToken() {
      if (previous?.key === key && inspectorTokenReceipt === previous) clearInspectorToken();
    }
    signal?.addEventListener('abort', revokeReadToken, {once: true});
    try {
      const navigate = () => navigator.navigate(ref, {authority, readBlockId});
      const result = signal ? await whileFollowing(signal, navigate) : await navigate();
      if (signal?.aborted || result === FOLLOW_STOPPED) return null;
      if (!stillSelected()) {
        clearInspectorToken();
        return null;
      }
      const live = compositor.liveView(INSPECTOR_VIEW_ID);
      if (live && live.presentationDescriptor !== before) {
        liveCurrentPresentation();
        clearInspectorToken();
        return null;
      }
      const presentation = result.presentations[0];
      if (signal && (presentation.subject?.objectId !== ref.objectId || presentation.subject.imageId !== ref.imageId)) {
        throw new Error('Selected observation reread returned a different subject');
      }
      const context = {...(presentation.context ?? {}), writable: result.writableSlots ?? writable};
      const descriptor = toDescriptor({...presentation, context});
      const token = result.versionToken ?? null;
      const data = inspectorData(descriptor, token);
      if (echoReceipt && live && echoReceipt === currentPresentation && echoReceipt === inspectorTokenReceipt
          && data !== null && token === inspectorVersionToken && data === echoReceipt.data
          && stillShowsData(echoReceipt, token)) {
        return before;
      }
      // The old display may be edited while the read waits, but never while a
      // replacement attach is outstanding. A stale completion cannot revive it.
      clearInspectorToken();
      const pending = {before, descriptor, key, signal, invalidated: false};
      inFlightPresentation = pending;
      try {
        await compositor.presentOn(INSPECTOR_VIEW_ID, descriptor);
        if (pending.invalidated || !stillSelected()
            || compositor.liveView(INSPECTOR_VIEW_ID)?.presentationDescriptor !== descriptor) {
          invalidateCurrentPresentation();
          return null;
        }
        commitPresentation(ref, descriptor, token, data, previous, transition);
        return descriptor;
      } finally {
        inFlightPresentation = null;
      }
    } catch (error) {
      clearInspectorToken();
      liveCurrentPresentation();
      throw error;
    } finally {
      signal?.removeEventListener('abort', revokeReadToken);
    }
  }

  // Seed the two-pane workspace without inventing a semantic selection. The
  // initial root token still requires a matching selection at edit use time.
  async function openWorkspace(rootRef, {authority = null, readBlockId, viewDescriptorFor} = {}) {
    const ref = navigationRef(rootRef);
    const descriptorFor = typeof viewDescriptorFor === 'function'
      ? viewDescriptorFor
      : () => ({kind: 'canvas', width: 64, height: 64});
    return enqueueReread(async () => {
      try {
        const result = await navigator.navigate(ref, {authority, readBlockId});
        const rootPresentation = result.presentations[0];
        clearInspectorToken();
        await compositor.openView({
          viewId: NAVIGATOR_VIEW_ID,
          viewDescriptor: descriptorFor(NAVIGATOR_VIEW_ID),
          presentationDescriptor: toDescriptor(rootPresentation, {kind: 'navigator'}),
        });
        const context = {...(rootPresentation.context ?? {}), writable: result.writableSlots ?? writable};
        const descriptor = toDescriptor({...rootPresentation, context});
        const token = result.versionToken ?? null;
        const data = inspectorData(descriptor, token);
        await compositor.openView({
          viewId: INSPECTOR_VIEW_ID,
          viewDescriptor: descriptorFor(INSPECTOR_VIEW_ID),
          presentationDescriptor: descriptor,
        });
        if (compositor.liveView(INSPECTOR_VIEW_ID)?.presentationDescriptor === descriptor) {
          commitPresentation(ref, descriptor, token, data, null, {mode: 'root'});
        } else {
          invalidateCurrentPresentation();
        }
        return Object.freeze({navigatorViewId: NAVIGATOR_VIEW_ID, inspectorViewId: INSPECTOR_VIEW_ID});
      } catch (error) {
        clearInspectorToken();
        liveCurrentPresentation();
        throw error;
      }
    });
  }

  function selectObjectInLane(ref, {authority, readBlockId, sourceViewId}) {
    clearInspectorToken();
    selectionModel.select(ref);
    compositor.focusView(sourceViewId);
    return readSelectedInLane(ref, {authority, readBlockId}, {mode: 'visit'});
  }
  async function selectObject(ref, {
    authority = null, readBlockId, sourceViewId = NAVIGATOR_VIEW_ID,
  } = {}) {
    const target = navigationRef(ref);
    return enqueueReread(() => selectObjectInLane(target, {authority, readBlockId, sourceViewId}));
  }

  // Public entry points enqueue once. Selection/cursor decisions happen only
  // when admitted, so callers queued together observe each other's completion.
  async function inspectSelected({authority = null, readBlockId} = {}) {
    return enqueueReread(() => {
      const selected = selectionModel.selectedSubject();
      if (!selected) {
        clearInspectorToken();
        return null;
      }
      return readSelectedInLane(navigationRef(selected), {authority, readBlockId}, {mode: 'reread'});
    });
  }
  function traverse(direction, {authority = null, readBlockId} = {}) {
    return enqueueReread(() => {
      if (!liveCurrentPresentation()) return null;
      const index = cursor + direction;
      if (index < 0 || index >= visits.length) return null;
      const ref = visits[index];
      clearInspectorToken();
      selectionModel.select(ref);
      compositor.focusView(INSPECTOR_VIEW_ID);
      return readSelectedInLane(ref, {authority, readBlockId}, {mode: 'traverse', index});
    });
  }

  let activeFollow = null;
  const DEFERRED_READ = Symbol('deferred inspector read');
  const RETRY_STARTUP = Symbol('startup selection changed');

  // The generation owns one image-wide lease. Selection, authorized reread
  // and presentation still use the same inspector lane as navigation and edits.
  function followSelected({openObservation, imageId, authority = null, readBlockId,
    onUpdate = null, onError = null, onDeferred = null, signal = null} = {}) {
    if (typeof openObservation !== 'function') throw new TypeError('followSelected requires a bound openObservation');

    const controller = new AbortController();
    const owned = controller.signal;
    let lease, leaseDone, leaseRetirement, reporting, resumeStartup, failedWhileActive = false;
    const drains = new Set();
    const errors = [];
    let acceptReady, rejectReady;
    const ready = new Promise((resolve, reject) => { acceptReady = resolve; rejectReady = reject; });
    ready.catch(() => {});

    function wakeStartup() { resumeStartup?.(); }
    function stopLease() {
      if (!lease || leaseRetirement) return;
      leaseRetirement = (async () => {
        try {
          if (typeof lease.stop === 'function') {
            const stopped = lease.stop();
            if (leaseDone) await stopped;
            else Promise.resolve(stopped).catch(() => {}); // malformed handoff has no retirement contract
          }
        } catch (error) { errors.push(error); }
        await leaseDone; // only an admitted lease owns a stable retirement receipt
      })();
      leaseRetirement.catch(() => {});
    }
    function fence(reason) {
      if (owned.aborted) return;
      if (activeFollow === generation) activeFollow = null;
      if (deferredObservation?.signal === owned) deferredObservation = null;
      signal?.removeEventListener('abort', externalAbort);
      controller.abort();
      rejectReady(reason === FOLLOW_STOPPED ? owned.reason : reason);
      wakeStartup();
      stopLease();
    }
    function stop() { fence(FOLLOW_STOPPED); return done; }
    function externalAbort() { stop(); }
    function failed(error) {
      if (owned.aborted && compositor.refusedByDestruction?.(error)) return;
      errors.push(error);
      if (owned.aborted) return;
      failedWhileActive = true;
      fence(error);
      if (onError) {
        try { reporting = Promise.resolve(onError(error)); }
        catch (reportError) { errors.push(reportError); }
        reporting?.catch(() => {});
      }
    }
    function selectedRef() {
      const selected = selectionModel.selectedSubject();
      if (!selected || (selected.imageId !== undefined && selected.imageId !== imageId)) return null;
      return navigationRef(selected);
    }
    function requestFor(ref, change) {
      return Object.freeze({ref, key: selectionKey(ref), authority, readBlockId, signal: owned, change, drain});
    }
    async function read(request = null) {
      const descriptor = await enqueueReread(() => {
        if (owned.aborted) return null;
        if (!request) {
          // Navigation ahead of startup may have changed what is on screen.
          // Use the follow read context for the subject at admission.
          const ref = selectedRef();
          if (!ref) return null;
          request = requestFor(ref, null);
        }
        if (selectionKey(selectionModel.selectedSubject()) !== request.key) return null;
        if (editInFlight > 0) {
          // A read already queued when the edit started must not displace
          // an invalidation that was accepted later.
          if (request.change !== null) deferredObservation ??= request;
          return DEFERRED_READ;
        }
        return readSelectedInLane(request.ref, request, {mode: 'reread', passive: request.change !== null}, owned);
      }, owned);
      if (owned.aborted) return null;
      if (!request) return null; // no matching selection at startup
      if (request.change === null && (!descriptor || selectionKey(selectionModel.selectedSubject()) !== request.key)) {
        return RETRY_STARTUP;
      }
      if (request.change !== null) {
        if (descriptor === DEFERRED_READ) await onDeferred?.(request.change);
        else if (descriptor && selectionKey(selectionModel.selectedSubject()) === request.key
            && compositor.liveView(INSPECTOR_VIEW_ID)?.presentationDescriptor === descriptor) {
          await onUpdate?.(descriptor, request.change);
        }
      }
      return descriptor;
    }
    // A successful edit schedules its deferred request without inheriting
    // either its read authority or its error channel. done joins this work.
    function drain(request) {
      if (owned.aborted) return;
      const task = read(request).catch(failed);
      drains.add(task);
      task.then(() => drains.delete(task));
    }
    async function initialize() {
      while (!owned.aborted) {
        const descriptor = await read();
        if (owned.aborted) return; // the abort wakeup may already have run
        if (descriptor === RETRY_STARTUP) continue;
        if (descriptor !== DEFERRED_READ) return;
        if (editInFlight > 0) {
          await new Promise(resolve => { resumeStartup = resolve; });
          resumeStartup = null;
        }
      }
    }
    const unexpectedEnd = () => new Error('Selected observation ended unexpectedly');
    async function run() {
      if (owned.aborted) return;
      let iterator;
      try {
        lease = await openObservation({imageId, signal: owned});
        const receipt = lease?.done;
        if (typeof receipt?.then !== 'function') throw new TypeError('Selected observation requires a lease retirement receipt');
        const retirement = Promise.resolve(receipt);
        retirement.catch(() => {}); // a malformed handoff may already be rejecting
        if (typeof lease.stop !== 'function' || typeof lease.cursor !== 'string' || !lease.cursor
            || typeof lease.changes?.[Symbol.asyncIterator] !== 'function') {
          throw new TypeError('Invalid selected observation lease');
        }
        iterator = lease.changes[Symbol.asyncIterator]();
        if (typeof iterator?.next !== 'function') throw new TypeError('Invalid selected observation iterator');
        leaseDone = retirement;
        leaseDone.then(() => { if (!owned.aborted) failed(unexpectedEnd()); }, failed);
      } catch (error) {
        if (!owned.aborted) failed(error);
      }
      if (leaseDone) {
        try {
          if (!owned.aborted) await initialize();
          if (!owned.aborted) {
            acceptReady();
            while (!owned.aborted) {
              const item = await whileFollowing(owned, () => iterator.next()).catch(error => {
                if (owned.aborted) return FOLLOW_STOPPED;
                throw error;
              });
              if (owned.aborted || item === FOLLOW_STOPPED) break;
              if (item.done) throw unexpectedEnd();
              const change = item.value;
              const ref = selectedRef();
              if (!ref || ref.objectId !== change?.objectId || (change.imageId !== undefined && change.imageId !== imageId)) continue;
              const request = requestFor(ref, change);
              if (editInFlight > 0) {
                deferredObservation = request;
                await onDeferred?.(change);
              } else {
                await read(request);
              }
            }
          }
        } catch (error) {
          failed(error);
        }
      }
      stopLease();
      await leaseRetirement?.catch(() => {});
      await Promise.all(drains);
      try { await reporting; } catch (error) { errors.push(error); }
      if (failedWhileActive && errors.length === 1) recoverableSelectedReceipts.add(done);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Selected observation failed', {cause: errors[0]});
    }

    const done = Promise.resolve().then(run);
    done.catch(() => {});
    const generation = {stop, wakeStartup};
    const previous = activeFollow;
    activeFollow = generation;
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', externalAbort, {once: true});
    // A previous opener's abort listener may synchronously install a third
    // generation. Publish this fence first so that nested replacement wins.
    previous?.stop();
    return Object.freeze({ready, stop, done});
  }

  // ---------------------------------------------------------------------------
  // RENDERER INTENT ROUTING (rows 64/65; Beads 6lm, 4o8+8ik).
  //
  // INVARIANT: renderer intents arrive carrying a TRANSIENT surface handle;
  // bindings name STABLE logical views; the Compositor is the SOLE authority
  // that maps the transient handle to the currently-live view
  // (`compositor.viewForSurfaceHandle`). A queued ref activation retains only
  // its own ephemeral source receipt (handle + descriptor), rechecked against
  // that owner at admission. No binding/history captures a handle or keeps a
  // view<->surface map. The shell never consults durable intent for interaction (durable
  // intent is persistence/restoration information; it lists lost views by design
  // and is never evidence of a live realization). Consequently a binding survives
  // a close/loss + re-open of its logical view unchanged, and an intent labelled
  // with a stale/dead handle is ignored before any binding is consulted.
  //
  // Two binding kinds, both keyed by viewId (unique WITHIN each kind; one
  // activation + one edit binding on the same view is legal):
  //   activation: {viewId, resolveItem(descriptor, key) -> ref | null}
  //   edit:       {viewId, resolveField(descriptor, key) -> plain object | null,
  //                tokenFor(descriptor) -> token | null, commandId (required),
  //                onEdited, onEditError}
  // Public ACTIVATION bindings may name any view, the navigator and inspector
  // included: activation carries no shell-internal state (a pure resolver, then
  // the public selectObject). Public EDIT bindings may NEVER name the inspector,
  // live, lost or absent: the inspector's edit binding is built internally and is
  // the only one carrying the shell's paired inspector token, the olm barrier and
  // the inspector reread. Bindings that carry a `surfaceHandle`, and the retired
  // `navigatorSurfaceHandle`/`inspectorSurfaceHandle` parameters, are rejected
  // loudly (a silently ignored key would silently swallow interactions).
  // ---------------------------------------------------------------------------

  // The 'activate-item' interaction on an already-resolved LIVE view: ask the
  // view's injected pure resolver, over THAT SAME live snapshot, then own the
  // outcome.
  //
  // TWO outcomes, and the shell owns WHICH, never WHAT:
  //   an ObjectRef        -> the existing selection gesture: selection, focus,
  //                          inspector reread. Unchanged.
  //   a semantic target   -> delegated VERBATIM to this binding's activateTarget.
  //                          The shell does not inspect it, does not know what it
  //                          means, and performs NO selection, NO focus and NO
  //                          navigation of its own — a delegated activation is not
  //                          a selection gesture.
  //
  // `context` is EXACTLY {viewId}: no authority, no readBlockId, no surfaceHandle.
  // Activation carries no shell-internal state (row 64), and a consumer supplies
  // its own authority when it acts (ADR 0005, as amended). bindIntents' top-level
  // authority/readBlockId belong to the ref path's reread and are deliberately not
  // threaded here.
  async function activateOnView({view, currentView, binding, key, authority = null, readBlockId}) {
    const classified = classifyActivationResult(
      binding.resolveItem(view.presentationDescriptor, key), view.viewId,
    );
    if (classified.outcome === 'none') return null;
    if (classified.outcome === 'ref') {
      const ref = navigationRef(classified.ref);
      const descriptor = await enqueueReread(() => {
        const current = currentView();
        if (!current || current.viewId !== view.viewId
            || current.presentationDescriptor !== view.presentationDescriptor) return null;
        return selectObjectInLane(ref, {authority, readBlockId, sourceViewId: view.viewId});
      });
      return descriptor === null ? null : classified.ref;
    }
    if (!binding.activateTarget) {
      throw new TypeError(
        `activation binding for ${view.viewId} returned a semantic target but supplies no activateTarget consumer`,
      );
    }
    await binding.activateTarget(classified.target, Object.freeze({viewId: view.viewId}));
    return classified.target;
  }

  // The public 'activate-item' handler for a caller that names a logical view
  // (row 64; ProjectBrowser's integration calls it directly). The descriptor is
  // the view's CURRENT LIVE presentation from the Compositor's own lookup; an
  // absent or lost view is an explicit no-op and the resolver is NOT consulted.
  // Navigator reference indexing remains the default resolver; a view's semantic
  // owner injects its own without moving its semantics into this module.
  async function handleActivateItem({
    key,
    viewId = NAVIGATOR_VIEW_ID,
    resolveItem = resolveNavigatorItem,
    activateTarget = null,
    authority = null,
    readBlockId,
  } = {}) {
    if (typeof resolveItem !== 'function') {
      throw new TypeError('handleActivateItem requires a descriptor-local resolveItem function');
    }
    if (activateTarget !== null && typeof activateTarget !== 'function') {
      throw new TypeError('handleActivateItem activateTarget must be a function when present');
    }
    const view = compositor.liveView(viewId);
    if (!view) return null;
    // A DIRECT caller stays LOUD: every classification and consumer failure
    // rejects here. Only the renderer-event path is fire-and-forget, and it has
    // its own observable channel (bindIntents' onActivateError).
    return activateOnView({view, currentView: () => compositor.liveView(viewId),
      binding: {resolveItem, activateTarget}, key, authority, readBlockId});
  }

  // ----- edit bindings (row 65) -----

  function inspectorResolveField(descriptor, key) {
    const fields = descriptor?.parameters?.fields ?? {};
    const writableNow = descriptor?.parameters?.writable ?? [];
    let fieldKey = 0;
    for (const name of Object.keys(fields)) {
      if (writableNow.includes(name)) {
        if (fieldKey === key) return {slot: name};
        fieldKey += 1;
      }
    }
    return null; // stale / out-of-range / non-writable key
  }

  function inspectorTokenFor(descriptor) {
    const current = liveCurrentPresentation();
    const receipt = inspectorTokenReceipt;
    if (!receipt || receipt !== current
        || descriptor !== receipt.descriptor
        || selectionKey(selectionModel.selectedSubject()) !== receipt.key
        || selectionKey(descriptor?.subject) !== receipt.key) {
      // Clear, rather than just mask: restoring a previous selection or
      // descriptor after an observed mismatch cannot revive its old token.
      clearInspectorToken();
      return null;
    }
    return inspectorVersionToken;
  }

  function inspectorEditBinding({commandId, onEdited, onEditError, authority, readBlockId}) {
    return Object.freeze({
      viewId: INSPECTOR_VIEW_ID,
      resolveField: inspectorResolveField,
      tokenFor: inspectorTokenFor,
      commandId,
      onEdited,
      onEditError,
      // INTERNAL hooks (not part of the public editBindings schema):
      barrier: true,
      reread: () => inspectSelected({authority, readBlockId}),
    });
  }

  function rejectHandleKey(binding, label) {
    if (binding && typeof binding === 'object' && Object.hasOwn(binding, 'surfaceHandle')) {
      throw new TypeError(`${label} bindings name a logical viewId, never a surfaceHandle (the Compositor resolves the live realization at interaction time)`);
    }
  }

  // The activation binding's own key set. Unknown keys are REJECTED rather than
  // silently dropped: this table used to freeze {viewId, resolveItem} and
  // discard the rest, so a typo'd `activateTargets` would quietly degrade a
  // delegated binding to the ref path and turn a semantic target into a silent
  // no-op — the failure mode the delegated contract exists to make loud.
  const ACTIVATION_BINDING_KEYS = Object.freeze(['viewId', 'resolveItem', 'activateTarget']);

  function normalizeActivationBinding(binding) {
    rejectHandleKey(binding, 'activation');
    if (!binding || typeof binding !== 'object'
        || typeof binding.viewId !== 'string' || binding.viewId.length === 0
        || typeof binding.resolveItem !== 'function') {
      throw new TypeError('each activation binding requires viewId and resolveItem');
    }
    const unknown = Object.keys(binding).filter((key) => !ACTIVATION_BINDING_KEYS.includes(key));
    if (unknown.length > 0) {
      throw new TypeError(
        `activation binding for ${binding.viewId} has unknown keys ${unknown.join(', ')} `
        + `(expected ${ACTIVATION_BINDING_KEYS.join(', ')}); a silently dropped key would swallow interactions`,
      );
    }
    if (binding.activateTarget !== undefined && typeof binding.activateTarget !== 'function') {
      throw new TypeError(`activation binding for ${binding.viewId} activateTarget must be a function when present`);
    }
    return Object.freeze({
      viewId: binding.viewId,
      resolveItem: binding.resolveItem,
      activateTarget: binding.activateTarget ?? null,
    });
  }

  /**
   * Classify what a binding's pure resolver returned. TOTAL by construction, and
   * deliberately semantics-free: the shell knows `ref` (its own vocabulary) and
   * "plain data", and nothing else. It never learns what a semantic target MEANS.
   *
   *   null                       an intentional stale/out-of-range no-op — the ONLY no-op.
   *   undefined                  a resolver contract violation (a resolver that forgot to
   *                              return), LOUD. Previously an accidental silent no-op.
   *   a well-formed ObjectRef    the existing selection gesture, unchanged, ALWAYS — a ref is
   *                              a ref even under a delegated binding.
   *   ref-shaped but malformed   LOUD, and loud BEFORE any delegation: otherwise a delegated
   *                              binding would receive it as a "target" and loudness would
   *                              depend on whether that consumer happened to reject it.
   *   plain data, non-ref        a SEMANTIC TARGET, legal only with activateTarget.
   *   anything else              LOUD. Arrays, primitives, class instances and
   *                              function-bearing objects must not become navigation targets
   *                              merely because some of them survive serialization, so
   *                              plainness is checked BEFORE data-representability.
   */
  function classifyActivationResult(result, viewId) {
    if (result === null) return {outcome: 'none'};
    if (result === undefined) {
      throw new TypeError(
        `activation binding for ${viewId} resolveItem returned undefined; return null for a stale or out-of-range key`,
      );
    }
    const isRefShaped = typeof result === 'object' && result !== null
      && (result.kind === 'ref' || result.kind === 'pinned-ref');
    if (isRefShaped) {
      if (typeof result.objectId !== 'string' || result.objectId.length === 0) {
        throw new TypeError(
          `activation binding for ${viewId} resolveItem returned a ${result.kind} without a non-empty objectId`,
        );
      }
      return {outcome: 'ref', ref: result};
    }
    const proto = typeof result === 'object' ? Object.getPrototypeOf(result) : undefined;
    if (typeof result !== 'object' || Array.isArray(result)
        || (proto !== Object.prototype && proto !== null)) {
      throw new TypeError(
        `activation binding for ${viewId} resolveItem must return null, an object ref, or a plain semantic target`,
      );
    }
    return {outcome: 'target', target: assertDataRepresentable(result, 'activation semantic target')};
  }

  function normalizeEditBinding(binding) {
    rejectHandleKey(binding, 'edit');
    if (!binding || typeof binding !== 'object'
        || typeof binding.viewId !== 'string' || binding.viewId.length === 0
        || typeof binding.resolveField !== 'function') {
      throw new TypeError('each edit binding requires viewId and resolveField');
    }
    if (binding.viewId === INSPECTOR_VIEW_ID) {
      // STRUCTURAL fence, independent of whether the inspector is currently
      // live, lost or absent: only the internally-built inspector binding may
      // carry the shell's paired token, the olm barrier and the inspector reread.
      throw new TypeError('the inspector view is bound through `inspector: true`, never through editBindings');
    }
    if (binding.tokenFor !== undefined && binding.tokenFor !== null && typeof binding.tokenFor !== 'function') {
      throw new TypeError('an edit binding tokenFor must be a function when present');
    }
    for (const hook of ['onEdited', 'onEditError']) {
      if (binding[hook] !== undefined && binding[hook] !== null && typeof binding[hook] !== 'function') {
        throw new TypeError(`an edit binding ${hook} must be a function when present`);
      }
    }
    if (typeof binding.commandId !== 'string' || binding.commandId.length === 0) {
      // Required: a binding that inherited the inspector default would silently
      // dispatch whatever Command the router falls back to for its subject.
      throw new TypeError('each edit binding must declare its commandId (a non-empty string)');
    }
    return Object.freeze({
      viewId: binding.viewId,
      resolveField: binding.resolveField,
      tokenFor: binding.tokenFor ?? null,
      commandId: binding.commandId,
      onEdited: binding.onEdited ?? null,
      onEditError: binding.onEditError ?? null,
      barrier: false,
      reread: null,
    });
  }

  // The resolver's result is plain data or nothing: null is the explicit no-op;
  // a non-null, non-array PLAIN object (prototype Object.prototype or null — the
  // shell's own plainness check; same-realm objects only) that ALSO survives the
  // compositor's data-only JSON round-trip rule ({} included) is the field
  // context; anything else — undefined, a string/number/array, a class instance,
  // a function-bearing object — is a loud error (reported once via the binding's
  // onEditError when present; otherwise it propagates to a direct caller and is
  // swallowed by bindIntents' fire-and-forget path).
  function validateFieldContext(fieldContext) {
    if (fieldContext === null) return null;
    const proto = fieldContext === undefined ? undefined : Object.getPrototypeOf(fieldContext);
    if (typeof fieldContext !== 'object' || Array.isArray(fieldContext)
        || (proto !== Object.prototype && proto !== null)) {
      throw new TypeError('an edit binding resolveField must return null or a plain object (the field context)');
    }
    return assertDataRepresentable(fieldContext, 'edit binding field context');
  }

  async function reportEditError(binding, error) {
    if (!binding.onEditError) throw error;
    // The inspector binding offers its OWN reread; a foreign binding gets no
    // shell-side recovery (reread ownership stays with the view's owner).
    await binding.onEditError(error, binding.reread ? {reread: binding.reread} : {});
    return null;
  }

  /**
   * INPUT BINDINGS (SemanticUi/v2, Bead ngh) — a THIRD, genuinely separate table
   * beside activation and edit bindings.
   *
   * WHY NOT A GENERALIZED "interaction binding". `field` and `input` have
   * deliberately different MEANINGS: an edit-field mutates a REPRESENTED FIELD of
   * a record, a submit-input supplies a TRANSIENT ARGUMENT to an interaction.
   * Collapsing them into one vaguely-named structure to share code would erase
   * exactly the distinction SemanticUi/v2 exists to make, and the resolver
   * results would end up in one bag that no consumer could tell apart. The
   * MECHANICS are near-identical and that is fine; the SEMANTICS are not shared.
   *
   * THE VERSION TOKEN ARRIVED WITH ITS COMMAND (E3, Bead eij.3). ngh deliberately
   * left `tokenFor` out: optimistic concurrency belongs to a Command that
   * actually consumes a token, and an unpaired supplier with nothing to conflict
   * against would have been unfalsifiable by construction. A Command that
   * consumes one now exists, so the OPTIONAL supplier is here, with exactly the
   * edit table's contract -- consumer-owned, called with the SAME live descriptor
   * the binding was selected by, its result opaque to this owner and forwarded to
   * the Command untouched. This owner learns nothing about what a token MEANS,
   * exactly as it learns nothing about what an input means.
   */
  function normalizeInputBinding(binding) {
    rejectHandleKey(binding, 'input');
    if (!binding || typeof binding !== 'object'
        || typeof binding.viewId !== 'string' || binding.viewId.length === 0
        || typeof binding.resolveInput !== 'function') {
      throw new TypeError('each input binding requires viewId and resolveInput');
    }
    if (binding.viewId === INSPECTOR_VIEW_ID) {
      // The SAME structural fence edit bindings carry, for the same reason and
      // then some: an input binding IS handed a resolver and DOES dispatch
      // through the CommandRouter, so it is structurally an edit binding, not an
      // activation one — it cannot borrow the activation table's justification
      // for having no fence. A foreign binding here would dispatch against the
      // inspector's subject while taking none of the inspector's edit barrier.
      throw new TypeError('the inspector view may not be bound through inputBindings');
    }
    if (binding.onSubmitted !== undefined && binding.onSubmitted !== null
        && typeof binding.onSubmitted !== 'function') {
      throw new TypeError('an input binding onSubmitted must be a function when present');
    }
    if (binding.tokenFor !== undefined && binding.tokenFor !== null && typeof binding.tokenFor !== 'function') {
      throw new TypeError('an input binding tokenFor must be a function when present');
    }
    // REQUIRED, unlike the edit table's optional twin (Bead z9b). Since
    // CommandRouter refuses an unavailable requested Command by THROWING, a
    // renderer-path binding without an error channel would observe NOTHING at
    // all -- the rejection dies in bindIntents' fire-and-forget catch, and even
    // the `onSubmitted(null)` it used to get no longer fires. A user would press
    // the control and nothing whatsoever would happen, which is precisely the
    // dead-affordance failure z9b exists to make visible.
    //
    // It is required HERE and not on edit bindings because this table is new and
    // has no production consumer yet, so the stricter contract costs nothing;
    // the edit table has existing consumers and its obligation is recorded in
    // ownership row 65 instead.
    if (typeof binding.onInputError !== 'function') {
      throw new TypeError(
        'each input binding must declare onInputError: a submit-input can be REFUSED by the '
        + 'CommandRouter (RequestedCommandUnavailableError), and a binding with no error channel '
        + 'would show the user nothing at all',
      );
    }
    if (typeof binding.commandId !== 'string' || binding.commandId.length === 0) {
      throw new TypeError('each input binding must declare its commandId (a non-empty string)');
    }
    return Object.freeze({
      viewId: binding.viewId,
      resolveInput: binding.resolveInput,
      commandId: binding.commandId,
      tokenFor: binding.tokenFor ?? null,
      onSubmitted: binding.onSubmitted ?? null,
      onInputError: binding.onInputError,
    });
  }

  async function reportInputError(binding, error) {
    if (!binding.onInputError) throw error;
    try {
      await binding.onInputError(error);
    } catch {
      // A reporter that itself fails must not start a second reporting loop.
    }
    return null;
  }

  /**
   * The ONE submit-input handler, on an already-resolved LIVE view.
   *
   * The resolver result is nested under `input` — NEVER `field`. A consumer must
   * be able to tell "the user supplied an argument" from "the user edited a
   * field" by looking at the context alone.
   */
  async function handleInputIntent({binding, view, surfaceHandle, key, text, commandRouter}) {
    if (!commandRouter || typeof commandRouter.consumeIntent !== 'function') {
      throw new TypeError('submit-input routing requires a CommandRouter (consumeIntent)');
    }
    const descriptor = view.presentationDescriptor ?? null;
    let inputContext;
    try {
      // PURE, consumer-owned, over the SAME live snapshot the binding was
      // selected by. null = stale/unknown key = explicit no-op, never a wrong
      // input; a malformed result is loud and dispatches nothing.
      inputContext = validateInputContext(binding.resolveInput(descriptor, key));
    } catch (error) {
      return reportInputError(binding, error);
    }
    if (inputContext === null) return null;
    // The consumer's transient token (opaque here), taken from the SAME live
    // descriptor the resolver just read -- never fetched, defaulted or remembered
    // here. A thrower is REPORTED rather than swallowed into a token-free
    // dispatch: dispatching without the caller's own assumption about what it was
    // shown is exactly the lost update a token exists to prevent.
    let versionToken;
    try {
      versionToken = binding.tokenFor ? binding.tokenFor(descriptor) : null;
    } catch (error) {
      return reportInputError(binding, error);
    }
    try {
      const result = await commandRouter.consumeIntent(
        {kind: 'submit-input', key},
        {surfaceHandle, context: {commandId: binding.commandId, text, versionToken, input: inputContext}},
      );
      if (binding.onSubmitted) await binding.onSubmitted(result);
      return result;
    } catch (error) {
      return reportInputError(binding, error);
    }
  }

  // The same plainness rule the edit path applies to a field context, applied to
  // an input context — one shared MECHANIC, two distinct semantic contexts.
  function validateInputContext(resolved) {
    if (resolved === null) return null;
    const proto = resolved === undefined ? undefined : Object.getPrototypeOf(resolved);
    if (resolved === undefined || typeof resolved !== 'object' || Array.isArray(resolved)
        || (proto !== Object.prototype && proto !== null)) {
      throw new TypeError('an input binding resolveInput must return a plain data object or null');
    }
    return assertDataRepresentable(resolved, 'input context');
  }

  // The ONE edit-field handler for every edit binding (inspector included), on
  // an already-resolved LIVE view. `surfaceHandle` is the EMITTED handle: it is
  // passed to CommandRouter.consumeIntent unchanged, which resolves the semantic
  // subject through its own live lookup (no shell-side subject lookup).
  async function handleEditIntent({binding, view, surfaceHandle, key, text, commandRouter}) {
    if (!commandRouter || typeof commandRouter.consumeIntent !== 'function') {
      throw new TypeError('edit-field routing requires a CommandRouter (consumeIntent)');
    }
    const descriptor = view.presentationDescriptor ?? null;
    // Field resolution (pure, consumer-owned) over the SAME live snapshot the
    // binding was selected by. A stale key is a silent no-op BEFORE the barrier
    // (a no-op edit never dispatches, so it must not leak the in-flight count);
    // a malformed result is a loud, non-dispatching error.
    let fieldContext;
    try {
      fieldContext = validateFieldContext(binding.resolveField(descriptor, key));
    } catch (error) {
      return reportEditError(binding, error);
    }
    if (fieldContext === null) return null;
    // EDIT BARRIER (olm; inspector binding only): taken AFTER the stale-key
    // early-return and BEFORE capturing the transient token (the ordering point
    // is "edit begins"), held across the ENTIRE await consumeIntent + callbacks:
    // the commit window (the CAS commits inside consumeIntent) is exactly where
    // this function is suspended and the follow loop would otherwise re-pair the
    // token. Foreign bindings take NO barrier: it guards the shell's OWN
    // followSelected reread, and other views' follow/edit races belong to their
    // owners.
    if (binding.barrier) editInFlight += 1;
    let succeeded = false;
    try {
      // The consumer's transient token (opaque to the shell).
      let versionToken;
      try {
        versionToken = binding.tokenFor ? binding.tokenFor(descriptor) : null;
      } catch (error) {
        return await reportEditError(binding, error);
      }
      // Route through the CommandRouter (Command discovery/authority/dispatch
      // ownership stays there). The resolver result is NESTED under `field` so it
      // can never collide with or re-target the shell's own keys.
      try {
        const result = await commandRouter.consumeIntent(
          {kind: 'edit-field', key},
          {surfaceHandle, context: {commandId: binding.commandId, text, versionToken, field: fieldContext}},
        );
        // `result` is the router's result VERBATIM; null means "not routed" (the
        // view is gone / has no subject / no applicable Command), not success.
        if (binding.onEdited) await binding.onEdited(result);
        succeeded = true;
        return result;
      } catch (error) {
        // The inspector's error arm NEVER leaves a dead-end: it offers a fresh
        // authorized reread so the inspector reflects the image's current value.
        return await reportEditError(binding, error);
      }
    } finally {
      if (binding.barrier) {
        editInFlight -= 1;
        if (editInFlight === 0) activeFollow?.wakeStartup();
        if (editInFlight === 0 && deferredObservation !== null) {
          if (succeeded) {
            // DRAIN-ON-SUCCESS: the deferred invalidation was self-observation of
            // the edit's own committed write. Run the follow's reread NOW, on the
            // serialized lane (so it can't interleave with a subsequent follow
            // reread). This pairs the token to the current version and is the
            // mutation -> observation -> reread acceptance property.
            const request = deferredObservation;
            deferredObservation = null;
            request.drain(request);
          } else {
            // CLEAR-ON-ERROR: the edit did not commit (denied) or conflicted on an
            // external write. The error arm's reread() (if the caller takes it) is
            // the recovery owner; a declined reread is re-observed by the follow
            // loop's next poll. Draining here would double-reread against the error
            // arm's recovery.
            deferredObservation = null;
          }
        }
      }
    }
  }

  // The INSPECTOR edit path (public): an edit-field intent {key, text} that
  // arrived on `surfaceHandle`. The handle is resolved through the Compositor to
  // its live view, which must be the inspector; a present handle that resolves
  // to no live view (or another view) is an explicit no-op, an absent/non-string
  // handle is a loud error (never a silently swallowed edit).
  async function handleEditField({key, text, surfaceHandle, commandId = 'set-title', commandRouter, authority = null, readBlockId, onEdited = null, onEditError = null, ...rest} = {}) {
    if (!commandRouter || typeof commandRouter.consumeIntent !== 'function') {
      throw new TypeError('handleEditField requires a CommandRouter (consumeIntent)');
    }
    if (Object.hasOwn(rest, 'inspectorSurfaceHandle')) {
      throw new TypeError('handleEditField: `inspectorSurfaceHandle` was retired; pass the emitted `surfaceHandle` (the Compositor resolves the live inspector from it)');
    }
    if (typeof surfaceHandle !== 'string' || surfaceHandle.length === 0) {
      throw new TypeError('handleEditField requires the emitted surfaceHandle (a non-empty string)');
    }
    const view = compositor.viewForSurfaceHandle(surfaceHandle);
    if (!view || view.viewId !== INSPECTOR_VIEW_ID) return null;
    const binding = inspectorEditBinding({commandId, onEdited, onEditError, authority, readBlockId});
    return handleEditIntent({binding, view, surfaceHandle, key, text, commandRouter});
  }

  // Wire the shell to a host's intent seam (HOST-NEUTRAL: the plain-data
  // intents {kind:'activate-item'|'edit-field', key, ...} are not DOM-specific;
  // a browser DOM adapter, the Linux GTK bridge, or any host supplies an
  // `onIntent(handler)` seam that calls handler(intent, surfaceHandle)).
  //   navigator: true  -> the shell's activation binding for the navigator view
  //                       (reference-row indexing);
  //   inspectorNavigation: true -> the same reference activation for the inspector,
  //                       independent of editing; no CommandRouter required;
  //   inspector: true  -> the shell's internal edit binding for the inspector view
  //                       (requires commandRouter; the top-level commandId/
  //                       onEdited/onEditError apply to THIS binding only);
  //   activationBindings / editBindings -> view-keyed tables (see the block
  //                       comment above).
  // Routing: kind first; then the Compositor resolves the emitted handle to the
  // live view (a stale/dead handle is ignored before any binding is consulted);
  // then the binding of that kind for view.viewId, resolved over that SAME live
  // snapshot. Other intents (e.g. a Component pointer 'activate') are ignored
  // here (CommandRouter owns those). Returns an unsubscribe.
  function bindIntents({
    adapter,
    // The public flags are `navigator` / `inspector`; they are aliased locally so
    // the flag never shadows the injected ObjectNavigator (`navigator`) in scope.
    navigator: bindNavigator = false,
    inspector: bindInspector = false,
    inspectorNavigation = false,
    activationBindings = [],
    editBindings = [],
    inputBindings = [],
    commandRouter = null,
    commandId = 'set-title',
    authority = null,
    readBlockId,
    onEdited = null,
    onEditError = null,
    onActivateError = null,
    ...rest
  } = {}) {
    if (!adapter || typeof adapter.onIntent !== 'function') {
      throw new TypeError('bindIntents requires an adapter with onIntent');
    }
    for (const retired of ['navigatorSurfaceHandle', 'inspectorSurfaceHandle']) {
      if (Object.hasOwn(rest, retired)) {
        throw new TypeError(`bindIntents: \`${retired}\` was retired; bindings name logical views — use \`${retired === 'navigatorSurfaceHandle' ? 'navigator' : 'inspector'}: true\``);
      }
    }
    if (onActivateError !== null && typeof onActivateError !== 'function') {
      throw new TypeError('bindIntents onActivateError must be a function when present');
    }
    if (!Array.isArray(activationBindings)) throw new TypeError('activationBindings must be an array');
    if (!Array.isArray(editBindings)) throw new TypeError('editBindings must be an array');
    if (!Array.isArray(inputBindings)) throw new TypeError('inputBindings must be an array');
    const activations = new Map();
    const addActivation = (binding) => {
      if (activations.has(binding.viewId)) {
        throw new TypeError(`activation bindings must be unique per viewId (${binding.viewId})`);
      }
      activations.set(binding.viewId, binding);
    };
    if (bindNavigator) addActivation(Object.freeze({viewId: NAVIGATOR_VIEW_ID, resolveItem: resolveNavigatorItem, activateTarget: null}));
    if (inspectorNavigation) addActivation(Object.freeze({viewId: INSPECTOR_VIEW_ID, resolveItem: resolveNavigatorItem, activateTarget: null}));
    for (const binding of activationBindings) addActivation(normalizeActivationBinding(binding));
    const edits = new Map();
    if (bindInspector || editBindings.length > 0) {
      if (!commandRouter || typeof commandRouter.consumeIntent !== 'function') {
        throw new TypeError('bindIntents: edit-field routing (inspector: true or editBindings) requires a CommandRouter (consumeIntent)');
      }
    }
    if (bindInspector) {
      edits.set(INSPECTOR_VIEW_ID, inspectorEditBinding({commandId, onEdited, onEditError, authority, readBlockId}));
    }
    for (const binding of editBindings) {
      const normalized = normalizeEditBinding(binding);
      if (edits.has(normalized.viewId)) {
        throw new TypeError(`edit bindings must be unique per viewId (${normalized.viewId})`);
      }
      edits.set(normalized.viewId, normalized);
    }
    // A SEPARATE table: uniqueness is per viewId WITHIN this kind, exactly as for
    // the other two. A view may legitimately carry an edit binding AND an input
    // binding — they mean different things.
    const submits = new Map();
    if (inputBindings.length > 0 && (!commandRouter || typeof commandRouter.consumeIntent !== 'function')) {
      throw new TypeError('bindIntents: submit-input routing (inputBindings) requires a CommandRouter (consumeIntent)');
    }
    for (const binding of inputBindings) {
      const normalized = normalizeInputBinding(binding);
      if (submits.has(normalized.viewId)) {
        throw new TypeError(`input bindings must be unique per viewId (${normalized.viewId})`);
      }
      submits.set(normalized.viewId, normalized);
    }
    return adapter.onIntent((intent, surfaceHandle, realizationIsCurrent) => {
      const kind = intent?.kind;
      if (kind !== 'activate-item' && kind !== 'edit-field' && kind !== 'submit-input') return;
      // The Compositor is the sole authority for the emitted handle -> live view.
      const currentView = () => {
        const view = compositor.viewForSurfaceHandle(surfaceHandle);
        return view && (!realizationIsCurrent || realizationIsCurrent(view.presentationDescriptor)) ? view : null;
      };
      const view = currentView();
      if (!view) return; // stale/dead handle: ignored before any binding is consulted
      if (kind === 'activate-item') {
        const binding = activations.get(view.viewId);
        if (!binding) return;
        // A renderer event is fire-and-forget — it has no caller to reject to —
        // but a failure now has ONE observable route when the caller asked for
        // it. Reported EXACTLY ONCE, and a throwing reporter is swallowed rather
        // than starting a second reporting loop. Without the hook the historical
        // best-effort swallow is preserved, so existing callers are unchanged.
        return activateOnView({view, currentView,
          binding, key: intent.key, authority, readBlockId}).catch((error) => {
          if (!onActivateError) return;
          try {
            onActivateError(error, Object.freeze({viewId: view.viewId}));
          } catch {
            // A reporter that itself fails must not re-enter this path.
          }
        });
      }
      if (kind === 'submit-input') {
        // NO INPUT BINDING FOR THIS LIVE VIEW = an explicit, silent no-op. The
        // resolver is never called and the CommandRouter is never reached — which
        // is what lets the v2 input CAPABILITY exist before any production
        // affordance consumes it, rather than dispatching somewhere by accident.
        const submitBinding = submits.get(view.viewId);
        if (!submitBinding) return;
        handleInputIntent({
          binding: submitBinding, view, surfaceHandle, key: intent.key, text: intent.text, commandRouter,
        }).catch(() => {});
        return;
      }
      const binding = edits.get(view.viewId);
      if (!binding) return;
      // Errors are reported ONCE, inside the handler, via the binding's own
      // onEditError; without one they are swallowed here (best-effort UI).
      handleEditIntent({binding, view, surfaceHandle, key: intent.key, text: intent.text, commandRouter}).catch(() => {});
    });
  }

  return Object.freeze({
    openWorkspace,
    selectObject,
    inspectSelected,
    goBack: (options) => traverse(-1, options),
    goForward: (options) => traverse(1, options),
    navigationState,
    followSelected,
    handleActivateItem,
    handleEditField,
    bindIntents,
    navigatorViewId: NAVIGATOR_VIEW_ID,
    inspectorViewId: INSPECTOR_VIEW_ID,
    // Read-only inspection seam for tests: the transient token paired with the
    // currently-displayed inspector (NEVER exposed on a descriptor). Lets a test
    // prove the token's lifecycle (set on presentOn, cleared on subject change)
    // without it ever leaking into Presentation/SemanticUi/durableIntent data.
    _inspectorToken: () => ({token: inspectorVersionToken, objectId: inspectorTokenReceipt?.ref.objectId ?? null}),
  });
}

export {createEnvironmentShell, UnsupportedNavigationTargetError};
export default {createEnvironmentShell, UnsupportedNavigationTargetError};
