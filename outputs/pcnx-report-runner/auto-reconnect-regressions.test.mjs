// 0.18.43 auto-reconnect guard (0.18.45 H: a failure is retried on a backoff, never a stop), Sol round 2 probes adopted as regressions asserting the safe behaviour. A real Runner, real auth.mjs routing and the real server, on a fully
// synthetic PCNX surface (plain objects, no browser). State is in temp directories; the server binds port 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, readdir } from 'node:fs/promises';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './mcp-server.mjs';
import { Runner, origin } from './report.mjs';
import { lockedHome } from './idle-session.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import { autoSignIn, bootstrapTaskSession } from './auth.mjs';
import { routeBillingSignIn } from './billing-auth.mjs';
import { AutoReconnect, CODES, installAutoReconnect, currentAutoReconnect, gateRoute, routingAttempt, noteRoutingFailure, REFUSED } from './auto-reconnect.mjs';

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
  const st = { signed, outcome, url: `${origin}/#/home`, closed: false, clicks: 0, fronted: 0, contextReads: 0, lockedSurface, dialog: false, body: '', emailInput: false };
  const control = visible => ({ isVisible: async () => visible(), isEnabled: async () => true, count: async () => visible() ? 1 : 0, first() { return this; }, last() { return this; }, filter() { return this; }, innerText: async () => '', inputValue: async () => '', click: async () => {}, waitFor: async () => {}, evaluateAll: async () => [] });
  const enterprise = () => ({ ...control(() => !st.signed && st.url.startsWith(origin)), click: async () => { st.clicks++; if (st.outcome === 'success') st.signed = true; else if (st.outcome === 'none') return; else { st.url = MFA_PAGE; st.body = st.outcome === 'mfa' ? 'Approve sign in request' : ''; st.emailInput = st.outcome === 'credentials'; } } });
  const ctx = { pages: () => [page], addInitScript: async () => {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, storageState: async () => ({ cookies: [], origins: [] }), newPage: async () => page, close: async () => {} };
  const page = {
    url: () => st.url, isClosed: () => st.closed, bringToFront: async () => { st.fronted++; }, reload: async () => {}, goto: async () => {}, close: async () => { st.closed = true; }, on() {}, off() {}, opener: async () => null, waitForNavigation: async () => {},
    evaluate: async fn => fn === lockedHome ? !st.signed && st.lockedSurface : false,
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
async function latched(c = clock()) { const dir = await tempDir(); const g = await guardIn(dir, c); await g.latch('timeout', 'propagation'); return g; }
async function serve(options) {
  const stateDir = await tempDir(), downloads = path.join(stateDir, 'downloads');
  await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, alertWebhook: '', browserWorkers: 1, autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5, ...options });
  return { app, stateDir, privateDir: path.join(stateDir, 'private'), done: () => app.close() };
}
const headers = (app, extra = {}) => ({ 'X-PCNX-Token': app.token, 'Content-Type': 'application/json', ...extra });
const post = (app, url, body = {}, extra = {}) => fetch(app.base + url, { method: 'POST', headers: headers(app, extra), body: JSON.stringify(body) });
const get = (app, url) => fetch(app.base + url, { headers: headers(app) }).then(r => r.json());


test('finding 1: an inner negative result in a propagation route is kept and is the failure', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  await gateRoute(r, { propagate: true }, async () => {
    await gateRoute(r, {}, async () => ({ ready: false, reason: 'mfa_required' }));
    return { ready: true, reason: 'authenticated', clean: true };
  });
  assert.equal(g.failures, 1); assert.equal(g.state.last_failure_code, 'mfa_required'); assert.equal(g.state.last_outcome, 'failed');
  let second = 0;
  await assert.rejects(gateRoute(r, { propagate: true }, async () => { second++; return { ready: true }; }), refused(CODES.VERIFICATION), 'a possible verification prompt: no further route sends another');
  assert.equal(second, 0);
});
test('finding 1: an explicitly recorded failure in a propagation route beats its final success', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  await gateRoute(r, { propagate: true }, async () => { noteRoutingFailure('mfa_required'); return { ready: true, reason: 'authenticated', clean: true }; });
  assert.equal(g.failures, 1); assert.equal(g.state.last_failure_code, 'mfa_required');
  const disk = JSON.parse(await readFile(path.join(g.dir, 'auto-reconnect.json'), 'utf8'));
  assert.equal(disk.consecutive_failures, 1, 'the failure is on disk before the route is released'); assert.equal(disk.in_flight, false);
});
test('finding 1: a nested attempt exception its caller catches is still the failure', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  await routingAttempt(r, { verify: async () => true }, async () => {
    try { await routingAttempt(r, {}, async () => { throw Error('synthetic'); }); } catch { /* the caller swallows it */ }
  });
  assert.equal(g.failures, 1, 'one attempt, one failure'); assert.equal(g.state.last_failure_code, 'exception'); assert.equal(g.state.last_outcome, 'failed');
});
test('finding 1: a gate exception its caller catches inside a propagation route is still the failure', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  await gateRoute(r, { propagate: true }, async () => {
    try { await gateRoute(r, {}, async () => { throw Error('synthetic'); }); } catch { /* swallowed */ }
    return { ready: true, clean: true };
  });
  assert.equal(g.failures, 1); assert.equal(g.state.last_failure_code, 'exception');
});
test('finding 1: a recorded failure revokes every later action at once, in a reservation', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  let after = 0, revoked = 0;
  await routingAttempt(r, { verify: async () => true }, async () => {
    await gateRoute(r, { instrumented: true }, async cap => { cap.onRevoke(() => revoked++); return { ready: true, clean: true }; });
    await gateRoute(r, {}, async () => ({ ready: false, reason: 'mfa_required' }));
    assert.equal(revoked, 1, 'revoked the moment the failure was recorded');
    await gateRoute(r, { instrumented: true }, async cap => {
      assert.equal(await cap.prepare(), 'failure_recorded'); assert.equal(cap.validate(), 'failure_recorded');
      return { ready: true, clean: true };
    });
    await gateRoute(r, {}, async () => { after++; return { ready: true, clean: true }; });
  });
  assert.equal(after, 0, 'a non-instrumented callee is not started either');
  assert.equal(g.failures, 1); assert.equal(g.state.last_failure_code, 'mfa_required');
});
test('finding 1: a recorded failure revokes later actions in a propagation route, and its code survives', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  await gateRoute(r, { propagate: true, instrumented: true }, async cap => {
    assert.equal(await cap.prepare(), null); assert.equal(cap.validate(), null); cap.issued();
    noteRoutingFailure('credentials_required');
    assert.equal(await cap.prepare(), 'failure_recorded'); assert.equal(cap.validate(), 'failure_recorded');
    return { ready: true, clean: true };
  });
  assert.equal(g.state.last_failure_code, 'credentials_required'); assert.equal(g.failures, 1); assert.equal(g.snapshot().in_flight, false);
});
test('a closed propagation route can never act again from a leaked continuation', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g };
  let leaked;
  await gateRoute(r, { propagate: true, instrumented: true }, async cap => { leaked = cap; return { ready: true, clean: true }; });
  assert.equal(await leaked.prepare(), 'latched'); assert.equal(leaked.validate(), 'latched');
  assert.equal(g.inFlight, 0); assert.equal(g.snapshot().in_flight, false);
});
test('finding 2: the watcher never routes after attended authority expires with no previous stop', async () => {
  const c = clock(), g = await guardIn(await tempDir(), c), x = makeRunner({ guard: g, outcome: 'mfa' });
  x.r.bootstrapTaskSession = (p, ready, o = {}) => bootstrapTaskSession(p, ready, { ...o, runner: x.r, identifierHash: HASH, timeout: 400 });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    await post(app, '/api/session/open', { attended: true }, { Origin: app.base, 'Sec-Fetch-Site': 'same-origin' });
    const first = x.st.clicks; assert.equal(first, 1); assert.equal(g.stopped, false);
    x.st.url = origin + '/#/home'; x.st.signed = false; x.st.body = ''; c.advance(600001);
    assert.equal(await until(() => x.st.clicks > first, 4500), false, 'no click without a new Connect');
    assert.equal(g.snapshot().attempts_today, 0); assert.equal(g.stopped, false);
  } finally { await done(); }
});
test('finding 2: the watcher never routes while its authority is still alive either', async () => {
  const c = clock(), g = await guardIn(await tempDir(), c), x = makeRunner({ guard: g, outcome: 'mfa' });
  x.r.bootstrapTaskSession = (p, ready, o = {}) => bootstrapTaskSession(p, ready, { ...o, runner: x.r, identifierHash: HASH, timeout: 400 });
  const { app, done } = await serve({ runner: x.r, autoReconnect: g, autoRecoverPollMs: 60000 });
  try {
    await post(app, '/api/session/open', { attended: true }, { Origin: app.base, 'Sec-Fetch-Site': 'same-origin' });
    const first = x.st.clicks;
    x.st.url = origin + '/#/home'; x.st.signed = false; x.st.body = '';
    assert.equal(await until(() => x.st.clicks > first, 4500), false);
    assert.equal(g.snapshot().attempts_today, 0);
  } finally { await done(); }
});
test('finding 2: finishVerification never routes, reserves or latches, on any path', async () => {
  const g = await guardIn(await tempDir()), x = makeRunner({ guard: g, rawResult: { ready: false, reason: 'mfa_required' } });
  x.r.authPending = true;
  assert.equal((await x.r.finishVerification()).state, 'sign_in_required');
  assert.equal(x.boot.calls, 0); assert.equal(x.st.clicks, 0); assert.equal(g.snapshot().attempts_today, 0); assert.equal(g.stopped, false);
  assert.equal(x.r.authPending, true);
  x.st.signed = true;
  assert.equal((await x.r.finishVerification()).state, 'ready'); assert.equal(x.r.authPending, false, 'a finished sign-in is still observed');
});
test('finding 4: the retired billing router refuses inside a live reservation, and clicks nothing', async () => {
  const g = await guardIn(await tempDir()); let clicks = 0, signed = false, before = 0;
  const p = { isClosed: () => false, opener: async () => null, on() {}, off() {}, evaluate: async (fn, arg) => { if (arg.action) { clicks++; signed = true; return { outcome: 'clicked' }; } return { route: 'pcnx_home', local_login: !signed, enterprise: !signed, chooser: false }; } };
  const r = { autoReconnect: g, page: p, ctx: { pages: () => [p] }, isAuthenticated: async () => signed };
  await assert.rejects(routingAttempt(r, { verify: async () => signed }, () => routeBillingSignIn(r, { timeout: 800, beforeEnterprise: async () => { before++; return true; } })), refused(CODES.STOPPED));
  assert.equal(clicks, 0); assert.equal(before, 0);
});
test('finding 4: the retired routingOnly path refuses before reserving, so it can neither spend budget nor latch', async () => {
  const g = await guardIn(await tempDir());
  const p = { isClosed: () => false, opener: async () => null, on() {}, off() {}, evaluate: async () => assert.fail('must not touch the page') };
  const r = { autoReconnect: g, page: p, ctx: { pages: () => [p] }, auth: { cfg: {} }, isAuthenticated: async () => true };
  await assert.rejects(autoSignIn(r, { routingOnly: true, timeout: 400 }), refused(CODES.STOPPED));
  assert.equal(g.stopped, false); assert.equal(g.snapshot().attempts_today, 0); assert.equal(g.state.last_outcome, null);
});
test('finding 4: production does not reach the retired router: billing-session.mjs is deleted and nothing outside tests names it', async () => {
  assert.equal((await readdir(root)).includes('billing-session.mjs'), false);
  for (const f of (await readdir(root)).filter(f => /\.(mjs|cjs|js|ps1)$/.test(f) && !/\.test\.mjs$/.test(f))) {
    assert.equal(/billing-session\.mjs|acquireBillingPage/.test(await readFile(path.join(root, f), 'utf8')), false, f);
  }
  const callers = [];
  for (const f of (await readdir(root)).filter(f => f.endsWith('.mjs') && !/\.test\.mjs$/.test(f))) if (/routingOnly:\s*true/.test(await readFile(path.join(root, f), 'utf8'))) callers.push(f);
  assert.deepEqual(callers, [], 'no module asks autoSignIn for the retired routingOnly mode');
});
test('finding 6: attended actions stop when the generation changes, and the authority cannot open a second scope', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g }, a = g.beginAttended(); let actions = 0;
  await routingAttempt(r, { attended: a }, async () => {
    await g.latch('mfa_required');
    await gateRoute(r, { instrumented: true }, async cap => {
      assert.equal(await cap.prepare(), 'authority_ended'); assert.equal(cap.validate(), 'authority_ended');
      return { ready: false, reason: 'authority_ended' };
    });
  });
  await assert.rejects(routingAttempt(r, { attended: a }, async () => { actions++; }), refused(CODES.STOPPED));
  assert.equal(actions, 0); assert.equal(a.active, false); assert.equal(await g.clearAttended(a), false);
});
test('finding 6: one attended pass, even when an earlier attempt was quiet', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g }, a = g.beginAttended(); let runs = 0;
  assert.equal(g.attendedPassAvailable(a), true);
  await routingAttempt(r, { attended: a }, async () => { runs++; });
  assert.equal(g.attendedPassAvailable(a), false);
  assert.equal(await routingAttempt(r, { attended: a, quiet: true }, async () => { runs++; }), REFUSED);
  assert.equal(runs, 1);
});
for (const [name, change] of [
  ['page', r => { r.page = {}; }],
  ['context', r => { r.ctx = {}; }],
  ['hold or ownership', (r, a) => { a.bound = () => false; }],
]) test(`finding 6: a replaced ${name} ends the attended authority at its next action`, async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g, page: {}, ctx: {} }, a = g.beginAttended();
  await routingAttempt(r, { attended: a }, async () => {
    await gateRoute(r, { instrumented: true }, async cap => {
      assert.equal(await cap.prepare(), null); assert.equal(cap.validate(), null); cap.issued();
      change(r, a);
      assert.equal(cap.validate(), 'authority_ended');
      return { ready: true, clean: true };
    });
  });
  assert.equal(a.active, false, 'ended, not just refused once'); assert.equal(a.actions, 1); assert.equal(await g.clearAttended(a), false);
});
test('finding 6: an attended failure revokes that pass without ending the authority a person may still finish on', async () => {
  const g = await guardIn(await tempDir()), r = { autoReconnect: g }, a = g.beginAttended();
  await routingAttempt(r, { attended: a }, async () => {
    await gateRoute(r, { instrumented: true }, async () => ({ ready: false, reason: 'mfa_required' }));
    await gateRoute(r, { instrumented: true }, async cap => { assert.equal(await cap.prepare(), 'failure_recorded'); return { ready: false, reason: 'failure_recorded' }; });
  });
  assert.equal(g.attendedActive(a), true); assert.equal(g.failures, 0, 'an attended failure is not counted as an automatic failure');
});

// Sol's positive probes, unchanged.
test('main route plus propagation failure: further main action refused, the failure persists',async()=>{
  const g=await guardIn(await tempDir()),r={autoReconnect:g};let release,start;
  const entered=new Promise(y=>start=y),wait=new Promise(y=>release=y);
  const main=routingAttempt(r,{verify:async()=>true},async()=>{await gateRoute(r,{instrumented:true},async cap=>{assert.equal(await cap.prepare(),null);cap.issued();start();await wait;assert.equal(await cap.prepare(),'latched');return {ready:true};});});
  await entered;await gateRoute(r,{propagate:true},async()=>({ready:false,reason:'timeout'}));
  assert.equal(g.snapshot().in_flight,true);release();await main;assert.ok(g.failures>=1);assert.equal(g.state.last_outcome,'failed');assert.equal(g.snapshot().in_flight,false);
});
for(const stage of ['open','writeFile','sync','close','rename']) for(const phase of ['reserve','stop']) test(`persistence ${stage} ${phase}`,async()=>{
  const dir=await tempDir();let armed=phase==='reserve',actions=0;
  const fail=()=>{throw Object.assign(Error('synthetic'),{code:'EIO'});};
  const fs={...fsp,open:async(...args)=>{
    if(armed&&stage==='open')fail();const h=await fsp.open(...args);
    return {writeFile:async(...a)=>{if(armed&&stage==='writeFile')fail();return h.writeFile(...a);},sync:async()=>{if(armed&&stage==='sync')fail();return h.sync();},close:async()=>{await h.close();if(armed&&stage==='close')fail();}};
  },rename:async(...a)=>{if(armed&&stage==='rename')fail();return fsp.rename(...a);}};
  const g=await guardIn(dir,clock(),{},{fs}),r={autoReconnect:g};
  const run=()=>gateRoute(r,{propagate:true,instrumented:true},async cap=>{const why=await cap.prepare();if(why)return {ready:false,reason:why};cap.issued();actions++;armed=true;return {ready:false,reason:'mfa_required'};});
  if(phase==='reserve'&&stage!=='close'){await assert.rejects(run(),refused(CODES.UNWRITABLE));assert.equal(actions,0);}
  else {await run();assert.equal(actions,1);assert.ok(g.failures>=1);const next=await guardIn(dir);assert.ok(next.failures>=1,'the failure (or an interrupted marker) survives restart');assert.equal(next.stopped,false);}
});
test('parallel propagation success: 80 routes, no budget, no stale in_flight',async()=>{
  const g=await guardIn(await tempDir()),r={autoReconnect:g};let max=0;
  for(let wave=0;wave<20;wave++)await Promise.all(Array.from({length:4},()=>gateRoute(r,{propagate:true,instrumented:true},async cap=>{assert.equal(await cap.prepare(),null);cap.issued();max=Math.max(max,g.inFlight);await new Promise(y=>setTimeout(y,2));return {ready:true,clean:true};})));
  assert.equal(max,4);assert.equal(g.snapshot().in_flight,false);assert.equal(g.inFlight,0);assert.equal(g.routesOpen,0);assert.equal(g.snapshot().attempts_today,0);assert.equal(g.stopped,false);
});
for(const stage of ['open','writeFile','sync','close','rename']) for(const phase of ['reserve','stop']) for(const edge of ['before','after']) test(`crash snapshot ${stage} ${phase} ${edge}`,async()=>{
  const dir=await tempDir();let current='reserve',actions=0,snapshot;
  const sample=async(op,when)=>{
    if(op===stage&&current===phase&&when===edge&&snapshot===undefined)snapshot={actions,raw:await fsp.readFile(path.join(dir,'auto-reconnect.json'),'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e;})};
  };
  const wrap=async(op,fn)=>{await sample(op,'before');const out=await fn();await sample(op,'after');return out;};
  const fs={...fsp,open:async(...a)=>{
    const h=await wrap('open',()=>fsp.open(...a));return {writeFile:(...v)=>wrap('writeFile',()=>h.writeFile(...v)),sync:()=>wrap('sync',()=>h.sync()),close:()=>wrap('close',()=>h.close())};
  },rename:(...a)=>wrap('rename',()=>fsp.rename(...a))};
  const g=await guardIn(dir,clock(),{},{fs});
  await gateRoute({autoReconnect:g},{propagate:true,instrumented:true},async cap=>{assert.equal(await cap.prepare(),null);cap.issued();actions++;current='stop';return {ready:false,reason:'mfa_required'};});
  assert.ok(snapshot);const restart=await tempDir();if(snapshot.raw!==null)await fsp.writeFile(path.join(restart,'auto-reconnect.json'),snapshot.raw);
  const next=await guardIn(restart);
  if(snapshot.actions>0)assert.ok(next.failures>=1,'an issued action always leaves a recovered failure');
  else if(!next.failures)assert.equal(snapshot.actions,0,'a crash may only recover fresh before any action');
  assert.equal(next.stopped,false);
});
