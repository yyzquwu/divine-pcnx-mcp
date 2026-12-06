// 0.18.45 integration: the four workstreams (A stall resilience, B new reports, C freshness/caller/usage, G saved-data tools)
// on ONE running in-process server. Invented data only; no browser, no PCNX, no live state (port 0, temp state folder).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {createTestServer as createServer} from './test-vault.mjs';
import { buildServer } from './mcp-server.mjs';
import { createClient } from './client.mjs';
import { provider, ReportError } from './report.mjs';
import { reportById } from './catalog.mjs';
import { inspectCsv } from './csv.mjs';
import { BrowserWorkers } from './browser-workers.mjs';
import { todayPacific } from './catalog-plans-drafts.mjs';
import { pacificDay } from './freshness.mjs';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const today = todayPacific();
const dirs = [];
after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tick = () => new Promise(r => setImmediate(r));
async function until(fn, n = 2000) { for (let i = 0; i < n && !fn(); i++) await tick(); assert.ok(fn()); }

const censusCsv = '"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00001","Invented,Person","Invented Site","Active","1/1/2026",""\r\n"00002","Sample,Other","Invented Site","Active","2/1/2026",""\r\n';
const planCsv = '"Problem List Reminder Report"\r\n"Report Type: Review","Date Range: 11/12/2026 - 12/31/2026"\r\n'
  + '"Program","PATID","Last Name","First Name","Date Created","Problem List Type","Next Review Date","Next Update Date","Primary Counselor"\r\n'
  + '"Invented Site","00001","Invented","Person","9/1/2026","New Plan","11/20/2026","2/1/2027","Counselor, Test"\r\n';
const draftCsv = '"Documents Requiring Co_Signature"\r\n"Start Date: 1/1/2026"\r\n'
  + '"Patient Name (ID)","Episode","Form","Program","Form Status","Note Date","Note Type","Provider Name","Reason","Test Type","Discharge Date","Data Entry Date","Data Entry By"\r\n'
  + '"Invented,Person (00001)","1","Progress Note","Invented Site","Draft","10/2/2026","Individual","Staff, One","","","","",""\r\n';
const bodies = { census: censusCsv, 'problem-list-reminder': planCsv, 'documents-in-draft': draftCsv };
const census = (start = '2000-01-01') => ({ report: 'census', start_date: start, end_date: today, programs: ['ALL'] });

// Real BrowserWorkers bookkeeping (keys, outs, capacity, hold rules, auto-close gate) with synthetic contexts, as in
// worker-isolation.test.mjs. The synthetic worker runs the same invented export as the main runner.
class SyntheticWorkers extends BrowserWorkers {
  constructor(limit, run) { super({}, limit); this.runFn = run; this.ran = []; }
  async acquire(id) {
    if (this.active.has(id) || this.active.size >= this.capacity()) throw new ReportError('BUSY', 'busy', 409);
    const r = { id, status: async () => ({ state: 'ready' }), close: async () => {}, run: async (f, jid, update) => { this.ran.push(jid); return this.runFn(f, jid, update); } };
    this.active.set(id, { runner: r }); return r;
  }
  async release(id, { preserve = false, interrupted = false } = {}) {
    const slot = this.active.get(id); if (!slot) return; this.active.delete(id);
    if (!interrupted && preserve) { this.keep(id, slot.runner, 'preserved'); return false; }
    return true;
  }
}

async function server() {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-integ-')); dirs.push(stateDir);
  const downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const ctl = { calls: 0, failWindow: null };
  const run = async (f, id) => {
    ctl.calls++;
    if (ctl.failWindow && f.report === 'census' && f.start_date === ctl.failWindow)
      throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED', 'Invented own-window surface.', 409), { worker_review_required: true });
    const csv = bodies[f.report], name = `${id}.csv`, records = inspectCsv(Buffer.from(csv), reportById(f.report)).records;
    const result = { name, format: 'csv', records, bytes: Buffer.byteLength(csv), empty: false, programs: f.programs, warnings: [] };
    await writeFile(path.join(downloads, name), csv);
    await writeFile(path.join(downloads, `${name}.json`), JSON.stringify({ ...f, ...result, provider, generated_at: new Date().toISOString() }));
    return result;
  };
  const runner = { status: async () => ({ state: 'ready' }), open: async () => ({ state: 'ready' }), close: async () => {}, shutdownSurface: async () => ({ safe: true, reason: 'home' }), run };
  const app = await createServer({ port: 0, stateDir, downloads, runner });
  assert.notEqual(new URL(app.base).port, '4127');
  const workers = new SyntheticWorkers(4, run); app.queue.workers = workers;
  const call = async (url, body, extra = {}) => { const r = await fetch(app.base + url, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json', ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, data: await r.json() }; };
  // MCP compact toolset over the real HTTP client (headers, caller tag, timeouts), pointed at this instance only.
  const api = createClient({ read: async () => JSON.stringify({ base: app.base, token: app.token }), start: () => assert.fail('must not start a service') });
  const mcp = buildServer({ api, toolset: 'compact' }), [ct, st] = InMemoryTransport.createLinkedPair(); await mcp.connect(st);
  const client = new Client({ name: 'integ-test', version: '1' }); await client.connect(ct);
  const tool = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); assert.equal(r.isError, undefined, `${name}: ${r.content?.[0]?.text}`); return JSON.parse(r.content[0].text); };
  return { app, ctl, call, workers, tool, close: async () => { await client.close(); await app.close(); } };
}

test('0.18.45 on one instance: status fields, reuse + caller tag, worker-local hold, new reports, usage and saved-data tools', async () => {
  const x = await server();
  try {
    // 1. Status carries every workstream's new fields.
    const st = (await x.call('/api/status')).data;
    assert.equal(st.version, version);
    assert.deepEqual({ ...st.hold_policy, expired: undefined, last_expired_at: undefined, surface_requeues: undefined, auto_closed: undefined, auto_released: undefined, last_auto_release_at: undefined, returned_to_pool: undefined, counters_since: undefined },
      { hold_wait_max_hours: 12, worker_hold_window_minutes: 30, auto_close_harmless_windows: true, isolate_worker_holds: true, expired: undefined, last_expired_at: undefined, surface_requeues: undefined, auto_closed: undefined, auto_released: undefined, last_auto_release_at: undefined, returned_to_pool: undefined, counters_since: undefined, signin_cluster_recovery: false });
    assert.equal(st.hold_policy.expired, 0); assert.ok(st.lock_repair && typeof st.lock_repair === 'object');
    assert.ok(Array.isArray(st.freshness.reports)); assert.deepEqual(st.freshness.policy_errors, []); assert.deepEqual(st.active_job_callers, {});
    assert.equal(st.hold, null);

    // 2. A catalog report is exported once (on a worker), then reused with the reuse block; both callers are recorded.
    const a = (await x.call('/api/data/refresh', census(), { 'X-PCNX-Requested-By': 'Integ-First' })).data;
    assert.equal((await x.app.queue.wait(a.id)).state, 'complete'); assert.equal(x.ctl.calls, 1); assert.deepEqual(x.workers.ran, [a.id]);
    assert.equal((await x.call(`/api/jobs/${a.id}`)).data.requested_by, 'integ-first');
    const b = (await x.call('/api/data/refresh', { ...census(), max_age_minutes: 60, requested_by: 'integ-second' })).data;
    assert.equal(b.id, a.id); assert.equal(b.reused, true); assert.equal(b.reuse.allowed_by, 'requested_max_age'); assert.equal(b.reuse.snapshot_id, a.id); assert.equal(x.ctl.calls, 1);
    // Policy reuse: a 30-minute-old capture with max_age_minutes 1 is reused by the census rule (360 min, same Pacific day).
    const old = new Date(Date.now() - 30 * 60000).toISOString(), batch = x.app.store.batch(a.id);
    x.app.store.stmt('UPDATE batches SET at=?,d=? WHERE id=?').run(old, JSON.stringify({ ...batch, generated_at: old }), a.id);
    const c = (await x.call('/api/data/fetch', { ...census(), max_age_minutes: 1 }, { 'X-PCNX-Requested-By': 'integ-third' })).data;
    if (pacificDay(Date.parse(old)) === pacificDay(Date.now())) { assert.equal(c.reused, true); assert.equal(c.reuse.allowed_by, 'report_policy'); assert.deepEqual(c.reuse.policy, { minutes: 360, same_day: true, source: 'default' }); assert.equal(x.ctl.calls, 1); }
    const reusers = x.app.store.stmt('SELECT requested_by FROM usage_events ORDER BY rowid').all().map(r => r.requested_by);
    assert.ok(reusers.includes('integ-second'));
    // max_age_minutes 0 forces a fresh export (mode live no longer does by default: live_reuse defaults to "policy", Dec 5 2026).
    const fresh = (await x.call('/api/data/refresh', { ...census(), max_age_minutes: 0 })).data; assert.notEqual(fresh.id, a.id);
    await x.app.queue.wait(fresh.id);

    // 3. One worker window needs review: only that worker is out; the other workers keep running and the queue is not paused.
    x.ctl.failWindow = '2001-01-01';
    const windows = ['2001-01-01', '2002-01-01', '2003-01-01', '2004-01-01', '2005-01-01'];
    const jobs = [];
    for (const w of windows) jobs.push((await x.call('/api/data/refresh', { ...census(w), max_age_minutes: 0 }, { 'X-PCNX-Requested-By': 'integ-hold' })).data);
    const done = await Promise.all(jobs.map(j => x.app.queue.wait(j.id)));
    await until(() => !x.app.queue.busy);
    assert.equal(done[0].state, 'failed'); assert.equal(done[0].code, 'WORKER_REVIEW_REQUIRED'); assert.equal(done[0].worker_hold.scope, 'worker'); assert.equal(done[0].requested_by, 'integ-hold');
    for (const d of done.slice(1)) assert.equal(d.state, 'complete');
    assert.equal(x.app.queue.paused, false); assert.equal(x.app.store.queueHold(), null);
    assert.equal(x.workers.held.size, 1); assert.equal(x.workers.capacity(), 3); assert.equal(x.workers.status().available, 3);
    const later = (await x.call('/api/data/refresh', { ...census('2006-01-01'), max_age_minutes: 0 })).data;
    assert.equal((await x.app.queue.wait(later.id)).state, 'complete', 'a new read runs beside the retained window');
    x.ctl.failWindow = null;

    // 4. Both new reports can be requested, are ingested and readable through their saved-data routes; freshness lists them.
    const p = (await x.call('/api/data/refresh', { report: 'problem-list-reminder', start_date: '2026-11-12', end_date: '2026-12-31', programs: ['ALL'], date_basis: 'next-review', max_age_minutes: 0 })).data;
    const d = (await x.call('/api/data/refresh', { report: 'documents-in-draft', start_date: '2026-01-01', end_date: today, programs: ['ALL'], max_age_minutes: 0 })).data;
    assert.equal((await x.app.queue.wait(p.id)).state, 'complete'); assert.equal((await x.app.queue.wait(d.id)).state, 'complete');
    assert.equal((await x.call('/api/data/plan-reviews', {})).data.records, 1);
    assert.equal((await x.call('/api/data/draft-documents', {})).data.records, 1);
    const fr = (await x.call('/api/freshness')).data;
    for (const id of ['problem-list-reminder', 'documents-in-draft']) { const r = fr.reports.find(z => z.report === id); assert.equal(r.snapshot_id, id === 'problem-list-reminder' ? p.id : d.id); assert.deepEqual(r.policy, { minutes: 720, same_day: true }); }

    // 5. MCP tools answer on the same instance: usage (C) and the saved-data tools (G), reading B's snapshots.
    const u = await x.tool('pcnx_usage', {});
    assert.equal(u.read_only, true); assert.ok(u.totals.jobs >= 10); assert.ok(u.totals.reused >= 1);
    const ch = await x.tool('pcnx_changes', {}); assert.equal(ch.read_only, true); assert.equal(ch.live_refresh_performed, false); assert.ok(ch.domains && typeof ch.domains === 'object');
    const plans = await x.tool('pcnx_worklist', { list: 'plans-due', as_of: '2026-11-12', days: 30 });
    assert.equal(plans.state, 'available'); assert.equal(plans.items.length, 1); assert.equal(plans.sources[0].snapshot_id, p.id);
    const drafts = await x.tool('pcnx_worklist', { list: 'drafts-aging', as_of: today, days: 0 });
    assert.ok(['available', 'empty'].includes(drafts.state));
    const m = await x.tool('pcnx_match', { rows: [{ ref: 'r1', patid: '00001' }, { ref: 'r2', patid: '1' }, { ref: 'r3', patid: '99999' }] });
    assert.equal(m.read_only, true); assert.equal(m.row_count, 3); assert.ok(m.outcome_counts && typeof m.outcome_counts === 'object');
    const q = await x.tool('pcnx_query', { domain: 'plan_reviews' }); assert.equal(q.records, 1);
    // MCP job tools tag the caller with the client name when no requested_by is given.
    const viaMcp = await x.tool('pcnx_report', { mode: 'refresh', ...census(), max_age_minutes: 0 });
    await x.app.queue.wait(viaMcp.id); assert.equal(x.app.store.job(viaMcp.id).requested_by, 'integ-test');
  } finally { await x.close(); }
});

// Workstream H on the same build: automatic reconnect is always on. A failed non-interactive sign-in counts a failure and
// waits for its backoff instead of setting a stop; a later verified clean Home (for example a person signing in by hand in the
// window) resumes the held queue with no Connect PCNX click.
test('0.18.45 H: a failed sign-in retries with backoff (no stop) and a later verified Home resumes the queue without Connect', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-integ-h-')); dirs.push(stateDir);
  const downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  let app;
  const runner = { signedIn: false, runs: 0, connects: 0, authMessage: '',
    status: async () => ({ state: runner.signedIn ? 'ready' : 'sign_in_required' }), close: async () => {}, canConnect: async () => true,
    reportReviewResolved: async () => runner.signedIn, shutdownSurface: async () => ({ safe: true, reason: 'home' }),
    run: async (f, id) => { runner.runs++; if (!runner.signedIn) throw new ReportError('SIGN_IN_REQUIRED', 'PCNX sign-in is required.', 409);
      const csv = censusCsv, name = `${id}.csv`; await writeFile(path.join(downloads, name), csv);
      const result = { name, format: 'csv', records: 2, bytes: Buffer.byteLength(csv), empty: false, programs: f.programs, warnings: [] };
      await writeFile(path.join(downloads, `${name}.json`), JSON.stringify({ ...f, ...result, provider, generated_at: new Date().toISOString() })); return result; },
    // The routing pass fails the way a real one does: the guard records one failure (auth.mjs routingAttempt calls failRouting).
    connect: async o => { runner.connects++; assert.deepEqual(o, { interactive: false }); app.autoReconnect.failRouting('timeout', 'auto_recovery'); return { state: 'sign_in_required', code: 'SIGN_IN_REQUIRED' }; } };
  app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '', autoRecoverDelays: [20, 20, 20], autoRecoverPollMs: 10 });
  const status = async () => (await fetch(app.base + '/api/status', { headers: { 'X-PCNX-Token': app.token } })).json();
  try {
    const j = app.queue.submit(validateCensus());
    await untilAsync(async () => runner.connects === 1 && (await status()).auto_reconnect.retrying === true);
    const st = await status();
    assert.equal(st.auto_reconnect.stopped, false); assert.equal(st.auto_reconnect.consecutive_failures, 1); assert.equal(st.auto_reconnect.last_failure_code, 'timeout');
    assert.ok(Date.parse(st.auto_reconnect.next_allowed_at) > Date.now(), 'next attempt after the backoff');
    assert.equal(st.hold.reason, 'sign_in'); assert.equal(st.hold.auto_recovery.stopped, null); assert.equal(app.store.job(j.id).state, 'waiting_sign_in');
    // A person signs in by hand: the window is at verified clean authenticated Home. Nobody clicks Connect PCNX.
    runner.signedIn = true;
    // (queue.wait returns at waiting_sign_in, so poll for the completed job.)
    await untilAsync(async () => app.store.job(j.id).state === 'complete');
    assert.equal(runner.connects, 1, 'no further routing attempt and no Connect'); assert.equal(app.queue.paused, false);
    const after = await status(); assert.equal(after.auto_reconnect.retrying, false); assert.equal(after.hold, null);
  } finally { await app.close(); }
});
const validateCensus = () => ({ ...census(), format: 'csv' });
async function untilAsync(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail('condition not reached'); }