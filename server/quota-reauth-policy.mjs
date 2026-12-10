export const QUOTA_CHECK_REAUTH_MODES = ['off', 'protocol', 'auto'];

export function normalizeQuotaCheckReauthMode(value, fallback = 'off') {
  const safeFallback = QUOTA_CHECK_REAUTH_MODES.includes(fallback) ? fallback : 'off';
  if (value === undefined || value === null || value === '') return safeFallback;
  if (typeof value === 'boolean') return value ? 'protocol' : 'off';
  const normalized = String(value).trim().toLowerCase();
  if (['off', 'false', '0', 'disabled', 'none', 'no'].includes(normalized)) return 'off';
  if (['protocol', 'true', '1', 'yes', 'on', 'silent'].includes(normalized)) return 'protocol';
  if (['auto', 'browser', 'full', 'roxy'].includes(normalized)) return 'auto';
  return safeFallback;
}

export function quotaCheckReauthOptions(settings = {}) {
  const mode = normalizeQuotaCheckReauthMode(settings?.quotaCheckReauthMode, 'off');
  return {
    mode,
    allowCredentialLogin: mode !== 'off',
    allowBrowserLogin: mode === 'auto' && settings?.integrations?.roxy?.enabled === true,
  };
}

export function defaultAutoRefillFromEnv(env = process.env) {
  return ['1', 'true', 'yes', 'on'].includes(String(env?.TEAM_ROTATION_DEFAULT_AUTO_REFILL || '').trim().toLowerCase());
}
