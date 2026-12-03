// Bug properties for the export queue's scheduler (queue.mjs): parallel capacity and the exclusive barrier,
// coalescing and priority against a reference scheduler, preflight before browser acquisition, restart replay
// limits, saved-session restoration and per-attempt timing. Every property drives the REAL Queue and Store with
// random event traces and synthetic collaborators, and compares against a small reference model.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {Store, key} from './store.mjs';
import {Queue, requeueable} from './queue.mjs';
import {workerCount} from './browser-workers.mjs';
import {jobTiming} from './job-timing.mjs';
import {jobsRead} from './jobs-read.mjs';
import {settle, tick, tempDir, removeDir, censusFilters, iso, deferred, until, docs, slotPool, Harness, ReportError} from './prop-queue-support.mjs';

const dir = tempDir('pcnx-prop-queue-');
after(() => removeDir(dir));
const RUNS = n => Math.max(n, Number(process.env.PCNX_PROP_RUNS ?? n));
const eligibility = tag => ({report: 'historical-eligibility', start_date: `2026-11-${String(tag).padStart(2, '0')}`, end_date: '2026-11-30', programs: ['ALL']});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-180 / B-HIST-008: parallel reads, exclusive barrier, capacity held through cleanup, no replay.
const parEvent = fc.oneof(
  {weight: 3, arbitrary: fc.constant({t: 'read'})},
  {weight: 1, arbitrary: fc.constant({t: 'excl'})},
  {weight: 4, arbitrary: fc.record({t: fc.constant('step'), i: fc.nat(7), fail: fc.boolean()})},
  {weight: 1, arbitrary: fc.constant({t: 'pump'})}
);
test('B-DOC-180 B-HIST-008 | for every trace of read and exclusive submissions, body and cleanup completions in any order (some failing) and reentrant pumps, with 1..4 workers: held worker slots (body plus cleanup) never exceed the limit, no exclusive job overlaps a read or its cleanup, no read submitted while an exclusive job waits starts before it, every operation runs at most once, and once everything finishes every job has run exactly once', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 4}), fc.array(parEvent, {minLength: 1, maxLength: 30}), async (limit, events) => {
    const store = new Store(':memory:'), gates = [], calls = new Map(), startOrder = [], log = [], overlaps = [];
    let readsInBody = 0, exclInBody = 0;
    const pool = slotPool(limit, {cleanup: async id => { const d = deferred(); gates.push({kind: 'cleanup', id, d}); await d.promise; }});
    const owner = {status: async () => ({state: 'ready'}), close: async () => {}};
    const body = async (kind, id) => {
      calls.set(id, (calls.get(id) ?? 0) + 1); startOrder.push(id);
      // Recorded, not thrown: an assertion thrown here would only fail this job inside execute's catch.
      if (kind === 'excl') { if (readsInBody || pool.slots) overlaps.push(`exclusive beside ${readsInBody} read bodies and ${pool.slots} held slots`); exclInBody++; }
      else { if (exclInBody) overlaps.push('read beside an exclusive job'); readsInBody++; }
      const d = deferred(); gates.push({kind, id, d});
      try { return await d.promise; } finally { if (kind === 'excl') exclInBody--; else readsInBody--; }
    };
    const q = new Queue(store, owner, dir, (f, id) => body('excl', id), {workers: pool});
    q.documents = async (v, id) => body('read', id);
    const submitted = [];
    try {
      let n = 0;
      for (const e of events) {
        if (e.t === 'read' || e.t === 'excl') {
          const waitingExcl = submitted.filter(s => s.kind === 'excl' && store.job(s.id).state === 'queued').map(s => s.id);
          const j = q.submit(e.t === 'read' ? docs(`R${++n}`) : eligibility(++n));
          submitted.push({id: j.id, kind: e.t, after: waitingExcl});
        } else if (e.t === 'step' && gates.length) {
          const g = gates.splice(e.i % gates.length, 1)[0];
          // Reads fail with a retryable code (a parallel read is never replayed); an exclusive job with a final one (a serial
          // PCNX_TIMEOUT is retried once by design, queue.mjs:248).
          if (e.fail && g.kind !== 'cleanup') g.d.reject(g.kind === 'read' ? new ReportError('PCNX_TIMEOUT', 'synthetic', 504) : new ReportError('PCNX_ERROR_FINAL', 'synthetic', 502)); else g.d.resolve({});
        } else if (e.t === 'pump') { void q.pump(); void q.pump(); }
        await settle(4);
        assert.ok(pool.maxSlots <= limit, `slots ${pool.maxSlots} > ${limit}`);
        assert.deepEqual(overlaps, []);
      }
      for (let guard = 0; guard < 200 && (gates.length || store.count(['queued', 'running'])); guard++) { while (gates.length) gates.shift().d.resolve({}); await settle(4); }
      assert.equal(store.count(['queued', 'running']), 0, 'everything finished');
      assert.ok(pool.maxSlots <= limit);
      assert.deepEqual(overlaps, []);
      for (const s of submitted) {
        assert.equal(calls.get(s.id), 1, 'each submitted operation ran exactly once');
        for (const x of s.after) assert.ok(startOrder.indexOf(x) < startOrder.indexOf(s.id), 'a read passed a waiting exclusive job');
      }
      void log;
    } finally { q.closing = true; for (const g of gates) g.d.resolve({}); await settle(4); store.close(); }
  }), {numRuns: RUNS(200), examples: [
    [4, [{t: 'read'}, {t: 'read'}, {t: 'read'}, {t: 'read'}, {t: 'read'}, {t: 'pump'}, {t: 'pump'}, {t: 'step', i: 2, fail: false}]],
    [2, [{t: 'read'}, {t: 'excl'}, {t: 'read'}, {t: 'step', i: 0, fail: false}, {t: 'step', i: 0, fail: false}, {t: 'step', i: 0, fail: false}]],
    [1, [{t: 'read'}, {t: 'read'}, {t: 'step', i: 0, fail: false}, {t: 'pump'}, {t: 'step', i: 0, fail: false}]],
    [2, [{t: 'read'}, {t: 'step', i: 0, fail: true}]]
  ]});
});
test('B-DOC-180 | for every PCNX_BROWSER_WORKERS value, workerCount returns that number when it is exactly one of the digits 1..4 and otherwise refuses with INVALID_CONFIG', () => {
  fc.assert(fc.property(fc.oneof(fc.string({maxLength: 4}), fc.integer({min: -3, max: 8}), fc.double(), fc.constantFrom('0', '5', 'x', '02', '1e0', ' 2', '2 ', true, null)), v => {
    const ok = /^[1-4]$/.test(String(v));
    if (ok) assert.equal(workerCount(v), Number(v)); else assert.throws(() => workerCount(v), e => e.code === 'INVALID_CONFIG');
  }), {numRuns: RUNS(1000)});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-182 / B-DOC-183: submissions, coalescing and priority against a reference scheduler.
const RANK = {interactive: 0, operational: 1, backfill: 2};
const subEvent = fc.oneof(
  {weight: 3, arbitrary: fc.record({t: fc.constant('submit'), tag: fc.integer({min: 0, max: 4}), priority: fc.constantFrom('interactive', 'operational', 'backfill', 'backfill', 'urgent', undefined), ageMin: fc.constantFrom(0, 0, 1, 4, 6, 30), perm: fc.boolean()})},
  {weight: 2, arbitrary: fc.record({t: fc.constant('finish'), ok: fc.boolean()})}
);
const twoPrograms = ['ALPHA UNIT', 'BETA UNIT'];
test('B-DOC-182 B-DOC-183 | for every trace of submissions (identical requests with permuted fields and program order, five priorities incl. invalid ones, aged or fresh) and completions or failures, a job is created exactly when no identical request is pending, every coalesced caller gets the pending job id, a more urgent join promotes a queued job, an invalid priority creates nothing, at most one job runs, and the order in which jobs start equals a reference scheduler (aged over five minutes first in FIFO order, then by priority, then FIFO); a failed job never removes saved validated data', async () => {
  await fc.assert(fc.asyncProperty(fc.array(subEvent, {minLength: 1, maxLength: 25}), async events => {
    const store = new Store(':memory:'), started = [], gates = [];
    // A previously validated capture of tag 0 (failures must leave it in place).
    store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run('saved-0', 'census', key(censusFilters('0')), iso(Date.now() - 86400000), JSON.stringify({id: 'saved-0', report: 'census', filters: censusFilters('0'), generated_at: iso(Date.now() - 86400000)}));
    const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async (f, id) => { started.push(id); const d = deferred(); gates.push(d); return d.promise; }};
    const q = new Queue(store, runner, dir, async () => {});
    const m = {jobs: [], running: null, order: []}; // model: {id, tag, priority, created, state}
    const pick = () => {
      if (m.running) return;
      const cutoff = Date.now() - 300000, score = j => j.created <= cutoff ? -1 : RANK[j.priority];
      const queued = m.jobs.filter(j => j.state === 'queued');
      if (!queued.length) return;
      const next = queued.reduce((a, b) => score(b) < score(a) ? b : a);
      next.state = 'running'; m.running = next; m.order.push(next.id);
    };
    try {
      for (const e of events) {
        if (e.t === 'submit') {
          const base = censusFilters(String(e.tag));
          const f = e.tag < 2 ? {...base, programs: e.perm ? [...twoPrograms].reverse() : [...twoPrograms]} : base;
          const filters = e.perm ? Object.fromEntries(Object.entries(f).reverse()) : f;
          const opts = e.priority === undefined ? {} : {priority: e.priority};
          const pending = m.jobs.find(j => j.tag === e.tag && ['queued', 'running'].includes(j.state));
          if (e.priority === 'urgent') { assert.throws(() => q.submit(filters, 0, opts), x => x.code === 'INVALID_REQUEST'); assert.equal(store.jobs().length, m.jobs.length); continue; }
          const p = e.priority ?? 'interactive';
          const r = q.submit(filters, 0, opts);
          if (pending) {
            assert.equal(r.id, pending.id); assert.equal(r.reused, true);
            if (pending.state === 'queued' && RANK[p] < RANK[pending.priority]) pending.priority = p;
          } else {
            assert.notEqual(r.reused, true);
            const created = Date.now() - e.ageMin * 60000;
            store.save({...store.job(r.id), created_at: iso(created)});
            m.jobs.push({id: r.id, tag: e.tag, priority: p, created, state: 'queued'});
          }
          assert.equal(store.jobs().length, m.jobs.length, 'jobs created = submissions without a pending identical job');
        } else if (e.t === 'finish' && gates.length) {
          const d = gates.shift();
          if (e.ok) d.resolve({name: 'x.xlsx'}); else d.reject(new ReportError('PCNX_ERROR_FINAL', 'synthetic', 502));
          m.running.state = e.ok ? 'complete' : 'failed'; m.running = null;
        }
        await settle(6);
        pick();
        assert.deepEqual(started, m.order, 'start order differs from the reference scheduler');
        assert.ok(gates.length <= 1, 'two jobs running at once');
        for (const j of m.jobs) assert.equal(store.job(j.id).priority ?? 'interactive', j.priority);
      }
      assert.ok(store.batch('saved-0'), 'saved validated data survives failures');
    } finally { q.closing = true; for (const d of gates) d.resolve({}); await settle(4); store.close(); }
  }), {numRuns: RUNS(200), examples: [
    [[{t: 'submit', tag: 1, priority: 'backfill', ageMin: 0, perm: false}, {t: 'submit', tag: 2, priority: 'backfill', ageMin: 0, perm: false}, {t: 'submit', tag: 3, priority: 'operational', ageMin: 0, perm: false}, {t: 'submit', tag: 4, priority: undefined, ageMin: 0, perm: false}, {t: 'finish', ok: true}, {t: 'finish', ok: true}, {t: 'finish', ok: true}]],
    [[{t: 'submit', tag: 1, priority: 'interactive', ageMin: 0, perm: false}, {t: 'submit', tag: 2, priority: 'backfill', ageMin: 6, perm: false}, {t: 'submit', tag: 3, priority: 'interactive', ageMin: 0, perm: false}, {t: 'finish', ok: true}]],
    [[{t: 'submit', tag: 0, priority: 'interactive', ageMin: 0, perm: false}, {t: 'submit', tag: 1, priority: 'backfill', ageMin: 0, perm: false}, {t: 'submit', tag: 1, priority: 'interactive', ageMin: 0, perm: true}, {t: 'submit', tag: 2, priority: 'operational', ageMin: 0, perm: false}, {t: 'finish', ok: false}]],
    [[{t: 'submit', tag: 0, priority: 'urgent', ageMin: 0, perm: false}]]
  ]});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-181: saved-reference preflight comes before any browser acquisition, and a hold (or stop) that begins at any
// point of the preflight prevents the acquisition.
test('B-DOC-181 | for every preflight of n awaits that fails, or during which a review hold, a sign-in pause or a stop begins after any number of steps, no worker browser is acquired after that point; a failed preflight fails the job with its own code and a held job returns to the queue untouched', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 4}), fc.constantFrom('none', 'invalid', 'review', 'sign_in', 'closing'), fc.nat(5), async (n, what, at) => {
    const store = new Store(':memory:'), pool = slotPool(2), owner = {status: async () => ({state: 'ready'}), close: async () => {}};
    const q = new Queue(store, owner, dir, async () => {}, {workers: pool});
    let steps = 0, holdAt = -1, captured = 0, done = false;
    q.preflight = async () => { try {
      for (let i = 0; i <= n; i++) {
        if (i === Math.min(at, n) && what !== 'none' && what !== 'invalid' && holdAt < 0) {
          holdAt = pool.acquired.length;
          if (what === 'closing') q.closing = true; else q.startHold(what, {code: what === 'sign_in' ? 'SIGN_IN_REQUIRED' : 'WORKER_REVIEW_REQUIRED'});
        }
        if (i < n) { steps++; await tick(); }
      }
      if (what === 'invalid') throw new ReportError('SOURCE_CHANGED', 'synthetic saved-reference mismatch', 409);
    } finally { done = true; } };
    q.documents = async () => { captured++; return {}; };
    const j = q.submit(docs('P'));
    try {
      assert.ok(await until(() => done && !q.busy, 400), 'preflight ran and the job settled');
      await settle(3);
      const after = store.job(j.id);
      if (what === 'invalid') { assert.equal(after.state, 'failed'); assert.equal(after.code, 'SOURCE_CHANGED'); assert.equal(pool.acquired.length, 0); assert.equal(captured, 0); }
      else if (what === 'none') { assert.equal(after.state, 'complete'); assert.equal(pool.acquired.length, 1); }
      else { assert.equal(pool.acquired.length, holdAt, 'acquired after the hold began'); assert.equal(captured, 0); assert.equal(after.state, 'queued'); }
    } finally { q.closing = true; store.close(); }
  }), {numRuns: RUNS(200)});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-178: restart replay. Several jobs of every kind, each running job crashing at restarts.
const KINDS = {catalog: tag => censusFilters(tag), catalog2: tag => ({report: 'progress-note-status', start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx', tag}),
  eligibility: tag => ({report: 'historical-eligibility', start_date: tag, end_date: '2026-11-30', programs: ['ALL']}), documents: tag => ({...docs(tag)}), unknown: tag => ({report: 'not-a-report', start_date: tag, end_date: '2026-11-30', programs: ['ALL']})};
const REPLAYABLE = new Set(['catalog', 'catalog2']);
test('B-DOC-178 | for every trace of submissions of every job kind and service restarts (each running job crashing), a catalog export runs at most twice (one re-queue) and every other kind (historical inquiry, patient documents, unknown) at most once; a job running at a restart is re-queued exactly when it is a catalog export never re-queued before, and otherwise ends INTERRUPTED; requeueable agrees', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.record({t: fc.constant('submit'), kind: fc.constantFrom(...Object.keys(KINDS))}), fc.constant({t: 'restart'})), {minLength: 1, maxLength: 12}), async events => {
    const scripts = new Proxy({}, {get: () => ['hang']});
    const h = new Harness(dir, scripts, {memory: true});
    const docCalls = new Map();
    const wire = () => { h.queue.documents = async (f, id) => { docCalls.set(id, (docCalls.get(id) ?? 0) + 1); return new Promise(() => {}); }; };
    wire();
    const kinds = new Map();
    try {
      let n = 0;
      for (const e of events) {
        if (e.t === 'submit') { const f = KINDS[e.kind](`k${++n}`); const j = h.queue.submit(f); kinds.set(j.id, e.kind); }
        else {
          const running = h.store.jobs(['running']).map(j => ({...j}));
          h.restart(); wire();
          for (const r of running) {
            const a = h.store.job(r.id), replay = REPLAYABLE.has(kinds.get(r.id)) && !(r.requeues >= 1);
            assert.equal(requeueable(r), replay, `requeueable ${kinds.get(r.id)} requeues ${r.requeues}`);
            if (replay) { assert.equal(a.requeues, 1); assert.notEqual(a.code, 'INTERRUPTED'); }
            else { assert.equal(a.state, 'failed'); assert.equal(a.code, 'INTERRUPTED'); }
          }
        }
        await settle(6);
        for (const [id, kind] of kinds) {
          const runs = (h.runner.counts.get(id) ?? 0) + (docCalls.get(id) ?? 0);
          assert.ok(runs <= (REPLAYABLE.has(kind) ? 2 : 1), `${kind} ran ${runs} times`);
        }
      }
    } finally { h.close(); }
  }), {numRuns: RUNS(150), examples: [[[{t: 'submit', kind: 'catalog'}, {t: 'restart'}, {t: 'restart'}, {t: 'restart'}]], [[{t: 'submit', kind: 'eligibility'}, {t: 'restart'}]], [[{t: 'submit', kind: 'documents'}, {t: 'restart'}]]]});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-184: saved-session restoration without password sign-in.
test('B-DOC-184 | for every runner (status ready or not; canConnect true, false or absent; canAutoSignIn true, false or absent), a job starts exactly when status is ready or the connection capability allows it (canConnect, else the legacy canAutoSignIn); canAutoSignIn is never consulted when canConnect exists; a blocked job pauses the queue once and the SAME job completes after an explicit connection and resume; a restart while paused makes no further status or restore attempt', async () => {
  const cap = fc.constantFrom('absent', true, false);
  await fc.assert(fc.asyncProperty(fc.boolean(), cap, cap, fc.boolean(), async (ready0, canConnect, canAuto, restart) => {
    const store = new Store(':memory:');
    let ready = ready0, legacy = 0, statusCalls = 0, captured = 0;
    const runner = {close: async () => {}, status: async () => { statusCalls++; return {state: ready ? 'ready' : 'closed'}; }};
    if (canConnect !== 'absent') runner.canConnect = async () => canConnect;
    if (canAuto !== 'absent') runner.canAutoSignIn = async () => { legacy++; return canAuto; };
    let q = new Queue(store, runner, dir, async () => {});
    const docsFn = async () => { captured++; return {synthetic: true}; };
    q.documents = docsFn;
    try {
      const j = q.submit(docs('S'));
      const first = await q.wait(j.id, {timeoutMs: 2000});
      const allowed = ready0 || (canConnect !== 'absent' ? canConnect : canAuto === 'absent' ? false : canAuto);
      if (canConnect !== 'absent') assert.equal(legacy, 0, 'password capability consulted although session capability exists');
      assert.equal(first.state, allowed ? 'complete' : 'waiting_sign_in');
      assert.equal(captured, allowed ? 1 : 0);
      if (allowed) return;
      assert.equal(q.paused, true); assert.equal(q.pauseReason, 'sign_in');
      if (restart) {
        q.closing = true; delete store.reviewHold;
        const before = statusCalls;
        q = new Queue(store, runner, dir, async () => {}); q.documents = docsFn;
        const other = q.submit(docs('T'));
        await q.pump(); await settle(4);
        assert.equal(statusCalls, before, 'restart re-attempted restoration while paused');
        assert.equal(store.job(other.id).state, 'queued'); assert.equal(q.paused, true);
      }
      ready = true; q.resume();
      const done = await q.wait(j.id, {timeoutMs: 2000});
      assert.equal(done.id, j.id); assert.equal(done.state, 'complete'); assert.equal(captured, 1);
    } finally { q.closing = true; await settle(2); store.close(); }
  }), {numRuns: RUNS(200)});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-145: diagnostics and timings belong to the current attempt.
const metricDict = fc.dictionary(fc.constantFrom('preflight_ms', 'chart_navigation_ms', 'report_render_ms', 'waiting_ms', 'chart_ready', 'attempt', 'token', 'narrative', 'patient_search_ms'),
  fc.oneof(fc.nat(100000), fc.boolean(), fc.constantFrom(-1, NaN, Infinity, 1.5, 'PRIVATE-000999', 2 ** 60)), {maxKeys: 5});
test('B-DOC-145 | for every sequence of attempts of one job (each reporting random timing updates, some private or malformed, then failing with a retryable error, waiting for sign-in, or succeeding), the stored timing holds exactly the whitelisted metrics of the latest attempt plus its attempt number, started_at stays the first attempt\'s start, last_started_at is the latest, and the compact job read returns the same whitelisted timing with nothing private', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({updates: fc.array(metricDict, {maxLength: 3}), outcome: fc.constantFrom('error', 'signin', 'ok')}), {minLength: 1, maxLength: 5}).map(a => [...a.slice(0, -1), {...a.at(-1), outcome: a.at(-1).outcome === 'signin' ? 'ok' : a.at(-1).outcome}]), async attempts => {
    const store = new Store(':memory:');
    let run = 0;
    const starts = [];
    const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: async (f, id, update) => {
      const a = attempts[Math.min(run, attempts.length - 1)]; run++;
      starts.push(store.job(id).last_started_at);
      for (const u of a.updates) update('synthetic step', u);
      if (a.outcome === 'error') throw new ReportError('PCNX_ERROR', 'synthetic', 502);
      if (a.outcome === 'signin') throw new ReportError('SIGN_IN_REQUIRED', 'synthetic', 409);
      return {name: 'x.xlsx'};
    }};
    const q = new Queue(store, runner, dir, async () => {});
    try {
      const j = q.submit(censusFilters('T'));
      // Model: walk the attempts the way execute does (PCNX_ERROR retried while attempts < 2; sign-in waits, then resumes).
      let count = 0, last = null;
      for (let guard = 0; guard < 12; guard++) {
        const now = await q.wait(j.id, {timeoutMs: 2000});
        if (now.state !== 'waiting_sign_in') break;
        q.resume(); await settle(2);
      }
      const done = store.job(j.id);
      for (let i = 0, attemptsN = 0; ; i++) {
        const a = attempts[Math.min(i, attempts.length - 1)]; attemptsN++; count = attemptsN; last = a;
        if (a.outcome === 'error' && attemptsN < 2) continue;
        if (a.outcome === 'signin') continue;
        break;
      }
      assert.equal(run, count, 'number of attempts');
      const want = Object.assign({attempt: count}, ...last.updates.map(u => jobTiming(u)), {attempt: count});
      assert.deepEqual(done.performance, want, 'timing is the latest attempt\'s');
      assert.equal(done.started_at, starts[0], 'started_at stays the first start');
      assert.equal(done.last_started_at, starts.at(-1));
      const compact = jobsRead(store, {ids: [j.id]}).jobs[0];
      assert.deepEqual(compact.performance, jobTiming(done.performance));
      assert.ok(!JSON.stringify(compact).includes('PRIVATE-000999'));
    } finally { q.closing = true; store.close(); }
  }), {numRuns: RUNS(200), examples: [
    [[{updates: [{chart_navigation_ms: 9000, chart_ready: false}], outcome: 'error'}, {updates: [{preflight_ms: 2}], outcome: 'ok'}]],
    [[{updates: [{preflight_ms: 99}], outcome: 'signin'}, {updates: [{preflight_ms: 2}], outcome: 'ok'}]]
  ]});
});
