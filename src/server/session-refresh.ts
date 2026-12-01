/**
 * 会话保鲜任务 —— 定期用**独立浏览器**把「未在使用」的已登录账号刷新一次。
 *
 * ## 为什么需要（2026-10-18 用户要求 + 实测事故）
 * deepseek 的**网页会话会失效**（页面跳 `/sign_in`、`userToken` 被清成 null），
 * 而 `token` 打 API 仍然 200 —— 说明是网页会话被作废（闲置过期 / 被别处登录顶掉）。
 * 失效后再靠 `probeSession` 写回 token 是**救不回来的**（它需要一个有效会话才能取到新 token）。
 *
 * 所以在服务运行期间**主动保鲜**：后台另开一个浏览器（**不复用服务的页面**），
 * 逐个打开「未在使用」的账号 → 探测登录态 → 把**最新 cookie（deepseek 还有新 token）写回** → 关掉。
 *
 * ## 三条硬约束
 * 1. ⚠️ **只刷新「未在使用」的账号**：同一账号在两处同时使用会互相顶掉会话
 *    （主/辅通道正在持有的账号由 `ModelRouter.getInUseAccounts()` 给出，直接跳过）。
 * 2. ⚠️ **每个账号一个独立 context**：`userToken` 是注入到 context 的，
 *    共用一个 context 会让后一个账号继续用前一个的 token（实测踩过）。
 * 3. ⚠️ 独立浏览器用完**必须关**；定时器随服务停止而终止（不留孤儿浏览器/定时器）。
 */
import { firefox, type Browser, type BrowserContext } from 'playwright';

import { logger } from '../log/logger.js';
import { STEALTH_JS } from '../browser/stealth.js';
import { evaluateFn } from '../browser/js-eval.js';
import { classifyLoginState, initTokenJs, probeSessionJs } from '../browser/deepseek-session.js';
import {
  listAccounts,
  loadAuth,
  normalizeCookies,
  updateAuthRecord,
  type CapturedCookie,
} from '../browser/credentials.js';
import {
  filterCookiesForPlatform,
  PLATFORM_LOGIN_URLS,
  PLATFORMS_WITH_PROVIDER,
} from '../browser/platforms.js';
import { resolveHeadlessMode, wasAccountUsedRecently } from '../browser/manager.js';
import { fetchAccountInfo } from '../browser/auth-capture.js';

/**
 * 「刚用过」的静默窗口（秒）。
 *
 * 账号在这段时间内被服务用过 → 本轮**不保鲜**。理由：保鮮会另开一个浏览器用
 * 同一份凭证访问平台；同一账号两个浏览器同时在线，平台可能轮换/顶掉会话
 * （2026-11-21 实测：deepseek 刚还是能用的，重启测试后就 40003）。
 */
export const SESSION_REFRESH_QUIET_SECONDS = 600;

/** 默认间隔 24 小时（用户要求「定时 24 小时执行一次」）。 */
export const SESSION_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;

/** 服务启动后首次执行的延迟（等主流程稳定，别和启动任务抢浏览器）。 */
/**
 * 启动后首次执行保鲜的延迟。
 *
 * ⚠️ 2026-10-22 用户要求：**启动时就自动跑一次**（原来是等 60s，观感上像"没启动"）。
 * 留 3 秒是让服务先把 HTTP server / provider 注册跑完，避免和首请求抢资源。
 */
export const SESSION_REFRESH_INITIAL_DELAY_MS = 3_000;

/** 检查「哪些平台到点了」的间隔（不是执行间隔 —— 每个平台各自 24h）。 */
export const SESSION_REFRESH_TICK_MS = 5 * 60_000;

/** 打开页面后等多久再探测（页面要跑完启动逻辑才会恢复登录态）。 */
const PROBE_WAIT_MS = 4000;

/** 一轮刷新的结果（便于日志与测试断言）。 */
export interface SessionRefreshResult {
  /** 刷新成功（cookie/token 已写回）。 */
  refreshed: string[];
  /** 因外部请求而中止保鲜的平台。 */
  aborted: string[];
  /** 正在服务里使用中 → 跳过（避免顶掉会话）。 */
  skipped: string[];
  /** 探测**成功且明确判为已失效**（应提示用户重新登录）。 */
  failed: string[];
  /**
   * **探测本身失败**（页面没加载完 / 网络抖动 / 脚本异常）——
   * 无法判定账号是否失效。
   *
   * ⚠️ 必须与 `failed` 分开：把「查不出来」当成「已失效」会让用户白白重登一次，
   * 而且这条错误结论会写进日志，掩盖真正的页面/网络问题。
   */
  unknown: string[];
}

/**
 * 探测失败后的重试间隔（30 分钟）。
 *
 * 只在「unknown」时使用：这类失败可能是瞬时的，但也不该每 5 分钟重试一次
 * （每次都要开浏览器页面，成本不低）。
 */
export const SESSION_REFRESH_UNKNOWN_BACKOFF_MS = 30 * 60_000;

/**
 * 每个平台的保鲜状态。
 *
 * - `lastRefreshAt`：上次**结束**保鲜的时刻（也是一个 24h 周期的起点）。
 * - `abortAt`：最近一次「外部有请求打到这个平台」的时刻 —— 用来**立即中止**正在进行的保鲜。
 *
 * ⚠️ 语义（2026-10-22 用户要求）：外部请求来了 → 该平台**立刻停止**保鲜，并**重置 24h 计时**
 * （刚刚被真实使用过，会话是热的，没必要马上去刷）。照刷会和用户的请求**互相顶会话** ✗。
 */
interface PlatformRefreshState {
  lastRefreshAt: number;
  abortAt: number;
  /**
   * 最早可再次尝试的时刻。
   *
   * 用途：探测失败（unknown）时设一个 30 分钟的重试窗口 —— 既不要每 5 分钟
   * 开一次浏览器页面，也不要因为一次瞬时故障就把它推迟 24 小时。
   */
  nextAttemptAt: number;
}

const platformStates = new Map<string, PlatformRefreshState>();

function stateOf(platform: string): PlatformRefreshState {
  let state = platformStates.get(platform);
  if (!state) {
    state = { lastRefreshAt: 0, abortAt: 0, nextAttemptAt: 0 };
    platformStates.set(platform, state);
  }
  return state;
}

/**
 * 记录一次「探测失败」（不是「账号失效」）→ 推迟下一次尝试。
 *
 * 与 `notifyPlatformUsed` 的区别：那个是「平台刚被真实使用，重置 24h」；
 * 这个是「这次没查清楚，过一会儿再查」，**不动** 24h 计时。
 */
export function markPlatformProbeFailed(
  platform: string,
  backoffMs: number = SESSION_REFRESH_UNKNOWN_BACKOFF_MS,
  now: number = Date.now(),
): void {
  stateOf(platform).nextAttemptAt = now + Math.max(0, backoffMs);
}

/**
 * 外部请求使用了某个平台 —— 立即中止该平台正在进行的保鲜，并重置它的 24h 计时。
 *
 * 调用点：`failover.ts` 选定 provider 后（每个请求都会调）。
 */
export function notifyPlatformUsed(platform: string): void {
  const state = stateOf(platform);
  const now = Date.now();
  state.lastRefreshAt = now; // 重置 24h 计时
  state.abortAt = now; // 让正在跑的保鲜尽快退出
}

/** 这个平台是否**该**保鲜了（距上次 ≥ interval，且从未刷新过也算）。 */
export function isPlatformRefreshDue(
  platform: string,
  intervalMs: number = SESSION_REFRESH_INTERVAL_MS,
  now: number = Date.now(),
): boolean {
  const state = stateOf(platform);
  if (now < state.nextAttemptAt) return false; // 探测失败后的重试窗口内
  return state.lastRefreshAt === 0 || now - state.lastRefreshAt >= intervalMs;
}

/** 指定时刻之后，这个平台是否收到过外部请求（= 应该中止本轮保鲜）。 */
export function isPlatformAborted(platform: string, since: number): boolean {
  return stateOf(platform).abortAt >= since;
}

/** 测试用：清空所有平台状态。 */
export function resetRefreshState(): void {
  platformStates.clear();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 刷新一轮「未在使用」的账号会话。
 *
 * @param options.skip 正在服务里使用的账号（`platform/accountId`），一律跳过
 */
export async function refreshIdleSessions(
  options: {
    skip?: ReadonlySet<string>;
    /** 只刷这些平台（不给 = 全部到点的平台）。 */
    platforms?: readonly string[];
  } = {},
): Promise<SessionRefreshResult> {
  const skip = options.skip ?? new Set<string>();
  const result: SessionRefreshResult = {
    refreshed: [],
    skipped: [],
    failed: [],
    aborted: [],
    unknown: [],
  };

  const batchStartedAt = Date.now();
  let browser: Browser | null = null;
  try {
    /* 保鲜浏览器与服务共用同一套「有头/无头」判定（2026-11-30）：
     * 保鲜时如果换了无头指纹，等于同一账号在另一台设备上登录，反而更容易被风控。 */
    const { headless } = await resolveHeadlessMode();
    browser = await firefox.launch({ headless });

    const targets = options.platforms ?? PLATFORMS_WITH_PROVIDER;
    for (const platform of targets) {
      const loginUrl = PLATFORM_LOGIN_URLS[platform];
      if (!loginUrl) continue;

      /** 本平台「探测失败（查不出来）」的账号数（决定是否重置 24h 计时）。 */
      let unknownCount = 0;

      for (const accountId of listAccounts(platform)) {
        const key = `${platform}/${accountId}`;
        if (skip.has(key)) {
          result.skipped.push(key);
          continue;
        }

        /* ⚠️ 「刚用过」也不要碰（2026-11-21）：
         * 同一个账号同时开两个浏览器（服务页 + 保鲜页）有真实风险 ——
         * 平台可能轮换/顶掉会话，表现为「刚还能用，重启测一次就失效」。
         * `skip` 只包含**此刻在途**的账号；这里补上「最近 N 分钟用过」的。 */
        if (wasAccountUsedRecently(platform, accountId, SESSION_REFRESH_QUIET_SECONDS)) {
          result.skipped.push(key);
          logger.info(
            `[refresh] ${key} 最近 ${Math.round(SESSION_REFRESH_QUIET_SECONDS / 60)} 分钟内被服务用过` +
              ' → 本轮不保鲜（避免两个浏览器同时使用同一会话）',
          );
          continue;
        }

        /* ⚠️ 外部请求刚打到这个平台 → **立即结束**该平台的保鲜（2026-10-22 用户要求）。
         * 继续刷会和用户的请求互相顶会话（同一账号两处同时用）。 */
        if (isPlatformAborted(platform, batchStartedAt)) {
          result.aborted.push(platform);
          logger.info(`[refresh] 外部请求已使用 ${platform} → 立即中止该平台的保鲜`);
          break;
        }

        const auth = loadAuth(platform, { accountId });
        if (!auth || (auth.cookies ?? []).length === 0) {
          result.failed.push(key);
          logger.warn(`[refresh] 跳过 ${key}：凭证不可用（文件缺失或无 Cookie）`);
          continue;
        }

        let context: BrowserContext | null = null;
        try {
          /* ⚠️ 每个账号一个独立 context（token 是 context 级的注入脚本，共用会串号） */
          context = await browser.newContext();
          await context.addInitScript({ content: STEALTH_JS });
          await context.addCookies(
            normalizeCookies(auth.cookies) as Parameters<BrowserContext['addCookies']>[0],
          );
          if (platform === 'deepseek' && auth.bearer) {
            await context.addInitScript({ content: initTokenJs(String(auth.bearer), true) });
          }

          const page = await context.newPage();
          await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
          await sleep(PROBE_WAIT_MS);

          /* ===== 三态探测：ok / 明确失效 / **查不出来** =====
           * ⚠️ 「探测失败」≠「会话失效」（2026-11-20）。旧实现把两者压成
           * `ok=false`，于是一次页面没加载完就提示用户「请重跑 login」——
           * 白登一次，还掩盖了真正的页面/网络问题。 */
          let ok = false;
          let probeUnknown = false;
          let probeError = '';
          let freshToken = '';
          if (platform === 'deepseek') {
            const raw = await evaluateFn<{
              path?: string;
              hasToken?: boolean;
              code?: number | null;
              token?: string;
            }>(page, probeSessionJs()).catch(() => null);

            if (raw === null) {
              probeUnknown = true;
              probeError = '探测脚本未返回结果';
            } else {
              ok =
                classifyLoginState({
                  path: String(raw.path ?? ''),
                  hasToken: Boolean(raw.hasToken),
                  code: typeof raw.code === 'number' ? raw.code : null,
                }) === 'ok';
              freshToken = String(raw.token ?? '');
            }
          } else {
            try {
              const info = await fetchAccountInfo(platform, auth, page);
              ok = Boolean(String(info.label ?? '').trim() || String(info.identifier ?? '').trim());
            } catch (error) {
              // 页面异常 / 请求失败：无法判断登录态，不能据此说账号失效。
              probeUnknown = true;
              probeError = String(error).slice(0, 120);
            }
          }

          if (probeUnknown) {
            unknownCount += 1;
            result.unknown.push(key);
            logger.warn(
              `[refresh] ${key} 探测失败（${probeError || '未知原因'}）→ 无法判定是否失效，` +
                `本轮不计入失败；${Math.round(SESSION_REFRESH_UNKNOWN_BACKOFF_MS / 60_000)} 分钟后重试`,
            );
            continue;
          }

          if (!ok) {
            result.failed.push(key);
            logger.warn(
              `[refresh] ${key} 会话已失效（探测明确判定未登录）→ 请重跑 webaiapi login ${platform} 刷新凭证`,
            );
            continue;
          }

          const rawCookies = (await context.cookies()) as unknown as CapturedCookie[];

          /* ⚠️ 写回前**按平台过滤**（2026-11-21）：
           * `updateAuthRecord` 是**整体替换** cookies。若把别的平台的 cookie
           * （实测：deepseek 凭证里混进了 chatgpt/openai 的 13 个 cookie）
           * 一起写回，既污染凭证，也会让下一次 `loadCookies` 把无关 cookie
           * 塞进 context。只在 auth-capture 里过滤是不够的。 */
          const cookies = filterCookiesForPlatform(rawCookies, platform);
          if (cookies.length !== rawCookies.length) {
            logger.info(
              `[refresh] ${key} 丢弃 ${rawCookies.length - cookies.length} 个非本平台 cookie（防跨平台污染）`,
            );
          }

          updateAuthRecord(
            platform,
            accountId,
            freshToken ? { cookies, bearer: freshToken } : { cookies },
          );
          result.refreshed.push(key);
          logger.info(
            `[refresh] 已刷新 ${key}：cookie ${cookies.length} 个` +
              (freshToken ? ' + 新 token' : '（token 未变）'),
          );
        } catch (error) {
          result.failed.push(key);
          logger.warn(`[refresh] 刷新 ${key} 失败: ${String(error).slice(0, 160)}`);
        } finally {
          await context?.close().catch(() => undefined);
        }
      }

      /* 这个平台本轮走完（或被中止）→ 决定怎么记时：
       * - 有「探测失败」：**不重置 24h**，只设 30 分钟重试窗口
       *   （重置了会把它整整推迟一天，而它可能只是页面慢）；
       * - 全部有明确结论：重置 24h 计时。 */
      if (!result.aborted.includes(platform)) {
        if (unknownCount > 0) {
          markPlatformProbeFailed(platform);
        } else {
          stateOf(platform).lastRefreshAt = Date.now();
          stateOf(platform).nextAttemptAt = 0;
        }
      }
    }
  } catch (error) {
    logger.warn(`[refresh] 会话保鲜任务失败: ${String(error)}`);
  } finally {
    await browser?.close().catch(() => undefined);
  }

  return result;
}

let initialTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * 启动定时保鲜（服务启动时调用一次）。
 *
 * @param options.isInUse 返回「正在服务里使用」的账号集合（每轮动态读取）
 */
export function startSessionRefreshLoop(options: {
  isInUse: () => ReadonlySet<string>;
  intervalMs?: number;
  initialDelayMs?: number;
  /** 检查「哪些平台到点」的间隔（默认 5 分钟）。 */
  tickMs?: number;
}): void {
  if (initialTimer || intervalTimer) return;

  const intervalMs = options.intervalMs ?? SESSION_REFRESH_INTERVAL_MS;
  const delay = options.initialDelayMs ?? SESSION_REFRESH_INITIAL_DELAY_MS;
  const tickMs = options.tickMs ?? SESSION_REFRESH_TICK_MS;

  const tick = (reason: string): void => {
    if (running) return;

    /* 只刷**到点**的平台（每个平台各自 24h；外部请求会推后它的计时）。 */
    const due = PLATFORMS_WITH_PROVIDER.filter((platform) => isPlatformRefreshDue(platform, intervalMs));
    if (due.length === 0) return;

    running = true;
    logger.info(`[refresh] ${reason}：开始保鲜 ${due.join(', ')}`);
    void refreshIdleSessions({ skip: options.isInUse(), platforms: due })
      .then((r) => {
        logger.info(
          `[refresh] 本轮完成：刷新 ${r.refreshed.length} / 跳过 ${r.skipped.length} / ` +
            `失效 ${r.failed.length} / 探测失败 ${r.unknown.length}` +
            (r.aborted.length > 0 ? ` / 被外部请求中止 ${r.aborted.join(', ')}` : '') +
            (r.skipped.length > 0
              ? `（跳过：${r.skipped.join(', ')} —— 正在服务里使用，刷新会顶掉它们的会话）`
              : ''),
        );
      })
      .catch((error: unknown) => logger.warn(`[refresh] 本轮异常: ${String(error)}`))
      .finally(() => {
        running = false;
      });
  };

  initialTimer = setTimeout(() => {
    initialTimer = null;
    logger.info(
      `[refresh] 会话保鲜已启用：启动时先跑一次，之后每 ${Math.round(intervalMs / 3_600_000)} 小时` +
        `（每 ${Math.round(tickMs / 60_000)} 分钟检查一次；有外部请求的平台会被跳过并重新计时）`,
    );
    tick('启动首轮');
    intervalTimer = setInterval(() => tick('定时检查'), tickMs);
    // 不要因为定时器把进程拖住（服务本身有 HTTP server 保活；CLI 用完即走）
    intervalTimer.unref?.();
  }, delay);
  initialTimer.unref?.();
}

/** 停止定时保鲜（服务关闭时调用）。 */
export function stopSessionRefreshLoop(): void {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}
