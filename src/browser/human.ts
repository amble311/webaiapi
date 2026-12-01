/**
 * 「拟人化」操作节奏：随机打字间隔、分段停顿、鼠标移动后再点击。
 *
 * ## 为什么需要
 *
 * 旧实现是 `fill()`（0ms 一次性写入）或 `keyboard.type(text, { delay: 1 })`
 * （1ms/字符）—— 这是最典型的自动化特征：没有任何按键间隔分布、没有停顿、
 * 鼠标从不移动。风控按行为序列打分时，这类节奏几乎等于自报家门。
 *
 * ## 取舍（重要）
 *
 * 真人打字约 150–300ms/字符，按这个速度打一条 2000 字的提示词要 5–10 分钟，
 * 而单请求预算只有 270s —— **长文本必须走「粘贴」**。这也是真人行为：没人会
 * 手打几千字，都是复制粘贴。所以策略是：
 *
 * - **短文本**（≤ {@link PASTE_THRESHOLD} 字符、且没有换行）→ 逐字符随机间隔；
 * - **长文本 / 含换行** → 一次性 insertText（等价粘贴）+ 一段随机停顿。
 *
 * 换行必须走粘贴：逐字符 `keyboard.type` 遇到 `\n` 可能被聊天框当成「发送」，
 * 于是消息被截断发出（比机器人特征更严重的事故）。
 */
import type { Locator, Page } from 'playwright';

import { settings } from '../config.js';

/** 超过这个长度就不再逐字打（打不完，也不像真人）。 */
export const PASTE_THRESHOLD = 200;

/** 随机数源（测试可注入固定序列）。 */
export type Rng = () => number;

/**
 * 单个字符的按键间隔（ms）。
 *
 * 90% 落在 35–110ms（接近人在聊天框里的打字速度），10% 是 150–400ms 的
 * 「想一下 / 换词」长停顿 —— 均匀分布反而不像人。
 */
export function nextCharDelay(rng: Rng = Math.random): number {
  return rng() < 0.1 ? 150 + rng() * 250 : 35 + rng() * 75;
}

/** 这段文本该「粘贴」还是「逐字打」。 */
export function shouldPaste(text: string, threshold = PASTE_THRESHOLD): boolean {
  return text.length > threshold || text.includes('\n') || text.includes('\r');
}

/** 等待一个随机时长。 */
export async function humanPause(
  minMs: number,
  maxMs: number,
  rng: Rng = Math.random,
): Promise<void> {
  const span = Math.max(0, maxMs - minMs);
  const ms = Math.round(minMs + rng() * span);
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HumanTypeOptions {
  /** 粘贴阈值（默认 {@link PASTE_THRESHOLD}）。 */
  threshold?: number;
  /** 覆盖全局开关（默认读 `BROWSER_HUMANIZE`）。 */
  humanize?: boolean;
  rng?: Rng;
}

type TypeTarget = Page | Locator;

function isLocator(target: TypeTarget): target is Locator {
  return typeof (target as Locator).pressSequentially === 'function';
}

/** 一次性写入（等价粘贴）。 */
async function pasteInto(target: TypeTarget, text: string): Promise<void> {
  if (isLocator(target)) {
    await target.fill(text);
    return;
  }
  // Page：insertText 会派发完整的 input 事件（React 受控输入也能收到）
  await target.keyboard.insertText(text);
}

/** 逐字符（按随机分组的 chunk）输入。 */
async function typeGradually(
  target: TypeTarget,
  text: string,
  rng: Rng,
): Promise<void> {
  let index = 0;
  while (index < text.length) {
    // 一组 2–5 个字符：真人也是小段小段地打，不是逐键等长
    const size = 2 + Math.floor(rng() * 4);
    const chunk = text.slice(index, index + size);
    const delay = Math.max(10, Math.round(nextCharDelay(rng)));

    if (isLocator(target)) {
      await target.pressSequentially(chunk, { delay });
    } else {
      await target.keyboard.type(chunk, { delay });
    }
    index += chunk.length;

    // 偶尔停一下（换行思考 / 看屏幕）
    if (rng() < 0.12) await humanPause(80, 320, rng);
  }
}

/**
 * 往输入框里「像人一样」写一段文本。
 *
 * ⚠️ 调用方负责**先把焦点放到输入框**（点击），本函数不猜选择器。
 */
export async function humanType(
  target: TypeTarget,
  text: string,
  options: HumanTypeOptions = {},
): Promise<void> {
  if (!text) return;
  const rng = options.rng ?? Math.random;
  const humanize = options.humanize ?? settings.browserHumanize;

  // 关闭拟人化只用于排查：仍然不能逐字打换行（会被当成发送）
  if (!humanize || shouldPaste(text, options.threshold)) {
    await pasteInto(target, text);
    if (humanize) await humanPause(120, 420, rng);
    return;
  }

  await typeGradually(target, text, rng);
}

/**
 * 鼠标「移过去再点」。
 *
 * 直接用 `locator.click()` 是瞬移点击：真实鼠标一定有一条移动轨迹。
 * 拿不到 boundingBox（元素不可见 / 被遮挡）时退回 Playwright 的点击。
 */
export async function humanClick(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox().catch(() => null);
  if (!box || box.width <= 0 || box.height <= 0) {
    await target.click();
    return;
  }

  // 落点取元素中心附近（不总是正中：真人不会精确点中心）
  const x = box.x + box.width * (0.35 + Math.random() * 0.3);
  const y = box.y + box.height * (0.35 + Math.random() * 0.3);

  try {
    // 先移到附近，再移到目标：一条折线轨迹比直线像人
    await page.mouse.move(x + (Math.random() - 0.5) * 80, y + (Math.random() - 0.5) * 80, {
      steps: 3 + Math.floor(Math.random() * 4),
    });
    await humanPause(40, 140);
    await page.mouse.move(x, y, { steps: 4 + Math.floor(Math.random() * 5) });
    await humanPause(30, 120);
    await page.mouse.click(x, y);
  } catch {
    // 鼠标事件被拦截（弹层 / iframe）→ 退回元素级点击
    await target.click();
  }
}
