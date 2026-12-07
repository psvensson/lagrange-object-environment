import assert from 'node:assert/strict';
import test from 'node:test';
import {createHook} from 'node:async_hooks';
import {controlledObservation} from './support/controlled-observation.js';

import {createCompositor, createFakeRendererAdapter, RendererResourceLostError} from '../src/index.js';
import {Perspective, Presentation} from '../src/model.js';
import {createPresentationRegistry} from '../src/presentation-registry.js';
import {
  PROJECT_VIEW_ID,
  ProjectPresentationError,
  createProjectBrowser,
  createProjectPresentationProvider,
  createProjectSubject,
  resolveProjectMemberTarget,
} from '../src/project-browser.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

function project(projectId, name, members = []) {
  return Object.freeze({
    format: 'lagrange-project/v1', projectId, name, namespace: null,
    members: Object.freeze(members),
  });
}

function ref(imageId, objectId) {
  return Object.freeze({kind: 'ref', imageId, objectId});
}

// The version-aware read's shape: {descriptor, versionToken}. Tokens here are
// opaque strings; the browser must never interpret them.
let tokenSeq = 0;
const read = (descriptor, versionToken = `tok-${++tokenSeq}`) => ({descriptor, versionToken});

function fakeCompositor() {
  const views = new Map();
  const calls = [];
  return Object.freeze({
    liveView(viewId) {
      const view = views.get(viewId);
      return view ? {viewId, presentationDescriptor: view.presentationDescriptor} : null;
    },
    durableIntent() {
      return [...views.entries()].map(([viewId, view]) => ({viewId, viewDescriptor: view.viewDescriptor, presentationDescriptor: view.presentationDescriptor}));
    },
    async openView({viewId, viewDescriptor, presentationDescriptor}) {
      if (views.has(viewId)) throw new TypeError(`duplicate view ${viewId}`);
      views.set(viewId, {viewDescriptor, presentationDescriptor});
      calls.push({kind: 'open', viewId, presentationDescriptor});
      return viewId;
    },
    async presentOn(viewId, presentationDescriptor) {
      const view = views.get(viewId);
      if (!view) throw new TypeError(`missing view ${viewId}`);
      view.presentationDescriptor = presentationDescriptor;
      calls.push({kind: 'present', viewId, presentationDescriptor});
    },
    async closeView(viewId) {
      if (!views.has(viewId)) throw new TypeError(`missing view ${viewId}`);
      views.delete(viewId);
      calls.push({kind: 'close', viewId});
    },
    viewStatus: (viewId) => views.has(viewId) ? 'live' : null,
    descriptor: (viewId) => views.get(viewId)?.presentationDescriptor ?? null,
    calls: () => [...calls],
  });
}

function registryWithProjectProvider() {
  const registry = createPresentationRegistry();
  registry.register(createProjectPresentationProvider());
  return registry;
}

const subject = createProjectSubject({imageId: 'img', projectId: 'p'});

function projectFixture(readProject, compositor = fakeCompositor()) {
  const adapter = {projectWritableFields: ['name'], readProject};
  const browser = createProjectBrowser({adapter, compositor, presentationRegistry: registryWithProjectProvider()});
  return {browser, compositor};
}

function liveOptions(feed, callbacks = {}) {
  return {openObservation: () => feed.lease, signal: new AbortController().signal, ...callbacks};
}

test('Project provider preserves the canonical descriptor and identity includes Image + Project', async () => {
  const canonical = project('same', 'A', [
    Object.freeze({key: 'member/a', role: 'source', target: ref('b', 'target')}),
  ]);
  const adapter = {
    projectWritableFields: ['name'], readProject: async () => read(canonical),
  };
  const browser = createProjectBrowser({
    adapter, presentationRegistry: registryWithProjectProvider(), compositor: fakeCompositor(),
  });

  const a = createProjectSubject({imageId: 'a', projectId: 'same'});
  const result = await browser.browse(a, {authority: Object.freeze({opaque: true})});
  assert.equal(result.presentation.context.project, canonical,
    'the Images-owned canonical descriptor is retained by identity, never copied');
  assert.equal(result.presentation.subject.imageId, 'a');

  const provider = createProjectPresentationProvider();
  const inB = provider.present(createProjectSubject({imageId: 'b', projectId: 'same'}), {project: canonical});
  assert.notEqual(result.presentation.id, inB.id,
    'same Project id in different Images must not alias presentation identity');
});

test('ProjectBrowser alone enforces exact-one Project presentation selection and surfaces provider failures', async () => {
  const subject = createProjectSubject({imageId: 'img', projectId: 'p'});
  const canonical = project('p', 'P');
  const adapter = {projectWritableFields: ['name'], readProject: async () => read(canonical)};

  const none = createPresentationRegistry();
  none.register({id: 'broken-project', present() { throw new Error('provider broke'); }});
  const noBrowser = createProjectBrowser({adapter, presentationRegistry: none, compositor: fakeCompositor()});
  await assert.rejects(
    noBrowser.browse(subject),
    (error) => error instanceof ProjectPresentationError
      && error.failures.length === 1 && /no Project presentation/.test(error.message),
  );

  const ambiguous = createPresentationRegistry();
  ambiguous.register(createProjectPresentationProvider());
  ambiguous.register({
    id: 'second-project',
    present(candidate, context) {
      return new Presentation({
        id: 'second', subject: candidate, kind: 'project', context: {project: context.project}, state: {},
      });
    },
  });
  const ambiguousBrowser = createProjectBrowser({
    adapter, presentationRegistry: ambiguous, compositor: fakeCompositor(),
  });
  await assert.rejects(
    ambiguousBrowser.browse(subject),
    (error) => error instanceof ProjectPresentationError && /ambiguous/.test(error.message),
  );
});

test('Project member resolver uses the current descriptor index while stable key remains member identity', () => {
  const first = ref('a', 'old');
  const retargeted = ref('b', 'new');
  const descriptor = (target) => ({
    kind: 'project',
    parameters: {project: project('p', 'P', [{key: 'stable-key', role: 'source', target}])},
  });

  assert.equal(resolveProjectMemberTarget(descriptor(first), 0), first);
  assert.equal(resolveProjectMemberTarget(descriptor(retargeted), 0), retargeted,
    'a fresh descriptor with the same durable key resolves its new cross-Image target');
  for (const stale of [-1, 1, 0.5, 'stable-key', null]) {
    assert.equal(resolveProjectMemberTarget(descriptor(first), stale), null);
  }
});

test('anchoring a live generation before its first read replays a write during startup', async () => {
  const held = deferred(), started = deferred(), updated = deferred();
  const feed = controlledObservation();
  const authority = {};
  let reads = 0, anchored = false;
  const {browser, compositor} = projectFixture(async options => {
    assert.equal(options.authority, authority);
    if (++reads === 1) return read(project('p', 'Static'), 'static');
    if (reads === 2) {
      started.resolve();
      const snapshot = read(project('p', 'Before write'), 'before');
      await held.promise;
      return snapshot;
    }
    return read(project('p', 'After write'), 'after');
  });
  const staticallyOpened = await browser.open(subject, {authority});
  const handle = browser.open(subject, {authority, live: liveOptions(feed, {
    openObservation(request) {
      assert.deepEqual(Object.keys(request).sort(), ['imageId', 'signal']);
      assert.equal(request.imageId, subject.imageId);
      anchored = true;
      return feed.lease;
    },
    onUpdate(descriptor, change) { updated.resolve({descriptor, change}); },
  })});
  assert.ok(Object.isFrozen(handle));
  assert.deepEqual(Object.keys(handle).sort(), ['done', 'ready', 'stop']);
  assert.equal(browser.tokenFor(staticallyOpened.presentationDescriptor), null);
  await started.promise;
  assert.equal(anchored, true, 'the write during the read must be after the anchor');
  const write = {kind: 'object.put', objectId: 'unrelated-readable-record'};
  feed.emit(write);
  held.resolve();
  const initial = await handle.ready;
  assert.equal(initial.presentationDescriptor.parameters.project.name, 'Before write');
  const {descriptor, change} = await updated.promise;
  assert.equal(change, write);
  assert.equal(descriptor, compositor.liveView(PROJECT_VIEW_ID).presentationDescriptor);
  assert.equal(descriptor.parameters.project.name, 'After write');
  assert.equal(browser.tokenFor(descriptor), 'after');
  assert.equal(browser.tokenFor(initial.presentationDescriptor), null);
  handle.stop();
  await handle.done;
});

test('follow rereads and explicit refresh share one lane, so the later explicit refresh wins', async () => {
  const held = deferred(), started = deferred();
  const feed = controlledObservation();
  let reads = 0;
  const {browser, compositor} = projectFixture(async () => {
    if (++reads === 2) {
      started.resolve();
      await held.promise;
      return read(project('p', 'follow-old'));
    }
    return read(project('p', reads === 1 ? 'open' : 'explicit-new'));
  });
  const handle = browser.open(subject, {live: liveOptions(feed)});
  await handle.ready;
  feed.emit({kind: 'object.put'});
  await started.promise;
  const explicit = browser.refresh();
  held.resolve();
  await explicit;
  assert.deepEqual(compositor.calls().filter(c => c.kind === 'present')
    .map(c => c.presentationDescriptor.parameters.project.name), ['follow-old', 'explicit-new']);
  handle.stop();
  await handle.done;
});

for (const replacement of ['refresh after stop', 'successful replacement', 'denied replacement']) {
  test(`${replacement} can finish while the old live read is still held`, async () => {
    const held = deferred(), started = deferred();
    const feed = controlledObservation();
    let reads = 0, updates = 0;
    const {browser, compositor} = projectFixture(async ({projectId}) => {
      if (++reads === 2) {
        started.resolve();
        return held.promise;
      }
      if (projectId === 'denied') throw new Error('denied');
      return read(project(projectId, `read ${reads}`), `token ${reads}`);
    });
    const handle = browser.open(subject, {live: liveOptions(feed, {onUpdate() { updates++; }})});
    const old = await handle.ready;
    feed.emit({kind: 'object.put'});
    await started.promise;
    let next;
    if (replacement === 'refresh after stop') {
      handle.stop();
      next = browser.refresh();
    } else {
      const projectId = replacement === 'denied replacement' ? 'denied' : 'other';
      next = browser.open(createProjectSubject({imageId: 'other-image', projectId}));
      assert.equal(browser.activeSubject(), null);
    }
    assert.equal(browser.tokenFor(old.presentationDescriptor), null);
    const expected = replacement === 'denied replacement'
      ? await assert.rejects(next, /denied/).then(() => null) : (await next).presentationDescriptor;
    await handle.done;
    assert.equal(feed.stopped(), true);
    assert.equal(compositor.descriptor(PROJECT_VIEW_ID), expected);
    if (expected) assert.equal(browser.tokenFor(expected), 'token 3');
    const before = compositor.calls();
    held.resolve(read(project('p', 'stale')));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(compositor.calls(), before);
    assert.equal(updates, 0);
  });
}

test('close fences a held acquisition, retires a late lease, and waits for its receipt', async () => {
  const opening = deferred(), began = deferred(), retiring = deferred(), acknowledged = deferred();
  const feed = controlledObservation(() => { retiring.resolve(); return acknowledged.promise; });
  let reads = 0;
  const {browser, compositor} = projectFixture(() => { reads++; return read(project('p', 'P')); });
  const handle = browser.open(subject, {live: liveOptions(feed, {
    openObservation({signal}) { began.resolve(signal); return opening.promise; },
  })});
  const signal = await began.promise;
  const closed = browser.close();
  assert.equal(browser.close(), closed);
  assert.equal(signal.aborted, true);
  await assert.rejects(handle.ready, {name: 'AbortError'});
  let closedAlready = false;
  closed.then(() => { closedAlready = true; });
  opening.resolve(feed.lease);
  await retiring.promise;
  assert.equal(closedAlready, false);
  acknowledged.resolve();
  await Promise.all([closed, handle.done]);
  assert.equal(reads, 0);
  assert.deepEqual(compositor.calls(), []);
});

test('close during the anchored initial read releases the lane before the lower read settles', async () => {
  const held = deferred(), started = deferred();
  const feed = controlledObservation();
  const {browser, compositor} = projectFixture(() => { started.resolve(); return held.promise; });
  const handle = browser.open(subject, {live: liveOptions(feed)});
  await started.promise;
  const closed = browser.close();
  assert.equal(feed.stopped(), true);
  await assert.rejects(handle.ready, {name: 'AbortError'});
  await Promise.all([closed, handle.done]);
  held.reject(new Error('late read'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(compositor.calls(), []);
});

for (const stage of ['initial', 'refresh']) {
  for (const outcome of ['reject', 'exhaust']) {
    test(`lease receipt can ${outcome} independently during a held ${stage} read`, async () => {
      const held = deferred(), started = deferred(), receipt = deferred();
      const feed = controlledObservation();
      const failure = Object.assign(new Error('independent transport failure'), {name: 'AbortError'});
      const reported = [];
      let reads = 0;
      const {browser, compositor} = projectFixture(({projectId}) => {
        if (++reads === (stage === 'initial' ? 1 : 2)) {
          started.resolve();
          return held.promise;
        }
        return read(project(projectId, projectId), projectId);
      });
      const handle = browser.open(subject, {live: liveOptions(feed, {
        openObservation: () => ({...feed.lease, done: receipt.promise}),
        onError: error => reported.push(error),
      })});
      let old;
      if (stage === 'refresh') {
        old = (await handle.ready).presentationDescriptor;
        feed.emit({kind: 'object.put'});
      }
      await started.promise;
      if (outcome === 'reject') receipt.reject(failure);
      else receipt.resolve();
      const check = outcome === 'reject' ? error => error === failure : /ended unexpectedly/;
      if (stage === 'initial') await assert.rejects(handle.ready, check);
      await assert.rejects(handle.done, check);
      assert.equal(reported.length, 1);
      if (outcome === 'reject') assert.equal(reported[0], failure);
      if (old) assert.equal(browser.tokenFor(old), null);
      assert.equal(feed.stopped(), true);
      const replacement = await browser.open(createProjectSubject({imageId: 'img', projectId: 'new'}));
      held.reject(new Error('late failure'));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(compositor.descriptor(PROJECT_VIEW_ID), replacement.presentationDescriptor);
      assert.equal(browser.tokenFor(replacement.presentationDescriptor), 'new');
      assert.equal(reported.length, 1);
    });
  }
}

for (const stage of ['openView', 'presentOn']) {
  test(`external abort fences immediately while done and close join admitted ${stage}`, async () => {
    const held = deferred(), started = deferred(), controller = new AbortController();
    const base = fakeCompositor(), feed = controlledObservation();
    const compositor = {...base, async [stage](...args) {
      started.resolve();
      await held.promise;
      return base[stage](...args);
    }};
    const {browser} = projectFixture(() => read(project('p', 'P')), compositor);
    let updates = 0;
    const handle = browser.open(subject, {live: liveOptions(feed, {
      signal: controller.signal, onUpdate() { updates++; },
    })});
    if (stage === 'presentOn') {
      await handle.ready;
      feed.emit({kind: 'object.put'});
    }
    await started.promise;
    controller.abort();
    assert.equal(feed.stopped(), true);
    assert.equal(browser.tokenFor(base.descriptor(PROJECT_VIEW_ID)), null);
    if (stage === 'openView') await assert.rejects(handle.ready, {name: 'AbortError'});
    const closing = browser.close();
    let closed = false, done = false;
    closing.then(() => { closed = true; });
    handle.done.then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    assert.equal(closed, false);
    held.resolve();
    await Promise.all([closing, handle.done]);
    assert.equal(base.descriptor(PROJECT_VIEW_ID), null);
    assert.equal(updates, 0);
  });
}

test('independent read failure and reporting/retirement failures stay observable', async () => {
  const readFailure = Object.assign(new Error('read aborted independently'), {name: 'AbortError'});
  const reportFailure = new Error('report failed'), stopFailure = new Error('retire failed');
  const feed = controlledObservation(() => { throw stopFailure; });
  const {browser} = projectFixture(() => { throw readFailure; });
  const reported = [];
  const handle = browser.open(subject, {live: liveOptions(feed, {
    onError(error) { reported.push(error); throw reportFailure; },
  })});
  await assert.rejects(handle.ready, e => e === readFailure);
  await assert.rejects(handle.done, e => e instanceof AggregateError && e.cause === readFailure
    && e.errors[0] === readFailure && e.errors[1] === reportFailure && e.errors[2] === stopFailure);
  assert.deepEqual(reported, [readFailure]);
});

test('a failed live update callback reports once and retires its Project lease', async () => {
  const feed = controlledObservation(), failure = new Error('update callback failed');
  const reported = [];
  const {browser, compositor} = projectFixture(() => read(project('p', 'P')));
  const handle = browser.open(subject, {live: liveOptions(feed, {
    onUpdate: async () => { throw failure; },
    onError: error => reported.push(error),
  })});
  await handle.ready;
  feed.emit({kind: 'object.put'});
  await assert.rejects(handle.done, e => e === failure);
  assert.deepEqual(reported, [failure]);
  assert.equal(feed.stopped(), true);
  assert.equal(browser.tokenFor(compositor.descriptor(PROJECT_VIEW_ID)), null);
});

test('a reentrant open from an acquisition abort listener supersedes the outer replacement', async () => {
  const acknowledgement = deferred(), feed = controlledObservation(() => acknowledgement.promise);
  const nextFeed = controlledObservation();
  const ids = [];
  const {browser, compositor} = projectFixture(({projectId}) => {
    ids.push(projectId);
    return read(project(projectId, projectId), projectId);
  });
  const last = createProjectSubject({imageId: 'img', projectId: 'last'});
  let nested;
  const first = browser.open(subject, {live: liveOptions(feed, {openObservation({signal}) {
    signal.addEventListener('abort', () => { nested = browser.open(last, {live: liveOptions(nextFeed)}); }, {once: true});
    return feed.lease;
  }})});
  await first.ready;
  const superseded = browser.open(createProjectSubject({imageId: 'img', projectId: 'superseded'}),
    {live: liveOptions(controlledObservation())});
  let supersededError;
  superseded.ready.catch(error => { supersededError = error; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(supersededError?.name, 'AbortError', 'nested open fenced the superseded startup');
  assert.deepEqual(ids, ['p'], 'the nested generation joins the first physical retirement');
  acknowledgement.resolve();
  const final = await nested.ready;
  assert.equal(browser.activeSubject().projectId, 'last');
  assert.equal(compositor.descriptor(PROJECT_VIEW_ID), final.presentationDescriptor);
  assert.equal(browser.tokenFor(final.presentationDescriptor), 'last');
  await browser.close();
  await Promise.all([nested.done, first.done, superseded.done]);
  assert.equal(nextFeed.stopped(), true);
  assert.deepEqual(ids, ['p', 'last']);
});

for (const trigger of ['abort listener', 'lease stop']) {
  test(`reentrant close from ${trigger} returns the closure that joins the held retirement`, async () => {
    const held = deferred(), feed = controlledObservation(() => held.promise);
    const {browser} = projectFixture(() => read(project('p', 'P')));
    let nested;
    const handle = browser.open(subject, {live: liveOptions(feed, {openObservation({signal}) {
      if (trigger === 'abort listener') {
        signal.addEventListener('abort', () => { nested = browser.close(); }, {once: true});
        return feed.lease;
      }
      return {...feed.lease, stop() {
        nested = browser.close();
        feed.lease.stop();
      }};
    }})});
    await handle.ready;
    if (trigger === 'abort listener') assert.equal(browser.close(), nested);
    else handle.stop();
    assert.equal(browser.close(), nested);
    let joined = false;
    nested.then(() => { joined = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(joined, false);
    held.resolve();
    await Promise.all([nested, handle.done]);
    assert.equal(joined, true);
  });
}

test('the same thrown value from independent lease and admitted presentation is retained twice', async () => {
  const feed = controlledObservation(), started = deferred(), held = deferred(), reported = deferred();
  const same = new Error('one object, independent failures');
  const base = fakeCompositor();
  const {browser} = projectFixture(() => read(project('p', 'P')), {...base, async presentOn() {
    started.resolve();
    await held.promise;
    throw same;
  }});
  const handle = browser.open(subject, {live: liveOptions(feed, {onError: reported.resolve})});
  await handle.ready;
  feed.emit({kind: 'object.put'});
  await started.promise;
  feed.fail(same);
  assert.equal(await reported.promise, same);
  held.resolve();
  await assert.rejects(handle.done, e => e instanceof AggregateError && e.cause === same
    && e.errors.length === 2 && e.errors.every(error => error === same));
});

test('one initial Project read throwing NaN remains the single original failure', async () => {
  const feed = controlledObservation(), reported = [];
  const {browser} = projectFixture(() => { throw NaN; });
  const handle = browser.open(subject, {live: liveOptions(feed, {onError: error => reported.push(error)})});
  await assert.rejects(handle.ready, Number.isNaN);
  await assert.rejects(handle.done, Number.isNaN);
  assert.deepEqual(reported, [NaN]);
});

test('superseded opens detach their waits from an outstanding lease retirement', async () => {
  const held = deferred(), feed = controlledObservation(() => held.promise);
  const {browser} = projectFixture(() => read(project('p', 'P')));
  const first = browser.open(subject, {live: liveOptions(feed)});
  await first.ready;
  const pending = new Set();
  const hooks = createHook({
    init(id, type) { if (type === 'PROMISE') pending.add(id); },
    promiseResolve(id) { pending.delete(id); },
  });
  let latest;
  try {
    hooks.enable();
    latest = browser.open(subject);
    await new Promise(resolve => setImmediate(resolve));
    const baseline = pending.size;
    for (let i = 0; i < 32; i++) {
      const previous = latest;
      latest = browser.open(subject);
      assert.equal(await previous, null);
      await new Promise(resolve => setImmediate(resolve));
    }
    // Count unsettled promises, including reactions to the unacknowledged
    // lease. An allSettled per superseded request retains at least one per open.
    assert.ok(pending.size <= baseline + 2, `pending promises grew from ${baseline} to ${pending.size}`);
  } finally {
    hooks.disable();
    held.resolve();
    await latest;
    await browser.close();
    await first.done;
  }
});

test('a malformed Project lease fails before reading and cannot stall retirement', async () => {
  for (const defect of ['absent', 'done', 'stop', 'cursor', 'changes', 'next']) {
    const {browser, compositor} = projectFixture(() => assert.fail('invalid lease admitted a read'));
    const errors = [];
    let stops = 0;
    const lease = {cursor: 'opaque', changes: {[Symbol.asyncIterator]() { return {next() {}}; }},
      done: new Promise(() => {}), stop() { stops++; return new Promise(() => {}); }};
    if (defect === 'next') lease.changes = {[Symbol.asyncIterator]() { return {}; }};
    else delete lease[defect];
    const handle = browser.open(subject, {live: liveOptions(null, {
      openObservation: () => defect === 'absent' ? undefined : lease,
      onError: error => errors.push(error),
    })});
    let results;
    Promise.allSettled([handle.ready, handle.done]).then(r => { results = r; });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(results, defect + ' stranded the malformed generation');
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof TypeError);
    assert.deepEqual(results, [{status: 'rejected', reason: errors[0]}, {status: 'rejected', reason: errors[0]}]);
    assert.equal(stops, ['absent', 'stop'].includes(defect) ? 0 : 1);
    assert.deepEqual(compositor.calls(), []);
    await browser.close();
  }
});

test('a late malformed handoff after owned stop releases replacement and attempts cleanup once', async () => {
  const opening = deferred(), entered = deferred(), reports = [];
  let stops = 0, reads = 0;
  const {browser} = projectFixture(() => { reads++; return read(project('p', 'Recovered')); });
  const first = browser.open(subject, {live: liveOptions(null, {
    openObservation() { entered.resolve(); return opening.promise; }, onError: error => reports.push(error),
  })});
  await entered.promise;
  const replacement = browser.open(subject);
  await assert.rejects(first.ready, {name: 'AbortError'});
  opening.resolve({cursor: '', done: Promise.reject(new Error('malformed receipt')),
    stop() { stops++; return Promise.reject(new Error('late cleanup')); }});
  await first.done;
  assert.equal((await replacement).presentationDescriptor.parameters.project.name, 'Recovered');
  assert.equal(stops, 1);
  assert.equal(reads, 1);
  assert.deepEqual(reports, []);
  await browser.close();
});

test('a lease stop returning its rejected done receipt reports that occurrence once', async () => {
  const feed = controlledObservation(), failure = new Error('one lease receipt');
  const {browser} = projectFixture(() => read(project('p', 'P')));
  const handle = browser.open(subject, {live: liveOptions(feed, {
    openObservation: () => ({...feed.lease, stop() { return feed.lease.done; }}),
  })});
  await handle.ready;
  feed.fail(failure);
  await assert.rejects(handle.done, e => e === failure);
});

for (const stage of ['openView', 'presentOn']) {
  test(`superseded Project opens release all queued work behind an independently held ${stage}`, async () => {
    const held = deferred(), entered = deferred(), original = controlledObservation();
    const base = fakeCompositor();
    const compositor = {...base, async [stage](...args) {
      entered.resolve();
      await held.promise;
      return base[stage](...args);
    }};
    const reads = [];
    const {browser} = projectFixture(({projectId}) => {
      reads.push(projectId);
      return read(project(projectId, projectId), projectId);
    }, compositor);
    const first = browser.open(subject, {live: liveOptions(original)});
    if (stage === 'presentOn') {
      await first.ready;
      original.emit({kind: 'object.put'});
    }
    await entered.promise;
    const pending = new Set();
    const hooks = createHook({init(id, type) { if (type === 'PROMISE') pending.add(id); },
      promiseResolve(id) { pending.delete(id); }});
    let intermediateOpens = 0, firstDone = false, last;
    first.done.then(() => { firstDone = true; });
    async function retireQueued(i) {
      const queued = browser.open(subject, {authority: {i}, live: liveOptions(null, {
        openObservation() { intermediateOpens++; throw new Error('Unexpected queued acquisition'); },
      })});
      queued.stop();
      let done = false;
      queued.done.then(() => { done = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(done, true, 'a never-admitted generation must retire before the renderer releases');
      await assert.rejects(queued.ready, {name: 'AbortError'});
    }
    try {
      hooks.enable();
      await retireQueued(0);
      const baseline = pending.size;
      for (let i = 1; i <= 32; i++) await retireQueued(i);
      assert.ok(pending.size <= baseline + 2, `pending promises grew from ${baseline} to ${pending.size}`);
      assert.equal(firstDone, false, 'the generation that actually admitted the renderer still owns it');
      assert.equal(intermediateOpens, 0);
      last = browser.open(createProjectSubject({imageId: 'img', projectId: 'last'}));
    } finally {
      hooks.disable();
      held.resolve();
      await first.done;
    }
    assert.equal((await last).presentationDescriptor.subject.projectId, 'last');
    assert.deepEqual(reads, stage === 'presentOn' ? ['p', 'p', 'last'] : ['p', 'last']);
    assert.equal(browser.tokenFor(compositor.descriptor(PROJECT_VIEW_ID)), 'last');
    await browser.close();
    assert.equal(base.descriptor(PROJECT_VIEW_ID), null);
  });
}

test('unexpected iterator exhaustion retires the live view and invalidates its token', async () => {
  const feed = controlledObservation();
  const {browser} = projectFixture(() => read(project('p', 'P')));
  const handle = browser.open(subject, {live: liveOptions(feed)});
  const {presentationDescriptor} = await handle.ready;
  feed.end();
  await assert.rejects(handle.done, /ended unexpectedly/);
  assert.equal(browser.tokenFor(presentationDescriptor), null);
  assert.equal(feed.stopped(), true);
});

// ---------------------------------------------------------------------------
// okv Slice B: the TRANSIENT Project edit token, paired with the exact displayed
// descriptor + generation + subject, live-checked through the Compositor.
// ---------------------------------------------------------------------------

test('B3: after open() the token is paired with the exact displayed descriptor and is absent from every presentation/serialization sink', async () => {
  const {semanticUiForPresentation} = await import('../src/semantic-ui.js');
  const {encodePresentations} = await import('../src/perspective-projection.js');
  const canonical = project('p', 'P', [Object.freeze({key: 'k', role: 'r', target: ref('img', 't')})]);
  const adapter = {projectWritableFields: ['name'], readProject: async () => read(canonical, 'tok-SECRET-1')};
  const compositor = fakeCompositor();
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const subject = createProjectSubject({imageId: 'img', projectId: 'p'});
  const opened = await browser.open(subject);
  const displayed = compositor.liveView('project-view').presentationDescriptor;
  assert.equal(displayed, opened.presentationDescriptor, 'the Compositor holds the exact descriptor object the browser presented');
  assert.equal(browser.tokenFor(displayed), 'tok-SECRET-1', 'the token is paired with the displayed descriptor');
  assert.equal(displayed.parameters.project, canonical, 'the Images descriptor object reaches the descriptor by identity (no copy where a token could hide)');
  // Sinks: the token string must not occur anywhere a Presentation can be serialized or projected.
  const presentation = (await browser.browse(subject)).presentation;
  for (const [name, sink] of Object.entries({
    presentationJson: JSON.stringify(presentation),
    presentationKeys: JSON.stringify(Object.keys(presentation)),
    descriptorJson: JSON.stringify(displayed),
    durableIntent: JSON.stringify(compositor.durableIntent()),
    semanticUi: JSON.stringify(semanticUiForPresentation(displayed)),
  })) {
    assert.ok(!sink.includes('tok-SECRET-1'), `the token must not appear in ${name}`);
  }
  // The Perspective sink is structurally unreachable for a project Presentation
  // (non-ref subject; refs inside the context): the projection refuses it, so a
  // token could never be persisted through a Perspective even by accident.
  const perspective = new Perspective({id: 'persp', subject: ref('img', 'root'), presentations: [presentation]});
  assert.throws(() => encodePresentations(perspective), /ref|subject/i);
  // browse() is public and token-free: a browse-obtained result carries no token.
  assert.deepEqual(Object.keys(await browser.browse(subject)).sort(), ['failures', 'presentation']);
});

test('F4/B7: only the exact paired object yields a token — a structurally equal copy, a foreign re-open of project-view, and a closed view all yield null', async () => {
  const canonical = project('p', 'P');
  const adapter = {projectWritableFields: ['name'], readProject: async () => read(canonical, 'tok-1')};
  const compositor = fakeCompositor();
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const subject = createProjectSubject({imageId: 'img', projectId: 'p'});
  const {presentationDescriptor} = await browser.open(subject);
  assert.equal(browser.tokenFor(presentationDescriptor), 'tok-1');
  assert.equal(browser.tokenFor(JSON.parse(JSON.stringify(presentationDescriptor))), null, 'a structurally equal but distinct descriptor is not the paired one');
  assert.equal(browser.tokenFor(null), null);
  // A foreign re-presentation of project-view (no ProjectBrowser read): the live
  // descriptor is not the paired one -> null, and the paired one is no longer live -> null.
  const foreign = {...presentationDescriptor, parameters: {...presentationDescriptor.parameters}};
  await compositor.presentOn('project-view', foreign);
  assert.equal(browser.tokenFor(foreign), null, 'a view reconstructed without a ProjectBrowser read has no token');
  assert.equal(browser.tokenFor(presentationDescriptor), null, 'the paired descriptor is no longer what the Compositor shows');
  // Closed view: nothing is live.
  await compositor.closeView('project-view');
  assert.equal(browser.tokenFor(presentationDescriptor), null);
});

test('B4: refresh replaces descriptor AND token together; the old descriptor loses its token', async () => {
  let reads = 0;
  const adapter = {
    projectWritableFields: ['name'], readProject: async () => { reads += 1; return read(project('p', `P${reads}`), `tok-${reads}`); },
  };
  const compositor = fakeCompositor();
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const subject = createProjectSubject({imageId: 'img', projectId: 'p'});
  const first = (await browser.open(subject)).presentationDescriptor;
  assert.equal(browser.tokenFor(first), 'tok-1');
  const second = (await browser.refresh()).presentationDescriptor;
  assert.notEqual(second, first);
  assert.equal(browser.tokenFor(second), 'tok-2', 'the refreshed descriptor pairs with the token of ITS read');
  assert.equal(browser.tokenFor(first), null, 'the previous descriptor has no token');
});

test('B5/B6/F3: replacing the active Project clears the old token BEFORE the replacement read succeeds; a failed replacement leaves no usable token; a presentation the Compositor rejects is never paired', async () => {
  const gate = deferred();
  let reads = 0;
  const adapter = {
    projectWritableFields: ['name'], async readProject({projectId}) {
      reads += 1;
      if (reads === 1) return read(project('old', 'Old'), 'tok-old');
      if (reads === 2) return gate.promise; // the replacement read, gated
      throw Object.assign(new Error(`denied ${projectId}`), {name: 'AuthorityError'});
    },
  };
  const compositor = fakeCompositor();
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const oldSubject = createProjectSubject({imageId: 'img', projectId: 'old'});
  const oldDescriptor = (await browser.open(oldSubject)).presentationDescriptor;
  assert.equal(browser.tokenFor(oldDescriptor), 'tok-old');
  const replacement = browser.open(createProjectSubject({imageId: 'img', projectId: 'new'}));
  await new Promise((r) => setTimeout(r, 5)); // the replacement read is now pending on the gate
  assert.equal(browser.tokenFor(oldDescriptor), null, 'the old token is unusable the instant a replacement begins');
  gate.resolve(read(project('new', 'New'), 'tok-new'));
  const newDescriptor = (await replacement).presentationDescriptor;
  assert.equal(browser.tokenFor(newDescriptor), 'tok-new');
  assert.equal(browser.tokenFor(oldDescriptor), null);
  // Failed replacement: no usable token for anything.
  await assert.rejects(browser.open(createProjectSubject({imageId: 'img', projectId: 'denied'})), (e) => e?.name === 'AuthorityError');
  assert.equal(browser.tokenFor(newDescriptor), null);
  // F3: a descriptor the Compositor REJECTS is never paired.
  const rejecting = fakeCompositor();
  const failingCompositor = {...rejecting, openView: async () => { throw new Error('attach failed'); }};
  const browser2 = createProjectBrowser({
    adapter: {projectWritableFields: ['name'], readProject: async () => read(project('p', 'P'), 'tok-x')},
    presentationRegistry: registryWithProjectProvider(), compositor: failingCompositor,
  });
  await assert.rejects(browser2.open(createProjectSubject({imageId: 'img', projectId: 'p'})), /attach failed/);
  assert.equal(browser2.activeSubject(), null);
  assert.equal(rejecting.liveView('project-view'), null, 'the rejecting compositor admitted nothing');
  assert.equal(browser2.tokenFor(null), null, 'nothing was admitted, so nothing is paired (documentation of intent; the catch-clear + liveness carry the property)');
});

test('ATTACH LOSS with the REAL Compositor: a project view that becomes lost (its old descriptor retained by durable intent) yields no token even though nothing else changed', async () => {
  const {createCompositor} = await import('../src/compositor.js');
  const {createFakeRendererAdapter} = await import('../src/fake-renderer-adapter.js');
  const rendererAdapter = createFakeRendererAdapter();
  const compositor = createCompositor({rendererAdapter});
  const canonical = project('p', 'P');
  const adapter = {projectWritableFields: ['name'], readProject: async () => read(canonical, 'tok-live')};
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const {presentationDescriptor} = await browser.open(createProjectSubject({imageId: 'img', projectId: 'p'}));
  assert.equal(browser.tokenFor(presentationDescriptor), 'tok-live');
  // Lose the realization underneath the browser (no browser call involved).
  rendererAdapter.failNext('detachPresentation');
  await assert.rejects(compositor.presentOn('project-view', presentationDescriptor));
  assert.equal(compositor.viewStatus('project-view'), 'lost');
  assert.ok(compositor.durableIntent().some((v) => v.viewId === 'project-view' && v.presentationDescriptor === presentationDescriptor), 'durable intent still lists the lost view with the paired descriptor');
  assert.equal(browser.tokenFor(presentationDescriptor), null, 'liveness is the Compositor\'s call: a lost view has no usable token');
  await compositor.destroy();
});

test('F3 (mid-present invalidation) + B6 (failed reread): a refresh whose presentOn resolves after the generation moved pairs nothing; a denied reread clears the pair fail-closed', async () => {
  let reads = 0;
  let denyNext = false;
  const adapter = {
    projectWritableFields: ['name'], async readProject() {
      reads += 1;
      if (denyNext) throw Object.assign(new Error('denied'), {name: 'AuthorityError'});
      return read(project('p', `P${reads}`), `tok-${reads}`);
    },
  };
  const presentGate = deferred();
  const base = fakeCompositor();
  let gatePresent = false;
  const compositor = {...base, async presentOn(viewId, descriptor) { if (gatePresent) await presentGate.promise; return base.presentOn(viewId, descriptor); }};
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const subject = createProjectSubject({imageId: 'img', projectId: 'p'});
  const first = (await browser.open(subject)).presentationDescriptor;
  assert.equal(browser.tokenFor(first), 'tok-1');
  // Refresh whose presentOn is suspended; meanwhile a replacement open() moves the generation.
  gatePresent = true;
  const refreshing = browser.refresh();
  await new Promise((r) => setTimeout(r, 5));
  const replacement = browser.open(createProjectSubject({imageId: 'img', projectId: 'p'})); // same subject, NEW generation
  presentGate.resolve();
  gatePresent = false;
  const refreshed = await refreshing;
  const replaced = (await replacement).presentationDescriptor;
  assert.equal(refreshed, null, 'the stale-generation refresh reports nothing');
  assert.equal(browser.tokenFor(replaced), `tok-${reads}`, 'only the current generation pairs');
  // B6: a denied reread clears the pair even though the old descriptor stays displayed.
  denyNext = true;
  await assert.rejects(browser.refresh(), (e) => e?.name === 'AuthorityError');
  assert.equal(compositor.liveView('project-view').presentationDescriptor, replaced, 'the old descriptor is still displayed…');
  assert.equal(browser.tokenFor(replaced), null, '…but no write may build on its token');
});

test('browse() rejects an adapter that still returns a bare descriptor, or a result without a token (loud shape check)', async () => {
  for (const bad of [project('p', 'P'), {descriptor: project('p', 'P')}, {descriptor: project('p', 'P'), versionToken: ''}]) {
    const adapter = {projectWritableFields: ['name'], readProject: async () => bad};
    const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor: fakeCompositor()});
    await assert.rejects(browser.browse(createProjectSubject({imageId: 'img', projectId: 'p'})), /must return \{descriptor, versionToken\}/);
  }
});

// ---------------------------------------------------------------------------
// okv Slice C: the Project Name edit affordance — pure resolver, projector key
// agreement, and the structural guard that src/ names no Project storage.
// ---------------------------------------------------------------------------

test('resolveField is PURE over the descriptor: it indexes the threaded writable set (the same array the projector keys), never a slot; non-project, absent or out-of-range keys resolve null', async () => {
  const {resolveProjectField} = await import('../src/project-browser.js');
  const {semanticUiForPresentation} = await import('../src/semantic-ui.js');
  const canonical = project('p', 'Old');
  const adapter = {projectWritableFields: ['name'], readProject: async () => read(canonical, 'tok')};
  const compositor = fakeCompositor();
  const browser = createProjectBrowser({adapter, presentationRegistry: registryWithProjectProvider(), compositor});
  const {presentationDescriptor} = await browser.open(createProjectSubject({imageId: 'img', projectId: 'p'}));
  assert.deepEqual(presentationDescriptor.parameters.writable, ['name'], 'the affordance is threaded from the adapter');
  assert.equal(presentationDescriptor.parameters.project, canonical, 'the Images descriptor stays by identity');
  // KEY AGREEMENT: project the LIVE descriptor, read the editable field's ACTUAL
  // key out of the document, feed THAT key to the resolver — never a literal.
  const doc = semanticUiForPresentation(presentationDescriptor);
  const editable = doc.root.children.filter((c) => c.kind === 'field' && c.editable === 'text');
  assert.equal(editable.length, 1, 'exactly one editable field');
  assert.equal(editable[0].label, 'Name');
  assert.deepEqual(browser.resolveField(presentationDescriptor, editable[0].key), {field: 'name'});
  assert.equal(browser.resolveField, resolveProjectField, 'the browser exposes the module-level pure resolver');
  // Only the editable key resolves; ids/namespace/members can never produce a rename.
  for (const key of [editable[0].key + 1, 99, -1, 1.5, 'name']) assert.equal(browser.resolveField(presentationDescriptor, key), null);
  assert.equal(resolveProjectField({...presentationDescriptor, kind: 'inspector'}, 0), null, 'not a project descriptor');
  assert.equal(resolveProjectField({...presentationDescriptor, parameters: {project: canonical}}, 0), null, 'no threaded affordance -> nothing editable');
  assert.equal(resolveProjectField({...presentationDescriptor, parameters: {project: canonical, writable: ['namespace']}}, 0)?.field, 'namespace', 'the resolver reports whatever the adapter declared (it decides nothing itself)');
  // A read-only adapter: no affordance, Name is a plain field, resolver null.
  const readOnly = createProjectBrowser({adapter: {...adapter, projectWritableFields: []}, presentationRegistry: registryWithProjectProvider(), compositor: fakeCompositor()});
  const ro = (await readOnly.open(createProjectSubject({imageId: 'img', projectId: 'p'}))).presentationDescriptor;
  assert.deepEqual(ro.parameters.writable, []);
  assert.ok(!semanticUiForPresentation(ro).root.children.some((c) => c.editable), 'no editable field without the affordance');
  assert.equal(readOnly.resolveField(ro, 0), null);
  assert.throws(() => createProjectBrowser({adapter: {readProject: adapter.readProject, observe: adapter.observe}, presentationRegistry: registryWithProjectProvider(), compositor: fakeCompositor()}), /projectWritableFields/, 'a mis-wired adapter fails loudly');
});

test('STRUCTURAL GUARD: the repository-root src/ names no Images Project storage (slot ids, object-id template) and imports no Project storage helper', async () => {
  const {readdirSync, readFileSync, statSync} = await import('node:fs');
  const {resolve, dirname} = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
  const files = [];
  (function walk(dir) { for (const entry of readdirSync(dir)) { const p = resolve(dir, entry); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } })(root);
  assert.ok(files.length > 10, 'the enumerated root src/ file set must not be empty');
  assert.ok(files.every((f) => f.startsWith(root + '/')), 'scoped to the repository-root src/ only (the vendored Images bundle under hosts/linux legitimately carries these literals)');
  // Bare substrings (quote-agnostic): none of these occur legitimately in root
  // src/ (the presentation id uses 'project:'; member data has no path form).
  const forbidden = ['project-name', 'project-id', 'project-namespace', 'project-member', 'project/', '/member/', 'lagrange-project/', 'projectObjectId', 'projectMemberObjectId', 'PROJECT_SHAPE_ID', 'PROJECT_MEMBER_SHAPE_ID'];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const needle of forbidden) assert.ok(!text.includes(needle), `${file.slice(root.length)} must not contain ${needle}: Images owns Project storage; the Environment names only semantic fields`);
  }
});

for (const stage of ['createSurface', 'attachPresentation', 'presentOn', 'after-open']) {
  for (const independentFailure of [false, true]) {
    test(`native close during Project ${stage} joins its actual outcome (renderer failure ${independentFailure})`, async () => {
      const entered = deferred(), release = deferred(), fake = createFakeRendererAdapter();
      const error = new RendererResourceLostError('the compositor (Session composition) has been destroyed');
      let arm = stage !== 'presentOn';
      const held = async (method, args) => {
        const value = await fake[method](...args);
        if (arm) {
          entered.resolve();
          await release.promise;
          if (independentFailure) throw error;
        }
        return value;
      };
      const method = stage === 'createSurface' ? 'createSurface' : 'attachPresentation';
      const adapter = stage === 'after-open' ? fake : {...fake, [method]:(...args) => held(method, args)};
      const owner = createCompositor({rendererAdapter:adapter});
      const compositor = stage === 'after-open' ? {...owner, async openView(view) {
        const id = await owner.openView(view);
        entered.resolve();
        await release.promise;
        if (independentFailure) throw error;
        return id;
      }} : owner;
      const {browser} = projectFixture(() => read(project('p', 'live')), compositor);
      const feed = controlledObservation();
      const handle = browser.open(subject, {live:liveOptions(feed)});
      if (stage === 'presentOn') {
        await handle.ready;
        arm = true;
        feed.emit({kind:'object.put', objectId:'changed'});
      }
      await entered.promise;
      handle.stop();
      const closing = owner.destroy();
      let joined = false;
      handle.done.then(() => { joined = true; }, () => { joined = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(joined, false);
      release.resolve();
      if (independentFailure) await assert.rejects(handle.done, reason => reason === error);
      else await handle.done;
      await closing;
      assert.equal(fake.liveResourceCount(), 0);
    });
  }
}
