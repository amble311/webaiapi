/**
 * 会话键派生 —— 纯函数，无 IO、无全局状态，可单测。
 *
 * ## 为什么需要这个模块（2026-11-20 修复的真实缺陷）
 * 旧实现用「首条 user 消息的文本」做 MD5 当 `conversationId`：
 *
 * ```ts
 * conversationId = `conv-${md5(firstContent).slice(0, 12)}`;
 * ```
 *
 * 但 `getTextContent()` 对**纯图片**的 content 返回空串 —— 于是所有纯图片会话
 * 都派生出同一个 `conv-d41d8cd98f00`（空串的 MD5 前缀）。后果是这些会话被当成
 * 同一个逻辑会话：共享网页会话复用、增量上下文、粘性路由与历史记录。
 *
 * 另一个隐患是**只取首条 user**：同一个用户在两个不同项目里问同一句话
 * （"继续"、"看下这个文件"），会撞成同一个会话。
 *
 * ## 现在的派生口径
 * - `system` 文本（稳定前缀，区分不同项目/不同客户端模板）+ 首个可签名 user 消息；
 * - 多模态消息用「文本部分无缝拼接 + 非文本部分 `[type:sha256前8]`」签名
 *   （base64 图片可能很长，只入摘要）；
 * - 两者都签不出内容时返回 **null**（不伪造常量键 —— 让调用方退化成
 *   「每请求独立」，而不是让所有空会话共用一条历史）。
 */

import { createHash } from 'node:crypto';

import type { MessageContent } from '../types/message.js';

/** 会话键前缀（与旧实现保持同形态，便于日志里区分）。 */
const CONVERSATION_PREFIX = 'conv-';

/** 取 sha256 前 N 个 hex 字符。 */
function shortHash(text: string, hexChars: number): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, hexChars);
}

/**
 * 消息内容的确定性签名。
 *
 * - 字符串形态：原样返回（与旧实现 `getTextContent()` 结果**完全一致**，
 *   纯文本会话的派生值不会漂移）；
 * - 数组形态：文本部分无缝拼接；非文本部分追加 `\n[type:sha256前8]\n`；
 * - 无可签名内容（null / 空串 / 空数组 / 纯空文本）返回 `''`。
 */
export function contentSignature(content: MessageContent | undefined | null): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;

  let text = '';
  let hasNonText = false;

  for (const part of content) {
    if (typeof part === 'string') {
      text += part;
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    const type = typeof part['type'] === 'string' ? part['type'] : '';
    if (type === '' || type === 'text') {
      if (typeof part['text'] === 'string') text += part['text'];
      continue;
    }

    hasNonText = true;
    const digest = createHash('sha256').update(JSON.stringify(part), 'utf8').digest('hex');
    text += `\n[${type}:${digest.slice(0, 8)}]\n`;
  }

  // 只含图片等非文本部分时，签名**非空**（这正是修复点：不再退化成空串）。
  return hasNonText ? text.trim() : text;
}

/** 参与会话键派生的最小消息形状。 */
export interface SessionKeyMessage {
  role?: string;
  content?: MessageContent;
}

/**
 * 派生逻辑会话 ID。
 *
 * @param messages 完整消息列表（顺序即客户端发送顺序）
 * @returns `conv-<12 hex>`；无法派生出稳定键时返回 `null`
 */
export function deriveConversationId(messages: ReadonlyArray<SessionKeyMessage>): string | null {
  if (messages.length === 0) return null;

  // system 文本：稳定前缀，用来区分「同一句话在不同项目/不同客户端模板下」。
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => contentSignature(m.content))
    .filter((s) => s !== '')
    .join('\n');

  // 首个**可签名**的 user 消息。跳过纯空消息（空 content 的占位轮），
  // 但不能跳过纯图片消息 —— `contentSignature` 对它返回非空串。
  let firstUser = '';
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const sig = contentSignature(message.content);
    if (sig !== '') {
      firstUser = sig;
      break;
    }
  }

  if (systemText === '' && firstUser === '') return null;

  // `\u0000` 分隔：文本里正常不会出现 NUL，避免「system 末尾 + user 开头」拼接歧义。
  return `${CONVERSATION_PREFIX}${shortHash(`${systemText}\u0000${firstUser}`, 12)}`;
}

/**
 * 派生「对话轮」键：最后一条 user 消息的**序号 + 签名**。
 *
 * 用途：把同一次用户发送引起的多次上游往返（工具多轮 / 换号重试 / 降级重发）
 * 归到同一个键上，写进请求指标与元数据归档；用户发下一条消息就换键。
 *
 * 为什么不取第一条 user：首条在整个会话内不变，会把一次会话的所有轮并成一轮。
 *
 * @returns `u<idx>:<sig 前 48 字符>`；无 user 消息 / 无可签名内容返回 `''`
 */
export function deriveTurnKey(messages: ReadonlyArray<SessionKeyMessage>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const sig = contentSignature(message.content);
    if (sig === '') return '';
    return `u${i}:${sig.slice(0, 48)}`;
  }
  return '';
}

/** 轮键 → 短 ID（写日志用；空键返回空串，不伪造）。 */
export function turnIdOf(turnKey: string): string {
  if (!turnKey) return '';
  return shortHash(turnKey, 8);
}
