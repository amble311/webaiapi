/**
 * Fastify 应用组装 —— `legacy-python/src/main.py` 的移植。
 *
 * ## ⚠️ 一处**有意修复**的偏差（必须知道）
 * Python 的 `verify_api_key` 是个 FastAPI **依赖**，但**从来没有被任何路由
 * `Depends()` 引用**（`grep -rn "Depends(" src` 只有它自己的签名）。
 * 也就是说：Python 版里 API Key 认证**从来没生效过** —— `main.py` 往管理器里塞了密钥、
 * 设了 `required`，但没有任何地方去查。
 *
 * TS 版把它**接上了**（`onRequest` 钩子），但保持完全相同的放行语义：
 * - `API_KEYS` 为空 → 强制为「不校验」（与 Python 的日志「API Key 认证已禁用」一致）；
 * - `API_KEY_REQUIRED=false`（默认）→ 不带密钥也放行，**现有用户零感知**；
 * - 只有显式 `API_KEY_REQUIRED=true` 时才真正拦 401。
 *
 * ## 其他差异
 * - CORS 用**手写钩子**而不是 `@fastify/cors`：少一个运行时依赖，
 *   且能正确实现「`allow_credentials` + 通配来源」这个 FastAPI 写法其实不合法、
 *   浏览器会拒绝的组合（这里回显请求方 Origin）。
 */
import { execFileSync } from 'node:child_process';

import Fastify, { type FastifyInstance } from 'fastify';

import { getApiKeys, settings } from '../config.js';
import { getHistoryDb } from '../controllers/history-db.js';
import { getModelRouter } from '../controllers/router.js';
import { resetApiLog } from '../log/api-logger.js';
import { cleanupRequestArchive } from '../log/request-archive.js';
import { removePidFileIfOwned, writePidFile } from './pidfile.js';
import { startSessionRefreshLoop, stopSessionRefreshLoop } from './session-refresh.js';
import { logger } from '../log/logger.js';
import { ensureFirefox } from '../browser/ensure-firefox.js';
import { loadAccountState, startAccountStateFlush } from '../browser/account-state.js';
import { listAccounts } from '../browser/credentials.js';
import { PLATFORM_IDS } from '../browser/platforms.js';
import {
  disposeAllAccountBrowsers,
  disposeAllChannels,
  disposeSharedBrowser,
  reapIdleAccountBrowsers,
  flushChannelStates,
  isAccountAvailable,
} from '../browser/manager.js';
import { registerChatRoutes } from '../routes/chat.js';
import { registerMetaRoutes, runStartupTasks, startPeriodicHistoryCleanup } from '../routes/meta.js';
import { waitForBackgroundTasks } from '../routes/compress.js';
import { errorMessage } from '../utils/errors.js';
import { getApiKeyManager, makeApiKeyHook, verifyApiKey } from './middleware/api-key.js';
import { makeRateLimitHook } from './middleware/rate-limit.js';
import { makeTimeoutHook } from './middleware/timeout.js';

/** 关服时挂起的清理句柄。 */
let periodicCleanup: { stop: () => void } | null = null;

/** 账号状态（冷却/熔断）的周期落盘句柄。 */
let accountStateFlush: { stop: () => void; flush: () => void } | null = null;

/** 请求归档的周期清理定时器。 */
let archiveCleanupTimer: NodeJS.Timeout | null = null;

/** 槽位状态（cookie + localStorage）周期落盘的定时器。 */
let slotStateFlushTimer: NodeJS.Timeout | null = null;

/** 账号浏览器（每账号一个 Firefox 进程）的空闲回收定时器。 */
let accountBrowserReaper: NodeJS.Timeout | null = null;

/** 「保活」定时器：周期性把各账号页面碰一次，避免闲置过期。 */
let keepWarmTimer: NodeJS.Timeout | null = null;

/**
 * 初始化 API Key 管理器。
 *
 * 与 Python `main()` 的语义一致：**没有配置任何密钥时视为禁用认证**
 * （即使 `API_KEY_REQUIRED=true` 也不拦 —— 否则等于把自己锁在门外）。
 */
export function initApiKeys(): void {
  const manager = getApiKeyManager();
  const keys = getApiKeys();

  if (keys.size === 0) {
    manager.required = false;
    logger.info('API Key 认证已禁用（未配置密钥）');
    return;
  }

  for (const key of keys) manager.addKey(key);
  manager.required = settings.apiKeyRequired;
  logger.info(
    `API Key 认证已配置: ${keys.size} 个密钥` +
      `（${settings.apiKeyRequired ? '强制校验' : '仅记录，不拦截'}）`,
  );
}

/**
 * 创建 Fastify 应用（不监听端口）。
 *
 * 中间件顺序与原实现一致：CORS → 超时 → 限流 → 认证 → 路由。
 */
export async function createApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // ⚠️ 不用 Fastify 内建 logger：项目统一走 pino 单例（`src/log/logger.ts`），
    //    避免同一条日志被两套格式化器各打一遍。
    logger: false,
    trustProxy: true, // 让 `request.ip` 取到反向代理后的真实 IP（限流按 IP 时很关键）
    bodyLimit: 64 * 1024 * 1024, // 上下文可能很大（几十万字符的历史）
  });

  initApiKeys();

  const prefix = settings.apiPrefix || '';

  /* ===== CORS（手写，见文件头说明）===== */
  app.addHook('onRequest', async (request, reply) => {
    /* 身份标识：同端口上可能残留其它服务，客户端/探活据此确认「是本网关」。
     * `/healthz` 的 `service` 字段是弱校验；这个头对所有响应都生效。 */
    reply.header('x-service', settings.appName);

    const origin = request.headers['origin'];
    if (typeof origin === 'string' && origin) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-credentials', 'true');
      reply.header('vary', 'Origin');
    } else {
      reply.header('access-control-allow-origin', '*');
    }
    reply.header('access-control-allow-methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    reply.header(
      'access-control-allow-headers',
      (request.headers['access-control-request-headers'] as string) || '*',
    );
    // 预检直接结束，不进业务逻辑
    if (request.method === 'OPTIONS') {
      void reply.code(204).send();
    }
  });

  /* ===== 超时（必须在业务路由之前，才能把 deadline 传给下游）===== */
  const skipPaths = new Set([
    `${prefix}/health`,
    `${prefix}/status`,
    '/health',
    '/healthz',
    '/status',
    '/',
  ]);
  app.addHook(
    'onRequest',
    makeTimeoutHook({ timeoutSeconds: settings.requestTimeout, skipPaths }),
  );

  /* ===== 限流 ===== */
  app.addHook(
    'onRequest',
    makeRateLimitHook({
      requestsPerMinute: settings.rateLimitPerMinute,
      enabled: settings.rateLimitEnabled,
      skipPaths,
    }),
  );

  /* ===== API Key 认证 =====
   * 只在「配了密钥**且**要求强制」时才真的校验（见文件头说明）。 */
  const apiKeyManager = getApiKeyManager();
  if (apiKeyManager.required) {
    app.addHook('onRequest', makeApiKeyHook(skipPaths));
  } else {
    // 未强制时也解析一次密钥：便于限流按 key 分组（但不拦截）
    app.addHook('onRequest', async (request) => {
      verifyApiKey(request);
    });
  }

  /* ===== 路由 ===== */
  await app.register(
    async (instance: FastifyInstance) => {
      registerMetaRoutes(instance);
      registerChatRoutes(instance);
    },
    prefix ? { prefix } : {},
  );

  // 根路径（便于确认服务活着）
  app.get('/', async () => ({
    name: settings.appName,
    version: settings.appVersion,
    docs: `${prefix}/models`,
  }));

  /**
   * **廉价**健康检查：只读内存/凭证目录，**不触发任何浏览器页面操作**。
   *
   * 为什么另开一个而不是复用 `${prefix}/health`：后者会逐个平台调
   * `checkLoginStatus()`（ChatGLM 是整页 DOM 探测）。负载均衡/容器探活
   * 每 30 秒打一次，等于持续触发整页导航 —— 会把正在进行的对话拖慢。
   *
   * 语义：有账号且至少一个可用 → 200；否则 503（没有账号也是"不健康"，
   * 因为请求必然失败）。响应带 `service` 字段做身份弱校验。
   */
  app.get('/healthz', async (_request, reply) => {
    let total = 0;
    let available = 0;

    for (const platform of PLATFORM_IDS) {
      let accounts: string[] = [];
      try {
        accounts = listAccounts(platform);
      } catch {
        accounts = []; // 凭证目录不存在 / 无权限：按没有账号处理
      }
      total += accounts.length;
      for (const accountId of accounts) {
        if (isAccountAvailable(platform, accountId)) available += 1;
      }
    }

    const healthy = total > 0 && available > 0;
    void reply.code(healthy ? 200 : 503);
    return {
      healthy: available,
      total,
      cooling: Math.max(0, total - available),
      service: settings.appName,
      version: settings.appVersion,
    };
  });

  /* ===== 404 ===== */
  app.setNotFoundHandler((request, reply) => {
    void reply.code(404).send({
      error: {
        message: `Not Found: ${request.method} ${request.url}`,
        type: 'invalid_request_error',
        code: 'not_found',
      },
    });
  });

  /* ===== 全局异常处理 ===== */
  app.setErrorHandler((error: unknown, _request, reply) => {
    // Fastify 的 body 解析错误（JSON 语法错等）自带 4xx 状态码
    const err = error as { statusCode?: number; message?: string; code?: string };
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;
    const message = err.message ?? '内部服务器错误';
    if (statusCode >= 500) {
      logger.error(`未处理的异常: ${message}`);
    }
    const payload =
      statusCode >= 500
        ? { message: '内部服务器错误', type: 'server_error', code: 'internal_error' }
        : { message, type: 'invalid_request_error', code: err.code ?? null };
    void reply.code(statusCode >= 500 ? 500 : statusCode).send({ error: payload });
  });

  return app;
}

/**
 * 启动服务（含启动任务与优雅关闭）。
 *
 * 返回的 Promise 在服务关闭后 resolve（与 `uvicorn.run` 的阻塞语义一致）。
 */
/* ==================================================================== */
/* 端口占用诊断                                                        */
/* ==================================================================== */

/** 判断错误是不是「端口被占用」。 */
function isAddrInUse(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.['code'];
  if (typeof code === 'string' && code === 'EADDRINUSE') return true;
  return String(error).includes('EADDRINUSE');
}

/**
 * 尽力找出占用指定端口的进程 PID（找不到返回 `null`）。
 *
 * ⚠️ 这里的输出**只用于给用户一句提示**，所以任何失败都必须静默放弃 ——
 * 绝不能因为「`ss`/`lsof` 不存在、输出格式变了、没权限看别人的进程」
 * 而把启动流程搞挂。同用户的进程才能看到 pid，而我们提示的恰恰是
 * 「另一个同用户实例」这种最常见的情况，所以够用。
 */
function pidListeningOn(port: number): number | null {
  const tryRead = (cmd: string, args: string[], pattern: RegExp): number | null => {
    try {
      const out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000 });
      const match = pattern.exec(out);
      return match ? Number(match[1]) : null;
    } catch {
      return null;
    }
  };

  // `ss -ltnp`：LISTEN 0 511 0.0.0.0:8631 ... users:(("MainThread",pid=78002,fd=24))
  const bySs = tryRead('ss', ['-ltnp'], new RegExp(`:${port}\\b.*pid=(\\d+)`));
  if (bySs !== null) return bySs;

  // `lsof -ti :PORT`：每行一个 pid
  return tryRead('lsof', ['-ti', `:${port}`], /^(\d+)$/m);
}

/**
 * 启动服务并阻塞直到进程收到退出信号。
 *
 * @returns 进程退出码：`0` 正常 / `1` 启动失败（如端口被占用）。
 *   ⚠️ 返回退出码而不是在函数里设 `process.exitCode` —— CLI 侧的
 *   `process.exitCode = await runCli()` 会覆盖它（实测踩过：报错信息是对的，
 *   退出码却是 0，脚本会误判成功）。
 */
export async function startServer(): Promise<number> {
  const app = await createApp();

  // ===== 启动任务 =====
  resetApiLog();
  logger.info('API 请求日志已重置');

  /* 恢复上次运行留下的冷却/熔断状态。必须在接受请求之前做：
   * 否则重启后的头几个请求会立刻打到刚被限流的账号上。 */
  loadAccountState();
  accountStateFlush = startAccountStateFlush();

  /* 请求归档清理：启动清一次 + 每天一次（保留天数 / 容量上限）。 */
  try {
    cleanupRequestArchive();
  } catch (error) {
    logger.warn(`请求归档清理失败: ${errorMessage(error)}`);
  }
  archiveCleanupTimer = setInterval(() => {
    try {
      cleanupRequestArchive();
    } catch (error) {
      logger.debug(`请求归档周期清理失败: ${errorMessage(error)}`);
    }
  }, 24 * 60 * 60 * 1000);
  archiveCleanupTimer.unref?.();

  /* 槽位状态周期落盘（60s）：不落盘时崩一次进程，#2/#3 就会退回「新设备」。
   * 真正兜底仍然是 shutdown 里那次同步 flush。 */
  slotStateFlushTimer = setInterval(() => {
    void flushChannelStates().catch((error) => {
      logger.debug(`槽位状态周期落盘失败: ${errorMessage(error)}`);
    });
  }, 60_000);
  slotStateFlushTimer.unref?.();

  await runStartupTasks();
  periodicCleanup = startPeriodicHistoryCleanup();

  // 预热模型路由器（会打印账号分配与辅助通道状态，是排查「多账号有没有生效」的第一现场）
  getModelRouter();

  /* ===== 浏览器二进制预检 + **缺了自动补装**（非致命）=====
   * Playwright 不随包分发浏览器（Firefox 约 80MB），这是 npm 安装后最常见的
   * 「装好了但跑不起来」。安装期的 `postinstall` 会下载，但 **npm 11+ 默认拦截
   * 生命周期脚本** → 很多人根本没跑过它。所以在启动时查一次：缺了就**自动下载**，
   * 失败才警告（**不阻断启动** —— 健康检查、/v1/models 等不需要浏览器）。 */
  try {
    const result = ensureFirefox({ log: (message: string) => logger.info(message) });
    if (!result.installed) {
      logger.warn('⚠️ Firefox 二进制不可用，真实对话会失败（健康检查 / /v1/models 不受影响）');
    }
  } catch (error) {
    logger.warn(`浏览器预检失败: ${errorMessage(error)}`);
  }

  const url = `http://${settings.apiHost}:${settings.apiPort}${settings.apiPrefix}`;
  try {
    await app.listen({ host: settings.apiHost, port: settings.apiPort });
  } catch (error) {
    // ⚠️ 必须拦下来翻译成人话：`listen` 失败时 Node 抛的是一整段堆栈
    //    （`UVExceptionWithHostPort ... code: 'EADDRINUSE'`），用户看不出
    //    「其实是有另一个实例在跑」—— 实测就有这样的困惑。
    //    而且此时启动已经做了不少事（注册 Provider、启用辅助通道、
    //    打开浏览器），堆栈会把真正的原因淹没在里面。
    if (isAddrInUse(error)) {
      const pid = pidListeningOn(settings.apiPort);
      logger.error(
        `端口 ${settings.apiPort} 已被占用（${pid ? `进程 ${pid}` : '可能有另一个实例在跑'}）。` +
          '\n  处理方式任选：' +
          '\n  1. 直接用已在跑的那个实例（`webaiapi status` 可查看）；' +
          `\n  2. 停掉它再启动：kill ${pid ?? '<pid>'}；` +
          `\n  3. 换个端口：API_PORT=${settings.apiPort + 1} webaiapi start`,
      );
      // ⚠️ 返回退出码而不是设 `process.exitCode`：CLI 侧会执行
      //    `process.exitCode = await runCli()`，把这里设的值**覆盖回 0**
      //    （实测确实发生了：报错信息对了，退出码却是 0，脚本会误判成功）。
      return 1;
    }
    throw error;
  }
  logger.info(`服务已启动: ${url}`);
  /* 写 pid 文件：后台/`nohup` 启动时也能用 `webaiapi stop` 停掉（2026-10-16 用户要求）。
   * 前台跑照样写 —— 只是 Ctrl-C 时就把它删掉了。 */
  writePidFile(process.pid);
  logger.debug(`PID 文件已写入: ${process.pid}`);

  /* 会话保鲜（2026-10-18 用户要求）：服务运行期间，后台另开一个浏览器，
   * 每 24 小时把**未在使用**的已登录账号刷新一次（探测登录态 → 写回最新 cookie/token）。
   * ⚠️ 正在被主/辅通道持有的账号一律跳过 —— 同一账号两处同时用会互相顶掉会话。
   * 定时器随服务停止而终止（`shutdown` 里 stop）。 */
  /* ⚠️ 2026-12-01：默认**关闭**旧的「会话保鲜」—— 它另开一个浏览器把每个账号登录一遍，
   * 对平台来说等于同一账号两台设备，很可能把正在用的会话踢掉。
   * 现在改为下面这套「预热 + 保活」：同一个浏览器、同一批页面一直开着。
   * 需要旧行为时设 SESSION_REFRESH_ENABLED=true。 */
  if (settings.sessionRefreshEnabled) {
    startSessionRefreshLoop({ isInUse: () => getModelRouter().getInUseAccounts() });
  } else {
    logger.info('[refresh] 会话保鲜已禁用（SESSION_REFRESH_ENABLED=false）→ 改用预热+保活');
  }

  /* 预热所有账号池实例：按槽位顺序把每个 (平台, 账号) 的页面开起来并保持。
   * 后台异步、不阻塞启动；**首个请求会等它跑完**（`getProvider` 里 await），
   * 避免预热和请求同时操作同一个页面（2026-12-01 实测会互相顶掉）。 */
  getModelRouter().beginStartupWarmup(3000);

  /* 保活：每 N 分钟把页面再"碰"一次（页面还活着就只做一次确认，必要时重载）。
   * 这样会话不会因为闲置而过期，也不需要「另开浏览器重新登录」。 */
  if (settings.keepWarmMinutes > 0) {
    keepWarmTimer = setInterval(
      () => {
        void getModelRouter()
          .warmUpAll()
          .catch((error) => logger.debug(`[warmup] 周期保活失败: ${errorMessage(error)}`));
      },
      settings.keepWarmMinutes * 60_000,
    );
    keepWarmTimer.unref?.();
    logger.info(`[warmup] 保活已启用：每 ${settings.keepWarmMinutes} 分钟确认一次页面仍可用`);
  }

  /* 账号浏览器回收：每个账号一个**独立 Firefox 进程**，闲置太久必须收掉，
   * 否则 6 个账号 = 2GB+ 常驻。档案保留，下次冷启动 3~6s（登录态不丢）。 */
  accountBrowserReaper = setInterval(
    () => {
      void reapIdleAccountBrowsers().catch((error) =>
        logger.debug(`[account-browser] 回收失败: ${errorMessage(error)}`),
      );
    },
    5 * 60_000,
  );
  accountBrowserReaper.unref?.();

  // ===== 优雅关闭 =====
  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`收到 ${signal}，正在关闭...`);
    try {
      await app.close();
    } catch (error) {
      logger.warn(`关闭 HTTP 服务失败: ${errorMessage(error)}`);
    }
    periodicCleanup?.stop();
    // 落盘最后一份账号状态（只在有变更时写）
    accountStateFlush?.stop();
    accountStateFlush = null;
    if (archiveCleanupTimer) {
      clearInterval(archiveCleanupTimer);
      archiveCleanupTimer = null;
    }
    if (slotStateFlushTimer) {
      clearInterval(slotStateFlushTimer);
      slotStateFlushTimer = null;
    }
    if (keepWarmTimer) {
      clearInterval(keepWarmTimer);
      keepWarmTimer = null;
    }
    if (accountBrowserReaper) {
      clearInterval(accountBrowserReaper);
      accountBrowserReaper = null;
    }
    stopSessionRefreshLoop();
    await waitForBackgroundTasks();
    try {
      /* 先落盘槽位状态（cookie + localStorage），再关 context ——
       * 顺序反了就什么都存不下来了（2026-12-01） */
      await flushChannelStates();
      await disposeAllAccountBrowsers();
      await disposeAllChannels();
      await disposeSharedBrowser();
      logger.info('浏览器资源已清理');
    } catch (error) {
      logger.warn(`清理浏览器失败: ${errorMessage(error)}`);
    }
    try {
      getHistoryDb().close();
    } catch {
      // 忽略
    }
    removePidFileIfOwned();
    logger.info('应用已关闭');
  };

  // 兜底：无论怎么退出都别留下陈旧 pid 文件（否则 `stop` 会对着死 pid 报错）
  process.once('exit', () => removePidFileIfOwned());

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown(signal).then(() => process.exit(0));
    });
  }

  await new Promise<void>((resolve) => {
    app.server.once('close', () => resolve());
  });
  return 0;
}
