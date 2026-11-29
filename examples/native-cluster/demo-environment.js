// Fresh development image data, delegated by the development deployment.
// EnvironmentProvisioner alone owns the stock graph; this delegate observes
// successful public installation receipts and chooses one ordinary derived Theme.
import {createHash} from 'node:crypto';
import {createEnvironmentProvisioner} from '../../src/environment-provisioner.js';
import {createImageProvisioningPort} from '../../src/image-client-adapter.js';
import {ENVIRONMENT_LAYOUT} from '../../src/theme-layout.js';

export async function installDevelopmentEnvironment({api, graph, images, imageId, nonce}) {
  if (typeof nonce !== 'string' || nonce.length === 0 || Buffer.byteLength(nonce, 'utf8') > 256) {
    throw new TypeError('Development nonce must be a nonempty string of at most 256 UTF-8 bytes');
  }
  const port = createImageProvisioningPort({...api, ...graph, images});
  const objectIds = new Set();
  const receipts = Object.freeze({...port, async provisionObject(request) {
    const record = await port.provisionObject(request);
    objectIds.add(record.id);
    return record;
  }});
  const catalogRef = await createEnvironmentProvisioner(receipts).provision({imageId});
  const catalog = await images.getObject(imageId, catalogRef.objectId);
  const themeId = 'development/themes/native/v1';
  const tokenId = themeId + '/tokens/text.primary';
  const {objectRef, textValue} = port;
  const hex = createHash('sha256').update(nonce, 'utf8').digest('hex');
  // A bounded, deterministic dark foreground: 4096 possible colors, not unique
  // identity or a second palette. The source proof reads the stored leaf.
  const foreground = `#2${hex[0]}3${hex[1]}4${hex[2]}`;
  await receipts.provisionObject({imageId, object: {
    id: tokenId, shape: objectRef(imageId, ENVIRONMENT_LAYOUT.token.id),
    slots: {format: textValue(ENVIRONMENT_LAYOUT.token.format), path: textValue('text.primary'),
      type: textValue('color'), value: textValue(foreground)},
  }});
  await receipts.provisionObject({imageId, object: {
    id: themeId, shape: objectRef(imageId, ENVIRONMENT_LAYOUT.derived.id),
    slots: {format: textValue(ENVIRONMENT_LAYOUT.derived.format), name: textValue('Native development'),
      baseTheme: catalog.slots.defaultTheme},
    indexed: [objectRef(imageId, tokenId)],
  }});
  // Deliberate trusted setup, before authority/service/baseline. This fresh-only
  // helper must never be used to reopen and reset a retained user's image.
  await images.putObject(imageId, {id: catalog.id, shape: catalog.shape, behavior: catalog.behavior,
    slots: {...catalog.slots, defaultTheme: objectRef(imageId, themeId)}, indexed: catalog.indexed});
  return Object.freeze({catalogRef, objectIds: Object.freeze([...objectIds])});
}
