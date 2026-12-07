// Trusted source import for the editable development application and its recovery proofs.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const fixture = new URL('../../test/fixtures/yaxo/', import.meta.url);
const provenance = JSON.parse(await readFile(new URL('provenance.json', fixture), 'utf8'));
export const manifestBytes = await readFile(new URL('manifest.json', fixture));
export const scopeBytes = await readFile(new URL('scope.json', fixture));
export const YAXO_MUTATION_BLOCK = 'yaxo-text-mutation';
const XML = '<note lang="en"><to>Tove</to></note>';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function verifyYaxoSource(manifest = manifestBytes, scope = scopeBytes) {
  assert.equal(digest(manifest), provenance.output.sha256, 'canonical Cuis export byte identity');
  assert.equal(digest(scope), provenance.output.scopeSha256, 'exact M4 import scope');
}

export function admitYaxoApplication({runtime, sourceManifest = manifestBytes, sourceScope = scopeBytes}) {
  verifyYaxoSource(sourceManifest, sourceScope);
  assert.deepEqual(runtime.toolchainProviders.list(), [], 'YAXO requires an image without external toolchains');
  assert.deepEqual(runtime.foreignRuntimeProviders.list(), [], 'YAXO requires an image without foreign runtimes');
  const manifest = JSON.parse(sourceManifest);
  const scope = JSON.parse(sourceScope);
  return options => installYaxoApplication({...options, runtime, manifest, scope});
}

async function installYaxoApplication({api, runtime, imageId, editing, manifest, scope, signal,
  stage: measure = (_name, run) => run()}) {
  const check = () => signal?.throwIfAborted();
  const stage = (name, work) => {
    check();
    return measure(name, async () => { check(); return work(); });
  };
  await stage('standard image', () => api.installSymmetricSmalltalkStandardImage({
    images: runtime.images, compilation: runtime.compilation, imageId, lane: 'wasm',
  }));
  const imported = await stage('native YAXO import', () => api.importCuisNativePackage({
    images: runtime.images, compilation: runtime.compilation, imageId,
    manifest, scope,
  }));
  const classRef = (name) => imported.classes.find(
    ({identity}) => identity === 'cuis-class/YAXO/' + name).classRef;
  let mutationBlock = null;
  if (editing) {
    mutationBlock = await stage('text binding', async () => {
      const setter = manifest.methods.find(({identity}) =>
        identity === 'cuis-method/YAXO/XMLStringNode/instance/string:');
      assert.equal(setter.source, 'string: aString\n\tstring _ aString',
        'this declared scalar edit is equivalent only to the pinned pure setter');
      const bindings = await api.instanceVariableBindings({images: runtime.images,
        imageId, classRef: classRef('XMLStringNode')});
      assert.equal(typeof bindings.string, 'string');
      check();
      await api.installCallableInterfaceV2({images: runtime.images, imageId,
        interfaceId: YAXO_MUTATION_BLOCK + '-interface', functionName: 'edit-text',
        parameters: ['string', 'string', 'text-edit'], result: 'string',
        types: {'text-edit': {kind: 'record', fields: [{name: 'content', type: 'string'}]}},
      });
      check();
      const installed = await api.installImageMutationBinding({images: runtime.images, imageId,
        callableInterface: api.objectRef(imageId, YAXO_MUTATION_BLOCK + '-interface'),
        fields: [{name: 'content', slot: bindings.string}],
        bindingId: YAXO_MUTATION_BLOCK + '-binding', blockId: YAXO_MUTATION_BLOCK});
      return api.objectRef(imageId, installed.block.id);
    });
  }
  const send = async (receiver, selector, args = []) => {
    check();
    const activation = await runtime.invocations.sendMessage({
      languageId: 'symmetric-smalltalk', receiver, message: api.textValue(selector), arguments: args,
    }, {dispatchImage: imageId});
    check();
    try { return await runtime.executor.execute(activation, {signal}); }
    catch (error) {
      // The public executor carries the caller's exact signal reason on its
      // cancellation error. Preserve all independent VM or cleanup failures.
      if (signal?.aborted && error?.name === 'ActivationCancelledError' && error.reason === signal.reason
          && !(error instanceof AggregateError)) throw signal.reason;
      throw error;
    }
  };
  await stage('tokenizer initialization', () => send(classRef('XMLTokenizer'), 'initialize'));
  const stream = await stage('parse input', () => send(api.textValue(XML), 'readStream'));
  const document = await stage('native parse', () => send(classRef('XMLDOMParser'), 'parseDocumentFrom:', [stream]));
  return stage('parsed graph verification', async () => {
    const documentElements = await send(document, 'elements');
    const root = await send(documentElements, 'first');
    const elements = await send(root, 'elements');
    const child = await send(elements, 'first');
    const contents = await send(child, 'contents');
    const text = await send(contents, 'first');
    for (const [ref, name] of [[document, 'XMLDocument'], [root, 'XMLElement'],
      [child, 'XMLElement'], [text, 'XMLStringNode']]) {
      assert.equal((await api.readBehavior(runtime.images, await send(ref, 'class'))).name.value, name);
    }
    assert.deepEqual(await send(text, 'string'), api.textValue('Tove'));
    assert.deepEqual(await send(root, 'attributeAt:', [api.textValue('lang')]), api.textValue('en'));
    return {objects: {document, documentElements, root, elements, child, contents, text}, mutationBlock};
  });
}
