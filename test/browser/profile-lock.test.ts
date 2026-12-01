import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearStaleProfileLock,
  profileLockPid,
} from '../../src/browser/profile-lock.js';

const dirs: string[] = [];

function makeProfile(lockTarget?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'wbai-lock-'));
  dirs.push(dir);
  if (lockTarget) {
    symlinkSync(lockTarget, join(dir, 'lock'));
    writeFileSync(join(dir, '.parentlock'), '');
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('profileLockPid', () => {
  it('从 `host:+pid` 形式里解析 pid', () => {
    const dir = makeProfile('192.168.11.129:+113788');
    expect(profileLockPid(dir)).toBe(113788);
  });

  it('宿主名里含 + 也能取最后一个 pid', () => {
    const dir = makeProfile('box+lab:+4242');
    expect(profileLockPid(dir)).toBe(4242);
  });

  it('没有锁 / 格式不认识 → null', () => {
    expect(profileLockPid(makeProfile())).toBeNull();
    const weird = makeProfile('just-a-name');
    expect(profileLockPid(weird)).toBeNull();
  });
});

describe('clearStaleProfileLock', () => {
  it('⭐ 锁指向的进程已死 → 清掉 lock + .parentlock', () => {
    const dir = makeProfile('host:+999999');
    expect(
      clearStaleProfileLock(dir, { isAlive: () => false, looksLikeFirefox: () => null }),
    ).toBe(true);
    expect(profileLockPid(dir)).toBeNull();
  });

  it('进程活着且确实是 Firefox → 不动（另一个实例正在用档案）', () => {
    const dir = makeProfile('host:+4242');
    expect(
      clearStaleProfileLock(dir, { isAlive: () => true, looksLikeFirefox: () => true }),
    ).toBe(false);
    expect(profileLockPid(dir)).toBe(4242);
  });

  it('pid 被复用成非 Firefox 进程 → 视为垃圾锁清掉', () => {
    const dir = makeProfile('host:+4242');
    expect(
      clearStaleProfileLock(dir, { isAlive: () => true, looksLikeFirefox: () => false }),
    ).toBe(true);
  });

  it('无法判断进程身份（非 Linux）→ 保守不动', () => {
    const dir = makeProfile('host:+4242');
    expect(
      clearStaleProfileLock(dir, { isAlive: () => true, looksLikeFirefox: () => null }),
    ).toBe(false);
  });

  it('没有锁时什么也不做', () => {
    expect(clearStaleProfileLock(makeProfile(), { isAlive: () => false })).toBe(false);
  });
});
