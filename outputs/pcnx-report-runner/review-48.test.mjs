// 0.18.48 integration review of workstreams J and L: tests for the fixes made at integration. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCatalogHeader, headerPart } from './report-header.mjs';
import { reportById } from './catalog.mjs';
import { configureTitleOverrides, withTitleOverride, PINNED_REPORT_FORM } from './report-title-overrides.mjs';
import { Store, key } from './store.mjs';
import { deferUnsupported, releaseSupported } from './archive-scope.mjs';

// A synthetic report viewer: each heading match has its own text and a parent text (the real call reads innerText).
function viewer(matches, empty = false) {
  const el = m => ({ innerText: async () => m.own, locator: sel => { assert.equal(sel, '..'); return { innerText: async () => m.parent }; } });
  return { getByText: (x, o) => o?.exact ? { count: async () => (empty ? 1 : 0) } : { first: () => ({ waitFor: async () => {} }), count: async () => matches.length, nth: i => el(matches[i]) } };
}
const plan = reportById('problem-list-reminder');
const pv = { report: 'problem-list-reminder', start_date: '2026-10-01', end_date: '2026-10-31', programs: ['ALL'], date_basis: 'next-review', format: 'csv' };

test('J fix: body rows below the column header can never confirm the header dates, whatever the parent container holds', async () => {
  // The heading's parent is the whole page: header lines without dates, the column header, then rows whose dates equal the request.
  const page = ['Problem List Reminder Report', 'Report Type: Review', 'Program(s): ALL', 'PATID', 'Program', 'Date Created', 'Next Review Date',
    '00001', 'Invented Site', '9/1/2026', '10/1/2026', '00002', 'Invented Site', '9/2/2026', '10/31/2026'].join('\n');
  const bad = await readCatalogHeader(viewer([{ own: 'Report Type: Review', parent: page }]), plan, pv);
  assert.equal(bad.ok, false, 'row dates must not satisfy the header check');
  assert.equal(headerPart(page, plan).includes('10/1/2026'), false);
  // The same page with the dates in the header (above the column header) passes.
  const good = page.replace('Program(s): ALL', 'Begin Date: 10/1/2026\nEnd Date: 10/31/2026\nProgram(s): ALL');
  assert.equal((await readCatalogHeader(viewer([{ own: 'Report Type: Review', parent: good }]), plan, pv)).ok, true);
  // Without any column header line the part is still capped (24 lines).
  const long = ['Report Type: Review', ...Array.from({ length: 40 }, (_, i) => `line ${i}`), 'Begin Date: 10/1/2026', 'End Date: 10/31/2026'].join('\n');
  assert.equal((await readCatalogHeader(viewer([{ own: 'Report Type: Review', parent: long }]), plan, pv)).ok, false);
});

test('J fix: in combine mode the date_header_mismatch log line carries date shapes and a count, never the dates', () => {
  const src = readFileSync(new URL('./report.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('if (spec.header_combine) {'), end = src.indexOf('} else if (!spec.history', start), branch = src.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(branch, /event: 'date_header_mismatch', date_shapes: dateShapes\(h\.text\), date_count:/);
  assert.doesNotMatch(branch, /dates: \(h\.text\.match/);
});

test('J fix: a title override applies only to an entry with a pinned report Process id', () => {
  try {
    const c = configureTitleOverrides({ report_title_overrides: { 'documents-in-draft': 'Documents in Draft and for Co+Signature' } });
    assert.deepEqual(c.errors, []);
    const spec = reportById('documents-in-draft');
    assert.equal(withTitleOverride(spec).form, 'Documents in Draft and for Co+Signature');
    // Without a pinned report form id nothing would stop a similarly named data-entry form from being opened: no override then.
    for (const form_id of [null, undefined, 'USER_Form12', 'USER_Report', 'Disclosure_Report1', ''])
      assert.equal(withTitleOverride({ ...spec, form_id }).form, spec.form, String(form_id));
    for (const ok of ['USER_Report114', '[MSO]USER_Report79']) assert.ok(PINNED_REPORT_FORM.test(ok));
  } finally { configureTitleOverrides({}); }
});

test('L fix: a BLANK-program capture is deferred from the internal-db archive and never released with the supported reports', () => {
  const s = new Store(':memory:');
  try {
    const add = (id, programs) => {
      const filters = { report: 'authorization-status', start_date: '2026-01-01', end_date: '2026-10-31', programs, date_basis: 'authorization-end', format: 'csv' };
      s.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, 'authorization-status', key(filters), new Date().toISOString(), JSON.stringify({ id, report: 'authorization-status', filters, generated_at: new Date().toISOString() }));
      s.stmt('INSERT OR IGNORE INTO archive_outbox(snapshot_id) VALUES (?)').run(id);
    };
    add('blank-1', ['BLANK']); add('all-1', ['ALL']);
    const state = id => s.stmt('SELECT state FROM archive_outbox WHERE snapshot_id=?').get(id)?.state;
    assert.equal(deferUnsupported(s), 1);
    assert.deepEqual([state('blank-1'), state('all-1')], ['deferred', 'pending']);
    assert.equal(releaseSupported(s), 0); assert.equal(state('blank-1'), 'deferred');
  } finally { s.close(); }
});
