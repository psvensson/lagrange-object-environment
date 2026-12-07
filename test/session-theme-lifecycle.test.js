import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  Session, createThemeResolver, createFakeRendererAdapter, RENDERER_ADAPTER_METHODS,
  createSessionThemeLifecycle, SessionThemeCancelledError, RendererResourceLostError,
} from '../src/index.js';

import {controlledObservation} from './support/controlled-observation.js';
import {createSharedObservationFeed} from '../src/image-observation.js';

const IMAGE = 'session-theme-lifecycle';
const ref = objectId => ({kind: 'ref', imageId: IMAGE, objectId});
const text = value => ({kind: 'text', value});
const STOCK = JSON.parse(readFileSync(new URL('./fixtures/theme/stock-tokens.json', import.meta.url)));
const VIEW = {viewDescriptor: {kind: 'surface', width: 100, height: 100},
  presentationDescriptor: {kind: 'inspector', subject: ref('subject'), parameters: {}}};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

async function until(predicate, label) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(`did not reach ${label}`);
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('lifecycle did not settle while lower operation stayed held')), 5000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function fixture({directDestroy = false, wrapResolver = resolver => resolver} = {}) {
  const records = new Map(STOCK.map(token => [`token/${token.path}`, {
    slots: {format: text('environment-design-token/v1'), path: text(token.path), type: text(token.type),
      value: typeof token.value === 'number' ? {kind: 'integer', value: String(token.value)} : text(token.value)},
    indexed: [], versionToken: 'opaque',
  }]));
  records.set('root', {slots: {format: text('environment-theme/root/v1'), name: text('Root')},
    indexed: STOCK.map(token => ref(`token/${token.path}`)), versionToken: 'opaque'});
  records.set('environment/catalog', {slots: {format: text('environment-catalog/v1'), defaultTheme: ref('root')},
    indexed: [ref('root')], versionToken: 'opaque'});
  const hooks = {};
  const styles = [];
  const reports = [];
  const reads = [];
  const anchors = [];
  const observations = [];
  const order = [];
  const queue = [];
  let waiter;
  let destroyCount = 0;
  const authority = {opaque: 'caller grant'};
  const session = new Session({principal: 'descriptive principal', state: {typed: 'preserve me'}});
  const fake = createFakeRendererAdapter();
  const rendererAdapter = Object.freeze({...fake,
    setResolvedTokens(tokens) {
      order.push(tokens === null ? 'withdraw' : 'style');
      styles.push(tokens);
      return hooks.style?.(tokens);
    },
    ...(directDestroy ? {} : {async destroyAll() {
      destroyCount++;
      order.push('destroy');
      await hooks.destroy?.();
      await fake.destroyAll();
    }}),
  });
  const resolver = createThemeResolver({
    async readObject(request) {
      reads.push(request);
      const record = structuredClone(records.get(request.objectId));
      await hooks.read?.(request);
      return record;
    },
  });
  async function openObservation(request) {
    assert.deepEqual(Object.keys(request).sort(), ['imageId', 'signal']);
    const options = {...request, authority, blockId: 'observe-binding'};
    const feed = createSharedObservationFeed({intervalMs: 0, async poll(afterCursor) {
      if (!afterCursor) {
        anchors.push(options);
        await hooks.anchor?.(options);
        return {events: [], cursor: 'opaque:anchor'};
      }
      const event = queue.shift() ?? await new Promise(resolve => { waiter = resolve; });
      return {events: [event], cursor: 'opaque:high-water'};
    }});
    const lease = await feed.open({signal: request.signal});
    observations.push({options});
    request.signal.addEventListener('abort', () => order.push('stop'), {once: true});
    return Object.freeze({...lease, done: lease.done.then(() => {
      order.push('retire');
      return hooks.retire?.();
    })});
  }
  const lifecycle = createSessionThemeLifecycle({session, rendererAdapter, themeResolver: wrapResolver(resolver),
    onThemeError(error) { reports.push(error); return hooks.report?.(error); }});
  return {records, hooks, styles, reports, reads, anchors, observations, order,
    authority, session, fake, rendererAdapter, resolver, lifecycle,
    destroyCount: () => destroyCount,
    options: {selection: {kind: 'catalog-default', imageId: IMAGE}, authority,
      blockId: 'read-binding', openObservation},
    emit(objectId) {
      const event = {kind: 'object.put', objectId, cursor: 'opaque:event'};
      if (waiter) { const next = waiter; waiter = null; next(event); }
      else queue.push(event);
    },
  };
}

test('T6 publishes the canonical view methods with one follow-before-destroy operation', async () => {
  const f = fixture();
  assert.equal(f.lifecycle.compositor.destroy, f.lifecycle.close);
  assert.equal(RENDERER_ADAPTER_METHODS.length, 6);
  const id = await f.lifecycle.compositor.openView(VIEW);
  const handle = f.lifecycle.compositor.surfaceHandleForView(id);
  await f.lifecycle.start(f.options);
  assert.deepEqual(f.styles, [STOCK]);
  assert.ok(f.reads.every(read => read.authority === f.authority && read.blockId === 'read-binding'));
  assert.equal(f.anchors[0].authority, f.authority);
  assert.equal(f.anchors[0].blockId, 'observe-binding');
  assert.equal(f.observations[0].options.authority, f.authority);
  assert.equal(f.observations[0].options.blockId, 'observe-binding');
  assert.equal(f.lifecycle.compositor.surfaceHandleForView(id), handle);
  assert.deepEqual(f.session.state, {typed: 'preserve me'});

  const held = deferred();
  f.hooks.destroy = () => held.promise;
  const close = f.lifecycle.compositor.destroy();
  let closed = false;
  close.then(() => { closed = true; });
  await until(() => f.destroyCount() === 1, 'held renderer teardown');
  assert.equal(f.lifecycle.close(), close);
  assert.equal(closed, false, 'a second close cannot return before real teardown');
  await f.lifecycle.done; // follow-only completion deliberately precedes held renderer teardown
  assert.ok(f.order.indexOf('stop') < f.order.indexOf('destroy'));
  assert.ok(f.order.indexOf('retire') < f.order.indexOf('destroy'));
  held.resolve();
  await close;
  assert.equal(f.destroyCount(), 1);
  assert.equal(f.fake.liveResourceCount(), 0);
  assert.equal(f.lifecycle.close(), close);
});

test('T6 claims actual Session and adapter identities across factory instances', async () => {
  const f = fixture();
  const anotherAdapter = {...createFakeRendererAdapter(), setResolvedTokens() {}};
  const anotherSession = new Session({principal: 'another'});
  const common = {themeResolver: f.resolver, onThemeError() {}};
  assert.throws(() => createSessionThemeLifecycle({...common, session: f.session,
    rendererAdapter: anotherAdapter}), /already belongs/);
  assert.throws(() => createSessionThemeLifecycle({...common, session: anotherSession,
    rendererAdapter: f.rendererAdapter}), /already belongs/);
  // Neither rejected construction may consume its otherwise valid counterpart.
  assert.throws(() => createSessionThemeLifecycle({session: anotherSession,
    rendererAdapter: anotherAdapter, onThemeError() {}}), /ThemeResolver/);
  const other = createSessionThemeLifecycle({...common, session: anotherSession, rendererAdapter: anotherAdapter});
  await other.close();
  await f.lifecycle.close();
  assert.throws(() => createSessionThemeLifecycle({...common, session: f.session,
    rendererAdapter: {...createFakeRendererAdapter(), setResolvedTokens() {}}}), /already belongs/);
});

test('T6 teardown delegation cannot disguise an invalid actual renderer or consume its identity', async () => {
  const f = fixture();
  const session = new Session({principal: 'valid after correction'});
  const fake = createFakeRendererAdapter();
  const rendererAdapter = {...fake, setResolvedTokens() {}, destroyAll: undefined};
  const options = {session, rendererAdapter, themeResolver: f.resolver, onThemeError() {}};
  assert.throws(() => createSessionThemeLifecycle(options), /missing required method: destroyAll/);
  rendererAdapter.destroyAll = fake.destroyAll;
  const valid = createSessionThemeLifecycle(options);
  await valid.close();
  assert.equal(fake.calls().filter(call => call.method === 'destroyAll').length, 1);
  await f.lifecycle.close();
});

for (const failed of [false, true]) {
  test(`T6 close fences same-turn view requests with ${failed ? 'retired failed' : 'active'} following`, async () => {
    // The fake's REAL destroyAll runs synchronously until its returned Promise;
    // an async instrumentation wrapper would mask the old microtask race.
    const f = fixture({directDestroy: true});
    const view = await f.lifecycle.compositor.openView(VIEW);
    const original = new Error('initial Theme read denied');
    if (failed) {
      f.hooks.read = () => { throw original; };
      await assert.rejects(f.lifecycle.start(f.options), error => error === original);
      await assert.rejects(f.lifecycle.done, error => error === original);
    } else await f.lifecycle.start(f.options);
    let abortOperations;
    let abortFocusFailure;
    if (!failed) {
      f.observations[0].options.signal.addEventListener('abort', () => {
        // Abort invokes external listeners synchronously. Compositor must have
        // closed admissions before one of those listeners can reenter it.
        abortOperations = Promise.allSettled([
          f.lifecycle.compositor.openView(VIEW),
          f.lifecycle.compositor.presentOn(view, VIEW.presentationDescriptor),
        ]);
        try { f.lifecycle.compositor.focusView(view); } catch (error) { abortFocusFailure = error; }
      }, {once: true});
    }
    const before = f.fake.calls().length;
    const closing = f.lifecycle.close();
    // These requests begin AFTER close but in the SAME turn, before retirement
    // can yield. Rejection alone is insufficient: old code could dispatch a
    // create, then fail attaching and resurrect a lost view after map clearing.
    const opening = f.lifecycle.compositor.openView(VIEW);
    const presenting = f.lifecycle.compositor.presentOn(view, VIEW.presentationDescriptor);
    assert.throws(() => f.lifecycle.compositor.focusView(view), RendererResourceLostError);
    const [closed, opened, presented] = await Promise.allSettled([closing, opening, presenting]);
    assert.equal(closed.status, failed ? 'rejected' : 'fulfilled');
    if (failed) assert.equal(closed.reason, original);
    for (const result of [opened, presented]) {
      assert.equal(result.status, 'rejected');
      assert.ok(result.reason instanceof RendererResourceLostError);
    }
    if (!failed) {
      assert.ok(abortOperations, 'close synchronously reaches the observation abort listener');
      assert.ok(abortFocusFailure instanceof RendererResourceLostError);
      for (const result of await abortOperations) {
        assert.equal(result.status, 'rejected');
        assert.ok(result.reason instanceof RendererResourceLostError);
      }
    }
    assert.deepEqual(f.fake.calls().slice(before).map(call => call.method), ['destroyAll'],
      'no post-close createSurface, detachPresentation or attachPresentation may reach the adapter');
    assert.equal(f.fake.liveResourceCount(), 0);
    assert.deepEqual(f.lifecycle.compositor.durableIntent(), [], 'no lost view is reinserted after teardown');
  });
}

test('T6 duplicate start is inert and close-before-start cannot dispatch a follow', async () => {
  const f = fixture();
  await f.lifecycle.start(f.options);
  const reads = f.reads.length;
  await assert.rejects(f.lifecycle.start(f.options), TypeError);
  assert.equal(f.reads.length, reads);
  assert.equal(f.styles.length, 1);
  assert.deepEqual(f.reports, []);
  assert.equal(f.destroyCount(), 0);
  await f.lifecycle.close();
  await assert.rejects(f.lifecycle.start(f.options), TypeError);

  const idle = fixture();
  await idle.lifecycle.close();
  await idle.lifecycle.done;
  await assert.rejects(idle.lifecycle.start(idle.options), TypeError);
  assert.deepEqual(idle.anchors, []);
  assert.deepEqual(idle.styles, []);
  assert.equal(idle.destroyCount(), 1);
});

for (const stage of ['anchor', 'catalog read', 'explicit read', 'refresh read']) {
  test(`T6 close retires a held ${stage} before its lower operation is released`, async () => {
    const f = fixture();
    const held = deferred();
    let entered = false;
    const hold = () => { entered = true; return held.promise; };
    let startup;
    if (stage === 'refresh read') {
      await f.lifecycle.start(f.options);
      f.hooks.read = hold;
      f.emit('root');
    } else {
      if (stage === 'anchor') f.hooks.anchor = hold;
      else f.hooks.read = hold;
      startup = f.lifecycle.start(stage === 'explicit read'
        ? {...f.options, selection: {kind: 'explicit', themeRef: ref('root')}} : f.options);
    }
    await until(() => entered, `held ${stage}`);
    const before = {reads: f.reads.length, styles: f.styles.length};
    await bounded(f.lifecycle.close());
    if (startup) await assert.rejects(startup, SessionThemeCancelledError);
    await f.lifecycle.done;
    assert.deepEqual(f.reports, []);
    assert.equal(f.destroyCount(), 1);
    // A late lower rejection is observed but cannot start further reads/styles.
    held.reject(new Error(`late ${stage} error`));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual({reads: f.reads.length, styles: f.styles.length}, before);
    assert.deepEqual(f.reports, []);
  });
}

test('T6 an independent lower AbortError fails startup and keeps the pane until close', async () => {
  const f = fixture();
  const original = new Error('independent read abort');
  original.name = 'AbortError';
  f.hooks.read = () => { throw original; };
  const view = await f.lifecycle.compositor.openView(VIEW);
  const handle = f.lifecycle.compositor.surfaceHandleForView(view);
  await assert.rejects(f.lifecycle.start(f.options), error => error === original);
  await assert.rejects(f.lifecycle.done, error => error === original);
  assert.deepEqual(f.reports, [original]);
  assert.deepEqual(f.styles, [null]);
  assert.equal(f.lifecycle.compositor.surfaceHandleForView(view), handle);
  assert.equal(f.fake.liveResourceCount(), 1);
  assert.equal(f.destroyCount(), 0);
  await assert.rejects(f.lifecycle.close(), error => error === original);
  assert.equal(f.destroyCount(), 1);
  assert.equal(f.fake.liveResourceCount(), 0);
});

test('T6 refresh failure withdraws once, preserves views and exposes done failure', async () => {
  const f = fixture();
  const view = await f.lifecycle.compositor.openView(VIEW);
  await f.lifecycle.start(f.options);
  const original = new Error('read denied after invalidation');
  f.hooks.read = () => { throw original; };
  f.emit('token/accent');
  await assert.rejects(bounded(f.lifecycle.done), error => error === original);
  assert.deepEqual(f.reports, [original]);
  assert.deepEqual(f.styles, [STOCK, null]);
  assert.ok(f.lifecycle.compositor.liveView(view));
  assert.equal(f.destroyCount(), 0);
  await assert.rejects(f.lifecycle.compositor.destroy(), error => error === original);
  assert.equal(f.destroyCount(), 1);
});

test('T6 original, withdrawal, reporter and typed teardown failures all survive one close', async () => {
  const f = fixture();
  const original = new Error('style apply failed');
  const withdrawal = new Error('style removal failed');
  const reporter = new Error('reporter failed');
  const teardown = new Error('renderer destroy failed');
  f.hooks.style = tokens => { throw tokens === null ? withdrawal : original; };
  f.hooks.report = () => { throw reporter; };
  f.hooks.destroy = () => { throw teardown; };
  await f.lifecycle.compositor.openView(VIEW);
  let followFailure;
  await assert.rejects(f.lifecycle.start(f.options), error => {
    followFailure = error;
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors, [original, withdrawal, reporter]);
    return true;
  });
  assert.equal(f.reports.length, 1);
  assert.deepEqual(f.reports[0].errors, [original, withdrawal]);
  await assert.rejects(f.lifecycle.done, error => error === followFailure);
  const close = f.lifecycle.close();
  assert.equal(f.lifecycle.compositor.destroy(), close);
  let closeFailure;
  await assert.rejects(close, error => {
    closeFailure = error;
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors.slice(0, 3), [original, withdrawal, reporter]);
    assert.ok(error.errors[3] instanceof RendererResourceLostError);
    assert.equal(error.errors[3].cause, teardown);
    return true;
  });
  assert.equal(f.lifecycle.close(), close);
  await assert.rejects(f.lifecycle.close(), error => error === closeFailure);
  assert.equal(f.destroyCount(), 1);
  assert.deepEqual(f.lifecycle.compositor.durableIntent(), []);
});

test('T6 reporter-triggered close preserves the recorded startup failure without a wait cycle', async () => {
  const f = fixture();
  const original = new Error('initial read denied');
  let reentrant;
  f.hooks.read = () => { throw original; };
  f.hooks.report = () => { reentrant = f.lifecycle.close(); };
  await assert.rejects(bounded(f.lifecycle.start(f.options)), error => error === original);
  // Intentionally attach the consumer's close rejection handler on a later
  // turn: the supported fire-and-forget reporter must not leak a rejection.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reentrant, f.lifecycle.close());
  await assert.rejects(bounded(reentrant), error => error === original);
  await assert.rejects(f.lifecycle.done, error => error === original);
  assert.equal(f.destroyCount(), 1);
  assert.deepEqual(f.reports, [original]);
});

for (const callback of ['style', 'reporter']) {
  test(`T6 an invalid async ${callback} cannot strand retirement and its late rejection is handled`, async () => {
    const f = fixture();
    const held = deferred();
    const original = new Error('read failed');
    if (callback === 'style') {
      f.hooks.style = tokens => tokens === null ? undefined : held.promise;
    } else {
      f.hooks.read = () => { throw original; };
      f.hooks.report = () => held.promise;
    }
    let failure;
    await assert.rejects(bounded(f.lifecycle.start(f.options)), error => {
      failure = error;
      const violation = callback === 'style' ? error : error.errors[1];
      assert.ok(violation instanceof TypeError);
      assert.match(violation.message, /synchronous/);
      if (callback === 'reporter') assert.equal(error.errors[0], original);
      return true;
    });
    await assert.rejects(f.lifecycle.done, error => error === failure);
    await assert.rejects(bounded(f.lifecycle.close()), error => error === failure);
    assert.equal(f.destroyCount(), 1);
    held.reject(new Error('late unsupported callback rejection'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reports.length, 1);
  });
}

test('T6 worker retirement failure still attempts compositor destruction', async () => {
  const f = fixture();
  const original = new Error('iterator cleanup failed');
  await f.lifecycle.start(f.options);
  f.hooks.retire = () => { throw original; };
  await assert.rejects(bounded(f.lifecycle.close()), error => error === original);
  await assert.rejects(f.lifecycle.done, error => error === original);
  assert.equal(f.destroyCount(), 1);
});

test('B1 lease failure at initial style handoff reaches Session start, reporter and done intact', async () => {
  const f = fixture();
  const observation = controlledObservation();
  const failure = new Error('feed failed after accepting the initial style');
  const lease = Object.freeze({...observation.lease, changes: {
    [Symbol.asyncIterator]() {
      observation.fail(failure);
      return observation.lease.changes;
    },
  }});
  await assert.rejects(f.lifecycle.start({...f.options, openObservation: () => lease}), error => error === failure);
  await assert.rejects(f.lifecycle.done, error => error === failure);
  assert.deepEqual(f.styles, [STOCK, null]);
  assert.deepEqual(f.reports, [failure]);
  assert.ok(observation.stopped());
  await assert.rejects(f.lifecycle.close(), error => error === failure);
});

for (const reporterCloses of [false, true]) {
  test(`B1 failed initial style joins failed retirement even when reporter closes: ${reporterCloses}`, async () => {
    const f = fixture();
    const original = new Error('initial style failed');
    const cleanup = new Error('lease retirement failed');
    const held = deferred();
    let closing;
    f.hooks.style = tokens => { if (tokens !== null) throw original; };
    f.hooks.retire = () => held.promise;
    if (reporterCloses) f.hooks.report = () => { closing = f.lifecycle.close(); };
    const startup = f.lifecycle.start(f.options);
    let settled = false;
    startup.then(() => { settled = true; }, () => { settled = true; });
    await until(() => f.order.includes('retire'), 'held lease retirement');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'startup must not publish a partial failure');
    assert.deepEqual(f.reports, [original]);
    assert.deepEqual(f.styles, [STOCK, null]);
    assert.equal(f.destroyCount(), 0);
    held.reject(cleanup);
    let terminal;
    await assert.rejects(bounded(startup), error => {
      terminal = error;
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, original);
      assert.deepEqual(error.errors, [original, cleanup]);
      return true;
    });
    await assert.rejects(f.lifecycle.done, error => error === terminal);
    await assert.rejects(closing ?? f.lifecycle.close(), error => error === terminal);
    assert.equal(f.destroyCount(), 1);
    assert.equal(f.reports.length, 1);
  });
}

test('B1 clean close cancels startup promptly but still joins held lease retirement', async () => {
  const f = fixture();
  const read = deferred();
  const retirement = deferred();
  f.hooks.read = () => read.promise;
  f.hooks.retire = () => retirement.promise;
  const startup = f.lifecycle.start(f.options);
  await until(() => f.reads.length === 1, 'held initial read');
  const closing = f.lifecycle.close();
  await until(() => f.order.includes('retire'), 'held lease retirement');
  await assert.rejects(bounded(startup), SessionThemeCancelledError);
  assert.equal(f.destroyCount(), 0);
  assert.deepEqual(f.reports, []);
  retirement.resolve();
  await bounded(closing);
  await f.lifecycle.done;
  assert.equal(f.destroyCount(), 1);
  read.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.styles, []);
});

for (const hostFails of [false, true]) {
  test(`B1 initial read and lease retirement retain separate causes when host fails: ${hostFails}`, async () => {
    const f = fixture({wrapResolver: resolver => ({...resolver, followCatalogDefault(options) {
      const follow = resolver.followCatalogDefault(options);
      follow.catch(error => {
        // An observer of the public AggregateError cannot replace the original
        // read or retirement failure recorded by this attempt.
        error.errors = [];
        error.cause = 'changed by observer';
      });
      return follow;
    }})});
    const read = new AggregateError([new Error('inner')], 'Theme startup and lease retirement failed');
    const cleanup = new Error('retire');
    const withdrawal = new Error('withdraw');
    const report = new Error('report');
    const held = deferred();
    let closing;
    f.hooks.read = () => { throw read; };
    f.hooks.retire = () => held.promise;
    if (hostFails) {
      f.hooks.style = () => { throw withdrawal; };
      f.hooks.report = () => { closing = f.lifecycle.close(); throw report; };
    }

    const startup = f.lifecycle.start(f.options);
    let settled = false;
    startup.catch(() => { settled = true; });
    await until(() => f.order.includes('retire'), 'read failure awaiting retirement');
    assert.equal(settled, false);
    held.reject(cleanup);
    let terminal;
    await assert.rejects(bounded(startup), error => {
      terminal = error;
      assert.equal(error.cause, read);
      assert.deepEqual(error.errors, hostFails ? [read, withdrawal, report, cleanup] : [read, cleanup]);
      return true;
    });
    assert.equal(f.reports.length, 1);
    if (hostFails) {
      assert.equal(f.reports[0].cause, read);
      assert.deepEqual(f.reports[0].errors, [read, withdrawal]);
    } else assert.equal(f.reports[0], read);
    await assert.rejects(f.lifecycle.done, error => error === terminal);
    await assert.rejects(closing ?? f.lifecycle.close(), error => error === terminal);
  });
}

test('B1 a bootstrap error from another follow sharing the same signal stays intact', async () => {
  let otherFailure;
  const f = fixture({wrapResolver: resolver => ({...resolver, followCatalogDefault(options) {
    return resolver.followCatalogDefault({...options, async openObservation() {
      try { await resolver.followCatalogDefault(options); }
      catch (error) { otherFailure = error; throw error; }
      assert.fail('nested follow unexpectedly opened');
    }});
  }})});
  const read = new Error('nested read');
  const cleanup = new Error('nested retirement');
  f.hooks.read = () => { throw read; };
  f.hooks.retire = () => { throw cleanup; };
  await assert.rejects(f.lifecycle.start(f.options), error => error === otherFailure);
  assert.deepEqual(otherFailure.errors, [read, cleanup]);
  assert.equal(f.reports[0], otherFailure);
  await assert.rejects(f.lifecycle.done, error => error === otherFailure);
  await assert.rejects(f.lifecycle.close(), error => error === otherFailure);
});
