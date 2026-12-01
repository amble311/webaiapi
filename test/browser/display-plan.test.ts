import { describe, expect, it } from 'vitest';

import { planDisplayMode } from '../../src/browser/manager.js';

/**
 * `planDisplayMode` 是纯函数：只根据「有没有桌面 / 有没有 Xvfb / 要不要隐藏」
 * 决定方案。这里是「窗口不许弹到用户桌面」这条需求的回归防线。
 */
describe('planDisplayMode', () => {
  const base = {
    headlessRequested: false,
    hiddenWindow: true,
    hasDesktopDisplay: true,
    hasXvfbBinary: true,
  };

  it('显式要求无头 → 无头，不碰显示', () => {
    const plan = planDisplayMode({ ...base, headlessRequested: true });
    expect(plan.headless).toBe(true);
    expect(plan.preferOwnDisplay).toBe(false);
  });

  it('⭐ 默认（有桌面 + 有 Xvfb + 要隐藏）→ 有头 + 专用 Xvfb（窗口不弹到桌面）', () => {
    const plan = planDisplayMode(base);
    expect(plan.headless).toBe(false);
    expect(plan.preferOwnDisplay).toBe(true);
  });

  it('要隐藏但没装 Xvfb → 只能用桌面显示，并说明窗口可见', () => {
    const plan = planDisplayMode({ ...base, hasXvfbBinary: false });
    expect(plan.headless).toBe(false);
    expect(plan.preferOwnDisplay).toBe(false);
    expect(plan.reason).toContain('窗口可见');
  });

  it('明确不隐藏 → 直接用桌面显示', () => {
    const plan = planDisplayMode({ ...base, hiddenWindow: false });
    expect(plan.headless).toBe(false);
    expect(plan.preferOwnDisplay).toBe(false);
  });

  it('没有桌面显示但有 Xvfb → 有头（虚拟显示）', () => {
    const plan = planDisplayMode({ ...base, hasDesktopDisplay: false });
    expect(plan.headless).toBe(false);
    expect(plan.preferOwnDisplay).toBe(true);
  });

  it('什么显示都没有 → 退回无头', () => {
    const plan = planDisplayMode({
      ...base,
      hasDesktopDisplay: false,
      hasXvfbBinary: false,
    });
    expect(plan.headless).toBe(true);
  });
});
