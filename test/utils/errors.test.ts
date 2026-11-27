import { describe, expect, it } from 'vitest';

import {
  AuthenticationError,
  ModelNotFoundError,
  openAiErrorOf,
  PlatformUnavailableError,
} from '../../src/utils/errors.js';

/**
 * 异常 → 客户端可见错误。
 *
 * 流式与非流式必须给出**同一份** message/code，否则同一个故障在两种请求模式下
 * 看起来像两回事（排查时最容易在这里绕圈）。
 */

describe('PlatformUnavailableError：处置信息', () => {
  it('默认可轮转', () => {
    const error = new PlatformUnavailableError('chatglm', '空回复');
    expect(error.rotatable).toBe(true);
    expect(error.statusCode).toBe(503);
    expect(error.message).toContain('空回复');
  });

  it('可以标记为不可轮转（确定性失败）', () => {
    const error = new PlatformUnavailableError('chatglm', '内容被拦截', {
      rotatable: false,
      failureKind: 'content_blocked',
    });
    expect(error.rotatable).toBe(false);
    expect(error.failureKind).toBe('content_blocked');
  });

  it('携带建议重试间隔', () => {
    const error = new PlatformUnavailableError('chatglm', '限流', {
      retryAfterSeconds: 120,
    });
    expect(error.retryAfterSeconds).toBe(120);
  });
});

describe('openAiErrorOf', () => {
  it('平台不可用 → 503 + server_error', () => {
    const info = openAiErrorOf(new PlatformUnavailableError('chatglm', 'x', { retryAfterSeconds: 60 }));
    expect(info.statusCode).toBe(503);
    expect(info.type).toBe('server_error');
    expect(info.code).toBe('platform_unavailable');
    expect(info.retryAfterSeconds).toBe(60);
  });

  it('模型不存在 → 404', () => {
    const info = openAiErrorOf(new ModelNotFoundError('glm-9'));
    expect(info.statusCode).toBe(404);
    expect(info.type).toBe('invalid_request_error');
    expect(info.code).toBe('model_not_found');
  });

  it('认证失败 → 401', () => {
    const info = openAiErrorOf(new AuthenticationError('缺少 API Key'));
    expect(info.statusCode).toBe(401);
    expect(info.type).toBe('invalid_request_error');
  });

  it('普通异常 → 500 internal_error（不泄漏堆栈）', () => {
    const info = openAiErrorOf(new Error('boom'));
    expect(info.statusCode).toBe(500);
    expect(info.code).toBe('internal_error');
    expect(info.message).toBe('boom');
    expect(info.message).not.toContain('at ');
  });

  it('非 Error 抛出物也能转成可读消息', () => {
    expect(openAiErrorOf('字符串异常').message).toBe('字符串异常');
  });
});
