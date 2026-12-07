import assert from 'node:assert/strict';
import {mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDevelopmentImage} from '../examples/native-cluster/deployment.js';
import {createImageReadService} from '../hosts/image-read-service/server.js';
import {proveYaxoNetworkEdit} from './native-cluster/yaxo-network-journey.js';
import {loadError} from './support/image-read-service.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

test('a second principal observes a real source-imported YAXO edit through the deployment HTTP service', {
  skip: Boolean(loadError), timeout: 120_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oe-yaxo-network-'));
  t.after(() => rm(directory, {force: true, recursive: true}));
  const credentialFile = join(directory, 'reader'), editorCredentialFile = join(directory, 'writer');
  const observerToken = 'a'.repeat(64), editorToken = 'b'.repeat(64);
  await writeFile(credentialFile, observerToken, {mode: 0o600});
  await writeFile(editorCredentialFile, editorToken, {mode: 0o600});
  const database = join(directory, 'image.sqlite');
  const deployment = await openDevelopmentImage({application: 'yaxo', credentialFile, editorCredentialFile,
    imagesRuntime: process.env.LAGRANGE_IMAGES_URL ?? new URL('../../lagrange-images/src/runtime.js', import.meta.url).href,
    nonce: 'yaxo-network',
  }, {
    provenance: {applicationRuntime: 'sqlite'},
    start(api) {
      const runtime = createSqliteApplicationRuntime(database);
      return api.createRuntime({backend: {instance: new api.LagrangeBackend({runtime})}});
    },
  });
  try {
    assert.deepEqual(deployment.provenance, {backend: 'lagrange', durable: true, applicationRuntime: 'sqlite'});
    const service = await createImageReadService(deployment.service);
    try {
      const {port} = await service.listen();
      const before = await deployment.snapshot();
      assert.equal(before.application, 'YAXO');
      await proveYaxoNetworkEdit({endpoint: 'http://127.0.0.1:' + port, observerToken, editorToken,
        before, readAfter: deployment.snapshot});
    } finally { await service.close(); }
  } finally { await deployment.close(); }
  assert.ok((await stat(database)).size > 0);
});
