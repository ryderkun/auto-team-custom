import { constants } from 'node:fs';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path, { join, win32 } from 'node:path';
import process from 'node:process';
import puppeteer from 'puppeteer-core';
import { createProxyChainRelay } from './proxy-chain.mjs';

export const DEFAULT_LOCAL_BROWSER_CONFIG = Object.freeze({
  enabled: false,
  browser: 'auto',
  executablePath: '',
  headless: false,
  concurrency: 1,
  keepOpenOnFailure: false,
});

const MESSAGES = {
  local_browser_config_invalid: '本机浏览器配置格式无效',
  local_browser_concurrency_invalid: '本机浏览器并发数必须是 1 到 3 的整数',
  local_browser_not_found: '未找到可用的本机 Chrome 或 Edge 浏览器，请确认已安装或填写正确的浏览器路径',
  local_browser_custom_path_required: '选择自定义路径时，请填写本机 Chrome/Edge 可执行文件完整路径',
  local_browser_launch_failed: '启动本机 Chrome/Edge 失败，请检查浏览器路径或权限',
  local_browser_proxy_invalid: '本机浏览器代理格式无效，请检查代理配置',
};

export class LocalBrowserError extends Error {
  constructor(code, { status = 409 } = {}) {
    super(MESSAGES[code] || MESSAGES.local_browser_launch_failed);
    this.name = 'LocalBrowserError';
    this.code = MESSAGES[code] ? code : 'local_browser_launch_failed';
    this.status = status;
    this.browserRequired = true;
    this.needsInput = true;
  }
}

function fail(code, status = 400) {
  throw new LocalBrowserError(code, { status });
}

export function normalizeLocalBrowserConfig(input = {}, previous = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !previous || typeof previous !== 'object' || Array.isArray(previous)) {
    fail('local_browser_config_invalid');
  }
  const value = { ...DEFAULT_LOCAL_BROWSER_CONFIG, ...previous, ...input };
  const browser = String(value.browser || 'auto').trim().toLowerCase();
  if (!['auto', 'chrome', 'edge', 'custom'].includes(browser)) fail('local_browser_config_invalid');
  const concurrency = Number(value.concurrency ?? DEFAULT_LOCAL_BROWSER_CONFIG.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) fail('local_browser_concurrency_invalid');
  if (typeof value.enabled !== 'boolean' || typeof value.headless !== 'boolean'
    || typeof value.keepOpenOnFailure !== 'boolean' || typeof value.executablePath !== 'string') {
    fail('local_browser_config_invalid');
  }
  const executablePath = value.executablePath.trim();
  if (executablePath.length > 1024 || /[\r\n]/.test(executablePath)) fail('local_browser_config_invalid');
  if (value.enabled && browser === 'custom' && !executablePath) fail('local_browser_custom_path_required');
  return {
    enabled: value.enabled,
    browser,
    executablePath,
    headless: value.headless,
    concurrency,
    keepOpenOnFailure: value.keepOpenOnFailure,
  };
}

export function publicLocalBrowserConfig(config = {}) {
  return {
    enabled: config.enabled === true,
    browser: ['auto', 'chrome', 'edge', 'custom'].includes(config.browser) ? config.browser : 'auto',
    executablePath: String(config.executablePath || ''),
    headless: config.headless === true,
    concurrency: Number.isInteger(config.concurrency) && config.concurrency >= 1 && config.concurrency <= 3
      ? config.concurrency
      : DEFAULT_LOCAL_BROWSER_CONFIG.concurrency,
    keepOpenOnFailure: config.keepOpenOnFailure === true,
  };
}

function browserCandidatesByKind({ env = process.env, platform = process.platform, homeDirectory = homedir() } = {}) {
  const chrome = [];
  const edge = [];
  if (env.CHROME_PATH) chrome.push(env.CHROME_PATH);
  if (env.SENTINEL_BROWSER_PATH) chrome.push(env.SENTINEL_BROWSER_PATH);
  if (env.EDGE_PATH) edge.push(env.EDGE_PATH);

  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES || 'C:/Program Files',
      env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
    ];
    for (const root of roots) {
      chrome.push(win32.join(root, 'Google/Chrome/Application/chrome.exe'));
      edge.push(win32.join(root, 'Microsoft/Edge/Application/msedge.exe'));
    }
    if (env.LOCALAPPDATA) {
      chrome.push(win32.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'));
      edge.push(win32.join(env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'));
    }
  } else if (platform === 'darwin') {
    for (const appDir of ['/Applications', join(homeDirectory, 'Applications')]) {
      chrome.push(join(appDir, 'Google Chrome.app/Contents/MacOS/Google Chrome'));
      chrome.push(join(appDir, 'Chromium.app/Contents/MacOS/Chromium'));
      edge.push(join(appDir, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'));
    }
  } else if (platform === 'linux') {
    chrome.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
    edge.push('/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable');
  }
  return {
    chrome: [...new Set(chrome.filter(Boolean))],
    edge: [...new Set(edge.filter(Boolean))],
  };
}

async function canExecuteFile(candidate) {
  if (!candidate) return false;
  if (!(await stat(candidate)).isFile()) return false;
  if (process.platform !== 'win32') await access(candidate, constants.X_OK);
  return true;
}

async function firstExisting(candidates, canExecute) {
  for (const candidate of candidates) {
    try {
      if (await canExecute(candidate)) return candidate;
    } catch {
      // Keep scanning other candidates.
    }
  }
  return null;
}

export async function detectLocalBrowsers({
  env = process.env,
  platform = process.platform,
  homeDirectory = homedir(),
  canExecute = canExecuteFile,
} = {}) {
  const candidates = browserCandidatesByKind({ env, platform, homeDirectory });
  const chrome = await firstExisting(candidates.chrome, canExecute);
  const edge = await firstExisting(candidates.edge, canExecute);
  return { chrome, edge, preferred: chrome || edge || null };
}

export async function resolveLocalBrowserExecutablePath(config = DEFAULT_LOCAL_BROWSER_CONFIG, options = {}) {
  const canExecute = options.canExecute || canExecuteFile;
  const normalized = normalizeLocalBrowserConfig({ ...config, enabled: false });
  if (normalized.browser === 'custom') {
    if (normalized.executablePath && await canExecute(normalized.executablePath).catch(() => false)) {
      return normalized.executablePath;
    }
    throw new LocalBrowserError('local_browser_not_found', { status: 503 });
  }
  const detected = await detectLocalBrowsers({ ...options, canExecute });
  if (normalized.browser === 'chrome') {
    if (detected.chrome) return detected.chrome;
    throw new LocalBrowserError('local_browser_not_found', { status: 503 });
  }
  if (normalized.browser === 'edge') {
    if (detected.edge) return detected.edge;
    throw new LocalBrowserError('local_browser_not_found', { status: 503 });
  }
  if (normalized.executablePath && await canExecute(normalized.executablePath).catch(() => false)) {
    return normalized.executablePath;
  }
  if (detected.preferred) return detected.preferred;
  throw new LocalBrowserError('local_browser_not_found', { status: 503 });
}

function parseDirectProxy(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw new LocalBrowserError('local_browser_proxy_invalid', { status: 400 });
  }
  const protocol = url.protocol === 'socks5h:' ? 'socks5:' : url.protocol;
  if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(protocol)) {
    throw new LocalBrowserError('local_browser_proxy_invalid', { status: 400 });
  }
  const port = url.port || (protocol.startsWith('socks') ? '1080' : '8080');
  return {
    server: `${protocol}//${url.hostname}:${port}`,
    protocol,
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
  };
}

export async function openLocalBrowserSession({
  config = DEFAULT_LOCAL_BROWSER_CONFIG,
  proxyUrl = '',
  localProxyUrl = '',
  timeoutMs = 120000,
  launch = (options) => puppeteer.launch(options),
  resolveExecutable = resolveLocalBrowserExecutablePath,
} = {}) {
  const executablePath = await resolveExecutable(config);
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'auto-team-browser-'));
  let relay = null;
  let browser = null;
  let proxyArg = '';
  let proxyAuth = null;

  const cleanupTempDir = async () => {
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const trimmedProxy = String(proxyUrl || '').trim();
    const trimmedLocal = String(localProxyUrl || '').trim();
    if (trimmedProxy) {
      const parsed = parseDirectProxy(trimmedProxy);
      const needsRelay = Boolean(trimmedLocal) || (parsed.protocol.startsWith('socks') && (parsed.username || parsed.password));
      if (needsRelay) {
        relay = await createProxyChainRelay({
          localProxyUrl: trimmedLocal,
          upstreamProxyUrl: trimmedProxy,
        });
        proxyArg = relay.proxyUrl;
      } else {
        proxyArg = parsed.server;
        if (parsed.username || parsed.password) {
          proxyAuth = { username: parsed.username, password: parsed.password };
        }
      }
    } else if (trimmedLocal) {
      const parsedLocal = parseDirectProxy(trimmedLocal);
      proxyArg = parsedLocal.server;
    }

    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--window-size=1280,820',
    ];
    if (proxyArg) args.push(`--proxy-server=${proxyArg}`);

    try {
      browser = await launch({
        executablePath,
        headless: config.headless === true,
        userDataDir,
        ignoreDefaultArgs: ['--enable-automation'],
        defaultViewport: config.headless === true ? { width: 1280, height: 800 } : null,
        args,
        timeout: Math.max(5000, Math.min(120000, Number(timeoutMs) || 120000)),
      });
    } catch (error) {
      if (error instanceof LocalBrowserError) throw error;
      throw new LocalBrowserError('local_browser_launch_failed', { status: 503 });
    }

    const existingPages = await browser.pages().catch(() => []);
    const page = existingPages[0] || await browser.newPage();
    if (proxyAuth) {
      await page.authenticate(proxyAuth);
    }

    let closed = false;
    return {
      browser,
      page,
      executablePath,
      keepOpenOnFailure: config.headless !== true && config.keepOpenOnFailure === true,
      close: async ({ keepOpen = false } = {}) => {
        if (closed) return;
        closed = true;
        if (keepOpen && config.headless !== true) {
          await page.setRequestInterception?.(false).catch(() => {});
          try { browser.disconnect(); } catch { /* ignore */ }
          return;
        }
        let closeTimer;
        try {
          await Promise.race([
            browser.close().catch(() => {}),
            new Promise((resolve) => {
              closeTimer = setTimeout(() => {
                try { browser.process?.()?.kill('SIGKILL'); } catch { /* ignore */ }
                try { browser.disconnect?.(); } catch { /* ignore */ }
                resolve();
              }, 5000);
              closeTimer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(closeTimer);
        }
        await relay?.close?.().catch(() => {});
        await cleanupTempDir();
      },
    };
  } catch (error) {
    await browser?.close?.().catch(() => {});
    await relay?.close?.().catch(() => {});
    await cleanupTempDir();
    throw error;
  }
}
