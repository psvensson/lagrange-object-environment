import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Writable} from 'node:stream';
import {errorMonitor} from 'node:events';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createDemoProgress} from '../examples/native-cluster/demo-progress.js';
import {main} from '../examples/native-cluster/launch.js';

const CLI = new URL('../examples/native-cluster/launch.js', import.meta.url).href;
const ARGS = ['--images-checkout', '/unused-images', '--native-binary', '/unused-native'];
const execute = promisify(execFile);
const counts = (output) => ['error', 'close', 'finish', 'end'].map(event => output.listenerCount(event));
const signals = () => ['SIGINT', 'SIGTERM'].map(signal => process.listeners(signal));

function clock(t) {
  t.mock.timers.enable({apis: ['setInterval']});
  const set = globalThis.setInterval, clear = globalThis.clearInterval;
  const created = [], cleared = [];
  globalThis.setInterval = (...args) => { const handle = set(...args); created.push(handle); return handle; };
  globalThis.clearInterval = (handle) => { cleared.push(handle); return clear(handle); };
  t.after(() => {
    globalThis.setInterval = set;
    globalThis.clearInterval = clear;
    t.mock.timers.reset();
  });
  let at = 0;
  return {now: () => at, at(value) { at = value; }, tick() { t.mock.timers.tick(5_000); },
    disposed(expected = 1) {
      assert.equal(created.length, expected, 'one retained interval, no replacement');
      assert.deepEqual(cleared, created, 'clear the exact interval, not just silence its callback');
    }};
}

function writable(t, {hold = () => false, destroy} = {}) {
  const writes = [], chunks = [], callbacks = [], errors = [], trace = [], held = [];
  const output = new Writable({
    write(chunk, encoding, done) {
      const text = chunk.toString();
      chunks.push(text);
      if (hold(text)) held.push(done);
      else done();
    },
    ...(destroy ? {destroy} : {}),
  });
  const nativeWrite = output.write;
  output.write = function(text, callback) {
    writes.push(text);
    return nativeWrite.call(this, text, (error) => {
      callbacks.push({text, error}); trace.push('callback'); callback(error);
    });
  };
  // errorMonitor observes ordering without becoming another error handler that
  // could hide premature removal of the reporter's sole error protection.
  output.on(errorMonitor, (error) => { errors.push(error); trace.push('error'); });
  const baseline = counts(output);
  function release(error) { const done = held.shift(); assert.ok(done, 'a real _write is held'); done(error); }
  function releaseAll() { while (held.length) release(); }
  t.after(releaseAll);
  return {output, writes, chunks, callbacks, errors, trace, held, release, releaseAll,
    disposed() { assert.deepEqual(counts(output), baseline, 'all owned stream listeners removed'); }};
}

function reporter(t, time, sink) {
  const failures = [];
  const progress = createDemoProgress({output: sink.output, now: time.now,
    onFailure: (error) => failures.push(error)});
  t.after(() => { sink.releaseAll(); progress.close(); });
  return {progress, failures};
}

function observation(promise) {
  const state = {settled: false};
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

test('elapsed reminders quote the last receipt, preserve the overall clock and retire healthy output', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t);
  const {progress, failures} = reporter(t, time, sink);
  progress.stage('Runtime prerequisites admitted');
  time.at(12_500);
  assert.equal(sink.writes.length, 1, 'clock movement alone does not report anything');
  time.tick();
  time.at(21_000); progress.stage('Stopping the demo processes');
  time.at(27_000); time.tick();
  time.at(30_000); progress.stage('Stopping the demo processes');
  time.at(33_000); time.tick();
  assert.deepEqual(sink.writes, [
    '[0.0s] Runtime prerequisites admitted\n',
    '[12.5s] Still waiting for the session; last reported stage: Runtime prerequisites admitted; reported 12.5s ago\n',
    '[21.0s] Stopping the demo processes\n',
    '[27.0s] Still waiting for the session; last reported stage: Stopping the demo processes; reported 6.0s ago\n',
    '[30.0s] Stopping the demo processes\n',
    '[33.0s] Still waiting for the session; last reported stage: Stopping the demo processes; reported 3.0s ago\n',
  ]);
  assert.doesNotMatch(sink.writes.join(''), /Ready:|%|ETA|remaining|completed/);
  time.at(40_000);
  const closed = progress.close({succeeded: true});
  assert.equal(progress.close({succeeded: false}), closed, 'one terminal result and write');
  assert.equal(sink.writes.at(-1), '[40.0s] Demo session closed\n');
  const lines = sink.writes.length;
  progress.stage('Ready: a late callback cannot reopen output');
  progress.cancellationRequested();
  time.at(100_000); time.tick();
  assert.equal(sink.writes.length, lines);
  await closed;
  assert.deepEqual(sink.chunks, sink.writes, 'every accepted line reached the actual Writable');
  assert.equal(sink.output.destroyed, false);
  assert.equal(sink.output.writableEnded, false, 'stdout need not end for reporter closure');
  assert.deepEqual(failures, []);
  time.disposed(); sink.disposed();
});

for (const succeeded of [true, false]) {
  test(`Ready suppresses reminders; cancellation stays provisional until ${succeeded ? 'clean' : 'failed'} closure`, {timeout: 3000}, async (t) => {
    const time = clock(t), sink = writable(t);
    const {progress} = reporter(t, time, sink);
    progress.stage('Opening the native client');
    time.at(1_000); progress.stage('Ready: browse the Project');
    time.at(6_000); time.tick();
    time.at(11_000); time.tick();
    assert.equal(sink.writes.length, 2, 'a real Ready report suspends periodic output');
    time.at(12_000); progress.cancellationRequested();
    time.at(17_000); time.tick();
    assert.deepEqual(sink.writes.slice(2), [
      '[12.0s] Cancellation requested; waiting for session cleanup\n',
      '[17.0s] Cancellation requested; waiting for session cleanup\n',
    ]);
    time.at(18_000); progress.stage('Stopping the demo processes');
    time.at(23_000); time.tick();
    assert.equal(sink.writes.at(-1), '[23.0s] Still waiting for the session; last reported stage: ' +
      'Stopping the demo processes; reported 5.0s ago\n');
    await progress.close({succeeded, cancelled: true});
    assert.equal(sink.writes.at(-1), succeeded ? '[23.0s] Demo cancellation finished\n'
      : '[23.0s] Demo session ended after cancellation; inspect the reported error\n');
    const lines = sink.writes.length;
    time.at(100_000); time.tick();
    assert.equal(sink.writes.length, lines);
    time.disposed(); sink.disposed();
  });
}

test('close without error retains active and queued callbacks without inventing an error event', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: () => true});
  const {progress, failures} = reporter(t, time, sink);
  progress.stage('Opening the native client');
  progress.stage('A second actual report');
  assert.equal(sink.held.length, 1);
  assert.equal(sink.chunks.length, 1, 'the second write is in Node\'s real buffer');
  sink.output.destroy(); // Actual close only; active _write remains held.
  await nextTurn();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'ERR_STREAM_PREMATURE_CLOSE');
  assert.equal(sink.callbacks.length, 0);
  const closed = progress.close({succeeded: true}), state = observation(closed);
  progress.stage('Late report'); time.tick();
  await nextTurn();
  assert.equal(state.settled, false, 'close is not a substitute for owned callbacks');
  assert.equal(sink.writes.length, 2);
  time.disposed();
  sink.release();
  await assert.rejects(closed, (error) => error === failures[0]);
  assert.equal(sink.callbacks.length, 2);
  assert.equal(sink.callbacks[0].error, null);
  assert.equal(sink.callbacks[1].error.code, 'ERR_STREAM_DESTROYED');
  assert.deepEqual(sink.errors, [], 'there is no future error event to wait for');
  assert.equal(failures.length, 1);
  sink.disposed();
});

test('already closed does not mean the preexisting error event has been emitted', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t), failure = new Error('preexisting output failure');
  sink.output.destroy(failure);
  assert.equal(sink.output.closed, true);
  assert.deepEqual(sink.errors, []);
  const {progress, failures} = reporter(t, time, sink);
  progress.stage('Must not be admitted');
  const closed = progress.close({succeeded: true});
  assert.equal(sink.output.listenerCount('error'), 1, 'observe the queued error before cleanup');
  await assert.rejects(closed, (error) => error === failure);
  assert.deepEqual(failures, [failure]);
  assert.deepEqual(sink.errors, [failure]);
  assert.deepEqual(sink.writes, []);
  time.disposed(0); sink.disposed();
});

test('an error emitted before adoption does not require a second terminal event', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t), failure = new Error('past output failure');
  sink.output.once('error', () => {}); // Only the pre-adoption event needs this fixture owner.
  sink.output.destroy(failure);
  await nextTurn();
  assert.equal(sink.output.listenerCount('error'), 0);
  assert.deepEqual(sink.errors, [failure]);
  const {progress, failures} = reporter(t, time, sink);
  await assert.rejects(progress.close(), (error) => error === failure);
  assert.deepEqual(sink.errors, [failure]);
  assert.deepEqual(failures, [failure]);
  time.disposed(0); sink.disposed();
});

test('pre-errored ordinary asynchronous destruction retains observation until its actual receipt', {timeout: 3000}, async (t) => {
  const time = clock(t), failure = new Error('delayed destruction');
  let finishDestroy;
  const sink = writable(t, {destroy(error, done) { finishDestroy = () => { finishDestroy = null; done(error); }; }});
  t.after(() => finishDestroy?.());
  sink.output.destroy(failure);
  assert.equal(sink.output.closed, false);
  const {progress, failures} = reporter(t, time, sink);
  const closed = progress.close(), state = observation(closed);
  await nextTurn();
  assert.equal(state.settled, false);
  assert.equal(sink.output.listenerCount('error'), 1);
  assert.deepEqual(sink.errors, []);
  finishDestroy();
  await assert.rejects(closed, (error) => error === failure);
  assert.deepEqual(failures, [failure]);
  assert.deepEqual(sink.errors, [failure]);
  time.disposed(0); sink.disposed();
});

test('periodic asynchronous write failure drains every callback but observes only the actual error event', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: (text) => text.includes('Still waiting')});
  const {progress, failures} = reporter(t, time, sink);
  progress.stage('Runtime prerequisites admitted');
  await nextTurn();
  time.at(5_000); time.tick();
  progress.stage('A report queued behind the held reminder');
  const failure = new Error('asynchronous output refusal');
  sink.release(failure);
  assert.deepEqual(failures, [failure], 'failure notification does not await another stage');
  assert.deepEqual(sink.callbacks.slice(-2).map(item => item.error), [failure, failure]);
  assert.deepEqual(sink.errors, [], 'Writable calls back before emitting its error');
  const closed = progress.close({succeeded: true});
  assert.equal(sink.output.listenerCount('error'), 1, 'the failed callback cannot retire error protection');
  await assert.rejects(closed, (error) => error === failure);
  assert.deepEqual(sink.errors, [failure]);
  assert.equal(sink.trace.at(-1), 'error');
  progress.stage('Late report'); time.tick();
  assert.equal(sink.writes.length, 3);
  assert.doesNotMatch(sink.writes.join(''), /Demo session closed/);
  assert.deepEqual(failures, [failure]);
  time.disposed(); sink.disposed();
});

test('a failed terminal write rejects otherwise successful reporter closure', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: (text) => text.includes('Demo session closed')});
  const {progress, failures} = reporter(t, time, sink);
  progress.stage('Stopping the demo processes');
  await nextTurn();
  const closed = progress.close({succeeded: true}), state = observation(closed);
  assert.equal(progress.close(), closed);
  await nextTurn();
  assert.equal(state.settled, false);
  time.disposed();
  const failure = new Error('terminal output failure');
  sink.release(failure);
  await assert.rejects(closed, (error) => error === failure);
  assert.deepEqual(failures, [failure]);
  assert.deepEqual(sink.errors, [failure]);
  sink.disposed();
});

for (const heldEarlierWrite of [false, true]) {
  test(`a periodic before-admission throw invents no event wait${heldEarlierWrite ? ' and retains earlier work' : ''}`, {timeout: 3000}, async (t) => {
    const time = clock(t), sink = writable(t, {hold: () => heldEarlierWrite});
    const {progress, failures} = reporter(t, time, sink);
    progress.stage('Opening the native client');
    await nextTurn();
    const failure = new Error('before write admission'), nativeWrite = sink.output.write;
    sink.output.write = function(text, callback) {
      if (text.includes('Still waiting')) throw failure;
      return nativeWrite.call(this, text, callback);
    };
    assert.doesNotThrow(() => time.tick());
    assert.deepEqual(failures, [failure]);
    const closed = progress.close({succeeded: true}), state = observation(closed);
    if (heldEarlierWrite) {
      await nextTurn();
      assert.equal(state.settled, false);
      sink.release();
    }
    await assert.rejects(closed, (error) => error === failure);
    time.tick(); progress.stage('Late report');
    assert.equal(sink.writes.length, 1);
    assert.deepEqual(sink.errors, []);
    assert.equal(sink.output.writable, true);
    time.disposed(); sink.disposed();
  });
}

test('a prior synchronous failure cannot bypass a subsequently queued stream error', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t), first = new Error('before admission'), later = new Error('stream failed later');
  const {progress, failures} = reporter(t, time, sink);
  sink.output.write = () => { throw first; };
  progress.stage('Opening the native client');
  sink.output.destroy(later);
  const closed = progress.close();
  assert.equal(sink.output.listenerCount('error'), 1);
  await assert.rejects(closed, (error) => error === first);
  assert.deepEqual(failures, [first]);
  assert.deepEqual(sink.errors, [later]);
  time.disposed(); sink.disposed();
});

test('actual main rejects terminal output failure after the session returned successfully', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: (text) => text.includes('Demo session closed')});
  const listeners = signals(), previousCode = process.exitCode;
  t.after(() => { process.exitCode = previousCode; });
  process.exitCode = 72;
  let signal, calls = 0;
  const running = main(ARGS, {output: sink.output, async runSession(options, context) {
    calls++; signal = context.signal;
    assert.equal(options.imagesCheckout, '/unused-images');
    context.onStage('Runtime prerequisites admitted');
  }});
  const state = observation(running);
  await nextTurn();
  assert.equal(calls, 1);
  assert.equal(state.settled, false);
  assert.equal(signal.aborted, false);
  const failure = new Error('terminal write rejected');
  sink.release(failure);
  await assert.rejects(running, (error) => error === failure);
  assert.equal(signal.reason, failure);
  assert.equal(process.exitCode, 72, 'an output-induced abort is not signal cancellation or exit zero');
  assert.doesNotMatch(sink.writes.join(''), /Cancellation requested|Demo cancellation/);
  assert.deepEqual(signals(), listeners);
  time.disposed(); sink.disposed();
});

test('actual main preserves the session error before a distinct reporting error', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: (text) => text.includes('Demo session failed')});
  const listeners = signals(), sessionError = new Error('session cleanup failed'), outputError = new Error('reporting failed');
  const running = main(ARGS, {output: sink.output, async runSession() { throw sessionError; }});
  observation(running);
  await nextTurn();
  assert.match(sink.writes.at(-1), /Demo session failed/);
  sink.release(outputError);
  await assert.rejects(running, (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [sessionError, outputError]);
    assert.equal(error.cause, sessionError);
    return true;
  });
  assert.deepEqual(signals(), listeners);
  time.disposed(); sink.disposed();
});

test('actual main deduplicates an output error propagated through session cancellation', {timeout: 3000}, async (t) => {
  const time = clock(t), sink = writable(t, {hold: () => true}), listeners = signals();
  const previousCode = process.exitCode;
  t.after(() => { process.exitCode = previousCode; });
  process.exitCode = 73;
  let signal;
  const running = main(ARGS, {output: sink.output, runSession(options, context) {
    signal = context.signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  }});
  observation(running);
  const failure = new Error('first output failed');
  sink.release(failure);
  await assert.rejects(running, (error) => error === failure && !(error instanceof AggregateError));
  assert.equal(signal.reason, failure);
  assert.equal(process.exitCode, 73);
  assert.doesNotMatch(sink.writes.join(''), /Cancellation requested|Demo session closed|Demo cancellation/);
  assert.deepEqual(signals(), listeners);
  time.disposed(); sink.disposed();
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  for (const succeeded of [true, false]) {
    test(`actual main ${signal} preserves exit ${code} after ${succeeded ? 'clean' : 'failed'} session closure`, {timeout: 5000}, async () => {
      // An ordinary child delivers a real OS signal without involving the test
      // runner's own signal handlers. execFile owns/reaps it under a fixed cap.
      const source = `
        import assert from 'node:assert/strict';
        import {main} from ${JSON.stringify(CLI)};
        const before = ['SIGINT', 'SIGTERM'].map(name => process.listeners(name));
        const outputListeners = ['error', 'close', 'finish', 'end'].map(name => process.stdout.listenerCount(name));
        let rejected = false;
        try {
          await main(${JSON.stringify(ARGS)}, {async runSession(options, {signal, onStage}) {
            onStage('Ready: controlled session');
            setImmediate(() => process.kill(process.pid, ${JSON.stringify(signal)}));
            await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
            onStage('Stopping the demo processes');
            if (!${succeeded}) throw signal.reason;
          }});
        } catch (error) { rejected = true; assert.match(error.message, /Demo interrupted|Demo terminated/); }
        assert.equal(rejected, ${!succeeded});
        assert.equal(process.exitCode, ${code});
        assert.deepEqual(['SIGINT', 'SIGTERM'].map(name => process.listeners(name)), before);
        assert.deepEqual(['error', 'close', 'finish', 'end'].map(name => process.stdout.listenerCount(name)), outputListeners);
      `;
      await assert.rejects(execute(process.execPath, ['--input-type=module', '-e', source],
        {timeout: 3000, killSignal: 'SIGKILL'}), (error) => {
        assert.equal(error.code, code);
        assert.equal(error.killed, false);
        assert.match(error.stdout, /Cancellation requested; waiting for session cleanup/);
        assert.match(error.stdout, succeeded ? /Demo cancellation finished/
          : /Demo session ended after cancellation; inspect the reported error/);
        assert.ok(error.stdout.indexOf('Cancellation requested') < error.stdout.indexOf('Stopping the demo processes'));
        assert.doesNotMatch(error.stdout, /Demo session closed/);
        return true;
      });
    });
  }
}
