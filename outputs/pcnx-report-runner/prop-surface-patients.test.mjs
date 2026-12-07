// Bug-history property tests, area SURFACE: saved patient evidence (patient-data.mjs, patient-cohort.mjs,
// patient-activity.mjs, authorization-review.mjs, authorization-scope.mjs). In-memory stores; invented IDs and sites.
// Paging, exact-ID scoping and continuation pins are INV-SURFACE-22..27 (proof-surface-patients); not repeated here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {patientData, patientIds} from './patient-data.mjs';
import {patientCohort} from './patient-cohort.mjs';
import {patientActivity} from './patient-activity.mjs';
import {authorizationReview} from './authorization-review.mjs';
import {authorizationScope} from './authorization-scope.mjs';
import {addDays} from './worklist-rules.mjs';
import {withStore, seed, POOL, SITES, iso, mdyOf, recorded} from './prop-surface-support.mjs';

const RUNS = Math.min(Number(process.env.PCNX_PROP_RUNS ?? 100), 1e6);
// Reference date parser for the recorded forms the generators produce (M/D/YYYY or ISO, real calendar days only).
const ref = v => { if (typeof v !== 'string') return null; let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v.trim()); let d = m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; if (!d) return null; const t = Date.parse(d + 'T00:00:00Z'); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? d : null; };
const blankish = v => v == null || String(v).trim() === '';
const asOfArb = iso;
const rowsWithKeys = (arb, n = 14) => fc.array(fc.tuple(arb, fc.integer()), {maxLength: n}).map(xs => xs.map(([r]) => r));
const shuffle = (xs, seedN) => { const a = [...xs]; let x = seedN >>> 0 || 1; for (let i = a.length - 1; i > 0; i--) { x = (x * 1103515245 + 12345) >>> 0; const j = x % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-036. Authorization review had to scan all rows and flag every date problem. For every authorization row set, as_of
// and days_ahead: groups are exactly the distinct (patid, program, LOC, status) of the requested IDs' rows; each group's
// counters equal a reference classification applied row by row (inclusive window [as_of, as_of + days]); covering-number
// counts equal the distinct authorization numbers whose valid interval contains as_of; and every counter is invariant under
// row permutation.
const authRow = fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES, ''), 'Request Status': fc.constantFrom('Approved', 'approved', 'Denied', ''), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'RBH', ''),
  'Auth No.': fc.constantFrom('', 'A1', 'A2', ' '), 'Begin Date': recorded, 'End Date': recorded, 'Request Date / Time': recorded}).map(r => ({...r}));
const COUNTERS = ['source_rows', 'missing_begin_dates', 'missing_end_dates', 'unreadable_begin_dates', 'unreadable_end_dates', 'reversed_intervals', 'ended_before_as_of', 'ends_on_as_of', 'ends_within_window', 'begins_after_as_of', 'intervals_covering_as_of', 'missing_authorization_number_rows', 'latest_recorded_end_date', 'latest_end_tie_count', 'distinct_authorization_numbers', 'covering_date_distinct_authorization_numbers'];
function authReference(rows, patids, as_of, days) {
  const to = addDays(as_of, days), groups = new Map();
  for (const r of rows) {
    if (!patids.includes(r.patid)) continue;
    const k = JSON.stringify([r.patid, r.Program, r['Authorization Level Of Care'], r['Request Status']]);
    if (!groups.has(k)) groups.set(k, {source_rows: 0, missing_begin_dates: 0, missing_end_dates: 0, unreadable_begin_dates: 0, unreadable_end_dates: 0, reversed_intervals: 0, ended_before_as_of: 0, ends_on_as_of: 0, ends_within_window: 0, begins_after_as_of: 0, intervals_covering_as_of: 0, missing_authorization_number_rows: 0, latest_recorded_end_date: null, latest_end_tie_count: 0, n: new Set(), c: new Set()});
    const g = groups.get(k), b = ref(r['Begin Date']), e = ref(r['End Date']), num = blankish(r['Auth No.']) ? null : String(r['Auth No.']);
    g.source_rows++;
    if (num) g.n.add(num); else g.missing_authorization_number_rows++;
    if (!b) g[blankish(r['Begin Date']) ? 'missing_begin_dates' : 'unreadable_begin_dates']++;
    if (!e) g[blankish(r['End Date']) ? 'missing_end_dates' : 'unreadable_end_dates']++;
    if (b && e && b > e) g.reversed_intervals++;
    if (b && b > as_of) g.begins_after_as_of++;
    if (e) { if (e < as_of) g.ended_before_as_of++; if (e === as_of) g.ends_on_as_of++; if (e >= as_of && e <= to) g.ends_within_window++; }
    if (b && e && b <= as_of && e >= as_of) { g.intervals_covering_as_of++; if (num) g.c.add(num); }
  }
  for (const g of groups.values()) {
    const ends = rows.filter(r => patids.includes(r.patid)).filter(r => groups.get(JSON.stringify([r.patid, r.Program, r['Authorization Level Of Care'], r['Request Status']])) === g).map(r => ref(r['End Date'])).filter(Boolean);
    g.latest_recorded_end_date = ends.length ? ends.reduce((a, b) => a > b ? a : b) : null;
    g.latest_end_tie_count = ends.filter(e => e === g.latest_recorded_end_date).length;
    g.distinct_authorization_numbers = g.n.size; g.covering_date_distinct_authorization_numbers = g.c.size; delete g.n; delete g.c;
  }
  return groups;
}
const pickCounters = g => Object.fromEntries(COUNTERS.map(k => [k, g[k]]));
test('B-DOC-036 | every authorization group\'s date-quality, window and covering counts equal a row-by-row reference classification, whatever the row order', () => {
  // Rows whose dates sit exactly on the window edges (as_of - 1, as_of, as_of + days, as_of + days + 1) are mixed in on purpose.
  const world = fc.tuple(asOfArb, fc.integer({min: 0, max: 45})).chain(([as_of, days]) => fc.tuple(fc.constant(as_of), fc.constant(days), rowsWithKeys(authRow),
    fc.array(fc.record({row: authRow, end: fc.constantFrom(-1, 0, days, days + 1), begin: fc.constantFrom(-1, 0, 1, days)}), {maxLength: 4}).map(xs => xs.map(({row, end, begin}) => ({...row, 'End Date': mdyOf(addDays(as_of, end)), 'Begin Date': mdyOf(addDays(as_of, begin))})))))
    .map(([as_of, days, rows, edge]) => [as_of, days, [...rows, ...edge]]);
  fc.assert(fc.property(world, fc.subarray(POOL, {minLength: 1}), fc.nat(), ([as_of, days, rows], patids, perm) => withStore(s => {
    seed(s, 'a', 'authorization-status', rows, {columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.', 'Begin Date', 'End Date', 'Request Date / Time']});
    seed(s, 'b', 'authorization-status', shuffle(rows, perm), {columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.', 'Begin Date', 'End Date', 'Request Date / Time']});
    const want = authReference(rows, patids, as_of, days);
    for (const id of ['a', 'b']) {
      const q = authorizationReview(s, {patids, as_of, days_ahead: days, snapshot_id: id, limit: 500});
      assert.equal(q.window_end, addDays(as_of, days));
      assert.equal(q.source_rows, rows.filter(r => patids.includes(r.patid)).length);
      const got = new Map((q.groups ?? []).map(g => [JSON.stringify([g.patid, g.program, g.level_of_care, g.status]), pickCounters(g)]));
      assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort());
      for (const [k, g] of want) assert.deepEqual(got.get(k), g, k);
    }
  })), {numRuns: RUNS, examples: [[['2026-10-19', 5, [{patid: '999', Program: 'Cedar Alpha', 'Request Status': 'Approved', 'Authorization Level Of Care': 'ASAM 1.0', 'Auth No.': '', 'Begin Date': '', 'End Date': '10/24/2026', 'Request Date / Time': '10/14/2026'}]], ['999'], 0]]});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-037. Comparing BLANK and ALL captures needed counts without rows. For every pair of row sets: only_in_blank counts
// equal the set difference of trimmed authorization numbers (and the rows carrying them, those with an empty Program, and
// their status and LOC tallies), only_in_all is the reverse difference, rows without a number are matched by whole-row
// content as a multiset, and the per-side counts are the plain counts. (No IDs in the output: INV-SURFACE-33.)
const scopeRow = fc.record({patid: fc.constantFrom('000999', '000998'), Program: fc.constantFrom('Cedar Alpha', '', ' '), 'Request Status': fc.constantFrom('Approved', 'Pending'), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'RBH'), 'Auth No.': fc.constantFrom('', 'A1', 'A1 ', 'A2', 'A3')}).map(r => ({...r}));
test('B-DOC-037 | the BLANK-versus-ALL comparison counts equal set and multiset differences of authorization numbers and unnumbered rows', () => {
  fc.assert(fc.property(rowsWithKeys(scopeRow, 10), rowsWithKeys(scopeRow, 10), (blankRows, allRows) => withStore(s => {
    const f = {report: 'authorization-status', start_date: '2026-10-01', end_date: '2026-10-31'};
    seed(s, 'all', 'authorization-status', allRows, {filters: {...f, programs: ['ALL']}, columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.']});
    seed(s, 'blank', 'authorization-status', blankRows, {filters: {...f, programs: ['BLANK']}, columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.']});
    const q = authorizationScope(s, {});
    assert.equal(q.state, 'compared', JSON.stringify(q.error));
    const num = r => blankish(r['Auth No.']) ? null : String(r['Auth No.']).trim();
    const nb = new Set(blankRows.map(num).filter(Boolean)), na = new Set(allRows.map(num).filter(Boolean));
    const only = [...nb].filter(n => !na.has(n)), onlyRows = blankRows.filter(r => num(r) && only.includes(num(r)));
    const tally = (rs, k) => rs.reduce((m, r) => { const x = String(r[k] ?? '').trim(); m[x] = (m[x] ?? 0) + 1; return m; }, {});
    const content = r => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'patid')));
    const left = new Map(); for (const r of allRows.filter(r => !num(r))) left.set(content(r), (left.get(content(r)) ?? 0) + 1);
    const unmatched = blankRows.filter(r => !num(r)).filter(r => { const n = left.get(content(r)) ?? 0; if (n > 0) { left.set(content(r), n - 1); return false; } return true; });
    assert.deepEqual(q.only_in_blank, {authorization_numbers: only.length, rows: onlyRows.length, authorization_numbers_with_empty_program: only.filter(n => blankRows.some(r => num(r) === n && blankish(r.Program))).length,
      rows_with_empty_program: onlyRows.filter(r => blankish(r.Program)).length, rows_by_request_status: tally(onlyRows, 'Request Status'), rows_by_level_of_care: tally(onlyRows, 'Authorization Level Of Care'),
      rows_without_authorization_number: unmatched.length, rows_without_authorization_number_with_empty_program: unmatched.filter(r => blankish(r.Program)).length});
    const onlyAll = [...na].filter(n => !nb.has(n));
    assert.deepEqual(q.only_in_all, {authorization_numbers: onlyAll.length, rows: allRows.filter(r => num(r) && onlyAll.includes(num(r))).length});
    for (const [side, rs] of [[q.blank, blankRows], [q.all, allRows]]) assert.deepEqual([side.rows, side.distinct_authorization_numbers, side.rows_without_authorization_number, side.empty_program_rows, side.distinct_patients],
      [rs.length, new Set(rs.map(num).filter(Boolean)).size, rs.filter(r => !num(r)).length, rs.filter(r => blankish(r.Program)).length, new Set(rs.map(r => r.patid)).size]);
  })), {numRuns: RUNS});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-163. Latest-service dates could come from a partial scan or mix programs, statuses or sources. For every row set
// per activity source and as_of: each (source, patid, program, status) group's latest date is the maximum readable recorded
// Date of Service on or before as_of, its tie count is the number of rows with that date, missing/unreadable/after-as_of and
// populated-void counts equal a reference classification, groups never mix sources, and all of it is invariant under row
// permutation.
const actRow = program => fc.record({patid: fc.constantFrom(...POOL), [program]: fc.constantFrom(...SITES), Status: fc.constantFrom('Closed', 'Voided', ''), 'Form Status': fc.constantFrom('Final', 'Draft'), 'Date of Service': recorded, 'Date Voided': fc.constantFrom('', '', ' ', '10/2/2026')}).map(r => ({...r}));
const ACT = {'services-closed': ['provider-services-closed', 'Contracting Provider Program', 'Status'], 'progress-notes': ['progress-note-status', 'Program', 'Form Status']};
test('B-DOC-163 | latest activity per source, program and status is the maximum readable service date on or before as_of, with exact tie and exception counts, whatever the row order', () => {
  fc.assert(fc.property(rowsWithKeys(actRow('Contracting Provider Program'), 12), rowsWithKeys(actRow('Program'), 12), fc.subarray(POOL, {minLength: 1}), asOfArb, fc.nat(), fc.boolean(), (closed, notes, patids, as_of, perm, shuffled) => withStore(s => {
    const data = {'services-closed': closed.map(({Program, ...r}) => r), 'progress-notes': notes.map(({'Contracting Provider Program': _, 'Date Voided': __, ...r}) => r)};
    for (const [d, [report]] of Object.entries(ACT)) seed(s, d, report, shuffled ? shuffle(data[d], perm) : data[d]);
    const q = patientActivity(s, {patids, as_of, domains: Object.keys(ACT), limit: 500});
    for (const [d, [, prog, stat]] of Object.entries(ACT)) {
      const want = new Map();
      for (const r of data[d].filter(r => patids.includes(r.patid))) {
        const k = JSON.stringify([r.patid, r[prog], r[stat]]);
        if (!want.has(k)) want.set(k, {source_rows: 0, missing_dates: 0, unreadable_dates: 0, after_as_of_rows: 0, voided_date_populated_rows: 0, dates: []});
        const g = want.get(k), dt = ref(r['Date of Service']);
        g.source_rows++;
        if (!blankish(r['Date Voided'])) g.voided_date_populated_rows++;
        if (!dt) g[blankish(r['Date of Service']) ? 'missing_dates' : 'unreadable_dates']++; else if (dt > as_of) g.after_as_of_rows++; else g.dates.push(dt);
      }
      const res = q.results[d];
      const got = new Map((res.groups ?? []).map(g => [JSON.stringify([g.patid, g.program, g.status]), g]));
      assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort(), d);
      for (const [k, w] of want) {
        const g = got.get(k), latest = w.dates.length ? w.dates.reduce((a, b) => a > b ? a : b) : null;
        assert.deepEqual([g.source_rows, g.missing_dates, g.unreadable_dates, g.after_as_of_rows, g.voided_date_populated_rows, g.latest_date, g.latest_tie_count],
          [w.source_rows, w.missing_dates, w.unreadable_dates, w.after_as_of_rows, w.voided_date_populated_rows, latest, w.dates.filter(x => x === latest).length], `${d} ${k}`);
        assert.ok(g.latest_source_rows.every(r => r.service_date === latest));
      }
    }
  })), {numRuns: RUNS});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-164. Cohort previews had to agree exactly with patientData. For every store, patient list and preview size k
// (0 = counts only): each cell's count, source-row count and preview rows equal patientData for that patient and domain on
// the cohort's own pinned snapshot (preview = the first k rows), and cells follow request order. Counts-only gives the same
// counts with rows omitted.
const admRow = fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Patient Status': fc.constantFrom('Active', 'Discharged'), 'Site Admission Date': recorded}).map(r => ({...r}));
test('B-DOC-164 | every cohort cell equals patientData for the same patient on the same pinned snapshot, previews are its first rows, and counts-only keeps the same counts', () => {
  fc.assert(fc.property(rowsWithKeys(admRow, 16), rowsWithKeys(authRow, 10), fc.uniqueArray(fc.constantFrom(...POOL), {minLength: 1}), fc.integer({min: 0, max: 4}), (adm, auth, patids, k) => withStore(s => {
    seed(s, 'adm', 'census', adm);
    seed(s, 'auth', 'authorization-status', auth, {columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.', 'Begin Date', 'End Date', 'Request Date / Time']});
    const domains = ['admissions', 'authorizations'];
    const c = patientCohort(s, {patids, domains, rows_per_domain: k}), c0 = k ? patientCohort(s, {patids, domains, rows_per_domain: 0}) : c;
    assert.deepEqual(c.patients.map(p => p.patid), patids);
    for (const p of c.patients) for (const d of domains) {
      const cell = p.domains[d], zero = c0.patients.find(x => x.patid === p.patid).domains[d];
      const full = patientData(s, {patid: p.patid, domain: d, snapshot_id: c.snapshot_ids[d], limit: 500});
      assert.equal(cell.records, full.records); assert.equal(cell.source_rows, full.source_rows); assert.equal(cell.patient_source_rows, full.patient_source_rows);
      assert.deepEqual(cell.rows, full.rows.slice(0, k)); assert.deepEqual(cell.source_row_numbers, full.source_row_numbers.slice(0, k));
      assert.deepEqual([zero.records, zero.source_rows, zero.state, zero.rows], [full.records, full.source_rows, full.records ? 'available' : 'empty', []]);
    }
  })), {numRuns: RUNS});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-165. Saved patient reads could filter on ambiguous dates. For every row set, patient ID (padding variants collide
// on purpose) and inclusive date bounds on a named recorded field: patientData returns exactly the rows whose stored ID
// string equals the request and whose named field parses to a date inside the bounds, in source order; rows with missing or
// unreadable dates never match; a date bound without a named field is refused before any read.
test('B-DOC-165 | a date filter returns exactly the exact-ID rows whose named recorded date parses inside the inclusive bounds, in source order; missing and unreadable dates never match', () => {
  fc.assert(fc.property(rowsWithKeys(authRow, 16), fc.constantFrom(...POOL), fc.constantFrom('begin_date', 'end_date', 'request_date'), fc.option(asOfArb, {nil: undefined}), fc.option(asOfArb, {nil: undefined}), (rows, patid, field, a, b) => withStore(s => {
    fc.pre(a !== undefined || b !== undefined);
    const [from, to] = a && b && a > b ? [b, a] : [a, b];
    seed(s, 'auth', 'authorization-status', rows, {columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.', 'Begin Date', 'End Date', 'Request Date / Time']});
    const col = {begin_date: 'Begin Date', end_date: 'End Date', request_date: 'Request Date / Time'}[field];
    const q = patientData(s, {patid, domain: 'authorizations', date_field: field, ...(from ? {date_from: from} : {}), ...(to ? {date_to: to} : {}), limit: 500});
    const want = rows.map((r, i) => ({r, i})).filter(({r}) => r.patid === patid).filter(({r}) => { const d = ref(r[col]); return d && (!from || d >= from) && (!to || d <= to); });
    assert.deepEqual(q.source_row_numbers, want.map(x => x.i + 1));
    assert.deepEqual(q.rows, want.map(({r}) => { const {patid: _, ...d} = r; return d; }));
    assert.throws(() => patientData(s, {patid, domain: 'authorizations', date_from: from ?? to}), e => e.code === 'INVALID_QUERY');
  })), {numRuns: RUNS});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-166. Cited-row retrieval had to be pinned and still enforce the patient and filters. For every snapshot, patient ID,
// status filter and list of row numbers: the result is exactly the cited rows that belong to that exact ID and pass the
// filter, in source order; a list with repeats, non-integers, values below 1, more than 50 entries, or without snapshot_id
// is refused before any read.
test('B-DOC-166 | cited source rows are the intersection of the citation with the exact patient and filters, in source order; malformed citations are refused before reading', () => {
  fc.assert(fc.property(rowsWithKeys(authRow, 16), fc.constantFrom(...POOL), fc.uniqueArray(fc.integer({min: 1, max: 20}), {minLength: 1, maxLength: 12}), fc.option(fc.constantFrom('Approved', 'denied'), {nil: undefined}), (rows, patid, cited, status) => withStore(s => {
    seed(s, 'auth', 'authorization-status', rows, {columns: ['Program', 'Request Status', 'Authorization Level Of Care', 'Auth No.', 'Begin Date', 'End Date', 'Request Date / Time']});
    const q = patientData(s, {patid, domain: 'authorizations', snapshot_id: 'auth', source_row_numbers: cited, ...(status ? {status} : {}), limit: 500});
    const want = rows.map((r, i) => i + 1).filter(n => cited.includes(n) && rows[n - 1].patid === patid && (!status || rows[n - 1]['Request Status'].trim().toLowerCase() === status.toLowerCase()));
    assert.deepEqual(q.source_row_numbers, want);
    const read = s.stmt.bind(s); let reads = 0; s.stmt = (...x) => { reads++; return read(...x); };
    for (const bad of [[...cited, cited[0]], [1.5], [0], [-1], Array.from({length: 51}, (_, i) => i + 1), [], ['1']]) assert.throws(() => patientData(s, {patid, domain: 'authorizations', snapshot_id: 'auth', source_row_numbers: bad}), e => e.code === 'INVALID_QUERY');
    assert.throws(() => patientData(s, {patid, domain: 'authorizations', source_row_numbers: cited}), e => e.code === 'INVALID_QUERY');
    assert.equal(reads, 0);
    s.stmt = read;
  })), {numRuns: RUNS});
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-167. IDs differing only by padding could be merged, or bulk discovery could join inputs or turn errors into zero.
// For every input list (padding-equivalent inputs on purpose) and store: each bulk cell equals the single-ID discovery for
// that input (state, candidate IDs and their exact row counts); candidates are never merged across source strings; inputs
// sharing a padding key flag each other; and an unreadable domain gives an error cell, never an empty candidate list.
test('B-DOC-167 | bulk ID discovery equals single-ID discovery per input, never merges distinct source IDs, flags padding overlaps, and never turns a read error into zero', () => {
  fc.assert(fc.property(rowsWithKeys(admRow, 16), fc.uniqueArray(fc.constantFrom(...POOL, '1999', '0'), {minLength: 1, maxLength: 5}), fc.constantFrom('none', 'both', 'bulk'), (adm, patids, fault) => withStore(s => {
    seed(s, 'adm', 'census', adm);
    // A read failure on the candidate query (both forms, or only the bulk form) must surface as an error, never as zero.
    if (fault !== 'none') { const read = s.stmt.bind(s); s.stmt = sql => { if ((fault === 'both' || /^WITH counts/.test(sql)) && /COUNT\(\*\) source_rows FROM rows/.test(sql)) throw new Error('disk I/O error'); return read(sql); }; }
    const domains = ['admissions'];
    const bulk = patientIds(s, {patids, domains});
    const key = id => id.replace(/^0+(?=\d)/, '');
    bulk.patients.forEach((p, i) => {
      assert.equal(p.requested_patid, patids[i]);
      assert.deepEqual(p.padding_overlap_inputs, patids.filter(x => x !== patids[i] && key(x) === key(patids[i])));
      const one = patientIds(s, {patid: patids[i], domains}).domains.admissions, cell = p.domains.admissions;
      assert.equal(one.state === 'error', fault === 'both');
      if (fault !== 'none') { assert.equal(cell.state, 'error'); assert.equal(cell.candidates, null); assert.equal(bulk.sources.admissions.error.code, 'SOURCE_READ_FAILED'); return; }
      assert.equal(cell.state, one.state);
      assert.deepEqual(cell.candidates.map(c => [c.patid, c.source_rows]), one.candidates.map(c => [c.patid, c.source_rows]));
      const counts = new Map(); for (const r of adm) if (key(r.patid) === key(patids[i])) counts.set(r.patid, (counts.get(r.patid) ?? 0) + 1);
      assert.deepEqual(new Map(cell.candidates.map(c => [c.patid, c.source_rows])), counts);
    });
  })), {numRuns: RUNS});
});
