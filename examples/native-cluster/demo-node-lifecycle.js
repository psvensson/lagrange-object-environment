// Owns one demo worker's acquisitions and teardown sequencing. Runtime/image
// semantics remain with the public providers; no command is retried here.
import {createDemoSnapshotWriter} from './demo-snapshot-evidence.js';

function cleanupRuntimePort(runtime, record) {
  return Object.freeze({
    start(...args) { return Reflect.apply(runtime.start, runtime, args); },
    openApplicationDatabase(...args) {
      return Reflect.apply(runtime.openApplicationDatabase, runtime, args);
    },
    stop(...args) {
      let result;
      try { result = Reflect.apply(runtime.stop, runtime, args); }
      catch (error) { record(error); throw error; }
      // Observe without replacing the provider's promise or its rejection.
      Promise.resolve(result).then(undefined, record).catch(() => {});
      return result;
    },
  });
}

export function createDemoNodeLifecycle({configuration, role, createRuntime,
  createDeployment, createService, evidenceDirectory}) {
  let runtime, deployment, service, operation, shutdown, installController;
  const installStopReason = new Error('Demo node stopping');
  const evidence = evidenceDirectory ? createDemoSnapshotWriter(evidenceDirectory) : null;
  let state = 'created', stopping = false;
  const failures = [];
  const shutdownStages = [];
  async function observeStage(name, action) {
    const stage = {name, start: performance.now(), outcome: 'pending'};
    shutdownStages.push(stage);
    try {
      await action();
      stage.outcome = 'fulfilled';
    } catch (error) {
      stage.outcome = 'rejected';
      throw error;
    } finally { stage.end = performance.now(); }
  }
  const recordCleanupFailure = (error) => { if (!failures.includes(error)) failures.push(error); };

  const requireState = (expected) => {
    if (state !== expected) throw new Error(`Demo node is ${state}; expected ${expected}`);
  };
  async function perform(command) {
    if (command === 'start') {
      requireState('created');
      state = 'starting';
      runtime = createRuntime({configuration});
      await runtime.start();
      if (stopping) throw new Error('Demo node stopping');
      state = 'started';
      return {started: true};
    }
    if (command === 'members') {
      requireState('started');
      const database = runtime.openApplicationDatabase({applicationId: 'oe-native-demo-operator'});
      const result = await database.query('SELECT node_id, status FROM nodes');
      if (!Array.isArray(result.rows) || result.rows.length > 64) throw new Error('Invalid membership result');
      return result.rows.map((row) => {
        if (typeof row.node_id !== 'string' || row.node_id.length > 128 ||
          typeof row.status !== 'string' || row.status.length > 32) throw new Error('Invalid member');
        return {nodeId: row.node_id, status: row.status};
      });
    }
    if (command === 'install') {
      requireState('started');
      if (role !== 'seed') throw new Error('Only the seed installs the demo');
      state = 'installing';
      // Retain the raw handle even if a provider rejects before returning.
      // The pinned Images backend starts/stops this handle idempotently.
      installController = new AbortController();
      try {
        deployment = await createDeployment(cleanupRuntimePort(runtime, recordCleanupFailure), recordCleanupFailure,
          installController.signal);
      } finally { installController = null; }
      if (stopping) throw installStopReason;
      service = await createService(deployment.service);
      if (stopping) throw installStopReason;
      const address = await service.listen({host: '127.0.0.1', port: 0});
      if (stopping) throw installStopReason;
      state = 'serving';
      return address;
    }
    if (['live-update', 'live-restrict', 'live-restore'].includes(command)) {
      requireState('serving');
      if (role !== 'seed' || !deployment.liveAcceptance) throw new Error('Live acceptance writer is unavailable');
      const phase = command.slice('live-'.length);
      await deployment.liveAcceptance[phase]();
      if (stopping) throw new Error('Demo node stopping');
      return {phase};
    }
    if (command === 'snapshot' || command === 'revoke') {
      requireState('serving');
      if (role !== 'seed') throw new Error('Only the seed accepts private acceptance controls');
      if (command === 'revoke') {
        await deployment.revoke();
        if (stopping) throw new Error('Demo node stopping');
        return {revoked: true};
      }
      if (!evidence) throw new Error('Private snapshot evidence directory is required');
      const snapshot = await deployment.snapshot();
      if (stopping) throw new Error('Demo node stopping');
      const receipt = await evidence.write(snapshot, deployment.provenance);
      if (stopping) throw new Error('Demo node stopping');
      return receipt;
    }
    throw new Error('Unknown demo node command');
  }

  return {
    run(command) {
      if (stopping) return Promise.reject(new Error('Demo node stopping'));
      if (operation) return Promise.reject(new Error('Demo node operation already pending'));
      operation = perform(command).finally(() => { operation = null; });
      return operation;
    },
    isInstallStop(error) { return stopping && error === installStopReason; },
    shutdownReceipts(origin) {
      return shutdownStages.map(({name, start, end, outcome}) => {
        const times = 'startMs=' + Math.floor(start - origin) +
          (end === undefined ? '' : '; endMs=' + Math.floor(end - origin));
        return {name, code: outcome, message: times};
      });
    },
    stop() {
      stopping = true;
      shutdown ??= (async () => {
        try { await (operation && observeStage('operation', () => operation)); } catch { /* The operation caller retains its first failure. */ }
        try { if (service) await observeStage('service-close', () => service.close()); } catch (error) { recordCleanupFailure(error); }
        try { if (deployment) await observeStage('deployment-close', () => deployment.close()); } catch (error) { recordCleanupFailure(error); }
        // A createRuntime/graph failure may have acquired nothing returnable.
        // A prior cleanup failure stays a failure even if this stop is a no-op.
        try { if (runtime) await observeStage('runtime-stop', () => runtime.stop()); } catch (error) { recordCleanupFailure(error); }
        state = 'stopped';
        if (failures.length) throw new AggregateError(failures, 'Demo node cleanup incomplete');
      })();
      // Publish the shutdown receipt before signalling a possibly reentrant listener.
      installController?.abort(installStopReason);
      return shutdown;
    },
  };
}
