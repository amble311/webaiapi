import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RequestRecord } from '../../src/log/request-archive.js';
import { parseTimeArg, queryRequestRecords } from '../../src/log/request-query.js';

/**
 * 请求归档查询。
 *
 * ⚠️ 关键约束：**逐行流式读取**，内存占用与文件大小无关
 * （归档上限 100MB，读成整串再 split 会把进程顶到 OOM）。
 * 这里用「半截行 / 垃圾行」验证解析容错。
 */

let dir = '';
let path = '';

function record(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    ts: new Date().toISOString(),
    request_id: 'req-1',
    model: 'mix',
    platform: 'chatglm',
    account: 'acc1',
    stream: true,
    status: 200,
    outcome: 'ok',
    duration_ms: 2000,
    ttfb_ms: 800,
    chars: 100,
    ...overrides,
  };
}

function writeLines(lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wbai-req-'));
  path = join(dir, 'requests.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('queryRequestRecords：基本过滤', () => {
  it('归档不存在 → missing，不抛异常', async () => {
    const result = await queryRequestRecords({ path: join(dir, 'nope.jsonl') });
    expect(result.missing).toBe(true);
    expect(result.records).toHaveLength(0);
    expect(result.summary.total).toBe(0);
  });

  it('limit 只截断返回，汇总仍统计全部匹配', async () => {
    writeLines([
      JSON.stringify(record({ request_id: 'r1', ts: '2026-11-20T10:00:00.000Z' })),
      JSON.stringify(record({ request_id: 'r2', ts: '2026-11-20T10:01:00.000Z' })),
      JSON.stringify(record({ request_id: 'r3', ts: '2026-11-20T10:02:00.000Z' })),
    ]);

    const result = await queryRequestRecords({ path, limit: 2 });
    expect(result.scanned).toBe(3);
    expect(result.matched).toBe(3);
    expect(result.summary.total).toBe(3);
    // 返回的是**最近**两条
    expect(result.records.map((r) => r.request_id)).toEqual(['r2', 'r3']);
  });

  it('errors 只留非 ok', async () => {
    writeLines([
      JSON.stringify(record({ request_id: 'ok1' })),
      JSON.stringify(record({ request_id: 'bad1', outcome: 'error', status: 503, chars: 0 })),
    ]);

    const result = await queryRequestRecords({ path, errorsOnly: true });
    expect(result.records.map((r) => r.request_id)).toEqual(['bad1']);
    expect(result.summary.failed).toBe(1);
    expect(result.summary.ok).toBe(0);
  });

  it('按模型 / 账号 / 平台过滤', async () => {
    writeLines([
      JSON.stringify(record({ request_id: 'a', model: 'glm-4', account: 'acc1' })),
      JSON.stringify(record({ request_id: 'b', model: 'mix', account: 'acc2', platform: 'deepseek' })),
    ]);

    expect((await queryRequestRecords({ path, model: 'glm-4' })).matched).toBe(1);
    expect((await queryRequestRecords({ path, account: 'acc2' })).matched).toBe(1);
    expect((await queryRequestRecords({ path, platform: 'deepseek' })).matched).toBe(1);
    expect((await queryRequestRecords({ path, requestId: 'b' })).matched).toBe(1);
  });

  it('时间窗：hours 只看最近', async () => {
    const now = Date.now();
    writeLines([
      JSON.stringify(record({ request_id: 'old', ts: new Date(now - 3 * 3600_000).toISOString() })),
      JSON.stringify(record({ request_id: 'new', ts: new Date(now - 60_000).toISOString() })),
    ]);

    const result = await queryRequestRecords({ path, hours: 1 });
    expect(result.records.map((r) => r.request_id)).toEqual(['new']);
  });

  it('from / to 优先于 hours', async () => {
    const now = Date.now();
    writeLines([
      JSON.stringify(record({ request_id: 'old', ts: new Date(now - 3 * 3600_000).toISOString() })),
      JSON.stringify(record({ request_id: 'new', ts: new Date(now - 60_000).toISOString() })),
    ]);

    const result = await queryRequestRecords({
      path,
      hours: 1,
      from: now - 4 * 3600_000,
      to: now,
    });
    expect(result.matched).toBe(2);
  });
});

describe('queryRequestRecords：容错与汇总', () => {
  it('垃圾行 / 半截行被跳过，不影响其它记录', async () => {
    writeLines([
      JSON.stringify(record({ request_id: 'ok1' })),
      '{ not json',
      '',
      JSON.stringify(record({ request_id: 'ok2' })),
    ]);

    const result = await queryRequestRecords({ path });
    expect(result.records.map((r) => r.request_id)).toEqual(['ok1', 'ok2']);
    expect(result.matched).toBe(2);
  });

  it('汇总：平均耗时按全部匹配、首帧只按有观测的条数', async () => {
    writeLines([
      JSON.stringify(record({ duration_ms: 1000, ttfb_ms: 200, chars: 10 })),
      JSON.stringify(record({ duration_ms: 3000, ttfb_ms: 600, chars: 30 })),
      // 非流式：没有 ttfb
      JSON.stringify(record({ stream: false, duration_ms: 500, ttfb_ms: undefined, chars: 5 })),
    ]);

    const result = await queryRequestRecords({ path });
    expect(result.summary.total).toBe(3);
    expect(result.summary.avgDurationMs).toBeCloseTo(1500, 5);
    expect(result.summary.maxDurationMs).toBe(3000);
    // (200 + 600) / 2，不是 /3
    expect(result.summary.avgTtfbMs).toBeCloseTo(400, 5);
    expect(result.summary.totalChars).toBe(45);
    expect(result.summary.byAccount['chatglm/acc1']).toBe(3);
    expect(result.summary.byModel['mix']).toBe(3);
  });
});

describe('parseTimeArg', () => {
  it('epoch 秒 / 毫秒', () => {
    expect(parseTimeArg('1700000000')).toBe(1700000000 * 1000);
    expect(parseTimeArg('1700000000000')).toBe(1700000000000);
  });

  it('ISO / 日期 / 带空格的分钟', () => {
    expect(parseTimeArg('2026-11-20T10:00:00Z')).toBe(Date.parse('2026-11-20T10:00:00Z'));
    expect(parseTimeArg('2026-11-20')).toBe(Date.parse('2026-11-20'));
    // 空格分隔在部分环境解析不一致，内部会换成 T
    expect(parseTimeArg('2026-11-20 10:30')).toBeGreaterThan(0);
  });

  it('空 / 非法 → undefined', () => {
    expect(parseTimeArg(undefined)).toBeUndefined();
    expect(parseTimeArg('')).toBeUndefined();
    expect(parseTimeArg('not-a-time')).toBeUndefined();
  });
});
