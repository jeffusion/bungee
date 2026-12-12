import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { UpdateController } from '../../../core/src/updates/controller';
import { assertNoUpdate, installedExecutable, selectedVersion } from '../../../core/src/updates/installation';
import { compareVersions, UpdateError } from '../../../core/src/updates/release';

type VersionSelection = { state: 'missing' } | { state: 'invalid' } | { state: 'selected'; version: string };

function readSelectedVersionState(root: string): VersionSelection {
  try { lstatSync(join(root, 'version.txt')); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'invalid' }; }
  try {
    const version = selectedVersion(root);
    return version === null ? { state: 'invalid' } : { state: 'selected', version };
  } catch { return { state: 'invalid' }; }
}

function resolveInstalledBinary(root: string, selection: Exclude<VersionSelection, { state: 'missing' }>): string {
  if (selection.state === 'invalid') {
    throw new Error('Installed Bungee version metadata is invalid or unreadable. Inspect version.txt and directory permissions in your Bungee install root.');
  }
  try { return installedExecutable(root, selection.version); }
  catch { throw new Error('Installed Bungee runtime is missing or incomplete. Run bungee upgrade --force to reinstall.'); }
}

export class BinaryManager {
  static get root(): string { return process.env.BUNGEE_INSTALL_ROOT ?? join(homedir(), '.bungee'); }

  static async ensureBinary(): Promise<string> {
    assertNoUpdate(this.root);
    const selection = readSelectedVersionState(this.root);
    if (selection.state === 'missing') throw new Error('Bungee runtime is not installed. Run bungee init first.');
    return resolveInstalledBinary(this.root, selection);
  }

  static async ensureInstalled(options: Readonly<{ http?: typeof fetch }> = {}): Promise<string> {
    assertNoUpdate(this.root);
    const selection = readSelectedVersionState(this.root);
    if (selection.state !== 'missing') return resolveInstalledBinary(this.root, selection);
    await this.installLatest({ http: options.http, announceStopped: false, requireUninstalled: true });
    return installedExecutable(this.root);
  }

  static async upgrade(options: Readonly<{ force?: boolean; http?: typeof fetch }> = {}): Promise<void> {
    await this.installLatest({ ...options, announceStopped: true, requireUninstalled: false });
  }

  private static async installLatest(options: Readonly<{ force?: boolean; http?: typeof fetch; announceStopped: boolean; requireUninstalled: boolean }>): Promise<void> {
    const root = this.root;
    const version = options.requireUninstalled ? '0.0.0' : selectedVersion(root) ?? '0.0.0';
    const updates = new UpdateController({ version, root, compiled: false, offline: true, http: options.http,
      admit: async () => {
        if (existsSync(join(root, 'run', 'daemon.json'))) throw new UpdateError('update_busy', 409);
        // The release lookup ran before taking the lock; a concurrent install may have finished.
        if (options.requireUninstalled && readSelectedVersionState(root).state !== 'missing') throw new UpdateError('version_conflict', 409);
      } });
    const cancel = () => updates.cancel();
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
    try {
      await updates.check();
      const status = updates.status();
      if (status.check_error || !status.latest) throw new Error(status.check_error ?? 'release_check_failed');
      if (compareVersions(status.latest.version, version) < 0 || (status.latest.version === version && !options.force)) {
        console.log(`Bungee ${version} is already installed.`); return;
      }
      console.log(`Installing Bungee ${status.latest.version}...`);
      await updates.request({ operation_id: randomUUID(), current_version: version, target_version: status.latest.version, force: options.force });
      const result = (await updates.wait()).operation;
      if (result?.phase !== 'succeeded') throw new Error(result?.error ?? 'result_unknown');
      const message = `Installed Bungee ${result.target_version}.`;
      console.log(options.announceStopped ? `${message} The stopped instance was not started.` : message);
    } finally {
      await updates.wait();
      process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    }
  }
}
