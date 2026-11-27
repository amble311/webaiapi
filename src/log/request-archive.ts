/**
 * 请求**元数据**归档（JSONL）—— 与 `logs/api_requests.log` 分工不同。
 *
 * | 文件 | 内容 | 用途 |
 * |---|---|---|
 * | `api_requests.log` | 完整提示词与回复原文（原样、不加工） | 排查「模型为什么这么答」 |
 * | `requests.jsonl` | 只元数据（时间/模型/账号/状态/耗时/来源） | 回答「上周三那次失败是谁」 |
 *
 * ⚠️ 本文件**绝不写**提示词、响应正文、Cookie、API Key —— 归档是可长期保留的，
 * 不能让它在磁盘上留一份对话全文。正文排查仍走那份显式的调试日志。
 *
 * ## 容量控制（两道）
 * 1. **保留天数**：`REQUEST_ARCHIVE_RETENTION_DAYS`，超期文件删除；
 * 2. **总量上限**：`REQUEST_ARCHIVE_MAX_MB`，当前文件超限时轮转，
 *    并继续删最旧的轮转文件，直到总量回到上限以内。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { settings } from '../config.js';
import { logger } from './logger.js';

/** 一条请求元数据。 */
export interface RequestRecord {
  /** ISO 时间戳。 */
  ts: string;
  request_id: string;
  /** 同一「用户发送」派生的轮 ID（工具多轮共享）。 */
  turn_id?: string;
  model: string;
  platform?: string;
  account?: string;
  stream: boolean;
  /** HTTP 状态码（流式已开流时是 200，真实结局看 outcome）。 */
  status: number;
  outcome: string;
  duration_ms: number;
  /** 首个内容分片的耗时（仅流式有观测）。 */
  ttfb_ms?: number;
  /** 输出字符数（浏览器版没有真实 token 计数，用字符数代替）。 */
  chars: number;
  finish_reason?: string;
  client_ip?: string;
  user_agent?: string;
}

/** 归档文件路径（`{LOG_DIR}/requests.jsonl`）。 */
export function requestArchivePath(): string {
  return join(settings.logDir, 'requests.jsonl');
}

/** 当前归档文件大小（字节；不存在返回 0）。 */
export function requestArchiveSize(path: string = requestArchivePath()): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

let warnedOnce = false;

function warnOnce(message: string): void {
  if (warnedOnce) return;
  warnedOnce = true;
  logger.warn(message);
}

/**
 * 追加一条记录。
 *
 * @returns 是否写入（归档关闭 / 写失败返回 false；**绝不抛异常**）
 */
export function appendRequestRecord(
  record: RequestRecord,
  path: string = requestArchivePath(),
): boolean {
  if (!settings.requestArchiveEnabled) return false;

  try {
    mkdirSync(settings.logDir, { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch (error) {
    warnOnce(`写入请求归档失败（${path}）：${String(error)}`);
    return false;
  }
}

/** 轮转当前文件：`requests.jsonl` → `requests-<时间>.jsonl`。 */
function rotate(path: string): boolean {
  if (!existsSync(path)) return false;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
  try {
    renameSync(path, path.replace(/\.jsonl$/, `-${stamp}.jsonl`));
    return true;
  } catch (error) {
    warnOnce(`轮转请求归档失败（${path}）：${String(error)}`);
    return false;
  }
}

/** 列出同目录下的轮转文件（按修改时间升序）。 */
function rotatedFiles(path: string): Array<{ file: string; mtimeMs: number; size: number }> {
  const dir = dirname(path);
  const base = basename(path).replace(/\.jsonl$/, '');
  const out: Array<{ file: string; mtimeMs: number; size: number }> = [];

  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${base}-`) || !name.endsWith('.jsonl')) continue;
      const file = join(dir, name);
      try {
        const st = statSync(file);
        out.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // 文件刚好被删：忽略
      }
    }
  } catch {
    // 目录不存在：没有可清理的
  }

  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/**
 * 按保留天数与总量上限清理归档。
 *
 * @returns 删除的文件数
 */
export function cleanupRequestArchive(options: {
  retentionDays?: number;
  maxMb?: number;
  path?: string;
  now?: number;
} = {}): number {
  const path = options.path ?? requestArchivePath();
  const retentionDays = options.retentionDays ?? settings.requestArchiveRetentionDays;
  const maxBytes = (options.maxMb ?? settings.requestArchiveMaxMb) * 1024 * 1024;
  const now = options.now ?? Date.now();
  const cutoff = now - Math.max(0, retentionDays) * 24 * 60 * 60 * 1000;

  let removed = 0;
  let files = rotatedFiles(path);

  // 1) 保留天数
  for (const entry of [...files]) {
    if (entry.mtimeMs >= cutoff) continue;
    try {
      unlinkSync(entry.file);
      removed += 1;
      files = files.filter((f) => f.file !== entry.file);
    } catch {
      // 删除失败就下次再试
    }
  }

  // 2) 当前文件超限 → 轮转，让它进入待清理集合
  if (maxBytes > 0 && requestArchiveSize(path) > maxBytes) {
    if (rotate(path)) files = rotatedFiles(path);
  }

  // 3) 总量超限 → 从最旧的轮转文件开始删（保留当前文件）
  if (maxBytes > 0) {
    let total = requestArchiveSize(path) + files.reduce((sum, f) => sum + f.size, 0);
    for (const entry of files) {
      if (total <= maxBytes) break;
      try {
        unlinkSync(entry.file);
        total -= entry.size;
        removed += 1;
      } catch {
        // 忽略
      }
    }
  }

  if (removed > 0) {
    logger.info(`请求归档清理：删除 ${removed} 个过期/超量文件`);
  }
  return removed;
}
