import assert from 'node:assert/strict';
import test from 'node:test';
import {createImageReadConnection, IMAGE_EDIT_PROTOCOL as protocol, IMAGE_READ_PROTOCOL,
  IMAGE_SESSION_PROTOCOL, imageReadErrorResponse} from '../src/image-read-connection.js';

const imageId = 'application';
const object = {imageId, objectId: 'target'};
const record = {slots: {caption: {kind: 'text', value: 'old'}}, indexed: [], versionToken: 'displayed-token'};
const edit = {...object, slot: 'caption', text: '', versionToken: record.versionToken};
const success = (result, principal = 'alice') => ({status: 200,
  body: JSON.stringify({protocol, ok: true, principal, result})});
const connect = (request, options) => createImageReadConnection({
  request, imageId, authenticatedSession: true, textSlotEditing: true, ...options,
});

test('v3 edit forwards the admitted principal and the exact displayed token in one closed request', async (t) => {
  const calls = [];
  const c = connect((input) => {
    calls.push(input);
    switch (input.operation) {
      case 'session':
      case 'edit-text-slot': return success(null);
      case 'object': return success({record, editableSlot: 'caption'});
      case 'observe': return success({events: [], cursor: 'live'});
      case 'project': return success({descriptor: {}, versionToken: 'project-token'});
    }
  });
  t.after(() => c.close());
  await assert.rejects(c.editTextSlot(edit), {code: 'IMAGE_READ_BAD_REQUEST'});
  assert.deepEqual(calls, []);
  assert.deepEqual(await c.openSession(), {principal: 'alice'});
  assert.deepEqual(await c.readObject(object), {record, editableSlot: 'caption'});
  assert.deepEqual(await c.readProject({imageId, projectId: 'app'}), {descriptor: {}, versionToken: 'project-token'});
  assert.deepEqual(await c.observePull({imageId, afterCursor: ''}), {events: [], cursor: 'live'});
  for (const extra of [{authority: {}}, {expectedPrincipal: 'bob'}, {blockId: 'other'}, {imageId: 'sibling'},
    {slot: ''}, {versionToken: null}, {versionToken: ''}, {text: 123}, {text: 'é'.repeat(8192)}]) {
    await assert.rejects(c.editTextSlot({...edit, ...extra}), {code: 'IMAGE_READ_BAD_REQUEST'});
  }
  assert.equal(await c.editTextSlot(edit), null);
  assert.deepEqual(calls.filter(({operation}) => operation === 'edit-text-slot'),
    [{protocol, operation: 'edit-text-slot', ...edit, expectedPrincipal: 'alice'}]);
  for (const authenticatedSession of [false, true]) {
    const legacy = createImageReadConnection({imageId, authenticatedSession, request() {}});
    assert.equal(legacy.editTextSlot, undefined);
    legacy.close();
  }
  assert.throws(() => connect(() => {}, {authenticatedSession: false}), /authenticated/);
});

test('v3 rejects malformed read metadata, injected edit receipts and a changed response principal', async () => {
  for (const [operation, reply] of [
    ['object', success(record)],
    ['object', success({record, editableSlot: 'caption', objectId: 'leak'})],
    ['object', success({record, editableSlot: ['caption']})],
    ['object', success({record, editableSlot: 'absent'})],
    ...[{}, {value: 2}].map(fields => ['object', success({record: {...record,
      slots: {caption: {kind: 'text', ...fields}}}, editableSlot: 'caption'})]),
    ['object', success({record: {...record, slots: {caption: {kind: 'ref', imageId, objectId: 'ref'}}},
      editableSlot: 'caption'})],
    ['object', success({record: {...record, versionToken: ''}, editableSlot: null})],
    ['edit', success({versionToken: 'new-token'})],
    ['edit', success(null, 'bob')],
    ['object', {status: 409, body: JSON.stringify({protocol, ok: false, error: 'CONFLICT'})}],
  ]) {
    const c = connect((input) => input.operation === 'session' ? success(null) : reply);
    await c.openSession();
    await assert.rejects(operation === 'object' ? c.readObject(object) : c.editTextSlot(edit),
      {code: 'IMAGE_READ_INVALID_RESPONSE'});
    assert.equal(c.signal.aborted, true);
  }
  for (const oldProtocol of [IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL]) {
    assert.throws(() => imageReadErrorResponse('CONFLICT', oldProtocol));
    const c = createImageReadConnection({imageId, authenticatedSession: oldProtocol === IMAGE_SESSION_PROTOCOL,
      request(input) {
        return input.operation === 'session' ? {status: 200,
          body: JSON.stringify({protocol: oldProtocol, ok: true, principal: 'alice', result: null})}
          : {status: 409, body: JSON.stringify({protocol: oldProtocol, ok: false, error: 'CONFLICT'})};
      }});
    if (c.openSession) await c.openSession();
    await assert.rejects(c.readObject(object), {code: 'IMAGE_READ_INVALID_RESPONSE'});
    c.close();
  }
});

test('timed out v3 edit retains transport capacity to settlement and never resends', async (t) => {
  let settle, attempts = 0;
  const c = connect((input) => {
    if (input.operation === 'session') return success(null);
    if (input.operation === 'object') return success({record, editableSlot: null});
    attempts += 1;
    return new Promise((resolve) => { settle = resolve; });
  }, {timeoutMs: 40, maxPending: 1});
  t.after(() => c.close());
  await c.openSession();
  await assert.rejects(c.editTextSlot(edit), {code: 'IMAGE_READ_TIMEOUT'});
  assert.equal(c.pendingRequests, 1);
  await assert.rejects(c.readObject(object), {code: 'IMAGE_READ_BUSY'});
  settle(success({versionToken: 'late'}));
  await new Promise(setImmediate);
  assert.equal(c.pendingRequests, 0);
  assert.deepEqual(await c.readObject(object), {record, editableSlot: null});
  assert.equal(attempts, 1);
});
