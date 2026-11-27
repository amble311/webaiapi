/**
 * 失败分类 → 账号处置 —— 纯函数，可单测。
 *
 * ## 为什么要单独一层
 * 之前所有失败都走同一条路：包成 `PlatformUnavailableError` → 换平台。
 * 但它们的**处置完全不同**：
 *
 * - 平台限流：罚号（软冷却 + 退避），换号有意义；
 * - 内容审核 / 请求超长 / 参数错误：**不罚号、也不该换号**（换谁都是同一个结果，
 *   白烧一轮账号与配额，还会把「确定性失败」伪装成「账号不可用、稍后再试」，
 *   让客户端无限重试）；
 * - 页面结构变化（找不到输入框）：换号也没用，必须让用户看到真实原因；
 * - 网络抖动：换号有意义，但**别罚号**（不是账号的错）。
 *
 * 这张表就是「一行一个决策」，新增错误形态时只改这里 + 加一条测试。
 */

/** 失败类型。 */
export type FailureKind =
  | 'rate_limit'
  | 'quota_exhausted'
  | 'session_dead'
  | 'content_blocked'
  | 'request_invalid'
  | 'page_broken'
  | 'transient'
  | 'unknown';

/** 一种失败的处置方式。 */
export interface FailureVerdict {
  kind: FailureKind;
  /** 是否惩罚账号（进冷却 / 喂熔断计数）。 */
  penalize: boolean;
  /** 是否值得换账号 / 换平台重试。 */
  rotatable: boolean;
  /** 冷却类型：soft = 退避软冷却；hard = 等固定恢复时刻。 */
  cooldown: 'none' | 'soft' | 'hard';
  /** 给客户端看的一句话（不含内部实现细节）。 */
  userMessage: string;
}

const VERDICTS: Record<FailureKind, FailureVerdict> = {
  rate_limit: {
    kind: 'rate_limit',
    penalize: true,
    rotatable: true,
    cooldown: 'soft',
    userMessage: '平台触发限流，账号已进入冷却，请稍后重试',
  },
  quota_exhausted: {
    kind: 'quota_exhausted',
    penalize: true,
    rotatable: true,
    cooldown: 'hard',
    userMessage: '该账号额度已耗尽，已暂停使用，请更换账号或等待额度恢复',
  },
  session_dead: {
    kind: 'session_dead',
    penalize: true,
    rotatable: true,
    cooldown: 'hard',
    userMessage: '账号登录态已失效，请重新登录该账号',
  },
  content_blocked: {
    kind: 'content_blocked',
    penalize: false,
    rotatable: false,
    cooldown: 'none',
    userMessage: '内容被平台安全策略拦截（换账号无意义），请调整提问内容',
  },
  request_invalid: {
    kind: 'request_invalid',
    penalize: false,
    rotatable: false,
    cooldown: 'none',
    userMessage: '请求内容本身不被接受（例如上下文超长），请精简后重试',
  },
  page_broken: {
    kind: 'page_broken',
    penalize: false,
    rotatable: false,
    cooldown: 'none',
    userMessage: '网页结构异常（找不到输入框等），换账号也无法解决，请检查页面是否改版',
  },
  transient: {
    kind: 'transient',
    penalize: false,
    rotatable: true,
    cooldown: 'none',
    userMessage: '网络或浏览器短暂异常，正在尝试其他通道',
  },
  unknown: {
    kind: 'unknown',
    penalize: false,
    rotatable: true,
    cooldown: 'none',
    userMessage: '本次请求未能得到回复',
  },
};

/** 取某类失败的处置（返回副本，调用方不得修改内部常量）。 */
export function verdictFor(kind: FailureKind): FailureVerdict {
  return { ...VERDICTS[kind] };
}

/**
 * 关键词表。**顺序即优先级**：先判「换号无用」的确定性错误，
 * 再判「换号有用」的账号问题，最后才是兜底。
 */
const PATTERNS: ReadonlyArray<[FailureKind, ReadonlyArray<string>]> = [
  [
    'content_blocked',
    ['内容审核', '审核未通过', '违规内容', 'blocked by security', 'content policy', 'unapproved channel', '不安全内容'],
  ],
  [
    'request_invalid',
    ['prompt is too long', 'context length', 'maximum context', '上下文超长', '内容超长', '超过最大长度', 'too many tokens', 'invalid request', '参数错误'],
  ],
  [
    'page_broken',
    ['未找到输入框', '找不到输入框', '页面结构', '页面未就绪', '选择器', 'selector', 'textarea 不存在', '输入框不可用'],
  ],
  [
    'session_dead',
    ['未登录', '登录已过期', '登录态', '请重新登录', 'session expired', 'unauthorized', 'not logged in', 'offline user session'],
  ],
  [
    'quota_exhausted',
    ['额度已用尽', '额度不足', '积分不足', '余额不足', 'quota exceeded', 'insufficient credit', 'credit exhausted'],
  ],
  [
    'rate_limit',
    ['请求过于频繁', '操作太频繁', '人数过多', '并发', '限流', '请稍后再试', '请等待', '平台限制', 'rate limit', 'too many requests', 'usage limit', 'limit reached', 'try again later'],
  ],
  [
    'transient',
    ['timeout', 'timed out', '超时', 'econnreset', 'econnrefused', 'network', 'net::', 'socket hang up', 'target closed', 'browser has been closed', 'detached'],
  ],
];

/** 把任意抛出物压成可搜索的小写文本。 */
function toSearchText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name} ${value.message}`;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * 分类一次失败。
 *
 * @param input.error  捕获到的异常（`unknown`）
 * @param input.notice 平台在页面上给出的提示原文（例如「请求过于频繁」）
 * @param input.text   其它可搜索文本（错误响应体、诊断输出等）
 */
export function classifyFailure(input: {
  error?: unknown;
  notice?: string;
  text?: string;
}): FailureVerdict {
  const haystack = [toSearchText(input.error), input.notice ?? '', input.text ?? '']
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  if (haystack.trim() === '') return verdictFor('unknown');

  for (const [kind, needles] of PATTERNS) {
    for (const needle of needles) {
      if (haystack.includes(needle.toLowerCase())) return verdictFor(kind);
    }
  }

  return verdictFor('unknown');
}
