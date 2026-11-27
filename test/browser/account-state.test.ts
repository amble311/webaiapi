import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  accountCooldownInfo,
  accountCooldownRemaining,
  getAccountStateSnapshot,
  isAccountAvailable,
  isAccountBreakerOpen,
  markAccountFailureHard,
  markAccountFailureSoft,
  markAccountSuccess,
  noteAccountBreakerFailure,
  resetAccountState,
  restoreAccountState,
  type AccountStateEntry,
} from '../../src/browser/manager.js';
import { loadAccountState, saveAccountState } from '../../src/browser/account-state.js';

/**
 * 账号治理：软冷却退避、熔断、状态持久化。
 *
 * ⚠️ 这一组钉住的是「真实事故」：
 * - 冷却中再次失败**不得**延长冷却（否则越重试越冷）；
 * - 成功一次要清掉软冷却与熔断（否则账号被永久压着）；
 * - 落盘只保留**仍然有效**的截止时间（重启不该继续关着已恢复的号）。
 */

const BASE = 60; // 秒
const MAX = 600;

let dir = '';
let statePath = '';

beforeEach(() => {
  resetAccountState();
  dir = mkdtempSync(join(tmpdir(), 'wbai-state-'));
  statePath = join(dir, 'accounts.json');
});

afterEach(() => {
  resetAccountState();
  rmSync(dir, { recursive: true, force: true });
});

describe('markAccountFailureSoft：指数退避', () => {
  it('第一次是基础值', () => {
    const now = 1_000_000;
    const result = markAccountFailureSoft('chatglm', 'acc1', {
      baseSeconds: BASE,
      maxSeconds: MAX,
      now: () => now,
    });

    expect(result.started).toBe(true);
    expect(result.streak).toBe(1);
    expect(result.until).toBe(now + BASE * 1000);
    expect(accountCooldownInfo('chatglm', 'acc1', () => now).kind).toBe('soft');
  });

  it('⭐ 冷却中再次失败：不延长、不推进 streak', () => {
    const now = 1_000_000;
    const first = markAccountFailureSoft('chatglm', 'acc1', {
      baseSeconds: BASE,
      maxSeconds: MAX,
      now: () => now,
    });
    // 模拟「重试/并发探测」在冷却期内又撞一次
    const second = markAccountFailureSoft('chatglm', 'acc1', {
      baseSeconds: BASE,
      maxSeconds: MAX,
      now: () => now + 1000,
    });

    expect(second.started).toBe(false);
    expect(second.until).toBe(first.until);
    expect(second.streak).toBe(1);
  });

  it('冷却到期后再命中：退避翻倍', () => {
    const now = 1_000_000;
    markAccountFailureSoft('chatglm', 'acc1', {
      baseSeconds: BASE,
      maxSeconds: MAX,
      now: () => now,
    });
    const again = markAccountFailureSoft('chatglm', 'acc1', {
      baseSeconds: BASE,
      maxSeconds: MAX,
      now: () => now + BASE * 1000,
    });

    expect(again.started).toBe(true);
    expect(again.streak).toBe(2);
    expect(again.until).toBe(now + BASE * 1000 + BASE * 2000);
  });

  it('封顶不超 maxSeconds', () => {
    const now = 1_000_000;
    let at = now;
    for (let i = 0; i < 20; i += 1) {
      markAccountFailureSoft('chatglm', 'acc1', {
        baseSeconds: BASE,
        maxSeconds: MAX,
        now: () => at,
      });
      at += MAX * 1000;
    }
    const info = accountCooldownInfo('chatglm', 'acc1', () => at);
    expect(info.remainingSeconds).toBeLessThanOrEqual(MAX);
  });
});

describe('硬冷却 / 成功恢复', () => {
  it('硬冷却按固定时长', () => {
    const now = 1_000_000;
    markAccountFailureHard('chatglm', 'acc1', { seconds: 3600, now: () => now });

    expect(accountCooldownInfo('chatglm', 'acc1', () => now).kind).toBe('hard');
    expect(accountCooldownRemaining('chatglm', 'acc1', () => now)).toBe(3600);
  });

  it('⭐ 成功一次清掉软冷却与熔断', () => {
    const now = 1_000_000;
    markAccountFailureSoft('chatglm', 'acc1', { baseSeconds: BASE, now: () => now });
    for (let i = 0; i < 3; i += 1) {
      noteAccountBreakerFailure('chatglm', 'acc1', { threshold: 3, now: () => now });
    }
    expect(isAccountAvailable('chatglm', 'acc1', () => now)).toBe(false);

    markAccountSuccess('chatglm', 'acc1');

    expect(accountCooldownRemaining('chatglm', 'acc1', () => now)).toBe(0);
    expect(isAccountBreakerOpen('chatglm', 'acc1', () => now)).toBe(false);
    expect(isAccountAvailable('chatglm', 'acc1', () => now)).toBe(true);
  });
});

describe('熔断器', () => {
  it('连续 3 次失败 → 不可用；未达阈值仍可用', () => {
    const now = 1_000_000;

    noteAccountBreakerFailure('chatglm', 'acc1', { threshold: 3, now: () => now });
    noteAccountBreakerFailure('chatglm', 'acc1', { threshold: 3, now: () => now });
    expect(isAccountAvailable('chatglm', 'acc1', () => now)).toBe(true);

    const third = noteAccountBreakerFailure('chatglm', 'acc1', { threshold: 3, now: () => now });
    expect(third.tripped).toBe(true);
    expect(isAccountBreakerOpen('chatglm', 'acc1', () => now)).toBe(true);
    expect(isAccountAvailable('chatglm', 'acc1', () => now)).toBe(false);
  });
});

describe('持久化', () => {
  it('只落盘仍然有效的条目（过期冷却/熔断不写）', () => {
    const now = Date.now();
    markAccountFailureSoft('chatglm', 'alive', { baseSeconds: 60, now: () => now });
    markAccountFailureSoft('chatglm', 'expired', { baseSeconds: 0, now: () => now - 10_000 });

    const snapshot = getAccountStateSnapshot();
    const keys = snapshot.map((entry) => entry.key);

    expect(keys).toContain('chatglm:alive');
    expect(keys).not.toContain('chatglm:expired');
  });

  it('保存 → 清空 → 读取恢复', () => {
    markAccountFailureSoft('chatglm', 'acc1', { baseSeconds: 3600, reason: 'rate limit' });
    markAccountFailureHard('chatglm', 'acc2', { seconds: 3600, reason: 'quota' });

    expect(saveAccountState(statePath)).toBe(true);
    const saved = JSON.parse(readFileSync(statePath, 'utf8')) as {
      version: number;
      entries: AccountStateEntry[];
    };
    expect(saved.version).toBe(1);
    expect(saved.entries.length).toBe(2);

    resetAccountState();
    expect(isAccountAvailable('chatglm', 'acc1')).toBe(true);

    const restored = loadAccountState(statePath);
    expect(restored).toBe(2);
    expect(isAccountAvailable('chatglm', 'acc1')).toBe(false);
    expect(accountCooldownInfo('chatglm', 'acc2').kind).toBe('hard');
  });

  it('⭐ 读取时丢弃过期截止时间（重启期间已恢复的号要放出来）', () => {
    const restored = restoreAccountState([
      { key: 'chatglm:old', until: Date.now() - 60_000, kind: 'soft', reason: 'x', streak: 1, breakerFails: 0, breakerTrips: 0, breakerUntil: 0 },
      { key: 'chatglm:new', until: Date.now() + 60_000, kind: 'soft', reason: 'x', streak: 2, breakerFails: 0, breakerTrips: 0, breakerUntil: 0 },
    ]);

    expect(restored).toBe(1);
    expect(isAccountAvailable('chatglm', 'old')).toBe(true);
    expect(isAccountAvailable('chatglm', 'new')).toBe(false);
  });

  it('文件不存在 / 损坏 → 0，且不抛异常', () => {
    expect(loadAccountState(join(dir, 'missing.json'))).toBe(0);

    writeFileSync(statePath, '{ not json', 'utf8');
    expect(loadAccountState(statePath)).toBe(0);
  });

  it('未配置路径时不写盘', () => {
    expect(saveAccountState('')).toBe(false);
  });
});
