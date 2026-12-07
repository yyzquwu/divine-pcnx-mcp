// Invariants of holds, restart recovery, priorities, wait and exclusive (queue.mjs, hold-policy.mjs), on the REAL
// Queue, Store (in-memory SQLite) and BrowserWorkers, with synthetic collaborators. Ids INV-QUEUE-12..24.
import test, {after, mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fc, product, subsets} from './prop.mjs';
import {Store} from './store.mjs';
import {Queue, alertHold, requeueable} from './queue.mjs';
import {holdPolicy, HOLD_DEFAULTS, expireWaiting, escalateStarved, settleWorkerHold, startHoldWatch, behindWindowsMs} from './hold-policy.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {reports} from './catalog.mjs';
import {billingReportIds} from './billing-expected.mjs';
import {ReportError} from './report.mjs';
import {settle, tick, tempDir, removeDir, censusFilters, scriptedRunner} from './proof-queue-support.mjs';

const dir = tempDir();
after(() => removeDir(dir));
const iso = ms => new Date(ms).toISOString();
const CATALOG = reports.map(r => r.id);
const BILLING = [...billingReportIds, 'billing-auth-probe'];
const REPORTS = [...CATALOG, 'report-discovery', 'historical-eligibility', 'patient-documents', ...BILLING, 'not-a-report', undefined];
const idle = {status: async () => ({state: 'ready'}), close: async () => {}, run: async () => new Promise(() => {})};
function fresh(store) { store.db.exec('DELETE FROM jobs; DELETE FROM queue_review_hold;'); delete store.reviewHold; }
const job = (over = {}) => ({id: randomUUID(), filters: {report: 'census', start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'}, state: 'queued', priority: 'interactive', created_at: iso(Date.now()), attempts: 0, ...over});

// Restart rule, written independently from the comment at queue.mjs:23-30: replay once only catalog exports and
// report discovery; never billing (which also starts a review hold), never twice.
// Domain: 21 report values (12 catalog, discovery, eligibility, documents, 4 billing, unknown, missing) x requeues {undefined,0,1,2} x {plain, process_started} = 168 running jobs, each restarted
// twice (the replayed job running again at the second restart). Values outside: requeues is only ever written by
// this constructor as (requeues ?? 0) + 1, so it is undefined or a positive integer.
test('INV-QUEUE-12 | PROVED-EXHAUSTIVE | a restart turns every RUNNING job into exactly one of: re-queued once (catalog export or discovery, never billing, never twice) or failed INTERRUPTED; billing also starts the durable review hold', () => {
  const store = new Store(':memory:');
  let n = 0;
  for (const [report, requeues, flags] of product(REPORTS, [undefined, 0, 1, 2], [{}, {process_started: true}])) {
    fresh(store); n++;
    const j = store.save(job({filters: {report, start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL']}, state: 'running', attempts: 1, requeues, ...flags}));
    const q = new Queue(store, idle, dir, async () => {});
    const after1 = store.job(j.id), billing = BILLING.includes(report);
    assert.equal(store.count(['running']), 0);
    if (billing) {
      assert.equal(after1.state, 'failed'); assert.equal(after1.code, 'INTERRUPTED'); assert.equal(after1.process_outcome_unknown, true);
      assert.equal(q.pauseReason, 'report_review'); assert.ok(store.queueHold());
      continue;
    }
    const replay = !(requeues >= 1) && (CATALOG.includes(report) || report === 'report-discovery');
    assert.equal(requeueable(j), replay, `${report} ${requeues}`);
    if (replay) {
      assert.equal(after1.state, 'queued'); assert.equal(after1.requeues, (requeues ?? 0) + 1);
      store.save({...after1, state: 'running'});
      new Queue(store, idle, dir, async () => {}).closing = true;
      const after2 = store.job(j.id);
      assert.equal(after2.state, 'failed'); assert.equal(after2.code, 'INTERRUPTED');
    } else { assert.equal(after1.state, 'failed'); assert.equal(after1.code, 'INTERRUPTED'); }
    q.closing = true;
  }
  assert.equal(n, REPORTS.length * 8);
  store.close();
});

// Domain: the same 21 report values x 5 billing evidence shapes x review row {absent, present} = 210 waiting jobs.
test('INV-QUEUE-13 | PROVED-EXHAUSTIVE | after a restart a sign-in wait stays a sign-in wait under a sign-in hold (or the durable review hold), except a billing attempt that may have clicked Process, which ends INTERRUPTED under a review hold', () => {
  const store = new Store(':memory:');
  const evidence = [{}, {process_started: true}, {process_outcome_unknown: true}, {partial: {completed: ['f1']}}, {partial: {completed: []}}];
  for (const [report, ev, row] of product(REPORTS, evidence, [false, true])) {
    fresh(store);
    if (row) store.queueReview(true, {hold_since: iso(Date.now()), code: 'REPORT_DATE_REVIEW_REQUIRED', job_id: null, report: 'census'});
    delete store.reviewHold;
    const j = store.save(job({filters: {report, start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL']}, state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(Date.now()), ...ev}));
    const q = new Queue(store, idle, dir, async () => {});
    const a = store.job(j.id);
    const processed = !!(ev.process_started || ev.process_outcome_unknown || ev.partial?.completed?.length);
    if (BILLING.includes(report) && processed) {
      assert.equal(a.state, 'failed'); assert.equal(a.code, 'INTERRUPTED'); assert.equal(q.pauseReason, 'report_review'); assert.ok(store.queueHold());
    } else {
      assert.equal(a.state, 'waiting_sign_in'); assert.equal(q.paused, true);
      assert.equal(q.pauseReason, row ? 'report_review' : 'sign_in');
    }
    q.closing = true;
  }
  store.close();
});

// Domain per key: absent, undefined, null, NaN, string, boolean, float, lo-1, lo, mid, hi, hi+1 (12 classes for
// the integers; absent/undefined/null/'x'/0/1/true/false for booleans); all 12*12*8*8 = 9216 combinations.
// Outside values: int() accepts only Number.isInteger in [lo,hi], so any other value falls in one of these classes.
test('INV-QUEUE-14 | PROVED-EXHAUSTIVE | holdPolicy always yields hold_wait_max_hours in 1..72, worker_hold_window_minutes in 5..240 and boolean switches; a valid value is kept, anything else means the default', () => {
  const ints = (lo, hi) => ['ABSENT', undefined, null, NaN, '12', true, 1.5, lo - 1, lo, Math.floor((lo + hi) / 2), hi, hi + 1];
  const bools = ['ABSENT', undefined, null, 'x', 0, 1, true, false];
  let n = 0;
  for (const [h, w, a, i] of product(ints(1, 72), ints(5, 240), bools, bools)) {
    const cfg = {};
    for (const [k, v] of [['hold_wait_max_hours', h], ['worker_hold_window_minutes', w], ['auto_close_harmless_windows', a], ['isolate_worker_holds', i]]) if (v !== 'ABSENT') cfg[k] = v;
    const p = holdPolicy(cfg); n++;
    assert.ok(Number.isInteger(p.hold_wait_max_hours) && p.hold_wait_max_hours >= 1 && p.hold_wait_max_hours <= 72);
    assert.ok(Number.isInteger(p.worker_hold_window_minutes) && p.worker_hold_window_minutes >= 5 && p.worker_hold_window_minutes <= 240);
    assert.equal(p.hold_wait_max_hours, Number.isInteger(h) && h >= 1 && h <= 72 ? h : HOLD_DEFAULTS.hold_wait_max_hours);
    assert.equal(p.worker_hold_window_minutes, Number.isInteger(w) && w >= 5 && w <= 240 ? w : HOLD_DEFAULTS.worker_hold_window_minutes);
    assert.equal(p.auto_close_harmless_windows, typeof a === 'boolean' ? a : true);
    assert.equal(p.isolate_worker_holds, typeof i === 'boolean' ? i : true);
  }
  for (const bad of [undefined, null, 'x', 7, []]) assert.deepEqual(holdPolicy(bad), {...HOLD_DEFAULTS});
  assert.equal(n, 9216);
});

// alertHold copies only event, kind, code, since, report and an integer count. Argument: queue.mjs:38-39 builds the
// payload from those six destructured names only; the file line adds `at`. Exhaustive cross-check: every subset of
// 6 legitimate and 6 patient-like extra fields (4096 calls), each value a unique marker, then the written lines.
test('INV-QUEUE-15 | PROVED-EXHAUSTIVE | a hold alert never carries anything but event, kind, code, since, report and an integer count, and delivery never throws', () => {
  const file = path.join(dir, 'alerts.jsonl');
  const fields = ['event', 'kind', 'code', 'since', 'report', 'count', 'patid', 'name', 'filters', 'job_id', 'message', 'result'];
  const value = k => k === 'count' ? 3 : k === 'filters' ? {patient_id: 'MARK-filters'} : `MARK-${k}`;
  let calls = 0;
  for (const s of subsets(fields)) { alertHold({file}, Object.fromEntries(s.map(k => [k, value(k)]))); calls++; }
  alertHold({file}, {event: 'e', count: 2.5}); alertHold({file}, {event: 'e', count: '4'});
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, calls + 2);
  for (const l of lines) {
    for (const k of Object.keys(l)) assert.ok(['at', 'event', 'kind', 'code', 'since', 'report', 'count'].includes(k), k);
    if ('count' in l) assert.ok(Number.isInteger(l.count));
    for (const bad of ['patid', 'name', 'filters', 'job_id', 'message', 'result']) assert.ok(!JSON.stringify(l).includes(`MARK-${bad}`));
  }
  // Delivery failures are swallowed: a directory as the file, a malformed webhook, both at once.
  const asDir = path.join(dir, 'a-directory'); mkdirSync(asDir, {recursive: true});
  assert.doesNotThrow(() => alertHold({file: asDir, webhook: 'not a url'}, {event: 'e', code: 'C', since: 's'}));
  assert.doesNotThrow(() => alertHold(undefined, {event: 'e'}));
});

// expireWaiting, against the rule in its comment (hold-policy.mjs:32-34): a blocked job (waiting for sign-in, queued
// behind a pause, or deferred) ends HOLD_WAIT_EXPIRED once it has waited the bound; its wait starts at hold_since for a
// sign-in wait, at deferred_since for a deferred job, and at the later of creation and the hold's start otherwise.
// Domain: state {queued, waiting_sign_in} x pause {none, sign_in, review, review row without metadata} x deferred
// {no, yes} x 5 creation offsets x 3 hold offsets x 3 deferral offsets x bound {1, 12, 72} h, the offsets straddling
// the bound by 1 ms: 2*4*2*5*3*3*3 = 2160 cases. Times are integers; the comparison is linear in them, so the +-1 ms
// neighbours of the bound represent every other offset on the same side.
test('INV-QUEUE-16 | PROVED-EXHAUSTIVE | expireWaiting stops exactly the blocked jobs that have waited the bound (never an unblocked job, never one whose wait began less than hold_wait_max_hours ago), counts them and alerts with a count only', () => {
  const store = new Store(':memory:'), now = Date.parse('2026-12-03T18:00:00.000Z');
  let cases = 0, expiredTotal = 0;
  for (const [state, pause, deferred, cOff, hOff, dOff, hours] of product(['queued', 'waiting_sign_in'], ['none', 'sign_in', 'review', 'review-bare'], [false, true],
    [-3, -1.0001, -1, -0.9999, -0.1], [-2, -1, -0.5], [-1.0001, -1, -0.9999], [1, 12, 72])) {
    fresh(store); cases++;
    const B = hours * 3600000, at = f => now + Math.round(f * B);
    const created = at(cOff), holdStart = Math.max(created, at(hOff));
    if (pause === 'review') store.queueReview(true, {hold_since: iso(holdStart), code: 'X', job_id: null, report: null});
    if (pause === 'review-bare') store.queueReview(true);
    delete store.reviewHold;
    // A sign-in pause always has a waiting job behind it (constructor rule); add one when the target is not it.
    const companion = pause === 'sign_in' && state !== 'waiting_sign_in' ? store.save(job({state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(holdStart), created_at: iso(holdStart), filters: censusFilters('companion')})) : null;
    const target = store.save(job({state, created_at: iso(created), ...(state === 'waiting_sign_in' ? {code: 'SIGN_IN_REQUIRED', hold_since: iso(holdStart)} : {}),
      ...(deferred && state === 'queued' ? {deferred_since: iso(Math.max(created, at(dOff)))} : {})}));
    const q = new Queue(store, idle, dir, async () => {}, {policy: holdPolicy({hold_wait_max_hours: hours})});
    const out = expireWaiting(q, {now});
    const isDeferred = deferred && state === 'queued';
    const blocked = state === 'waiting_sign_in' || q.paused || isDeferred;
    const holdKnown = pause === 'review' ? holdStart : pause === 'sign_in' ? holdStart : NaN;
    const since = state === 'waiting_sign_in' ? holdStart : isDeferred ? Math.max(created, at(dOff)) : q.paused && Number.isFinite(holdKnown) ? Math.max(created, holdKnown) : created;
    const should = blocked && now - since >= B;
    assert.equal(out.includes(target.id), should, JSON.stringify({state, pause, deferred, cOff, hOff, dOff, hours}));
    const t = store.job(target.id);
    if (should) { assert.equal(t.state, 'failed'); assert.equal(t.code, 'HOLD_WAIT_EXPIRED'); } else assert.equal(t.state, state);
    if (!blocked) assert.ok(!out.includes(target.id));
    if (companion) assert.equal(out.includes(companion.id), now - holdStart >= B);
    assert.equal(q.holdStats.expired, out.length); expiredTotal += out.length;
    q.closing = true;
  }
  assert.equal(cases, 2160); assert.ok(expiredTotal > 0);
  store.close();
});

// escalateStarved. Domain: retained windows {none, one local out, one held not out} x workerHoldGlobal x closing x
// deferral age {none, L-1, L, L+1 ms} x window {5, 30, 240} min x prior pause {none, sign_in} = 288 cases.
test('INV-QUEUE-17 | PROVED-EXHAUSTIVE | exclusive work deferred behind a local worker hold escalates to the durable global review hold exactly when it has waited longer than worker_hold_window_minutes, and never auto-releases', () => {
  const store = new Store(':memory:'), now = Date.parse('2026-12-03T18:00:00.000Z');
  for (const [windows, global, closing, age, minutes, prior] of product(['none', 'out', 'held'], [false, true], [false, true], [null, -1, 0, 1], [5, 30, 240], ['none', 'sign_in'])) {
    fresh(store);
    const L = minutes * 60000;
    const w = new BrowserWorkers({}, 4, {autoClose: false});
    if (windows !== 'none') { w.keep('w1', {}, 'preserved'); if (windows === 'out') w.markOut('w1', {job_id: 'w1', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(now)}); }
    if (prior === 'sign_in') store.save(job({state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(now), filters: censusFilters('w')}));
    const j = store.save(job({filters: {report: 'historical-eligibility', start_date: 'x', end_date: 'y', programs: ['ALL']}, ...(age === null ? {} : {deferred_since: iso(now - L - age)})}));
    const q = new Queue(store, idle, dir, async () => {}, {workers: w, policy: holdPolicy({worker_hold_window_minutes: minutes})});
    q.workerHoldGlobal = global; if (closing) q.closing = true;
    const before = {paused: q.paused, reason: q.pauseReason};
    const did = escalateStarved(q, {now});
    const should = windows === 'out' && !global && !closing && age !== null && age > 0;
    assert.equal(did, should, JSON.stringify({windows, global, closing, age, minutes, prior}));
    if (should) {
      assert.equal(q.pauseReason, 'report_review'); assert.equal(q.paused, true); assert.ok(store.queueHold());
      assert.equal(q.workerHoldGlobal, true); assert.equal(q.holdAutoRelease, false);
      assert.equal(store.job(j.id).worker_hold.scope, 'global');
    } else assert.deepEqual({paused: q.paused, reason: q.pauseReason}, before);
    q.closing = true;
  }
  store.close();
});

// Dec 1 2026: a second worker window set aside inside the 30-minute window turned the worker hold into a global hold
// that had no release path once its pages were gone. Real Queue, settleWorkerHold, BrowserWorkers and startHoldWatch;
// only the windows are synthetic. Domain: which windows still have open pages {none, first, second, both} x prior
// queue hold {none, main-surface auto-release hold, manual review hold} = 12 cases.
test('INV-QUEUE-18 | PROVED-EXHAUSTIVE | Dec 1 regression: a global hold made by a second set-aside worker always has a release path; the watch releases it by itself once every retained window is gone, never while one is still open, and the manual Connect path (reviewResolved then resume) releases it otherwise', async () => {
  const win = open => { const r = {open, ctx: {pages: () => r.open ? [page] : []}, page: null, workerTeardownHome: async () => false, close: async () => { r.ctx = null; r.page = null; }};
    const page = {isClosed: () => !r.open, url: () => 'about:blank'}; r.page = page; return r; };
  for (const [openSet, prior] of product(['none', 'first', 'second', 'both'], ['none', 'auto', 'manual'])) {
    const store = new Store(':memory:');
    const w = new BrowserWorkers({}, 4, {autoClose: false});
    const q = new Queue(store, idle, dir, async () => {}, {workers: w});
    if (prior !== 'none') q.startHold('report_review', {code: 'UNEXPECTED_OPEN_FORM', job: job(), autoRelease: prior === 'auto'});
    const r1 = win(['first', 'both'].includes(openSet)), r2 = win(['second', 'both'].includes(openSet));
    const j1 = store.save(job({state: 'failed', code: 'WORKER_REVIEW_REQUIRED', filters: censusFilters('j1')}));
    const j2 = store.save(job({state: 'failed', code: 'WORKER_REVIEW_REQUIRED', filters: censusFilters('j2')}));
    const err = new ReportError('WORKER_REVIEW_REQUIRED', 'synthetic', 409);
    await settleWorkerHold(q, j1, w.keep(j1.id, r1, 'preserved'), err);
    if (prior === 'none') assert.equal(q.paused, false, 'the first set-aside worker is local');
    await settleWorkerHold(q, j2, w.keep(j2.id, r2, 'preserved'), err);
    assert.equal(q.workerHoldGlobal, true); assert.equal(q.pauseReason, 'report_review');
    const runner = {page: null, reportReviewResolved: async () => true, status: async () => ({state: 'ready'})};
    const watch = startHoldWatch({queue: q, runner, workers: w, resume: async () => q.resume({reviewed: true}), pollMs: 3600000});
    for (let i = 0; i < 4; i++) { await watch.tick(); await settle(5); }
    watch.stop();
    // Learned: any hold already in place (even a self-releasing one) makes the combined hold manual (queue.mjs:96, hold-policy.mjs:81).
    const autoExpected = openSet === 'none' && prior === 'none';
    assert.equal(q.paused, !autoExpected, JSON.stringify({openSet, prior}));
    if (q.paused) {
      // The manual path: a person closes or returns every window, then Connect proves it and resumes.
      r1.open = false; r2.open = false;
      assert.equal(await w.reviewResolved(), true);
      q.resume({reviewed: true});
    }
    assert.equal(q.paused, false); assert.equal(store.queueHold(), null); assert.equal(q.workerHoldGlobal, false); assert.equal(w.held.size, 0);
    q.closing = true; store.close();
  }
});

// Priority order. Domain: every queue of n <= 3 pre-existing queued jobs, each with priority {interactive,
// operational, backfill, missing} and age {1 min, 6 min}: 8 + 64 + 512 = 584 queues, run serially by the real pump.
test('INV-QUEUE-19 | PROVED-EXHAUSTIVE | starvation is bounded: a job older than five minutes runs before every younger job and aged jobs run first-in first-out; among younger jobs a more urgent priority never runs after a less urgent one, ties first-in first-out', async () => {
  const store = new Store(':memory:'), rank = {interactive: 0, operational: 1, backfill: 2, missing: 0};
  const kinds = [...product(['interactive', 'operational', 'backfill', 'missing'], [1, 6])];
  let queues = 0;
  for (const n of [1, 2, 3]) for (const combo of product(...Array(n).fill(kinds))) {
    fresh(store); queues++;
    const order = [];
    const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async f => { order.push(f.start_date); return {name: 'x.xlsx'}; }};
    combo.forEach(([p, mins], i) => store.save(job({filters: censusFilters(String(i)), created_at: iso(Date.now() - mins * 60000), ...(p === 'missing' ? {priority: undefined} : {priority: p})})));
    const q = new Queue(store, runner, dir, async () => {});
    q.pump(); await settle(6 * n + 6);
    assert.equal(order.length, n);
    const pos = Object.fromEntries(order.map((t, k) => [t, k]));
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      const [pa, ma] = combo[a], [pb, mb] = combo[b];
      if (ma === 6 && mb === 1) assert.ok(pos[a] < pos[b]);
      else if (ma === 1 && mb === 6) assert.ok(pos[b] < pos[a]);
      else if (ma === 6) assert.ok(pos[a] < pos[b]);
      else assert.equal(pos[a] < pos[b], rank[pa] <= rank[pb], JSON.stringify(combo));
    }
    q.closing = true;
  }
  assert.equal(queues, 584);
  store.close();
});

// Domain: existing job state {queued, running, waiting_sign_in} x existing priority (3) x new priority (3) = 27.
test('INV-QUEUE-20 | PROVED-EXHAUSTIVE | joining an identical pending request returns that same job, raises a queued job\'s priority when the new request is more urgent, and never lowers it or touches a job that has started', () => {
  const store = new Store(':memory:'), P = ['interactive', 'operational', 'backfill'];
  for (const [state, had, asked] of product(['queued', 'running', 'waiting_sign_in'], P, P)) {
    fresh(store);
    const f = censusFilters('c');
    const q = new Queue(store, idle, dir, async () => {}); q.paused = true; q.pauseReason = 'sign_in'; // before the job: a RUNNING job at construction would be restart-recovered
    const j = store.save(job({filters: f, state, priority: had}));
    const r = q.submit({...f, programs: [...f.programs]}, 0, {priority: asked, requested_by: 'someone'});
    assert.equal(r.id, j.id); assert.equal(r.reused, true); assert.equal(store.jobs().length, 1);
    const want = state === 'queued' && P.indexOf(asked) < P.indexOf(had) ? asked : had;
    assert.equal(store.job(j.id).priority, want);
    q.closing = true;
  }
  store.close();
});

test('INV-QUEUE-21 | TESTED | the caller label never splits or merges jobs: identical filters from any two labels share one job, different filters from the same label never do', () => {
  const store = new Store(':memory:');
  const label = fc.oneof(fc.string(), fc.string({unit: 'grapheme'}), fc.constantFrom('', '   ', 'UNKNOWN', 'unknown', 'a'.repeat(300), '../x', '__proto__'), fc.constant(undefined));
  fc.assert(fc.property(label, label, fc.boolean(), (a, b, same) => {
    fresh(store);
    const q = new Queue(store, idle, dir, async () => {}); q.paused = true; q.pauseReason = 'sign_in';
    const j1 = q.submit(censusFilters('a'), 0, {requested_by: a});
    const j2 = q.submit(censusFilters(same ? 'a' : 'b'), 0, {requested_by: b});
    q.closing = true;
    return same ? j1.id === j2.id && store.jobs().length === 1 : j1.id !== j2.id && store.jobs().length === 2;
  }));
  store.close();
});

// wait(). Argument (queue.mjs:281-303): finish() runs at most once (done flag), always clears the timer, removes the
// abort listener and this waiter, and deletes the id's set when it is empty; check() finishes on a non-queued/running
// state, a timeout (expired) or any error (STOPPING, NOT_FOUND); abort() finishes with REQUEST_ABORTED. Cross-check:
// random interleavings of waits (timeouts, early and late aborts) and job transitions on the real Queue and Store.
test('INV-QUEUE-22 | PROVED-BY-ARGUMENT | a wait always settles once: on a state other than queued/running, at its timeout, on abort (REQUEST_ABORTED), on stop or a missing job; and it never leaks a waiter', async () => {
  const store = new Store(':memory:');
  await fc.assert(fc.asyncProperty(
    fc.constantFrom('queued', 'running', 'waiting_sign_in', 'complete', 'failed'),
    fc.array(fc.record({timeout: fc.constantFrom(0, 1, 4), abort: fc.constantFrom('none', 'pre', 'later'), delay: fc.nat(3)}), {minLength: 1, maxLength: 6}),
    fc.array(fc.constantFrom('queued', 'running', 'waiting_sign_in', 'complete', 'failed'), {maxLength: 4}),
    fc.constantFrom('end-terminal', 'end-stop', 'end-missing'),
    async (s0, waits, path_, ending) => {
      fresh(store);
      const q = new Queue(store, idle, dir, async () => {});
      const j = store.save(job({state: s0}));
      const ids = waits.map(() => j.id);
      if (ending === 'end-missing') ids[0] = randomUUID();
      const outcomes = waits.map((w, i) => {
        const ac = new AbortController(); if (w.abort === 'pre') ac.abort();
        const p = q.wait(ids[i], {timeoutMs: w.timeout, signal: ac.signal}).then(v => ({ok: v}), e => ({err: e.code}));
        if (w.abort === 'later') setTimeout(() => ac.abort(), w.delay);
        return p;
      });
      for (const s of path_) { await tick(); store.save({...store.job(j.id), state: s}); q.notify(j.id); }
      await tick();
      if (ending === 'end-stop') q.closing = true; else { store.save({...store.job(j.id), state: 'complete'}); q.notify(j.id); }
      const res = await Promise.race([Promise.all(outcomes), new Promise(r => setTimeout(() => r('hung'), 2000))]);
      assert.notEqual(res, 'hung');
      res.forEach((r, i) => {
        if (waits[i].abort === 'pre') assert.equal(r.err, 'REQUEST_ABORTED');
        if (ids[i] !== j.id && waits[i].abort !== 'pre') assert.equal(r.err, 'NOT_FOUND');
        if (r.ok && waits[i].timeout === 0) assert.ok(!['queued', 'running'].includes(r.ok.state));
        if (r.err) assert.ok(['REQUEST_ABORTED', 'STOPPING', 'NOT_FOUND'].includes(r.err), r.err);
      });
      assert.equal(q.waiters.size, 0);
      q.closing = true;
    }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 300)});
  store.close();
});

// exclusive(). Argument (queue.mjs:83-88): `busy` is read and set in the same synchronous step, so no second call can
// pass the check before the first sets it; busy is the OR of the exclusive flag and any active job (queue.mjs:76),
// so exclusive never starts beside a job, and pump returns at once while the flag is set (queue.mjs:122); finally
// always clears the flag, even when fn throws. Cross-check: random overlapping calls with random durations and failures.
test('INV-QUEUE-23 | PROVED-BY-ARGUMENT | exclusive runs at most one function at a time, never beside an active job, returns null exactly when the slot is taken, and always frees the slot (even when the function throws)', async () => {
  const store = new Store(':memory:');
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({start: fc.nat(4), dur: fc.nat(4), fail: fc.boolean(), withJob: fc.boolean()}), {minLength: 1, maxLength: 8}),
    async calls => {
      fresh(store);
      const q = new Queue(store, idle, dir, async () => {});
      let inside = 0, maxInside = 0;
      const turns = async k => { for (let i = 0; i < k; i++) await tick(); };
      const results = await Promise.all(calls.map(async c => {
        await turns(c.start);
        if (c.withJob) q.active.set('synthetic', {parallel: false});
        const takenBefore = q.busy;
        const p = q.exclusive(async () => { inside++; maxInside = Math.max(maxInside, inside); assert.equal(q.active.size, 0); await turns(c.dur); inside--; if (c.fail) throw new Error('synthetic'); return 1; });
        if (c.withJob) q.active.delete('synthetic');
        const v = await p.then(x => x, () => 'threw');
        return {takenBefore, v};
      }));
      for (const r of results) if (r.takenBefore) assert.equal(r.v, null);
      assert.ok(maxInside <= 1); assert.equal(q.busy, false);
      q.closing = true;
    }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 300)});
  store.close();
});

// The serial pump never runs two exclusive (non-parallel) jobs together and never starts work while paused or
// stopping. Bounded exploration lives in proof-queue.test.mjs; this checks the counting directly under bursts.
test('INV-QUEUE-24 | TESTED | without browser workers at most one job is ever active, and a paused or stopping queue starts nothing', async () => {
  const store = new Store(':memory:');
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('a', 'b', 'c', 'd', 'e'), {minLength: 1, maxLength: 8}), fc.constantFrom('run', 'paused', 'closing'), async (tags, mode) => {
    fresh(store);
    let active = 0, maxActive = 0, started = 0;
    const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async () => { started++; active++; maxActive = Math.max(maxActive, active); await tick(); await tick(); active--; return {name: 'x.xlsx'}; }};
    const q = new Queue(store, runner, dir, async () => {});
    if (mode === 'paused') { q.paused = true; q.pauseReason = 'sign_in'; }
    for (const t of tags) q.submit(censusFilters(t));
    if (mode === 'closing') q.closing = true;
    await settle(10 * tags.length + 10);
    assert.ok(maxActive <= 1);
    if (mode !== 'run') assert.equal(started, 0);
    else assert.equal(store.count(['queued', 'running']), 0);
    q.closing = true;
  }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 200)});
  store.close();
});

// DEFECT-QUEUE-01 (fixed Dec 3 2026). escalateStarved's rule (hold-policy.mjs): exclusive work deferred behind
// out-of-pool windows for longer than worker_hold_window_minutes escalates to the global review hold. The deferral
// stamp is set once (queue.mjs pump, only when absent) and cleared only when the job starts. Before the fix the
// stamp was also the escalation clock: if the first window returned to the pool while a long read was still active,
// the exclusive job waited behind that read with its old stamp, and when a later read's window was set aside, the
// old stamp made the job look starved at once. Now the stamp is kept exactly as before (saved records, the
// hold_wait_max_hours bound), and the escalation clock leaves out every stretch in which the queue saw no retained
// window (noteOuts, memory only).
// Recorded scenario: window 1 out for 2 minutes, then a 40-minute read, then window 2 set aside; mocked clock.

// Today's escalation decision (hold-policy.mjs at 92c33ea), frozen as the oracle. Byte-for-byte the old body.
function escalateStarvedToday(queue, {now = Date.now()} = {}) {
  const w = queue.workers, policy = queue.policy ?? holdPolicy();
  if (!w?.outsLocal?.() || queue.workerHoldGlobal || queue.closing) return false;
  const limit = policy.worker_hold_window_minutes * 60000;
  const j = queue.store.jobs(['queued']).find(x => x.deferred_since && now - Date.parse(x.deferred_since) > limit);
  if (!j) return false;
  queue.workerHoldGlobal = true;
  j.worker_hold = {scope: 'global', reason: 'exclusive_starved', since: new Date(now).toISOString()};
  j.message = 'Waiting: exclusive PCNX work waited longer than the worker hold window behind a retained worker window, so the queue is held for review. Return every retained worker window to Home, then use Connect PCNX.';
  queue.store.save(j);
  queue.startHold('report_review', {code: 'WORKER_REVIEW_REQUIRED', job: j});
  return true;
}
// Read-only: would today's rule escalate in this state, and which job would it name?
function todayPick(queue, now) {
  const w = queue.workers, limit = (queue.policy ?? holdPolicy()).worker_hold_window_minutes * 60000;
  if (!w?.outsLocal?.() || queue.workerHoldGlobal || queue.closing) return null;
  return queue.store.jobs(['queued']).find(x => x.deferred_since && now - Date.parse(x.deferred_since) > limit) ?? null;
}
const withClock = async (start, fn) => { mock.timers.enable({apis: ['Date'], now: start}); try { return await fn(); } finally { mock.timers.reset(); } };
const at = ms => mock.timers.setTime(ms);
const MIN = 60000;

async function staleDeferral(fn) {
  const T0 = Date.parse('2026-12-03T17:00:00.000Z');
  return withClock(T0, async () => {
    const store = new Store(':memory:');
    const w = new BrowserWorkers({}, 4, {autoClose: false});
    w.keep('w1', {}, 'preserved'); w.markOut('w1', {job_id: 'w1', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(T0)});
    const q = new Queue(store, idle, dir, async () => {}, {workers: w});
    const J = q.submit({report: 'historical-eligibility', start_date: '2026-11-01', end_date: '2026-11-02', programs: ['ALL']});
    await settle(5);
    assert.equal(store.job(J.id).deferred_since, iso(T0), 'deferred behind window 1');
    at(T0 + 2 * MIN); w.forget('w1');                                              // window 1 back in the pool after 2 minutes
    q.active.set('long-read', {parallel: true}); q.pump(); await settle(5);        // ...but a read is running: J waits behind it
    assert.equal(store.job(J.id).state, 'queued');
    for (let m = 3; m < 42; m++) { at(T0 + m * MIN); assert.equal(escalateStarved(q, {now: Date.now()}), false); } // watch ticks meanwhile
    at(T0 + 42 * MIN); q.active.delete('long-read');                              // 40 minutes later the read ends, its window is set aside
    w.keep('w2', {}, 'preserved'); w.markOut('w2', {job_id: 'w2', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(T0 + 42 * MIN)});
    q.pump(); await settle(5);
    try { return await fn({q, store, w, J, T0}); } finally { q.closing = true; store.close(); }
  });
}
test('INV-QUEUE-39 | TESTED | fixed Dec 3 2026 | exclusive work escalates to the global review hold only after it has waited longer than worker_hold_window_minutes behind retained worker windows', async () => {
  await staleDeferral(async ({q, store, J, T0}) => {
    at(T0 + 43 * MIN);
    assert.equal(escalateStarved(q, {now: Date.now()}), false, 'behind windows 3 minutes in all (2 + 1)');
    assert.equal(q.paused, false); assert.equal(store.queueHold(), null);
    at(T0 + 70 * MIN);                                                             // 2 + 28 = 30 minutes: not longer than the window
    assert.equal(escalateStarved(q, {now: Date.now()}), false);
    at(T0 + 70 * MIN + 1);                                                         // 30 minutes and 1 ms behind windows
    assert.equal(escalateStarved(q, {now: Date.now()}), true);
    assert.equal(q.pauseReason, 'report_review'); assert.equal(q.workerHoldGlobal, true); assert.equal(q.holdAutoRelease, false);
    assert.equal(store.queueHold().code, 'WORKER_REVIEW_REQUIRED');
    assert.equal(store.job(J.id).worker_hold.reason, 'exclusive_starved'); assert.equal(store.job(J.id).deferred_since, iso(T0));
  });
});
test('DEFECT-QUEUE-01 pin | fixed Dec 3 2026: a deferral stamp from an earlier, already resolved window no longer escalates the moment a later window is set aside; the stamp itself is saved unchanged, as before', async () => {
  await staleDeferral(async ({q, store, J, T0}) => {
    at(T0 + 43 * MIN);
    assert.ok(todayPick(q, Date.now()), 'the frozen pre-fix rule would escalate here');
    assert.equal(escalateStarved(q, {now: Date.now()}), false);
    assert.equal(q.paused, false); assert.equal(q.pauseReason, null); assert.equal(q.workerHoldGlobal, false);
    assert.equal(store.job(J.id).deferred_since, iso(T0), 'the stamp is never refreshed (saved record as before)');
    assert.equal(store.job(J.id).worker_hold, undefined);
  });
});

// The other side: a job that stays behind retained windows without a break escalates at exactly today's tick.
// Domain: window {5, 30, 240} min x tick offsets around the limit {-15 s, -1 ms, 0, +1 ms, +15 s} x whether a
// restart happened while the window stayed out (the stamp is then read from the saved record) = 30 cases.
test('INV-QUEUE-39 liveness | PROVED-EXHAUSTIVE | exclusive work behind retained windows without a break escalates at the same tick as before the fix', async () => {
  let cases = 0;
  for (const [minutes, off, restart] of product([5, 30, 240], [-15000, -1, 0, 1, 15000], [false, true])) {
    const T0 = Date.parse('2026-12-03T17:00:00.000Z'), L = minutes * MIN;
    await withClock(T0, async () => {
      const store = new Store(':memory:'), policy = holdPolicy({worker_hold_window_minutes: minutes});
      let w = new BrowserWorkers({}, 4, {autoClose: false});
      w.keep('w1', {}, 'preserved'); w.markOut('w1', {job_id: 'w1', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(T0)});
      let q = new Queue(store, idle, dir, async () => {}, {workers: w, policy});
      const J = q.submit({report: 'historical-eligibility', start_date: '2026-11-01', end_date: '2026-11-02', programs: ['ALL']});
      await settle(5);
      for (let t = T0 + 15000; t < T0 + L + off; t += 15000) { at(t); assert.equal(escalateStarved(q, {now: t}), false); }
      if (restart) {                     // a restart whose first observation already sees a retained window again
        q.closing = true; delete store.reviewHold; store.stmts.clear();
        w = new BrowserWorkers({}, 4, {autoClose: false});
        w.keep('w9', {}, 'preserved'); w.markOut('w9', {job_id: 'w9', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(Date.now())});
        q = new Queue(store, idle, dir, async () => {}, {workers: w, policy}); q.pump(); await settle(5);
        assert.equal(store.job(J.id).deferred_since, iso(T0), 'the saved stamp is read back unchanged');
      }
      at(T0 + L + off);
      const today = !!todayPick(q, Date.now());
      assert.equal(escalateStarved(q, {now: Date.now()}), today, JSON.stringify({minutes, off, restart}));
      assert.equal(today, off > 0);
      q.closing = true; store.close(); cases++;
    });
  }
  assert.equal(cases, 30);
});

// The pure clock over a break list (hold-policy.mjs behindWindowsMs), against a direct integration of a step
// function. Domain: up to 6 breaks anywhere in a 3-hour span, overlapping or not, any stamp and any now; 2000 runs.
test('INV-QUEUE-39 clock | TESTED | behindWindowsMs equals the time from the stamp to now outside every break, never exceeds the stamp age, and equals it with no break', () => {
  fc.assert(fc.property(
    fc.array(fc.record({start: fc.integer({min: 0, max: 180}), len: fc.integer({min: 0, max: 60})}), {maxLength: 6}),
    fc.integer({min: 0, max: 180}), fc.integer({min: 0, max: 240}),
    (raw, s, n) => {
      const breaks = raw.map(b => ({start: b.start * MIN, end: (b.start + b.len) * MIN})), base = Date.parse('2026-12-03T00:00:00.000Z');
      const shifted = breaks.map(b => ({start: base + b.start, end: base + b.end}));
      const got = behindWindowsMs(iso(base + s * MIN), shifted, base + n * MIN);
      let expect = 0; for (let m = s; m < n; m++) if (!breaks.some(b => b.start <= m * MIN && (m + 1) * MIN <= b.end)) expect += MIN;
      assert.equal(got, n >= s ? expect : (n - s) * MIN);
      assert.ok(got <= (n - s) * MIN);
      assert.equal(behindWindowsMs(iso(base + s * MIN), [], base + n * MIN), (n - s) * MIN);
    }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 2000)});
});

// Guard. The real Queue and Store with BrowserWorkers whose only fakes are the browser (acquire returns a synthetic
// runner, release keeps or frees it, as the real release does without pages). Two worlds run the same generated
// event sequence on a mocked clock: world A uses the fixed escalateStarved, world B the frozen copy of today's.
// Events: an exclusive request (historical eligibility) or a parallel read (census) arrives; a running read ends,
// normally or with its window set aside (then settled by the real settleWorkerHold: local out, or today's global hold
// for a second window); the exclusive job ends; a person returns one set-aside window (then the queue pumps, as after
// resolveOuts); a person returns every window and uses Connect PCNX; the service restarts (windows are gone, saved
// jobs reload); time passes (15 s to 45 min). After every event both worlds run a watch tick (expireWaiting then
// escalation). Checked after every event: until world B escalates where A does not, the two worlds are identical
// (every saved job, statuses, messages, pause state, the saved hold, hold statistics, windows held and out, alert lines);
// A never escalates at a tick where B does not; and A escalates exactly when the pre-fix rule names a job and some named
// candidate has been behind retained windows longer than the window, by an independent integration of the outs timeline
// (a restart forgets the timeline before it, so earlier time counts from the stamp as today).
class FakeBrowserWorkers extends BrowserWorkers {
  constructor(world, limit) { super({}, limit, {autoClose: false}); this.world = world; }
  async acquire(id) {
    if (this.active.has(id) || this.active.size >= this.capacity()) throw new ReportError('BUSY', 'All browser workers are occupied.', 409);
    const r = {id, status: async () => ({state: 'ready'}), close: async () => {}, run: f => this.world.gate(id, 'read')};
    this.active.set(id, {runner: r}); return r;
  }
  async release(id, {preserve = false, interrupted = false} = {}) {
    const slot = this.active.get(id); if (!slot) return;
    try { if (!interrupted && preserve) { this.keep(id, slot.runner, 'preserved'); return false; } return true; } finally { this.active.delete(id); }
  }
}
class World {
  constructor(name, escalate, store) {
    this.name = name; this.escalate = escalate; this.store = store; this.ids = []; this.gates = new Map(); this.epoch = 0;
    this.alertFile = path.join(dir, `alerts-${name}-${randomUUID()}.jsonl`);
    this.timeline = []; this.open();
  }
  open() {
    this.epoch++; this.gates = new Map(); this.timeline = [];
    this.workers = new FakeBrowserWorkers(this, 3);
    const main = {status: async () => ({state: 'ready'}), close: async () => {}, canConnect: async () => true};
    this.q = new Queue(this.store, main, dir, (f, id) => this.gate(id, 'excl'), {workers: this.workers, alerts: {file: this.alertFile}});
    const q = this.q; setImmediate(() => q.pump());
  }
  gate(id, kind) { return new Promise((resolve, reject) => this.gates.set(id, {kind, resolve, reject})); }
  restart() { this.q.closing = true; delete this.store.reviewHold; this.store.stmts.clear(); this.open(); }
  note(now) { this.timeline.push({t: now, out: !!this.workers.outsLocal()}); }
  // Independent model of the escalation clock: integrate the outs step function from the stamp; before this
  // process's first observation the time counts as behind windows (the break record is memory only).
  behind(since, now) {
    const s = Date.parse(since), tl = this.timeline;
    if (!tl.length || now <= s) return now - s;
    let total = Math.max(0, Math.min(now, tl[0].t) - s);
    for (let i = 0; i < tl.length; i++) {
      const a = Math.max(tl[i].t, s), b = Math.min(i + 1 < tl.length ? tl[i + 1].t : now, now);
      if (tl[i].out && b > a) total += b - a;
    }
    return total;
  }
  snapshot() {
    const map = new Map(this.ids.map((id, i) => [id, `#${i}`]));
    const swap = v => typeof v === 'string' ? v.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, m => map.get(m) ?? '#?')
      : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.endsWith('_ms')).map(([k, x]) => [swap(k), swap(x)])) : v;
    let alerts = ''; try { alerts = readFileSync(this.alertFile, 'utf8'); } catch {}
    const q = this.q, w = this.workers;
    return swap({jobs: this.store.jobs(), hold: this.store.queueHold(), paused: q.paused, reason: q.pauseReason, global: q.workerHoldGlobal,
      autoRelease: q.holdAutoRelease, stats: q.holdStats, held: [...w.held.keys()], outs: [...w.outs], active: [...q.active.keys()], alerts});
  }
}
const pad = n => String(n).padStart(2, '0');
async function apply(world, e, n) {
  const q = world.q, w = world.workers;
  const running = kind => [...world.gates].filter(([, g]) => g.kind === kind);
  if (e.t === 'wait') {/* the caller moved the shared clock */}
  else if (e.t === 'excl' || e.t === 'read') {
    const f = e.t === 'excl' ? {report: 'historical-eligibility', start_date: `2026-${pad(1 + Math.floor(n / 28))}-${pad(1 + n % 28)}`, end_date: '2026-12-31', programs: ['ALL']}
      : censusFilters(`r${n}`);
    try { const j = q.submit(f, 0, {priority: e.priority}); if (!world.ids.includes(j.id)) world.ids.push(j.id); } catch (err) { world.lastError = err.code; }
  } else if (e.t === 'endRead' || e.t === 'endExcl') {
    const list = running(e.t === 'endRead' ? 'read' : 'excl');
    if (list.length) {
      const [id, g] = list[e.k % list.length]; world.gates.delete(id);
      if (e.aside) g.reject(Object.assign(new ReportError('WORKER_REVIEW_REQUIRED', 'synthetic window review', 409), {worker_review_required: true}));
      else g.resolve(e.t === 'endRead' ? {name: 'synthetic.xlsx'} : {verified: true});
    }
  } else if (e.t === 'readAside') {          // a read arrives and its window is set aside as soon as it runs
    try { const j = q.submit(censusFilters(`r${n}`)); if (!world.ids.includes(j.id)) world.ids.push(j.id); await settle(10);
      const g = world.gates.get(j.id); if (g) { world.gates.delete(j.id); g.reject(Object.assign(new ReportError('WORKER_REVIEW_REQUIRED', 'synthetic window review', 409), {worker_review_required: true})); } }
    catch (err) { world.lastError = err.code; }
  } else if (e.t === 'return') {
    const outs = [...w.outs.keys()];
    if (outs.length) { w.forget(outs[e.k % outs.length]); setImmediate(() => q.pump()); }
  } else if (e.t === 'connect') {
    for (const k of [...w.held.keys()]) w.forget(k);
    if (q.paused) try { q.resume({reviewed: true}); } catch (err) { world.lastError = err.code; }
    setImmediate(() => q.pump());
  } else if (e.t === 'restart') world.restart();
  await settle(30);
  world.note(Date.now());
}
const eventArb = fc.oneof(
  {weight: 4, arbitrary: fc.record({t: fc.constant('wait'), ms: fc.oneof(fc.integer({min: 15000, max: 45 * MIN}), fc.constantFrom(15000, MIN, 2 * MIN, 29 * MIN, 30 * MIN, 31 * MIN))})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('excl'), priority: fc.constantFrom('interactive', 'operational', 'backfill')})},
  {weight: 3, arbitrary: fc.record({t: fc.constant('read'), priority: fc.constantFrom('interactive', 'operational', 'backfill')})},
  {weight: 4, arbitrary: fc.record({t: fc.constant('endRead'), k: fc.nat(5), aside: fc.boolean()})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('endExcl'), k: fc.constant(0), aside: fc.constant(false)})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('return'), k: fc.nat(5)})},
  {weight: 2, arbitrary: fc.constant({t: 'readAside'})},
  {weight: 1, arbitrary: fc.constant({t: 'connect'})},
  {weight: 1, arbitrary: fc.constant({t: 'restart'})});
// spec false: only the guard (passes on the unfixed queue too). spec true: also the exact rule for world A.
async function sequences(spec) {
  const tally = {runs: 0, events: 0, ticks: 0, todayEscalations: 0, bothSameTick: 0, removed: 0, laterEscalations: 0, deferred: 0, breaksOverStamp: 0};
  // Half the sequences open with the recorded situation: a read running, another read's window set aside, an
  // exclusive request deferred behind it, and that window returned while the first read is still running.
  const opening = [{t: 'read', priority: 'interactive'}, {t: 'readAside'}, {t: 'excl', priority: 'interactive'}, {t: 'return', k: 0}];
  const sequenceArb = fc.tuple(fc.boolean(), fc.array(eventArb, {minLength: 4, maxLength: 40})).map(([o, tail]) => o ? [...opening, ...tail] : tail);
  await fc.assert(fc.asyncProperty(sequenceArb, async events => {
    const T0 = Date.parse('2026-12-03T17:00:00.000Z');
    await withClock(T0, async () => {
      const A = new World('A', escalateStarved, new Store(':memory:')), B = new World('B', escalateStarvedToday, new Store(':memory:'));
      await settle(5); A.note(Date.now()); B.note(Date.now());
      let lockstep = true; tally.runs++;
      try {
        for (let n = 0; n < events.length; n++) {
          const e = events[n]; tally.events++;
          if (e.t === 'wait') at(Date.now() + e.ms);                                 // one clock for both worlds
          await apply(A, e, n); if (lockstep) await apply(B, e, n);
          // One watch tick in each world (hold-policy.mjs startHoldWatch: expireWaiting, then escalation).
          const now = Date.now(); tally.ticks++;
          expireWaiting(A.q, {now}); if (lockstep) expireWaiting(B.q, {now});
          const limit = A.q.policy.worker_hold_window_minutes * MIN;
          const pickA = todayPick(A.q, now);
          const expectA = !!pickA && A.store.jobs(['queued']).some(x => x.deferred_since && now - Date.parse(x.deferred_since) > limit && A.behind(x.deferred_since, now) > limit);
          if (A.store.jobs(['queued']).some(x => x.deferred_since)) tally.deferred++;
          if (pickA && !expectA) tally.breaksOverStamp++;
          const didA = A.escalate(A.q, {now});
          if (spec) assert.equal(didA, expectA, `A at event ${n}`);
          if (didA) assert.equal(A.store.job(pickA.id).worker_hold?.reason, 'exclusive_starved', 'A names the job today names');
          if (lockstep) {
            const didB = B.escalate(B.q, {now});
            if (didB) tally.todayEscalations++;
            if (didA) assert.equal(didB, true, 'A escalated at a tick where today does not');
            if (didA && didB) tally.bothSameTick++;
            if (didB && !didA) { tally.removed++; lockstep = false; }
            else { await settle(5); assert.deepEqual(A.snapshot(), B.snapshot(), `worlds differ after event ${n} ${JSON.stringify(e)}`); }
          } else if (didA) tally.laterEscalations++;
          await settle(5); A.note(Date.now()); if (lockstep) B.note(Date.now());
        }
      } finally { A.q.closing = true; B.q.closing = true; A.store.close(); B.store.close(); }
    });
  }), {numRuns: Number(process.env.PCNX_PROP_RUNS ?? 300)});
  console.log(`INV-QUEUE-39 ${spec ? 'rule' : 'guard'} tally ` + JSON.stringify(tally));
  return tally;
}
test('INV-QUEUE-39 guard | TESTED | fixed Dec 3 2026 | over generated queue event sequences the fixed queue never escalates earlier than today or at a tick where today does not, names the same job when it does, and does everything else identically', async () => {
  const tally = await sequences(false);
  assert.ok(tally.todayEscalations > 0 && tally.bothSameTick > 0, JSON.stringify(tally));
});
test('INV-QUEUE-39 rule | TESTED | fixed Dec 3 2026 | over the same generated sequences the fixed queue escalates exactly when the pre-fix rule names a job and a named candidate has been behind retained windows longer than the window (independent integration of the outs timeline)', async () => {
  const tally = await sequences(true);
  assert.ok(tally.removed > 0 && tally.bothSameTick > 0 && tally.breaksOverStamp > 0, JSON.stringify(tally));
});
