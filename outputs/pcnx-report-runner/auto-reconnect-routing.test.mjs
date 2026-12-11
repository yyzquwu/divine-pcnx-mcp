// 0.18.43 auto-reconnect latch: integration tests. A real Runner, real auth.mjs routing and the real server, on a fully
// synthetic PCNX surface (plain objects, no browser). State is in temp directories; the server binds port 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, readdir } from 'node:fs/promises';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {createContext,runInContext} from 'node:vm';
import {randomUUID} from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { Runner, origin } from './report.mjs';
import { lockedHome } from './idle-session.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import { autoSignIn, bootstrapTaskSession, ENTERPRISE_SETTLE_MS } from './auth.mjs';
import { AutoReconnect, CODES, installAutoReconnect, currentAutoReconnect, gateRoute, FAILING_STATUS_MESSAGE, PERSON_STATUS_MESSAGES } from './auto-reconnect.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
test.after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-arr-')); dirs.push(d); return d; };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 5)); } return false; };
const refused = code => e => e.code === code && e.auto_reconnect_refusal === true && e.status === 409;
const census = { report: 'census', start_date: '2026-10-01', end_date: '2026-10-20', programs: ['ALL'], format: 'xlsx' };
const HASH = 'a'.repeat(64);
const MFA_PAGE = 'https://login.microsoftonline.com/fixture';

// A synthetic PCNX page. outcome: what clicking Login with Enterprise Credentials does ('success' | 'mfa' | 'credentials').
function surface({ signed = false, outcome = 'success', lockedSurface = true } = {}) {
  // Run the production proof's document callbacks in a synthetic renderer. Browser
  // lifecycle/mutation delivery is covered separately with actual Chromium pages.
  const captures=new Set();
  class Element {
    attachShadow(){} getClientRects(){return [1];} getAttribute(){return null;} hasAttribute(){return false;}
    matches(s){return s.split(',').includes(this.tag==='dialog'?'dialog[open]':'button');}
    querySelectorAll(){return [];} querySelector(){return null;}
    getRootNode(){return renderer.document;}
    constructor(tag,text){this.tag=tag;this.isConnected=true;this.namespaceURI='http://www.w3.org/1999/xhtml';this.attributes=[];this.childNodes=[{nodeType:3,textContent:text}];}
  }
  const el=new Element('button','Login with Enterprise Credentials'),dialog=new Element('dialog','Review');
  const renderer={window:{},document:{querySelectorAll:s=>s==='*'?[el]:s.includes('dialog')?(st.dialog?[dialog]:[]):s.startsWith('button')?[el]:[]},Element,Node:{TEXT_NODE:3},crypto:{randomUUID},console,
    getComputedStyle:()=>({visibility:'visible',display:'inline',content:'none'}),addEventListener:(name,fn)=>{if(name==='click')captures.add(fn);},removeEventListener:(name,fn)=>{if(name==='click')captures.delete(fn);},MutationObserver:class{observe(){}disconnect(){}takeRecords(){return [];}}};
  const context=createContext(renderer),evaluate=(fn,arg,element)=>{renderer.arg=arg;renderer.el=element;return runInContext(`(${fn.toString()})(el,arg)`,context);};
  const st = { signed, outcome, url: `${origin}/#/home`, closed: false, clicks: 0, fronted: 0, contextReads: 0, lockedSurface, dialog: false, body: '', emailInput: false };
  const control = visible => ({ isVisible: async () => visible(), isEnabled: async () => true, count: async () => visible() ? 1 : 0, first() { return this; }, last() { return this; }, filter() { return this; }, innerText: async () => '', inputValue: async () => '', click: async () => {}, waitFor: async () => {}, evaluateAll: async () => [] });
  const enterprise = () => ({ ...control(() => !st.signed && st.url.startsWith(origin)), evaluate:async(fn,arg)=>evaluate(fn,arg,el), click: async () => {
    const event={blocked:false,composedPath:()=>[el],stopImmediatePropagation(){this.blocked=true;},preventDefault(){this.blocked=true;}};
    for(const capture of [...captures]){capture(event);if(event.blocked)return;}
    st.clicks++; if (st.outcome === 'success') st.signed = true; else if (st.outcome === 'none') return; else { st.url = MFA_PAGE; st.body = st.outcome === 'mfa' ? 'Approve sign in request' : ''; st.emailInput = st.outcome === 'credentials'; }
  } });
  const ctx = { on(){},off(){},pages: () => [page], addInitScript: async () => {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, storageState: async () => ({ cookies: [], origins: [] }), newPage: async () => page, close: async () => {} };
  const page = {
    url: () => st.url, isClosed: () => st.closed, bringToFront: async () => { st.fronted++; }, reload: async () => {}, goto: async () => {}, close: async () => { st.closed = true; }, on() {}, off() {}, opener: async () => null, waitForNavigation: async () => {},
    mainFrame:()=>page,exposeBinding:async(name,fn)=>{renderer[name]=receipt=>Promise.resolve(fn({frame:page},receipt));},
    evaluate: async (fn,arg) => fn === lockedHome ? !st.signed && st.lockedSurface : evaluate(fn,undefined,arg),
    context: () => { st.contextReads++; return ctx; },
    getByRole: (role, o = {}) => role === 'button' && o.name === 'Logout' ? control(() => st.signed) : role === 'button' && o.name === 'Login with Enterprise Credentials' ? enterprise() : control(() => false),
    getByText: () => control(() => false),
    locator: sel => {
      if (sel === 'body') return { ...control(() => true), innerText: async () => st.url === MFA_PAGE ? st.body : st.signed ? 'AVPM | DIVI | Fixture' : 'Locked' };
      if (sel.startsWith('#app-login-niam-unlock-button')) return control(() => !st.signed && st.url.startsWith(origin));
      if (sel.includes('input[type="email"]')) return control(() => st.emailInput);
      if (sel.includes('[role="dialog"]') || sel.includes('[id^="nxSubmitButton_"]')) return control(() => st.dialog);
      return control(() => false);
    },
  };
  return { st, page, ctx };
}
const auth = () => ({ cfg: { auto_sign_in: true, reuse_session: false, headless: false, session_identifier_sha256: HASH }, saved: true, session: null, session_error: false, vault: { exists: async () => false, load: async () => null, save: async () => {} } });
// raw: the injected bootstrap for paths that call this.bootstrapTaskSession. A Runner's open/signIn path uses real auth.mjs routing.
function makeRunner({ guard = null, signed = false, outcome = 'success', lockedSurface = true, rawResult = { ready: true, reason: 'authenticated' }, pw } = {}) {
  const { st, page, ctx } = surface({ signed, outcome, lockedSurface });
  const boot = { calls: 0, result: rawResult };
  const raw = async () => { boot.calls++; if (boot.result.ready) st.signed = true; return { ...boot.result, popups: [], diagnostics: {} }; };
  const a = auth();
  const r = new Runner('unused', pw, { bootstrapTaskSession: raw, autoReconnect: guard, prepareAuth: async () => a, localVault: async () => ({ cfg: a.cfg, vault: a.vault }) });
  Object.assign(r, { browser: { isConnected: () => true, close: async () => {}, on() {} }, ctx, page, headless: false, auth: a, cleanHomeProofMs: 60 });
  return { r, st, boot };
}
function clock(start = Date.parse('2026-11-07T18:00:00.000Z')) {
  const t = { now: start, up: 500000, mono: 1000 };
  return { t, opts: { clock: () => t.now, uptime: () => t.up, monotonic: () => t.mono }, advance(ms) { t.now += ms; t.up += ms / 1000; t.mono += ms; } };
}
async function guardIn(dir, c = clock(), config = {}, extra = {}) { return AutoReconnect.open({ dir, config, ...c.opts, ...extra }); }
// 0.18.45 (H): there is no stop. `latched` now means "inside the retry wait after one failed automatic attempt": the
// fake clock does not move, so every unattended path is refused AUTO_RECONNECT_COOLDOWN (reason backoff) until a test
// advances it. `failing(c, n)` leaves n failures in a row with the clock just past the last one.
async function latched(c = clock()) { const dir = await tempDir(); const g = await guardIn(dir, c); await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' }); return g; }
async function failing(c = clock(), n = 2) { const g = await guardIn(await tempDir(), c); for (let i = 0; i < n; i++) { if (i) c.advance(Date.parse(g.snapshot().next_allowed_at) - c.t.now); await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' }); } return g; }
const MIN = 60000;
async function serve(options) {
  const stateDir = await tempDir(), downloads = path.join(stateDir, 'downloads');
  await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, alertWebhook: '', browserWorkers: 1, autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5, ...options });
  return { app, stateDir, privateDir: path.join(stateDir, 'private'), done: () => app.close() };
}
const headers = (app, extra = {}) => ({ 'X-PCNX-Token': app.token, 'Content-Type': 'application/json', ...extra });
const post = (app, url, body = {}, extra = {}) => fetch(app.base + url, { method: 'POST', headers: headers(app, extra), body: JSON.stringify(body) });
const get = (app, url) => fetch(app.base + url, { headers: headers(app) }).then(r => r.json());

// ---- every entry point, while latched: no routing, clean refusal -----------------------------------------------------
const noRouting = ({ st, boot }) => { assert.equal(st.clicks, 0, 'no Enterprise click'); assert.equal(boot.calls, 0, 'no bootstrap call'); assert.equal(st.contextReads, 0, 'routing never started'); };
for (const [name, run] of [
  ['Runner.open({interactive:false}) (job start, session/open interactive:false)', r => r.open({ interactive: false })],
  ['Runner.open({interactive:true}) unattended', r => r.open({ interactive: true })],
  ['Runner.connect({interactive:false}) (auto-recovery)', r => r.connect({ interactive: false })],
  ['Runner.connect({interactive:true}) (MCP pcnx_connect)', r => r.connect({ interactive: true })],
  ['Runner.signIn', r => r.signIn({})],
  ['autoSignIn called directly (unscoped future path)', r => autoSignIn(r)],
  ['bootstrapTaskSession called directly (unscoped future path)', r => r.bootstrapTaskSession(r.page, () => false, {})],
  ['bootstrapTaskSession propagation (task page, worker, background, report search reload)', r => r.bootstrapTaskSession(r.page, () => false, { propagate: true })],
  ['Runner.restoreSessionOnly on a locked page (session/reuse)', r => r.restoreSessionOnly(() => true)],
]) {
  test(`in the retry wait: ${name} refuses with AUTO_RECONNECT_COOLDOWN (next_allowed_at) and routes nothing`, async () => {
    const g = await latched(), x = makeRunner({ guard: g });
    await assert.rejects(run(x.r), e => refused(CODES.COOLDOWN)(e) && !!e.next_allowed_at);
    noRouting(x);
    assert.equal(g.snapshot().attempts_today, 1, 'a refusal is not an attempt (the one is the failed attempt)');
    assert.equal(g.stopped, false);
  });
}
test('in the retry wait: the cold session/reuse probe is refused before any browser launches', async () => {
  const g = await latched(); let launches = 0;
  const x = makeRunner({ guard: g, pw: { chromium: { launch: async () => { launches++; throw new Error('must not launch'); } } } });
  const session = { cookies: [], origins: [] };
  Object.assign(x.r, { page: null, ctx: null, browser: null, localVault: async () => ({ cfg: { ...x.r.auth.cfg, reuse_session: true }, vault: { load: async () => session, exists: async () => false } }) });
  await assert.rejects(x.r.restoreSessionOnly(() => true), refused(CODES.COOLDOWN));
  assert.equal(launches, 0); assert.equal(x.boot.calls, 0);
});
test('latched: finishVerification only observes (no routing, no refusal, no journal flood)', async () => {
  const g = await latched(), x = makeRunner({ guard: g });
  const s = await x.r.finishVerification();
  assert.equal(s.state, 'sign_in_required');
  noRouting(x);
  x.st.signed = true;
  assert.equal((await x.r.finishVerification()).state, 'ready', 'a completed human sign-in is still observed');
  assert.equal(x.boot.calls, 0);
});
test('latched: a Runner built without its own guard (historical inquiry) is gated by the process-wide guard', async () => {
  const g = await latched(), uninstall = installAutoReconnect(g);
  try {
    const x = makeRunner({ guard: null });
    await assert.rejects(x.r.open({ interactive: false }), refused(CODES.COOLDOWN));
    noRouting(x);
  } finally { uninstall(); }
});
test('latched: reusing an already authenticated page is not routing and still works', async () => {
  const g = await latched(), x = makeRunner({ guard: g, signed: true });
  assert.equal((await x.r.open({ interactive: false })).state, 'ready');
  noRouting(x);
});
test('latched: unattended interactive open still fronts the window (existing behavior) but does not route', async () => {
  const g = await latched(), x = makeRunner({ guard: g });
  await assert.rejects(x.r.open({ interactive: true }), refused(CODES.COOLDOWN));
  assert.equal(x.st.fronted, 1);
  assert.equal(x.st.clicks, 0);
});

// ---- positive controls and the first-failure latch -------------------------------------------------------------------
test('not latched: a job-start open restores the session through real routing, inside one reserved attempt', async () => {
  const dir = await tempDir(), c = clock(), g = await guardIn(dir, c), x = makeRunner({ guard: g });
  assert.equal((await x.r.open({ interactive: false })).state, 'ready');
  assert.equal(x.st.clicks, 1);
  const s = g.snapshot();
  assert.deepEqual([s.attempts_today, s.stopped, s.last_outcome, s.in_flight], [1, false, 'ok', false]);
  assert.ok(s.last_verified_auth_at);
});
test('MFA on job start routes once, then automatic routing only watches: no second prompt, even after a restart forgets MFA', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c), x = makeRunner({ guard: g, outcome: 'mfa' });
  const s = await x.r.open({ interactive: false });
  assert.equal(s.state, 'sign_in_required'); assert.equal(x.st.clicks, 1); assert.equal(x.r.authPending, true);
  assert.deepEqual([g.stopped, g.snapshot().needs_person, g.snapshot().person_needed], [false, true, 'mfa_required']);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'auto-reconnect.json'), 'utf8')).person_needed, 'mfa_required');
  x.r.authPending = false; // a restart forgets authPending; the durable person-needed wait does not
  c.advance(12 * 3600000);
  await assert.rejects(x.r.open({ interactive: false }), refused(CODES.VERIFICATION));
  assert.equal(x.st.clicks, 1);
});
test('credentials, identifier and unknown failures each count once; routing ran exactly once; a password prompt retries hourly', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g, outcome: 'credentials' });
  await x.r.open({ interactive: false });
  assert.equal(x.st.clicks, 1); assert.equal(g.snapshot().last_failure_code, 'credentials_required'); assert.equal(x.r.authPending, false);
  assert.equal(g.snapshot().needs_person, true); assert.equal(Date.parse(g.snapshot().next_allowed_at) - Date.parse(g.snapshot().last_attempt_at), 60 * MIN);
});
test('an authenticated-but-not-Home result is not success (not_ready latch)', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g });
  const original = x.st;
  const route = x.r.page.getByRole; x.r.page.getByRole = (role, o) => { const c = route(role, o); if (o?.name === 'Login with Enterprise Credentials') { const click = c.click; c.click = async () => { await click(); original.url = `${origin}/#/form/x`; }; } return c; };
  await x.r.open({ interactive: false });
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().last_failure_code, 'not_ready');
});
test('unattended Connect (MCP): the first pass fails, the visible second pass is refused by the minimum gap, and the not-ready result keeps today\'s hold rules', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g, outcome: 'credentials' });
  const s = await x.r.connect({ interactive: true });
  assert.equal(s.state, 'sign_in_required'); assert.equal(x.st.clicks, 1, 'the second attempt did not route');
  assert.equal(x.st.fronted, 1, 'fronting unchanged'); assert.equal(g.snapshot().last_failure_code, 'credentials_required');
});
test('session/reuse failure on a locked page is a shared failure (Sol r1 finding 1); MFA there makes routing watch-only', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g, rawResult: { ready: false, reason: 'mfa_required' } });
  await assert.rejects(x.r.restoreSessionOnly(() => true), e => e.code === 'SESSION_REUSE_UNAVAILABLE');
  assert.equal(x.boot.calls, 1); assert.equal(g.snapshot().last_failure_code, 'mfa_required'); assert.equal(g.snapshot().needs_person, true);
  await assert.rejects(x.r.restoreSessionOnly(() => true), refused(CODES.VERIFICATION));
  assert.equal(x.boot.calls, 1);
});
test('MFA after a cold session/reuse probe is a person-needed wait with one alert through the server route', async () => {
  const saved = { cookies: [], origins: [] }, launched = [];
  const { ctx } = surface();
  const browser = { newContext: async () => ctx, isConnected: () => launched.includes('open'), close: async () => { launched.push('closed'); launched.splice(launched.indexOf('open'), 1); }, on() {} };
  const a = auth(), r = new Runner('unused', { chromium: { launch: async () => { launched.push('open'); return browser; } } }, { bootstrapTaskSession: async () => ({ ready: false, reason: 'mfa_required', popups: [], diagnostics: {} }), prepareAuth: async () => a, localVault: async () => ({ cfg: { ...a.cfg, reuse_session: true }, vault: { load: async () => saved, exists: async () => false } }) });
  const { app, privateDir, done } = await serve({ runner: r });
  try {
    const res = await post(app, '/api/session/reuse', {});
    assert.equal(res.status, 409); assert.equal((await res.json()).code, 'SESSION_REUSE_UNAVAILABLE');
    assert.equal(launched.includes('closed'), true, 'probe closed');
    const s = await get(app, '/api/status');
    assert.deepEqual([s.auto_reconnect.stopped, s.auto_reconnect.needs_person, s.auto_reconnect.person_needed, s.auto_reconnect.attempts_today, s.auto_reconnect.next_allowed_at], [false, true, 'mfa_required', 1, null]);
    assert.equal(s.message, PERSON_STATUS_MESSAGES.mfa_required);
    const alerts = (await readFile(path.join(privateDir, 'alerts.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(alerts.map(a => [a.event, a.kind, a.code, a.report]), [['auto_reconnect_needs_person', 'sign_in_needs_person', 'mfa_required', null]]);
    const again = await post(app, '/api/session/reuse', {});
    assert.equal(again.status, 409); assert.equal((await again.json()).code, CODES.VERIFICATION);
    assert.equal(launched.filter(x => x === 'closed').length, 1, 'no second probe');
  } finally { await done(); }
});

test('unattended routing never runs over a visible form, dialog or extra page (Sol r1 finding 2); it is not an attempt and attended still routes', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g });
  x.st.dialog = true;
  await assert.rejects(x.r.open({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(x.st.clicks, 0); assert.equal(g.snapshot().attempts_today, 0); assert.equal(g.stopped, false);
  assert.equal((await x.r.finishVerification()).state, 'sign_in_required'); assert.equal(x.boot.calls, 0);
  x.st.dialog = false;
  const pages = x.r.ctx.pages; x.r.ctx.pages = () => [...pages(), { isClosed: () => false }];
  await assert.rejects(x.r.open({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(x.st.clicks, 0);
  x.r.ctx.pages = pages; x.st.dialog = true;
  await x.r.signIn({ attended: g.beginAttended() });
  assert.equal(x.st.clicks, 1, 'a person at the window keeps today\'s behavior');
});

// ---- concurrency -----------------------------------------------------------------------------------------------------
test('concurrent unattended routing paths: only one routes; the other is refused COOLDOWN', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g });
  const results = await Promise.allSettled([x.r.open({ interactive: false }), x.r.open({ interactive: false })]);
  assert.equal(x.st.clicks, 1);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === CODES.COOLDOWN).length, 1);
  assert.equal(g.snapshot().attempts_today, 1);
});
test('concurrent session/open calls keep the existing BUSY mutex', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const [a, b] = await Promise.all([post(app, '/api/session/open', { interactive: false }), post(app, '/api/session/open', { interactive: false })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal((await (a.status === 409 ? a : b).json()).code, 'BUSY');
  } finally { await done(); }
});

// ---- job start and auto-recovery --------------------------------------------------------------------------------------
for (const browserWorkers of [1, 2]) {
  test(`job start in the retry wait (${browserWorkers === 1 ? 'serial run' : 'parallel read'}) is the existing waiting_sign_in path and routes nothing early`, async () => {
    const g = await latched(), x = makeRunner({ guard: g });
    const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers });
    try {
      const id = app.queue.submit(census).id;
      assert.ok(await until(() => app.store.first(['waiting_sign_in'])));
      const j = app.store.job(id);
      assert.deepEqual([j.state, j.code, j.auto_reconnect_code], ['waiting_sign_in', 'SIGN_IN_REQUIRED', CODES.COOLDOWN]);
      // Since 0.18.52 every sign-in wait other than a pending verification gets queue.mjs signInWaitMessage; the retry time
      // is in pcnx_status, not in the job message (the same correction as the 0.18.53 candidate, 9691522).
      assert.match(j.message, /automatic retry time/);
      assert.match(j.message, /same request resumes once Home is verified/i);
      assert.equal(app.queue.pauseReason, 'sign_in');
      noRouting(x);
      const s = await get(app, '/api/status');
      assert.equal(s.hold.reason, 'sign_in'); assert.deepEqual([s.auto_reconnect.stopped, s.auto_reconnect.retrying], [false, true]); assert.equal(s.message, FAILING_STATUS_MESSAGE);
      assert.equal(s.hold.auto_recovery.stopped, null);
      assert.ok(await until(async () => !!(await get(app, '/api/status')).hold?.auto_recovery?.next_at), 'the next attempt is scheduled');
    } finally { await done(); }
  });
}
test('job-start BUDGET and COOLDOWN refusals also use the waiting_sign_in path', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  const x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers: 1, autoRecoverDelays: [600000] });
  try {
    const id = app.queue.submit(census).id;
    assert.ok(await until(() => app.store.first(['waiting_sign_in'])));
    assert.deepEqual([app.store.job(id).code, app.store.job(id).auto_reconnect_code], ['SIGN_IN_REQUIRED', CODES.COOLDOWN]);
    assert.equal(x.st.clicks, 0);
  } finally { await done(); }
});
test('server auto-recovery never stops: after a failure nothing routes early, then it retries at next_allowed_at, and again', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c), x = makeRunner({ guard: g, outcome: 'credentials' });
  let loads = 0; x.r.auth.vault.load = async () => { loads++; return null; };
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers: 1 });
  try {
    app.queue.submit(census);
    assert.ok(await until(() => app.store.first(['waiting_sign_in']) && !g.snapshot().in_flight));
    await new Promise(r => setTimeout(r, 120));
    assert.equal(x.st.clicks, 1); assert.equal(g.snapshot().attempts_today, 1, 'nothing inside the person-prompt interval');
    let s = await get(app, '/api/status');
    assert.deepEqual([s.hold.auto_recovery.stopped, s.hold.auto_recovery.waiting, s.auto_reconnect.needs_person], [null, 'person_needed', true]);
    for (const n of [2, 3]) {
      c.advance(60 * MIN);
      assert.ok(await until(() => g.snapshot().attempts_today === n && !g.snapshot().in_flight), `retry ${n} ran at next_allowed_at; ${JSON.stringify(g.snapshot())} ${JSON.stringify((await get(app, '/api/status')).hold)}`);
    }
    assert.equal(x.st.clicks, 1, 'the password page is never answered: no click, nothing typed');
    assert.equal(loads, 0, 'no credential was ever read');
    assert.equal(app.queue.paused, true);
  } finally { await done(); }
});
test('after the cooldown an unattended Connect is an ordinary budgeted attempt', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.advance(11 * 60000);
  const x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers: 1, autoRecoverDelays: [10] });
  try {
    assert.equal(x.st.clicks, 0);
    assert.equal((await post(app, '/api/session/open', { interactive: false })).status, 200);
    assert.equal(x.st.clicks, 1); assert.equal(g.snapshot().attempts_today, 2); assert.equal(g.stopped, false);
  } finally { await done(); }
});

// ---- the attended path ------------------------------------------------------------------------------------------------
const sameOrigin = app => ({ Origin: app.base, 'Sec-Fetch-Site': 'same-origin' });
test('attended Connect with correct browser headers bypasses the retry wait, is not budgeted and resets the streak at verified Home', async () => {
  const g = await latched(), x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(r.status, 200); assert.equal((await r.json()).state, 'ready');
    assert.equal(x.st.clicks, 1);
    const s = await get(app, '/api/status');
    assert.deepEqual([s.auto_reconnect.stopped, s.auto_reconnect.retrying, s.auto_reconnect.attempts_today], [false, false, 1]);
    assert.ok(s.auto_reconnect.last_verified_auth_at);
    assert.ok(!/stopped|did not finish/i.test(s.message));
    const journal = (await readFile(g.journalFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.ok(journal.some(j => j.event === 'reset' && j.by === 'attended'));
  } finally { await done(); }
});
test('attended Connect that does not reach verified Home keeps the streak, restarts the backoff and starts the attended verification window', async () => {
  const g = await failing(), x = makeRunner({ guard: g, outcome: 'mfa' });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(r.status, 200); assert.equal((await r.json()).state, 'sign_in_required');
    assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step], [2, 0]);
  } finally { await done(); }
});
test('after an attended Connect that needs MFA, the verification watcher resets the streak as attended when the person finishes', async () => {
  const g = await latched(), x = makeRunner({ guard: g, outcome: 'mfa' });
  x.r.idleReloadPage = x.r.page;
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 200);
    assert.equal(g.snapshot().consecutive_failures, 1);
    assert.equal(x.r.idleReloadPage, x.r.page, 'MFA retains the failed idle reload claim');
    x.st.url = `${origin}/#/home`; x.st.signed = true; // the person completed verification in the window
    assert.ok(await until(() => g.snapshot().consecutive_failures === 0 && !app.queue.paused, 8000));
    assert.equal(x.r.idleReloadPage, null, 'the reset permits a later idle period');
    const journal = (await readFile(g.journalFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.ok(journal.some(j => j.event === 'reset' && j.by === 'attended'));
  } finally { await done(); }
});
test('watcher Home proof that loses attended authority gives no attended credit, but a verified clean Home still resumes', async () => {
  const g = await latched(), x = makeRunner({guard:g,outcome:'mfa'});
  let valid=true, checked=false;
  const {app,done}=await serve({runner:x.r,autoReconnect:g,autoRecoverPollMs:60000,
    ownershipKernel:{lease:async()=>({owner:{instance:'synthetic',pid:process.pid,born:new Date().toISOString()},valid:()=>valid,release:async()=>{}})}});
  try {
    x.r.idleReloadPage=x.r.page;
    assert.equal((await post(app,'/api/session/open',{attended:true},sameOrigin(app))).status,200);
    const proof=x.r.reportReviewResolved.bind(x.r);
    x.r.reportReviewResolved=async(...args)=>{const ok=await proof(...args);valid=false;checked=true;return ok;};
    x.st.url=origin+'/#/home';x.st.signed=true;
    assert.ok(await until(()=>checked&&!app.queue.paused,8000),'verified clean Home resumes without waiting for a person');
    assert.equal(g.snapshot().consecutive_failures,0);assert.equal(g.state.last_reset_by,'verified_home','no attended credit');
    const journal=(await readFile(g.journalFile,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
    assert.equal(journal.some(j=>j.event==='reset'&&j.by==='attended'),false);
  } finally {await done();}
});
// 0.18.45 (H): pcnx_connect and every other unattended session/open is an explicit Connect: an earlier failure never
// refuses it. Two failures leave a 10-minute backoff; six minutes later (past the 5-minute gap) it routes at once.
for (const [name, body, extra, status] of [
  ['attended:true with no Sec-Fetch-Site', { attended: true }, { Origin: 'self' }, 200],
  ['attended:true with cross-site Sec-Fetch-Site', { attended: true }, { Origin: 'self', 'Sec-Fetch-Site': 'cross-site' }, 200],
  ['attended:true with same-origin Sec-Fetch-Site but no Origin', { attended: true }, { 'Sec-Fetch-Site': 'same-origin' }, 200],
  ['attended:true with a foreign Origin', { attended: true }, { Origin: 'https://example.com', 'Sec-Fetch-Site': 'same-origin' }, 403],
  ['attended:false', { attended: false }, { Origin: 'self', 'Sec-Fetch-Site': 'same-origin' }, 200],
  ['legacy empty body (pcnx_connect legacy)', {}, {}, 200],
  ['interactive:false', { interactive: false }, {}, 200],
]) {
  test(`after failures: session/open ${name} is unattended, and an earlier failure never refuses it (${status})`, async () => {
    const c = clock(), g = await failing(c, 2), x = makeRunner({ guard: g });
    c.advance(6 * MIN);
    assert.equal(g.check()?.reason, 'backoff', 'an automatic attempt would still wait');
    const { app, done } = await serve({ runner: x.r, autoReconnect: g });
    try {
      const h = { ...extra }; if (h.Origin === 'self') h.Origin = app.base;
      const r = await post(app, '/api/session/open', body, h);
      assert.equal(r.status, status);
      if (status === 200) { assert.equal((await r.json()).state, 'ready'); assert.equal(x.st.clicks, 1); assert.equal(g.snapshot().consecutive_failures, 0); }
      else { assert.equal((await r.json()).code, 'FORBIDDEN'); assert.equal(x.st.clicks, 0); }
      assert.equal((await attendedLines(g)).length, 0, 'none of these is a person');
    } finally { await done(); }
  });
}
test('pcnx_connect (session/open) while a verification prompt may be waiting is not refused: it returns the not-ready status and hold, and sends nothing', async () => {
  const c = clock(), g = await guardIn(await tempDir(), c), x = makeRunner({ guard: g });
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'mfa_required' });
  c.advance(3 * 3600000);
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    const r = await post(app, '/api/session/open', {});
    const b = await r.json();
    assert.equal(r.status, 200); assert.equal(b.state, 'sign_in_required'); assert.equal(b.code, CODES.VERIFICATION); assert.equal(b.auto_reconnect.person_needed, 'mfa_required');
    assert.equal(x.st.clicks, 0); assert.equal(app.queue.paused, true);
    assert.equal((await get(app, '/api/status')).hold.reason, 'sign_in');
  } finally { await done(); }
});
test('session/open rejects a non-boolean attended and unknown fields as before', async () => {
  const g = await latched(), x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    assert.equal((await post(app, '/api/session/open', { attended: 'true' })).status, 400);
    assert.equal((await post(app, '/api/session/open', { other: true })).status, 400);
  } finally { await done(); }
});
test('app.js Connect PCNX sends attended:true; automation clients do not', async () => {
  const app = await readFile(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /api\('\/api\/session\/open', \{ attended: true \}\)/);
  for (const f of ['mcp-compact.mjs', 'client.mjs', 'Connect-PCNX.ps1']) assert.equal(/attended/.test(await readFile(path.join(root, f), 'utf8')), false, f);
});
for (const toolset of ['compact']) { // Dec 5 2026: the legacy toolset was removed in 0.19.0
  test(`MCP ${toolset}: pcnx_connect schema has no attended and never forwards it`, async () => {
    const calls = [];
    const server = buildServer({ api: async (url, body) => { calls.push([url, body]); return { state: 'ready' }; }, toolset });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'attended-test', version: '1' });
    await client.connect(a);
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'pcnx_connect');
      assert.ok(tool); assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, 'attended'), false);
      await client.callTool({ name: 'pcnx_connect', arguments: { attended: true } }).catch(() => {});
      for (const [, body] of calls) assert.equal(Object.hasOwn(body ?? {}, 'attended'), false);
    } finally { await client.close(); }
  });
}

// ---- clean refusals at the HTTP surface and status --------------------------------------------------------------------
test('the minimum gap and STATE_UNWRITABLE are clean 409s from session/open with no routing; the budget never refuses an explicit Connect', async () => {
  let c = clock(), dir = await tempDir(), g = await guardIn(dir, c), x = makeRunner({ guard: g });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  let s = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(s.app, '/api/session/open', { interactive: false });
    const b = await r.json();
    assert.equal(r.status, 409); assert.equal(b.code, CODES.COOLDOWN); assert.equal(b.next_allowed_at, new Date(c.t.now + 5 * MIN).toISOString()); assert.equal(b.auto_reconnect.next_allowed_at, b.next_allowed_at);
    assert.equal(x.st.clicks, 0); assert.equal(s.app.queue.paused, false, 'a refusal starts no hold');
  } finally { await s.done(); }
  c = clock(); dir = await tempDir(); g = await guardIn(dir, c, { auto_reconnect_max_per_day: 1 }); x = makeRunner({ guard: g });
  assert.equal(g.snapshot().max_per_day, 60, 'a configured value below 60 is raised to 60');
  for (let i = 0; i < 60; i++) { await g.settle(await g.reserve('sign_in'), { ok: true }); c.advance(5 * MIN); }
  assert.equal(g.check()?.code, CODES.BUDGET, 'automatic attempts are slowed');
  s = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(s.app, '/api/session/open', {});
    assert.equal(r.status, 200); assert.equal((await r.json()).state, 'ready'); assert.equal(x.st.clicks, 1, 'an explicit Connect is not refused by the budget');
  } finally { await s.done(); }
  dir = await tempDir();
  g = await guardIn(dir, clock(), {}, { fs: { ...fsp, open: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } } }); x = makeRunner({ guard: g });
  s = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(s.app, '/api/session/open', { interactive: false });
    assert.equal(r.status, 409); assert.equal((await r.json()).code, CODES.UNWRITABLE); assert.equal(x.st.clicks, 0);
  } finally { await s.done(); }
});
test('status has auto_reconnect in every base (normal, closed, review hold); health has the retry flags without touching the browser', async () => {
  const runner = { status: async () => ({ state: 'closed', message: 'Saved login configured.' }), close: async () => {}, reportReviewStatus: async () => ({ home_verified: false }) };
  const g = await latched();
  const { app, done } = await serve({ runner, autoReconnect: g });
  const keys = ['version', 'stopped', 'stop_code', 'max_per_day', 'min_gap_minutes', 'backoff_minutes', 'person_retry_minutes', 'retrying', 'consecutive_failures', 'backoff_step', 'last_failure_code', 'last_failure_at', 'failing_since', 'needs_person', 'person_needed', 'person_needed_since', 'in_flight', 'attempts_today', 'last_attempt_at', 'last_outcome', 'last_verified_auth_at', 'next_allowed_at'];
  try {
    const closed = await get(app, '/api/status');
    assert.deepEqual(Object.keys(closed.auto_reconnect), keys); assert.deepEqual([closed.auto_reconnect.stopped, closed.auto_reconnect.retrying, closed.auto_reconnect.consecutive_failures], [false, true, 1]);
    assert.ok(closed.auto_reconnect.next_allowed_at); assert.equal(closed.message, FAILING_STATUS_MESSAGE);
    let touched = 0; runner.status = async () => { touched++; return { state: 'ready', message: 'x' }; };
    const health = await get(app, '/api/health');
    assert.deepEqual([health.auto_reconnect_stopped, health.auto_reconnect_retrying, health.auto_reconnect_needs_person], [false, true, false]); assert.equal(touched, 0, 'health never touches the browser');
    app.queue.startHold('report_review', { code: 'REPORT_DATE_REVIEW_REQUIRED', job: { filters: { report: 'census' } } });
    const review = await get(app, '/api/status');
    assert.equal(review.state, 'report_review_required'); assert.deepEqual(Object.keys(review.auto_reconnect), keys); assert.equal(review.auto_reconnect.retrying, true);
    assert.notEqual(review.message, FAILING_STATUS_MESSAGE, 'a review hold keeps its own message');
  } finally { await done(); }
});
test('status messages say plainly that automatic sign-in retries by itself, and when a person is needed', () => {
  assert.match(FAILING_STATUS_MESSAGE, /retries by itself/); assert.match(FAILING_STATUS_MESSAGE, /Connect PCNX at any time/); assert.doesNotMatch(FAILING_STATUS_MESSAGE, /stopped/);
  assert.match(PERSON_STATUS_MESSAGES.mfa_required, /does not start another attempt/); assert.match(PERSON_STATUS_MESSAGES.mfa_required, /resumes queued work by itself/);
  for (const m of Object.values(PERSON_STATUS_MESSAGES)) assert.match(m, /PCNX Home is verified/);
});

// ---- ending a streak through the server: any verified clean Home ------------------------------------------------------
test('status reads only observe: they never route and never reset the streak by themselves', async t => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c);
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'credentials_required' });
  const x = makeRunner({ guard: g, signed: true });
  x.r.idleReloadPage = x.r.page;
  // Advance the reconnect clock without letting the independent Home watcher run.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    c.advance(24 * 3600000);
    const s = await get(app, '/api/status');
    assert.equal(s.state, 'ready'); assert.equal(s.auto_reconnect.stopped, false); assert.equal(s.auto_reconnect.retrying, true);
    assert.notEqual(s.message, FAILING_STATUS_MESSAGE, 'a ready session is not described as failing');
    assert.equal(x.st.clicks, 0); assert.equal(x.r.idleReloadPage, x.r.page, 'observation alone cannot reset an uncertain reload');
  } finally { await done(); }
});
test('after signing in by hand, one attended Connect on the already authenticated page resets, with no routing', async () => {
  const g = await latched(), x = makeRunner({ guard: g, signed: true });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const r = await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(r.status, 200); assert.equal(x.st.clicks, 0); assert.equal(x.boot.calls, 0);
    assert.equal(g.snapshot().consecutive_failures, 0); assert.equal(g.state.last_reset_by, 'attended');
  } finally { await done(); }
});
test('an attended Connect does not reset the streak unless clean Home is verified', async () => {
  const g = await latched(), x = makeRunner({ guard: g, signed: true });
  x.st.dialog = true;
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try { await post(app, '/api/session/open', { attended: true }, sameOrigin(app)); assert.equal(g.snapshot().consecutive_failures, 1); }
  finally { await done(); }
});
test('a person\'s manual sign-in in the window resumes the held queue by itself: verified Home, no Connect click', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c);
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' });
  const x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers: 1, autoRecoverPollMs: 5 });
  try {
    const id = app.queue.submit(census).id;
    assert.ok(await until(() => app.store.first(['waiting_sign_in'])));
    assert.equal(x.st.clicks, 0, 'inside the retry wait nothing routes');
    x.st.signed = true; // the person signed in by hand
    assert.ok(await until(() => !app.queue.paused), 'resumed without a Connect');
    assert.ok(await until(() => app.store.job(id).state !== 'waiting_sign_in'));
    assert.equal(x.st.clicks, 0); assert.equal(g.snapshot().consecutive_failures, 0); assert.equal(g.state.last_reset_by, 'verified_home');
    assert.equal((await attendedLines(g)).length, 0, 'no person clicked anything');
  } finally { await done(); }
});
test('a waiting_sign_in queue never resumes on a ready label away from verified clean Home', async () => {
  const c = clock(), dir = await tempDir(), g = await guardIn(dir, c);
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' });
  const x = makeRunner({ guard: g });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, browserWorkers: 1, autoRecoverPollMs: 5 });
  try {
    const id = app.queue.submit(census).id;
    assert.ok(await until(() => app.store.first(['waiting_sign_in'])));
    x.st.signed = true; x.st.dialog = true; // signed in, but a dialog is open: not clean Home
    await new Promise(r => setTimeout(r, 200));
    assert.equal(app.queue.paused, true); assert.equal(app.store.job(id).state, 'waiting_sign_in'); assert.equal(g.snapshot().consecutive_failures, 1);
  } finally { await done(); }
});
test('attended authority is one routing pass: the second open of the same request routes nothing', async () => {
  const g = await latched(), x = makeRunner({ guard: g, outcome: 'credentials' });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 200);
    assert.equal(x.st.clicks, 1); assert.equal(x.st.fronted, 1, 'the window is still fronted');
  } finally { await done(); }
});
for (const change of ['owned page replaced', 'replacement hold']) {
  test(`attended authority ends on ${change}: the watcher gives no attended credit (the streak ends only at verified Home)`, async () => {
    const g = await latched(), x = makeRunner({ guard: g, outcome: 'mfa' });
    const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
    try {
      assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 200);
      if (change === 'owned page replaced') x.r.page = surface({ signed: true }).page;
      else { app.queue.submit(census); const j = app.store.first(['queued']); app.store.save({ ...j, state: 'waiting_sign_in', hold_since: new Date().toISOString() }); }
      x.st.url = `${origin}/#/home`; x.st.signed = true;
      await new Promise(r => setTimeout(r, 2600));
      assert.notEqual(g.state.last_reset_by, 'attended');
      const journal = (await readFile(g.journalFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
      assert.equal(journal.some(j => j.event === 'reset' && j.by === 'attended'), false);
    } finally { await done(); }
  });
}
async function serveAfterInterruptedSignIn(t, elapsed) {
  const c = clock(), stateDir = await tempDir(), privateDir = path.join(stateDir, 'private');
  const g = await guardIn(privateDir, c);
  await g.reserve('sign_in'); // crash before routing or settling
  c.advance(elapsed);
  // The server still reopens persisted state, using the same synthetic clock as the interrupted attempt.
  const open = AutoReconnect.open.bind(AutoReconnect);
  t.mock.method(AutoReconnect, 'open', options => open({ ...options, ...c.opts }));
  const x = makeRunner({});
  const downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner: x.r, alertWebhook: '', browserWorkers: 1 });
  return { app, privateDir, x };
}
test('restart after a crash mid-attempt: the new server counts one interrupted failure, is not stopped, and an explicit Connect still routes', async t => {
  const { app, privateDir, x } = await serveAfterInterruptedSignIn(t, 5 * MIN);
  try {
    const s = await get(app, '/api/status');
    assert.deepEqual([s.auto_reconnect.stopped, s.auto_reconnect.last_failure_code, s.auto_reconnect.in_flight, s.auto_reconnect.retrying], [false, 'interrupted', false, true]);
    assert.ok(s.auto_reconnect.next_allowed_at, 'the automatic retry is scheduled');
    const r = await post(app, '/api/session/open', { interactive: false });
    assert.equal(r.status, 200); assert.equal(x.st.clicks, 1);
    assert.equal(app.autoReconnect.snapshot().consecutive_failures, 0);
    assert.equal(await readFile(path.join(privateDir, 'alerts.jsonl'), 'utf8').catch(e => e.code), 'ENOENT', 'one failure writes no alert');
  } finally { await app.close(); }
});
test('restart after a crash mid-attempt: explicit Connect respects the minimum gap', async t => {
  const { app, x } = await serveAfterInterruptedSignIn(t, 4 * MIN);
  try {
    const r = await post(app, '/api/session/open', { interactive: false });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.code, CODES.COOLDOWN);
    assert.equal(body.retry_after_seconds, 60);
    assert.equal(body.auto_reconnect.last_failure_code, 'interrupted');
    noRouting(x);
  } finally { await app.close(); }
});
test('the server attaches and installs its guard, and removes it on close', async () => {
  const x = makeRunner({});
  const { app, done } = await serve({ runner: x.r });
  assert.equal(x.r.autoReconnect, app.autoReconnect);
  const { currentAutoReconnect } = await import('./auto-reconnect.mjs');
  assert.equal(currentAutoReconnect(), app.autoReconnect);
  await done();
  assert.equal(currentAutoReconnect(), null);
});

// ---- static inventory: a new routing caller must be classified here --------------------------------------------------
test('static inventory of every routing caller: each is classified, and propagation is limited to the listed sites', async () => {
  // Test support files (prop-*-support.mjs, proof-*-support.mjs) are test code, like fixtures: not product routing callers.
  const files = (await readdir(root)).filter(f => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !/fixture|snapshot\.mjs$|\.bench\.mjs$|^(?:prop|proof)-/.test(f));
  const count = (text, re) => (text.match(re) || []).length;
  const found = {}, propagate = {}, assign = {}, reservations = {};
  for (const f of files) {
    const text = await readFile(path.join(root, f), 'utf8');
    const boot = count(text, /\bbootstrapTaskSession\(/g), sign = count(text, /\bautoSignIn\(/g), signIn = count(text, /\.signIn\(/g);
    if (boot || sign || signIn) found[f] = { boot, sign, signIn };
    const p = count(text, /propagate:\s*true/g); if (p && f !== 'auto-reconnect.mjs') propagate[f] = p;
    const a = count(text, /\.bootstrapTaskSession\s*=[^=]/g); if (a) assign[f] = a;
    const s = count(text, /routingAttempt\(/g); if (s && f !== 'auto-reconnect.mjs') reservations[f] = s;
  }
  assert.deepEqual(found, {
    // The exported router is gated inside its own body; autoSignIn self-scopes when called unscoped.
    'auth.mjs': { boot: 1, sign: 1, signIn: 0 },
    'browser-workers.mjs': { boot: 1, sign: 0, signIn: 0 },
    // report.mjs: findReport, acquireTaskPage, background (propagate); restoreSessionOnly x2 (reserved); autoSignIn only in signIn.
    'report.mjs': { boot: 5, sign: 1, signIn: 2 },
  });
  assert.deepEqual(propagate, { 'browser-workers.mjs': 1, 'report.mjs': 3 }, 'propagation sites are exactly: worker, findReport, acquireTaskPage, background');
  assert.deepEqual(assign, { 'report.mjs': 1 }, 'only the Runner constructor assigns the gated bootstrap');
  assert.deepEqual(reservations, { 'auth.mjs': 1, 'report.mjs': 3 }, 'autoSignIn unscoped, signIn, restoreSessionOnly x2');
  // The private router is not reachable from any other module.
  for (const f of files) if (f !== 'auth.mjs') assert.equal(/routeTaskSession/.test(await readFile(path.join(root, f), 'utf8')), false, f);
  const report = await readFile(path.join(root, 'report.mjs'), 'utf8');
  assert.match(report, /this\.bootstrapTaskSession=gatedBootstrap\(this,deps\.bootstrapTaskSession\|\|bootstrapTaskSession\)/);
  const auth = await readFile(path.join(root, 'auth.mjs'), 'utf8');
  assert.match(auth, /export function bootstrapTaskSession\(page,ready,\{runner,\.\.\.options\}=\{\}\)\{\s*return gateRoute\(/);
  assert.match(auth, /gateRoute\(runner,\{instrumented:true\},capability=>routeTaskSession\(runner\.page/);
  const server = await readFile(path.join(root, 'server.mjs'), 'utf8');
  assert.equal(count(server, /new Runner\(/g), 1, 'the main runner is created once, then gets the guard');
  assert.match(server, /installAutoReconnect\(reconnect\)/);
});

// ---- Sol connector review, round 1: every adversarial probe, now asserting the safe behaviour --------------------------
function popupRunner(g) {
  const x = makeRunner({ guard: g, lockedSurface: false });
  let popup = null, onPopup = null;
  x.r.page.on = (name, fn) => { if (name === 'popup') onPopup = fn; };
  x.r.ctx.pages = () => popup ? [x.r.page, popup] : [x.r.page];
  const role = x.r.page.getByRole;
  x.r.page.getByRole = (r, o) => {
    const loc = role(r, o);
    if (o?.name === 'Login with Enterprise Credentials') {const click=loc.click;loc.click = async () => {
      await click();
      popup = { isClosed: () => false, url: () => MFA_PAGE, opener: async () => x.r.page, on() {}, off() {}, getByRole: () => ({ isVisible: async () => false }), locator: () => ({ innerText: async () => 'Approve sign in request' }) };
      onPopup?.(popup);
    };}
    return loc;
  };
  return x;
}
test('finding 1: an MFA popup is not overridden by an authenticated main page (signIn path)', async () => {
  const g = await guardIn(await tempDir()), x = popupRunner(g);
  await x.r.signIn({ interactive: false });
  assert.equal(x.r.taskAuthDiagnostics.reason, 'mfa_required');
  assert.equal(g.snapshot().needs_person, true); assert.equal(g.snapshot().last_failure_code, 'mfa_required'); assert.equal(g.state.last_outcome, 'failed');
  assert.equal(x.r.authPending, true, 'authPending survives the main page looking signed in');
});
test('finding 1: an exception that signIn swallows because the page reads ready is still the failure', async () => {
  const g = await guardIn(await tempDir()), x = makeRunner({ guard: g, lockedSurface: false });
  let thrown = 0;
  Object.defineProperty(x.r, 'taskAuthDiagnostics', { configurable: true, set() { thrown++; throw new Error('synthetic after routing'); }, get() { return undefined; } });
  await x.r.signIn({ interactive: false });
  assert.equal(thrown, 1); assert.equal(x.st.signed, true);
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().last_failure_code, 'exception');
});
test('finding 4: a dialog arriving after the precheck stops the Enterprise click and is not success', async () => {
  const g = await guardIn(await tempDir()), x = makeRunner({ guard: g, lockedSurface: false });
  const role = x.r.page.getByRole;
  x.r.page.getByRole = (r, o) => { const loc = role(r, o); if (o?.name === 'Login with Enterprise Credentials') loc.isVisible = async () => { x.st.dialog = true; return !x.st.signed; }; return loc; };
  await x.r.signIn({ interactive: false });
  assert.equal(x.st.clicks, 0); assert.equal(x.st.signed, false);
  assert.equal(g.state.last_outcome, 'failed'); assert.equal(g.snapshot().consecutive_failures, 1);
});
test('finding 4: an extra page is refused even when the anchor is on an identity-provider origin', async () => {
  const g = await guardIn(await tempDir()), x = makeRunner({ guard: g });
  x.st.url = MFA_PAGE;
  const pages = x.r.ctx.pages; x.r.ctx.pages = () => [...pages(), { isClosed: () => false, url: () => `${origin}/#/form/x` }];
  await assert.rejects(x.r.open({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(g.snapshot().attempts_today, 0);
});
test('finding 4: an unowned page appearing mid-route stops the next action', async () => {
  const g = await guardIn(await tempDir()), x = makeRunner({ guard: g, lockedSurface: false });
  const role = x.r.page.getByRole, pages = x.r.ctx.pages;
  x.r.page.getByRole = (r, o) => { const loc = role(r, o); if (o?.name === 'Login with Enterprise Credentials') loc.isVisible = async () => { x.r.ctx.pages = () => [...pages(), { isClosed: () => false, url: () => `${origin}/#/form/x`, opener: async () => null, on() {}, off() {} }]; return !x.st.signed; }; return loc; };
  await x.r.signIn({ interactive: false });
  assert.equal(x.st.clicks, 0); assert.equal(g.snapshot().consecutive_failures, 1);
});
for (const reason of ['timeout', 'popup_limit', 'bootstrap_unavailable', 'task_closed', 'ownership_changed', 'identifier_changed']) {
  test(`finding 2: propagation ${reason} is a failure and the immediate second route waits for the retry`, async () => {
    const dir = await tempDir(), g = await guardIn(dir), r = { autoReconnect: g }; let calls = 0;
    const route = () => gateRoute(r, { propagate: true }, async () => { calls++; return { ready: false, reason }; });
    await route();
    await assert.rejects(route(), e => refused(CODES.COOLDOWN)(e) && !!e.next_allowed_at);
    assert.equal(calls, 1); assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().in_flight, false); assert.equal(g.snapshot().attempts_today, 0);
  });
}
test('finding 2: a propagation exception is a failure', async () => {
  const g = await guardIn(await tempDir());
  await assert.rejects(gateRoute({ autoReconnect: g }, { propagate: true }, async () => { throw Error('synthetic'); }));
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().last_failure_code, 'exception');
});
test('finding 2: a propagation failure survives its own write failure across a restart', async () => {
  const dir = await tempDir(); let deny = false;
  const fs = { ...fsp, rename: async (...args) => { if (deny) throw Object.assign(Error('synthetic'), { code: 'EACCES' }); return fsp.rename(...args); } };
  const g = await guardIn(dir, clock(), {}, { fs });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  await gateRoute({ autoReconnect: g }, { propagate: true }, async () => { deny = true; return { ready: false, reason: 'mfa_required' }; });
  assert.equal(g.snapshot().consecutive_failures, 1);
  const next = await guardIn(dir);
  assert.equal(next.stopped, false); assert.equal(next.snapshot().last_failure_code, 'interrupted');
});
test('finding 2: if the first write fails nothing acts at all', async () => {
  const dir = await tempDir(); let deny = false, calls = 0;
  const fs = { ...fsp, rename: async (...args) => { if (deny) throw Object.assign(Error('synthetic'), { code: 'EACCES' }); return fsp.rename(...args); } };
  const g = await guardIn(dir, clock(), {}, { fs });
  await g.settle(await g.reserve('sign_in'), { ok: true }); deny = true;
  await assert.rejects(gateRoute({ autoReconnect: g }, { propagate: true }, async () => { calls++; return { ready: true }; }), refused(CODES.UNWRITABLE));
  assert.equal(calls, 0); assert.equal(g.stopped, false);
});
test('finding 2: a concurrent route cannot act after another fails, and nothing resets while it is pending', async () => {
  const c = clock(), g = await guardIn(await tempDir(), c), r = { autoReconnect: g }; let release, entered, clicked = false;
  const started = new Promise(resolve => entered = resolve), wait = new Promise(resolve => release = resolve);
  const pending = gateRoute(r, { propagate: true, instrumented: true }, async cap => {
    assert.equal(await cap.prepare(), null); cap.issued(); entered(); await wait;
    if (!await cap.prepare()) { cap.issued(); clicked = true; }
    return { ready: true, reason: 'authenticated' };
  });
  await started;
  await gateRoute(r, { propagate: true }, async () => ({ ready: false, reason: 'mfa_required' }));
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().in_flight, true);
  const a = g.beginAttended(); c.advance(120001);
  assert.equal(await g.clearAttended(a), false, 'no reset with a route still pending');
  assert.equal(await g.noteVerifiedHome(), false);
  release(); await pending;
  assert.equal(clicked, false, 'the pending route took no further action');
  assert.ok(g.snapshot().consecutive_failures >= 1);
});
test('finding 5: the exported router enforces the guard itself', async () => {
  const g = await latched(), uninstall = installAutoReconnect(g), x = surface();
  try {
    await assert.rejects(bootstrapTaskSession(x.page, async () => x.st.signed, { timeout: 1000 }), refused(CODES.COOLDOWN));
    assert.equal(x.st.clicks, 0);
  } finally { uninstall(); }
});
test('finding 5: production with no guard fails closed at every public routing entry', async () => {
  const x = surface();
  assert.equal(currentAutoReconnect(), null);
  await assert.rejects(bootstrapTaskSession(x.page, async () => x.st.signed, { timeout: 1000 }), refused(CODES.STOPPED));
  await assert.rejects(autoSignIn({ auth: auth(), page: x.page, isAuthenticated: async () => false }), refused(CODES.STOPPED));
  await assert.rejects(gateRoute({}, { propagate: true }, async () => ({ ready: true })), refused(CODES.STOPPED));
  await assert.rejects(makeRunner({}).r.open({ interactive: false }), refused(CODES.STOPPED));
  assert.equal(x.st.clicks, 0);
});
test('finding 5: the raw router is private and only tests can opt out', async () => {
  const auth = await import('./auth.mjs');
  assert.equal(auth.routeTaskSession, undefined);
  for (const f of (await readdir(root)).filter(f => f.endsWith('.mjs') && !/\.test\.mjs$|fixture/.test(f) && f !== 'test-routing-exemption.mjs' && f !== 'auto-reconnect.mjs')) {
    const text = await readFile(path.join(root, f), 'utf8');
    assert.equal(/allowUngatedRoutingForTests|test-routing-exemption/.test(text), false, f);
  }
});
test('finding 3: the watcher only observes after an attended Connect: a provider returning to login gets no new click', async () => {
  const g = await latched(), x = makeRunner({ guard: g, outcome: 'mfa' });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    const res = await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(res.status, 200); await res.json(); const first = x.st.clicks; assert.ok(first >= 1);
    x.st.url = `${origin}/#/home`; x.st.signed = false; x.st.body = '';
    assert.equal(await until(() => x.st.clicks > first, 3000), false);
    assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().attempts_today, 1, 'only the failed attempt that set up the test');
  } finally { await done(); }
});
test('finding 3: an earlier attended Connect is never credited for a later unattended failure; that one ends only at verified Home', async () => {
  const g = await latched(), x = makeRunner({ guard: g, outcome: 'mfa' });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const res = await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(res.status, 200); await res.json();
    x.st.url = `${origin}/#/home`; x.st.signed = true;
    assert.equal(await until(() => g.snapshot().consecutive_failures === 0 && !app.queue.paused, 5000), true);
    x.st.signed = false; x.st.outcome = 'mfa'; x.r.authPending = false; g.state.last_attempt_at = null; g.state.last_attempt_uptime_s = null; g.lastAttemptMono = null;
    await x.r.open({ interactive: false }); assert.equal(g.snapshot().person_needed, 'mfa_required');
    app.queue.startHold('sign_in', { code: 'SIGN_IN_REQUIRED', since: new Date().toISOString() });
    x.st.url = `${origin}/#/home`; x.st.signed = true;
    assert.equal(await until(() => g.snapshot().consecutive_failures === 0, 5000), true, 'verified clean Home ends it');
    assert.equal(g.state.last_reset_by, 'verified_home', 'not credited to the earlier attended Connect');
  } finally { await done(); }
});
test('finding 6: an exhausted budget is a slow-down, not a stop: the waiting job proceeds an hour after the 60th attempt', async () => {
  const c = clock(), g = await guardIn(await tempDir(), c, { auto_reconnect_max_per_day: 1 });
  for (let i = 0; i < 60; i++) { await g.settle(await g.reserve('sign_in'), { ok: true }); if (i < 59) c.advance(5 * MIN); }
  const last = c.t.now; c.advance(10 * MIN);
  const x = makeRunner({ guard: g }); x.r.run = () => x.r.open({ interactive: false });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    const id = app.queue.submit(census).id;
    assert.equal(await until(() => app.queue.paused && app.autoReconnect.check()?.code === CODES.BUDGET), true);
    await new Promise(r => setTimeout(r, 100));
    const held = await get(app, '/api/status');
    assert.equal(held.hold.auto_recovery.stopped, null, 'not terminal'); assert.equal(held.auto_reconnect.next_allowed_at, new Date(last + 60 * MIN).toISOString()); assert.equal(x.st.clicks, 0);
    c.advance(50 * MIN); assert.equal(g.check(), null);
    assert.equal(await until(() => x.st.clicks === 1 && !app.queue.paused, 5000), true, 'recovery re-evaluated at next_allowed_at and resumed');
    assert.equal(await until(() => app.store.job(id).state === 'complete' || app.store.job(id).state === 'failed'), true);
    assert.equal(g.snapshot().attempts_today, 61);
  } finally { await done(); }
});
test('finding 6: an existing auto_reconnect_max_per_day of 12 (the 0.18.44 live value) is treated as 60', async () => {
  const g = await guardIn(await tempDir(), clock(), { auto_reconnect_max_per_day: 12, auto_reconnect_min_gap_minutes: 5 });
  assert.deepEqual([g.snapshot().max_per_day, g.snapshot().min_gap_minutes], [60, 5]);
});
test('routing writes a durable reservation only when the task tab really acts: a tab that needs no click is free', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g });
  const page = surface({ signed: true });
  const r = await bootstrapTaskSession(page.page, async () => page.st.signed, { runner: { autoReconnect: g }, propagate: true, allowedPages: [] });
  assert.equal(r.ready, true); assert.equal(page.st.clicks, 0); assert.equal(g.stopped, false);
  assert.equal(await readFile(path.join(dir, 'auto-reconnect.json'), 'utf8').catch(e => e.code), 'ENOENT');
  assert.equal(x.st.clicks, 0);
});
const attendedLines = async g => (await readFile(g.journalFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l)).filter(j => j.event === 'attended_connect');
const attendedFields = j => { const { at, ...rest } = j; assert.match(at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/); return rest; };
test('attended_connect journal: already authenticated with no latch, no routing', async () => {
  const dir = await tempDir(), g = await guardIn(dir), x = makeRunner({ guard: g, signed: true });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 200);
    assert.deepEqual((await attendedLines(g)).map(attendedFields), [{ event: 'attended_connect', outcome: 'verified_home', routed: false, cleared: false, failure_generation: 0 }]);
    assert.equal(x.st.clicks, 0);
  } finally { await done(); }
});
test('attended_connect journal: in the retry wait and already authenticated resets, bound to the generation at arrival', async () => {
  const g = await latched(), x = makeRunner({ guard: g, signed: true });
  x.r.idleReloadPage = x.r.page;
  const { app, done } = await serve({ runner: x.r, autoReconnect: g });
  try {
    await post(app, '/api/session/open', { attended: true }, sameOrigin(app));
    assert.equal(x.r.idleReloadPage, null, 'the durable attended reset ends the failed idle period');
    assert.deepEqual((await attendedLines(g)).map(attendedFields), [{ event: 'attended_connect', outcome: 'verified_home', routed: false, cleared: true, failure_generation: 1 }]);
  } finally { await done(); }
});
test('attended_connect journal: a routing pass that reaches Home is routed:true; one waiting on MFA is not_ready', async () => {
  let g = await latched(), x = makeRunner({ guard: g }), s = await serve({ runner: x.r, autoReconnect: g });
  try {
    await post(s.app, '/api/session/open', { attended: true }, sameOrigin(s.app));
    assert.deepEqual((await attendedLines(g)).map(attendedFields), [{ event: 'attended_connect', outcome: 'verified_home', routed: true, cleared: true, failure_generation: 1 }]);
  } finally { await s.done(); }
  g = await latched(); x = makeRunner({ guard: g, outcome: 'mfa' }); s = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    await post(s.app, '/api/session/open', { attended: true }, sameOrigin(s.app));
    assert.deepEqual((await attendedLines(g)).map(attendedFields), [{ event: 'attended_connect', outcome: 'not_ready', routed: true, cleared: false, failure_generation: 1 }]);
  } finally { await s.done(); }
});
test('attended_connect journal: an attended request that fails or is refused BUSY still writes one line; unattended writes none', async () => {
  const g = await latched(), x = makeRunner({ guard: g, signed: true });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    await post(app, '/api/session/open', { interactive: false });
    assert.equal((await attendedLines(g)).length, 0, 'unattended writes none');
    app.queue.busy = true;
    assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 409);
    app.queue.busy = false;
    const original = x.r.connect; x.r.connect = async () => { throw new Error('synthetic'); };
    assert.equal((await post(app, '/api/session/open', { attended: true }, sameOrigin(app))).status, 500);
    x.r.connect = original;
    const expected = { event: 'attended_connect', outcome: 'failed', routed: false, cleared: false, failure_generation: 1 };
    assert.deepEqual((await attendedLines(g)).map(attendedFields), [expected, expected]);
  } finally { await done(); }
});
test('fence: a popup seen in context.pages before its popup event is owned through its opener, so the DIVI step proceeds', async () => {
  // Dec 5 2026: the DIVI choice is armed through the same capture fence as Enterprise (auth.mjs act(): every Enterprise,
  // DIVI and Next action first runs control.evaluate(surfaceFence)). This test's own stand-in DIVI control had no evaluate,
  // so arming threw and the pass ended bootstrap_unavailable before DIVI (diagnostics: provider_waits 14, actions
  // Enterprise then DIVI, unavailable.step 'exception'). It now uses chooserWithPopup, whose DIVI control is armed like
  // Enterprise (the 0.18.53 candidate, 9691522, made the same change). As before, the popup appears only in context.pages()
  // with its opener set, and no popup event is ever emitted. It stays open past ENTERPRISE_SETTLE_MS (1500 ms): for that long
  // after the Enterprise click the DIVI step waits on the settle alone and never looks at context.pages(), so a popup that
  // closed sooner (the old 150 ms) was never seen and its ownership never tested.
  const g = await guardIn(await tempDir()), { s, state } = chooserWithPopup({ popupUrl: 'https://login.microsoftonline.com/x', closeAfterMs: ENTERPRISE_SETTLE_MS + 500 });
  const r = await bootstrapTaskSession(s.page, async () => s.st.signed, { runner: { autoReconnect: g }, propagate: true, timeout: ENTERPRISE_SETTLE_MS + 2500 });
  assert.equal(state().chosen, 1); assert.equal(r.ready, true); assert.equal(g.snapshot().consecutive_failures, 0);
  assert.equal(state().openAtChoice, false, 'DIVI only after the owned popup closed');
  assert.equal(r.popups.length, 1); assert.equal(r.popups[0], state().popup, 'the popup was owned through its opener');
  assert.equal(r.diagnostics.owned_popups, 1); assert.equal(r.diagnostics.provider_actions, 1);
});
// 0.18.45 (H) item 4: the Divine system choice waits while an owned outside sign-in popup is still open (Nov 12 00:30Z:
// DIVI chosen beside an open popup, receipt lost, bootstrap_unavailable). Fenced (unattended/propagation) routing, the
// real capture-receipt path, a synthetic renderer.
function chooserWithPopup({ closeAfterMs = 300, popupUrl = 'https://auth.netsmartcloud.com/fixture' } = {}) {
  const s = surface({ outcome: 'none' });
  let chooser = false, chosen = 0, openAtChoice = null, popup = null;
  const role = s.page.getByRole, locator = s.page.locator;
  s.page.getByRole = (r, o) => {
    const c = role(r, o);
    if (o?.name === 'Login with Enterprise Credentials') {
      const click = c.click; c.isVisible = async () => !chooser && !s.st.signed;
      c.click = async () => {
        const before = s.st.clicks; await click(); if (s.st.clicks === before) return;
        chooser = true; let closed = false;
        popup = { isClosed: () => closed, url: () => popupUrl, opener: async () => s.page, on() {}, off() {}, close: async () => { closed = true; },
          locator: () => ({ innerText: async () => '', count: async () => 0 }), getByRole: () => ({ isVisible: async () => false }) };
        s.ctx.pages = () => popup.isClosed() ? [s.page] : [s.page, popup];
        if (closeAfterMs !== null) setTimeout(() => { closed = true; }, closeAfterMs);
      };
    }
    return c;
  };
  s.page.locator = sel => sel === '#niam-system-code-header' ? { isVisible: async () => chooser && !s.st.signed, count: async () => chooser && !s.st.signed ? 1 : 0 } : locator(sel);
  s.page.getByText = () => ({ last: () => {
    const c = role('button', { name: 'Login with Enterprise Credentials' });
    return { ...c, isVisible: async () => chooser && !s.st.signed, click: async () => {
      const before = s.st.clicks; await c.click(); if (s.st.clicks === before) return; // the same capture fence as Enterprise
      chosen++; openAtChoice = !!popup && !popup.isClosed(); s.st.signed = true;
    } };
  } });
  return { s, state: () => ({ chosen, openAtChoice, chooser, popup }) };
}
test('routing: the Divine system choice waits for an open owned sign-in popup to resolve, then is chosen once', async () => {
  const g = await guardIn(await tempDir()), { s, state } = chooserWithPopup({ closeAfterMs: 300 });
  const r = await bootstrapTaskSession(s.page, async () => s.st.signed, { runner: { autoReconnect: g }, propagate: true, timeout: 4000 });
  assert.deepEqual([state().chosen, state().openAtChoice], [1, false], 'DIVI only after the popup closed');
  assert.equal(r.ready, true); assert.ok(r.diagnostics.provider_waits > 0, 'the wait is recorded'); assert.equal(r.diagnostics.provider_actions, 1);
  assert.equal(g.snapshot().consecutive_failures, 0);
});
test('routing: a popup that never resolves means DIVI is never chosen; the pass ends at its own timeout as one retried failure', async () => {
  const g = await guardIn(await tempDir()), { s, state } = chooserWithPopup({ closeAfterMs: null });
  const r = await bootstrapTaskSession(s.page, async () => s.st.signed, { runner: { autoReconnect: g }, propagate: true, timeout: 700 });
  assert.equal(state().chosen, 0); assert.equal(state().chooser, true);
  assert.equal(r.ready, false); assert.equal(r.reason, 'timeout');
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().last_failure_code, g.stopped], [1, 'timeout', false]);
  assert.ok(g.snapshot().next_allowed_at, 'the next attempt is scheduled');
});
test('routing: a Microsoft popup still open (no prompt) also holds the system choice', async () => {
  const g = await guardIn(await tempDir()), { s, state } = chooserWithPopup({ closeAfterMs: 250, popupUrl: 'https://login.microsoftonline.com/fixture' });
  const r = await bootstrapTaskSession(s.page, async () => s.st.signed, { runner: { autoReconnect: g }, propagate: true, timeout: 4000 });
  assert.deepEqual([state().chosen, state().openAtChoice, r.ready], [1, false, true]);
});
test('a real task-tab route that clicks and then times out is a failure; propagation allowedPages is honoured', async () => {
  const dir = await tempDir(), g = await guardIn(dir), page = surface({ outcome: 'none' });
  const anchor = { isClosed: () => false, url: () => `${origin}/#/home`, opener: async () => null, locator: () => ({ count: async () => 0 }), getByRole: () => ({ isVisible: async () => false }) };
  const pages = page.ctx.pages; page.ctx.pages = () => [...pages(), anchor];
  const r = await bootstrapTaskSession(page.page, async () => false, { runner: { autoReconnect: g }, propagate: true, allowedPages: [anchor], timeout: 400 });
  assert.equal(r.ready, false); assert.equal(r.reason, 'timeout'); assert.equal(page.st.clicks, 1);
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().last_failure_code, 'timeout'); assert.equal(g.snapshot().attempts_today, 0);
});
