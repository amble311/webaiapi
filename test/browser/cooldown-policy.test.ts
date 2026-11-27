import { describe, expect, it } from 'vitest';

import {
  DEFAULT_BREAKER,
  DEFAULT_SOFT_COOLDOWN,
  emptyBreaker,
  isBreakerOpen,
  noteBreakerFailure,
  remainingSeconds,
  shouldStartSoftCooldown,
  softCooldownMs,
  type BreakerState,
} from '../../src/browser/cooldown-policy.js';

/**
 * 冷却 / 熔断的纯算术。
 *
 * 这些数字决定了「被限流的账号多久后会被再次尝试」，写错的代价是两个极端：
 * 太短 → 反复撞墙；太长 → 账号实际被永久关停（旧实现「越重试越冷」的事故）。
 */

describe('softCooldownMs：指数退避 + 封顶', () => {
  const policy = { baseMs: 120_000, maxMs: 3_600_000 };

  it('第一次就是基础值', () => {
    expect(softCooldownMs(policy, 1)).toBe(120_000);
  });

  it('连续命中按 2 倍放大', () => {
    expect(softCooldownMs(policy, 2)).toBe(240_000);
    expect(softCooldownMs(policy, 3)).toBe(480_000);
  });

  it('封顶后不再增长（不能把账号推到永久不可用）', () => {
    expect(softCooldownMs(policy, 10)).toBe(3_600_000);
    // 极端 streak 不得溢出成负数/Infinity
    expect(softCooldownMs(policy, 10_000)).toBe(3_600_000);
  });

  it('streak <= 1 / 零基础值', () => {
    expect(softCooldownMs(policy, 0)).toBe(120_000);
    expect(softCooldownMs({ baseMs: 0, maxMs: 1000 }, 5)).toBe(0);
  });

  it('默认策略：120s 起、1h 封顶', () => {
    expect(softCooldownMs(DEFAULT_SOFT_COOLDOWN, 1)).toBe(120_000);
    expect(softCooldownMs(DEFAULT_SOFT_COOLDOWN, 99)).toBe(3_600_000);
  });
});

describe('shouldStartSoftCooldown：冷却中不叠加', () => {
  const now = 1_000_000;

  it('没有状态 → 开始', () => {
    expect(shouldStartSoftCooldown(undefined, now)).toBe(true);
  });

  it('⭐ 仍在软冷却中 → 不开始（本次失败不得延长冷却）', () => {
    expect(shouldStartSoftCooldown({ kind: 'soft', until: now + 60_000 }, now)).toBe(false);
  });

  it('软冷却已到期 → 开始新一次（推进 streak）', () => {
    expect(shouldStartSoftCooldown({ kind: 'soft', until: now }, now)).toBe(true);
    expect(shouldStartSoftCooldown({ kind: 'soft', until: now - 1 }, now)).toBe(true);
  });

  it('硬冷却中遇到软失败 → 允许改成软冷却（不同 regime）', () => {
    expect(shouldStartSoftCooldown({ kind: 'hard', until: now + 60_000 }, now)).toBe(true);
  });
});

describe('remainingSeconds', () => {
  it('负数归零，按毫秒精度返回', () => {
    expect(remainingSeconds(1_000, 2_000)).toBe(0);
    expect(remainingSeconds(3_000, 1_000)).toBe(2);
    expect(remainingSeconds(1_500, 1_000)).toBe(0.5);
  });
});

describe('熔断器', () => {
  it('未达阈值只累计，不熔断', () => {
    const policy = { threshold: 3, baseMs: 600_000, maxMs: 21_600_000 };
    let state: BreakerState = emptyBreaker();

    const first = noteBreakerFailure(state, 1000, policy);
    state = first.state;
    expect(first.tripped).toBe(false);
    expect(state.fails).toBe(1);
    expect(state.until).toBe(0);
  });

  it('达阈值触发熔断，计数清零、退避按次数翻倍', () => {
    const policy = { threshold: 3, baseMs: 600_000, maxMs: 21_600_000 };
    let state: BreakerState = emptyBreaker();
    let now = 1000;

    for (let i = 0; i < 2; i += 1) {
      const step = noteBreakerFailure(state, now, policy);
      state = step.state;
    }
    const tripped = noteBreakerFailure(state, now, policy);
    state = tripped.state;

    expect(tripped.tripped).toBe(true);
    expect(state.fails).toBe(0);
    expect(state.trips).toBe(1);
    expect(state.until).toBe(now + 600_000);

    // 第二次熔断：翻倍
    state = { fails: 2, trips: 1, until: 0 };
    now += 10_000;
    const second = noteBreakerFailure(state, now, policy);
    expect(second.state.until).toBe(now + 1_200_000);
  });

  it('封顶不退化成 Infinity', () => {
    const policy = { threshold: 1, baseMs: 600_000, maxMs: 3_600_000 };
    const state = noteBreakerFailure({ fails: 0, trips: 50, until: 0 }, 0, policy);
    expect(state.state.until).toBe(3_600_000);
  });

  it('isBreakerOpen 只看截止时间', () => {
    expect(isBreakerOpen(undefined, 100)).toBe(false);
    expect(isBreakerOpen({ fails: 0, trips: 1, until: 100 }, 99)).toBe(true);
    expect(isBreakerOpen({ fails: 0, trips: 1, until: 100 }, 100)).toBe(false);
  });

  it('默认策略：3 次 / 10 分钟', () => {
    expect(DEFAULT_BREAKER.threshold).toBe(3);
    expect(DEFAULT_BREAKER.baseMs).toBe(600_000);
  });
});
