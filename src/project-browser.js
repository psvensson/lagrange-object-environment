import {Presentation} from './model.js';

/**
 * Durable Project browsing owner (read-only presentation + the transient
 * Project edit token).
 *
 * Images owns ProjectDescriptor semantics, storage, authorization and the
 * Project version token's scope. This module consumes the canonical descriptor
 * unchanged through ImageClientAdapter.readProject ({descriptor, versionToken}),
 * discovers exactly one Project Presentation, owns Project-specific view
 * orchestration and holds the token as TRANSIENT state paired with the exact
 * displayed descriptor (see pairProjectToken/tokenFor). Compositor remains the sole
 * owner of view admission and logical lifecycle. This module never stores a
 * membership copy, creates a Project Command, or infers target authority from
 * membership.
 */

const PROJECT_SUBJECT_KIND = 'project';
const PROJECT_PRESENTATION_KIND = 'project';
const PROJECT_VIEW_ID = 'project-view';
const recoverableProjectReceipts = new WeakSet();
export const projectFollowCanRecover = attempt => recoverableProjectReceipts.has(attempt.done);
const GENERATION_CANCELLED = Symbol('ProjectBrowser generation cancelled');

class ProjectPresentationError extends Error {
  constructor(message, {failures = []} = {}) {
    super(message);
    this.name = 'ProjectPresentationError';
    this.failures = failures;
  }
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function createProjectSubject({imageId, projectId} = {}) {
  return Object.freeze({
    kind: PROJECT_SUBJECT_KIND,
    imageId: requiredText(imageId, 'Project subject imageId'),
    projectId: requiredText(projectId, 'Project subject projectId'),
  });
}

function requireProjectSubject(subject) {
  if (!subject || subject.kind !== PROJECT_SUBJECT_KIND) {
    throw new TypeError('ProjectBrowser requires a Project subject');
  }
  return createProjectSubject(subject);
}

function sameProjectSubject(a, b) {
  return Boolean(a && b
    && a.kind === PROJECT_SUBJECT_KIND && b.kind === PROJECT_SUBJECT_KIND
    && a.imageId === b.imageId && a.projectId === b.projectId);
}

function projectPresentationId(subject) {
  // JSON string encoding makes the pair unambiguous even when either opaque id
  // contains punctuation. Identity includes BOTH Image and Project.
  return `project:${JSON.stringify(subject.imageId)}:${JSON.stringify(subject.projectId)}`;
}

function createProjectPresentationProvider() {
  return Object.freeze({
    id: 'project-browser',
    present(subject, context = {}) {
      if (!subject || subject.kind !== PROJECT_SUBJECT_KIND) return null;
      const project = context.project;
      if (!project || typeof project !== 'object' || project.projectId !== subject.projectId) {
        throw new TypeError('Project presentation requires the matching canonical ProjectDescriptor');
      }
      if (typeof project.name !== 'string' || !Array.isArray(project.members)) {
        throw new TypeError('Project presentation requires a canonical ProjectDescriptor name and members');
      }
      return new Presentation({
        id: projectPresentationId(subject),
        subject,
        kind: PROJECT_PRESENTATION_KIND,
        // Preserve the Images-owned descriptor by identity. No copied targets,
        // membership array, normalization or shadow Project model.
        context: {project},
        state: {},
      });
    },
  });
}

function exactProjectPresentation({subject, presentations, failures}) {
  const candidates = presentations.filter((presentation) => (
    presentation.kind === PROJECT_PRESENTATION_KIND
    && sameProjectSubject(presentation.subject, subject)
  ));
  if (candidates.length !== 1) {
    throw new ProjectPresentationError(
      candidates.length === 0
        ? `no Project presentation was discovered for ${subject.imageId}/${subject.projectId}`
        : `ambiguous Project presentations for ${subject.imageId}/${subject.projectId}: ${candidates.length}`,
      {failures},
    );
  }
  return candidates[0];
}

/**
 * Resolve a transient SemanticUi editable-field key against the CURRENT Project
 * presentation descriptor to the SEMANTIC Project field it edits (`{field}`),
 * or null. PURE over the descriptor: the field names come from the threaded
 * `parameters.writable` (the adapter's Images-contract fact), the projector
 * keys the editable fields by their index in that same array, and this resolver
 * indexes the same array — no second decider. Never a slot id, never storage.
 */
function resolveProjectField(presentationDescriptor, key) {
  if (presentationDescriptor?.kind !== PROJECT_PRESENTATION_KIND) return null;
  const writable = presentationDescriptor?.parameters?.writable;
  if (!Array.isArray(writable) || !Number.isSafeInteger(key) || key < 0 || key >= writable.length) return null;
  const field = writable[key];
  return typeof field === 'string' && field.length > 0 ? Object.freeze({field}) : null;
}

/**
 * Resolve a transient SemanticUi action index against the CURRENT Project
 * presentation descriptor. The durable member key remains in the canonical
 * member; the integer is never identity and never authority.
 */
function resolveProjectMemberTarget(presentationDescriptor, key) {
  const members = presentationDescriptor?.parameters?.project?.members;
  if (!Array.isArray(members)
      || !Number.isSafeInteger(key) || key < 0 || key >= members.length) {
    return null;
  }
  const target = members[key]?.target;
  if (!target || target.kind !== 'ref'
      || typeof target.imageId !== 'string' || target.imageId.length === 0
      || typeof target.objectId !== 'string' || target.objectId.length === 0) {
    return null;
  }
  return target;
}

function createProjectBrowser({adapter, presentationRegistry, compositor} = {}) {
  if (!adapter || typeof adapter.readProject !== 'function') {
    throw new TypeError('createProjectBrowser requires an adapter with readProject');
  }
  if (!Array.isArray(adapter.projectWritableFields)) {
    // Loud: a mis-wired adapter must not silently present every field read-only.
    throw new TypeError('createProjectBrowser requires adapter.projectWritableFields (the Images-contract list of writable Project fields; [] for none)');
  }
  const projectWritableFields = Object.freeze([...adapter.projectWritableFields]);
  // The project presentationDescriptor: the Images descriptor by identity plus
  // the threaded edit affordance (the same `writable` shape the inspector uses;
  // here it names Project FIELDS, not slots). Closure-scoped: the affordance is
  // this adapter's fact.
  function toPresentationDescriptor(presentation) {
    return {
      kind: presentation.kind,
      subject: presentation.subject,
      parameters: {...(presentation.context ?? {}), writable: projectWritableFields},
    };
  }
  if (!presentationRegistry || typeof presentationRegistry.discover !== 'function') {
    throw new TypeError('createProjectBrowser requires a PresentationRegistry');
  }
  if (!compositor
      || typeof compositor.openView !== 'function'
      || typeof compositor.presentOn !== 'function'
      || typeof compositor.closeView !== 'function'
      || typeof compositor.liveView !== 'function') {
    throw new TypeError('createProjectBrowser requires a Compositor (openView, presentOn, closeView, liveView)');
  }

  let generation = null;
  let activeSubject = null;
  let projectViewOpen = false;
  const queued = new Set();
  let laneActive = false;
  let queuedViewClose = null;
  let closure = null;

  // THE TRANSIENT PROJECT EDIT TOKEN (okv Slice B; ownership row 26). Images'
  // version-aware read returns {descriptor, versionToken}; ONLY the descriptor
  // reaches the Presentation. The token is held here, privately, paired STRONGLY
  // with {active subject, the EXACT presentationDescriptor object the Compositor
  // admitted/presented, the generation it was presented in}. It is paired only
  // AFTER the Compositor has admitted that descriptor; it is CLEARED at every
  // replacement open() and on a failed reread, and MASKED at read time (tokenFor
  // returns null) when the generation moved, the subject moved, or the
  // Compositor no longer shows that exact descriptor as live; it never
  // enters Presentation/presentationDescriptor/SemanticUi/durableIntent/
  // Perspective/subject/member data, and this module never interprets it or
  // decides conflict outcomes (Images owns the CAS; CommandDispatcher owns the
  // conflict taxonomy). Deliberately STRICTER than the shell's inspector pairing
  // (subject-only): this owner has a generation/serialized lane and unfiltered
  // follow rereads (Bead 7c8), so identity + generation + liveness are required.
  // All pairing goes through the two mutators below so a later slice can wrap
  // them in a barrier without restructuring.
  let paired = null;
  function pairProjectToken({subject, presentationDescriptor, generation: pairedGeneration, versionToken}) {
    paired = Object.freeze({subject, presentationDescriptor, generation: pairedGeneration, versionToken});
  }
  function clearProjectToken() {
    paired = null;
  }
  /**
   * The consumer-owned transient-token supplier for the shell's edit-binding
   * contract (rows 64/65): returns the token paired with EXACTLY this displayed
   * descriptor, or null. Null whenever the descriptor is not the paired object
   * (a structurally equal copy is not it), the pairing's generation is stale,
   * the active subject moved, or the Compositor no longer shows that exact
   * descriptor as the live project view (liveness is the Compositor's call).
   */
  function tokenFor(descriptor) {
    if (!paired || !descriptor) return null;
    if (descriptor !== paired.presentationDescriptor) return null;
    if (paired.generation !== generation) return null;
    if (!sameProjectSubject(activeSubject, paired.subject)) return null;
    const live = compositor.liveView(PROJECT_VIEW_ID);
    if (!live || live.presentationDescriptor !== descriptor) return null;
    return paired.versionToken;
  }

  // One FIFO for Project presentation. Cancellation physically removes work
  // which has not entered the lane. An admitted operation belongs to its own
  // generation even when a successor is waiting for the same renderer.
  function nextOperation() {
    const next = queued.values().next();
    if (next.done) {
      laneActive = false;
      return;
    }
    queued.delete(next.value);
    next.value();
  }

  function enqueue(operation, current, source) {
    const signal = current?.signal;
    return new Promise((resolve, reject) => {
      function cancel() {
        queued.delete(start);
        resolve(null);
      }
      function start() {
        signal?.removeEventListener('abort', cancel);
        const result = Promise.resolve().then(operation);
        if (current) current.admitted = {result, source};
        result.then(resolve, reject).then(() => {
          if (current) current.admitted = null;
          nextOperation();
        });
      }
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener('abort', cancel, {once: true});
      queued.add(start);
      if (!laneActive) {
        laneActive = true;
        Promise.resolve().then(nextOperation);
      }
    });
  }

  // The PRIVATE read path: the version-aware read, the descriptor handed to
  // discovery unchanged, and the token carried beside the presentation for the
  // pairing done by open/refresh. Never public: a browse-obtained token would be
  // a second, unpaired token source.
  async function browseWithToken(subject, {authority = null} = {}, signal) {
    const required = requireProjectSubject(subject);
    const read = await whileActive(signal, () => adapter.readProject({
      imageId: required.imageId,
      projectId: required.projectId,
      authority,
    }));
    if (signal?.aborted || read === GENERATION_CANCELLED) return null;
    // Shape only (presence + string-ness): the token is never interpreted here.
    if (!read || typeof read !== 'object' || !read.descriptor || typeof read.descriptor !== 'object'
        || typeof read.versionToken !== 'string' || read.versionToken.length === 0) {
      throw new TypeError('adapter.readProject must return {descriptor, versionToken} (the version-aware Images Project read)');
    }
    const {descriptor: project, versionToken} = read;
    const discovery = presentationRegistry.discover(required, {project});
    const presentation = exactProjectPresentation({subject: required, ...discovery});
    return Object.freeze({presentation, failures: discovery.failures, versionToken});
  }

  /** Public: the presentation and discovery failures only — token-free. */
  async function browse(subject, options = {}) {
    const {presentation, failures} = await browseWithToken(subject, options);
    return Object.freeze({presentation, failures});
  }

  // Lower Project reads may never settle. Detach this wait on either outcome
  // so a long-lived generation accumulates no reactions on its stop fence.
  async function whileActive(signal, start) {
    if (!signal) return start();
    if (signal.aborted) return GENERATION_CANCELLED;
    let abort;
    const cancelled = new Promise(resolve => {
      abort = () => resolve(GENERATION_CANCELLED);
      signal.addEventListener('abort', abort, {once: true});
    });
    try {
      return await Promise.race([start(), cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  function newGeneration() {
    const controller = new AbortController();
    return {signal: controller.signal, stop: () => controller.abort()};
  }

  async function closeProjectView() {
    if (!projectViewOpen) return;
    try {
      await compositor.closeView(PROJECT_VIEW_ID);
    } finally {
      projectViewOpen = false;
    }
  }

  // Replacements share one unconditional logical cleanup even when every
  // waiting startup has already been cancelled behind an admitted renderer.
  function scheduleViewClose() {
    if (!queuedViewClose) {
      queuedViewClose = enqueue(closeProjectView);
      const release = () => { queuedViewClose = null; };
      queuedViewClose.then(release, release);
    }
    return queuedViewClose;
  }

  // Open, explicit refresh, edit reconciliation and live invalidations all
  // pass through the same lane and the same post-presentation token check.
  async function readAndPresent(current, subject, authority, viewDescriptor, operation) {
    const {signal} = current;
    if (signal.aborted) return null;
    try {
      const result = await browseWithToken(subject, {authority}, signal);
      if (signal.aborted) return null;
      const {presentation, failures, versionToken} = result;
      const descriptor = toPresentationDescriptor(presentation);
      if (viewDescriptor !== undefined) {
        try {
          await compositor.openView({viewId: PROJECT_VIEW_ID, viewDescriptor, presentationDescriptor: descriptor});
        } catch (error) {
          // A failed attach can leave a lost logical view.
          if (compositor.viewStatus?.(PROJECT_VIEW_ID) != null) {
            try { await compositor.closeView(PROJECT_VIEW_ID); } catch (cleanup) {
              throw new AggregateError([error, cleanup], 'Project open and view cleanup failed', {cause: error});
            }
          }
          throw error;
        }
        projectViewOpen = true;
        if (signal.aborted) {
          await closeProjectView();
          return null;
        }
        activeSubject = subject;
      } else {
        await compositor.presentOn(PROJECT_VIEW_ID, descriptor);
        if (signal.aborted) return null;
      }
      pairProjectToken({subject, presentationDescriptor: descriptor, generation: current, versionToken});
      return Object.freeze({viewId: PROJECT_VIEW_ID, presentationDescriptor: descriptor, failures});
    } catch (error) {
      if (generation === current) clearProjectToken();
      if (signal.aborted && compositor.refusedByDestruction?.(error)) return null;
      current.fail?.(error, operation);
      throw error;
    }
  }

  function refresh({authority = null} = {}) {
    const subject = activeSubject;
    if (!subject) throw new TypeError('refresh requires an active Project');
    // A stopped live view may be recovered by an explicit authorized reread.
    if (generation.signal.aborted) generation = newGeneration();
    const current = generation;
    const operation = Symbol('Project explicit refresh');
    return enqueue(() => readAndPresent(current, subject, authority, undefined, operation), current, operation);
  }

  function validateLive(live) {
    if (typeof live?.openObservation !== 'function') {
      throw new TypeError('Live Project open requires a bound openObservation');
    }
    if (typeof live.signal?.aborted !== 'boolean'
        || typeof live.signal.addEventListener !== 'function'
        || typeof live.signal.removeEventListener !== 'function') {
      throw new TypeError('Live Project open requires an AbortSignal');
    }
    for (const callback of [live.onUpdate, live.onError]) {
      if (callback !== undefined && typeof callback !== 'function') {
        throw new TypeError('Live Project callbacks must be functions');
      }
    }
  }

  // Physical lease retirements can outlive a generation (including a late
  // handoff from an opener). Replacement and close join them independently
  // of the cancellable read lane. Each retired generation owns its errors.
  const retirements = new Set();
  const retirementWaiters = new Set();

  function waitForRetirements(signal) {
    if (retirements.size === 0 || signal?.aborted) return Promise.resolve([]);
    const pending = new Set(retirements);
    const errors = [];
    return new Promise(resolve => {
      function finish() {
        retirementWaiters.delete(settled);
        signal?.removeEventListener('abort', finish);
        resolve(errors);
      }
      function settled(receipt, failure) {
        if (!pending.delete(receipt)) return;
        if (failure) errors.push(failure.error);
        if (pending.size === 0) finish();
      }
      retirementWaiters.add(settled);
      signal?.addEventListener('abort', finish, {once: true});
    });
  }

  function open(subject, {authority = null, viewDescriptor = {kind: 'canvas', width: 64, height: 64}, live} = {}) {
    const required = requireProjectSubject(subject);
    if (live !== undefined) validateLive(live);
    const previous = generation;
    const retainView = live !== undefined && previous?.signal.aborted && projectViewOpen && !queuedViewClose
      && sameProjectSubject(activeSubject, required) && compositor.liveView(PROJECT_VIEW_ID) !== null;
    previous?.reserveRetirement?.();
    if (!retainView) activeSubject = null;
    clearProjectToken();
    closure = null;
    const current = generation = newGeneration();
    const viewClosed = retainView ? null : scheduleViewClose();

    function openInLane(acquire, operation) {
      return enqueue(async () => {
        await viewClosed;
        await waitForRetirements(current.signal);
        if (acquire) await whileActive(current.signal, acquire);
        return readAndPresent(current, required, authority, retainView ? undefined : viewDescriptor, operation);
      }, current, operation);
    }
    // Publish the replacement and enqueue its work before retiring the old
    // lease. An abort listener or lease.stop may synchronously open or close.
    const result = live === undefined ? openInLane() : observeGeneration(current, required, authority, live, openInLane);
    previous?.stop();
    return result;
  }

  function observeGeneration(current, subject, authority, live, openInLane) {
    const {signal} = current;
    const abort = current.stop;
    let opening, handoff, lease, iterator, receipt, leaseDone, retirement, settleRetirement, admitted;
    const leaseReceipt = Symbol('Project lease completion');
    const retirementFailures = [];
    let operation = Symbol('Project initial presentation');
    let failure, reporting;

    function fail(error, source) {
      if (signal.aborted) return;
      failure = {error, source};
      stop();
      // Report even while the Compositor is draining a previously admitted
      // presentation. The stable done receipt owns the reporting outcome.
      reporting = Promise.resolve().then(() => live.onError?.(error));
      reporting.catch(() => {});
    }
    current.fail = fail;

    function acquire() {
      opening = Promise.resolve().then(async () => {
        if (signal.aborted) return;
        handoff = await live.openObservation({imageId: subject.imageId, signal});
        receipt = handoff?.done;
        if (typeof receipt?.then !== 'function') throw new TypeError('Invalid Project observation retirement receipt');
        const done = Promise.resolve(receipt);
        done.catch(() => {}); // Even a malformed handoff can already be rejecting.
        if (typeof handoff.stop !== 'function' || typeof handoff.cursor !== 'string' || !handoff.cursor
            || typeof handoff.changes?.[Symbol.asyncIterator] !== 'function') {
          throw new TypeError('Invalid Project observation lease');
        }
        iterator = handoff.changes[Symbol.asyncIterator]();
        if (typeof iterator?.next !== 'function') throw new TypeError('Invalid Project observation iterator');
        lease = handoff;
        leaseDone = done;
        // Monitor the lease immediately, including while any read is held.
        leaseDone.then(
          () => fail(new ProjectPresentationError('Project observation ended unexpectedly')),
          error => fail(error, leaseReceipt),
        );
      });
      return opening;
    }

    async function retire() {
      if (!lease && opening) await opening.catch(() => {});
      try {
        if (!lease) {
          // A malformed handoff has no retirement contract. Try its available
          // cleanup once and observe late failure without retaining the lane.
          if (typeof handoff?.stop === 'function') Promise.resolve(handoff.stop()).catch(() => {});
        } else {
          const stopped = lease.stop();
          if (stopped !== receipt && stopped !== leaseDone) await stopped;
        }
      } catch (error) { retirementFailures.push({source: 'lease.stop', error}); }
      try { await leaseDone; } catch (error) {
        retirementFailures.push({source: leaseReceipt, error});
      }
      const errors = retirementFailures.map(failure => failure.error);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Project lease stop and receipt failed', {cause: errors[0]});
    }

    function reserveRetirement() {
      if (retirement) return;
      admitted = current.admitted;
      retirement = new Promise(resolve => { settleRetirement = resolve; });
      retirements.add(retirement);
      function settled(failure) {
        retirements.delete(retirement);
        for (const waiter of retirementWaiters) waiter(retirement, failure);
      }
      retirement.then(() => settled(), error => settled({error}));
    }
    function stop() {
      if (signal.aborted) return;
      // The reservation must be visible to any open/close invoked by abort
      // or lease.stop. Its one observer serves detachable successor waits.
      reserveRetirement();
      if (generation === current) clearProjectToken();
      live.signal.removeEventListener('abort', stop);
      abort();
      settleRetirement(retire());
    }
    current.reserveRetirement = reserveRetirement;
    current.stop = stop;
    const initial = openInLane(acquire, operation);
    if (live.signal.aborted) stop();
    else live.signal.addEventListener('abort', stop, {once: true});

    const ready = whileActive(signal, () => initial).then(result => {
      if (signal.aborted) {
        if (failure) throw failure.error;
        const error = new Error('Project opening stopped');
        error.name = 'AbortError';
        throw error;
      }
      return result;
    });
    ready.catch(() => {});

    async function consume() {
      await initial;
      if (signal.aborted) return;
      while (!signal.aborted) {
        let item;
        try { item = await whileActive(signal, () => iterator.next()); } catch (error) {
          // A terminal lease also wakes its waiting iterator. The monitored
          // receipt owns the lease failure, including when a next() was pending.
          if (failure?.source === leaseReceipt) return;
          throw error;
        }
        if (signal.aborted) return;
        if (item.done) throw new ProjectPresentationError('Project observation ended unexpectedly');
        // ProjectDescriptor exposes no backing member identities. Every
        // visible change requires a fresh authorized read of the Project.
        operation = Symbol('Project update presentation');
        const result = await enqueue(() => readAndPresent(current, subject, authority, undefined, operation), current, operation);
        if (signal.aborted) return;
        if (live.onUpdate) await whileActive(signal, () => live.onUpdate(result.presentationDescriptor, item.value));
      }
    }

    async function run() {
      const errors = [];
      try {
        await consume();
      } catch (error) {
        if (!signal.aborted) fail(error, operation);
        else if (failure?.source !== operation) errors.push(error);
      }
      stop();
      if (failure) {
        errors.unshift(failure.error);
        try { await reporting; } catch (error) { errors.push(error); }
      }
      try { await retirement; } catch {
        for (const retired of retirementFailures) {
          if (retired.source !== failure?.source) errors.push(retired.error);
        }
      }
      if (admitted) {
        try { await admitted.result; } catch (error) {
          if (admitted.source !== operation && admitted.source !== failure?.source) errors.push(error);
        }
      }
      if (failure && errors.length === 1) recoverableProjectReceipts.add(done);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Project observation and retirement failed', {cause: errors[0]});
    }

    const done = run();
    done.catch(() => {});
    return Object.freeze({ready, stop, done});
  }

  function close() {
    if (closure) return closure;
    // Publish one close receipt before synchronous retirement callbacks run.
    const previous = generation;
    previous?.reserveRetirement?.();
    generation = null;
    activeSubject = null;
    clearProjectToken();
    const retirementsDone = waitForRetirements();
    const closing = scheduleViewClose();
    const result = closure = (async () => {
      const errors = [];
      try { await closing; } catch (error) { errors.push(error); }
      errors.push(...await retirementsDone);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Project view and lease closure failed', {cause: errors[0]});
    })();
    previous?.stop();
    return result;
  }

  return Object.freeze({
    browse,
    open,
    refresh,
    close,
    resolveItem: resolveProjectMemberTarget,
    resolveField: resolveProjectField,
    tokenFor,
    activeSubject: () => activeSubject,
    viewId: PROJECT_VIEW_ID,
  });
}

export {
  PROJECT_PRESENTATION_KIND,
  PROJECT_SUBJECT_KIND,
  PROJECT_VIEW_ID,
  ProjectPresentationError,
  createProjectBrowser,
  createProjectPresentationProvider,
  createProjectSubject,
  resolveProjectField,
  resolveProjectMemberTarget,
};

export default {
  createProjectBrowser,
  createProjectPresentationProvider,
  createProjectSubject,
  resolveProjectField,
  resolveProjectMemberTarget,
};
