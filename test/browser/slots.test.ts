import { describe, expect, it } from 'vitest';

import { buildSlotMap, maxSlotCount } from '../../src/browser/slots.js';
import { channelStatePath } from '../../src/browser/manager.js';

describe('buildSlotMap', () => {
  it('按捕获时间升序编号（先登录的是 1 号）', () => {
    const map = buildSlotMap([
      { id: 'c', capturedAt: 300 },
      { id: 'a', capturedAt: 100 },
      { id: 'b', capturedAt: 200 },
    ]);
    expect(map.get('a')).toBe(1);
    expect(map.get('b')).toBe(2);
    expect(map.get('c')).toBe(3);
  });

  it('时间相同 / 缺失时按 id 字典序，保证重启后编号不漂移', () => {
    const map = buildSlotMap([{ id: 'b' }, { id: 'a' }, { id: 'c', capturedAt: 0 }]);
    expect(map.get('a')).toBe(1);
    expect(map.get('b')).toBe(2);
    expect(map.get('c')).toBe(3);
  });

  it('空列表 → 空映射', () => {
    expect(buildSlotMap([]).size).toBe(0);
  });
});

describe('maxSlotCount', () => {
  it('取所有平台账号数的最大值（= 需要几个实例）', () => {
    expect(maxSlotCount([1, 3, 2])).toBe(3);
    expect(maxSlotCount([])).toBe(0);
    expect(maxSlotCount([0, 0])).toBe(0);
  });

  it('忽略非法值', () => {
    expect(maxSlotCount([2, Number.NaN, -1])).toBe(2);
  });
});

describe('channelStatePath —— 槽位状态落盘位置', () => {
  it('channelKey 里的冒号会被安全化，扩展名固定 .json', () => {
    // 默认 BROWSER_SLOT_STATE_DIR=~/.ai-api/slots
    expect(channelStatePath('deepseek:180-18').endsWith('/deepseek_180-18.json')).toBe(true);
    expect(channelStatePath('chatglm:default').endsWith('/chatglm_default.json')).toBe(true);
  });
});
