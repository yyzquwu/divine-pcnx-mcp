import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
// 0.18.45 (h2): first browser launch after a handover (Nov 12 11:06Z). Pass 1 clicks Enterprise; the owned Netsmart popup
// stops at the pinned-identifier step and the Next action is refused (surface_changed) with the popup still open. Then
// the connector must, with no person and nothing typed, either see the in-flight sign-in finish (verified Home resumes
// the queue) or, at the backoff time, restart its own sign-in from a routable state, and never refuse its own retry with
// UNEXPECTED_OPEN_FORM because of its own popup. Person-only states stay person-only.
// A real Runner, real auth.mjs routing and the real server on a synthetic surface (no browser). Temp state; port 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { randomUUID, createHash } from 'node:crypto';
import { Runner, origin } from './report.mjs';
import { lockedHome } from './idle-session.mjs';
import { createServer } from './server.mjs';
import { closeStaleSignInPopups, restartOwnSignIn, bootstrapTaskSession } from './auth.mjs';
import { AutoReconnect, CODES, routingAttempt } from './auto-reconnect.mjs';

const dirs = [];
test.after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-first-')); dirs.push(d); return d; };
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 5)); } return false; };
const MIN = 60000, ID = 'synthetic.user@example.test', HASH = createHash('sha256').update(ID).digest('hex');
const NETSMART = 'https://auth.netsmartcloud.com/oauth2/fixture';

// The owned identity-provider popup. view: 'pinned_id' (Netsmart ID box holding the pinned ID), 'password', 'mfa',
// 'okta_push', 'empty_id', 'spinner' (no prompt), 'foreign' (another origin).
function popupFor(world, opener) {
  const p = { closed: false, closes: 0, view: world.popupView, isClosed: () => p.closed, close: async () => { p.closed = true; p.closes++; },
    url: () => p.view === 'foreign' ? 'https://example.com/elsewhere' : NETSMART, opener: async () => opener, on() {}, off() {}, mainFrame: () => p, exposeBinding: async () => {},
    evaluate: async () => { throw new Error('the popup document is never evaluated in this fixture'); } };
  const body = () => ({ pinned_id: 'Sign In Netsmart ID Next', empty_id: 'Sign In Netsmart ID Next', password: 'Enter password', mfa: 'Approve sign in request', okta_push: 'Okta Verify Push notification sent', spinner: '', foreign: '', unknown_controls: 'More information required Next' })[p.view];
  const idBox = () => ['pinned_id', 'empty_id'].includes(p.view);
  p.locator = sel => {
    if (sel === 'body') return { innerText: async () => body(), count: async () => 1 };
    if (sel.startsWith('#idp-discovery-username')) return { count: async () => idBox() ? 1 : 0, inputValue: async () => p.view === 'pinned_id' ? ID : '', isVisible: async () => idBox() };
    if (sel === '#idp-discovery-submit') return { isVisible: async () => idBox(), evaluate: async fn => {
      // The fenced arm on the popup control is where pass 1 is refused (world.popupArm), as on Nov 12 11:06Z.
      if (fn.name === 'surfaceFence') return world.popupArm;
      world.nextSent++; if (world.afterNext) world.afterNext(p); return true; } };
    if (sel.includes('password') || sel.includes('one-time-code') || sel.includes('type="email"')) return { count: async () => p.view === 'password' ? 1 : 0 };
    // 0.18.46: any visible interactive control on a page not otherwise recognized (integration review).
    if (sel.startsWith('input:visible,button:visible')) return { count: async () => p.view === 'unknown_controls' ? 1 : 0 };
    return { count: async () => 0, isVisible: async () => false };
  };
  p.getByRole = (role, o = {}) => ({ isVisible: async () => role === 'textbox' && /Netsmart ID/.test(o.name) && idBox() });
  return p;
}
// The connector's own main page, on PCNX Home, with the real capture fence for Enterprise run in a synthetic renderer.
function world({ popupView = 'pinned_id', popupArm = { safe: false }, mainDialogBenign = true, retry = 'success' } = {}) {
  const w = { popupView, popupArm, mainDialogBenign, retry, enterpriseClicks: 0, nextSent: 0, reloads: 0, popups: [], afterNext: null };
  const captures = new Set(), listeners = new Set();
  class Element {
    getClientRects() { return [1]; } getAttribute() { return null; } hasAttribute() { return false; }
    matches(s) { return s.split(',').includes('button'); } querySelectorAll() { return []; } querySelector() { return null; } getRootNode() { return renderer.document; }
    constructor(tag, text) { this.tag = tag; this.isConnected = true; this.namespaceURI = 'http://www.w3.org/1999/xhtml'; this.attributes = []; this.childNodes = [{ nodeType: 3, textContent: text }]; }
  }
  const el = new Element('button', 'Login with Enterprise Credentials');
  const st = { signed: false, url: `${origin}/#/home`, dialog: false, enterpriseHidden: false };
  const renderer = { window: {}, document: { querySelectorAll: s => s === '*' ? [el] : s.startsWith('button') ? [el] : [] }, Element, Node: { TEXT_NODE: 3 }, crypto: { randomUUID }, console,
    getComputedStyle: () => ({ visibility: 'visible', display: 'inline', content: 'none' }), addEventListener: (n, fn) => { if (n === 'click') captures.add(fn); }, removeEventListener: (n, fn) => { if (n === 'click') captures.delete(fn); }, MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } } };
  const context = createContext(renderer), run = (fn, arg, element) => { renderer.arg = arg; renderer.el = element; return runInContext(`(${fn.toString()})(el,arg)`, context); };
  const control = visible => ({ isVisible: async () => visible(), isEnabled: async () => true, count: async () => visible() ? 1 : 0, first() { return this; }, last() { return this; }, filter() { return this; }, innerText: async () => '', inputValue: async () => '', click: async () => {}, waitFor: async () => {} });
  const openPopup = () => { const p = popupFor(w, page); w.popups.push(p); for (const fn of listeners) fn(p); return p; };
  const enterprise = () => ({ ...control(() => !st.signed && !st.enterpriseHidden), evaluate: async (fn, arg) => run(fn, arg, el), click: async () => {
    const event = { composedPath: () => [el], stopImmediatePropagation() { this.blocked = true; }, preventDefault() { this.blocked = true; } };
    for (const c of [...captures]) { c(event); if (event.blocked) return; }
    w.enterpriseClicks++;
    if (w.enterpriseClicks > 1 && w.retry === 'success') { st.signed = true; return; } // the restarted sign-in completes
    st.enterpriseHidden = true; st.dialog = true; openPopup(); // PCNX waits behind its sign-in dialog while the popup works
  } });
  const ctx = { ...shadowFreeContext, on() {}, off() {}, pages: () => [page, ...w.popups.filter(p => !p.closed)], addInitScript: async () => {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, storageState: async () => ({ cookies: [], origins: [] }), newPage: async () => page, close: async () => {} };
  const page = {
    url: () => st.url, isClosed: () => false, bringToFront: async () => {}, goto: async () => {}, close: async () => {}, opener: async () => null, waitForNavigation: async () => {},
    reload: async () => { w.reloads++; st.dialog = false; st.enterpriseHidden = false; },
    on: (n, fn) => { if (n === 'popup') listeners.add(fn); }, off: (n, fn) => { if (n === 'popup') listeners.delete(fn); },
    mainFrame: () => page, exposeBinding: async (name, fn) => { renderer[name] = receipt => Promise.resolve(fn({ frame: page }, receipt)); },
    evaluate: async (fn, arg) => {
      if (arg?.blockers && arg.href) {
        const stable = !arg.mutationKey || renderer.window[arg.mutationKey]?.unchanged() === true;
        return { home: st.url === arg.href, logout: st.signed, divine: st.signed, clear: stable && !(st.dialog && !st.signed) };
      }
      return fn === lockedHome ? false : fn.name === 'surfaceFence' && arg === undefined ? !st.dialog || w.mainDialogBenign : run(fn, undefined, arg);
    },
    context: () => ctx,
    getByRole: (role, o = {}) => role === 'button' && o.name === 'Logout' ? control(() => st.signed) : role === 'button' && o.name === 'Login with Enterprise Credentials' ? enterprise() : control(() => false),
    getByText: () => control(() => false),
    locator: sel => {
      if (sel === 'body') return { ...control(() => true), innerText: async () => st.signed ? 'AVPM | DIVI | Fixture' : 'Sign in' };
      if (sel.includes('[role="dialog"]')) return control(() => st.dialog && !st.signed);
      if (sel.startsWith('#app-login-niam')) return control(() => !st.signed && !st.enterpriseHidden);
      return control(() => false);
    },
  };
  w.st = st; w.page = page; w.ctx = ctx;
  w.finishInFlight = () => { for (const p of w.popups) p.closed = true; st.dialog = false; st.enterpriseHidden = false; st.signed = true; };
  return w;
}
const authFor = () => ({ cfg: { auto_sign_in: true, reuse_session: false, headless: false, session_identifier_sha256: HASH }, saved: true, session: null, session_error: false, vault: { exists: async () => false, load: async () => { throw new Error('a credential must never be read'); }, save: async () => {} } });
function runnerFor(w, guard) {
  const a = authFor();
  const r = new Runner('unused', undefined, { autoReconnect: guard, prepareAuth: async () => a, localVault: async () => ({ cfg: a.cfg, vault: a.vault }) });
  Object.assign(r, { browser: { isConnected: () => true, close: async () => {}, on() {} }, ctx: w.ctx, page: w.page, headless: false, auth: a, cleanHomeProofMs: 60 });
  return r;
}
// Fake guard time is kept well before real time: the server's recovery timer compares next_allowed_at with the real clock.
function fakeClock(start = Date.parse('2026-11-07T18:00:00.000Z')) { const t = { now: start, up: 1000, mono: 1000 }; return { t, opts: { clock: () => t.now, uptime: () => t.up, monotonic: () => t.mono }, advance(ms) { t.now += ms; t.up += ms / 1000; t.mono += ms; } }; }
async function serve(r, g) {
  const stateDir = await tempDir(), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner: r, autoReconnect: g, alertWebhook: '', browserWorkers: 1, autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5 });
  return { app, done: () => app.close() };
}
const headers = app => ({ 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' });
const post = (app, url, body = {}) => fetch(app.base + url, { method: 'POST', headers: headers(app), body: JSON.stringify(body) });
const get = (app, url) => fetch(app.base + url, { headers: headers(app) }).then(r => r.json());
// Pass 1 exactly as on Nov 12 11:06Z: explicit session/open, Enterprise clicked, Next refused, popup left open.
async function firstPass(app, w, g) {
  const res = await post(app, '/api/session/open', { interactive: false });
  const body = await res.json();
  assert.equal(res.status, 200); assert.equal(body.state, 'sign_in_required');
  const diag = body.auth_session.last_task;
  assert.deepEqual([diag.reason, diag.actions, diag.enterprise_actions, diag.provider_actions, diag.open_popups], ['surface_changed', ['Enterprise', 'Next'], 1, 0, 1]);
  assert.deepEqual(diag.surface, { step: 'arm', control: 'Next', page: 'popup' }, 'which check refused is now recorded');
  assert.equal(w.nextSent, 0); assert.equal(w.popups.length, 1); assert.equal(w.popups[0].closed, false);
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().last_failure_code, 'not_ready');
}

test('first launch: inside the backoff the connector leaves its in-flight popup alone; if that sign-in finishes, Home resumes the queue with no new attempt', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world(), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    await firstPass(app, w, g);
    await new Promise(res => setTimeout(res, 150));
    assert.equal(w.popups[0].closed, false, 'not closed inside the backoff'); assert.equal(w.reloads, 0); assert.equal(w.enterpriseClicks, 1);
    w.finishInFlight(); // the popup sign-in completes by itself
    assert.ok(await until(() => !app.queue.paused), 'verified Home resumed the queue');
    assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().attempts_today, w.enterpriseClicks, w.nextSent], [0, 1, 1, 0]);
    assert.equal(g.state.last_reset_by, 'verified_home');
  } finally { await done(); }
});

test('first launch: at the backoff time the connector restarts its own sign-in (own popup closed, own stuck Home reloaded) and the retry routes; no UNEXPECTED_OPEN_FORM', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world(), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    await firstPass(app, w, g);
    await new Promise(res => setTimeout(res, 100));
    assert.equal(w.enterpriseClicks, 1);
    c.advance(5 * MIN);
    assert.ok(await until(() => !app.queue.paused), 'the retry signed in and resumed the queue');
    assert.deepEqual([w.popups[0].closed, w.popups[0].closes, w.reloads, w.enterpriseClicks, w.nextSent], [true, 1, 1, 2, 0]);
    assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().attempts_today], [0, 2]);
    const s = await get(app, '/api/status');
    assert.equal(s.hold, null); assert.equal(s.auth_session.stale_signin_popups_closed, 1); assert.equal(s.auth_session.signin_page_resets, 1);
    assert.notEqual(s.auth_session.last_task?.reason, 'surface_changed');
  } finally { await done(); }
});

test('the 11:14Z refusal: an explicit Connect after the backoff is not refused for the connector\'s own popup', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world(), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    await firstPass(app, w, g);
    app.queue.paused = true; // keep the recovery loop out of the way: this is the explicit request path only
    c.advance(8 * MIN);
    const res = await post(app, '/api/session/open', { interactive: false });
    assert.equal(res.status, 200); const b = await res.json();
    assert.notEqual(b.code, 'UNEXPECTED_OPEN_FORM'); assert.equal(b.state, 'ready');
    assert.deepEqual([w.popups[0].closed, w.enterpriseClicks, w.nextSent], [true, 2, 0]);
  } finally { await done(); }
});

test('retries keep their schedule while the fence keeps refusing: one attempt per backoff step, never typing, never stopping', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world({ retry: 'same' }), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    await firstPass(app, w, g);
    for (const [step, n] of [[5, 2], [10, 3], [20, 4]]) {
      c.advance(step * MIN);
      assert.ok(await until(() => g.snapshot().attempts_today === n && !g.snapshot().in_flight), `attempt ${n} at the ${step}-minute step: ${JSON.stringify(g.snapshot())} ${JSON.stringify((await get(app, '/api/status')).hold?.auto_recovery)} ${JSON.stringify(r.taskAuthDiagnostics)}`);
      await new Promise(res => setTimeout(res, 60));
      assert.equal(g.snapshot().attempts_today, n, 'nothing early');
    }
    assert.equal(w.nextSent, 0, 'the refused Next was never sent'); assert.equal(w.popups.filter(p => !p.closed).length, 1, 'each retry restarted from its own fresh popup');
    assert.equal((await get(app, '/api/status')).hold.auto_recovery.waiting, null, 'not parked as unexpected_page');
  } finally { await done(); }
});

for (const [view, label] of [['unknown_controls', 'an unrecognized page with a control (for example More information required)'], ['password', 'a password box'], ['mfa', 'a Microsoft verification prompt'], ['okta_push', 'an Okta Verify push page'], ['empty_id', 'an empty Netsmart ID box'], ['foreign', 'another origin']]) {
  test(`person-only: an own popup showing ${label} is never closed or routed past; the main page is not reloaded`, async () => {
    const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world({ popupView: 'pinned_id' }), r = runnerFor(w, g);
    const { app, done } = await serve(r, g);
    try {
      await firstPass(app, w, g);
      w.popups[0].view = view; // the popup moved on to a person-only page
      c.advance(5 * MIN);
      await new Promise(res => setTimeout(res, 250));
      assert.deepEqual([w.popups[0].closed, w.reloads, w.enterpriseClicks, w.nextSent], [false, 0, 1, 0]);
      assert.equal(app.queue.paused, true);
    } finally { await done(); }
  });
}

test('person-only: an unrecognized dialog on the main page is never reloaded away; the connector waits', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world({ mainDialogBenign: false, popupArm: { safe: true, documentId: 'x' } }), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    const res = await post(app, '/api/session/open', { interactive: false });
    assert.equal(res.status, 200);
    assert.equal(r.taskAuthDiagnostics.surface.check, 'dialog'); assert.equal(r.taskAuthDiagnostics.surface.check_page, 'main');
    c.advance(5 * MIN);
    assert.ok(await until(async () => (await get(app, '/api/status')).hold?.auto_recovery?.waiting === 'unexpected_page'));
    assert.deepEqual([w.reloads, w.enterpriseClicks, w.nextSent], [0, 1, 0], 'the unknown dialog was left exactly as it was');
    assert.equal(w.popups[0].closed, true, 'only the own pinned-ID popup was closed');
  } finally { await done(); }
});

test('a page the connector did not open is never closed by the restart', async () => {
  const w = world(), r = runnerFor(w, null);
  const stranger = popupFor({ popupView: 'spinner' }, w.page); w.popups.push(stranger);
  r.signInPopups = [];
  const out = await restartOwnSignIn(r);
  assert.deepEqual([stranger.closed, out.outcome, w.reloads], [false, 'other_page', 0]);
});

test('closeStaleSignInPopups: the pinned ID page and a no-prompt page close; every prompt and other origin stays', async () => {
  for (const [view, closes] of [['pinned_id', true], ['spinner', true], ['password', false], ['mfa', false], ['okta_push', false], ['empty_id', false], ['foreign', false], ['unknown_controls', false]]) {
    const w = world(), r = runnerFor(w, null), p = popupFor({ popupView: view }, w.page);
    w.popups.push(p); r.signInPopups = [p];
    assert.equal(await closeStaleSignInPopups(r), closes ? 1 : 0, view); assert.equal(p.closed, closes, view);
  }
  const w = world(), r = runnerFor(w, null), p = popupFor({ popupView: 'pinned_id' }, w.page); w.popups.push(p); r.signInPopups = [p]; r.authPending = true;
  assert.equal(await closeStaleSignInPopups(r), 0, 'never while a verification is pending');
});

test('Next sent, then nothing recognizable until the timeout: identity_unresolved, watch-only, no further attempt (no repeated prompt)', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world({ popupArm: { safe: true, documentId: 'x' }, retry: 'same' });
  w.afterNext = p => { p.view = 'spinner'; };
  const r = runnerFor(w, g);
  // The fixture's popup arm cannot deliver a receipt, so the same router runs as an attended pass (unfenced), as at 11:15Z.
  const result = await routingAttempt(r, { attended: g.beginAttended(), source: 'sign_in' }, () => bootstrapTaskSession(w.page, () => r.isAuthenticated(), { runner: r, identifierHash: HASH, timeout: 700 }));
  assert.equal(w.nextSent, 1); assert.equal(result.reason, 'identity_unresolved');
  const g2 = await AutoReconnect.open({ dir: await tempDir(), ...c.opts });
  await g2.settle(await g2.reserve('sign_in'), { ok: false, stop_code: 'identity_unresolved' });
  assert.deepEqual([g2.snapshot().needs_person, g2.snapshot().person_needed], [true, 'identity_unresolved']);
  c.advance(6 * 3600000);
  await assert.rejects(g2.reserve('sign_in'), e => e.code === CODES.VERIFICATION, 'watch-only: no attempt that could send another prompt');
});
