// Standalone real Images + SQLite + authenticated network + actual GTK journey.
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openDevelopmentImage} from '../../examples/native-cluster/deployment.js';
import {createDemoSnapshotReader, createDemoSnapshotWriter} from '../../examples/native-cluster/demo-snapshot-evidence.js';
import {createImageReadService} from '../../hosts/image-read-service/server.js';
import {createSqliteApplicationRuntime} from '../support/sqlite-application-runtime.js';
import {proveYaxoGtkEdit} from './yaxo-gtk-journey.js';

async function main(testBinary, imagesEntry) {
  assert(testBinary && imagesEntry, 'Supply a compiled native_yaxo_edit binary and the real Images runtime entry');
  const runDirectory = await mkdtemp(join(tmpdir(), 'oe-yaxo-gtk-'));
  const credentialFile = join(runDirectory, 'reader'), editorCredentialFile = join(runDirectory, 'editor');
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('GTK YAXO journey interrupted'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const failures = [];
  let service, deployment;
  try {
    for (const file of [credentialFile, editorCredentialFile]) {
      await writeFile(file, randomBytes(32).toString('hex') + '\n', {mode:0o600, flag:'wx'});
    }
    const evidence = join(runDirectory, 'evidence');
    await mkdir(evidence, {mode:0o700});
    const reader = createDemoSnapshotReader(evidence), writer = createDemoSnapshotWriter(evidence);
    deployment = await openDevelopmentImage({application:'yaxo', nonce:randomUUID(), credentialFile, editorCredentialFile,
      imagesRuntime:pathToFileURL(resolve(imagesEntry)).href}, {provenance:{applicationRuntime:'sqlite'}, signal:controller.signal,
      start(api) {
        const application = createSqliteApplicationRuntime(join(runDirectory, 'image.sqlite'));
        return api.createRuntime({backend:{instance:new api.LagrangeBackend({runtime:application})}});
      }, cleanupFailure:error => failures.push(error)});
    controller.signal.throwIfAborted();
    service = await createImageReadService(deployment.service);
    const {port} = await service.listen();
    const snapshot = async () => reader.read(await writer.write(await deployment.snapshot(), deployment.provenance));
    const baseline = await snapshot();
    await proveYaxoGtkEdit({testBinary:resolve(testBinary), endpoint:'http://127.0.0.1:' + port,
      credentialFile, editorCredentialFile, runDirectory, oracle:baseline.path, before:baseline.snapshot,
      readAfter:async () => (await snapshot()).snapshot, deadline:performance.now() + 150_000, signal:controller.signal});
  } catch (error) { failures.unshift(error); }
  finally {
    for (const close of [() => service?.close(), () => deployment?.close(), () => rm(runDirectory, {recursive:true, force:true})]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  }
  if (failures.length > 1) throw new AggregateError(failures, 'GTK YAXO SQLite journey or closure failed', {cause:failures[0]});
  if (failures.length) throw failures[0];
  controller.signal.throwIfAborted();
}

await main(...process.argv.slice(2));
console.log('Real Images SQLite YAXO GTK editor and read-only peer passed');
