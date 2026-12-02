/**
 * 配置管理 —— `src/utils/config.py` 的 TypeScript 移植。
 *
 * 与原实现的差异（都是有意为之，已在 `.codebuddy/memory` 记录）：
 *
 * 1. **零依赖**：不再用 pydantic-settings，`.env` 与进程环境变量由本模块自己读
 *    （自带极简 dotenv 解析，约 30 行）。
 * 2. **`DEBUG` 兼容非布尔字符串**：实测某些系统预置 `DEBUG=release`，pydantic 会
 *    直接校验失败导致服务起不来。Python 侧只能靠 `apis.sh` 在 shell 层兜底，
 *    这里在**代码层**兜底并告警 —— 换任何启动方式都不会再踩。
 * 3. **砍掉从未生效的配置**（用 `grep settings\\.<name>` 逐个核对过使用点）：
 *    - `redis_url` / `max_instances` / `max_requests_per_instance` /
 *      `health_check_interval` / `request_queue_max_size`：**0 处引用**
 *    - `browser_pool.*` / `user_data_dir`：只被 `browser/pool.py` 引用（该模块
 *      只在 `shutdown_event` 里调一次 `clear_all()`，池从未被填充，重写时丢弃）
 *    - `accounts` / `platforms`：只被 `load_config(config_file)` 的 YAML 分支引用，
 *      而该函数始终以无参调用 → YAML 分支从未执行
 */

import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

import { logger } from './log/logger.js';

/** 浏览器池配置在 Python 版存在，但只被已废弃的 pool.py 使用，故不移植。 */
export interface Settings {
  appName: string;
  appVersion: string;
  debug: boolean;

  apiHost: string;
  apiPort: number;
  apiPrefix: string;

  /**
   * 是否用**无头**浏览器跑。
   *
   * ⚠️ 2026-11-30 改默认值为 `false`（有头）：无头本身是最容易被风控扣分的信号，
   * 而且「登录时有头、跑任务无头」等于同一账号看到两台不同设备。
   *
   * 没有 `DISPLAY` 时不会直接失败：`browser/xvfb.ts` 会自动拉起 Xvfb 提供一个
   * 虚拟显示（仍然是有头模式，只是没有物理屏幕）；Xvfb 也不可用才退回无头。
   * 服务器/容器里想强制无头就显式设 `BROWSER_HEADLESS=true`。
   */
  browserHeadless: boolean;

  /**
   * 有头模式下是否把窗口**藏起来**（默认 `true`）。
   *
   * 做法不是「无头」，而是**另起一个专用 Xvfb 虚拟显示**：Firefox 仍然以 headed
   * 启动（`screen` / 渲染管线都是真的），但窗口只存在于 `:99` 这类虚拟屏上，
   * 用户桌面上看不到它弹出来。
   *
   * 设 `false` = 直接用桌面 `DISPLAY`（能看到它点哪、卡在哪，本地排查时用）。
   */
  browserHiddenWindow: boolean;

  browserTimeout: number;

  requestTimeout: number;

  logLevel: string;
  logDir: string;
  debugLogs: boolean;

  availableModels: string;

  /**
   * 「僵局熔断」：连续多少轮**完全没有进展**（全部是重复调用）就截停。
   *
   * ⚠️ 这是替代「24 轮硬上限」的判据（2026-10-18）：硬上限会把**庞大项目的正常探索**
   * 也砍掉；真正该拦的是「原地重复读取」。默认 3。
   */
  toolStallRounds: number;

  /**
   * 登录用哪个浏览器内核：`firefox`（默认）或 `chrome`。
   *
   * ⚠️ 2026-10-19 实测结论：**Cloudflare Turnstile 只放行 Firefox 路径** ——
   * Chromium 即便去掉 `--enable-automation` / `AutomationControlled` 仍被判定为自动化，
   * ChatGPT（经 Cloudflare）的登录**过不了真人验证**；切回 Firefox 就正常（用户实测：
   * 换持久化档案之前一直能登，换了之后过不了）。
   * 所以默认 `firefox`；`chrome` 仅在需要**持久化档案**（保住 Google 登录态）且目标站点
   * 没有 Cloudflare 时才值得开。
   */
  loginBrowser: string;

  /**
   * 交互流程（`webaiapi login` 等）使用的**持久化浏览器档案**目录。
   *
   * ⚠️ 为什么需要（2026-10-19 用户实测）：ChatGPT 走 **Google 登录** —— 每次都开**空白**
   * 浏览器就等于每次都要先登 Google，再登 ChatGPT ✗。持久化档案把这些登录态保留下来，
   * 一次登录长期有效。空字符串 = 每次都开空白档案（旧行为）。
   *
   * ⚠️ 2026-11-30：**与运行期共用同一个目录**（默认都是 `~/.ai-api/browser/profile`）——
   * 登录时建立的 Google/平台状态，服务启动时直接沿用，而不是换一台设备重来。
   */
  /**
   * 浏览器（Playwright）使用的**代理**，如 `http://127.0.0.1:10808`。
   *
   * ⚠️⚠️ 2026-10-24 定位到的关键问题：Playwright 的 `firefox.launch()` **不读**
   * HTTP_PROXY / HTTPS_PROXY 环境变量 ✗ —— 浏览器会**直连**：
   * 页面能打开，但 `backend-api` 请求全部失败 → ChatGPT 退化成**离线模式**
   * （生成 `local-chatgpt:` 本地会话、消息只在前端、后端 404、永远没有回答 ✗）。
   * 表现就是「手动在浏览器里发消息正常，自动化发的永远不回复」。
   *
   * 留空 = 自动取环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（都没有才直连）。
   */
  browserProxy: string;

  browserProfileDir: string;

  /**
   * 运行期（`webaiapi start` 起的服务）使用的**持久化浏览器档案**目录。
   *
   * 默认与 {@link browserProfileDir} **相同** → 登录与运行是同一个浏览器，
   * 带着所有站点（含 Google）的登录态、localStorage、IndexedDB 启动。
   * 留空 = 每次开全新临时 context（指纹每次都变，最容易被判定为自动化）。
   */
  browserRuntimeProfileDir: string;

  /**
   * 是否启用「拟人化」操作节奏：随机打字间隔、发送前停顿、鼠标移动。
   * 默认开；只有排查问题时才建议关（关掉后是 0ms 的机器节奏）。
   */
  browserHumanize: boolean;

  /**
   * 是否启用「会话保鲜」（`session-refresh`）。
   *
   * ⚠️ 2026-12-01 改默认 **false**：它会**另开一个浏览器**把每个账号登录一遍，
   * 对平台来说等于「同一账号两台设备」，很可能把正在用的会话踢掉
   * （当天三个平台同时失效，时间点与重启/保鲜吻合）。
   * 现在改用「预热 + 保活」：同一个浏览器、同一批页面一直开着（见 `keepWarmMinutes`）。
   */
  sessionRefreshEnabled: boolean;

  /**
   * 保活间隔（分钟）：每这么久把各账号的页面再"碰"一次（确保还开着、必要时重载）。
   *
   * 0 = 不保活。默认 45 分钟 —— 太频繁本身就像脚本，太稀疏会话会闲置过期。
   */
  keepWarmMinutes: number;

  /**
   * **实例槽位**（slot ≥2）的存储状态目录。
   *
   * `#1` 用主档案（持久化 profile）；`#2`、`#3`… 是独立 context，
   * 它们的 cookie / localStorage 通过 `context.storageState()` 落在这里，
   * 重启后恢复 —— 否则每次重启都是「新会话」，登录态全丢。
   */
  browserSlotStateDir: string;

  /**
   * 连**用户已安装的 Chrome** 做登录（CDP 端点，如 `http://127.0.0.1:9222`）。
   *
   * 给了就直接用它现有的 profile（里面已有 Google/各平台登录态），**完全不用重登**。
   * ⚠️ 需要用户以 `--remote-debugging-port=9222` 启动 Chrome。空字符串 = 不连。
   */
  browserCdpEndpoint: string;

  /**
   * 应急上限：单次请求最多多少轮工具调用（只防真无限，正常任务碰不到）。默认 150。
   *
   * ⚠️ 这是**最后一道保险**，不是常规判据 —— 常规由 `toolStallRounds` 管。
   */
  toolRoundHardLimit: number;
  apiKeys: string;
  apiKeyRequired: boolean;
  rateLimitPerMinute: number;
  rateLimitEnabled: boolean;

  defaultWorkspacePaths: string;

  /** 凭证目录（`~/.ai-api/auth`）。保留原始 `~`，取用时过 {@link expandHome}。 */
  authDir: string;

  /* ---------------- 账号治理（2026-11-20 新增） ---------------- */

  /** 账号被限流后的**基础**冷却秒数（连续命中按指数退避放大）。 */
  accountCooldownSeconds: number;
  /** 软冷却指数退避的封顶秒数（防止把账号推到「永远不可用」）。 */
  accountCooldownMaxSeconds: number;
  /** 连续失败多少次触发熔断（与软冷却分开计数）。 */
  accountBreakerThreshold: number;
  /** 熔断基础退避秒数（每次熔断按 2 倍放大）。 */
  accountBreakerSeconds: number;
  /**
   * 账号状态（冷却 / 熔断 / 失败计数）的落盘路径。
   *
   * 不落盘的话，重启会把这些全部清零 → 重启后第一批请求立刻再撞刚被限流的号。
   * 留空 = 不落盘。
   */
  accountStateFile: string;

  /* ---------------- 观测（2026-11-20 新增） ---------------- */

  /**
   * 是否把**请求元数据**归档成 JSONL（`logs/requests.jsonl`）。
   *
   * ⚠️ 只写元数据（时间 / 模型 / 账号 / 状态 / 耗时 / 首帧耗时 / 字符数 /
   * 请求 ID / 来源），**绝不写提示词、响应正文或密钥** —— `logs/api_requests.log`
   * 那份「原样记录」仍由用户显式开启的调试链路负责。
   */
  requestArchiveEnabled: boolean;
  /** 元数据归档保留天数（超期文件在启动与每日清理时删除）。 */
  requestArchiveRetentionDays: number;
  /** 元数据归档单文件容量上限（MiB），超限轮转并保留一份。 */
  requestArchiveMaxMb: number;
}

/** 环境变量名 → 字段名。键名与 pydantic-settings 的推导结果保持一致。 */
const ENV_KEYS: Record<string, keyof Settings> = {
  APP_NAME: 'appName',
  APP_VERSION: 'appVersion',
  DEBUG: 'debug',
  API_HOST: 'apiHost',
  API_PORT: 'apiPort',
  API_PREFIX: 'apiPrefix',
  BROWSER_HEADLESS: 'browserHeadless',
  BROWSER_HIDDEN_WINDOW: 'browserHiddenWindow',
  BROWSER_TIMEOUT: 'browserTimeout',
  REQUEST_TIMEOUT: 'requestTimeout',
  LOG_LEVEL: 'logLevel',
  LOG_DIR: 'logDir',
  DEBUG_LOGS: 'debugLogs',
  AVAILABLE_MODELS: 'availableModels',
  TOOL_STALL_ROUNDS: 'toolStallRounds',
  TOOL_ROUND_HARD_LIMIT: 'toolRoundHardLimit',
  LOGIN_BROWSER: 'loginBrowser',
  BROWSER_PROXY: 'browserProxy',
  BROWSER_PROFILE_DIR: 'browserProfileDir',
  BROWSER_RUNTIME_PROFILE_DIR: 'browserRuntimeProfileDir',
  BROWSER_HUMANIZE: 'browserHumanize',
  BROWSER_SLOT_STATE_DIR: 'browserSlotStateDir',
  SESSION_REFRESH_ENABLED: 'sessionRefreshEnabled',
  KEEP_WARM_MINUTES: 'keepWarmMinutes',
  BROWSER_CDP_ENDPOINT: 'browserCdpEndpoint',
  API_KEYS: 'apiKeys',
  API_KEY_REQUIRED: 'apiKeyRequired',
  RATE_LIMIT_PER_MINUTE: 'rateLimitPerMinute',
  RATE_LIMIT_ENABLED: 'rateLimitEnabled',
  DEFAULT_WORKSPACE_PATHS: 'defaultWorkspacePaths',
  AUTH_DIR: 'authDir',
  ACCOUNT_COOLDOWN_SECONDS: 'accountCooldownSeconds',
  ACCOUNT_COOLDOWN_MAX_SECONDS: 'accountCooldownMaxSeconds',
  ACCOUNT_BREAKER_THRESHOLD: 'accountBreakerThreshold',
  ACCOUNT_BREAKER_SECONDS: 'accountBreakerSeconds',
  ACCOUNT_STATE_FILE: 'accountStateFile',
  REQUEST_ARCHIVE_ENABLED: 'requestArchiveEnabled',
  REQUEST_ARCHIVE_RETENTION_DAYS: 'requestArchiveRetentionDays',
  REQUEST_ARCHIVE_MAX_MB: 'requestArchiveMaxMb',
};

/**
 * 从 `package.json` 读版本号。
 *
 * 为什么不写死：写死会出现「npm 上发的是 0.1.0、`/v1/health` 却报 0.2.0」这种
 * 前后不一致（实测就踩到过：代码默认 0.2.0 / package.json 0.1.0 / .env 又写 0.1.0）。
 * `package.json` 随包发布，作为唯一事实来源最可靠。
 * ⚠️ 仍然允许用 `APP_VERSION` 环境变量覆盖。
 */
function readPackageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const DEFAULTS: Settings = {
  appName: 'webaiapi',
  appVersion: readPackageVersion(),
  debug: false,

  apiHost: '0.0.0.0',
  apiPort: 8631,
  apiPrefix: '/v1',

  browserHeadless: false,
  browserHiddenWindow: true,
  browserTimeout: 60,

  requestTimeout: 300,

  logLevel: 'INFO',
  logDir: 'logs',
  debugLogs: false,

  availableModels: 'mix',
  toolStallRounds: 3,
  toolRoundHardLimit: 150,
  loginBrowser: 'firefox',
  browserProxy: '',
  browserProfileDir: '~/.ai-api/browser/profile',
  // ⚠️ 与登录档案**同一个目录**（2026-11-30）：登录时的 Google/平台状态，
  // 运行期直接沿用 —— 否则「登录看到的」和「跑任务用的」是两台不同设备。
  browserRuntimeProfileDir: '~/.ai-api/browser/profile',
  browserHumanize: true,
  browserSlotStateDir: '~/.ai-api/slots',
  sessionRefreshEnabled: false,
  keepWarmMinutes: 45,
  browserCdpEndpoint: '',
  apiKeys: '',
  apiKeyRequired: false,
  rateLimitPerMinute: 60,
  rateLimitEnabled: false,

  defaultWorkspacePaths: '',

  authDir: '~/.ai-api/auth',

  accountCooldownSeconds: 120,
  accountCooldownMaxSeconds: 3600,
  accountBreakerThreshold: 3,
  accountBreakerSeconds: 600,
  accountStateFile: '~/.ai-api/state/accounts.json',

  requestArchiveEnabled: true,
  requestArchiveRetentionDays: 7,
  requestArchiveMaxMb: 100,
};

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off', '']);

/**
 * 宽松布尔解析。
 *
 * Python 版的 `Settings.debug: bool` 遇到 `DEBUG=release` 会直接抛
 * `ValidationError`，导致服务完全起不来（`apis.sh` 里那段 shell 兜底就是为此）。
 * 这里改为：能识别的按值解析，识别不了的回退默认值并告警。
 *
 * @param raw 原始字符串；`undefined` 表示未设置
 * @param key 用于告警的键名
 * @param fallback 无法识别时的回退值
 */
export function toBool(raw: string | undefined, key: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;

  const norm = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(norm)) return true;
  if (FALSE_VALUES.has(norm)) return false;

  console.warn(
    `[config] 环境变量 ${key}='${raw}' 不是合法布尔值，已回退为 ${fallback}` +
      `（Python 版会因此启动失败，这里做了兼容）`,
  );
  return fallback;
}

/** 整数解析；非法值回退默认并告警。 */
export function toInt(raw: string | undefined, key: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;

  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) {
    console.warn(`[config] 环境变量 ${key}='${raw}' 不是合法整数，已回退为 ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * 极简 `.env` 解析（不覆盖已存在的进程环境变量）。
 *
 * 支持：`KEY=value`、`export KEY=value`、`#` 注释、单/双引号、值内含 `=`。
 */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;

    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
    if (quoted) value = value.slice(1, -1);

    out[key] = value;
  }

  return out;
}

/** 展开开头的 `~` 为用户主目录（Python 侧的 `os.path.expanduser`）。 */
export function expandHome(path: string): string {
  if (path === '~') return process.env['HOME'] ?? path;
  if (path.startsWith('~/')) {
    const home = process.env['HOME'] ?? '';
    return home ? `${home}${path.slice(1)}` : path;
  }
  return path;
}

export interface LoadSettingsOptions {
  /** 显式给出的环境变量；缺省用 `process.env`。 */
  env?: Record<string, string | undefined>;
  /** `.env` 文件路径；传 `null` 表示不读文件，传 `undefined` 表示读 `.env`。 */
  dotEnvPath?: string | null;
  /** 读 `.env` 文件（注入依赖，便于测试）。 */
  readFile?: (path: string) => string;
}

/**
 * 组装配置。
 *
 * 优先级：`.env` 文件 < 进程环境变量 < 默认值（即环境变量覆盖 `.env`）。
 */
export function loadSettings(options: LoadSettingsOptions = {}): Settings {
  const {
    env = process.env as Record<string, string | undefined>,
    dotEnvPath = '.env',
    readFile = defaultReadFile,
  } = options;

  let fileVars: Record<string, string> = {};
  if (dotEnvPath !== null) {
    try {
      fileVars = parseDotEnv(readFile(dotEnvPath));
    } catch {
      // .env 不存在是正常情况（生产环境可以只用进程环境变量）
      fileVars = {};
    }
  }

  const pick = (key: string): string | undefined => env[key] ?? fileVars[key];

  /* ===== 无效键告警（**只查 `.env` 文件**，不看进程环境变量）=====
   * 为什么需要：Python 版留下的 `.env` 里有 REDIS_URL / MAX_INSTANCES /
   * USER_DATA_DIR 等一堆键，TS 版**根本不读**。它们不会报错、不会警告，
   * 用户改了却发现"没生效" —— 这类静默无效正是最难查的失败模式。
   *
   * 只检查 `.env` 文件里的键（那是**本项目的配置**，写进去就是有意图的）；
   * 不检查 `process.env`（那里混着 PATH/HOME/CI 等无关变量，会满屏误报）。
   */
  const unknownKeys = Object.keys(fileVars).filter((k) => !(k in ENV_KEYS));
  if (unknownKeys.length > 0) {
    logger.warn(
      `.env 里有 ${unknownKeys.length} 个配置项不会被读取（拼写错误或已废弃）：` +
        `${unknownKeys.join(', ')}。当前生效的键见 .env.example。`,
    );
  }

  const out: Settings = { ...DEFAULTS };

  for (const [envKey, field] of Object.entries(ENV_KEYS)) {
    const raw = pick(envKey);
    if (raw === undefined) continue;

    const fallback = DEFAULTS[field];
    if (typeof fallback === 'boolean') {
      out[field] = toBool(raw, envKey, fallback) as never;
    } else if (typeof fallback === 'number') {
      out[field] = toInt(raw, envKey, fallback) as never;
    } else {
      out[field] = raw as never;
    }
  }

  return out;
}

function defaultReadFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/** 全局配置单例（等价于 Python 的 `settings = load_config()`）。 */
export const settings: Settings = loadSettings();

/** 对外展示的模型列表（逗号分隔 → 数组），等价于 `get_available_models_list()`。 */
export function getAvailableModelsList(source: Settings = settings): string[] {
  if (!source.availableModels) return [];
  return source.availableModels
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}

/** API Key 集合，等价于 `get_api_keys()`。 */
export function getApiKeys(source: Settings = settings): Set<string> {
  if (!source.apiKeys) return new Set();
  return new Set(
    source.apiKeys
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/**
 * 默认工作目录列表，等价于 `get_default_workspace_paths()`。
 *
 * 只保留**实际存在**的目录；未配置时回退当前工作目录。
 */
export function getDefaultWorkspacePaths(
  source: Settings = settings,
  exists: (path: string) => boolean = defaultIsDirectory,
): string[] {
  if (source.defaultWorkspacePaths) {
    return source.defaultWorkspacePaths
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p !== '' && exists(p));
  }

  const cwd = process.cwd();
  return exists(cwd) ? [cwd] : [];
}

function defaultIsDirectory(path: string): boolean {
  return statSync(path).isDirectory();
}
