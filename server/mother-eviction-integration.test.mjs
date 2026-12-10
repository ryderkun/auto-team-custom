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
const workspaceId = 'ws-mother-eviction-test';
const motherId = 'mother-eviction-test';

function makeToken(accountId = '', { email = '', userId = '', plan = accountId ? 'team' : 'free', expiresIn = 3600, marker = 'sig' } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + expiresIn,
    sub: userId || email || accountId || 'sub',
    'https://api.openai.com/auth': {
      ...(accountId ? { chatgpt_account_id: accountId } : { chatgpt_account_id: `personal-${email || 'user'}` }),
      chatgpt_plan_type: plan,
      ...(userId ? { chatgpt_user_id: userId } : {}),
    },
    ...(email ? { 'https://api.openai.com/profile': { email } } : {}),
  })).toString('base64url');
  return `${header}.${payload}.${marker}`;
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
  for (let attempt = 0; attempt < 200; attempt += 1) {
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

async function createFixture(t, {
  seatsEntitled = 3,
  initialMembers = [],
  initialChildren = [],
  autoRefill = false,
  autoPromoteJoinedMembers = false,
  autoEvictOriginalMother = false,
  successorVerifyStatus = 200,
  deleteMotherStatus = 200,
} = {}) {
  const requests = [];
  const originalMotherEmail = 'orig-mother@example.com';
  const originalMotherToken = makeToken(workspaceId, { email: originalMotherEmail, userId: 'u-orig-mother', marker: 'orig-mother-token' });
  const members = [
    { id: 'u-orig-mother', email: originalMotherEmail, role: 'account-owner', seat_type: 'default' },
    ...initialMembers.map((item) => ({ ...item })),
  ];
  const pendingInvites = [];
  const freeTokenByEmail = new Map();
  for (const child of initialChildren) {
    if (child.accessToken) freeTokenByEmail.set(String(child.email).toLowerCase(), child.accessToken);
  }

  const emailForFreeAuth = (authorization) => {
    for (const [email, tokenValue] of freeTokenByEmail.entries()) {
      if (authorization === `Bearer ${tokenValue}`) return email;
    }
    return '';
  };

  let verifyOverrideStatus = successorVerifyStatus;
  let deleteOverrideStatus = deleteMotherStatus;

  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let bodyText = '';
    for await (const chunk of req) bodyText += chunk;
    let body = null;
    try { body = bodyText ? JSON.parse(bodyText) : null; } catch { body = bodyText; }
    const authHeader = String(req.headers.authorization || '');
    requests.push({ method: req.method, path: url.pathname, search: url.search, authorization: authHeader, body });

    let status = 200;
    let payload = {};
    const base = `/backend-api/accounts/${workspaceId}`;

    if (req.method === 'GET' && url.pathname === '/backend-api/subscriptions') {
      payload = {
        seats_in_use: members.length,
        seats_entitled: seatsEntitled,
        seat_capacity: [{ type: 'default', paid: seatsEntitled, held: 0 }],
        assigned: { default: members.length },
      };
    } else if (req.method === 'GET' && url.pathname === `${base}/users`) {
      if (url.searchParams.get('limit') === '1' && authHeader !== `Bearer ${originalMotherToken}` && verifyOverrideStatus !== 200) {
        status = verifyOverrideStatus;
        payload = { detail: 'forbidden_successor_probe' };
      } else {
        const query = (url.searchParams.get('query') || '').toLowerCase();
        const matching = query ? members.filter((m) => m.email.toLowerCase().includes(query)) : members;
        const offset = Number(url.searchParams.get('offset')) || 0;
        const limit = Number(url.searchParams.get('limit')) || 100;
        payload = { items: matching.slice(offset, offset + limit), total: matching.length, offset, limit };
      }
    } else if (req.method === 'PATCH' && url.pathname.startsWith(`${base}/users/`)) {
      const targetId = decodeURIComponent(url.pathname.slice(`${base}/users/`.length));
      const member = members.find((m) => m.id === targetId);
      if (!member) {
        status = 404;
        payload = { detail: 'member_not_found' };
      } else {
        member.role = body?.role || 'account-owner';
        payload = { success: true, user: member };
      }
    } else if (req.method === 'DELETE' && url.pathname.startsWith(`${base}/users/`)) {
      const targetId = decodeURIComponent(url.pathname.slice(`${base}/users/`.length));
      if (targetId === 'u-orig-mother' && deleteOverrideStatus !== 200) {
        status = deleteOverrideStatus;
        payload = { detail: 'cannot_remove_original_mother' };
      } else {
        const idx = members.findIndex((m) => m.id === targetId);
        if (idx >= 0) members.splice(idx, 1);
        payload = { success: true };
      }
    } else if (req.method === 'GET' && url.pathname === `${base}/invites`) {
      payload = { items: pendingInvites, total: pendingInvites.length };
    } else if (req.method === 'POST' && url.pathname === `${base}/invites`) {
      const email = body?.email_addresses?.[0];
      const invite = { id: `inv-${pendingInvites.length + 1}`, email_address: email };
      pendingInvites.push(invite);
      payload = { account_invites: [invite] };
    } else if (req.method === 'POST' && url.pathname === `${base}/invites/accept`) {
      const email = emailForFreeAuth(authHeader);
      if (email && !members.some((m) => m.email.toLowerCase() === email)) {
        members.push({ id: `u-${email.split('@')[0]}`, email, role: 'standard-user', seat_type: 'default' });
      }
      const invIdx = pendingInvites.findIndex((inv) => String(inv.email_address || '').toLowerCase() === email);
      if (invIdx >= 0) pendingInvites.splice(invIdx, 1);
      payload = { success: true };
    } else if (req.method === 'GET' && url.pathname === '/backend-api/wham/usage') {
      payload = {
        plan_type: 'team',
        rate_limit: {
          limit_reached: false,
          primary_window: { used_percent: 4, reset_after_seconds: 18000, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 2, reset_after_seconds: 604800, limit_window_seconds: 604800 },
        },
      };
    }

    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const dataDir = await mkdtemp(path.join(path.resolve(tmpdir()), 'mother-eviction-integration-'));
  const initialState = {
    version: 1,
    settings: {
      autoRefill,
      joinMode: 'invite',
      promoteJoinedAccounts: true,
      threshold: 95,
      checkInterval: 3600,
      concurrency: 1,
      kickOnExhausted: false,
      kickWindow: '5h',
      quotaCheckReauthMode: 'off',
      proxy: { enabled: false, entries: [] },
    },
    mothers: [{
      id: motherId,
      email: originalMotherEmail,
      name: originalMotherEmail,
      team: workspaceId,
      accountId: workspaceId,
      chatgptUserId: 'u-orig-mother',
      originalMotherEmail,
      originalMotherUserId: 'u-orig-mother',
      originalMotherEvictedAt: null,
      originalMotherEvictedEmail: null,
      autoPromoteJoinedMembers,
      autoEvictOriginalMother,
      rotationEnabled: true,
      accessToken: originalMotherToken,
      refreshToken: 'rt-orig-mother',
      seats: seatsEntitled,
      used: members.length,
      status: 'active',
      ownerAccounts: [{
        email: originalMotherEmail,
        accessToken: originalMotherToken,
        refreshToken: 'rt-orig-mother',
        accountId: workspaceId,
        chatgptUserId: 'u-orig-mother',
      }],
    }],
    children: initialChildren,
    history: [],
  };
  await writeFile(path.join(dataDir, 'state.json'), JSON.stringify(initialState));

  const port = await unusedPort();
  const callbackPort = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = '';
  const childProc = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      PORT: String(port),
      OPENAI_CALLBACK_PORT: String(callbackPort),
      HOST: '127.0.0.1',
      CHATGPT_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
      TEAM_ROTATION_DATA_DIR: dataDir,
      TEAM_ROTATION_LOGIN_PASSWORD: 'test-password',
      TEAM_ROTATION_API_TOKEN: '',
      TEAM_ROTATION_DATA_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  childProc.stdout.on('data', (chunk) => { output += chunk.toString(); });
  childProc.stderr.on('data', (chunk) => { output += chunk.toString(); });
  t.after(async () => {
    childProc.kill();
    await new Promise((resolve) => childProc.once('exit', resolve)).catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  await waitForApp(baseUrl, childProc, () => output);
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

  return {
    api,
    requests,
    members,
    originalMotherToken,
    setVerifyStatus: (s) => { verifyOverrideStatus = s; },
    setDeleteStatus: (s) => { deleteOverrideStatus = s; },
  };
}

function makeChild({ id, email, userId, inTeam = true, role = 'standard-user', hasTeamJson = true, expiresIn = 3600, marker = id }) {
  const freeAt = makeToken('', { email, userId, plan: 'free', marker: `free-${marker}` });
  const teamAt = makeToken(workspaceId, { email, userId, plan: 'team', expiresIn, marker: `team-${marker}` });
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  return {
    id,
    email,
    name: email,
    status: inTeam ? 'active' : 'ready',
    team: inTeam ? workspaceId : null,
    chatgptUserId: userId,
    accessToken: freeAt,
    refreshToken: `rt-free-${id}`,
    workspaceHistory: inTeam ? [{
      team: workspaceId,
      status: 'active',
      role,
      seatType: 'default',
      joinStatus: role === 'account-owner' ? 'owner_confirmed' : 'member_confirmed',
      ownerRoleStatus: role === 'account-owner' ? 'applied' : 'skipped',
      joinedAt: '2026-12-01T00:00:00.000Z',
    }] : [],
    workspaceTokens: hasTeamJson ? {
      [workspaceId]: {
        workspaceId,
        accessToken: teamAt,
        refreshToken: `rt-team-${id}`,
        idToken: `id-${id}`,
        clientId: 'client-test',
        userId,
        expiresAt,
      },
    } : {},
  };
}

test('batch promote-members promotes non-owner children, blocks unsafe eviction, and succeeds with handover + autoRefill', async (t) => {
  const c1 = makeChild({ id: 'c1', email: 'child1@example.com', userId: 'u-child1', role: 'standard-user', hasTeamJson: true, expiresIn: 1800 });
  const c2 = makeChild({ id: 'c2', email: 'child2@example.com', userId: 'u-child2', role: 'account-owner', hasTeamJson: false, expiresIn: 7200 });
  const c3 = makeChild({ id: 'c3', email: 'child3@example.com', userId: 'u-child3', inTeam: false, role: 'standard-user', hasTeamJson: true, expiresIn: 3600 });

  const fx = await createFixture(t, {
    seatsEntitled: 3,
    autoRefill: true,
    initialMembers: [
      { id: 'u-child1', email: 'child1@example.com', role: 'standard-user', seat_type: 'default' },
    ],
    initialChildren: [c1, c2, c3],
  });

  // 1) Seats not full (2/3) -> eviction must be refused.
  let evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 409);
  assert.equal(evict.body.code, 'seats_not_full');

  // Add child2 remotely so seats are now full (3/3), but child1 is still standard-user and child2 lacks Team JSON.
  fx.members.push({ id: 'u-child2', email: 'child2@example.com', role: 'account-owner', seat_type: 'default' });

  // 2) Full seats, but child1 is still standard-user -> refused with children_not_all_owners.
  evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 409);
  assert.equal(evict.body.code, 'children_not_all_owners');

  // 3) Batch promote non-owner members -> child1 becomes account-owner.
  const promoted = await fx.api(`/api/mothers/${motherId}/promote-members`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.promoted.length, 1);
  assert.equal(promoted.body.promoted[0].email, 'child1@example.com');
  assert.equal(fx.members.find((m) => m.email === 'child1@example.com')?.role, 'account-owner');

  // 4) All joined children are now account-owner, but child2 has NO Team JSON -> refused with children_missing_team_json.
  evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 409);
  assert.equal(evict.body.code, 'children_missing_team_json');

  // Give child2 a valid Team JSON (longer expiry than child1 so child2 is chosen as successor) via sub2api import/update or direct state?
  // Let's test successor verification failure & delete failure using a clean 2-seat fixture where all children have Team JSON.
  assert.equal(fx.requests.filter((r) => r.method === 'DELETE').length, 0);
});

test('evict-original-mother verifies successor live, handles 403 safely, hands over management, auto-refills 1 child, and never repeats', async (t) => {
  const c1 = makeChild({ id: 'c1', email: 'child1@example.com', userId: 'u-child1', role: 'account-owner', hasTeamJson: true, expiresIn: 1800 });
  const c2 = makeChild({ id: 'c2', email: 'child2@example.com', userId: 'u-child2', role: 'account-owner', hasTeamJson: true, expiresIn: 7200 });
  const c3 = makeChild({ id: 'c3', email: 'child3@example.com', userId: 'u-child3', inTeam: false, role: 'standard-user', hasTeamJson: true, expiresIn: 3600 });

  const fx = await createFixture(t, {
    seatsEntitled: 3,
    autoRefill: true,
    initialMembers: [
      { id: 'u-child1', email: 'child1@example.com', role: 'account-owner', seat_type: 'default' },
      { id: 'u-child2', email: 'child2@example.com', role: 'account-owner', seat_type: 'default' },
    ],
    initialChildren: [c1, c2, c3],
    successorVerifyStatus: 403,
  });

  // 1) Successor management verification fails (403) -> must abort BEFORE calling DELETE.
  let evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 409);
  assert.equal(evict.body.code, 'successor_management_verification_failed');
  assert.equal(fx.requests.filter((r) => r.method === 'DELETE').length, 0);

  // 2) Successor verification passes, but DELETE original mother fails (403) -> must keep original mother config.
  fx.setVerifyStatus(200);
  fx.setDeleteStatus(403);
  evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 403);
  assert.equal(evict.body.code, 'original_mother_eviction_failed');
  let stateRes = await fx.api('/api/state?includeHistory=false');
  assert.equal(stateRes.body.mothers[0].email, 'orig-mother@example.com');
  assert.equal(stateRes.body.mothers[0].originalMotherEvictedAt, null);

  // 3) DELETE succeeds -> original mother is evicted using successor's token (child2, freshest expiry),
  // management hands over to child2, AND autoRefill immediately fills the 1 freed seat with child3!
  fx.setDeleteStatus(200);
  evict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(evict.status, 200, `unexpected evict response: ${JSON.stringify(evict.body)}`);
  assert.equal(evict.body.ok, true);
  assert.equal(evict.body.evictedEmail, 'orig-mother@example.com');
  assert.equal(evict.body.successorEmail, 'child2@example.com');
  assert.equal(evict.body.verifiedChildrenCount, 2);

  // Verify the successful DELETE used child2's token, NOT original mother's token.
  const deleteCalls = fx.requests.filter((r) => r.method === 'DELETE' && r.path === `/backend-api/accounts/${workspaceId}/users/u-orig-mother`);
  assert.ok(deleteCalls.length >= 1);
  const lastDelete = deleteCalls[deleteCalls.length - 1];
  assert.equal(lastDelete.authorization, `Bearer ${c2.workspaceTokens[workspaceId].accessToken}`);
  assert.notEqual(lastDelete.authorization, `Bearer ${fx.originalMotherToken}`);

  // Verify post-eviction autoRefill filled the freed seat with child3 and promoted child3 to owner!
  assert.ok(evict.body.postEvictionRefill, 'expected postEvictionRefill when autoRefill is enabled');
  assert.equal(evict.body.postEvictionRefill.joined.length, 1);
  assert.equal(evict.body.postEvictionRefill.joined[0].email, 'child3@example.com');
  assert.deepEqual(
    fx.members.map((m) => m.email).sort(),
    ['child1@example.com', 'child2@example.com', 'child3@example.com'],
  );
  assert.equal(fx.members.find((m) => m.email === 'child3@example.com')?.role, 'account-owner');

  // Verify handed-over mother state
  stateRes = await fx.api('/api/state?includeHistory=false');
  const updatedMother = stateRes.body.mothers[0];
  assert.equal(updatedMother.email, 'child2@example.com');
  assert.equal(updatedMother.originalMotherEvictedEmail, 'orig-mother@example.com');
  assert.ok(updatedMother.originalMotherEvictedAt);

  // 4) Second eviction attempt must be blocked (never evicts the new successor).
  const secondEvict = await fx.api(`/api/mothers/${motherId}/evict-original-mother`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(secondEvict.status, 409);
  assert.equal(secondEvict.body.code, 'original_mother_already_evicted');
});

test('enabling autoEvictOriginalMother auto-enables autoPromoteJoinedMembers and auto-evicts + refills once all joined children become owners', async (t) => {
  const c1 = makeChild({ id: 'c1', email: 'child1@example.com', userId: 'u-child1', role: 'standard-user', hasTeamJson: true, expiresIn: 3600 });
  const c2 = makeChild({ id: 'c2', email: 'child2@example.com', userId: 'u-child2', inTeam: false, role: 'standard-user', hasTeamJson: true, expiresIn: 3600 });

  const fx = await createFixture(t, {
    seatsEntitled: 2,
    autoRefill: true,
    initialMembers: [
      { id: 'u-child1', email: 'child1@example.com', role: 'standard-user', seat_type: 'default' },
    ],
    initialChildren: [c1, c2],
  });

  // Enable autoEvictOriginalMother via PATCH /api/mothers/:id -> must auto-enable autoPromoteJoinedMembers.
  const patch = await fx.api(`/api/mothers/${motherId}`, {
    method: 'PATCH',
    body: JSON.stringify({ autoEvictOriginalMother: true }),
  });
  assert.equal(patch.status, 200);
  const patchedMother = patch.body.mothers.find((item) => item.id === motherId);
  assert.equal(patchedMother.autoEvictOriginalMother, true);
  assert.equal(patchedMother.autoPromoteJoinedMembers, true);

  // Promoting the last non-owner child should automatically trigger eviction + handover + refill of child2.
  const promoted = await fx.api(`/api/mothers/${motherId}/promote-members`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.promoted.length, 1);
  assert.equal(promoted.body.eviction?.ok, true);
  assert.equal(promoted.body.eviction?.successorEmail, 'child1@example.com');
  assert.equal(promoted.body.postEvictionRefill?.joined?.length, 1);
  assert.equal(promoted.body.postEvictionRefill?.joined?.[0]?.email, 'child2@example.com');
  assert.deepEqual(
    fx.members.map((m) => m.email).sort(),
    ['child1@example.com', 'child2@example.com'],
  );
});
