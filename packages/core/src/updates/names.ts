import { existsSync } from 'node:fs';
import { arch, platform } from 'node:os';

export type LinuxLibc = 'glibc' | 'musl';

export type BinaryName =
  | 'bungee-linux'
  | 'bungee-linux-arm64'
  | 'bungee-linux-musl'
  | 'bungee-linux-arm64-musl'
  | 'bungee-macos'
  | 'bungee-macos-arm64'
  | 'bungee-windows.exe';

const ASSET_NAMES: Readonly<Record<BinaryName, string>> = {
  'bungee-linux': 'bungee-linux.tar.gz',
  'bungee-linux-arm64': 'bungee-linux-arm64.tar.gz',
  'bungee-linux-musl': 'bungee-linux-musl.tar.gz',
  'bungee-linux-arm64-musl': 'bungee-linux-arm64-musl.tar.gz',
  'bungee-macos': 'bungee-macos.tar.gz',
  'bungee-macos-arm64': 'bungee-macos-arm64.tar.gz',
  'bungee-windows.exe': 'bungee-windows.exe.tar.gz',
};

function readGlibcVersionRuntime(): string | undefined {
  try {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
    const version = report?.header?.glibcVersionRuntime;
    return typeof version === 'string' && version.length > 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

export function detectLinuxLibc(
  architecture: string = arch(),
  hasFile: (path: string) => boolean = existsSync,
  glibcVersion: string | undefined = readGlibcVersionRuntime(),
): LinuxLibc {
  if (glibcVersion) return 'glibc';
  const muslArch = architecture === 'arm64' ? 'aarch64' : architecture === 'x64' ? 'x86_64' : null;
  if (muslArch !== null && (hasFile(`/lib/ld-musl-${muslArch}.so.1`) || hasFile(`/lib/libc.musl-${muslArch}.so.1`))) return 'musl';
  return 'glibc';
}

export function getBinaryName(
  platformName: NodeJS.Platform = platform(),
  architecture: string = arch(),
  linuxLibc?: LinuxLibc,
): BinaryName {
  if (platformName === 'darwin' && architecture === 'arm64') return 'bungee-macos-arm64';
  if (platformName === 'darwin' && architecture === 'x64') return 'bungee-macos';
  if (platformName === 'linux' && (architecture === 'x64' || architecture === 'arm64')) {
    const libc = linuxLibc ?? (platformName === platform() ? detectLinuxLibc(architecture) : 'glibc');
    if (architecture === 'arm64') return libc === 'musl' ? 'bungee-linux-arm64-musl' : 'bungee-linux-arm64';
    return libc === 'musl' ? 'bungee-linux-musl' : 'bungee-linux';
  }
  if (platformName === 'win32' && architecture === 'x64') return 'bungee-windows.exe';
  throw new Error(`Unsupported platform: ${platformName}-${architecture}`);
}

export function getAssetName(binaryName: BinaryName = getBinaryName()): string {
  return ASSET_NAMES[binaryName];
}
