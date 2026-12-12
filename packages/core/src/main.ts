#!/usr/bin/env bun

import dotenv from 'dotenv';
import { initializeConfigurationDatabase } from './master-runtime/initialize-configuration';
export { initializeConfigurationDatabase };
export type * from './gateway/plugin';
import { recoverOffline, recoverOfflineAction, readRecoveryInput } from './master-runtime/offline-recovery';
export { recoverOffline };
import { serializeErrorChain } from './master-runtime/error-chain';
import { clearDaemonBootstrapEnvironment, DaemonBootstrapError } from './daemon-control/bootstrap';
import { parseDaemonBootMarker } from './daemon-control/launch-identity';
import { CORE_HOST_VERSION } from './core-version';
import { assertNoUpdate, recordUpdateStartupFailure } from './updates/installation';

export interface ProcessRoleDependencies {
  startWorker(): Promise<unknown>;
  startMaster(bootNonce?: string | null): Promise<unknown>;
  startIngress?(): Promise<unknown>;
}

let activeIngressProcess: unknown;

export class ProcessRoleError extends Error {
  readonly name = 'ProcessRoleError';

  constructor(
    readonly code: 'invalid_role',
    readonly role: string,
  ) {
    super(`unsupported process role: ${JSON.stringify(role)}`);
  }
}

const PRODUCTION_DEPENDENCIES: ProcessRoleDependencies = {
  async startWorker() {
    const { initializeGateway } = await import('./gateway/runtime');
    initializeGateway();
    const { startConfigWorkerProcess } = await import('./worker');
    await startConfigWorkerProcess();
  },
  async startMaster(bootNonce = null) {
    const { startMasterProcess } = await import('./master');
    if (bootNonce === null) await startMasterProcess();
    else await startMasterProcess(undefined, bootNonce);
  },
  async startIngress() {
    const { startIngressProcess } = await import('./ingress');
    activeIngressProcess = await startIngressProcess();
  },
};

export async function dispatchProcessRole(
  role: string,
  dependencies: ProcessRoleDependencies = PRODUCTION_DEPENDENCIES,
  bootNonce: string | null = null,
): Promise<void> {
  switch (role) {
    case 'worker':
      await dependencies.startWorker();
      return;
    case 'master':
      await dependencies.startMaster(bootNonce);
      return;
    case 'ingress':
      if (dependencies.startIngress === undefined) throw new ProcessRoleError('invalid_role', role);
      await dependencies.startIngress();
      return;
    default:
      throw new ProcessRoleError('invalid_role', role);
  }
}

export async function runMain(): Promise<void> {
  if (process.argv[2] === '--version' && process.argv.length === 3) { console.log(CORE_HOST_VERSION); return; }
  const role = process.env.BUNGEE_ROLE ?? 'master';
  if (role === 'master' && process.env.DAEMON_MODE !== 'true' && !process.env.BUNGEE_INSTALL_ROOT) dotenv.config();
  let bootNonce: string | null = null;
  try {
    const initIndex = process.argv.indexOf('--initialize-config');
    if (process.argv[2] === 'oauth-callback') {
      if (process.argv.length !== 3) throw new Error('Invalid callback arguments');
      const { oauthCallbackCommand } = await import('./oauth-callback');
      await oauthCallbackCommand();
    } else if (process.argv.includes('--prepare-runtime-upgrade')) {
      if (process.env.BUNGEE_INSTALL_ROOT) assertNoUpdate(process.env.BUNGEE_INSTALL_ROOT);
      const [command, path, flag, containerId, ...extra] = process.argv.slice(2);
      if (command !== '--prepare-runtime-upgrade' || !path || path.startsWith('--') || extra.length !== 0 ||
          (flag !== undefined && (flag !== '--stopped-docker-container' || !containerId))) {
        throw new Error('invalid_runtime_upgrade_arguments');
      }
      const { prepareRuntimeUpgrade, prepareStoppedDockerCutover } = await import('./master-runtime/runtime-upgrade');
      const result = containerId === undefined ? await prepareRuntimeUpgrade(path) : await prepareStoppedDockerCutover(path, containerId);
      console.log(JSON.stringify(result));
    } else if (process.argv.includes('--recover')) {
      if (process.env.BUNGEE_INSTALL_ROOT) assertNoUpdate(process.env.BUNGEE_INSTALL_ROOT);
      const args = process.argv.slice(2);
      if (args[0] !== '--recover' || !args[1] || args[1].startsWith('--')) throw new Error('invalid_recovery_arguments');
      if (args.length === 2) {
        console.log(JSON.stringify(await recoverOffline(args[1], await readRecoveryInput(process.stdin))));
      } else {
        if (args.length !== 6 || args[2] !== '--plugin' || !args[3] || args[4] !== '--action'
          || !args[5]) throw new Error('invalid_recovery_arguments');
        const result = await recoverOfflineAction(args[1], {plugin: args[3], action: args[5]});
        console.log(JSON.stringify(result));
      }
    } else if (process.argv.slice(2).some(arg => arg.startsWith('--recover'))) {
      throw new Error('invalid_recovery_arguments');
    } else if (initIndex >= 0) {
      if (process.env.BUNGEE_INSTALL_ROOT) assertNoUpdate(process.env.BUNGEE_INSTALL_ROOT);
      const configDbPath = process.argv[initIndex + 1];
      if (!configDbPath) throw new Error('Configuration database path is required');
      await initializeConfigurationDatabase({configDbPath});
      console.log('Configuration database initialized.');
    } else {
    const parsed = parseDaemonBootMarker(process.argv.slice(1));
    process.argv.splice(1, process.argv.length - 1, ...parsed.argv);
    bootNonce = parsed.bootNonce;
    await dispatchProcessRole(role, undefined, bootNonce);
    }
  } catch (error) {
    try { recordUpdateStartupFailure(process.env.BUNGEE_INSTALL_ROOT, process.env.BUNGEE_UPDATE_TOKEN); }
    catch { console.error('Update startup result could not be persisted.'); }
    if (process.argv[2] === 'oauth-callback') {
      console.error('OAuth callback capture failed or was cancelled. Check the local port and restart the login.');
      process.exitCode = 1;
    } else if (process.argv.slice(2).some(arg => arg.startsWith('--recover')) || process.argv.includes('--prepare-runtime-upgrade')) {
      console.error('Offline recovery failed; no recovery input is logged.');
      process.exitCode = 1;
    } else {
    clearDaemonBootstrapEnvironment();
    const { logger } = await import('./logger');
    logger.error({ error: serializeErrorChain(error) }, 'Process startup failed');
    // A daemon master that fails to start exits nonzero: its launcher polls for the exited
    // child and removes the launch record itself, instead of waiting for an armed record.
    if (role === 'master' && bootNonce === null && !(error instanceof DaemonBootstrapError) && !process.argv.includes('--initialize-config')) {
      const {keepStoppedProcessAlive} = await import('./master-runtime/stopped-process');
      keepStoppedProcessAlive();
    } else process.exitCode = 1;
    }
  }
}

if (import.meta.main) await runMain();
