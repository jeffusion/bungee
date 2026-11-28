import { randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import { logger } from '../logger';
import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';
import type { JsonValue } from '../gateway/request-log-contracts';
import { bodyResources } from '../gateway/body-resources';
import { isLogJson, redactBodyStream, retainedLogContentSize, serializeLogContent } from './body-log-redaction';

export interface BodyStorageConfig {
  enabled: boolean;
  maxSize: number;      // 最大大小（字节）
  retentionDays: number; // 保留天数
}

const BODY_TYPES = ['original-request', 'request', 'response'] as const;
type BodyType = typeof BODY_TYPES[number];

const DEFAULT_CONFIG: BodyStorageConfig = {
  enabled: true,
  maxSize: DEFAULT_BODY_LOG_MAX_BYTES,
  retentionDays: 1,     // 1 天
};

/**
 * Body 存储管理器
 *
 * 特性：
 * - 按日期分层存储（logs/bodies/YYYY-MM-DD/）
 * - 大小限制检查
 * - 提供按日期清理能力（由 Master 调度）
 */
export class BodyStorageManager {
  private config: BodyStorageConfig;
  private readonly bodiesDir: string;

  constructor(
    config: Partial<BodyStorageConfig> = {},
    bodiesDir: string = path.resolve(process.cwd(), 'logs', 'bodies')
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.bodiesDir = bodiesDir;
  }

  /**
   * 保存 body 内容
   * @param requestId 请求 ID
   * @param body body 内容
   * @param type body 类型（request/response）
   * @param isErrorResponse 是否是错误响应（错误响应不受大小限制）
   * @returns body ID（如果保存成功），或 null
   */
  async save(
    requestId: string,
    body: any,
    type: 'request' | 'response' | 'original-request',
    isErrorResponse: boolean = false
  ): Promise<string | null> {
    if (!this.config.enabled) {
      return null;
    }

    const lease = new BodyBufferLease(true, true);
    try {
      if (typeof body === 'string') lease.add(body.length * 4 + 64);
      else lease.add(retainedLogContentSize(body, bodyResources.loggerMemoryBytes));
      const raw = typeof body === 'string' ? body : serializeLogContent(body);

      // 检查大小（错误响应不受大小限制）
      if (!isErrorResponse && Buffer.byteLength(raw) > this.config.maxSize) {
        logger.debug(
          { requestId, size: raw.length, maxSize: this.config.maxSize },
          'Body exceeds max size, skipping storage'
        );
        return null;
      }
      const format = typeof body === 'string' && !await isLogJson(body) ? 'text' : undefined;
      const parts: string[] = [];
      let length = 0;
      const maxBytes = isErrorResponse ? Number.MAX_SAFE_INTEGER : this.config.maxSize;
      for await (const part of redactBodyStream([raw], maxBytes, new AbortController().signal, format)) {
        lease.add(part.length * 2 + 64);
        parts.push(part);
        length += part.length;
      }
      lease.add(length * 2 + 64);
      const bodyStr = parts.join('');
      if (!isErrorResponse && Buffer.byteLength(bodyStr) > this.config.maxSize) return null;

      // 生成 body ID
      const dateStr = this.getDateString();
      const bodyId = `${dateStr}/${type}-${requestId}`;
      const filePath = this.getBodyFilePath(bodyId);
      if (filePath === null) return null;

      // 确保日期目录存在
      const dateDir = path.dirname(filePath);
      if (!this.ensureSafeDirectory(dateDir) || !this.isSafeRegularFile(filePath)) return null;

      // 写入文件
      await fs.promises.writeFile(filePath, bodyStr, 'utf-8');

      return bodyId;
    } catch {
      logger.error({ requestId }, 'Failed to save body');
      return null;
    } finally { lease.dispose(); }
  }

  /** Persist an JSON or text value without retaining it in memory. */
  async saveStream(requestId: string, chunks: AsyncIterable<string> | Iterable<string>, type: BodyType,
    maxBytes: number, completed: Promise<void>, signal: AbortSignal, format?: 'text'): Promise<string | null> {
    if (!this.config.enabled) return null;
    const bodyId = `${this.getDateString()}/${type}-${requestId}.stream`;
    const filePath = this.getBodyFilePath(bodyId);
    if (!filePath) throw new Error('body_log_storage_failed');
    const temporary = `${filePath}.${randomUUID()}.part`;
    let file: fs.promises.FileHandle | undefined;
    let created = false;
    let renamed = false;
    let committed = false;
    let bytes = 0;
    let buffered = '';
    const write = async (chunk: string) => {
      try { await file!.writeFile(chunk); }
      catch { throw new Error('body_log_storage_failed'); }
    };
    try {
      for await (const chunk of redactBodyStream(chunks, maxBytes, signal, format)) {
        signal.throwIfAborted();
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) throw new BodyProcessingError(413, 'body_log_too_large');
        if (!file) {
          if (!this.ensureSafeDirectory(path.dirname(filePath)) || !this.isSafeRegularFile(filePath)) {
            throw new Error('body_log_storage_failed');
          }
          try { file = await fs.promises.open(temporary, 'wx', 0o600); }
          catch { throw new Error('body_log_storage_failed'); }
          created = true;
          buffered = `{"bodyId":${JSON.stringify(bodyId)},"content":${format === 'text' ? '"' : ''}`;
        }
        buffered += format === 'text' ? JSON.stringify(chunk).slice(1, -1) : chunk;
        if (buffered.length >= 64 * 1024) {
          await write(buffered);
          buffered = '';
        }
      }
      if (!file) return null;
      await completed;
      signal.throwIfAborted();
      await write(buffered + (format === 'text' ? '"}' : '}'));
      try {
        await file.close();
        file = undefined;
        signal.throwIfAborted();
        await fs.promises.rename(temporary, filePath);
        renamed = true;
        signal.throwIfAborted();
        committed = true;
        return bodyId;
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error('body_log_storage_failed');
      }
    } finally {
      if (file) await file.close().catch(() => undefined);
      if (created && !committed) await fs.promises.rm(renamed ? filePath : temporary, { force: true }).catch(() => undefined);
    }
  }

  async openStream(bodyId: string): Promise<Blob | null> {
    if (!bodyId.endsWith('.stream')) return null;
    const filePath = this.getBodyFilePath(bodyId);
    if (!filePath || !await this.isSafePath(filePath)) return null;
    const file = Bun.file(filePath);
    return await file.exists() ? file : null;
  }

  /**
   * 读取 body 内容
   */
  async load(bodyId: string): Promise<{ found: true; value: JsonValue } | { found: false }> {
    try {
      const filePath = this.getBodyFilePath(bodyId);
      if (filePath === null || !(await this.isSafePath(filePath))) return { found: false };

      if (!fs.existsSync(filePath)) {
        return { found: false };
      }

      const content = await fs.promises.readFile(filePath, 'utf-8');
      if (bodyId.endsWith('.stream')) {
        const envelope=JSON.parse(content);
        if (!envelope || !Object.hasOwn(envelope,'content')) throw new Error('body_storage_content_missing');
        return { found: true, value: envelope.content };
      }

      // 尝试解析为 JSON
      try {
        return { found: true, value: JSON.parse(content) };
      } catch {
        // 如果不是 JSON，返回原始字符串
        return { found: true, value: content };
      }
    } catch (error) {
      logger.error({ error, bodyId }, 'Failed to load body');
      return { found: false };
    }
  }

  /**
   * 清理过期 body 数据
   */
  async cleanup(): Promise<{ deletedDirs: number; deletedFiles: number }> {
    const cutoffDate = new Date();
    cutoffDate.setUTCHours(0, 0, 0, 0);
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - this.config.retentionDays);

    let deletedDirs = 0;
    let deletedFiles = 0;

    try {
      let root: string;
      try {
        const stat = fs.lstatSync(this.bodiesDir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          logger.warn({ directory: this.bodiesDir }, 'Skipping body cleanup: root is not a real directory');
          return { deletedDirs, deletedFiles };
        }
        root = fs.realpathSync(this.bodiesDir);
      } catch (error: any) {
        if (error?.code === 'ENOENT') return { deletedDirs, deletedFiles };
        logger.warn({ error, directory: this.bodiesDir }, 'Skipping body cleanup: root cannot be verified');
        return { deletedDirs, deletedFiles };
      }

      const dirs = fs.readdirSync(this.bodiesDir);

      for (const dir of dirs) {
        // 只处理日期格式的目录
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dir)) {
          continue;
        }

        const dirDate = new Date(dir);
        if (dirDate < cutoffDate) {
          const dirPath = path.join(this.bodiesDir, dir);
          try {
            const stat = fs.lstatSync(dirPath);
            if (!stat.isDirectory() || stat.isSymbolicLink()) {
              logger.warn({ directory: dirPath }, 'Skipping body cleanup entry: not a real directory');
              continue;
            }
            const canonical = fs.realpathSync(dirPath);
            const relative = path.relative(root, canonical);
            if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
              logger.warn({ directory: dirPath, canonical }, 'Skipping body cleanup entry outside root');
              continue;
            }
            deletedFiles += fs.readdirSync(dirPath).length;
            // Threat model: lstat/realpath blocks observed symlinks and escapes. The OS can
            // still race this check before rmSync; failures are caught and the entry is skipped.
            fs.rmSync(dirPath, { recursive: true });
            deletedDirs++;
          } catch (error) {
            logger.warn({ error, directory: dirPath }, 'Skipping body cleanup entry after verification failure');
          }
        }
      }

      logger.info(
        { deletedDirs, deletedFiles, retentionDays: this.config.retentionDays },
        'Body cleanup completed'
      );

      return { deletedDirs, deletedFiles };
    } catch (error) {
      logger.warn({ error }, 'Body cleanup skipped after verification failure');
      return { deletedDirs, deletedFiles };
    }
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<BodyStorageConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 获取配置
   */
  getConfig(): BodyStorageConfig {
    return { ...this.config };
  }

  /**
   * 获取 body 文件路径
   */
  private getBodyFilePath(bodyId: string): string | null {
    if (/[\\\0]/.test(bodyId) || /%(?:2f|2e|5c|00)/i.test(bodyId)) return null;
    let decoded: string;
    try { decoded = decodeURIComponent(bodyId); }
    catch { return null; }
    if (decoded.includes('%') || /[\\\0]/.test(decoded) || decoded.includes('/../') || decoded.startsWith('../')
      || decoded.endsWith('/..') || decoded.split('/').some(segment => segment === '.' || segment === '..')) return null;
    const parts = decoded.split('/');
    if (parts.length !== 2 || !this.isDate(parts[0])) return null;
    const typeAndId = parts[1];
    const type = BODY_TYPES.find(candidate => typeAndId.startsWith(`${candidate}-`)) as BodyType | undefined;
    if (type === undefined) return null;
    const requestId = typeAndId.slice(type.length + 1);
    if (requestId.length === 0 || requestId === '.' || requestId === '..' || requestId.includes('/')) return null;
    const base = path.resolve(this.bodiesDir);
    const dateDir = path.resolve(base, parts[0]);
    const filePath = path.resolve(dateDir, `${type}-${requestId}.json`);
    if (dateDir !== base && !dateDir.startsWith(`${base}${path.sep}`)) return null;
    if (!filePath.startsWith(`${dateDir}${path.sep}`) || !filePath.startsWith(`${base}${path.sep}`)) return null;
    return filePath;
  }

  private isDate(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return date.getUTCFullYear() === Number(value.slice(0, 4))
      && date.getUTCMonth() + 1 === Number(value.slice(5, 7))
      && date.getUTCDate() === Number(value.slice(8, 10));
  }

  private isSafeDirectory(directory: string): boolean {
    const base = path.resolve(this.bodiesDir);
    const target = path.resolve(directory);
    if (target !== base && !target.startsWith(`${base}${path.sep}`)) return false;
    let current = path.parse(base).root;
    for (const segment of path.relative(current, target).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      } catch { return false; }
    }
    return true;
  }

  private ensureSafeDirectory(directory: string): boolean {
    const base = path.resolve(this.bodiesDir);
    const target = path.resolve(directory);
    if (target !== base && !target.startsWith(`${base}${path.sep}`)) return false;
    let current = path.parse(base).root;
    for (const segment of path.relative(current, target).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      } catch (error: any) {
        if (error?.code !== 'ENOENT') return false;
        try { fs.mkdirSync(current); }
        catch { return false; }
        try {
          const stat = fs.lstatSync(current);
          if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
        } catch { return false; }
      }
    }
    return true;
  }

  private isSafeRegularFile(filePath: string): boolean {
    try {
      const stat = fs.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch (error: any) {
      return error?.code === 'ENOENT';
    }
  }

  private async isSafePath(filePath: string): Promise<boolean> {
    const dateDir = path.dirname(filePath);
    if (!this.isSafeDirectory(dateDir)) return false;
    try {
      const stat = await fs.promises.lstat(filePath);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch (error: any) {
      return error?.code === 'ENOENT';
    }
  }

  /**
   * 获取日期字符串（YYYY-MM-DD）
   */
  private getDateString(): string {
    const now = new Date();
    return now.toISOString().split('T')[0];
  }
}
