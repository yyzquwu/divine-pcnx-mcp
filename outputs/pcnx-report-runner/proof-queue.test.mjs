// Invariants of the export queue's job state machine (queue.mjs), proved by bounded exhaustive exploration of the
// REAL Queue over a REAL Store (temporary SQLite file), with synthetic, scripted PCNX outcomes.
// Area: queue. Ids INV-QUEUE-01..12. See reports\invariants-queue.md in the work folder.
import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {rmSync} from 'node:fs';
import {exploreReplay} from './prop.mjs';
import {expireWaiting} from './hold-policy.mjs';
import {Harness, settle, tempDir, removeDir, censusFilters} from './proof-queue-support.mjs';

// The action alphabet. A..G submit one request each (identical filters coalesce); the letter selects what the
// synthetic PCNX does on each attempt:
//   A ok                                   B sign-in wait, then ok after resume
//   C main-window surface 4 times, then ok D owned report-date review (failed + review hold)
//   E PCNX_TIMEOUT twice                   F hangs (crash while RUNNING), then ok
//   G historical-eligibility (never replayed after a restart), hangs, then ok
// resume  = queue.resume({reviewed: <current hold is a review hold>}), the call Connect PCNX makes (server.mjs:144)
// restart = the process dies and a new Store + Queue open the same database (pump at start as server.mjs:734)
// expire  = expireWaiting with the clock 13 hours ahead (beyond the default 12 h bound)
const SCRIPTS = {A: ['ok'], B: ['signin', 'ok'], C: ['surface', 'surface', 'surface', 'surface', 'ok'], D: ['review'],
  E: ['timeout', 'timeout', 'ok'], F: ['hang', 'ok'], G: ['hang', 'ok']};
const filtersFor = tag => tag === 'G' ? {report: 'historical-eligibility', start_date: 'G', end_date: '2026-11-20', programs: ['ALL']} : censusFilters(tag);
const ACTIONS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'resume', 'restart', 'expire'];
const DEPTH = Number(process.env.PCNX_PROOF_QUEUE_DEPTH ?? 3);
// Committed run: one in-memory database per path (restart clears Store.reviewHold, keeps the rows). Deep run with
// PCNX_PROOF_QUEUE_FILE=1 reopens a real database file on every restart.
const MEMORY = process.env.PCNX_PROOF_QUEUE_FILE !== '1';
const STATES = new Set(['queued', 'running', 'waiting_sign_in', 'complete', 'failed']);
const TERMINAL = new Set(['complete', 'failed']);

let dir, seq = 0, result;
const coverage = new Set();
const violations = new Map(); // invariant id -> first {path, why}
const flag = (id, ctx, why) => { if (!violations.has(id)) violations.set(id, {path: ctx.path, why}); };

async function perform(h, a) {
  const terminalBefore = new Map(h.store.jobs(['complete', 'failed']).map(j => [j.id, JSON.stringify(j)]));
  h.flags = {};
  if (a === 'resume') {
    const active = h.queue.active.size;
    try {
      h.queue.resume({reviewed: h.queue.pauseReason === 'report_review'});
      h.flags.resume = !h.queue.paused && h.queue.pauseReason === null && h.store.queueHold() === null ? 'ok' : 'still-held';
    } catch (e) { h.flags.resume = e.code === 'BUSY' && active > 0 ? 'busy' : `error:${e.code}`; }
  } else if (a === 'restart') {
    h.runningBeforeRestart = h.store.jobs(['running']).map(j => j.id);
    h.restart();
  } else if (a === 'expire') {
    expireWaiting(h.queue, {now: Date.now() + 13 * 3600000});
    h.flags.expireLeft = h.store.count(['waiting_sign_in']) + (h.queue.paused ? h.store.count(['queued']) : 0);
  } else {
    h.queue.submit(filtersFor(a));
  }
  await settle();
  for (const [id, before] of terminalBefore) if (JSON.stringify(h.store.job(id)) !== before) h.flags.terminalChanged = id;
}

function observe(h) {
  return {
    jobs: h.store.jobs().map(j => [j.filters.start_date, j.state, j.code ?? null, j.attempts, j.requeues ?? 0, j.surface_requeues ?? 0, !!j.hold_since]),
    paused: h.queue.paused, reason: h.queue.pauseReason, row: h.store.queueHold() !== null, auto: h.queue.holdAutoRelease,
    active: h.queue.active.size, flags: h.flags ?? {}
  };
}

function check(o, ctx) {
  const by = new Map();
  for (const [tag, state, code, attempts, requeues, surface, holdSince] of o.jobs) {
    if (!STATES.has(state)) flag('01', ctx, `state ${state}`);
    if (!TERMINAL.has(state)) by.set(tag, (by.get(tag) ?? 0) + 1);
    if (requeues > 1) flag('07', ctx, `requeues ${requeues}`);
    if (surface > 3) flag('07', ctx, `surface_requeues ${surface}`);
    if (code === 'PCNX_TIMEOUT' && attempts > 2) flag('07', ctx, `timeout attempts ${attempts}`);
    if (state === 'waiting_sign_in' && (code !== 'SIGN_IN_REQUIRED' || !holdSince)) flag('04', ctx, 'waiting job without code or hold_since');
    if (state === 'waiting_sign_in' && !o.paused) flag('04', ctx, 'a sign-in wait with the queue unpaused');
    if (state === 'queued' && !o.paused && o.active === 0) flag('05', ctx, `queued ${tag} left behind an idle, unpaused queue`);
  }
  for (const [tag, n] of by) if (n > 1) flag('06', ctx, `${n} pending jobs for ${tag}`);
  if (o.paused !== (o.reason !== null)) flag('02', ctx, `paused ${o.paused} reason ${o.reason}`);
  if (o.row !== (o.reason === 'report_review')) flag('03', ctx, `row ${o.row} reason ${o.reason}`);
  if (o.auto && o.reason !== 'report_review') flag('03', ctx, 'auto-release flag without a review hold');
  if (o.flags.terminalChanged) flag('08', ctx, 'a terminal job changed');
  if (o.flags.resume && !['ok', 'busy'].includes(o.flags.resume)) flag('09', ctx, `resume ${o.flags.resume}`);
  if (o.flags.expireLeft) flag('10', ctx, `${o.flags.expireLeft} blocked jobs survived expiry`);
  // Positive control: the exploration must actually reach the interesting states, or a "proof" proves nothing.
  if (o.reason) coverage.add(`reason:${o.reason}`);
  if (o.auto) coverage.add('auto-release');
  for (const [, state, code] of o.jobs) coverage.add(`${state}:${code ?? '-'}`);
  return true;
}

before(async () => {
  dir = tempDir();
  result = await exploreReplay({
    make: () => new Harness(dir, SCRIPTS, {name: `x${++seq}.sqlite`, memory: MEMORY}),
    dispose: h => { h.close(); if (!MEMORY) for (const s of ['', '-wal', '-shm']) try { rmSync(h.file + s, {force: true}); } catch {} },
    perform: async (h, a) => {
      // Restart bookkeeping needs the pre-restart running set; it is checked here, on the real objects.
      await perform(h, a);
      if (a === 'restart') for (const id of h.runningBeforeRestart) {
        const j = h.store.job(id);
        const okRequeue = j.requeues === 1 && ['queued', 'running', 'complete', 'failed', 'waiting_sign_in'].includes(j.state);
        const okInterrupted = j.state === 'failed' && j.code === 'INTERRUPTED';
        if (j.filters.report === 'historical-eligibility' ? !okInterrupted : !(okRequeue || okInterrupted)) h.flags.restartBad = `${j.filters.start_date} ${j.state} ${j.code}`;
      }
    },
    observe,
    actions: () => ACTIONS,
    invariant: (o, ctx) => { if (o.flags.restartBad) flag('11', ctx, o.flags.restartBad); return check(o, ctx); },
    maxDepth: DEPTH, maxStates: 200000
  });
});
after(() => removeDir(dir));

const proved = id => {
  assert.ok(result.complete, `exploration incomplete: ${JSON.stringify(result)}`);
  const v = violations.get(id);
  assert.equal(v, undefined, v && `counterexample after ${JSON.stringify(v.path)}: ${v.why}`);
};
// Domain for INV-QUEUE-01..11: every sequence of up to DEPTH (default 3; deep run 5) actions over the 10-action alphabet
// above, on the real Queue + Store. States are deduplicated by the observed job table and queue flags; the number of
// distinct states and transitions is printed. Deep run: PCNX_PROOF_QUEUE_DEPTH=5.
test('exploration control: the bounded search reaches both hold kinds, auto-release, every terminal outcome and a restart interruption', () => {
  for (const c of ['reason:sign_in', 'reason:report_review', 'auto-release', 'waiting_sign_in:SIGN_IN_REQUIRED', 'complete:-',
    'failed:REPORT_DATE_REVIEW_REQUIRED', 'failed:INTERRUPTED', 'running:-', 'queued:-'])
    assert.ok(coverage.has(c), `not reached: ${c} (reached ${[...coverage].join(', ')})`);
});
test('INV-QUEUE-01 | PROVED-BOUNDED | every job is always in exactly one of queued, running, waiting_sign_in, complete, failed', () => {
  console.log(`[proof-queue] depth ${DEPTH}: ${result.states} states, ${result.transitions} transitions, complete ${result.complete}`);
  proved('01');
});
test('INV-QUEUE-02 | PROVED-BOUNDED | the queue is paused exactly when it has a pause reason (sign_in or report_review)', () => proved('02'));
test('INV-QUEUE-03 | PROVED-BOUNDED | the durable review-hold row exists exactly when the in-memory pause reason is report_review, across restarts; auto-release is only ever set on a review hold', () => proved('03'));
test('INV-QUEUE-04 | PROVED-BOUNDED | a job waiting for sign-in always carries SIGN_IN_REQUIRED and hold_since, and the queue is paused while it waits', () => proved('04'));
test('INV-QUEUE-05 | PROVED-BOUNDED | an unpaused queue with no active job never leaves a queued job behind, including after a restart', () => proved('05'));
test('INV-QUEUE-06 | PROVED-BOUNDED | identical requests coalesce: at most one non-terminal job exists per request key', () => proved('06'));
test('INV-QUEUE-07 | PROVED-BOUNDED | retries are bounded: at most one restart re-queue, at most MAX_SURFACE_REQUEUES (3) surface waits, at most 2 attempts for a PCNX_TIMEOUT', () => proved('07'));
test('INV-QUEUE-08 | PROVED-BOUNDED | a complete or failed job is never changed again (no action, restart, resume or expiry rewrites it)', () => proved('08'));
test('INV-QUEUE-09 | PROVED-BOUNDED | every hold has a release path: from every reachable state resume succeeds and clears pause, reason and durable row, or refuses only with BUSY while a job is active', () => proved('09'));
test('INV-QUEUE-10 | PROVED-BOUNDED | every wait is bounded: once the clock passes hold_wait_max_hours, expireWaiting leaves no job waiting for sign-in and no queued job behind a hold', () => proved('10'));
test('INV-QUEUE-11 | PROVED-BOUNDED | a restart never leaves a RUNNING job: each is re-queued once (catalog) or ends INTERRUPTED (historical eligibility and anything already re-queued)', () => proved('11'));
