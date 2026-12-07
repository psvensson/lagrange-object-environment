import {appendFileSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createDemoNodeLifecycle} from '../../../examples/native-cluster/demo-node-lifecycle.js';
import {serveDemoWorker} from '../../../examples/native-cluster/demo-worker-protocol.js';
import {writeDemoDiagnostic} from '../../../examples/native-cluster/demo-diagnostics.js';

const [mode, log] = process.argv.slice(2);
const ceilingFixture = mode.startsWith('ceiling-');
const seedFixture = ['ceiling-service-held', 'ceiling-deployment-held', 'ceiling-all-return'].includes(mode);
const hold = () => new Promise(() => {});
const evidenceDirectory = join(dirname(log), 'evidence');
mkdirSync(evidenceDirectory, {mode: 0o700});
const record = (text) => appendFileSync(log, text + '\n');
// Let the real worker's SIGTERM handler enter shutdown while acquisition is pending.
async function holdServiceAcquisition(stage) {
  if (mode !== 'stop-' + stage && mode !== 'reject-' + stage) return;
  const stopped = new Promise(resolve => process.once('SIGTERM', resolve));
  record(stage + '-pending');
  await stopped;
  if (mode === 'reject-' + stage) throw new Error('independent ' + stage + ' failure');
}
const originalSend = process.send.bind(process);
if (mode.startsWith('send-')) process.send = (message, callback) => {
  if (message.id !== 2) return originalSend(message, callback);
  if (mode === 'send-throw') throw new Error('sync-send-failure');
  queueMicrotask(() => callback(new Error('async-send-failure')));
  return false;
};
const runtime = {
  async start() {
    record('start-enter');
    if (mode === 'ceiling-operation-held') await hold();
    if (mode === 'slow-start') await sleep(80);
    record('started');
  },
  async stop() {
    record('runtime-close');
    if (mode === 'ceiling-stop-held') await new Promise(() => {});
    if (['ceiling-return-live', 'ceiling-reject-live', 'ceiling-all-return'].includes(mode)) setInterval(() => {}, 1000);
    if (mode === 'ceiling-reject-live') {
      record('runtime-rejected'); throw new Error('fixture-stop-rejected');
    }
    if (mode === 'cleanup-errors') throw new Error('raw-cleanup');
    if (ceilingFixture) record('runtime-returned');
  },
  openApplicationDatabase() { return {async query() { return {rows: []}; }}; },
};
serveDemoWorker({...(ceilingFixture ? {shutdownMs: 250, writeDiagnostic: writeDemoDiagnostic} : {}),
  async initialize() {
  record('initialize');
  if (mode === 'ceiling-init-held') await new Promise(() => {});
  if (mode === 'slow-init') await sleep(80);
  record('initialized');
  return createDemoNodeLifecycle({configuration: {}, role: mode === 'joiner' || (ceilingFixture && !seedFixture) ? 'joiner' : 'seed',
    evidenceDirectory, createRuntime: () => runtime,
    async createDeployment(_port, recordCleanupFailure, signal) {
      record('installed');
      if (mode.startsWith('cancel-install-')) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
        if (mode === 'cancel-install-independent') throw Object.assign(new Error(signal.reason.message),
          {name: 'ActivationCancelledError', reason: new Error(signal.reason.message)});
        if (mode === 'cancel-install-aggregate') throw new AggregateError([signal.reason, new Error('independent')]);
        if (mode === 'cancel-install-cleanup') recordCleanupFailure(new Error('independent cleanup'));
        if (mode !== 'cancel-install-late') throw signal.reason;
      }
      return {service: {}, provenance: {backend: 'fixture', durable: true},
        async snapshot() { record('snapshot-enter'); if (mode === 'slow-snapshot') await sleep(80);
          return {history: Array.from({length: 800}, (_, index) => ({index, value: 'history'.repeat(20)}))}; },
        async revoke() { record('revoke-enter'); if (mode === 'slow-revoke') await sleep(80); },
        async close() {
        record('deployment-close');
        if (mode === 'ceiling-deployment-held') await hold();
        if (mode === 'cleanup-errors') {
          const error = new Error('image-cleanup'); error.cause = error;
          throw new AggregateError(Array(30).fill(error), 'many-image-cleanups');
        }
      }};
    },
    async createService() { await holdServiceAcquisition('create'); return {
      async listen() { await holdServiceAcquisition('listen'); record('listen-enter'); if (mode === 'slow-listen') await sleep(80);
        record('listening'); return {host: '127.0.0.1', port: 1234, secure: false}; },
      async close() { record('service-close');
        if (mode === 'ceiling-service-held') await hold();
        if (mode === 'ceiling-deployment-held') {
          await sleep(30);
          throw new Error('fixture-service-close');
        }
        if (mode === 'diagnostic-bounds') {
          throw new AggregateError(Array.from({length: 30}, () => {
            const error = new Error('\u0000'.repeat(30000));
            error.name = error.message; error.code = error.message; return error;
          }), 'bounded');
        }
        if (mode === 'cleanup-errors') throw new Error('service-cleanup'); },
    }; },
  });
}});
