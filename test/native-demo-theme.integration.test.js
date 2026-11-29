import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {api, loadError, fixture, transport, IMAGE, PROJECT} from './support/image-read-service.js';
import {createImageReadService} from '../hosts/image-read-service/server.js';
import {createImageReadConnection} from '../src/image-read-connection.js';
import {createImageProvisioningPort, createRemoteImageClientAdapter} from '../src/image-client-adapter.js';
import {createEnvironmentProvisioner} from '../src/environment-provisioner.js';
import {createThemeResolver} from '../src/theme-resolver.js';
import {installDevelopmentEnvironment} from '../examples/native-cluster/demo-environment.js';
import {createDevelopmentDeployment} from '../examples/native-cluster/deployment.js';
import {SOURCE_DEVELOPMENT} from '../examples/native-cluster/runtime-selection.js';

const runtimeUrl = process.env.LAGRANGE_IMAGES_URL
  ?? new URL('../../lagrange-images/src/runtime.js', import.meta.url).href;
let graph, loadFailure = loadError;
try {
  const root = new URL('../', runtimeUrl);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(typeof manifest.exports?.['./graph'], 'string');
  graph = await import(new URL(manifest.exports['./graph'], root).href);
  for (const name of ['provisionObject', 'provisionShape']) assert.equal(typeof graph[name], 'function');
} catch (error) { loadFailure ??= error; }
const enabled = {skip: Boolean(loadFailure), timeout: 15_000};
const CATALOG = 'environment/catalog';
const DERIVED = 'development/themes/native/v1';
const OVERRIDE = DERIVED + '/tokens/text.primary';
const STOCK = 'environment/themes/smalltalk-workbench/v1';
const sortedRecords = async images => (await images.listRecords(IMAGE))
  .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const snapshot = async images => ({records: await sortedRecords(images),
  history: await images.history(IMAGE, {afterRevision: 0})});
const input = record => ({id: record.id, shape: record.shape, behavior: record.behavior,
  slots: record.slots, ...(record.indexed === undefined ? {} : {indexed: record.indexed})});

test('native development Theme integration requires the pinned public Images graph entry in CI', () => {
  if (process.env.LAGRANGE_IMAGES_REQUIRED === '1') assert.ifError(loadFailure);
});

test('fresh development installation preserves stock and returns actual successful object receipts', enabled, async t => {
  const runtime = await api.createRuntime({backend: {mode: 'mock'}});
  t.after(() => runtime.close());
  await runtime.images.createImage({id: IMAGE});
  await createEnvironmentProvisioner(createImageProvisioningPort({...api, ...graph, images: runtime.images}))
    .provision({imageId: IMAGE});
  const stock = await sortedRecords(runtime.images);
  const before = new Map(stock.map(record => [record.id, record]));
  const installed = await installDevelopmentEnvironment({api, graph, images: runtime.images,
    imageId: IMAGE, nonce: 'abc'});
  assert.deepEqual(installed.catalogRef, {imageId: IMAGE, objectId: CATALOG});
  assert.equal(Object.isFrozen(installed.objectIds), true);
  assert.deepEqual([...installed.objectIds].sort(), [...stock.filter(record => record.kind === 'object')
    .map(record => record.id), DERIVED, OVERRIDE].sort(), 'replayed successes and two new objects, never Shapes');
  const after = await sortedRecords(runtime.images);
  assert.equal(after.length, stock.length + 2, 'no copied stock graph or extra settings store');
  for (const record of after) if (before.has(record.id) && record.id !== CATALOG) {
    assert.deepEqual(record, before.get(record.id), 'canonical stock and Shape versions remain unchanged');
  }
  const catalog = after.find(record => record.id === CATALOG);
  assert.deepEqual(catalog.indexed, before.get(CATALOG).indexed);
  assert.deepEqual(catalog.shape, before.get(CATALOG).shape);
  assert.deepEqual(catalog.slots.format, before.get(CATALOG).slots.format);
  assert.deepEqual(catalog.slots.defaultTheme, api.objectRef(IMAGE, DERIVED));
  const derived = after.find(record => record.id === DERIVED);
  assert.deepEqual(derived.slots.baseTheme, before.get(CATALOG).slots.defaultTheme);
  assert.deepEqual(derived.indexed, [api.objectRef(IMAGE, OVERRIDE)]);
  assert.equal(derived.slots.name.value, 'Native development');
  assert.equal(after.find(record => record.id === OVERRIDE).slots.value.value, '#2b3a47');
});

test('nonce producers remain supported without a uniqueness claim or normalization', enabled, async () => {
  const values = new Map();
  for (const nonce of ['550e8400-e29b-41d4-a716-446655440036', '0123456789abcdef',
    'Manual Δ label', 'abc', 'hello', 'abc']) {
    const runtime = await api.createRuntime({backend: {mode: 'mock'}});
    try {
      await runtime.images.createImage({id: IMAGE});
      await installDevelopmentEnvironment({api, graph, images: runtime.images, imageId: IMAGE, nonce});
      const color = (await runtime.images.getObject(IMAGE, OVERRIDE)).slots.value.value;
      assert.match(color, /^#2[0-9a-f]3[0-9a-f]4[0-9a-f]$/);
      if (values.has(nonce)) assert.equal(color, values.get(nonce), 'same input in a fresh image is deterministic');
      values.set(nonce, color);
    } finally { await runtime.close(); }
  }
  // Independently fixed SHA-256 nibbles; arbitrary different nonces may collide.
  assert.equal(values.get('abc'), '#2b3a47');
  assert.equal(values.get('hello'), '#223c4f');
  assert.notEqual(values.get('abc'), values.get('hello'));
});

test('invalid nonce rejects before any install capability is acquired', async () => {
  for (const nonce of [undefined, null, 0, '', 'x'.repeat(257), 'é'.repeat(129)]) {
    await assert.rejects(installDevelopmentEnvironment({nonce}), /nonempty string of at most 256 UTF-8 bytes/);
  }
});

test('deployment refuses an absent public graph entry before acquiring a runtime', async t => {
  const root = await mkdtemp(join(tmpdir(), 'oe-missing-public-graph-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'package.json'), JSON.stringify({type: 'module', exports: {}}));
  await writeFile(join(root, 'src/runtime.js'), 'export function createRuntime() { throw new Error("must not acquire"); }');
  const credentialFile = join(root, 'credential');
  await writeFile(credentialFile, 'a'.repeat(64), {mode: 0o600});
  await assert.rejects(createDevelopmentDeployment({credentialFile,
    imagesRuntime: pathToFileURL(join(root, 'src/runtime.js')).href,
    selection: {...SOURCE_DEVELOPMENT, specifier: 'file:///admitted/lagrange/src/public-api.js'},
  }), /Public Images graph entry is required/);
});

test('actual remote catalog resolution uses receipt grants, rejects reached denial/malformed data and writes nothing', enabled, async t => {
  const f = await fixture();
  let service, connection;
  t.after(async () => {
    connection?.close();
    try { await service?.close(); } finally { await f.runtime.close(); }
  });
  const installed = await installDevelopmentEnvironment({api, graph, images: f.runtime.images,
    imageId: IMAGE, nonce: 'hello'});
  await api.addProjectMember({images: f.runtime.images, imageId: IMAGE, projectId: PROJECT,
    key: 'environment-catalog', role: 'environment', target: api.objectRef(IMAGE, installed.catalogRef.objectId)});
  const ids = [api.projectObjectId(PROJECT), ...installed.objectIds];
  const grant = except => f.contexts.set('alice', f.issue('alice', ids.filter(id => id !== except)));
  grant();
  service = await createImageReadService(f.config);
  const {port} = await service.listen();
  const reads = [];
  connection = createImageReadConnection({request: (body, {signal}) => {
    reads.push(body.operation === 'object' ? body.objectId : 'project');
    return transport(port, f.tokens.get('alice'), {signal, raw: JSON.stringify(body)});
  }});
  const adapter = createRemoteImageClientAdapter({connection});
  const resolver = createThemeResolver({readObject: request => adapter.readObject(request)});
  async function readonly(operation) {
    const before = await snapshot(f.runtime.images);
    try { return await operation(); }
    finally { assert.deepEqual(await snapshot(f.runtime.images), before, 'complete current records and history'); }
  }
  const resolved = await readonly(() => resolver.resolveCatalogDefault({imageId: IMAGE}));
  assert.equal(resolved.tokens.find(token => token.path === 'text.primary').value,
    (await f.runtime.images.getObject(IMAGE, OVERRIDE)).slots.value.value);
  const stock = await f.runtime.images.getObject(IMAGE, STOCK);
  assert.equal(reads.length, 19);
  assert.deepEqual(reads, [CATALOG, DERIVED, OVERRIDE, STOCK, ...stock.indexed.map(ref => ref.objectId)]);
  const project = await readonly(() => adapter.readProject({imageId: IMAGE, projectId: PROJECT}));
  assert.deepEqual(project.descriptor.members.find(member => member.key === 'environment-catalog').target,
    api.objectRef(IMAGE, CATALOG));
  await readonly(() => assert.rejects(adapter.readObject({imageId: IMAGE, objectId: 'object'}), {name: 'AuthorityError'}));
  for (const options of [{authority: {}}, {blockId: 'other'}]) {
    const count = reads.length;
    assert.throws(() => adapter.readObject({imageId: IMAGE, objectId: CATALOG, ...options}), TypeError);
    assert.equal(reads.length, count, 'client cannot choose the authority or executable Block');
  }
  for (const denied of [OVERRIDE, STOCK + '/tokens/text.primary']) {
    grant(denied);
    await readonly(() => assert.rejects(resolver.resolveCatalogDefault({imageId: IMAGE}), {name: 'AuthorityError'}));
  }
  grant();
  for (const [id, change] of [
    [CATALOG, record => { record.slots.format = api.textValue('invalid-catalog'); }],
    [CATALOG, record => { record.slots.defaultTheme = api.textValue('not-a-ref'); }],
    [OVERRIDE, record => { record.slots.value = api.textValue('not-a-color'); }],
  ]) {
    const original = await f.runtime.images.getObject(IMAGE, id);
    const broken = structuredClone(input(original)); change(broken);
    await f.runtime.images.putObject(IMAGE, broken);
    await readonly(() => assert.rejects(resolver.resolveCatalogDefault({imageId: IMAGE}), {name: 'ThemeResolutionError'}));
    await f.runtime.images.putObject(IMAGE, input(original));
  }
  assert.equal((await readonly(() => resolver.resolveCatalogDefault({imageId: IMAGE})))
    .tokens.find(token => token.path === 'text.primary').value, '#223c4f');
});
