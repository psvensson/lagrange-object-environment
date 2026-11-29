import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, writeFile, readFile, readdir, stat, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {runNativeDemoSession} from '../examples/native-cluster/launch.js';
import {runDemoCohort} from '../examples/native-cluster/demo-cohort.js';
import {demoNodeProcessOptions} from '../examples/native-cluster/demo-config.js';
import {startDemoProcess} from '../examples/native-cluster/demo-process.js';
import {probeDemoReadiness} from '../examples/native-cluster/demo-readiness.js';
import {projectDemoReadinessDetails} from '../examples/native-cluster/demo-readiness-details.js';
import {SOURCE_DEVELOPMENT} from '../examples/native-cluster/runtime-selection.js';
import {SOURCE_DEVELOPMENT_BOUNDS} from '../examples/native-cluster/demo-limits.js';
import {exportSourceEvidence} from './native-cluster/source-evidence.js';

// This proves launcher wiring and real process custody with controlled workers.
// It does not import Lagrange/Images, map GTK, or establish live acceptance.
const WORKER_SOURCE = `
import {appendFileSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {serveDemoWorker} from ${JSON.stringify(new URL('../examples/native-cluster/demo-worker-protocol.js', import.meta.url).href)};
import {writeDemoDiagnostic} from ${JSON.stringify(new URL('../examples/native-cluster/demo-diagnostics.js', import.meta.url).href)};
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const record = (event, extra = {}) => appendFileSync(process.argv[3],
  JSON.stringify({node: config.node.index, event, ...extra}) + '\\n');
record('environment', {nodeId: process.env.NODE_ID, hostId: process.env.NODE_HOST_ID,
  seedAddress: process.env.SEED_NODE_ADDRESS ?? null, dataDir: process.env.DATA_DIR});
serveDemoWorker({writeDiagnostic: writeDemoDiagnostic, async initialize() {
  return {
    async run(command) {
      record(command);
      if (command === 'start') return {started: true};
      if (command === 'members') return [0, 1, 2].map(index => {
        const value = JSON.parse(readFileSync(join(dirname(process.argv[2]), 'node-' + index + '.json'), 'utf8'));
        return {nodeId: value.node.configuration.node.id, status: 'active'};
      });
      if (command === 'install') return {host: '127.0.0.1', port: config.deployment.restPort, secure: false};
      throw new Error('Unexpected controlled worker command');
    },
    async stop() { record('stop'); },
  };
}});
`;

test('actual source launcher carries local research topology and one 600s deadline through mapped-client readiness',
  {timeout: 20_000}, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'oe-local-research-proof-'));
    const worker = join(root, 'controlled-worker.mjs'), eventsFile = join(root, 'worker-events.jsonl');
    await writeFile(worker, WORKER_SOURCE, {mode: 0o600});
    await writeFile(eventsFile, '', {mode: 0o600});
    const owners = [];
    t.after(async () => {
      await Promise.all(owners.map(owner => owner.stop()));
      await rm(root, {recursive: true, force: true});
    });
    const selection = Object.freeze({...SOURCE_DEVELOPMENT,
      specifier: new URL('source/src/public-api.js', `file://${root}/`).href});
    const options = {imagesCheckout: join(root, 'images'), nativeBinary: join(root, 'native'),
      lagrangeCheckout: join(root, 'source'), dataParent: root, hostId: 'actual-physical-runner'};
    const prerequisites = Object.freeze({selection, ...options,
      imagesRuntime: new URL('images/src/runtime.js', `file://${root}/`).href,
      imagesRevision: SOURCE_DEVELOPMENT.imagesRevision,
      lagrangeVersion: SOURCE_DEVELOPMENT.version, lagrangeRevision: SOURCE_DEVELOPMENT.revision});
    const stages = [], deadlines = [], configs = [], cleanups = [];
    let admissions = 0, cohortCalls = 0, nativeCalls = 0, nativeStops = 0;
    let runDirectory, preparedProvenance, cohortStartedAt, cohortOptions, credential;
    const observeDeadline = (stage, deadline) => deadlines.push({stage, deadline, at: performance.now()});
    const status = Object.freeze({code: 0, signal: null, killed: false, error: null});
    const acceptanceStartedAt = performance.now();
    const acceptanceDeadline = acceptanceStartedAt + SOURCE_DEVELOPMENT_BOUNDS.acceptanceMs;
    const session = await runNativeDemoSession(options, {
      acceptanceDeadline,
      async verifyPrerequisites(actual) {
        assert.equal(actual, options);
        admissions++;
        return prerequisites;
      },
      onStage(stage, details) {
        stages.push(stage);
        if (details.runDirectory) runDirectory = details.runDirectory;
        if (stage === 'Prepared native demo cohort') preparedProvenance = details.provenance;
      },
      async runCohort(input) {
        cohortCalls++; cohortOptions = input;
        assert.equal(input.probeReadiness, probeDemoReadiness,
          'source selection must wire the canonical production readiness delegate');
        assert.equal(typeof input.startNative, 'function');
        assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
        assert.equal((await stat(join(runDirectory, 'evidence'))).mode & 0o777, 0o700);
        for (const node of input.nodes) {
          const path = join(runDirectory, `node-${node.index}.json`);
          const config = JSON.parse(await readFile(path, 'utf8'));
          configs.push(config);
          assert.deepEqual(config.node, node, 'workers consume the actual launcher-written configuration');
          assert.deepEqual(config.selection, selection);
          assert.deepEqual(config.deployment.selection, selection);
          assert.equal(config.evidenceDirectory, join(runDirectory, 'evidence'));
          assert.equal(config.deployment.credentialFile, join(runDirectory, 'credential'));
          assert.equal((await stat(path)).mode & 0o777, 0o600);
          assert.equal((await stat(node.configuration.storage.dataDir)).mode & 0o777, 0o700);
        }
        // Preserve production stage observation and the real startNative closure.
        // No topology or startupMs is supplied by this wrapper.
        const controlled = {...input,
          startWorker(node, onFailure) {
            const processOptions = demoNodeProcessOptions({...process.env,
              NODE_HOST_ID: 'ambient-foreign-host', NODE_ID: 'ambient-foreign-node',
              SEED_NODE_ADDRESS: 'ambient-foreign:123'}, node);
            const owner = startDemoProcess({file: worker,
              args: [join(runDirectory, `node-${node.index}.json`), eventsFile], worker: true,
              label: `node-${node.index}`, logFile: join(runDirectory, `node-${node.index}.log`),
              options: processOptions, onFailure});
            owners.push(owner);
            const ready = owner.ready, request = owner.request, stop = owner.stop;
            owner.ready = deadline => { observeDeadline(`node-${node.index}:ready`, deadline); return ready(deadline); };
            owner.request = (command, deadline) => {
              observeDeadline(`node-${node.index}:${command}`, deadline);
              return request(command, deadline);
            };
            owner.stop = async () => {
              const result = await stop();
              cleanups.push({node: node.index, result});
              return result;
            };
            return owner;
          },
          async probeReadiness(node, {deadline, signal}) {
            assert.equal(node, input.nodes[0], 'only the seed is the application serving authority');
            assert.equal(signal.aborted, false);
            observeDeadline('seed:readyz', deadline);
            return {ready: true, details: projectDemoReadinessDetails({reasons: []})};
          },
        };
        assert.equal(controlled.onStage, input.onStage);
        assert.equal(controlled.startNative, input.startNative);
        cohortStartedAt = performance.now();
        return runDemoCohort(controlled);
      },
      createNativeClient(actual) {
        nativeCalls++;
        assert.equal(actual.runDirectory, runDirectory);
        assert.equal(actual.nativeBinary, options.nativeBinary);
        assert.equal(actual.selection, selection);
        assert.equal(actual.credentialFile, join(runDirectory, 'credential'));
        assert.equal(actual.endpoint, `http://127.0.0.1:${configs[0].node.configuration.node.restApiPort}`);
        assert.equal(typeof actual.seedControl.snapshot, 'function');
        assert.equal(typeof actual.seedControl.revoke, 'function');
        let settleClosed;
        const closed = new Promise(resolve => { settleClosed = resolve; });
        return {
          closed,
          assertAlive() {},
          async ready(deadline) {
            observeDeadline('native:ready', deadline);
            assert.equal((await stat(actual.credentialFile)).mode & 0o777, 0o600);
            credential = (await readFile(actual.credentialFile, 'utf8')).trim();
            assert.match(credential, /^[0-9a-f]{64}$/);
            settleClosed(status);
          },
          async stop() { nativeStops++; settleClosed(status); return closed; },
        };
      },
    });

    assert.equal(admissions, 2, 'source identity is re-admitted after clean cohort closure');
    assert.equal(cohortCalls, 1);
    assert.equal(nativeCalls, 1);
    assert.equal(nativeStops, 1);
    assert.equal(cohortOptions.startupMs, 600_000);
    assert.equal(session.runDirectory, runDirectory);
    assert.equal(session.provenance, preparedProvenance, 'the production observer retains the session provenance');
    assert.equal(session.provenance.outcome, 'closed');
    assert.deepEqual(session.provenance.runtimeSelection, selection);
    assert.equal(session.provenance.lagrangeRevision, SOURCE_DEVELOPMENT.revision);
    assert.equal(session.provenance.imagesRevision, SOURCE_DEVELOPMENT.imagesRevision);
    assert.deepEqual(deadlines.map(({stage}) => stage), ['node-0:ready', 'node-0:start',
      'node-1:ready', 'node-1:start', 'node-2:ready', 'node-2:start', 'node-0:members',
      'seed:readyz', 'node-0:install', 'native:ready']);
    const startupDeadline = deadlines[0].deadline;
    assert.ok(startupDeadline >= cohortStartedAt + 600_000,
      'omitting the launcher startupMs would expose the historical 160s cohort default');
    assert.ok(startupDeadline <= deadlines[0].at + 600_000);
    for (const observed of deadlines) assert.equal(observed.deadline, startupDeadline,
      `${observed.stage} cannot acquire a fresh startup or mapped-client budget`);
    const remainingAfterStartup = acceptanceDeadline - SOURCE_DEVELOPMENT_BOUNDS.cleanupMs - startupDeadline;
    const allocationTime = startupDeadline - 600_000 - acceptanceStartedAt;
    assert.ok(allocationTime > 0);
    assert.ok(remainingAfterStartup > 0 && remainingAfterStartup < 285_000,
      'the nominal later allowance loses admission/allocation time from the original acceptance clock');
    assert.ok(Math.abs(remainingAfterStartup - (285_000 - allocationTime)) < 0.001);

    const nodes = configs.map(config => config.node);
    const modeledHostIds = nodes.map(node => node.configuration.node.hostId);
    assert.deepEqual(modeledHostIds, nodes.map(node => `oe-local-research-${node.configuration.node.id}`));
    assert.equal(new Set(modeledHostIds).size, 3);
    assert.deepEqual(nodes[0].configuration.formation, {declaredHostCount: 3});
    for (const node of nodes.slice(1)) assert.equal(Object.hasOwn(node.configuration, 'formation'), false);
    assert.deepEqual(session.provenance.topology, {profile: 'local-research', processCount: 3,
      configuredReplicationFactor: 3, physicalHostCount: 1, physicalHostId: options.hostId,
      declaredHostCount: 3, modeledHostIds});
    assert.deepEqual(session.provenance.nodeIds, nodes.map(node => node.configuration.node.id));
    assert.deepEqual(session.provenance.ports, nodes.flatMap(({configuration}) =>
      [configuration.node.restApiPort, configuration.admin.websocketPort, configuration.node.wsPort]));
    assert.equal(new Set(session.provenance.ports).size, 9);
    const events = (await readFile(eventsFile, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(event => event.event === 'start').map(event => event.node), [0, 1, 2]);
    assert.equal(events.filter(event => event.event === 'install').length, 1);
    assert.equal(events.filter(event => event.event === 'stop').length, 3);
    for (const event of events.filter(event => event.event === 'environment')) {
      const node = nodes[event.node];
      assert.equal(event.hostId, node.configuration.node.hostId, 'the actual child receives its modeled identity');
      assert.equal(event.nodeId, node.configuration.node.id);
      assert.equal(event.dataDir, node.configuration.storage.dataDir);
      assert.equal(event.seedAddress, node.index === 0 ? null : nodes[0].configuration.node.address);
    }
    assert.equal(events.filter(event => event.event === 'environment').length, 3);
    assert.equal(cleanups.length, 3);
    for (const {result} of cleanups) assert.deepEqual(result, status);
    assert.equal(new Set(owners.map(owner => owner.child.pid)).size, 3);
    assert.deepEqual(session.provenance.phases.map(({stage}) => stage), stages.filter(stage =>
      !['Runtime prerequisites admitted', 'Allocated private demo session',
        'Prepared native demo cohort', 'Rechecking admitted source identities'].includes(stage)));
    assert.equal(session.provenance.startupObservation.membershipAttempts, 1);
    assert.equal(session.provenance.startupObservation.readinessAttempts, 1);
    assert.equal(session.provenance.startupObservation.lastReadiness.ready, true);
    assert.deepEqual(JSON.parse(await readFile(join(runDirectory, 'provenance.json'), 'utf8')), session.provenance);
    await assert.rejects(readFile(join(runDirectory, 'credential')), {code: 'ENOENT'});
    assert.equal((await readdir(root)).filter(name => name.startsWith('oe-native-demo-')).length, 1);

    const directory = join(root, 'export');
    const manifest = await exportSourceEvidence({directory, ...session,
      phases: session.provenance.phases, durationMs: session.provenance.durationMs});
    assert.equal(manifest.outcome, 'pending', 'a mechanical wiring test does not publish a live acceptance receipt');
    assert.deepEqual(manifest.topology, session.provenance.topology);
    assert.deepEqual(manifest.topology.modeledHostIds, modeledHostIds);
    assert.deepEqual(manifest.bounds, SOURCE_DEVELOPMENT_BOUNDS);
    assert.deepEqual(manifest.startupObservation, session.provenance.startupObservation);
    assert.equal(manifest.snapshots.length, 0);
    assert.deepEqual((await readdir(directory)).sort(), ['diagnostics.json', 'manifest.json', 'receipts.json']);
    const exported = await readFile(join(directory, 'manifest.json'), 'utf8');
    assert.equal(exported.includes(credential), false);
    assert.deepEqual(JSON.parse(exported).topology, session.provenance.topology);
  });
