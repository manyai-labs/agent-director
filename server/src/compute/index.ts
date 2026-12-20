import { env } from '../env.js';
import { DockerComputeProvider } from './docker.js';
import { E2BDesktopProvider, hasE2b } from './e2b.js';
import type { ComputeProvider } from './types.js';

export { DockerComputeProvider, attachCdpRelay, dockerVncSocketFor, workspaceDirFor } from './docker.js';
export { E2BDesktopProvider, hasE2b } from './e2b.js';
export type { ComputeProvider, ComputeTier, SandboxHandle } from './types.js';

let dockerInstance: DockerComputeProvider | null = null;
let e2bInstance: E2BDesktopProvider | null = null;

/** Active compute provider (`docker | e2b` only; Orgo retired and CUA deferred). */
export function activeComputeProvider(): ComputeProvider | null {
  if (env.computeProvider === 'docker') {
    if (!dockerInstance) dockerInstance = new DockerComputeProvider();
    return dockerInstance;
  }
  if (env.computeProvider === 'e2b' && hasE2b()) {
    if (!e2bInstance) e2bInstance = new E2BDesktopProvider();
    return e2bInstance;
  }
  return null;
}
