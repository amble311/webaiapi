import { describe, expect, it } from 'vitest';

import {
  contentSignature,
  deriveConversationId,
  deriveTurnKey,
  turnIdOf,
} from '../../src/utils/session-key.js';

/**
 * 会话键派生。
 *
 * ⚠️ 这一组用例的核心是「**纯图片会话不能撞键**」—— 旧实现用
 * `getTextContent()` 取首条 user 文本，纯图片时返回空串，所有这类会话
 * 都派生出同一个 `conv-d41d8cd98f00`，于是共享网页会话与增量上下文。
 */

describe('contentSignature', () => {
  it('字符串原样返回（存量纯文本会话的键不漂移）', () => {
    expect(contentSignature('你好')).toBe('你好');
  });

  it('多模态：文本无缝拼接 + 非文本用摘要参与签名', () => {
    const sig = contentSignature([
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);

    expect(sig).toContain('看图');
    expect(sig).toContain('[image_url:');
    expect(sig).not.toContain('base64,AAAA'); // 原文不入键（只入 8 位摘要）
  });

  it('纯图片签名非空（修复点）', () => {
    const sig = contentSignature([{ type: 'image_url', image_url: { url: 'x' } }]);
    expect(sig).not.toBe('');
  });

  it('两张不同的图片签名不同', () => {
    const a = contentSignature([{ type: 'image_url', image_url: { url: 'a' } }]);
    const b = contentSignature([{ type: 'image_url', image_url: { url: 'b' } }]);
    expect(a).not.toBe(b);
  });

  it('空内容返回空串', () => {
    expect(contentSignature(undefined)).toBe('');
    expect(contentSignature(null)).toBe('');
    expect(contentSignature('')).toBe('');
    expect(contentSignature([])).toBe('');
  });
});

describe('deriveConversationId', () => {
  it('同样的消息派生同样的键', () => {
    const messages = [
      { role: 'system', content: '项目规范' },
      { role: 'user', content: '改一下 README' },
    ];
    expect(deriveConversationId(messages)).toBe(deriveConversationId([...messages]));
  });

  it('⭐ 纯图片会话不再撞键（旧实现会全部撞成空串 hash）', () => {
    const a = deriveConversationId([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'img-a' } }] },
    ]);
    const b = deriveConversationId([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'img-b' } }] },
    ]);

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  it('system 不同 → 会话键不同（同一句话在不同项目里不混）', () => {
    const a = deriveConversationId([
      { role: 'system', content: '项目 A' },
      { role: 'user', content: '继续' },
    ]);
    const b = deriveConversationId([
      { role: 'system', content: '项目 B' },
      { role: 'user', content: '继续' },
    ]);

    expect(a).not.toBe(b);
  });

  it('跳过空的 user 占位消息，取第一个可签名的', () => {
    const id = deriveConversationId([
      { role: 'user', content: '' },
      { role: 'user', content: '真正的问题' },
    ]);
    const direct = deriveConversationId([{ role: 'user', content: '真正的问题' }]);
    expect(id).toBe(direct);
  });

  it('⚠️ 什么都签不出来 → null（不伪造常量键）', () => {
    expect(deriveConversationId([])).toBeNull();
    expect(deriveConversationId([{ role: 'user', content: '' }])).toBeNull();
    expect(deriveConversationId([{ role: 'assistant', content: 'x' }])).toBeNull();
  });

  it('形态是 conv- + 12 hex', () => {
    const id = deriveConversationId([{ role: 'user', content: 'hi' }]);
    expect(id).toMatch(/^conv-[0-9a-f]{12}$/);
  });
});

describe('deriveTurnKey', () => {
  it('取**最后一条** user（同一轮内工具多轮共享键）', () => {
    const key = deriveTurnKey([
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: '第二轮' },
      { role: 'tool', content: '结果' },
    ]);
    expect(key.startsWith('u2:第二轮')).toBe(true);
  });

  it('用户发下一条消息 → 键变化', () => {
    const a = deriveTurnKey([{ role: 'user', content: '问题 A' }]);
    const b = deriveTurnKey([{ role: 'user', content: '问题 B' }]);
    expect(a).not.toBe(b);
  });

  it('内容相同但序号不同 → 键不同（「继续」不会并成同一轮）', () => {
    const a = deriveTurnKey([{ role: 'user', content: '继续' }]);
    const b = deriveTurnKey([
      { role: 'assistant', content: 'x' },
      { role: 'user', content: '继续' },
    ]);
    expect(a).not.toBe(b);
  });

  it('没有 user / 无可签名内容 → 空串', () => {
    expect(deriveTurnKey([])).toBe('');
    expect(deriveTurnKey([{ role: 'assistant', content: 'x' }])).toBe('');
    expect(deriveTurnKey([{ role: 'user', content: '' }])).toBe('');
  });
});

describe('turnIdOf', () => {
  it('短 ID 恒定且为空键返回空串（不伪造）', () => {
    expect(turnIdOf('')).toBe('');
    expect(turnIdOf('u0:hi')).toMatch(/^[0-9a-f]{8}$/);
    expect(turnIdOf('u0:hi')).toBe(turnIdOf('u0:hi'));
  });
});
