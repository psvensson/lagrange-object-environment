import assert from 'node:assert/strict';

export function assertYaxoTextDelta(before, after, {slot, text, commits}) {
  assert.equal(before.application, 'YAXO');
  assert.deepEqual(before.value, {kind: 'text', value: 'Tove'});
  assert.deepEqual(before.records.text.slots[slot], before.value);
  const expected = structuredClone(before);
  expected.records.text._version += commits;
  expected.frontier += commits;
  const updatedAt = Date.parse(after.records.text.updatedAt);
  assert.ok(Number.isFinite(updatedAt) && updatedAt >= Date.parse(before.records.text.updatedAt));
  expected.records.text.updatedAt = after.records.text.updatedAt;
  expected.records.text.slots[slot] = {kind: 'text', value: text};
  expected.value = {kind: 'text', value: text};
  assert.deepEqual(after, expected, 'only the admitted text field, record version and image frontier may advance');
}
