import assert from 'node:assert/strict';
import test from 'node:test';
import {api, loadError, fixture, IMAGE, OTHER_IMAGE, BLOCK} from './support/image-read-service.js';
import {createImageClientAdapter, OBSERVATION_TYPE_DECLARATIONS} from '../src/image-client-adapter.js';

const enabled = {skip: Boolean(loadError), timeout: 15_000};
const OBSERVATION_BLOCK = 'observe-installed-image';

test('observation binding real Images runtime and public parsers are required in CI', () => {
  if (process.env.LAGRANGE_IMAGES_REQUIRED === '1') {
    assert.ifError(loadError);
    for (const name of ['parseImageObservationBindingArtifact', 'resolveCallableInterface', 'assertObservationInterface']) {
      assert.equal(typeof api[name], 'function', `Public Images ${name} must be available`);
    }
  }
});

async function installed(t) {
  const f = await fixture();
  t.after(() => f.runtime.close());
  await api.installCallableInterfaceV2({images: f.runtime.images, imageId: IMAGE,
    interfaceId: 'observation-interface', functionName: 'observe', parameters: ['string'],
    result: 'obs-result', types: OBSERVATION_TYPE_DECLARATIONS});
  await api.installImageObservationBinding({images: f.runtime.images, imageId: IMAGE,
    callableInterface: api.objectRef(IMAGE, 'observation-interface'),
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
