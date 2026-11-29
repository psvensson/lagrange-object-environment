import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fork} from 'node:child_process';
import {access, mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {verifyDemoGuardian} from '../examples/native-cluster/demo-guardian.js';
import {startDemoProcess} from '../examples/native-cluster/demo-process.js';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'oe-demo-guardian-'));
  t.after(() => rm(root, {recursive: true, force: true})); return root;
}
async function heartbeat(path) {
  for (let i = 0; i < 300; i++) {
    const value = await readFile(path, 'utf8').catch(() => '');
    if (value) return value;
    await sleep(5);
  }
  throw new Error('No fixture heartbeat');
}

const fixtureNow = () => Number(process.hrtime.bigint() / 1_000_000n);

// Losing the production guardian deliberately loses its descendant witness.
// This private fixture retains its own witness; heartbeat silence is not one.
async function guardianLossFixture(t, startedAt, {holdClose = false} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'oe-demo-guardian-'));
  const errors = [], failures = [], watchers = new Set(), peers = new Set();
  let server, peer, owner, listening = false, listenerClosing = false, listenerClosed = true;
  let admissionOpen = true, admitted = false, released = false, terminal = false, ready = false;
  let held, alive = 0, ownerClosed = false, cleanupPromise, cleanupDeadline, input = '';
  // Setup failures have exactly the same owner as failures after helper return.
  t.after(() => { release(); return cleanup(); });

  const wake = () => { for (const watcher of [...watchers]) watcher(); };
  function record(error) { if (!errors.includes(error)) errors.push(error); wake(); }
  function until(predicate, deadline, phase, ignoreErrors = false) {
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer); watchers.delete(check);
        if (error) reject(error); else resolve(value);
      };
      const check = () => {
        try {
          if (!ignoreErrors && errors.length) throw errors[0];
          if (!(deadline > fixtureNow())) throw new Error(`fixture ${phase} deadline`);
          const value = predicate(); if (value) finish(null, value);
        } catch (error) { finish(error); }
      };
      const timer = setTimeout(() => finish(new Error(`fixture ${phase} deadline`)),
        Math.max(0, deadline - fixtureNow()));
      watchers.add(check); check();
    });
  }
  function send(command, required = true) {
    if (!peer || peer.destroyed || !peer.writable) {
      if (required) record(new Error(`fixture control unavailable for ${command}`));
      return;
    }
    try { peer.write(JSON.stringify({command}) + '\n', (error) => { if (error) record(error); }); }
    catch (error) { record(error); }
  }
  function release() { released = true; send('release', false); }
  function stopOwner() {
    try { owner?.stop().catch(record); } catch (error) { record(error); }
  }
  function closeListener() {
    admissionOpen = false;
    if (!server || !listening || listenerClosing || listenerClosed) return;
    listenerClosing = true;
    server.close((error) => { if (error) record(error); });
  }
  function receive(chunk) {
    input += chunk.toString('utf8');
    if (input.length > 1024) { record(new Error('oversized fixture reply')); return; }
    let end;
    while ((end = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, end); input = input.slice(end + 1);
      try {
        const value = JSON.parse(line);
        if (value?.event === 'ready' && Object.keys(value).length === 1) ready = true;
        else if (value?.event === 'held' && Object.keys(value).length === 2 &&
            typeof value.heartbeat === 'string') held = value.heartbeat;
        else if (value?.event === 'still-alive' && Object.keys(value).length === 1) alive++;
        else if (value?.event === 'closed' && Object.keys(value).length === 1) {
          if (holdClose && !released) throw new Error('fixture closed before held descendant was released');
          terminal = true;
        } else if (value?.event === 'failed' && Object.keys(value).length === 2 &&
            typeof value.message === 'string') throw new Error(`fixture failed: ${value.message}`);
        else throw new Error('invalid fixture reply');
      } catch (error) { record(error); }
      wake();
    }
  }
  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    closeListener();
    cleanupDeadline = Math.min(fixtureNow() + 1000, startedAt + 4500);
    cleanupPromise = (async () => {
      try {
        if (errors.length) throw errors[0];
        if (admitted) {
          send('stop');
          await until(() => terminal, cleanupDeadline - 250, 'descendant close');
        }
        stopOwner();
        await until(() => !owner || ownerClosed, cleanupDeadline - 250, 'payload close');
      } catch (error) { record(error); }
      finally {
        if (errors.length) { release(); if (admitted) send('stop', false); }
        // Destroying a failed private channel makes the payload drain its
        // retained child. It cannot turn an absent closure receipt into success.
        for (const socket of peers) socket.destroy();
        closeListener(); stopOwner();
        try {
          await until(() => peers.size === 0 && listenerClosed && (!owner || ownerClosed),
            cleanupDeadline, 'resource retirement', true);
        } catch (error) { record(error); }
      }
      if (!errors.length && (!admitted || terminal)) {
        // This is reached only after real fixture and local resource closure.
        let removed = false;
        const removal = rm(root, {recursive: true, force: true}).then(() => { removed = true; wake(); }, record);
        try { await until(() => removed, cleanupDeadline, 'directory removal'); }
        catch (error) { record(error); }
        // Keep a handler on an operation that outlives the reporting deadline.
        removal.catch(record);
      }
      if (errors.length) throw new AggregateError(errors, 'guardian-loss fixture cleanup failed', {cause: errors[0]});
    })();
    return cleanupPromise;
  }

  try {
    server = createServer((socket) => {
      peers.add(socket);
      socket.on('error', record);
      socket.once('close', () => {
        peers.delete(socket);
        if (socket === peer && admitted && !terminal) record(new Error('fixture control closed without child closure'));
        wake();
      });
      if (!admissionOpen || peer) { socket.destroy(); return; }
      peer = socket; socket.on('data', receive);
      admitted = true; send('admit'); closeListener();
    });
    listenerClosed = false;
    server.on('error', (error) => {
      if (!listening) listenerClosed = true;
      record(error);
    });
    server.once('listening', () => {
      listening = true;
      if (!admissionOpen) closeListener();
      wake();
    });
    server.once('close', () => { listenerClosed = true; wake(); });
    try { server.listen(join(root, 'control.sock')); }
    catch (error) { listenerClosed = true; throw error; }
    await until(() => listening, startedAt + 2000, 'listen');
    if (!admissionOpen || fixtureNow() >= startedAt + 2000) throw new Error('fixture setup admission closed');
    owner = startDemoProcess({file: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/native-demo/guardian-loss.mjs', import.meta.url)),
        'payload', join(root, 'heartbeat'), join(root, 'control.sock'), String(startedAt + 3500),
        holdClose ? 'hold' : 'normal'], options: {}, logFile: join(root, 'loss.log'),
      label: 'lost', graceMs: 80, onFailure: (error) => failures.push(error)});
    owner.closed.then(() => { ownerClosed = true; wake(); }, record);
    await owner.ready(performance.now() + Math.max(0, startedAt + 2000 - fixtureNow()));
    await until(() => ready, startedAt + 2000, 'private ready');
  } catch (error) { record(error); await cleanup(); }

  return {root, owner, failures, cleanup, release,
    get descendantClosed() { return terminal; },
    held: () => until(() => held, cleanupDeadline - 250, 'held descendant'),
    async probe() {
      if (terminal) throw new Error('fixture closed before descendant liveness probe');
      const before = alive; send('probe');
      await until(() => alive > before, cleanupDeadline - 250, 'descendant liveness');
    }};
}

async function loseGuardian(fixture) {
  const exited = new Promise((resolve) => fixture.owner.child.once('exit', resolve));
  fixture.owner.child.kill('SIGKILL'); await exited;
  return {stopping: fixture.owner.stop()};
}

test('Linux guardian capability check ignores Python startup injection', async (t) => {
  const root = await directory(t); const marker = join(root, 'injected');
  await writeFile(join(root, 'sitecustomize.py'), `open(${JSON.stringify(marker)}, 'w').write('injected')`);
  const previous = process.env.PYTHONPATH; process.env.PYTHONPATH = root;
  try { await verifyDemoGuardian(); }
  finally { if (previous === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = previous; }
  const failures = [];
  const owner = startDemoProcess({file: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/native-demo/native.mjs', import.meta.url)), 'close'],
    options: {env: {...process.env, PYTHONPATH: root}}, logFile: join(root, 'isolation.log'),
    label: 'isolation', onFailure: (error) => failures.push(error), graceMs: 150});
  t.after(() => owner.stop());
  assert.equal((await owner.closed).code, 0); assert.deepEqual(failures, []);
  await assert.rejects(readFile(marker), {code: 'ENOENT'});
});

test('parent death independently drains a native payload and pipe-free resistant descendant', {timeout: 5000}, async (t) => {
  const root = await directory(t);
  const parent = fork(new URL('./fixtures/native-demo/parent.mjs', import.meta.url), [root],
    {execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
  t.after(async () => { parent.kill('SIGKILL'); await sleep(2100); });
  const ready = new Promise((resolve) => parent.once('message', resolve));
  const exited = new Promise((resolve) => parent.once('exit', resolve));
  await ready; await heartbeat(join(root, 'heartbeat'));
  parent.kill('SIGKILL'); await exited; await sleep(300);
  const before = await readFile(join(root, 'heartbeat'), 'utf8'); await sleep(60);
  assert.equal(await readFile(join(root, 'heartbeat'), 'utf8'), before);
});

test('unexpected guardian death reports custody loss without signaling a reused group id', {timeout: 5000}, async (t) => {
  const startedAt = fixtureNow();
  const f = await guardianLossFixture(t, startedAt);
  const {stopping} = await loseGuardian(f);
  const before = await readFile(join(f.root, 'heartbeat'), 'utf8'); await sleep(100);
  assert.notEqual(await readFile(join(f.root, 'heartbeat'), 'utf8'), before,
    'lost custody must not trigger speculative group signals');
  await f.cleanup();
  const status = await stopping;
  assert.equal(status.killed, true); assert.equal(status.signal, 'SIGKILL'); assert.ok(f.failures.length);
  assert.equal(f.descendantClosed, true);
});

test('guardian-loss directory cleanup awaits a held descendant after its heartbeat stops', {timeout: 5000}, async (t) => {
  const startedAt = fixtureNow();
  const f = await guardianLossFixture(t, startedAt, {holdClose: true});
  await loseGuardian(f);
  let finished = false;
  const cleaning = f.cleanup();
  cleaning.then(() => { finished = true; }, () => { finished = true; });
  try {
    const pausedHeartbeat = await f.held();
    await f.probe(); // Actual descendant replies while its writer is paused.
    assert.equal(finished, false);
    assert.equal(f.descendantClosed, false);
    await access(f.root);
    assert.equal(await readFile(join(f.root, 'heartbeat'), 'utf8'), pausedHeartbeat);
  } finally { f.release(); }
  await cleaning;
  assert.equal(f.descendantClosed, true);
  await assert.rejects(access(f.root), {code: 'ENOENT'});
});
