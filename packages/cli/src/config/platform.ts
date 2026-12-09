export function isSupportedLocalPlatform(platform = process.platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

export function assertSupportedLocalPlatform(platform = process.platform): void {
  if (!isSupportedLocalPlatform(platform)) {
    throw new Error(`Bungee local runtime commands only support Linux and macOS (current platform: ${platform}).`);
  }
}
