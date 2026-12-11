import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store, key } from './outputs/pcnx-report-runner/store.mjs';

// From the checkout to benchmark: node bench-patient-activity.mjs [baseline ref]
const app = new URL('./outputs/pcnx-report-runner/', import.meta.url);
const baseline = execFileSync('git', ['show', `${process.argv[2] ?? 'origin/main'}:outputs/pcnx-report-runner/patient-activity.mjs`],
  { cwd: fileURLToPath(app), encoding: 'utf8' });
const current = readFileSync(new URL('patient-activity.mjs', app), 'utf8');
const load = source => import('data:text/javascript;base64,' + Buffer.from(
  source.replace(/from '(\.\/[^']+)'/g, (_, path) => `from '${new URL(path, app)}'`)).toString('base64'));
const before = (await load(baseline)).patientActivity;
const after = (await load(current)).patientActivity;
const store = new Store(':memory:');
const report = 'provider-services-closed';
const patids = Array.from({ length: 50 }, (_, i) => String(1 + i).padStart(5, '0'));
const as_of = '2026-10-14';
const records = 30_000;
const filters = { report, start_date: '2026-01-01', end_date: as_of, programs: ['ALL'], format: 'csv' };
function seed(id, date) {
  const generated_at = new Date().toISOString();
  const row = i => ({
    'Contracting Provider Program': `Synthetic Site ${i % 7}`, Status: 'Closed',
    'Date of Service': date(i), 'Date Voided': i % 50 ? '' : '10/1/2026',
  });
  const batch = { id, report, filters, generated_at, records, columns: Object.keys(row(0)), sha256: 'a'.repeat(64) };
  store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), generated_at, JSON.stringify(batch));
  store.save({ id, filters, state: 'complete' });
  const insert = store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
  store.db.exec('BEGIN');
  for (let i = 0; i < records; i++) insert.run(id, i, patids[i % 50], '', '', '', null, JSON.stringify(row(i)));
  store.db.exec('COMMIT');
}

seed('repeated', i => i % 91 === 0 ? 'invalid date' : i % 93 === 0 ? '' : `9/${1 + i % 30}/2026`);
seed('unique', i => new Date(Date.UTC(1950, 0, 1 + i)).toISOString().slice(0, 10));
const iterations = 12;
for (const id of ['repeated', 'unique']) {
  const args = { patids, as_of, domains: ['services-closed'], snapshot_ids: { 'services-closed': id }, limit: 500 };
  const first = before(store, args);
  assert.equal(first.results['services-closed'].source_rows, records);
  assert.deepEqual(after(store, args).results, first.results);
  const time = fn => {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) fn(store, args);
    return (performance.now() - start) / iterations;
  };
  for (let round = 1; round <= 5; round++) {
    const [a, b] = round % 2 ? [time(before), time(after)] : [time(after), time(before)].reverse();
    console.log('%s, round %d (%d iterations): %s -> %s ms/op', id, round, iterations, a.toFixed(3), b.toFixed(3));
  }
}
store.close();
