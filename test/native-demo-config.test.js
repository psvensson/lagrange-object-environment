import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, mkdir, writeFile, readFile, readdir, chmod, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {parseDemoArguments, demoNodeProcessOptions, createDemoTopology, copyDemoTopology,
  verifyDemoPrerequisites} from '../examples/native-cluster/demo-config.js';
import {DEMO_STARTUP_MS, DEMO_CLEANUP_MS, SOURCE_DEVELOPMENT_BOUNDS, sourceWorkload}
  from '../examples/native-cluster/demo-limits.js';
import {IMAGES_REVISION, LAGRANGE_REVISION} from '../examples/native-cluster/deployment.js';
import {SOURCE_DEVELOPMENT, PUBLISHED_PACKAGE} from '../examples/native-cluster/runtime-selection.js';

const PORTS = [18000, 18001, 18002, 18003, 18004, 18005, 18006, 18007, 18008];
const IDS = [
  'a0000000-0000-4000-8000-000000000000',
  'b0000000-0000-4000-8000-000000000000',
  'c0000000-0000-4000-8000-000000000000',
];
const PACKAGE = {name: 'lagrange-server', version: PUBLISHED_PACKAGE.version, gitHead: LAGRANGE_REVISION,
  type: 'module', main: 'src/public-api.js', exports: {'.': './src/public-api.js'}};
const SOURCE_SELECTION = {...SOURCE_DEVELOPMENT, specifier: 'file:///source/src/public-api.js'};

test('YAXO editing is explicitly selected on the source-development runtime', () => {
  const basic = ['--images-checkout', 'images', '--native-binary', 'viewer'];
  assert.throws(() => parseDemoArguments([...basic, '--application', 'yaxo']), /requires --lagrange-checkout/);
  const source = [...basic, '--lagrange-checkout', 'lagrange', '--host-id', 'local'];
  assert.equal(parseDemoArguments(source).application, undefined);
  assert.throws(() => parseDemoArguments([...source, '--application', 'other']), /requires --lagrange-checkout/);
  assert.equal(parseDemoArguments([...source, '--application', 'yaxo']).application, 'yaxo');
});

test('help needs no paths and strict arguments refuse unknown or missing inputs', () => {
  assert.deepEqual(parseDemoArguments(['--help']), {help: true});
  for (const args of [[], ['--images-checkout', '/image'], ['--unknown'], ['positional']]) {
    assert.throws(() => parseDemoArguments(args));
  }
  assert.deepEqual(parseDemoArguments(['--images-checkout', '/image', '--native-binary', '/client']),
    {help: false, imagesCheckout: '/image', nativeBinary: '/client', dataParent: null});
});

test('source selection is explicit and requires the actual physical host identity', () => {
  const base = ['--images-checkout', '/images', '--native-binary', '/native'];
  assert.deepEqual(parseDemoArguments([...base, '--lagrange-checkout', '/source', '--host-id', 'runner-1']),
    {help: false, imagesCheckout: '/images', nativeBinary: '/native', dataParent: null,
      lagrangeCheckout: '/source', hostId: 'runner-1'});
  for (const extra of [['--host-id', 'runner-1'], ['--lagrange-checkout', '/source'],
    ['--lagrange-checkout', ''], ['--lagrange-checkout', '/source', '--host-id', ' ']]) {
    assert.throws(() => parseDemoArguments([...base, ...extra]));
  }
});

test('exactly one seed and two joiners have nine distinct listeners and three separate stores', () => {
  const record = createDemoTopology({runDirectory: '/fresh/demo', ports: PORTS, nodeIds: IDS});
  const {nodes, topology, startupMs} = record;
  assert.equal(Object.isFrozen(record), true);
  assert.deepEqual(topology, {processCount: 3, configuredReplicationFactor: 3});
  assert.equal(startupMs, 160_000);
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes.map(({role}) => role), ['seed', 'joiner', 'joiner']);
  assert.deepEqual(nodes.map(({configuration: c}) => c.node.id), IDS);
  assert.deepEqual(nodes.map(({configuration: c}) => c.node.seedNodeAddress),
    ['', '127.0.0.1:18000', '127.0.0.1:18000']);
  assert.deepEqual(nodes.map(({configuration: c}) => c.node.address),
    ['127.0.0.1:18000', '127.0.0.1:18003', '127.0.0.1:18006']);
  assert.deepEqual(nodes.flatMap(({configuration: c}) =>
    [c.node.restApiPort, c.admin.websocketPort, c.node.wsPort]), PORTS);
  assert.deepEqual(nodes.map(({configuration: c}) => c.storage.dataDir),
    ['/fresh/demo/node-0', '/fresh/demo/node-1', '/fresh/demo/node-2']);
  for (const {configuration: c} of nodes) {
    assert.equal(c.transport.wsHost, '127.0.0.1');
    assert.equal(c.messageGroup.replicaCount, 3);
    assert.equal(c.partition.defaultReplicaCount, 3);
    assert.deepEqual(c.worker, {maxThreads: 2, minThreads: 2});
  }
});

test('source research models three hosts on one physical machine and declares formation only on seed', () => {
  const input = {runDirectory: '/fresh/demo', ports: PORTS, nodeIds: IDS};
  const source = {...input, selection: SOURCE_SELECTION, hostId: 'physical-host-1'};
  const record = createDemoTopology(source);
  const {nodes, topology, startupMs} = record;
  const modeledHostIds = IDS.map(id => `oe-local-research-${id}`);
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(topology), true);
  assert.equal(Object.isFrozen(topology.modeledHostIds), true);
  assert.equal(startupMs, 600_000);
  assert.equal(createDemoTopology({...source, application: 'yaxo'}).startupMs, 2_400_000);
  assert.throws(() => createDemoTopology({...source, application: 'other'}));
  assert.throws(() => createDemoTopology({...input, selection: undefined, application: 'yaxo'}));
  assert.deepEqual(topology, {profile: 'local-research', processCount: 3, configuredReplicationFactor: 3,
    physicalHostCount: 1, physicalHostId: 'physical-host-1', declaredHostCount: 3, modeledHostIds});
  assert.deepEqual(nodes.map(({configuration}) => configuration.node.hostId), modeledHostIds);
  assert.equal(new Set(modeledHostIds).size, 3);
  assert.deepEqual(nodes[0].configuration.formation, {declaredHostCount: 3});
  for (const node of nodes.slice(1)) assert.equal(Object.hasOwn(node.configuration, 'formation'), false);
  for (const node of nodes) {
    assert.equal(node.configuration.messageGroup.replicaCount, 3);
    assert.equal(node.configuration.partition.defaultReplicaCount, 3);
    const child = demoNodeProcessOptions({NODE_HOST_ID: 'ambient-foreign'}, node);
    assert.equal(child.env.NODE_HOST_ID, node.configuration.node.hostId);
    assert.notEqual(child.env.NODE_HOST_ID, topology.physicalHostId);
  }
  assert.throws(() => createDemoTopology({...input, selection: SOURCE_SELECTION}), /explicit --host-id/);
  const published = createDemoTopology({...input,
    selection: {...PUBLISHED_PACKAGE, specifier: 'file:///published/src/public-api.js'}});
  assert.deepEqual(published.topology, {processCount: 3, configuredReplicationFactor: 3});
  assert.equal(published.startupMs, 160_000);
  for (const node of published.nodes) {
    assert.equal(Object.hasOwn(node.configuration.node, 'hostId'), false);
    assert.equal(Object.hasOwn(node.configuration, 'formation'), false);
  }
});

test('prospective source bounds retain the historical package startup and one cleanup reserve', () => {
  assert.equal(DEMO_STARTUP_MS, 160_000);
  assert.equal(DEMO_CLEANUP_MS, 15_000);
  assert.deepEqual(SOURCE_DEVELOPMENT_BOUNDS,
    {startupMs: 600_000, acceptanceMs: 900_000, cleanupMs: 15_000});
  assert.equal(Object.isFrozen(SOURCE_DEVELOPMENT_BOUNDS), true);
  assert.equal(SOURCE_DEVELOPMENT_BOUNDS.acceptanceMs - SOURCE_DEVELOPMENT_BOUNDS.cleanupMs, 885_000);
  assert.equal(SOURCE_DEVELOPMENT_BOUNDS.acceptanceMs - SOURCE_DEVELOPMENT_BOUNDS.cleanupMs
    - SOURCE_DEVELOPMENT_BOUNDS.startupMs, 285_000);
});

test('only the source YAXO first install selects the longer immutable budget', () => {
  const ordinary = sourceWorkload();
  const full = sourceWorkload('yaxo');
  assert.equal(ordinary.bounds, SOURCE_DEVELOPMENT_BOUNDS);
  assert.deepEqual(full, {name: 'fresh-yaxo-first-install', bounds: {
    startupMs: 2_400_000, acceptanceMs: 2_700_000, cleanupMs: DEMO_CLEANUP_MS}});
  assert.equal(Object.isFrozen(full.bounds), true);
  assert.throws(() => sourceWorkload('another-program'));
});

test('topology copies detach and freeze exactly the source or package declaration', () => {
  for (const selection of [undefined, SOURCE_SELECTION]) {
    const original = structuredClone(createDemoTopology({runDirectory: '/fresh/demo', ports: PORTS,
      nodeIds: IDS, selection, hostId: 'physical-host-1'}).topology);
    const expected = structuredClone(original);
    const copy = copyDemoTopology(original);
    assert.deepEqual(copy, expected);
    assert.notEqual(copy, original);
    assert.equal(Object.isFrozen(copy), true);
    original.processCount = 1;
    if (selection) {
      assert.notEqual(copy.modeledHostIds, original.modeledHostIds);
      assert.equal(Object.isFrozen(copy.modeledHostIds), true);
      original.modeledHostIds[0] = 'changed-after-copy';
    }
    assert.deepEqual(copy, expected);
  }
});

test('topology validation refuses conflated host counts, incomplete declarations and malformed modeled identities', () => {
  const source = createDemoTopology({runDirectory: '/fresh/demo', ports: PORTS, nodeIds: IDS,
    selection: SOURCE_SELECTION, hostId: 'physical-host-1'}).topology;
  for (const [label, alter] of [
    ['wrong process count', value => { value.processCount = 2; }],
    ['wrong replication count', value => { value.configuredReplicationFactor = 1; }],
    ['modeled count substituted for physical count', value => { value.physicalHostCount = 3; }],
    ['physical count substituted for formation count', value => { value.declaredHostCount = 1; }],
    ['missing physical identity', value => { delete value.physicalHostId; }],
    ['empty physical identity', value => { value.physicalHostId = ''; }],
    ['wrong profile', value => { value.profile = 'three-physical-hosts'; }],
    ['missing profile', value => { delete value.profile; }],
    ['legacy ambiguous host count', value => { value.hostCount = 1; }],
    ['duplicate modeled identities', value => { value.modeledHostIds[1] = value.modeledHostIds[0]; }],
    ['physical identity substituted for modeled identity', value => { value.modeledHostIds[0] = value.physicalHostId; }],
    ['malformed modeled UUID', value => { value.modeledHostIds[0] = 'oe-local-research-not-a-uuid'; }],
    ['missing modeled identity', value => { value.modeledHostIds.pop(); }],
    ['sparse modeled identities', value => { delete value.modeledHostIds[1]; }],
  ]) {
    const value = structuredClone(source); alter(value);
    assert.throws(() => copyDemoTopology(value), undefined, label);
  }
  for (const value of [null, [], Object.create(source), {processCount: 3},
    {processCount: 3, configuredReplicationFactor: 3, hostId: 'legacy'}]) {
    assert.throws(() => copyDemoTopology(value));
  }
});

test('topology validation refuses accessor-backed declarations without invoking private getters', () => {
  const source = createDemoTopology({runDirectory: '/fresh/demo', ports: PORTS, nodeIds: IDS,
    selection: SOURCE_SELECTION, hostId: 'physical-host-1'}).topology;
  for (const field of ['physicalHostId', 'modeledHostIds', 'modeled identity']) {
    const value = structuredClone(source); let reads = 0;
    const getter = {get() { reads++; return 'private-value'; }};
    if (field === 'modeled identity') Object.defineProperty(value.modeledHostIds, '0', getter);
    else Object.defineProperty(value, field, getter);
    assert.throws(() => copyDemoTopology(value));
    assert.equal(reads, 0, `${field} was inspected as plain data`);
  }
});

test('duplicate, missing, malformed or out-of-range topology identities refuse', () => {
  const valid = {runDirectory: '/fresh/demo', ports: PORTS, nodeIds: IDS};
  const sparsePorts = [...PORTS]; delete sparsePorts[4];
  const sparseIds = [...IDS]; delete sparseIds[1];
  for (const ports of [sparsePorts, PORTS.slice(1), [...PORTS, 1], [PORTS[1], ...PORTS.slice(1)],
    [0, ...PORTS.slice(1)], [65536, ...PORTS.slice(1)], ['18000', ...PORTS.slice(1)]]) {
    assert.throws(() => createDemoTopology({...valid, ports}), /Nine distinct/);
  }
  for (const nodeIds of [sparseIds, [IDS[0], IDS[0], IDS[2]], IDS.slice(1), ['bad', ...IDS.slice(1)]]) {
    assert.throws(() => createDemoTopology({...valid, nodeIds}), /Three distinct/);
  }
  assert.throws(() => createDemoTopology({...valid, runDirectory: 'relative'}), /absolute/);
});

test('child launch options exclude ambient cluster, loader, test and locale overrides', () => {
  const env = {PATH: '/bin', HOME: '/home/demo', TMPDIR: '/tmp', LANG: 'sv_SE.UTF-8',
    LC_ALL: 'sv_SE.UTF-8', LC_NUMERIC: 'sv_SE.UTF-8', NODE_OPTIONS: '--import hostile.mjs',
    NODE_PATH: '/other/packages', NODE_TEST_CONTEXT: 'child-v8', NODE_ID: 'foreign', NODE_HOST_ID: 'foreign-host',
    SEED_NODE_ADDRESS: 'foreign:123', DATA_DIR: '/existing', LAGRANGE_BACKEND: 'mock',
    REST_API_PORT: '123', ADMIN_WS_PORT: '124', TRANSPORT_WS_PORT: '125'};
  const {nodes} = createDemoTopology({runDirectory: '/fresh', ports: PORTS, nodeIds: IDS});
  const options = demoNodeProcessOptions(env, nodes[0]);
  assert.deepEqual(options, {cwd: '/fresh/node-0', execArgv: [], env: {
    PATH: '/bin', HOME: '/home/demo', TMPDIR: '/tmp', LANG: 'sv_SE.UTF-8', LC_NUMERIC: 'C',
    NODE_ID: IDS[0], NODE_ADDRESS: '127.0.0.1:18000', REST_API_PORT: '18000',
    ADMIN_WS_PORT: '18001', TRANSPORT_WS_PORT: '18002', DATA_DIR: '/fresh/node-0',
  }});
  assert.equal(Object.hasOwn(options.env, 'SEED_NODE_ADDRESS'), false);
  assert.equal(Object.hasOwn(options.env, 'NODE_HOST_ID'), false);
  for (const node of nodes.slice(1)) {
    const child = demoNodeProcessOptions(env, node);
    assert.equal(child.env.SEED_NODE_ADDRESS, '127.0.0.1:18000');
    assert.equal(child.env.NODE_ID, node.configuration.node.id);
    assert.equal(child.env.NODE_ADDRESS, node.configuration.node.address);
  }
  assert.equal(env.NODE_ID, 'foreign');
  assert.throws(() => demoNodeProcessOptions(env, {configuration: {storage: {dataDir: 'relative'}}}), /absolute/);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'oe-demo-preflight-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const imagesCheckout = join(root, 'images');
  const nativeBinary = join(root, 'native');
  const packageFile = join(root, 'package.json');
  const dataParent = join(root, 'existing');
  await mkdir(join(imagesCheckout, 'src'), {recursive: true});
  await mkdir(join(root, 'src'));
  await mkdir(dataParent);
  await writeFile(join(dataParent, 'keep'), 'existing data');
  await writeFile(join(imagesCheckout, 'src/runtime.js'), '// inert fixture; never imported\n');
  await writeFile(nativeBinary, '#!/bin/sh\ntouch "$0.started"\nexit 88\n', {mode: 0o700});
  await writeFile(packageFile, JSON.stringify(PACKAGE));
  await writeFile(join(root, 'src/public-api.js'), '// inert public package entry; never imported\n');
  return {root, packageFile, options: {imagesCheckout, nativeBinary, dataParent},
    dependencies: {packageFile, inspectCheckout: async () => IMAGES_REVISION}};
}

test('successful preflight reads inputs without running the executable or touching existing data', async (t) => {
  const f = await fixture(t);
  const before = await readdir(f.root);
  const result = await verifyDemoPrerequisites(f.options, f.dependencies);
  assert.equal(result.imagesRevision, IMAGES_REVISION);
  assert.equal(result.lagrangeRevision, LAGRANGE_REVISION);
  assert.deepEqual(result.selection, {...PUBLISHED_PACKAGE,
    specifier: pathToFileURL(join(f.root, 'src/public-api.js')).href});
  assert.equal(result.nativeBinary, f.options.nativeBinary);
  assert.equal(result.imagesRuntime, new URL('file://' + f.options.imagesCheckout + '/src/runtime.js').href);
  assert.deepEqual(await readdir(f.root), before);
  assert.deepEqual(await readdir(f.options.dataParent), ['keep']);
  assert.equal(await readFile(join(f.options.dataParent, 'keep'), 'utf8'), 'existing data');
});

test('source preflight pairs current Images with admitted source without reading the published package', async (t) => {
  const f = await fixture(t);
  const source = join(f.root, 'source');
  await mkdir(join(source, 'src'), {recursive: true});
  await writeFile(join(source, 'package.json'), JSON.stringify({...PACKAGE, version: SOURCE_DEVELOPMENT.version}));
  await writeFile(join(source, 'package-lock.json'), '{}');
  await writeFile(join(source, 'src/public-api.js'), '// never imported by admission\n');
  const options = {...f.options, lagrangeCheckout: source, hostId: 'physical-host'};
  let packageResolutions = 0;
  // Admission's real git boundary has its own negative-control suite. This
  // composition proof distinguishes the two Images pins and no-package path.
  const dependencies = {packageFile: join(f.root, 'absent-package.json'),
    resolvePackage() { packageResolutions++; throw new Error('Package unavailable'); },
    inspectCheckout: async () => SOURCE_DEVELOPMENT.imagesRevision,
    executeGit: async (_command, args) => ({stdout: args.join(' ') === 'rev-parse --show-toplevel' ? source + '\n'
      : args.join(' ') === 'rev-parse HEAD' ? SOURCE_DEVELOPMENT.revision + '\n' : ''})};
  const result = await verifyDemoPrerequisites(options, dependencies);
  assert.deepEqual(result.selection, {...SOURCE_DEVELOPMENT,
    specifier: pathToFileURL(join(source, 'src/public-api.js')).href});
  assert.equal(result.lagrangeRevision, SOURCE_DEVELOPMENT.revision);
  assert.equal(result.imagesRevision, SOURCE_DEVELOPMENT.imagesRevision);
  assert.equal(result.hostId, 'physical-host');
  assert.equal(packageResolutions, 0);
  await assert.rejects(verifyDemoPrerequisites({...options, hostId: undefined}, dependencies), /explicit --host-id/);
  await assert.rejects(verifyDemoPrerequisites(options,
    {...dependencies, inspectCheckout: async () => PUBLISHED_PACKAGE.imagesRevision}), /Images checkout must/);
  assert.equal(await readFile(join(f.options.dataParent, 'keep'), 'utf8'), 'existing data');
});

test('wrong Images revision and dirty-source refusal cannot pass admission', async (t) => {
  const f = await fixture(t);
  await assert.rejects(verifyDemoPrerequisites(f.options,
    {...f.dependencies, inspectCheckout: async () => 'wrong'}), /Images checkout must/);
  const dirty = new Error('dirty checkout');
  await assert.rejects(verifyDemoPrerequisites(f.options,
    {...f.dependencies, inspectCheckout: async () => { throw dirty; }}), (error) => error === dirty);
  const git = (...args) => execFileSync('git', args, {cwd: f.options.imagesCheckout,
    env: {PATH: process.env.PATH, HOME: f.root, GIT_CONFIG_NOSYSTEM: '1'}, stdio: 'pipe'});
  git('init'); git('add', 'src/runtime.js');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  await assert.rejects(verifyDemoPrerequisites(f.options, {packageFile: f.packageFile}), /Images checkout must/);
  const nested = join(f.options.imagesCheckout, 'untracked');
  await mkdir(join(nested, 'src'), {recursive: true});
  await writeFile(join(nested, 'src/runtime.js'), '// unrelated runtime\n');
  await assert.rejects(verifyDemoPrerequisites({...f.options, imagesCheckout: nested},
    {packageFile: f.packageFile}), /must name the repository root/);
  await writeFile(join(f.options.imagesCheckout, 'src/runtime.js'), '// dirty\n');
  await assert.rejects(verifyDemoPrerequisites(f.options, {packageFile: f.packageFile}),
    (error) => error.code === 1 && error.cmd.includes('diff --quiet'));
  git('add', 'src/runtime.js');
  await writeFile(join(f.options.imagesCheckout, 'src/runtime.js'), '// inert fixture; never imported\n');
  git('diff', '--quiet', 'HEAD', '--');
  await assert.rejects(verifyDemoPrerequisites(f.options, {packageFile: f.packageFile}),
    (error) => error.code === 1 && error.cmd.includes('--cached'));
});

test('missing or incompatible package, missing or nonexecutable binary and bad data parent refuse', async (t) => {
  const f = await fixture(t);
  for (const pkg of [{...PACKAGE, version: '0.5.0'}, {...PACKAGE, gitHead: 'wrong'},
    {...PACKAGE, name: 'another-package'}]) {
    await writeFile(f.packageFile, JSON.stringify(pkg));
    await assert.rejects(verifyDemoPrerequisites(f.options, f.dependencies), /locked.*Lagrange package/);
  }
  await rm(f.packageFile);
  await assert.rejects(verifyDemoPrerequisites(f.options, f.dependencies), {code: 'ENOENT'});
  await writeFile(f.packageFile, JSON.stringify(PACKAGE));
  await assert.rejects(verifyDemoPrerequisites({...f.options, nativeBinary: join(f.root, 'absent')},
    f.dependencies), {code: 'ENOENT'});
  await chmod(f.options.nativeBinary, 0o600);
  await assert.rejects(verifyDemoPrerequisites(f.options, f.dependencies), {code: 'EACCES'});
  await chmod(f.options.nativeBinary, 0o700);
  await assert.rejects(verifyDemoPrerequisites({...f.options, dataParent: f.options.nativeBinary},
    f.dependencies), /existing directory/);
  assert.equal(await readFile(join(f.options.dataParent, 'keep'), 'utf8'), 'existing data');
});

test('the interactive live flag uses the read-only credential and the same executable arguments as acceptance', async () => {
  const {nativeDemoViewerArgs} = await import('../examples/native-cluster/launch.js');
  const args = ['--images-checkout', '/images', '--native-binary', '/viewer', '--lagrange-checkout', '/source', '--host-id', 'runner'];
  const viewer = {endpoint: 'http://127.0.0.1:1234', credentialFile: '/private/reader'};
  const normal = nativeDemoViewerArgs({...viewer, ...parseDemoArguments(args)});
  assert.deepEqual(normal, ['view', '--endpoint', viewer.endpoint, '--image', 'native-cluster-demo',
    '--project', 'integration', '--credential-file', viewer.credentialFile, '--member', 'root']);
  assert.deepEqual(nativeDemoViewerArgs({...viewer, ...parseDemoArguments([...args, '--live'])}), [...normal, '--live']);
  const yaxoOptions = parseDemoArguments([...args, '--application', 'yaxo']);
  assert.deepEqual(nativeDemoViewerArgs({...viewer, ...yaxoOptions, editorCredentialFile: '/private/editor'}),
    [...normal.slice(0, -3), '/private/editor', '--member', 'application/text', '--live', '--edit-text']);
  assert.throws(() => nativeDemoViewerArgs({...viewer, ...yaxoOptions}), /private credential file/);

  const mixed = [...args, '--application', 'yaxo', '--live'];
  const expected = /Choose either --live or --application yaxo/;
  assert.throws(() => parseDemoArguments(mixed), expected);
  assert.throws(() => nativeDemoViewerArgs({...viewer, ...yaxoOptions, live: true}), expected);
  const {main: runSource} = await import('./native-cluster/run-source.js');
  await assert.rejects(runSource(['/missing/action', ...mixed]), expected);
  const {runNativeDemoSession} = await import('../examples/native-cluster/launch.js');
  await assert.rejects(runNativeDemoSession({...yaxoOptions, live: true}, {
    verifyPrerequisites() { assert.fail('Conflicting modes reached prerequisite admission'); },
  }), expected);
});
