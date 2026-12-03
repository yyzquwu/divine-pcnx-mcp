// Support for proof-queue*.test.mjs (invariants of queue.mjs, hold-policy.mjs and their helpers).
// Development-only. Builds a REAL Queue over a REAL Store (a temporary SQLite file) with scripted, synthetic
// PCNX outcomes. Nothing here starts a browser, touches the network or reads patient data.
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {mainSurface} from './hold-policy.mjs';

export const tick = () => new Promise(r => setImmediate(r));
// Every fake collaborator resolves on the next turn, so a fixed number of turns drains the queue completely.
export async function settle(n = 40) { for (let i = 0; i < n; i++) await tick(); }

export function tempDir(label = 'pcnx-proof-queue-') { return mkdtempSync(path.join(tmpdir(), label)); }
export function removeDir(dir) { try { rmSync(dir, {recursive: true, force: true}); } catch {} }

// Synthetic filters: start_date is the job's tag; the tag selects its scripted outcomes.
export const censusFilters = tag => ({report: 'census', start_date: tag, end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'});

export function outcomeError(kind) {
  if (kind === 'signin') return new ReportError('SIGN_IN_REQUIRED', 'synthetic sign-in', 409);
  if (kind === 'surface') return mainSurface(new ReportError('UNEXPECTED_OPEN_FORM', 'synthetic surface', 409));
  if (kind === 'review') return new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'synthetic review', 409);
  if (kind === 'timeout') return new ReportError('PCNX_TIMEOUT', 'synthetic timeout', 504);
  if (kind === 'fail') return new ReportError('PCNX_ERROR_FINAL', 'synthetic failure', 502);
  return null;
}

// A synthetic PCNX: the n-th attempt of a job gets the n-th outcome of its tag's script (the last one repeats).
// 'hang' never settles (a crash mid-run is then a restart while the job is RUNNING).
export function scriptedRunner(scripts) {
  const counts = new Map();
  const next = (filters, id) => {
    const s = scripts[filters.start_date] ?? ['ok'];
    const n = counts.get(id) ?? 0; counts.set(id, n + 1);
    return s[Math.min(n, s.length - 1)];
  };
  const act = async (filters, id) => {
    const o = next(filters, id);
    if (o === 'hang') return new Promise(() => {});
    const e = outcomeError(o);
    if (e) throw e;
    return {name: 'synthetic.xlsx'};
  };
  return {counts, status: async () => ({state: 'ready'}), canConnect: async () => true, close: async () => {},
    run: (filters, id) => act(filters, id), inquiry: (filters, id) => act(filters, id)};
}

// One "process": a Store on a file plus a Queue. restart() abandons the old process (as a crash would) and
// opens a new Store and Queue on the same file, so only what is durable survives.
export class Harness {
  // memory: true keeps one in-memory database for speed. A restart then keeps the database connection and clears the
  // Store's only in-memory hold field (reviewHold) as a new process would; the file mode reopens the file for real.
  constructor(dir, scripts, {name = 'q.sqlite', alerts = {}, memory = false} = {}) {
    this.file = path.join(dir, name); this.dir = dir; this.alerts = alerts; this.memory = memory;
    this.runner = scriptedRunner(scripts);
    this.open();
  }
  open() {
    if (this.memory && this.store) { delete this.store.reviewHold; this.store.stmts.clear(); }
    else this.store = new Store(this.memory ? ':memory:' : this.file);
    this.queue = new Queue(this.store, this.runner, this.dir, (f, id) => this.runner.inquiry(f, id), {alerts: this.alerts});
    const q = this.queue;
    setImmediate(() => q.pump());       // as createServer does after constructing the Queue (server.mjs:734)
  }
  restart() {
    this.queue.closing = true;          // the old process is gone: none of its timers may act any more
    if (!this.memory) try { this.store.close(); } catch {}
    this.open();
  }
  close() { this.queue.closing = true; try { this.store.close(); } catch {} }
}
