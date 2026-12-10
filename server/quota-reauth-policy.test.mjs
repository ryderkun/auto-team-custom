import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QUOTA_CHECK_REAUTH_MODES,
  defaultAutoRefillFromEnv,
  normalizeQuotaCheckReauthMode,
  quotaCheckReauthOptions,
} from './quota-reauth-policy.mjs';

test('normalizeQuotaCheckReauthMode normalizes valid modes, booleans, and invalid fallbacks', () => {
  assert.deepEqual(QUOTA_CHECK_REAUTH_MODES, ['off', 'protocol', 'auto']);
  assert.equal(normalizeQuotaCheckReauthMode(undefined), 'off');
  assert.equal(normalizeQuotaCheckReauthMode(null), 'off');
  assert.equal(normalizeQuotaCheckReauthMode(''), 'off');
  assert.equal(normalizeQuotaCheckReauthMode(false), 'off');
  assert.equal(normalizeQuotaCheckReauthMode('disabled'), 'off');
  assert.equal(normalizeQuotaCheckReauthMode(true), 'protocol');
  assert.equal(normalizeQuotaCheckReauthMode('protocol'), 'protocol');
  assert.equal(normalizeQuotaCheckReauthMode('AUTO'), 'auto');
  assert.equal(normalizeQuotaCheckReauthMode('roxy'), 'auto');
  assert.equal(normalizeQuotaCheckReauthMode('unknown', 'protocol'), 'protocol');
  assert.equal(normalizeQuotaCheckReauthMode('unknown', 'invalid'), 'off');
});

test('quotaCheckReauthOptions enforces default off, protocol-only without browser, and auto with Roxy', () => {
  assert.deepEqual(quotaCheckReauthOptions({}), {
    mode: 'off',
    allowCredentialLogin: false,
    allowBrowserLogin: false,
  });
  assert.deepEqual(quotaCheckReauthOptions({
    quotaCheckReauthMode: 'protocol',
    integrations: { roxy: { enabled: true } },
  }), {
    mode: 'protocol',
    allowCredentialLogin: true,
    allowBrowserLogin: false,
  });
  assert.deepEqual(quotaCheckReauthOptions({
    quotaCheckReauthMode: 'auto',
    integrations: { roxy: { enabled: false } },
  }), {
    mode: 'auto',
    allowCredentialLogin: true,
    allowBrowserLogin: false,
  });
  assert.deepEqual(quotaCheckReauthOptions({
    quotaCheckReauthMode: 'auto',
    integrations: { roxy: { enabled: true } },
  }), {
    mode: 'auto',
    allowCredentialLogin: true,
    allowBrowserLogin: true,
  });
});

test('defaultAutoRefillFromEnv defaults to false and enables only on explicit truthy values', () => {
  assert.equal(defaultAutoRefillFromEnv({}), false);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: '' }), false);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: 'false' }), false);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: '0' }), false);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: 'true' }), true);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: '1' }), true);
  assert.equal(defaultAutoRefillFromEnv({ TEAM_ROTATION_DEFAULT_AUTO_REFILL: 'YES' }), true);
});
