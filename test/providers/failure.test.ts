import { describe, expect, it } from 'vitest';

import { classifyFailure, verdictFor } from '../../src/providers/failure.js';

/**
 * 失败分类 → 账号处置。
 *
 * 这张表的价值在于「**换号有没有用**」：
 * - 限流 / 额度 / 登录态：换号有用 → rotatable + 罚号；
 * - 内容审核 / 请求超长 / 页面改版：换号没用 → 立即终止轮转，且不罚号；
 * - 网络抖动：换号有用，但不是账号的错 → 只换不罚。
 */

describe('classifyFailure：账号问题', () => {
  it('平台限流 → 软冷却', () => {
    const verdict = classifyFailure({ notice: '请求过于频繁，请稍后再试' });
    expect(verdict.kind).toBe('rate_limit');
    expect(verdict.penalize).toBe(true);
    expect(verdict.rotatable).toBe(true);
    expect(verdict.cooldown).toBe('soft');
  });

  it('英文限流文案也认', () => {
    expect(classifyFailure({ error: 'Error: Too Many Requests' }).kind).toBe('rate_limit');
  });

  it('额度耗尽 → 硬冷却（等恢复，不做退避）', () => {
    const verdict = classifyFailure({ text: '积分不足，请充值' });
    expect(verdict.kind).toBe('quota_exhausted');
    expect(verdict.cooldown).toBe('hard');
    expect(verdict.penalize).toBe(true);
  });

  it('登录态失效 → 硬冷却 + 提示重新登录', () => {
    const verdict = classifyFailure({ error: new Error('Offline user session not found') });
    expect(verdict.kind).toBe('session_dead');
    expect(verdict.cooldown).toBe('hard');
    expect(verdict.userMessage).toContain('重新登录');
  });
});

describe('classifyFailure：换号无用的确定性失败', () => {
  it('内容审核 → 不罚号、不轮转', () => {
    const verdict = classifyFailure({ text: 'blocked by security policy' });
    expect(verdict.kind).toBe('content_blocked');
    expect(verdict.penalize).toBe(false);
    expect(verdict.rotatable).toBe(false);
    expect(verdict.cooldown).toBe('none');
  });

  it('上下文超长 → 不罚号、不轮转', () => {
    const verdict = classifyFailure({ text: 'prompt is too long' });
    expect(verdict.kind).toBe('request_invalid');
    expect(verdict.rotatable).toBe(false);
  });

  it('⭐ 页面结构变化（找不到输入框）→ 不轮转（换号也一样找不到）', () => {
    const verdict = classifyFailure({ error: new Error('未找到输入框: textarea') });
    expect(verdict.kind).toBe('page_broken');
    expect(verdict.rotatable).toBe(false);
    expect(verdict.penalize).toBe(false);
  });

  it('优先级：内容审核排在限流之前（文案同时命中时按确定性处理）', () => {
    const verdict = classifyFailure({ text: 'content policy 请求过于频繁' });
    expect(verdict.kind).toBe('content_blocked');
  });
});

describe('classifyFailure：网络抖动', () => {
  it('超时 → 可换号但不罚号', () => {
    const verdict = classifyFailure({ error: new Error('page.goto: Timeout 30000ms exceeded') });
    expect(verdict.kind).toBe('transient');
    expect(verdict.penalize).toBe(false);
    expect(verdict.rotatable).toBe(true);
  });

  it('浏览器断开也归 transient', () => {
    expect(classifyFailure({ error: 'Target closed' }).kind).toBe('transient');
  });
});

describe('兜底与纯函数', () => {
  it('认不出来 → unknown（保守：可轮转、不罚号）', () => {
    const verdict = classifyFailure({ error: 'something very weird happened' });
    expect(verdict.kind).toBe('unknown');
    expect(verdict.rotatable).toBe(true);
    expect(verdict.penalize).toBe(false);
  });

  it('空输入 → unknown', () => {
    expect(classifyFailure({}).kind).toBe('unknown');
    expect(classifyFailure({ notice: '   ' }).kind).toBe('unknown');
  });

  it('verdictFor 返回副本（调用方改它不会污染全局表）', () => {
    const a = verdictFor('rate_limit');
    a.userMessage = '被改掉了';
    expect(verdictFor('rate_limit').userMessage).not.toBe('被改掉了');
  });

  it('每种失败都有给客户端看的文案', () => {
    const kinds = [
      'rate_limit',
      'quota_exhausted',
      'session_dead',
      'content_blocked',
      'request_invalid',
      'page_broken',
      'transient',
      'unknown',
    ] as const;

    for (const kind of kinds) {
      expect(verdictFor(kind).userMessage.length).toBeGreaterThan(0);
    }
  });
});
