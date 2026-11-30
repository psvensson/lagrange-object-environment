import assert from 'node:assert/strict';
import test from 'node:test';
import {getEventListeners} from 'node:events';
import {createImageReadConnection, imageReadFailure} from '../src/image-read-connection.js';
import {createRemoteImageClientAdapter} from '../src/image-client-adapter.js';

const protocol = 'environment-image-read/v2';
const imageId = 'one-bound-image';
const turn = () => new Promise(setImmediate);
const response = (result, principal = 'alice') => ({status: 200,
  body: JSON.stringify({protocol, ok: true, principal, result})});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}
function fixture(t, {principal = 'alice', timeoutMs = 10_000} = {}) {
  const pulls = [], sent = [];
  let objectPrincipal = principal;
  const connection = createImageReadConnection({authenticatedSession: true, imageId, timeoutMs,
    request(body, {signal}) {
      sent.push(body);
      assert.equal(body.protocol, protocol);
      assert.equal(body.imageId, imageId);
      if (body.operation === 'session') return response(null, principal);
      if (body.operation === 'object') return response({slots: {}, indexed: []}, objectPrincipal);
      assert.equal(body.operation, 'observe');
      assert.deepEqual(Object.keys(body).sort(), ['afterCursor', 'imageId', 'operation', 'protocol']);
      const held = deferred();
      // Deliberately ignore abort. The actual connection must retain the
      // transport slot and observe late success/rejection independently.
      pulls.push({body, signal, ...held});
      return held.promise;
    },
  });
  const adapter = createRemoteImageClientAdapter({connection});
  t.after(async () => {
    connection.close();
    for (const pull of pulls) pull.reject(new Error('Fixture closed'));
    await turn();
  });
  return {connection, adapter, pulls, sent,
    setObjectPrincipal(value) { objectPrincipal = value; },
    reply(index, events = [], cursor = `opaque:scan:${index}`) {
      pulls[index].resolve(response({events, cursor}, principal));
    },
  };
}

test('authenticated adapter claims the actual connection before Session/IO and keeps that claim for its lifetime', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  assert.equal(f.sent.length, 0, 'assembly remains synchronous and performs no request');
  assert.equal(f.adapter.bindingMode, 'server-bound');
  assert.ok(Object.isFrozen(f.adapter));
  assert.equal(f.adapter.observePull, undefined);
  assert.equal(f.adapter.observe, undefined);
  const duplicate = () => createRemoteImageClientAdapter({connection: f.connection});
  assert.throws(duplicate, /already has an image adapter/);
  await f.connection.openSession();
  const opening = f.adapter.openObservation({imageId});
  await turn(); f.reply(0);
  const lease = await opening;
  lease.stop(); await lease.done;
  assert.throws(duplicate, /already has an image adapter/, 'quiescence cannot release the claim');
  const retry = f.adapter.openObservation({imageId});
  await turn();
  assert.equal(f.pulls[1].body.afterCursor, '');
  const rejected = assert.rejects(retry, {code: 'IMAGE_READ_UNAVAILABLE'});
  f.pulls[1].reject(new Error('Private transport failure'));
  await rejected;
  assert.throws(duplicate, /already has an image adapter/, 'a failed feed still belongs to this adapter');
  f.connection.close();
  assert.throws(duplicate, /already has an image adapter/, 'close does not permit a replacement composition');
});

test('remote lease refuses client authority, binding, cursor/interval and foreign-image choices before transport', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  await f.connection.openSession();
  for (const extra of [
    {authority: {}}, {blockId: 'client-selected'}, {blockId: null},
    {observationBlockId: 'client-selected'}, {readBlockId: 'client-selected'},
    {afterCursor: 'client-resume'}, {intervalMs: 0}, {principal: 'someone-else'},
    {imageId: 'another-image'},
  ]) {
    assert.throws(() => f.adapter.openObservation({imageId, ...extra}), /server-side|bound image/);
  }
  assert.throws(() => f.adapter.readProject({imageId, projectId: 'p', blockId: 'client-selected'}), /server-side/);
  assert.throws(() => f.adapter.readObject({imageId, objectId: 'o', authority: {}}), /server-side/);
  assert.equal(f.sent.length, 1);
  const allowed = f.adapter.openObservation({imageId, authority: null});
  await turn(); f.reply(0);
  const lease = await allowed;
  lease.stop(); await lease.done;
});

test('argument validation precedes the claim and unexpected partial construction closes the claimed connection', () => {
  const lifetime = new AbortController();
  let closes = 0;
  const connection = {authenticatedSession: true, imageId: '', signal: lifetime.signal,
    readProject() {}, readObject() {}, openSession() {}, observePull() {},
    close() { closes++; lifetime.abort(imageReadFailure('CLOSED')); },
  };
  assert.throws(() => createRemoteImageClientAdapter({connection}), /bound connection/);
  connection.imageId = imageId;
  const adapter = createRemoteImageClientAdapter({connection});
  assert.equal(adapter.bindingMode, 'server-bound', 'invalid arguments did not consume the claim');
  connection.close();
  assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);

  const secondLifetime = new AbortController();
  const partial = {...connection, signal: {
    get aborted() { return secondLifetime.signal.aborted; },
    get reason() { return secondLifetime.signal.reason; },
    addEventListener(...args) {
      secondLifetime.signal.addEventListener(...args);
      throw new Error('Failed after listener acquisition');
    },
    removeEventListener: (...args) => secondLifetime.signal.removeEventListener(...args),
  }, close() { closes++; secondLifetime.abort(imageReadFailure('CLOSED')); }};
  assert.throws(() => createRemoteImageClientAdapter({connection: partial}), /Failed after listener/);
  assert.equal(closes, 2);
  assert.equal(getEventListeners(secondLifetime.signal, 'abort').length, 0);
  assert.throws(() => createRemoteImageClientAdapter({connection: partial}), /already has an image adapter/);
});

test('legacy adapters remain independently constructible with their exact read-only surface', () => {
  const connection = createImageReadConnection({request: async () => { throw new Error('unused'); }});
  try {
    for (let count = 0; count < 2; count++) {
      const adapter = createRemoteImageClientAdapter({connection});
      assert.deepEqual(Object.keys(adapter).sort(), ['projectWritableFields', 'readObject', 'readProject', 'writableSlots']);
    }
  } finally { connection.close(); }
});

test('same-image authenticated connections never share their principal-filtered feed or cancellation', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const alice = fixture(t, {principal: 'alice'}), bob = fixture(t, {principal: 'bob'});
  await Promise.all([alice.connection.openSession(), bob.connection.openSession()]);
  const aliceOpening = alice.adapter.openObservation({imageId}), bobOpening = bob.adapter.openObservation({imageId});
  await turn();
  alice.reply(0, [], 'alice:anchor'); bob.reply(0, [], 'bob:anchor');
  const [a, b] = await Promise.all([aliceOpening, bobOpening]);
  assert.equal(a.cursor, 'alice:anchor'); assert.equal(b.cursor, 'bob:anchor');
  await turn(); t.mock.timers.tick(50); await turn();
  const aliceChange = a.changes.next(), bobChange = b.changes.next();
  alice.reply(1, [{objectId: 'alice-only', kind: 'object.put', cursor: 'alice:event'}], 'alice:after');
  bob.reply(1, [{objectId: 'bob-only', kind: 'object.put', cursor: 'bob:event'}], 'bob:after');
  assert.equal((await aliceChange).value.objectId, 'alice-only');
  assert.equal((await bobChange).value.objectId, 'bob-only');
  await turn();
  const waiting = b.changes.next();
  alice.connection.close();
  await a.done;
  assert.equal(bob.connection.signal.aborted, false);
  assert.equal(alice.pulls[2].signal.aborted, true);
  assert.equal(bob.pulls[2].signal.aborted, false);
  bob.reply(2, [{objectId: 'bob-after-alice-close', kind: 'object.put', cursor: 'bob:next-event'}], 'bob:next');
  assert.equal((await waiting).value.objectId, 'bob-after-alice-close');
  b.stop();
  await b.done;
  assert.equal(alice.pulls.length, 3);
});

test('timed-out ignored-abort observation retains its actual slot; only later explicit opening can recover', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t, {timeoutMs: 25});
  await f.connection.openSession();
  const first = f.adapter.openObservation({imageId});
  const timeout = assert.rejects(first, {code: 'IMAGE_READ_TIMEOUT'});
  await turn();
  assert.equal(f.pulls.length, 1);
  t.mock.timers.tick(25);
  await timeout;
  assert.equal(f.pulls[0].signal.aborted, true);
  assert.equal(f.connection.pendingRequests, 1, 'delivery loss did not settle actual transport');
  await assert.rejects(f.adapter.openObservation({imageId}), {code: 'IMAGE_READ_BUSY'});
  assert.equal(f.pulls.length, 1, 'the new anchor cannot dispatch over the retained slot');
  assert.deepEqual(await f.adapter.readObject({imageId, objectId: 'o'}), {slots: {}, indexed: []},
    'the observation slot is distinct from remaining ordinary capacity');
  f.pulls[0].reject(new Error('Late transport rejection'));
  await turn();
  assert.equal(f.connection.pendingRequests, 0);
  assert.equal(f.connection.signal.aborted, false);
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(f.pulls.length, 1, 'settlement alone never restarts polling');
  const second = f.adapter.openObservation({imageId});
  await turn();
  assert.equal(f.pulls[1].body.afterCursor, '');
  f.reply(1, [], 'opaque:explicit-new-anchor');
  const lease = await second;
  assert.equal(lease.cursor, 'opaque:explicit-new-anchor');
  lease.stop(); await lease.done;
});

test('last lease stop retires delivery immediately while an ignored-abort pull still fences another anchor', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  await f.connection.openSession();
  const opening = f.adapter.openObservation({imageId});
  await turn(); f.reply(0);
  const lease = await opening;
  await turn(); t.mock.timers.tick(50); await turn();
  assert.equal(f.pulls.length, 2);
  const waiting = lease.changes.next();
  lease.stop(); await lease.done;
  assert.deepEqual(await waiting, {done: true, value: undefined});
  assert.equal(f.pulls[1].signal.aborted, true);
  await assert.rejects(f.adapter.openObservation({imageId}), {code: 'IMAGE_READ_BUSY'});
  assert.equal(f.pulls.length, 2);
  f.reply(1, [{objectId: 'late-must-not-escape', kind: 'object.put', cursor: 'late:event'}], 'late:scan');
  await turn();
  assert.equal(f.connection.pendingRequests, 0);
  assert.deepEqual(await lease.changes.next(), {done: true, value: undefined});
  const reopened = f.adapter.openObservation({imageId});
  await turn();
  assert.equal(f.pulls[2].body.afterCursor, '');
  f.reply(2, [], 'new:anchor');
  const fresh = await reopened;
  assert.equal(fresh.cursor, 'new:anchor');
  fresh.stop(); await fresh.done;
});

test('principal change fences active remote leases before publishing a result; intentional close settles owned stop', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t);
  await f.connection.openSession();
  const openings = [f.adapter.openObservation({imageId}), f.adapter.openObservation({imageId})];
  await turn(); f.reply(0);
  const leases = await Promise.all(openings);
  const waits = leases.flatMap((lease) => [
    assert.rejects(lease.changes.next(), {code: 'IMAGE_READ_INVALID_RESPONSE'}),
    assert.rejects(lease.done, {code: 'IMAGE_READ_INVALID_RESPONSE'}),
  ]);
  f.setObjectPrincipal('bob');
  await assert.rejects(f.adapter.readObject({imageId, objectId: 'o'}), {code: 'IMAGE_READ_INVALID_RESPONSE'});
  await Promise.all(waits);
  await assert.rejects(f.adapter.openObservation({imageId}), {code: 'IMAGE_READ_INVALID_RESPONSE'});
  assert.equal(getEventListeners(f.connection.signal, 'abort').length, 0);

  const clean = fixture(t);
  await clean.connection.openSession();
  const opening = clean.adapter.openObservation({imageId});
  await turn(); clean.reply(0);
  const lease = await opening;
  const pending = lease.changes.next();
  clean.connection.close();
  assert.deepEqual(await pending, {done: true, value: undefined});
  await lease.done;
  await assert.rejects(clean.adapter.openObservation({imageId}), {name: 'AbortError'});
});
