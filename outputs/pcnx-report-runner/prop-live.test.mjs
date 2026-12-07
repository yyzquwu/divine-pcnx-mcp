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
import {configureFreshness, configureLiveReuse, liveReuseMode, liveSnapshot} from './freshness.mjs';
import {fetchRequest} from './cached-fetch.mjs';
import {ensureUsage} from './usage.mjs';
import {createServer} from './server.mjs';

after(() => { configureLiveReuse({}); configureFreshness({}); });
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

test('LIVE-09 | a change another writer makes to the stored job while the worker release is awaited is kept: the timing write adds one number to the stored record and overwrites nothing', async () => {
  // The hold watch can stop a waiting job (HOLD_WAIT_EXPIRED) while execute() is still awaiting the release.
  await fc.assert(fc.asyncProperty(fc.constantFrom('ok', 'fail'), fc.constantFrom('failed', 'waiting_sign_in'), fc.string({minLength: 1, maxLength: 12}),
    async (outcome, otherState, note) => {
      const store = new Store(':memory:');
      let id;
      const worker = {status: async () => ({state: 'ready'}), close: async () => {}, run: async () => {
        if (outcome === 'fail') throw new ReportError('PCNX_ERROR_FINAL', 'synthetic failure', 502);
        return {name: 'synthetic.xlsx'};
      }};
      const pool = {limit: 1, held: new Map(), invalidateAuth() {}, acquire: async () => worker,
        release: async () => { store.save({...store.job(id), state: otherState, code: 'OTHER_WRITER', message: note}); await sleep(2); return true; }};
      const q = new Queue(store, worker, 'unused', async () => {}, {workers: pool});
      try {
        id = q.submit({report: 'census', start_date: '2001-01-01', end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'}).id;
        for (let i = 0; i < 200 && !Number.isSafeInteger(store.job(id).performance?.worker_release_ms); i++) await sleep(5);
        const j = store.job(id);
        assert.deepEqual([j.state, j.code, j.message], [otherState, 'OTHER_WRITER', note], 'the other writer\'s record survives the timing write');
        assert.ok(Number.isSafeInteger(j.performance.worker_release_ms) && j.performance.worker_release_ms >= 0);
      } finally { q.closing = true; await settle(4); store.close(); }
    }), {numRuns: 20});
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
  // Dec 5 2026: live_reuse now defaults to "policy"; this join test pins the join path, so it runs with "off" as before.
  const x = await server(); configureLiveReuse({live_reuse: 'off'});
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

// ---------------------------------------------------------------- Part C ----------------------------------------------

// Dec 5 2026 (owner decision): a missing key now means "policy" (it meant off); "off" and "policy" mean themselves; any other
// value, including a present null, means off (fail safe). A config that is not an object has no key, so it means "policy".
test('LIVE-06 | live_reuse: a missing key means "policy", "off" means off, "policy" means policy, and every other value means off (Dec 5 2026)', () => {
  const values = [undefined, null, 'off', 'policy', 'Policy', 'POLICY', ' policy', 'on', 'true', true, false, 1, 0, {}, [], ['policy'], {mode: 'policy'}, 'OFF', ''];
  for (const v of values) {
    const cfg = v === undefined ? {} : {live_reuse: v};
    const want = v === undefined || v === 'policy' ? 'policy' : 'off';
    assert.equal(configureLiveReuse(cfg), want, JSON.stringify(v));
    assert.equal(liveReuseMode(), want);
  }
  for (const cfg of [undefined, null, 'policy', 7, {other: 1}]) assert.equal(configureLiveReuse(cfg), 'policy', JSON.stringify(cfg));
  configureLiveReuse({});
});

// An independent model of "inside the report's policy window" for the reports used below (freshness.mjs defaults).
const POLICY = {census: {minutes: 360, same_day: true}, 'progress-note-status': {minutes: 180, same_day: false}, 'discharge-reason': {minutes: 360, same_day: false}};
const pday = ms => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(ms));
const RAW = [
  {report: 'census', start_date: '2000-01-01', end_date: '2026-11-11', programs: ['ALL']},
  {report: 'census', start_date: '2001-01-01', end_date: '2026-11-11', programs: ['ALL']},
  {report: 'progress-note-status', start_date: '2026-10-12', end_date: '2026-11-11', programs: ['ALL']},
  {report: 'discharge-reason', start_date: '2020-01-01', end_date: '2026-11-11', programs: ['ALL']},
];
const FILT = RAW.map(r => validate({...r, format: 'csv'}));
const iso = ms => new Date(ms).toISOString();

// Chronological store history: captures, failed or sign-in-waiting attempts, and pending jobs, at increasing times.
const historyArb = fc.array(fc.record({k: fc.nat(3), kind: fc.constantFrom('capture', 'capture', 'capture', 'failed', 'waiting_sign_in', 'queued'), gap: fc.nat(240)}), {maxLength: 8});
function build(store, ops, now, spanMin) {
  let t = now - spanMin * 60000, n = 0;
  for (const op of ops) {
    t = Math.min(now, t + op.gap * 60000); const id = `000999-${++n}`, filters = FILT[op.k];
    if (op.kind === 'capture') {
      const b = {id, report: filters.report, filters, generated_at: iso(t), imported_at: iso(t), coverage_start: filters.start_date, coverage_end: filters.end_date, date_basis: 'x', programs: filters.programs, sha256: 'b'.repeat(64), source_file: `${id}.csv`, records: 1, unique_clients: 1, empty: false};
      store.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, filters.report, key(filters), iso(t), JSON.stringify(b));
      store.save({id, filters, state: 'complete', created_at: iso(t), started_at: iso(t), finished_at: iso(t), result: {snapshot_id: id}});
    } else store.save({id, filters, state: op.kind, created_at: iso(t), ...(op.kind === 'queued' ? {} : {started_at: iso(t)})});
  }
}
function oracle(store, k, now) {
  const f = FILT[k], kk = key(f), p = POLICY[f.report];
  const jobs = store.stmt('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid').all(kk);
  if (jobs.some(j => ['queued', 'running', 'waiting_sign_in'].includes(j.state))) return null;
  const b = store.stmt('SELECT id,d FROM batches WHERE k=? AND at>=? ORDER BY rowid DESC LIMIT 1').get(kk, iso(now - p.minutes * 60000));
  if (!b) return null;
  const last = jobs.at(-1);
  if (last && last.id !== b.id && ['failed', 'waiting_sign_in'].includes(last.state)) return null;
  const gen = Date.parse(JSON.parse(b.d).generated_at), age = (now - gen) / 60000;
  if (age < -1 || age > p.minutes || (p.same_day && pday(gen) !== pday(now))) return null;
  return b.id;
}

test('LIVE-07 | with "policy" a live request is served from a saved capture exactly inside the report policy window (exact key, validated, no later failure), as auto would by that policy; with "off" never', () => {
  const day0 = Date.parse('2026-11-10T08:00:00Z'); // 00:00 Pacific; the property moves "now" across the whole day and the next
  let hits = 0, misses = 0;
  mock.timers.enable({apis: ['Date'], now: day0});
  try {
    fc.assert(fc.property(historyArb, fc.nat(2 * 1440), fc.nat(900), fc.nat(3), (ops, nowMin, spanMin, k) => {
      const now = day0 + nowMin * 60000; mock.timers.setTime(now);
      const s = new Store(':memory:'); ensureUsage(s);
      try {
        build(s, ops, now, spanMin);
        const want = oracle(s, k, now);
        assert.equal(liveSnapshot(s, FILT[k], {mode: 'off'}), null, 'off never reuses');
        const live = liveSnapshot(s, FILT[k], {mode: 'policy'});
        assert.equal(live?.job.id ?? null, want);
        if (want) {
          hits++;
          assert.equal(live.reuse.allowed_by, 'report_policy'); assert.equal(live.reuse.snapshot_id, want); assert.equal(live.reuse.reused, true);
          assert.deepEqual(live.reuse.policy, {...POLICY[FILT[k].report], source: 'default'});
          assert.equal(key(live.job.filters), key(FILT[k]), 'never for a different request');
          // auto (any max_age_minutes) reuses the same capture, and says the same things about it.
          for (const m of [1, 60]) {
            const a = fetchRequest(s, {...RAW[k], max_age_minutes: m});
            assert.equal(a.saved?.id, want);
            assert.deepEqual(Object.keys(live.reuse).sort(), Object.keys(a.reuse).sort());
            for (const f of ['snapshot_id', 'captured_at', 'age_minutes', 'reused']) assert.deepEqual(live.reuse[f], a.reuse[f]);
          }
        } else {
          misses++;
          // Whenever auto reuses by the report policy, live does too; so auto's policy reuse is absent here.
          for (const m of [1, 60]) assert.notEqual(fetchRequest(s, {...RAW[k], max_age_minutes: m}).reuse?.allowed_by, 'report_policy');
        }
      } finally { s.close(); }
    }), {numRuns: Math.max(400, Number(process.env.PCNX_PROP_RUNS ?? 0) || 0)});
  } finally { mock.timers.reset(); }
  assert.ok(hits > 20 && misses > 20, `both outcomes exercised (${hits} hits, ${misses} misses)`);
});

// End to end through /api/data/live. Sequences of live requests (two census windows), failures and the passage of time.
// "off" and invalid values must give the same runner calls as each other and as plain live (one export per request);
// "policy" and, since Dec 5 2026, an absent key must call the runner exactly when the model has no reusable capture, with
// identical traces.
const MODES = [{name: 'absent', cfg: {}}, {name: 'off', cfg: {live_reuse: 'off'}}, {name: 'invalid', cfg: {live_reuse: 'Policy'}}, {name: 'policy', cfg: {live_reuse: 'policy'}}];
const stepArb = fc.oneof({weight: 4, arbitrary: fc.record({t: fc.constant('live'), k: fc.nat(1)})}, fc.record({t: fc.constant('age'), m: fc.constantFrom(30, 100, 200, 400)}), fc.record({t: fc.constant('failnext')}));

test('LIVE-08 | HTTP: with live_reuse off or invalid every live request exports (identical runner calls); with "policy" or the key absent (Dec 5 2026) the runner is called exactly when no capture inside the policy window may be reused', async () => {
  const servers = [];
  for (const m of MODES) servers.push(await server());
  let run = 0;
  try {
    await fc.assert(fc.asyncProperty(fc.array(stepArb, {minLength: 1, maxLength: 6}), async steps => {
      run++;
      const traces = {};
      for (const [mi, m] of MODES.entries()) {
        const x = servers[mi], trace = [];
        const raw = [0, 1].map(k => ({report: 'census', start_date: new Date(Date.UTC(2001, 0, 1) + (run * 2 + k) * 86400000).toISOString().slice(0, 10), end_date: '2026-11-20', programs: ['ALL']}));
        const keys = raw.map(r => key(validate({...r, format: 'csv'})));
        const model = [{gen: null, failed: false}, {gen: null, failed: false}];
        const callsBefore = x.ctl.calls.length;
        for (const st of steps) {
          if (st.t === 'failnext') { x.ctl.failNext = true; continue; }
          if (st.t === 'age') {
            for (const kk of keys) for (const r of x.app.store.stmt('SELECT id,d FROM batches WHERE k=?').all(kk)) {
              const b = JSON.parse(r.d), g = iso(Date.parse(b.generated_at) - st.m * 60000);
              x.app.store.stmt('UPDATE batches SET at=?,d=? WHERE id=?').run(g, JSON.stringify({...b, generated_at: g}), r.id);
            }
            for (const md of model) if (md.gen !== null) md.gen -= st.m * 60000;
            continue;
          }
          configureLiveReuse(m.cfg);
          const n = x.ctl.calls.length, md = model[st.k];
          const now = Date.now(), age = md.gen === null ? null : (now - md.gen) / 60000;
          const reusable = (m.name === 'policy' || m.name === 'absent') && md.gen !== null && !md.failed && age <= 360 && pday(md.gen) === pday(now);
          const r = (await x.call('/api/data/live', {...raw[st.k], wait_ms: 20000})).data;
          const exported = x.ctl.calls.length > n;
          trace.push([st.k, exported, r.reused === true, r.state]);
          assert.equal(exported, !reusable, `${m.name}: runner called exactly when nothing may be reused`);
          if (reusable) {
            assert.equal(r.reused, true); assert.equal(r.read_mode, 'saved_snapshot'); assert.equal(r.live_refresh_performed, false);
            assert.equal(r.reuse.allowed_by, 'report_policy'); assert.equal(r.state, 'complete'); assert.equal(r.rows.length, 1);
          } else {
            assert.equal(x.ctl.calls.at(-1), keys[st.k]); assert.notEqual(r.reused, true);
            if (r.state === 'complete') { md.gen = Date.parse(x.app.store.batch(r.id).generated_at); md.failed = false; assert.equal(r.read_mode, 'new_export'); }
            else { assert.equal(r.state, 'failed'); md.failed = true; }
          }
        }
        x.ctl.failNext = false;
        traces[m.name] = trace;
        if (m.name === 'off' || m.name === 'invalid') assert.equal(x.ctl.calls.length - callsBefore, trace.length, `${m.name}: one export per live request`);
      }
      assert.deepEqual(traces.invalid, traces.off); assert.deepEqual(traces.absent, traces.policy);
    }), {numRuns: 10});
  } finally { configureLiveReuse({}); for (const x of servers) await x.app.close(); }
});
