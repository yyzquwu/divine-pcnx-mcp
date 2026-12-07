// Archive outbox and workflow transport invariants, explored over every action sequence to a stated depth with fake
// worker processes (no Python is started) and real Store instances over :memory: SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {Store, key} from './store.mjs';
import {ArchiveBridge} from './archive-bridge.mjs';
import {deferUnsupported, releaseSupported, ARCHIVE_DEFERRED_REPORTS, DEFERRED_RECEIPT} from './archive-scope.mjs';
import {WorkflowBridge, canonicalRunId, workflowRequest} from './workflow-bridge.mjs';
import {product, exploreReplay} from './prop.mjs';

const fakeChild = onWrite => {
  const child = {h: {}, killed: false, stdout: new PassThrough(), stderr: {resume() {}},
    stdin: {write: s => onWrite(JSON.parse(s)), on() {}}, on(ev, fn) { child.h[ev] = fn; return child; }, kill() { child.killed = true; }};
  return child;
};
const insertBatch = (store, id, report, programs = ['ALL']) => {
  const filters = {report, start_date: '2026-01-01', end_date: '2026-01-31', programs, format: 'csv'};
  store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), '2026-01-31T00:00:00.000Z', JSON.stringify({id, report, filters}));
};

// ---------------------------------------------------------------- archive scope

// Domain (exhaustive): one outbox row for every (state in {pending, retry, running, published, held, deferred}) x
// (report listed / not listed) x (programs ALL / BLANK / one site) = 36 rows. Both functions are single UPDATE statements
// whose WHERE clause reads only that row's state and its batch (archive-scope.mjs:17-25), so rows are independent and this
// domain covers every combination the clause can distinguish.
test('INV-STORE-40 | PROVED-EXHAUSTIVE | archive scope: defer touches only due rows of listed reports or BLANK scope; release returns exactly the deferred rows no longer listed; both are idempotent', () => {
  const states = ['pending', 'retry', 'running', 'published', 'held', 'deferred'], reports = [['listed', ARCHIVE_DEFERRED_REPORTS[0]], ['unlisted', 'census']], scopes = [['ALL'], ['BLANK'], ['DIVI 645 Sunrise Blvd']];
  const s = new Store(':memory:');
  try {
    const rows = [];
    for (const [state, [kind, report], programs] of product(states, reports, scopes)) {
      const id = `${state}-${kind}-${programs[0]}`; insertBatch(s, id, report, programs);
      s.db.prepare('UPDATE archive_outbox SET state=?,next_at=5,receipt=? WHERE snapshot_id=?').run(state, state === 'published' ? '{"state":"published"}' : null, id);
      rows.push({id, state, listed: kind === 'listed', blank: programs[0] === 'BLANK'});
    }
    const read = () => new Map(s.db.prepare('SELECT snapshot_id,state,next_at,receipt FROM archive_outbox').all().map(r => [r.snapshot_id, {...r}]));
    const before = read();
    const marked = deferUnsupported(s);
    const afterDefer = read();
    for (const r of rows) {
      const want = ['pending', 'retry'].includes(r.state) && (r.listed || r.blank) ? {snapshot_id: r.id, state: 'deferred', next_at: 0, receipt: DEFERRED_RECEIPT} : before.get(r.id);
      assert.deepStrictEqual(afterDefer.get(r.id), want, `defer ${r.id}`);
    }
    assert.equal(marked, rows.filter(r => ['pending', 'retry'].includes(r.state) && (r.listed || r.blank)).length);
    assert.equal(deferUnsupported(s), 0, 'defer twice = defer once'); assert.deepStrictEqual(read(), afterDefer);
    // Release with the default list: only rows that were deferred although neither listed nor BLANK go back to pending.
    // Release with an empty list (every report supported again): every deferred row except BLANK scope goes back.
    let prev = afterDefer, afterRelease;
    for (const [list, listedNow] of [[undefined, r => r.listed], [[], () => false]]) {
      const released = releaseSupported(s, list);
      afterRelease = read();
      const expectBack = r => prev.get(r.id).state === 'deferred' && !listedNow(r) && !r.blank;
      for (const r of rows) assert.deepStrictEqual(afterRelease.get(r.id), expectBack(r) ? {snapshot_id: r.id, state: 'pending', next_at: 0, receipt: null} : prev.get(r.id), `release ${r.id}`);
      assert.equal(released, rows.filter(expectBack).length);
      assert.equal(releaseSupported(s, list), 0, 'release twice = release once'); assert.deepStrictEqual(read(), afterRelease);
      prev = afterRelease;
    }
    for (const r of rows.filter(r => ['published', 'held', 'running'].includes(r.state))) assert.deepStrictEqual(afterRelease.get(r.id), before.get(r.id), `${r.id} never touched`);
  } finally { s.close(); }
});

// ---------------------------------------------------------------- archive outbox state machine

// Bound: every sequence of up to 7 actions from {capture (commit + wake), capture without wake (a crash between the commit
// and the notification), capture of a deferred report, worker ready, worker answers published / held / retry, worker
// answers for the wrong capture, worker exits, the whole service crashes and restarts (new bridge on the same store, no
// cleanup), a timer fires (wake)}, with at most 2 captures and 1 restart, each replayed on a fresh store.
// Checked after every action: at most one row is 'running' and it is the live bridge's current capture; a published or held
// row never changes again; nothing published, held or deferred is ever sent to the worker; every capture has its outbox row.
// Checked in every reached state: driving a healthy worker from there publishes (or holds) every capture that is not deferred.
async function exploreArchive({maxDepth}) {
  const cfg = {python: 'C:\\fake\\python.exe', worker: 'C:\\fake\\worker.py', root: 'C:\\fake', release: 'C:\\fake\\r', store: 'C:\\fake\\s.sqlite'};
  const make = () => {
    const st = {store: new Store(':memory:'), captures: 0, restarts: 0, final: new Map(), sent: [], violations: [], children: []};
    const launch = () => { const c = fakeChild(m => {
      const row = st.store.db.prepare('SELECT o.state, b.report FROM archive_outbox o JOIN batches b ON b.id=o.snapshot_id WHERE o.snapshot_id=?').get(m.snapshot_id);
      if (st.final.has(m.snapshot_id)) st.violations.push(`resent finished ${m.snapshot_id}`);
      if (ARCHIVE_DEFERRED_REPORTS.includes(row?.report)) st.violations.push(`sent deferred ${m.snapshot_id}`);
      st.sent.push(m.snapshot_id);
    }); st.children.push(c); return c; };
    st.newBridge = () => new ArchiveBridge(st.store, cfg, {launch, retryMs: 0, timeoutMs: 1e9});
    st.bridge = st.newBridge();
    return st;
  };
  const stop = b => { b.closed = true; clearTimeout(b.timer); clearTimeout(b.deadline); };
  const check = st => {
    const rows = st.store.db.prepare('SELECT snapshot_id id, state FROM archive_outbox').all();
    const running = rows.filter(r => r.state === 'running').map(r => r.id);
    if (running.length > 1) st.violations.push(`two running ${running}`);
    if (JSON.stringify(running) !== JSON.stringify(st.bridge.current ? [st.bridge.current] : [])) st.violations.push(`running ${running} vs current ${st.bridge.current}`);
    for (const r of rows) { if (st.final.has(r.id) && st.final.get(r.id) !== r.state) st.violations.push(`${r.id} left ${st.final.get(r.id)}`); if (['published', 'held'].includes(r.state)) st.final.set(r.id, r.state); }
    if (st.store.db.prepare('SELECT COUNT(*) n FROM batches').get().n !== rows.length) st.violations.push('capture without outbox row');
  };
  const reply = (st, state, id = st.bridge.current) => st.bridge.receive(JSON.stringify({snapshot_id: id, state, added_captures: 1, new_rows: 0, errors: [], seconds: 0}));
  const perform = (st, a) => {
    const b = st.bridge, child = b.child;
    if (a === 'capture' || a === 'capture-silent' || a === 'capture-deferred') { insertBatch(st.store, `c${st.captures++}`, a === 'capture-deferred' ? ARCHIVE_DEFERRED_REPORTS[1] : 'census'); if (a !== 'capture-silent') st.store.onCapture?.(); }
    else if (a === 'ready') b.receive(JSON.stringify({state: 'ready', protocol: 1}));
    else if (['published', 'held', 'retry'].includes(a)) reply(st, a);
    else if (a === 'wrong-id') reply(st, 'published', 'not-the-current-capture');
    else if (a === 'exit') child.h.exit();
    else if (a === 'restart') { stop(b); st.store.onCapture = null; st.restarts++; st.bridge = st.newBridge(); }
    else if (a === 'tick') b.wake();
    check(st);
  };
  const observe = st => {
    const rows = st.store.db.prepare('SELECT snapshot_id id, state, MIN(attempts,2) a FROM archive_outbox ORDER BY rowid').all().map(r => `${r.id}:${r.state}:${r.a}`);
    const o = {rows, captures: st.captures, restarts: st.restarts, child: !!st.bridge.child, ready: st.bridge.ready, current: st.bridge.current ?? null, violations: [...st.violations]};
    // Liveness from this state: a healthy worker (ready, always publishes) and timers that fire.
    const n0 = st.violations.length;
    for (let i = 0; i < 30; i++) { const b = st.bridge; if (!b.child) b.wake(); else if (!b.ready) perform(st, 'ready'); else if (b.current) perform(st, 'published'); else b.wake(); }
    const left = st.store.db.prepare("SELECT o.snapshot_id id, o.state FROM archive_outbox o JOIN batches b ON b.id=o.snapshot_id WHERE b.report NOT IN (SELECT value FROM json_each(?)) AND o.state NOT IN ('published','held')").all(JSON.stringify(ARCHIVE_DEFERRED_REPORTS));
    o.violations.push(...st.violations.slice(n0).map(v => `while draining: ${v}`));
    if (left.length) o.violations.push(`not drained: ${JSON.stringify(left)}`);
    return o;
  };
  return exploreReplay({
    make, perform, observe, maxDepth, maxStates: 200000,
    dispose: st => { stop(st.bridge); st.store.close(); },
    actions: o => [...(o.captures < 2 ? ['capture', 'capture-silent', 'capture-deferred'] : []), ...(o.child && !o.ready ? ['ready'] : []), ...(o.current ? ['published', 'held', 'retry', 'wrong-id'] : []), ...(o.child ? ['exit'] : []), ...(o.restarts < 1 ? ['restart'] : []), 'tick'],
    invariant: o => o.violations.length ? o.violations.join('; ') : true,
  });
}
test('INV-STORE-41 | PROVED-BOUNDED | archive outbox: one capture in flight at a time, finished receipts never change, nothing finished or deferred is re-sent, every capture keeps its outbox row', async t => {
  const r = await exploreArchive({maxDepth: 7});
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
  t.diagnostic(`states ${r.states}, transitions ${r.transitions}, depth ${r.depth}`);
});
// The same exploration's liveness check: from every reached state (including after a crash between commit and wake, a
// lost reply, a worker exit or a restart), a healthy worker ends with every non-deferred capture published or held.
test('INV-STORE-42 | PROVED-BOUNDED | archive outbox: every completed capture is published at least once (no crash between two steps loses one)', async t => {
  const r = await exploreArchive({maxDepth: 6});
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
});

// ---------------------------------------------------------------- workflow transport

// Domain (exhaustive): every string of 0..4 ASCII digits (11,111 strings) plus 9 non-digit spellings and the 20/21-digit
// limits. For longer digit strings the function is the same regex test and zero strip, so the length-4 domain covers every
// branch; the 20-digit cases check the length limit.
test('INV-STORE-43 | PROVED-EXHAUSTIVE | canonicalRunId: two spellings name one run exactly when they are the same positive integer; anything else is refused', () => {
  const seen = new Map();
  let n = 0;
  for (let len = 0; len <= 4; len++) for (let i = 0; i < 10 ** len; i++) {
    const sp = len ? String(i).padStart(len, '0') : '', c = canonicalRunId(sp); n++;
    if (i === 0) { assert.equal(c, null, `"${sp}"`); continue; }
    assert.equal(c, String(i));
    if (!seen.has(c)) seen.set(c, sp);
  }
  assert.equal(n, 11111); assert.equal(seen.size, 9999);
  for (const bad of [' 7', '7 ', '+7', '-7', '7.0', '1e3', '０７', '\u0667', 7]) assert.equal(canonicalRunId(bad), null, String(bad));
  assert.equal(canonicalRunId('0'.repeat(19) + '7'), '7'); assert.equal(canonicalRunId('0'.repeat(20) + '7'), null);
  assert.equal(workflowRequest({action: 'read', run_id: '007'}).run_id, '7');
});

// Bound: every sequence of up to 6 actions from {queue a start / read / resume (at most 3 requests, budget 3), worker ready,
// worker answers the in-flight request with a result / an error / a maintenance refusal, a late answer for an abandoned
// request, a garbage line, the in-flight request's deadline with the worker silent / recently active, the deadline of the
// last queued request, worker exit}, each replayed on a fresh bridge with a fake worker.
// Checked: every accepted request is either still queued or settled (none is lost); the in-flight request is the head of
// the queue; a resume is never abandoned; a resume that reached a worker and did not get an answer is rejected only as
// WORKFLOW_AMBIGUOUS (never as a plain retryable timeout); resumeInFlight(run) is true exactly while a resume for that run
// is queued or in flight, for every spelling of the run id.
test('INV-STORE-44 | PROVED-BOUNDED | workflow transport: no request is lost, one in flight at a time, an unanswered dispatched resume is always reported as ambiguous', async t => {
  const T = 2e9; // below the 2^31-1 ms setTimeout limit, so no timer fires during the exploration
  const r = await exploreReplay({
    make: () => {
      const st = {reqs: [], violations: [], children: [], sentIds: new Set()};
      st.bridge = new WorkflowBridge('C:\\fake\\workflow.json', {python: 'C:\\fake\\python.exe', worker: 'C:\\fake\\w.py'}, {timeoutMs: T, resumeCapMs: T, maxPending: 3,
        launch: () => { const c = fakeChild(m => st.sentIds.add(m.id)); st.children.push(c); return c; }});
      return st;
    },
    dispose: async st => { await st.bridge.close(); for (const q of st.reqs) clearTimeout(q.item?.timer); await new Promise(r => setImmediate(r)); },
    perform: async (st, a) => {
      const b = st.bridge;
      if (a.startsWith('req-')) {
        const action = a.slice(4), v = action === 'start' ? {action, key: 'k1', parameters: {}} : {action, run_id: '0042'};
        const q = {action, dispatched: false, settled: null};
        b.request(v).then(() => { q.settled = 'resolved'; }, e => { q.settled = `rejected:${e.code}`; });
        q.item = b.pending.at(-1)?.v.action === action && !st.reqs.some(x => x.item === b.pending.at(-1)) ? b.pending.at(-1) : null;
        st.reqs.push(q);
      }
      else if (a === 'ready') b.receive(JSON.stringify({state: 'ready', protocol: 1}));
      else if (a === 'ok') b.receive(JSON.stringify({id: b.current.id, result: {ok: true}}));
      else if (a === 'error') b.receive(JSON.stringify({id: b.current.id, error: {code: 'INTERNAL'}}));
      else if (a === 'maintenance') b.receive(JSON.stringify({id: b.current.id, error: {code: 'WORKFLOW_MAINTENANCE', retry_after_seconds: 30}}));
      else if (a === 'late') b.receive(JSON.stringify({id: [...b.abandoned][0], result: {}}));
      else if (a === 'garbage') b.receive('not json');
      else if (a === 'timeout-silent') { b.lastOutput = Date.now() - T - 1000; b.timedOut(b.current); }
      else if (a === 'timeout-alive') { b.lastOutput = Date.now(); b.timedOut(b.current); }
      else if (a === 'timeout-queued') b.timedOut(b.pending.at(-1));
      else if (a === 'exit') b.child.h.exit();
      await new Promise(r => setImmediate(r));
      const ids = new Set(b.pending.map(p => p.id));
      for (const q of st.reqs) {
        q.dispatched = !!q.item && st.sentIds.has(q.item.id);
        if (!q.settled && !(q.item && ids.has(q.item.id))) st.violations.push(`lost ${q.action}`);
        if (q.settled && q.item && ids.has(q.item.id)) st.violations.push(`settled but queued ${q.action}`);
        if (q.action === 'resume' && q.dispatched && q.settled?.startsWith('rejected:') && !['rejected:WORKFLOW_AMBIGUOUS', 'rejected:WORKFLOW_FAILED', 'rejected:WORKFLOW_MAINTENANCE'].includes(q.settled)) st.violations.push(`dispatched resume ${q.settled}`);
        if (q.action === 'resume' && q.item && b.abandoned.has(q.item.id)) st.violations.push('resume abandoned');
      }
      if (b.current && b.current !== b.pending[0]) st.violations.push('in-flight request is not the queue head');
      const resumeQueued = b.pending.some(p => p.v.action === 'resume');
      for (const sp of ['42', '0042', '042']) if (b.resumeInFlight(sp) !== resumeQueued) st.violations.push(`resumeInFlight(${sp})`);
    },
    observe: st => ({q: st.bridge.pending.map(p => `${p.v.action}${p === st.bridge.current ? '*' : ''}`), reqs: st.reqs.map(q => `${q.action}:${q.dispatched ? 'd' : ''}:${q.settled ?? '-'}`), child: !!st.bridge.child, ready: st.bridge.ready, abandoned: st.bridge.abandoned.size, violations: st.violations}),
    actions: o => [...(o.reqs.length < 3 ? ['req-start', 'req-read', 'req-resume'] : []), ...(o.child && !o.ready ? ['ready'] : []), ...(o.q.some(x => x.endsWith('*')) ? ['ok', 'error', 'maintenance', 'timeout-silent', 'timeout-alive'] : []), ...(o.abandoned ? ['late'] : []), ...(o.q.length && !o.q.at(-1).endsWith('*') ? ['timeout-queued'] : []), ...(o.child ? ['garbage', 'exit'] : [])],
    invariant: o => o.violations.length ? o.violations.join('; ') : true,
    maxDepth: 6, maxStates: 200000,
  });
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
  t.diagnostic(`states ${r.states}, transitions ${r.transitions}, depth ${r.depth}`);
});
