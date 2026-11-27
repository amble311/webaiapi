/**
 * 工具调用 ↔ 工具结果的**配对清理**（发给模型之前的提示词卫生）。
 *
 * ## 为什么浏览器版也需要（2026-11-20）
 * 网页端只接受一段文本，所以我们把 `messages` 拍平成提示词。拍平之后，历史里
 * 「assistant 声明了 tool_calls，但客户端没写回 tool 结果」的坏记录会变成
 * **悬空声明**：
 *
 * ```text
 * [Assistant]
 * <tool_call>{"name":"read_file",...}</tool_call>
 * [Assistant]
 * 我需要先读取文件…
 * ```
 *
 * 模型看到「自己刚说要调用、结果却没出现」，典型反应是**重复调用同一个工具**
 * 或直接声称「读取失败」。这类历史在客户端侧很常见：工具执行失败 / 用户中断 /
 * 参数非法时，客户端会把 assistant 的 tool_calls 持久化，却写不回结果消息。
 *
 * 这里的处理与上游网关（workbuddy2api）的出站清理同源：
 * 1. **合并背靠背的 assistant.tool_calls**（并行调用被客户端拆成多条消息）；
 * 2. **重排**：把插在调用与结果之间的非 tool 消息挪到整组之后；
 * 3. **清理孤儿**：没有配对结果的调用、没有配对调用的结果，两侧**对称**删除。
 *
 * ⚠️ 只在**拍平成提示词**时使用；不要用它改写 `rememberSessionSend` /
 * `getSessionDelta` 的书签口径（那会改变增量基准）。
 */

import type { MessageDict, ToolCallPayload } from '../types/message.js';

/** 修复统计（用于日志）。 */
export interface PairingRepairResult {
  messages: MessageDict[];
  /** 被合并的背靠背 assistant 消息数。 */
  merged: number;
  /** 被重新排序的工具结果组数。 */
  repacked: number;
  /** 被删除的 tool_call 数。 */
  droppedCalls: number;
  /** 被删除的孤儿 tool 结果数。 */
  droppedResults: number;
}

/** content 是否为空（缺失 / null / 空串 / 空数组）。 */
function isEmptyContent(content: MessageDict['content']): boolean {
  if (content === undefined || content === null) return true;
  if (typeof content === 'string') return content === '';
  return Array.isArray(content) && content.length === 0;
}

/** 浅拷贝：只克隆会被修改的字段（tool_calls 数组与其中的 function 对象）。 */
function cloneMessage(message: MessageDict): MessageDict {
  const copy: MessageDict = { ...message };
  if (Array.isArray(message.tool_calls)) {
    copy.tool_calls = message.tool_calls.map((call) => ({
      ...call,
      function: { ...call.function },
    }));
  }
  return copy;
}

function isAssistantWithCalls(message: MessageDict): boolean {
  return message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
}

/**
 * 合并**背靠背**的 assistant.tool_calls（并行调用被拆成多条消息的形态）。
 *
 * 条件从严，避免改变语义：
 * - 后一条 content 为空（非空无法无损拼接）；
 * - 前一条也是带 tool_calls 的 assistant。
 */
function mergeAdjacent(messages: MessageDict[]): { messages: MessageDict[]; merged: number } {
  if (messages.length < 2) return { messages, merged: 0 };

  const out: MessageDict[] = [];
  let merged = 0;

  for (const message of messages) {
    const prev = out[out.length - 1];

    if (
      prev &&
      prev.role === 'assistant' &&
      Array.isArray(prev.tool_calls) &&
      prev.tool_calls.length > 0 &&
      message.role === 'assistant' &&
      isEmptyContent(message.content)
    ) {
      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        prev.tool_calls = [...prev.tool_calls, ...message.tool_calls];
        merged += 1;
        continue;
      }
    }

    // 反向形态：上一条是「有 tool_calls 但没正文」的 assistant，本条是纯正文 assistant。
    if (
      prev &&
      prev.role === 'assistant' &&
      Array.isArray(prev.tool_calls) &&
      prev.tool_calls.length > 0 &&
      isEmptyContent(prev.content) &&
      message.role === 'assistant' &&
      // 空数组也算「没有调用」（有客户端把「无调用」发成 `tool_calls: []`）
      (message.tool_calls?.length ?? 0) === 0 &&
      typeof message.content === 'string' &&
      message.content !== ''
    ) {
      prev.content = message.content;
      merged += 1;
      continue;
    }

    out.push(message);
  }

  return { messages: out, merged };
}

/**
 * 把插在 assistant.tool_calls 与其结果之间的非 tool 消息**挪到整组之后**。
 *
 * 典型来源：客户端把提示性消息（例如 `<image_resize_notice>`）插在并行调用的
 * 两份结果中间。拍平后这种交错会让模型误读「调用与结果的对应关系」。
 */
function repackResults(messages: MessageDict[]): { messages: MessageDict[]; repacked: number } {
  if (messages.length < 3) return { messages, repacked: 0 };

  const out: MessageDict[] = [];
  let repacked = 0;
  let i = 0;

  while (i < messages.length) {
    const head = messages[i];
    if (!head || !isAssistantWithCalls(head)) {
      if (head) out.push(head);
      i += 1;
      continue;
    }

    const wanted = new Set<string>();
    for (const call of head.tool_calls ?? []) {
      if (call?.id) wanted.add(call.id);
    }

    out.push(head);
    i += 1;

    const results: MessageDict[] = [];
    const between: MessageDict[] = [];
    let sawNonTool = false;

    while (i < messages.length) {
      const current = messages[i];
      if (!current) break;

      if (current.role === 'tool') {
        const id = current.tool_call_id ?? '';
        if (!wanted.has(id)) break;
        results.push(current);
        if (sawNonTool) repacked += 1;
        i += 1;
        continue;
      }

      // assistant 后还没有任何结果 → 交给 cleanup 处理
      if (results.length === 0) break;

      // 下一组 tool_calls 是新的组头，不能被当成插入物吞掉
      if (current.role === 'assistant' && isAssistantWithCalls(current)) break;

      between.push(current);
      sawNonTool = true;
      i += 1;
    }

    out.push(...results, ...between);
  }

  return { messages: out, repacked };
}

/**
 * 剔除无法配对的调用与结果（**两侧对称**）。
 *
 * 旧实现（以及不少网关）只删调用侧，结果为孤儿仍留在载荷里，于是模型看到
 * 「一个没有声明来源的工具结果」，同样会困惑。这里两侧共用同一份 `keep` 集合。
 */
function cleanupOrphans(messages: MessageDict[]): {
  messages: MessageDict[];
  droppedCalls: number;
  droppedResults: number;
} {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  const badNameIds = new Set<string>();
  let hasTraffic = false;

  for (const message of messages) {
    if (message.role === 'tool') {
      if (message.tool_call_id) {
        resultIds.add(message.tool_call_id);
        hasTraffic = true;
      }
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;

    for (const call of message.tool_calls) {
      if (!call?.id) continue;
      callIds.add(call.id);
      // function.name 为空/纯空白的调用一律不保留：上游会整条拒收。
      const name = call.function?.name;
      if (typeof name === 'string' && name.trim() === '') badNameIds.add(call.id);
      hasTraffic = true;
    }
  }

  if (!hasTraffic) return { messages, droppedCalls: 0, droppedResults: 0 };

  const keep = new Set<string>();
  for (const id of callIds) {
    if (badNameIds.has(id)) continue;
    if (resultIds.has(id)) keep.add(id);
  }

  let droppedCalls = 0;
  let droppedResults = 0;

  const out: MessageDict[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!keep.has(message.tool_call_id ?? '')) {
        droppedResults += 1;
        continue;
      }
      out.push(message);
      continue;
    }

    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      const kept = message.tool_calls.filter((call) => keep.has(call.id));
      if (kept.length === message.tool_calls.length) {
        out.push(message);
        continue;
      }
      droppedCalls += message.tool_calls.length - kept.length;
      if (kept.length === 0) {
        const copy = { ...message };
        delete copy.tool_calls;
        out.push(copy);
      } else {
        out.push({ ...message, tool_calls: kept });
      }
      continue;
    }

    out.push(message);
  }

  return { messages: out, droppedCalls, droppedResults };
}

/**
 * 一次完成「合并 → 重排 → 清理」。
 *
 * 顺序不可交换：先合并，重排才看得到完整的一批调用；先清理会让「本来能配上的
 * 结果」在合并前就被判成孤儿。
 */
export function repairToolPairs(messages: ReadonlyArray<MessageDict>): PairingRepairResult {
  const cloned = messages.map(cloneMessage);

  const mergedResult = mergeAdjacent(cloned);
  const repackResult = repackResults(mergedResult.messages);
  const cleaned = cleanupOrphans(repackResult.messages);

  return {
    messages: cleaned.messages,
    merged: mergedResult.merged,
    repacked: repackResult.repacked,
    droppedCalls: cleaned.droppedCalls,
    droppedResults: cleaned.droppedResults,
  };
}

/** 判断是否发生了任何改动（调用方据此决定要不要打日志）。 */
export function pairingChanged(result: PairingRepairResult): boolean {
  return (
    result.merged > 0 ||
    result.repacked > 0 ||
    result.droppedCalls > 0 ||
    result.droppedResults > 0
  );
}

/** 供测试：单个消息的 tool_call id 列表。 */
export function toolCallIdsOf(message: MessageDict): string[] {
  return (message.tool_calls ?? []).map((call: ToolCallPayload) => call.id);
}
