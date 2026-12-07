import assert from 'node:assert/strict';
import test from 'node:test';
import {api, loadError, fixture, transport, deferred, IMAGE, OTHER_IMAGE, BLOCK}
  from './support/image-read-service.js';
import {createImageReadService} from '../hosts/image-read-service/server.js';
import {createImageReadConnection, IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL,
  IMAGE_EDIT_PROTOCOL as protocol} from '../src/image-read-connection.js';

import {readFile} from 'node:fs/promises';
import {installDevelopmentEnvironment} from '../examples/native-cluster/demo-environment.js';
import {createRemoteImageClientAdapter} from '../src/image-client-adapter.js';
import {createThemeResolver} from '../src/theme-resolver.js';

const enabled = {skip: Boolean(loadError), timeout: 15_000};
const target = {imageId: IMAGE, objectId: 'object'};
const twin = {imageId: IMAGE, objectId: 'twin'};
const bound = {objectId: target.objectId, blockId: 'edit-caption'};
const request = (operation, args) => ({protocol, operation, ...args});
const edit = (versionToken) => ({...target, slot: 'title', text: 'edited', versionToken});
const errorBody = (error) => ({protocol, ok: false, error});

async function serving(t, overrides = () => ({})) {
  const f = await fixture({observation: true});
  let service;
  t.after(async () => { try { await service?.close(); } finally { await f.runtime.close(); } });
  const {images, authority} = f.runtime;
  await images.putObject(IMAGE, {id: twin.objectId, shape: api.objectRef(IMAGE, 'shape'),
    slots: {title: api.textValue('twin'), ref: api.objectRef(IMAGE, target.objectId)}, indexed: []});
  await api.installCallableInterfaceV2({images, imageId: IMAGE, interfaceId: 'change', functionName: 'edit-text',
    parameters: ['string', 'string', 'patch'], result: 'string',
    types: {patch: {kind: 'record', fields: [{name: 'new-caption', type: 'string'}]}}});
  await api.installImageMutationBinding({images, imageId: IMAGE, callableInterface: api.objectRef(IMAGE, 'change'),
    fields: [{name: 'new-caption', slot: 'title'}], bindingId: 'edit-binding', blockId: bound.blockId});
  for (const principal of ['alice', 'bob']) {
    f.contexts.set(principal, authority.issue({principal, grants: [target, twin].flatMap(({imageId, objectId}) =>
      ['object/read', 'object/write'].map((operation) => ({operation, resource: api.objectResource(imageId, objectId)})))}));
  }
  service = await createImageReadService({...f.config, textSlotEdit: bound, ...overrides(f)});
  const {port} = await service.listen();
  const send = (body, identity = 'alice', signal) => transport(port, f.tokens.get(identity),
    {signal, raw: JSON.stringify(body)});
  const call = async (body, identity) => {
    const reply = await send(body, identity);
    return {status: reply.status, body: JSON.parse(reply.body)};
  };
  const connect = (identity) => {
    const c = createImageReadConnection({imageId: IMAGE, authenticatedSession: true, textSlotEditing: true,
      request: (body, {signal}) => send(body, identity, signal)});
    t.after(() => c.close());
    return c;
  };
  const history = () => images.history(IMAGE, {afterRevision: 0});
  return {...f, service, history, call, connect};
}

test('v3 edit service proof requires public Images in CI', () => {
  if (process.env.LAGRANGE_IMAGES_REQUIRED === '1') assert.ifError(loadError);
});

test('one v3 edit uses real Images CAS and authority; distinct reader observes it and the stale writer cannot overwrite', enabled, async (t) => {
  const invoked = [];
  const f = await serving(t, (f) => ({adapter: {...f.adapter, async bindTextSlotMutation(args) {
    assert.deepEqual(args, {imageId: IMAGE, blockId: bound.blockId});
    const mutation = await f.adapter.bindTextSlotMutation(args);
    return {...mutation, mutate(args) { invoked.push(args); return mutation.mutate(args); }};
  }}}));
  const alice = f.connect('alice'), bob = f.connect('bob');
  assert.deepEqual(await alice.openSession(), {principal: 'alice'});
  await bob.openSession();
  const shown = await alice.readObject(target);
  assert.deepEqual(Object.keys(shown).sort(), ['editableSlot', 'record']);
  assert.equal(shown.editableSlot, 'title');
  assert.deepEqual(await bob.readObject(target), shown);
  for (const legacy of [IMAGE_READ_PROTOCOL, IMAGE_SESSION_PROTOCOL]) {
    const reply = await f.call({protocol: legacy, operation: 'object', ...target});
    assert.deepEqual(reply.body.result, shown.record, 'legacy result has no edit metadata');
    assert.equal((await f.call({protocol: legacy, operation: 'edit-text-slot',
      ...edit(shown.record.versionToken), expectedPrincipal: 'alice'})).status, 400);
  }
  assert.equal(await alice.editTextSlot(edit(shown.record.versionToken)), null);
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].versionToken, shown.record.versionToken);
  assert.equal(invoked[0].authority, f.contexts.get('alice'));
  const current = await bob.readObject(target);
  assert.equal(current.record.slots.title.value, 'edited');
  assert.notEqual(current.record.versionToken, shown.record.versionToken);
  const committed = await f.history();
  await assert.rejects(bob.editTextSlot({...edit(shown.record.versionToken), text: 'stale overwrite'}),
    {name: 'ObjectMutationConflictError', code: 'IMAGE_READ_CONFLICT', message: 'The displayed object has changed.'});
  assert.equal(invoked.length, 1, 'a version mismatch cannot reach a write');
  assert.deepEqual(await bob.readObject(target), current);
  assert.deepEqual(await f.history(), committed);
});

test('the configured object stays readable when its mapped field is absent or points to another object', enabled, async (t) => {
  const f = await serving(t);
  const c = f.connect('alice');
  await c.openSession();
  const images = f.runtime.images;
  await images.putShape(IMAGE, {id: 'without-title', slots: []});
  await images.putObject(IMAGE, {id: target.objectId, shape: api.objectRef(IMAGE, 'without-title'), slots: {}});
  const absent = await c.readObject(target);
  assert.equal(absent.editableSlot, null);
  assert.equal(Object.hasOwn(absent.record.slots, 'title'), false);
  const ref = api.objectRef(IMAGE, twin.objectId);
  await images.putObject(IMAGE, {id: target.objectId, shape: api.objectRef(IMAGE, 'shape'),
    slots: {title: ref, ref}, indexed: []});
  const reference = await c.readObject(target);
  assert.equal(reference.editableSlot, null);
  assert.deepEqual(reference.record.slots.title, ref);
  for (const value of [ref, api.integerValue(12)]) {
    await images.putObject(IMAGE, {id: target.objectId, shape: api.objectRef(IMAGE, 'shape'),
      slots: {title: value, ref}, indexed: []});
    const shown = await c.readObject(target);
    assert.equal(shown.editableSlot, null);
    const before = await f.history();
    await assert.rejects(c.editTextSlot(edit(shown.record.versionToken)), {code: 'IMAGE_READ_DENIED'});
    assert.deepEqual(await f.history(), before);
  }
  assert.equal(c.signal.aborted, false);
});

test('closed requests, small authority surface, readable same-slot twin and principal change prevent edits', enabled, async (t) => {
  let invocations = 0;
  const f = await serving(t, (f) => ({adapter: {...f.adapter, async bindTextSlotMutation(args) {
    const admitted = await f.adapter.bindTextSlotMutation(args);
    return {...admitted, mutate(args) { invocations += 1; return admitted.mutate(args); }};
  }}}));
  const alice = f.connect('alice');
  const before = await f.history();
  await alice.openSession();
  const targetRead = await alice.readObject(target), twinRead = await alice.readObject(twin);
  assert.equal(twinRead.editableSlot, null);
  assert.equal(twinRead.record.slots.title.value, 'twin');
  const opening = request('session', {imageId: IMAGE});
  assert.deepEqual(await f.call(opening, 'denied'), {status: 200,
    body: {protocol, ok: true, principal: 'denied', result: null}});
  for (const objectId of [target.objectId, twin.objectId, 'absent']) {
    assert.deepEqual(await f.call(request('object', {...target, objectId}), 'denied'),
      {status: 403, body: errorBody('DENIED')});
  }
  const input = request('edit-text-slot', {...edit(targetRead.record.versionToken), expectedPrincipal: 'alice'});
  for (const extra of [{imageId: OTHER_IMAGE}, {blockId: bound.blockId}, {authority: {}}, {grants: []},
    {principal: 'alice'}, {expectedPrincipal: ''}, {versionToken: null}, {versionToken: ''}, {text: 1}]) {
    assert.deepEqual(await f.call({...input, ...extra}), {status: 400, body: errorBody('BAD_REQUEST')});
  }
  for (const substitutions of [{...twin, versionToken: twinRead.record.versionToken}, {slot: 'ref'}]) {
    assert.deepEqual(await f.call({...input, ...substitutions}), {status: 403, body: errorBody('DENIED')});
  }
  const aliceAuthority = f.contexts.get('alice');
  f.contexts.set('alice', f.contexts.get('bob')); // A different, independently writable identity.
  await assert.rejects(alice.editTextSlot(edit(targetRead.record.versionToken)), {code: 'IMAGE_READ_AUTHENTICATION'});
  assert.equal(alice.signal.aborted, true);
  assert.equal(invocations, 0, 'target, field and principal refusals precede the Images mutation');
  f.contexts.set('alice', f.issue('alice', [target.objectId, 'absent']));
  const readOnly = f.connect('alice');
  await readOnly.openSession();
  const readable = await readOnly.readObject(target);
  assert.equal(readable.editableSlot, 'title', 'advertised field applicability is independent of permission');
  assert.deepEqual(await f.call(request('object', {...target, objectId: 'absent'})),
    {status: 404, body: errorBody('NOT_FOUND')});
  await assert.rejects(readOnly.editTextSlot(edit(readable.record.versionToken)), {code: 'IMAGE_READ_DENIED'});
  f.contexts.set('alice', aliceAuthority);
  assert.deepEqual(await f.call({...input, versionToken: twinRead.record.versionToken}),
    {status: 502, body: errorBody('FAILED')}, 'a token for another object is not a stale token for this object');
  f.runtime.authority.revoke(aliceAuthority);
  assert.deepEqual(await f.call(input), {status: 403, body: errorBody('DENIED')});
  assert.deepEqual(await f.history(), before);
});

test('only an admitted mutation conflict crosses as a conflict; provider failures have fixed envelopes', enabled, async (t) => {
  let failPrincipal = false, invocations = 0;
  const f = await serving(t, (f) => ({
    principalForAuthority(authority) {
      if (failPrincipal) throw Object.assign(new Error('private principal failure'), {name: 'ObjectMutationConflictError'});
      return f.runtime.authority.principalOf(authority);
    },
    adapter: {...f.adapter, async bindTextSlotMutation(args) {
      const admitted = await f.adapter.bindTextSlotMutation(args);
      return {...admitted, mutate() { invocations++; throw new Error('private executor failure'); }};
    }},
  }));
  const client = f.connect('alice');
  await client.openSession();
  const {record} = await client.readObject(target);
  const input = request('edit-text-slot', {...edit(record.versionToken), expectedPrincipal: 'alice'});
  const before = await f.history();
  for (failPrincipal of [true, false]) {
    assert.deepEqual(await f.call(input), {status: 502, body: errorBody('FAILED')});
    assert.equal(invocations, failPrincipal ? 0 : 1);
  }
  assert.deepEqual(await f.history(), before);
});

test('a write held past its deadline can commit once; service admission is retained until actual settlement', enabled, async (t) => {
  const held = deferred(), entered = deferred(), completed = deferred();
  let attempts = 0;
  const f = await serving(t, (f) => ({maxPending: 1, operationTimeoutMs: 200,
    adapter: {...f.adapter, async bindTextSlotMutation(args) {
      const admitted = await f.adapter.bindTextSlotMutation(args);
      return {...admitted, async mutate(args) {
        attempts += 1;
        entered.resolve();
        await held.promise;
        try { return await admitted.mutate(args); } finally { completed.resolve(); }
      }};
    }},
  }));
  const client = f.connect('alice');
  await client.openSession();
  const shown = await client.readObject(target);
  const before = await f.history();
  const refusal = assert.rejects(client.editTextSlot(edit(shown.record.versionToken)), {code: 'IMAGE_READ_TIMEOUT'});
  try {
    await entered.promise;
    await refusal;
    assert.equal(f.service.pendingOperations, 1);
    await assert.rejects(client.readObject(target), {code: 'IMAGE_READ_BUSY'});
    assert.deepEqual(await f.history(), before);
  } finally { held.resolve(); }
  await completed.promise;
  await new Promise(setImmediate);
  assert.equal(f.service.pendingOperations, 0);
  assert.equal((await client.readObject(target)).record.slots.title.value, 'edited');
  assert.equal(attempts, 1);
});

test('a v3 service needs the authenticated pair and an admitted text binding before listening', enabled, async (t) => {
  const f = await fixture({observation: true});
  t.after(() => f.runtime.close());
  for (const overrides of [
    {observationBlockId: undefined, principalForAuthority: undefined},
    {textSlotEdit: {objectId: '', blockId: BLOCK}},
    {textSlotEdit: {...bound, slot: 'arbitrary'}},
    {textSlotEdit: {objectId: 'object', blockId: BLOCK}},
    {textSlotEdit: {objectId: 'object', blockId: 'missing'}},
  ]) await assert.rejects(createImageReadService({...f.config, textSlotEdit: bound, ...overrides}));
  const service = await createImageReadService(f.config);
  t.after(() => service.close());
  const {port} = await service.listen();
  const reply = await transport(port, f.tokens.get('alice'), {raw: JSON.stringify(request('session', {imageId: IMAGE}))});
  assert.equal(reply.status, 400, 'v3 must be explicitly configured');
});

test('the v3 navigation metadata leaves the real authorized Theme projection intact', enabled, async t => {
  const f = await serving(t);
  const runtimeUrl = process.env.LAGRANGE_IMAGES_URL ?? new URL('../../lagrange-images/src/runtime.js', import.meta.url).href;
  const root = new URL('../', runtimeUrl);
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const graph = await import(new URL(manifest.exports['./graph'], root).href);
  const environment = await installDevelopmentEnvironment({api, graph, images: f.runtime.images, imageId: IMAGE, nonce: 'real-v3'});
  f.contexts.set('alice', f.issue('alice', [...environment.objectIds, target.objectId, twin.objectId]));
  const connection = f.connect('alice');
  await connection.openSession();
  const adapter = createRemoteImageClientAdapter({connection});
  const resolver = createThemeResolver({readObject: adapter.readObject});
  const first = await resolver.resolveCatalogDefault({imageId: IMAGE});
  const color = first.tokens.find(token => token.path === 'text.primary');
  assert.match(color.value, /^#[0-9a-f]{6}$/);
  const [yes, no] = await Promise.all([target, twin].map(ref => adapter.readObjectForNavigation(ref)));
  assert.deepEqual(yes.writableSlots, ['title']);
  assert.deepEqual(no.writableSlots, []);
  f.contexts.set('alice', f.issue('alice', [target.objectId]));
  await assert.rejects(resolver.resolveCatalogDefault({imageId: IMAGE}));
  assert.deepEqual((await adapter.readObjectForNavigation(target)).writableSlots, ['title']);
});
