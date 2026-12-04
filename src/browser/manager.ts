/**
 * 浏览器统一管理 —— `legacy-python/src/browser/playwright_manager.py` 的 TypeScript 移植。
 *
 * 提供**全局单例**的 Playwright Firefox 实例，供所有 Provider 共享。
 *
 * ## 与原实现的差异（都是有意为之）
 *
 * 1. **不再显式 `playwright.stop()`**：Node 的 `firefox.launch()` 由模块级单例管理
 *    driver 生命周期（进程退出时一并结束），没有 Python 那种「手动 start/stop」API。
 *    这对我们反而更安全 —— 服务重启不会遗留 driver 进程。
 * 2. **`addInitScript({ content })` 而非裸字符串**：Playwright Node 里裸字符串会被
 *    当成**脚本文件路径**，必须显式给 `content`。
 * 3. `asyncio.Lock` → 自实现的 {@link Mutex}（Node 没有内置异步锁）。
 * 4. 凭证读取复用 {@link loadAuth}（Python 在 manager 与 cdp_capture 里各写了一份）。
 *
 * ## 三条必须守住的铁律（都对应真实事故，见 docs/hard-constraints.md）
 *
 * - **健康检查必须廉价**：只用 `isConnected()` / `isClosed()` 读本地状态。
 *   ⚠️ 旧实现用 `await browser.version()`（RPC），页面繁忙时超时 → 误判「已断开」
 *   → 又 launch 一个新 Firefox，旧的还活着（实测堆到 3 组 / 21 进程 / 3.5GB）。
 * - **重建前必须先释放**：`disposeSharedBrowser()`（close page/context/browser + 清引用）。
 *   只把 `initialized = false` 会留下孤儿进程。
 * - **同一账号同一时刻只能服务一个角色**：账号角色/冷却/busy 原语在这里共享，
 *   但「挑哪个账号」的业务决策留在 provider 与 router 里。
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { firefox, type Browser, type BrowserContext, type Page } from 'playwright';

import { expandHome, settings } from '../config.js';
import { logger } from '../log/logger.js';
import { humanPause } from './human.js';
import { iife } from './js-eval.js';
import { clearStaleProfileLock } from './profile-lock.js';
import { ensureDisplay, hasDisplay, hasXvfb } from './xvfb.js';
import {
  emptyBreaker,
  isBreakerOpen,
  noteBreakerFailure,
  remainingSeconds,
  shouldStartSoftCooldown,
  softCooldownMs,
  type BreakerState,
  type CoolKind,
} from './cooldown-policy.js';
import { Mutex } from '../utils/mutex.js';
import {
  type CapturedCookie,
  authFilePath,
  loadAuth,
  normalizeCookies,
} from './credentials.js';
import { SSE_CAPTURE_JS } from './sse-capture.js';
import { STEALTH_JS } from './stealth.js';

/* ------------------------------------------------------------------ */
/* 全局状态                                                            */
/* ------------------------------------------------------------------ */

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
let initialized = false;

const initLock = new Mutex();

/** 辅助通道：channelKey → Page / BrowserContext。 */
const channelPages = new Map<string, Page>();
const channelContexts = new Map<string, BrowserContext>();

/* ------------------------------------------------------------------ */
/* 账号角色 / 冷却 / busy（跨 provider 共享的「账号基础设施」）          */
/* ------------------------------------------------------------------ */

/** `{platform}:{accountId}` → 角色（main / aux）。 */
const accountRole = new Map<string, string>();

/** 一个账号的冷却状态。 */
interface CooldownState {
  /** 截止时间戳（ms）。 */
  until: number;
  kind: CoolKind;
  reason: string;
  /** 连续软冷却次数（决定指数退避；成功或硬冷却时清零）。 */
  streak: number;
}

/** `{platform}:{accountId}` → 冷却状态。 */
const accountCooldown = new Map<string, CooldownState>();

/** `{platform}:{accountId}` → 熔断器状态（与软冷却正交，成功才清零）。 */
const accountBreaker = new Map<string, BreakerState>();

/** `{platform}:{accountId}` → 正在该账号上干活的重入计数。 */
const accountBusy = new Map<string, number>();

/**
 * `{platform}:{accountId}` → 最近一次**被服务使用**的时刻（ms）。
 *
 * 用途：会话保鲜（`session-refresh`）要跳过「刚用过」的账号 —— 同一个账号
 * 同时开两个浏览器（服务页 + 保鲜页）是真实风险：平台的会话可能被顶掉或
 * 轮换，表现为「刚还能用，测一次就失效」（2026-11-21 事故）。
 */
const accountLastUsedAt = new Map<string, number>();

/**
 * 账号状态是否**有未落盘**的变更。
 *
 * 冷却/熔断是运维事实，重启丢光会让服务一启动就拿刚被限流的号去撞墙；
 * 由 `browser/account-state.ts` 按这个标记做周期落盘（manager 不做 IO）。
 */
let stateDirty = false;

function markDirty(): void {
  stateDirty = true;
}

/** 账号在共享状态里的键（约定 `{platform}:{accountId}`）。 */
export function accountKey(platform: string, accountId: string): string {
  return `${platform}:${accountId}`;
}

/**
 * 标记「正在这个账号上干活」（provider 在拿到锁之后调用）。
 *
 * ⚠️ 这是**重入计数**，必须与 {@link exitAccount} 成对（放 `finally`），
 * 否则计数泄漏会让账号被永久当成「正忙」。
 */
export function enterAccount(platform: string, accountId: string): void {
  const key = accountKey(platform, accountId);
  accountBusy.set(key, (accountBusy.get(key) ?? 0) + 1);
  accountLastUsedAt.set(key, Date.now());
}

/**
 * 记录「这个账号刚被服务用过」。
 *
 * 与 {@link enterAccount} 的区别：deepseek / chatgpt 的 `chatStream` 自己不调
 * `enterAccount`，所以**路由层选中候选时**要显式调一次，才能覆盖所有 Provider。
 */
export function noteAccountUsed(platform: string, accountId: string): void {
  if (!platform || !accountId) return;
  accountLastUsedAt.set(accountKey(platform, accountId), Date.now());
}

/**
 * 该账号是否在最近 `withinSeconds` 秒内被服务用过。
 *
 * 会话保鲜据此跳过「热账号」：同一账号同时开两个浏览器，平台侧可能顶掉会话。
 * 从未用过 → 返回 false（可以保鲜）。
 */
export function wasAccountUsedRecently(
  platform: string,
  accountId: string,
  withinSeconds: number,
  now: () => number = Date.now,
): boolean {
  const at = accountLastUsedAt.get(accountKey(platform, accountId));
  if (at === undefined) return false;
  return now() - at < Math.max(0, withinSeconds) * 1000;
}

/** 解除「正在这个账号上干活」的标记（与 {@link enterAccount} 配对）。 */
export function exitAccount(platform: string, accountId: string): void {
  const key = accountKey(platform, accountId);
  const left = (accountBusy.get(key) ?? 0) - 1;
  if (left > 0) accountBusy.set(key, left);
  else accountBusy.delete(key);
}

/** 该账号此刻是否有人正在用。 */
export function isAccountBusy(platform: string, accountId: string): boolean {
  return (accountBusy.get(accountKey(platform, accountId)) ?? 0) > 0;
}

/**
 * 把 busy 占用从旧账号转移到新账号。
 *
 * ⚠️ **换号时必须调用**。原因：`enterAccount()` 是按**进入时**的账号登记 busy 的，
 * 而 `chatStream()` 的 `finally` 只会 `exitAccount(当前账号)` —— 主通道被限流换号后
 * 账号已经变了，两个账号对不上：**旧账号的 busy 计数永远不会归零**
 * （被永久当成「正忙」，辅助通道挑账号、主通道再换号都会一直避开它）。
 * 这里一次性完成「旧的退出 + 新的进入」，使重入计数配平。
 */
export function transferAccountBusy(
  platform: string,
  oldAccountId: string,
  newAccountId: string,
): void {
  if (!oldAccountId || !newAccountId) return;
  // 同号 = 没有「转移」这回事（否则会多记一次 busy）
  if (oldAccountId === newAccountId) return;

  exitAccount(platform, oldAccountId);
  enterAccount(platform, newAccountId);
}

/** 登记某账号当前服务的角色（main / aux）。 */
export function setAccountRole(platform: string, accountId: string, role: string): void {
  if (platform && accountId && role) accountRole.set(accountKey(platform, accountId), role);
}

/** 查询某账号的服务角色（未登记返回 undefined）。 */
export function getAccountRole(platform: string, accountId: string): string | undefined {
  return accountRole.get(accountKey(platform, accountId));
}

/** 释放某账号的角色占用（传了 `role` 时只在匹配时释放）。 */
export function clearAccountRole(platform: string, accountId: string, role?: string): void {
  const key = accountKey(platform, accountId);
  if (role === undefined || accountRole.get(key) === role) accountRole.delete(key);
}

/**
 * 把账号标记为**固定时长**冷却（硬冷却语义），返回冷却截止时间戳。
 *
 * 保留这个入口给「额度耗尽 / 登录失效 —— 等固定恢复时刻」以及既有调用方；
 * 平台限流请用 {@link markAccountFailureSoft}（带指数退避、冷却中不叠加）。
 */
export function markAccountCooldown(
  platform: string,
  accountId: string,
  seconds: number,
  now: () => number = Date.now,
): number {
  const at = now();
  const until = at + Math.max(0, seconds) * 1000;
  if (platform && accountId) {
    accountCooldown.set(accountKey(platform, accountId), {
      until,
      kind: 'hard',
      reason: 'cooldown',
      streak: 0,
    });
    markDirty();
  }
  return until;
}

/** 软冷却参数（秒）。null/undefined 的字段回落到配置默认值。 */
export interface SoftCooldownOptions {
  baseSeconds?: number;
  maxSeconds?: number;
  reason?: string;
  now?: () => number;
}

/**
 * 记录一次**软失败**（限流 / 临时不可用）→ 指数退避冷却。
 *
 * ⚠️ 若账号**已经在软冷却中**，本次调用不会延长截止时间、也不会推进 streak
 * （这正是「越重试越冷、整池被封顶」的反面）。调用方可以据此判断
 * 「这次失败是不是我们已经知道的那一次」。
 *
 * @returns 生效的截止时间、累计连续次数、以及本次是否真的新开了一次冷却
 */
export function markAccountFailureSoft(
  platform: string,
  accountId: string,
  options: SoftCooldownOptions = {},
): { until: number; streak: number; started: boolean } {
  if (!platform || !accountId) {
    return { until: 0, streak: 0, started: false };
  }
  const now = (options.now ?? Date.now)();
  const key = accountKey(platform, accountId);
  const prev = accountCooldown.get(key);

  if (!shouldStartSoftCooldown(prev, now)) {
    return { until: prev?.until ?? 0, streak: prev?.streak ?? 0, started: false };
  }

  const baseSeconds = options.baseSeconds ?? settings.accountCooldownSeconds;
  const maxSeconds = options.maxSeconds ?? settings.accountCooldownMaxSeconds;
  // 硬冷却之后重新开始计数：streak 只统计**连续**的软冷却。
  const streak = (prev?.kind === 'soft' ? prev.streak : 0) + 1;
  const durationMs = softCooldownMs(
    { baseMs: baseSeconds * 1000, maxMs: maxSeconds * 1000 },
    streak,
  );

  const until = now + durationMs;
  accountCooldown.set(key, {
    until,
    kind: 'soft',
    reason: options.reason ?? 'rate limit',
    streak,
  });
  markDirty();
  return { until, streak, started: true };
}

/** 保持一段时间不冷却（例如「等额度恢复」）。 */
export function markAccountFailureHard(
  platform: string,
  accountId: string,
  options: { seconds: number; reason?: string; now?: () => number },
): number {
  if (!platform || !accountId) return 0;
  const now = (options.now ?? Date.now)();
  const until = now + Math.max(0, options.seconds) * 1000;
  accountCooldown.set(accountKey(platform, accountId), {
    until,
    kind: 'hard',
    reason: options.reason ?? 'hard cooldown',
    streak: 0,
  });
  markDirty();
  return until;
}

/**
 * 账号**成功**了一次：清掉软冷却、连续计数与熔断器。
 *
 * 硬冷却（额度耗尽 / 登录失效）不在这里恢复 —— 它们的恢复证据是「额度恢复 /
 * 重新登录」，不是「恰好成功了一次」。但真成功了说明事实已恢复，一并清掉更安全。
 */
export function markAccountSuccess(platform: string, accountId: string): void {
  if (!platform || !accountId) return;
  const key = accountKey(platform, accountId);
  const hadCooldown = accountCooldown.delete(key);
  const hadBreaker = accountBreaker.delete(key);
  if (hadCooldown || hadBreaker) markDirty();
}

/** 熔断器参数（秒）。 */
export interface BreakerOptions {
  threshold?: number;
  baseSeconds?: number;
  maxSeconds?: number;
  now?: () => number;
}

/**
 * 喂一次「非预期失败」给熔断器。
 *
 * 与软冷却**分开计数**：软限流有权威恢复时刻，混进熔断会让用户正常重试越堆越厚。
 * 这里只接「不知道原因的失败」（传输层 / 页面异常 / 空回复）。
 *
 * @returns 本次是否触发熔断，以及熔断截止时间
 */
export function noteAccountBreakerFailure(
  platform: string,
  accountId: string,
  options: BreakerOptions = {},
): { tripped: boolean; until: number } {
  if (!platform || !accountId) return { tripped: false, until: 0 };
  const now = (options.now ?? Date.now)();
  const key = accountKey(platform, accountId);
  const prev = accountBreaker.get(key) ?? emptyBreaker();

  const { state, tripped } = noteBreakerFailure(prev, now, {
    threshold: options.threshold ?? settings.accountBreakerThreshold,
    baseMs: (options.baseSeconds ?? settings.accountBreakerSeconds) * 1000,
    maxMs: (options.baseSeconds ?? settings.accountBreakerSeconds) * 1000 * 6,
  });

  accountBreaker.set(key, state);
  markDirty();
  return { tripped, until: state.until };
}

/** 账号剩余冷却秒数（0 表示不在冷却中）。 */
export function accountCooldownRemaining(
  platform: string,
  accountId: string,
  now: () => number = Date.now,
): number {
  const state = accountCooldown.get(accountKey(platform, accountId));
  if (!state) return 0;
  return remainingSeconds(state.until, now());
}

/** 该账号是否在冷却中。 */
export function isAccountCooling(
  platform: string,
  accountId: string,
  now: () => number = Date.now,
): boolean {
  return accountCooldownRemaining(platform, accountId, now) > 0;
}

/** 冷却详情（`/v1/status` 与日志用）。不在冷却时 `remainingSeconds` 为 0。 */
export function accountCooldownInfo(
  platform: string,
  accountId: string,
  now: () => number = Date.now,
): { remainingSeconds: number; kind: CoolKind; reason: string; streak: number } {
  const state = accountCooldown.get(accountKey(platform, accountId));
  if (!state) return { remainingSeconds: 0, kind: 'soft', reason: '', streak: 0 };
  return {
    remainingSeconds: remainingSeconds(state.until, now()),
    kind: state.kind,
    reason: state.reason,
    streak: state.streak,
  };
}

/** 熔断是否生效。 */
export function isAccountBreakerOpen(
  platform: string,
  accountId: string,
  now: () => number = Date.now,
): boolean {
  return isBreakerOpen(accountBreaker.get(accountKey(platform, accountId)), now());
}

/**
 * 账号此刻是否**可以接活**：不在冷却、不在熔断。
 *
 * ⚠️ 这是选号侧的唯一判定入口 —— 兜底路径也必须用它，否则「保底」会在最后
 * 一道失效（真实事故：冷却兜底把刚触底/刚熔断的号又捞回来）。
 */
export function isAccountAvailable(
  platform: string,
  accountId: string,
  now: () => number = Date.now,
): boolean {
  const at = now();
  if (accountCooldownRemaining(platform, accountId, () => at) > 0) return false;
  return !isAccountBreakerOpen(platform, accountId, () => at);
}

/** 该账号当前的**在途**请求数（浏览器版每账号其实是串行的，1 已到顶）。 */
export function accountInFlight(platform: string, accountId: string): number {
  return accountBusy.get(accountKey(platform, accountId)) ?? 0;
}

/** 落盘用的一条账号状态。 */
export interface AccountStateEntry {
  key: string;
  until: number;
  kind: CoolKind;
  reason: string;
  streak: number;
  breakerFails: number;
  breakerTrips: number;
  breakerUntil: number;
}

/** 导出**仍需保留**的账号状态（过期的冷却/熔断不落盘，避免文件越积越大）。 */
export function getAccountStateSnapshot(now: () => number = Date.now): AccountStateEntry[] {
  const at = now();
  const keys = new Set<string>([...accountCooldown.keys(), ...accountBreaker.keys()]);
  const out: AccountStateEntry[] = [];

  for (const key of keys) {
    const cooldown = accountCooldown.get(key);
    const breaker = accountBreaker.get(key);
    const cooling = cooldown !== undefined && cooldown.until > at;
    const tripped = breaker !== undefined && breaker.until > at;
    const pending = (breaker?.fails ?? 0) > 0;

    if (!cooling && !tripped && !pending) continue;

    out.push({
      key,
      until: cooling && cooldown ? cooldown.until : 0,
      kind: cooldown?.kind ?? 'soft',
      reason: cooldown?.reason ?? '',
      streak: cooldown?.streak ?? 0,
      breakerFails: breaker?.fails ?? 0,
      breakerTrips: breaker?.trips ?? 0,
      breakerUntil: tripped && breaker ? breaker.until : 0,
    });
  }

  return out;
}

/**
 * 从落盘数据恢复账号状态。
 *
 * 过期的截止时间一律丢弃（重启期间已经恢复的账号不该继续被关着）。
 *
 * @returns 实际恢复的条目数
 */
export function restoreAccountState(
  entries: ReadonlyArray<AccountStateEntry>,
  now: () => number = Date.now,
): number {
  const at = now();
  let restored = 0;

  for (const entry of entries) {
    if (!entry || typeof entry.key !== 'string' || !entry.key) continue;

    if (entry.until > at) {
      accountCooldown.set(entry.key, {
        until: entry.until,
        kind: entry.kind === 'hard' ? 'hard' : 'soft',
        reason: typeof entry.reason === 'string' ? entry.reason : '',
        streak: Number.isFinite(entry.streak) ? entry.streak : 0,
      });
      restored += 1;
    }

    if (entry.breakerUntil > at || entry.breakerFails > 0) {
      accountBreaker.set(entry.key, {
        fails: Number.isFinite(entry.breakerFails) ? entry.breakerFails : 0,
        trips: Number.isFinite(entry.breakerTrips) ? entry.breakerTrips : 0,
        until: entry.breakerUntil > at ? entry.breakerUntil : 0,
      });
    }
  }

  if (restored > 0) markDirty();
  return restored;
}

/** 是否还有未落盘的变更（`account-state.ts` 周期性检查）。 */
export function isAccountStateDirty(): boolean {
  return stateDirty;
}

/** 落盘成功后调用。 */
export function clearAccountStateDirty(): void {
  stateDirty = false;
}

/** 仅供测试：清空全部账号状态。 */
export function resetAccountState(): void {
  accountRole.clear();
  accountCooldown.clear();
  accountBreaker.clear();
  accountBusy.clear();
  accountLastUsedAt.clear();
  stateDirty = false;
}

/* ------------------------------------------------------------------ */
/* 辅助通道页面                                                        */
/* ------------------------------------------------------------------ */

/** 给页面注入 stealth + SSE 捕获脚本（顺序与 Python 一致）。 */
async function injectPageScripts(target: Page): Promise<void> {
  await target.addInitScript({ content: STEALTH_JS });
  await target.addInitScript({ content: SSE_CAPTURE_JS });
}

/** 关闭并清掉某个通道的 context / page。 */
/**
 * 解析浏览器代理：`BROWSER_PROXY` 优先，其次环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）。
 *
 * ⚠️ Playwright 的 `launch()` **不会**自动使用这些环境变量，必须显式传 `proxy` 选项。
 */
export function resolveBrowserProxy(): string {
  try {
    const fromSettings = String(
      (settings as unknown as { browserProxy?: string }).browserProxy ?? '',
    ).trim();
    if (fromSettings) return fromSettings;
  } catch {
    // 忽略
  }
  const env = process.env;
  return (
    String(env['HTTPS_PROXY'] ?? '').trim() ||
    String(env['https_proxy'] ?? '').trim() ||
    String(env['HTTP_PROXY'] ?? '').trim() ||
    String(env['http_proxy'] ?? '').trim() ||
    String(env['ALL_PROXY'] ?? '').trim() ||
    String(env['all_proxy'] ?? '').trim()
  );
}

export async function disposeChannel(channelKey: string): Promise<void> {
  const ctx = channelContexts.get(channelKey);
  channelContexts.delete(channelKey);
  channelPages.delete(channelKey);
  platformPages.delete(channelKey);

  if (ctx) {
    try {
      await ctx.close();
    } catch (error) {
      logger.debug(`关闭通道 ${channelKey} 的 context 失败（可忽略）: ${String(error)}`);
    }
  }
}

/**
 * 关闭所有通道。
 *
 * ⚠️ 浏览器重建/关闭时**必须**调用，否则会留下孤儿 context
 * （占内存，且再也无法从 Node 侧关掉）。
 */
export async function disposeAllChannels(): Promise<void> {
  for (const key of [...channelContexts.keys()]) {
    await disposeChannel(key);
  }
  channelContexts.clear();
  channelPages.clear();
}

/**
 * 返回（必要时创建）某个「通道」的页面：**独立 context** + 指定账号的 cookie。
 *
 * ⚠️ 与 {@link newWorkPage} 的区别：`newWorkPage()` 是在**同一个 context** 里再开一页
 * （cookie 与主页面共享 → 同一个账号）；本函数开的是**另一个 context**
 * （cookie 独立 → 可以换账号，从而绕开「同一账号同时只能有一个对话」的平台限制）。
 *
 * 这是辅助任务能与主对话**真并行**的唯一方式。
 */
export async function getChannelPage(
  channelKey: string,
  platform: string,
  accountId: string,
): Promise<Page | null> {
  if (!channelKey || !accountId) return null;

  try {
    const shared = await getBrowser();
    if (!shared.browser) return null;
  } catch {
    return null;
  }

  const existing = channelPages.get(channelKey);
  if (existing) {
    try {
      if (!existing.isClosed()) return existing;
    } catch {
      // 句柄失效 → 重建
    }
  }
  await disposeChannel(channelKey);

  try {
    const shared = await getBrowser();
    /* 恢复上次的 cookie / localStorage（没有就开一个干净的）—— 否则每次重启
     * 每个账号都是「新设备」，登录态只能靠注入的旧凭证。 */
    const statePath = channelStatePath(channelKey);
    const hasState = Boolean(statePath) && existsSync(statePath);
    const ctx = await shared.browser.newContext(hasState ? { storageState: statePath } : {});

    // 注入脚本必须在导航**之前** addInitScript
    try {
      await injectPageScriptsIntoContext(ctx);
    } catch (error) {
      logger.warn(`辅助通道 ${channelKey} 注入脚本失败: ${String(error)}`);
    }

    const auth = loadAuth(platform, { accountId });
    const cookies = auth?.cookies ?? [];
    if (cookies.length > 0) {
      try {
        await ctx.addCookies(normalizeCookies(cookies) as Parameters<BrowserContext['addCookies']>[0]);
      } catch (error) {
        logger.warn(`辅助通道 ${channelKey} 注入 Cookie 失败: ${String(error)}`);
      }
    }

    const newPage = await ctx.newPage();
    channelContexts.set(channelKey, ctx);
    channelPages.set(channelKey, newPage);
    logger.info(
      `辅助通道页面已创建: ${channelKey}（账号 ${accountId}，独立 context，${cookies.length} 个 Cookie` +
        `${hasState ? '，已恢复上次状态' : ''}）`,
    );
    return newPage;
  } catch (error) {
    logger.error(`创建辅助通道页面失败 ${channelKey}: ${String(error)}`);
    return null;
  }
}

/** 给一个 context 注入两项 init script（新建 context 时用）。 */
async function injectPageScriptsIntoContext(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript({ content: STEALTH_JS });
  await ctx.addInitScript({ content: SSE_CAPTURE_JS });
}

/* ------------------------------------------------------------------ */
/* 每个平台一个独立页面（替代共享 page）                               */
/* ------------------------------------------------------------------ */

/**
 * 取某个平台的**专属页面**（独立 context，与其它平台完全隔离）。
 *
 * 为什么不再共用一个 page（2026-12-01 实测）：三个平台轮流用同一个页面时，
 * 任何一方导航（预热 / 登录检查 / 建新对话）都会把页面从别人脚下抽走，
 * 表现为「找不到输入框 / 网页结构异常」，而登录流程单开浏览器所以一切正常。
 *
 * 每个平台一个 context 后：
 * - 预热、保活、请求各用各的页面，互不影响；
 * - cookie 天然按域名隔离（跨平台本来就不共享）；
 * - 状态用 `storageState` 落盘（与槽位同一套）。
 */
const platformPages = new Map<string, Page>();

/** 平台页面的通道 key（同时用于状态落盘文件名）。 */
export function platformPageKey(platform: string): string {
  return `platform:${platform}`;
}

/** 取（或创建）平台专属页面；accountId 用于注入该账号的 cookie。 */
export async function getPlatformPage(platform: string, accountId: string): Promise<Page> {
  const key = platformPageKey(platform);
  const cached = platformPages.get(key);
  if (cached) {
    try {
      if (!cached.isClosed()) return cached;
    } catch {
      // 句柄失效 → 重建
    }
  }
  await disposeChannel(key);

  const shared = await getBrowser();
  const statePath = channelStatePath(key);
  /* 恢复上次状态：chatglm 的登录态依赖 localStorage/cookie 的组合，
   * 只注入凭证文件的 cookie 会被判成访客（实测）。 */
  const hasState = Boolean(statePath) && existsSync(statePath);
  const ctx = await shared.browser.newContext(hasState ? { storageState: statePath } : {});

  try {
    await injectPageScriptsIntoContext(ctx);
  } catch (error) {
    logger.warn(`平台 ${platform} 注入脚本失败: ${String(error)}`);
  }
  // 注入该账号的 cookie（不同平台域名不同，天然隔离）
  await loadCookies(platform, accountId, ctx).catch(() => false);

  const newPage = await ctx.newPage();
  channelContexts.set(key, ctx);
  channelPages.set(key, newPage);
  platformPages.set(key, newPage);
  logger.info(
    `平台页面已创建: ${platform}（独立 context，账号 ${accountId}` +
      `${hasState ? '，已恢复上次状态' : ''}）`,
  );
  return newPage;
}

/** 释放所有平台页面（浏览器重建时）。 */
export function clearPlatformPages(): void {
  for (const key of platformPages.keys()) void disposeChannel(key);
  platformPages.clear();
}

/* ------------------------------------------------------------------ */
/* 孤儿进程清理 / 释放                                                 */
/* ------------------------------------------------------------------ */

/**
 * 清理**孤儿** playwright Firefox / driver 进程（上一次服务运行留下的）。
 *
 * 只在启动全新实例前调用。判据是「父进程是 init(1)」—— 说明启动它的进程已经退出，
 * 没有任何一方还持有它，属于纯垃圾。
 *
 * ⚠️ 只匹配 `ms-playwright/.../firefox`，不会碰用户自己登录用的系统 Firefox。
 */
export function sweepOrphanBrowsers(): number {
  let killed = 0;

  let out: string;
  try {
    out = execFileSync('ps', ['-eo', 'pid=,ppid=,cmd='], {
      encoding: 'utf8',
      timeout: 5000,
    });
  } catch (error) {
    logger.debug(`扫描孤儿浏览器进程失败: ${String(error)}`);
    return 0;
  }

  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/, 3);
    if (parts.length < 3) continue;

    const pid = Number.parseInt(parts[0] as string, 10);
    const ppid = Number.parseInt(parts[1] as string, 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;

    const cmd = parts[2] as string;
    if (ppid !== 1 || pid === process.pid) continue;
    if (!cmd.includes('ms-playwright')) continue;
    if (!cmd.includes('/firefox/firefox') && !cmd.includes('playwright/driver/node')) continue;

    try {
      process.kill(pid, 'SIGTERM');
      killed += 1;
    } catch {
      // 进程可能已经退出
    }
  }

  if (killed > 0) {
    logger.warn(`清理了 ${killed} 个孤儿 playwright 进程（上次服务运行残留）`);
  }
  return killed;
}

/**
 * 释放当前（多半已失效的）浏览器实例。
 *
 * ⚠️ **重建前必须先释放**：旧实现只把 `initialized` 置 false 就 `launch()` 新实例，
 * 旧 Firefox 永远不会退出（Python 侧引用被覆盖后没有任何代码再去关它）。
 */
export async function disposeSharedBrowser(): Promise<void> {
  // 辅助通道的 context 属于这个浏览器实例，必须先一并释放，
  // 否则重建后会留下孤儿 context。
  try {
    await disposeAllChannels();
  } catch (error) {
    logger.debug(`释放辅助通道失败（可忽略）: ${String(error)}`);
  }

  for (const [obj, name] of [
    [page, 'page'],
    [context, 'context'],
    [browser, 'browser'],
  ] as const) {
    if (!obj) continue;
    try {
      await obj.close();
    } catch (error) {
      logger.debug(`关闭旧 ${name} 失败（连接已断，可忽略）: ${String(error)}`);
    }
  }

  // 平台页面属于这个浏览器实例，句柄一并作废（重建时重新创建）
  platformPages.clear();

  browser = null;
  context = null;
  page = null;
  initialized = false;
}

/* ------------------------------------------------------------------ */
/* 获取 / 创建浏览器                                                   */
/* ------------------------------------------------------------------ */

export interface SharedBrowser {
  browser: Browser;
  context: BrowserContext;
  page: Page;
}

/** 显示方案（纯函数结果，便于单测）。 */
export interface DisplayPlan {
  headless: boolean;
  /** 是否**无视桌面 DISPLAY**，另起一个专用 Xvfb（窗口对用户不可见）。 */
  preferOwnDisplay: boolean;
  reason: string;
}

/**
 * 纯函数：决定「无头 / 用桌面显示 / 起专用隐藏显示」。
 *
 * ⚠️ 为什么「有头 + 隐藏」要另起 Xvfb，而不是直接无头：
 * 无头会改变 `screen` / WebGL / 字体度量（平台可直接据此判定自动化）；
 * 而 headed + 专用虚拟屏，浏览器看到的是一个**正常显示**，只是用户桌面上看不到窗口。
 */
export function planDisplayMode(input: {
  headlessRequested: boolean;
  hiddenWindow: boolean;
  hasDesktopDisplay: boolean;
  hasXvfbBinary: boolean;
}): DisplayPlan {
  if (input.headlessRequested) {
    return { headless: true, preferOwnDisplay: false, reason: 'BROWSER_HEADLESS=true' };
  }
  if (input.hiddenWindow && input.hasXvfbBinary) {
    return { headless: false, preferOwnDisplay: true, reason: '有头 + 隐藏（专用 Xvfb）' };
  }
  if (input.hasDesktopDisplay) {
    return {
      headless: false,
      preferOwnDisplay: false,
      reason: input.hiddenWindow ? '未装 Xvfb，只能用桌面显示（窗口可见）' : '使用桌面显示',
    };
  }
  if (input.hasXvfbBinary) {
    return { headless: false, preferOwnDisplay: true, reason: '没有桌面显示 → 用 Xvfb' };
  }
  return { headless: true, preferOwnDisplay: false, reason: '没有可用显示 → 退回无头' };
}

/**
 * 决定这次用不用无头、以及用哪个 `DISPLAY`。
 *
 * 默认策略（2026-11-30）：**有头但隐藏** —— 另起专用 Xvfb，窗口不弹到用户桌面。
 * 想看窗口就设 `BROWSER_HIDDEN_WINDOW=false`；服务器要无头就设 `BROWSER_HEADLESS=true`。
 */
export async function resolveHeadlessMode(): Promise<{
  headless: boolean;
  display: string | null;
}> {
  const plan = planDisplayMode({
    headlessRequested: settings.browserHeadless,
    hiddenWindow: settings.browserHiddenWindow,
    hasDesktopDisplay: hasDisplay(),
    hasXvfbBinary: hasXvfb(),
  });

  if (plan.headless) {
    logger.info(`浏览器显示方案：无头（${plan.reason}）`);
    return { headless: true, display: process.env['DISPLAY'] ?? null };
  }

  let display = await ensureDisplay({ preferOwn: plan.preferOwnDisplay });
  if (!display && plan.preferOwnDisplay) {
    logger.warn(`专用显示启动失败（${plan.reason}）→ 退回桌面显示`);
    display = await ensureDisplay();
  }
  if (!display) {
    logger.warn('没有可用显示 → 退回无头（拟真度下降）');
    return { headless: true, display: null };
  }

  logger.info(`浏览器显示方案：有头 / ${plan.reason} / DISPLAY=${display}`);
  return { headless: false, display };
}

/**
 * 获取或创建共享的 Playwright Firefox 实例。
 *
 * 健康检查**只读本地状态**（不发 RPC），见文件头「三条铁律」。
 */
/* ------------------------------------------------------------------ */
/* 每账号独立浏览器（独立进程 + 独立档案）                             */
/* ------------------------------------------------------------------ */

/**
 * 账号级与平台级隔离的浏览器。
 *
 * ## 为什么不再共用一个 page（2026-12-04 事故后的架构调整）
 * 旧架构：**1 个 Firefox 进程 / 1 个档案 / 1 个 page**，四个平台轮流在同一个 tab 上
 * 导航。代价是：
 * 1. **互相踩踏**：deepseek 掉登录停在 `/sign_in` 并自己不停跳转，chatglm 切回时
 *    `page.goto` 抛 `NS_BINDING_ABORTED` → 页面还在 deepseek 上 → chatglm 一整天全挂；
 * 2. **反复整页 reload**：每次切平台都是重新加载 SPA（通义的风控脚本也重新初始化），
 *    这是通义 x5sec 被频繁触发的原因之一；
 * 3. **cookie / 会话串味**：同一档案里多个账号互相覆盖 token（deepseek 的 40003 就踩过）；
 * 4. **无法并行**：同一时刻只能有一个平台在跑。
 *
 * ## 现在的做法
 * `platform:accountId` → **独立 Firefox 进程 + 独立持久化档案**
 * （`~/.ai-api/browser/accounts/<platform>__<account>/`），各自一个 page：
 * - 设备指纹、cookie、localStorage 全部按账号稳定；
 * - 一个账号出事（被风控 / 掉登录 / 浏览器崩）不影响别人；
 * - 不同账号可以真正并行。
 *
 * ⚠️ 进程是**惰性启动**的（第一次要用才开），并且超过
 * {@link ACCOUNT_BROWSER_IDLE_MS} 没被用过会被回收（档案保留，登录态不丢）。
 */
interface AccountBrowserEntry {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  lastUsed: number;
  /** 启动时刻（用于判断凭证文件是否比浏览器新）。 */
  startedAt: number;
  /** 上次从凭证注入 cookie 的时间。 */
  cookiesSyncedAt: number;
}

/** 账号浏览器空闲多久回收（毫秒）。档案保留，下次冷启动约 3-6s。 */
export const ACCOUNT_BROWSER_IDLE_MS = 20 * 60_000;

const accountBrowsers = new Map<string, AccountBrowserEntry>();
const accountLaunching = new Map<string, Promise<AccountBrowserEntry>>();

/** 账号浏览器 key（`platform:accountId`）。 */
export function accountBrowserKey(platform: string, accountId: string): string {
  return `${platform}:${accountId}`;
}

/** 账号专属档案目录。 */
export function accountProfileDir(platform: string, accountId: string): string {
  const base = expandHome(
    settings.browserRuntimeProfileDir ||
      settings.browserProfileDir ||
      '~/.ai-api/browser/profile',
  );
  const root = join(dirname(base), 'accounts');
  return join(root, sanitizeSegment(`${platform}__${accountId}`));
}

/**
 * 首次为该账号建档案时，从**旧的共享档案**复制最小登录状态（一次性迁移）。
 *
 * 为什么需要：0.8.0 之前所有平台共用一个档案，登录态（cookie + localStorage）都在那里；
 * 直接开新目录会是空档案 → 页面变游客。这里只复制必要的几样（13MB 左右），
 * 不复制 1GB 的缓存。
 *
 * ⚠️ 多账号平台：第二个账号不要靠复制（会继承第一个账号的会话），
 * 用 `webaiapi login <platform> --account <id>` 登录到它自己的档案。
 */
function seedAccountProfile(dir: string): void {
  try {
    if (existsSync(join(dir, 'cookies.sqlite'))) return;

    const legacy = expandHome(settings.browserProfileDir || '');
    if (!legacy || !existsSync(join(legacy, 'cookies.sqlite'))) return;
    if (legacy === dir) return;

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = [
      'cookies.sqlite',
      'cookies.sqlite-wal',
      'cookies.sqlite-shm',
      'prefs.js',
      'permissions.sqlite',
      'cert9.db',
      'key4.db',
      'pkcs11.txt',
      'times.json',
    ];
    for (const file of files) {
      const from = join(legacy, file);
      if (existsSync(from)) cpSync(from, join(dir, file), { recursive: false, force: true });
    }
    const storage = join(legacy, 'storage', 'default');
    if (existsSync(storage)) {
      cpSync(storage, join(dir, 'storage', 'default'), { recursive: true, force: true });
    }
    logger.info(`[account-browser] 已从旧共享档案迁移登录状态到 ${dir}`);
  } catch (error) {
    logger.warn(`[account-browser] 迁移旧档案失败: ${String(error)}`);
  }
}

/** 档案目录名只保留安全字符（accountId 里可能有 `/`、空格等）。 */
function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-');
  return cleaned.slice(0, 120) || 'account';
}

/**
 * 取某个账号**自己的**页面（没有就启动一个独立浏览器）。
 *
 * 并发安全：同一个账号同时只启动一次（共用 in-flight promise）。
 */
export async function getAccountPage(
  platform: string,
  accountId: string,
  /** 辅助通道 key（历史参数，保留以兼容调用方；账号隔离已由 key 本身保证）。 */
  _channelKey?: string,
): Promise<Page> {
  const key = accountBrowserKey(platform, accountId);

  const existing = accountBrowsers.get(key);
  if (existing && !existing.page.isClosed()) {
    existing.lastUsed = Date.now();
    await refreshAccountCookies(existing, platform, accountId);
    return existing.page;
  }
  if (existing) accountBrowsers.delete(key);

  const pending = accountLaunching.get(key);
  if (pending) {
    const entry = await pending;
    entry.lastUsed = Date.now();
    return entry.page;
  }

  const promise = launchAccountBrowser(key, platform, accountId);
  accountLaunching.set(key, promise);
  try {
    const entry = await promise;
    accountBrowsers.set(key, entry);
    return entry.page;
  } finally {
    accountLaunching.delete(key);
  }
}

/** 真正启动一个账号浏览器。 */
async function launchAccountBrowser(
  key: string,
  platform: string,
  accountId: string,
): Promise<AccountBrowserEntry> {
  const dir = accountProfileDir(platform, accountId);
  seedAccountProfile(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (clearStaleProfileLock(dir)) {
    logger.warn(`[account-browser] 清理了陈旧档案锁: ${dir}`);
  }

  const { headless, display } = await resolveHeadlessMode();
  const proxy = resolveBrowserProxy();

  logger.info(
    `[account-browser] 启动 ${key} 的独立浏览器（${headless ? '无头' : `有头 DISPLAY=${display ?? '?'}`}）`,
  );

  const context = await firefox.launchPersistentContext(dir, {
    headless,
    viewport: { width: 1920, height: 1080 },
    locale: 'zh-CN',
    ...(proxy ? { proxy: { server: proxy } } : {}),
  });

  try {
    await context.addInitScript({ content: STEALTH_JS });
    await context.addInitScript({ content: SSE_CAPTURE_JS });
  } catch (error) {
    logger.warn(`[account-browser] ${key} 注入脚本失败: ${String(error)}`);
  }

  /* 新档案是空的 → 用凭证里的 cookie 恢复登录态（老档案已经有会话就不用管）。 */
  try {
    const auth = loadAuth(platform, { accountId });
    const cookies = auth?.cookies ?? [];
    if (cookies.length > 0) {
      await context.addCookies(normalizeCookies(cookies) as Parameters<BrowserContext['addCookies']>[0]);
      logger.info(`[account-browser] ${key} 注入 ${cookies.length} 个 cookie`);
    }
  } catch (error) {
    logger.warn(`[account-browser] ${key} 注入 cookie 失败: ${String(error)}`);
  }

  const page = context.pages()[0] ?? (await context.newPage());
  const browser = context.browser();
  if (!browser) throw new Error('账号浏览器没有返回 browser 实例');

  return {
    browser,
    context,
    page,
    lastUsed: Date.now(),
    startedAt: Date.now(),
    cookiesSyncedAt: Date.now(),
  };
}

/**
 * 凭证文件比浏览器新 → 重新注入 cookie。
 *
 * 场景：服务在跑（账号浏览器是热的），用户跑了 `webaiapi login deepseek` 重登。
 * 不重注入的话，进程里还是旧的失效 cookie，请求一直失败到下次回收（最长 20 分钟）。
 */
async function refreshAccountCookies(
  entry: AccountBrowserEntry,
  platform: string,
  accountId: string,
): Promise<void> {
  try {
    const auth = loadAuth(platform, { accountId });
    const capturedAt = Number(auth?.captured_at ?? 0) * (String(auth?.captured_at ?? '').length <= 10 ? 1000 : 1);
    if (!Number.isFinite(capturedAt) || capturedAt <= entry.cookiesSyncedAt) return;
    const cookies = auth?.cookies ?? [];
    if (cookies.length === 0) return;
    await entry.context.addCookies(
      normalizeCookies(cookies) as Parameters<BrowserContext['addCookies']>[0],
    );
    entry.cookiesSyncedAt = Date.now();
    logger.info(
      `[account-browser] ${platform}:${accountId} 凭证已更新 → 重新注入 ${cookies.length} 个 cookie`,
    );
  } catch (error) {
    logger.debug(`[account-browser] 刷新 cookie 失败: ${String(error)}`);
  }
}

/** 关掉某个账号的浏览器（档案保留）。 */
export async function disposeAccountBrowser(
  platform: string,
  accountId: string,
): Promise<void> {
  const key = accountBrowserKey(platform, accountId);
  const entry = accountBrowsers.get(key);
  accountBrowsers.delete(key);
  if (!entry) return;
  try {
    await entry.context.close();
    logger.info(`[account-browser] 已关闭 ${key}`);
  } catch (error) {
    logger.debug(`[account-browser] 关闭 ${key} 失败: ${String(error)}`);
  }
}

/** 当前开着的账号浏览器（`/v1/status` 与诊断用）。 */
export function listAccountBrowsers(): Array<{ key: string; idleMs: number }> {
  const now = Date.now();
  return [...accountBrowsers.entries()].map(([key, entry]) => ({
    key,
    idleMs: now - entry.lastUsed,
  }));
}

/** 回收空闲太久的账号浏览器；返回被回收的 key。 */
export async function reapIdleAccountBrowsers(
  idleMs = ACCOUNT_BROWSER_IDLE_MS,
): Promise<string[]> {
  const now = Date.now();
  const idle = [...accountBrowsers.entries()]
    .filter(([, entry]) => now - entry.lastUsed > idleMs)
    .map(([key]) => key);

  for (const key of idle) {
    const [platform, ...rest] = key.split(':');
    await disposeAccountBrowser(platform ?? '', rest.join(':'));
  }
  if (idle.length > 0) logger.info(`[account-browser] 回收空闲浏览器: ${idle.join(', ')}`);
  return idle;
}

/** 关掉所有账号浏览器（服务退出时调用）。 */
export async function disposeAllAccountBrowsers(): Promise<void> {
  const keys = [...accountBrowsers.keys()];
  for (const key of keys) {
    const [platform, ...rest] = key.split(':');
    await disposeAccountBrowser(platform ?? '', rest.join(':'));
  }
}

export async function getBrowser(): Promise<SharedBrowser> {
  return initLock.run(async () => {
    if (initialized && browser) {
      let healthy = false;
      try {
        const pageOk = page !== null && !page.isClosed();
        healthy = browser.isConnected() && pageOk;
        if (!healthy) {
          logger.warn(
            `共享浏览器已失效（connected=${browser.isConnected()}, ` +
              `page=${page === null ? 'None' : page.isClosed() ? 'closed' : 'open'}），重新初始化`,
          );
        }
      } catch (error) {
        logger.warn(
          `共享浏览器健康检查异常（${(error as Error).name}: ${String(error)}），重新初始化`,
        );
      }

      if (healthy) return { browser, context: context as BrowserContext, page: page as Page };

      initialized = false;
      // 先释放旧实例再建新的，否则孤儿 Firefox 会一直堆积
      await disposeSharedBrowser();
    }

    // 建新实例前清掉「父进程已是 init」的残留进程（服务重启留下的纯垃圾）
    sweepOrphanBrowsers();

    const { headless, display } = await resolveHeadlessMode();
    logger.info(
      `启动 Playwright Firefox: ${
        headless ? '无头(headless)' : `有头(headed, DISPLAY=${display ?? '?'})`
      }`,
    );

    try {
      const { firefox } = await import('playwright');
      /* ⚠️⚠️ 2026-10-24 定位的关键问题：Playwright **不读** HTTP_PROXY/HTTPS_PROXY 环境变量 ✗
       * —— 不显式传 proxy 就是**直连**：页面能开，但 backend-api 全失败 →
       * ChatGPT 退化到离线模式（`local-chatgpt:` 本地会话、后端 404、永远没回答）✗。
       * 表现：「网页里手动发消息正常，自动化发的永远不回复」。 */
      const proxy = resolveBrowserProxy();
      const launchOptions = {
        headless,
        slowMo: 0,
        ...(proxy ? { proxy: { server: proxy } } : {}),
      };
      if (proxy) logger.info(`浏览器代理: ${proxy}`);
      else logger.warn('浏览器未使用代理（若 chatgpt.com 需要代理，后端请求会全部失败）');

      const viewport = { width: 1920, height: 1080 };
      /* ⚠️ **不再伪装 UA**（2026-11-30）：引擎是 Firefox 却报 Chrome/120，
       * `mozInnerScreenX` / `-moz-` CSS / `InstallTrigger` 随便一测就穿 ——
       * UA 与引擎矛盾比「就是 Firefox」更容易被判定为自动化。 */
      const profileDir = settings.browserRuntimeProfileDir
        ? expandHome(settings.browserRuntimeProfileDir)
        : '';

      if (profileDir) {
        /* **持久化档案**：设备指纹 / localStorage / IndexedDB 跨重启保留。
         * 否则每次重启都是「新设备 + 新指纹」只靠注入 cookie 恢复登录，
         * 对平台风控来说就是同一账号天天换机器。 */
        mkdirSync(profileDir, { recursive: true, mode: 0o700 });
        /* 上次进程退出时 Firefox 可能没来得及删锁（实测），不清理会导致
         * 「Failed to launch the browser process」却只给一行截断日志。 */
        if (clearStaleProfileLock(profileDir)) {
          logger.warn(`清理了陈旧的浏览器档案锁（上次进程已退出但锁还在）: ${profileDir}`);
        }
        context = await firefox.launchPersistentContext(profileDir, {
          ...launchOptions,
          viewport,
          locale: 'zh-CN',
        });
        const derived = context.browser();
        if (!derived) throw new Error('持久化上下文没有返回 browser 实例');
        browser = derived;
        page = context.pages()[0] ?? (await context.newPage());
        logger.info(`浏览器使用持久化档案: ${profileDir}`);
      } else {
        // 留空 = 旧行为（临时 context，指纹每次都变），仅供排查问题
        browser = await firefox.launch(launchOptions);
        context = await browser.newContext({ viewport, locale: 'zh-CN' });
        page = await context.newPage();
        logger.warn('BROWSER_RUNTIME_PROFILE_DIR 为空 → 使用临时档案（每次重启指纹都会变）');
      }

      await page.addInitScript({ content: STEALTH_JS });
      await page.addInitScript({ content: SSE_CAPTURE_JS });
      logger.info('SSE 原始流捕获脚本已注入');

      initialized = true;
      logger.info('Playwright Firefox 浏览器实例已就绪');
    } catch (error) {
      logger.error(`启动浏览器失败: ${String(error)}`);
      throw new Error(`无法启动 Playwright Firefox 浏览器: ${String(error)}`);
    }

    return { browser, context, page };
  });
}

/**
 * 在同一浏览器上下文里再开一个「工作页面」。
 *
 * 用途：需要在**独立对话**里再问一次模型的场景（两轮策略的 reparse）。
 * 若共用主页面，reparse 会把主页面上的会话切走 —— 主会话上下文丢失、
 * 会话复用（只补发增量）失效。
 *
 * ⚠️ 返回的是**新页面**，不会改动共享单例 `page`。
 * Cookie / localStorage 属于 context，页面间共享，登录态自动沿用。
 */
export async function newWorkPage(): Promise<Page | null> {
  const shared = await getBrowser();
  if (!shared.context) return null;

  const newPage = await shared.context.newPage();
  try {
    await injectPageScripts(newPage);
  } catch (error) {
    logger.warn(`辅助页面注入脚本失败: ${String(error)}`);
  }
  logger.info('辅助工作页面已创建（供两轮策略使用独立对话）');
  return newPage;
}

/**
 * 标记共享浏览器实例已失效，下次 `getBrowser()` 会重建它。
 *
 * 用于「操作时报了连接类错误」的场景：此时 `isConnected()` 可能还没更新，
 * 不主动失效就会一直拿到坏实例、每个请求都失败，只能重启服务。
 */
export function invalidateBrowser(reason = ''): void {
  if (initialized) {
    logger.warn(`标记共享浏览器失效${reason ? `（${reason}）` : ''}，下次请求将重建`);
  }
  initialized = false;
}

/** 关闭共享浏览器（服务优雅退出时调用）。 */
export async function closeBrowser(): Promise<void> {
  try {
    await disposeAllChannels();
  } catch {
    // 忽略
  }

  for (const obj of [page, context, browser]) {
    if (!obj) continue;
    try {
      await obj.close();
    } catch {
      // 忽略
    }
  }

  browser = null;
  context = null;
  page = null;
  initialized = false;
  logger.info('共享浏览器已关闭');
}

/* ------------------------------------------------------------------ */
/* Cookie / 页面操作                                                   */
/* ------------------------------------------------------------------ */

/**
 * 把某账号的 Cookie 注入**主 context**。
 *
 * ⚠️ 注入后**必须重新导航**才生效（调用方负责）。
 * 另外：旧实现把这段嵌在 `if (!page)` 里，导致 `checkLoginStatus()` 先赋好 `page` 之后
 * 整块被跳过 —— 表现为「凭证明明在却永远是访客」。
 * 所以本函数**每次都要独立调用**，不要加任何前置条件。
 */
export async function loadCookies(
  platformName: string,
  accountId = 'default',
  targetContext?: BrowserContext,
): Promise<boolean> {
  /* ⚠️ 默认注入**当前页面所属的 context**（2026-12-04 每账号独立浏览器）：
   * 旧实现回落到共享 `context`，在「每个账号一个浏览器」之后会把 A 账号的 cookie
   * 灌进共享上下文（等于没注入），页面看还是游客。 */
  const ctx = targetContext ?? (page && !page.isClosed() ? page.context() : context);
  if (!ctx) {
    logger.warn('浏览器上下文未初始化');
    return false;
  }

  const auth = loadAuth(platformName, { accountId });
  if (!auth) return false;

  const cookies = auth.cookies ?? [];
  if (cookies.length === 0) return false;

  try {
    await ctx.addCookies(normalizeCookies(cookies) as Parameters<BrowserContext['addCookies']>[0]);
    logger.info(`已加载 ${cookies.length} 个 Cookie (${platformName}/${accountId})`);
    return true;
  } catch (error) {
    logger.error(`加载 Cookie 失败: ${String(error)}`);
    return false;
  }
}

/** 获取当前共享页面。 */
export function getPage(): Page {
  if (!page) throw new Error('浏览器未初始化');
  return page;
}

/** 当前共享页面（可能为 null，不抛异常）。 */
export function peekPage(): Page | null {
  return page;
}

/* ------------------------------------------------------------------ */
/* 实例槽位（每个账号一个独立 context）的状态持久化                    */
/* ------------------------------------------------------------------ */

/**
 * 槽位状态文件路径（`channelKey` → 文件名）。
 *
 * `channelKey` 形如 `deepseek:180-18`，直接当文件名不安全（含 `:`），
 * 这里把非 `[A-Za-z0-9._-]` 一律替换成 `_`。
 */
export function channelStatePath(channelKey: string): string {
  const dir = settings.browserSlotStateDir ? expandHome(settings.browserSlotStateDir) : '';
  if (!dir) return '';
  const safe = channelKey.replace(/[^A-Za-z0-9._-]/g, '_');
  return join(dir, `${safe}.json`);
}

/**
 * 把所有**槽位 context**（`channelKey` 实例）的 cookie + localStorage 落盘。
 *
 * 何时调用：服务退出前（`shutdown`）+ 周期 flush。不落盘的话，
 * 重启后 #2/#3 会变成「新设备新会话」，等于每次重启都在换号。
 */
export async function flushChannelStates(): Promise<void> {
  if (channelContexts.size === 0) return;
  const dir = settings.browserSlotStateDir ? expandHome(settings.browserSlotStateDir) : '';
  if (!dir) return;

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    logger.debug(`创建槽位状态目录失败: ${String(error)}`);
    return;
  }

  for (const [key, ctx] of channelContexts) {
    const target = channelStatePath(key);
    if (!target) continue;
    try {
      if (ctx.pages().length === 0) continue;
      await ctx.storageState({ path: target });
    } catch (error) {
      logger.debug(`槽位 ${key} 状态落盘失败（可忽略）: ${String(error)}`);
    }
  }
}

/**
 * 导航到指定 URL（主导航一律等 `networkidle`，见 hard-constraints）。
 *
 * @param target 要导航的页面；省略时用共享主页（旧行为）。
 *   ⚠️ 多平台各自独立页面后，provider **必须**传自己的 page ——
 *   否则会把别人的页面导航走（2026-12-01 实测：chatglm 跑到 deepseek 页面上）。
 */
export async function navigateTo(
  url: string,
  timeout = 60000,
  target?: Page,
): Promise<void> {
  const targetPage = target ?? getPage();
  const host = safeHost(url);

  /* ⚠️ 必须容忍「导航被打断」（2026-12-04 事故）：
   * 多平台共用一个 page，切平台时上一个站点可能正在自己跳转（deepseek 失效后
   * `/sign_in` 一直在重定向），此时 `goto()` 会抛 `NS_BINDING_ABORTED` ——
   * 页面**还停在别人的站点**上，之后一律「找不到输入框」，一个平台整天全挂。
   * 这里对这类错误重试，并且**以实际 URL 为准**：只要已经落到目标域，就算成功。 */
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await targetPage.goto(url, { timeout, waitUntil: 'networkidle' });
      logger.info(`已导航到: ${url}`);
      if (settings.browserHumanize) await humanPause(250, 900);
      return;
    } catch (error) {
      lastError = error;
      const message = String(error);
      const aborted = /NS_BINDING_ABORTED|navigating|interrupted|Execution context was destroyed|ERR_ABORTED/i.test(
        message,
      );
      if (safeHost(targetPage.url()) === host) {
        logger.warn(`导航被打断，但页面已落在目标站点（${targetPage.url()}）→ 视为成功`);
        if (settings.browserHumanize) await humanPause(250, 900);
        return;
      }
      if (!aborted || attempt === 2) break;
      logger.warn(
        `导航被中断（${message.split('\n')[0]?.slice(0, 90)}）→ 第 ${attempt + 1} 次重试`,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 1200 + attempt * 800);
      });
    }
  }

  logger.error(`导航失败: ${String(lastError)}`);
  throw lastError;
}

/** 取 URL 的 host（非法 URL 返回空串）。 */
function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 在页面里注册通用的响应提取函数（兜底用）。
 *
 * 注册 `window.__ai_api_get_response()` / `__ai_api_clear_input()` / `__ai_api_set_input()`。
 * ⚠️ ChatGLM 的正文**不用**这个（DOM innerText 已被 Markdown 渲染破坏），
 * 只作为其它场景的兜底。
 */
export async function injectResponseJs(targetPage?: Page): Promise<void> {
  const target = targetPage ?? page;
  if (!target) return;

  const responseJs = `() => {
    window.__ai_api_get_response = function() {
        const selectors = ['.message-content', '[class*="answer"]', '[class*="response"]', '.ai-message'];
        for (const selector of selectors) {
            const el = document.querySelector(selector);
            if (el && el.innerText && el.innerText.trim()) return el.innerText.trim();
        }
        const allElements = document.querySelectorAll('div, p, span');
        for (let i = allElements.length - 1; i >= 0; i--) {
            const text = allElements[i].innerText ? allElements[i].innerText.trim() : '';
            if (text && text.length > 20) return text.substring(0, 5000);
        }
        return '';
    };
    window.__ai_api_clear_input = function() {
        const selectors = ['textarea', '[contenteditable]', 'input[type="text"]'];
        for (const selector of selectors) {
            const el = document.querySelector(selector);
            if (el) {
                if (el.contentEditable === 'true') el.innerHTML = '';
                else el.value = '';
                break;
            }
        }
    };
    window.__ai_api_set_input = function(text) {
        const selectors = ['textarea', '[contenteditable]', 'input[type="text"]'];
        for (const selector of selectors) {
            const el = document.querySelector(selector);
            if (el && el.offsetParent !== null) {
                if (el.contentEditable === 'true') el.innerHTML = text;
                else el.value = text;
                const events = ['input', 'change', 'keyup', 'keydown'];
                events.forEach(function(eventType) {
                    el.dispatchEvent(new Event(eventType, { bubbles: true }));
                });
                break;
            }
        }
    };
    return 'AI_API_RESPONSE_JS_LOADED';
}`;

  try {
    const result = await target.evaluate(iife(responseJs));
    logger.debug(`响应 JS 注入结果: ${String(result)}`);
  } catch (error) {
    logger.warn(`注入响应 JS 失败: ${String(error)}`);
  }
}

/** 供测试/诊断：当前实例状态。 */
export function browserState(): {
  initialized: boolean;
  hasBrowser: boolean;
  hasPage: boolean;
  channels: string[];
} {
  return {
    initialized,
    hasBrowser: browser !== null,
    hasPage: page !== null,
    channels: [...channelPages.keys()],
  };
}

/** 供测试：把一个假的 page/context/browser 塞进去（不启动真实浏览器）。 */
export function __setSharedForTest(state: {
  browser?: Browser | null;
  context?: BrowserContext | null;
  page?: Page | null;
  initialized?: boolean;
}): void {
  if ('browser' in state) browser = state.browser ?? null;
  if ('context' in state) context = state.context ?? null;
  if ('page' in state) page = state.page ?? null;
  if ('initialized' in state) initialized = state.initialized ?? false;
}

/** 落盘一份 cookie（供 CLI 复用）；目录不存在会自动创建。 */
export function writeAuthFile(
  platform: string,
  accountId: string,
  payload: Record<string, unknown>,
): string {
  const file = authFilePath(platform, accountId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

export type { CapturedCookie };
