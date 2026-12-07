import {writeDemoDiagnostic} from './demo-diagnostics.js';
// Private owned entry; imports only public Lagrange and Images composition.
import {readFile} from 'node:fs/promises';
import {writeFileSync, renameSync} from 'node:fs';
import {createInstallProgress} from './yaxo-install-progress.js';
import {join} from 'node:path';
import {createDevelopmentDeployment} from './deployment.js';
import {validateRuntimeSelection} from './runtime-selection.js';
import {createImageReadService} from '../../hosts/image-read-service/server.js';
import {createDemoNodeLifecycle} from './demo-node-lifecycle.js';
import {serveDemoWorker} from './demo-worker-protocol.js';

serveDemoWorker({writeDiagnostic: writeDemoDiagnostic, async initialize() {
  const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const selection = validateRuntimeSelection(config.selection);
  const deploymentSelection = validateRuntimeSelection(config.deployment?.selection);
  if (JSON.stringify(selection) !== JSON.stringify(deploymentSelection)) {
    throw new Error('Worker and deployment runtime selections disagree');
  }
  const {createEmbeddedLagrange} = await import(selection.specifier);
  if (typeof createEmbeddedLagrange !== 'function') throw new Error('Public Lagrange runtime factory is unavailable');
  const recordProgress = createInstallProgress(value => {
    const progressPath = join(config.evidenceDirectory, 'yaxo-stage');
    writeFileSync(progressPath + '.next', value, {mode: 0o600});
    renameSync(progressPath + '.next', progressPath);
  });
  return createDemoNodeLifecycle({configuration: config.node.configuration,
    role: config.node.role, createRuntime: createEmbeddedLagrange, evidenceDirectory: config.evidenceDirectory,
    createDeployment: (runtime, cleanupFailure, signal) => createDevelopmentDeployment(
      {...config.deployment, selection}, {lagrangeRuntime: runtime, cleanupFailure, signal,
        ...(config.deployment.application === 'yaxo' ? {stage: recordProgress} : {})}),
    createService: createImageReadService});
}});
