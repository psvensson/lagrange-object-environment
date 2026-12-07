// Pure configuration and read-only admission for the local native demo.
// Process acquisition belongs to the launcher; importing this module starts nothing.
import {parseArgs, promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {access, realpath, stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {admitRuntimeSelection, SOURCE_DEVELOPMENT, validateRuntimeSelection} from './runtime-selection.js';
import {DEMO_STARTUP_MS, sourceWorkload} from './demo-limits.js';

const execute = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHILD_ENVIRONMENT = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LD_LIBRARY_PATH'];

function sourceHostId(value) {
  if (typeof value !== 'string' || !value || value.length > 253 || value.trim() !== value || value.includes('\0')) {
    throw new TypeError('Source development requires an explicit --host-id for the actual machine');
  }
  return value;
}

export function assertDemoModes({live, application}) {
  if (live && application !== undefined) throw new TypeError('Choose either --live or --application yaxo');
}

export function parseDemoArguments(args) {
  const {values} = parseArgs({args, options: {
    help: {type: 'boolean', short: 'h'},
    live: {type: 'boolean'},
    'images-checkout': {type: 'string'},
    'native-binary': {type: 'string'},
    'data-parent': {type: 'string'},
    'lagrange-checkout': {type: 'string'},
    'host-id': {type: 'string'},
    application: {type: 'string'},
  }});
  if (values.help) return Object.freeze({help: true});
  if (!values['images-checkout'] || !values['native-binary']) {
    throw new TypeError('--images-checkout and --native-binary are required');
  }
  assertDemoModes(values);
  const source = Object.hasOwn(values, 'lagrange-checkout');
  if (source && !values['lagrange-checkout']) throw new TypeError('--lagrange-checkout must name a source checkout');
  if (Object.hasOwn(values, 'application') && (values.application !== 'yaxo' || !source)) {
    throw new TypeError('--application yaxo requires --lagrange-checkout');
  }
  if (!source && Object.hasOwn(values, 'host-id')) throw new TypeError('--host-id requires --lagrange-checkout');
  return Object.freeze({help: false, ...(values.live ? {live: true} : {}),
    imagesCheckout: resolve(values['images-checkout']),
    nativeBinary: resolve(values['native-binary']),
    dataParent: values['data-parent'] ? resolve(values['data-parent']) : null,
    ...(values.application ? {application: values.application} : {}),
    ...(source ? {lagrangeCheckout: resolve(values['lagrange-checkout']), hostId: sourceHostId(values['host-id'])} : {})});
}

export function demoNodeProcessOptions(environment, {configuration}) {
  const cwd = configuration.storage.dataDir;
  if (!isAbsolute(cwd)) throw new TypeError('A fresh absolute node directory is required');
  const env = {};
  for (const key of CHILD_ENVIRONMENT) {
    if (typeof environment[key] === 'string') env[key] = environment[key];
  }
  // LC_ALL takes precedence over LC_NUMERIC; deliberately do not inherit it.
  env.LC_NUMERIC = 'C';
  // The pinned embedded runtime selects join mode from the environment, not
  // configuration.node.seedNodeAddress. These are launcher-owned values.
  env.NODE_ID = configuration.node.id;
  env.NODE_ADDRESS = configuration.node.address;
  env.REST_API_PORT = String(configuration.node.restApiPort);
  env.ADMIN_WS_PORT = String(configuration.admin.websocketPort);
  env.TRANSPORT_WS_PORT = String(configuration.node.wsPort);
  env.DATA_DIR = cwd;
  if (configuration.node.hostId !== undefined) env.NODE_HOST_ID = configuration.node.hostId;
  if (configuration.node.seedNodeAddress) env.SEED_NODE_ADDRESS = configuration.node.seedNodeAddress;
  return {cwd, env, execArgv: []};
}

// The configuration owner also owns the bounded declaration copied into
// evidence. Neither the launcher nor exporter reconstructs a host policy.
export function copyDemoTopology(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('Invalid demo topology declaration');
  }
  const fields = Object.getOwnPropertyDescriptors(value);
  const names = ['processCount', 'configuredReplicationFactor'];
  const source = Object.hasOwn(fields, 'profile');
  if (source) names.push('profile', 'physicalHostCount', 'physicalHostId', 'declaredHostCount', 'modeledHostIds');
  if (Reflect.ownKeys(value).length !== names.length || names.some((name) =>
    !Object.hasOwn(fields[name] ?? {}, 'value') || fields[name].enumerable !== true)) {
    throw new TypeError('Demo topology requires its exact plain fields');
  }
  if (fields.processCount.value !== 3 || fields.configuredReplicationFactor.value !== 3) {
    throw new TypeError('Demo topology requires three processes and configured replicas');
  }
  const declaration = {processCount: 3, configuredReplicationFactor: 3};
  if (source) {
    if (fields.profile.value !== 'local-research' || fields.physicalHostCount.value !== 1 ||
        fields.declaredHostCount.value !== 3) {
      throw new TypeError('Local research requires one physical host and three modeled hosts');
    }
    const physicalHostId = sourceHostId(fields.physicalHostId.value);
    const ids = fields.modeledHostIds.value;
    if (!Array.isArray(ids) || ids.length !== 3) throw new TypeError('Three modeled host identities are required');
    const modeledHostIds = [];
    for (let index = 0; index < 3; index++) {
      const field = Object.getOwnPropertyDescriptor(ids, String(index));
      const id = field?.value;
      if (!field || !Object.hasOwn(field, 'value') || typeof id !== 'string' ||
          !id.startsWith('oe-local-research-') || !UUID.test(id.slice('oe-local-research-'.length))) {
        throw new TypeError('Invalid modeled host identity');
      }
      modeledHostIds.push(id);
    }
    if (new Set(modeledHostIds).size !== 3) throw new TypeError('Modeled host identities must be distinct');
    Object.assign(declaration, {profile: 'local-research', physicalHostCount: 1, physicalHostId,
      declaredHostCount: 3, modeledHostIds: Object.freeze(modeledHostIds)});
  }
  return Object.freeze(declaration);
}

export function createDemoTopology({runDirectory, ports, nodeIds, selection, hostId, application}) {
  const source = selection === undefined ? false
    : validateRuntimeSelection(selection).kind === SOURCE_DEVELOPMENT.kind;
  if (source) sourceHostId(hostId);
  else if (application !== undefined) throw new TypeError('The selected application requires source development');
  if (!isAbsolute(runDirectory)) throw new TypeError('An absolute fresh run directory is required');
  if (!Array.isArray(ports) || ports.length !== 9 || new Set(ports).size !== 9 ||
    !Array.from(ports).every((port) => Number.isInteger(port) && port > 0 && port <= 65535)) {
    throw new TypeError('Nine distinct nonzero listener ports are required');
  }
  if (!Array.isArray(nodeIds) || nodeIds.length !== 3 || new Set(nodeIds).size !== 3 ||
    !Array.from(nodeIds).every((id) => typeof id === 'string' && UUID.test(id))) {
    throw new TypeError('Three distinct node UUIDs are required');
  }
  const seedAddress = `127.0.0.1:${ports[0]}`;
  const nodes = nodeIds.map((id, index) => ({
    index, role: index === 0 ? 'seed' : 'joiner',
    configuration: {
      logging: {level: 'error', prettyPrint: false},
      node: {id, address: `127.0.0.1:${ports[index * 3]}`,
        restApiPort: ports[index * 3], wsPort: ports[index * 3 + 2],
        ...(source ? {hostId: `oe-local-research-${id}`} : {}),
        seedNodeAddress: index === 0 ? '' : seedAddress},
      ...(source && index === 0 ? {formation: {declaredHostCount: 3}} : {}),
      admin: {websocketPort: ports[index * 3 + 1]},
      transport: {wsHost: '127.0.0.1'},
      messageGroup: {replicaCount: 3}, partition: {defaultReplicaCount: 3},
      storage: {dataDir: join(runDirectory, `node-${index}`)},
      worker: {maxThreads: 2, minThreads: 2},
    },
  }));
  const topology = copyDemoTopology({processCount: nodes.length,
    configuredReplicationFactor: nodes[0].configuration.messageGroup.replicaCount,
    ...(source ? {profile: 'local-research', physicalHostCount: 1, physicalHostId: hostId,
      declaredHostCount: nodes[0].configuration.formation.declaredHostCount,
      modeledHostIds: nodes.map(({configuration}) => configuration.node.hostId)} : {})});
  return Object.freeze({nodes, topology,
    startupMs: source ? sourceWorkload(application).bounds.startupMs : DEMO_STARTUP_MS});
}

async function inspectImagesCheckout(directory) {
  const options = {cwd: directory, timeout: 5000, maxBuffer: 64 * 1024,
    env: {PATH: process.env.PATH, LC_ALL: 'C'}};
  const top = await execute('git', ['rev-parse', '--show-toplevel'], options);
  if (await realpath(top.stdout.trim()) !== directory) {
    throw new Error('Images checkout must name the repository root');
  }
  const {stdout} = await execute('git', ['rev-parse', 'HEAD'], options);
  // Untracked user files are not altered or included in the admitted source.
  await execute('git', ['diff', '--quiet', '--cached', '--ignore-submodules=none', 'HEAD', '--'], options);
  await execute('git', ['diff', '--quiet', '--ignore-submodules=none', '--'], options);
  return stdout.trim();
}

export async function verifyDemoPrerequisites(options, {
  inspectCheckout = inspectImagesCheckout,
  ...runtimeDependencies
} = {}) {
  const source = options.lagrangeCheckout !== undefined;
  const hostId = source ? sourceHostId(options.hostId) : undefined;
  if (options.application !== undefined && (!source || options.application !== 'yaxo')) {
    throw new TypeError('The YAXO application requires the qualified source runtime');
  }
  if (!source && options.hostId !== undefined) throw new TypeError('--host-id requires --lagrange-checkout');
  const selection = await admitRuntimeSelection(options, runtimeDependencies);
  const imagesCheckout = await realpath(options.imagesCheckout);
  const nativeBinary = await realpath(options.nativeBinary);
  const imageRevision = await inspectCheckout(imagesCheckout);
  if (imageRevision !== selection.imagesRevision) throw new Error(`Images checkout must be ${selection.imagesRevision}`);
  const imagesRuntimePath = join(imagesCheckout, 'src/runtime.js');
  if (!(await stat(imagesRuntimePath)).isFile()) throw new Error('Public Images runtime is unavailable');
  if (!(await stat(nativeBinary)).isFile()) throw new Error('Native binary must be a regular file');
  await access(nativeBinary, constants.X_OK);
  if (options.dataParent && !(await stat(options.dataParent)).isDirectory()) {
    throw new Error('Data parent must be an existing directory');
  }
  return Object.freeze({imagesCheckout, imagesRuntime: pathToFileURL(imagesRuntimePath).href,
    nativeBinary, dataParent: options.dataParent, imagesRevision: imageRevision,
    lagrangeVersion: selection.version, lagrangeRevision: selection.revision,
    selection, ...(source ? {hostId} : {})});
}
