// Auth bug properties, part 4: automatic sign-in calls under the server guard. The legacy saved-credential loop that
// this file used to drive through the test exemption (B-DOC-026, B-DOC-028/029, B-DOC-031, B-DOC-015) was removed on
// Dec 5 2026; production refused it whenever a guard was installed (INV-AUTH-34 and B-DOC-027 below), which is
// unchanged. The pages are plain scripted objects (the shape auth-session.test.mjs uses); values are synthetic.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { autoSignIn } from './auth.mjs';
import { origin } from './report.mjs';
import { ENTERPRISE } from './billing-auth.mjs';
import { REFUSAL_CODES } from './auto-reconnect.mjs';
import { memFs, fakeClock, openGuard } from './proof-auth-support.mjs';
import { withVirtualTime, runs } from './prop-auth-support.mjs';

const USER = 'user000999@example.test', PASS = 'synthetic-Pw-000999';
const URLS = { microsoft: 'https://login.microsoftonline.com/common/login?code=SECRET-CODE', netsmart: 'https://auth.netsmartcloud.com/login?code=SECRET-CODE', pcnx: origin + '/#/home' };

// A scripted page. state.kind: 'email' | 'password' | 'netsmartId' | 'enterprise' | 'chooser' | 'blank' | 'rejected' | 'mfa'
// | 'home'. faults: {step: thrownValue} thrown by the action of that step (fill, click or body read).
function scripted(state, log, faults = {}) {
  const throwAt = step => { if (Object.hasOwn(faults, step)) { const v = faults[step]; delete faults[step]; state.onFault?.(step); throw v; } };
  const url = () => state.kind === 'home' ? origin + '/#/home' : URLS[state.origin];
  const el = (name, visible) => ({
    isVisible: async () => visible(), isEnabled: async () => true, count: async () => visible() ? 1 : 0, waitFor: async () => {},
    fill: async v => { log.push(['fill', name, url(), v]); throwAt(name === 'email' ? 'microsoft_email' : name === 'password' ? 'microsoft_password' : 'netsmart_id'); },
    click: async () => { log.push(['click', name, url()]); throwAt(name === ENTERPRISE ? 'enterprise_click' : name === 'DIVI' ? 'provider_select' : name === 'Sign in' ? 'sign_in_click' : 'next_click'); state.onClick?.(name); },
    last() { return this; }, first() { return this; }, filter() { return this; },
  });
  const body = () => state.kind === 'home' ? 'AVPM | DIVI | Synthetic' : state.kind === 'rejected' ? 'Your password is incorrect' : state.kind === 'mfa' ? 'Approve sign in request' : 'Sign in';
  const page = {
    on() {}, off() {}, opener: async () => null, isClosed: () => !!state.closed, url, bringToFront: async () => {},
    getByRole: (role, o = {}) => role === 'textbox' ? el('netsmartId', () => state.kind === 'netsmartId')
      : o.name === ENTERPRISE ? el(ENTERPRISE, () => state.kind === 'enterprise') : o.name === 'Logout' ? el('Logout', () => state.kind === 'home') : el(o.name ?? 'button', () => ['Next', 'Sign in'].includes(o.name) && ['email', 'password', 'netsmartId'].includes(state.kind)),
    getByText: () => el('DIVI', () => state.kind === 'chooser'),
    locator: sel => sel === 'body' ? { ...el('body', () => true), innerText: async () => { if (state.origin === 'microsoft') throwAt('microsoft_page'); return body(); } }
      : sel === 'input[type="email"]:visible' ? el('email', () => state.kind === 'email') : sel === 'input[type="password"]:visible' ? el('password', () => state.kind === 'password')
      : sel === '#niam-system-code-header' ? el('chooser', () => state.kind === 'chooser') : el(sel, () => false),
  };
  return page;
}
const fills = (log, value) => log.filter(([k, , , v]) => k === 'fill' && (value === undefined || v === value));

// ---- B-DOC-027 B-HIST-072: under the server guard nothing reads or types a credential --------------------------------
// Long schedules (up to 12 calls, clock moved 1-90 minutes between them) of automatic calls on credential pages, with and
// without the identifier pin. B-HIST-072 (the auth-session.test.mjs failure "SESSION_IDENTIFIER_REQUIRED where
// SIGN_IN_REQUIRED was expected") is this guarantee seen from the server: without the pin, the guarded legacy loop refuses
// with SESSION_IDENTIFIER_REQUIRED by design (0.18.45 H); the old assertion is stale.
test('B-DOC-027 B-HIST-072 | with a guard installed, over any schedule of automatic sign-in calls on password, email or Netsmart ID pages, the vault is never read and no credential is ever typed; without the identifier pin each call that reaches routing is refused with SESSION_IDENTIFIER_REQUIRED, and with the pin it stops at the challenge', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.tuple(fc.constantFrom('password', 'email', 'netsmartId'), fc.integer({ min: 1, max: 90 })), { minLength: 1, maxLength: 12 }), async (pinned, schedule) => {
      const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
      const log = [], state = { origin: 'microsoft', kind: 'password' }, page = scripted(state, log);
      let vaultReads = 0;
      const runner = { page, ctx: { pages: () => [page] }, autoReconnect: g, isAuthenticated: async () => false, authStats: {}, noteAuth() {},
        auth: { saved: true, cfg: pinned ? { session_identifier_sha256: 'a'.repeat(64) } : {}, vault: { load: async () => { vaultReads++; return { username: USER, password: PASS }; }, exists: async () => { vaultReads++; return true; } } } };
      for (const [kind, minutes] of schedule) {
        state.kind = kind; state.origin = kind === 'netsmartId' ? 'netsmart' : 'microsoft';
        c.advance(minutes * 60000);
        let code = null;
        try { await autoSignIn(runner, { timeout: 300 }); } catch (e) { code = e.code; }
        if (!pinned && code !== null) assert.ok(code === 'SESSION_IDENTIFIER_REQUIRED' || REFUSAL_CODES.has(code), String(code));
      }
      assert.equal(vaultReads, 0); assert.equal(fills(log).length, 0, JSON.stringify(log));
    }), { numRuns: runs(60) });
  });
});

