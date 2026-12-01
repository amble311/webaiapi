import { afterEach, describe, expect, it } from 'vitest';

import { displayInUse, ensureDisplay, hasDisplay, pickDisplayNumber } from '../../src/browser/xvfb.js';

const originalDisplay = process.env['DISPLAY'];

afterEach(() => {
  if (originalDisplay === undefined) delete process.env['DISPLAY'];
  else process.env['DISPLAY'] = originalDisplay;
});

describe('displayInUse', () => {
  it('看的是 X11 socket 是否存在', () => {
    expect(displayInUse(99, (p) => p === '/tmp/.X11-unix/X99')).toBe(true);
    expect(displayInUse(98, (p) => p === '/tmp/.X11-unix/X99')).toBe(false);
  });
});

describe('pickDisplayNumber', () => {
  it('从 99 往下找第一个空闲号', () => {
    const used = new Set(['/tmp/.X11-unix/X99', '/tmp/.X11-unix/X98']);
    expect(pickDisplayNumber((p) => used.has(p))).toBe(97);
  });

  it('全部占用时返回 null（不硬闯别人的显示）', () => {
    expect(pickDisplayNumber(() => true)).toBeNull();
  });
});

describe('hasDisplay', () => {
  it('读环境变量 DISPLAY', () => {
    process.env['DISPLAY'] = ':0.0';
    expect(hasDisplay()).toBe(true);
    delete process.env['DISPLAY'];
    expect(hasDisplay()).toBe(false);
  });
});

describe('ensureDisplay', () => {
  it('已有 DISPLAY 时直接复用，不启动 Xvfb', async () => {
    process.env['DISPLAY'] = ':0.0';
    await expect(ensureDisplay()).resolves.toBe(':0.0');
    // 没有被改写
    expect(process.env['DISPLAY']).toBe(':0.0');
  });
});
