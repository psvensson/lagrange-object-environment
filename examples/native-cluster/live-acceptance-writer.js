// Private acceptance capability. The viewer keeps its ordinary read credential.
// Each phase can execute once and takes no subject, token, value or authority.
import assert from 'node:assert/strict';
import {BLOCK, IMAGE, PROJECT} from './deployment.js';

export const LIVE_COLORS = Object.freeze({changed: '#84352a', recovered: '#29704c'});

export async function installLiveAcceptance({api, runtime, adapter, nonce, restrictReader}, expectedAnchors = 1) {
  const {images} = runtime;
  const catalog = await images.getObject(IMAGE, 'environment/catalog');
  const derived = await images.getObject(IMAGE, catalog.slots.defaultTheme.objectId);
  const base = await images.getObject(IMAGE, derived.slots.baseTheme.objectId);
  const token = await images.getObject(IMAGE, derived.indexed[0].objectId);
  assert.equal(token.slots.path.value, 'text.primary');
  let shadow;
  for (const ref of base.indexed) {
    const leaf = await images.getObject(IMAGE, ref.objectId);
    if (leaf.slots.path.value === 'text.primary') { assert.equal(shadow, undefined); shadow = leaf.id; }
  }
  assert(shadow && shadow !== token.id);
  const projectId = api.projectObjectId(PROJECT);
  const writer = runtime.authority.issue({principal: 'native-live-acceptance-writer',
    grants: [projectId, token.id, 'target'].flatMap(id => ['object/read', 'object/write'].map(operation =>
      ({operation, resource: api.objectResource(IMAGE, id)})))});
  async function bind(slot) {
    const blockId = 'acceptance/change-' + slot;
    const interfaceId = blockId + '-interface';
    await api.installCallableInterfaceV2({images, imageId: IMAGE, interfaceId, functionName: 'change',
      parameters: ['string', 'string', 'change-record'], result: 'string',
      types: {'change-record': {kind: 'record', fields: [{name: 'new-text', type: 'string'}]}}});
    await api.installImageMutationBinding({images, imageId: IMAGE, blockId, bindingId: blockId + '-binding',
      callableInterface: api.objectRef(IMAGE, interfaceId), fields: [{name: 'new-text', slot}]});
    return adapter.bindTextSlotMutation({imageId: IMAGE, blockId});
  }
  const value = await bind('value'), title = await bind('title');
  async function change(mutation, objectId, slot, text) {
    const {versionToken} = await adapter.readObject({imageId: IMAGE, objectId, blockId: BLOCK, authority: writer});
    const receipt = await mutation.mutate({subject: api.objectRef(IMAGE, objectId), field: {slot},
      text, versionToken, authority: writer});
    assert.equal(receipt.objectId, objectId);
    assert.notEqual(receipt.versionToken, versionToken);
  }

  let state = 'baseline', anchors = 0, visible = 0, denied = 0, premature = false;
  const viewerAdapter = {...adapter,
    async bindObservation(options) {
      const bound = await adapter.bindObservation(options);
      return {...bound, async pull(request) {
        const batch = await bound.pull(request);
        if (request.afterCursor === '') anchors++;
        visible += batch.events.filter(event => event.objectId === token.id).length;
        return batch;
      }};
    },
    async bindObjectRead(options) {
      const bound = await adapter.bindObjectRead(options);
      return {...bound, async read(request) {
        const atAdmission = visible;
        try { return await bound.read(request); }
        catch (error) {
          if (request.objectId === shadow && error?.name === 'AuthorityError') {
            denied++;
            if (atAdmission !== 2) premature = true;
          }
          throw error;
        }
      }};
    },
  };
  return {viewerAdapter, control: Object.freeze({
    async update() {
      assert.equal(state, 'baseline'); state = 'updating';
      assert.equal(anchors, expectedAnchors, 'each Viewer shares exactly one real observation run');
      const project = await adapter.readProject({imageId: IMAGE, projectId: PROJECT, authority: writer});
      const renamed = await adapter.renameProject({imageId: IMAGE, projectId: PROJECT,
        name: 'Live project ' + nonce, versionToken: project.versionToken, authority: writer});
      assert.notEqual(renamed.versionToken, project.versionToken);
      await change(title, 'target', 'title', 'Live selection ' + nonce);
      await change(value, token.id, 'value', LIVE_COLORS.changed);
      state = 'updated';
    },
    async restrict() {
      assert.equal(state, 'updated'); state = 'restricting';
      assert.equal(visible, 1);
      const frontier = await images.frontier(IMAGE);
      restrictReader(shadow);
      assert.equal(await images.frontier(IMAGE), frontier, 'authority changes create no image event');
      await change(value, token.id, 'value', LIVE_COLORS.recovered);
      assert.equal(await images.frontier(IMAGE), frontier + 1);
      state = 'restricted';
    },
    async restore() {
      assert.equal(state, 'restricted'); state = 'restoring';
      assert.equal(visible, 2, 'both distinct visible token events crossed the real observation binding');
      assert(denied > 0 && !premature, 'shadowed base token refused only after delivery of the second change');
      const frontier = await images.frontier(IMAGE);
      restrictReader(null);
      assert.equal(await images.frontier(IMAGE), frontier);
      state = 'restored';
    },
  })};
}
