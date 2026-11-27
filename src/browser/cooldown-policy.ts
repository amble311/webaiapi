/**
 * 账号冷却 / 熔断的**纯计算** —— 只做算术，不存状态、不读时钟。
 *
 * 拆出来的理由（2026-11-20）：这些阈值判断是这个模块里最容易写错、也最需要
 * 单测钉住的部分（指数退避、封顶、不叠加）。`manager.ts` 只负责存状态与加锁。
 *
 * ## 两条来自真实事故的规则
 *
 * 1. **冷却中再次失败不得延长冷却**。旧实现（Python/Go 侧都踩过）每撞一次限流就
 *    `streak++` 翻倍，用户重试几次就把账号推到封顶、整池不可用。
 * 2. **指数退避必须封顶**。上游恢复时间不可控，退避不封顶等于永久失联。
 */

/** 冷却类型：软冷却（限流，可退避）/ 硬冷却（余额耗尽等，等固定回血时刻）。 */
export type CoolKind = 'soft' | 'hard';

/** 软冷却参数。 */
export interface SoftCooldownPolicy {
  /** 基础时长（毫秒）。 */
  baseMs: number;
  /** 封顶时长（毫秒）。 */
  maxMs: number;
}

/** 默认软冷却：120s 起，封顶 1h。 */
export const DEFAULT_SOFT_COOLDOWN: SoftCooldownPolicy = {
  baseMs: 120_000,
  maxMs: 3_600_000,
};

/** 左移位数的上限：`streak` 极大时避免位移溢出（2^20 已远超封顶）。 */
const MAX_SHIFT = 20;

/**
 * 按连续次数计算软冷却时长：`base × 2^(streak-1)`，封顶 `maxMs`。
 *
 * @param policy 基础/封顶
 * @param streak 本次是第几次**连续**软冷却（≥1；≤1 时返回 base）
 */
export function softCooldownMs(policy: SoftCooldownPolicy, streak: number): number {
  const base = Math.max(0, policy.baseMs);
  // base=0 的语义是「不冷却」（配置层用它显式关停），任何 streak 都返回 0。
  if (base === 0) return 0;

  const max = Math.max(base, policy.maxMs);
  if (streak <= 1) return Math.min(base, max);

  const shift = Math.min(streak - 1, MAX_SHIFT);
  const grown = base * 2 ** shift;
  // 溢出 / 非有限值一律按封顶处理。
  if (!Number.isFinite(grown) || grown <= 0) return max;
  return Math.min(grown, max);
}

/**
 * 是否应该**开始一次新的**软冷却。
 *
 * 只有「当前不在冷却中」才推进 streak；已经在冷却中就保持原截止时间
 * （这就是「兜底探测不得把冷却越堆越厚」的落地）。
 */
export function shouldStartSoftCooldown(
  state: { kind?: CoolKind; until: number } | undefined,
  now: number,
): boolean {
  if (!state) return true;
  if (state.kind !== 'soft') return true; // 硬冷却/无冷却 → 这是一次新的软冷却
  return now >= state.until;
}

/**
 * 冷却剩余秒数（向上取整到毫秒精度，负数归零）。
 */
export function remainingSeconds(until: number, now: number): number {
  return Math.max(0, (until - now) / 1000);
}

/** 熔断器参数。 */
export interface BreakerPolicy {
  /** 连续失败多少次触发熔断。 */
  threshold: number;
  /** 基础退避（毫秒）。 */
  baseMs: number;
  /** 封顶退避（毫秒）。 */
  maxMs: number;
}

/** 默认熔断：连续 3 次失败 → 10 分钟，逐次翻倍，封顶 6h。 */
export const DEFAULT_BREAKER: BreakerPolicy = {
  threshold: 3,
  baseMs: 600_000,
  maxMs: 21_600_000,
};

/** 熔断器状态（与软冷却正交：成功才清零）。 */
export interface BreakerState {
  /** 当前连续失败数（未达阈值）。 */
  fails: number;
  /** 已触发的熔断次数（决定退避指数）。 */
  trips: number;
  /** 熔断截止时间戳（ms；0 = 未熔断）。 */
  until: number;
}

/** 空的熔断器状态。 */
export function emptyBreaker(): BreakerState {
  return { fails: 0, trips: 0, until: 0 };
}

/**
 * 记录一次失败，返回新状态与是否**本次触发了熔断**。
 *
 * 达到阈值时：计数清零（下一轮重新累计）、`trips++`、`until = now + base×2^(trips-1)`。
 */
export function noteBreakerFailure(
  state: BreakerState,
  now: number,
  policy: BreakerPolicy = DEFAULT_BREAKER,
): { state: BreakerState; tripped: boolean } {
  const threshold = Math.max(1, policy.threshold);
  const fails = state.fails + 1;

  if (fails < threshold) {
    return { state: { ...state, fails }, tripped: false };
  }

  const trips = state.trips + 1;
  const shift = Math.min(Math.max(0, trips - 1), MAX_SHIFT);
  const base = Math.max(0, policy.baseMs);
  const max = Math.max(base, policy.maxMs);
  const delay = Math.min(base * 2 ** shift, max);

  return {
    state: { fails: 0, trips, until: now + delay },
    tripped: true,
  };
}

/** 熔断是否仍在生效。 */
export function isBreakerOpen(state: BreakerState | undefined, now: number): boolean {
  if (!state) return false;
  return state.until > now;
}
