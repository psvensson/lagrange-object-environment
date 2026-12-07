// Fixed first-install phase names are the only worker data exported by this probe.
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';

const phases = Object.freeze(['runtime-start', 'image-create', 'graph-install', 'standard image',
  'native YAXO import', 'text binding', 'tokenizer initialization', 'parse input',
  'native parse', 'parsed graph verification', 'binding-install', 'deployment ready']);

export function validateInstallProgress(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > phases.length) throw new Error('Invalid YAXO phase count');
  let previous = 0;
  return rows.map(({stage, elapsedMs}, index) => {
    if (phases[index] !== stage || !Number.isSafeInteger(elapsedMs) || elapsedMs < previous
        || (index === 0 && elapsedMs !== 0)) throw new Error('Invalid YAXO phase timing');
    previous = elapsedMs;
    return {stage, elapsedMs};
  });
}

export function createInstallProgress(write, now = () => performance.now()) {
  const rows = [];
  let started;
  return stage => {
    const time = now();
    started ??= time;
    rows.push({stage, elapsedMs: Math.round(time - started)});
    write(JSON.stringify(validateInstallProgress(rows)));
  };
}

export async function readInstallProgress(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 2048) throw new Error('Invalid YAXO phase file');
    const storage = Buffer.alloc(2049);
    const {bytesRead} = await file.read(storage);
    if (bytesRead > 2048 || bytesRead !== stat.size) throw new Error('Invalid YAXO phase file length');
    return validateInstallProgress(JSON.parse(storage.subarray(0, bytesRead).toString('utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await file?.close(); }
}
