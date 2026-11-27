/**
 * 账号状态的**持久化**（冷却 / 连续失败 / 熔断）—— 只做 IO，策略在
 * `cooldown-policy.ts`，状态在 `manager.ts`。
 *
 * ## 为什么需要（2026-11-20）
 * 冷却与熔断此前全在内存里，进程一重启就清零。实际表现是：刚被限流的账号，
 * 重启后第一批请求立刻又打到它身上 → 再撞一次限流 → 用户以为「重启也没用」。
 * 把「仍需保留的截止时间」落盘，重启后这些账号会被继续跳过，直到上游恢复。
 *
 * ## 三条约束
 * 1. **原子写**：先写 `*.tmp` 再 `rename`，避免进程被杀时留下半截 JSON
 *    （半截 JSON 会让下次启动读失败 → 整份状态丢失）。
 * 2. **权限 0600**：内容含账号 ID 与失败原因，不是密钥，但也没必要对别人可读。
 * 3. **过期即丢**：只写仍然有效的截止时间；读取时再过滤一遍（重启可能隔了很久）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { expandHome, settings } from '../config.js';
import { logger } from '../log/logger.js';
import {
  clearAccountStateDirty,
  getAccountStateSnapshot,
  isAccountStateDirty,
  restoreAccountState,
  type AccountStateEntry,
} from './manager.js';

/** 落盘文件名（默认 `~/.ai-api/state/accounts.json`，可由 `ACCOUNT_STATE_FILE` 覆盖）。 */
export function accountStatePath(): string {
  return settings.accountStateFile ? expandHome(settings.accountStateFile) : '';
}

/** 落盘文件结构（带版本号，便于将来迁移）。 */
interface AccountStateFile {
  version: 1;
  savedAt: string;
  entries: AccountStateEntry[];
}

let warnedOnce = false;

/** 只在第一次失败时告警，避免磁盘只读时每个周期刷一条。 */
function warnOnce(message: string): void {
  if (warnedOnce) return;
  warnedOnce = true;
  logger.warn(message);
}

/**
 * 读取并恢复账号状态。
 *
 * @returns 恢复的条目数；文件不存在 / 损坏 / 未配置路径 → 0（**不抛异常**）
 */
export function loadAccountState(path: string = accountStatePath()): number {
  if (!path || !existsSync(path)) return 0;

  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AccountStateFile>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const restored = restoreAccountState(entries as AccountStateEntry[]);
    if (restored > 0) {
      logger.info(`已恢复 ${restored} 个账号的冷却/熔断状态（${path}）`);
    }
    return restored;
  } catch (error) {
    logger.warn(`读取账号状态失败（忽略，按全部可用处理）：${String(error)}`);
    return 0;
  }
}

/**
 * 原子落盘当前仍需保留的账号状态。
 *
 * @returns 是否写入成功（未配置路径 / 无变更时返回 false）
 */
export function saveAccountState(path: string = accountStatePath()): boolean {
  if (!path) return false;

  try {
    const entries = getAccountStateSnapshot();
    mkdirSync(dirname(path), { recursive: true });

    const payload: AccountStateFile = {
      version: 1,
      savedAt: new Date().toISOString(),
      entries,
    };

    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    clearAccountStateDirty();
    return true;
  } catch (error) {
    warnOnce(`写入账号状态失败（${path}）：${String(error)}`);
    return false;
  }
}

/** 删除落盘文件（`webaiapi logout` / 排障用：让账号全部回到可用状态）。 */
export function clearAccountStateFile(path: string = accountStatePath()): boolean {
  if (!path || !existsSync(path)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    logger.warn(`删除账号状态文件失败（${path}）：${String(error)}`);
    return false;
  }
}

/** 落盘文件的字节数（`/v1/status` 展示用；不存在返回 0）。 */
export function accountStateFileSize(path: string = accountStatePath()): number {
  if (!path) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * 启动周期性落盘。
 *
 * 只在**有变更**时写（`isAccountStateDirty()`），空闲时不产生任何 IO。
 * 进程退出前调用 `flush()` 或 `stop()` 里的最后落盘。
 */
export function startAccountStateFlush(options: {
  intervalMs?: number;
  path?: string;
} = {}): { stop: () => void; flush: () => void } {
  const intervalMs = options.intervalMs ?? 30_000;
  const path = options.path ?? accountStatePath();

  const flush = (): void => {
    if (!isAccountStateDirty()) return;
    saveAccountState(path);
  };

  if (!path) {
    return { stop: () => undefined, flush: () => undefined };
  }

  const timer = setInterval(flush, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      clearInterval(timer);
      flush();
    },
    flush,
  };
}
