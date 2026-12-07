// The private relay only changes timing of two identified GTK editor messages.
// The independent reader and the concurrent winner use the real service directly.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {MAX_REQUEST_BYTES} from '../../src/image-read-connection.js';
import {IMAGE} from '../../examples/native-cluster/deployment.js';
import {assertYaxoTextDelta} from './yaxo-edit-snapshot.js';
import {connectYaxo} from './yaxo-network-journey.js';
import {ownedProcess} from './process-owner.js';

async function bytes(stream, maximum) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maximum) throw new Error('GTK acceptance message exceeded its byte limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function forward(url, body, authorization, signal) {
  return new Promise((resolve, reject) => {
    const post = request(url, {method: 'POST', signal, agent: false, headers: {
      authorization, 'content-type': 'application/json', 'content-length': body.length,
    }}, response => {
      bytes(response, 2 * 1024 * 1024).then(data => resolve({status:response.statusCode, data}), reject);
    });
    post.once('error', reject);
    post.end(body);
  });
}

async function editorRelay({endpoint, token, objectId, winner, signal}) {
  const upstream = new URL('/v1/read', endpoint);
  assert.equal(upstream.origin, endpoint);
  assert.equal(upstream.hostname, '127.0.0.1');
  const pending = new Set(), writes = [];
  const activity = new Map();
  const lifetime = new AbortController();
  const controller = AbortSignal.any([signal, lifetime.signal]);
  const failure = Promise.withResolvers();
  failure.promise.catch(() => {});
  let displayed, slot;
  async function handle(req, res, requestSignal) {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/read');
    assert(req.headers.authorization === 'Bearer ' + token, 'expected only the GTK writer credential');
    const body = await bytes(req, MAX_REQUEST_BYTES);
    const input = JSON.parse(body);
    const operation = ['session', 'project', 'object', 'observe', 'edit-text-slot'].includes(input.operation)
      ? input.operation : 'unknown';
    const label = operation === 'object' && input.objectId === objectId ? 'selected-object' : operation;
    let counts = activity.get(label);
    if (!counts) {
      counts = {started:0, replies:0, lastHttp:null, lastRequestMs:null};
      activity.set(label, counts);
    }
    const started = performance.now();
    counts.started++;
    let attempt;
    if (input.operation === 'edit-text-slot') {
      assert.equal(input.objectId, objectId);
      assert.equal(input.imageId, IMAGE);
      assert.equal(input.slot, slot);
      assert.ok(input.versionToken === displayed, 'writer submitted the token returned by its last object read');
      attempt = {text:input.text, status:null};
      writes.push(attempt);
      if (input.text === 'Stale') {
        const admittedToken = await winner('Winner');
        assert.ok(input.versionToken === admittedToken, 'the independent winning CAS overtook exactly the held GTK token');
      }
    }
    const response = await forward(upstream, body, req.headers.authorization, requestSignal);
    counts.replies++;
    counts.lastHttp = response.status;
    counts.lastRequestMs = Math.round(performance.now() - started);
    if (input.operation === 'object' && input.objectId === objectId && response.status === 200) {
      const shown = JSON.parse(response.data).result;
      displayed = shown.record.versionToken;
      slot = shown.editableSlot;
    }
    if (attempt) {
      attempt.status = response.status;
      if (input.text === 'Uncertain') {
        const reply = JSON.parse(response.data);
        assert.equal(response.status, 200);
        assert.equal(reply.principal, 'development-editor');
        assert.equal(reply.ok, true);
        assert.equal(reply.result, null);
        // A genuine commit has already been acknowledged by the service. Hold
        // its response until the native transport times out and closes the socket.
        if (!requestSignal.aborted) await once(requestSignal, 'abort');
        return;
      }
    }
    res.writeHead(response.status, {'content-type':'application/json', 'content-length':response.data.length});
    res.end(response.data);
  }
  const server = createServer((req, res) => {
    const disconnected = new AbortController();
    const cancelled = () => disconnected.abort();
    res.once('close', cancelled);
    const requestSignal = AbortSignal.any([controller, disconnected.signal]);
    const task = handle(req, res, requestSignal).catch(error => {
      if (!requestSignal.aborted) failure.reject(error);
      res.destroy();
    }).finally(() => { res.off('close', cancelled); pending.delete(task); });
    pending.add(task);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return {endpoint:'http://127.0.0.1:' + server.address().port, writes, failure:failure.promise, get slot() { return slot; },
    diagnostics() {
      const expected = new Map([['Ada', 'initial'], ['Stale', 'conflict'], ['Uncertain', 'ambiguous'], ['Final', 'final']]);
      return {requests: Object.fromEntries(activity), attempts: writes.slice(0, 8).map(attempt =>
        ({stage:expected.get(attempt.text) ?? 'other', http:attempt.status})), totalAttempts:writes.length};
    },
    async close() {
      lifetime.abort();
      const closing = new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closing;
      await Promise.all(pending);
    }};
}

export async function proveYaxoGtkEdit({testBinary, endpoint, credentialFile, editorCredentialFile,
  runDirectory, oracle, before, readAfter, deadline, signal, startAction = ownedProcess}) {
  const editorToken = (await readFile(editorCredentialFile, 'utf8')).trim();
  const objectId = before.records.text.id;
  const lifetime = new AbortController();
  const active = AbortSignal.any([lifetime.signal, signal, AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())))]);
  const writer = connectYaxo(endpoint, editorToken, active);
  let action, relay, stopping;
  const stop = () => { if (action) stopping ??= action.terminate(); };
  active.addEventListener('abort', stop, {once:true});
  const failures = [];
  try {
    assert.deepEqual(await writer.openSession(), {principal:'development-editor'});
    async function winner(text) {
      const shown = await writer.readObject({imageId:IMAGE, objectId});
      assert.equal(typeof shown.editableSlot, 'string');
      await writer.editTextSlot({imageId:IMAGE, objectId, slot:shown.editableSlot, text, versionToken:shown.record.versionToken});
      return shown.record.versionToken;
    }
    relay = await editorRelay({endpoint, objectId, token:editorToken, winner, signal:active});
    active.throwIfAborted();
    action = startAction(testBinary, ['--ignored','--exact','mapped_native_yaxo_edit','--nocapture','--test-threads=1'],
      {cwd:runDirectory, env:{...process.env, LC_ALL:'C', LC_NUMERIC:'C', OE_YAXO_ORACLE:oracle,
        OE_YAXO_ENDPOINT:relay.endpoint, OE_YAXO_SERVICE:endpoint, OE_YAXO_WRITER:editorCredentialFile, OE_YAXO_READER:credentialFile}});
    function phases(stdout) {
      return stdout.split('\n').slice(0,-1).map(line => line.replace(/^test mapped_native_yaxo_edit \.\.\. /u,'').trim())
        .filter(line => line.startsWith('YAXO_GTK_'));
    }
    const wait = (predicate, label) => Promise.race([relay.failure, action.until(predicate,
      Math.max(1, deadline - performance.now()), label)]);
    assert.deepEqual(await wait(({stdout}) => phases(stdout).length && phases(stdout), 'GTK ambiguous commit'), ['YAXO_GTK_AMBIGUOUS']);
    await winner('After timeout'); // forces a new passive inspector realization while editing is fenced
    const receipt = await wait(({stdout, exited, status}) => exited && {status, phases:phases(stdout)}, 'GTK editor closure');
    assert.deepEqual(receipt, {status:{code:0, signal:null}, phases:['YAXO_GTK_AMBIGUOUS','YAXO_GTK_PASSED']});
    assert.deepEqual(relay.writes, [{text:'Ada',status:200}, {text:'Stale',status:409},
      {text:'Uncertain',status:200}, {text:'Final',status:200}], 'the native writer never replays any gesture');
    assertYaxoTextDelta(before, await readAfter(), {slot: relay.slot, text: 'Final', commits: 5});
    active.throwIfAborted();
  } catch (error) {
    failures.push(error);
    // Keep the first cause intact. Emit only fixture stages, counts and HTTP
    // statuses from the relayed writer. The separate reader stays direct.
    if (relay) console.error('GTK writer transport', JSON.stringify(relay.diagnostics()));
  } finally {
    lifetime.abort();
    writer.close();
    for (const close of [async () => { stop(); if (stopping) assert.deepEqual(await stopping, {code:0,signal:null}); },
      () => relay?.close()]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    active.removeEventListener('abort', stop);
  }
  if (failures.length > 1) throw new AggregateError(failures, 'GTK edit journey or closure failed', {cause:failures[0]});
  if (failures.length) throw failures[0];
}
