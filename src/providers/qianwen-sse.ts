/**
 * 通义千问（`www.qianwen.com`）SSE 解析。
 *
 * ## 实测契约（2026-12-03 真机抓包，`/tmp/qw-sse.txt` 122KB 原始流）
 *
 * 请求：`POST https://chat2.qianwen.com/api/v2/chat`
 * 响应：`data:{json}\n\n` 逐帧，每帧形如
 *
 * ```json
 * { "error_msg": "", "error_code": 0,
 *   "data": { "messages": [ { "mime_type": "multi_load/iframe",
 *                             "content": "我是千问，由阿里巴巴开发的AI助手…",
 *                             "status": "processing" } ] },
 *   "communication": { "sessionid": "a0f6…", "resid": 3, "reqid": "4fb6…" } }
 * ```
 *
 * ## 与 deepseek 的**关键差异：正文是「累计快照」而不是增量**
 *
 * 同一轮里 `content` 依次是 `"我是"` → `"我是千问，由阿里巴巴…"` → `"…处理生活琐事，"`，
 * 每次都**整段重发**。所以这里取「最后一个非空快照」作为正文，
 * 增量由调用方用 `safeIncremental()` 算 —— 直接当增量拼会得到重复文本。
 *
 * `mime_type` 的用途（实测）：
 * - `multi_load/iframe`  —— 正文
 * - `bar/workflow`       —— 顶部状态条（「问题分析中」），`content` 为空，忽略
 * - `survey/card`        —— 结束后的评价卡，忽略
 */

/** 解析结果。 */
export interface QianwenSseResult {
  /** 正文（**累计快照**，最后一次见到的全文）。 */
  answer: string;
  /** 思考内容（若平台下发；目前抓到的流里没有）。 */
  think: string;
  /** 本轮是否结束（见到正文消息 `status=complete`）。 */
  finished: boolean;
  /** 平台会话 id（`communication.sessionid`）。 */
  sessionId: string;
  /** 平台报错（`error_code != 0` 时的 `error_msg`）。 */
  error: string;
}

/** 一帧里的 message 结构（只声明用得到的字段）。 */
interface FrameMessage {
  content?: unknown;
  status?: unknown;
  mime_type?: unknown;
  meta_data?: Record<string, unknown> | null;
}

/** 判断一条消息是不是「正文」。 */
function isAnswerMessage(msg: FrameMessage): boolean {
  const mime = String(msg.mime_type ?? '').toLowerCase();
  if (!mime) return false;
  if (mime === 'multi_load/iframe' || mime === 'text/plain') return true;
  // 未来若出现 `text/markdown` 之类也按正文处理
  return mime.startsWith('text/') && !mime.includes('think');
}

/** 判断一条消息是不是「思考」。 */
function isThinkMessage(msg: FrameMessage): boolean {
  const mime = String(msg.mime_type ?? '').toLowerCase();
  if (mime.includes('think') || mime.includes('reason')) return true;
  const meta = msg.meta_data ?? {};
  return meta['deep_think'] === true || String(meta['answer_type'] ?? '') === 'think';
}

/** 从一帧 JSON 里取 messages（非数组一律当空）。 */
function messagesOf(frame: Record<string, unknown>): FrameMessage[] {
  const data = frame['data'];
  if (!data || typeof data !== 'object') return [];
  const messages = (data as Record<string, unknown>)['messages'];
  return Array.isArray(messages) ? (messages as FrameMessage[]) : [];
}

/**
 * 解析原始 SSE 文本。
 *
 * 容错：分片边界可能把 JSON 切断（首/尾帧常见），解析失败**直接跳过**该段，
 * 不抛异常 —— 调用方是在轮询里反复调用的，抛异常会把一次正常的流打断。
 */
export function extractQianwenSse(raw: string): QianwenSseResult {
  const out: QianwenSseResult = {
    answer: '',
    think: '',
    finished: false,
    sessionId: '',
    error: '',
  };
  if (!raw) return out;

  const segments = raw.split(/(?:^|\n)data:\s*/u);
  for (const segment of segments) {
    const text = segment.trim();
    if (!text) continue;

    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') continue;
      frame = parsed as Record<string, unknown>;
    } catch {
      // 半截帧 / 非 JSON（例如页面自己的其它流）→ 跳过
      continue;
    }

    const communication = frame['communication'];
    if (communication && typeof communication === 'object') {
      const sid = (communication as Record<string, unknown>)['sessionid'];
      if (typeof sid === 'string' && sid) out.sessionId = sid;
    }

    const code = frame['error_code'];
    const msg = frame['error_msg'];
    if (typeof code === 'number' && code !== 0 && typeof msg === 'string' && msg) {
      out.error = msg;
    }

    for (const message of messagesOf(frame)) {
      const content = typeof message.content === 'string' ? message.content : '';
      const complete = String(message.status ?? '') === 'complete';

      if (isThinkMessage(message)) {
        if (content.length >= out.think.length) out.think = content;
        continue;
      }
      if (!isAnswerMessage(message)) continue;

      /* 快照语义：只在**不比已有内容短**时覆盖。
       * 早期帧里 `content: ""`（status=processing）会把正文清空，必须跳过。 */
      if (content.length >= out.answer.length) out.answer = content;
      if (complete && out.answer) out.finished = true;
    }
  }

  return out;
}
