/**
 * 每请求一行**指标日志** + 元数据归档。
 *
 * 与既有日志的分工：`api_requests.log` / 调试日志记录的是**内容**（提示词、回复）；
 * 这里记录的是**指标**，一眼能看出「慢在哪、谁在服务、有没有失败」。两者互不替代。
 *
 * 示例输出：
 * ```text
 * | #0012 | 18:31:31 | mix | stream | 200 | chatglm/acc2 | ttfb=801ms | chars=1234 | 23.5ch/s | total=2.6s | req=chatcmpl-9f2c… | turn=3a1b2c4d |
 * ```
 *
 * ⚠️ 浏览器版拿不到上游的 token 计数，所以用**字符数**而不是编造 token：
 * 「23.5 tok/s」这种数字如果来源是假算，比没有更糟。
 */

import { appendRequestRecord, type RequestRecord } from './request-archive.js';
import { logger } from './logger.js';

/** 进程级请求序号（单线程自增，无需加锁）。 */
let sequence = 0;

/** 请求指标的可选初值。 */
export interface RequestMetricsInit {
  requestId: string;
  model: string;
  stream: boolean;
  /** 轮键派生的短 ID（写进日志便于 grep；原始轮键太长不入日志）。 */
  turnId?: string;
  /** 客户端来源（`X-Forwarded-For` 首段 → `X-Real-IP` → 连接对端）。 */
  clientIp?: string;
  userAgent?: string;
}

/** 截断到指定长度（日志列宽固定，避免一条日志撑爆终端）。 */
function clip(text: string, max: number): string {
  const value = text ?? '';
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** 毫秒 → 人类可读（`801ms` / `2.6s`）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 一行指标日志（纯函数，便于单测）。 */
export function formatMetricsLine(record: {
  seq: number;
  at: number;
  model: string;
  stream: boolean;
  status: number;
  account: string;
  ttfbMs: number;
  chars: number;
  durationMs: number;
  requestId: string;
  turnId: string;
}): string {
  const time = new Date(record.at).toTimeString().slice(0, 8);
  const seq = String(record.seq).padStart(4, '0');
  const account = record.account || '-';
  const ttfb = record.ttfbMs > 0 ? `ttfb=${formatDuration(record.ttfbMs)}` : 'ttfb=-';

  // 速率只用「首字之后」的时间算：把模型思考时间算进分母会把速率压得很低。
  const genMs = record.durationMs - record.ttfbMs;
  const rate = genMs > 250 && record.chars > 0 ? (record.chars / (genMs / 1000)).toFixed(1) : '-';
  const turn = record.turnId ? ` turn=${record.turnId}` : '';

  return (
    `| #${seq} | ${time} | ${clip(record.model, 20)} | ${record.stream ? 'stream' : 'sync'} | ` +
    `${record.status} | ${clip(account, 28)} | ${ttfb} | chars=${record.chars} | ` +
    `${rate}ch/s | total=${formatDuration(record.durationMs)} | ` +
    `req=${clip(record.requestId, 28)}${turn} |`
  );
}

/**
 * 一次请求的指标收集器。
 *
 * 生命周期：路由入口 `new` → 各层 `set*` / `addChars` → 结束（成功或失败）时
 * `finish(reason)`。`finish` 幂等，重复调用不会重复写日志/归档。
 */
export class RequestMetrics {
  readonly requestId: string;
  readonly model: string;
  readonly stream: boolean;
  readonly turnId: string;
  readonly clientIp: string;
  readonly userAgent: string;

  private readonly startedAt = Date.now();
  private readonly seq = (sequence += 1);

  private platform = '';
  private account = '';
  private status = 200;
  private outcome = 'ok';
  private chars = 0;
  private firstChunkAt = 0;
  private finishReason = '';
  private finished = false;

  constructor(init: RequestMetricsInit) {
    this.requestId = init.requestId;
    this.model = init.model;
    this.stream = Boolean(init.stream);
    this.turnId = init.turnId ?? '';
    this.clientIp = init.clientIp ?? '';
    this.userAgent = init.userAgent ?? '';
  }

  /** 实际服务的平台（`mix` 下会变）。 */
  setPlatform(platform: string): void {
    if (platform) this.platform = platform;
  }

  /** 实际服务的账号；与平台一起构成 `platform/account` 标签。 */
  setAccount(platform: string, account: string): void {
    if (platform) this.platform = platform;
    if (account) this.account = account;
  }

  /** HTTP 状态码。 */
  setStatus(status: number): void {
    if (Number.isFinite(status)) this.status = status;
  }

  /** 结局：ok / error / interrupted / timeout / empty。 */
  setOutcome(outcome: string): void {
    if (outcome) this.outcome = outcome;
  }

  /** 首个内容分片到达（只记第一次）。 */
  markFirstChunk(): void {
    if (this.firstChunkAt === 0) this.firstChunkAt = Date.now();
  }

  /** 累计输出字符数。 */
  addChars(count: number): void {
    if (Number.isFinite(count) && count > 0) this.chars += count;
  }

  /** 收尾原因（stop / tool_calls / length / error）。 */
  setFinishReason(reason: string): void {
    if (reason) this.finishReason = reason;
  }

  /** 已运行的毫秒数。 */
  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  /** 本次的首帧耗时（0 = 没有观测）。 */
  ttfbMs(): number {
    return this.firstChunkAt > 0 ? this.firstChunkAt - this.startedAt : 0;
  }

  /** 组装归档记录（纯数据，不做 IO）。 */
  toRecord(): RequestRecord {
    const record: RequestRecord = {
      ts: new Date(this.startedAt).toISOString(),
      request_id: this.requestId,
      model: this.model,
      stream: this.stream,
      status: this.status,
      outcome: this.outcome,
      duration_ms: this.elapsedMs(),
      chars: this.chars,
    };

    if (this.turnId) record.turn_id = this.turnId;
    if (this.platform) record.platform = this.platform;
    if (this.account) record.account = this.account;
    if (this.firstChunkAt > 0) record.ttfb_ms = this.ttfbMs();
    if (this.finishReason) record.finish_reason = this.finishReason;
    if (this.clientIp) record.client_ip = this.clientIp;
    // UA 截断 200 字符：完整 UA 没有诊断价值，却会让归档快速膨胀。
    if (this.userAgent) record.user_agent = this.userAgent.slice(0, 200);

    return record;
  }

  /**
   * 结束本次请求：打一行指标 + 写一条归档。
   *
   * @param reason 覆盖结局（不传则用 `setOutcome` 设置的值）
   */
  finish(reason?: string): RequestRecord {
    // 幂等：已经收尾的请求不允许被第二次 `finish('error')` 改写结局
    // （路由层会在 catch 与 finally 各调一次，语义必须稳定）。
    if (reason && !this.finished) this.setOutcome(reason);
    const record = this.toRecord();

    if (!this.finished) {
      this.finished = true;
      logger.info(
        formatMetricsLine({
          seq: this.seq,
          at: Date.now(),
          model: this.model,
          stream: this.stream,
          status: this.status,
          account: this.platform && this.account ? `${this.platform}/${this.account}` : this.platform,
          ttfbMs: record.ttfb_ms ?? 0,
          chars: this.chars,
          durationMs: record.duration_ms,
          requestId: this.requestId,
          turnId: this.turnId,
        }),
      );
      appendRequestRecord(record);
    }

    return record;
  }
}
