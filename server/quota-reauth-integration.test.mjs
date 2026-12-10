import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverScript = fileURLToPath(new URL('./index.mjs', import.meta.url));

function token(accountId, identity = accountId, expiresIn = 3600, { email, userId, plan = 'team' } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    ...(expiresIn == null ? {} : { exp: Math.floor(Date.now() / 1000) + expiresIn }),
    sub: identity,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: plan, ...(userId ? { chatgpt_user_id: userId } : {}) },
    ...(email ? { 'https://api.openai.com/profile': { email } } : {}),
  })).toString('base64url');
  return `${header}.${payload}.test-signature`;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function unusedPort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForApp(baseUrl, child, output) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`test server exited early: ${output()}`);
    try {
      const response = await fetch(`${baseUrl}/api/auth/session`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      // Wait for isolated server startup.
    }
    await delay(50);
  }
  throw new Error(`test server did not start: ${output()}`);
}

async function startServer(t, { initialState = null, extraEnv = {}, preload = '' } = {}) {
  const dataDir = await mkdtemp(path.join(path.resolve(tmpdir()), 'quota-reauth-integration-'));
  if (initialState) {
    await writeFile(path.join(dataDir, 'state.json'), JSON.stringify(initialState));
  }
  const port = await unusedPort();
  const callbackPort = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const spawnArgs = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, serverScript] : [serverScript];
  let output = '';
  const child = spawn(process.execPath, spawnArgs, {
    env: {
      ...process.env,
      PORT: String(port),
      OPENAI_CALLBACK_PORT: String(callbackPort),
      HOST: '127.0.0.1',
      TEAM_ROTATION_DATA_DIR: dataDir,
      TEAM_ROTATION_LOGIN_PASSWORD: 'test-password',
      TEAM_ROTATION_API_TOKEN: '',
      TEAM_ROTATION_DATA_KEY: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  t.after(async () => {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve)).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitForApp(baseUrl, child, () => output);
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'test-password' }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const api = async (pathname, options = {}) => {
    const response = await fetch(`${baseUrl}${pathname}`, {
      ...options,
      headers: {
        cookie,
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    return { status: response.status, body: await response.json() };
  };
  return { api, baseUrl };
}

test('quotaCheckReauthMode defaults to off, updates via settings API, and protocol mode triggers non-browser reauth with backoff', async (t) => {
  const requests = [];
  const teamId = 'team-reauth-ws';
  const ownerEmail = 'owner@example.com';
  const memberEmail = 'member@example.com';
  const upstream = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: url.pathname });
    let status = 200;
    let payload = {};
    if (url.pathname === '/backend-api/subscriptions') {
      payload = { seats_in_use: 2, seats_entitled: 5, seat_capacity: [{ type: 'default', paid: 5, held: 0 }], assigned: { default: 2 } };
    } else if (url.pathname === `/backend-api/accounts/${teamId}/users`) {
      payload = { items: [{ id: 'u-owner', email: ownerEmail, role: 'account-owner' }, { id: 'u-member', email: memberEmail, role: 'standard-user' }], total: 2, offset: 0, limit: 100 };
    } else if (url.pathname === '/backend-api/wham/usage') {
      const auth = String(req.headers.authorization || '');
      if (auth.includes(token(teamId, 'owner-sub', 3600, { email: ownerEmail, userId: 'u-owner' }).slice(0, 12))) {
        payload = { plan_type: 'team', rate_limit: { primary_window: { used_percent: 5, reset_after_seconds: 18000, limit_window_seconds: 18000 } } };
      } else {
        status = 401;
        payload = { error: { code: 'token_expired', message: 'Unauthorized' } };
      }
    } else if (url.pathname === '/backend-api/codex/responses') {
      payload = { status: 'active' };
    } else if (url.pathname === '/mock-auth-blocked') {
      status = 403;
      payload = { error: { message: 'Turnstile challenge required' } };
    } else if (url.pathname.startsWith('/browser/')) {
      status = 500;
      payload = { code: 1, msg: 'roxy must not be called in protocol mode' };
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const ownerAt = token(teamId, 'owner-sub', 3600, { email: ownerEmail, userId: 'u-owner' });
  const staleMemberAt = token(teamId, 'member-sub', -60, { email: memberEmail, userId: 'u-member' });
  const preload = `
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (raw.startsWith('https://auth.openai.com/')) {
        return nativeFetch('http://127.0.0.1:${upstreamPort}/mock-auth-blocked', { ...options, method: 'GET', body: undefined });
      }
      return nativeFetch(input, options);
    };
  `;
  const { api } = await startServer(t, {
    preload,
    extraEnv: { CHATGPT_BASE_URL: `http://127.0.0.1:${upstreamPort}` },
    initialState: {
      version: 1,
      settings: {
        autoRefill: false,
        integrations: {
          roxy: {
            enabled: true,
            baseUrl: `http://127.0.0.1:${upstreamPort}`,
            apiKey: 'fixture-roxy-key',
            workspaceId: 'fixture-ws',
            profiles: [],
          },
        },
      },
      mothers: [{
        id: 'm1',
        team: teamId,
        accountId: teamId,
        email: ownerEmail,
        accessToken: ownerAt,
        chatgptUserId: 'u-owner',
      }],
      children: [{
        id: 'c1',
        email: memberEmail,
        password: 'member-password',
        totp: 'JBSWY3DPEHPK3PXP',
        team: teamId,
        status: 'active',
        chatgptUserId: 'u-member',
        workspaceTokens: {
          [teamId]: { accessToken: staleMemberAt, refreshToken: '', accountId: teamId },
        },
        workspaceHistory: [{ team: teamId, status: 'active', joinedAt: '2026-10-01T00:00:00.000Z' }],
      }],
      history: [],
    },
  });

  // 1. Default mode is 'off': checkTeam must NOT attempt credential login.
  const initialStateResp = await api('/api/state?includeHistory=false');
  assert.equal(initialStateResp.status, 200);
  assert.equal(initialStateResp.body.settings.quotaCheckReauthMode, 'off');

  const offCheck = await api('/api/maintenance/check', { method: 'POST', body: JSON.stringify({ motherId: 'm1' }) });
  assert.equal(offCheck.body.results[0].tokenRecovery.attempted, true);
  assert.equal(offCheck.body.results[0].tokenRecovery.credentialLoginAttempted, false);
  assert.equal(requests.some((r) => r.pathname === '/mock-auth-blocked'), false);
  assert.equal(requests.some((r) => r.pathname.startsWith('/browser/')), false);

  // 2. Switch to 'protocol': checkTeam attempts protocol OAuth without touching Roxy and sets retry backoff.
  const patchResp = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ quotaCheckReauthMode: 'protocol' }) });
  assert.equal(patchResp.status, 200);
  assert.equal(patchResp.body.settings.quotaCheckReauthMode, 'protocol');

  const protocolCheck = await api('/api/maintenance/check', { method: 'POST', body: JSON.stringify({ motherId: 'm1' }) });
  assert.equal(protocolCheck.body.results[0].tokenRecovery.attempted, true);
  assert.equal(protocolCheck.body.results[0].tokenRecovery.credentialLoginAttempted, true);
  assert.equal(requests.some((r) => r.pathname === '/mock-auth-blocked'), true);
  assert.equal(requests.some((r) => r.pathname.startsWith('/browser/')), false);

  // 3. Immediate second check hits backoff instead of repeating login.
  const backoffCheck = await api('/api/maintenance/check', { method: 'POST', body: JSON.stringify({ motherId: 'm1' }) });
  assert.equal(backoffCheck.body.results[0].tokenRecovery.code, 'team_auth_retry_backoff');
  assert.equal(backoffCheck.body.results[0].tokenRecovery.credentialLoginAttempted, false);
});

test('TEAM_ROTATION_DEFAULT_AUTO_REFILL enables autoRefill on fresh state and batch-delete bannedOnly skips normal accounts', async (t) => {
  const { api } = await startServer(t, {
    extraEnv: { TEAM_ROTATION_DEFAULT_AUTO_REFILL: 'true' },
  });
  const stateResp = await api('/api/state?includeHistory=false');
  assert.equal(stateResp.status, 200);
  assert.equal(stateResp.body.settings.autoRefill, true);
  assert.equal(stateResp.body.settings.quotaCheckReauthMode, 'off');

  const added1 = await api('/api/children', { method: 'POST', body: JSON.stringify({ email: 'normal@example.com', password: 'pw1' }) });
  const added2 = await api('/api/children', { method: 'POST', body: JSON.stringify({ email: 'banned@example.com', password: 'pw2' }) });
  assert.equal(added1.status, 201);
  assert.equal(added2.status, 201);

  const delResp = await api('/api/children/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ ids: [added1.body.child.id, added2.body.child.id], bannedOnly: true }),
  });
  assert.equal(delResp.status, 200);
  assert.equal(delResp.body.deleted.length, 0);
  assert.equal(delResp.body.skipped.length, 2);
  assert.ok(delResp.body.skipped.every((item) => item.reason === 'child_not_banned'));
});
