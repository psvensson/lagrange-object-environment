// TEST composition only. Public portable Images + real authorized observation
// + the production resolver/Compositor/bridge. This is not native Session T6.
import * as api from 'portable-runtime';
import {installNativeCryptoProvider} from 'host/crypto-bootstrap';
import {createImageClientAdapter} from 'image-client-adapter';
import {createThemeResolver} from 'theme-resolver';
import {ENVIRONMENT_LAYOUT} from 'theme-layout';
import {createCompositor} from 'compositor';

export async function open({rendererAdapter, nativeStyle, stock}) {
  installNativeCryptoProvider();
  const runtime = await api.createPortableRuntime({backend: {mode: 'mock'}});
  const imageId = 'native-style-proof';
  const ref = id => api.objectRef(imageId, id);
  const text = api.textValue;
  const compositor = createCompositor({rendererAdapter});
  let following;
  const reads = [];
  const changes = [];
  const errors = [];
  let updates = 0;
  try {
    await runtime.images.createImage({id: imageId});
    for (const layout of [ENVIRONMENT_LAYOUT.root, ENVIRONMENT_LAYOUT.token]) {
      await runtime.images.putShape(imageId, {id: layout.id,
        slots: layout.names.map(name => ({id: name, name})), indexed: layout.indexed});
    }
    async function token(id, definition, value = definition.value) {
      await runtime.images.putObject(imageId, {id, shape: ref(ENVIRONMENT_LAYOUT.token.id), slots: {
        format: text(ENVIRONMENT_LAYOUT.token.format), path: text(definition.path), type: text(definition.type),
        value: typeof value === 'number' ? api.integerValue(value) : text(value),
      }});
    }
    for (const definition of stock) await token('token/' + definition.path, definition);
    const foreground = stock.find(value => value.path === 'text.primary');
    await token('denied-token', foreground, '#abcdef');
    const theme = {
      id: 'theme', shape: ref(ENVIRONMENT_LAYOUT.root.id),
      slots: {format: text(ENVIRONMENT_LAYOUT.root.format), name: text('Bridge proof')},
      indexed: stock.map(value => ref('token/' + value.path)),
    };
    await runtime.images.putObject(imageId, theme);
    const bindings = [
      {id: 'read', types: {
        'slot-value': {kind: 'record', fields: [{name: 'value', type: 'string'}]},
        'slot-entry': {kind: 'record', fields: [{name: 'name', type: 'string'}, {name: 'value', type: 'slot-value'}]},
        'object-record': {kind: 'record', fields: [
          {name: 'slots', type: {kind: 'list', element: 'slot-entry'}},
          {name: 'indexed', type: {kind: 'list', element: 'slot-value'}},
        ]},
        'object-read-result': {kind: 'record', fields: [{name: 'version-token', type: 'string'}, {name: 'value', type: 'object-record'}]},
      }, result: 'object-read-result', install: api.installImageObjectReadBinding},
      {id: 'observe', types: {
        'obs-event': {kind: 'record', fields: [
          {name: 'object-id', type: 'string'}, {name: 'kind', type: 'string'}, {name: 'cursor', type: 'string'}]},
        'obs-result': {kind: 'record', fields: [
          {name: 'events', type: {kind: 'list', element: 'obs-event'}}, {name: 'cursor', type: 'string'}]},
      }, result: 'obs-result', install: api.installImageObservationBinding},
    ];
    for (const binding of bindings) {
      await api.installCallableInterfaceV2({images: runtime.images, imageId,
        interfaceId: binding.id + '-interface', functionName: binding.id,
        parameters: ['string'], result: binding.result, types: api.normalizeTypeDeclarations(binding.types)});
      await binding.install({images: runtime.images, imageId, callableInterface: ref(binding.id + '-interface'),
        bindingId: binding.id + '-binding', blockId: binding.id});
    }
    const authority = runtime.authority.issue({principal: 'bridge-proof-reader', grants:
      ['theme', ...stock.map(value => 'token/' + value.path)].map(id => ({
        operation: 'object/read', resource: api.objectResource(imageId, id),
      }))});
    const adapter = createImageClientAdapter({...api, ...runtime});
    const resolver = createThemeResolver({
      readObject(request) { reads.push(request.objectId); return adapter.readObject(request); },
    });
    async function openObservation(options) {
      const lease = await adapter.openObservation({...options, authority, blockId: 'observe', intervalMs: 1});
      return Object.freeze({...lease, changes: {async *[Symbol.asyncIterator]() {
        for await (const change of lease.changes) {
          changes.push({objectId: change.objectId, kind: change.kind});
          yield change;
        }
      }}});
    }
    await compositor.openView({viewId: 'pane', viewDescriptor: {kind: 'canvas', width: 400, height: 250},
      presentationDescriptor: {kind: 'inspector', subject: ref('pane'), parameters: {
        fields: {title: text('Stored title')}, writable: ['title'], references: [ref('other')],
      }}});
    following = await resolver.followTheme({themeRef: ref('theme'), authority, blockId: 'read',
      openObservation,
      async onUpdate({tokens}) { await nativeStyle.setResolvedTokens(tokens); updates++; },
      async onError(error) { await nativeStyle.setResolvedTokens(null); errors.push(error.name); },
    });
    return Object.freeze({
      handle: compositor.surfaceHandleForView('pane'),
      state: () => ({updates, errors: [...errors], reads: [...reads], changes: [...changes], stopped: following.signal.aborted}),
      edit: () => token('token/text.primary', foreground, '#112233'),
      // A readable Theme invalidation causes the real resolver to reach the
      // denied child. Revocation alone would not be a reliable feed trigger.
      denyDependency: () => runtime.images.putObject(imageId, {...theme,
        indexed: theme.indexed.map(value => value.objectId === 'token/text.primary' ? ref('denied-token') : value)}),
      async close() {
        following.stop();
        await following.done;
        await nativeStyle.retire();
        await compositor.destroy();
        await runtime.close();
      },
    });
  } catch (error) {
    following?.stop();
    try { await following?.done; } finally {
      try { await nativeStyle.retire(); } finally {
        try { await compositor.destroy(); } finally { await runtime.close(); }
      }
    }
    throw error;
  }
}
