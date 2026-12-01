/**
 * 模型路由器 —— `legacy-python/src/controllers/router.py` 的 TypeScript 移植。
 *
 * 职责：
 * - 注册 Provider，把「模型名 → Provider」映射起来；
 * - `mix` 模型的候选挑选（跨平台）；
 * - **辅助通道**：给辅助任务（后台预压缩、两轮转换）挑一个「与主通道不同账号」的
 *   Provider 实例，从而能与主对话真正并行（不同账号 → 不同并发额度；不同页面 → 不抢锁）。
 *
 * ## 与原实现的差异
 * - Python 里到处 `from src.browser.cdp_capture import list_accounts, load_auth`
 *   （函数内 import，为了绕开循环依赖）。TS 用正常的顶层 import，
 *   `credentials.ts` 不依赖 router，不存在循环。
 * - Python 版用 `if platform == "chatglm": ... else: continue` 建 Provider；
 *   TS 改成 {@link PROVIDER_FACTORIES} 工厂表，新增平台只改一行
 *   （并把它加进 {@link PLATFORM_MODEL_NAMES}）。
 * - `getattr(provider, "_account_id")` → `provider.getAccountId()`（显式接口）。
 * - `_identity_of` / `_cookie_fingerprint` 直接复用 `credentials.ts` 的实现
 *   （`cookieFingerprint` 用 sha256 取前 32 位；Python 是 sha1——两者都是稳定摘要，
 *   只用于「两凭证是否相同」的**相等比较**，不对外暴露，因此无需逐字节对齐）。
 */
import {
  accountCooldownInfo,
  accountInFlight,
  clearAccountRole,
  isAccountAvailable,
  isAccountBreakerOpen,
  isAccountBusy,
  markAccountFailureHard,
  setAccountRole,
} from '../browser/manager.js';
import { listAccounts, loadAuth } from '../browser/credentials.js';
import { PLATFORMS_WITH_PROVIDER } from '../browser/platforms.js';
import { buildSlotMap } from '../browser/slots.js';
import { logger } from '../log/logger.js';
import { getAvailableModelsList } from '../config.js';
import { ChatGLMBrowserProvider } from '../providers/chatglm.js';
import { DeepSeekBrowserProvider } from '../providers/deepseek.js';
import { ChatGptBrowserProvider } from '../providers/chatgpt.js';
import { type BaseProvider } from '../providers/base.js';
import { ModelNotFoundError, PlatformUnavailableError } from '../utils/errors.js';

/**
 * 平台名作为独立模型暴露给用户：调用 `model=<平台名>` 时只调度该平台的 Provider，
 * 不跨平台（与 `mix` 不同）。
 *
 * ⚠️ **本列表由 `browser/platforms.ts` 派生**（`providerImplemented: true` 的平台），
 * 不再手写 —— 手写一份必然会和注册表写岔，而写岔的表现是
 * 「菜单里有这个平台、但 `model=xxx` 报找不到模型」这类难查的问题。
 *
 * 目前只有 chatglm。DeepSeek/Kimi/Qianwen/Doubao/Zhipu 五个 Provider 已于
 * 2026-10-12 删除（它们的 `_ensure_browser()` 调用从不存在的
 * `browser_utils.ensure_browser_page()` → 一调用就 AttributeError，跨平台
 * failover 实际上一直是失效的）。将来要加平台：实现 Provider →
 * 在 `platforms.ts` 里把 `providerImplemented` 翻成 `true` →
 * 在 {@link PROVIDER_FACTORIES} 加一行。有单测核对三者一致。
 */
export const PLATFORM_MODEL_NAMES: readonly string[] = PLATFORMS_WITH_PROVIDER;

/**
 * 平台 → Provider 工厂。
 *
 * `channelKey` 非空时创建的是**辅助通道**实例（独立 context + 指定账号，见
 * `ChatGLMBrowserProvider` 的 `channelKey` 参数说明）。
 */
/**
 * 辅助通道候选的**平台优先顺序**：主通道所在平台排第一，其余按声明顺序兜底。
 *
 * 为什么要同平台优先（2026-10-16 用户要求）：用户在同一个平台登录了两个可用账号时
 * （例如两个 deepseek），应当「一个当主账号、另一个当辅助账号」—— 不同账号、不同页面、
 * 不同锁，可以真并行，也不必再依赖别的平台凑数。
 *
 * @param mainPlatform 主通道平台（未知 / `mix` 时传 `null`/`undefined`）
 * @param auxPlatforms 已启用辅助通道的平台（声明顺序即兜底顺序）
 */
export function auxPlatformOrder(
  mainPlatform: string | null | undefined,
  auxPlatforms: readonly string[],
): string[] {
  const rest = auxPlatforms.filter((p) => p !== mainPlatform);
  if (mainPlatform && auxPlatforms.includes(mainPlatform)) return [mainPlatform, ...rest];
  return rest;
}

const PROVIDER_FACTORIES: Record<
  string,
  (accountId: string, channelKey?: string) => BaseProvider
> = {
  chatglm: (accountId, channelKey) => new ChatGLMBrowserProvider({ accountId, channelKey }),
  deepseek: (accountId, channelKey) => new DeepSeekBrowserProvider({ accountId, channelKey }),
  chatgpt: (accountId, channelKey) => new ChatGptBrowserProvider({ accountId, channelKey }),
};

/**
 * **真的**实现了工厂的平台。
 *
 * 存在的唯一理由：让「注册表的 `providerImplemented`」与「工厂表」能被**自动核对**
 * （`PLATFORM_MODEL_NAMES` 是从 `providerImplemented` 派生的，拿它比对是自说自话）。
 * 两者写岔的表现很难查：菜单里能看到这个平台、`model=xxx` 却报找不到模型。
 *
 * ⚠️ 不要在业务逻辑里用它挑平台 —— 那是 {@link PLATFORM_MODEL_NAMES} 的职责。
 */
export const PROVIDER_IMPLEMENTED_PLATFORMS: readonly string[] = Object.keys(PROVIDER_FACTORIES);

/** `mix` 候选三元组：`[providerName, provider, accountCount]`。 */
export type MixCandidate = [name: string, provider: BaseProvider, accountCount: number];

/** 账号总览条目（`/v1/status` 用）。 */
/**
 * 从账号池里挑出**此刻能接活**的实例（不忙、不在冷却/熔断）。
 *
 * 抽成纯函数的原因：这是「多账号并行」的核心语义 —— 两个并发请求必须拿到
 * **不同**的实例才不会互相抢页面；而池的构造要碰浏览器，没法直接单测。
 */
export function pickAvailableFromPool<T extends { getAccountId(): string }>(
  pool: readonly T[],
  isBusy: (accountId: string) => boolean,
  isAvailable: (accountId: string) => boolean,
): T[] {
  return pool.filter((provider) => {
    const acc = provider.getAccountId();
    return !isBusy(acc) && isAvailable(acc);
  });
}

export interface AccountSummaryItem {
  /** **实例槽位号**（1、2、3…）：同号账号共用同一个浏览器实例槽位。 */
  slot: number;
  account_id: string;
  identity: string;
  cookies: number;
  roles: string[];
  cooldown_seconds: number;
  /** 冷却类型：soft（限流退避）/ hard（额度耗尽、等恢复）。 */
  cooldown_kind?: 'soft' | 'hard';
  /** 冷却原因（上游原文 / 分类名），便于排障。 */
  cooldown_reason?: string;
  /** 连续软冷却次数（指数退避的指数）。 */
  cooldown_streak?: number;
  /** 熔断器是否生效。 */
  breaker_open?: boolean;
  /** 在途请求数（浏览器版每账号上限 1）。 */
  in_flight?: number;
  /** 此刻是否可接活（不在冷却、不在熔断）。 */
  available?: boolean;
  busy: boolean;
}

export class ModelRouter {
  /** Provider 注册表（键 = 平台名）。 */
  readonly providers = new Map<string, BaseProvider>();

  /**
   * 每个平台的**账号池**（按实例槽位顺序，slot 1 在最前）。
   *
   * - slot 1：不带 `channelKey`，用共享主页（持久化档案里的登录态）；
   * - slot ≥2：带 `channelKey = platform:account`，用**独立 context**（cookie 隔离）。
   *
   * 路由在 `getProvider` 里按「不忙 / 可用」挑一个 —— 这样同平台的两个账号
   * 可以真正并行，而不是排队等同一把锁。
   */
  readonly pools = new Map<string, BaseProvider[]>();

  /** 模型名 → Provider 名。 */
  readonly modelToProvider = new Map<string, string>();

  /**
   * 辅助通道 Provider（**平台 → 实例**）。
   *
   * 辅助任务（后台预压缩等）用的「另一个账号 + 独立 context 的专用页面」。
   * 有了它辅助任务才能与主对话**同时**跑。为空时辅助任务回落到主通道（串行，原行为）。
   */
  readonly auxProviders = new Map<string, BaseProvider>();

  /**
   * 主通道最近一次使用的平台 —— 辅助通道候选据此**优先同平台**。
   *
   * 由 `streamWithFailover` 在每次请求入口调 {@link noteMainPlatform} 更新；
   * 压缩 / 状态查询等拿不到请求平台的地方直接读它。
   */
  private lastMainPlatform: string | null = null;

  /** 已启用辅助通道的平台（**只读**，供 `webaiapi model` 与文档展示）。 */
  static auxChannelPlatforms(): readonly string[] {
    return ModelRouter.AUX_CHANNEL_PLATFORMS;
  }

  /** 记录主通道平台（只有真实平台名才记，`mix` 不算）。 */
  noteMainPlatform(platform: string | null | undefined): void {
    if (platform && (PLATFORM_MODEL_NAMES as readonly string[]).includes(platform)) {
      this.lastMainPlatform = platform;
    }
  }

  /* ---------------- 辅助通道常量 ---------------- */

  /**
   * 目前只有 ChatGLM 的 Provider 实现了「通道页面」（`channelKey`）。
   * 其他平台为什么没启用，见 {@link getAuxCandidates} 的说明。
   */
  private static readonly AUX_CHANNEL_PLATFORMS: readonly string[] = [
    'chatglm',
    /* deepseek：**前向声明** —— 它的 provider 还没实现（`providerImplemented: false`），
     * 循环里 `this.providers.get('deepseek')` 拿不到实例会自动跳过，所以现在写进来是安全的。
     * provider 支持 `channelKey`（独立 context 页面）后，用户登录两个 deepseek 账号即自动
     * 「一个主、一个辅」（2026-10-16 用户要求）。 */
    'deepseek',
  ];

    /**
   * 登录态失效的账号先「关」多久（秒）。
   *
   * 不设永久：用户重新登录后，最多等这么久就自动恢复尝试（否则一次失效 + 重启
   * 会把一个已经救回来的账号永久挡住，2026-11-30 就踩过）。
   */
  private static readonly SESSION_DEAD_COOLDOWN_SECONDS = 600;

  constructor(options: { verbose?: boolean } = {}) {
    this.registerProviders();
    this.setupAuxChannels(options.verbose ?? true);
  }

  /* ================================================================== */
  /* 主通道账号分配                                                      */
  /* ================================================================== */

  /**
   * 启动时**随机**挑一个账号做主通道（另一个留给辅助通道）。
   *
   * 为什么要随机：主通道是用户对话的主力。如果永远固定用 `default`，
   * 那个账号会先被限流/耗尽额度，而另一个账号一直闲着。随机分配把负载摊到两个账号上。
   *
   * 可用 `CHATGLM_MAIN_ACCOUNT=<id>` 钉死（运维需要时避免每次重启换主力账号）。
   */
  static pickRandomMainAccount(platform: string): string {
    const pinned = (process.env['CHATGLM_MAIN_ACCOUNT'] ?? '').trim();
    if (pinned) {
      logger.info(`[main] 环境变量 CHATGLM_MAIN_ACCOUNT=${pinned}，主通道固定使用该账号`);
      return pinned;
    }

    let usable: string[] = [];
    try {
      /* ⚠️ 跳过「已知不可用」的账号（冷却 / 熔断，来自落盘状态）：
       * 否则重启后随机挑到一个刚被判失效的账号，用户会看到「刚登录又失效」
       * （2026-11-30 事故）。 */
      usable = listAccounts(platform).filter(
        (acc) =>
          (loadAuth(platform, { accountId: acc })?.cookies?.length ?? 0) > 0 &&
          isAccountAvailable(platform, acc),
      );
    } catch (error) {
      logger.warn(`[main] 枚举 ${platform} 账号失败: ${String(error)}`);
    }

    if (usable.length === 0) return 'default';
    const first = usable[0];
    if (usable.length === 1) return first as string;

    const picked = usable[Math.floor(Math.random() * usable.length)] as string;
    logger.info(`[main] ${platform} 随机分配主通道账号: ${picked}（候选 ${usable.join(',')}）`);
    return picked;
  }

  /**
   * 一个平台的账号，按**实例槽位**顺序排好（slot 1 在最前）。
   *
   * 顺序按凭证的 `captured_at` 升序（先登录的是 1 号），缺失时间戳按 0 处理，
   * 时间相同再按账号 id —— 保证**重启后编号不漂移**。
   */
  static orderedAccounts(platform: string): string[] {
    let ids: string[] = [];
    try {
      ids = listAccounts(platform);
    } catch (error) {
      logger.warn(`[slot] 枚举 ${platform} 账号失败: ${String(error)}`);
      return [];
    }

    const entries = ids.map((id) => {
      const auth = loadAuth(platform, { accountId: id });
      const capturedAt = Number(auth?.captured_at ?? 0);
      return { id, capturedAt: Number.isFinite(capturedAt) && capturedAt > 0 ? capturedAt : 0 };
    });

    const slots = buildSlotMap(entries);
    return [...slots.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  }

  /**
   * 注册**所有**实现了 Provider 的平台。
   *
   * ⚠️⚠️ 2026-10-16 实测 bug：这里原来**写死只注册 chatglm**
   * （`new ChatGLMBrowserProvider(...)` 一行）。于是 deepseek 的 provider、
   * 工厂表 `PROVIDER_FACTORIES.deepseek`、`providerImplemented: true` 三样都齐了，
   * 却**永远不会被注册** → 客户端请求 `model=deepseek` 得到
   * 「模型 'deepseek' 不存在或不可用」（用户实测报上来）。
   * `PLATFORM_MODEL_NAMES`（= `PLATFORMS_WITH_PROVIDER`）是**唯一事实来源**，必须遍历它。
   */
  private registerProviders(): void {
    for (const platform of PLATFORM_MODEL_NAMES) {
      const factory = PROVIDER_FACTORIES[platform];
      if (!factory) {
        // 单测核对了「声明 ⟷ 工厂」一致，这里是运行时的最后一道防线
        logger.warn(`[main] 平台 ${platform} 声明了 providerImplemented 但没有工厂，跳过`);
        continue;
      }

      /* 账号 → 实例槽位（1、2、3…）：slot 1 用共享主页，其余各自独立 context。
       * 编号稳定（按 captured_at），重启不会漂移。 */
      const ordered = ModelRouter.orderedAccounts(platform);
      const pinned = (process.env['CHATGLM_MAIN_ACCOUNT'] ?? '').trim();
      const mainAccount =
        (pinned && ordered.includes(pinned) ? pinned : ordered[0]) ||
        ModelRouter.pickRandomMainAccount(platform);

      const pool: BaseProvider[] = [];
      try {
        pool.push(factory(mainAccount));
      } catch (error) {
        logger.warn(`[slot] 创建 ${platform}/${mainAccount} 失败: ${String(error)}`);
      }

      for (const acc of ordered) {
        if (acc === mainAccount) continue;
        try {
          // 非 1 号账号：独立上下文（channelKey）→ cookie 与页面都不与他人共享
          pool.push(factory(acc, `${platform}:${acc}`));
        } catch (error) {
          logger.warn(`[slot] 创建 ${platform}/${acc} 实例失败: ${String(error)}`);
        }
      }

      this.pools.set(platform, pool);
      const main = pool[0];
      if (main) this.registerProvider(platform, main);

      if (ordered.length > 1) {
        logger.info(
          `[slot] ${platform} 共 ${ordered.length} 个账号 → ` +
            ordered.map((acc, i) => `${i + 1}=${acc}`).join(', '),
        );
      }
    }
    logger.info(`已注册 ${this.providers.size} 个 Browser Provider`);
  }

  /** 注册 Provider，并把它声明的所有模型登记进 `modelToProvider`。 */
  registerProvider(name: string, provider: BaseProvider): void {
    this.providers.set(name, provider);
    for (const model of provider.getModels()) {
      this.modelToProvider.set(model, name);
      logger.info(`注册模型: ${model} -> ${name}`);
    }
  }

  /* ================================================================== */
  /* 辅助通道                                                            */
  /* ================================================================== */

  /**
   * 「登录检查未通过」的准确文案。
   *
   * ⚠️ 不要笼统写「没有任何可用账号」：账号可能**在**，只是网页会话失效、
   * 页面被别的平台占用、或登录探测本身失败。把「有没有账号」和「能不能用」
   * 分开说，用户才知道该重登还是该等（2026-11-21 实测困惑）。
   */
  private static unavailableMessage(platform: string): string {
    let total = 0;
    try {
      total = listAccounts(platform).length;
    } catch {
      total = 0;
    }

    if (total === 0) {
      return `没有任何账号。请先运行 \`webaiapi login ${platform}\` 捕获凭证`;
    }

    return (
      `登录检查未通过（有 ${total} 个账号，但当前不可用：可能是网页会话失效，` +
      `或共享页面被其它平台占用）。请用 webaiapi accounts 查看，` +
      `或重跑 \`webaiapi login ${platform}\` 刷新凭证`
    );
  }

  

  

  

  

  /**
   * 为辅助通道挑选「与主通道**不同账号**」的凭证。
   *
   * 策略：**优先同平台的第二个账号**；没有则暂不启用
   * （其他平台的独立通道尚未实现，原因见 {@link getAuxCandidates}）。
   *
   * @param verbose 没有通道时是否打日志。启动时 true；运行中惰性重扫时 false，
   *   避免每分钟刷一条「未启用」。
   */
  private setupAuxChannels(verbose = false): void {
    /* ⚠️ 2026-12-01：账号池已经给**每个账号**建了独立实例（`channelKey`），
     * 辅助通道直接从「其它平台的池」里挑（见 getAuxCandidates）。
     * 这里不再创建「同平台第二账号」的通道 —— 那会让同一个账号出现两个浏览器会话，
     * 既是风控高危形态，也会和池里的实例抢同一个页面。 */
    if (verbose) {
      logger.info('[aux] 辅助通道改为「其它平台的账号池」，不再启用同平台第二账号');
    }
  }

  /**
   * 辅助任务（压缩 / 两轮转换等）可用的通道列表。
   *
   * 顺序与理由：
   * 1. **同平台的第二个账号**（独立通道）—— 不同账号、不同页面、不同锁，
   *    可以与主对话真正并行，且不占用主账号的并发额度。
   * 2. 其他平台 —— **当前不存在**：原先那批 Provider 都用**全局共享页面**
   *    （`playwright_manager._page`），与主通道并行会互相劫持页面（这是架构问题，
   *    不是额度问题），且实现差异很大（例如会把消息截断到 8000 字符，
   *    而压缩动辄几万字符 → 必然被截断损坏）。它们已于 2026-10-12 整体删除。
   *    将来新增平台要启用辅助通道：先实现 `channelKey` 独立 context 页面，
   *    再把平台名加进 {@link AUX_CHANNEL_PLATFORMS}。
   * 3. 调用方拿不到候选时**回落到主候选**（同账号同页面 → 与主对话串行），
   *    保证功能不退化。
   *
   * @returns 三元组列表；空列表表示没有独立通道可用，调用方应回落主候选。
   */
  getAuxCandidates(mainPlatform?: string): MixCandidate[] {
    const preferred = mainPlatform ?? this.lastMainPlatform ?? undefined;
    /* ⚠️ 2026-12-01 重构：辅助通道改为**从其它平台的账号池里挑**。
     *
     * 规则（用户要求）：
     * - **绝不用与主通道相同的平台**：同一平台两个账号并行 = 同一人多会话同时在线，
     *   是风控最容易判定为「自动化 / 共享账号」的形态（deepseek 封号即此类）；
     * - 直接用账号池里已有的 provider 实例（各自的 `channelKey` 独立上下文），
     *   **不再额外创建**「同平台第二账号」的通道 —— 那会变成同一账号两个浏览器会话。
     *
     * 没有候选时返回空列表，调用方自然回落到主通道（与主对话串行，功能不退化）。 */
    const candidates: MixCandidate[] = [];
    for (const platform of PLATFORM_MODEL_NAMES) {
      if (platform === preferred) continue;
      const pool = this.pools.get(platform) ?? [];
      for (const provider of pool) {
        const acc = provider.getAccountId();
        if (!isAccountAvailable(platform, acc)) continue;
        if (isAccountBusy(platform, acc)) continue;
        candidates.push([platform, provider, pool.length]);
      }
    }
    return candidates;
  }

  /**
   * 账号总览：每个平台的账号、身份、以及它被用作 main / aux 还是闲置。
   *
   * 用途：把「多账号到底有没有生效」变成可验证的事实（`/v1/status`）。
   * 实测踩坑：登录了两个账号但其实是同一个（浏览器里还是旧账号的登录态），
   * 只看「账号数」看不出来，看身份才能。
   */
  getAccountsSummary(): Record<string, AccountSummaryItem[]> {
    const out: Record<string, AccountSummaryItem[]> = {};

    for (const platform of PLATFORM_MODEL_NAMES) {
      let accounts: string[] = [];
      try {
        accounts = listAccounts(platform);
      } catch {
        accounts = [];
      }
      if (accounts.length === 0) continue;

      const auxAccount = this.auxProviders.get(platform)?.getAccountId();
      const mainAccount = this.providers.get(platform)?.getAccountId() || 'default';

      /* 按**实例槽位**排序并标号（1、2、3…）：同号账号共用同一个槽位。 */
      const ordered = ModelRouter.orderedAccounts(platform);
      const slotOf = new Map(ordered.map((id, index) => [id, index + 1]));
      const sorted = [...accounts].sort(
        (a, b) => (slotOf.get(a) ?? 999) - (slotOf.get(b) ?? 999),
      );

      out[platform] = sorted.map((acc) => {
        const auth = loadAuth(platform, { accountId: acc }) ?? {};
        const info = auth.account_info ?? {};
        const roles: string[] = [];
        if (acc === mainAccount) roles.push('main');
        if (auxAccount && acc === auxAccount) roles.push('aux');

        const cooldown = accountCooldownInfo(platform, acc);

        return {
          slot: slotOf.get(acc) ?? 0,
          account_id: acc,
          identity: String(info.label ?? '') || String(info.identifier ?? ''),
          cookies: auth.cookies?.length ?? 0,
          roles: roles.length > 0 ? roles : ['unused'],
          // 被平台限流过的账号会进入冷却，冷却期内主通道不再优先用它
          cooldown_seconds: Math.round(cooldown.remainingSeconds * 10) / 10,
          cooldown_kind: cooldown.kind,
          cooldown_reason: cooldown.reason,
          cooldown_streak: cooldown.streak,
          breaker_open: isAccountBreakerOpen(platform, acc),
          in_flight: accountInFlight(platform, acc),
          available: isAccountAvailable(platform, acc),
          busy: isAccountBusy(platform, acc),
        };
      });
    }

    return out;
  }

  /* ================================================================== */
  /* 模型 → Provider 路由                                                */
  /* ================================================================== */

  /**
   * 根据模型名取 Provider。
   *
   * 策略：
   * - `mix`：跨平台调度，按优先级依次尝试各平台；
   * - 平台名（如 `chatglm`）：直接返回该平台的 Provider；
   * - 具体模型名（如 `glm-4`）：映射到对应平台的 Provider。
   *
   * @throws {ModelNotFoundError} 模型不可用 / 凭证失效
   */
  /**
   * 主账号登录态失效时，在**同平台内**换一个还能用的账号。
   *
   * 为什么要做（2026-11-30 真实事故）：用户刚重登了 deepseek 的 A 账号，
   * 服务重启后 `pickRandomMainAccount()` 随机挑中了**另一个已失效的** B 账号 →
   * 整个平台 503，用户看到的是「刚登完又失效了」。
   *
   * 规则：
   * - 只换**账号**、不跨平台（指定 `model=<平台>` 就只走这个平台）；
   * - 换成功后把旧账号硬冷却一段时间（避免每个请求都去撞一次），
   *   重新登录后最多这么久自动恢复；
   * - 目标账号若正被辅助通道占用，先撤销辅助通道（一个账号不能同时服务两个角色）。
   *
   * @returns 换成功后的 provider；没有任何账号可用时返回 null
   */
  private async switchToUsableAccount(
    platform: string,
    current: BaseProvider,
  ): Promise<BaseProvider | null> {
    const factory = PROVIDER_FACTORIES[platform];
    if (!factory) return null;

    const currentAcc = current.getAccountId();
    let accounts: string[] = [];
    try {
      accounts = listAccounts(platform);
    } catch {
      accounts = [];
    }

    const pool = this.pools.get(platform) ?? [];
    for (const acc of accounts) {
      if (!acc || acc === currentAcc) continue;

      let candidate: BaseProvider | undefined = pool.find((p) => p.getAccountId() === acc);
      if (!candidate) {
        try {
          // 池里没有（极少见）→ 现建一个，仍然走独立上下文
          candidate = factory(acc, `${platform}:${acc}`);
        } catch {
          continue;
        }
      }

      let ok = false;
      try {
        ok = await candidate.checkLoginStatus();
      } catch {
        ok = false;
      }
      if (!ok) continue;

      // 目标账号若正被辅助通道使用 → 撤销辅助通道，否则同一账号被两边同时用
      const auxAcc = this.auxProviders.get(platform)?.getAccountId();
      if (auxAcc && auxAcc === acc) {
        logger.warn(`[main] 目标账号 ${acc} 正被辅助通道使用 → 撤销该辅助通道`);
        clearAccountRole(platform, acc, 'aux');
        this.auxProviders.delete(platform);
      }

      this.providers.set(platform, candidate);
      if (currentAcc) {
        clearAccountRole(platform, currentAcc, 'main');
        markAccountFailureHard(platform, currentAcc, {
          seconds: ModelRouter.SESSION_DEAD_COOLDOWN_SECONDS,
          reason: 'session_dead',
        });
      }
      setAccountRole(platform, acc, 'main');

      logger.warn(
        `[main] ${platform} 主账号 ${currentAcc || '(未知)'} 登录态失效 → 自动切换到 ${acc}`,
      );
      return candidate;
    }

    return null;
  }

  async getProvider(model: string): Promise<BaseProvider> {
    if (!this.isModelAvailable(model)) {
      throw new ModelNotFoundError(model);
    }

    if (model === 'mix') {
      return this.getBestProvider();
    }

    // 平台名作为模型：直接返回对应平台的 Provider
    if (PLATFORM_MODEL_NAMES.includes(model)) {
      const provider = this.providers.get(model);
      if (!provider) {
        throw new ModelNotFoundError(model);
      }

      /* 从**账号池**里挑一个「不忙且可用」的实例：
       * - 不忙 → 两个账号可以真正并行（各自独立 context，互不抢页面）；
       * - 可用 → 跳过冷却 / 登录失效的账号；
       * - 都不可用 → 走下面的兜底与明确报错。
       * 注意 `checkLoginStatus()` 失败只作为**错误**抛出，不参与 mix 候选排序。 */
      const pool = this.pools.get(model) ?? [provider];
      const free = pickAvailableFromPool(
        pool,
        (acc) => isAccountBusy(model, acc),
        (acc) => isAccountAvailable(model, acc),
      );
      for (const candidate of free) {
        const acc = candidate.getAccountId();

        let ok = false;
        try {
          ok = await candidate.checkLoginStatus();
        } catch (error) {
          // 探测本身抛错 ≠ 账号不可用：按「不知道」放行（避免一次抖动就整平台 503）
          logger.warn(`检查 ${model}/${acc} 登录状态失败: ${String(error)}`);
          ok = true;
        }
        if (!ok) continue;

        if (candidate !== provider) {
          logger.info(`[slot] ${model} 本次使用账号 ${acc}（池内 ${pool.length} 个实例）`);
          this.providers.set(model, candidate);
        }
        return candidate;
      }

      /* 池里全不可用 → 兜底再试一次换号；仍不行就明确报错
       * （指定平台时不跨平台，但**同平台换账号**必须做）。 */
      const switched = await this.switchToUsableAccount(model, provider);
      if (switched) return switched;
      throw new PlatformUnavailableError(model, ModelRouter.unavailableMessage(model));
    }

    const providerName = this.modelToProvider.get(model);
    if (!providerName) {
      throw new ModelNotFoundError(model);
    }

    const provider = this.providers.get(providerName);
    if (!provider) {
      throw new ModelNotFoundError(model);
    }

    let usable = false;
    try {
      usable = await provider.checkLoginStatus();
    } catch (error) {
      // 探测抛错 ≠ 账号不可用：按「不知道」放行
      logger.warn(`检查 ${model} 登录状态失败: ${String(error)}`);
      usable = true;
    }

    if (!usable) {
      // 同平台换账号（不跨平台）——见 switchToUsableAccount 的说明
      const switched = await this.switchToUsableAccount(providerName, provider);
      if (switched) return switched;
      throw new PlatformUnavailableError(
        providerName,
        ModelRouter.unavailableMessage(providerName),
      );
    }

    return provider;
  }

  /** 自动选择最优 Provider（`mix`：按优先级取第一个候选）。 */
  async getBestProvider(): Promise<BaseProvider> {
    const candidates = await this.getMixCandidates();
    const best = candidates[0];
    if (best) {
      logger.info(`使用 ${best[0]} (浏览器自动化, ${best[2]} 个账号)`);
      return best[1];
    }

    throw new ModelNotFoundError(
      'mix（没有可用的 Provider，请先运行 `npx webaiapi login chatglm` 捕获凭证）',
    );
  }

  /**
   * `mix` 模式的候选 Provider 列表。
   *
   * ## ⚠️ 排序与兜底（2026-09-29 修正，不可回退）
   * 1. **平台优先顺序固定按 {@link PLATFORM_MODEL_NAMES}**（chatglm 第一）。
   *    登录检查的结果**只用来告警，不决定谁先谁后，更不能把平台整体剔除**。
   *    原因：chatglm 的 `checkLoginStatus()` 是**整页 DOM 探测**，刚重启 / 页面未就绪
   *    时会误判「未登录」。若按「已验证优先」排序，一次探测抖动就会把 chatglm
   *    排到后面甚至完全丢失 —— 2026-09-29 22:46 实测：`model=mix` 直接打到了
   *    （当时还注册着、但从来不可用的）deepseek/kimi，报
   *    `browser_utils has no attribute ensure_browser_page`，chatglm 压根没被尝试。
   *    （那批坏 Provider 已于 2026-10-12 删除，但这条规则仍要遵守：将来新增平台时
   *    同样的抖动还会发生。）
   * 2. **有账号的平台全部保留**（未通过登录检查的排在同优先级之后），
   *    避免一次误判导致「所有平台均不可用」。
   */
  async getMixCandidates(): Promise<MixCandidate[]> {
    const candidates: MixCandidate[] = [];
    // 登录检查未通过但有账号的平台（兜底候选）
    const unverified: MixCandidate[] = [];

    logger.info('[_get_mix_candidates] 开始扫描所有平台...');

    for (const platform of PLATFORM_MODEL_NAMES) {
      const provider = this.providers.get(platform);

      if (!provider) {
        logger.debug(`[_get_mix_candidates] 平台 ${platform} 无 Provider，跳过`);
        continue;
      }

      try {
        const accounts = listAccounts(platform);
        logger.info(`[_get_mix_candidates] 平台 ${platform}: ${accounts.length} 个账号`);
        if (accounts.length === 0) {
          logger.debug(`[_get_mix_candidates] 平台 ${platform} 无可用账号，跳过`);
          continue;
        }

        logger.info(`[_get_mix_candidates] 平台 ${platform}: 检查登录状态...`);
        const usable = await provider.checkLoginStatus();
        if (usable) {
          candidates.push([platform, provider, accounts.length]);
          logger.info(`[_get_mix_candidates] 平台 ${platform} 可用，加入候选列表`);
        } else {
          // 不直接淘汰：登录检查可能因页面正在重建/DOM 未就绪而误判，
          // 若因此把唯一平台剔除，会出现「聊着聊着突然全平台不可用」。
          unverified.push([platform, provider, accounts.length]);
          logger.warn(`[_get_mix_candidates] 平台 ${platform} 登录检查未通过，记为兜底候选`);
        }
      } catch (error) {
        logger.warn(
          `[_get_mix_candidates] 检查平台 ${platform} 时异常: ` +
            `${error instanceof Error ? error.name : 'Error'}: ${String(error)}`,
        );
      }
    }

    const priority = new Map<string, number>(
      PLATFORM_MODEL_NAMES.map((name, i) => [name, i]),
    );

    if (unverified.length > 0) {
      logger.warn(
        `[_get_mix_candidates] 登录检查未通过但仍保留为候选: ` +
          `[${unverified.map((c) => c[0]).join(', ')}]`,
      );
    }

    const all = [...candidates, ...unverified];
    all.sort((a, b) => {
      const pa = priority.get(a[0]) ?? 999;
      const pb = priority.get(b[0]) ?? 999;
      if (pa !== pb) return pa - pb;
      return b[2] - a[2]; // 账号多的优先（-x[2] 升序 = 账号数降序）
    });

    logger.info(`[_get_mix_candidates] 最终候选列表: [${all.map((c) => c[0]).join(', ')}]`);
    return all;
  }

  /** 所有已注册的模型名（来自各 Provider 的 `getModels()`）。 */
  getAllModels(): string[] {
    return [...this.modelToProvider.keys()];
  }

  /** 模型别名对应的平台名（未登记返回 `undefined`）。 */
  platformOfModel(model: string): string | undefined {
    return this.modelToProvider.get(model);
  }

  /**
   * 检查模型是否可用。
   *
   * ## ⚠️ 这里曾与 {@link registerProvider} 自相矛盾（实测踩过）
   * 启动日志明明打了「注册模型: glm-4 -> chatglm」，请求 `model=glm-4` 却报
   * 「模型 'glm-4' 不存在或不可用」—— 因为旧实现只看 `mix` / 平台名 /
   * `AVAILABLE_MODELS`，而 `AVAILABLE_MODELS` 的**默认值是 `'mix'`**，
   * 别名根本不在清单里。修复后以**登记表为准**：启动时真的注册了的模型就能路由。
   */
  isModelAvailable(modelId: string): boolean {
    // `mix` 总是可用（真正的可用性在候选挑选时判断）
    if (modelId === 'mix') return true;

    // 平台名作为模型：检查该平台是否有凭证
    if (PLATFORM_MODEL_NAMES.includes(modelId)) {
      try {
        return listAccounts(modelId).length > 0;
      } catch {
        return false;
      }
    }

    // 从配置里取可用模型列表（支持 `model:platform` 格式）
    for (const availableModel of getAvailableModelsList()) {
      const model = availableModel.includes(':')
        ? (availableModel.split(':', 1)[0] as string)
        : availableModel;
      if (model === modelId) return true;
    }

    // Provider 启动时登记过的模型别名（glm-4 / glm-3 → chatglm）
    if (this.modelToProvider.has(modelId)) return true;

    return false;
  }

  /** 已登录（有凭证）的平台名列表，作为可调用的独立模型。 */
  getAvailablePlatformModels(): string[] {
    const available: string[] = [];
    for (const platform of PLATFORM_MODEL_NAMES) {
      try {
        if (listAccounts(platform).length > 0) available.push(platform);
      } catch {
        // 忽略
      }
    }
    return available;
  }

  /** 所有 Provider（键 = 平台名）。 */
  /**
   * 当前服务**正在持有页面**的账号（`platform/accountId`）。
   *
   * 用途：`session-refresh` 会话保鲜任务要**跳过**它们 —— 同一个账号在两处同时使用
   * 会互相顶掉网页会话（用户 2026-10-18 遇到的「跑着跑着登录态失效」很可能就是它）。
   */
  getInUseAccounts(): Set<string> {
    const out = new Set<string>();
    for (const [platform, provider] of this.providers) {
      out.add(`${platform}/${provider.getAccountId()}`);
    }
    for (const [platform, provider] of this.auxProviders) {
      out.add(`${platform}/${provider.getAccountId()}`);
    }
    return out;
  }

  getAllProviders(): Map<string, BaseProvider> {
    return this.providers;
  }
}

let modelRouter: ModelRouter | null = null;

/** 获取全局模型路由器实例（单例）。 */
export function getModelRouter(): ModelRouter {
  modelRouter ??= new ModelRouter();
  return modelRouter;
}

/** 重置单例（测试用）。 */
export function __setModelRouterForTest(router: ModelRouter | null): void {
  modelRouter = router;
}
