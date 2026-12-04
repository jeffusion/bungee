import { promises as files } from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';

export const LOG_RETENTION_DAY_MS = 24 * 60 * 60 * 1000;

async function verifyCanonicalPath(directory: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (await files.realpath(directory) !== directory) throw new Error('Log cleanup path changed');
  signal?.throwIfAborted();
}

async function removeDirectory(directory: string, signal?: AbortSignal): Promise<number> {
  await verifyCanonicalPath(directory, signal);
  signal?.throwIfAborted();
  const entries = await files.readdir(directory, { withFileTypes: true });
  let deleted = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      deleted += await removeDirectory(target, signal);
    } else {
      await files.unlink(target);
      deleted++;
    }
  }
  await verifyCanonicalPath(directory, signal);
  signal?.throwIfAborted();
  await files.rmdir(directory);
  signal?.throwIfAborted();
  return deleted;
}

export async function cleanupDatedLogFiles(
  directory: string,
  cutoffTime: number,
  storage: 'body' | 'header',
  signal?: AbortSignal,
): Promise<{ deletedDirs: number; deletedFiles: number }> {
  signal?.throwIfAborted();
  const cutoffDate = new Date(Math.floor(cutoffTime));
  cutoffDate.setUTCHours(0, 0, 0, 0);
  const result = { deletedDirs: 0, deletedFiles: 0 };
  let root: string;
  try {
    const stat = await files.lstat(directory, { bigint: true });
    signal?.throwIfAborted();
    if (!stat.isDirectory()) {
      logger.warn({ directory, storage }, 'Skipping log cleanup: root is not a real directory');
      return result;
    }
    root = await files.realpath(directory);
    signal?.throwIfAborted();
    const canonical = await files.lstat(root, { bigint: true });
    if (!canonical.isDirectory() || canonical.dev !== stat.dev || canonical.ino !== stat.ino) {
      throw new Error('Log cleanup root changed');
    }
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ error, directory, storage }, 'Skipping log cleanup: root cannot be verified');
    }
    return result;
  }

  try {
    const entries = await files.readdir(root, { withFileTypes: true });
    let scanned = 0;
    for (const entry of entries) {
      if (++scanned % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      signal?.throwIfAborted();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
      const date = new Date(entry.name);
      if (!(date < cutoffDate) || date.toISOString().slice(0, 10) !== entry.name) continue;

      const candidate = path.join(root, entry.name);
      if (!entry.isDirectory()) {
        logger.warn({ directory: candidate, storage }, 'Skipping log cleanup entry: not a real directory');
        continue;
      }
      try {
        result.deletedFiles += await removeDirectory(candidate, signal);
        result.deletedDirs++;
      } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, directory: candidate, storage }, 'Skipping log cleanup entry after verification failure');
      }
    }
    signal?.throwIfAborted();
    logger.info({ ...result, cutoffTime, storage }, 'Log file cleanup completed');
  } catch (error) {
    signal?.throwIfAborted();
    logger.warn({ error, directory, storage }, 'Log file cleanup skipped after verification failure');
  }
  return result;
}
