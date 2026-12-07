import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDemoSnapshotWriter} from '../examples/native-cluster/demo-snapshot-evidence.js';
import {createDemoTopology} from '../examples/native-cluster/demo-config.js';
import {SOURCE_DEVELOPMENT_BOUNDS} from '../examples/native-cluster/demo-limits.js';
import {SOURCE_DEVELOPMENT} from '../examples/native-cluster/runtime-selection.js';
import {projectDemoReadinessDetails} from '../examples/native-cluster/demo-readiness-details.js';
import {openDemoDiagnostics} from '../examples/native-cluster/demo-diagnostics.js';
import {exportSourceEvidence, finalizeSourceEvidence, sourceFailureRecords} from './native-cluster/source-evidence.js';

const selection = {...SOURCE_DEVELOPMENT, specifier: 'file:///admitted/lagrange/src/public-api.js'};
const deployment = {backend: 'lagrange', durable: true, lagrangeVersion: selection.version,
  lagrangeRevision: selection.revision, expectedImagesRevision: selection.imagesRevision, runtimeSelection: selection};
const nodeIds = ['a0000000-0000-4000-8000-000000000000', 'b0000000-0000-4000-8000-000000000000',
  'c0000000-0000-4000-8000-000000000000'];
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'oe-source-export-'));
  const runDirectory = join(root, 'private-run'), directory = join(root, 'export');
  await mkdir(join(runDirectory, 'evidence'), {recursive: true, mode: 0o700});
  t.after(() => rm(root, {recursive: true, force: true}));
  const {nodes, topology} = createDemoTopology({runDirectory, selection, hostId: 'actual-host', nodeIds,
    ports: [18000, 18001, 18002, 18003, 18004, 18005, 18006, 18007, 18008]});
  return {root, directory, runDirectory, selection, nodes, provenance: {topology}, phases: [], durationMs: 100};
}

function diagnostic(message = 'schema admission refused', code = 'FORMATION_PENDING') {
  return JSON.stringify({event: 'demo-worker-failure', phase: 'operation',
    errors: [{name: 'Error', code, message}]}) + '\n';
}

test('the first-install manifest names the selected workload and its prospective fixed ceilings', async t => {
  const f = await fixture(t);
  const manifest = await exportSourceEvidence({...f, application: 'yaxo', failure: new Error('incomplete'),
    failureStage: 'Installing the demonstration image'});
  assert.equal(manifest.workload, 'fresh-yaxo-first-install');
  assert.deepEqual(manifest.bounds, {startupMs: 2_400_000, acceptanceMs: 2_700_000, cleanupMs: 15_000});
  assert.equal(manifest.outcome, 'failed');
});

test('export allowlist retains structured causes and validated complete snapshots without private files', async (t) => {
  const f = await fixture(t), secret = 'a'.repeat(64);
  for (const name of ['credential', 'node-0.json', 'config.json', 'native-client.log', 'node-0.log']) {
    await writeFile(join(f.runDirectory, name), secret, {mode: 0o600});
  }
  await writeFile(join(f.runDirectory, 'node-0.log.diagnostics'), diagnostic('Bearer ' + secret), {mode: 0o600});
  const writer = createDemoSnapshotWriter(join(f.runDirectory, 'evidence'));
  const graph = {root: {id: 'generated-root'}, history: Array.from({length: 500}, (_, i) => ({i, value: 'known-history'}))};
  const before = await writer.write(graph, deployment), after = await writer.write(graph, deployment);
  f.phases = [{stage: 'baseline-verified', elapsedMs: 10, receipt: before},
    {stage: 'after-read', elapsedMs: 80, receipt: after}, {stage: 'after-verified', elapsedMs: 90, receipt: after}];
  const exported = await exportSourceEvidence(f);
  assert.equal(exported.outcome, 'pending');
  const manifest = finalizeSourceEvidence({directory: f.directory, manifest: exported, signal: new AbortController().signal});
  assert.equal(manifest.outcome, 'accepted'); assert.deepEqual(manifest.runtimeSelection, selection);
  assert.deepEqual(manifest.topology, f.provenance.topology);
  assert.deepEqual(manifest.bounds, SOURCE_DEVELOPMENT_BOUNDS);
  assert.equal(manifest.startupObservation, null);
  assert.deepEqual((await readdir(f.directory)).sort(), ['diagnostics.json', 'manifest.json', 'receipts.json',
    'snapshot-1.json', 'snapshot-2.json']);
  for (const name of await readdir(f.directory)) assert.equal((await readFile(join(f.directory, name), 'utf8')).includes(secret), false);
  const records = JSON.parse(await readFile(join(f.directory, 'diagnostics.json'), 'utf8'));
  assert.equal(records[0].owner, 'node-0'); assert.equal(records[0].errors[0].code, 'FORMATION_PENDING');
  assert.equal(records[0].errors[0].message, 'Bearer [redacted]');
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'snapshot-2.json'), 'utf8')), graph);
  assert.deepEqual(await readFile(join(f.directory, 'snapshot-1.json')),
    await readFile(join(f.runDirectory, 'evidence', 'snapshot-1.json')));
});

test('source export copies the production declaration and retains distinct physical and modeled topology', async (t) => {
  const f = await fixture(t), manifest = await exportSourceEvidence(f);
  assert.deepEqual(manifest.topology, f.provenance.topology);
  assert.notEqual(manifest.topology, f.provenance.topology);
  assert.notEqual(manifest.topology.modeledHostIds, f.provenance.topology.modeledHostIds);
  assert.equal(manifest.topology.profile, 'local-research');
  assert.equal(manifest.topology.physicalHostCount, 1);
  assert.equal(manifest.topology.physicalHostId, 'actual-host');
  assert.equal(manifest.topology.declaredHostCount, f.nodes[0].configuration.formation.declaredHostCount);
  assert.deepEqual(manifest.topology.modeledHostIds, f.nodes.map(node => node.configuration.node.hostId));
  assert.equal(new Set(manifest.topology.modeledHostIds).size, 3);
  assert.equal(Object.hasOwn(manifest.topology, 'hostCount'), false);
  assert.equal(Object.hasOwn(manifest.topology, 'hostId'), false);
  assert.deepEqual(manifest.bounds, {startupMs: 600_000, acceptanceMs: 900_000, cleanupMs: 15_000});
  assert.notEqual(manifest.bounds, SOURCE_DEVELOPMENT_BOUNDS);
  const written = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
  assert.deepEqual(written.topology, manifest.topology);
  assert.deepEqual(written.bounds, manifest.bounds);
});

for (const [label, alter] of [
  ['physical count replaced by modeled count', value => { value.physicalHostCount = 3; }],
  ['formation count replaced by physical count', value => { value.declaredHostCount = 1; }],
  ['legacy shared-host declaration', value => {
    for (const key of Object.keys(value)) delete value[key];
    Object.assign(value, {processCount: 3, configuredReplicationFactor: 3, hostCount: 1, hostId: 'actual-host'});
  }],
  ['source selection with only package topology', value => {
    for (const key of Object.keys(value)) if (!['processCount', 'configuredReplicationFactor'].includes(key)) delete value[key];
  }],
  ['missing physical identity', value => { delete value.physicalHostId; }],
  ['duplicate modeled identities', value => { value.modeledHostIds[1] = value.modeledHostIds[0]; }],
  ['malformed modeled identity', value => { value.modeledHostIds[0] = 'private-topology-value'; }],
  ['nonplain modeled identity', value => { value.modeledHostIds[0] = {secret: 'private-topology-value'}; }],
]) {
  test(`invalid ${label} retains the original failure beside a topology export failure`, async (t) => {
    const f = await fixture(t), value = structuredClone(f.provenance.topology); alter(value);
    f.provenance.topology = value;
    const failure = new Error('Demo startup deadline');
    await assert.rejects(exportSourceEvidence({...f, failure,
      failureStage: 'Waiting for the expected nodes and seed serving readiness'}), /export failed/);
    const bytes = await readFile(join(f.directory, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.outcome, 'failed');
    assert.equal(manifest.topology, null);
    assert.equal(manifest.failures[0].message, failure.message);
    assert.ok(manifest.exportFailures.length > 0);
    assert.deepEqual(manifest.bounds, SOURCE_DEVELOPMENT_BOUNDS);
    assert.equal(bytes.includes('private-topology-value'), false);
  });
}

test('accessor-backed topology fails export without evaluating its private value or losing the original cause', async (t) => {
  const f = await fixture(t), value = structuredClone(f.provenance.topology);
  let reads = 0;
  Object.defineProperty(value, 'physicalHostId', {get() { reads++; return 'private-topology-value'; }});
  f.provenance.topology = value;
  const failure = new Error('Serving readiness refused');
  await assert.rejects(exportSourceEvidence({...f, failure, failureStage: 'readiness'}), /export failed/);
  assert.equal(reads, 0);
  const bytes = await readFile(join(f.directory, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.topology, null);
  assert.equal(manifest.outcome, 'failed');
  assert.equal(manifest.failures[0].message, failure.message);
  assert.ok(manifest.exportFailures.length > 0);
  assert.equal(bytes.includes('private-topology-value'), false);
});

for (const value of [false, 0, '']) {
  test(`falsy non-null topology ${JSON.stringify(value)} cannot masquerade as pre-cohort absence`, async (t) => {
    const f = await fixture(t), failure = new Error('Original startup refusal');
    f.provenance.topology = value;
    await assert.rejects(exportSourceEvidence({...f, failure, failureStage: 'startup'}), /export failed/);
    const manifest = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.outcome, 'failed');
    assert.equal(manifest.topology, null);
    assert.equal(manifest.failures[0].message, failure.message);
    assert.ok(manifest.exportFailures.length > 0);
  });
}

test('failure before cohort preparation keeps absent topology and the prospective bounds', async (t) => {
  const f = await fixture(t), failure = new Error('Source prerequisite refusal');
  const manifest = await exportSourceEvidence({...f, provenance: undefined, failure, failureStage: 'prerequisites'});
  assert.equal(manifest.outcome, 'failed');
  assert.equal(manifest.topology, null);
  assert.deepEqual(manifest.bounds, SOURCE_DEVELOPMENT_BOUNDS);
  assert.deepEqual(manifest.exportFailures, []);
  assert.equal(manifest.failures[0].message, failure.message);
});

test('early runtime failure exports its admitted identity, failing stage and actual bounded diagnostic cause', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.runDirectory, 'node-0.log.diagnostics'), diagnostic(), {mode: 0o600});
  const failure = new Error('node-0: install failed; see private run log');
  f.phases = [{stage: 'Installing the demonstration image', elapsedMs: 40}];
  const result = await exportSourceEvidence({...f, failure, failureStage: 'Installing the demonstration image'});
  assert.equal(result.outcome, 'failed'); assert.equal(result.failureStage, 'Installing the demonstration image');
  assert.equal(result.failures[0].message, failure.message);
  assert.equal(result.startupObservation, null);
  assert.equal(result.snapshots.length, 0);
  assert.deepEqual((await readdir(f.directory)).sort(), ['diagnostics.json', 'manifest.json', 'receipts.json']);
  const evidence = JSON.parse(await readFile(join(f.directory, 'diagnostics.json'), 'utf8'));
  assert.equal(evidence[0].errors[0].code, 'FORMATION_PENDING');
});

test('four maximum producer chains plus the fixed ceiling record fit the existing private evidence bound', async (t) => {
  const f = await fixture(t), text = '\u0000'.repeat(96);
  const records = ['initialization', 'operation', 'protocol', 'cleanup'].map((phase) => ({
    event: 'demo-worker-failure', phase,
    errors: Array.from({length: 8}, () => ({name: text, code: text, message: text})),
  }));
  records.push({event: 'demo-worker-failure', phase: 'shutdown-ceiling', errors: [{
    name: 'Error', code: 'OE_DEMO_SHUTDOWN_CEILING',
    message: 'stage=lifecycle-fulfilled; boundMs=10000; elapsedMs=10001',
  }, ...['operation', 'service-close', 'deployment-close', 'runtime-stop'].map((name) =>
    ({name, code: 'fulfilled', message: 'startMs=9007199254740991; endMs=9007199254740991'}))]});
  const lines = records.map((record) => JSON.stringify(record));
  for (const line of lines) assert.ok(Buffer.byteLength(line) < 16384);
  const bytes = lines.join('\n') + '\n';
  assert.ok(Buffer.byteLength(bytes) < 65536, 'no increase to the owner-file bound');
  const failures = [];
  const sink = openDemoDiagnostics(join(f.runDirectory, 'node-0.log.diagnostics'), (error) => failures.push(error));
  sink.write(Buffer.from(bytes)); sink.close();
  assert.deepEqual(failures, []);
  const manifest = await exportSourceEvidence({...f, failure: new Error('cleanup failed'), failureStage: 'cleanup'});
  assert.equal(manifest.outcome, 'failed');
  assert.deepEqual(manifest.exportFailures, []);
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'diagnostics.json'), 'utf8')),
    records.map(({phase, errors}) => ({owner: 'node-0', phase, errors})));
});

for (const invalid of ['unknown-phase', 'duplicate-phase', 'six-phases', 'oversized-record']) {
  test(`source diagnostic admission rejects ${invalid} within the private file bound`, async (t) => {
    const f = await fixture(t);
    const record = {event: 'demo-worker-failure', phase: 'shutdown-ceiling',
      errors: [{name: 'Error', code: 'OE_DEMO_SHUTDOWN_CEILING', message: 'fixed observation'}]};
    let bytes = JSON.stringify(record) + '\n';
    if (invalid === 'unknown-phase') bytes = JSON.stringify({...record, phase: 'foreign'}) + '\n';
    if (invalid === 'duplicate-phase') bytes += bytes;
    if (invalid === 'six-phases') bytes = ['initialization', 'operation', 'protocol', 'cleanup',
      'shutdown-ceiling', 'foreign'].map((phase) => JSON.stringify({...record, phase})).join('\n') + '\n';
    if (invalid === 'oversized-record') bytes = ' '.repeat(16384) + bytes;
    assert.ok(Buffer.byteLength(bytes) < 65536);
    await writeFile(join(f.runDirectory, 'node-0.log.diagnostics'), bytes, {mode: 0o600});
    const failure = new Error('original cleanup failure');
    await assert.rejects(exportSourceEvidence({...f, failure, failureStage: 'cleanup'}), /export failed/);
    const manifest = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.outcome, 'failed');
    assert.equal(manifest.failures[0].message, failure.message);
    assert.ok(manifest.exportFailures.length > 0);
    const records = JSON.parse(await readFile(join(f.directory, 'diagnostics.json'), 'utf8'));
    assert.ok(records.every((entry) => entry.phase !== 'foreign'));
    assert.equal(new Set(records.map((entry) => entry.phase)).size, records.length);
  });
}

for (const invalid of ['truncated', 'wrong-hash', 'symlink', 'receipt-sequence']) {
  test(`export rejects ${invalid} snapshot evidence and writes a failed manifest without copying it`, async (t) => {
    const f = await fixture(t), writer = createDemoSnapshotWriter(join(f.runDirectory, 'evidence'));
    const receipt = await writer.write({history: ['original']}, deployment);
    const path = join(f.runDirectory, 'evidence', 'snapshot-1.json');
    if (invalid === 'truncated') await writeFile(path, '{}');
    if (invalid === 'wrong-hash') receipt.sha256 = '0'.repeat(64);
    if (invalid === 'receipt-sequence') receipt.sequence = 2;
    if (invalid === 'symlink') { await rm(path); await symlink(join(f.runDirectory, 'credential'), path);
      await writeFile(join(f.runDirectory, 'credential'), 'private', {mode: 0o600}); }
    f.phases = [{stage: 'baseline-verified', elapsedMs: 20, receipt}];
    await assert.rejects(exportSourceEvidence(f), /export failed/);
    const manifest = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.outcome, 'failed'); assert.ok(manifest.exportFailures.length);
    assert.equal((await readdir(f.directory)).some((name) => name.startsWith('snapshot-')), false);
  });
}

for (const invalid of ['oversized', 'malformed', 'symlink']) {
  test(`export does not publish ${invalid} diagnostic input as raw logs`, async (t) => {
    const f = await fixture(t), path = join(f.runDirectory, 'node-0.log.diagnostics');
    if (invalid === 'oversized') await writeFile(path, 'x'.repeat(65537), {mode: 0o600});
    if (invalid === 'malformed') await writeFile(path, 'private unstructured log', {mode: 0o600});
    if (invalid === 'symlink') {
      const secret = join(f.runDirectory, 'credential'); await writeFile(secret, 'private', {mode: 0o600});
      await symlink(secret, path);
    }
    await assert.rejects(exportSourceEvidence(f), /export failed/);
    assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'diagnostics.json'), 'utf8')), []);
    const manifest = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.outcome, 'failed'); assert.ok(manifest.exportFailures.length);
  });
}

test('export never merges a new result with stale artifact files', async (t) => {
  const f = await fixture(t); await mkdir(f.directory, {mode: 0o700});
  await writeFile(join(f.directory, 'stale.json'), 'preserve', {mode: 0o600});
  await assert.rejects(exportSourceEvidence(f), /fresh private directory/);
  assert.deepEqual(await readdir(f.directory), ['stale.json']);
});

test('cancellation across asynchronous export cannot publish an accepted final manifest', async (t) => {
  const f = await fixture(t), controller = new AbortController();
  const pending = exportSourceEvidence(f);
  const failure = new Error('cancelled while evidence export was pending');
  controller.abort(failure);
  const manifest = await pending;
  assert.equal(manifest.outcome, 'pending');
  assert.throws(() => finalizeSourceEvidence({directory: f.directory, manifest, signal: controller.signal}),
    (error) => error === failure);
  const final = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
  assert.equal(final.outcome, 'failed'); assert.equal(final.failures[0].message, failure.message);
});

test('error-chain diagnostics are bounded, redact credential forms and survive cause cycles', () => {
  const secret = 'a'.repeat(64), first = new Error('password=hunter2 ' + secret);
  first.cause = first;
  const errors = sourceFailureRecords(new AggregateError(Array(30).fill(first), 'first semantic cause'));
  assert.equal(errors.length, 2);
  const text = JSON.stringify(errors);
  assert.equal(text.includes(secret), false); assert.equal(text.includes('hunter2'), false);
  for (const record of errors) for (const value of Object.values(record)) assert.ok(value.length <= 96);
});

function readinessObservation(round, elapsedMs, ready, details = {reasons: []}) {
  return {round, elapsedMs, ready, details: structuredClone(projectDemoReadinessDetails(details))};
}

function startupObservation() {
  return {membershipAttempts: 8,
    lastMembership: {round: 8, elapsedMs: 159900, rows: [
      {nodeId: 'seed', status: 'active'}, {nodeId: 'joiner-1', status: 'active'},
      {nodeId: 'joiner-2', status: 'joining'}], complete: false},
    readinessAttempts: 3,
    firstReadiness: readinessObservation(1, 500, false,
      {phase: 'CONTROL_READY', reasons: ['BOOTSTRAP_PHASE_INCOMPLETE'], publishedControlPlaneEpoch: 1}),
    lastReadiness: readinessObservation(6, 150250, true,
      {phase: 'TRAFFIC_READY', reasons: [], publishedControlPlaneEpoch: 2})};
}

test('export projects detached startup observations without treating stale readiness as the latest round', async (t) => {
  const f = await fixture(t), observed = startupObservation(), expected = startupObservation();
  const privateValue = 'private-header-and-config-value';
  observed.rawBody = privateValue;
  observed.lastMembership.rawRows = privateValue;
  observed.lastMembership.rows[0].credential = privateValue;
  observed.lastReadiness.reasons = [privateValue];
  observed.firstReadiness.details.seedContact = {credential: privateValue};
  observed.lastReadiness.details.rawBody = privateValue;
  Object.defineProperty(observed.lastReadiness.details, 'privateGetter', {enumerable: true,
    get() { throw new Error('Private diagnostic getters must not be read'); }});
  observed.lastReadiness.details.toJSON = () => { throw new Error('Raw details must not be serialized'); };
  Object.defineProperty(observed, 'privateGetter', {enumerable: true,
    get() { throw new Error('Private extra fields must not be read'); }});
  observed.toJSON = () => { throw new Error('The original observation must not be serialized'); };
  f.provenance.startupObservation = observed;
  const manifest = await exportSourceEvidence(f);
  assert.deepEqual(manifest.startupObservation, expected);
  assert.equal(manifest.startupObservation.lastMembership.round, 8);
  assert.equal(manifest.startupObservation.lastMembership.complete, false);
  assert.equal(manifest.startupObservation.lastReadiness.round, 6);
  assert.equal(manifest.startupObservation.lastReadiness.ready, true);
  assert.equal(manifest.startupObservation.firstReadiness.round, 1);
  assert.equal(manifest.startupObservation.firstReadiness.ready, false);
  assert.deepEqual(manifest.startupObservation.firstReadiness.details.reasons, ['BOOTSTRAP_PHASE_INCOMPLETE']);
  observed.lastMembership.rows[0].status = 'changed-after-export';
  observed.firstReadiness.details.reasons[0] = 'changed-after-export';
  observed.lastReadiness.details.phase = 'changed-after-export';
  assert.deepEqual(manifest.startupObservation, expected, 'export must detach every projected row');
  const text = await readFile(join(f.directory, 'manifest.json'), 'utf8');
  assert.equal(text.includes(privateValue), false);
  assert.deepEqual(JSON.parse(text).startupObservation, expected);
  assert.deepEqual(manifest.phases, [], 'polling observations must not append progress phases');
  assert.deepEqual((await readdir(f.directory)).sort(), ['diagnostics.json', 'manifest.json', 'receipts.json']);
});

for (const [label, observed] of [
  ['explicit absence', null],
  ['no attempts', {membershipAttempts: 0, lastMembership: null, readinessAttempts: 0,
    firstReadiness: null, lastReadiness: null}],
  ['membership request pending', {membershipAttempts: 1, lastMembership: null, readinessAttempts: 0,
    firstReadiness: null, lastReadiness: null}],
  ['first readiness request pending', {membershipAttempts: 1,
    lastMembership: {round: 1, elapsedMs: 500, rows: [{nodeId: 'seed', status: 'active'}], complete: true},
    readinessAttempts: 1, firstReadiness: null, lastReadiness: null}],
  ['explicit pending readiness answer', {membershipAttempts: 1,
    lastMembership: {round: 1, elapsedMs: 500, rows: [], complete: true},
    readinessAttempts: 1, firstReadiness: readinessObservation(1, 510, false),
    lastReadiness: readinessObservation(1, 510, false)}],
  ['newer membership request pending', {membershipAttempts: 9,
    lastMembership: {round: 8, elapsedMs: 159900, rows: [], complete: false},
    readinessAttempts: 3, firstReadiness: readinessObservation(1, 500, false),
    lastReadiness: readinessObservation(6, 150250, false)}],
]) {
  test(`startup export preserves ${label} without deriving a readiness verdict`, async (t) => {
    const f = await fixture(t); f.provenance.startupObservation = observed;
    const manifest = await exportSourceEvidence(f);
    assert.deepEqual(manifest.startupObservation, observed);
    assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8')).startupObservation, observed);
  });
}

test('startup evidence accepts exact declared bounds without truncating identifiers or changing counters', async (t) => {
  const f = await fixture(t);
  const observed = {membershipAttempts: Number.MAX_SAFE_INTEGER,
    lastMembership: {round: Number.MAX_SAFE_INTEGER, elapsedMs: 900000,
      rows: Array.from({length: 3}, () => ({nodeId: 'n'.repeat(128), status: 's'.repeat(32)})), complete: false},
    readinessAttempts: Number.MAX_SAFE_INTEGER,
    firstReadiness: readinessObservation(1, 0, false),
    lastReadiness: readinessObservation(1, 0, false)};
  f.provenance.startupObservation = observed;
  assert.deepEqual((await exportSourceEvidence(f)).startupObservation, observed);
});

for (const [label, alter] of [
  ['negative attempt count', (value) => { value.membershipAttempts = -1; }],
  ['unsafe attempt count', (value) => { value.readinessAttempts = Number.MAX_SAFE_INTEGER + 1; }],
  ['coerced attempt count', (value) => { value.readinessAttempts = '3'; }],
  ['nonfinite attempt count', (value) => { value.membershipAttempts = Infinity; }],
  ['fractional round', (value) => { value.lastMembership.round = 1.5; }],
  ['zero round', (value) => { value.lastReadiness.round = 0; }],
  ['round beyond attempted membership', (value) => { value.lastReadiness.round = 9; }],
  ['negative time', (value) => { value.lastMembership.elapsedMs = -1; }],
  ['fractional time', (value) => { value.lastReadiness.elapsedMs = 1.5; }],
  ['nonfinite time', (value) => { value.lastReadiness.elapsedMs = NaN; }],
  ['time beyond acceptance bound', (value) => { value.lastMembership.elapsedMs = 900001; }],
  ['four membership rows', (value) => { value.lastMembership.rows.push({nodeId: 'extra', status: 'active'}); }],
  ['oversized node identity', (value) => { value.lastMembership.rows[0].nodeId = 'n'.repeat(129); }],
  ['oversized member status', (value) => { value.lastMembership.rows[0].status = 's'.repeat(33); }],
  ['nonstring node identity', (value) => { value.lastMembership.rows[0].nodeId = {private: 'private-row-value'}; }],
  ['coerced membership completeness', (value) => { value.lastMembership.complete = 1; }],
  ['coerced readiness', (value) => { value.lastReadiness.ready = 'false'; }],
  ['omitted observation instead of null', (value) => { delete value.lastReadiness; }],
  ['omitted first observation', (value) => { delete value.firstReadiness; }],
  ['missing first result beside a completed latest result', (value) => { value.firstReadiness = null; }],
  ['missing latest result beside a completed first result', (value) => { value.lastReadiness = null; }],
  ['first observation after latest round', (value) => { value.firstReadiness.round = 7; }],
  ['first observation after latest time', (value) => { value.firstReadiness.elapsedMs = 150251; }],
  ['completed result without a readiness attempt', (value) => { value.readinessAttempts = 0; }],
  ['missing normalized details', (value) => { delete value.firstReadiness.details; }],
  ['malformed normalized reasons', (value) => { value.lastReadiness.details.reasons = 'not-an-array'; }],
  ['oversized normalized reasons', (value) => { value.lastReadiness.details.reasons = Array(33).fill('PENDING'); }],
  ['normalized credential token', (value) => { value.lastReadiness.details.state = 'password:private-row-value'; }],
  ['unknown truncation field', (value) => { value.lastReadiness.details.truncatedFields = ['state']; }],
  ['truncation claim on an empty retained array', (value) => { value.lastReadiness.details.truncatedFields = ['reasons']; }],
  ['omitted normalized field', (value) => { delete value.lastReadiness.details.state; }],
  ['sparse membership rows', (value) => { value.lastMembership.rows = new Array(1); }],
]) {
  test(`invalid ${label} fails export closed while retaining the original startup failure`, async (t) => {
    const f = await fixture(t), observed = startupObservation(); alter(observed);
    f.provenance.startupObservation = observed;
    const failure = new Error('Demo startup deadline');
    await assert.rejects(exportSourceEvidence({...f, failure, failureStage: 'Waiting for the expected nodes and seed serving readiness'}),
      /export failed/);
    const manifest = JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.outcome, 'failed'); assert.equal(manifest.startupObservation, null);
    assert.equal(manifest.failures[0].message, failure.message);
    assert.ok(manifest.exportFailures.length > 0);
    assert.equal(JSON.stringify(manifest).includes('private-row-value'), false);
  });
}

for (const field of ['ready', 'details', 'reason entry', 'diagnostic state', 'truncation entry']) {
  test(`accessor-backed ${field} fails export without reading its private value`, async (t) => {
    const f = await fixture(t), observed = startupObservation();
    let reads = 0;
    const getter = {get() { reads++; return 'private-accessor-value'; }};
    if (field === 'ready' || field === 'details') Object.defineProperty(observed.lastReadiness, field, getter);
    if (field === 'reason entry') Object.defineProperty(observed.firstReadiness.details.reasons, '0', getter);
    if (field === 'diagnostic state') Object.defineProperty(observed.lastReadiness.details, 'state', getter);
    if (field === 'truncation entry') {
      observed.lastReadiness.details.truncatedFields = ['reasons'];
      Object.defineProperty(observed.lastReadiness.details.truncatedFields, '0', getter);
    }
    f.provenance.startupObservation = observed;
    await assert.rejects(exportSourceEvidence(f), /export failed/);
    assert.equal(reads, 0);
    const bytes = await readFile(join(f.directory, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.outcome, 'failed'); assert.equal(manifest.startupObservation, null);
    assert.equal(bytes.includes('private-accessor-value'), false);
  });
}

test('export retains unavailable and truncated reason evidence without turning it into empty reasons', async t => {
  const f = await fixture(t), observed = startupObservation();
  const reasons = Array.from({length: 33}, (_, i) => `REASON_${i}`);
  observed.firstReadiness.details = structuredClone(projectDemoReadinessDetails({reasons,
    priorityRecoveryReasonCodes: [null, ...reasons]}));
  observed.lastReadiness.details = structuredClone(projectDemoReadinessDetails({reasons: [],
    priorityRecoveryReasonCodes: null}));
  f.provenance.startupObservation = observed;
  const manifest = await exportSourceEvidence(f);
  const first = manifest.startupObservation.firstReadiness.details;
  const last = manifest.startupObservation.lastReadiness.details;
  assert.deepEqual(first.reasons, reasons.slice(0, 32));
  assert.equal(first.priorityRecoveryReasonCodes, null);
  assert.deepEqual(first.truncatedFields, ['reasons', 'priorityRecoveryReasonCodes']);
  assert.deepEqual(last.reasons, []);
  assert.equal(last.priorityRecoveryReasonCodes, null);
  assert.deepEqual(last.truncatedFields, []);
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'manifest.json'), 'utf8')).startupObservation,
    manifest.startupObservation);
});
