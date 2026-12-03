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

