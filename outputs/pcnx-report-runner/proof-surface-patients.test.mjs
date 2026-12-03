// Invariant proofs, area SURFACE: patient scoping, paging and continuation queries in patient-data.mjs, patient-cohort.mjs,
// patient-activity.mjs and authorization-review.mjs. In-memory store, invented IDs (000999-style) and invented site names.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc, product} from './prop.mjs';
import {Store, key} from './store.mjs';
import {entries, quality, medCols} from './history.mjs';
import {patientData, patientOverview, patientIds, patientDomains, patientReports} from './patient-data.mjs';
import {patientCohort} from './patient-cohort.mjs';
import {patientActivity} from './patient-activity.mjs';
import {authorizationReview} from './authorization-review.mjs';
import {addDays} from './worklist-rules.mjs';
import {savedDate} from './patient-data.mjs';
import {programs} from './report.mjs';

// IDs that collide when leading zeros are ignored; one that does not.
const POOL = ['000999', '00999', '0999', '999', '0000999', '1999', '000998'];
const SITES = ['Cedar Alpha', 'Birch Beta', ...programs.slice(0, 2)];
const pid = r => r['Patient ID'];
function add(s, id, report, rr, extra = {}) {
  const f = {report, start_date: '2026-09-01', end_date: '2026-09-30', programs: ['ALL'], format: 'csv'};
  const cols = [...new Set(rr.flatMap(Object.keys))];
  const b = {id, report, generated_at: new Date().toISOString(), coverage_start: f.start_date, coverage_end: f.end_date, date_basis: 'saved source parameters', programs: f.programs, columns: cols, records: rr.length, unique_clients: new Set(rr.map(pid)).size, sha256: 'a'.repeat(64), source_file: 'synthetic.csv', empty: !rr.length, warnings: [], ...extra, filters: f};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(f), b.generated_at, JSON.stringify(b));
  rr.forEach((r, i) => s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, pid(r), r.Program || '', '', '', null, JSON.stringify(r)));
  if (b.quality) rr.forEach((r, i) => entries(report, r, i).forEach(e => s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(id, i, e.slot, e.patid, e.site, e.status, JSON.stringify(e))));
  s.save({id, filters: f, state: 'complete'});
  return b;
}
const withStore = fn => { const s = new Store(':memory:'); try { return fn(s); } finally { s.close(); } };

const mdy = fc.oneof({weight: 8, arbitrary: fc.integer({min: 0, max: 800}).map(i => { const [y, m, d] = addDays('2025-09-01', i).split('-'); return `${+m}/${+d}/${y}`; })},
  {weight: 1, arbitrary: fc.constantFrom('', '  ', 'n/a', '2/30/2026', '13/1/2026', '2/29/2026', '2/29/2028')});
const censusRow = fc.record({'Patient ID': fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Patient Status': fc.constantFrom('Active', 'Discharged'), 'Site Admission Date': mdy, 'Date of Discharge': mdy}).map(r => ({...r}));
const noteRow = fc.record({'Patient ID': fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Form Status': fc.constantFrom('Final', 'Draft', 'final'), 'Date of Service': mdy}).map(r => ({...r}));
const authRow = fc.record({'Patient ID': fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES, ''), 'Request Status': fc.constantFrom('Approved', 'Denied', 'Pending'), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'ASAM 3.1', 'RBH', ''), 'Auth No.': fc.constantFrom('', 'A1', 'A2', 'A3'), 'Begin Date': mdy, 'End Date': mdy, 'Request Date / Time': mdy}).map(r => ({...r}));
const medRow = fc.record({'Patient ID': fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), name1: fc.constantFrom('', 'Synthetic A'), name2: fc.constantFrom('', 'Synthetic B')})
  .map(r => ({...Object.fromEntries(medCols.map(k => [k, ''])), 'Patient ID': r['Patient ID'], Program: r.Program, 'Medication Name 1': r.name1, 'Medication Name 2': r.name2}));
const asOf = fc.integer({min: 0, max: 800}).map(i => addDays('2025-09-01', i));

// Follow next_offset from offset 0 and return every page's rows with their source row numbers.
const pages = (read, limit) => { const out = []; let offset = 0, guard = 0; for (;;) { const r = read(limit, offset); out.push(...r.rows.map((row, i) => ({row, n: r.source_row_numbers[i]}))); if (r.next_offset === null) return {out, last: r}; assert.ok(r.next_offset > offset, 'next_offset must advance'); offset = r.next_offset; assert.ok(++guard < 1000); } };

// INV-SURFACE-22. Argument (patient-data.mjs:42-56): the WHERE clause always contains `batch=? AND patid=?` with the requested
// string bound as a parameter against a TEXT column (store.mjs:37,39), so only byte-equal IDs match ('0999' never matches
// '999'); filters only add conjuncts. Rows are ordered by seq (unique per batch) or seq,slot (the history primary key), and
// next_offset = offset + returned while rows remain, over one pinned snapshot, so pages partition the match set in order.
test('INV-SURFACE-22 | PROVED-BY-ARGUMENT | patient data for one ID returns only rows whose source ID is byte-equal to it, and paging by next_offset returns every matching row exactly once, in source order', () => {
  fc.assert(fc.property(fc.array(censusRow, {maxLength: 30}), fc.array(medRow, {maxLength: 12}), fc.constantFrom(...POOL), fc.integer({min: 1, max: 5}), fc.option(fc.constantFrom(...SITES), {nil: undefined}), (cr, mr, patid, limit, site) => withStore(s => {
    add(s, 'c', 'census', cr);
    add(s, 'm', 'medication-history', mr, {quality: quality('medication-history', mr)});
    // rows table
    const expect = cr.map((r, i) => ({r, n: i + 1})).filter(({r}) => r['Patient ID'] === patid && (!site || !cr.length || r.Program.toLowerCase() === site.toLowerCase()));
    const {out, last} = pages((l, o) => patientData(s, {patid, domain: 'admissions', limit: l, offset: o, ...(site && cr.length ? {site} : {})}), limit);
    assert.deepEqual(out.map(x => x.n), expect.map(x => x.n));
    assert.deepEqual(out.map(x => x.row), expect.map(x => x.r));
    assert.equal(last.records, expect.length);
    // history table (one entry per populated medication slot)
    const hist = mr.flatMap((r, i) => entries('medication-history', r, i).map(e => ({e, n: i + 1}))).filter(({e}) => e.patid === patid);
    const h = pages((l, o) => patientData(s, {patid, domain: 'medications', limit: l, offset: o}), limit);
    assert.deepEqual(h.out.map(x => [x.n, x.row.slot]), hist.map(x => [x.n, x.e.slot]));
    for (const x of h.out) assert.equal(mr[x.n - 1]['Patient ID'], patid);
  })), {numRuns: RUNS_CAP});
});
const RUNS_CAP = Number(process.env.PCNX_PROP_RUNS ?? 200);

// INV-SURFACE-23. Argument (patient-cohort.mjs:22-35): every query is `patid IN (requested)`, grouped or partitioned by patid, and
// each cell is filled from the map entry for its own exact patid. The cell's next_query continues the same patient in the same
// pinned snapshot at offset = rows shown. Cross-check: the cell plus its continuation equals the exact-ID match set.
test('INV-SURFACE-23 | PROVED-BY-ARGUMENT | a cohort cell holds only its own patient\'s rows, counts exactly its own rows, and its continuation query returns the rest exactly once', () => {
  fc.assert(fc.property(fc.array(censusRow, {maxLength: 30}), fc.uniqueArray(fc.constantFrom(...POOL), {minLength: 1, maxLength: 5}), fc.integer({min: 0, max: 4}), (cr, patids, per) => withStore(s => {
    add(s, 'c', 'census', cr);
    const q = patientCohort(s, {patids, domains: ['admissions'], rows_per_domain: per});
    assert.deepEqual(q.patients.map(p => p.patid), patids);
    for (const p of q.patients) {
      const cell = p.domains.admissions, mine = cr.map((r, i) => ({r, n: i + 1})).filter(({r}) => r['Patient ID'] === p.patid);
      assert.equal(cell.records, mine.length);
      assert.deepEqual(cell.source_row_numbers, mine.slice(0, per).map(x => x.n));
      let rest = [];
      if (cell.next_query) {
        assert.equal(cell.next_query.arguments.patid, p.patid); assert.equal(cell.next_query.arguments.snapshot_id, 'c');
        let a = {...cell.next_query.arguments};
        for (let g = 0; ; g++) { const r = patientData(s, a); rest.push(...r.source_row_numbers); if (r.next_offset === null) break; a = {...a, offset: r.next_offset}; assert.ok(g < 500); }
      }
      assert.deepEqual([...cell.source_row_numbers, ...rest], mine.map(x => x.n));
    }
  })), {numRuns: RUNS_CAP});
});

// INV-SURFACE-24. patient-activity.mjs:24-41. Claims: groups exist only for requested IDs; each patient's source_rows is its exact
// count; latest_date is the greatest readable Date of Service on or before as_of in its (patient, program, status) group, and
// never a date after as_of; following next_query pages returns every group exactly once, in the order of one full read.
test('INV-SURFACE-24 | TESTED | activity groups stay inside the requested IDs, the latest date never passes as_of, and continuation pages return every group exactly once', () => {
  fc.assert(fc.property(fc.array(noteRow, {maxLength: 40}), fc.uniqueArray(fc.constantFrom(...POOL), {minLength: 1, maxLength: 4}), asOf, fc.integer({min: 1, max: 3}), (nr, patids, as_of, limit) => withStore(s => {
    add(s, 'p', 'progress-note-status', nr);
    const full = patientActivity(s, {patids, as_of, domains: ['progress-notes'], limit: 500}).results['progress-notes'];
    for (const g of full.groups ?? []) {
      assert.ok(patids.includes(g.patid));
      const dates = nr.filter(r => r['Patient ID'] === g.patid && r.Program === g.program && r['Form Status'] === g.status).map(r => savedDate(r['Date of Service'])).filter(d => d && d <= as_of).sort();
      assert.equal(g.latest_date, dates.at(-1) ?? null);
      assert.equal(g.latest_tie_count, dates.filter(d => d === g.latest_date).length);
    }
    if (full.patients) for (const p of full.patients) assert.equal(p.source_rows, nr.filter(r => r['Patient ID'] === p.patid).length);
    let r = patientActivity(s, {patids, as_of, domains: ['progress-notes'], limit}).results['progress-notes'], seen = [...(r.groups ?? [])], guard = 0;
    while (r.next_query) { r = patientActivity(s, r.next_query.arguments).results['progress-notes']; seen.push(...r.groups); assert.ok(++guard < 200); }
    assert.deepEqual(seen.map(g => [g.patid, g.program, g.status]), (full.groups ?? []).map(g => [g.patid, g.program, g.status]));
  })), {numRuns: RUNS_CAP});
});

// INV-SURFACE-25. authorization-review.mjs:8-30. Claims: window_end is exactly as_of + days_ahead (never widened); a row counts as
// ending within the window only when its readable end date lies in [as_of, window_end]; groups stay inside the requested IDs and
// statuses; paging through next_query returns every group exactly once. Authorization dates are counted as authorization
// intervals only: the output names no housing stay or occupancy field.
test('INV-SURFACE-25 | TESTED | the authorization review window is exactly as_of to as_of + days_ahead, end dates outside it are never counted in it, and pages return every group exactly once', () => {
  fc.assert(fc.property(fc.array(authRow, {maxLength: 40}), fc.uniqueArray(fc.constantFrom(...POOL), {minLength: 1, maxLength: 4}), asOf, fc.integer({min: 0, max: 365}), fc.option(fc.uniqueArray(fc.constantFrom('Approved', 'Denied', 'Pending'), {minLength: 1, maxLength: 2}), {nil: undefined}), fc.integer({min: 1, max: 3}), (ar, patids, as_of, days, statuses, limit) => withStore(s => {
    add(s, 'a', 'authorization-status', ar);
    const req = {patids, as_of, days_ahead: days, ...(statuses ? {statuses} : {})};
    const full = authorizationReview(s, {...req, limit: 500});
    assert.equal(full.window_end, addDays(as_of, days));
    assert.ok(!/occupan|housing_stay|bed_days|stay_start|stay_end/i.test(Object.keys(full).join(' ') + JSON.stringify(full.groups?.map(Object.keys))));
    for (const g of full.groups ?? []) {
      assert.ok(patids.includes(g.patid)); if (statuses) assert.ok(statuses.includes(g.status));
      const mine = ar.filter(r => r['Patient ID'] === g.patid && r.Program === g.program && r['Authorization Level Of Care'] === g.level_of_care && r['Request Status'] === g.status);
      const ends = mine.map(r => savedDate(r['End Date'])).filter(Boolean);
      assert.equal(g.ends_within_window, ends.filter(e => e >= as_of && e <= full.window_end).length);
      for (const w of g.window_source_rows) assert.ok(w.end_date >= as_of && w.end_date <= full.window_end);
    }
    let r = authorizationReview(s, {...req, limit}), seen = [...(r.groups ?? [])], guard = 0;
    while (r.next_query) { assert.deepEqual({...r.next_query.arguments, snapshot_id: undefined, offset: undefined, limit: undefined}, {...req, snapshot_id: undefined, offset: undefined, limit: undefined}); r = authorizationReview(s, r.next_query.arguments); seen.push(...r.groups); assert.ok(++guard < 200); }
    assert.deepEqual(seen.map(g => [g.patid, g.program, g.level_of_care, g.status]), (full.groups ?? []).map(g => [g.patid, g.program, g.level_of_care, g.status]));
  })), {numRuns: RUNS_CAP});
});

// INV-SURFACE-26. Domain: every ordered pair of patient domains (12 x 12 = 144): a snapshot saved for domain A's report, named
// as the snapshot of domain B. Continuation queries carry plain snapshot IDs, so the guard against reading another source
// through a replayed ID is the report check (source-context.mjs:30, patient-data.mjs:87). Readers: patientData, patientCohort,
// patientOverview, patientIds.
test('INV-SURFACE-26 | PROVED-EXHAUSTIVE | a snapshot ID taken from one domain\'s continuation never reads rows when replayed against a domain with a different report', () => withStore(s => {
  for (const d of patientDomains) add(s, 'snap-' + d, patientReports[d], [{'Patient ID': '000999', Program: 'Cedar Alpha'}]);
  let n = 0;
  for (const [a, b] of product(patientDomains, patientDomains)) {
    const id = 'snap-' + a, same = patientReports[a] === patientReports[b];
    const data = patientData(s, {patid: '000999', domain: b, snapshot_id: id});
    const cohort = patientCohort(s, {patids: ['000999'], domains: [b], snapshot_ids: {[b]: id}, rows_per_domain: 1}).patients[0].domains[b];
    const overview = patientOverview(s, {patid: '000999', domains: [b], snapshot_ids: {[b]: id}}).domains[b];
    const ids = patientIds(s, {patid: '000999', domains: [b], snapshot_ids: {[b]: id}}).domains[b];
    n++;
    if (!same) {
      for (const r of [data, cohort, overview]) { assert.equal(r.state, 'missing', `${a} -> ${b}`); assert.equal(r.rows, null); }
      assert.equal(ids.state, 'missing'); assert.equal(ids.candidates, null);
    }
  }
  assert.equal(n, 144);
}));

// INV-SURFACE-27. Argument (patient-data.mjs:81,90,107): candidates are the requested ID with 0..64 leading zeros added to its
// canonical form (zeros stripped), queried by exact IN; every candidate keeps its own exact ID and row count; nothing is merged.
test('INV-SURFACE-27 | PROVED-BY-ARGUMENT | ID discovery returns only leading-zero variants of the requested ID, each with its own exact row count, never merged', () => {
  fc.assert(fc.property(fc.array(censusRow, {maxLength: 30}), fc.constantFrom(...POOL), (cr, patid) => withStore(s => {
    add(s, 'c', 'census', cr);
    const canon = x => x.replace(/^0+(?=\d)/, '');
    const r = patientIds(s, {patid, domains: ['admissions']}).domains.admissions;
    const want = [...new Set(cr.map(x => x['Patient ID']).filter(x => canon(x) === canon(patid)))].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    assert.deepEqual((r.candidates ?? []).map(c => c.patid), want);
    for (const c of r.candidates ?? []) { assert.equal(c.source_rows, cr.filter(x => x['Patient ID'] === c.patid).length); assert.equal(c.identity_verified, false); }
    const batch = patientIds(s, {patids: patid === '1999' ? [patid] : [patid, '1999'], domains: ['admissions']});
    assert.deepEqual(batch.patients[0].domains.admissions.candidates.map(c => c.patid), want);
  })), {numRuns: RUNS_CAP});
});
