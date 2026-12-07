import assert from 'node:assert/strict';
import test from 'node:test';
import {getEventListeners} from 'node:events';
import {api, loadError, fixture, deferred, IMAGE, OTHER_IMAGE, BLOCK} from './support/image-read-service.js';
import {createImageClientAdapter, OBSERVATION_TYPE_DECLARATIONS} from '../src/image-client-adapter.js';

const enabled = {skip: Boolean(loadError), timeout: 15_000};
const OBSERVATION_BLOCK = 'observe-installed-image';
let portable, portableLoadError;
if (!loadError) {
  try {
    // Resolve beside the exact Node entry used by the existing fixture.
    // The Node root has installed the standard crypto provider already.
    const nodeEntry = import.meta.resolve(process.env.LAGRANGE_IMAGES_URL
      ?? '../../lagrange-images/src/runtime.js');
    portable = await import(new URL('./portable-runtime.js', nodeEntry).href);
  } catch (error) { portableLoadError = error; }
}

test('observation binding real Images runtime and public parsers are required in CI', () => {
  if (process.env.LAGRANGE_IMAGES_REQUIRED === '1') {
    assert.ifError(loadError);
    assert.ifError(portableLoadError);
    assert.equal(typeof portable?.createPortableRuntime, 'function', 'pinned portable public entry must link');
    for (const name of ['parseImageObservationBindingArtifact', 'resolveCallableInterface', 'assertObservationInterface']) {
      assert.equal(typeof api[name], 'function', `Public Images ${name} must be available`);
    }
  }
});

async function installed(t, surface = api, createRuntime = surface.createRuntime) {
  const f = await fixture({surface, createRuntime});
  t.after(() => f.runtime.close());
  await surface.installCallableInterfaceV2({images: f.runtime.images, imageId: IMAGE,
    interfaceId: 'observation-interface', functionName: 'observe', parameters: ['string'],
    result: 'obs-result', types: OBSERVATION_TYPE_DECLARATIONS});
  await surface.installImageObservationBinding({images: f.runtime.images, imageId: IMAGE,
    callableInterface: surface.objectRef(IMAGE, 'observation-interface'),
    bindingId: 'observation-binding', blockId: OBSERVATION_BLOCK});
  return f;
}

test('public observation binding anchors and filters with actual per-call authority; state still requires an authorized read', enabled, async (t) => {
  const f = await installed(t);
  const before = await f.runtime.images.history(IMAGE, {afterRevision: 0});
  const capability = await f.adapter.bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK});
  assert.deepEqual(Object.keys(capability).sort(), ['imageId', 'pull']);
  assert.equal(capability.imageId, IMAGE);
  assert.ok(Object.isFrozen(capability));
  assert.deepEqual(await f.runtime.images.history(IMAGE, {afterRevision: 0}), before,
    'binding admission does not install or mutate an application graph');

  const alice = f.contexts.get('alice'), bob = f.contexts.get('bob');
  const aliceAnchor = await capability.pull({afterCursor: '', authority: alice});
  const bobAnchor = await capability.pull({afterCursor: '', authority: bob});
  assert.deepEqual(aliceAnchor.events, []); assert.deepEqual(bobAnchor.events, []);
  const object = await f.runtime.images.getObject(IMAGE, 'object');
  await f.runtime.images.putObject(IMAGE, {id: object.id, shape: object.shape, behavior: object.behavior,
    slots: {...object.slots, title: api.textValue('changed after both anchors')},
    indexed: object.indexed, metadata: object.metadata},
    {expectedVersion: object._version});
  const visible = await capability.pull({afterCursor: aliceAnchor.cursor, authority: alice});
  const hidden = await capability.pull({afterCursor: bobAnchor.cursor, authority: bob});
  assert.deepEqual(visible.events.map(({objectId}) => objectId), ['object']);
  assert.deepEqual(hidden.events, [], 'the same prebound operation does not capture the prior caller context');
  assert.deepEqual(Object.keys(visible.events[0]).sort(), ['cursor', 'kind', 'objectId']);
  assert.equal(typeof visible.cursor, 'string');
  assert.equal(typeof hidden.cursor, 'string');
  assert.equal(JSON.stringify(visible).includes('changed after both anchors'), false);
  assert.equal(JSON.stringify(visible).includes('revision'), false);
  const reread = await f.adapter.readObject({imageId: IMAGE, objectId: visible.events[0].objectId,
    blockId: BLOCK, authority: alice});
  assert.equal(reread.slots.title.value, 'changed after both anchors');
  await assert.rejects(f.adapter.readObject({imageId: IMAGE, objectId: 'object', blockId: BLOCK, authority: bob}),
    {name: 'AuthorityError'});
  await assert.rejects(capability.pull({afterCursor: 1, authority: alice}), /opaque afterCursor string/);
  await assert.rejects(capability.pull({afterCursor: 'tampered opaque token', authority: alice}));
});

test('observation admission uses public artifact/interface checks and refuses foreign or lexical bindings before pulling', enabled, async (t) => {
  const f = await installed(t);
  let invoked = 0, objectReads = 0;
  const realBlock = await f.runtime.images.getBlock(IMAGE, OBSERVATION_BLOCK);
  const realArtifact = await f.runtime.images.getCodeArtifact(IMAGE, realBlock.code.objectId);
  const makeAdapter = ({block = realBlock, artifact = realArtifact, ...helpers} = {}) => createImageClientAdapter({
    ...api, ...f.runtime, ...helpers,
    images: new Proxy(f.runtime.images, {get(target, key) {
      if (key === 'getBlock') return async () => block;
      if (key === 'getCodeArtifact') return async (_image, id) => id === realArtifact.id
        ? artifact : target.getCodeArtifact(_image, id);
      if (key === 'getObject') return () => { objectReads++; throw new Error('Binding admission read application data'); };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    }}),
    invocations: {invokeBlock() { invoked++; throw new Error('Admission must not invoke a Block'); }},
  });
  const capability = await makeAdapter().bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK});
  assert.ok(Object.isFrozen(capability));
  for (const block of [null,
    {...realBlock, id: 'wrong-block'}, {...realBlock, imageId: OTHER_IMAGE},
    {...realBlock, environment: api.objectRef(IMAGE, 'lexical')},
    {...realBlock, code: {...realBlock.code, kind: 'pinned-ref', revision: '1'}},
    {...realBlock, code: {...realBlock.code, imageId: OTHER_IMAGE}},
  ]) {
    await assert.rejects(makeAdapter({block}).bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK}), /local Block/);
  }
  for (const artifact of [null, {...realArtifact, id: 'wrong-artifact'}, {...realArtifact, imageId: OTHER_IMAGE}]) {
    await assert.rejects(makeAdapter({artifact}).bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK}), /target image/);
  }
  await assert.rejects(f.adapter.bindObservation({imageId: IMAGE, blockId: BLOCK}),
    'the actual installed object-read artifact is not an observation artifact');
  await assert.rejects(f.adapter.bindObservation({imageId: OTHER_IMAGE, blockId: OBSERVATION_BLOCK}));

  const wrongInterface = {parameters: ['string'], result: 'string', types: {}};
  await assert.rejects(makeAdapter({resolveCallableInterface: async () => ({descriptor: wrongInterface})})
    .bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK}),
  'the actual public assertObservationInterface rejects another result contract');
  for (const name of ['parseImageObservationBindingArtifact', 'resolveCallableInterface', 'assertObservationInterface']) {
    await assert.rejects(makeAdapter({[name]: undefined}).bindObservation({imageId: IMAGE, blockId: OBSERVATION_BLOCK}),
      /public Images helper/);
  }
  assert.equal(invoked, 0);
  assert.equal(objectReads, 0);
});

test('local leases admit the installed operation and retain distinct issued contexts on every pull', enabled, async t => {
  const f = await installed(t);
  const options = {imageId: IMAGE, blockId: OBSERVATION_BLOCK, intervalMs: 0};
  const alice = f.contexts.get('alice');
  await assert.rejects(f.adapter.openObservation({...options, authority: {principal: 'alice'}}), {name: 'AuthorityError'});
  await assert.rejects(f.adapter.openObservation({...options, authority: alice, blockId: BLOCK}));
  for (const invalid of [{authority: null}, {intervalMs: -1}, {intervalMs: Infinity}, {afterCursor: 'chosen'}]) {
    await assert.rejects(async () => f.adapter.openObservation({...options, authority: alice, ...invalid}), TypeError);
  }
  const leases = await Promise.all(['alice', 'bob'].map(name =>
    f.adapter.openObservation({...options, authority: f.contexts.get(name)})));
  try {
    for (const lease of leases) {
      assert.ok(Object.isFrozen(lease));
      assert.deepEqual(Object.keys(lease).sort(), ['changes', 'cursor', 'done', 'stop']);
      assert.ok(lease.cursor.length > 0);
    }
    const projectId = api.projectObjectId('integration');
    for (const id of ['object', projectId]) {
      const record = await f.runtime.images.getObject(IMAGE, id);
      await f.runtime.images.putObject(IMAGE, {id, shape: record.shape, behavior: record.behavior,
        slots: record.slots, indexed: record.indexed, metadata: record.metadata}, {expectedVersion: record._version});
    }
    const [aliceChange, bobChange] = await Promise.all(leases.map(lease => lease.changes.next()));
    assert.equal(aliceChange.value.objectId, 'object');
    assert.equal(bobChange.value.objectId, projectId, 'the later readable write proves bob scanned past the hidden one');
    assert.deepEqual(Object.keys(bobChange.value).sort(), ['cursor', 'kind', 'objectId', 'type']);
  } finally {
    for (const lease of leases) lease.stop();
    await Promise.all(leases.map(lease => lease.done));
  }
});

// Real binding admission; control the executor result and codec boundary so
// held calls, malformed pages and independent failures are causal inputs.
function scriptedLocal(f) {
  const calls = [], waiting = [];
  const authority = f.contexts.get('alice');
  const adapter = createImageClientAdapter({...api, ...f.runtime,
    invocations: {async invokeBlock(ref, [cursor]) {
      assert.deepEqual(ref, api.objectRef(IMAGE, OBSERVATION_BLOCK));
      return f.runtime.invocations.invokeBlock(ref, [cursor]);
    }},
    executor: {execute(activation, context) {
      assert.equal(context.authority, authority);
      const call = {...deferred(), cursor: activation.arguments[0].value};
      const notify = waiting.shift();
      if (notify) notify(call);
      else calls.push(call);
      return call.promise;
    }},
    unpackCompositeValue: result => result,
  });
  return {open: signal => adapter.openObservation({imageId: IMAGE, authority, blockId: OBSERVATION_BLOCK, intervalMs: 0, signal}),
    nextCall: () => calls.length ? Promise.resolve(calls.shift()) : new Promise(resolve => waiting.push(resolve))};
}

test('local lease rejects malformed anchors and high-water without publishing a prefix or reanchoring', enabled, async t => {
  const local = scriptedLocal(await installed(t));
  const event = {'object-id': 'visible', kind: 'object.put', cursor: 'event:only'};
  for (const malformed of [{events: [], cursor: ''}, {cursor: 'missing-list'}, {events: [event], cursor: 'backlog'}]) {
    const opening = local.open();
    (await local.nextCall()).resolve(malformed);
    await assert.rejects(opening, TypeError);
  }
  for (const malformed of [{events: [event], cursor: ''},
    {events: [event, {...event, cursor: ''}], cursor: 'high-water'}]) {
    const opening = local.open();
    (await local.nextCall()).resolve({events: [], cursor: 'anchor'});
    const lease = await opening;
    const next = assert.rejects(lease.changes.next(), TypeError);
    const done = assert.rejects(lease.done, TypeError);
    (await local.nextCall()).resolve(malformed);
    await Promise.all([next, done]);
  }
});

test('local acquisition cancels a held anchor and distinguishes retirement from independent lower failure', enabled, async t => {
  const local = scriptedLocal(await installed(t));
  const controller = new AbortController();
  const opening = local.open(controller.signal);
  const heldAnchor = await local.nextCall();
  assert.equal(heldAnchor.cursor, '');
  controller.abort();
  await assert.rejects(opening, {name: 'AbortError'});
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const failure = Object.assign(new Error('independent lower abort'), {name: 'AbortError'});
  for (const ownedStop of [true, false]) {
    const opening = local.open();
    (await local.nextCall()).resolve({events: [], cursor: 'anchor'});
    const lease = await opening;
    const resumed = await local.nextCall();
    assert.equal(resumed.cursor, 'anchor');
    resumed.resolve({events: [{'object-id': 'visible', kind: 'object.put', cursor: 'event:one'}], cursor: 'scan:end'});
    assert.equal((await lease.changes.next()).value.cursor, 'event:one');
    const held = await local.nextCall();
    assert.equal(held.cursor, 'scan:end');
    const next = lease.changes.next();
    if (ownedStop) {
      heldAnchor.reject(failure); // An old cancelled opening cannot retire this lease.
      lease.stop();
      await lease.done;
      assert.equal((await next).done, true);
      held.reject(failure);
    } else {
      held.reject(failure);
      await Promise.all([next, lease.done].map(result => assert.rejects(result, error => error === failure)));
    }
  }
});

test('local startup queue overflows explicitly when a held consumer exceeds the shared event bound', enabled, async t => {
  const local = scriptedLocal(await installed(t));
  const opening = local.open();
  (await local.nextCall()).resolve({events: [], cursor: 'anchor'});
  const lease = await opening;
  (await local.nextCall()).resolve({cursor: 'after-burst', events: Array.from({length: 257}, (_, i) =>
    ({'object-id': 'visible', cursor: String(i), kind: 'object.put'}))});
  await assert.rejects(lease.done, {name: 'ObservationOverflowError'});
  await assert.rejects(lease.changes.next(), {name: 'ObservationOverflowError'});
});


// Both entrypoints must actually execute the pinned observation owner. The
// portable root intentionally has no Node pre-listen parser exports.
test('portable public runtime anchors, buffers a visible change and retires the same local lease', {
  skip: Boolean(loadError || portableLoadError), timeout: 15_000,
}, async t => {
  const f = await installed(t, portable, portable.createPortableRuntime);
  const authority = f.contexts.get('alice');
  const lease = await f.adapter.openObservation({imageId: IMAGE, authority,
    blockId: OBSERVATION_BLOCK, intervalMs: 1});
  try {
    assert.ok(lease.cursor);
    const record = await f.runtime.images.getObject(IMAGE, 'object');
    await f.runtime.images.putObject(IMAGE, {id: record.id, shape: record.shape,
      behavior: record.behavior, slots: {...record.slots, title: portable.textValue('after anchor')},
      indexed: record.indexed, metadata: record.metadata}, {expectedVersion: record._version});
    const update = await lease.changes.next();
    assert.equal(update.done, false);
    assert.equal(update.value.objectId, 'object');
    assert.equal(update.value.kind, 'object.put');
    const refreshed = await f.adapter.readObject({imageId: IMAGE, objectId: 'object',
      authority, blockId: BLOCK});
    assert.equal(refreshed.slots.title.value, 'after anchor');
  } finally { lease.stop(); await lease.done; }
});

for (const [label, root, factory] of [
  ['node', api, api?.createRuntime],
  ['portable', portable, portable?.createPortableRuntime],
]) {
  test(label + ' local target selection rejects unrelated execution; Images rejects malformed descriptor/ABI before history', {
    skip: Boolean(loadError || !root || !factory), timeout: 15_000,
  }, async t => {
    const f = await installed(t, root, factory);
    const {images, invocations, executor} = f.runtime;
    let dispatches = 0, scans = 0;
    const history = images.history.bind(images);
    images.history = (...args) => { scans++; return history(...args); };
    const adapter = createImageClientAdapter({...root, ...f.runtime,
      executor: {execute(...args) { dispatches++; return executor.execute(...args); }},
    });
    const options = {imageId: IMAGE, authority: f.contexts.get('alice')};
    await assert.rejects(adapter.openObservation({...options, blockId: BLOCK}), /image-observation-binding\/v1/);
    assert.equal(dispatches, 0, 'wrong representation must not dispatch the unrelated read Block');
    const good = await images.getBlock(IMAGE, OBSERVATION_BLOCK);
    const badPrepared = createImageClientAdapter({...root, ...f.runtime,
      invocations: {async invokeBlock(ref, args) {
        const activation = await invocations.invokeBlock(ref, args);
        return {...activation, code: root.objectRef(IMAGE, 'read-binding')};
      }},
      executor: {execute(...args) { dispatches++; return executor.execute(...args); }},
    });
    await assert.rejects(badPrepared.openObservation({...options, blockId: OBSERVATION_BLOCK}),
      /prepared observation activation/);
    assert.equal(dispatches, 0);
    assert.equal(scans, 0);
    // Installed through the real graph service, not a mock successful return.
    // The actual Images executor, including its pre-scan ABI parser, must fail.
    const wrong = await root.installCallableInterfaceV2({images, imageId: IMAGE,
      interfaceId: 'wrong-observation-interface', functionName: 'wrong', parameters: ['string'],
      result: 'string', types: {}});
    assert.ok(wrong);
    for (const [id, content, interfaceId] of [
      ['bad-observation-descriptor', '{', 'observation-interface'],
      ['bad-observation-abi', '{"abi":"wrong"}', 'observation-interface'],
      ['bad-observation-interface', '{"abi":"image-observation-binding/v1"}', 'wrong-observation-interface'],
    ]) {
      await images.putCodeArtifact(IMAGE, {id, representation: 'image-observation-binding/v1',
        content: root.textValue(content),
        dependencies: [{role: 'interface', artifact: root.objectRef(IMAGE, interfaceId)}]});
      await images.putBlock(IMAGE, {id: id + '-block', code: root.objectRef(IMAGE, id), environment: null});
      const before = dispatches;
      await assert.rejects(adapter.openObservation({...options, blockId: id + '-block'}), TypeError);
      assert.equal(dispatches, before + 1, 'real observation executor owns descriptor/ABI rejection');
      assert.equal(scans, 0, 'invalid installation must fail before history access');
    }
    const actual = await images.getCodeArtifact(IMAGE, good.code.objectId);
    assert.equal(actual.representation, 'image-observation-binding/v1');
  });
}

test('local cancellation fences later admission reads and prepared executor dispatch', enabled, async t => {
  const f = await installed(t);
  const {images, invocations} = f.runtime;
  for (const [paused, expected] of [
    ['block', ['block']], ['artifact', ['block', 'artifact']],
    ['invocation', ['block', 'artifact', 'invocation']],
  ]) {
    const entered = deferred(), release = deferred(), returned = deferred();
    const calls = [];
    async function at(stage, run) {
      calls.push(stage);
      if (stage !== paused) return run();
      entered.resolve();
      await release.promise;
      try { return await run(); } finally { returned.resolve(); }
    }
    const adapter = createImageClientAdapter({...api, ...f.runtime,
      images: new Proxy(images, {get(target, key) {
        if (key === 'getBlock') return (...args) => at('block', () => target.getBlock(...args));
        if (key === 'getCodeArtifact') return (...args) => at('artifact', () => target.getCodeArtifact(...args));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }}),
      invocations: {invokeBlock: (...args) => at('invocation', () => invocations.invokeBlock(...args))},
      executor: {execute() { calls.push('executor'); throw new Error('late executor dispatch'); }},
    });
    const controller = new AbortController();
    const opening = adapter.openObservation({imageId: IMAGE, authority: f.contexts.get('alice'),
      blockId: OBSERVATION_BLOCK, signal: controller.signal});
    await entered.promise;
    controller.abort();
    await assert.rejects(opening, {name: 'AbortError'});
    assert.deepEqual(calls, expected, 'retirement acknowledged before the held operation settles');
    release.resolve();
    await returned.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, expected, 'late completion cannot admit further reads or execution');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});
