// Bug properties for the bounded transports: the workflow bridge (workflow-bridge.mjs, fake worker process, no Python) and
// the comparison worker thread (comparison-worker.mjs, a real worker_threads Worker over a temporary SQLite store).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp, rm} from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import {Store} from './store.mjs';
import {WorkflowBridge} from './workflow-bridge.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {fc} from './prop.mjs';
import {seedBatch, runs} from './prop-store-support.mjs';

const fakeChild = onWrite => {
  const child = {h: {}, killed: false, stdout: new PassThrough(), stderr: {resume() {}},
    stdin: {write: s => onWrite(JSON.parse(s)), on() {}}, on(ev, fn) { child.h[ev] = fn; return child; }, kill() { child.killed = true; }};
  return child;
};
const tick = () => new Promise(r => setImmediate(r));

// B-DOC-274: every reply carries the id of the request it answers; a request may only ever be resolved with the reply made
// for it. Worker scripts mix answers, late answers for abandoned requests, stale answers for settled requests, timeouts with
// the worker alive or silent, deadlines of queued requests, garbage and exits. Timers are driven by hand (deadlines far away).
const T = 2e9;
const stepArb = fc.constantFrom('req-start', 'req-read', 'req-resume', 'ready', 'ok', 'error', 'late', 'stale', 'timeout-alive', 'timeout-silent', 'timeout-queued', 'garbage', 'exit');
test('B-DOC-274 | no workflow request is ever resolved with a reply produced for another request, and every request settles exactly once', async () => {
  let resolvedTotal = 0, lateTotal = 0;
  await fc.assert(fc.asyncProperty(fc.array(stepArb, {minLength: 1, maxLength: 30}), async steps => {
    const sent = [], b = new WorkflowBridge('C:\\fake\\workflow.json', {python: 'C:\\fake\\python.exe', worker: 'C:\\fake\\w.py'}, {timeoutMs: T, resumeCapMs: T, maxPending: 4, launch: () => fakeChild(m => sent.push(m.id))});
    const reqs = [], settledIds = [];
    try {
      for (const st of steps) {
        if (st.startsWith('req-')) {
          const action = st.slice(4), v = action === 'start' ? {action, key: `k${reqs.length}`, parameters: {n: reqs.length}} : {action, run_id: `00${reqs.length + 1}`};
          const q = {action, item: null, settles: 0, value: undefined};
          const p = b.request(v); q.item = b.pending.at(-1) && !reqs.some(x => x.item === b.pending.at(-1)) ? b.pending.at(-1) : null;
          p.then(val => { q.settles++; q.value = val; resolvedTotal++; if (q.item) settledIds.push(q.item.id); }, () => { q.settles++; if (q.item) settledIds.push(q.item.id); });
          reqs.push(q);
        } else if (st === 'ready' && b.child && !b.ready) b.receive(JSON.stringify({state: 'ready', protocol: 1}));
        else if (st === 'ok' && b.current) b.receive(JSON.stringify({id: b.current.id, result: {for: b.current.id}}));
        else if (st === 'error' && b.current) b.receive(JSON.stringify({id: b.current.id, error: {code: 'INTERNAL'}}));
        else if (st === 'late' && b.abandoned.size) { lateTotal++; const id = [...b.abandoned][0]; b.receive(JSON.stringify({id, result: {for: id}})); }
        else if (st === 'stale' && settledIds.length && b.ready) { const id = settledIds.at(-1); b.receive(JSON.stringify({id, result: {for: id}})); }
        else if (st === 'timeout-alive' && b.current) { b.lastOutput = Date.now(); b.timedOut(b.current); }
        else if (st === 'timeout-silent' && b.current) { b.lastOutput = Date.now() - T - 1000; b.timedOut(b.current); }
        else if (st === 'timeout-queued' && b.pending.length && b.pending.at(-1) !== b.current) b.timedOut(b.pending.at(-1));
        else if (st === 'garbage' && b.child) b.receive('not json');
        else if (st === 'exit' && b.child) b.child.h.exit();
        await tick();
        for (const q of reqs) {
          assert.ok(q.settles <= 1);
          if (q.settles && q.value !== undefined) assert.deepStrictEqual(q.value, {for: q.item.id}, 'resolved with its own reply');
        }
      }
    } finally {
      await b.close(); await tick();
      for (const q of reqs) { clearTimeout(q.item?.timer); assert.equal(q.settles, 1, `${q.action} settled exactly once`); }
    }
  }), {numRuns: runs(300), examples: [[['req-start', 'req-read', 'ready', 'timeout-alive', 'late', 'ok']]]});
  assert.ok(resolvedTotal > 0 && lateTotal > 0, `exercised: ${resolvedTotal} resolved, ${lateTotal} late replies`);
});

// B-DOC-095: for any termination point of the comparison worker, a request either completes with exactly the direct
// in-process result or fails retryably (SOURCE_READ_FAILED); a retry then completes with the direct result on a replacement.
test('B-DOC-095 | a comparison on the worker either returns exactly the in-process result or fails retryably, whenever the worker is terminated, and the retry succeeds on a fresh worker', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-prop-store-')), file = path.join(dir, 'reports.sqlite'), s = new Store(file);
  const cols = ['Patient ID', 'S'], rows = n => Array.from({length: n}, (_, i) => ({patid: String(i % 37).padStart(i % 3 + 1, '0'), d: {'Patient ID': String(i % 37).padStart(i % 3 + 1, '0'), S: `v${i % 5}`}}));
  seedBatch(s, 'A', rows(400), {columns: cols}); seedBatch(s, 'B', rows(380).map(r => ({...r, d: {...r.d, S: r.d.S + 'x'}})), {columns: cols});
  const cw = new ComparisonWorker(file, {timeoutMs: 4000});
  t.after(async () => { await cw.close(); s.close(); await rm(dir, {recursive: true, force: true, maxRetries: 5}); });
  const v = {domain: 'admissions', before_snapshot_id: 'A', after_snapshot_id: 'B', limit: 50};
  const direct = JSON.parse(JSON.stringify(snapshotChanges(s, v)));
  let failedOnce = 0;
  await fc.assert(fc.asyncProperty(fc.integer({min: -1, max: 60}), fc.constantFrom('terminate', 'none'), async (delay, how) => {
    const p = cw.request(v);
    let timer;
    if (how === 'terminate') { if (delay < 0) cw.worker?.terminate(); else timer = setTimeout(() => cw.worker?.terminate(), delay); }
    let out; try { out = await p; } catch (e) { out = e; }
    clearTimeout(timer);
    if (out instanceof Error) { assert.equal(out.code, 'SOURCE_READ_FAILED'); failedOnce++; }
    else assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), direct);
    await new Promise(r => setTimeout(r, 70)); // let a late terminate land before the retry
    const retry = await cw.request(v);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(retry)), direct);
  }), {numRuns: runs(10), examples: [[-1, 'terminate'], [0, 'terminate']]});
  assert.ok(failedOnce > 0, 'at least one termination interrupted a request');
});
