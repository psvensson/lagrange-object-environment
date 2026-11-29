import assert from 'node:assert/strict';
import test from 'node:test';
import {api, loadError, fixture, transport, deferred, IMAGE, OTHER_IMAGE, PROJECT, BLOCK, OBSERVATION_BLOCK}
  from './support/image-read-service.js';
import {createImageReadService} from '../hosts/image-read-service/server.js';
import {
  createImageReadConnection, IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL as protocol, imageReadFailureCode,
} from '../src/image-read-connection.js';

const enabled = {skip: Boolean(loadError), timeout: 15_000};
const session = {protocol, operation: 'session', imageId: IMAGE};
const object = {protocol, operation: 'object', imageId: IMAGE, objectId: 'object'};
const project = {protocol, operation: 'project', imageId: IMAGE, projectId: PROJECT};
const observe = (afterCursor = '') => ({protocol, operation: 'observe', imageId: IMAGE, afterCursor});
const json = (reply) => JSON.parse(reply.body);
const tick = () => new Promise(setImmediate);
const snapshot = async (images) => ({
  records: (await images.listRecords(IMAGE)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  history: await images.history(IMAGE, {afterRevision: 0}),
});

async function serving(t, configure = () => ({})) {
  const f = await fixture({observation: true});
  let service;
  t.after(async () => { try { await service?.close(); } finally { await f.runtime.close(); } });
  service = await createImageReadService({...f.config, ...configure(f)});
  const {port} = await service.listen();
  const call = (body, identity = 'alice', signal) => transport(port, f.tokens.get(identity),
    {signal, raw: JSON.stringify(body)});
  return {...f, service, port, call};
}

async function putTitle(f, title) {
  const record = await f.runtime.images.getObject(IMAGE, 'object');
  await f.runtime.images.putObject(IMAGE, {id: record.id, shape: record.shape, behavior: record.behavior,
    slots: {...record.slots, title: api.textValue(title)}, indexed: record.indexed});
}

test('authenticated service integration requires the real public Images runtime in CI', () => {
  if (process.env.LAGRANGE_IMAGES_REQUIRED === '1') assert.ifError(loadError);
});

test('Session principal comes from the exact selected context, not an opaque authentication receipt; v1 remains unchanged', enabled, async (t) => {
  const identity = Object.freeze({principal: 'not-an-Images-principal'});
  const selected = [], projected = [];
  const f = await serving(t, (f) => ({
    authenticateRequest: () => identity,
    authorityForIdentity(value) {
      assert.equal(value, identity);
      const context = f.contexts.get('alice'); selected.push(context); return context;
    },
    principalForAuthority(context) {
      projected.push(context);
      return f.runtime.authority.principalOf(context);
    },
  }));
  const before = await snapshot(f.runtime.images);
  assert.deepEqual(json(await f.call(session)), {protocol, ok: true, principal: 'alice', result: null});
  const read = json(await f.call(object));
  assert.deepEqual(Object.keys(read).sort(), ['ok', 'principal', 'protocol', 'result']);
  assert.equal(read.principal, 'alice');
  assert.equal(read.result.slots.title.value, IMAGE);
  assert.equal(json(await f.call(project)).principal, 'alice');
  const anchor = json(await f.call(observe()));
  assert.equal(anchor.principal, 'alice');
  assert.deepEqual(anchor.result.events, []);
  assert.equal(typeof anchor.result.cursor, 'string');
  assert.ok(anchor.result.cursor.length > 0);
  assert.deepEqual(selected, projected, 'every v2 operation projects its own actual selected context');
  const legacy = json(await f.call({...object, protocol: IMAGE_READ_PROTOCOL}));
  assert.deepEqual(legacy, {protocol: IMAGE_READ_PROTOCOL, ok: true, result: read.result});
  assert.equal(projected.length, 4, 'v1 does not invoke the optional principal provider');
  assert.equal(selected.length, 5);
  assert.deepEqual(await snapshot(f.runtime.images), before, 'Session/read/observation do not install or mutate records/history');
});

test('authorized metadata observation omits ungranted writes, and revocation cannot become an invented notification', enabled, async (t) => {
  const f = await serving(t);
  const alice = json(await f.call(observe())).result;
  const bob = json(await f.call(observe(), 'bob')).result;
  await putTitle(f, 'visible only to alice');
  const updated = json(await f.call(observe(alice.cursor))).result;
  assert.equal(updated.events.length, 1);
  assert.deepEqual(Object.keys(updated.events[0]).sort(), ['cursor', 'kind', 'objectId']);
  assert.equal(updated.events[0].objectId, 'object');
  assert.equal(updated.events[0].kind, 'object.put');
  assert.equal(typeof updated.events[0].cursor, 'string');
  assert.deepEqual(json(await f.call(observe(bob.cursor), 'bob')).result.events, [],
    'Project membership is not a grant to observe its target');
  assert.equal(json(await f.call(object)).result.slots.title.value, 'visible only to alice',
    'new state still requires an ordinary authorized read');
  const denied = await f.call(object, 'bob');
  assert.deepEqual(json(denied), {protocol, ok: false, error: 'DENIED'});
  assert.equal(denied.status, 403);
  assert.deepEqual(await f.call({...object, objectId: 'missing'}, 'bob'), denied,
    'denied existing and absent targets are indistinguishable');
  f.runtime.authority.revoke(f.contexts.get('alice'));
  await putTitle(f, 'after revocation');
  assert.deepEqual(json(await f.call(observe(updated.cursor))).result.events, [],
    'the lower lane filters now-denied events; it does not notify authority changes');
  assert.equal((await f.call(object)).status, 403, 'a fresh read proves current revocation');
});

test('wire fields cannot choose principals, grants, bindings, images or arbitrary operations', enabled, async (t) => {
  const f = await serving(t);
  const before = await snapshot(f.runtime.images);
  for (const body of [session, object, project, observe()]) {
    for (const extra of [{principal: 'root'}, {authority: {}}, {grants: []}, {blockId: BLOCK}, {source: 'eval'}]) {
      const reply = await f.call({...body, ...extra});
      assert.equal(reply.status, 400);
      assert.deepEqual(json(reply), {protocol, ok: false, error: 'BAD_REQUEST'});
    }
    assert.equal((await f.call({...body, imageId: OTHER_IMAGE})).status, 400);
    assert.equal((await f.call({...body, operation: 'invokeBlock'})).status, 400);
  }
  for (const body of [{...observe(), afterCursor: null}, {...session, objectId: 'object'}]) {
    assert.equal((await f.call(body)).status, 400);
  }
  const absent = await f.call(session, 'unknown');
  assert.deepEqual(json(absent), {protocol, ok: false, error: 'AUTHENTICATION'});
  assert.equal(absent.status, 401);
  const malformedCursor = await f.call(observe('not-an-opaque-lane-cursor'));
  assert.equal(malformedCursor.status, 502);
  assert.deepEqual(json(malformedCursor), {protocol, ok: false, error: 'FAILED'},
    'provider details do not become wire errors');
  assert.deepEqual(await snapshot(f.runtime.images), before);
});

test('optional protocol admission requires both trusted principal projection and an actual prebound observation operation', enabled, async (t) => {
  const f = await fixture({observation: true});
  t.after(() => f.runtime.close());
  for (const overrides of [
    {principalForAuthority: undefined}, {observationBlockId: undefined},
    {observationBlockId: ''}, {adapter: {...f.adapter, bindObservation: undefined}},
  ]) await assert.rejects(createImageReadService({...f.config, ...overrides}), /requires an installed observation binding/);
  for (const blockId of [BLOCK, 'missing']) {
    await assert.rejects(createImageReadService({...f.config, observationBlockId: blockId}));
  }
  let binds = 0;
  const service = await createImageReadService({...f.config, adapter: {...f.adapter,
    async bindObservation(args) {
      binds += 1;
      assert.deepEqual(args, {imageId: IMAGE, blockId: OBSERVATION_BLOCK});
      return f.adapter.bindObservation(args);
    },
  }});
  t.after(() => service.close());
  assert.equal(binds, 1, 'admission completed before listen and before any client');
  const {port} = await service.listen();
  for (let i = 0; i < 2; i += 1) {
    const reply = await transport(port, f.tokens.get('alice'), {raw: JSON.stringify(observe())});
    assert.equal(reply.status, 200);
  }
  assert.equal(binds, 1, 'requests never reinterpret a caller-selected Block');
});

test('malformed principal projection fails before any operation and never exposes provider text', enabled, async (t) => {
  let principal, calls = 0;
  const f = await serving(t, (f) => ({
    principalForAuthority() {
      if (principal instanceof Error) throw principal;
      return principal;
    },
    adapter: {...f.adapter, readProject(args) { calls += 1; return f.adapter.readProject(args); }},
  }));
  for (principal of [undefined, null, '', 1, 'é'.repeat(513), 'x'.repeat(1025)]) {
    const reply = await f.call(project);
    assert.equal(reply.status, 502);
    assert.deepEqual(json(reply), {protocol, ok: false, error: 'INVALID_RESPONSE'});
  }
  principal = new Error('private identity provider failure');
  assert.deepEqual(json(await f.call(project)), {protocol, ok: false, error: 'FAILED'});
  assert.equal(calls, 0, 'ordinary work is not dispatched before valid principal projection');
  principal = 'é'.repeat(512);
  assert.equal(json(await f.call(project)).principal, principal, 'wire bound counts UTF-8 and preserves exact text');
  assert.equal(calls, 1);
});

test('principal projection timeout retains actual capacity and cannot start a late Images operation', enabled, async (t) => {
  const held = deferred(), entered = deferred();
  let calls = 0, hold = true;
  const f = await serving(t, (f) => ({
    maxPending: 1, operationTimeoutMs: 30,
    async principalForAuthority(context) {
      if (hold) { entered.resolve(); await held.promise; }
      return f.runtime.authority.principalOf(context);
    },
    adapter: {...f.adapter, readProject(args) { calls += 1; return f.adapter.readProject(args); }},
  }));
  try {
    const pending = f.call(project);
    await entered.promise;
    assert.deepEqual(json(await pending), {protocol, ok: false, error: 'TIMEOUT'});
    assert.equal(f.service.pendingOperations, 1);
    assert.deepEqual(json(await f.call(session)), {protocol, ok: false, error: 'BUSY'});
    assert.equal(calls, 0);
  } finally { hold = false; held.resolve(); }
  await tick();
  assert.equal(calls, 0, 'timed-out authentication cannot dispatch after provider settlement');
  assert.equal(f.service.pendingOperations, 0);
  assert.equal((await f.call(project)).status, 200);
  assert.equal(calls, 1, 'only a later explicit request performs work');
});

test('pending authorized observation is retained through socket cancellation and bounded service drain', enabled, async (t) => {
  const f = await fixture({observation: true});
  const entered = deferred(), held = deferred();
  let service, closed;
  t.after(async () => {
    held.resolve({events: [], cursor: 'late'});
    try { await (closed ?? service?.close()); } catch {}
    await f.runtime.close();
  });
  service = await createImageReadService({...f.config, maxPending: 1, drainTimeoutMs: 25,
    adapter: {...f.adapter, async bindObservation(args) {
      const admitted = await f.adapter.bindObservation(args);
      return {imageId: admitted.imageId, pull(options) {
        assert.equal(options.authority, f.contexts.get('alice'));
        entered.resolve();
        return held.promise;
      }};
    }},
  });
  const {port} = await service.listen();
  const c = createImageReadConnection({authenticatedSession: true, imageId: IMAGE,
    request: (body, {signal}) => transport(port, f.tokens.get('alice'), {signal, raw: JSON.stringify(body)})});
  t.after(() => c.close());
  await c.openSession();
  const cancel = new AbortController();
  const pending = c.observePull({imageId: IMAGE, afterCursor: ''}, {signal: cancel.signal});
  const refused = assert.rejects(pending, (error) => imageReadFailureCode(error) === 'CLOSED');
  await entered.promise;
  cancel.abort();
  await refused; await tick();
  assert.equal(c.signal.aborted, false);
  assert.equal(service.pendingOperations, 1, 'HTTP cancellation cannot claim actual backend completion');
  const busy = await transport(port, f.tokens.get('alice'), {raw: JSON.stringify(session)});
  assert.deepEqual(json(busy), {protocol, ok: false, error: 'BUSY'});
  closed = service.close();
  await assert.rejects(closed, {name: 'ImageReadServiceDrainError'});
  held.resolve({events: [], cursor: 'late'});
  await tick();
  assert.equal(service.pendingOperations, 0);
});

test('oversized and unserializable successful values keep the negotiated failure protocol', enabled, async (t) => {
  let result;
  const f = await serving(t, (f) => ({adapter: {...f.adapter, readProject: async () => result}}));
  for (result of [{value: 'é'.repeat(2 * 1024 * 1024)}, {value: 1n}]) {
    const reply = await f.call(project);
    assert.equal(reply.status, 502);
    assert.deepEqual(json(reply), {protocol, ok: false, error: 'FAILED'});
  }
});
