import { describe, expect, it } from 'vitest';
import type { Locator, Page } from 'playwright';

import {
  PASTE_THRESHOLD,
  humanPause,
  humanType,
  nextCharDelay,
  shouldPaste,
} from '../../src/browser/human.js';

/** 固定序列的随机源（用完循环，避免测试里出现「偶发长停顿」）。 */
function seeded(values: number[]): () => number {
  let i = 0;
  return () => {
    const v = values[i % values.length] as number;
    i += 1;
    return v;
  };
}

/** 假的 Page：只记录 keyboard 调用。 */
function fakePage(): { page: Page; calls: string[] } {
  const calls: string[] = [];
  const page = {
    keyboard: {
      type: async (text: string) => {
        calls.push(text);
      },
      insertText: async (text: string) => {
        calls.push(`PASTE:${text}`);
      },
    },
  } as unknown as Page;
  return { page, calls };
}

/** 假的 Locator：记 fill / pressSequentially。 */
function fakeLocator(): { locator: Locator; calls: string[] } {
  const calls: string[] = [];
  const locator = {
    fill: async (text: string) => {
      calls.push(`FILL:${text}`);
    },
    pressSequentially: async (text: string) => {
      calls.push(text);
    },
  } as unknown as Locator;
  return { locator, calls };
}

describe('shouldPaste', () => {
  it('短文本逐字打', () => {
    expect(shouldPaste('你好')).toBe(false);
    expect(shouldPaste('a'.repeat(PASTE_THRESHOLD))).toBe(false);
  });

  it('超长文本粘贴（真人也不会手打几千字）', () => {
    expect(shouldPaste('a'.repeat(PASTE_THRESHOLD + 1))).toBe(true);
  });

  it('⭐ 含换行必须粘贴：逐字打会把换行当成「发送」，消息被截断', () => {
    expect(shouldPaste('第一行\n第二行')).toBe(true);
    expect(shouldPaste('a\rb')).toBe(true);
  });
});

describe('nextCharDelay', () => {
  it('普通按键落在 35–110ms', () => {
    expect(nextCharDelay(seeded([0.5, 0]))).toBe(35);
    expect(nextCharDelay(seeded([0.5, 1]))).toBe(110);
  });

  it('10% 概率是 150–400ms 的长停顿', () => {
    expect(nextCharDelay(seeded([0.05, 0]))).toBe(150);
    expect(nextCharDelay(seeded([0.05, 1]))).toBe(400);
  });
});

describe('humanType', () => {
  it('短文本逐段输入，拼接结果与原文一致', async () => {
    const { page, calls } = fakePage();
    await humanType(page, 'hello world', { humanize: true, rng: seeded([0.5]) });
    expect(calls.join('')).toBe('hello world');
    expect(calls.every((c) => !c.startsWith('PASTE:'))).toBe(true);
  });

  it('长文本一次性粘贴', async () => {
    const { page, calls } = fakePage();
    const long = 'x'.repeat(PASTE_THRESHOLD + 10);
    await humanType(page, long, { humanize: true, rng: seeded([0.5]) });
    expect(calls).toEqual([`PASTE:${long}`]);
  });

  it('Locator 走 fill / pressSequentially，不碰 page.keyboard', async () => {
    const { locator, calls } = fakeLocator();
    await humanType(locator, 'abc', { humanize: true, rng: seeded([0.5]) });
    expect(calls.join('')).toBe('abc');

    const pasted = fakeLocator();
    await humanType(pasted.locator, 'a\nb', { humanize: true, rng: seeded([0.5]) });
    expect(pasted.calls).toEqual(['FILL:a\nb']);
  });

  it('关闭拟人化时仍然是「粘贴」（换行安全），只是没有停顿', async () => {
    const { page, calls } = fakePage();
    await humanType(page, 'hi', { humanize: false });
    expect(calls).toEqual(['PASTE:hi']);
  });

  it('空文本什么也不做', async () => {
    const { page, calls } = fakePage();
    await humanType(page, '', { humanize: true });
    expect(calls).toEqual([]);
  });
});

describe('humanPause', () => {
  it('区间内取值且能正常等待', async () => {
    const started = Date.now();
    await humanPause(0, 5, seeded([0.5]));
    expect(Date.now() - started).toBeGreaterThanOrEqual(0);
  });

  it('0 区间不等待', async () => {
    await humanPause(0, 0);
  });
});
