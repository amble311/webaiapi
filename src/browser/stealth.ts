/**
 * 反检测脚本（浏览器注入用）。
 *
 * ## 2026-11-30 重写：按引擎分支，不再「一套 Chromium 脚本塞进 Firefox」
 *
 * 旧实现是从 Python 版原样搬来的 **Chromium 反检测脚本**，而本项目跑的是
 * **Firefox**。于是它伪造了 `window.chrome`、`navigator.vendor = 'Google Inc.'`、
 * Chrome 的 5 个 PDF 插件、`navigator.mimeTypes` —— 这些值在真实 Firefox 里
 * **本来就应该不存在**，硬造出来等于新增一组自相矛盾的指纹（Firefox 引擎 +
 * Chrome 特征），比完全不伪装更容易被判定为自动化。
 *
 * 现在的规则：
 * - **两种引擎都做**：藏 `navigator.webdriver`（自动化最经典的标志）。
 * - **只有 Chromium 才做**：UA 相关伪造、`window.chrome`、plugins、WebGL 等。
 * - **Firefox 一律不加 Chrome 特征**：真实 Firefox 长什么样就是什么样；
 *   UA 也不再被改成 Chrome（见 `manager.ts`，已删除 UA 覆盖）。
 *
 * 用法：`page.addInitScript({ content: STEALTH_JS })`
 * —— 用 `{ content }` 形式而不是裸字符串，避免 Playwright 把字符串当成文件路径。
 */
export const STEALTH_JS = `
(() => {
    'use strict';

    const ua = String(navigator.userAgent || '');
    const isFirefox = ua.indexOf('Firefox') !== -1;

    // ---- 通用 1：隐藏 webdriver 标志 ----
    // Playwright / Selenium 驱动下 navigator.webdriver === true，是最常见的检测点。
    try {
        Object.defineProperty(Navigator.prototype, 'webdriver', {
            get: () => undefined,
            configurable: true,
        });
    } catch (e) {}
    try {
        delete Navigator.prototype.webdriver;
    } catch (e) {}

    // ---- Firefox：到此为止 ----
    // 真实 Firefox 没有 window.chrome、vendor 是空串、没有 Chrome 的 PDF 插件，
    // 伪造它们只会制造矛盾指纹。语言 / 平台等保持浏览器真实值。
    if (isFirefox) return;

    // ================== 以下仅 Chromium ==================

    // ---- 伪造 navigator.languages ----
    try {
        Object.defineProperty(navigator, 'languages', {
            get: () => ['zh-CN', 'zh', 'en-US', 'en'],
            configurable: true,
        });
    } catch (e) {}

    // ---- 伪造 navigator.platform（与 Linux x86_64 UA 匹配）----
    try {
        Object.defineProperty(navigator, 'platform', {
            get: () => 'Linux x86_64',
            configurable: true,
        });
    } catch (e) {}

    // ---- 伪造 navigator.vendor ----
    try {
        Object.defineProperty(navigator, 'vendor', {
            get: () => 'Google Inc.',
            configurable: true,
        });
    } catch (e) {}

    // ---- 伪造 navigator.plugins（Chromium 默认有 5 个 PDF 相关插件）----
    // 自动化模式下 plugins 为空数组，会被检测
    try {
        const fakePluginData = [
            { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
            { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        ];
        const fakePlugins = fakePluginData.map(p => {
            const plugin = Object.create(Plugin.prototype);
            Object.defineProperties(plugin, {
                name: { value: p.name },
                filename: { value: p.filename },
                description: { value: p.description },
                length: { value: 1 },
            });
            return plugin;
        });
        Object.defineProperty(navigator, 'plugins', {
            get: () => fakePlugins,
            configurable: true,
        });
    } catch (e) {}

    // ---- 伪造 navigator.mimeTypes ----
    try {
        const fakeMimeTypes = [
            { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
            { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
        ];
        Object.defineProperty(navigator, 'mimeTypes', {
            get: () => fakeMimeTypes,
            configurable: true,
        });
    } catch (e) {}

    // ---- 伪造 hardwareConcurrency / deviceMemory ----
    try {
        Object.defineProperty(navigator, 'hardwareConcurrency', {
            get: () => 8,
            configurable: true,
        });
    } catch (e) {}
    try {
        Object.defineProperty(navigator, 'deviceMemory', {
            get: () => 8,
            configurable: true,
        });
    } catch (e) {}

    // ---- 修复 navigator.permissions.query ----
    // 自动化模式下 permissions.query 行为异常，部分网站用于检测
    try {
        const originalQuery = navigator.permissions && navigator.permissions.query;
        if (originalQuery) {
            navigator.permissions.query = function (parameters) {
                if (parameters && parameters.name === 'notifications') {
                    return Promise.resolve({
                        state: typeof Notification !== 'undefined'
                            ? Notification.permission
                            : 'prompt',
                        onchange: null,
                    });
                }
                return originalQuery.call(navigator.permissions, parameters);
            };
        }
    } catch (e) {}

    // ---- 注入 window.chrome（Chromium 正常有此对象）----
    try {
        if (!window.chrome) {
            window.chrome = {};
        }
        if (!window.chrome.runtime) {
            window.chrome.runtime = {
                OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', UPDATE: 'update' },
                OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
                PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
                PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
            };
        }
        if (!window.chrome.app) {
            window.chrome.app = { isInstalled: false };
        }
    } catch (e) {}

    // ---- 伪造 WebGL vendor/renderer ----
    try {
        const getParameter = WebGLRenderingContext.prototype.getParameter;
        WebGLRenderingContext.prototype.getParameter = function (parameter) {
            if (parameter === 37445) return 'Intel Inc.';
            if (parameter === 37446) return 'Intel(R) Iris(R) Plus Graphics 640 (Kaby Lake 3 eDRAM)';
            return getParameter.call(this, parameter);
        };
        if (typeof WebGL2RenderingContext !== 'undefined') {
            const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
            WebGL2RenderingContext.prototype.getParameter = function (parameter) {
                if (parameter === 37445) return 'Intel Inc.';
                if (parameter === 37446) return 'Intel(R) Iris(R) Plus Graphics 640 (Kaby Lake 3 eDRAM)';
                return getParameter2.call(this, parameter);
            };
        }
    } catch (e) {}

    // ---- 隐藏 Playwright/CDP 痕迹 ----
    try {
        const originalDebug = console.debug;
        console.debug = function () {
            return originalDebug.apply(console, arguments);
        };
        try {
            Object.defineProperty(console.debug, 'toString', {
                value: () => 'function debug() { [native code] }',
            });
        } catch (e) {}
    } catch (e) {}

    // ---- 修复 iframe contentWindow 检测 ----
    try {
        const originalContentWindow = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
        if (originalContentWindow && originalContentWindow.get) {
            Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
                get: function () {
                    const result = originalContentWindow.get.call(this);
                    if (result) {
                        try {
                            if (!result.chrome) result.chrome = window.chrome;
                        } catch (e) {}
                    }
                    return result;
                },
                configurable: true,
            });
        }
    } catch (e) {}

    // ---- 修复 navigator.getBattery（部分网站用于指纹）----
    try {
        if (!navigator.getBattery) {
            navigator.getBattery = () => Promise.resolve({
                charging: true,
                chargingTime: 0,
                dischargingTime: Infinity,
                level: 1,
                addEventListener: () => {},
                removeEventListener: () => {},
            });
        }
    } catch (e) {}

    // ---- 媒体设备伪造 ----
    try {
        if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
            const originalEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
            navigator.mediaDevices.enumerateDevices = async function () {
                const devices = await originalEnumerate();
                if (devices && devices.length > 0) return devices;
                return [
                    { kind: 'audioinput', deviceId: 'default', groupId: 'default', label: '' },
                    { kind: 'audiooutput', deviceId: 'default', groupId: 'default', label: '' },
                    { kind: 'videoinput', deviceId: 'default', groupId: 'default', label: '' },
                ];
            };
        }
    } catch (e) {}
})();
`;
