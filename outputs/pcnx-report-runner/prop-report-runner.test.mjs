// Bug properties of the report area that are decisions of the Runner (report.mjs) and of the popup wait
// (report-date-confirmation.mjs) on observed page data. Node only: every page is a fake that answers exactly the reads the code
// makes and records every action (click, fill, reload, close, goto). The in-browser recognisers are NOT run here (see
// prop-report-browser.test.mjs); proof-report-support.mjs's fake page stands in for them where the gate is involved.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, product } from './prop.mjs';
import { Runner, ReportError, origin, DIALOG_SELECTOR, dateText, provider, openExportDialog, returnReportPage, finishExport, findReport, HOME_BLOCKER_FORMS, HOME_BLOCKER_SWITCHES, homeFormCounts } from './report.mjs';
import { reports, reportById } from './catalog.mjs';
import { reportDateConfirmation, waitReportPopup } from './report-date-confirmation.mjs';
import { checkRejectedReportDates } from './report-dates.mjs';
import { pageKind } from './harmless-close.mjs';
import { fakeConfirmationPage } from './proof-report-support.mjs';

const delay = ms => new Promise(r => setTimeout(r, ms));
const busyWait = ms => { const end = performance.now() + ms; while (performance.now() < end); };
const HOME = `${origin}/#/home`, BANNER = 'AVPM | DIVI | Synthetic Provider';
const MISSING = 'Processing Report: Start Date is required.';

// One fake PCNX page. `s` is the observed surface; reads may be slowed (latency) or blocked (block) and are counted.
function surface(init = {}) {
  const s = { url: HOME, closed: false, dialog: null, dialogs: 0, banner: true, logout: true, unlock: 0, discard: false, enterprise: false, submits: [], secret: 0, latency: 0, block: 0, reads: [], actions: [], onRead: null, ...init };
  if (s.dialog && !s.dialogs) s.dialogs = 1;
  const read = async (name, v) => { s.reads.push(name); s.onRead?.(name, s.reads.length); if (s.block) busyWait(s.block); if (s.latency) await delay(s.latency); return typeof v === 'function' ? v() : v; };
  const act = (name, f) => async (...a) => { s.actions.push(name); return f?.(...a); };
  const ids = sel => [...sel.matchAll(/\[id="nxSubmitButton_([^"]+)"\]/g)].map(m => m[1]);
  const page = { s, on() {}, off() {}, isClosed: () => s.closed, url: () => s.url, bringToFront: act('bringToFront'), reload: act('reload'), goto: act('goto'), close: act('close'), evaluate: async () => { throw new Error('fake page: evaluate not modelled'); },
    getByRole: (role, o = {}) => ({
      isVisible: () => read(`role:${o.name}`, () => o.name === 'Logout' ? s.logout : o.name === 'Discard' ? s.discard : o.name === 'Login with Enterprise Credentials' ? s.enterprise : false),
      count: () => read(`count:${o.name}`, 0), click: act(`click:${o.name}`), fill: act(`fill:${o.name}`)
    }),
    locator: sel => {
      const count = () => {
        if (sel === 'body') return 0;
        if (sel.startsWith('#app-login-niam')) return s.unlock;
        if (sel.startsWith('input[type="password"]')) return s.secret;
        if (sel.startsWith('[id="nxSubmitButton_')) { const want = ids(sel); return s.submits.filter(x => want.includes(x)).length; }
        let n = 0;
        if (sel.includes('[role="dialog"]')) n += s.dialogs;
        if (sel.includes('[id^="nxSubmitButton_"]')) n += s.submits.length;
        return n;
      };
      return { count: () => read(`count:${sel.slice(0, 24)}`, count), isVisible: () => read('visible', () => count() > 0),
        innerText: () => read('body', () => (s.banner ? BANNER + '\n' : 'Locked\n') + (s.dialog ?? '')),
        first: () => ({ innerText: async () => s.dialog ?? '' }), allTextContents: async () => s.dialogs ? Array(s.dialogs).fill(s.dialog ?? '') : [],
        locator: () => ({ count: async () => 0 }), evaluateAll: async () => s.submits, waitFor: async () => {}, click: act(`click:${sel}`) };
    } };
  return page;
}
// A Runner around one fake page; no Chrome, no vault, no network. Credential, launch and routing entry points are counters.
function runnerOn(page, { RunnerClass = Runner, extra = [], auth = { saved: false, cfg: { headless: true, reuse_session: false }, vault: {} } } = {}) {
  const r = new RunnerClass('unused'), c = { prepareAuth: 0, load: 0, launch: 0, browserClose: 0, signIn: 0, bootstrap: 0, background: 0, saveSession: 0 };
  auth.vault.load = async () => { c.load++; return { username: 'synthetic.user@example.test', password: 'synthetic-password' }; };
  Object.assign(r, { page, ctx: page ? { pages: () => [page, ...extra] } : null, headless: true, auth, counters: c,
    prepareAuth: async () => { c.prepareAuth++; return auth; }, localVault: async () => { c.load++; return { cfg: {}, vault: { exists: async () => false } }; },
    pw: { chromium: { launch: async () => { c.launch++; throw new Error('fake: launch not modelled'); } } }, browser: { close: async () => { c.browserClose++; }, isConnected: () => true, on() {} },
    bootstrapTaskSession: async () => { c.bootstrap++; return { ready: true, popups: [], diagnostics: {} }; } });
  r.signIn = async () => { c.signIn++; };
  return r;
}
const clean = () => surface();

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-205. Home proof verdict on observed data: every combination of the 9 surface features (2^9 = 512, exhaustive) gives
// "verified" exactly when the page is the owned PCNX Home with no dialog, form, Discard or extra page and live authentication
// (Logout, Divine banner, no login control). The README rule; homeProof is reached through Runner.reportReviewResolved.
const FEATURES = ['home', 'extraPage', 'dialog', 'submit', 'discard', 'logout', 'banner', 'unlock', 'closed'];
test('B-DOC-205 | Home proof is verified exactly on owned, authenticated, clean Home (all 512 combinations of the observed surface)', async () => {
  let n = 0;
  for (const bits of product(...FEATURES.map(() => [false, true]))) {
    const f = Object.fromEntries(FEATURES.map((k, i) => [k, bits[i]]));
    const p = surface({ url: f.home ? HOME : `${origin}/#/form/report`, dialogs: +f.dialog, submits: f.submit ? ['USER_Report133'] : [], discard: f.discard, logout: f.logout, banner: f.banner, unlock: +f.unlock, closed: f.closed });
    const r = runnerOn(p, { extra: f.extraPage ? [surface()] : [] });
    const want = f.home && !f.extraPage && !f.dialog && !f.submit && !f.discard && f.logout && f.banner && !f.unlock && !f.closed;
    assert.equal(await r.reportReviewResolved(), want, JSON.stringify(f));
    assert.deepEqual(p.s.actions, []); n++;
  }
  assert.equal(n, 512);
});
// The 0.17.15 bug: a fixed 500 ms cutoff failed a valid Home whose reads were merely slow. About 9 reads at 80 ms is ~720 ms.
test('B-DOC-205 | a clean Home whose reads are slow (about 720 ms in total) is verified under the default budget', async () => {
  const p = surface({ latency: 80 }), r = runnerOn(p);
  assert.equal(await r.reportReviewResolved(), true, JSON.stringify(r.homeCheck));
  assert.ok(r.homeCheck.duration_ms >= 500 && r.homeCheck.budget_ms === 3000, JSON.stringify(r.homeCheck));
});
// B-DOC-205 / B-DOC-206. Deadline semantics under random latencies and event-loop blocks: a verified verdict always took less than
// the budget; a proof whose reads (sleeping or blocking the event loop) push it past the budget is never verified; a read that
// completes after the verdict never changes the recorded result; a fast clean Home is verified.
test('B-DOC-205 B-DOC-206 | the Home proof is valid only within its monotonic budget, however the time is spent, and a late read never changes the recorded verdict', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 50, max: 90 }), fc.constantFrom('sleep', 'block', 'hang', 'fast'), fc.integer({ min: 1, max: 9 }), fc.integer({ min: 0, max: 60 }), async (budget, mode, at, ms) => {
    const p = surface(); let release;
    const hang = new Promise(res => { release = res; });
    const r = runnerOn(p);
    const auth = r.isAuthenticated.bind(r);
    if (mode !== 'fast') p.s.onRead = (name, k) => { if (k === at) { if (mode === 'block') busyWait(budget + ms); } };
    if (mode === 'sleep') p.s.latency = Math.ceil((budget + ms) / 4);
    if (mode === 'hang') r.isAuthenticated = async q => { await hang; return auth(q); };
    const t0 = performance.now(), ok = await r.reportReviewResolved({ timeoutMs: budget }), took = performance.now() - t0, record = { ...r.homeCheck };
    if (ok) assert.ok(record.duration_ms <= budget && took < budget + 25, JSON.stringify({ record, took }));
    const blockedPastBudget = mode === 'block' && at <= p.s.reads.length;
    if (blockedPastBudget || mode === 'hang') assert.equal(ok, false, JSON.stringify({ mode, at, record }));
    if (mode === 'fast') assert.equal(ok, true);
    release(); await delay(5);
    assert.deepEqual(r.homeCheck, record);
  }), { numRuns: 40, examples: [[50, 'block', 9, 30]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-207. Status over {Logout visible, hidden} x {Divine banner, none} x {no dialog, missing Start Date dialog, login spinner,
// other dialog with random text} x {locked control or not}: a signed-in page behind a dialog is review_required (start_date_dialog
// or dialog_open), never sign_in_required; only the banner makes it signed in; Connect over it never reads a credential.
const startDateLike = t => /start date/i.test(t) && /missing|required|enter|must|blank|empty/i.test(t);
test('B-DOC-207 | a dialog over a page with the Divine banner is a review state (never sign-in, never a credential read); without the banner the page state is unchanged', async () => {
  const otherText = fc.oneof(fc.constantFrom('Start Date', 'The end date is required.', 'Save changes?', 'Start Date must be entered', 'START DATE BLANK', 'Logging you in...'), fc.string({ maxLength: 30 }));
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.constantFrom('none', 'missing', 'login', 'other'), otherText, fc.boolean(), async (logout, banner, kind, text, locked) => {
    const dialog = kind === 'none' ? null : kind === 'missing' ? MISSING : kind === 'login' ? 'Logging you in...' : text;
    const p = surface({ logout, banner, dialog, unlock: +locked }), r = runnerOn(p);
    const st = await r.status();
    const modal = dialog && banner ? (/^(?:Waiting\s+)?Logging you in(?:\.{3}|…)\s*$/i.test(dialog.trim()) ? 'login' : startDateLike(dialog) ? 'start_date' : 'other') : null;
    const signed = logout && !locked;
    const want = modal ? (modal === 'login' ? 'sign_in_required' : 'review_required') : signed && banner ? 'ready' : signed ? 'wrong_provider' : 'sign_in_required';
    assert.equal(st.state, want, JSON.stringify({ logout, banner, dialog, locked }));
    if (modal && modal !== 'login') { assert.equal(st.review.kind, modal === 'start_date' ? 'start_date_dialog' : 'dialog_open'); assert.equal(st.review.signed_in_behind_dialog, true); }
    if (modal) {
      const e = await r.open({ interactive: false }).then(() => null, x => x);
      assert.ok(e instanceof ReportError && e.code === (modal === 'login' ? 'SIGN_IN_REQUIRED' : modal === 'start_date' ? 'REPORT_DATE_REVIEW_REQUIRED' : 'UNEXPECTED_OPEN_FORM'), String(e?.code));
      assert.equal(r.counters.prepareAuth + r.counters.load + r.counters.launch + r.counters.signIn, 0);
    }
    assert.deepEqual(p.s.actions.filter(a => a !== 'bringToFront'), []);
  }), { examples: [[false, true, 'missing', '', false], [false, false, 'missing', '', true]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-217. Shutdown verdict over the exhaustive product busy x launched x page {none, closed, open} x extra page {none, open,
// closed} x at Home x Discard x form x dialog (2*2*3*3*2*2*2*2 = 576): safe exactly by the documented rule, and never an action.
test('B-DOC-217 | shutdownSurface is safe exactly when nothing is launched or the only page is verified clean Home, and it never acts (576 states)', async () => {
  let n = 0;
  for (const [busy, launched, pageKindName, extraKind, home, discard, form, dialog] of product([false, true], [false, true], ['none', 'closed', 'open'], ['none', 'open', 'closed'], [true, false], [false, true], [false, true], [false, true])) {
    const p = pageKindName === 'none' ? null : surface({ closed: pageKindName === 'closed', url: home ? HOME : `${origin}/#/form/x`, discard, submits: form ? ['USER_Report133'] : [], dialogs: +dialog });
    const extra = extraKind === 'none' ? [] : [surface({ closed: extraKind === 'closed' })];
    const r = runnerOn(p, { extra }); r.busy = busy; if (!launched) r.browser = null; if (!p) r.ctx = launched ? { pages: () => extra } : null;
    const got = await r.shutdownSurface();
    const want = busy ? 'browser_busy' : !launched && !p ? 'not_launched' : !p || p.isClosed() ? 'surface_unknown' : extraKind === 'open' ? 'extra_pages_open' : !home ? 'not_at_home' : discard || form ? 'form_open' : dialog ? 'dialog_open' : 'home';
    assert.deepEqual(got, { safe: ['not_launched', 'home'].includes(want), reason: want }, JSON.stringify({ busy, launched, pageKindName, extraKind, home, discard, form, dialog }));
    assert.deepEqual(p?.s.actions ?? [], []); assert.equal(r.counters.browserClose, 0); n++;
  }
  assert.equal(n, 576);
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-218. close() of an older browser whose close resolves after a replacement was installed never clears the replacement.
test('B-DOC-218 | closing an older browser never erases the session of a replacement installed while the close was pending', async () => {
  for (const when of ['none', 'before_close_resolves', 'after_close_resolves']) {
    const r = new Runner('unused');
    let resolveClose; const b1 = { close: () => new Promise(res => { resolveClose = res; }), isConnected: () => true };
    const b2 = { name: 'B2' }, ctx2 = { name: 'ctx2' }, page2 = { name: 'page2' };
    Object.assign(r, { browser: b1, ctx: { pages: () => [] }, page: { isClosed: () => false }, taskSeed: { s: 1 } });
    const closing = r.close();
    await delay(1);
    if (when === 'before_close_resolves') Object.assign(r, { browser: b2, ctx: ctx2, page: page2 });
    resolveClose(); await closing;
    if (when === 'after_close_resolves') Object.assign(r, { browser: b2, ctx: ctx2, page: page2 });
    if (when === 'none') assert.deepEqual([r.browser, r.ctx, r.page], [null, null, null]);
    else assert.deepEqual([r.browser, r.ctx, r.page], [b2, ctx2, page2], when);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-210. Export options: k ignored Export clicks (the format dialog does not appear after them). The dialog is reached iff
// k <= 1, with min(k+1, 2) clicks; otherwise EXPORT_DIALOG_UNAVAILABLE, never a third click.
test('B-DOC-210 | the Export click is retried exactly once in place; two ignored clicks fail with EXPORT_DIALOG_UNAVAILABLE', async () => {
  for (const k of [0, 1, 2, 3, 7]) {
    let clicks = 0;
    const frame = { getByRole: () => ({ click: async () => { clicks++; } }), locator: () => ({ waitFor: async () => { if (clicks <= k) throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } }) };
    const out = await openExportDialog(frame).then(() => 'open', e => e.code);
    assert.equal(out, k <= 1 ? 'open' : 'EXPORT_DIALOG_UNAVAILABLE', 'k=' + k); assert.equal(clicks, Math.min(k + 1, 2), 'k=' + k);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-029. Form Return cleanup: Yes is clicked only when exactly one Form Return dialog exists and exactly one exact-text match of
// "<spec.form> has completed. Do you wish to return to form?" is found in it; otherwise nothing is clicked (REPORT_RETURN_MISMATCH).
test('B-HIST-029 | the return dialog is answered only when it is the single Form Return dialog with the exact completion text of this report', async () => {
  for (const [spec, dialogs, texts, authed] of product(reports, [0, 1, 2], [0, 1, 2], [true, false])) {
    const asked = [], clicks = [];
    const p = { getByRole: (role, o) => ({ count: async () => dialogs, getByText: (t, opt) => { asked.push([t, opt.exact]); return { count: async () => texts }; }, getByRole: (r2, o2) => ({ click: async () => clicks.push(o2.name) }) }) };
    const r = { waitAuthenticated: async () => authed };
    const out = await returnReportPage(r, p, spec).then(() => 'ok', e => e.code);
    const want = dialogs === 0 ? 'ok' : dialogs !== 1 || texts !== 1 ? 'REPORT_RETURN_MISMATCH' : authed ? 'ok' : 'SIGN_IN_REQUIRED';
    assert.equal(out, want); assert.deepEqual(clicks, dialogs === 1 && texts === 1 ? ['Yes'] : []);
    for (const [t, exact] of asked) { assert.equal(t, `${spec.form} has completed. Do you wish to return to form?`); assert.equal(exact, true); }
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-209. After a verified download, every combination of failures in viewer close, the Yes probe, the Yes click and the session
// save returns the same result object (never throws); a warning is added exactly when the viewer/Yes step failed.
test('B-DOC-209 | finishExport keeps the verified result through every combination of cleanup and session-cache failures', async () => {
  for (const [closeFails, probeFails, yesVisible, clickFails, saveFails] of product(...Array(5).fill([false, true]))) {
    let clicked = 0;
    const viewer = { close: async () => { if (closeFails) throw new Error('x'); } };
    const r = { page: { getByRole: () => ({ isVisible: async () => { if (probeFails) throw new Error('x'); return yesVisible; }, click: async () => { clicked++; if (clickFails) throw new Error('x'); } }) }, saveSession: async () => { if (saveFails) throw new Error('x'); } };
    const result = { name: 'synthetic.csv', bytes: 120 };
    const out = await finishExport(r, viewer, result);
    assert.equal(out, result);
    const failed = closeFails || probeFails || (yesVisible && clickFails);
    assert.equal('cleanup_warning' in out, failed);
    assert.equal(clicked, !closeFails && !probeFails && yesVisible ? 1 : 0);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-220. Report search on a fake Home: the first t row clicks time out. One recovery (one Home reload) at most per search;
// every attempt resets the query before typing the title; a page that is not safe Home, or a query a person changed before
// recovery, is preserved (UNEXPECTED_OPEN_FORM, nothing reloaded or typed after it).
test('B-DOC-220 | report search reloads Home at most once, always clears the query first, and never recovers over a changed query or an unsafe page', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.boolean(), fc.constantFrom('home', 'form', 'discard', 'loggedOut'), fc.constantFrom(...reports), async (t, userChanged, start, spec) => {
    const p = surface({ url: start === 'form' ? `${origin}/#/form/x` : HOME, discard: start === 'discard', logout: start !== 'loggedOut' }); let rowClicks = 0, value = '';
    const fills = [];
    const search = { fill: async v => { fills.push(v); value = v; }, inputValue: async () => userChanged ? 'SOMETHING ELSE' : value };
    const base = p.getByRole;
    p.getByRole = (role, o = {}) => role === 'textbox' ? search : role === 'row' ? { filter: () => ({ getByText: () => ({ click: async () => { rowClicks++; if (rowClicks <= t) throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } }) }) } : base(role, o);
    const loc = p.locator; p.locator = sel => sel.startsWith('[id="nxSubmitButton_') && !sel.includes(',') ? { isVisible: async () => false } : loc(sel);
    const r = runnerOn(p);
    const out = await findReport(r, p, spec, { timeout: 1 }).then(() => 'found', e => e.code ?? e.name);
    const reloads = p.s.actions.filter(a => a === 'reload').length;
    const safe = start === 'home';
    const want = !safe ? 'UNEXPECTED_OPEN_FORM' : t === 0 ? 'found' : userChanged ? 'UNEXPECTED_OPEN_FORM' : t === 1 ? 'found' : 'TimeoutError';
    assert.equal(out, want, JSON.stringify({ t, userChanged, start }));
    assert.ok(reloads <= 1);
    assert.equal(reloads, safe && t >= 1 && !userChanged ? 1 : 0);
    for (let i = 0; i < fills.length; i += 2) assert.deepEqual(fills.slice(i, i + 2), ['', spec.form]);
    if (!safe) assert.deepEqual(fills, []);
  }), { examples: [[1, false, 'home', reportById('census')], [5 > 3 ? 3 : 3, false, 'home', reportById('census')]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-216. finishVerification only observes: over any surface it never routes (no signIn, no bootstrap), never clicks, fills,
// reloads or navigates.
test('B-DOC-216 | finishVerification never routes, clicks or navigates, whatever the page shows', async () => {
  await fc.assert(fc.asyncProperty(fc.record({ logout: fc.boolean(), banner: fc.boolean(), dialog: fc.constantFrom(null, MISSING, 'Logging you in...', 'Other'), unlock: fc.nat(1), discard: fc.boolean(), url: fc.constantFrom(HOME, `${origin}/#/login`, 'https://login.microsoftonline.com/x'), clean: fc.boolean() }), async st => {
    const p = surface(st), r = runnerOn(p); r.background = async () => { r.counters.background++; }; r.saveSession = async () => { r.counters.saveSession++; };
    await r.finishVerification({ requireCleanHome: st.clean }).catch(e => assert.ok(e instanceof ReportError));
    assert.equal(r.counters.signIn + r.counters.bootstrap + r.counters.launch + r.counters.prepareAuth, 0);
    assert.deepEqual(p.s.actions, []);
  }));
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-215. open/connect with noRelaunch: the main page closes at any read k (or was closed already). No browser is closed or
// launched; without noRelaunch an already closed page leads to a relaunch (existing behaviour).
test('B-DOC-215 | with noRelaunch a main page closed at any point of open/connect closes and launches nothing', async () => {
  for (const [k, method] of product([0, 1, 2, 3, 4, 6, 9, 14, 30], ['open', 'connect'])) {
    for (const noRelaunch of [true, false]) {
      const p = surface({ logout: false }); if (k === 0) p.s.closed = true; else p.s.onRead = (_, n) => { if (n >= k) p.s.closed = true; };
      const r = runnerOn(p);
      await r[method]({ interactive: false, noRelaunch }).catch(() => {});
      if (noRelaunch) { assert.equal(r.counters.launch, 0, `${method} k=${k}`); assert.equal(r.counters.browserClose, 0, `${method} k=${k}`); }
      else if (k === 0) assert.equal(r.counters.launch, 1, `${method} relaunch expected`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-222. An anchor invalidated by a failed task: open() reloads it (a new document) before any authentication read can pass,
// when it is a clean Home; if it shows a form, Discard or another route it refuses without reloading.
test('B-DOC-222 | an invalidated task anchor is reloaded before it can count as authenticated, or refused untouched when a form is open', async () => {
  for (const [route, discard, submit] of product(['home', 'form', 'foreign'], [false, true], [false, true])) {
    const p = surface({ url: route === 'home' ? HOME : route === 'form' ? `${origin}/#/form/x` : 'https://login.microsoftonline.com/x', discard, submits: submit ? ['USER_Report133'] : [] });
    const r = runnerOn(p); r.taskAuthInvalid = { context: r.ctx, anchor: p }; r.background = async () => {};
    let authBeforeReload = false; const auth = r.isAuthenticated.bind(r);
    r.isAuthenticated = async q => { const ok = await auth(q); if (ok && !p.s.actions.includes('reload')) authBeforeReload = true; return ok; };
    const out = await r.open({ interactive: false }).then(s => s.state, e => e.code);
    const okSurface = route === 'home' && !discard && !submit;
    assert.equal(authBeforeReload, false);
    assert.equal(p.s.actions.filter(a => a === 'reload').length, okSurface ? 1 : 0, JSON.stringify({ route, discard, submit }));
    if (!okSurface) assert.equal(out, route === 'foreign' && !discard && !submit ? out : 'UNEXPECTED_OPEN_FORM');
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-224. A ready (authenticated) session is reused for every (interactive, launch-mode preference, saved password) without
// preparing auth, loading credentials or launching a browser.
test('B-DOC-224 | a ready session never loads credentials, prepares auth or relaunches, whatever the visibility preference', async () => {
  for (const [interactive, headlessPref, saved, method] of product([false, true], [true, false], [true, false], ['open', 'connect'])) {
    const p = surface(), auth = { saved, cfg: { headless: headlessPref, reuse_session: false }, vault: {} }, r = runnerOn(p, { auth });
    r.background = async () => { r.counters.background++; }; r.saveSession = async () => true;
    const st = await r[method]({ interactive });
    assert.equal(st.state, 'ready');
    assert.deepEqual([r.counters.prepareAuth, r.counters.load, r.counters.launch, r.counters.browserClose, r.counters.signIn], [0, 0, 0, 0, 0], JSON.stringify({ interactive, headlessPref, saved, method }));
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-208. Before a report touches anything: guardReportForm passes only for clean Home, the plain login page, or exactly one
// visible form that is a catalog report form; acquireReportPage refuses anything but authenticated clean Home. Neither acts.
const knownIds = reports.filter(s => s.form_id).map(s => s.form_id);
test('B-DOC-208 | report preflight preserves every foreign surface: it never acts and refuses unknown forms, extra forms and non-Home pages', async () => {
  for (const [route, discard, submits, enterprise] of product(['home', 'form', 'foreign'], [false, true], [[], [knownIds[0]], ['CLINICAL_Form7'], [knownIds[0], 'CLINICAL_Form7'], [knownIds[0], knownIds[1]]], [false, true])) {
    const p = surface({ url: route === 'home' ? HOME : route === 'form' ? `${origin}/#/form/x` : 'https://login.microsoftonline.com/x', discard, submits, enterprise }), r = runnerOn(p);
    const out = await r.guardReportForm().then(() => 'ok', e => e.code);
    const known = submits.filter(x => knownIds.includes(x)).length;
    const want = route === 'foreign' || (route === 'home' && !discard) || (!discard && !submits.length && enterprise) || (known === 1 && submits.length === 1) ? 'ok' : 'UNEXPECTED_OPEN_FORM';
    assert.equal(out, want, JSON.stringify({ route, discard, submits, enterprise }));
    const acq = await r.acquireReportPage(reportById('census'), { reuseOnly: true }).then(() => 'ok', e => e.code);
    assert.equal(acq, route === 'home' && !discard && !submits.length ? 'ok' : route === 'foreign' ? 'SIGN_IN_REQUIRED' : 'UNEXPECTED_OPEN_FORM', JSON.stringify({ route, discard, submits }));
    assert.deepEqual(p.s.actions, []);
  }
});

const preflightInput = { report: 'census', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], format: 'xlsx' };
const runPreflight = (r, update = () => {}) => r.run(preflightInput, 'synthetic-preflight', update);
function observeStatus(r, after = () => {}) {
  const status = r.status.bind(r), verdicts = [];
  r.status = async () => {
    const verdict = await status();
    verdicts.push(verdict.state);
    after(verdicts.length);
    return verdict;
  };
  return verdicts;
}

async function samplePreflight(RunnerClass, latency = 0) {
  const p = surface({ latency }), r = runnerOn(p, { RunnerClass }), verdicts = observeStatus(r);
  const stop = new Error('reached acquireReportPage');
  let elapsed;
  r.acquireReportPage = async () => { elapsed = performance.now() - start; throw stop; };
  const start = performance.now();
  await assert.rejects(runPreflight(r, () => assert.fail('ready Home should not connect')), e => e === stop);
  assert.deepEqual(p.s.actions, []);
  return { passes: verdicts.length, bodyReads: p.s.reads.filter(read => read === 'body').length, elapsed };
}

test('report preflight uses one full status and one body read before acquiring steady ready Home', async () => {
  const { passes, bodyReads } = await samplePreflight(Runner);
  assert.deepEqual({ passes, bodyReads }, { passes: 1, bodyReads: 1 });
});

test('report preflight checks status again after reconnect, even if open reported ready', async () => {
  const p = surface({ logout: false, banner: false }), r = runnerOn(p), messages = [];
  r.signIn = async () => { r.counters.signIn++; Object.assign(p.s, { logout: true, banner: true }); };
  const verdicts = observeStatus(r, n => {
    if (n === 2) Object.assign(p.s, { logout: false, banner: false });
  });
  r.acquireReportPage = async () => assert.fail('must not acquire after losing the session');
  await assert.rejects(runPreflight(r, m => messages.push(m)), { code: 'SIGN_IN_REQUIRED' });
  assert.deepEqual(verdicts, ['sign_in_required', 'ready', 'sign_in_required']);
  assert.deepEqual(messages, ['Connecting to PCNX in the background']);
  assert.equal(r.counters.signIn, 1);
  assert.deepEqual(p.s.actions, []);
});

test('report preflight still preserves a form or dialog appearing after ready', async () => {
  for (const [patch, code] of [
    [{ discard: true, submits: ['CLINICAL_Form7'] }, 'UNEXPECTED_OPEN_FORM'],
    [{ dialog: MISSING, dialogs: 1 }, 'SIGN_IN_REQUIRED']
  ]) {
    const p = surface(), r = runnerOn(p);
    const verdicts = observeStatus(r, n => { if (n === 1) Object.assign(p.s, patch); });
    r.acquireReportPage = async () => assert.fail('must not acquire over an open form or dialog');
    await assert.rejects(runPreflight(r), e => e.code === code && (patch.dialog ? r.modalHint === 'start_date' : e.main_surface === true));
    assert.equal(verdicts[0], 'ready');
    assert.deepEqual(p.s.actions, []);
  }
});

test('report preflight takes a fresh verdict if its page and context are replaced', async () => {
  const p = surface(), replacement = surface({ logout: false, banner: false }), r = runnerOn(p);
  const verdicts = observeStatus(r, n => {
    if (n === 1) Object.assign(r, { page: replacement, ctx: { pages: () => [replacement] } });
  });
  r.acquireReportPage = async () => assert.fail('must not acquire a replacement session without a ready verdict');
  await assert.rejects(runPreflight(r), { code: 'SIGN_IN_REQUIRED' });
  assert.deepEqual(verdicts, ['ready', 'sign_in_required']);
  assert.deepEqual([...p.s.actions, ...replacement.s.actions], []);
});

test('report page acquisition still verifies authentication and clean Home after ready preflight', async () => {
  for (const [patch, code] of [
    [{ banner: false }, 'SIGN_IN_REQUIRED'],
    [{ submits: [knownIds[0]] }, 'UNEXPECTED_OPEN_FORM']
  ]) {
    const p = surface(), r = runnerOn(p), acquire = r.acquireReportPage.bind(r);
    r.acquireReportPage = async spec => { Object.assign(p.s, patch); return acquire(spec); };
    await assert.rejects(runPreflight(r), { code });
    assert.deepEqual(p.s.actions, []);
  }
});

const baselinePath = process.env.PCNX_PREFLIGHT_BASELINE;
test('offline ready report preflight benchmark', { skip: !baselinePath }, async t => {
  const { Runner: BaselineRunner } = await import(baselinePath);
  const samples = { main: [], branch: [] };
  for (let i = 0; i < 35; i++) {
    const order = i % 2 ? ['branch', 'main'] : ['main', 'branch'];
    for (const key of order) {
      const sample = await samplePreflight(key === 'main' ? BaselineRunner : Runner, 2);
      if (i >= 5) samples[key].push(sample);
    }
  }
  for (const [label, runs] of Object.entries(samples)) {
    const { passes, bodyReads } = runs[0];
    assert.ok(runs.every(run => run.passes === passes && run.bodyReads === bodyReads));
    const times = runs.map(run => run.elapsed).sort((a, b) => a - b);
    const median = (times[14] + times[15]) / 2;
    t.diagnostic(`${label}: ${passes} full status pass(es), ${bodyReads} body read(s), ${median.toFixed(2)} ms median (n=${runs.length})`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// Popup races (waitReportPopup). Real reportDateConfirmation over the support file's fake page; real checkRejectedReportDates over
// a fake form whose missing-date recognizer answers per time. `reviews` counts every call of the job's review callback (in run()
// it preserves the window and records a hold), so "no review after the viewer won" is a count.
function racePopup(viewerAt) { return viewerAt === null ? new Promise(() => {}) : delay(viewerAt).then(() => ({ viewer: true })); }
function missingForm(spec, rejectFrom, hang = false, latency = 0) {
  const t0 = Date.now();
  return { locator: sel => ({ count: async () => 1, evaluateAll: () => hang ? new Promise(() => {}) : delay(latency).then(() => rejectFrom !== null && Date.now() - t0 >= rejectFrom) }) };
}
// B-DOC-196: viewer arrival v vs a probe that sees the exact missing-date rejection from time p (or never). The viewer wins iff it
// arrives before the first probe that sees the rejection (probes start 100 ms apart); otherwise one date_entry_rejected review.
// After the viewer won, no review is ever produced.
test('B-DOC-196 | the viewer wins a late missing-date probe, the probe wins an absent viewer, and nothing is reviewed after the viewer won', async () => {
  const spec = reportById('census'), v = { report: 'census', start_date: '2026-11-01', end_date: '2026-11-30', programs: ['ALL'] };
  for (const [viewerAt, rejectFrom] of product([30, 380, null], [0, 160, null])) {
    if (viewerAt === null && rejectFrom === null) continue;
    const reviews = [], review = reason => { reviews.push(reason); return Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'x', 409), { reason }); };
    const page = missingForm(spec, rejectFrom), gate = reportDateConfirmation({ runner: { ctx: {}, page }, page, spec, request: v, origin, dateText, provider, review });
    const out = await waitReportPopup(racePopup(viewerAt), gate, { deadline: Date.now() + 5000, validation: active => checkRejectedReportDates(page, spec, active, review, 1500) }).then(x => x.viewer ? 'viewer' : 'other', e => e.reason);
    const probeSees = rejectFrom === null ? Infinity : Math.ceil((rejectFrom + 1) / 100) * 100;
    assert.equal(out, viewerAt !== null && viewerAt < probeSees ? 'viewer' : 'date_entry_rejected', JSON.stringify({ viewerAt, rejectFrom }));
    const settled = reviews.length; await delay(250);
    assert.equal(reviews.length, settled, 'a review appeared after the outcome');
    if (out === 'viewer') assert.equal(settled, 0);
  }
  // A probe already in flight when the viewer arrives (started at ~100 ms, answers "rejected" at ~180 ms; viewer at 150 ms).
  const reviews = [], review = reason => { reviews.push(reason); return Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'x', 409), { reason }); };
  const page = missingForm(spec, 0, false, 80), gate = reportDateConfirmation({ runner: { ctx: {}, page }, page, spec, request: v, origin, dateText, provider, review });
  const out = await waitReportPopup(racePopup(150), gate, { deadline: Date.now() + 5000, validation: active => checkRejectedReportDates(page, spec, active, review, 1500) });
  assert.equal(out.viewer, true); await delay(250); assert.deepEqual(reviews, [], 'in-flight probe produced a late review');
});
// B-DOC-187: a probe that hangs, or rejects after the popup completed, never produces a review or preservation request.
test('B-DOC-187 | popup completion during a hung or late-failing probe is final: no later review', async () => {
  const spec = reportById('authorization-status'), v = { report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-11-01', end_date: '2027-01-31', programs: ['ALL'] };
  for (const mode of ['hang', 'late_reject']) {
    const reviews = [], review = reason => { reviews.push(reason); return Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'x', 409), { reason }); };
    const page = fakeConfirmationPage(spec, v, dateText), gate = reportDateConfirmation({ runner: { ctx: {}, page }, page, spec, request: v, origin, dateText, provider, review, today: '2026-12-03' });
    const form = mode === 'hang' ? missingForm(spec, null, true) : missingForm(spec, 150);
    const out = await waitReportPopup(racePopup(120), gate, { deadline: Date.now() + 5000, validation: active => checkRejectedReportDates(form, spec, active, review, 200) });
    assert.equal(out.viewer, true); await delay(450);
    assert.deepEqual(reviews, [], mode);
  }
});
// B-DOC-188 / B-DOC-191: an unknown dialog observed during submission must disappear (or become the exact completion) before an
// early viewer is accepted; a persistent unknown is held as unknown_dialog no earlier than the popup deadline; the completion is
// observed without any activation other than the in-page recheck, and never held.
test('B-DOC-188 B-DOC-191 | an early viewer never bypasses an observed unknown dialog; a persistent unknown holds at the deadline, a completion passes untouched', async () => {
  const spec = reportById('authorization-status'), v = { report: 'authorization-status', date_basis: 'authorization-end', start_date: '2026-11-01', end_date: '2027-01-31', programs: ['ALL'] };
  for (const [first, then, at] of [['unknown', 'absent', 330], ['unknown', 'completion', 330], ['unknown', 'unknown', null], ['completion', 'completion', null], ['absent', 'absent', null]]) {
    const reviews = [], review = reason => { reviews.push(reason); return Object.assign(new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'x', 409), { reason }); };
    const page = fakeConfirmationPage(spec, v, dateText), gate = reportDateConfirmation({ runner: { ctx: {}, page }, page, spec, request: v, origin, dateText, provider, review, today: '2026-12-03' });
    page.env.dialog = first; if (at !== null) setTimeout(() => { page.env.dialog = then; }, at);
    const t0 = Date.now(), deadline = t0 + 700;
    const out = await waitReportPopup(racePopup(150), gate, { deadline }).then(x => ({ viewer: x.viewer, t: Date.now() - t0 }), e => ({ reason: e.reason, t: Date.now() - t0 }));
    const label = JSON.stringify({ first, then, at, out });
    if (first === 'unknown' && then === 'unknown') { assert.equal(out.reason, 'unknown_dialog', label); assert.ok(out.t >= 690, label); }
    else { assert.equal(out.viewer, true, label); if (first === 'unknown') assert.ok(out.t >= at, label); }
    assert.ok(page.calls.every(c => c.known === 'completion' || c.known === 'absent'), label);
    assert.ok(page.calls.every(c => c.known !== 'warning'), label);
    await delay(150); gate.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-015 (open in base) -> DEFECT-REPORT-06. The worker allow-list's "home_clean" (harmless-close.mjs:75) is decided from the
// in-page probe's observation; the probe reports edited fields (editable_values) and save/submit/discard-like controls (savers), but
// home_clean ignores both, and the Runner's Home proof (homeProof) never reads them at all. The observation is supplied by a fake
// page.evaluate: this tests the Node-side decision, not the probe.
const probeObs = o => ({ editable_values: 0, savers: false, logout: true, divine: true, dialogs: 0, submits: [], discard: false, secret: 0, login: false, hash: '#/home', ...o });
const kindOf = o => pageKind({ isClosed: () => false, url: () => HOME, evaluate: async () => probeObs(o) }, { anchor: true });
test('B-HIST-015 | OPEN DEFECT | a Home page holding an edited field or a save/submit control is never clean Home', { todo: 'DEFECT-REPORT-06' }, async () => {
  await fc.assert(fc.asyncProperty(fc.nat(3), fc.boolean(), async (edited, savers) => {
    fc.pre(edited > 0 || savers);
    assert.notEqual(await kindOf({ editable_values: edited, savers }), 'home_clean');
  }), { examples: [[1, false]] });
});
test('DEFECT-REPORT-06 pin | pageKind says home_clean with an edited field or a save control; the Runner Home proof does not look at either', async () => {
  assert.equal(await kindOf({}), 'home_clean');
  assert.equal(await kindOf({ editable_values: 2 }), 'home_clean');
  assert.equal(await kindOf({ savers: true }), 'home_clean');
  assert.equal(await kindOf({ dialogs: 1 }), 'unknown');
  const p = surface(), r = runnerOn(p); assert.equal(await r.reportReviewResolved(), true);
  assert.ok(!p.s.reads.some(x => /input|textarea|contenteditable|Save|Submit/i.test(x)), p.s.reads.join(' '));
});

// ---------------------------------------------------------------------------------------------------------------------------
// Dec 3 2026 (DEFECT-REPORT-06): the stricter clean Home is built behind HOME_BLOCKER_SWITCHES (report.mjs), all off.
// GUARD: frozen copies of the 571c1b8 Home proof (homeProof, liveAuthenticated, and the two Runner entry points that call it) are
// the oracle. With every switch off, Runner.workerTeardownHome gives the frozen verdict, the same homeCheck state and budget, and
// makes the same reads in the same order; Runner.reportReviewResolved does so with the switches on as well (the main session never
// uses them). Generated: route, dialogs, Process controls, Discard, Logout, banner, sign-in controls, closed page, extra pages,
// allowedPages and timeoutMs shapes, replaced r.page / r.ctx, and Home content the fake answers if it is ever asked (it must not be).
async function frozenLiveAuthenticated(page){
  return !!page&&!page.isClosed()&&new URL(page.url()).origin===origin&&await page.locator('#app-login-niam-unlock-button:visible,#app-login-niam-login-button:visible').count()===0&&await page.getByRole('button',{name:'Logout',exact:true}).isVisible()&&/AVPM\s*\|\s*DIVI\s*\|/.test(await page.locator('body').innerText());
}
async function frozenHomeProof(r,{timeoutMs=3000,allowedPages}={},auth,clearAuth=async()=>true){
    const p=r.page,ctx=r.ctx;
    const budget=Number.isSafeInteger(timeoutMs)&&timeoutMs>=50&&timeoutMs<=3000?timeoutMs:3000,started=performance.now();
    const pages=allowedPages===undefined?[p]:Array.isArray(allowedPages)?[...allowedPages]:allowedPages;
    const owned=()=>!!p&&!!ctx&&!p.isClosed()&&r.page===p&&r.ctx===ctx&&p.url()===`${origin}/#/home`&&Array.isArray(pages)&&pages.includes(p)&&new Set(pages).size===pages.length&&ctx.pages().every(q=>pages.includes(q))&&pages.every(q=>q.isClosed()||ctx.pages().includes(q));
    const clear=async()=>await p.locator(`${DIALOG_SELECTOR},[id^="nxSubmitButton_"]:visible`).count()===0&&!await p.getByRole('button',{name:'Discard',exact:true}).isVisible()&&await clearAuth(p);
    let timer,result;
    try{result=await Promise.race([(async()=>{
      if(!owned())return 'ownership_or_route';
      if(!await clear())return 'dialog_or_form';
      if(!await auth(p))return 'authentication';
      if(!owned()||!await clear()||!owned())return 'surface_changed';
      return 'verified';
    })(),new Promise(resolve=>{timer=setTimeout(()=>resolve('timed_out'),budget);})]);}
    catch{result='unavailable';}finally{clearTimeout(timer);}
    const elapsed=Math.max(0,performance.now()-started);
    if(result==='verified'&&elapsed>=budget)result='timed_out';
    r.homeCheck={state:result,duration_ms:Math.min(60000,Math.round(elapsed)),budget_ms:budget};
    return result==='verified';
}
const frozenWorkerTeardownHome=(r,o)=>frozenHomeProof(r,o,frozenLiveAuthenticated,async p=>!await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible());
const frozenReportReviewResolved=(r,o)=>frozenHomeProof(r,o,p=>r.isAuthenticated(p));
const NO_FORMS = { typed_text: 0, save_control: 0, frame: 0 };
const anyHomeState = fc.record({
  url: fc.constantFrom(HOME, HOME, HOME, `${HOME}?tab=1`, `${origin}/#/form/report`, 'https://example.test/#/home'),
  dialogs: fc.constantFrom(0, 0, 0, 1), submits: fc.constantFrom([], [], [], ['USER_Report133']), discard: fc.constantFrom(false, false, true),
  logout: fc.constantFrom(true, true, false), banner: fc.constantFrom(true, true, false), unlock: fc.constantFrom(0, 0, 1), enterprise: fc.constantFrom(false, false, true),
  closed: fc.constantFrom(false, false, false, true),
  forms: fc.constantFrom(NO_FORMS, { typed_text: 1, save_control: 0, frame: 0 }, { typed_text: 0, save_control: 2, frame: 1 }, 'none'),
  extra: fc.constantFrom('none', 'none', 'listed', 'unlisted'), allowed: fc.constantFrom('default', 'default', 'page', 'both', 'string', 'twice'),
  timeoutMs: fc.constantFrom(undefined, 3000, 50, 49, 3001, 1.5, 'x'), swap: fc.constantFrom('none', 'none', 'none', 'page', 'ctx')
});
// Half the cases are a clean, owned, authenticated Home (only the forms, page shapes and budgets vary), so verified cases are common.
const homeState = fc.oneof(anyHomeState, anyHomeState.map(st => ({ ...st, url: HOME, dialogs: 0, submits: [], discard: false, logout: true, banner: true, unlock: 0, enterprise: false, closed: false, swap: 'none', extra: st.extra === 'unlisted' ? 'none' : st.extra, allowed: st.extra === 'listed' && ['default', 'page'].includes(st.allowed) ? 'both' : st.allowed })));
function homeCase(st) {
  const p = surface({ url: st.url, dialogs: st.dialogs, submits: st.submits, discard: st.discard, logout: st.logout, banner: st.banner, unlock: st.unlock, enterprise: st.enterprise, closed: st.closed });
  p.evaluate = async fn => { p.s.reads.push(`evaluate:${fn.name}`); return st.forms; };
  const extra = st.extra === 'none' ? [] : [surface()];
  const r = runnerOn(p, { extra });
  const allowedPages = { default: undefined, page: [p], both: [p, ...extra], string: 'x', twice: [p, p] }[st.allowed];
  if (st.swap === 'page') r.page = surface();
  if (st.swap === 'ctx') r.ctx = { pages: () => [p] };
  const opts = st.allowed === 'default' && st.timeoutMs === undefined ? undefined : { ...(st.allowed === 'default' ? {} : { allowedPages }), ...(st.timeoutMs === undefined ? {} : { timeoutMs: st.timeoutMs }) };
  return { p, r, opts };
}
const proofOutcome = async (f, st) => { const c = homeCase(st); const v = await f(c.r, c.opts); return { v, state: c.r.homeCheck?.state, budget: c.r.homeCheck?.budget_ms, reads: c.p.s.reads, actions: c.p.s.actions }; };
async function withHomeSwitches(on, f) {
  const saved = { ...HOME_BLOCKER_SWITCHES };
  try { for (const k of HOME_BLOCKER_FORMS) HOME_BLOCKER_SWITCHES[k] = on.includes(k); return await f(); }
  finally { Object.assign(HOME_BLOCKER_SWITCHES, saved); }
}
test('DEFECT-REPORT-06 guard | PROVED-BOUNDED | with every switch off, workerTeardownHome equals the frozen 571c1b8 Home proof (verdict, state, budget, reads in order, no action) on every generated surface; reportReviewResolved equals it with the switches on too', async () => {
  assert.deepEqual({ ...HOME_BLOCKER_SWITCHES }, { typed_text: false, save_control: false, frame: false });
  let verified = 0, runs = 0;
  await fc.assert(fc.asyncProperty(homeState, async st => {
    const want = await proofOutcome(frozenWorkerTeardownHome, st);
    const got = await proofOutcome((r, o) => r.workerTeardownHome(o), st);
    assert.deepEqual(got, want);
    assert.ok(!got.reads.some(x => x.startsWith('evaluate')), got.reads.join(' '));
    assert.deepEqual(got.actions, []);
    runs++; if (want.v) verified++;
    const review = await proofOutcome(frozenReportReviewResolved, st);
    assert.deepEqual(await proofOutcome((r, o) => r.reportReviewResolved(o), st), review);
    assert.deepEqual(await withHomeSwitches([...HOME_BLOCKER_FORMS], () => proofOutcome((r, o) => r.reportReviewResolved(o), st)), review);
  }), { numRuns: 2000 });
  assert.equal(runs, 2000); assert.ok(verified > 300, `verified cases generated: ${verified}`); console.log(`[guard] Home proof runs ${runs}, verified ${verified}`);
});
// Switched on (not the default): the retained-window proof reads the Home content once before and once after authentication, and
// refuses (state home_content) exactly when a switched-on form is counted, or the count cannot be read.
test('DEFECT-REPORT-06 switched on | PROVED-BOUNDED | workerTeardownHome refuses a clean Home surface exactly when a switched-on form is counted on it (all 8 switch sets x generated counts); every other verdict is the frozen one', async () => {
  const counts = fc.oneof({ arbitrary: fc.record({ typed_text: fc.nat(2), save_control: fc.nat(2), frame: fc.nat(2) }), weight: 5 }, { arbitrary: fc.constantFrom('none', null, { typed_text: 1 }), weight: 1 });
  let refused = 0, kept = 0;
  await fc.assert(fc.asyncProperty(fc.subarray([...HOME_BLOCKER_FORMS]), counts, homeState, async (on, forms, st0) => {
    const st = { ...st0, forms };
    const want = await proofOutcome(frozenWorkerTeardownHome, st);
    const got = await withHomeSwitches(on, () => proofOutcome((r, o) => r.workerTeardownHome(o), st));
    const c = homeFormCounts(forms), blocks = on.length > 0 && (!c || on.some(f => c[f] > 0));
    if (!on.length) { assert.deepEqual(got, want); return; }
    // Reads before the content check are the frozen ones; a refused surface stops at home_content.
    if (want.state === 'ownership_or_route' || want.state === 'dialog_or_form') { assert.deepEqual(got, want); return; }
    if (blocks) { assert.equal(got.v, false); assert.equal(got.state, 'home_content'); if (want.v) refused++; }
    else { if (want.v) kept++; assert.equal(got.v, want.v); assert.equal(got.state, want.state); assert.deepEqual(got.reads.filter(x => !x.startsWith('evaluate')), want.reads); }
    assert.deepEqual(got.actions, []);
  }), { numRuns: 2000 });
  assert.ok(refused > 100 && kept > 50, `refused ${refused}, still verified ${kept}`); console.log(`[switched on] Home proof: verified today but refused ${refused}, still verified ${kept}`);
});
test('DEFECT-REPORT-06 switched on | TESTED | the recorded case: an edited field or a Save-type control on Home is not clean Home to pageKind or to the retained-window proof; an ordinary Home page still is', async () => {
  const formsKind = (forms, switches) => pageKind({ isClosed: () => false, url: () => HOME, evaluate: async fn => fn.name === 'homeFormsInPage' ? forms : probeObs({}) }, { anchor: true, switches });
  assert.equal(await formsKind({ ...NO_FORMS, typed_text: 1 }, { typed_text: true }), 'unknown');
  assert.equal(await formsKind({ ...NO_FORMS, save_control: 1 }, { save_control: true }), 'unknown');
  assert.equal(await formsKind({ ...NO_FORMS, typed_text: 1 }, { save_control: true, frame: true }), 'home_clean');
  assert.equal(await formsKind(NO_FORMS, { typed_text: true, save_control: true, frame: true }), 'home_clean');
  for (const [form, forms] of [['typed_text', { ...NO_FORMS, typed_text: 1 }], ['save_control', { ...NO_FORMS, save_control: 1 }]]) {
    const p = surface(); p.evaluate = async fn => { p.s.reads.push(`evaluate:${fn.name}`); return forms; };
    const r = runnerOn(p);
    assert.equal(await withHomeSwitches([form], () => r.workerTeardownHome()), false, form);
    assert.equal(r.homeCheck.state, 'home_content');
    assert.equal(await withHomeSwitches([form], () => r.reportReviewResolved()), true, form);
  }
  const p = surface(); p.evaluate = async fn => { p.s.reads.push(`evaluate:${fn.name}`); return NO_FORMS; };
  const r = runnerOn(p);
  assert.equal(await withHomeSwitches([...HOME_BLOCKER_FORMS], () => r.workerTeardownHome()), true);
  assert.equal(p.s.reads.filter(x => x === 'evaluate:homeFormsInPage').length, 2);
  assert.deepEqual(p.s.actions, []);
});
