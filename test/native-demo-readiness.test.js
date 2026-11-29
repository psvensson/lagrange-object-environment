import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {performance} from 'node:perf_hooks';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {probeDemoReadiness} from '../examples/native-cluster/demo-readiness.js';
import {projectDemoReadinessDetails, copyDemoReadinessDetails} from '../examples/native-cluster/demo-readiness-details.js';
import {runDemoCohort} from '../examples/native-cluster/demo-cohort.js';
import {SOURCE_DEVELOPMENT} from '../examples/native-cluster/runtime-selection.js';
import {exportSourceEvidence} from './native-cluster/source-evidence.js';

function readinessResult(ready, details = {}) {
  return {ready, details: projectDemoReadinessDetails(details)};
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

async function serve(t, handler) {
  const server = createServer((request, response) => {
    response.on('error', () => {}); // A deliberately refused body may be cancelled by the client.
    handler(request, response);
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return {configuration: {node: {restApiPort: server.address().port}}};
}

test('public readiness consumes only the canonical 200/true and 503/false verdicts', async t => {
  let requests = 0;
  const node = await serve(t, (request, response) => {
    assert.equal(request.url, '/readyz');
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.accept, 'application/json');
    requests++;
    response.writeHead(requests === 1 ? 503 : 200, {'content-type': 'application/json'});
    response.end(JSON.stringify(requests === 1
      ? {ready: false, state: 'READY', phase: 'FORMED'}
      : {ready: true, arbitraryDiagnostic: {ready: false}}));
  });
  const pending = await probeDemoReadiness(node, {deadline: performance.now() + 5000});
  assert.equal(pending.ready, false);
  assert.equal(pending.details.state, 'READY');
  assert.equal(pending.details.phase, 'FORMED');
  const ready = await probeDemoReadiness(node, {deadline: performance.now() + 5000});
  assert.equal(ready.ready, true);
  assert.equal(Object.hasOwn(ready.details, 'arbitraryDiagnostic'), false);
  assert.ok(Object.isFrozen(pending) && Object.isFrozen(pending.details));
});

for (const [name, status, body] of [
  ['200 with false', 200, '{"ready":false}'],
  ['503 with true', 503, '{"ready":true}'],
  ['missing verdict', 200, '{"state":"READY"}'],
  ['string verdict', 200, '{"ready":"true"}'],
  ['array body', 200, '[{"ready":true}]'],
  ['malformed JSON', 200, '{"ready":'],
  ['invalid UTF-8', 200, Buffer.from([123, 34, 114, 101, 97, 100, 121, 34, 58, 255, 125])],
  ['unexpected status', 404, '{"ready":false}'],
]) {
  test(`public readiness rejects ${name}`, async t => {
    const node = await serve(t, (_request, response) => {
      response.writeHead(status, {'content-type': 'application/json'});
      response.end(body);
    });
    await assert.rejects(probeDemoReadiness(node, {deadline: performance.now() + 5000}));
  });
}

for (const declared of [true, false]) {
  test(`public readiness rejects an oversized ${declared ? 'declared' : 'streamed'} body`, async t => {
    const body = JSON.stringify({ready: true, padding: 'x'.repeat(65_537)});
    const node = await serve(t, (_request, response) => {
      response.writeHead(200, {'content-type': 'application/json',
        ...(declared ? {'content-length': String(Buffer.byteLength(body))} : {})});
      response.write(body);
      response.end();
    });
    await assert.rejects(probeDemoReadiness(node, {deadline: performance.now() + 5000}), /oversized/i);
  });
}

test('public readiness refuses redirects instead of probing another endpoint', async t => {
  const paths = [];
  const node = await serve(t, (request, response) => {
    paths.push(request.url);
    response.writeHead(302, {location: '/different-owner'});
    response.end('{"ready":true}');
  });
  await assert.rejects(probeDemoReadiness(node, {deadline: performance.now() + 5000}));
  assert.deepEqual(paths, ['/readyz']);
});

for (const cancellation of ['outer cancellation', 'shared deadline']) {
  test(`public readiness drains a held body on ${cancellation}`, {timeout: 5000}, async t => {
    const entered = deferred(), closed = deferred();
    const node = await serve(t, (request, response) => {
      request.socket.once('close', closed.resolve);
      response.writeHead(200, {'content-type': 'application/json'});
      response.write('{"ready":');
      entered.resolve();
    });
    const controller = new AbortController();
    const reason = new Error('caller stopped readiness');
    const pending = probeDemoReadiness(node, {deadline: performance.now() +
      (cancellation === 'shared deadline' ? 1000 : 4000), signal: controller.signal});
    // Attach rejection observation before the deadline or deliberate abort.
    const outcome = pending.then(value => ({value}), error => ({error}));
    try {
      await entered.promise;
      if (cancellation === 'outer cancellation') controller.abort(reason);
      const result = await outcome;
      assert.ok(result.error);
      if (cancellation === 'outer cancellation') assert.equal(result.error, reason);
      else assert.match(result.error.message, /deadline/);
      await closed.promise;
    } finally { controller.abort(reason); await outcome; }
  });
}

test('an expired or already-aborted readiness request acquires no connection', async t => {
  let requests = 0;
  const node = await serve(t, (_request, response) => { requests++; response.end('{"ready":true}'); });
  await assert.rejects(probeDemoReadiness(node, {deadline: performance.now() - 1}), /deadline/);
  const controller = new AbortController();
  const reason = new Error('already cancelled'); controller.abort(reason);
  await assert.rejects(probeDemoReadiness(node, {deadline: performance.now() + 5000,
    signal: controller.signal}), error => error === reason);
  assert.equal(requests, 0);
});

test('malformed optional HTTP diagnostics never replace either valid serving verdict', async t => {
  let calls = 0;
  const node = await serve(t, (_request, response) => {
    const ready = calls++ > 0;
    response.writeHead(ready ? 200 : 503, {'content-type': 'application/json'});
    response.end(JSON.stringify({ready, reasons: 'unavailable', priorityRecoveryReasonCodes: [{}],
      phase: {private: 'do-not-export'}, state: 'password:hunter2', phaseRank: 1.5,
      readinessEpoch: Number.MAX_SAFE_INTEGER + 1, controlPlaneRecoveryReady: 'true',
      retryAfterMs: -1, arbitraryDiagnostic: {ready: !ready}}));
  });
  for (const ready of [false, true]) {
    const result = await probeDemoReadiness(node, {deadline: performance.now() + 5000});
    assert.equal(result.ready, ready);
    for (const field of ['reasons', 'priorityRecoveryReasonCodes', 'phase', 'state', 'phaseRank',
      'readinessEpoch', 'controlPlaneRecoveryReady', 'retryAfterMs']) {
      assert.equal(result.details[field], null, field);
    }
    assert.deepEqual(result.details.truncatedFields, []);
    assert.equal(JSON.stringify(result).includes('hunter2'), false);
    assert.equal(Object.hasOwn(result.details, 'arbitraryDiagnostic'), false);
  }
});

test('passive details distinguish unavailable reasons, empty reasons and an explicitly bounded prefix', () => {
  assert.equal(projectDemoReadinessDetails({}).reasons, null);
  assert.equal(projectDemoReadinessDetails({reasons: null}).reasons, null);
  assert.equal(projectDemoReadinessDetails({reasons: [null]}).reasons, null);
  assert.equal(projectDemoReadinessDetails({reasons: new Array(1)}).reasons, null);
  assert.deepEqual(projectDemoReadinessDetails({reasons: []}).reasons, []);
  const reasons = Array.from({length: 33}, (_, index) => `REASON_${index}`);
  const projected = projectDemoReadinessDetails({reasons,
    priorityRecoveryReasonCodes: [...reasons.slice(0, 32)], truncatedFields: ['phase']});
  assert.deepEqual(projected.reasons, reasons.slice(0, 32));
  assert.deepEqual(projected.priorityRecoveryReasonCodes, reasons.slice(0, 32));
  assert.deepEqual(projected.truncatedFields, ['reasons']);
  reasons[0] = 'changed-after-projection';
  assert.equal(projected.reasons[0], 'REASON_0');
  assert.ok(Object.isFrozen(projected) && Object.isFrozen(projected.reasons)
    && Object.isFrozen(projected.priorityRecoveryReasonCodes) && Object.isFrozen(projected.truncatedFields));
  const malformed = projectDemoReadinessDetails({reasons: [{private: 'hidden'}, ...reasons]});
  assert.equal(malformed.reasons, null);
  assert.deepEqual(malformed.truncatedFields, ['reasons']);
});

test('passive details retain exact numeric and code bounds without coercion or string truncation', () => {
  const details = projectDemoReadinessDetails({phase: 'x'.repeat(128), state: 'x'.repeat(129),
    phaseRank: -1, readinessEpoch: Number.MAX_SAFE_INTEGER, readinessStageRank: 0,
    recoveryStageRank: 1.5, publishedControlPlaneEpoch: Infinity,
    publishedControlPlaneRequiredAckCount: NaN, publishedControlPlaneAcknowledgedCount: '2',
    publishedControlPlanePendingAckCount: 0, stableWindowMs: 0, stableElapsedMs: 500,
    retryAfterMs: 0.125, controlPlaneRecoveryReady: 'true', backgroundWorkReady: false});
  assert.equal(details.phase, 'x'.repeat(128));
  assert.equal(details.state, null);
  assert.equal(details.readinessEpoch, Number.MAX_SAFE_INTEGER);
  for (const field of ['readinessStageRank', 'publishedControlPlanePendingAckCount', 'stableWindowMs']) {
    assert.equal(details[field], 0, field);
  }
  for (const field of ['phaseRank', 'recoveryStageRank', 'publishedControlPlaneEpoch',
    'publishedControlPlaneRequiredAckCount', 'publishedControlPlaneAcknowledgedCount', 'controlPlaneRecoveryReady']) {
    assert.equal(details[field], null, field);
  }
  assert.equal(details.stableElapsedMs, 500);
  assert.equal(details.retryAfterMs, 0.125);
  assert.equal(details.backgroundWorkReady, false);
  assert.equal(projectDemoReadinessDetails({retryAfterMs: 0}).retryAfterMs, 0);
  assert.equal(projectDemoReadinessDetails({retryAfterMs: Infinity}).retryAfterMs, null);
});

test('diagnostic projection excludes known credentials before retaining any token prefix', () => {
  const secret = 'a'.repeat(64);
  for (const value of ['password:hunter2', 'safe-token:hunter2', `prefix-${secret}-suffix`,
    'x'.repeat(110) + secret, 'Bearer hidden']) {
    const details = projectDemoReadinessDetails({state: value, reasons: [value]});
    assert.equal(details.state, null);
    assert.equal(details.reasons, null);
    assert.equal(JSON.stringify(details).includes(secret), false);
    assert.equal(JSON.stringify(details).includes('hunter2'), false);
  }
});

test('diagnostic projection and normalized copies do not invoke accessors or serialize private objects', () => {
  let reads = 0;
  const raw = {reasons: ['original-allocation-incomplete'],
    seedContact: {credential: 'private-value'}, progressContract: {private: 'private-value'}};
  Object.defineProperty(raw, 'phase', {enumerable: true, get() { reads++; return 'TRAFFIC_READY'; }});
  Object.defineProperty(raw, 'unlisted', {enumerable: true, get() { reads++; throw new Error('private'); }});
  raw.toJSON = () => { throw new Error('raw serialization is forbidden'); };
  const projected = projectDemoReadinessDetails(raw);
  assert.equal(reads, 0);
  assert.equal(projected.phase, null);
  assert.deepEqual(projected.reasons, ['original-allocation-incomplete']);
  const input = structuredClone(projected);
  input.unlisted = raw;
  input.toJSON = raw.toJSON;
  Object.defineProperty(input, 'privateGetter', {get() { reads++; throw new Error('private'); }});
  const copied = copyDemoReadinessDetails(input);
  assert.deepEqual(copied, projected);
  input.reasons[0] = 'changed-after-copy';
  assert.deepEqual(copied.reasons, ['original-allocation-incomplete']);
  assert.ok(Object.isFrozen(copied) && Object.isFrozen(copied.reasons));
  assert.equal(JSON.stringify(copied).includes('private-value'), false);
  Object.defineProperty(input, 'state', {get() { reads++; return 'ready'; }});
  assert.throws(() => copyDemoReadinessDetails(input));
  const accessorReasons = ['pending'];
  Object.defineProperty(accessorReasons, '0', {get() { reads++; return 'pending'; }});
  assert.equal(projectDemoReadinessDetails({reasons: accessorReasons}).reasons, null);
  assert.equal(reads, 0);
});

// These controlled owners prove the cohort's interaction policy. Actual node
// startup, Images installation and mapped GTK are the separate live CI gate.
function cohortFixture({probeReadiness, membership, installError, startupMs = 2000} = {}) {
  const nodes = ['seed', 'joiner-a', 'joiner-b'].map((id, index) => ({index,
    configuration: {node: {id, restApiPort: 18000 + index}}}));
  const calls = [], deadlines = [], failures = [], stopped = [];
  const controller = new AbortController();
  let installed = 0, nativeStarts = 0, memberReads = 0;
  const options = {nodes, signal: controller.signal, probeReadiness, pollMs: 1, startupMs,
    startWorker(node, fail) {
      failures.push(fail);
      return {
        assertAlive() {},
        async ready(deadline) { deadlines.push(deadline); calls.push(`worker-ready:${node.index}`); },
        async request(command, deadline) {
          deadlines.push(deadline); calls.push(`${command}:${node.index}`);
          if (command === 'start') return {started: true};
          if (command === 'members') {
            memberReads++;
            return membership ? membership(memberReads, nodes)
              : nodes.map(node => ({nodeId: node.configuration.node.id, status: 'active'}));
          }
          if (command === 'install') {
            installed++;
            if (installError) throw installError;
            return {host: '127.0.0.1', port: 1234, secure: false};
          }
          throw new Error('Unexpected fixture command');
        },
        async stop() { stopped.push(node.index); return {code: 0, signal: null}; },
      };
    },
    startNative() {
      nativeStarts++;
      return {assertAlive() {}, async ready(deadline) { deadlines.push(deadline); },
        closed: Promise.resolve({code: 0, signal: null}),
        async stop() { stopped.push('native'); return {code: 0, signal: null}; }};
    },
  };
  return {options, nodes, calls, deadlines, failures, stopped, controller,
    installed: () => installed, nativeStarts: () => nativeStarts, memberReads: () => memberReads};
}

function captureStartupObservation(fixture) {
  let observation;
  fixture.options.onStage = (stage, details) => {
    if (stage !== 'Stopping the demo processes') return;
    assert.equal(observation, undefined, 'startup evidence is emitted only once');
    observation = details.startupObservation;
  };
  return () => observation;
}

// This fixture states the public fields independently of the production catalog.
// The integrated proof below fails if any stage silently loses an allowed field.
function completePublicDetails() {
  return {phase: 'TRAFFIC_READY', state: 'join_ready', readinessStage: 'traffic_ready',
    recoveryStage: 'recovery_safe', startupAuthorityState: 'observed',
    startupAuthorityFailureReason: 'original-allocation-incomplete',
    startupAuthorityPublicationObservationState: 'published', recoveryProtocolState: 'recovering',
    publishedControlPlaneStatus: 'published', publishedControlPlaneObservationState: 'observed',
    publishedControlPlaneGateState: 'pending', phaseRank: 4, readinessEpoch: 7,
    readinessStageRank: 5, recoveryStageRank: 4, publishedControlPlaneEpoch: 6,
    publishedControlPlaneRequiredAckCount: 3, publishedControlPlaneAcknowledgedCount: 2,
    publishedControlPlanePendingAckCount: 1, stableWindowMs: 1000, stableElapsedMs: 500,
    retryAfterMs: 0.5, controlPlaneRecoveryReady: true, metadataPublicationReady: true,
    backgroundWorkReady: true, recoveryBlocked: false, startupAuthorityAvailable: true,
    publishedControlPlaneGateReady: true,
    reasons: ['original-allocation-incomplete', ...Array.from({length: 31}, (_, i) => `PENDING_${i}`)],
    priorityRecoveryReasonCodes: Array.from({length: 32}, (_, i) => `PRIORITY_${i}`),
    truncatedFields: ['reasons', 'priorityRecoveryReasonCodes']};
}

test('real HTTP reasons and progress survive the cohort and manifest without deciding readiness',
  {timeout: 10000}, async t => {
    const first = completePublicDetails();
    const last = {...completePublicDetails(), state: 'ready', readinessEpoch: 8,
      publishedControlPlaneGateState: 'ready', publishedControlPlaneAcknowledgedCount: 3,
      publishedControlPlanePendingAckCount: 0, startupAuthorityFailureReason: null,
      reasons: [], priorityRecoveryReasonCodes: [], truncatedFields: []};
    const secondEntered = deferred(), release = deferred();
    let requests = 0;
    const seed = await serve(t, (_request, response) => {
      if (++requests === 1) {
        response.writeHead(503, {'content-type': 'application/json'});
        response.end(JSON.stringify({...first, ready: false,
          reasons: [...first.reasons, 'OMITTED_REASON'],
          priorityRecoveryReasonCodes: [...first.priorityRecoveryReasonCodes, 'OMITTED_PRIORITY'],
          seedContact: {credential: 'private-http-value'}, progressContract: {private: 'private-http-value'}}));
      } else {
        response.writeHead(200, {'content-type': 'application/json'});
        secondEntered.resolve();
        release.promise.then(() => response.end(JSON.stringify({...last, ready: true})));
      }
    });
    const f = cohortFixture({probeReadiness: probeDemoReadiness, startupMs: 5000});
    f.nodes[0].configuration.node.restApiPort = seed.configuration.node.restApiPort;
    const evidence = captureStartupObservation(f);
    const running = runDemoCohort(f.options), outcome = running.catch(error => error);
    try {
      await Promise.race([secondEntered.promise, running.then(() => {
        throw new Error('Cohort closed before observing the second public probe');
      })]);
      assert.equal(f.installed(), 0, '503/false cannot be overridden by positive phase and recovery fields');
      assert.equal(f.nativeStarts(), 0);
      release.resolve();
      await running;
    } finally { release.resolve(); f.controller.abort(); await outcome; }
    assert.equal(requests, 2);
    assert.equal(f.installed(), 1);
    assert.equal(f.nativeStarts(), 1);
    assert.equal(new Set(f.deadlines).size, 1);
    const observed = evidence();
    assert.equal(observed.firstReadiness.round, 1);
    assert.equal(observed.firstReadiness.ready, false);
    assert.equal(observed.lastReadiness.round, 2);
    assert.equal(observed.lastReadiness.ready, true);
    assert.ok(observed.firstReadiness.elapsedMs <= observed.lastReadiness.elapsedMs);
    assert.deepEqual(observed.firstReadiness.details, first);
    assert.deepEqual(observed.lastReadiness.details, last);
    assert.ok(Object.isFrozen(observed.firstReadiness.details.reasons));
    assert.throws(() => { observed.firstReadiness.details.reasons[0] = 'changed'; }, TypeError);
    const root = await mkdtemp(join(tmpdir(), 'oe-public-probe-evidence-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const directory = join(root, 'export');
    const manifest = await exportSourceEvidence({directory,
      selection: {...SOURCE_DEVELOPMENT, specifier: 'file:///admitted/lagrange/src/public-api.js'},
      provenance: {startupObservation: observed}, durationMs: 100});
    assert.deepEqual(manifest.startupObservation, observed);
    assert.deepEqual(manifest.startupObservation.firstReadiness.details, first);
    assert.deepEqual(manifest.startupObservation.lastReadiness.details, last);
    const bytes = await readFile(join(directory, 'manifest.json'), 'utf8');
    assert.deepEqual(JSON.parse(bytes).startupObservation, observed);
    for (const excluded of ['private-http-value', 'OMITTED_REASON', 'OMITTED_PRIORITY', 'progressContract']) {
      assert.equal(bytes.includes(excluded), false, excluded);
    }
    assert.deepEqual(manifest.phases, [], 'poll evidence does not become a phase history');
    assert.deepEqual((await readdir(directory)).sort(), ['diagnostics.json', 'manifest.json', 'receipts.json']);
  });

test('the cohort rejects legacy booleans and accessor-backed probe results without installing', async () => {
  let reads = 0;
  const accessor = {details: projectDemoReadinessDetails({})};
  Object.defineProperty(accessor, 'ready', {get() { reads++; return true; }});
  const accessorDetails = {ready: true};
  Object.defineProperty(accessorDetails, 'details', {get() { reads++; return {}; }});
  for (const result of [true, false, {ready: true}, accessor, accessorDetails]) {
    const f = cohortFixture({probeReadiness: async () => result});
    const evidence = captureStartupObservation(f);
    await assert.rejects(runDemoCohort(f.options));
    assert.equal(f.installed(), 0);
    assert.equal(f.nativeStarts(), 0);
    assert.equal(evidence().firstReadiness, null);
    assert.equal(evidence().lastReadiness, null);
    assert.deepEqual(f.stopped, [0, 1, 2]);
  }
  assert.equal(reads, 0);
});

test('startup evidence distinguishes incomplete membership from an unattempted readiness probe', async () => {
  const entered = deferred(), held = deferred();
  let probes = 0;
  const rows = [{nodeId: 'seed', status: 'active'}, {nodeId: 'joiner-a', status: 'joining'}];
  const f = cohortFixture({membership(round) {
    if (round === 3) { entered.resolve(); return held.promise; }
    return rows;
  }, probeReadiness: async () => { probes++; return readinessResult(false); }});
  const evidence = captureStartupObservation(f);
  const reason = new Error('stop while the third membership request is held');
  const running = runDemoCohort(f.options), observed = running.catch(error => error);
  try {
    await Promise.race([entered.promise, running.then(() => {
      throw new Error('Cohort closed before the held membership request');
    })]);
    // The retained result must not alias data still owned by a worker/delegate.
    rows[1].status = 'active'; rows.push({nodeId: 'joiner-b', status: 'active'});
    f.controller.abort(reason);
    assert.equal(await observed, reason);
  } finally { held.resolve([]); f.controller.abort(reason); await observed; }
  await assert.rejects(running, error => error === reason);
  const record = evidence();
  assert.equal(record.membershipAttempts, 3);
  assert.equal(record.lastMembership.round, 2);
  assert.equal(record.lastMembership.complete, false);
  assert.deepEqual(record.lastMembership.rows,
    [{nodeId: 'seed', status: 'active'}, {nodeId: 'joiner-a', status: 'joining'}]);
  assert.equal(record.readinessAttempts, 0);
  assert.equal(record.firstReadiness, null);
  assert.equal(record.lastReadiness, null);
  assert.equal(probes, 0);
  assert.ok(Object.isFrozen(record) && Object.isFrozen(record.lastMembership)
    && Object.isFrozen(record.lastMembership.rows) && Object.isFrozen(record.lastMembership.rows[0]));
  assert.throws(() => { record.lastMembership.rows[0].status = 'changed'; }, TypeError);
  assert.deepEqual(f.stopped, [0, 1, 2]);
  assert.equal(f.installed(), 0);
});

test('startup evidence records a held first probe separately from a validated pending response', async () => {
  const entered = deferred(), held = deferred();
  const f = cohortFixture({probeReadiness(_node, {signal}) {
    signal.addEventListener('abort', () => held.reject(signal.reason), {once: true});
    entered.resolve(); return held.promise;
  }});
  const evidence = captureStartupObservation(f);
  const reason = new Error('stop while the first readiness probe is held');
  const running = runDemoCohort(f.options), observed = running.catch(error => error);
  try {
    await Promise.race([entered.promise, running.then(() => {
      throw new Error('Cohort closed before the held readiness probe');
    })]);
    f.controller.abort(reason);
    assert.equal(await observed, reason);
  } finally { held.reject(reason); f.controller.abort(reason); await observed; }
  const record = evidence();
  assert.equal(record.membershipAttempts, 1);
  assert.equal(record.lastMembership.round, 1);
  assert.equal(record.lastMembership.complete, true);
  assert.equal(record.readinessAttempts, 1);
  assert.equal(record.firstReadiness, null);
  assert.equal(record.lastReadiness, null);
  assert.equal(f.installed(), 0);
  assert.deepEqual(f.stopped, [0, 1, 2]);
});

test('startup evidence keeps an older pending verdict tied to its own membership round', async () => {
  const entered = deferred(), held = deferred();
  const supplied = {ready: false,
    details: structuredClone(projectDemoReadinessDetails({reasons: ['original-allocation-incomplete']}))};
  const f = cohortFixture({membership(round, nodes) {
    if (round === 3) { entered.resolve(); return held.promise; }
    return nodes.map((node, index) => ({nodeId: node.configuration.node.id,
      status: round === 2 && index === 2 ? 'joining' : 'active'}));
  }, probeReadiness: async () => supplied});
  const evidence = captureStartupObservation(f);
  const reason = new Error('stop after membership changed');
  const running = runDemoCohort(f.options), observed = running.catch(error => error);
  try {
    await Promise.race([entered.promise, running.then(() => {
      throw new Error('Cohort closed before the later membership request');
    })]);
    supplied.ready = true;
    supplied.details.reasons[0] = 'changed-after-probe';
    f.controller.abort(reason);
    assert.equal(await observed, reason);
  } finally { held.resolve([]); f.controller.abort(reason); await observed; }
  const record = evidence();
  assert.equal(record.membershipAttempts, 3);
  assert.equal(record.lastMembership.round, 2);
  assert.equal(record.lastMembership.complete, false);
  assert.equal(record.readinessAttempts, 1);
  assert.equal(record.lastReadiness.round, 1);
  assert.equal(record.lastReadiness.ready, false);
  assert.deepEqual(record.firstReadiness, record.lastReadiness);
  assert.deepEqual(record.lastReadiness.details.reasons, ['original-allocation-incomplete']);
  assert.ok(record.lastReadiness.elapsedMs <= record.lastMembership.elapsedMs);
  assert.ok(Object.isFrozen(record.lastReadiness));
  assert.equal(f.installed(), 0);
  assert.deepEqual(f.stopped, [0, 1, 2]);
});

test('three active IDs cannot install before seed readiness, and every stage shares the original deadline', async () => {
  const entered = deferred(), release = deferred();
  const probes = [];
  let f;
  f = cohortFixture({
    membership(round, nodes) {
      return nodes.map((node, index) => ({nodeId: node.configuration.node.id,
        status: round === 2 && index === 2 ? 'joining' : 'active'}));
    },
    async probeReadiness(node, {deadline}) {
      probes.push({node, deadline});
      if (probes.length === 1) { entered.resolve(); await release.promise; return readinessResult(false); }
      return readinessResult(true);
    },
  });
  const running = runDemoCohort(f.options);
  const observed = running.then(() => null, error => error);
  try {
    await entered.promise;
    assert.equal(f.installed(), 0);
    assert.equal(f.nativeStarts(), 0);
  } finally { release.resolve(); await observed; }
  await running;
  assert.equal(probes.length, 2);
  assert.ok(probes.every(probe => probe.node === f.nodes[0]), 'unused joiners are not serving prerequisites');
  assert.equal(f.memberReads(), 3, 'membership is observed again after a pending public verdict');
  assert.equal(new Set([...f.deadlines, ...probes.map(probe => probe.deadline)]).size, 1);
  assert.equal(f.installed(), 1);
  assert.equal(f.nativeStarts(), 1);
  assert.deepEqual(f.stopped, [0, 1, 2, 'native']);
});

test('pending serving readiness consumes the original startup budget and never installs', async () => {
  const deadlines = [];
  const f = cohortFixture({startupMs: 500, async probeReadiness(_node, {deadline}) {
    deadlines.push(deadline); return readinessResult(false);
  }});
  const safety = setTimeout(() => f.controller.abort(new Error('proof safety ceiling')), 2000);
  try { await assert.rejects(runDemoCohort(f.options), /startup deadline/); }
  finally { clearTimeout(safety); f.controller.abort(); }
  assert.ok(deadlines.length > 0);
  assert.equal(new Set([...f.deadlines, ...deadlines]).size, 1);
  assert.equal(f.installed(), 0);
  assert.equal(f.nativeStarts(), 0);
  assert.deepEqual(f.stopped, [0, 1, 2]);
});

test('a first-write FORMATION_PENDING stays the first failure and is never retried', async () => {
  const failure = Object.assign(new Error('real formation gate refused the write'), {code: 'FORMATION_PENDING'});
  const f = cohortFixture({probeReadiness: async () => readinessResult(true), installError: failure});
  await assert.rejects(runDemoCohort(f.options), error => error === failure);
  assert.equal(f.installed(), 1);
  assert.equal(f.nativeStarts(), 0);
  assert.deepEqual(f.stopped, [0, 1, 2]);
});

test('worker failure cancels and retires a held readiness body before cohort completion', async () => {
  const entered = deferred(), held = deferred();
  let retired = false, settled = false, beforeCleanup;
  const f = cohortFixture({probeReadiness(_node, {signal}) {
    entered.resolve();
    signal.addEventListener('abort', () => held.reject(signal.reason), {once: true});
    return held.promise.finally(() => { retired = true; });
  }});
  const running = runDemoCohort(f.options);
  const observed = running.then(() => { settled = true; return null; }, error => { settled = true; return error; });
  const failure = new Error('joiner failed while the seed probe was held');
  try {
    await entered.promise;
    f.failures[1](failure);
    await new Promise(resolve => setImmediate(resolve));
    beforeCleanup = {retired, settled};
  } finally {
    // Also release a competing implementation that forgot to abort the probe,
    // so the test can report its observation instead of hanging in cleanup.
    held.reject(failure); f.controller.abort(failure); await observed;
  }
  await assert.rejects(running, error => error === failure);
  assert.deepEqual(beforeCleanup, {retired: true, settled: true});
  assert.equal(retired, true);
  assert.equal(f.installed(), 0);
  assert.equal(f.nativeStarts(), 0);
  assert.deepEqual(f.stopped, [0, 1, 2]);
});

test('a throwing shutdown-stage observer cannot prevent any owned process from stopping', async () => {
  const f = cohortFixture({probeReadiness: async () => readinessResult(true)});
  const reporting = new Error('shutdown observer failed');
  let observation;
  f.options.onStage = (stage, details) => {
    if (stage !== 'Stopping the demo processes') return;
    observation = details.startupObservation;
    throw reporting;
  };
  await assert.rejects(runDemoCohort(f.options), error => error === reporting);
  assert.equal(observation.membershipAttempts, 1);
  assert.equal(observation.lastMembership.complete, true);
  assert.equal(observation.readinessAttempts, 1);
  assert.equal(observation.lastReadiness.ready, true);
  assert.equal(observation.lastMembership.round, observation.lastReadiness.round);
  assert.deepEqual(f.stopped, [0, 1, 2, 'native']);
});

test('a synchronous stop failure still initiates shutdown of every later delegate', async () => {
  const f = cohortFixture({probeReadiness: async () => readinessResult(true)});
  const start = f.options.startWorker;
  const failure = new Error('first delegate stop threw synchronously');
  const attempts = [];
  f.options.startWorker = (node, fail) => {
    const owner = start(node, fail), stop = owner.stop;
    owner.stop = () => {
      attempts.push(node.index);
      if (node.index === 0) throw failure;
      return stop();
    };
    return owner;
  };
  await assert.rejects(runDemoCohort(f.options), error =>
    /cleanup was incomplete/.test(error.message) && error.cause === failure);
  assert.deepEqual(attempts, [0, 1, 2]);
  assert.deepEqual(f.stopped, [1, 2, 'native']);
});

test('a throwing cleanup reporter retains the semantic cause and actual cleanup failure', async () => {
  const primary = new Error('image install refused');
  const cleanup = new Error('worker could not close');
  const reporting = new Error('cleanup observer failed');
  const f = cohortFixture({probeReadiness: async () => readinessResult(true), installError: primary});
  const start = f.options.startWorker;
  f.options.startWorker = (node, fail) => {
    const owner = start(node, fail), stop = owner.stop;
    owner.stop = async () => { const result = await stop(); if (node.index === 0) throw cleanup; return result; };
    return owner;
  };
  f.options.onCleanupFailure = () => { throw reporting; };
  await assert.rejects(runDemoCohort(f.options), error => error instanceof AggregateError
    && error.cause === primary && error.errors[0] === primary
    && error.errors.some(item => item.cause === cleanup) && error.errors.includes(reporting));
  assert.deepEqual(f.stopped, [0, 1, 2]);
  assert.equal(f.nativeStarts(), 0);
});
