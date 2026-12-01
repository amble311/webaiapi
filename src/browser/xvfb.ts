/**
 * 没有物理显示（服务器 / 容器 / SSH）时的「有头」兜底：自动拉起 **Xvfb**。
 *
 * ## 为什么不是直接 headless
 *
 * 无头浏览器本身就是一个强信号（`--headless` 会改变 screen / WebGL / 字体度量，
 * 部分平台直接据此判定自动化）。Xvfb 提供的是**真实 X 显示**：Firefox 以 headed
 * 模式启动，只是没有物理屏幕 —— 页面能拿到正常的 `screen`、窗口尺寸、渲染管线。
 *
 * 优先级（见 `manager.ts::resolveHeadlessMode`）：
 * 1. 显式 `BROWSER_HEADLESS=true` → 无头（用户要求，照办）；
 * 2. 已有 `DISPLAY` → 直接用；
 * 3. 有 `Xvfb` 可执行文件 → 起一个虚拟显示（本文件）；
 * 4. 都没有 → 退回无头，并告警（拟真度会明显下降）。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

/** 自己拉起的 Xvfb 进程（不是我们起的就别管）。 */
let child: ChildProcess | null = null;

/** 自己分配的显示号（例如 `:99`）。 */
let ownedDisplay: string | null = null;

/** 正在启动中的 Xvfb（并发调用共用同一个 promise，避免起两个）。 */
let pending: Promise<string | null> | null = null;

/** `process.once('exit')` 只挂一次。 */
let cleanupRegistered = false;

/** 当前环境是否已有显示（`:0`、`:0.0`、远程 X 都算）。 */
export function hasDisplay(): boolean {
  return Boolean(process.env['DISPLAY']);
}

/** 系统里是否有 `Xvfb` 可执行文件。 */
export function hasXvfb(): boolean {
  try {
    const result = spawnSync('which', ['Xvfb'], { encoding: 'utf8', timeout: 3000 });
    return result.status === 0 && String(result.stdout ?? '').trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 显示号是否已被占用。
 *
 * `exists` 可注入，便于单测（真实环境看 `/tmp/.X11-unix/X<n>` 这个 socket）。
 */
export function displayInUse(
  n: number,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return exists(`/tmp/.X11-unix/X${n}`);
}

/** 找一个空闲显示号（99 → 90），都用满则返回 null。 */
export function pickDisplayNumber(
  exists: (path: string) => boolean = existsSync,
): number | null {
  for (let n = 99; n >= 90; n -= 1) {
    if (!displayInUse(n, exists)) return n;
  }
  return null;
}

/**
 * 保证有一个可用的 `DISPLAY`。
 *
 * @param options.preferOwn 即使已有桌面 `DISPLAY`，也**再起一个自己专用的 Xvfb**：
 *   浏览器是 headed（不是无头），但窗口只存在于虚拟显示里，**不会弹到用户桌面上**。
 *   这是「有头但隐藏」的实现方式 —— 也是默认行为（见 `BROWSER_HIDDEN_WINDOW`）。
 * @returns 可用显示（`":0.0"` / `":99"`）；无法提供时返回 null（调用方应退回无头）
 */
export async function ensureDisplay(
  options: { timeoutMs?: number; preferOwn?: boolean } = {},
): Promise<string | null> {
  if (ownedDisplay) return ownedDisplay;
  /* ⚠️ 并发去重：`getBrowser()` 与 `session-refresh` 启动时会**同时**要显示 ——
   * 两个调用都看到 `ownedDisplay === null`，各自 spawn 一个 Xvfb
   * （实测起了 :99 + :98，前一个的句柄还被覆盖成孤儿）。用 in-flight promise 串起来。 */
  if (pending) return pending;
  pending = startDisplay(options).finally(() => {
    pending = null;
  });
  return pending;
}

/** 真正去启动（只允许经 {@link ensureDisplay} 调用，保证进程内串行）。 */
async function startDisplay(
  options: { timeoutMs?: number; preferOwn?: boolean },
): Promise<string | null> {
  if (ownedDisplay) return ownedDisplay;

  const existing = process.env['DISPLAY'];
  if (existing && !options.preferOwn) return existing;

  if (!hasXvfb()) return null;

  const num = pickDisplayNumber();
  if (num === null) return null;

  const display = `:${num}`;
  try {
    /* `-nolisten tcp`：只开本地 unix socket，不对外暴露 X 服务。
     * `1920x1080x24`：与 `newContext` 的 viewport 对齐，`screen` 不会比窗口小
     * （窗口比屏幕大的组合本身就是自动化特征）。 */
    child = spawn('Xvfb', [display, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
      stdio: 'ignore',
    });
  } catch {
    return null;
  }

  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    if (existsSync(`/tmp/.X11-unix/X${num}`)) break;
    // 进程已经退出（缺依赖 / 显示号被抢）→ 别死等
    if (child === null || child.exitCode !== null) {
      child = null;
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!existsSync(`/tmp/.X11-unix/X${num}`)) {
    stopXvfb();
    return null;
  }

  process.env['DISPLAY'] = display;
  ownedDisplay = display;
  registerCleanup();
  return display;
}

/** 关掉自己拉起的 Xvfb（服务退出时调用；重复调用安全）。 */
export function stopXvfb(): void {
  const started = child;
  const display = ownedDisplay;
  child = null;
  ownedDisplay = null;

  if (display && process.env['DISPLAY'] === display) {
    delete process.env['DISPLAY'];
  }
  if (started && started.exitCode === null) {
    try {
      started.kill('SIGTERM');
    } catch {
      // 已经退出
    }
  }
}

/** 自己拉起的 Xvfb 是否还在跑（诊断用）。 */
export function isXvfbRunning(): boolean {
  return child !== null && child.exitCode === null;
}

function registerCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.once('exit', stopXvfb);
}
