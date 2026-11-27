import { describe, expect, it } from 'vitest';

import type { MessageDict } from '../../src/types/message.js';
import { pairingChanged, repairToolPairs } from '../../src/tools/pairing.js';

/**
 * 工具调用 ↔ 结果配对清理。
 *
 * 为什么浏览器版需要它：提示词是把历史**拍平成文本**发给网页的。
 * 悬空的模型声明与孤儿结果会让模型误判「调用没结果」，进而重复调用。
 */

function call(id: string, name = 'read_file'): { id: string; type: 'function'; function: { name: string; arguments: string } } {
  return { id, type: 'function', function: { name, arguments: '{"path":"a.txt"}' } };
}

function assistant(toolCalls: Array<ReturnType<typeof call>>, content = ''): MessageDict {
  return { role: 'assistant', content, tool_calls: toolCalls };
}

function tool(id: string, content = 'ok'): MessageDict {
  return { role: 'tool', tool_call_id: id, content };
}

describe('repairToolPairs：无工具流量时零改动', () => {
  it('普通对话原样返回', () => {
    const messages: MessageDict[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ];
    const result = repairToolPairs(messages);

    expect(result.messages).toHaveLength(3);
    expect(pairingChanged(result)).toBe(false);
  });
});

describe('孤儿清理（两侧对称）', () => {
  it('⭐ 有调用没结果 → 删掉该调用', () => {
    const result = repairToolPairs([
      { role: 'user', content: '读文件' },
      assistant([call('c1')]),
      { role: 'user', content: '算了继续' },
    ]);

    expect(result.droppedCalls).toBe(1);
    // 删空后不应留下空 tool_calls 数组
    expect(result.messages[1]?.tool_calls).toBeUndefined();
    expect(pairingChanged(result)).toBe(true);
  });

  it('⭐ 有结果没调用 → 删掉那条 tool 消息', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      tool('ghost', '孤儿结果'),
    ]);

    expect(result.droppedResults).toBe(1);
    expect(result.messages).toHaveLength(1);
  });

  it('配对齐全 → 全部保留', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1'), call('c2')]),
      tool('c1'),
      tool('c2'),
    ]);

    expect(pairingChanged(result)).toBe(false);
    expect(result.messages[1]?.tool_calls).toHaveLength(2);
  });

  it('部分有结果：只保留有结果的那个（不留半截配对）', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1'), call('c2')]),
      tool('c1'),
    ]);

    expect(result.droppedCalls).toBe(1);
    expect(result.messages[1]?.tool_calls?.map((c) => c.id)).toEqual(['c1']);
  });

  it('function.name 为空的调用一律删（上游会整条拒收）', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1', '   ')]),
      tool('c1'),
    ]);

    expect(result.droppedCalls).toBe(1);
    expect(result.messages[1]?.tool_calls).toBeUndefined();
    expect(result.droppedResults).toBe(1); // 对应结果也成了孤儿
  });
});

describe('背靠背 assistant.tool_calls 合并', () => {
  it('并行调用被拆成多条消息 → 合并成一条', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1')]),
      assistant([call('c2')]),
      tool('c1'),
      tool('c2'),
    ]);

    expect(result.merged).toBe(1);
    const merged = result.messages[1];
    expect(merged?.tool_calls?.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(result.messages).toHaveLength(4);
  });

  it('后一条有正文 → 不合并（避免丢内容）', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1')]),
      assistant([call('c2')], '我还是想读一下'),
      tool('c1'),
      tool('c2'),
    ]);

    expect(result.merged).toBe(0);
  });

  it('反向形态：正文折进「有调用但没正文」的上一条', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1')]),
      assistant([], '说明文字'),
      tool('c1'),
    ]);

    // 第二条没有 tool_calls → 走「反向形态」分支
    expect(result.merged).toBe(1);
    expect(result.messages[1]?.content).toBe('说明文字');
    expect(result.messages[1]?.tool_calls).toHaveLength(1);
  });
});

describe('结果块重排', () => {
  it('⭐ 插在并行结果中间的消息被挪到整组之后', () => {
    const result = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1'), call('c2')]),
      tool('c1', 'r1'),
      { role: 'developer', content: '<image_resize_notice>' },
      tool('c2', 'r2'),
    ]);

    expect(result.repacked).toBe(1);
    const roles = result.messages.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'tool', 'developer']);
    // 两份结果都在插入物之前，且顺序不变
    expect(result.messages[2]?.content).toBe('r1');
    expect(result.messages[3]?.content).toBe('r2');
  });
});

describe('幂等与顺序', () => {
  it('对已修好的消息再跑一次 → 零改动', () => {
    const once = repairToolPairs([
      { role: 'user', content: 'u' },
      assistant([call('c1')]),
      assistant([call('c2')]),
      tool('c1'),
      tool('c2'),
    ]);

    const twice = repairToolPairs(once.messages);
    expect(pairingChanged(twice)).toBe(false);
  });

  it('不修改入参对象（返回值是新对象）', () => {
    const original = assistant([call('c1')]);
    const messages: MessageDict[] = [{ role: 'user', content: 'u' }, original, tool('c1')];

    repairToolPairs(messages);
    expect(original.tool_calls).toHaveLength(1);
    expect(messages).toHaveLength(3);
  });
});
