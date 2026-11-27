import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { settings } from '../../src/config.js';
import {
  formatDuration,
  formatMetricsLine,
  RequestMetrics,
} from '../../src/log/request-metrics.js';

/**
 * 每请求一行指标。
 *
 * 两条硬性要求：
 * 1. **不编造数据**：浏览器版没有上游 token 计数，就用字符数（写「tok/s」是假数据）。
 * 2. **归档不落正文**：`toRecord()` 里只允许元数据，绝不能出现 message / prompt 字段。
 */

let originalArchiveEnabled = true;

beforeAll(() => {
  originalArchiveEnabled = settings.requestArchiveEnabled;
  // 单测不写 logs/requests.jsonl
  settings.requestArchiveEnabled = false;
});

afterAll(() => {
  settings.requestArchiveEnabled = originalArchiveEnabled;
});

describe('formatDuration', () => {
  it('毫秒 / 秒两档', () => {
    expect(formatDuration(801)).toBe('801ms');
    expect(formatDuration(2600)).toBe('2.6s');
    expect(formatDuration(-1)).toBe('-');
    expect(formatDuration(Number.NaN)).toBe('-');
  });
});

describe('formatMetricsLine', () => {
  it('包含一眼可读的关键列', () => {
    const line = formatMetricsLine({
      seq: 12,
      at: new Date('2026-11-20T10:31:31').getTime(),
      model: 'mix',
      stream: true,
      status: 200,
      account: 'chatglm/acc2',
      ttfbMs: 801,
      chars: 1234,
      durationMs: 2600,
      requestId: 'chatcmpl-9f2c',
      turnId: '3a1b2c4d',
    });

    expect(line).toContain('#0012');
    expect(line).toContain('mix');
    expect(line).toContain('stream');
    expect(line).toContain('chatglm/acc2');
    expect(line).toContain('ttfb=801ms');
    expect(line).toContain('chars=1234');
    expect(line).toContain('total=2.6s');
    expect(line).toContain('turn=3a1b2c4d');
  });

  it('非流式 / 无首帧：不显示假 TTFB、不算假速率', () => {
    const line = formatMetricsLine({
      seq: 1,
      at: Date.now(),
      model: 'glm-4',
      stream: false,
      status: 200,
      account: '',
      ttfbMs: 0,
      chars: 100,
      durationMs: 500,
      requestId: 'r1',
      turnId: '',
    });

    expect(line).toContain('ttfb=-');
    expect(line).toContain('sync');
    expect(line).toContain('ch/s |');
    expect(line).not.toContain('turn=');
  });

  it('长模型名 / 账号名截断，避免撑爆一行', () => {
    const line = formatMetricsLine({
      seq: 1,
      at: Date.now(),
      model: 'm'.repeat(60),
      stream: true,
      status: 200,
      account: 'a'.repeat(80),
      ttfbMs: 100,
      chars: 10,
      durationMs: 200,
      requestId: 'r'.repeat(80),
      turnId: '',
    });

    expect(line).toContain('…');
    expect(line.length).toBeLessThan(300);
  });
});

describe('RequestMetrics', () => {
  it('记录平台/账号/字符数/首帧耗时', () => {
    const metrics = new RequestMetrics({ requestId: 'r1', model: 'mix', stream: true });
    metrics.setAccount('chatglm', 'acc2');
    metrics.markFirstChunk();
    metrics.addChars(100);
    metrics.addChars(24);
    metrics.markFirstChunk(); // 只记第一次

    const record = metrics.toRecord();
    expect(record.platform).toBe('chatglm');
    expect(record.account).toBe('acc2');
    expect(record.chars).toBe(124);
    expect(record.ttfb_ms).toBeGreaterThanOrEqual(0);
    expect(record.status).toBe(200);
  });

  it('⭐ 归档记录里没有任何正文/提示词字段', () => {
    const metrics = new RequestMetrics({ requestId: 'r1', model: 'mix', stream: false });
    metrics.addChars(10);
    const keys = Object.keys(metrics.toRecord());

    for (const forbidden of ['messages', 'prompt', 'content', 'response', 'api_key', 'cookie']) {
      expect(keys).not.toContain(forbidden);
    }
  });

  it('UA 截断到 200 字符（归档不能被 UA 撑爆）', () => {
    const metrics = new RequestMetrics({
      requestId: 'r1',
      model: 'mix',
      stream: false,
      userAgent: 'u'.repeat(500),
    });
    expect(metrics.toRecord().user_agent?.length).toBe(200);
  });

  it('finish 幂等：重复调用返回同一份记录、只写一次归档', () => {
    const metrics = new RequestMetrics({ requestId: 'r1', model: 'mix', stream: true });
    metrics.setOutcome('ok');

    const first = metrics.finish();
    const second = metrics.finish('error');

    // 第二次不再改写结局（耗时字段会随时间增长，只比语义字段）
    expect(second.outcome).toBe('ok');
    expect(second.outcome).toBe(first.outcome);
    expect(second.request_id).toBe(first.request_id);
    expect(second.chars).toBe(first.chars);
  });

  it('turnId 为空时不写进记录（不伪造）', () => {
    const metrics = new RequestMetrics({ requestId: 'r1', model: 'mix', stream: false });
    expect(metrics.toRecord().turn_id).toBeUndefined();
  });
});
