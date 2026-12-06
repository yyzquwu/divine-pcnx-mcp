// Auth area, part 2: the sign-in surface decisions in auth.mjs that can be reached without a browser: the restart of
// the connector's own sign-in (restartOwnSignIn), stale popup cleanup (closeStaleSignInPopups), the opening-overlay
// settle that can lift a held sign-in error (settleOpeningOverlay), the diagnostic sanitizer (dialogShapeRecord), the
// credential origin check, the saved-session routing stop states (autoSignIn -> routeTaskSession on challenge pages) and
// static facts about where values are typed. Pages are scriptable Playwright-shaped fakes (proof-auth-support.mjs); the
// functions under test are the real exports. The in-page functions (surfaceFence, signinErrorDialog, dialogShape) are
// NOT exercised here: the fakes return their documented enums. See invariants-auth.md, "Not covered".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fc, product } from './prop.mjs';
import { restartOwnSignIn, closeStaleSignInPopups, staleSignInPopups, EXTRA_SIGNIN_HOSTS, signinOriginFor, settleOpeningOverlay, dialogShapeRecord, credentialOrigin, autoSignIn, SIGNIN_RESET_GAP_MS, LOGIN_TRANSITION_STUCK_MS } from './auth.mjs';
import { CODES, isRefusal, PERSON_CODES, stopCodeFor } from './auto-reconnect.mjs';
import { DIALOG_SELECTOR, ReportError } from './report.mjs';
import { ENTERPRISE } from './billing-auth.mjs';
import { fakePage, memFs, fakeClock, openGuard, MIN, ACTION_KINDS_THAT_ENTER_OR_PRESS } from './proof-auth-support.mjs';
import { autoSignInFrozen, observeEntry, compareEntry, entrySpec } from './proof-auth-entry-frozen.mjs';

const HOME = 'https://lasapcpcnx.netsmartcloud.com/#/home';
const PINNED = 'user000999@example.test';
const HASH = createHash('sha256').update(PINNED).digest('hex');
// Poll steps explored for settleOpeningOverlay: 3 by default, 4 in a deep run (PCNX_PROOF_DEPTH >= 4).
const SETTLE_STEPS = Math.min(4, Math.max(3, Number(process.env.PCNX_PROOF_DEPTH ?? 3) || 3));
const SRC = readFileSync(new URL('./auth.mjs', import.meta.url), 'utf8');

// ---- restartOwnSignIn: the only automatic page reload ------------------------------------------------------------
// Domain (98,304 cases, all run): ownership flag {none, busy, authPending, passwordSubmission} x another page open x
// on exact Home x isAuthenticated {false, true, throws, false-then-true} x form x Discard x dialog class {none, system
// chooser, Enterprise waiting, Logging-you-in waiting, other benign, sign-in error "expired", other sign-in error,
// non-benign dialog} x Enterprise button visible x taskAuthInvalid mark x last reload {never, 1 min ago, 6 min ago}
// x "Logging you in" first seen {never, 1 min ago, 3 min ago, on another page}. The in-page classifiers are replaced
// by their documented enum results; everything restartOwnSignIn itself decides runs for real.
const DIALOGS = ['none', 'chooser', 'enterprise', 'login', 'benign_other', 'expired', 'error_other', 'plain'];
function restartCase([own, other, home, auth, form, discard, dialog, ent, invalid, lastReload, seen]) {
  const NOW = 10_000_000, log = [];
  let authCalls = 0;
  const surface = {
    url: () => home ? HOME : 'https://lasapcpcnx.netsmartcloud.com/#/clients',
    context: () => ctx,
    loc: sel => sel === DIALOG_SELECTOR ? { count: dialog === 'none' ? 0 : 1 }
      : sel === '#niam-system-code-header' ? { visible: dialog === 'chooser' }
      : sel === '[id^="nxSubmitButton_"]:visible' ? { count: form ? 1 : 0 } : { count: 0 },
    role: (role, name) => role === 'button' && name === ENTERPRISE ? { visible: ent } : role === 'button' && name === 'Discard' ? { visible: discard } : { visible: false },
    evaluate: (fn, arg) => {
      if (fn.name === 'surfaceFence') {
        if (arg === undefined) return ['chooser', 'enterprise', 'login', 'benign_other'].includes(dialog);
        if (arg === 'waiting_phrase') return { enterprise: 'enterprise', login: 'login', benign_other: 'other', chooser: 'other' }[dialog] ?? 'none';
        if (arg === 'mat_waiting_refusal') return [];
      }
      if (fn.name === 'signinErrorDialog') return { expired: 'expired', error_other: 'other' }[dialog] ?? null;
      if (fn.name === 'dialogShape') return { dialogs: 1, first: [{ root: 'div', role: 'dialog', text: 'S3cr3t page text', tags: ['div', 'S3cr3t-tag'] }] };
      throw new Error('unexpected evaluate ' + fn.name);
    },
  };
  const p = fakePage(surface, log), otherPage = fakePage({ url: () => 'about:blank', context: () => ctx, loc: () => ({}), role: () => ({}) }, log);
  const ctx = { pages: () => other ? [p, otherPage] : [p] };
  const runner = {
    page: p, ctx, busy: own === 'busy', authPending: own === 'authPending', passwordSubmission: own === 'passwordSubmission' ? { at: 1 } : null,
    signInPopups: [], authStats: {}, auth: { cfg: {} },
    taskAuthInvalid: invalid ? { context: ctx, anchor: p } : null,
    lastSignInReloadAt: lastReload === 'never' ? undefined : NOW - (lastReload === 'recent' ? 1 : 6) * MIN,
    loginTransitionSeen: seen === 'never' ? null : { page: seen === 'otherpage' ? otherPage : p, at: NOW - (seen === 'recent' ? 1 : 3) * MIN },
    isAuthenticated: async () => { authCalls++; if (auth === 'throws') throw new Error('x'); if (auth === 'true') return true; if (auth === 'flip') return authCalls > 1; return false; },
  };
  return { runner, log, NOW };
}
// The specification, written independently of the code from its comment block (auth.mjs:786-807).
function shouldReload([own, other, home, auth, form, discard, dialog, ent, invalid, lastReload, seen]) {
  if (own !== 'none' || other || !home || auth !== 'false' || form || discard) return false;
  const kind = dialog === 'none' ? (ent ? 'routable' : 'blank') : dialog === 'chooser' ? 'routable' : dialog === 'enterprise' ? 'enterprise_wait' : dialog === 'login' ? 'login_wait'
    : dialog === 'expired' ? (invalid ? 'held' : 'error_expired') : 'held';
  if (kind === 'routable' || kind === 'held') return false;
  if (kind === 'login_wait' && seen !== 'old') return false; // only the same page, seen >= LOGIN_TRANSITION_STUCK_MS ago
  if (lastReload === 'recent') return false;
  return true;
}
const OUTCOMES = new Set(['no_page', 'auth_in_progress', 'other_page', 'not_home_route', 'signed_in_or_unknown', 'form', 'routable', 'dialog', 'signin_error_other', 'login_transition', 'reset_wait', 'changed', 'reloaded', 'unavailable']);
test('INV-AUTH-22 INV-AUTH-23 INV-AUTH-24 | PROVED-EXHAUSTIVE | restartOwnSignIn reloads the page exactly when its specification allows (own page alone, exact Home, verified NOT signed in twice, no form or Discard, only a waiting overlay / blank / resettable expiry error, rate-limited), never while a job, a sign-in or a password submission owns the page, never clicks, types or presses anything, and records only a fixed outcome enum and a sanitized dialog shape', async () => {
  assert.equal(SIGNIN_RESET_GAP_MS, 5 * MIN); assert.equal(LOGIN_TRANSITION_STUCK_MS, 2 * MIN);
  let n = 0, reloads = 0;
  for (const c of product(['none', 'busy', 'authPending', 'passwordSubmission'], [false, true], [true, false], ['false', 'true', 'throws', 'flip'], [false, true], [false, true], DIALOGS, [false, true], [false, true], ['never', 'recent', 'old'], ['never', 'recent', 'old', 'otherpage'])) {
    const { runner, log, NOW } = restartCase(c);
    const out = await restartOwnSignIn(runner, { now: () => NOW });
    const want = shouldReload(c);
    const reloaded = log.some(([k]) => k === 'reload');
    assert.equal(reloaded, want, JSON.stringify(c) + ' -> ' + out.outcome);
    assert.equal(out.reloaded, want);
    assert.ok(!log.some(([k]) => ACTION_KINDS_THAT_ENTER_OR_PRESS.has(k) || k === 'close'), 'no click/fill/type/press/close');
    assert.ok(OUTCOMES.has(out.outcome)); assert.equal(runner.lastSignInRestart.outcome, out.outcome);
    if (c[0] !== 'none') assert.equal(out.outcome, 'auth_in_progress');
    assert.equal(runner.lastSignInReloadAt === NOW, want, 'the rate-limit stamp moves exactly when a reload happens');
    assert.ok(!JSON.stringify(runner.lastSignInRestart).includes('S3cr3t'), 'no page text in the stored restart record');
    n++; reloads += want;
  }
  assert.equal(n, 98304); assert.ok(reloads > 0);
});

// ---- closeStaleSignInPopups: closes only the connector's own prompt-free sign-in popups --------------------------
const ORIGINS = { blank: 'about:blank', netsmart: 'https://auth.netsmartcloud.com/signin', microsoft: 'https://login.microsoftonline.com/common', live: 'https://login.live.com/x', pcnx: HOME, other: 'https://login.microsoftonline.com.example.test/x' };
const IDP = new Set(['netsmart', 'microsoft', 'live']);
const BODIES = ['', 'Redirecting', 'Verify your identity', 'Pick an account', 'Your password is incorrect'];
const FIELDS = ['none', 'password', 'email', 'otp', 'idPinned', 'idOther', 'idEmpty', 'netsmartTextbox', 'button'];
function popupFor(origin, body, fields, ctxRef, log) {
  const sel = s => {
    if (s === 'body') return { text: body };
    if (s.startsWith('input[type="password"]:visible,input[type="email"]:visible')) return { count: ['password', 'email', 'otp'].includes(fields) ? 1 : 0 };
    if (s === '#idp-discovery-username:visible') return fields.startsWith('id') ? { count: 1, value: fields === 'idPinned' ? '  User000999@Example.TEST ' : fields === 'idOther' ? 'someone000998@example.test' : '' } : { count: 0 };
    if (s.startsWith('input:visible,button:visible')) return { count: fields === 'none' ? 0 : 1 };
    return { count: 0 };
  };
  return fakePage({ url: () => ORIGINS[origin], context: () => ctxRef.ctx, loc: sel, role: (r, name) => ({ visible: r === 'textbox' && name === 'Netsmart ID' && (fields === 'netsmartTextbox' || fields.startsWith('id')) }) }, log);
}
// Domain (10,800 single-popup cases + every runner ownership flag): origin (6) x body (5) x fields (9) x the popup is
// listed as the connector's own x it is still in the context x runner flag {none, busy, authPending, passwordSubmission}
// x a pinned hash configured or not (the pinned value is compared case- and space-insensitively).
async function popupCases(check, options = {}) {
  let n = 0;
  for (const c of product(Object.keys(ORIGINS), BODIES, FIELDS, [true, false], [true, false], ['none', 'busy', 'authPending', 'passwordSubmission'], [true, false])) {
    const [origin, body, fields, owned, inCtx, own, pinned] = c;
    const log = [], ref = {}, main = fakePage({ url: () => HOME, context: () => ref.ctx, loc: () => ({}), role: () => ({}) }, log);
    const popup = popupFor(origin, body, fields, ref, log);
    ref.ctx = { pages: () => inCtx ? [main, popup] : [main] };
    const runner = { page: main, ctx: ref.ctx, signInPopups: owned ? [popup] : [], busy: own === 'busy', authPending: own === 'authPending', passwordSubmission: own === 'passwordSubmission' ? {} : null, auth: { cfg: { session_identifier_sha256: pinned ? HASH : undefined } }, authStats: {} };
    const out = await closeStaleSignInPopups(runner, { detail: true, ...options });
    const promptFree = ['', 'Redirecting'].includes(body) && (fields === 'none' || (fields === 'idPinned' && pinned));
    const want = own === 'none' && owned && inCtx && (origin === 'blank' || (IDP.has(origin) && promptFree));
    check({ c, want, closed: popup.isClosed(), out, log });
    n++;
  }
  assert.equal(n, 6 * 5 * 9 * 2 * 2 * 4 * 2);
}
// The oracle's sign-in origins include login.live.com because IDP_ORIGINS (auth.mjs:743) lists it and the comment above
// it (:741-742) says own popups may be left on those hosts. The safety half holds; the liveness half does not (below).
test('INV-AUTH-25 | PROVED-EXHAUSTIVE | closeStaleSignInPopups closes a popup only when the connector opened it, it is still in the dedicated context, it is blank or on a sign-in origin, it shows no person prompt, and no job or sign-in owns the page; it never clicks, types or reloads', async () => {
  await popupCases(({ c, want, closed, out, log }) => {
    if (closed) assert.ok(want, 'closed without permission: ' + JSON.stringify(c));
    assert.equal(out.closed, closed ? 1 : 0);
    assert.ok(!log.some(([k]) => ACTION_KINDS_THAT_ENTER_OR_PRESS.has(k) || k === 'reload'));
  });
});
// DEFECT-AUTH-03 (Dec 3 2026): the extra Microsoft hosts are now EXTRA_SIGNIN_HOSTS entries, each effect switched off by
// default, because there is no evidence yet that this agency's sign-in ever shows them. With the shipped switches the
// login.live.com case below still fails, so this stays pending; the next test shows the effect with popup_cleanup on.
test('INV-AUTH-26 | COUNTEREXAMPLE (default switches) | every prompt-free own popup on a listed sign-in origin (IDP_ORIGINS) is closed, including the pinned prefilled Netsmart ID step (Nov 12 regression)', { todo: 'DEFECT-AUTH-03' }, async () => {
  await popupCases(({ c, want, closed }) => assert.equal(closed, want, JSON.stringify(c)));
});
const switched = (effects, only = null) => Object.freeze(Object.fromEntries(Object.keys(EXTRA_SIGNIN_HOSTS).map(o => [o, Object.freeze({ popup_cleanup: (only === null || only === o) && effects.includes('popup_cleanup'), identity_unresolved: (only === null || only === o) && effects.includes('identity_unresolved') })])));
test('INV-AUTH-26 DEFECT-AUTH-03 | PROVED-EXHAUSTIVE with popup_cleanup switched on (off by default) | every prompt-free own popup on a listed sign-in origin, login.live.com included, is closed, and nothing else changes (INV-AUTH-25 holds over the same domain)', async () => {
  await popupCases(({ c, want, closed, out, log }) => {
    assert.equal(closed, want, JSON.stringify(c));
    assert.equal(out.closed, closed ? 1 : 0);
    assert.ok(!log.some(([k]) => ACTION_KINDS_THAT_ENTER_OR_PRESS.has(k) || k === 'reload'));
  }, { signinHosts: switched(['popup_cleanup']) });
});
test('DEFECT-AUTH-03 | PROVED-EXHAUSTIVE | each switch acts on its own host and its own effect only: with exactly one extra host\'s popup_cleanup on, a prompt-free own popup on that host is closed and one on every other extra host is left; identity_unresolved alone closes nothing; EXTRA_SIGNIN_HOSTS ships with every switch off', async () => {
  for (const o of Object.keys(EXTRA_SIGNIN_HOSTS)) assert.deepEqual(EXTRA_SIGNIN_HOSTS[o], { popup_cleanup: false, identity_unresolved: false });
  assert.deepEqual(Object.keys(EXTRA_SIGNIN_HOSTS), EXTRA_HOSTS);
  assert.ok(Object.isFrozen(EXTRA_SIGNIN_HOSTS) && Object.values(EXTRA_SIGNIN_HOSTS).every(Object.isFrozen));
  for (const [on, effects] of product([null, ...EXTRA_HOSTS], [['popup_cleanup'], ['identity_unresolved'], ['popup_cleanup', 'identity_unresolved'], []])) {
    const hosts = switched(effects, on);
    for (const host of EXTRA_HOSTS) {
      const r = await guardCleanup(closeStaleSignInPopups, [host + '/x', '', 'none', true, true, 'none', false], { detail: true, signinHosts: hosts });
      const want = effects.includes('popup_cleanup') && (on === null || on === host);
      assert.deepEqual([r.closed, r.out], [want, { closed: want ? 1 : 0, left: want ? 0 : 1 }], JSON.stringify({ on, effects, host }));
    }
  }
});
test('INV-AUTH-26b | PROVED-EXHAUSTIVE | the Nov 12 regression stays fixed: an own popup on auth.netsmartcloud.com showing only the pinned prefilled Netsmart ID (any case/space variant) is closed, and with a different, empty or unpinned ID it is left', async () => {
  await popupCases(({ c, want, closed }) => { if (c[0] === 'netsmart' || c[0] === 'microsoft' || c[0] === 'blank' || c[0] === 'pcnx' || c[0] === 'other') assert.equal(closed, want, JSON.stringify(c)); });
});
test('DEFECT-AUTH-03 pin | with the shipped switches (EXTRA_SIGNIN_HOSTS popup_cleanup off), an own, prompt-free sign-in popup on https://login.live.com is not closed, as before', async () => {
  const ref = {}, main = fakePage({ url: () => HOME, context: () => ref.ctx, loc: () => ({}), role: () => ({}) });
  const popup = popupFor('live', '', 'none', ref, []);
  ref.ctx = { pages: () => [main, popup] };
  const out = await closeStaleSignInPopups({ page: main, ctx: ref.ctx, signInPopups: [popup], auth: { cfg: {} }, authStats: {} }, { detail: true });
  assert.deepEqual(out, { closed: 0, left: 1 });
  assert.equal(popup.isClosed(), false);
});
// ---- DEFECT-AUTH-03 guard: today's popup cleanup as the oracle ---------------------------------------------------
// closeStaleSignInPopupsToday is closeStaleSignInPopups at 92c33ea with its private helpers (sessionOrigin, IDP_ORIGINS,
// MFA_TEXT, idpPrompt, visible), verbatim; staleSignInPopups is imported (unchanged). Domain: the INV-AUTH-25 domain with
// the origin widened to every listed host, each extra Microsoft host in three spellings (path, upper case with :443,
// query), plain-http and look-alike hosts. Claim: with EXTRA_SIGNIN_HOSTS as shipped (every switch off), the result, the
// popup's state, every page action and the counters equal today's.
const sessionOriginToday = url => { try { const origin = new URL(url).origin; return ['https://lasapcpcnx.netsmartcloud.com', 'https://auth.netsmartcloud.com', 'https://login.microsoftonline.com'].includes(origin) ? origin : null; } catch { return null; } };
const IDP_ORIGINS_TODAY = ['https://auth.netsmartcloud.com', 'https://login.microsoftonline.com', 'https://login.microsoft.com', 'https://login.live.com', 'https://autologon.microsoftazuread-sso.com', 'https://device.login.microsoftonline.com'];
const MFA_TEXT_TODAY = /Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator|Okta Verify|push notification|Send push|Push sent|verify it.?s you|Verify with |security question|one.time (pass)?code/i;
const visibleToday = loc => loc.isVisible().catch(() => false);
async function idpPromptToday(p,identifierHash=''){
  const body=await p.locator('body').innerText({timeout:1000});
  if(MFA_TEXT_TODAY.test(body)||/Pick an account|Choose an account|Stay signed in\?|password is incorrect|incorrect password|account.*locked|too many.*attempts/i.test(body))return true;
  if(await p.locator('input[type="password"]:visible,input[type="email"]:visible,input[autocomplete="one-time-code"]:visible').count())return true;
  const ids=p.locator('#idp-discovery-username:visible'),n=await ids.count();
  if(n>1)return true;
  if(n===1){
    const value=(await ids.inputValue({timeout:1000})).trim().toLowerCase();
    return !(/^[a-f0-9]{64}$/.test(identifierHash)&&value&&createHash('sha256').update(value).digest('hex')===identifierHash);
  }
  if(await visibleToday(p.getByRole('textbox',{name:'Netsmart ID',exact:false})))return true;
  return (await p.locator('input:visible,button:visible,select:visible,textarea:visible,[role="button"]:visible,[contenteditable="true"]:visible,iframe:visible').count())>0;
}
async function closeStaleSignInPopupsToday(runner,{detail=false}={}){
  const out={closed:0,left:0};
  if(!runner||runner.busy||runner.authPending||runner.passwordSubmission)return detail?{...out,left:staleSignInPopups(runner).length}:0;
  const hash=runner.auth?.cfg?.session_identifier_sha256||'';
  for(const p of staleSignInPopups(runner)){
    let url;try{url=p.url();}catch{out.left++;continue;}
    if(url!=='about:blank'&&!IDP_ORIGINS_TODAY.includes(sessionOriginToday(url))){out.left++;continue;}
    try{if(url!=='about:blank'&&await idpPromptToday(p,hash)){out.left++;continue;}}catch{out.left++;continue;}
    try{await p.close();if(p.isClosed())out.closed++;else out.left++;}catch{out.left++;}
  }
  runner.signInPopups=(runner.signInPopups||[]).filter(p=>!p.isClosed());
  if(out.closed&&runner.authStats)runner.authStats.stale_signin_popups_closed=(runner.authStats.stale_signin_popups_closed||0)+out.closed;
  return detail?out:out.closed;
}
const EXTRA_HOSTS = ['https://login.microsoft.com', 'https://login.live.com', 'https://autologon.microsoftazuread-sso.com', 'https://device.login.microsoftonline.com'];
const GUARD_URLS = ['about:blank', HOME, 'https://auth.netsmartcloud.com/signin', 'https://login.microsoftonline.com/common', 'HTTPS://LOGIN.MICROSOFTONLINE.COM:443/x',
  ...EXTRA_HOSTS.flatMap(o => [o + '/x', o.toUpperCase() + ':443/common/oauth2', o + '/?client=000999']),
  'http://login.live.com/x', 'https://login.live.com.example.test/x', 'https://login.microsoftonline.com.example.test/x', 'https://evil.example.test/login.live.com', 'https://login.live.com:8443/x', 'not a url', ''];
function guardPopup(url, body, fields, ctxRef, log) {
  const sel = s => {
    if (s === 'body') return { text: body };
    if (s.startsWith('input[type="password"]:visible,input[type="email"]:visible')) return { count: ['password', 'email', 'otp'].includes(fields) ? 1 : 0 };
    if (s === '#idp-discovery-username:visible') return fields.startsWith('id') ? { count: 1, value: fields === 'idPinned' ? '  User000999@Example.TEST ' : fields === 'idOther' ? 'someone000998@example.test' : '' } : { count: 0 };
    if (s.startsWith('input:visible,button:visible')) return { count: fields === 'none' ? 0 : 1 };
    return { count: 0 };
  };
  return fakePage({ url: () => url, context: () => ctxRef.ctx, loc: sel, role: (r, name) => ({ visible: r === 'textbox' && name === 'Netsmart ID' && (fields === 'netsmartTextbox' || fields.startsWith('id')) }) }, log);
}
async function guardCleanup(fn, [url, body, fields, owned, inCtx, own, pinned], options) {
  const log = [], ref = {}, main = fakePage({ url: () => HOME, context: () => ref.ctx, loc: () => ({}), role: () => ({}) }, log);
  const popup = guardPopup(url, body, fields, ref, log);
  ref.ctx = { pages: () => inCtx ? [main, popup] : [main] };
  const runner = { page: main, ctx: ref.ctx, signInPopups: owned ? [popup] : [], busy: own === 'busy', authPending: own === 'authPending', passwordSubmission: own === 'passwordSubmission' ? {} : null, auth: { cfg: { session_identifier_sha256: pinned ? HASH : undefined } }, authStats: {} };
  const out = await fn(runner, options);
  return { out, closed: popup.isClosed(), log, stats: runner.authStats, kept: runner.signInPopups.length };
}
const guardDomain = () => product(GUARD_URLS, BODIES, FIELDS, [true, false], [true, false], ['none', 'busy', 'authPending', 'passwordSubmission'], [true, false]);
test('DEFECT-AUTH-03 guard | with EXTRA_SIGNIN_HOSTS as shipped (every switch off), closeStaleSignInPopups decides exactly as today\'s (frozen copy) for every popup origin, spelling, body, field, ownership, context, runner flag and pin, with or without detail', async () => {
  let n = 0;
  for (const c of guardDomain()) {
    for (const detail of [true, false]) {
      assert.deepEqual(await guardCleanup(closeStaleSignInPopups, c, { detail }), await guardCleanup(closeStaleSignInPopupsToday, c, { detail }), JSON.stringify({ c, detail }));
      n++;
    }
  }
  assert.equal(n, GUARD_URLS.length * 5 * 9 * 2 * 2 * 4 * 2 * 2);
});
// staleSignInPopups (auth.mjs:766-769) filters p !== runner.page.
test('INV-AUTH-26c | PROVED-BY-ARGUMENT | the main page is never treated as a stale sign-in popup, even when listed', () => {
  // The main page is never a stale popup, even when listed.
  // The main page is never a stale popup, even when listed.
  const ref = {}, main = fakePage({ url: () => 'about:blank', context: () => ref.ctx, loc: () => ({}), role: () => ({}) });
  ref.ctx = { pages: () => [main] };
  assert.deepEqual(staleSignInPopups({ page: main, ctx: ref.ctx, signInPopups: [main] }), []);
});

// ---- settleOpeningOverlay: the only path in these files that turns a held sign-in error into "no hold" ------------
// It may return null (hold lifted) only after the page showed no dialog, no modal, and the review check passed on two
// consecutive polls, followed by a final read with no dialog. Domain: initial read in {enterprise, login, none, other}
// x every sequence of up to SETTLE_STEPS poll steps, each step (modal: none / another error) x (read: waiting / none / other) x
// (review resolved: yes / no); after the script the window is no longer owned. Default 3 steps: 4 x (1+12+144+1728) =
// 7,540 runs; deep run 4 steps: 90,484 runs.
// The 250 ms poll is replaced by setImmediate (setTimeout(fn, 0) is mapped; the 8 s overall bound stays a real timer).
test('INV-AUTH-27 | PROVED-BOUNDED | settleOpeningOverlay lifts a held sign-in error only after two consecutive clean polls with the review resolved and a final clean read; a held code outside its list, or any other modal, is never lifted', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 0 ? (setImmediate(fn, ...a), { fake: true, unref() {}, ref() {} }) : realSetTimeout(fn, ms, ...a);
  const realClear = globalThis.clearTimeout;
  globalThis.clearTimeout = t => { if (!t?.fake) realClear(t); };
  try {
    const symbols = [...product([null, 'X'], ['enterprise', 'none', 'other'], [true, false])];
    const scripts = [[]];
    for (let len = 1; len <= SETTLE_STEPS; len++) for (const s of product(...Array(len).fill(symbols))) scripts.push(s);
    let runs = 0, lifted = 0;
    for (const [first, script] of product(['enterprise', 'login', 'none', 'other'], scripts)) {
      const trace = [], reads = [first, ...script.map(s => s[1])];
      let step = 0, readIdx = 0, modalIdx = 0, resolvedIdx = 0;
      const page = fakePage({ url: () => HOME, context: () => ctx, loc: () => ({}), role: () => ({}), evaluate: (fn, arg) => { const v = readIdx < reads.length ? reads[readIdx++] : 'enterprise'; trace.push(['read', v]); return v; } });
      const ctx = { pages: () => [page] };
      const held = new ReportError('UNEXPECTED_OPEN_FORM', 'held', 409);
      const r = {
        page, ctx, openingOverlayPollMs: 0, openingOverlayWaitMs: 60000,
        modalError: async () => { const s = script[modalIdx++]; const m = s?.[0] === 'X' ? new ReportError('SOME_OTHER_DIALOG', 'x', 409) : null; trace.push(['modal', m ? 'X' : null]); return m; },
        reportReviewResolved: async () => { const v = script[resolvedIdx++]?.[2] ?? false; trace.push(['resolved', v]); return v; },
      };
      const out = await settleOpeningOverlay(r, held, { canContinue: () => modalIdx <= script.length && readIdx <= reads.length });
      if (out === null) {
        lifted++;
        const tail = trace.slice(-7).map(x => x.join(':')).join(' ');
        assert.equal(tail, 'modal: read:none resolved:true modal: read:none resolved:true read:none', `lifted without proof: ${JSON.stringify([first, script])}`);
      } else assert.ok(out === held || out.code === 'SOME_OTHER_DIALOG' || out.code === 'UNEXPECTED_OPEN_FORM');
      assert.ok(!page.log.some(([k]) => ACTION_KINDS_THAT_ENTER_OR_PRESS.has(k) || k === 'reload'));
      runs++;
    }
    assert.equal(runs, 4 * scripts.length); assert.ok(lifted > 0, 'the lifting path is reachable');
    // A held code outside the list is returned untouched without reading the page.
    for (const code of ['SIGN_IN_HOLD', 'WORKER_REVIEW_REQUIRED', 'REVIEW_HOLD', undefined]) {
      const held = code ? new ReportError(code, 'x', 409) : null;
      const page = fakePage({ url: () => HOME, context: () => ({ pages: () => [page] }), loc: () => ({}), role: () => ({}), evaluate: () => { throw new Error('must not read'); } });
      assert.equal(await settleOpeningOverlay({ page, ctx: { pages: () => [page] }, modalError: async () => null, reportReviewResolved: async () => true }, held), held);
    }
  } finally { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClear; }
});

// ---- diagnostics sanitizer --------------------------------------------------------------------------------------
// Argument: dialogShapeRecord (auth.mjs:358-370) builds its output only from (a) membership tests against fixed lists
// (SHAPE_ENUMS, SHAPE_VOCAB) returning the list's own constant, (b) capCount, which returns an integer in [-1, max],
// (c) booleans from `=== true`, and (d) vocabList, which keeps only strings that are in the fixed list or are the
// constants 'custom'/'other'. No input string reaches the output unless it equals a fixed constant.
test('INV-AUTH-28 | PROVED-BY-ARGUMENT | dialogShapeRecord never passes page text through: for any input its output holds only fixed-vocabulary strings, booleans and capped integers', () => {
  const secret = fc.string({ minLength: 1 }).map(s => 'S3cr3t' + s);
  const shapeish = fc.record({ root: fc.oneof(secret, fc.constantFrom('div', 'dialog')), role: fc.oneof(secret, fc.constant('dialog')), text: fc.oneof(secret, fc.constant('waiting')), tags: fc.array(fc.oneof(secret, fc.constantFrom('div', 'custom'))), roles: fc.array(fc.oneof(secret, fc.constant('button'))), waiting_label: fc.anything(), controls: fc.anything(), nodes: fc.oneof(fc.integer(), fc.double(), secret) }, { requiredKeys: [] });
  fc.assert(fc.property(fc.oneof(fc.anything(), fc.record({ dialogs: fc.anything(), first: fc.array(fc.oneof(shapeish, fc.anything()), { maxLength: 5 }) })), fc.oneof(fc.anything(), fc.array(fc.oneof(secret, fc.constantFrom('none', 'tag')))), (raw, refusals) => {
    const out = dialogShapeRecord(raw, refusals), text = JSON.stringify(out);
    assert.ok(!text.includes('S3cr3t'));
    const walk = v => { if (Array.isArray(v)) return v.forEach(walk); if (v && typeof v === 'object') return Object.values(v).forEach(walk); assert.ok(v === null || typeof v === 'boolean' || (Number.isInteger(v) && v >= -1 && v <= 99) || (typeof v === 'string' && /^[a-z_-]{1,24}$/.test(v)), `unexpected leaf ${v}`); };
    walk(out);
    assert.ok(out.first.length <= 3);
  }));
});
test('INV-AUTH-29 | TESTED | dialogShapeRecord is idempotent: sanitizing its own output (with its own refusal column) gives the same record', () => {
  fc.assert(fc.property(fc.anything(), fc.anything(), (raw, refusals) => {
    const once = dialogShapeRecord(raw, refusals);
    if (once.dialogs === -1 && !Array.isArray(raw?.first)) return;
    assert.deepEqual(dialogShapeRecord(once, once.first.map(f => f.mat_waiting_refusal)), once);
  }));
});

// ---- the credential origin --------------------------------------------------------------------------------------
// Argument: credentialOrigin (auth.mjs:9-11) is `new URL(url).origin === 'https://login.microsoftonline.com'`, false on a
// parse error. WHATWG origin serialisation lowercases the host, drops the default port and userinfo, so the check is
// exactly "scheme https, host login.microsoftonline.com, port 443 or none".
test('INV-AUTH-30 | PROVED-BY-ARGUMENT | the saved credential is eligible only for the exact HTTPS origin login.microsoftonline.com: look-alike hosts, userinfo tricks, other ports, http, and unparsable URLs are refused', () => {
  const tricky = ['https://login.microsoftonline.com.evil.test/', 'https://login.microsoftonline.com@evil.test/', 'https://evil.test/https://login.microsoftonline.com', 'http://login.microsoftonline.com/', 'https://login.microsoftonline.com:444/', 'https://login.microsoftonline.co/', 'https://xn--login-microsoftonline-com.test/', 'login.microsoftonline.com', '', 'javascript:alert(1)', 'https://auth.netsmartcloud.com/', HOME, 'https://login.microsoft.com/'];
  for (const u of tricky) assert.equal(credentialOrigin(u), false, u);
  for (const u of ['https://login.microsoftonline.com/', 'https://LOGIN.microsoftonline.COM/common?x=1', 'https://login.microsoftonline.com:443/a', 'https://user@login.microsoftonline.com/']) assert.equal(credentialOrigin(u), true, u);
  fc.assert(fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), fc.string(), (u, junk) => {
    let expected; try { const x = new URL(u); expected = x.protocol === 'https:' && x.hostname === 'login.microsoftonline.com' && (x.port === '' || x.port === '443'); } catch { expected = false; }
    assert.equal(credentialOrigin(u), expected);
    assert.equal(credentialOrigin(junk), (() => { try { return new URL(junk).origin === 'https://login.microsoftonline.com'; } catch { return false; } })());
  }), { numRuns: Math.min(2000, Math.max(50, Math.floor(Number(process.env.PCNX_PROP_RUNS ?? 200) / 4))) });
});

// ---- saved-session routing: every challenge stops it without typing ------------------------------------------------
// Domain: the eight surface classes the router distinguishes on its owned page (Netsmart: verification text, password
// box, Netsmart ID holding another identifier, Netsmart ID empty; Microsoft: verification text, email box, account
// picker; PCNX Home with nothing routable), through the real autoSignIn -> routingAttempt -> gateRoute -> routeTaskSession
// with a real guard. Not covered: the pinned-ID Next action itself (it needs the in-page capture bridge).
const CHALLENGES = {
  netsmart_mfa: [{ url: 'https://auth.netsmartcloud.com/x', body: 'Okta Verify: Send push' }, 'mfa_required'],
  netsmart_password: [{ url: 'https://auth.netsmartcloud.com/x', password: true }, 'credentials_required'],
  netsmart_other_id: [{ url: 'https://auth.netsmartcloud.com/x', idbox: 'someone000998@example.test' }, 'identifier_required'],
  netsmart_empty_id: [{ url: 'https://auth.netsmartcloud.com/x', idbox: '' }, 'identifier_required'],
  microsoft_mfa: [{ url: 'https://login.microsoftonline.com/x', body: 'Approve sign in request' }, 'mfa_required'],
  microsoft_email: [{ url: 'https://login.microsoftonline.com/x', email: true }, 'credentials_required'],
  microsoft_picker: [{ url: 'https://login.microsoftonline.com/x', body: 'Pick an account' }, 'account_prompt'],
  pcnx_nothing: [{ url: HOME }, 'timeout'],
};
function challengePage(f, log) {
  const ctx = { pages: () => [page] };
  const page = fakePage({
    url: () => f.url, context: () => ctx,
    loc: s => s === 'body' ? { text: f.body ?? '' } : s.startsWith('input[type="password"]:visible,input[autocomplete') ? { count: f.password ? 1 : 0 } : s.startsWith('input[type="email"]:visible') ? { count: f.email || f.password ? 1 : 0 } : s === '#idp-discovery-username' ? { value: f.idbox ?? '' } : { count: 0 },
    role: (r, name) => ({ visible: r === 'textbox' && name === 'Netsmart ID' && f.idbox !== undefined }),
  }, log);
  return { page, ctx };
}
test('INV-AUTH-31 INV-AUTH-32 | PROVED-EXHAUSTIVE | saved-session routing stops on every challenge class without clicking, filling, typing or pressing anything; the stop reason sets needs_person exactly for person challenges, authPending exactly for watch-only ones, and the status message is the fixed template with the reason enum', async () => {
  for (const [name, [f, reason]] of Object.entries(CHALLENGES)) {
    const log = [], { page, ctx } = challengePage(f, log), fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
    const runner = { page, ctx, autoReconnect: g, auth: { cfg: { session_identifier_sha256: HASH }, vault: new Proxy({}, { get() { throw new Error('vault touched'); } }) }, isAuthenticated: async () => false };
    await autoSignIn(runner, { timeout: 250 });
    assert.ok(!log.some(([k]) => ACTION_KINDS_THAT_ENTER_OR_PRESS.has(k)), `${name}: ${JSON.stringify(log)}`);
    assert.equal(runner.authMessage, `Saved-session routing stopped (${reason}). No password was entered.`, name);
    assert.equal(runner.authPending, reason === 'mfa_required' || reason === 'identity_unresolved', name);
    const s = g.snapshot(), code = stopCodeFor(reason);
    assert.equal(s.consecutive_failures, 1, name); assert.equal(s.last_failure_code, code, name);
    assert.equal(s.person_needed, PERSON_CODES.has(code) ? code : null, name);
    assert.equal(s.in_flight, false);
  }
});
test('INV-AUTH-33 | PROVED-EXHAUSTIVE | with saved-session routing configured, autoSignIn does nothing at all (no page read, no reservation) while a password submission or a pending verification is outstanding (domain: passwordSubmission x authPending)', async () => {
  for (const [ps, pending] of product([null, { at: 1 }], [false, true])) {
    const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
    const trap = new Proxy({}, { get() { throw new Error('page touched'); } });
    const runner = { page: trap, ctx: trap, autoReconnect: g, passwordSubmission: ps, authPending: pending, auth: { cfg: { session_identifier_sha256: HASH } }, isAuthenticated: async () => false };
    if (ps || pending) { assert.equal(await autoSignIn(runner), undefined); assert.equal(g.snapshot().attempts_today, 0); }
  }
});
test('INV-AUTH-34 | PROVED-BY-ARGUMENT | with a guard installed and no pinned identifier, the legacy credential loop refuses before reading the vault or touching the page', async () => {
  // auth.mjs:934-937: `if (guardFor(runner) || !routingExempt()) throw SESSION_IDENTIFIER_REQUIRED` precedes every vault
  // and page access in signInRouted (the first is ready() at :941). This file never enables the test exemption.
  const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
  const trap = new Proxy({}, { get() { throw new Error('touched'); } });
  const runner = { page: trap, ctx: trap, autoReconnect: g, auth: { saved: true, cfg: {}, vault: trap }, isAuthenticated: async () => false };
  await assert.rejects(autoSignIn(runner), e => e.code === 'SESSION_IDENTIFIER_REQUIRED');
  assert.equal(g.snapshot().consecutive_failures, 1, 'the refused attempt still counts as one failure');
  assert.ok(!/password|@/.test(runner.authMessage));
});
// Guard for the removal of the legacy loop (Dec 5 2026), production setting: no test exemption in this file. The oracle is
// a frozen copy of the entry decision as it was at 394e43c (proof-auth-entry-frozen.mjs). Domain: auth absent, null,
// empty, without cfg or with cfg; the pin absent or any falsy or truthy value (strings, numbers, NaN, arrays, objects);
// other cfg keys; saved true, false or missing; a password submission and authPending of every truthiness; the guard on
// the runner, installed process-wide, both or none; 1-3 consecutive calls with the clock moved 0-180 minutes before
// each, each unscoped or inside a routing attempt as Runner.signIn makes it; five option shapes; isAuthenticated false,
// true or throwing. Page, context and vault are traps. Every call must give exactly what the frozen copy gives:
// result or error (code, name, message, own keys), runner fields, every trap access, isAuthenticated calls, and the
// guard's state and files. Without the exemption the frozen copy never reaches the legacy loop, so nothing may differ.
test('LEGACY-LOOP-REMOVED guard (production) | PROVED-BOUNDED | Dec 5 2026 | without the test exemption the sign-in entry gives exactly what it gave before the legacy loop was removed, call by call, over every runner, pin, guard placement, scope and call sequence in the domain; every call without a pin is refused with SESSION_IDENTIFIER_REQUIRED and the same message, touching neither page nor vault', async () => {
  let refused = 0, pinned = 0, n = 0;
  await fc.assert(fc.asyncProperty(entrySpec, async spec => {
    const frozen = await observeEntry(autoSignInFrozen, spec), current = await observeEntry(autoSignIn, spec);
    assert.equal(compareEntry(frozen, current, assert, JSON.stringify(spec)), 0, 'no frozen call reached the legacy loop');
    for (const o of current) {
      n++;
      if (o.code === 'SESSION_IDENTIFIER_REQUIRED') { refused++; assert.deepEqual(o.touches, []); }
      if (o.touches.some(t => t.startsWith('vault'))) assert.fail('the vault was touched');
      if (o.touches.length) pinned++;
    }
  }), { numRuns: Math.max(300, Number(process.env.PCNX_PROP_RUNS ?? 200) * 3) });
  assert.ok(refused > 0 && pinned > 0, `both the refusal and the pinned route are reached (${refused} refused, ${pinned} routed, ${n} calls)`);
});

// ---- static facts about where values can be typed ------------------------------------------------------------------
// These are arguments checked against the source text: function bodies are cut at the next top-level "}" line, which
// matches this file's layout (each of these functions ends with a bare "}" in column 0).
const body = name => { const i = SRC.search(new RegExp(`(?:async )?function ${name}\\(`)); assert.ok(i >= 0, name); return SRC.slice(i, SRC.indexOf('\n}\n', i) + 2); };
test('INV-AUTH-35 | PROVED-BY-ARGUMENT | the unattended paths (routeTaskSession, settleOpeningOverlay, restartOwnSignIn, closeStaleSignInPopups, idpPrompt) never fill, type, press or read the vault; the only fills in auth.mjs are the three in the legacy loop (signInRouted)', () => {
  for (const f of ['routeTaskSession', 'settleOpeningOverlay', 'restartOwnSignIn', 'closeStaleSignInPopups', 'idpPrompt']) {
    const b = body(f);
    assert.ok(!/\.fill\(|\.type\(|\.press\(|keyboard|insertText|setInputFiles|vault|creds|\.password\b/.test(b), f);
  }
  const fills = [...SRC.matchAll(/\.fill\(([^)]*)\)/g)].map(m => m[1]);
  assert.deepEqual(fills, ['creds.username', 'creds.username', 'creds.password']);
  const legacy = body('signInRouted');
  assert.equal([...legacy.matchAll(/\.fill\(/g)].length, 3);
  assert.equal([...SRC.matchAll(/creds\.password/g)].length, 2, 'the password is read once for a type check and once for the fill');
});
test('INV-AUTH-36 | PROVED-BY-ARGUMENT | no status message, log line or thrown message in the auth files can carry a credential: every authMessage is a fixed string or the reason template, there is no console output, and vault/worker errors are fixed strings', () => {
  const assigns = [...SRC.matchAll(/authMessage\s*=\s*('(?:[^'\\]|\\.)*'|`[^`]*`|[^;]*);/g)].map(m => m[1].trim());
  assert.ok(assigns.length >= 10);
  for (const a of assigns) assert.ok(/^'[^'${}]*'$/.test(a) || a === "''" || a === '`Saved-session routing stopped (${result.reason}). No password was entered.`', a);
  for (const f of ['auth.mjs', 'auto-reconnect.mjs', 'vault.mjs', 'vault-worker.mjs']) {
    const s = readFileSync(new URL('./' + f, import.meta.url), 'utf8');
    assert.ok(!/console\.(log|error|warn|info|debug)/.test(s), f);
  }
  for (const f of ['vault.mjs', 'vault-worker.mjs']) {
    const s = readFileSync(new URL('./' + f, import.meta.url), 'utf8');
    for (const m of s.matchAll(/(?:new )?Error\(([^)]*)\)/g)) assert.ok(m[1] === '' || m[1] === 'message' || /^'[^'${}]*'$/.test(m[1].trim()), `${f}: ${m[0]}`);
  }
  // Error messages thrown by the legacy loop are fixed too.
  for (const m of body('signInRouted').matchAll(/new Error\(([^)]*)\)/g)) assert.ok(/^'[^'${}]*'$/.test(m[1]) || m[1] === 'runner.authMessage', m[0]);
});

// ---- DEFECT-AUTH-03 guard: the origin rule itself ------------------------------------------------------------------
// signinOriginFor is the one rule behind popup cleanup and identity_unresolved. With the shipped switches it must equal
// today's test, IDP_ORIGINS_TODAY.includes(sessionOriginToday(url)), for every string; with every switch on it adds
// exactly the four extra hosts (any spelling the URL parser maps to those origins) and nothing else.
const urlArb = fc.oneof(
  fc.webUrl({ withQueryParameters: true, withFragments: true }),
  fc.string(),
  fc.tuple(fc.constantFrom(...EXTRA_HOSTS, ...IDP_ORIGINS_TODAY, 'https://lasapcpcnx.netsmartcloud.com', 'http://login.live.com', 'https://login.live.com.example.test', 'https://xlogin.live.com', 'https://login.live.co'),
    fc.constantFrom('', '/', '/x', ':443/x', ':8443/x', '/?a=1#b', '.', '@evil.example.test/x'), fc.boolean())
    .map(([o, tail, upper]) => (upper ? o.toUpperCase() : o) + tail),
  fc.constantFrom('about:blank', '', 'https://user:pw@login.live.com/x', 'https://login.live.com./x', 'https://LOGIN.live.com', 'https://xn--login-live.com/x'));
test('DEFECT-AUTH-03 guard | PROVED-BOUNDED | signinOriginFor with the shipped switches equals today\'s origin test for any string, for both effects; with all switches on it differs exactly on the four extra hosts', () => {
  const ALL_ON = Object.fromEntries(EXTRA_HOSTS.map(o => [o, { popup_cleanup: true, identity_unresolved: true }]));
  fc.assert(fc.property(urlArb, url => {
    const today = IDP_ORIGINS_TODAY.includes(sessionOriginToday(url));
    for (const effect of ['popup_cleanup', 'identity_unresolved']) {
      assert.equal(signinOriginFor(url, effect), today, JSON.stringify({ url, effect }));
      let origin = null; try { origin = new URL(url).origin; } catch {}
      const extra = EXTRA_HOSTS.includes(origin);
      assert.equal(signinOriginFor(url, effect, ALL_ON), today || extra, JSON.stringify({ url, effect }));
      if (extra) assert.equal(today, false, 'today none of the extra hosts counted: ' + url);
    }
  }), { numRuns: 20000 });
  for (const url of GUARD_URLS) for (const effect of ['popup_cleanup', 'identity_unresolved']) assert.equal(signinOriginFor(url, effect), IDP_ORIGINS_TODAY.includes(sessionOriginToday(url)), url);
});
