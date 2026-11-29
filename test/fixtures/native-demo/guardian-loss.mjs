import {fork} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {createConnection} from 'node:net';

const [role, heartbeat, controlPath, deadlineText, holdMode] = process.argv.slice(2);
const now = () => Number(process.hrtime.bigint() / 1_000_000n);
const deadline = Number(deadlineText);
const holdClose = holdMode === 'hold';
if (!Number.isSafeInteger(deadline) || deadline <= now()) process.exit(2);

if (role === 'descendant') {
  let stopped = false, released = false, lastBeat;
  const beat = () => { lastBeat = String(Date.now()); writeFileSync(heartbeat, lastBeat); };
  const finish = (code) => { clearInterval(writer); clearTimeout(watchdog); process.exit(code); };
  beat();
  const writer = setInterval(beat, 5);
  const watchdog = setTimeout(() => finish(2), Math.max(0, deadline - now()));
  process.on('SIGTERM', () => {});
  process.on('disconnect', () => finish(1));
  process.on('message', (command) => {
    if (command === 'release') {
      released = true;
      if (stopped) finish(0);
    } else if (command === 'stop') {
      if (stopped) return;
      stopped = true; clearInterval(writer);
      if (!holdClose || released) finish(0);
      process.send({event: 'held', heartbeat: lastBeat});
    } else if (command === 'probe' && stopped && holdClose && !released) {
      process.send({event: 'still-alive'});
    } else finish(1);
  });
  process.send({event: 'ready'});
} else if (role === 'payload') {
  let child, childExited = false, stopping = false, released = false, terminalSent = false, socketClosed = false;
  let failure, shutdown, input = '', resolveChildClose, resolveHeld, resolveSocketClose;
  const childClosed = new Promise((resolve) => { resolveChildClose = resolve; });
  const childHeld = new Promise((resolve) => { resolveHeld = resolve; });
  const controlClosed = new Promise((resolve) => { resolveSocketClose = resolve; });
  const control = createConnection(controlPath);
  const watchdog = setTimeout(() => fail(new Error('fixture original-clock deadline')), deadline - now());

  function send(record) {
    if (control.destroyed || !control.writable) return;
    try { control.write(JSON.stringify(record) + '\n', (error) => { if (error) fail(error); }); }
    catch (error) { fail(error); }
  }
  function tellChild(command) {
    if (!child?.connected) return;
    try { child.send(command, (error) => { if (error && !childExited) fail(error); }); }
    catch (error) { fail(error); }
  }
  function fail(error) {
    failure ??= error;
    if (!released) { released = true; tellChild('release'); }
    // This is the fixture's retained direct child, never a recovered PID/PGID.
    if (child && !childExited && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); }
      catch (cause) { failure = new Error(`${failure.message}; fixture kill: ${cause.message}`, {cause: failure}); }
    }
    if (terminalSent) control.destroy();
    stop();
  }
  function stop() {
    stopping = true;
    if (shutdown) return shutdown;
    // Retain the terminal promise before any operation can fail/reenter stop.
    shutdown = Promise.resolve().then(async () => {
      if (child) {
        tellChild('stop');
        // The sole successful receipt gate: an acknowledgement is not closure.
        await (holdClose ? childHeld : childClosed);
      }
      terminalSent = true;
      send(failure ? {event: 'failed', message: String(failure.message).slice(0, 256)} : {event: 'closed'});
      control.end();
      if (!socketClosed) await controlClosed;
      clearTimeout(watchdog);
      process.exit(failure ? 1 : 0);
    }).catch(async (error) => {
      fail(error);
      if (child) await childClosed;
      control.destroy();
      if (!socketClosed) await controlClosed;
      clearTimeout(watchdog); process.exit(1);
    });
    return shutdown;
  }
  function admit() {
    if (stopping || child || now() >= deadline) {
      fail(new Error('fixture fork admission closed')); return;
    }
    // No await between admission and retaining the child. A later stop drains it.
    child = fork(new URL(import.meta.url),
      ['descendant', heartbeat, '', deadlineText, holdMode],
      {execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
    child.on('error', fail);
    child.once('exit', () => { childExited = true; });
    child.once('close', (code, signal) => {
      if (!stopping || code !== 0 || signal !== null) {
        failure ??= new Error(`fixture descendant closed (${code}/${signal})`);
      }
      resolveChildClose();
      if (!stopping) stop();
    });
    child.on('message', (message) => {
      if (message?.event === 'ready' && Object.keys(message).length === 1) {
        if (!stopping) {
          send({event: 'ready'});
          process.stdout.write('{"event":"native-viewer-ready"}\n');
        }
      } else if (message?.event === 'held' && Object.keys(message).length === 2 &&
          typeof message.heartbeat === 'string') {
        resolveHeld(message.heartbeat);
      } else if (message?.event === 'still-alive' && Object.keys(message).length === 1) {
        send(message);
      } else fail(new Error('invalid fixture descendant message'));
    });
    childHeld.then((value) => send({event: 'held', heartbeat: value})).catch(fail);
    if (released) tellChild('release');
  }
  control.on('data', (chunk) => {
    input += chunk.toString('utf8');
    if (input.length > 1024) { fail(new Error('oversized fixture command')); return; }
    let end;
    while ((end = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, end); input = input.slice(end + 1);
      try {
        const message = JSON.parse(line);
        if (!message || Object.keys(message).length !== 1) throw new Error('invalid fixture command');
        if (message.command === 'admit') admit();
        else if (message.command === 'stop') stop();
        else if (message.command === 'release') { released = true; tellChild('release'); }
        else if (message.command === 'probe') tellChild('probe');
        else throw new Error('unknown fixture command');
      } catch (error) { fail(error); }
    }
  });
  control.on('error', fail);
  control.on('end', () => { if (!terminalSent) fail(new Error('fixture control ended before closure')); });
  control.once('close', () => {
    socketClosed = true; resolveSocketClose();
    if (!terminalSent) fail(new Error('fixture control lost before closure'));
  });
  process.on('SIGTERM', () => fail(new Error('fixture payload received SIGTERM')));
} else process.exit(2);
