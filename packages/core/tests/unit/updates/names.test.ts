import { describe, expect, test } from 'bun:test';
import { detectLinuxLibc, getAssetName, getBinaryName } from '../../../src/updates/names';

describe('binary release names', () => {
  test('maps every supported target to its archive asset', () => {
    // Given
    const targets = [
      ['linux', 'x64', 'glibc', 'bungee-linux.tar.gz'],
      ['linux', 'arm64', 'glibc', 'bungee-linux-arm64.tar.gz'],
      ['linux', 'x64', 'musl', 'bungee-linux-musl.tar.gz'],
      ['linux', 'arm64', 'musl', 'bungee-linux-arm64-musl.tar.gz'],
      ['darwin', 'x64', undefined, 'bungee-macos.tar.gz'],
      ['darwin', 'arm64', undefined, 'bungee-macos-arm64.tar.gz'],
    ] as const;

    // When / Then
    for (const [platform, architecture, libc, asset] of targets) {
      expect(getAssetName(getBinaryName(platform, architecture, libc))).toBe(asset);
    }
  });

  test('rejects Windows as an unsupported native target', () => {
    expect(() => getBinaryName('win32', 'x64')).toThrow('Unsupported platform: win32-x64');
  });

  test('uses the running glibc version before looking for correctly named musl loaders', () => {
    const x64Loader = (path: string) => path === '/lib/ld-musl-x86_64.so.1';
    const arm64Libc = (path: string) => path === '/lib/libc.musl-aarch64.so.1';
    expect(detectLinuxLibc('x64', x64Loader, '2.41')).toBe('glibc');
    expect(detectLinuxLibc('x64', x64Loader, '')).toBe('musl');
    expect(detectLinuxLibc('arm64', arm64Libc, '')).toBe('musl');
    expect(detectLinuxLibc('arm64', x64Loader, '')).toBe('glibc');
  });
});
