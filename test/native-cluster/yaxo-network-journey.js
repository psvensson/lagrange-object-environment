import assert from 'node:assert/strict';
import {createImageReadConnection} from '../../src/image-read-connection.js';
import {IMAGE, PROJECT} from '../../examples/native-cluster/deployment.js';

function connect(endpoint, token, lifetime) {
  return createImageReadConnection({imageId: IMAGE, authenticatedSession: true, textSlotEditing: true,
    async request(envelope, {signal}) {
      const response = await fetch(new URL('/v1/read', endpoint), {method: 'POST', redirect: 'error',
        signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal,
        headers: {'Content-Type': 'application/json', authorization: 'Bearer ' + token},
        body: JSON.stringify(envelope)});
      return {status: response.status, body: await response.text()};
    }});
}

async function findText(reader, root) {
  // The trusted subject is discovered through readable application edges.
  const queue = [root], visited = new Set();
  for (let i = 0; i < queue.length; ++i) {
    const {imageId, objectId} = queue[i];
    if (visited.has(objectId)) continue;
    visited.add(objectId);
    assert.ok(visited.size <= 100, 'bounded parsed document traversal');
    let shown;
    try { shown = await reader.readObject({imageId, objectId}); }
    catch (error) { if (error.code === 'IMAGE_READ_DENIED') continue; throw error; }
    if (shown.editableSlot !== null) return {subject: {imageId, objectId}, shown};
    for (const value of [...Object.values(shown.record.slots), ...shown.record.indexed]) {
      if (value?.kind === 'ref' && value.imageId === IMAGE) queue.push(value);
    }
  }
  assert.fail('The parsed text must be reachable from the YAXO document with the observer’s fixed grants.');
}

export async function proveYaxoNetworkEdit({endpoint, observerToken, editorToken, before, readAfter, signal}) {
  const reader = connect(endpoint, observerToken, signal), writer = connect(endpoint, editorToken, signal);
  try {
    assert.deepEqual(await reader.openSession(), {principal: 'development-operator'});
    assert.deepEqual(await writer.openSession(), {principal: 'development-editor'});
    const {descriptor} = await reader.readProject({imageId: IMAGE, projectId: PROJECT});
    const member = key => descriptor.members.find(item => item.key === key).target;
    const {subject, shown} = await findText(reader, member('application/root'));
    assert.equal(subject.objectId, member('application/text').objectId);
    assert.equal(subject.objectId, before.records.text.id);
    assert.equal(shown.record.slots[shown.editableSlot].value, 'Tove');
    assert.equal(before.value.value, 'Tove');
    await assert.rejects(reader.readObject({imageId: IMAGE, objectId: member('denied').objectId}),
      {code: 'IMAGE_READ_DENIED'});
    const editing = await writer.readObject(subject);
    assert.deepEqual(editing, shown);
    const change = {...subject, slot: editing.editableSlot, versionToken: editing.record.versionToken, text: 'Ada'};
    const anchor = await reader.observePull({imageId: IMAGE, afterCursor: ''});
    await assert.rejects(reader.editTextSlot(change), {code: 'IMAGE_READ_DENIED'});
    assert.equal(await writer.editTextSlot(change), null);
    await assert.rejects(writer.editTextSlot({...change, text: 'Stale'}), {code: 'IMAGE_READ_CONFLICT'});
    const update = await reader.observePull({imageId: IMAGE, afterCursor: anchor.cursor});
    assert.ok(update.events.some(event => event.objectId === subject.objectId));
    const observed = await reader.readObject(subject);
    assert.equal(observed.record.slots[observed.editableSlot].value, 'Ada');
    assert.notEqual(observed.record.versionToken, change.versionToken);
    const after = await readAfter();
    assert.equal(after.value.value, 'Ada');
    assert.deepEqual(after.descriptor, before.descriptor);
    assert.equal(after.frontier, before.frontier + 1);
    for (const [name, record] of Object.entries(before.records)) {
      if (name !== 'text') assert.deepEqual(after.records[name], record);
    }
    assert.deepEqual(after.records.text.slots, {...before.records.text.slots, [change.slot]: {kind: 'text', value: 'Ada'}});
    const stable = ({slots, _version, updatedAt, ...properties}) => properties;
    assert.deepEqual(stable(after.records.text), stable(before.records.text));
    assert.ok(Date.parse(after.records.text.updatedAt) >= Date.parse(before.records.text.updatedAt));
    assert.notEqual(after.records.text._version, before.records.text._version);
    return after;
  } finally { reader.close(); writer.close(); }
}
