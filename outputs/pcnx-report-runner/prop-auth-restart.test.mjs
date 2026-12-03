// Auth bug properties, part 2: restarting the connector's own sign-in (restartOwnSignIn, closeStaleSignInPopups) and the
// opening-overlay settle (settleOpeningOverlay). The real functions run on synthetic pages (prop-auth-support.mjs) whose
// in-page classifiers are the REAL surfaceFence / signinErrorDialog. The single-call reload decision is proved
// exhaustively in proof-auth-surface.test.mjs (INV-AUTH-22..25); the properties here are about sequences, timelines,
// interleavings and prompt wording, which that proof does not cover.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { restartOwnSignIn, settleOpeningOverlay, SIGNIN_RESET_GAP_MS, LOGIN_TRANSITION_STUCK_MS } from './auth.mjs';
import { ReportError } from './report.mjs';
import { fakePage } from './proof-auth-support.mjs';
import { h, FakeContext, FakePage, HOME, NETSMART_URL, MICROSOFT_URL, matOverlay, errorModal, loginButton, chooser, netsmartIdBody } from './prop-auth-support.mjs';
import { createHash } from 'node:crypto';

const MIN = 60000;
const expiredBody = () => [errorModal()];
const enterpriseWait = () => [matOverlay('Enterprise authentication in progress...')];
const loginWait = () => [matOverlay('Logging you in...')];

// ---- B-DOC-006: the reset is rate-limited on the monotonic clock -------------------------------------------------
// Calls at monotonic times t1 < t2 < ...; the modal comes back after every reload. Steps are biased to the gap +-1 ms.
const step = fc.oneof(fc.integer({ min: 1000, max: 10 * MIN }), fc.constantFrom(SIGNIN_RESET_GAP_MS - 1, SIGNIN_RESET_GAP_MS, SIGNIN_RESET_GAP_MS + 1, 1));
test('B-DOC-006 | over any sequence of restart calls on a page whose expiry modal keeps coming back, consecutive reloads are at least SIGNIN_RESET_GAP_MS apart on the monotonic clock, every call in between reports reset_wait and changes nothing, and the wall clock has no effect (the default clock is the guard\'s monotonic clock)', async () => {
  const realNow = Date.now;
  try {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), fc.array(fc.integer({ min: -3e9, max: 3e9 }), { minLength: 12, maxLength: 12 }), fc.boolean(), async (steps, wallJumps, viaGuard) => {
      const ctx = new FakeContext(), page = new FakePage(ctx, HOME, expiredBody());
      page.reloadBody = expiredBody;
      let mono = 5 * MIN;
      const runner = { page, ctx, isAuthenticated: async () => false, signInPopups: [], authStats: {}, autoReconnect: viaGuard ? { monotonic: () => mono } : undefined };
      let lastReload = null;
      for (const [i, s] of steps.entries()) {
        mono += s;
        Date.now = () => realNow() + wallJumps[i]; // wall-clock moves must not matter
        const out = await restartOwnSignIn(runner, viaGuard ? {} : { now: () => mono });
        const allowed = lastReload === null || mono - lastReload >= SIGNIN_RESET_GAP_MS;
        assert.equal(out.reloaded, allowed, JSON.stringify({ steps, i }));
        assert.equal(out.outcome, allowed ? 'reloaded' : 'reset_wait');
        if (out.reloaded) { if (lastReload !== null) assert.ok(mono - lastReload >= SIGNIN_RESET_GAP_MS); lastReload = mono; }
      }
      assert.equal(page.reloads, runner.authStats.signin_error_resets ?? 0);
    }), { examples: [[[1, SIGNIN_RESET_GAP_MS - 1, 1], Array(12).fill(0), false]] });
  } finally { Date.now = realNow; }
});

// ---- B-DOC-007: "Logging you in..." is reloaded only when stuck on the same page ---------------------------------
// A timeline of calls; at each call the runner's page is A or B (a relaunch replaces the page), and that page shows one
// of: the Logging-you-in overlay, the same with the system chooser, the Enterprise overlay, nothing routable (blank). A
// model of the documented rule predicts every outcome.
test('B-DOC-007 | over any timeline, a "Logging you in..." page is reloaded only after the same page has shown it at every restart call since a sighting at least LOGIN_TRANSITION_STUCK_MS earlier; another page or any other state forgets the sighting; with the system chooser visible it is routable, never reloaded', async () => {
  const event = fc.record({ dt: fc.oneof(fc.integer({ min: 1, max: 3 * MIN }), fc.constantFrom(LOGIN_TRANSITION_STUCK_MS - 1, LOGIN_TRANSITION_STUCK_MS, 1)), page: fc.constantFrom('A', 'B'), state: fc.constantFrom('login', 'login', 'loginChooser', 'enterprise', 'blank') });
  await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 10 }), async events => {
    const ctx = new FakeContext();
    const body = s => s === 'login' ? loginWait() : s === 'loginChooser' ? [chooser(), ...loginWait()] : s === 'enterprise' ? enterpriseWait() : [];
    const pages = { A: new FakePage(ctx, HOME, []), B: new FakePage(ctx, HOME, []) };
    ctx.list = []; // each call shows only the runner's current page in the context
    const runner = { page: null, ctx: { pages: () => [runner.page] }, isAuthenticated: async () => false, signInPopups: [], authStats: {} };
    let now = 0, seen = null, lastReload = null;
    for (const e of events) {
      now += e.dt;
      const p = pages[e.page]; p.navigate(HOME, body(e.state)); runner.page = p;
      const out = await restartOwnSignIn(runner, { now: () => now });
      // Model.
      let want;
      const gapOk = lastReload === null || now - lastReload >= SIGNIN_RESET_GAP_MS;
      if (e.state === 'loginChooser') { want = 'routable'; seen = null; }
      else if (e.state === 'blank') { want = gapOk ? 'reloaded' : 'reset_wait'; seen = null; }
      else if (e.state === 'enterprise') { want = gapOk ? 'reloaded' : 'reset_wait'; seen = null; }
      else if (!seen || seen.page !== e.page) { want = 'login_transition'; seen = { page: e.page, at: now }; }
      else if (now - seen.at < LOGIN_TRANSITION_STUCK_MS) want = 'login_transition';
      else if (!gapOk) want = 'reset_wait';
      else { want = 'reloaded'; seen = null; }
      if (want === 'reloaded') lastReload = now;
      assert.equal(out.outcome, want, JSON.stringify({ events, at: now, e }));
    }
  }), { examples: [[[{ dt: 1, page: 'A', state: 'login' }, { dt: LOGIN_TRANSITION_STUCK_MS - 1, page: 'A', state: 'login' }, { dt: 1, page: 'A', state: 'login' }]], [[{ dt: 1, page: 'A', state: 'login' }, { dt: 3 * MIN, page: 'B', state: 'login' }]]] });
});

// ---- B-DOC-008: the last check before the reload --------------------------------------------------------------------
// One mutation lands at a chosen asynchronous read (page.evaluate, any locator read, or isAuthenticated) inside
// restartOwnSignIn. Domain: start state {expiry modal, Enterprise overlay} x 7 mutations x every read index of the
// unmutated run (exhaustive), plus random pairs of mutations. Oracle: a reload is allowed only if the page, as it is when the
// reload is issued, still satisfies the reload rule; there is no read between the final check and the reload, so a
// mutation at or before the last read must be seen.
const MUTATE = {
  authenticated: s => { s.auth = true; },
  form: s => { s.page.document.body.append(h('div', { id: 'nxSubmitButton_1' }, 'Save')); },
  discard: s => { s.page.document.body.append(h('button', {}, 'Discard')); },
  offHome: s => { s.page.currentUrl = 'https://lasapcpcnx.netsmartcloud.com/#/clients'; },
  extraPage: s => { s.extra = true; },
  replaceDialog: s => { s.page.navigate(HOME, [h('div', { role: 'dialog' }, 'Unsaved changes')]); },
  taskAuthInvalid: s => { s.runner.taskAuthInvalid = { context: s.ctx, anchor: s.page }; },
};
function restartScenario(start, mutations) {
  const ctx = new FakeContext(), page = new FakePage(ctx, HOME, start === 'expired' ? expiredBody() : enterpriseWait()), other = { isClosed: () => false };
  const s = { page, ctx: { pages: () => s.extra ? [page, other] : [page] }, auth: false, extra: false, reads: 0, atReload: null };
  s.runner = { page, ctx: s.ctx, signInPopups: [], authStats: {}, isAuthenticated: async () => { s.tick(); return s.auth; } };
  s.tick = () => { for (const [at, m] of mutations) if (at === s.reads) MUTATE[m](s); s.reads++; };
  page.onRead = s.tick;
  // The page as it is at the moment the reload is issued (the reload itself replaces the document).
  const reload = page.reload.bind(page);
  page.reload = async o => { s.atReload = reloadAllowedNow(s, start); return reload(o); };
  return s;
}
const reloadAllowedNow = (s, start) => !s.extra && s.page.currentUrl === HOME && !s.auth && !s.page.query('[id^="nxSubmitButton_"]:visible').length &&
  !s.page.query('button').some(b => b.innerText === 'Discard') && !s.page.document.body.innerText.includes('Unsaved') &&
  !(start === 'expired' && s.runner.taskAuthInvalid);
const REFUSALS = ['changed', 'signed_in_or_unknown', 'form', 'not_home_route', 'other_page', 'dialog', 'signin_error_other', 'unavailable'];
// Exhaustive part: start x mutation x every read index of the unmutated run (10 reads for the modal, 10 for the overlay).
async function mutationCases(kinds, check) {
  let cases = 0;
  for (const start of ['expired', 'enterprise']) {
    const base = restartScenario(start, []);
    const out0 = await restartOwnSignIn(base.runner, { now: () => 10 * MIN });
    assert.equal(out0.outcome, 'reloaded'); const R = base.reads;
    for (const [m, at] of product(kinds, [...Array(R).keys()])) {
      const s = restartScenario(start, [[at, m]]);
      const out = await restartOwnSignIn(s.runner, { now: () => 10 * MIN });
      check({ start, m, at, out, s }); cases++;
    }
  }
  return cases;
}
const SEEN_KINDS = ['offHome', 'extraPage', 'replaceDialog', 'taskAuthInvalid'];
test('B-DOC-008 | a change of ownership, route, extra page, dialog or taskAuthInvalid mark landing at any asynchronous step inside restartOwnSignIn is seen before the reload: the page is reloaded only if it still qualifies when the reload is issued, otherwise the outcome is "changed" or the matching refusal', async () => {
  const cases = await mutationCases(SEEN_KINDS, ({ start, m, at, out, s }) => {
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, m, at, out }));
    else assert.ok(REFUSALS.includes(out.outcome), out.outcome);
  });
  assert.equal(cases, SEEN_KINDS.length * (10 + 12)); // 10 reads on the modal path, 12 on the overlay path
  await fc.assert(fc.asyncProperty(fc.constantFrom('expired', 'enterprise'), fc.array(fc.tuple(fc.nat(11), fc.constantFrom(...SEEN_KINDS)), { maxLength: 2 }), async (start, muts) => {
    const s = restartScenario(start, muts);
    const out = await restartOwnSignIn(s.runner, { now: () => 10 * MIN });
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, muts }));
  }));
});
// DEFECT-AUTH-07. The final check (auth.mjs:871-875) re-reads ownership and the dialog class, but (a) the form and
// Discard checks run only once, at :849, and (b) "not authenticated" is re-read at :872 BEFORE the three awaited reads of
// the re-classification at :874. A form or Discard appearing after :849 on the error-modal page, or a sign-in completing
// during the re-classification, is reloaded over.
test('B-DOC-008 | OPEN DEFECT | a page that becomes signed in, or acquires a form or Discard, at any asynchronous step inside restartOwnSignIn is never reloaded', { todo: 'DEFECT-AUTH-07' }, async () => {
  await mutationCases(['authenticated', 'form', 'discard'], ({ start, m, at, out, s }) => {
    if (out.reloaded) assert.equal(s.atReload, true, JSON.stringify({ start, m, at, out }));
  });
});
test('DEFECT-AUTH-07 pin | on the expiry-modal page a form appearing after the first form check is reloaded over; on the Enterprise overlay a sign-in completing during the final re-classification is reloaded over', async () => {
  const s1 = restartScenario('expired', [[2, 'form']]);
  const o1 = await restartOwnSignIn(s1.runner, { now: () => 10 * MIN });
  assert.equal(o1.outcome, 'reloaded'); assert.equal(s1.atReload, false, 'a form was visible when the reload was issued');
  const s2 = restartScenario('enterprise', [[8, 'authenticated']]);
  const o2 = await restartOwnSignIn(s2.runner, { now: () => 10 * MIN });
  assert.equal(o2.outcome, 'reloaded'); assert.equal(s2.auth, true, 'the page was signed in when the reload was issued');
});

// ---- B-DOC-012: person prompts are never touched -----------------------------------------------------------------
// Verification wording written independently of MFA_TEXT (Microsoft and Okta / Netsmart wording, 0.18.45 h2), embedded
// in filler text, any letter case; plus the field and picker prompts. Each sits on an own popup that shows no control,
// so only the wording can protect it.
const WORDING = ['Approve sign in request', 'Approve sign-in request', 'Verify your identity', 'Enter code', 'Enter the code', 'Check your Authenticator app', 'Open your Authenticator app',
  'Okta Verify', 'Send push', 'Push sent!', 'We sent a push notification', "Verify it's you", 'Verify it’s you', 'Verify with Okta FastPass', 'Answer your security question', 'Enter a one-time passcode', 'Enter your one-time code'];
const OTHER_PROMPTS = ['Pick an account', 'Choose an account', 'Stay signed in?', 'Your password is incorrect', 'Your account is locked', 'Too many failed attempts'];
const FIELD_PROMPTS = { password: () => h('input', { type: 'password' }), email: () => h('input', { type: 'email' }), otp: () => h('input', { autocomplete: 'one-time-code' }), emptyId: () => netsmartIdBody('', null), otherId: () => netsmartIdBody('someone000998@example.test', null), unknownField: () => h('input', { type: 'text', 'aria-label': 'More information required' }), button: () => h('button', {}, 'Continue') };
const PINNED = 'user000999@example.test', HASH = createHash('sha256').update(PINNED).digest('hex');
test('B-DOC-012 | an own sign-in popup showing anything a person may need (verification wording in any phrasing or case, an account picker, a rejection, a password, email, code, empty or other-ID box, or any unrecognised control) is never closed, and while it is open the main page is not reloaded; nothing is clicked, filled, typed or pressed anywhere', async () => {
  const prompt = fc.oneof(
    fc.tuple(fc.constantFrom(...WORDING, ...OTHER_PROMPTS), fc.constantFrom('same', 'upper', 'lower'), fc.string({ maxLength: 12 })).map(([w, c, filler]) => ({ kind: 'text', text: `${filler.replace(/[^a-z ]/gi, '')} ${c === 'upper' ? w.toUpperCase() : c === 'lower' ? w.toLowerCase() : w}` })),
    fc.constantFrom(...Object.keys(FIELD_PROMPTS)).map(k => ({ kind: 'field', k })));
  await fc.assert(fc.asyncProperty(prompt, fc.constantFrom(NETSMART_URL, MICROSOFT_URL), fc.constantFrom('blank', 'enterprise', 'expired'), async (pr, url, mainState) => {
    const ctx = new FakeContext();
    const main = new FakePage(ctx, HOME, mainState === 'blank' ? [loginButton()] : mainState === 'enterprise' ? enterpriseWait() : expiredBody());
    const body = pr.kind === 'text' ? [h('div', {}, pr.text)] : [].concat(FIELD_PROMPTS[pr.k]());
    const popup = main.openPopup(url, body);
    const runner = { page: main, ctx, signInPopups: [popup], authStats: {}, auth: { cfg: { session_identifier_sha256: HASH } }, isAuthenticated: async () => false };
    const out = await restartOwnSignIn(runner, { now: () => 10 * MIN });
    assert.equal(popup.isClosed(), false, JSON.stringify(pr));
    assert.equal(out.reloaded, false); assert.equal(out.outcome, 'other_page');
    assert.ok(!main.log.some(([k]) => ['click', 'fill', 'type', 'press', 'reload', 'close'].includes(k)), JSON.stringify(main.log));
  }), { examples: [[{ kind: 'text', text: ' Okta Verify' }, NETSMART_URL, 'blank']] });
});

// ---- B-HIST-007: settleOpeningOverlay with an allowed anchor ---------------------------------------------------------
// A task page settles beside its anchor (allowedPages). Page sets: the task page, 0-2 allowed pages (each open, closed but
// still listed, or missing from the context), 0-2 foreign pages, and optionally an allowed page closing at poll j. The
// overlay is seen once, then clean reads with the review resolved; the hold may be lifted (null) only when every page in
// the context is the page or an allowed page and every allowed page is listed and open, throughout.
test('B-HIST-007 | settleOpeningOverlay lifts a held sign-in error only when the context holds nothing but the page and its allowed pages, every allowed page is open and listed for the whole observation, and the review resolves; a foreign page or a missing or closed allowed page keeps the hold', async () => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => ms === 0 ? (setImmediate(fn, ...a), { fake: true }) : realSet(fn, ms, ...a);
  globalThis.clearTimeout = t => { if (!t?.fake) realClear(t); };
  try {
    const allowedSpec = fc.array(fc.constantFrom('open', 'open', 'closed', 'missing'), { maxLength: 2 });
    await fc.assert(fc.asyncProperty(allowedSpec, fc.nat(2), fc.option(fc.nat(6)), async (allowed, foreign, closeAt) => {
      let reads = 0;
      const page = fakePage({ url: () => HOME, context: () => ctx, loc: () => ({}), role: () => ({}), evaluate: () => (reads++ === 0 ? 'enterprise' : 'none') });
      const mk = state => { let closed = state === 'closed'; return { state, isClosed: () => closed, close() { closed = true; } }; };
      const allowedPages = allowed.map(mk), foreignPages = Array.from({ length: foreign }, () => mk('open'));
      const ctx = { pages: () => [page, ...allowedPages.filter(p => p.state !== 'missing'), ...foreignPages] };
      let polls = 0;
      const r = { page, ctx, openingOverlayPollMs: 0, openingOverlayWaitMs: 60000,
        modalError: async () => { if (closeAt !== null && polls++ === closeAt && allowedPages.length) allowedPages[0].close(); return null; },
        reportReviewResolved: async () => true };
      const held = new ReportError('UNEXPECTED_OPEN_FORM', 'held', 409);
      const out = await settleOpeningOverlay(r, held, { allowedPages });
      const closesMid = closeAt !== null && allowedPages.length > 0 && closeAt <= 1; // two clean polls (0 and 1) then the final read
      const ok = foreign === 0 && allowed.every(s => s === 'open') && !closesMid;
      if (ok) assert.equal(out, null, JSON.stringify({ allowed, foreign, closeAt }));
      else assert.notEqual(out, null, JSON.stringify({ allowed, foreign, closeAt }));
    }), { examples: [[['open'], 0, null]] });
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
});
