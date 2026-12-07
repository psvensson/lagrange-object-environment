import assert from 'node:assert/strict';
import test from 'node:test';
import {createCommandRegistry} from '../src/command-registry.js';
import {createCommandRouter} from '../src/command-router.js';
import {createCompositor} from '../src/compositor.js';
import {createEnvironmentShell} from '../src/environment-shell.js';
import {createFakeRendererAdapter} from '../src/fake-renderer-adapter.js';
import {createImageReadConnection, IMAGE_EDIT_PROTOCOL} from '../src/image-read-connection.js';
import {createRemoteImageClientAdapter} from '../src/image-client-adapter.js';
import {createObjectNavigator} from '../src/object-navigator.js';
import {createObjectInspectorProvider, createTextSlotMutationCommand,
  createUnauthorizedRefProvider, createUnavailableRefProvider} from '../src/object-presentation-providers.js';
import {createPresentationRegistry} from '../src/presentation-registry.js';
import {createSelectionModel} from '../src/selection-model.js';

const imageId = 'application';
const ref = objectId => ({kind: 'ref', imageId, objectId});
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return {promise, resolve};
}

async function setup(t, authorityProvider = () => null) {
  let text = 'Tove', version = 'initial', editFailure = null;
  const calls = [];
  const connection = createImageReadConnection({imageId, authenticatedSession: true, textSlotEditing: true,
    async request(request) {
      calls.push(request);
      const envelope = {protocol: IMAGE_EDIT_PROTOCOL};
      let result = null;
      let error = null;
      if (request.operation === 'object') {
        if (request.objectId === 'private') error = 'DENIED';
        else result = {record: {slots: {caption: {kind: 'text', value: request.objectId === 'target' ? text : 'Twin'}},
          indexed: [], versionToken: request.objectId === 'target' ? version : 'twin-version'},
        editableSlot: request.objectId === 'target' ? 'caption' : null};
      } else if (request.operation === 'edit-text-slot') {
        error = editFailure ?? (request.versionToken !== version ? 'CONFLICT' : null);
        if (!error) { text = request.text; version += '-edited'; }
      }
      if (error) return {status: {DENIED: 403, CONFLICT: 409, TIMEOUT: 504}[error],
        body: JSON.stringify({...envelope, ok: false, error})};
      return {status: 200, body: JSON.stringify({...envelope, ok: true, principal: 'alice', result})};
    }});
  await connection.openSession();
  t.after(() => connection.close());
  const adapter = createRemoteImageClientAdapter({connection});
  const presentations = createPresentationRegistry(), commands = createCommandRegistry();
  for (const provider of [createObjectInspectorProvider(), createUnauthorizedRefProvider(), createUnavailableRefProvider()]) {
    presentations.register(provider);
  }
  commands.register(createTextSlotMutationCommand({id: 'edit', title: 'Edit', mutation: adapter.textSlotMutation}));
  const navigator = createObjectNavigator({adapter, presentationRegistry: presentations, commandRegistry: commands,
    referencesOfValue: value => value.kind === 'ref' ? [value] : []});
  const compositor = createCompositor({rendererAdapter: createFakeRendererAdapter()});
  t.after(() => compositor.destroy());
  const shell = createEnvironmentShell({navigator, selectionModel: createSelectionModel(), compositor,
    writableSlots: adapter.writableSlots});
  const router = createCommandRouter({compositor, commandRegistry: commands, dispatch: adapter.dispatch, authorityProvider});
  await shell.openWorkspace(ref('target'));
  const peek = () => compositor.liveView(shell.inspectorViewId).presentationDescriptor;
  const edit = (value, extra = {}) => shell.handleEditField({key: 0, text: value, commandId: 'edit',
    surfaceHandle: compositor.surfaceHandleForView(shell.inspectorViewId), commandRouter: router, ...extra});
  return {calls, shell, adapter, peek, edit, writes: () => calls.filter(({operation}) => operation === 'edit-text-slot'),
    change(value) { text = value; version += '-external'; }, fail(value) { editFailure = value; }};
}

test('the v3 record remains exact for Theme and only the inspected target offers its displayed text slot', async t => {
  const h = await setup(t);
  assert.deepEqual(h.peek().parameters.writable, ['caption']);
  const plain = await h.adapter.readObject({imageId, objectId: 'target'});
  assert.deepEqual(Object.keys(plain).sort(), ['indexed', 'slots', 'versionToken']);
  const [a, b] = await Promise.all(['target', 'twin'].map(objectId =>
    h.adapter.readObjectForNavigation({imageId, objectId})));
  assert.deepEqual(a.writableSlots, ['caption']);
  assert.deepEqual(b.writableSlots, []);
  await h.shell.selectObject(ref('twin'));
  assert.deepEqual(h.peek().parameters.writable, []);
  assert.equal(await h.edit('forged twin edit'), null);
  await h.shell.selectObject(ref('private'));
  assert.equal(h.peek().kind, 'unauthorized-reference');
  assert.deepEqual(h.peek().parameters.writable, []);
  await h.shell.goBack();
  assert.deepEqual(h.peek().parameters.writable, []);
  await h.shell.goBack();
  assert.deepEqual(h.peek().parameters.writable, ['caption']);
  assert.deepEqual(h.writes(), []);
});

test('a routed edit keeps its subject and token across navigation and its acknowledgement is distinct from a no-op', async t => {
  const held = deferred(), entered = deferred();
  const h = await setup(t, () => { entered.resolve(); return held.promise; });
  await h.shell.selectObject(ref('target'));
  const editing = h.edit('Ada', {onEdited: () => h.shell.inspectSelected()});
  await entered.promise;
  await h.shell.selectObject(ref('twin'));
  held.resolve(null);
  assert.deepEqual(await editing, {objectId: 'target'});
  assert.deepEqual(h.writes().map(r => [r.objectId, r.slot, r.versionToken, r.text]),
    [['target', 'caption', 'initial', 'Ada']]);
  assert.equal(h.peek().subject.objectId, 'twin');
  assert.equal(h.peek().parameters.fields.caption.value, 'Twin');
  assert.equal(await h.edit('not routed'), null);
  await h.shell.goBack();
  assert.equal(h.peek().parameters.fields.caption.value, 'Ada');
  for (const options of [{authority: {}}, {versionToken: null}, {subject: {...ref('target'), imageId: 'elsewhere'}}]) {
    await assert.rejects(h.adapter.textSlotMutation.mutate({subject: ref('target'), field: {slot: 'caption'},
      versionToken: 'displayed', text: 'again', ...options}));
  }
  assert.equal(h.writes().length, 1);
});

test('conflict, denial and uncertain outcome each produce one command failure and no implicit resend', async t => {
  const h = await setup(t);
  await h.shell.selectObject(ref('target'));
  h.change('earlier winner');
  const outcomes = [];
  const recover = {onEditError: async (error, {reread}) => {
    outcomes.push([error.name, error.cause.code]);
    if (error.name === 'CommandConflictError') await reread();
  }};
  await h.edit('stale', recover);
  assert.equal(h.peek().parameters.fields.caption.value, 'earlier winner');
  for (const failure of ['DENIED', 'TIMEOUT']) { h.fail(failure); await h.edit('retry by hand', recover); }
  assert.deepEqual(outcomes, [['CommandConflictError', 'IMAGE_READ_CONFLICT'],
    ['CommandAuthorizationError', 'IMAGE_READ_DENIED'], ['CommandExecutionError', 'IMAGE_READ_TIMEOUT']]);
  assert.equal(h.writes().length, 3);
});
