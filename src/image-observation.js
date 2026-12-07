/**
 * Live image observation as a pull-based INVALIDATION feed over the authorized
 * observation lane (substrate ADR 0070 `image-observation-binding/v1`).
 *
 * SUPERSESSION (named in substrate ADR 0070): for the authorized feed this
 * module supersedes env ADR 0009's "a Change carries the full stored record
 * and the global revision." The lane's feed is METADATA-ONLY — each event is
 * `{objectId, kind, cursor}` (the changed object's identity + kind + an opaque
 * per-event cursor) — so the normalized Change is an invalidation that carries
 * NO record payload and NO global revision. Consumers that need current state
 * re-read the object through the authorized readObject lane (substrate ADR
 * 0068); the feed is a signal, never a second read path.
 *
 * THE CURSOR is the load-bearing property. The lane returns an OPAQUE,
 * integrity-protected, encrypted STRING token (`obs-cursor/v1:...`) — never a
 * number. The consumer cannot parse it, compare two cursors, or gap-analyze
 * invisible writes; it can only pass it back. The loop therefore does NO
 * numeric revision bookkeeping: the lane already filters (per-object
 * object/read), orders, strips the global revision, and advances an opaque
 * high-water mark. An empty afterCursor ('') means live-follow from the
 * current end; any other token resumes after its position (an older VALID
 * token is an idempotent resume, per the lane).
 *
 * It is deliberately free of any live-image dependency: the pull function is
 * injected, so the contract is testable against the documented lane result
 * shape `{events: [{objectId, kind, cursor}], cursor}`. The adapter supplies
 * the real authorized-lane call; nothing here invents push, and consumers
 * must not assume real-time delivery.
 */

const CHANGE_TYPE = Object.freeze({
  RECORD_PUT: 'record.put',
});
const EMPTY_PULL_INTERVAL_MS = 50;
const MAX_SUBSCRIPTIONS = 3;
const MAX_QUEUED_CHANGES = 256;
const MAX_QUEUED_BYTES = 256 * 1024;

class ObservationOverflowError extends Error {
  constructor() {
    super('Observation subscription exceeded its bounded queue.');
    this.name = 'ObservationOverflowError';
  }
}

/**
 * Map one lane obs-event to the normalized Change: an INVALIDATION carrying
 * identity + kind + the lane's opaque cursor — and nothing else.
 *
 * The shape is exactly `{type, kind, objectId, cursor}`: NO `record` (no
 * payload ever crosses the authorized feed) and NO `revision` (the global
 * revision is stripped lane-side; copying any ordering number back onto the
 * Change would re-open the gap-analysis channel ADR 0070 closes). Pure: no
 * information is added and nothing unstored is invented.
 */
function normalizeChange(event) {
  if (!event || typeof event !== 'object') {
    throw new TypeError('observation event must be an object');
  }
  const kind = event.kind;
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new TypeError('observation event must carry a kind');
  }
  if (typeof event.objectId !== 'string' || event.objectId.length === 0) {
    throw new TypeError('observation event must carry an objectId');
  }
  if (typeof event.cursor !== 'string') {
    throw new TypeError('observation event must carry an opaque cursor string');
  }
  // The v1 lane emits object.put invalidations only; normalize to the one
  // record-put Change type, keeping the raw kind for consumers that filter.
  return Object.freeze({
    type: kind === 'object.put' ? CHANGE_TYPE.RECORD_PUT : kind,
    kind,
    objectId: event.objectId,
    cursor: event.cursor,
  });
}

function assertLaneResult(result) {
  if (!result || typeof result !== 'object') {
    throw new TypeError('observation lane result must be an object');
  }
  if (!Array.isArray(result.events)) {
    throw new TypeError('observation lane result must carry an events list');
  }
  if (typeof result.cursor !== 'string') {
    throw new TypeError('observation lane result must carry an opaque cursor string');
  }
  return result;
}

/**
 * Observe an image as an async iterable of normalized invalidation Changes
 * over an injected pull seam on the authorized observation lane.
 *
 *   poll(afterCursor: string) -> Promise<{events: [{objectId, kind, cursor}], cursor: string}>
 *
 * Options:
 *   afterCursor  the lane's opaque resume token. OMITTED (or '') means
 *                live-follow from the current end (the lane establishes the
 *                high-water mark itself and replays no backlog). A token from
 *                an earlier run resumes after its position; a VALID older
 *                token idempotently re-emits earlier visible invalidations.
 *   signal       AbortSignal; aborting ends iteration.
 *   poll         async (afterCursor) => {events, cursor} — one lane pull.
 *   intervalMs   delay between pulls when no new events arrive.
 *
 * Yields each event in the lane's own order; the cursor fed to the next poll
 * is the result-level high-water token, NOT any per-event cursor (the events
 * are a strict subsequence of one scan, so the high-water mark is never
 * behind a yielded event). There is deliberately no numeric comparison,
 * filtering or sorting here: ordering, per-authority filtering and cursor
 * opacity are owned lane-side.
 */
function observeChanges({poll, afterCursor = undefined, signal = undefined, intervalMs = EMPTY_PULL_INTERVAL_MS} = {}) {
  // Validate eagerly: an async generator body does not run until first
  // iteration, so argument errors must be raised here, at call time.
  if (typeof poll !== 'function') {
    throw new TypeError('observeChanges requires a poll function');
  }
  if (afterCursor !== undefined && typeof afterCursor !== 'string') {
    throw new TypeError('afterCursor must be an opaque cursor string');
  }
  if (typeof intervalMs !== 'number' || !(intervalMs >= 0)) {
    throw new TypeError('intervalMs must be a non-negative number');
  }
  return observeChangesIter({poll, afterCursor, signal, intervalMs});
}

async function* observeChangesIter({poll, afterCursor, signal, intervalMs}) {
  for await (const batch of observationBatches({poll, afterCursor, signal, intervalMs})) {
    for (const event of batch.events) yield normalizeChange(event);
  }
}

// One opaque-cursor and empty-pull policy for legacy iteration and shared
// fanout. Both use normalizeChange; fanout validates its whole batch before
// publication, while legacy iteration preserves lazy event validation.
async function* observationBatches({poll, afterCursor, signal, intervalMs}) {
  // Omitted or '' = live-follow from the current end; the lane treats the
  // empty after-cursor as "start at the current high-water mark."
  let cursor = afterCursor ?? '';
  for (;;) {
    throwIfAborted(signal);
    const result = assertLaneResult(await poll(cursor));
    throwIfAborted(signal);
    yield {events: result.events, cursor: result.cursor};
    // The lane's high-water token drives the next poll — never arithmetic.
    cursor = result.cursor;
    if (result.events.length === 0) {
      await sleep(intervalMs, signal);
    }
  }
}

function abortError() {
  const error = new Error('observation aborted');
  error.name = 'AbortError';
  return error;
}

function assertSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw new TypeError('observation requires an AbortSignal');
  }
}

// The native host supplies the same standard UTF-8 encoder as the browser.
// Count serialized metadata, not UTF-16 code units or a Node-only Buffer size.
function changeBytes(change) {
  return new TextEncoder().encode(JSON.stringify(change)).byteLength;
}

/** One image/connection feed. Transport settlement remains with the caller.
 * open reserves synchronously, then anchors before returning a frozen lease.
 * close() is owned cancellation; close(error) is an operational failure.
 * The optional owner signal means cancellation; protocol owners translate
 * their terminal failure reasons through close(error), not error-name guesses.
 */
function createSharedObservationFeed({poll, signal, intervalMs = EMPTY_PULL_INTERVAL_MS} = {}) {
  if (typeof poll !== 'function') throw new TypeError('Shared observation requires a poll function');
  assertSignal(signal);
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new TypeError('Observation intervalMs must be a finite nonnegative number');
  }
  const subscriptions = new Set();
  let generation = null, closed = false, closeError;

  function quiesce(current) {
    if (generation !== current) return;
    generation = null;
    current.controller.abort();
  }

  function retire(entry, error, failed = false) {
    if (!subscriptions.delete(entry)) return;
    const opening = entry.opening;
    entry.opening = false;
    entry.retired = true;
    entry.failed = failed;
    entry.error = error;
    entry.queue.length = 0;
    entry.bytes = 2; // The serialized empty array.
    entry.signal?.removeEventListener('abort', entry.onAbort);
    if (entry.waiter) {
      const waiter = entry.waiter;
      entry.waiter = null;
      if (failed) waiter.reject(error);
      else waiter.resolve({done: true, value: undefined});
    }
    if (opening) entry.rejectOpen(failed ? error : abortError());
    if (failed) entry.rejectDone(error);
    else entry.resolveDone();
    if (subscriptions.size === 0) quiesce(entry.generation);
  }

  function admit(entry, cursor) {
    if (entry.retired || !entry.opening) return;
    entry.opening = false;
    entry.resolveOpen(Object.freeze({cursor, changes: entry.changes,
      stop: () => retire(entry), done: entry.done}));
  }

  function publish(entry, change, bytes) {
    if (entry.retired) return;
    if (entry.waiter) {
      const waiter = entry.waiter;
      entry.waiter = null;
      waiter.resolve({done: false, value: change});
      return;
    }
    const additional = bytes + (entry.queue.length ? 1 : 0);
    if (entry.queue.length >= MAX_QUEUED_CHANGES || entry.bytes + additional > MAX_QUEUED_BYTES) {
      retire(entry, new ObservationOverflowError(), true);
      return;
    }
    entry.queue.push({change, bytes});
    entry.bytes += additional;
  }

  async function run(current) {
    try {
      const batches = observationBatches({
        poll: (cursor) => poll(cursor, {signal: current.controller.signal}),
        afterCursor: '', signal: current.controller.signal, intervalMs,
      });
      for await (const batch of batches) {
        if (closed || generation !== current) return;
        if (!batch.cursor) {
          throw new TypeError('Observation requires a nonempty high-water cursor');
        }
        // No await occurs during fanout/high-water publication. Later openings
        // either join this complete batch or capture its completed high-water.
        const changes = batch.events.map((event) => {
          const change = normalizeChange(event);
          if (!change.cursor) throw new TypeError('Observation event requires a nonempty cursor');
          return {change, bytes: changeBytes(change)};
        });
        current.cursor = batch.cursor;
        for (const entry of subscriptions) {
          for (const {change, bytes} of changes) publish(entry, change, bytes);
        }
        current.anchored = true;
        for (const entry of subscriptions) admit(entry, current.cursor);
      }
    } catch (error) {
      // A retired generation still observes its admitted pull's late outcome.
      // It cannot fail a replacement generation or release that one's leases.
      if (closed || generation !== current) return;
      quiesce(current);
      for (const entry of [...subscriptions]) retire(entry, error, true);
    }
  }

  function open({signal: subscriberSignal} = {}) {
    assertSignal(subscriberSignal);
    if (closed) return Promise.reject(closeError ?? abortError());
    if (subscriberSignal?.aborted) return Promise.reject(abortError());
    if (subscriptions.size >= MAX_SUBSCRIPTIONS) {
      return Promise.reject(new RangeError('Observation permits at most three pending or active subscriptions'));
    }
    let resolveOpen, rejectOpen, resolveDone, rejectDone;
    const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    // Preserve both original promises while owning rejection from the moment
    // a reservation exists, including cancellation before the anchor returns.
    opened.catch(() => {});
    done.catch(() => {});
    const entry = {opening: true, retired: false, failed: false, error: undefined,
      queue: [], bytes: 2, waiter: null, signal: subscriberSignal,
      resolveOpen, rejectOpen, resolveDone, rejectDone, done};
    entry.changes = Object.freeze({
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (entry.failed) return Promise.reject(entry.error);
        if (entry.retired) return Promise.resolve({done: true, value: undefined});
        if (entry.queue.length) {
          const {change, bytes} = entry.queue.shift();
          entry.bytes -= bytes + (entry.queue.length ? 1 : 0);
          return Promise.resolve({done: false, value: change});
        }
        if (entry.waiter) return Promise.reject(new TypeError('Only one observation next() may be pending'));
        return new Promise((resolve, reject) => { entry.waiter = {resolve, reject}; });
      },
      return() {
        retire(entry);
        return Promise.resolve({done: true, value: undefined});
      },
    });
    entry.onAbort = () => retire(entry);
    const start = generation === null;
    const current = generation ??= {controller: new AbortController(), anchored: false, cursor: undefined};
    entry.generation = current;
    subscriptions.add(entry); // Pending anchors count against the same budget.
    subscriberSignal?.addEventListener('abort', entry.onAbort, {once: true});
    if (subscriberSignal?.aborted) retire(entry);
    else if (current.anchored) admit(entry, current.cursor);
    if (start && generation === current) void run(current);
    return opened;
  }

  function close(error) {
    if (closed) return;
    closed = true;
    closeError = error;
    signal?.removeEventListener('abort', onAbort);
    if (generation) quiesce(generation);
    for (const entry of [...subscriptions]) retire(entry, error, error !== undefined);
  }
  const onAbort = () => close();
  signal?.addEventListener('abort', onAbort, {once: true});
  if (signal?.aborted) close();
  return Object.freeze({open, close});
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw abortError();
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
    signal?.addEventListener?.('abort', onAbort, {once: true});
  });
}

export {
  CHANGE_TYPE,
  normalizeChange,
  observeChanges,
  createSharedObservationFeed,
  ObservationOverflowError,
};
