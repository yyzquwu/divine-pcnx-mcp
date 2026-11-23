import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
// 0.18.46 integration: the first-launch sign-in sequence (Nov 12 11:06Z) on one running in-process instance with every
// 0.18.45 part active (hold watch, lock repair, freshness, usage, worker pool of 1). Synthetic surface copied from
// first-launch.test.mjs (no browser, no PCNX, nothing typed); temp state, port 0.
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
import { AutoReconnect } from './auto-reconnect.mjs';

const dirs = [];
test.after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-integ46-')); dirs.push(d); return d; };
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

test('0.18.46 first launch on one instance: own popup left inside the backoff, own sign-in restarted at the backoff, diagnostics shown, verified Home resumes', async () => {
  const c = fakeClock(), g = await AutoReconnect.open({ dir: await tempDir(), ...c.opts }), w = world({ retry: 'same' }), r = runnerFor(w, g);
  const { app, done } = await serve(r, g);
  try {
    // Pass 1 (explicit session/open): Enterprise clicked, the popup's Next refused, the connector's own popup left open.
    const first = await (await post(app, '/api/session/open', { interactive: false })).json();
    assert.equal(first.state, 'sign_in_required');
    assert.deepEqual(first.auth_session.last_task.surface, { step: 'arm', control: 'Next', page: 'popup' });
    assert.equal(first.auth_session.last_task.open_popups, 1);
    let s = await get(app, '/api/status');
    assert.equal(s.auto_reconnect.retrying, true); assert.equal(s.auto_reconnect.stopped, false); assert.ok(s.auto_reconnect.next_allowed_at);
    assert.equal(s.hold.reason, 'sign_in'); assert.ok(s.hold_policy && s.lock_repair && s.freshness, '0.18.45 parts active on the same instance');
    // Inside the backoff nothing is closed, reloaded or retried.
    await new Promise(res => setTimeout(res, 150));
    assert.deepEqual([w.popups[0].closed, w.reloads, w.enterpriseClicks], [false, 0, 1]);
    // At the backoff time: own popup closed, own stuck Home reloaded, one retry (which is refused again: retry 'same').
    c.advance(5 * 60000);
    assert.ok(await until(async () => (await get(app, '/api/status')).hold?.auto_recovery?.last_restart === 'reloaded'), 'last_restart shown');
    assert.ok(await until(() => w.enterpriseClicks === 2 && !g.snapshot().in_flight));
    assert.deepEqual([w.popups[0].closed, w.reloads, w.nextSent], [true, 1, 0], 'restarted from its own state; nothing typed, Next never sent');
    s = await get(app, '/api/status');
    assert.notEqual(s.auth_session.last_task?.code, 'UNEXPECTED_OPEN_FORM'); assert.equal(s.hold.auto_recovery.waiting, null); assert.equal(s.auto_reconnect.consecutive_failures, 2);
    // The second pass's popup finishes by itself: verified Home resumes the queue with no Connect.
    w.finishInFlight();
    assert.ok(await until(() => !app.queue.paused), 'verified Home resumed the queue');
    // The streak ends with the verified Home, also when the resume raced the last route's settling (0.18.46 review fix).
    assert.ok(await until(async () => (await get(app, '/api/status')).auto_reconnect.retrying === false, 2000), 'failure streak ended after verified Home');
    s = await get(app, '/api/status');
    assert.equal(s.hold, null); assert.equal(s.auto_reconnect.consecutive_failures, 0); assert.equal(w.enterpriseClicks, 2);
  } finally { await done(); }
});
