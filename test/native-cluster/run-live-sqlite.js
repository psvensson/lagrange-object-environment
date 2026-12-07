// Hosted real Images + SQLite + authenticated network + actual GTK journey.
// This entry has no source-cohort or published package prerequisite.
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {openDevelopmentImage} from '../../examples/native-cluster/deployment.js';
import {createDemoSnapshotReader, createDemoSnapshotWriter} from '../../examples/native-cluster/demo-snapshot-evidence.js';
import {createImageReadService} from '../../hosts/image-read-service/server.js';
import {createSqliteApplicationRuntime} from '../support/sqlite-application-runtime.js';
import {installLiveAcceptance} from '../../examples/native-cluster/live-acceptance-writer.js';
import {assertLiveDelta, runLiveAction, startLiveAction} from './live-gtk-journey.js';

export async function runLiveSqlite(testBinary, imagesRuntime, parentDirectory = tmpdir()) {
  assert(testBinary && imagesRuntime, 'Supply the built native_live_observation test and an explicit public Images entry');
  testBinary = resolve(testBinary);
  const runDirectory = await mkdtemp(join(parentDirectory, 'native-live-sqlite-'));
  const credentialFile = join(runDirectory, 'credential');
  const controller = new AbortController();
  const failures = [];
  let action, deployment, service;
  const abort = () => controller.abort(new Error('Native SQLite acceptance interrupted'));
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const deadline = performance.now() + 150_000;
  const timer = setTimeout(() => controller.abort(new Error('Native SQLite acceptance deadline')), 150_000);
  let terminating;
  const terminate = () => { if (action) terminating ??= action.terminate(); };
  controller.signal.addEventListener('abort', terminate, {once: true});
  try {
    await writeFile(credentialFile, randomBytes(32).toString('hex') + '\n', {mode: 0o600, flag: 'wx'});
    const evidence = join(runDirectory, 'evidence');
    await mkdir(evidence, {mode: 0o700});
    const reader = createDemoSnapshotReader(evidence), writer = createDemoSnapshotWriter(evidence);
    deployment = await openDevelopmentImage({credentialFile, imagesRuntime, nonce: randomUUID()}, {
      installLiveAcceptance, provenance: {applicationRuntime: 'sqlite'},
      start(api) {
        const application = createSqliteApplicationRuntime(join(runDirectory, 'image.sqlite'));
        return api.createRuntime({backend: {instance: new api.LagrangeBackend({runtime: application})}});
      },
      cleanupFailure: error => failures.push(error),
    });
    service = await createImageReadService(deployment.service);
    const {port} = await service.listen();
    const snapshot = async () => reader.read(await writer.write(await deployment.snapshot(), deployment.provenance));
    const baseline = await snapshot();
    controller.signal.throwIfAborted();
    action = startLiveAction({testBinary, endpoint: 'http://127.0.0.1:' + port,
      credentialFile, runDirectory, oracle: baseline.path});
    await runLiveAction({action, runDirectory, control: deployment.liveAcceptance, deadline, signal: controller.signal});
    assertLiveDelta(baseline.snapshot, (await snapshot()).snapshot);
    controller.signal.throwIfAborted();
  } catch (error) { failures.unshift(error); }
  finally {
    for (const close of [async () => {
      terminate();
      if (terminating) assert.deepEqual(await terminating, {code: 0, signal: null}, 'GTK action process closure');
    }, () => service?.close(), () => deployment?.close(), () => rm(runDirectory, {recursive: true, force: true})]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', terminate);
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
  if (failures.length > 1) throw new AggregateError(failures, 'Native SQLite acceptance or closure failed', {cause: failures[0]});
  if (failures.length) throw failures[0];
  controller.signal.throwIfAborted();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [, , testBinary, imagesEntry] = process.argv;
  await runLiveSqlite(testBinary, pathToFileURL(resolve(imagesEntry)).href);
  console.log('Real Images/SQLite native live GTK acceptance passed');
}
