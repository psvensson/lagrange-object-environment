import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fork} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createDemoSnapshotReader} from '../examples/native-cluster/demo-snapshot-evidence.js';
import {openDemoDiagnostics} from '../examples/native-cluster/demo-diagnostics.js';
import {SOURCE_DEVELOPMENT} from '../examples/native-cluster/runtime-selection.js';
import {exportSourceEvidence} from './native-cluster/source-evidence.js';

const fixture = new URL('./fixtures/native-demo/worker.mjs', import.meta.url);
async function ownedWorker(t, mode = 'normal') {
  const root = await mkdtemp(join(tmpdir(), 'oe-demo-worker-'));
  const log = join(root, 'events');
  const privateDiagnostics = mode.startsWith('ceiling-');
  const records = [], diagnosticFailures = [];
  const sink = privateDiagnostics ? openDemoDiagnostics(join(root, 'node-0.log.diagnostics'),
    (error) => diagnosticFailures.push(error), (record) => records.push(record)) : null;
  let child;
  try {
    child = fork(fixture, [mode, log], {cwd: root, execArgv: [],
      env: {PATH: process.env.PATH, LC_ALL: 'C'},
      stdio: privateDiagnostics ? ['ignore', 'pipe', 'pipe', 'ipc', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc']});
  } catch (error) {
    sink?.close(); await rm(root, {recursive: true, force: true}); throw error;
  }
  const messages = []; let stderr = '', stdout = '', closed = false;
  child.on('message', (message) => messages.push(message));
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-65536); });
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-65536); });
  child.on('error', () => {});
  // Node 22 can omit ChildProcess.close after a parent-initiated IPC
  // disconnect. Observe all public custody facts, never exit alone.
  const close = new Promise((resolve) => {
    let status, outputClosed = false, errorClosed = false, ipcClosed = false, diagnosticClosed = !sink;
    const settle = () => {
      if (status && outputClosed && errorClosed && ipcClosed && diagnosticClosed) {
        closed = true; resolve(status);
      }
    };
    child.once('exit', (code, signal) => { status = {code, signal}; settle(); });
    child.stdout.once('close', () => { outputClosed = true; settle(); });
    child.stderr.once('close', () => { errorClosed = true; settle(); });
    child.once('disconnect', () => { ipcClosed = true; settle(); });
    if (sink) {
      child.stdio[4].on('data', (chunk) => sink.write(chunk));
      child.stdio[4].on('error', (error) => diagnosticFailures.push(error));
      child.stdio[4].once('close', () => { sink.close(); diagnosticClosed = true; settle(); });
    }
  });
  t.after(async () => { if (!closed) child.kill('SIGKILL'); await close;
    await rm(root, {recursive: true, force: true}); });
  async function events() { try { return (await readFile(log, 'utf8')).trim().split('\n'); } catch { return []; } }
  async function until(predicate) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const found = await predicate(); if (found) return found;
      if (closed) throw new Error('Early child close: ' + stderr);
      await sleep(5);
    }
    throw new Error('Worker fixture deadline: ' + stderr);
  }
  return {root, child, close, events, until, messages, records, diagnosticFailures,
    get stderr() { return stderr; }, get stdout() { return stdout; },
    async ready() { await until(() => messages.some((m) => m.event === 'worker-ready')); },
    async request(id, command) {
      child.send({id, command});
      return until(() => messages.find((m) => m.id === id));
    },
  };
}

for (const [mode, stage, receipt, prefix] of [
  ['ceiling-init-held', 'initialization-pending', 'initialize', []],
  ['ceiling-stop-held', 'lifecycle-pending', 'runtime-close', [['runtime-stop', 'pending']]],
  ['ceiling-operation-held', 'lifecycle-pending', 'start-enter', [['operation', 'pending']]],
  ['ceiling-service-held', 'lifecycle-pending', 'service-close', [['service-close', 'pending']]],
  ['ceiling-deployment-held', 'lifecycle-pending', 'deployment-close',
    [['service-close', 'rejected'], ['deployment-close', 'pending']]],
  ['ceiling-all-return', 'lifecycle-fulfilled', 'runtime-returned',
    [['service-close', 'fulfilled'], ['deployment-close', 'fulfilled'], ['runtime-stop', 'fulfilled']]],
  ['ceiling-return-live', 'lifecycle-fulfilled', 'runtime-returned', [['runtime-stop', 'fulfilled']]],
  ['ceiling-reject-live', 'lifecycle-rejected', 'runtime-rejected', [['runtime-stop', 'rejected']]],
]) {
  test(`the actual private shutdown ceiling reports ${mode}`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t, mode);
    if (mode === 'ceiling-init-held') {
      await worker.until(async () => (await worker.events()).includes('initialize'));
    } else {
      await worker.ready();
      if (mode === 'ceiling-operation-held') {
        worker.child.send({id: 1, command: 'start'});
        await worker.until(async () => (await worker.events()).includes('start-enter'));
      } else {
        await worker.request(1, 'start');
        if (prefix.some(([name]) => name === 'service-close')) await worker.request(2, 'install');
      }
    }
    worker.child.kill('SIGTERM');
    await worker.until(async () => (await worker.events()).includes(receipt));
    assert.deepEqual(await worker.close, {code: 1, signal: null});
    assert.deepEqual(worker.diagnosticFailures, []);
    assert.equal(worker.stderr, '', 'the pre-exit observation must use the private diagnostic FD');
    assert.equal(worker.stdout, '');
    const ceiling = worker.records.filter((record) => record.phase === 'shutdown-ceiling');
    assert.equal(ceiling.length, 1);
    assert.equal(ceiling[0].event, 'demo-worker-failure');
    assert.deepEqual(ceiling[0].errors.slice(1).map(({name, code}) => [name, code]), prefix);
    const error = ceiling[0].errors[0];
    assert.equal(error.name, 'Error');
    assert.equal(error.code, 'OE_DEMO_SHUTDOWN_CEILING');
    const match = /^stage=([a-z-]+); boundMs=(\d+); elapsedMs=(\d+)$/.exec(error.message);
    assert.ok(match, 'fixed bounded observation fields, without arbitrary runtime data');
    assert.equal(match[1], stage);
    assert.equal(Number(match[2]), 250);
    assert.ok(Number.isSafeInteger(Number(match[3])) && Number(match[3]) >= 0);
    let previousEnd = 0;
    for (const {code, message} of ceiling[0].errors.slice(1)) {
      const timing = /^startMs=(\d+)(?:; endMs=(\d+))?$/.exec(message);
      assert.ok(timing, 'only monotonic shutdown offsets may enter the receipt');
      const start = Number(timing[1]);
      assert.ok(start >= previousEnd && start <= Number(match[3]));
      assert.equal(timing[2] === undefined, code === 'pending');
      if (timing[2] !== undefined) {
        previousEnd = Number(timing[2]);
        assert.ok(previousEnd >= start && previousEnd <= Number(match[3]));
        if (mode === 'ceiling-deployment-held') assert.ok(previousEnd - start >= 20);
      }
    }
    if (mode === 'ceiling-reject-live') {
      assert.deepEqual(worker.records.map((record) => record.phase), ['cleanup', 'shutdown-ceiling']);
      assert.ok(worker.records[0].errors.some((error) => error.message === 'fixture-stop-rejected'));
    } else assert.equal(worker.records.length, 1);

    if (mode === 'ceiling-return-live' || mode === 'ceiling-deployment-held') {
      // This is the admitted record written by the actual worker over FD 4,
      // not a constructed diagnostic standing in for the production channel.
      const directory = join(worker.root, 'export');
      const failure = new Error('Owned worker reached its shutdown ceiling');
      const manifest = await exportSourceEvidence({directory, runDirectory: worker.root,
        selection: {...SOURCE_DEVELOPMENT, specifier: 'file:///admitted/lagrange/src/public-api.js'},
        phases: [], durationMs: Number(match[3]), failure, failureStage: 'Stopping the demo processes'});
      assert.equal(manifest.outcome, 'failed');
      assert.deepEqual(manifest.exportFailures, []);
      assert.deepEqual(JSON.parse(await readFile(join(directory, 'diagnostics.json'), 'utf8')),
        [{owner: 'node-0', phase: 'shutdown-ceiling', errors: ceiling[0].errors}]);
    }
  });
}

test('a clean stop exits without spending the armed shutdown ceiling', {timeout: 5000}, async (t) => {
  const worker = await ownedWorker(t, 'ceiling-clean');
  await worker.ready(); await worker.request(1, 'start');
  worker.child.kill('SIGTERM');
  assert.deepEqual(await worker.close, {code: 0, signal: null});
  assert.equal((await worker.events()).at(-1), 'runtime-returned');
  assert.deepEqual(worker.records, []);
  assert.deepEqual(worker.diagnosticFailures, []);
  assert.equal(worker.stderr, '');
});

for (const [mode, code] of [['owned', 0], ['late', 0], ['independent', 1], ['aggregate', 1], ['cleanup', 1]]) {
  test('real worker attributes install cancellation: ' + mode, {timeout: 5000}, async t => {
    const worker = await ownedWorker(t, 'cancel-install-' + mode);
    await worker.ready();
    await worker.request(1, 'start');
    worker.child.send({id: 2, command: 'install'});
    await worker.until(async () => (await worker.events()).includes('installed'));
    worker.child.kill('SIGTERM');
    assert.deepEqual(await worker.close, {code, signal: null});
    assert.equal((await worker.events()).at(-1), 'runtime-close');
    assert.equal(worker.messages.some(message => message.id === 2), false);
    assert.equal(worker.stderr.includes('"phase":"operation"'), mode === 'independent' || mode === 'aggregate');
    assert.equal(worker.stderr.includes('"phase":"cleanup"'), mode === 'cleanup');
  });
}

for (const stage of ['create', 'listen']) {
  for (const rejects of [false, true]) {
    const mode = (rejects ? 'reject-' : 'stop-') + stage;
    test('real worker attributes pending service acquisition: ' + mode, {timeout: 5000}, async t => {
      const worker = await ownedWorker(t, mode);
      await worker.ready();
      await worker.request(1, 'start');
      worker.child.send({id: 2, command: 'install'});
      await worker.until(async () => (await worker.events()).includes(stage + '-pending'));
      worker.child.kill('SIGTERM');
      assert.deepEqual(await worker.close, {code: rejects ? 1 : 0, signal: null});
      const acquiredService = stage === 'listen' || !rejects;
      const cleanup = [...(acquiredService ? ['service-close'] : []), 'deployment-close', 'runtime-close'];
      assert.deepEqual((await worker.events()).slice(-cleanup.length), cleanup);
      assert.equal(worker.messages.some(message => message.id === 2), false);
      assert.equal(worker.stderr.includes('"phase":"operation"'), rejects);
      assert.equal(worker.stderr.includes('independent ' + stage + ' failure'), rejects);
    });
  }
}

for (const mode of ['slow-init', 'slow-start', 'slow-listen']) {
  test(`parent disconnect during ${mode} retains acquisitions and never disconnects twice`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t, mode);
    if (mode === 'slow-init') await worker.until(async () => (await worker.events()).includes('initialize'));
    else {
      await worker.ready();
      if (mode === 'slow-start') worker.child.send({id: 1, command: 'start'});
      else { await worker.request(1, 'start'); worker.child.send({id: 2, command: 'install'}); }
      await worker.until(async () => (await worker.events()).includes(mode === 'slow-start' ? 'start-enter' : 'listen-enter'));
    }
    worker.child.disconnect();
    const status = await worker.close;
    assert.equal(status.signal, null);
    assert.equal(worker.stderr.includes('ERR_IPC_DISCONNECTED'), false);
    assert.equal(worker.stderr.includes('unhandled'), false);
    const events = await worker.events();
    if (mode === 'slow-init') assert.deepEqual(events, ['initialize', 'initialized']);
    else assert.equal(events.at(-1), 'runtime-close');
    if (mode === 'slow-listen') {
      assert.deepEqual(events.slice(-3), ['service-close', 'deployment-close', 'runtime-close']);
      assert.equal(worker.messages.some((m) => m.id === 2 && m.ok), false);
    }
  });
}

test('SIGTERM during pending startup closes the late runtime', {timeout: 5000}, async (t) => {
  const worker = await ownedWorker(t, 'slow-start'); await worker.ready();
  worker.child.send({id: 1, command: 'start'});
  await worker.until(async () => (await worker.events()).includes('start-enter'));
  worker.child.kill('SIGTERM'); await worker.close;
  assert.equal((await worker.events()).at(-1), 'runtime-close');
  assert.equal(worker.messages.some((m) => m.id === 1 && m.ok), false);
});

for (const command of ['unknown', 'duplicate']) {
  test(`invalid ${command} command fails and closes the worker`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t); await worker.ready(); await worker.request(1, 'start');
    worker.child.send(command === 'duplicate' ? {id: 1, command: 'members'} : {id: 2, command});
    assert.equal((await worker.close).code, 1);
    assert.match(worker.stderr, /Invalid demo command/);
    assert.equal((await worker.events()).at(-1), 'runtime-close');
  });
}

for (const mode of ['send-throw', 'send-callback']) {
  test(`${mode} is fatal and closes all acquired resources`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t, mode); await worker.ready(); await worker.request(1, 'start');
    worker.child.send({id: 2, command: 'install'});
    assert.equal((await worker.close).code, 1);
    assert.match(worker.stderr, /send-failure/);
    assert.deepEqual((await worker.events()).slice(-3), ['service-close', 'deployment-close', 'runtime-close']);
  });
}

test('bounded worker diagnostics retain separate cleanup errors and tolerate cause cycles', {timeout: 5000}, async (t) => {
  const worker = await ownedWorker(t, 'cleanup-errors'); await worker.ready();
  await worker.request(1, 'start'); await worker.request(2, 'install');
  worker.child.kill('SIGTERM'); assert.equal((await worker.close).code, 1);
  const line = worker.stderr.trim(); assert.ok(Buffer.byteLength(line) < 16384);
  const report = JSON.parse(line); assert.ok(report.errors.length <= 8);
  for (const text of ['service-cleanup', 'image-cleanup', 'raw-cleanup']) assert.match(line, new RegExp(text));
  assert.equal(worker.stdout, '');
});


test('worst-case escaped diagnostic fields remain below the process boundary byte limit', {timeout: 5000}, async (t) => {
  const worker = await ownedWorker(t, 'diagnostic-bounds'); await worker.ready();
  await worker.request(1, 'start'); await worker.request(2, 'install');
  worker.child.kill('SIGTERM'); assert.equal((await worker.close).code, 1);
  assert.ok(Buffer.byteLength(worker.stderr) < 16384);
  const report = JSON.parse(worker.stderr); assert.equal(report.errors.length, 8);
  for (const error of report.errors) {
    for (const value of Object.values(error)) assert.ok(value.length <= 96);
  }
});

test('private snapshot and revoke cross the worker protocol as bounded receipts, never full history', {timeout: 5000}, async (t) => {
  const worker = await ownedWorker(t); await worker.ready();
  await worker.request(1, 'start'); await worker.request(2, 'install');
  const reader = createDemoSnapshotReader(join(worker.root, 'evidence'));
  const before = await worker.request(3, 'snapshot');
  assert.equal(before.ok, true); assert.ok(before.value.byteLength > 16384);
  assert.ok(Buffer.byteLength(JSON.stringify(before)) < 16384);
  const baseline = await reader.read(before.value);
  assert.equal(baseline.snapshot.history.length, 800);
  assert.deepEqual(await worker.request(4, 'revoke'), {id: 4, ok: true, value: {revoked: true}});
  const after = await reader.read((await worker.request(5, 'snapshot')).value);
  assert.deepEqual(after.snapshot, baseline.snapshot);
  worker.child.kill('SIGTERM'); assert.equal((await worker.close).code, 0);
});

for (const command of ['snapshot', 'revoke']) {
  test(`${command} before installation is an operation failure with retained worker cleanup`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t); await worker.ready(); await worker.request(1, 'start');
    worker.child.send({id: 2, command});
    assert.equal((await worker.close).code, 1);
    assert.match(worker.stderr, /expected serving/);
    assert.equal((await worker.events()).at(-1), 'runtime-close');
  });
  test(`SIGTERM during private ${command} cannot send a late success`, {timeout: 5000}, async (t) => {
    const worker = await ownedWorker(t, `slow-${command}`); await worker.ready();
    await worker.request(1, 'start'); await worker.request(2, 'install');
    worker.child.send({id: 3, command});
    await worker.until(async () => (await worker.events()).includes(`${command}-enter`));
    worker.child.kill('SIGTERM'); await worker.close;
    assert.equal(worker.messages.some((message) => message.id === 3 && message.ok), false);
    assert.deepEqual((await worker.events()).slice(-3), ['service-close', 'deployment-close', 'runtime-close']);
  });
}
