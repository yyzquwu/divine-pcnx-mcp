// Properties of the live request path (change "live", Dec 3 2026):
//   A. worker acquire/release and the three report-filter phases are timed, numbers only, nothing else changes;
//   B. a live request joins an identical job only while that job is queued and has never started;
//   C. the owner switch live_reuse ("off" by default, or "policy") lets a live request reuse a saved capture
//      exactly inside the report's freshness policy window, and changes nothing while it is off.
// Fake runners, an in-memory or temporary Store and invented data only: no browser, no network beyond localhost,
// no patient data. Synthetic ids look like 000999.
import test, {after, mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {Store, key} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError, validate, provider} from './report.mjs';
import {jobTiming} from './job-timing.mjs';
import {jobsRead} from './jobs-read.mjs';
import {settle, deferred, outcomeError} from './prop-queue-support.mjs';
import {createServer} from './server.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const NEW_TIMING = ['worker_acquire_ms', 'worker_release_ms', 'report_search_ms', 'report_form_ms', 'report_entry_ms'];
const OLD_TIMING = ['preflight_ms', 'task_page_ms', 'report_connect_ms', 'report_filters_ms', 'report_render_ms', 'report_download_ms', 'local_ingest_ms'];

// ---------------------------------------------------------------- Part A ----------------------------------------------

// A worker pool with the BrowserWorkers interface the queue uses; acquire and release take a few real milliseconds.
function timedPool(workerRunner, {acquireMs = 0, releaseMs = 0} = {}) {
  return {limit: 1, held: new Map(), invalidateAuth() {},
    acquire: async () => { await sleep(acquireMs); return workerRunner; },
    release: async () => { await sleep(releaseMs); return true; }};
}
const timingUpdate = fc.dictionary(fc.constantFrom(...OLD_TIMING, ...NEW_TIMING.slice(2), 'note', 'attempt_text'),
  fc.oneof(fc.nat(100000), fc.constant(-5), fc.constant(1.5), fc.constant('PRIVATE-000999')), {maxKeys: 5});
const VOLATILE = ['id', 'created_at', 'started_at', 'last_started_at', 'finished_at', 'performance', 'download_url'];
const strip = j => Object.fromEntries(Object.entries(j).filter(([k]) => !VOLATILE.includes(k)));

async function runOnce({updates, outcome, parallel, acquireMs, releaseMs}) {
  const store = new Store(':memory:');
  const worker = {status: async () => ({state: 'ready'}), close: async () => {}, run: async (f, id, update) => {
    for (const u of updates) update('synthetic step', u);
    if (outcome === 'fail') throw new ReportError('PCNX_ERROR_FINAL', 'synthetic failure', 502);
    return {name: 'synthetic.xlsx'};
  }};
  const q = new Queue(store, worker, 'unused', async () => {}, parallel ? {workers: timedPool(worker, {acquireMs, releaseMs})} : {});
  try {
    const j = q.submit({report: 'census', start_date: '2001-01-01', end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'});
    const done = await q.wait(j.id, {timeoutMs: 5000});
    await settle(4);
    return {done: store.job(done.id), compact: jobsRead(store, {ids: [j.id]}).jobs[0]};
  } finally { q.closing = true; store.close(); }
}

test('LIVE-01 | a parallel job records worker_acquire_ms and worker_release_ms as non-negative integers, and nothing else about the completed job changes', async () => {
  await fc.assert(fc.asyncProperty(fc.array(timingUpdate, {maxLength: 4}), fc.constantFrom('ok', 'fail'), fc.nat(3), fc.nat(3),
    async (updates, outcome, acquireMs, releaseMs) => {
      const par = await runOnce({updates, outcome, parallel: true, acquireMs, releaseMs});
      const ser = await runOnce({updates, outcome, parallel: false});
      const p = par.done.performance;
      for (const k of ['worker_acquire_ms', 'worker_release_ms']) assert.ok(Number.isSafeInteger(p[k]) && p[k] >= 0, `${k} is a non-negative integer`);
      assert.ok(p.worker_acquire_ms >= acquireMs - 1, 'acquire time covers the acquire call');
      // Every other timing field is exactly what the runner reported (the latest attempt), as before.
      const {worker_acquire_ms, worker_release_ms, ...rest} = p;
      assert.deepEqual(rest, Object.assign({attempt: 1}, ...updates.map(u => jobTiming(u)), {attempt: 1}));
      // The serial path is untouched: no worker fields there.
      assert.equal('worker_acquire_ms' in ser.done.performance, false);
      assert.deepEqual(ser.done.performance, Object.assign({attempt: 1}, ...updates.map(u => jobTiming(u)), {attempt: 1}));
      // Every non-timing field of the finished job is what the serial path produces (state, code, message, attempts, result...).
      assert.deepEqual(strip(par.done), strip(ser.done));
      // The compact job read passes the new numbers through the same allow-list.
      assert.deepEqual(par.compact.performance, jobTiming(par.done.performance));
      assert.ok(!JSON.stringify(par.compact).includes('PRIVATE-000999'));
    }), {numRuns: 25});
});

test('LIVE-02 | the timing allow-list keeps the five new fields only as non-negative safe integers and never keeps text', () => {
  fc.assert(fc.property(fc.record(Object.fromEntries(NEW_TIMING.map(k => [k, fc.oneof(fc.integer({min: -1000, max: 10 ** 7}), fc.double(), fc.string(), fc.constant(null), fc.constant(Number.MAX_SAFE_INTEGER + 2))])), {requiredKeys: []}), v => {
    const t = jobTiming(v);
    for (const k of NEW_TIMING) {
      if (Number.isSafeInteger(v[k]) && v[k] >= 0) assert.equal(t[k], v[k]);
      else assert.equal(k in t, false);
    }
    assert.ok(Object.values(t).every(x => typeof x === 'number'));
  }));
});

// ---------------------------------------------------------------- Part B ----------------------------------------------

const LIVE_F = [0, 1].map(i => ({report: 'census', start_date: `200${i}-01-01`, end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'}));
const EVENTS = ['live0', 'live1', 'open', 'close', 'finish', 'fail', 'hold', 'surface', 'resume', 'restart'];

// One interleaving. The oracle for "started" is independent of the queue's own fields: a job has started once the runner
// was called for it (the fake runner's status is always ready, so every start reaches run within the settle turns).
async function interleave(events) {
  const store = new Store(':memory:');
  const calls = new Map(), runs = [];
  const runner = {status: async () => ({state: 'ready'}), canConnect: async () => true, close: async () => {},
    run: (f, id) => {
      assert.ok(!runs.some(r => r.id === id), 'a job never runs twice at the same time');
      calls.set(id, (calls.get(id) ?? 0) + 1);
      const d = deferred(); runs.push({id, d}); return d.promise;
    }};
  let gate = false, q;
  const open = () => { q = new Queue(store, runner, 'unused', async () => {}); if (!gate) q.paused = true; else if (!q.paused) setImmediate(() => q.pump()); };
  open();
  let made = 0, joined = 0;
  try {
    for (const ev of events) {
      if (ev === 'live0' || ev === 'live1') {
        const f = LIVE_F[Number(ev.at(-1))], k = key(f);
        const expect = store.jobs(['queued']).find(j => key(j.filters) === k && !calls.has(j.id));
        const before = new Set(store.jobs().map(j => j.id));
        const r = q.submit(f, 0, {coalesce: 'unstarted'});
        assert.equal(key(store.job(r.id).filters), k, 'a live request only ever lands on an identical job');
        if (expect) { assert.equal(r.id, expect.id, 'joins the identical never-started job'); assert.equal(r.reused, true); joined++; }
        else { assert.equal(before.has(r.id), false, 'otherwise a new job is created'); assert.equal(r.state, 'queued'); made++; }
      } else if (ev === 'open') { gate = true; if (!q.pauseReason) { q.paused = false; q.pump(); } }
      else if (ev === 'close') { gate = false; q.paused = true; }
      else if (['finish', 'fail', 'hold', 'surface'].includes(ev)) {
        const r = runs.shift(); if (!r) continue;
        if (ev === 'finish') r.d.resolve({name: 'synthetic.xlsx'});
        else r.d.reject(ev === 'fail' ? new ReportError('PCNX_ERROR_FINAL', 'synthetic failure', 502) : outcomeError(ev === 'hold' ? 'signin' : 'surface'));
      } else if (ev === 'resume') {
        if (q.pauseReason && !q.active.size) { q.resume({reviewed: true}); if (!gate) q.paused = true; }
      } else if (ev === 'restart') { q.closing = true; runs.length = 0; open(); }
      await settle();
    }
    assert.equal(store.jobs().length, made, 'a join never creates a job');
    assert.ok([...calls.keys()].every(id => store.job(id)), 'the runner only ever runs stored jobs');
    return {made, joined};
  } finally { q.closing = true; store.close(); }
}

test('LIVE-03 | for every interleaving of live submits with start, finish, failure, hold, review, resume and restart events, a live submit joins exactly when an identical job is queued and has never started', async () => {
  const seen = {joins: 0, news: 0};
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...EVENTS), {minLength: 1, maxLength: 18}), async events => {
    const r = await interleave(events); seen.joins += r.joined; seen.news += r.made;
  }));
  assert.ok(seen.joins > 0 && seen.news > 0, 'both outcomes were exercised');
});

test('LIVE-04 | pinned interleavings: started, held, requeued after a surface, restarted and finished jobs are never joined', async () => {
  const cases = [
    [['live0', 'live0'], 1],                                   // both waiting, never started: one job
    [['live0', 'live1'], 2],                                   // different request: never joined
    [['live0', 'open', 'live0'], 2],                           // first job running: new job
    [['live0', 'open', 'hold', 'live0'], 2],                   // waiting for sign-in after a start
    [['live0', 'open', 'hold', 'resume', 'close', 'live0'], 2],// queued again after sign-in, but it had started
    [['live0', 'open', 'surface', 'live0'], 2],               // re-queued by a main-window surface (attempts back to 0)
    [['live0', 'open', 'restart', 'close', 'live0'], 2],       // re-queued once by a restart
    [['live0', 'open', 'finish', 'live0'], 2],                 // finished
    [['live0', 'open', 'fail', 'live0'], 2],                   // failed
    [['live0', 'restart', 'live0'], 1],                        // a restart before any start keeps the job unstarted
  ];
  for (const [events, jobs] of cases) assert.equal((await interleave(events)).made, jobs, events.join(' '));
});

// ---------------------------------------------------------------- HTTP fixtures -----------------------------------------

const dirs = [];
after(() => Promise.all(dirs.map(d => rm(d, {recursive: true, force: true}))));
const CSV = n => `"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"000999","Invented Person ${n}","Invented Area","Active","1/1/2026",""\r\n`;
async function server() {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-test-live-')), downloads = path.join(stateDir, 'downloads'); dirs.push(stateDir); await mkdir(downloads);
  const ctl = {calls: [], failNext: false, delay: 0};
  const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async (fl, id) => {
    ctl.calls.push(key(fl)); if (ctl.delay) await sleep(ctl.delay);
    if (ctl.failNext) { ctl.failNext = false; throw new ReportError('DOWNLOAD_FAILED', 'Synthetic failed export.', 502); }
    const csv = CSV(ctl.calls.length), result = {name: `${id}.csv`, format: 'csv', records: 1, bytes: Buffer.byteLength(csv), empty: false, programs: fl.programs, warnings: []};
    await writeFile(path.join(downloads, result.name), csv);
    await writeFile(path.join(downloads, result.name + '.json'), JSON.stringify({...fl, ...result, provider, generated_at: new Date().toISOString()}));
    return result;
  }};
  const app = await createServer({port: 0, stateDir, downloads, runner});
  const call = async (url, body) => { const r = await fetch(app.base + url, {method: body === undefined ? 'GET' : 'POST', headers: {'X-PCNX-Token': app.token, 'Content-Type': 'application/json'}, ...(body === undefined ? {} : {body: JSON.stringify(body)})}); return {status: r.status, data: await r.json()}; };
  return {app, ctl, call};
}

test('LIVE-05 | HTTP /api/data/live: a second identical live request waiting with the first shares its job and counts as a join; once the job starts a new one is created', async () => {
  const x = await server();
  try {
    const f = {report: 'census', start_date: '2001-01-01', end_date: '2026-11-20', programs: ['ALL']};
    x.app.queue.paused = true; // nothing starts yet
    const a = await x.call('/api/data/live', {...f, wait_ms: 0}), b = await x.call('/api/data/live', {...f, wait_ms: 0});
    const other = await x.call('/api/data/live', {...f, start_date: '2002-01-01', wait_ms: 0});
    assert.equal(a.status, 202); assert.equal(b.data.id, a.data.id, 'the second caller gets the first job id');
    assert.notEqual(other.data.id, a.data.id, 'a different request never joins');
    assert.equal(x.app.store.stmt("SELECT COUNT(*) n FROM usage_events WHERE kind='joined' AND job_id=?").get(a.data.id).n, 1);
    x.ctl.delay = 150; x.app.queue.paused = false; x.app.queue.pump();
    for (let i = 0; i < 200 && x.ctl.calls.length < 1; i++) await sleep(5);
    const c = await x.call('/api/data/live', {...f, wait_ms: 0});
    assert.notEqual(c.data.id, a.data.id, 'a started job is never joined by a live request');
    for (const id of [a.data.id, other.data.id, c.data.id]) await x.app.queue.wait(id);
    const done = await x.call(`/api/jobs/${a.data.id}/data`);
    assert.equal(done.data.state, 'complete');
    assert.equal(x.ctl.calls.length, 3, 'one export per distinct job');
  } finally { await x.app.close(); }
});

