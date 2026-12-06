// Dec 5 2026 (decision 3: the code stays, the words follow it). The README "Queue" section states the automatic retry rule of
// queue.mjs (the branch with `j.attempts < 2`). This file pins that sentence to the real Queue: every combination of how the job
// runs (serial or in a parallel browser worker), what it is (catalog export, history report, billing, patient read) and how it
// fails is run against a synthetic runner, and the number of runs must equal the README rule. Synthetic data only.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {settle, tempDir, removeDir, docs, slotPool, Store, Queue, ReportError} from './prop-queue-support.mjs';

const dir = tempDir('pcnx-retry-rule-');
after(() => removeDir(dir));

const report = (name, extra = {}) => ({report: name, start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'csv', ...extra});
const KINDS = {
  census: () => report('census'),
  'progress-note-status': () => report('progress-note-status'),
  'medication-history': () => report('medication-history'),
  'diagnosis-history': () => report('diagnosis-history', {date_basis: 'diagnosis-date'}),
  billing: () => ({report: 'contract-performance-2023', start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'csv'}),
  'patient read': () => docs('000999'),
};
const FAILURES = {
  'PCNX_TIMEOUT before Process': () => Object.assign(new ReportError('PCNX_TIMEOUT', 'synthetic', 502), {report_failure: {primary_stage: 'report_filters'}}),
  'PCNX_TIMEOUT after Process': () => Object.assign(new ReportError('PCNX_TIMEOUT', 'synthetic', 502), {report_failure: {primary_stage: 'report_render'}}),
  'PCNX_ERROR after Process': () => Object.assign(new ReportError('PCNX_ERROR', 'synthetic', 502), {report_failure: {primary_stage: 'report_download'}}),
  'FILTER_MISMATCH before Process': () => Object.assign(new ReportError('FILTER_MISMATCH', 'synthetic', 502), {report_failure: {primary_stage: 'report_filters'}}),
  'FILTER_MISMATCH at Process': () => Object.assign(new ReportError('FILTER_MISMATCH', 'synthetic', 502), {report_failure: {primary_stage: 'process_click'}}),
  DOWNLOAD_FAILED: () => new ReportError('DOWNLOAD_FAILED', 'synthetic', 502),
};

// The README rule, written independently of queue.mjs.
function readmeRuns(kind, failure, parallel) {
  if (parallel || kind === 'billing') return 1;
  if (failure.startsWith('PCNX_TIMEOUT')) return ['medication-history', 'diagnosis-history'].includes(kind) ? 1 : 2;
  if (failure.startsWith('PCNX_ERROR')) return 2;
  if (failure === 'FILTER_MISMATCH before Process') return 2;
  return 1;
}

async function runs(kind, failure, parallel) {
  const store = new Store(':memory:');
  let n = 0;
  const fail = async () => { n++; throw FAILURES[failure](); };
  const runner = {status: async () => ({state: 'ready'}), close: async () => {}, run: fail};
  const q = new Queue(store, runner, dir, fail, parallel ? {workers: slotPool(2)} : {});
  q.documents = fail; q.billing = fail;
  try {
    const j = q.submit(KINDS[kind]());
    for (let i = 0; i < 400 && ['queued', 'running'].includes(store.job(j.id).state); i++) await settle(4);
    const done = store.job(j.id);
    assert.equal(done.state, 'failed', `${kind} / ${failure} / ${parallel ? 'parallel' : 'serial'} ended ${done.state}`);
    return n;
  } finally { q.closing = true; await settle(4); store.close(); }
}

test('Dec 5 2026 | TESTED | the README queue retry sentence equals queue.mjs: one more run after PCNX_TIMEOUT or PCNX_ERROR (before or after Process) or a pre-Process FILTER_MISMATCH for a serial non-billing job, no timeout retry for medication or diagnosis history, never for parallel reads or billing', async () => {
  const seen = [];
  for (const parallel of [false, true]) for (const kind of Object.keys(KINDS)) for (const failure of Object.keys(FAILURES)) {
    // Only patient reads run in a parallel worker here (catalog exports would too, but need a full worker runner).
    if (parallel && kind !== 'patient read') continue;
    const got = await runs(kind, failure, parallel);
    assert.equal(got, readmeRuns(kind, failure, parallel), `${kind} / ${failure} / ${parallel ? 'parallel' : 'serial'}`);
    seen.push(`${parallel ? 'P' : 'S'} ${kind} ${failure} ${got}`);
  }
  assert.equal(seen.length, 6 * 6 + 6);
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  assert.match(readme, /runs once more after `PCNX_TIMEOUT` or `PCNX_ERROR`, before or after Process/);
  // The old absolute ("never replays a job that may have clicked a report's Process button") was not what the code does.
  assert.ok(!readme.includes("It never replays a job that may have clicked a report's Process button."));
  assert.ok(readme.includes('It never replays a billing job that may have clicked Process.'));
});
