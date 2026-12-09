import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileBinaryArgs, createBinaryArchive, selectBinaryTargets } from '../../../build/build-binaries';
import { parseTarListing } from '../../../../packages/core/src/updates/archive-installer';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('selectBinaryTargets', () => {
  test('keeps every release target by default and selects one explicit target', () => {
    const all = selectBinaryTargets([]);
    expect(all.map(target => target.binaryName)).toEqual([
      'bungee-linux', 'bungee-linux-arm64', 'bungee-linux-musl', 'bungee-linux-arm64-musl',
      'bungee-macos', 'bungee-macos-arm64',
    ]);
    for (const [name, bunTarget] of [
      ['bungee-linux', 'bun-linux-x64-baseline'],
      ['bungee-linux-musl', 'bun-linux-x64-musl-baseline'],
    ]) {
      const [target] = selectBinaryTargets(['--target', name]);
      const args = compileBinaryArgs(target!, name);
      expect(args).toContain(`--target=${bunTarget}`);
      expect(args).toContain('--no-compile-autoload-dotenv');
    }
    for (const target of all) expect(selectBinaryTargets(['--target', target.binaryName])).toEqual([target]);
  });

  test('rejects unknown targets and malformed options', () => {
    expect(() => selectBinaryTargets(['--target', 'bungee-windows.exe'])).toThrow('Unknown binary target');
    for (const args of [['--target', 'linux'], ['--target'], ['bungee-linux'], ['--target', 'bungee-linux', '--force']]) {
      expect(() => selectBinaryTargets(args)).toThrow();
    }
  });
});

describe('createBinaryArchive', () => {
  test('packages only the executable and built plugin artifacts', async () => {
    // Given
    const root = mkdtempSync(join(tmpdir(), 'bungee-binary-archive-'));
    roots.push(root);
    const binaryName = 'bungee-linux';
    const binaryPath = join(root, binaryName);
    const pluginsDirectory = join(root, 'built-plugins');
    const pluginDirectory = join(pluginsDirectory, 'example');
    const archivePath = join(root, `${binaryName}.tar.gz`);
    mkdirSync(pluginDirectory, { recursive: true });
    writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n');
    chmodSync(binaryPath, 0o755);
    writeFileSync(join(pluginDirectory, 'index.js'), 'export default {};');
    writeFileSync(join(pluginDirectory, 'manifest.json'), '{"name":"example"}');

    // When
    await createBinaryArchive({ binaryPath, pluginsDirectory, archivePath, binaryName });

    // Then
    const listing = Bun.spawnSync(['tar', '-tzf', archivePath]);
    expect(listing.exitCode).toBe(0);
    expect(parseTarListing(listing.stdout.toString()).sort()).toEqual([
      binaryName,
      'plugins/',
      'plugins/example/',
      'plugins/example/index.js',
      'plugins/example/manifest.json',
    ]);
  });
});
