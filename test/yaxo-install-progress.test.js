import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInstallProgress, readInstallProgress, validateInstallProgress}
  from '../examples/native-cluster/yaxo-install-progress.js';

test('seed first-install evidence retains the reached phases and their monotonic offsets only', () => {
  let time = 97, latest;
  const note = createInstallProgress(data => { latest = JSON.parse(data); }, () => time);
  note('runtime-start'); time += 12; note('image-create');
  assert.deepEqual(latest, [{stage: 'runtime-start', elapsedMs: 0}, {stage: 'image-create', elapsedMs: 12}]);
  assert.throws(() => note('native parse'));
  assert.throws(() => validateInstallProgress([{stage: 'runtime-start', elapsedMs: 1}]));
  assert.throws(() => validateInstallProgress([...latest, {stage: 'graph-install', elapsedMs: 3}]));
  assert.deepEqual(validateInstallProgress([{...latest[0], unexpected: 'sensitive'}]), [latest[0]]);
});

test('first-install evidence is optional before start and bounded to a private regular file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oe-yaxo-progress-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'progress');
  const actual = [{stage: 'runtime-start', elapsedMs: 0}];
  assert.equal(await readInstallProgress(path), null);
  await writeFile(path, JSON.stringify(actual), {mode: 0o600});
  assert.deepEqual(await readInstallProgress(path), actual);
  const link = join(dir, 'link');
  await symlink(path, link);
  await assert.rejects(readInstallProgress(link));
  await writeFile(path, 'x'.repeat(2049));
  await assert.rejects(readInstallProgress(path));
});
