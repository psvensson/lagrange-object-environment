import assert from 'node:assert/strict';
import test from 'node:test';
import {getEventListeners} from 'node:events';
import {createSharedObservationFeed, ObservationOverflowError, normalizeChange} from '../src/image-observation.js';

const turn = () => new Promise(setImmediate);
const event = (id, cursor = `event:${id}`) => ({objectId: id, kind: 'object.put', cursor});
const page = (events = [], cursor = 'opaque:anchor') => ({events, cursor});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

function fixture(t, {ignoreAbort = false, ownerSignal} = {}) {
  t.mock.timers.enable({apis: ['setTimeout']});
  const calls = [], waiting = new Map();
  const feed = createSharedObservationFeed({signal: ownerSignal,
    poll(cursor, {signal}) {
      const held = deferred();
      const call = {cursor, signal, ...held};
      calls.push(call);
      waiting.get(calls.length - 1)?.resolve(call);
      waiting.delete(calls.length - 1);
      const onAbort = () => held.reject(signal.reason);
      if (!ignoreAbort) signal.addEventListener('abort', onAbort, {once: true});
      return held.promise.finally(() => signal.removeEventListener('abort', onAbort));
    },
  });
  t.after(async () => {
    feed.close();
    for (const call of calls) call.reject(new Error('Fixture closed'));
    await turn();
  });
  return {feed, calls,
    call(index) {
      if (calls[index]) return Promise.resolve(calls[index]);
      if (!waiting.has(index)) waiting.set(index, deferred());
      return waiting.get(index).promise;
    },
    async advance(ms = 50) { await turn(); t.mock.timers.tick(ms); await turn(); },
  };
}

test('pending anchors reserve all three leases synchronously; cancellation releases only its own slot', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  const first = f.feed.open(), cancelled = f.feed.open({signal: abort.signal}), third = f.feed.open();
  assert.equal(f.calls.length, 1, 'all pending openings share the actual anchor');
  await assert.rejects(f.feed.open(), /at most three/);
  assert.equal(getEventListeners(abort.signal, 'abort').length, 1);
  abort.abort();
  await assert.rejects(cancelled, {name: 'AbortError'});
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  const replacement = f.feed.open();
  await assert.rejects(f.feed.open(), /at most three/);
  f.calls[0].resolve(page([], 'opaque:all-openings'));
  const leases = await Promise.all([first, third, replacement]);
  assert.deepEqual(leases.map(({cursor}) => cursor), Array(3).fill('opaque:all-openings'));
  for (const lease of leases) {
    assert.ok(Object.isFrozen(lease) && Object.isFrozen(lease.changes));
    assert.equal(lease.changes[Symbol.asyncIterator](), lease.changes);
  }
  await f.advance(49);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.calls.length, 2, 'three leases own only one empty-pull interval');
  const done = leases[0].done;
  leases[0].stop(); leases[0].stop();
  assert.equal(leases[0].done, done);
  assert.equal(f.calls[1].signal.aborted, false, 'other subscriptions still need this pull');
  leases[1].stop(); leases[2].stop();
  await Promise.all(leases.map(({done}) => done));
  assert.equal(f.calls[1].signal.aborted, true);
  await f.advance(1000);
  assert.equal(f.calls.length, 2, 'retirement does not retry or poll idle state');
});

test('a joining lease captures completed high-water and receives a held subsequent batch before its initial read', async (t) => {
  const f = fixture(t);
  const opening = f.feed.open();
  f.calls[0].resolve(page());
  const first = await opening;
  await f.advance();
  const held = await f.call(1);
  assert.equal(held.cursor, 'opaque:anchor');
  const second = await f.feed.open();
  assert.equal(second.cursor, 'opaque:anchor');
  const firstChange = first.changes.next();
  // This models the period after lease admission but before the consumer's
  // held initial read finishes. No iterator pull is required to retain data.
  held.resolve(page([event('changed-during-read', 'different:event-cursor')], 'opaque:scan-high-water'));
  assert.deepEqual((await firstChange).value, normalizeChange(event('changed-during-read', 'different:event-cursor')));
  assert.deepEqual((await second.changes.next()).value, (await firstChange).value);
  const afterBatch = await f.call(2);
  assert.equal(afterBatch.cursor, 'opaque:scan-high-water', 'event cursor cannot drive a pull');
  afterBatch.resolve(page([], 'opaque:empty-scan-high-water'));
  await f.advance();
  assert.equal((await f.call(3)).cursor, 'opaque:empty-scan-high-water');
  first.stop();
  assert.equal(f.calls[3].signal.aborted, false);
  const pending = second.changes.next();
  second.stop();
  assert.deepEqual(await pending, {done: true, value: undefined});
  await Promise.all([first.done, second.done]);
});

test('a failed shared anchor retires every opening once and only explicit acquisition reanchors', async (t) => {
  const f = fixture(t);
  const controls = Array.from({length: 3}, () => new AbortController());
  const openings = controls.map(({signal}) => f.feed.open({signal}));
  const failure = new Error('Actual pull failed');
  const outcomes = openings.map((opening) => assert.rejects(opening, (error) => error === failure));
  f.calls[0].reject(failure);
  await Promise.all(outcomes);
  for (const {signal} of controls) assert.equal(getEventListeners(signal, 'abort').length, 0);
  await f.advance(1000);
  assert.equal(f.calls.length, 1, 'failure has no automatic reconnect');
  const restarted = f.feed.open();
  const anchor = await f.call(1);
  assert.equal(anchor.cursor, '');
  anchor.resolve(page([], 'opaque:fresh-generation'));
  const lease = await restarted;
  assert.equal(lease.cursor, 'opaque:fresh-generation');
  lease.stop(); await lease.done;
});

test('retired ignored-abort anchor cannot deliver or retire a replacement generation', async (t) => {
  const f = fixture(t, {ignoreAbort: true});
  const cancel = new AbortController();
  const old = f.feed.open({signal: cancel.signal});
  cancel.abort();
  await assert.rejects(old, {name: 'AbortError'});
  const openings = Array.from({length: 3}, () => f.feed.open());
  assert.equal((await f.call(1)).cursor, '');
  f.calls[0].reject(new Error('Late old anchor failure'));
  await turn();
  await assert.rejects(f.feed.open(), /at most three/, 'old retirement cannot free a new reservation');
  f.calls[1].resolve(page([], 'opaque:replacement'));
  const leases = await Promise.all(openings);
  assert.deepEqual(leases.map(({cursor}) => cursor), Array(3).fill('opaque:replacement'));
  for (const lease of leases) lease.stop();
  await Promise.all(leases.map(({done}) => done));
});

test('count overflow fails only the slow lease while another consumer keeps its actual feed', async (t) => {
  const f = fixture(t);
  const slowOpening = f.feed.open(), fastOpening = f.feed.open();
  f.calls[0].resolve(page());
  const [slow, fast] = await Promise.all([slowOpening, fastOpening]);
  await f.advance();
  for (let batch = 0; batch < 2; batch++) {
    (await f.call(batch + 1)).resolve(page(Array.from({length: 128}, (_, index) => event(`${batch}:${index}`)), `scan:${batch}`));
    for (let index = 0; index < 128; index++) {
      assert.equal((await fast.changes.next()).value.objectId, `${batch}:${index}`);
    }
  }
  const stillReceiving = fast.changes.next();
  const overflow = assert.rejects(slow.done, ObservationOverflowError);
  (await f.call(3)).resolve(page([event('257th')], 'scan:257'));
  await overflow;
  await assert.rejects(slow.changes.next(), ObservationOverflowError);
  assert.equal((await stillReceiving).value.objectId, '257th');
  assert.equal((await f.call(4)).signal.aborted, false, 'one overflowing subscriber cannot stop the fast one');
  const replacement = await f.feed.open();
  assert.equal(replacement.cursor, 'scan:257');
  replacement.stop(); fast.stop();
  await Promise.all([replacement.done, fast.done]);
});

test('queue byte bound counts serialized UTF-8 metadata independently of event count', async (t) => {
  const f = fixture(t);
  const slowOpening = f.feed.open(), fastOpening = f.feed.open();
  f.calls[0].resolve(page());
  const [slow, fast] = await Promise.all([slowOpening, fastOpening]);
  const large = event('😀'.repeat(70_000), 'event:large');
  const json = JSON.stringify([normalizeChange(large)]);
  assert.ok(json.length < 256 * 1024, 'UTF-16 length would incorrectly pass');
  assert.ok(Buffer.byteLength(json) > 256 * 1024);
  const fastResult = fast.changes.next();
  const overflow = assert.rejects(slow.done, ObservationOverflowError);
  await f.advance();
  (await f.call(1)).resolve(page([large], 'scan:large'));
  await overflow;
  assert.equal((await fastResult).value.objectId, large.objectId, 'the waiting consumer did not retain an oversized queue');
  fast.stop(); await fast.done;
});

test('shared failure settles pending iterator and done receipts; stop retires its listener and one pending wait', async (t) => {
  const f = fixture(t);
  const one = new AbortController(), two = new AbortController();
  const firstOpening = f.feed.open({signal: one.signal}), secondOpening = f.feed.open({signal: two.signal});
  f.calls[0].resolve(page());
  const [first, second] = await Promise.all([firstOpening, secondOpening]);
  const pending = first.changes.next();
  await assert.rejects(first.changes.next(), /Only one/);
  one.abort();
  assert.deepEqual(await pending, {done: true, value: undefined});
  await first.done;
  assert.equal(getEventListeners(one.signal, 'abort').length, 0);
  const failure = new Error('Shared transport failed');
  const secondNext = assert.rejects(second.changes.next(), (error) => error === failure);
  const secondDone = assert.rejects(second.done, (error) => error === failure);
  await f.advance();
  (await f.call(1)).reject(failure);
  await Promise.all([secondNext, secondDone]);
  assert.equal(getEventListeners(two.signal, 'abort').length, 0);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
});

test('malformed complete batch cannot leak an accepted prefix to any lease', async (t) => {
  const f = fixture(t);
  const opening = f.feed.open();
  f.calls[0].resolve(page());
  const lease = await opening;
  const next = assert.rejects(lease.changes.next(), /objectId/);
  const done = assert.rejects(lease.done, /objectId/);
  await f.advance();
  (await f.call(1)).resolve(page([event('must-not-escape'), {kind: 'object.put', cursor: 'bad'}], 'scan:bad'));
  await Promise.all([next, done]);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
});

test('pre-aborted and closed acquisition starts no pull; explicit owner close removes its lifetime listener', async (t) => {
  const owner = new AbortController();
  const f = fixture(t, {ownerSignal: owner.signal});
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(f.feed.open({signal: cancelled.signal}), {name: 'AbortError'});
  assert.equal(f.calls.length, 0);
  assert.equal(getEventListeners(owner.signal, 'abort').length, 1);
  const pending = f.feed.open();
  owner.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
  await assert.rejects(f.feed.open(), {name: 'AbortError'});
  await f.advance(1000);
  assert.equal(f.calls.length, 1);
});

test('terminal close propagates the original failure and never admits a new generation', async (t) => {
  const f = fixture(t);
  const opening = f.feed.open();
  f.calls[0].resolve(page());
  const lease = await opening;
  const error = new Error('Terminal identity failure');
  const next = assert.rejects(lease.changes.next(), (actual) => actual === error);
  const done = assert.rejects(lease.done, (actual) => actual === error);
  f.feed.close(error); f.feed.close();
  await Promise.all([next, done]);
  await assert.rejects(f.feed.open(), (actual) => actual === error);
  await f.advance(1000);
  assert.equal(f.calls.length, 1);
});
