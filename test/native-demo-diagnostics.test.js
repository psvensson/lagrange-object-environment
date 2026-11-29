import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DEMO_DIAGNOSTIC_PHASES, openDemoDiagnostics} from '../examples/native-cluster/demo-diagnostics.js';

const phases = ['initialization', 'operation', 'protocol', 'cleanup', 'shutdown-ceiling'];

test('diagnostic reserve retains first failure per phase across chunk boundaries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'demo-diagnostics-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'records'); const failures = [];
  const sink = openDemoDiagnostics(file, (error) => failures.push(error));
  assert.deepEqual(DEMO_DIAGNOSTIC_PHASES, phases);
  assert.ok(Object.isFrozen(DEMO_DIAGNOSTIC_PHASES));
  for (const message of ['first', 'replacement']) for (const phase of phases) {
    const line = Buffer.from(JSON.stringify({event: 'demo-worker-failure', phase,
      errors: [{name: 'Error', code: 'E', message}]}) + '\n');
    for (let i = 0; i < line.length; i += 7) sink.write(line.subarray(i, i + 7));
  }
  sink.close(); sink.close();
  assert.deepEqual(failures, []);
  const records = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map((record) => record.phase), phases);
  assert.ok(records.every((record) => record.errors[0].message === 'first'));
});

test('five individually valid large records cannot exceed the private file allowance', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'demo-diagnostic-reserve-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'records'), failures = [], admitted = [];
  const sink = openDemoDiagnostics(file, (error) => failures.push(error), (record) => admitted.push(record));
  const text = '\u0000'.repeat(96);
  const lines = phases.map((phase) => Buffer.from(JSON.stringify({event: 'demo-worker-failure', phase,
    errors: Array.from({length: 8}, () => ({name: text, code: text, message: text})),
  }) + '\n'));
  for (const line of lines) assert.ok(line.length <= 16384, 'each record is independently admissible');
  const retained = Buffer.concat(lines.slice(0, 4));
  assert.ok(retained.length <= 65536);
  assert.ok(Buffer.concat(lines).length > 65536, 'the fifth record spends the cumulative allowance');
  for (const line of lines.slice(0, 4)) sink.write(line);
  // Repeated phases do not consume another part of the reserve.
  sink.write(lines[0]);
  assert.deepEqual(failures, []);
  sink.write(lines[4]); sink.write(lines[4]); sink.close();
  assert.equal(failures.length, 1);
  assert.deepEqual(admitted.map((record) => record.phase), phases.slice(0, 4));
  assert.deepEqual(await readFile(file), retained, 'retain the prefix without any partial fifth write');
});

for (const value of ['x'.repeat(16384), '{partial',
  JSON.stringify({event: 'demo-worker-failure', phase: 'foreign',
    errors: [{name: 'Error', code: 'E', message: 'otherwise valid sixth phase'}]}) + '\n',
  JSON.stringify({event: 'demo-worker-failure', phase: 'cleanup', errors: [{name: '', code: '', message: '', extra: true}]}) + '\n']) {
  test('malformed or unbounded diagnostic is a bounded process failure', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'demo-invalid-diagnostic-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const failures = []; const file = join(root, 'records');
    const sink = openDemoDiagnostics(file, (error) => failures.push(error));
    sink.write(Buffer.from(value)); sink.close();
    assert.equal(failures.length, 1); assert.equal((await readFile(file)).length, 0);
  });
}
