// Invariants of holds, restart recovery, priorities, wait and exclusive (queue.mjs, hold-policy.mjs), on the REAL
// Queue, Store (in-memory SQLite) and BrowserWorkers, with synthetic collaborators. Ids INV-QUEUE-12..24.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fc, product, subsets} from './prop.mjs';
import {Store} from './store.mjs';
import {Queue, alertHold, requeueable} from './queue.mjs';
import {holdPolicy, HOLD_DEFAULTS, expireWaiting, escalateStarved, settleWorkerHold, startHoldWatch} from './hold-policy.mjs';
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

// DEFECT-QUEUE-01. escalateStarved's rule (hold-policy.mjs:54-55): exclusive work "deferred behind an out-of-pool
// window for longer than worker_hold_window_minutes" escalates to the global review hold. The deferral stamp is set
// once (queue.mjs:136, only when absent) and cleared only when the job starts (queue.mjs:147). If the first window
// returns to the pool while a long read is still active, the exclusive job waits behind that read (queue.mjs:137)
// with its old stamp; when a later read's window is set aside, the old stamp makes the job look starved at once.
// Minimal reproduction: window 1 out for 2 minutes, then a 40-minute read, then window 2 out for 1 minute.
async function staleDeferral() {
  const store = new Store(':memory:'), MIN_ = 60000;
  const w = new BrowserWorkers({}, 4, {autoClose: false});
  const T = Date.now();
  w.keep('w1', {}, 'preserved'); w.markOut('w1', {job_id: 'w1', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(T - 42 * MIN_)});
  const q = new Queue(store, idle, dir, async () => {}, {workers: w});
  const J = q.submit({report: 'historical-eligibility', start_date: '2026-11-01', end_date: '2026-11-02', programs: ['ALL']});
  await settle(5);
  assert.ok(store.job(J.id).deferred_since, 'deferred behind window 1');
  store.save({...store.job(J.id), deferred_since: iso(T - 42 * MIN_)});          // deferred 42 minutes ago (clock moved)
  w.forget('w1');                                                                // window 1 back in the pool after 2 minutes
  q.active.set('long-read', {parallel: true}); q.pump(); await settle(5);        // ...but a read is running: J waits behind it
  assert.equal(store.job(J.id).state, 'queued');
  q.active.delete('long-read');                                                  // 40 minutes later the read ends, its window is set aside
  w.keep('w2', {}, 'preserved'); w.markOut('w2', {job_id: 'w2', code: 'WORKER_REVIEW_REQUIRED', report: 'census', since: iso(T - MIN_)});
  q.pump(); await settle(5);
  const escalated = escalateStarved(q, {now: T});                                // J has been behind window 2 for 1 minute
  const out = {escalated, paused: q.paused, reason: q.pauseReason, stamp: store.job(J.id).deferred_since, T};
  q.closing = true; store.close();
  return out;
}
test('INV-QUEUE-39 | COUNTEREXAMPLE | exclusive work escalates to the global review hold only after it has waited longer than worker_hold_window_minutes behind retained worker windows', {todo: 'DEFECT-QUEUE-01'}, async () => {
  const r = await staleDeferral();
  assert.equal(r.escalated, false, 'escalated after 1 minute behind the current window (3 minutes behind windows in all)');
});
test('DEFECT-QUEUE-01 pin | current behaviour: a deferral stamp from an earlier, already resolved window escalates the queue to a global review hold the moment a later window is set aside', async () => {
  const r = await staleDeferral();
  assert.equal(r.escalated, true); assert.equal(r.paused, true); assert.equal(r.reason, 'report_review');
  assert.equal(Date.parse(r.stamp), r.T - 42 * 60000, 'the stamp was never refreshed');
});
