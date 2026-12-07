import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ownedProcess} from './process-owner.js';

const actionName = 'mapped_native_live_observation';
const phases = ['MAPPED', 'CHANGED', 'WITHDRAWN', 'PASSED'];

function observed(stdout) {
  return stdout.split('\n').slice(0, -1).map(line => line.trim().replace('test ' + actionName + ' ... ', ''))
    .filter(line => line.startsWith('NATIVE_LIVE_')).map(line => line.slice('NATIVE_LIVE_'.length));
}

export function startLiveAction({testBinary, endpoint, credentialFile, runDirectory, oracle, startAction = ownedProcess}) {
  return startAction(testBinary, ['--ignored', '--exact', actionName, '--nocapture', '--test-threads=1'],
    {cwd: runDirectory, env: {...process.env, LC_ALL: 'C', LC_NUMERIC: 'C',
      OE_CLUSTER_ENDPOINT: endpoint, OE_CLUSTER_CREDENTIAL: credentialFile,
      OE_LIVE_RESTORED: join(runDirectory, 'restored'), OE_LIVE_ORACLE: oracle}});
}

export async function runLiveAction({action, runDirectory, control, deadline, signal, onMapped = () => {}, writeMarker = writeFile}) {
  const end = () => Math.min(deadline, performance.now() + 40_000);
  async function phase(index) {
    signal.throwIfAborted();
    const seen = await action.until(({stdout}) => {
      const completed = observed(stdout);
      return completed.length >= index + 1 && completed;
    }, Math.max(1, end() - performance.now()), 'native live ' + phases[index]);
    assert.deepEqual(seen, phases.slice(0, index + 1));
    signal.throwIfAborted();
  }
  await phase(0);
  onMapped();
  await control.update(end());
  await phase(1);
  await control.restrict(end());
  await phase(2);
  await control.restore(end());
  signal.throwIfAborted();
  const waiting = await action.until(({stdout, exited}) => ({phases: observed(stdout), exited}),
    Math.max(1, end() - performance.now()), 'native still mapped before Refresh');
  assert.deepEqual(waiting, {phases: phases.slice(0, 3), exited: false});
  await writeMarker(join(runDirectory, 'restored'), 'restored\n', {mode: 0o600, flag: 'wx'});
  await phase(3);
  const closed = await action.until(({exited, status, stdout}) => exited && {status, phases: observed(stdout)},
    Math.max(1, end() - performance.now()), 'native live teardown');
  assert.deepEqual(closed, {status: {code: 0, signal: null}, phases});
}

// Reconstruct the four allowed writes against the independent baseline,
// including the complete intermediate/terminal objects carried by history.
export function assertLiveDelta(before, after) {
  const nonce = before.descriptor.name.match(/^Native cluster integration (.+)$/u)?.[1];
  assert(nonce);
  const expected = structuredClone(before);
  const records = new Map(expected.records.map(record => [record.id, record]));
  const theme = records.get(records.get('environment/catalog').slots.defaultTheme.objectId);
  assert.equal(theme.indexed.length, 1);
  const token = records.get(theme.indexed[0].objectId);
  assert.equal(token.slots.path.value, 'text.primary');
  const changes = [
    [before.project.id, 'project-name', 'Live project ' + nonce],
    [before.target.id, 'title', 'Live selection ' + nonce],
    [token.id, 'value', '#84352a'],
    [token.id, 'value', '#29704c'],
  ];
  assert.deepEqual(after.history.slice(0, before.history.length), before.history);
  const tail = after.history.slice(before.history.length);
  assert.equal(tail.length, changes.length);
  for (const [index, [id, slot, value]] of changes.entries()) {
    const event = tail[index];
    const record = records.get(id);
    assert.equal(typeof event.at, typeof record.updatedAt);
    assert(Number.isFinite(Date.parse(event.at)), 'a dated Images history event is required');
    record.updatedAt = event.at;
    record._version++;
    record.slots[slot] = {kind: 'text', value};
    assert.deepEqual(event, {type: 'object.put', at: event.at, objectId: id,
      objectVersion: record._version, object: record, revision: before.history.at(-1).revision + index + 1});
    expected.history.push(structuredClone(event));
  }
  expected.project = records.get(before.project.id);
  expected.target = records.get(before.target.id);
  expected.descriptor.name = changes[0][2];
  assert.deepEqual(after, expected, 'all neighboring records, membership, edges, fields and prior history remain exact');
}
