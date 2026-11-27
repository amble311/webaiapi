/**
 * 请求归档（`logs/requests.jsonl`）的**查询层** —— 给 `webaiapi requests` 用。
 *
 * 为什么不塞进 `request-archive.ts`：那个模块只负责「写」与「清理」，
 * 写路径要尽可能短、无依赖；查询要解析时间窗、做过滤与汇总，属于另一件事。
 *
 * ## 一条约束
 * 逐行流式读取（`readline`），**不把整份文件读进内存**。
 * 归档上限 100MB，`readFileSync` + `split('\n')` 会一次性造出上百 MB 的字符串数组，
 * 在低配机器上足够把进程顶到 OOM。
 */

import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { requestArchivePath, type RequestRecord } from './request-archive.js';

/** 查询条件。 */
export interface RequestQuery {
  /** 归档文件路径（默认 `{LOG_DIR}/requests.jsonl`）。 */
  path?: string;
  /** 最多返回多少条（默认 50，上限 1000）。返回的是**最近的**若干条。 */
  limit?: number;
  /** 最近 N 小时（`from`/`to` 优先）。 */
  hours?: number;
  /** 起始时间（epoch ms）。 */
  from?: number;
  /** 结束时间（epoch ms）。 */
  to?: number;
  model?: string;
  account?: string;
  platform?: string;
  outcome?: string;
  /** 只看非 ok 的请求。 */
  errorsOnly?: boolean;
  /** 客户端 IP / UA 子串匹配。 */
  clientIp?: string;
  userAgent?: string;
  /** 只看某个请求 ID。 */
  requestId?: string;
}

/** 汇总（只统计**匹配到**的记录）。 */
export interface RequestSummary {
  total: number;
  ok: number;
  failed: number;
  /** 输出字符总数。 */
  totalChars: number;
  /** 平均/最长总耗时（ms）。 */
  avgDurationMs: number;
  maxDurationMs: number;
  /** 平均首帧耗时（ms；只统计有 ttfb 的流式请求）。 */
  avgTtfbMs: number;
  byOutcome: Record<string, number>;
  byAccount: Record<string, number>;
  byModel: Record<string, number>;
}

/** 查询结果。 */
export interface RequestQueryResult {
  path: string;
  /** 最近 `limit` 条匹配记录（按时间顺序）。 */
  records: RequestRecord[];
  summary: RequestSummary;
  /** 扫描过的行数（含解析失败）。 */
  scanned: number;
  /** 匹配到的总条数（可能 > records.length）。 */
  matched: number;
  /** 归档文件不存在。 */
  missing: boolean;
}

function emptySummary(): RequestSummary {
  return {
    total: 0,
    ok: 0,
    failed: 0,
    totalChars: 0,
    avgDurationMs: 0,
    maxDurationMs: 0,
    avgTtfbMs: 0,
    byOutcome: {},
    byAccount: {},
    byModel: {},
  };
}

/** 归档记录的时间戳（解析失败返回 NaN）。 */
function timeOf(record: RequestRecord): number {
  const ts = Date.parse(record.ts ?? '');
  return Number.isFinite(ts) ? ts : Number.NaN;
}

/** 按条件判定一条记录是否命中。 */
function matches(record: RequestRecord, query: RequestQuery, from?: number, to?: number): boolean {
  const ts = timeOf(record);
  if (from !== undefined && (!Number.isFinite(ts) || ts < from)) return false;
  if (to !== undefined && (!Number.isFinite(ts) || ts > to)) return false;

  if (query.model && record.model !== query.model) return false;
  if (query.platform && record.platform !== query.platform) return false;
  if (query.account && record.account !== query.account) return false;
  if (query.outcome && record.outcome !== query.outcome) return false;
  if (query.errorsOnly && record.outcome === 'ok') return false;
  if (query.requestId && record.request_id !== query.requestId) return false;
  if (query.clientIp && !(record.client_ip ?? '').includes(query.clientIp)) return false;
  if (query.userAgent && !(record.user_agent ?? '').includes(query.userAgent)) return false;

  return true;
}

/** 只用于算均值的内部累加器（不属于对外结构）。 */
interface ExtraSums {
  durationSum: number;
  ttfbSum: number;
  ttfbCount: number;
}

/** 把一条记录累加进汇总。 */
function accumulate(summary: RequestSummary, extra: ExtraSums, record: RequestRecord): void {
  summary.total += 1;

  if (record.outcome === 'ok') summary.ok += 1;
  else summary.failed += 1;

  summary.totalChars += Number.isFinite(record.chars) ? record.chars : 0;

  const duration = Number.isFinite(record.duration_ms) ? record.duration_ms : 0;
  extra.durationSum += duration;
  if (duration > summary.maxDurationMs) summary.maxDurationMs = duration;

  if (typeof record.ttfb_ms === 'number' && Number.isFinite(record.ttfb_ms)) {
    // ttfb 只对流式请求存在 —— 均值必须按「有观测的条数」摊，不能按 total。
    extra.ttfbSum += record.ttfb_ms;
    extra.ttfbCount += 1;
  }

  const outcome = record.outcome || 'unknown';
  summary.byOutcome[outcome] = (summary.byOutcome[outcome] ?? 0) + 1;

  const account = record.account ? `${record.platform ?? '?'}/${record.account}` : '(未知账号)';
  summary.byAccount[account] = (summary.byAccount[account] ?? 0) + 1;
  summary.byModel[record.model || '(未知模型)'] = (summary.byModel[record.model || '(未知模型)'] ?? 0) + 1;
}

/** 收尾：把累加值换成均值。 */
function finalize(summary: RequestSummary, extra: ExtraSums): void {
  summary.avgDurationMs = summary.total > 0 ? extra.durationSum / summary.total : 0;
  summary.avgTtfbMs = extra.ttfbCount > 0 ? extra.ttfbSum / extra.ttfbCount : 0;
}

/**
 * 查询归档。
 *
 * @returns 命中的最近 `limit` 条 + 全量匹配的汇总
 */
export async function queryRequestRecords(query: RequestQuery = {}): Promise<RequestQueryResult> {
  const path = query.path ?? requestArchivePath();
  const limit = Math.max(1, Math.min(1000, Math.trunc(query.limit ?? 50)));

  const summary = emptySummary();
  const extra: ExtraSums = { durationSum: 0, ttfbSum: 0, ttfbCount: 0 };
  const records: RequestRecord[] = [];
  let scanned = 0;
  let matched = 0;

  if (!existsSync(path)) {
    return { path, records, summary, scanned, matched, missing: true };
  }

  // 时间窗：from/to 优先，其次 hours
  let from = query.from;
  let to = query.to;
  if (from === undefined && to === undefined && typeof query.hours === 'number' && query.hours > 0) {
    from = Date.now() - query.hours * 3600_000;
  }

  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      scanned += 1;

      let record: RequestRecord;
      try {
        record = JSON.parse(trimmed) as RequestRecord;
      } catch {
        continue; // 半截行（进程被杀）→ 跳过，不影响整体查询
      }

      if (!matches(record, query, from, to)) continue;

      matched += 1;
      accumulate(summary, extra, record);

      // 环形缓冲：只保留最近 limit 条，内存与文件大小无关
      records.push(record);
      if (records.length > limit) records.shift();
    }
  } finally {
    rl.close();
    stream.close();
  }

  finalize(summary, extra);
  return { path, records, summary, scanned, matched, missing: false };
}

/** 时间参数解析：epoch 秒/毫秒、ISO、`YYYY-MM-DD`、`YYYY-MM-DD HH:mm`。 */
export function parseTimeArg(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;

  // 纯数字：10 位视为秒，13 位视为毫秒
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    if (!Number.isFinite(value)) return undefined;
    return text.length <= 10 ? value * 1000 : value;
  }

  // `YYYY-MM-DD HH:mm`：部分环境 Date.parse 对空格分隔支持不一致，换成 T
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? text.replace(' ', 'T') : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}
