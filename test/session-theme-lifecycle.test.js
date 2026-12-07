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

function fixture({directDestroy = false, native = false, wrapResolver = resolver => resolver} = {}) {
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
  function setResolvedTokens(tokens) {
    order.push(tokens === null ? 'withdraw' : 'style');
    styles.push(tokens);
    return hooks.style?.(tokens);
  }
  const nativeStyle = native ? Object.freeze({
    async setResolvedTokens(tokens) { await setResolvedTokens(tokens); },
    async retire() { order.push('retire-style'); await hooks.retireStyle?.(); },
  }) : undefined;
  const rendererAdapter = Object.freeze({...fake, ...(native ? {} : {setResolvedTokens}),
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
  const lifecycle = createSessionThemeLifecycle({session, rendererAdapter, nativeStyle, themeResolver: wrapResolver(resolver),
    onThemeError(error) { reports.push(error); return hooks.report?.(error); }});
  return {records, hooks, styles, reports, reads, anchors, observations, order,
    authority, session, fake, rendererAdapter, nativeStyle, resolver, lifecycle,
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

test('native Refresh joins the healthy attempt, re-anchors and rechecks revoked reads without an event', async () => {
  const f = fixture({native: true});
  const view = await f.lifecycle.compositor.openView(VIEW);
  const handle = f.lifecycle.compositor.surfaceHandleForView(view);
  const gate = deferred();
  f.hooks.style = () => gate.promise;
  const first = f.lifecycle.start(f.options);
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first).sort(), ['done', 'ready', 'stop']);
  let ready = false;
  first.ready.then(() => { ready = true; });
  await until(() => f.styles.length === 1, 'held initial GTK acknowledgment');
  assert.equal(ready, false);
  assert.throws(() => f.lifecycle.start(f.options), /must retire/);
  gate.resolve();
  await first.ready;
  const retire = deferred();
  f.hooks.retire = () => retire.promise;
  assert.equal(first.stop(), first.done);
  assert.equal(first.stop(), first.done);
  await until(() => f.order.includes('retire'), 'healthy lease retirement');
  assert.throws(() => f.lifecycle.start(f.options), /must retire/);
  retire.resolve();
  await first.done;

  const denial = new Error('token read revoked');
  const withdrawal = deferred();
  f.hooks.read = () => { throw denial; };
  f.hooks.style = tokens => { if (tokens === null) return withdrawal.promise; };
  const failed = f.lifecycle.start(f.options);
  await until(() => f.styles.length === 2, 'real null request on fresh read');
  assert.equal(f.anchors.length, 2);
  assert.deepEqual(f.styles, [STOCK, null]);
  assert.deepEqual(f.reports, []);
  assert.throws(() => f.lifecycle.start(f.options), /must retire/);
  withdrawal.resolve();
  await assert.rejects(failed.ready, error => error === denial);
  await assert.rejects(failed.done, error => error === denial);
  assert.deepEqual(f.reports, [denial]);

  delete f.hooks.read;
  const restored = f.lifecycle.start(f.options);
  await restored.ready;
  assert.equal(f.anchors.length, 3);
  assert.deepEqual(f.styles, [STOCK, null, STOCK]);
  assert.equal(f.lifecycle.compositor.surfaceHandleForView(view), handle);
  assert.equal(f.order.includes('retire-style'), false);
  await f.lifecycle.compositor.destroy();
  await restored.done;
  assert.equal(f.order.filter(op => op === 'retire-style').length, 1);
  assert.equal(f.destroyCount(), 1);
});

for (const initial of [true, false]) {
  for (const applyFails of [false, true]) {
    test(`native lease loss during held ${initial ? 'initial' : 'refresh'} apply joins GTK, applyFails=${applyFails}`, async () => {
      const f = fixture({native: true});
      const feed = controlledObservation();
      const gtk = deferred();
      const withdraw = deferred();
      const data = new Error('lease lost');
      const style = new Error('claimed GTK call failed');
      f.hooks.style = tokens => {
        if (tokens === null) return withdraw.promise;
        if (initial || f.styles.length === 2) return gtk.promise;
      };
      const attempt = f.lifecycle.start({...f.options, openObservation: () => feed.lease});
      if (!initial) {
        await attempt.ready;
        feed.emit({kind: 'object.put', objectId: 'root'});
      }
      await until(() => f.styles.length === (initial ? 1 : 2), 'held GTK call');
      feed.fail(data);
      await until(feed.stopped, 'independent lease termination');
      assert.deepEqual(f.reports, []);
      assert.ok(!f.styles.includes(null));
      assert.throws(() => f.lifecycle.start(f.options), /must retire/);
      if (applyFails) {
        gtk.reject(style);
        let reason;
        await assert.rejects(attempt.done, error => {
          assert.deepEqual(error.errors, [data, style]);
          assert.equal(error.cause, data);
          reason = error;
          return true;
        });
        if (initial) await assert.rejects(attempt.ready, error => error === reason);
        assert.deepEqual(f.reports, []);
        assert.ok(!f.styles.includes(null));
        assert.throws(() => f.lifecycle.start(f.options), error => error === reason);
        await assert.rejects(f.lifecycle.close(), error => error === reason);
      } else {
        gtk.resolve();
        await until(() => f.styles.includes(null), 'withdrawal after actual GTK acknowledgment');
        assert.deepEqual(f.reports, []);
        withdraw.resolve();
        await assert.rejects(attempt.done, error => error === data);
        if (initial) await assert.rejects(attempt.ready, error => error === data);
        assert.deepEqual(f.reports, [data]);
        await f.lifecycle.close();
      }
      assert.equal(f.destroyCount(), 1);
    });
  }
}

for (const claimed of [true, false]) {
  test(`native close fences renderer and port, joins ${claimed ? 'claimed failure' : 'queued cancellation'}`, async () => {
    const f = fixture({native: true});
    const gtk = deferred();
    const retire = deferred();
    const teardown = deferred();
    const code = claimed ? 'apply-failed' : 'closed';
    const failure = Object.assign(new Error(code), {name: 'NativeStylePortError', code});
    f.hooks.style = () => gtk.promise;
    f.hooks.retireStyle = () => retire.promise;
    f.hooks.destroy = () => teardown.promise;
    const attempt = f.lifecycle.start(f.options);
    await until(() => f.styles.length === 1, 'queued or claimed GTK call');
    const closing = f.lifecycle.close();
    assert.equal(f.lifecycle.compositor.destroy(), closing);
    assert.equal(f.order.filter(op => op === 'retire-style').length, 1);
    assert.ok(f.order.includes('stop'));
    await assert.rejects(f.lifecycle.compositor.openView(VIEW), RendererResourceLostError);
    assert.throws(() => f.lifecycle.start(f.options), /closing/);
    const common = {themeResolver: f.resolver, onThemeError() {}};
    for (const identities of [
      {session: f.session, rendererAdapter: createFakeRendererAdapter(), nativeStyle: {...f.nativeStyle}},
      {session: new Session({principal: 'new'}), rendererAdapter: f.rendererAdapter, nativeStyle: {...f.nativeStyle}},
      {session: new Session({principal: 'new'}), rendererAdapter: createFakeRendererAdapter(), nativeStyle: f.nativeStyle},
    ]) assert.throws(() => createSessionThemeLifecycle({...common, ...identities}), /already belongs/);
    retire.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.destroyCount(), 0, 'claimed/queued setter receipt is independently joined');
    gtk.reject(failure);
    if (claimed) {
      await assert.rejects(attempt.ready, error => error === failure);
      await assert.rejects(attempt.done, error => error === failure);
    } else {
      await assert.rejects(attempt.ready, SessionThemeCancelledError);
      await attempt.done;
    }
    await until(() => f.destroyCount() === 1, 'actual renderer teardown');
    assert.deepEqual(f.reports, []);
    assert.deepEqual(f.styles, [STOCK]);
    teardown.resolve();
    if (claimed) await assert.rejects(closing, error => error === failure);
    else await closing;
  });
}

test('native failed withdrawal, follow retirement, port retirement and renderer destruction retain ordered origins', async () => {
  const f = fixture({native: true});
  const data = new Error('read');
  const withdrawal = new Error('null GTK request');
  const cleanup = new Error('independent lease retirement');
  const port = new Error('native style retirement');
  const renderer = new Error('destroy');
  f.hooks.read = () => { throw data; };
  f.hooks.style = () => { throw withdrawal; };
  f.hooks.retire = () => { throw cleanup; };
  f.hooks.retireStyle = () => { throw port; };
  f.hooks.destroy = () => { throw renderer; };
  const attempt = f.lifecycle.start(f.options);
  let reason;
  await assert.rejects(attempt.ready, error => {
    reason = error;
    assert.equal(error.cause, data);
    assert.deepEqual(error.errors, [data, withdrawal, cleanup]);
    return true;
  });
  await assert.rejects(attempt.done, error => error === reason);
  assert.throws(() => f.lifecycle.start(f.options), error => error === reason);
  assert.deepEqual(f.reports, []);
  await assert.rejects(f.lifecycle.close(), error => {
    const last = error.errors.at(-1);
    assert.ok(last instanceof RendererResourceLostError);
    assert.equal(last.cause, renderer);
    assert.deepEqual(error.errors, [data, withdrawal, cleanup, port, last]);
    assert.equal(error.cause, data);
    return true;
  });
  assert.equal(f.destroyCount(), 1);
});

test('native error reporter may close reentrantly after withdrawal and throw independently', async () => {
  const f = fixture({native: true});
  const data = new Error('denied');
  const reporter = new Error('failed to present status');
  f.hooks.read = () => { throw data; };
  let close;
  f.hooks.report = () => { close = f.lifecycle.close(); throw reporter; };
  const attempt = f.lifecycle.start(f.options);
  let reason;
  await assert.rejects(bounded(attempt.ready), error => {
    reason = error;
    assert.equal(error.cause, data);
    assert.deepEqual(error.errors, [data, reporter]);
    return true;
  });
  await assert.rejects(attempt.done, error => error === reason);
  await assert.rejects(bounded(close), error => error === reason);
  assert.deepEqual(f.reports, [data]);
  assert.equal(f.destroyCount(), 1);
});

test('native close during withdrawal joins its actual failed acknowledgment before destruction', async () => {
  const f = fixture({native: true});
  const data = new Error('denied while opening');
  const gtk = new Error('claimed withdrawal failed');
  const withdrawal = deferred();
  f.hooks.read = () => { throw data; };
  f.hooks.style = () => withdrawal.promise;
  const attempt = f.lifecycle.start(f.options);
  await until(() => f.styles.includes(null), 'held startup withdrawal');
  const closing = f.lifecycle.close();
  assert.ok(f.order.includes('retire-style'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.destroyCount(), 0);
  withdrawal.reject(gtk);
  let reason;
  await assert.rejects(attempt.ready, error => {
    reason = error;
    assert.equal(error.cause, data);
    assert.deepEqual(error.errors, [data, gtk]);
    return true;
  });
  await assert.rejects(attempt.done, error => error === reason);
  await assert.rejects(closing, error => error === reason);
  assert.deepEqual(f.reports, []);
  assert.equal(f.destroyCount(), 1);
});

test('native clean stop during held initial read permits replacement and fences late results', async () => {
  const f = fixture({native: true});
  const read = deferred();
  f.hooks.read = () => read.promise;
  const old = f.lifecycle.start(f.options);
  await until(() => f.reads.length === 1, 'held old read');
  await bounded(old.stop());
  await assert.rejects(old.ready, SessionThemeCancelledError);
  delete f.hooks.read;
  const replacement = f.lifecycle.start(f.options);
  await replacement.ready;
  read.reject(new Error('late old data failure'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.styles, [STOCK]);
  assert.deepEqual(f.reports, []);
  assert.equal(old.stop(), old.done);
  assert.throws(() => f.lifecycle.start(f.options), /must retire/);
  await f.lifecycle.close();
  await replacement.done;
});

test('native style controls must supply real operation receipts even before first follow', async () => {
  const f = fixture({native: true});
  const fake = createFakeRendererAdapter();
  const nativeStyle = {setResolvedTokens() {}, retire() {}};
  const lifecycle = createSessionThemeLifecycle({session: new Session({principal: 'port-contract'}),
    rendererAdapter: fake, nativeStyle, themeResolver: f.resolver, onThemeError() { assert.fail(); }});
  const attempt = lifecycle.start(f.options);
  let reason;
  await assert.rejects(attempt.ready, error => {
    reason = error;
    return /acknowledgment/.test(error.message);
  });
  await assert.rejects(attempt.done, error => error === reason);
  assert.throws(() => lifecycle.start(f.options), error => error === reason);
  await assert.rejects(lifecycle.close(), error =>
    error.errors[0] === reason && /acknowledgment/.test(error.errors[1].message));
  assert.equal(fake.calls().filter(call => call.method === 'destroyAll').length, 1);

  const port = new Error('lost host');
  f.hooks.retireStyle = () => { throw port; };
  await assert.rejects(f.lifecycle.close(), error => error === port);
  assert.equal(f.destroyCount(), 1);
  assert.throws(() => f.lifecycle.start(f.options), /closing/);
});

test('retired native follow callbacks cannot withdraw a restored attempt or report an old error', async () => {
  const callbacks = [];
  const f = fixture({native: true, wrapResolver: resolver => ({...resolver, followCatalogDefault(options) {
    callbacks.push(options);
    return resolver.followCatalogDefault(options);
  }})});
  const first = f.lifecycle.start(f.options);
  await first.ready;
  await first.stop();
  const next = f.lifecycle.start(f.options);
  await next.ready;
  callbacks[0].onError(new Error('stale callback'));
  await callbacks[0].onUpdate({tokens: []});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.styles, [STOCK, STOCK]);
  assert.deepEqual(f.reports, []);
  await f.lifecycle.close();
  await next.done;
  assert.throws(() => createSessionThemeLifecycle({session: new Session({principal: 'new'}),
    rendererAdapter: createFakeRendererAdapter(), nativeStyle: f.nativeStyle, themeResolver: f.resolver,
    onThemeError() {}}), /already belongs/);
});

test('native host close watch precedes guest close and only cancels queued style work', async () => {
  for (const origin of ['queued', 'claimed', 'unrelated']) {
    const code = origin === 'claimed' ? 'apply-failed' : 'closed';
    const f = fixture({native:true});
    const gtk = deferred(), entered = deferred();
    let hostClosing = false;
    const failure = Object.assign(new Error('GTK response'), {name:'NativeStylePortError', code});
    const lifecycle = createSessionThemeLifecycle({session:new Session({principal:'separate host fence'}),
      rendererAdapter:createFakeRendererAdapter(), nativeStyle:{
        setResolvedTokens() { entered.resolve(); return gtk.promise; },
        retire:async () => {},
      }, themeResolver:f.resolver, onThemeError() { assert.fail(); }, hostClosing:() => hostClosing,
      isStyleRetirementRefusal:error => origin === 'queued' && error === failure});
    const attempt = lifecycle.start(f.options);
    await entered.promise;
    hostClosing = true;
    gtk.reject(failure);
    if (origin === 'queued') {
      await attempt.done;
      await assert.rejects(attempt.ready, SessionThemeCancelledError);
      await lifecycle.close();
    } else {
      await assert.rejects(attempt.done, error => error === failure);
      await assert.rejects(lifecycle.close(), error => error === failure);
    }
    await f.lifecycle.close();
  }
});
