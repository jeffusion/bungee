import { randomUUID } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import type { RedactionCatalog } from '@jeffusion/bungee-types';
import { compileRedactionRules, DEFAULT_REDACTION_REPLACEMENT, resolveRedactionRules, type CompiledRedactionRule } from '@jeffusion/bungee-types/redaction';
import { logger } from '../logger';
import { cleanupDatedLogFiles, LOG_RETENTION_DAY_MS } from './dated-log-files';
import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';
import type { JsonValue } from '../gateway/request-log-contracts';
import { bodyResources } from '../gateway/body-resources';
import { isLogJson, redactBodyStream, RedactionHits, redactionRuleName, retainedLogContentSize, serializeLogContent } from './body-log-redaction';
import type { LogRedactionEvidence } from './body-log-redaction';

export interface BodyStorageConfig {
  enabled: boolean;
  maxSize: number;      // 最大大小（字节）
  retentionDays: number; // 保留天数
  /** Global catalog; only the rules referenced by logRuleIds redact persisted bodies. */
  redaction?: RedactionCatalog;
  /** Configuration revision stored with each body's redaction evidence. */
  revision?: number;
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
  /** Rules, their catalog names and the revision in effect together; a stream keeps the binding it started with. */
  private logBinding: { rules: CompiledRedactionRule[] | null; names: ReadonlyMap<string, string>; revision?: number; invalid: boolean } =
    { rules: null, names: new Map(), invalid: false };

  constructor(
    config: Partial<BodyStorageConfig> = {},
    bodiesDir: string = path.resolve(process.cwd(), 'logs', 'bodies')
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.bodiesDir = bodiesDir;
    this.compileLogRules();
  }

  /** Log rules never apply a configured replacement: a fixed mask cannot echo matched content. */
  private compileLogRules(): void {
    const catalog = this.config.redaction;
    const selected = catalog && resolveRedactionRules(catalog, catalog.logRuleIds);
    const rules = selected ? compileRedactionRules(selected.map(rule => ({ ...rule, replacement: DEFAULT_REDACTION_REPLACEMENT }))) : null;
    const names = new Map<string, string>();
    for (const rule of selected ?? []) {
      const name = redactionRuleName(rule.name);
      if (name !== undefined) names.set(rule.id, name);
    }
    // Referenced rules that cannot be resolved or compiled suspend body logging: built-in masking alone must never store a body.
    const invalid = !!catalog && (!Array.isArray(catalog.logRuleIds) || catalog.logRuleIds.length > 0) && !rules;
    this.logBinding = { rules, names, ...(this.config.revision === undefined ? {} : { revision: this.config.revision }), invalid };
    if (invalid) logger.error({ rules: catalog!.logRuleIds?.length }, 'Log redaction rules cannot be compiled; body logging is suspended');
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
      // Object values have their sensitive fields masked here, before the streaming writer tokenizes them.
      const evidence = new RedactionHits(typeof body !== 'string');
      const raw = typeof body === 'string' ? body : serializeLogContent(body, evidence.record.bind(evidence));
      const format = raw !== '' && typeof body === 'string' && !await isLogJson(body) ? 'text' : undefined;
      try {
        // An empty value is stored as the empty JSON string; an empty stream still stores nothing.
        return await this.saveStream(requestId, [raw === '' ? '""' : raw], type, isErrorResponse ? Number.MAX_SAFE_INTEGER : this.config.maxSize,
          Promise.resolve(), new AbortController().signal, format, evidence);
      } catch (error) {
        // A body beyond the configured size is skipped; error responses are not size limited.
        if (isErrorResponse || !(error instanceof BodyProcessingError) || error.status !== 413) throw error;
        logger.debug(
          { requestId, size: raw.length, maxSize: this.config.maxSize },
          'Body exceeds max size, skipping storage'
        );
        return null;
      }
    } catch {
      logger.error({ requestId }, 'Failed to save body');
      return null;
    } finally { lease.dispose(); }
  }

  /** Persist a JSON or text value in an envelope that carries its bounded redaction evidence. */
  async saveStream(requestId: string, chunks: AsyncIterable<string> | Iterable<string>, type: BodyType,
    maxBytes: number, completed: Promise<void>, signal: AbortSignal, format?: 'text' | 'canonical',
    evidence = new RedactionHits()): Promise<string | null> {
    if (!this.config.enabled) return null;
    const binding = this.logBinding;
    if (binding.invalid) throw new Error('body_log_redaction_rules_invalid');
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
      for await (const chunk of redactBodyStream(chunks, maxBytes, signal, format,
        { rules: binding.rules ?? undefined, evidence, canonical: format === 'canonical' })) {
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
      await write(buffered + (format === 'text' ? '"' : '') + `,"redaction":${JSON.stringify(evidence.snapshot(binding.revision, binding.names))}}`);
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
  async load(bodyId: string): Promise<{ found: true; value: JsonValue; redaction?: LogRedactionEvidence } | { found: false }> {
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
        const { redaction } = envelope;
        if (redaction !== undefined && (typeof redaction !== 'object' || redaction === null
          || !Array.isArray(redaction.hits) || typeof redaction.truncated !== 'boolean'
          || redaction.revision !== undefined && typeof redaction.revision !== 'number')) throw new Error('body_storage_redaction_invalid');
        return { found: true, value: envelope.content, ...(redaction === undefined ? {} : { redaction }) };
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
  cleanup(cutoffTime = Date.now() - this.config.retentionDays * LOG_RETENTION_DAY_MS, signal?: AbortSignal): Promise<{ deletedDirs: number; deletedFiles: number }> {
    return cleanupDatedLogFiles(this.bodiesDir, cutoffTime, 'body', signal);
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<BodyStorageConfig>): void {
    this.config = { ...this.config, ...config };
    this.compileLogRules();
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
