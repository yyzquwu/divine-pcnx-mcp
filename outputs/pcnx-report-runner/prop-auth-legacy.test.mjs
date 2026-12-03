// Auth bug properties, part 4: the legacy saved-credential loop (signInRouted without the identifier pin) and the
// Runner's handling of its exceptions. Production refuses this loop whenever a guard is installed (INV-AUTH-34 and
// B-DOC-027 below); the loop itself runs here only with no guard, through the test exemption this file imports. The
// pages are plain scripted objects (the shape auth-session.test.mjs uses); values are synthetic.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { autoSignIn, credentialOrigin } from './auth.mjs';
import { Runner, ReportError, origin } from './report.mjs';
import { ENTERPRISE } from './billing-auth.mjs';
import { REFUSAL_CODES } from './auto-reconnect.mjs';
import { fakePage, memFs, fakeClock, openGuard } from './proof-auth-support.mjs';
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

// ---- B-DOC-026: a password whose outcome is unknown is never typed again automatically --------------------------------
// A first automatic call reaches the Microsoft password box; a fault lands somewhere from the first keystroke to the
// confirmation (the fill throws, the Sign in click throws, the click returns and nothing happens, the page closes, a
// rejection appears late). Then 1-4 more automatic calls on any page (password, email, Netsmart ID, rejection), then
// optionally a person's Connect (Runner.signIn({interactive:true}), which is the only thing that clears the flag).
test('B-DOC-026 | once a saved password has been typed, whatever goes wrong before its outcome is confirmed, no later automatic call types any credential again; only a person\'s Connect may, and then at most one more password entry', async () => {
  const fault = fc.constantFrom('fillThrows', 'clickThrows', 'noOutcome', 'pageCloses', 'lateRejection');
  const later = fc.array(fc.constantFrom('password', 'email', 'netsmartId', 'rejected'), { minLength: 1, maxLength: 4 });
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fault, later, fc.boolean(), async (f, pages, connect) => {
      const log = [], state = { origin: 'microsoft', kind: 'password' };
      const faults = f === 'fillThrows' ? { microsoft_password: new Error('Target closed') } : f === 'clickThrows' ? { sign_in_click: new Error('Timeout 5000ms exceeded') } : {};
      if (f === 'pageCloses') state.onClick = n => { if (n === 'Sign in') state.closed = true; };
      if (f === 'lateRejection') state.onClick = n => { if (n === 'Sign in') state.kind = 'rejected'; };
      const page = scripted(state, log, faults);
      const r = new Runner('unused');
      Object.assign(r, { page, ctx: { pages: () => [page] }, headless: true, auth: { saved: true, cfg: { headless: true, reuse_session: false }, vault: { load: async () => ({ username: USER, password: PASS }) } }, isAuthenticated: async () => false });
      await autoSignIn(r, { timeout: 400 }).catch(() => {});
      assert.equal(fills(log, PASS).length, 1, 'the first call types the password once');
      assert.ok(r.passwordSubmission, 'the unknown outcome is remembered');
      const before = log.length;
      for (const kind of pages) { state.closed = false; state.kind = kind; state.origin = kind === 'netsmartId' ? 'netsmart' : 'microsoft'; state.onClick = null; await autoSignIn(r, { timeout: 300 }).catch(() => {}); }
      assert.equal(fills(log.slice(before)).length, 0, JSON.stringify({ f, pages }));
      if (['password', 'email', 'netsmartId'].includes(pages.at(-1))) assert.match(r.authMessage, /outcome is unknown/);
      if (connect) {
        state.kind = 'password'; state.closed = false;
        await r.signIn({ interactive: true }).catch(() => {});
        assert.ok(fills(log.slice(before), PASS).length <= 1, 'a Connect allows at most one more password entry');
      }
      for (const [, , url, v] of fills(log, PASS)) assert.ok(credentialOrigin(url));
    }), { numRuns: runs(80), examples: [['clickThrows', ['password'], false], ['noOutcome', ['password'], false], ['fillThrows', ['password', 'password'], false]] });
  });
});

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

// ---- B-DOC-028 B-DOC-029: an exception inside saved-login sign-in --------------------------------------------------
// Runner.open({interactive:false}) on a Netsmart, Microsoft or PCNX sign-in page; a thrown value of any shape at any
// reachable step; afterwards the page either reached Home (a popup that closed itself during a successful click) or not.
const STEPS = { netsmart: ['credential_load', 'netsmart_id', 'next_click'], microsoft: ['credential_load', 'microsoft_page', 'microsoft_email'], pcnx: ['enterprise_click'] };
const LOG_STEPS = new Set(['ready_check', 'find_pages', 'page_scan', 'provider_select', 'enterprise_click', 'netsmart_id', 'credential_load', 'microsoft_page', 'microsoft_email', 'microsoft_password', 'stay_signed_in', 'account_pick', 'unknown']);
const secretText = fc.constantFrom('https://login.microsoftonline.com/x?code=SECRET-CODE', 'synthetic.user@example.test', 'synthetic-password', 'line1\nline2 SECRET-CODE');
const thrown = fc.oneof(
  fc.tuple(secretText, fc.option(fc.constantFrom('EBUSY', 'ECONNRESET', 'ERR_X'), { nil: undefined }), fc.option(fc.constantFrom('TimeoutError', 'Bad Name\n://"', 'Error'), { nil: undefined }))
    .map(([m, code, name]) => { const e = new Error(m); if (code) e.code = code; if (name) e.name = name; return e; }),
  secretText, secretText.map(m => ({ message: m })), fc.constant(undefined), fc.constant(null), fc.constant(0));
test('B-DOC-028 B-DOC-029 | an exception thrown at any step of saved-login sign-in, of any shape, ends as ready with no log line when the page nevertheless reached Home (judged by the session, not the exception), and otherwise as SIGN_IN_REQUIRED with a fixed message, a plain retry status and exactly one log line whose fields are fixed vocabulary and carry none of the thrown text', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('netsmart', 'microsoft', 'pcnx'), fc.nat(2), thrown, fc.boolean(), async (o, si, value, homeAfter) => {
      const step = STEPS[o][si % STEPS[o].length];
      const log = [], state = { origin: o, kind: o === 'netsmart' ? 'netsmartId' : o === 'microsoft' ? 'email' : 'enterprise', onFault: () => { if (homeAfter) state.kind = 'home'; } };
      const page = scripted(state, log, step === 'credential_load' ? {} : { [step]: value });
      const r = new Runner('unused');
      Object.assign(r, { ctx: { pages: () => [page] }, page, headless: true, auth: { saved: true, cfg: { headless: true, reuse_session: false },
        vault: { load: async () => { if (step === 'credential_load') { state.onFault(); throw value; } return { username: USER, password: PASS }; } } } });
      const n0 = logged.mock.calls.length;
      let result, error;
      try { result = await r.open({ interactive: false }); } catch (e) { error = e; }
      const lines = logged.mock.calls.slice(n0).map(c => c.arguments[0]);
      const facts = JSON.stringify({ o, step, homeAfter, value: String(value) });
      if (homeAfter) { assert.equal(error, undefined, facts); assert.equal(result.state, 'ready', facts); assert.equal(lines.length, 0, facts); return; }
      assert.ok(error instanceof ReportError && error.code === 'SIGN_IN_REQUIRED' && error.status === 409, facts + ' ' + error?.code);
      assert.equal(error.message, 'Automatic sign-in stopped unexpectedly. It will retry automatically; use Connect PCNX if it does not recover.');
      assert.equal(r.authMessage, 'Automatic sign-in stopped unexpectedly; it will retry automatically.');
      assert.equal(lines.length, 1, facts);
      const rec = JSON.parse(lines[0]);
      assert.deepEqual(Object.keys(rec), ['event', 'step', 'code', 'origin']);
      assert.equal(rec.event, 'auto_sign_in_failed'); assert.ok(LOG_STEPS.has(rec.step), rec.step);
      assert.ok(['pcnx', 'netsmart', 'microsoft', 'other', 'none', 'unknown'].includes(rec.origin)); assert.match(rec.code, /^[\w.-]{1,40}$/);
      assert.doesNotMatch(lines[0], /SECRET|synthetic|https?:|example\.test|line2/i, facts);
    }), { numRuns: runs(120) });
  });
});

// ---- B-DOC-031: unrelated pages change nothing ---------------------------------------------------------------------
// Metamorphic: the same owned page with and without extra context pages that have no opener link (an MFA tab, a form
// tab, another login tab, on any origin) yields the same actions and the same message.
const UNRELATED = { mfa: ['https://login.microsoftonline.com/other', 'Approve sign in request'], login: ['https://login.microsoftonline.com/other', 'Sign in'], netsmart: ['https://auth.netsmartcloud.com/other', 'Netsmart ID'], pcnx: [origin + '/#/form', 'Save'] };
test('B-DOC-031 | adding pages the connector did not open (no opener link, any origin, showing MFA, a login box or a form) to the browser context changes neither the actions on the connector\'s own sign-in pages nor the outcome message', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('email', 'password', 'mfa', 'enterprise', 'netsmartId', 'rejected'), fc.uniqueArray(fc.constantFrom(...Object.keys(UNRELATED)), { maxLength: 4 }), async (kind, extras) => {
      const run = async withExtras => {
        const log = [], state = { origin: kind === 'enterprise' ? 'pcnx' : kind === 'netsmartId' ? 'netsmart' : 'microsoft', kind };
        const page = scripted(state, log);
        const others = withExtras ? extras.map(k => fakePage({ url: () => UNRELATED[k][0], context: () => ctx, loc: s => s === 'body' ? { text: UNRELATED[k][1] } : { count: 1, visible: true }, role: () => ({ visible: true }), opener: () => null }, log)) : [];
        const ctx = { pages: () => [page, ...others] };
        const r = { page, ctx, authStats: {}, noteAuth() {}, isAuthenticated: async () => false, auth: { saved: true, cfg: {}, vault: { load: async () => ({ username: USER, password: PASS }) } } };
        await autoSignIn(r, { timeout: 300 }).catch(() => {});
        return { log: log.map(([k, n, u]) => [k, n, u]), msg: r.authMessage, pending: !!r.authPending };
      };
      assert.deepEqual(await run(true), await run(false), JSON.stringify({ kind, extras }));
    }), { numRuns: runs(60) });
  });
});

// ---- B-DOC-015 (legacy loop): the Enterprise retry --------------------------------------------------------------------
// The owned login popup arrives d ms after the first Enterprise click (or never). The legacy loop may retry Enterprise
// once, at least ENTERPRISE_SETTLE_MS (1.5 s) after the first click, and never while its popup is open.
test('B-DOC-015 | in the legacy loop Enterprise is clicked at most twice per call, the second click at least 1.5 s after the first and never while an owned popup is open; a popup arriving well within 1.5 s means exactly one click', async () => {
  await withVirtualTime(async () => {
    await fc.assert(fc.asyncProperty(fc.option(fc.oneof(fc.integer({ min: 0, max: 4000 }), fc.constantFrom(0, 1399, 1400, 1499, 1500, 1501, 1600)), { nil: null }), async d => {
      const log = [], clicks = [];
      let popup = null, arriveAt = null;
      const state = { origin: 'pcnx', kind: 'enterprise' };
      const main = scripted(state, log);
      state.onClick = n => { if (n === ENTERPRISE) { clicks.push({ at: Date.now(), popupOpen: !!popup }); if (d !== null && arriveAt === null) arriveAt = Date.now() + d; } };
      const ctx = { pages: () => { if (arriveAt !== null && !popup && Date.now() >= arriveAt) popup = fakePage({ url: () => 'https://login.microsoftonline.com/x', context: () => ctx, loc: s => s === 'body' ? { text: '' } : { count: 0 }, role: () => ({ visible: false }), opener: () => main }, log); return popup ? [main, popup] : [main]; } };
      const r = { page: main, ctx, authStats: {}, noteAuth() {}, isAuthenticated: async () => false, auth: { saved: true, cfg: {}, vault: { load: async () => ({ username: USER, password: PASS }) } } };
      await autoSignIn(r, { timeout: 5000 }).catch(() => {});
      assert.ok(clicks.length >= 1 && clicks.length <= 2, JSON.stringify({ d, clicks }));
      if (clicks.length === 2) { assert.equal(clicks[1].popupOpen, false); assert.ok(clicks[1].at - clicks[0].at >= 1500); }
      if (d !== null && d < 1400) assert.equal(clicks.length, 1, JSON.stringify({ d, clicks }));
    }), { numRuns: runs(80), examples: [[null], [0], [1499]] });
  });
});
