// Bug properties for queue holds and the hold watch (queue.mjs startHold/resume, hold-policy.mjs expireWaiting and
// startHoldWatch). Model-based: random event traces drive the REAL Queue, Store and watch, and a small reference
// model of the documented rules predicts every observable after every event. Synthetic data only; no browser.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync, rmSync} from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fc} from './prop.mjs';
import {Store} from './store.mjs';
import {Queue, alertHold} from './queue.mjs';
import {holdPolicy, expireWaiting, startHoldWatch, MAX_SURFACE_REQUEUES} from './hold-policy.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {settle, tick, tempDir, removeDir, censusFilters, iso, job, flakyStore, surfaceError, slotPool, docs, until, ReportError} from './prop-queue-support.mjs';

const dir = tempDir('pcnx-prop-queue-holds-');
after(() => removeDir(dir));
const RUNS = n => Math.max(n, Number(process.env.PCNX_PROP_RUNS ?? n));

// ---------------------------------------------------------------------------------------------------------------
// The hold watch against a reference model of the release rule.
// Events: sign-in pause (with a waiting job), the waiting job going away, a review hold (self-releasing or not, its
// durable write failing or not), Home clean/unclean, status ready/not, a person-only prompt, a Connect in progress,
// the hold row rewritten between checks or during the in-slot re-check, a manual resume, and watch ticks.
const holdEvent = fc.oneof(
  {weight: 6, arbitrary: fc.constant({t: 'tick'})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('home'), v: fc.boolean()})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('ready'), v: fc.boolean()})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('hold'), auto: fc.boolean(), fail: fc.boolean(), code: fc.constantFrom('UNEXPECTED_OPEN_FORM', 'REPORT_DATE_REVIEW_REQUIRED', 'WORKER_REVIEW_REQUIRED')})},
  {weight: 1, arbitrary: fc.constant({t: 'signin'})},
  {weight: 1, arbitrary: fc.constant({t: 'signinGone'})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('person'), v: fc.boolean()})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('connecting'), v: fc.boolean()})},
  {weight: 1, arbitrary: fc.constant({t: 'rowRewrite'})},
  {weight: 1, arbitrary: fc.constant({t: 'mutateDuringCheck'})},
  {weight: 1, arbitrary: fc.constant({t: 'resume'})}
);
// The original failing traces (review fix 1, review fix 3/B-HIST-003, B-HIST-004), always run.
const T = t => ({t}), H = (auto, fail = false, code = 'UNEXPECTED_OPEN_FORM') => ({t: 'hold', auto, fail, code});
const HOLD_EXAMPLES = [
  // fix 1: sign-in pause, then a parallel job meets a main-window surface, then two clean-Home checks.
  [[T('signin'), H(true), {t: 'home', v: true}, T('tick'), T('tick'), T('tick'), T('tick')]],
  // fix 1 with the waiting job gone and the person prompt cleared: still never self-releases (began on sign-in).
  [[T('signin'), H(true), T('signinGone'), {t: 'home', v: true}, T('tick'), T('tick'), T('tick')]],
  // B-HIST-003: the durable hold write fails, so the hold must not release itself, even after a later auto hold.
  [[H(true, true), {t: 'home', v: true}, T('tick'), T('tick'), H(true), T('tick'), T('tick'), T('tick')]],
  // B-HIST-004: the hold is replaced between the two clean checks / during the in-slot re-check.
  [[H(true), {t: 'home', v: true}, T('tick'), T('rowRewrite'), T('tick'), T('tick'), T('tick')]],
  [[H(true), {t: 'home', v: true}, T('tick'), T('mutateDuringCheck'), T('tick'), T('tick'), T('tick')]],
  // B-DOC-140: an unexplained hold on top of a self-releasing one cancels the auto-release.
  [[H(true), H(false, false, 'REPORT_DATE_REVIEW_REQUIRED'), {t: 'home', v: true}, T('tick'), T('tick'), T('tick')]],
  // Each sign-in blocker arriving AFTER a self-releasing hold began: a waiting job, a person-only prompt, a Connect.
  [[H(true), T('signin'), {t: 'home', v: true}, T('tick'), T('tick'), T('tick')]],
  [[H(true), {t: 'person', v: true}, {t: 'home', v: true}, T('tick'), T('tick'), T('tick')]],
  [[H(true), {t: 'connecting', v: true}, {t: 'home', v: true}, T('tick'), T('tick'), T('tick')]],
  [[H(true), {t: 'home', v: true}, {t: 'ready', v: false}, T('tick'), T('tick'), T('tick')]],
  // Alternating clean/unclean checks never release; two consecutive clean ones do.
  [[H(true), {t: 'home', v: true}, T('tick'), {t: 'home', v: false}, T('tick'), {t: 'home', v: true}, T('tick'), {t: 'home', v: false}, T('tick'), {t: 'home', v: true}, T('tick'), T('tick')]]
];

function holdModel() {
  return {paused: false, reason: null, auto: false, row: null, rows: 0, waiting: 0, person: false, connecting: false, home: false, ready: true, streak: 0, observed: undefined, mutate: false, resumes: 0};
}
function modelStartHold(m, reason, {auto = false, fail = false} = {}) {
  if (m.reason === 'report_review' && reason !== 'report_review') return;
  const fresh = m.reason !== reason;
  if (reason === 'report_review') m.auto = fresh ? (auto && m.reason !== 'sign_in') : (m.auto && auto);
  m.paused = true; m.reason = reason;
  if (reason === 'report_review') { if (fail) m.auto = false; else if (m.row === null) m.row = ++m.rows; }
}
function modelResume(m) { m.reason = null; m.paused = false; m.auto = false; m.row = null; m.waiting = 0; m.resumes++; }
function modelTick(m) {
  const token = m.row;
  if (token !== m.observed) { m.streak = 0; m.observed = token; }
  const eligible = () => m.auto && m.paused && m.reason === 'report_review' && !m.person && m.waiting === 0 && !m.connecting;
  const call = () => { if (m.mutate && m.row !== null) { m.row = ++m.rows; m.mutate = false; } return m.home; };
  if (token !== null && eligible() && m.row === token) {
    const ok = call() && m.ready;
    m.streak = ok ? m.streak + 1 : 0;
    if (m.streak >= 2) {
      m.streak = 0;
      if (eligible() && m.row === token && call() && eligible() && m.row === token) modelResume(m);
    }
  } else m.streak = 0;
}

async function runHoldTrace(events) {
  const store = flakyStore(), m = holdModel();
  let mutate = false, rowSeq = 0;
  const rewrite = () => { if (store.queueHold() !== null) store.db.prepare('UPDATE queue_review_hold SET d=? WHERE id=1').run(JSON.stringify({hold_since: iso(Date.now()), code: 'REWRITTEN', job_id: `rewrite-${++rowSeq}`, report: null})); };
  const runner = {home: false, ready: true, close: async () => {}, status: async () => ({state: runner.ready ? 'ready' : 'closed'}),
    reportReviewResolved: async () => { if (mutate) { mutate = false; rewrite(); } return runner.home; }};
  const q = new Queue(store, runner, dir, async () => {});
  q.pump = async () => {}; // the hold logic only: nothing executes
  const reconnect = {stopped: false, personNeeded: null};
  let connecting = false;
  const unsafe = [];
  const resume = async () => {
    // B-DOC-177 safety, checked at the moment of every automatic resume, independently of the model.
    if (store.count(['waiting_sign_in'])) unsafe.push('a job waits for sign-in');
    if (reconnect.personNeeded) unsafe.push('a person-only sign-in prompt is pending');
    if (connecting) unsafe.push('Connect is in progress');
    if (!runner.home || !runner.ready) unsafe.push('Home was not verified clean');
    q.resume({reviewed: true});
  };
  const watch = startHoldWatch({queue: q, runner, workers: null, reconnect, isConnecting: () => connecting, resume, pollMs: 3600000});
  try {
    for (const [i, e] of events.entries()) {
      if (e.t === 'tick') { await watch.tick(); modelTick(m); }
      else if (e.t === 'home') { runner.home = e.v; m.home = e.v; }
      else if (e.t === 'ready') { runner.ready = e.v; m.ready = e.v; }
      else if (e.t === 'person') { reconnect.personNeeded = e.v ? 'mfa_required' : null; m.person = e.v; }
      else if (e.t === 'connecting') { connecting = e.v; m.connecting = e.v; }
      else if (e.t === 'signin') {
        const j = store.save(job({state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(Date.now()), filters: censusFilters(`s${i}`)}));
        q.startHold('sign_in', {code: 'SIGN_IN_REQUIRED', job: j}); m.waiting++; modelStartHold(m, 'sign_in');
      } else if (e.t === 'signinGone') {
        for (const j of store.jobs(['waiting_sign_in'])) store.save({...j, state: 'failed', code: 'HOLD_WAIT_EXPIRED'});
        m.waiting = 0;
      } else if (e.t === 'hold') {
        store.failNextHoldWrite = e.fail;
        const saved = q.startHold('report_review', {code: e.code, job: job(), autoRelease: e.auto});
        store.failNextHoldWrite = false;
        modelStartHold(m, 'report_review', {auto: e.auto, fail: e.fail});
        assert.equal(saved, !e.fail, 'startHold reports a failed durable write');
      } else if (e.t === 'rowRewrite') { rewrite(); if (m.row !== null) m.row = ++m.rows; }
      else if (e.t === 'mutateDuringCheck') { mutate = true; m.mutate = true; }
      else if (e.t === 'resume') { q.resume({reviewed: true}); modelResume(m); m.resumes--; }
      await settle(2);
      const got = {paused: q.paused, reason: q.pauseReason, auto: q.holdAutoRelease, row: store.queueHold() !== null, resumes: watch.state.auto_released};
      const want = {paused: m.paused, reason: m.reason, auto: m.auto, row: m.row !== null, resumes: m.resumes};
      assert.deepEqual(got, want, `after event ${i} ${JSON.stringify(e)}`);
      assert.deepEqual(unsafe, [], `unsafe automatic resume after event ${i}`);
      // B-HIST-003 and fix 1, stated directly: auto-release is never set on a hold whose row was not saved, and never
      // while the queue is (or was, when the hold began) a sign-in pause.
      if (q.holdAutoRelease) { assert.equal(q.pauseReason, 'report_review'); assert.ok(store.queueHold() !== null); }
    }
  } finally { watch.stop(); q.closing = true; store.close(); }
}

test('B-DOC-177 B-HIST-003 B-HIST-004 B-DOC-137 B-DOC-140 | for every trace of sign-in pauses, review holds (self-releasing or not, durably saved or not), Home checks, person-only prompts, Connect, hold-row rewrites and watch ticks, the queue pauses, auto-release flag, durable row and automatic resumes match the reference rule: a hold self-releases only if it began as a proved main-surface/worker hold on an unpaused-or-review queue, was durably saved, was never joined by an unexplained hold, and saw two consecutive verified clean-Home checks of the same unchanged hold row with no sign-in wait, person-only prompt or Connect, re-checked in the slot', async () => {
  await fc.assert(fc.asyncProperty(fc.array(holdEvent, {minLength: 1, maxLength: 40}), runHoldTrace), {numRuns: RUNS(200), examples: HOLD_EXAMPLES});
});

// ---------------------------------------------------------------------------------------------------------------
// Worker clusters (B-HIST-002): a global WORKER_REVIEW_REQUIRED hold made by a second set-aside worker, with REAL
// BrowserWorkers, settleWorkerHold and startHoldWatch. Windows open/close at random between ticks.
const clusterEvent = fc.oneof(
  {weight: 5, arbitrary: fc.constant({t: 'tick'})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('page'), w: fc.constantFrom(0, 1), open: fc.boolean()})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('home'), v: fc.boolean()})},
  {weight: 1, arbitrary: fc.constant({t: 'rowRewrite'})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('signin'), v: fc.boolean()})},
  {weight: 1, arbitrary: fc.record({t: fc.constant('connecting'), v: fc.boolean()})}
);
test('B-HIST-002 B-DOC-140 | for every trace of retained-window page closes/reopens, Home checks, hold-row rewrites, sign-in waits and Connects after a two-worker cluster hold, the watch never resumes while a retained window still has a page, a job waits for sign-in, Connect runs or the row changed between the clean checks; and once both windows are closed and nothing blocks, it resumes within three clean polls', async () => {
  await fc.assert(fc.asyncProperty(fc.array(clusterEvent, {maxLength: 25}), async events => {
    const store = new Store(':memory:');
    const w = new BrowserWorkers({}, 4, {autoClose: false});
    const runner = {home: false, page: null, status: async () => ({state: 'ready'}), close: async () => {}, reportReviewResolved: async () => runner.home};
    const q = new Queue(store, runner, dir, async () => {}, {workers: w, policy: holdPolicy({auto_close_harmless_windows: false})});
    q.pump = async () => {};
    const wins = [0, 1].map(() => { const r = {open: true}; const page = {isClosed: () => !r.open, url: () => 'about:blank'};
      Object.assign(r, {page, ctx: {pages: () => r.open ? [page] : []}, workerTeardownHome: async () => false, close: async () => { r.ctx = null; r.page = null; }}); return r; });
    const {settleWorkerHold} = await import('./hold-policy.mjs');
    const err = new ReportError('WORKER_REVIEW_REQUIRED', 'synthetic', 409);
    for (const [i, r] of wins.entries()) {
      const j = store.save(job({state: 'failed', code: 'WORKER_REVIEW_REQUIRED', filters: censusFilters(`w${i}`)}));
      await settleWorkerHold(q, j, w.keep(j.id, r, 'preserved'), err);
    }
    assert.equal(q.workerHoldGlobal, true); assert.equal(q.holdAutoRelease, true, 'a fresh second-worker cluster hold is self-releasing');
    let connecting = false, cleanStreak = 0, lastToken = null, rowSeq = 0;
    const bad = [];
    const resume = async () => {
      if ([...w.held.values()].some(r => r.ctx && r.ctx.pages().length)) bad.push('a retained window still has a page');
      if (w.held.size) bad.push('a retained window is still held');
      if (store.count(['waiting_sign_in'])) bad.push('a job waits for sign-in');
      if (connecting) bad.push('Connect in progress');
      if (cleanStreak < 1) bad.push('fewer than two consecutive clean checks of this row');
      q.resume({reviewed: true});
    };
    const watch = startHoldWatch({queue: q, runner, workers: w, isConnecting: () => connecting, resume, pollMs: 3600000});
    const tickOnce = async () => {
      const token = JSON.stringify(store.queueHold());
      await watch.tick(); await settle(3);
      // cleanStreak counts earlier clean, unblocked checks of the same row (the oracle for "two consecutive").
      const clean = runner.home && !connecting && !store.count(['waiting_sign_in']) && w.held.size === 0;
      cleanStreak = !clean ? 0 : token === lastToken && cleanStreak > 0 ? cleanStreak + 1 : 1;
      lastToken = token;
    };
    try {
      for (const e of events) {
        if (!q.paused) break;
        if (e.t === 'tick') await tickOnce();
        else if (e.t === 'page') wins[e.w].open = e.open && wins[e.w].ctx !== null;
        else if (e.t === 'home') runner.home = e.v;
        else if (e.t === 'rowRewrite') { if (store.queueHold()) store.db.prepare('UPDATE queue_review_hold SET d=? WHERE id=1').run(JSON.stringify({...store.queueHold(), job_id: `r${++rowSeq}`})); cleanStreak = 0; }
        else if (e.t === 'signin') { if (e.v) store.save(job({state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(Date.now()), filters: censusFilters('si')})); else for (const j of store.jobs(['waiting_sign_in'])) store.save({...j, state: 'failed', code: 'X'}); }
        else if (e.t === 'connecting') connecting = e.v;
        assert.deepEqual(bad, []);
      }
      // Liveness: close everything, clear every blocker, verify Home; it must release within three polls.
      if (q.paused) {
        for (const r of wins) r.open = false;
        runner.home = true; connecting = false;
        for (const j of store.jobs(['waiting_sign_in'])) store.save({...j, state: 'failed', code: 'X'});
        const wasAuto = q.holdAutoRelease;
        for (let i = 0; i < 4 && q.paused; i++) await tickOnce();
        if (wasAuto) assert.equal(q.paused, false, 'a self-releasing cluster hold with every window gone and Home clean resumes');
      }
      assert.deepEqual(bad, []);
    } finally { watch.stop(); q.closing = true; store.close(); }
  }), {numRuns: RUNS(120), examples: [[[{t: 'page', w: 0, open: false}, {t: 'home', v: true}, {t: 'tick'}, {t: 'tick'}, {t: 'tick'}]], [[{t: 'page', w: 0, open: false}, {t: 'page', w: 1, open: false}, {t: 'home', v: true}, {t: 'tick'}, {t: 'rowRewrite'}, {t: 'tick'}, {t: 'tick'}]]]});
});

// ---------------------------------------------------------------------------------------------------------------
// Main-window surface waits (B-DOC-137 a/b, B-DOC-139). Each job gets its own script of PCNX outcomes per attempt;
// whenever the queue is held the test plays the person/watch and resumes. A reference model gives every job's final
// state, code and number of PCNX runs.
const outcome = fc.constantFrom('surface', 'surface', 'timeout', 'ok', 'fail');
function surfaceModel(script) {
  let surfaces = 0, attempts = 0, runs = 0;
  for (let i = 0; ; i++) {
    const o = script[Math.min(i, script.length - 1)]; runs++; attempts++;
    if (o === 'surface') { if (surfaces < MAX_SURFACE_REQUEUES) { surfaces++; attempts--; continue; } return {state: 'failed', code: 'UNEXPECTED_OPEN_FORM', runs, surfaces}; }
    if (o === 'timeout') { if (attempts < 2) continue; return {state: 'failed', code: 'PCNX_TIMEOUT', runs, surfaces}; }
    if (o === 'ok') return {state: 'complete', code: null, runs, surfaces};
    return {state: 'failed', code: 'PCNX_ERROR_FINAL', runs, surfaces};
  }
}
test('B-DOC-137 B-DOC-139 | for every set of jobs and per-attempt PCNX outcomes (main-window surfaces, timeouts, success, failure), no job fails because of a surface before MAX_SURFACE_REQUEUES waits, every surface wait goes back to the queue under one review hold (one hold-started alert per hold), surface waits never use up the one automatic PCNX_TIMEOUT retry, and each job ends exactly as the reference rule says after exactly its predicted number of runs', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.array(outcome, {minLength: 1, maxLength: 7}), {minLength: 1, maxLength: 4}), async scripts => {
    const file = path.join(dir, `alerts-${process.hrtime.bigint()}.jsonl`);
    const store = new Store(':memory:'), runs = new Map();
    const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async f => {
      const k = f.start_date, n = runs.get(k) ?? 0; runs.set(k, n + 1);
      const s = scripts[Number(k)], o = s[Math.min(n, s.length - 1)];
      if (o === 'surface') throw surfaceError();
      if (o === 'timeout') throw new ReportError('PCNX_TIMEOUT', 'synthetic', 504);
      if (o === 'fail') throw new ReportError('PCNX_ERROR_FINAL', 'synthetic', 502);
      return {name: 'x.xlsx'};
    }};
    const q = new Queue(store, runner, dir, async () => {}, {alerts: {file}});
    try {
      const jobs = scripts.map((_, i) => q.submit(censusFilters(String(i))));
      let holds = 0;
      for (let guard = 0; guard < 60; guard++) {
        await settle(8);
        if (!q.paused) { if (store.count(['queued', 'running']) === 0) break; continue; }
        holds++;
        assert.equal(q.pauseReason, 'report_review'); assert.equal(store.queueHold().code, 'UNEXPECTED_OPEN_FORM');
        assert.equal(q.holdAutoRelease, true, 'a proved main-surface wait is self-releasing');
        for (const j of jobs) if (store.job(j.id).code === 'UNEXPECTED_OPEN_FORM') assert.equal(store.job(j.id).surface_requeues, MAX_SURFACE_REQUEUES, 'no surface failure below the bound');
        q.resume({reviewed: true});
      }
      assert.equal(store.count(['queued', 'running', 'waiting_sign_in']), 0, 'every job settled (no endless requeue)');
      for (const [i, j] of jobs.entries()) {
        const want = surfaceModel(scripts[i]), got = store.job(j.id);
        assert.deepEqual({state: got.state, code: got.code ?? null, runs: runs.get(String(i)), surfaces: got.surface_requeues ?? 0}, want, `job ${i} ${JSON.stringify(scripts[i])}`);
      }
      const started = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.event === 'pcnx_hold_started') : [];
      assert.equal(started.length, holds, 'one hold-started alert per hold');
    } finally { q.closing = true; store.close(); rmSync(file, {force: true}); }
  }), {numRuns: RUNS(150), examples: [[[['surface', 'timeout', 'ok']]], [[['surface']]], [[['surface', 'surface', 'surface', 'surface', 'ok'], ['ok']]]]});
});

// ---------------------------------------------------------------------------------------------------------------
// Bounded waiting (B-DOC-138): the alert and the message, which the exhaustive INV-QUEUE-16 does not check.
test('B-DOC-138 | for every set of waiting, held, deferred and running jobs and every sweep time, expireWaiting writes exactly one count-only pcnx_wait_expired alert whose count equals the number it expired (none when it expired nothing), accumulates that count in holdStats, never touches running or unblocked work, and says "had started" exactly for jobs that had started', () => {
  const store = new Store(':memory:'), now0 = Date.parse('2026-12-03T18:00:00.000Z');
  const jobArb = fc.record({state: fc.constantFrom('queued', 'waiting_sign_in', 'running', 'complete'), ageH: fc.oneof(fc.double({min: 0, max: 30, noNaN: true}), fc.constantFrom(1, 2, 11.9999, 12, 12.0001, 72)), started: fc.boolean(), deferred: fc.boolean()});
  fc.assert(fc.property(fc.array(jobArb, {maxLength: 10}), fc.constantFrom(null, 'sign_in', 'review'), fc.constantFrom(1, 2, 12, 72), fc.array(fc.double({min: 0, max: 80, noNaN: true}), {minLength: 1, maxLength: 3}), (jobs, pause, hours, sweeps) => {
    store.db.exec('DELETE FROM jobs; DELETE FROM queue_review_hold;'); delete store.reviewHold;
    const file = path.join(dir, `exp-${process.hrtime.bigint()}.jsonl`);
    const ids = jobs.map((x, i) => store.save(job({state: x.state, created_at: iso(now0 - x.ageH * 3600000), filters: censusFilters(`e${i}`),
      ...(x.state === 'waiting_sign_in' ? {code: 'SIGN_IN_REQUIRED', hold_since: iso(now0 - x.ageH * 3600000)} : {}),
      ...(x.started ? {started_at: iso(now0 - x.ageH * 3600000), attempts: 1} : {}), ...(x.deferred && x.state === 'queued' ? {deferred_since: iso(now0 - x.ageH * 3600000)} : {})})).id);
    if (pause === 'review') store.queueReview(true, {hold_since: iso(now0 - 3600000), code: 'X', job_id: null, report: null});
    const q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {}, {alerts: {file}, policy: holdPolicy({hold_wait_max_hours: hours})});
    q.pump = async () => {};
    if (pause === 'sign_in' && !q.paused) { q.paused = true; q.pauseReason = 'sign_in'; }
    const before = new Map(ids.map(id => [id, store.job(id)]));
    let total = 0, sweepsWithExpiry = 0;
    for (const add of [...sweeps].sort((a, b) => a - b)) {
      const out = expireWaiting(q, {now: now0 + add * 3600000});
      total += out.length; if (out.length) sweepsWithExpiry++;
      for (const id of out) {
        const b = before.get(id), a = store.job(id);
        assert.ok(['queued', 'waiting_sign_in'].includes(b.state));
        assert.equal(a.code, 'HOLD_WAIT_EXPIRED');
        assert.equal(/had started before the wait/.test(a.message), !!(b.started_at || b.attempts > 0));
        assert.equal(/Nothing was opened/.test(a.message), !(b.started_at || b.attempts > 0));
      }
    }
    for (const id of ids) { const b = before.get(id); if (['running', 'complete'].includes(b.state)) assert.deepEqual(store.job(id), b); }
    const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.event === 'pcnx_wait_expired') : [];
    assert.equal(lines.length, sweepsWithExpiry);
    assert.equal(lines.reduce((s, l) => s + l.count, 0), total);
    for (const l of lines) { assert.deepEqual(Object.keys(l).sort(), ['at', 'code', 'count', 'event', 'report', 'since']); assert.equal(l.report, null); assert.ok(l.count > 0); }
    assert.equal(q.holdStats.expired, total);
    q.closing = true; rmSync(file, {force: true});
  }), {numRuns: RUNS(300)});
  store.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Alert delivery (B-DOC-179) against real local HTTP endpoints that refuse, hang, fail, answer slowly or accept.
test('B-DOC-179 | for every hold (event, kind, code, since, report, count) and every webhook behaviour (accept, 500, hang, slow body, closed port, bad scheme, malformed URL), alertHold returns at once without throwing and an accepting webhook receives one JSON body whose keys are exactly event, code, since and report plus kind and an integer count when given', async () => {
  const received = [];
  let mode = 'accept';
  const hung = new Set();
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => {
      received.push({type: req.headers['content-type'], body: JSON.parse(b)});
      if (mode === 'hang') { hung.add(res); return; }
      if (mode === 'slow') { res.writeHead(200); res.write('x'); setTimeout(() => res.end('y'), 50); return; }
      res.statusCode = mode === '500' ? 500 : 204; res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const closed = http.createServer(); await new Promise(r => closed.listen(0, '127.0.0.1', r));
  const closedPort = closed.address().port; await new Promise(r => closed.close(r));
  const base = `http://127.0.0.1:${server.address().port}/alert`;
  try {
    await fc.assert(fc.asyncProperty(
      fc.record({event: fc.constantFrom('pcnx_hold_started', 'pcnx_wait_expired', 'pcnx_review_cleared'), kind: fc.option(fc.constantFrom('worker', 'main_clean_home')), code: fc.constantFrom('SIGN_IN_REQUIRED', 'UNEXPECTED_OPEN_FORM', 'HOLD_WAIT_EXPIRED'),
        since: fc.constant(iso(Date.parse('2026-12-03T10:00:00Z'))), report: fc.option(fc.constantFrom('census', 'progress-note-status')), count: fc.option(fc.oneof(fc.nat(9), fc.constant(2.5)))}),
      fc.constantFrom('accept', '500', 'hang', 'slow', 'closed', 'scheme', 'malformed'),
      async (h, m) => {
        mode = m; const n0 = received.length;
        const hook = m === 'closed' ? `http://127.0.0.1:${closedPort}/x` : m === 'scheme' ? 'ftp://127.0.0.1/x' : m === 'malformed' ? 'http://[::1' : base;
        const hold = Object.fromEntries(Object.entries(h).filter(([, v]) => v !== null));
        const t0 = performance.now();
        let ret;
        assert.doesNotThrow(() => { ret = alertHold({webhook: hook}, hold); });
        // Non-blocking: it returns synchronously (no promise to await) well before any hung or slow endpoint could answer.
        assert.equal(ret, undefined);
        assert.ok(performance.now() - t0 < 1000, 'delivery does not block the caller');
        if (!['accept', '500', 'hang', 'slow'].includes(m)) { await settle(5); return; }
        for (const t1 = Date.now(); received.length <= n0 && Date.now() - t1 < 5000;) await new Promise(r => setTimeout(r, 5));
        assert.ok(received.length > n0, 'webhook reached within 5 s');
        const body = received.at(-1).body;
        const want = ['code', 'event', 'report', 'since', ...(hold.kind ? ['kind'] : []), ...(Number.isInteger(hold.count) ? ['count'] : [])].sort();
        assert.deepEqual(Object.keys(body).sort(), want);
        assert.match(received.at(-1).type, /^application\/json/);
        assert.equal(body.report, hold.report ?? null);
      }), {numRuns: Math.min(60, RUNS(60))});
  } finally {
    for (const res of hung) res.destroy();
    server.closeAllConnections?.(); await new Promise(r => server.close(r));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-073 (incident REPORT.md #2): a sign-in failure inside ONE parallel worker's own context puts the whole queue into
// the global sign-in pause, although the main session is at verified Home (queue.mjs execute: the SIGN_IN_REQUIRED branch
// does not distinguish a worker-local failure from a main-session one).
// BY DESIGN, decided Dec 5 2026 (Anson): the pause stays. Measured first (fake browser, default settings, fake clock): the
// hold clears by itself. The worker failure marks the main page (BrowserWorkers.invalidateAuth, report.mjs taskAuthInvalid),
// so the main page no longer proves Home (report.mjs isAuthenticated); server.mjs tickRecover (every 15 s) waits
// autoRecoverDelays[0] = 60 s from its first look, then makes the non-interactive Connect: report.mjs open() reloads the
// marked page (only at clean Home, no form or Discard), Home is proved, and the queue resumes. At default settings that is
// 75 s, one reload, no click, no prompt and no sign-in reservation (auto-reconnect budget untouched). The hold now records
// why it was raised: hold_origin "worker" with the failure's code and step on the job, origin fields on pcnx_status.
async function workerLocalAuthFailure() {
  const store = new Store(':memory:'), pool = slotPool(2);
  const owner = {status: async () => ({state: 'ready'}), close: async () => {}, reportReviewResolved: async () => true};
  const q = new Queue(store, owner, dir, async () => {}, {workers: pool});
  q.documents = async v => { if (v.query === 'A') throw Object.assign(new ReportError('SIGN_IN_REQUIRED', 'synthetic worker-local sign-in failure', 409), {worker_auth_failed: true}); return {}; };
  const a = q.submit(docs('A'));
  await until(() => store.job(a.id).state !== 'queued' && store.job(a.id).state !== 'running');
  await settle(5);
  const j = store.job(a.id);
  const out = {state: j.state, paused: q.paused, reason: q.pauseReason, mainReady: (await owner.status()).state === 'ready', invalidated: pool.invalid,
    origin: [j.hold_origin, j.hold_origin_code, j.hold_origin_step]};
  q.closing = true; store.close();
  return out;
}
// The real server and the real Runner on a synthetic main page (prop-workers-support.mjs ProbeWorld answers the reads the real
// isAuthenticated / homeProof / status make), default server settings, the fake clock of node:test. A worker-local sign-in
// failure is injected the way BrowserWorkers.acquire / documents() raise it; the worker pool's acquire and release are stubs.
async function workerHoldOnServer(t) {
  const [{createTestServer}, {Runner}, {ProbeWorld, HOME}, {AutoReconnect}] = await Promise.all([import('./test-vault.mjs'), import('./report.mjs'), import('./prop-workers-support.mjs'), import('./auto-reconnect.mjs')]);
  const {mkdtemp, mkdir, rm} = await import('node:fs/promises'), os = await import('node:os');
  const reserve = AutoReconnect.prototype.reserve; let reserves = 0;
  AutoReconnect.prototype.reserve = async function (...a) { reserves++; return reserve.apply(this, a); };
  t.after(() => { AutoReconnect.prototype.reserve = reserve; });
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-05T18:00:00Z')});
  const t0 = Date.now(), flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
  const world = new ProbeWorld(), browser = world.browser(), ctx = world.context(browser), page = world.page(ctx); page.url_ = HOME; ctx.pages_.push(page);
  const actions = [];
  page.reload = async () => { actions.push(['reload', Date.now() - t0]); };
  for (const k of ['click', 'fill', 'type', 'press', 'goto']) page[k] = async () => { actions.push([k, Date.now() - t0]); };
  const runner = new Runner(path.join(dir, 'unused'), {chromium: {launch: async () => { actions.push(['launch']); throw new Error('no launch in this test'); }}});
  Object.assign(runner, {browser, ctx, page, headless: true, auth: {cfg: {headless: true, reuse_session: true, auto_sign_in: true}, saved: true, session: {session_storage: {}}}});
  runner.saveSession = async () => {};
  const signIn = runner.signIn; runner.signIn = async function (...a) { actions.push(['signIn', Date.now() - t0]); return signIn.apply(this, a); };
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-q02-')), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createTestServer({port: 0, stateDir, downloads, runner, alertWebhook: ''});
  const worker = {status: async () => ({state: 'ready'})};
  app.workers.acquire = async () => worker; app.workers.release = async () => true;
  let calls = 0;
  app.queue.documents = async () => { if (calls++) return {synthetic: true}; throw Object.assign(new ReportError('SIGN_IN_REQUIRED', 'synthetic worker-local sign-in failure', 409), {worker_auth_failed: true}); };
  const j = app.queue.submit(docs('A'));
  await flush(60);
  const held = {job: app.store.job(j.id), queue: {paused: app.queue.paused, reason: app.queue.pauseReason}, mainProvesHome: await runner.reportReviewResolved()};
  const hold = await fetch(app.base + '/api/status', {headers: {'X-PCNX-Token': app.token}}).then(r => r.json()).then(s => s.hold);
  let clearedAt = null;
  for (let s = 1; s <= 600 && clearedAt === null; s++) { t.mock.timers.tick(1000); await flush(); if (!app.queue.paused) clearedAt = s; }
  await flush(60);
  const out = {held, hold, clearedAt, after: app.store.job(j.id), actions, reserves, attemptsToday: app.autoReconnect.snapshot().attempts_today};
  t.mock.timers.reset();
  app.queue.closing = true; await app.close().catch(() => {}); await rm(stateDir, {recursive: true, force: true});
  return out;
}
test('B-HIST-073 DEFECT-QUEUE-02 | BY DESIGN, decided Dec 5 2026 | a sign-in failure confined to one worker window pauses the whole queue as a sign-in hold that records its worker origin, and clears by itself at clean Home (75 s at default settings) with one reload, no click and no sign-in reservation', async t => {
  const r = await workerHoldOnServer(t);
  assert.equal(r.held.job.state, 'waiting_sign_in');
  assert.deepEqual(r.held.queue, {paused: true, reason: 'sign_in'});
  assert.equal(r.held.mainProvesHome, false, 'the worker failure invalidated the main-session proof');
  assert.deepEqual([r.held.job.hold_origin, r.held.job.hold_origin_code, r.held.job.hold_origin_step], ['worker', 'SIGN_IN_REQUIRED', 'worker_task']);
  assert.deepEqual({reason: r.hold.reason, code: r.hold.code, job_id: r.hold.job_id, origin: r.hold.origin, origin_code: r.hold.origin_code, origin_step: r.hold.origin_step},
    {reason: 'sign_in', code: 'SIGN_IN_REQUIRED', job_id: r.held.job.id, origin: 'worker', origin_code: 'SIGN_IN_REQUIRED', origin_step: 'worker_task'});
  assert.deepEqual(Object.keys(r.hold).slice(-3), ['origin', 'origin_code', 'origin_step'], 'the origin fields are added after today\'s fields');
  assert.equal(r.clearedAt, 75, 'first recovery tick at 15 s, first attempt 60 s later');
  assert.deepEqual(r.actions, [['reload', 75000]], 'one reload of the marked main page, nothing clicked, no sign-in');
  assert.equal(r.reserves, 0); assert.equal(r.attemptsToday, 0);
  assert.equal(r.after.state, 'complete', 'the same request resumed and ran');
  for (const k of ['hold_origin', 'hold_origin_code', 'hold_origin_step']) assert.equal(k in r.after, false, k + ' is cleared on resume');
});
test('DEFECT-QUEUE-02 pin | Dec 5 2026 behaviour: a worker-local sign-in failure invalidates the main-session proof and pauses the whole queue as a sign-in hold (by design) and the waiting job records the worker origin', async () => {
  const r = await workerLocalAuthFailure();
  assert.deepEqual(r, {state: 'waiting_sign_in', paused: true, reason: 'sign_in', mainReady: true, invalidated: 1, origin: ['worker', 'SIGN_IN_REQUIRED', 'worker_task']});
});

// Guard (DEFECT-QUEUE-02): the live Queue against a frozen copy of today's queue.mjs (prop-queue-frozen.mjs, 394e43c) over
// generated job sets, with and without workers, every failure kind at job start and during the job, then a resume. Every
// observable is identical except the three hold_origin fields, which appear exactly on a job waiting for sign-in after a
// worker-local sign-in failure and are gone after the resume.
const GUARD_FAILS = ['ok', 'signin_task', 'signin_start', 'signin_start_main', 'refusal', 'timeout', 'review', 'worker_not_ready', 'surface'];
async function guardRun(QueueClass, {withWorkers, jobs, resume, reviewed}) {
  const store = new Store(':memory:'), log = [];
  const plan = new Map(jobs.map((x, i) => ['job-' + i, x]));
  const fail = async (jid, where) => {
    log.push(['run', jid, where]); await tick();
    const k = plan.get(jid).fail;
    if (k === 'signin_task') throw new ReportError('SIGN_IN_REQUIRED', 'synthetic', 409);
    if (k === 'refusal') throw Object.assign(new Error('synthetic refusal'), {auto_reconnect_refusal: true, code: 'AUTO_RECONNECT_BUDGET'});
    if (k === 'timeout') throw new ReportError('PCNX_TIMEOUT', 'synthetic', 504);
    if (k === 'review') throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED', 'synthetic', 409), {worker_review_required: true});
    if (k === 'surface') throw surfaceError();
    return {synthetic: true};
  };
  const owner = {status: async () => ({state: 'ready'}), close: async () => {}, run: (f, jid) => fail(jid, 'main')};
  const workers = withWorkers ? {limit: 2, held: new Map(), invalid: 0, invalidateAuth() { this.invalid++; log.push(['invalidate']); },
    acquire: async id => { log.push(['acquire', id]); await tick(); const k = plan.get(id).fail;
      if (k === 'signin_start') throw Object.assign(new ReportError('SIGN_IN_REQUIRED', 'synthetic', 409), {worker_auth_failed: true});
      if (k === 'signin_start_main') throw new ReportError('SIGN_IN_REQUIRED', 'The main session changed during worker preparation.', 409);
      return {status: async () => ({state: k === 'worker_not_ready' ? 'sign_in_required' : 'ready'}), run: (f, jid) => fail(jid, 'worker')}; },
    release: async id => { log.push(['release', id]); return true; }} : null;
  const q = new QueueClass(store, owner, dir, async () => ({}), {workers});
  q.documents = (v, id, u, r) => fail(id, r === owner ? 'main' : 'worker');
  jobs.forEach((x, i) => store.save(job({id: 'job-' + i, filters: x.kind === 'docs' ? docs('Q' + i) : censusFilters('c' + i)})));
  await q.pump(); await settle(30);
  const snap = () => ({jobs: store.jobs().map(j => { const {created_at, started_at, last_started_at, finished_at, hold_since, performance, ...rest} = j; return rest; }),
    paused: q.paused, reason: q.pauseReason, hold: (({hold_since, ...h}) => h)(store.queueHold() ?? {}), invalid: workers?.invalid ?? 0});
  const first = snap();
  let resumed = null;
  if (resume) { try { q.resume({reviewed}); resumed = 'ok'; } catch (e) { resumed = e.code; } await settle(30); }
  const second = snap();
  q.closing = true; await settle(5); store.close();
  return {first, second, resumed, log};
}
const strip = s => ({...s, jobs: s.jobs.map(j => { const c = {...j}; for (const k of ['hold_origin', 'hold_origin_code', 'hold_origin_step']) delete c[k]; return c; })});
test('DEFECT-QUEUE-02 guard | TESTED Dec 5 2026 | against a frozen copy of today\'s queue, every job record, hold, pause, invalidation and browser call is unchanged except the added worker-origin fields, which appear only on a job waiting after a worker-local sign-in failure and are cleared by the resume', async () => {
  const {FrozenQueue} = await import('./prop-queue-frozen.mjs');
  const kinds = {seen: new Set()};
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.record({kind: fc.constantFrom('docs', 'census'), fail: fc.constantFrom(...GUARD_FAILS)}), {minLength: 1, maxLength: 3}), fc.boolean(), fc.boolean(), async (withWorkers, jobs, resume, reviewed) => {
    const live = await guardRun(Queue, {withWorkers, jobs, resume, reviewed}), frozen = await guardRun(FrozenQueue, {withWorkers, jobs, resume, reviewed});
    assert.deepEqual(live.log, frozen.log); assert.equal(live.resumed, frozen.resumed);
    assert.deepEqual(strip(live.first), frozen.first); assert.deepEqual(strip(live.second), frozen.second);
    for (const [phase, s] of [['first', live.first], ['second', live.second]]) for (const j of s.jobs) {
      const i = Number(j.id.slice(4)), x = jobs[i];
      const want = j.state === 'waiting_sign_in' && withWorkers && ['signin_task', 'refusal', 'worker_not_ready'].includes(x.fail) ? 'worker_task'
        : j.state === 'waiting_sign_in' && withWorkers && x.fail === 'signin_start' ? 'worker_startup' : null;
      if (want) kinds.seen.add(want);
      assert.deepEqual([j.hold_origin, j.hold_origin_code, j.hold_origin_step], want ? ['worker', 'SIGN_IN_REQUIRED', want] : [undefined, undefined, undefined], `${phase} ${JSON.stringify({withWorkers, jobs, resume})} ${j.id}`);
    }
  }), {numRuns: RUNS(300), examples: [[true, [{kind: 'docs', fail: 'signin_task'}, {kind: 'docs', fail: 'ok'}], true, false], [true, [{kind: 'census', fail: 'signin_start'}], true, false],
    [true, [{kind: 'docs', fail: 'signin_start_main'}], false, false], [false, [{kind: 'docs', fail: 'signin_task'}], true, false]]});
  assert.deepEqual([...kinds.seen].sort(), ['worker_startup', 'worker_task'], 'both origins reached');
});

// OPEN in base. B-HIST-075 (incident REPORT.md #1): hold counters (expired, surface requeues, auto releases ...) live
// only in the Queue object (queue.mjs:55), so a restart or a handover to a new process resets them to zero.
async function countersAcrossRestart() {
  const file = path.join(dir, `stats-${process.hrtime.bigint()}.sqlite`);
  let store = new Store(file);
  let q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {}, {policy: holdPolicy({hold_wait_max_hours: 1})});
  q.pump = async () => {};
  store.save(job({state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: iso(Date.now() - 2 * 3600000), filters: censusFilters('x')}));
  const expired = expireWaiting(q).length;
  const before = {...q.holdStats};
  q.closing = true; store.close();
  store = new Store(file); q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {});
  const afterStats = {...q.holdStats};
  q.closing = true; store.close();
  for (const s of ['', '-wal', '-shm']) rmSync(file + s, {force: true});
  return {expired, before: before.expired, after: afterStats.expired};
}
test('B-HIST-075 | OPEN DEFECT | hold counters (expired waits, surface requeues, auto-closes, auto-releases, returns to the pool) survive a restart of the service on the same store', {todo: 'DEFECT-QUEUE-03'}, async () => {
  const r = await countersAcrossRestart();
  assert.equal(r.after, r.before, 'holdStats.expired was reset by the restart');
});
test('DEFECT-QUEUE-03 pin | current behaviour: a restart resets every hold counter to zero (one expiry before, zero after)', async () => {
  assert.deepEqual(await countersAcrossRestart(), {expired: 1, before: 1, after: 0});
});
// Partial fix Dec 5 2026 (section E): nothing is persisted; the counters now say since when they count. The five
// counters and the two last_* times keep their names, order and values; counters_since is added last, as the time this
// Queue (this start of the service) was constructed, and is what the status shows beside them under hold_policy.
test('DEFECT-QUEUE-03 since | TESTED | partial fix Dec 5 2026 | the hold counters state since when they count: the construction time of this Queue, renewed (with the counters at zero) by a restart', async () => {
  const file = path.join(dir, `since-${process.hrtime.bigint()}.sqlite`);
  const t0 = Date.now();
  let store = new Store(file), q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {});
  const first = q.holdStats.counters_since, t1 = Date.now();
  assert.deepEqual(Object.keys(q.holdStats), ['expired', 'last_expired_at', 'surface_requeues', 'auto_closed', 'auto_released', 'last_auto_release_at', 'returned_to_pool', 'counters_since']);
  assert.equal(first, new Date(Date.parse(first)).toISOString());
  assert.ok(Date.parse(first) >= t0 && Date.parse(first) <= t1);
  const watch = startHoldWatch({queue: q, runner: {}, workers: null, resume: async () => {}, pollMs: 3600000});
  assert.equal({...q.policy, ...watch.state}.counters_since, first, 'the status object (server.mjs hold_policy) carries it');
  watch.stop(); q.closing = true; store.close();
  await new Promise(r => setTimeout(r, 2));
  store = new Store(file); q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {});
  assert.ok(Date.parse(q.holdStats.counters_since) > Date.parse(first), 'a restart starts a new counting period');
  assert.equal(q.holdStats.expired, 0);
  q.closing = true; store.close();
  for (const s of ['', '-wal', '-shm']) rmSync(file + s, {force: true});
});
