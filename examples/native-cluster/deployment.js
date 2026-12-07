// Trusted DEVELOPMENT composition, launched separately from the desktop.
// This installs a new isolated graph; it is not production identity policy.
import assert from 'node:assert/strict';
import {readFile, open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {createImageClientAdapter, OBSERVATION_TYPE_DECLARATIONS} from '../../src/image-client-adapter.js';
import {installDevelopmentEnvironment} from './demo-environment.js';
import {admitRuntimeSelection, PUBLISHED_PACKAGE, validateRuntimeSelection} from './runtime-selection.js';

export const IMAGE = 'native-cluster-demo';
export const PROJECT = 'integration';
export const BLOCK = 'read-object';
export const OBSERVATION_BLOCK = 'observe-image';
// Legacy published acceptance keeps its original identity pair.
export const IMAGES_REVISION = PUBLISHED_PACKAGE.imagesRevision;
export const LAGRANGE_REVISION = PUBLISHED_PACKAGE.revision;

async function credential(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) {
      throw new TypeError('A bounded private credential file is required');
    }
    const buffer = Buffer.alloc(4097);
    const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
    const token = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (bytesRead > 4096 || !/^[a-f0-9]{64}$/.test(token)) throw new TypeError('Invalid development credential');
    return Buffer.from('Bearer ' + token);
  } finally { await file.close(); }
}

// A native OrderedCollection can store its items in a separate backing object.
// Grant only an intermediate record that actually connects this collection to
// its parser-returned first member, using edges visible on the object read lane.
async function collectionBridgeIds({images, api, objects}) {
  const links = async ref => {
    const record = await images.getObject(IMAGE, ref.objectId);
    return [...Object.values(record?.slots ?? {}), ...(record?.indexed ?? [])]
      .flatMap(value => api.referencesOfValue(value))
      .filter(edge => edge.kind === 'ref' && edge.imageId === IMAGE);
  };
  const ids = [];
  for (const [collection, first] of [
    [objects.documentElements, objects.root], [objects.elements, objects.child], [objects.contents, objects.text],
  ]) {
    const edges = await links(collection);
    if (edges.some(ref => ref.objectId === first.objectId)) continue;
    let backing = null;
    for (const edge of edges) {
      if ((await links(edge)).some(ref => ref.objectId === first.objectId)) {
        backing = edge;
        break;
      }
    }
    assert.ok(backing, 'the parsed collection must disclose its first item directly or through its backing record');
    ids.push(backing.objectId);
  }
  return ids;
}

export async function createDevelopmentDeployment(config, {stage, lagrangeRuntime = null,
  cleanupFailure = () => {}, installLiveAcceptance, signal} = {}) {
  signal?.throwIfAborted();
  const selection = config.selection === undefined
    ? await admitRuntimeSelection({}) : validateRuntimeSelection(config.selection);
  const editable = config.application === 'yaxo';
  if ((config.application !== undefined && !editable) || (editable && selection.kind !== 'source-development')) {
    throw new TypeError('The YAXO application requires the qualified source runtime');
  }
  // A local demo worker may transfer its already-started seed into the public
  // Images backend. That backend owns closure; the worker retains a raw-handle
  // safety net for failures before a deployment can be returned.
  const start = api => {
    const ports = [config.restPort, config.adminPort, config.transportPort];
    assert(ports.every((port) => Number.isSafeInteger(port) && port > 0 && port <= 65535));
    assert.equal(new Set(ports).size, 3);
    return api.createRuntime({backend: lagrangeRuntime
      ? {instance: new api.LagrangeBackend({runtime: lagrangeRuntime})}
      : {
      mode: 'lagrange', lagrangeSpecifier: selection.specifier,
      configuration: {
        logging: {level: 'error', prettyPrint: false},
        node: {id: '550e8400-e29b-41d4-a716-446655440036', restApiPort: config.restPort, wsPort: config.transportPort},
        admin: {websocketPort: config.adminPort},
        messageGroup: {replicaCount: 3}, partition: {defaultReplicaCount: 3},
        storage: {dataDir: config.dataDir}, worker: {maxThreads: 2, minThreads: 2},
      },
    }});
  };
  return openDevelopmentImage(config, {start, stage, cleanupFailure, installLiveAcceptance, signal,
    provenance: {lagrangeVersion: selection.version, lagrangeRevision: selection.revision,
      expectedImagesRevision: selection.imagesRevision, runtimeSelection: selection}});
}

// C3's explicit runtime factory keeps SQLite and source-cohort identity distinct.
export async function openDevelopmentImage(config, {start, stage: report = () => {}, cleanupFailure = () => {}, installLiveAcceptance, provenance, signal}) {
  const stage = name => { signal?.throwIfAborted(); report(name); };
  signal?.throwIfAborted();
  const expected = await credential(config.credentialFile);
  const editable = config.application === 'yaxo';
  if (editable && installLiveAcceptance) throw new TypeError('Choose one acceptance application');
  const editorCredential = editable ? await credential(config.editorCredentialFile) : null;
  if (editorCredential && timingSafeEqual(editorCredential, expected)) {
    throw new TypeError('The editor requires a distinct credential');
  }
  const api = await import(config.imagesRuntime);
  const imagesRoot = new URL('../', config.imagesRuntime);
  const manifest = JSON.parse(await readFile(new URL('package.json', imagesRoot), 'utf8'));
  assert.equal(typeof manifest.exports?.['./graph'], 'string', 'Public Images graph entry is required');
  const graph = await import(new URL(manifest.exports['./graph'], imagesRoot).href);
  stage('runtime-start');
  const runtime = await start(api);
  try {
    assert.equal(runtime.backend.kind, 'lagrange');
    assert.equal(runtime.backend.durable, true);
    const installApplication = editable
      ? (await import('./yaxo-application.js')).admitYaxoApplication({runtime}) : null;
    stage('image-create');
    await runtime.images.createImage({id: IMAGE});
    stage('graph-install');
    await runtime.images.putShape(IMAGE, {id: 'shape', slots: [
      {id: 'title', name: 'Title'}, {id: 'target', name: 'Target'},
    ]});
    for (const [id, title, target] of [
      ['root', 'Cluster root ' + config.nonce, api.objectRef(IMAGE, 'target')],
      ['target', 'Cluster target ' + config.nonce, api.objectRef(IMAGE, 'denied')],
      ['denied', 'Restricted ' + config.nonce, api.objectRef(IMAGE, 'root')],
    ]) {
      await runtime.images.putObject(IMAGE, {id, shape: api.objectRef(IMAGE, 'shape'),
        slots: {title: api.textValue(title), target}});
    }
    const environment = await installDevelopmentEnvironment({api, graph, images: runtime.images,
      imageId: IMAGE, nonce: config.nonce});
    await api.createProject({images: runtime.images, imageId: IMAGE, projectId: PROJECT,
      name: 'Native cluster integration ' + config.nonce});
    for (const key of ['root', 'denied']) await api.addProjectMember({images: runtime.images,
      imageId: IMAGE, projectId: PROJECT, key, role: 'application', target: api.objectRef(IMAGE, key)});
    await api.addProjectMember({images: runtime.images, imageId: IMAGE, projectId: PROJECT,
      key: 'environment-catalog', role: 'environment',
      target: api.objectRef(environment.catalogRef.imageId, environment.catalogRef.objectId)});
    let application = null;
    if (installApplication) {
      application = await installApplication({api, imageId: IMAGE, editing: true, signal,
        stage(name, run) { stage(name); return run(); }});
      signal?.throwIfAborted();
      await api.addProjectMember({images: runtime.images, imageId: IMAGE, projectId: PROJECT,
        key: 'application/root', role: 'application-root', target: application.objects.document});
      signal?.throwIfAborted();
      await api.addProjectMember({images: runtime.images, imageId: IMAGE, projectId: PROJECT,
        key: 'application/text', role: 'application-text', target: application.objects.text});
    }
    stage('binding-install');
    const types = {
      'slot-value': {kind: 'record', fields: [{name: 'value', type: 'string'}]},
      'slot-entry': {kind: 'record', fields: [{name: 'name', type: 'string'}, {name: 'value', type: 'slot-value'}]},
      'object-record': {kind: 'record', fields: [
        {name: 'slots', type: {kind: 'list', element: 'slot-entry'}},
        {name: 'indexed', type: {kind: 'list', element: 'slot-value'}},
      ]},
      'object-read-result': {kind: 'record', fields: [
        {name: 'version-token', type: 'string'}, {name: 'value', type: 'object-record'},
      ]},
    };
    await api.installCallableInterfaceV2({images: runtime.images, imageId: IMAGE, interfaceId: 'read-interface',
      functionName: 'read', parameters: ['string'], result: 'object-read-result', types});
    await api.installImageObjectReadBinding({images: runtime.images, imageId: IMAGE,
      callableInterface: api.objectRef(IMAGE, 'read-interface'), bindingId: 'read-binding', blockId: BLOCK});
    await api.installCallableInterfaceV2({images: runtime.images, imageId: IMAGE, interfaceId: 'observe-interface',
      functionName: 'observe', parameters: ['string'], result: 'obs-result', types: OBSERVATION_TYPE_DECLARATIONS});
    await api.installImageObservationBinding({images: runtime.images, imageId: IMAGE,
      callableInterface: api.objectRef(IMAGE, 'observe-interface'), bindingId: 'observe-binding', blockId: OBSERVATION_BLOCK});
    const readableIds = [api.projectObjectId(PROJECT), 'root', 'target', ...environment.objectIds];
    if (application) {
      for (const ref of Object.values(application.objects)) {
        assert.equal(ref.kind, 'ref');
        assert.equal(ref.imageId, IMAGE);
        readableIds.push(ref.objectId);
      }
      readableIds.push(...await collectionBridgeIds({api, images: runtime.images, objects: application.objects}));
    }
    const readGrants = ids => [...new Set(ids)].map(id => ({
      operation: 'object/read', resource: api.objectResource(IMAGE, id),
    }));
    const issueReader = ids => runtime.authority.issue({principal: 'development-operator', grants: readGrants(ids)});
    const contexts = new Map([['development-operator', issueReader(readableIds)]]);
    if (application) {
      contexts.set('development-editor', runtime.authority.issue({principal: 'development-editor',
        grants: [...readGrants(readableIds), {operation: 'object/write',
          resource: api.objectResource(IMAGE, application.objects.text.objectId)}]}));
    }
    const adapter = createImageClientAdapter({...api, ...runtime});
    const live = await installLiveAcceptance?.({api, runtime, adapter, nonce: config.nonce,
      restrictReader(excludedId) {
        if (excludedId !== null) assert(readableIds.includes(excludedId));
        contexts.set('development-operator', issueReader(readableIds.filter(id => id !== excludedId)));
      }});
    async function applicationSnapshot() {
      const records = {};
      for (const [name, ref] of Object.entries(application.objects)) {
        records[name] = await runtime.images.getObject(IMAGE, ref.objectId);
      }
      const activation = await runtime.invocations.sendMessage({languageId: 'symmetric-smalltalk',
        receiver: application.objects.text, message: api.textValue('string'), arguments: []}, {dispatchImage: IMAGE});
      const value = await runtime.executor.execute(activation);
      return {application: 'YAXO', records, value, frontier: await runtime.images.frontier(IMAGE),
        descriptor: await api.readProjectDescriptor({images: runtime.images, imageId: IMAGE, projectId: PROJECT})};
    }

    const snapshot = application ? applicationSnapshot : async () => ({
      descriptor: await api.readProjectDescriptor({images: runtime.images, imageId: IMAGE, projectId: PROJECT}),
      project: await runtime.images.getObject(IMAGE, api.projectObjectId(PROJECT)),
      root: await runtime.images.getObject(IMAGE, 'root'),
      target: await runtime.images.getObject(IMAGE, 'target'),
      records: (await runtime.images.listRecords(IMAGE)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      history: await runtime.images.history(IMAGE, {afterRevision: 0}),
    });
    if (application) stage('deployment ready');
    return {
      service: {adapter: live?.viewerAdapter ?? adapter, imageId: IMAGE, objectReadBlockId: BLOCK, observationBlockId: OBSERVATION_BLOCK,
        ...(application ? {textSlotEdit: {objectId: application.objects.text.objectId,
          blockId: application.mutationBlock.objectId}} : {}),
        authenticateRequest(request) {
          const supplied = Buffer.from(request.headers.authorization ?? '');
          if (supplied.length !== expected.length) return null;
          if (timingSafeEqual(supplied, expected)) return 'development-operator';
          return editorCredential && timingSafeEqual(supplied, editorCredential) ? 'development-editor' : null;
        },
        authorityForIdentity: identity => contexts.get(identity) ?? null,
        principalForAuthority: (context) => runtime.authority.principalOf(context),
      },
      provenance: {backend: runtime.backend.kind, durable: runtime.backend.durable, ...provenance},
      ...(live ? {liveAcceptance: live.control} : {}),
      snapshot,
      // Trusted in-process test seam only; never exposed over HTTP.
      revoke: () => runtime.authority.revoke(contexts.get('development-operator')),
      close: () => runtime.close(),
    };
  } catch (error) {
    try { await runtime.close(); } catch (cleanupError) {
      // The worker may retain secondary cleanup evidence; never replace the
      // original semantic failure or alter the default deployment contract.
      try { cleanupFailure(cleanupError); } catch { /* Recorder is sideband. */ }
    }
    throw error;
  }
}

export async function createDeployment() {
  if (!process.env.OE_CLUSTER_CONFIG) throw new TypeError('OE_CLUSTER_CONFIG is required');
  return createDevelopmentDeployment(JSON.parse(await readFile(process.env.OE_CLUSTER_CONFIG, 'utf8')));
}
