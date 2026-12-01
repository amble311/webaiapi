/**
 * 「实例槽位」编号 —— 每个平台的账号按稳定顺序编号 1、2、3…，同号账号共用一个实例。
 *
 * ## 为什么要编号（2026-12-01 用户要求）
 *
 * 一个浏览器只有一个「当前页面」，多账号同时用会互相抢页面 / 互相覆盖 cookie。
 * 把账号按序号分配到**独立的浏览器上下文**（slot）后：
 * - 同平台的 1 号、2 号账号互不干扰（不同 context = 不同 cookie 罐）；
 * - 不同平台的同号账号（glm#1 / deepseek#1 / chatgpt#1）可以共用一个 slot，
 *   因为它们访问的是不同域名，cookie 不会互相覆盖；
 * - 请求只需要按「账号 → slot」取上下文，不需要理解业务。
 *
 * ## 编号必须稳定
 *
 * 按 `captured_at` 升序（先登录的是 1 号），时间相同再按账号 id 字典序。
 * 不能按 `listAccounts()` 的返回顺序 —— 那个顺序来自文件系统，可能变。
 */

/** 参与编号的账号（最小信息集）。 */
export interface SlotAccount {
  /** 账号 id（文件名）。 */
  id: string;
  /** 凭证捕获时间（毫秒时间戳；缺失按 0 处理）。 */
  capturedAt?: number;
}

/**
 * 给一个平台的账号编号（1-based）。
 *
 * @returns `账号 id → { slot, order }`；`order` 是排序后的下标（0-based）
 */
export function buildSlotMap(accounts: readonly SlotAccount[]): Map<string, number> {
  const sorted = [...accounts].sort((a, b) => {
    const ta = Number.isFinite(a.capturedAt) ? (a.capturedAt as number) : 0;
    const tb = Number.isFinite(b.capturedAt) ? (b.capturedAt as number) : 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const map = new Map<string, number>();
  sorted.forEach((acc, index) => map.set(acc.id, index + 1));
  return map;
}

/** 所有平台里最大的账号数 = 需要多少个实例。 */
export function maxSlotCount(counts: readonly number[]): number {
  let max = 0;
  for (const n of counts) {
    if (Number.isFinite(n) && n > max) max = Math.floor(n);
  }
  return max;
}
