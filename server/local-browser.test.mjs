import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_LOCAL_BROWSER_CONFIG,
  LocalBrowserError,
  detectLocalBrowsers,
  normalizeLocalBrowserConfig,
  openLocalBrowserSession,
  publicLocalBrowserConfig,
  resolveLocalBrowserExecutablePath,
} from './local-browser.mjs';

test('normalizeLocalBrowserConfig validates browser, concurrency, and custom path requirements', () => {
  const defaults = normalizeLocalBrowserConfig({});
  assert.deepEqual(defaults, DEFAULT_LOCAL_BROWSER_CONFIG);

  const edge = normalizeLocalBrowserConfig({ enabled: true, browser: 'edge', headless: false, concurrency: 2, keepOpenOnFailure: true });
  assert.equal(edge.enabled, true);
  assert.equal(edge.browser, 'edge');
  assert.equal(edge.concurrency, 2);
  assert.equal(edge.keepOpenOnFailure, true);
  assert.deepEqual(publicLocalBrowserConfig(edge), edge);

  assert.throws(
    () => normalizeLocalBrowserConfig({ enabled: true, browser: 'custom', executablePath: '' }),
    (error) => error instanceof LocalBrowserError && error.code === 'local_browser_custom_path_required',
  );
  assert.throws(
    () => normalizeLocalBrowserConfig({ concurrency: 5 }),
    (error) => error instanceof LocalBrowserError && error.code === 'local_browser_concurrency_invalid',
  );
});

test('detectLocalBrowsers and resolveLocalBrowserExecutablePath pick Chrome or Edge as configured', async () => {
  const fakeChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const fakeEdge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const canExecute = async (candidate) => [fakeChrome, fakeEdge].includes(candidate);

  const detected = await detectLocalBrowsers({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' },
    canExecute,
  });
  assert.equal(detected.chrome, fakeChrome);
  assert.equal(detected.edge, fakeEdge);
  assert.equal(detected.preferred, fakeChrome);

  const edgeResolved = await resolveLocalBrowserExecutablePath({ browser: 'edge' }, {
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' },
    canExecute,
  });
  assert.equal(edgeResolved, fakeEdge);

  await assert.rejects(
    () => resolveLocalBrowserExecutablePath({ browser: 'chrome' }, { platform: 'win32', env: {}, canExecute: async () => false }),
    (error) => error instanceof LocalBrowserError && error.code === 'local_browser_not_found',
  );
});

test('openLocalBrowserSession launches isolated browser with proxy and cleans up cleanly', async () => {
  const calls = [];
  let closed = false;
  let authenticated = null;
  const fakePage = {
    authenticate: async (creds) => { authenticated = creds; },
  };
  const fakeBrowser = {
    pages: async () => [fakePage],
    close: async () => { closed = true; },
    disconnect: () => {},
  };

  const session = await openLocalBrowserSession({
    config: { ...DEFAULT_LOCAL_BROWSER_CONFIG, enabled: true, browser: 'chrome', headless: false, keepOpenOnFailure: false },
    proxyUrl: 'http://user1:pass1@127.0.0.1:8888',
    resolveExecutable: async () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    launch: async (opts) => {
      calls.push(opts);
      return fakeBrowser;
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].headless, false);
  assert.ok(calls[0].args.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(calls[0].args.includes('--proxy-server=http://127.0.0.1:8888'));
  assert.ok(calls[0].userDataDir.includes('auto-team-browser-'));
  assert.deepEqual(authenticated, { username: 'user1', password: 'pass1' });
  assert.equal(session.page, fakePage);

  await session.close();
  assert.equal(closed, true);
});
