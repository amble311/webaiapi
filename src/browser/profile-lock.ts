/**
 * Firefox 档案锁的「陈旧锁」清理。
 *
 * ## 为什么需要（2026-11-30 实测）
 *
 * Firefox 在档案目录里放两个锁：
 * - `lock`：符号链接，指向 `<host>:+<pid>`（记录占用者）；
 * - `.parentlock`：空文件，配合 `lock` 使用。
 *
 * 服务 `stop`（SIGTERM）→ 关闭持久化 context → Playwright driver 退出，
 * 多数时候锁会被清掉；但**进程退出与 Firefox 收尾存在竞态**，实测出现过：
 * 服务已停、锁还指向一个早已死亡的 pid → 下次 `webaiapi login` 直接报
 * `browserType.launchPersistentContext: Failed to launch the browser process`。
 * 用户看到的是「登录打不开」，但真正的启动日志只有一行截断的 `<launching>`。
 *
 * 所以启动前先做一次判定：**锁指向的进程已死（或不是 Firefox）→ 删掉锁**。
 * 只删「肯定陈旧」的锁，绝不碰「另一个活着的 Firefox 正在用档案」。
 */
import { readFileSync, readlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 从 `lock` 符号链接里解析 pid（不符合格式 → null）。 */
export function profileLockPid(dir: string): number | null {
  try {
    /* ⚠️ 不能用 `existsSync`：`lock` 指向的 `<host>:+<pid>` 是个**不存在的路径**，
     * `existsSync` 会跟随符号链接 → 永远返回 false（实测把清理逻辑整个废掉）。
     * `readlinkSync` 读的是链接本身，悬空也能读到。 */
    const target = readlinkSync(join(dir, 'lock'));
    // 形如 `192.168.11.129:+113788`；宿主名里可能有 `+`，所以取最后一个
    const match = /\+(\d+)\s*$/.exec(target);
    if (!match) return null;
    const pid = Number.parseInt(match[1] as string, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 进程是否还活着（信号 0 只做存在性检查）。 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 该 pid 看起来是不是 Firefox。
 *
 * @returns `true` / `false`；读不到 `/proc`（非 Linux / 无权限）时返回 `null`（无法判断）
 */
export function looksLikeFirefoxProcess(pid: number): boolean | null {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    return /firefox/i.test(cmd);
  } catch {
    return null;
  }
}

export interface ClearStaleLockDeps {
  isAlive?: (pid: number) => boolean;
  looksLikeFirefox?: (pid: number) => boolean | null;
}

/**
 * 清掉「指向已死进程」的档案锁。
 *
 * @returns 是否真的清理了（调用方据此打日志）
 */
export function clearStaleProfileLock(
  dir: string,
  deps: ClearStaleLockDeps = {},
): boolean {
  const pid = profileLockPid(dir);
  if (pid === null) return false;

  const alive = (deps.isAlive ?? isPidAlive)(pid);
  if (alive) {
    /* 活着也要再核一次身份：pid 会被复用，一个活着的**非 Firefox** 进程
     * 持有同名锁 = 垃圾锁。无法判断身份（`null`）时保守不动。 */
    const isFirefox = (deps.looksLikeFirefox ?? looksLikeFirefoxProcess)(pid);
    if (isFirefox !== false) return false;
  }

  try {
    rmSync(join(dir, 'lock'), { force: true });
    rmSync(join(dir, '.parentlock'), { force: true });
    return true;
  } catch {
    return false;
  }
}
