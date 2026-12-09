#!/usr/bin/env bun

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { getAssetName } from '../../packages/core/src/updates/names';
import { buildExternalPlugins } from './build-external-plugins';

const ROOT = resolve(import.meta.dir, '../..');
const BIN_DIR = join(ROOT, 'bin');
const MAIN_SOURCE = join(ROOT, 'packages/core/dist/main.js');
const STORAGE_WORKERS = ['config-storage-worker.js','plugin-state-worker.js','observability-worker.js'].map(name=>join(ROOT,'packages/core/dist',name));
const BUILT_PLUGINS = join(ROOT, 'packages/core/dist/plugins');

const TARGETS = [
  { binaryName: 'bungee-linux', target: 'bun-linux-x64-baseline' },
  { binaryName: 'bungee-linux-arm64', target: 'bun-linux-arm64' },
  { binaryName: 'bungee-linux-musl', target: 'bun-linux-x64-musl-baseline' },
  { binaryName: 'bungee-linux-arm64-musl', target: 'bun-linux-arm64-musl' },
  { binaryName: 'bungee-macos', target: 'bun-darwin-x64' },
  { binaryName: 'bungee-macos-arm64', target: 'bun-darwin-arm64' },
] as const;

export type BinaryArchiveOptions = {
  readonly binaryPath: string;
  readonly pluginsDirectory: string;
  readonly archivePath: string;
  readonly binaryName: string;
};

export function selectBinaryTargets(args: readonly string[]): readonly (typeof TARGETS)[number][] {
  if (args.length === 0) return TARGETS;
  if (args.length !== 2 || args[0] !== '--target') {
    throw new Error('Usage: build-binaries.ts [--target <binaryName>]');
  }
  const target = TARGETS.find(target => target.binaryName === args[1]);
  if (!target) throw new Error(`Unknown binary target: ${args[1]}`);
  return [target];
}

export function compileBinaryArgs(target: (typeof TARGETS)[number], binaryPath: string): readonly string[] {
  return [
    process.execPath, 'build', '--compile', '--no-compile-autoload-dotenv', '--minify', `--target=${target.target}`,
    MAIN_SOURCE, ...STORAGE_WORKERS, '--outfile', binaryPath,
  ];
}

async function run(command: readonly string[], cwd?: string): Promise<void> {
  const process = Bun.spawn([...command], { cwd, stdout: 'inherit', stderr: 'inherit' });
  const exitCode = await process.exited;
  if (exitCode !== 0) throw new Error(`${command[0]} exited with code ${exitCode}`);
}

export async function createBinaryArchive(options: BinaryArchiveOptions): Promise<void> {
  if (basename(options.binaryPath) !== options.binaryName) {
    throw new Error('Binary path name does not match archive contract');
  }
  const staging = mkdtempSync(join(import.meta.dir, '.binary-archive-'));
  try {
    cpSync(options.binaryPath, join(staging, options.binaryName));
    cpSync(options.pluginsDirectory, join(staging, 'plugins'), { recursive: true });
    rmSync(options.archivePath, { force: true });
    await run(['tar', '-czf', options.archivePath, '-C', staging, options.binaryName, 'plugins']);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function buildBinaries(args: readonly string[] = []): Promise<void> {
  const targets = selectBinaryTargets(args);
  mkdirSync(BIN_DIR, { recursive: true });
  for (const target of targets) rmSync(join(BIN_DIR, target.binaryName), { force: true });
  await run([process.execPath, 'packages/core/scripts/build.ts'], ROOT);
  await buildExternalPlugins();
  if (!existsSync(BUILT_PLUGINS)) throw new Error('Built plugin directory is missing');
  for (const target of targets) {
    const staging = mkdtempSync(join(BIN_DIR, '.binary-build-'));
    try {
      const binaryPath = join(staging, target.binaryName);
      console.log(`Building ${target.binaryName} (${target.target})...`);
      await run(compileBinaryArgs(target, binaryPath), ROOT);
      await createBinaryArchive({
        binaryPath,
        pluginsDirectory: BUILT_PLUGINS,
        archivePath: join(BIN_DIR, getAssetName(target.binaryName)),
        binaryName: target.binaryName,
      });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  console.log(`Binary archives written to ${BIN_DIR}`);
}

if (import.meta.main) await buildBinaries(process.argv.slice(2));
