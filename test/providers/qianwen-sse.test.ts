/**
 * 通义千问 SSE 解析（样本取自 2026-12-03 真机抓包）。
 *
 * 关键差异：正文是**累计快照**（每帧重发全文），不是增量。
 */
import { describe, expect, it } from 'vitest';

import { extractQianwenSse } from '../../src/providers/qianwen-sse.js';

/** 造一帧（只保留真实抓包里出现的字段）。 */
function frame(options: {
  content?: string;
  status?: string;
  mime?: string;
  sessionId?: string;
  errorCode?: number;
  errorMsg?: string;
}): string {
  const body = {
    error_msg: options.errorMsg ?? '',
    error_code: options.errorCode ?? 0,
    data: {
      messages: [
        {
          role: '',
          mime_type: options.mime ?? 'multi_load/iframe',
          meta_data: {},
          content: options.content ?? '',
          status: options.status ?? 'processing',
        },
      ],
    },
    communication: {
      run_id: '',
      disconnection_signal: 0,
      sessionid: options.sessionId ?? 'a0f680890dfc41a0925b50756b2f9576',
      resid: 1,
      reqid: '4fb60ed9f3b445b18abd5f76b8b4b432',
    },
  };
  return `data:${JSON.stringify(body)}\n\n`;
}

describe('extractQianwenSse', () => {
  it('⭐ 正文是累计快照：取最后一个，不拼接', () => {
    const raw =
      frame({ content: '我是' }) +
      frame({ content: '我是千问，由阿里巴巴开发的AI助手' }) +
      frame({ content: '我是千问，由阿里巴巴开发的AI助手，既能回答你的问题', status: 'complete' });

    const r = extractQianwenSse(raw);
    expect(r.answer).toBe('我是千问，由阿里巴巴开发的AI助手，既能回答你的问题');
    expect(r.finished).toBe(true);
    expect(r.sessionId).toBe('a0f680890dfc41a0925b50756b2f9576');
  });

  it('空 content 的帧不能把已有正文清空', () => {
    const raw = frame({ content: '收到' }) + frame({ content: '', status: 'processing' });
    expect(extractQianwenSse(raw).answer).toBe('收到');
  });

  it('状态条 bar/workflow 与 survey/card 都不当正文', () => {
    const raw =
      frame({ mime: 'bar/workflow', content: '' }) +
      frame({ content: '真正的内容' }) +
      frame({ mime: 'survey/card', content: '', status: 'complete' });
    expect(extractQianwenSse(raw).answer).toBe('真正的内容');
  });

  it('正文 status=complete 才算结束', () => {
    const processing = extractQianwenSse(frame({ content: '一半' }));
    expect(processing.finished).toBe(false);
    const done = extractQianwenSse(frame({ content: '一半', status: 'complete' }));
    expect(done.finished).toBe(true);
  });

  it('半截帧（分片边界）直接跳过，不影响已有内容', () => {
    const raw = frame({ content: '完整内容' }) + 'data:{"error_msg":"","data":{"messages":[{"cont';
    const r = extractQianwenSse(raw);
    expect(r.answer).toBe('完整内容');
    expect(r.error).toBe('');
  });

  it('首帧没有 data: 前缀也能解析（抓包里就是这样）', () => {
    const raw = JSON.stringify({
      error_msg: '',
      error_code: 0,
      data: { messages: [{ mime_type: 'multi_load/iframe', content: '无前缀帧', status: 'complete' }] },
      communication: { sessionid: 'sid-1' },
    });
    const r = extractQianwenSse(raw);
    expect(r.answer).toBe('无前缀帧');
    expect(r.finished).toBe(true);
    expect(r.sessionId).toBe('sid-1');
  });

  it('平台报错带出来（error_code != 0）', () => {
    const r = extractQianwenSse(frame({ errorCode: 40001, errorMsg: '触发安全验证' }));
    expect(r.error).toBe('触发安全验证');
  });

  it('空串/垃圾输入不抛异常', () => {
    expect(extractQianwenSse('').answer).toBe('');
    expect(extractQianwenSse('data:not-json\n\n').answer).toBe('');
  });
});
