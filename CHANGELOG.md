# Changelog

## 0.2.5 - 2026-12-12

- Added local Chrome / Edge isolated browser auto-login mode (`server/local-browser.mjs`, `POST /api/integrations/local-browser/check`, and Integrations UI) so Free/Team OAuth login can launch a local Chrome or Edge window without requiring RoxyBrowser, with configurable headed/headless mode, concurrency (1–3), failure window retention, and proxy/relay support.
- Fixed `POST /api/mothers` so manually creating a Team with `defaultSeatType: 'default'` and no access token yet saves locally instead of failing with `workspace_owner_token_required`.
- Improved browser OAuth handling (`server/openai-browser-login.mjs`): allow `data:`/`blob:` subresources, classify `/add-phone` as `phone_verification_required` and `/api/accounts/email-otp/send` & `/email-verification` as `browser_oauth_verification_required` while allowing the page to render, disable request interception before detaching kept-open windows, and bound Windows browser close cleanup to 5 seconds.
- Prevented `runAutoJsonJob` from blocking completion on post-batch mother eviction locks when no account succeeded or a maintenance cycle holds the lock (`skipIfBusy: true`).
- Fixed modal dialogs overflowing small viewports by adding vertical scrolling (`max-height: calc(100dvh - 40px); overflow-y: auto`) to `.modal` and updated the Free Accounts login-method header to display active local Chrome/Edge mode.

## 0.2.4 - 2026-12-11

- Added per-Team `autoPromoteJoinedMembers` toggle and one-click batch owner promotion (`POST /api/mothers/:id/promote-members`) in Team detail modal so joined child accounts can be promoted to `account-owner` automatically (during auto-JSON, join, and refill) or manually.
- Added per-Team `autoEvictOriginalMother` toggle and guarded manual eviction (`POST /api/mothers/:id/evict-original-mother`) to safely remove the original mother once Team seats are full (`remaining === 0`), **every** joined child is confirmed remote `account-owner` and holds a valid Team JSON, and the selected successor passes a live management API permission check.
- Automatically hands over Team primary management credentials to the freshest valid successor owner, records `originalMotherEvictedAt` to prevent repeat evictions, and triggers a single follow-up refill to fill the freed seat when `autoRefill` is enabled.

## 0.2.3 - 2026-12-11

- Added configurable `quotaCheckReauthMode` (`off` / `protocol` / `auto`, default `off`) in settings and MCP `update_settings` so Team quota checks can optionally recover 401 authorizations via OAuth re-login with retry backoff (without deadlocking the child auth queue or launching browsers in `protocol` mode).
- Restored one-click direct Sub2API JSON download shortcuts for Free and Team scopes alongside the selective Account Exports view.
- Added one-click banned-only local account cleanup (`bannedOnly: true`) in Free account management to safely purge banned accounts without affecting normal accounts.
- Added optional `TEAM_ROTATION_DEFAULT_AUTO_REFILL` environment variable to override initial `autoRefill` state on fresh deployments.

## 0.2.2 - 2026-10-11

- Allow failed Team token refreshes to be retried without treating a generic 403 as revoked authorization.
- Add scoped manual Team authorization links with copy/open actions and callback recovery.
- Keep successful quota snapshots on failures and prevent late requests from invalidating newly saved credentials.
- Show each mailbox's original import time beside its 2FA key, using a compact date and time display.

## 0.2.1 - 2026-10-11

- Added an in-app usage guide covering account setup, authorization, quota checks, exports, and automation controls.
- Added copying selected mailbox login credentials without marking them as exported.
- Disabled automation by default and clarified the enable/pause controls.
- Prevented quota checks from starting browser authorization; existing tokens can still refresh.
- Changed the default dashboard password to `xiaoyu` and updated the login instructions.

## 0.2.0 - 2026-09-25

- Added password-protected dashboard login with revocable, seven-day server sessions.
- Added the current application version label to the dashboard.
- Updated development and deployment documentation.
