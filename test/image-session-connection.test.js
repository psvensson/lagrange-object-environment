import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createImageReadConnection, IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL as protocol,
  imageReadFailure, imageReadFailureCode, imageReadErrorResponse, parseImageReadRequest,
} from '../src/image-read-connection.js';

const imageId = 'bound-image';
const object = {imageId, objectId: 'object'};
const project = {imageId, projectId: 'project'};
const observe = {imageId, afterCursor: ''};
const success = (result, principal = 'alice') => ({status: 200,
  body: JSON.stringify({protocol, ok: true, principal, result})});
const failure = (code) => {
  const {status, body} = imageReadErrorResponse(code, protocol);
  return {status, body: JSON.stringify(body)};
};
const tick = () => new Promise(setImmediate);
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return {promise, resolve, reject};
}
const connection = (request, options = {}) =>
  createImageReadConnection({request, authenticatedSession: true, imageId, ...options});

test('authenticated opening is single-flight, preserves the actual principal and precedes ordinary operations', async (t) => {
  const held = deferred(), sent = [];
  const principal = 'é'.repeat(512); // Exactly the 1024 UTF-8-byte bound.
  const c = connection((body) => {
    sent.push(body);
    return body.operation === 'session' ? held.promise
      : success(body.operation === 'observe' ? {events: [], cursor: 'anchor'} : {operation: body.operation}, principal);
  });
  t.after(() => c.close());
  assert.ok(Object.isFrozen(c));
  assert.equal(c.authenticatedSession, true);
  assert.equal(c.imageId, imageId);
  assert.equal(c.signal.aborted, false);
  for (const pending of [c.readObject(object), c.readProject(project), c.observePull(observe)]) {
    await assert.rejects(pending, {code: 'IMAGE_READ_BAD_REQUEST'});
  }
  assert.deepEqual(sent, [], 'ordinary reads cannot implicitly authenticate');
  const first = c.openSession(), second = c.openSession();
  assert.equal(second, first, 'concurrent opens share their actual receipt');
  await tick();
  assert.deepEqual(sent, [{protocol, operation: 'session', imageId}]);
  held.resolve(success(null, principal));
  const identity = await first;
  assert.deepEqual(identity, {principal});
  assert.ok(Object.isFrozen(identity));
  assert.equal(await second, identity);
  assert.equal(c.openSession(), first, 'the admitted identity is retained');
  assert.deepEqual(await c.readObject(object), {operation: 'object'});
  assert.deepEqual(await c.readProject(project), {operation: 'project'});
  assert.deepEqual(await c.observePull(observe), {events: [], cursor: 'anchor'});
  assert.deepEqual(sent.slice(1), [
    {protocol, operation: 'object', ...object},
    {protocol, operation: 'project', ...project},
    {protocol, operation: 'observe', ...observe},
  ]);
  assert.equal(c.pendingRequests, 0);
});

test('v2 requests have a closed catalogue; local bad arguments neither dispatch nor destroy admitted identity', async (t) => {
  let requests = 0;
  const c = connection((body) => {
    requests += 1;
    return success(body.operation === 'session' ? null : {});
  });
  t.after(() => c.close());
  await c.openSession();
  for (const args of [
    {...object, authority: {}}, {...object, principal: 'mallory'}, {...object, grants: []},
    {...object, blockId: 'write'}, {...object, operation: 'session'}, {...object, source: 'eval'},
    {...object, protocol}, {...object, imageId: 'foreign'}, {...object, objectId: ''},
  ]) await assert.rejects(c.readObject(args), {code: 'IMAGE_READ_BAD_REQUEST'});
  for (const args of [
    {...observe, afterCursor: 1}, {...observe, imageId: 'foreign'}, {...observe, blockId: 'write'},
    {...observe, authority: {}}, {...observe, principal: 'mallory'},
  ]) await assert.rejects(c.observePull(args), {code: 'IMAGE_READ_BAD_REQUEST'});
  const cancelled = new AbortController(); cancelled.abort(new Error('untrusted caller reason'));
  await assert.rejects(c.observePull(observe, {signal: cancelled.signal}), {code: 'IMAGE_READ_CLOSED'});
  for (const signal of [null, false, 0, '', {}, {aborted: false, addEventListener() {}}]) {
    await assert.rejects(c.observePull(observe, {signal}), TypeError);
  }
  assert.equal(requests, 1);
  assert.equal(c.signal.aborted, false);
  assert.deepEqual(await c.readObject(object), {});

  for (const operation of ['session', 'observe', 'mutate', 'invokeBlock']) {
    assert.throws(() => parseImageReadRequest({protocol: IMAGE_READ_PROTOCOL, operation, imageId,
      ...(operation === 'observe' ? {afterCursor: ''} : {})}), {code: 'IMAGE_READ_BAD_REQUEST'});
  }
  for (const body of [
    {protocol, operation: 'session', imageId, principal: 'mallory'},
    {protocol, operation: 'session', imageId, result: null},
    {protocol, operation: 'observe', imageId},
    {protocol, operation: 'observe', imageId, afterCursor: '', authority: {}},
    {protocol, operation: 'invokeBlock', imageId},
  ]) assert.throws(() => parseImageReadRequest(body, imageId, {authenticatedSession: true}),
    {code: 'IMAGE_READ_BAD_REQUEST'});
  assert.throws(() => createImageReadConnection({request() {}, authenticatedSession: true}), /bound image/);
});

test('invalid Session identity envelopes terminally fence before publishing any identity', async () => {
  const cases = [
    {protocol, ok: true, result: null},
    {protocol, ok: true, result: null, principal: ''},
    {protocol, ok: true, result: null, principal: 7},
    {protocol, ok: true, result: null, principal: 'a'.repeat(1025)},
    {protocol, ok: true, result: null, principal: 'é'.repeat(513)},
    {protocol, ok: true, result: null, principal: 'alice', authority: {}},
    {protocol, ok: true, result: {}, principal: 'alice'},
    {protocol: IMAGE_READ_PROTOCOL, ok: true, result: null},
    {protocol, ok: false, error: 'UNRECOGNIZED'},
    {protocol, ok: false, error: 'DENIED', message: 'private provider detail'},
  ];
  for (const body of cases) {
    let requests = 0;
    const c = connection(() => { requests += 1; return {status: 200, body: JSON.stringify(body)}; });
    let rejected;
    await assert.rejects(c.openSession(), (error) => {
      rejected = error;
      return imageReadFailureCode(error) === 'INVALID_RESPONSE';
    });
    assert.equal(c.signal.aborted, true);
    assert.equal(c.signal.reason, rejected);
    await assert.rejects(c.openSession(), (error) => error === rejected);
    await assert.rejects(c.readObject(object), (error) => error === rejected);
    c.close();
    assert.equal(c.signal.reason, rejected, 'close cannot replace the first terminal fault');
    assert.equal(requests, 1);
  }
});

test('the first changed principal fences every concurrent delivery and abort-listener reentry', async (t) => {
  const wrong = deferred(), old = deferred(), sent = [], settled = [];
  const c = connection((body, {signal}) => {
    sent.push({body, signal});
    if (body.operation === 'session') return success(null);
    return (body.objectId === 'wrong' ? wrong.promise : old.promise).then((reply) => {
      settled.push(body.objectId);
      return reply;
    });
  });
  t.after(async () => { c.close(); wrong.resolve(success({})); old.resolve(success({})); await tick(); });
  await c.openSession();
  let duringAbort;
  c.signal.addEventListener('abort', () => {
    duringAbort = assert.rejects(c.readObject(object), (error) => error === c.signal.reason);
  }, {once: true});
  const changed = c.readObject({imageId, objectId: 'wrong'});
  const earlier = c.readObject({imageId, objectId: 'old'});
  const changedRefused = assert.rejects(changed, {code: 'IMAGE_READ_INVALID_RESPONSE'});
  const earlierRefused = assert.rejects(earlier, (error) => error === c.signal.reason);
  await tick();
  wrong.resolve(success({secret: 'other principal result'}, 'bob'));
  await changedRefused; await earlierRefused; await duringAbort;
  assert.equal(imageReadFailureCode(c.signal.reason), 'INVALID_RESPONSE');
  assert.deepEqual(settled, ['wrong'], 'the offending transport completed before its response could be validated');
  const heldRequest = sent.find(({body}) => body.objectId === 'old');
  assert.equal(heldRequest.signal.aborted, true);
  assert.equal(heldRequest.signal.reason, c.signal.reason, 'the still-pending delivery receives the first terminal reason');
  assert.equal(c.pendingRequests, 1, 'old transport remains owned even though delivery is fenced');
  old.resolve(success({late: true}));
  await tick();
  assert.deepEqual(settled, ['wrong', 'old']);
  assert.equal(c.pendingRequests, 0);
  assert.equal(sent.length, 3, 'reentrant read dispatched no request');
  c.close();
});

test('wire authentication/protocol rejection is terminal, operational and read refusal failures are not', async (t) => {
  for (const code of ['AUTHENTICATION', 'BAD_REQUEST']) {
    let current = success(null);
    const c = connection(() => current);
    await c.openSession();
    current = failure(code);
    await assert.rejects(c.readObject(object), (error) => imageReadFailureCode(error) === code);
    assert.equal(imageReadFailureCode(c.signal.reason), code);
    await assert.rejects(c.openSession(), (error) => error === c.signal.reason);
    c.close();
  }
  let current = success(null), calls = 0;
  const c = connection(() => {
    calls += 1;
    if (current instanceof Error) throw current;
    return current;
  });
  t.after(() => c.close());
  const identity = await c.openSession();
  for (const code of ['DENIED', 'NOT_FOUND', 'FAILED', 'BUSY', 'TIMEOUT', 'UNAVAILABLE']) {
    current = failure(code);
    const before = calls;
    await assert.rejects(c.readObject(object), (error) => imageReadFailureCode(error) === code);
    await tick();
    assert.equal(calls, before + 1, 'there is no automatic retry');
    assert.equal(c.signal.aborted, false);
    assert.equal(await c.openSession(), identity);
  }
  current = Object.assign(new Error('private transport detail'), {name: 'ImageAuthenticationError', code: 'IMAGE_READ_AUTHENTICATION'});
  await assert.rejects(c.readObject(object), (error) =>
    imageReadFailureCode(error) === 'UNAVAILABLE' && !error.message.includes('private'));
  assert.equal(c.signal.aborted, false, 'an arbitrary transport error cannot forge protocol provenance');
  current = success({fresh: true});
  assert.deepEqual(await c.readObject(object), {fresh: true});
});

test('a failed opening permits only a later explicit attempt; close fences a held opening', async () => {
  let calls = 0, current = failure('UNAVAILABLE');
  const c = connection(() => { calls += 1; return current; });
  const opening = c.openSession();
  assert.equal(c.openSession(), opening);
  await assert.rejects(opening, {code: 'IMAGE_READ_UNAVAILABLE'});
  await tick();
  assert.equal(calls, 1);
  assert.equal(c.signal.aborted, false);
  current = success(null, '  exact principal  ');
  assert.deepEqual(await c.openSession(), {principal: '  exact principal  '});
  c.close();

  const held = deferred();
  const late = connection(() => held.promise);
  const pending = late.openSession();
  const refused = assert.rejects(pending, (error) => error === late.signal.reason
    && imageReadFailureCode(error) === 'CLOSED');
  await tick();
  late.close(); late.close();
  await refused;
  assert.equal(late.pendingRequests, 1);
  held.resolve(success(null));
  await tick();
  assert.equal(late.pendingRequests, 0);
  await assert.rejects(late.openSession(), (error) => error === late.signal.reason);
});

test('timed-out or cancelled observation retains its single actual transport slot without closing the connection', async (t) => {
  for (const cancellation of ['timeout', 'abort']) {
    const held = deferred(), entered = deferred();
    let observations = 0;
    const c = connection((body) => {
      if (body.operation === 'observe') {
        observations += 1;
        if (observations === 1) { entered.resolve(); return held.promise; }
        return success({events: [], cursor: 'new-anchor'});
      }
      return success(body.operation === 'session' ? null : {fresh: true});
    }, {timeoutMs: cancellation === 'timeout' ? 20 : 1000, maxPending: 2});
    t.after(() => c.close());
    await c.openSession();
    const cancel = new AbortController();
    const pending = c.observePull(observe, {signal: cancel.signal});
    const refused = assert.rejects(pending, {code: cancellation === 'timeout' ? 'IMAGE_READ_TIMEOUT' : 'IMAGE_READ_CLOSED'});
    await entered.promise;
    if (cancellation === 'abort') cancel.abort(new Error('private caller reason'));
    await refused;
    assert.equal(c.signal.aborted, false);
    assert.equal(c.pendingRequests, 1);
    await assert.rejects(c.observePull(observe), {code: 'IMAGE_READ_BUSY'});
    assert.deepEqual(await c.readObject(object), {fresh: true}, 'the independent read budget is still available');
    assert.equal(observations, 1);
    held.reject(new Error('late untrusted transport failure'));
    await tick();
    assert.equal(c.pendingRequests, 0);
    assert.deepEqual(await c.observePull(observe), {events: [], cursor: 'new-anchor'});
    assert.equal(observations, 2, 'a new anchor is possible only after actual settlement');
  }
});

test('response byte bounds and malformed ordinary success remain terminal after identity was admitted', async () => {
  for (const malformed of [
    JSON.stringify({protocol, ok: true, result: {}}),
    JSON.stringify({protocol, ok: true, principal: 'alice', result: 'é'.repeat(2 * 1024 * 1024)}),
    '{',
  ]) {
    let opened = false;
    const c = connection(() => {
      if (!opened) { opened = true; return success(null); }
      return {status: 200, body: malformed};
    });
    await c.openSession();
    await assert.rejects(c.readObject(object), {code: 'IMAGE_READ_INVALID_RESPONSE'});
    assert.equal(imageReadFailureCode(c.signal.reason), 'INVALID_RESPONSE');
    c.close();
  }
});

test('failure classification is private identity, independent of mutable Error fields', () => {
  const minted = imageReadFailure('TIMEOUT');
  minted.name = 'AuthorityError'; minted.code = 'OBJECT_NOT_FOUND';
  assert.equal(imageReadFailureCode(minted), 'TIMEOUT');
  assert.equal(imageReadFailureCode({name: 'ImageReadTimeoutError', code: 'IMAGE_READ_TIMEOUT'}), null);
  assert.equal(imageReadFailureCode(new Error('Image read timed out.')), null);
  for (const value of [undefined, null, 'TIMEOUT', 7]) assert.equal(imageReadFailureCode(value), null);
});

test('observation admission rejects unknown or payload-bearing metadata instead of silently dropping fields', async () => {
  const event = {objectId: 'object', kind: 'object.put', cursor: 'event-cursor'};
  for (const result of [
    null, {events: [], cursor: 7}, {events: [], cursor: ''}, {events: null, cursor: 'high'},
    {events: [], cursor: 'high', revision: 1},
    {events: [{...event, record: {private: true}}], cursor: 'high'},
    {events: [{...event, revision: 1}], cursor: 'high'},
    {events: [{...event, kind: 'future.kind'}], cursor: 'high'},
    {events: [{...event, objectId: ''}], cursor: 'high'},
    {events: [{...event, cursor: 1}], cursor: 'high'},
    {events: [{...event, cursor: ''}], cursor: 'high'},
    {events: [{objectId: 'object', kind: 'object.put'}], cursor: 'high'},
  ]) {
    const c = connection((body) => success(body.operation === 'session' ? null : result));
    await c.openSession();
    await assert.rejects(c.observePull(observe), {code: 'IMAGE_READ_INVALID_RESPONSE'});
    assert.equal(imageReadFailureCode(c.signal.reason), 'INVALID_RESPONSE');
    c.close();
  }
  const c = connection((body) => success(body.operation === 'session' ? null
    : {events: [event], cursor: 'different-high-water'}));
  await c.openSession();
  try {
    const result = await c.observePull(observe);
    assert.deepEqual(result, {events: [event], cursor: 'different-high-water'});
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.events) && Object.isFrozen(result.events[0]));
    assert.notEqual(result.events[0], event);
  } finally { c.close(); }
});
