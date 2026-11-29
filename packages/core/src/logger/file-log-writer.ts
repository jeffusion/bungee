import fs from 'fs';
import path from 'path';
import { finished } from 'node:stream/promises';
import type { LogEntry } from '../api/logs';
import type { AccessLogEntry } from './access-log-writer';

export type FileLogEntry = LogEntry | (AccessLogEntry & { recordKind: 'attempt' });
type QueuedLine = { line: string; bytes: number };
const MAX_RETAINED_BYTES = 64 * 1024 * 1024;

const releasedDataLoss = new WeakSet<object>();
export function isReleasedFileLogDataLoss(error: unknown): boolean {
  return typeof error === 'object' && error !== null && releasedDataLoss.has(error);
}

/**
 * 文件日志写入器（JSON Lines 格式）
 *
 * 特性：
 * - 异步批量写入
 * - JSON Lines 格式（每行一个 JSON）
 * - 自动按天 rotate
 * - 不阻塞请求处理
 */
export class FileLogWriter {
  private writeQueue: QueuedLine[] = [];
  private retainedBytes = 0;
  private inFlightFlush: Promise<void> | null = null;
  private flushInterval: Timer | null = null;
  private currentDate: string;
  private currentStream: fs.WriteStream | null = null;
  private readonly logsDir: string;
  private droppedEntries = 0;
  private closePromise: Promise<void> | null = null;
  private readonly streams = new Map<fs.WriteStream, Promise<void>>();
  private streamCloseFailure: unknown;
  private streamDataFailure: Error | undefined;
  private readonly streamDataErrors = new WeakSet<Error>();

  constructor(logsDir: string = path.resolve(process.cwd(), 'logs'), private readonly maxQueuedEntries = 4096) {
    this.logsDir = logsDir;
    this.currentDate = this.getDateString();
    this.ensureLogsDir();
    this.openLogFile();
    this.startFlushInterval();
  }

  /**
   * 异步写入日志（入队）
   */
  async write(entry: FileLogEntry): Promise<void> {
    if(this.closePromise)throw new Error('request_log_file_closed');
    if (entry.recordKind==='attempt' ? 'result' in entry : !('result' in entry) || entry.result.state==='running') throw new Error('request_log_file_record_invalid');
    if (this.writeQueue.length >= this.maxQueuedEntries) { this.droppedEntries++; return; }
    const { query: _query, ...fileEntry } = entry;
    const line = JSON.stringify(fileEntry) + '\n';
    const bytes = Buffer.byteLength(line);
    if (this.retainedBytes + bytes > MAX_RETAINED_BYTES) { this.droppedEntries++; return; }
    this.writeQueue.push({ line, bytes });
    this.retainedBytes += bytes;

    // 队列超过 100 条立即刷新
    if (this.writeQueue.length >= 100) {
      return this.flush();
    }
  }

  /**
   * 批量刷新到文件
   */
  async flush(): Promise<void> {
    if(this.closePromise)return this.closePromise;
    return this.flushPending();
  }

  private async flushPending(): Promise<void> {
    if (this.inFlightFlush) return this.inFlightFlush;
    if (this.writeQueue.length === 0) return;
    this.inFlightFlush = this.flushBatch(this.writeQueue.splice(0));
    try {
      await this.inFlightFlush;
    } finally {
      this.inFlightFlush = null;
    }
  }

  private async flushBatch(batch: QueuedLine[]): Promise<void> {
    let stream:fs.WriteStream|undefined;
    try {
      // 检查是否需要 rotate
      const currentDate = this.getDateString();
      if (currentDate !== this.currentDate) {
        await this.rotateLogFile();
      }

      // 批量写入
      const lines = batch.map(entry => entry.line).join('');

      stream = this.currentStream ?? this.openLogFile();
      await new Promise<void>((resolve, reject) => {
        stream!.write(lines, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      // Keep credit across splice and native write; only its callback confirms success.
      this.retainedBytes -= batch.reduce((sum, entry) => sum + entry.bytes, 0);
    } catch (error) {
      console.error('Failed to write file logs:', error);
      // 失败的日志重新入队
      const pending = batch.concat(this.writeQueue);
      this.droppedEntries += Math.max(0, pending.length - this.maxQueuedEntries);
      this.retainedBytes -= pending.slice(this.maxQueuedEntries).reduce((sum, entry) => sum + entry.bytes, 0);
      this.writeQueue = pending.slice(0, this.maxQueuedEntries);
      if(stream){
        const closed=stream.closed?Promise.resolve():new Promise<void>(resolve=>stream!.once('close',resolve));
        stream.destroy();
        await closed;
      }
      throw error;
    }
  }

  private reportDroppedEntries(): void {
    if (!this.droppedEntries) return;
    const dropped = this.droppedEntries;
    this.droppedEntries = 0;
    try { console.error('File access log queue lost entries:', dropped); }
    catch { /* reporting cannot alter flush or resource release */ }
  }

  /**
   * 定期刷新（每 5 秒）
   */
  private startFlushInterval() {
    this.flushInterval = setInterval(() => {
      this.reportDroppedEntries();
      this.flush().catch((error) => console.error('Background file log flush failed:', error));
    }, 5000);
  }

  /**
   * 日志文件 rotate
   */
  private async rotateLogFile(): Promise<void> {
    await this.endStream();

    // 更新日期并打开新文件
    this.currentDate = this.getDateString();
    this.openLogFile();
  }

  private async endStream():Promise<void>{
    const stream=this.currentStream;this.currentStream=null;
    if(!stream)return;
    const closed=stream.closed?Promise.resolve():new Promise<void>(resolve=>stream.once('close',resolve));
    const completion=finished(stream,{cleanup:true});
    let failure: unknown;
    try{
      await new Promise<void>((resolve,reject)=>{
        completion.then(resolve,reject);
        try{stream.end((error?:Error|null)=>{if(error)reject(error);});}catch(error){this.streamCloseFailure??=error;reject(error);}
      });
    }catch(error){
      failure=error;
    }finally{
      if(!stream.closed)stream.destroy();
      await closed;
      await completion.catch(()=>{});
    }
    if(failure!==undefined){
      if(!(failure instanceof Error) || !this.streamDataErrors.has(failure))this.streamCloseFailure??=failure;
      throw failure;
    }
  }

  /**
   * 打开日志文件
   */
  private openLogFile(): fs.WriteStream {
    const logFilePath = path.join(this.logsDir, `access-${this.currentDate}.log`);
    const stream = fs.createWriteStream(logFilePath, { flags: 'a' });
    this.streams.set(stream, new Promise<void>(resolve => stream.once('close', () => {
      this.streams.delete(stream);
      resolve();
    })));
    stream.on('error', (error: NodeJS.ErrnoException) => {
      // Only errors originating in file open/write are data failures; unknown sources remain fatal.
      if (error.syscall === 'open' || error.syscall === 'write') {
        this.streamDataErrors.add(error);
        this.streamDataFailure ??= error;
      } else this.streamCloseFailure ??= error;
      if (this.currentStream === stream) this.currentStream = null;
      console.error('File access log stream unavailable');
    });
    return this.currentStream = stream;
  }

  /**
   * 确保日志目录存在
   */
  private ensureLogsDir(): void {
    if (!fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  /**
   * 获取日期字符串（YYYY-MM-DD）
   */
  private getDateString(): string {
    const now = new Date();
    return now.toISOString().split('T')[0];
  }

  /**
   * 优雅关闭
   */
  close(): Promise<void> {
    if(this.closePromise)return this.closePromise;
    if (this.flushInterval) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }

    this.closePromise=(async()=>{
      let failure:unknown;
      try{await this.inFlightFlush;await this.flushPending();}catch(error){failure=error;}
      try{await this.endStream();}catch(error){failure=failure===undefined?error:new AggregateError([failure,error],'File log flush and stream close failed');}
      // Error listeners may detach a stream before its asynchronous close event.
      const closingStreams = [...this.streams];
      for(const [stream] of closingStreams)if(!stream.closed)stream.destroy();
      await Promise.all(closingStreams.map(([,closed])=>closed));
      if(this.streamCloseFailure!==undefined){
        if(failure===undefined)failure=this.streamCloseFailure;
        else if(failure!==this.streamCloseFailure)failure=new AggregateError([failure,this.streamCloseFailure],'File log data and stream close failed');
      }else{
        failure??=this.streamDataFailure;
        if(failure instanceof Error && this.streamDataErrors.has(failure) && this.flushInterval===null && this.streams.size===0)releasedDataLoss.add(failure);
      }
      if(failure!==undefined)throw failure;
    })().finally(() => this.reportDroppedEntries());
    return this.closePromise;
  }

  /**
   * 清理过期日志（保留指定天数）
   */
  async cleanup(retentionDays: number = 30): Promise<number> {
    const files = fs.readdirSync(this.logsDir);
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    let deletedCount = 0;

    for (const file of files) {
      if (!file.startsWith('access-') || !file.endsWith('.log')) {
        continue;
      }

      // 从文件名提取日期
      const dateMatch = file.match(/access-(\d{4}-\d{2}-\d{2})\.log/);
      if (!dateMatch) continue;

      const fileDate = new Date(dateMatch[1]);
      if (fileDate < cutoffDate) {
        const filePath = path.join(this.logsDir, file);
        fs.unlinkSync(filePath);
        deletedCount++;
      }
    }

    return deletedCount;
  }
}

// Importing SDK/registry modules must not open a file stream or keep a process alive.
let defaultWriter: FileLogWriter | undefined;
const defaultLogsDirectory = process.env.BUNGEE_FILE_LOG_DIR ?? path.resolve(process.cwd(), 'logs');
function writer(): FileLogWriter { return defaultWriter ??= new FileLogWriter(defaultLogsDirectory); }
export const fileLogWriter = {
  write: (...args: Parameters<FileLogWriter['write']>) => writer().write(...args),
  cleanup: (...args: Parameters<FileLogWriter['cleanup']>) => writer().cleanup(...args),
  flush: () => defaultWriter?.flush() ?? Promise.resolve(),
  close: () => defaultWriter?.close() ?? Promise.resolve(),
};
