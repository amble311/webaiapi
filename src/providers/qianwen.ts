/**
 * 通义千问（`www.qianwen.com`）浏览器 Provider。
 *
 * ## 实测契约（2026-12-03 真机抓包 + 端到端验证）
 *
 * | 环节 | 事实 |
 * |---|---|
 * | 登录 | 阿里 SSO：登录后 `.qianwen.com` 上出现 `tongyi_sso_ticket`；**档案持久化**后重开仍在登录态（已实测） |
 * | 发送 | 输入框是 `div[contenteditable="true"][role="textbox"]`（**不是** textarea）；点一下 → 逐字打 → `Enter` |
 * | 请求 | `POST https://chat2.qianwen.com/api/v2/chat`（注意是 `chat2`，不是 `chat2-api`），走 **fetch + SSE** |
 * | 回复 | `data:{json}` 帧，正文在 `data.messages[].content`，**累计快照**（解析见 `qianwen-sse.ts`） |
 * | 风控 | 首次发消息会弹**滑块**；`navigator.webdriver === true` 时拖对也判失败（`error:Bv4HX3`）。注入 `STEALTH_JS` 后可正常通过/不再频繁出现 |
 *
 * ## 为什么走浏览器
 * 请求要带 `x-xsrf-token` / `x-deviceid` / `x-platform` 与 WAF 指纹（`acw_tc`、`tfstk`、
 * `isg`、`_qk_bx_*`），并且有滑块与可能的 PoW —— 纯 HTTP 复刻等于同时逆向多套风控。
 *
 * ## 范围（MVP）
 * 已实现：单轮问答（快照转增量）、登录态探测、滑块导致失败时的**可操作报错**、
 * 主/辅通道共用一套逻辑。
 * 未实现：会话复用（每轮都发完整提示词）、平台侧模型选择（默认「Qwen-快速」）、
 * 深度思考/联网开关的显式控制。
 */
import { type Locator, type Page } from 'playwright';

import { logger } from '../log/logger.js';
import { settings } from '../config.js';
import {
  getBrowser,
  getChannelPage,
  markAccountFailureSoft,
  navigateTo,
  peekPage,
} from '../browser/manager.js';
import { humanClick, humanPause, humanType } from '../browser/human.js';
import { pageBelongsToPlatform } from '../browser/platforms.js';
import { RESET_SSE_JS, SSE_GET_JS } from '../browser/sse-capture.js';
import { evaluateFn } from '../browser/js-eval.js';
import { Mutex } from '../utils/mutex.js';
import { BaseProvider, type ChatRequest, type ChatResponse } from './base.js';
import { extractQianwenSse } from './qianwen-sse.js';
import { safeIncremental } from './chatglm-sse.js';

/** 平台名（= 凭证目录名 = 模型名）。 */
const PLATFORM = 'qianwen';

/** 聊天页。 */
const CHAT_URL = 'https://www.qianwen.com/';

/** 输入框（实测是 contenteditable，不是 textarea）。 */
const INPUT_SELECTOR = '[contenteditable="true"]';

/**
 * SSE 抽取的白名单：只记对话流。
 *
 * ⚠️ 不过滤时 `window.__glmSSE` 会把 `/api/v1/model/list` 等普通 JSON 一起拼进来，
 * 正文解析就会拿到模型清单（2026-12-03 实测）。
 */
const SSE_URL_FILTER = 'qianwen.com/api/v2/chat';

/** 页面沉默多久算本轮结束（毫秒）。 */
const IDLE_TIMEOUT_MS = 90_000;

/** 轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 500;

/** 两次发送之间的最小间隔（秒）。 */
const SEND_COOLDOWN_SECONDS = 8;

/** 提示词上限（字符）。 */
const MAX_INPUT_LEN = 64000;

/** 发出去之后等「第一帧」的上限（毫秒）：超过这个还没流，基本就是被拦了。 */
const FIRST_FRAME_TIMEOUT_MS = 25_000;

/** 平台忙碌/限流文案。 */
const BUSY_MARKERS = ['请求过于频繁', '当前人数过多', '服务器繁忙', '请稍后再试'];

/**
 * 阿里风控（x5sec）的返回标记。
 *
 * 实测（2026-12-03）：连续发几次后会直接返回
 * `{"ret":["FAIL_SYS_USER_VALIDATE","RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试"],
 *   "data":{"url":"https://chat2.qianwen.com/…/_____tmd_____/punish?x5secdata=…"}}`
 * —— 这不是「页面结构变了」，是**要求人工过滑块**。必须单独识别并给出可操作提示。
 */
const PUNISH_MARKERS = ['FAIL_SYS_USER_VALIDATE', 'RGV587', '_____tmd_____'];

/**
 * 提示词守卫（纯函数，可单测）：超长保留**末尾**。
 *
 * 与 chatglm/deepseek 同口径：最近的对话与工具结果才是模型要处理的。
 */
export function guardQianwenPrompt(message: string): string {
  if (message.length <= MAX_INPUT_LEN) return message;
  logger.warn(
    `[qianwen] 提示词 ${message.length} 字符超过上限 ${MAX_INPUT_LEN}，已截断（保留末尾）`,
  );
  return message.slice(-MAX_INPUT_LEN);
}

/** 页面侧：读「是不是游客 / 有没有滑块」。 */
const PROBE_JS = `() => {
  try {
    const text = (document.body && document.body.innerText) || '';
    const composer = [...document.querySelectorAll('[contenteditable="true"]')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 10;
    });
    return {
      composer,
      guest: /登录可同步历史对话|登录后可同步/.test(text),
      slider: /拖动下方滑块|请完成验证|安全验证/.test(text),
      busy: ${JSON.stringify(BUSY_MARKERS)}.find((m) => text.includes(m)) || '',
      text: text.replace(/\\s+/g, ' ').slice(0, 200),
    };
  } catch (e) {
    return { composer: false, guest: false, slider: false, busy: '', text: '' };
  }
}`;

export class QianwenBrowserProvider extends BaseProvider {
  private readonly accountId: string;

  private readonly channelKey: string | undefined;

  private page: Page | null = null;

  private readonly lock = new Mutex();

  private lastSendTime = 0;

  private loggedIn = false;

  private lastLoginCheck = 0;

  private static readonly LOGIN_CACHE_TTL = 120;

  constructor(options: { accountId: string; channelKey?: string }) {
    super('qianwen-browser');
    this.accountId = options.accountId;
    this.channelKey = options.channelKey;
    this.models = ['qianwen'];
  }

  override getAccountId(): string {
    return this.accountId;
  }

  override getChannelKey(): string | undefined {
    return this.channelKey;
  }

  /** 预热：把页面开到聊天页并确认登录态（不发消息）。 */
  override async warmup(): Promise<void> {
    await this.ensurePage();
  }

  async checkLoginStatus(): Promise<boolean> {
    const now = Date.now();
    if (
      this.loggedIn &&
      this.page &&
      (now - this.lastLoginCheck) / 1000 < QianwenBrowserProvider.LOGIN_CACHE_TTL
    ) {
      return true;
    }
    this.lastLoginCheck = now;
    try {
      const page = await this.ensurePage();
      const state = await evaluateFn<{ composer: boolean; guest: boolean }>(page, PROBE_JS);
      /* 判据：有输入框、且没有「登录可同步历史对话」横幅。
       * ⚠️ 不能只看有没有 `tongyi_sso_ticket` cookie —— 游客也会被发一堆 cookie。 */
      this.loggedIn = Boolean(state?.composer) && !state?.guest;
      if (!this.loggedIn) {
        logger.warn(
          `[qianwen] ${this.accountId} 尚未登录（或登录态已失效）→ webaiapi login qianwen`,
        );
      }
      return this.loggedIn;
    } catch (error) {
      logger.debug(`[qianwen] 登录态检查失败: ${String(error)}`);
      this.loggedIn = false;
      return false;
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    let content = '';
    for await (const chunk of this.chatStream(request)) {
      if (chunk.error) return { error: chunk.error };
      if (chunk.content) content += chunk.content;
    }
    return { content, model: this.models[0] };
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<ChatResponse> {
    const release = await this.lock.acquire();
    try {
      const page = await this.ensurePage();

      const sinceLast = (Date.now() - this.lastSendTime) / 1000;
      if (this.lastSendTime > 0 && sinceLast < SEND_COOLDOWN_SECONDS) {
        const waitMs = (SEND_COOLDOWN_SECONDS - sinceLast) * 1000;
        logger.debug(`[qianwen] 距上次发送 ${sinceLast.toFixed(1)}s，等待 ${waitMs.toFixed(0)}ms`);
        await sleep(waitMs);
      }

      const text = guardQianwenPrompt(request.message);
      await this.prepareCapture(page);
      try {
        await this.sendMessage(page, text);
      } catch (error) {
        /* 「发出去了但一直没有流」= SPA 状态或复用输入框导致的一次性失灵，
         * 重载页面重试一次就能好（实测第一次失败、重试成功）。滑块/风控/失效的
         * 错误不会被这里吞掉 —— 它们有自己的文案，不含「没有任何流」。 */
        if (!String(error).includes('内没有任何流')) throw error;
        logger.warn(`[qianwen] 首次发送没有流 → 重载页面后重试一次: ${String(error).slice(0, 100)}`);
        await navigateTo(CHAT_URL);
        await sleep(2500);
        await this.prepareCapture(page);
        await this.sendMessage(page, text);
      }
      this.lastSendTime = Date.now();

      yield* this.streamAnswer(page, request);
    } finally {
      release();
    }
  }

  async createConversation(): Promise<string> {
    await this.ensurePage();
    await navigateTo(CHAT_URL);
    await sleep(1200);
    return `qianwen-${Date.now()}`;
  }

  async deleteConversation(conversationId: string): Promise<void> {
    logger.debug(`[qianwen] deleteConversation 暂未实现，忽略 ${conversationId}`);
  }

  /* ================================================================== */
  /* 内部                                                                */
  /* ================================================================== */

  /** 拿页面：主通道 = 共享页面；辅助通道 = 独立 context 页面。 */
  private async ensurePage(): Promise<Page> {
    const foreign =
      this.page !== null && !this.page.isClosed() && !pageBelongsToPlatform(PLATFORM, this.page.url());
    if (foreign) {
      logger.warn(
        `[qianwen] 共享页面当前在 ${this.page?.url() ?? '(未知)'}（不属于 qianwen）→ 重新导航回本平台`,
      );
    }
    if (this.page && !this.page.isClosed() && !foreign) return this.page;

    if (!this.page || this.page.isClosed()) {
      if (this.channelKey) {
        const channelPage = await getChannelPage(this.channelKey, PLATFORM, this.accountId);
        if (!channelPage) throw new Error('qianwen 辅助通道页面不可用');
        this.page = channelPage;
      } else {
        await getBrowser();
        this.page = peekPage();
        if (!this.page) throw new Error('浏览器页面不可用');
      }
    }

    if (!pageBelongsToPlatform(PLATFORM, this.page.url())) {
      await navigateTo(CHAT_URL);
      await sleep(2500);
    }
    return this.page;
  }

  /** 重置捕获 + 限定只抓对话流。 */
  private async prepareCapture(page: Page): Promise<void> {
    await evaluateFn<unknown>(
      page,
      `() => {
  try { window.__glmSSEUrlFilter = ${JSON.stringify(SSE_URL_FILTER)}; } catch (e) {}
}`,
    ).catch(() => undefined);
    await evaluateFn<unknown>(page, RESET_SSE_JS).catch(() => undefined);
  }

  /**
   * 取**可见且有尺寸**的输入框。
   *
   * ⚠️ 必须挑可见的：进入对话后页面上会同时存在多个 `contenteditable`
   * （隐藏的占位、历史消息的编辑框…），`.first()` 拿到隐藏节点时
   * `type()` 不报错但字进不去 → 后面的「等首帧」白等到超时（2026-12-03 实测）。
   * 取**最后一个**可见的：聊天输入框在 DOM 里位于消息列表之后。
   */
  private async pickEditor(page: Page): Promise<Locator | null> {
    const index = await page
      .evaluate((sel) => {
        const els = Array.from(document.querySelectorAll(sel));
        let last = -1;
        els.forEach((el, i) => {
          const r = el.getBoundingClientRect();
          if (r.width > 40 && r.height > 10) last = i;
        });
        return last;
      }, INPUT_SELECTOR)
      .catch(() => -1);
    if (index < 0) return null;
    return page.locator(INPUT_SELECTOR).nth(index);
  }

  /** 点输入框 → 逐字打 → 回车；并确认流真的开始了。 */
  private async sendMessage(page: Page, text: string): Promise<void> {
    const editor = await this.pickEditor(page);
    try {
      if (!editor) throw new Error('no-editor');
      await editor.waitFor({ state: 'visible', timeout: 15_000 });
    } catch {
      const state = await evaluateFn<{ guest: boolean; slider: boolean }>(page, PROBE_JS).catch(
        () => null,
      );
      if (state?.slider) throw this.sliderError();
      if (state?.guest) {
        throw new Error(
          'qianwen 网页登录态已失效（页面显示「登录可同步历史对话」）→ 请重跑 `webaiapi login qianwen`',
        );
      }
      throw new Error('qianwen 页面没有找到输入框（页面结构可能变了或未加载完）');
    }

    await humanClick(page, editor);
    await humanType(editor, text);
    await humanPause(200, 600);
    await page.keyboard.press('Enter');

    /* 等第一帧：出现内容说明发出去了。
     * 被滑块拦住时页面会弹窗，这里必须识别出来并给出**可操作**的提示。 */
    const started = Date.now();
    while (Date.now() - started < FIRST_FRAME_TIMEOUT_MS) {
      await sleep(700);
      const raw = await this.readCapture(page);
      if (raw.length > 0) {
        /* 首帧只在 debug 级别打印：完整流太大，但**开头 160 字符**足以判断
         * 「抓到的到底是不是对话流」（实测最常见的失败是抓到了风控返回或别的接口）。 */
        logger.debug(`[qianwen] 首帧 ${raw.length} 字符: ${raw.slice(0, 160)}`);
        if (this.isPunish(raw)) throw this.punishError();
        return;
      }

      const state = await evaluateFn<{ slider: boolean; guest: boolean; busy: string }>(
        page,
        PROBE_JS,
      ).catch(() => null);
      if (state?.slider) throw this.sliderError();
      if (state?.guest) {
        throw new Error('qianwen 网页登录态已失效 → 请重跑 `webaiapi login qianwen`');
      }
      if (state?.busy) {
        const hit = state.busy;
        const cooldown = markAccountFailureSoft(PLATFORM, this.accountId, {
          baseSeconds: settings.accountCooldownSeconds,
          maxSeconds: settings.accountCooldownMaxSeconds,
          reason: `rate limit: ${hit}`,
        });
        logger.warn(
          `[qianwen] 命中限流「${hit}」，账号 ${this.accountId} 冷却至 ` +
            `${new Date(cooldown.until).toISOString()}`,
        );
        throw new Error(`qianwen 限流：${hit}`);
      }
    }

    throw new Error(
      `qianwen 发出后 ${Math.round(FIRST_FRAME_TIMEOUT_MS / 1000)}s 内没有任何流` +
        '（可能是风控拦截或页面结构变化）',
    );
  }

  /** 滑块错误：不罚号（不是账号的问题），提示**人工**过一次。 */
  private sliderError(): Error {
    return new Error(
      'qianwen 触发了滑块验证（人工过一次即可）：' +
        '`webaiapi stop` → `BROWSER_HIDDEN_WINDOW=false webaiapi start` → 再发一次请求，' +
        '在弹出的窗口里把滑块拖到最右；通过后 cookie 存在共享档案里，之后一段时间不再弹。' +
        '（或者 `webaiapi login qianwen` 打开窗口直接拖）',
    );
  }

  /** 阿里风控（x5sec）错误：与滑块同一类，都需要人工处理，**不罚号**。 */
  private punishError(): Error {
    return new Error(
      'qianwen 被阿里风控拦截（FAIL_SYS_USER_VALIDATE，需要人工过滑块）：' +
        '`webaiapi stop` → `BROWSER_HIDDEN_WINDOW=false webaiapi start` → 再发一次请求，' +
        '在桌面弹出的窗口里把滑块拖到最右；通过后同档案内一段时间不再触发。',
    );
  }

  /** 捕获到的原始流是不是风控返回。 */
  private isPunish(raw: string): boolean {
    return PUNISH_MARKERS.some((marker) => raw.includes(marker));
  }

  private async readCapture(page: Page): Promise<string> {
    const data = await evaluateFn<{ text?: string } | null>(page, SSE_GET_JS).catch(() => null);
    return data ? String(data.text ?? '') : '';
  }

  /** 轮询捕获流 → 快照转增量 yield；结束条件：complete / 空闲超时 / 预算耗尽。 */
  private async *streamAnswer(page: Page, request: ChatRequest): AsyncGenerator<ChatResponse> {
    const started = Date.now();
    const deadline = request.deadlineTs ?? Number.POSITIVE_INFINITY;
    let emitted = '';
    let lastGrowth = Date.now();
    let polls = 0;

    for (;;) {
      polls += 1;
      const raw = await this.readCapture(page);
      if (polls % 10 === 1) {
        logger.debug(
          `[qianwen] 轮询#${polls} raw=${raw.length} 字符 emitted=${emitted.length}`,
        );
      }
      if (raw) {
        if (this.isPunish(raw)) throw this.punishError();
        const parsed = extractQianwenSse(raw);
        if (polls % 10 === 1) {
          logger.debug(
            `[qianwen] 解析后 answer=${parsed.answer.length} 字符 finished=${parsed.finished}`,
          );
        }
        if (parsed.error) throw new Error(`qianwen 平台报错：${parsed.error}`);

        /* 正文是快照：用 `safeIncremental` 算增量（它同时处理「整段改写只差几个字」）。 */
        const delta = safeIncremental(emitted, parsed.answer);
        if (delta) {
          emitted = parsed.answer;
          lastGrowth = Date.now();
          const sse = { text: parsed.answer, think: parsed.think, toolCalls: [] as unknown[] };
          yield { content: delta, model: this.models[0], metadata: { sse } };
        } else if (parsed.answer.length > emitted.length) {
          // 没有可用增量但有新内容（理论上不会发生）→ 保守整段下发
          emitted = parsed.answer;
          lastGrowth = Date.now();
          yield { content: parsed.answer, model: this.models[0] };
        }

        if (parsed.finished) {
          logger.info(
            `[qianwen] 本轮结束（complete），正文 ${emitted.length} 字符，` +
              `思考 ${parsed.think.length} 字符，会话 ${parsed.sessionId || '(未知)'}，` +
              `耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
          );
          return;
        }
      }

      const now = Date.now();
      if (now > deadline) {
        logger.warn('[qianwen] 预算耗尽，提前收尾（已收到的内容照常下发）');
        return;
      }
      if (now - lastGrowth > IDLE_TIMEOUT_MS) {
        if (!emitted) {
          const state = await evaluateFn<{ slider: boolean; guest: boolean }>(page, PROBE_JS).catch(
            () => null,
          );
          if (state?.slider) throw this.sliderError();
          if (state?.guest) {
            throw new Error('qianwen 网页登录态已失效 → 请重跑 `webaiapi login qianwen`');
          }
          throw new Error('qianwen 本轮没有任何输出（可能是限流或页面结构变化）');
        }
        logger.warn(`[qianwen] 页面沉默 ${IDLE_TIMEOUT_MS / 1000}s，收尾`);
        return;
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

/** 便于文档与单测：导出内部常量（不含函数）。 */
export const __qianwenInternals = {
  CHAT_URL,
  INPUT_SELECTOR,
  SSE_URL_FILTER,
  MAX_INPUT_LEN,
  IDLE_TIMEOUT_MS,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
