// Bug properties for saved comparisons: snapshotChanges (snapshot-changes.mjs) and savedChanges (saved-changes.mjs).
// Real Store instances over SQLite with invented rows; one store per test.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp, rm} from 'node:fs/promises';
import {Store} from './store.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {savedChanges} from './saved-changes.mjs';
import {ReportError} from './report.mjs';
import {fc} from './prop.mjs';
import {memStore, tempDir, seedBatch, uid, mdy, ymdOf, runs} from './prop-store-support.mjs';

const code = fn => { try { fn(); return 'ok'; } catch (e) { if (!(e instanceof ReportError)) throw e; return e.code; } };
const cols = ['Patient ID', 'S', 'N'];
const rowArb = fc.record({patid: fc.constantFrom('7', '007', '12', '3'), S: fc.constantFrom('a', 'b', ''), N: fc.constantFrom(null, '', 'x')}, {requiredKeys: ['patid', 'S']});
const toRow = r => ({patid: r.patid, d: {'Patient ID': r.patid, S: r.S, ...(Object.hasOwn(r, 'N') ? {N: r.N} : {})}});
const shuffleKeys = (o, seed) => { const ks = Object.keys(o); for (let i = ks.length - 1; i > 0; i--) { const j = (seed * (i + 7)) % (i + 1); [ks[i], ks[j]] = [ks[j], ks[i]]; } return Object.fromEntries(ks.map(k => [k, o[k]])); };
const cmp = (s, a, b, extra = {}) => snapshotChanges(s, {domain: 'admissions', before_snapshot_id: a, after_snapshot_id: b, limit: 500, ...extra});
const summary = q => ({totals: q.totals, patients: q.patients.map(p => [p.patid, p.change, p.before_rows, p.after_rows, p.added_content_rows, p.removed_content_rows])});

// B-DOC-252: rows are a multiset per patient; property order inside a row never matters; IDs are exact strings ("7" and
// "007" are different patients). Row-order invariance, identity and mirror symmetry are INV-STORE-20..23.
test('B-DOC-252 | the order of properties inside saved rows never changes a comparison, and a padded ID is a different patient from its unpadded spelling', t => {
  const s = memStore(t);
  fc.assert(fc.property(fc.array(rowArb, {minLength: 1, maxLength: 10}), fc.array(fc.nat(), {minLength: 10, maxLength: 10}), fc.nat(), (rows, seeds, rot) => {
    const A = rows.map(toRow), B = A.map((r, i) => ({patid: r.patid, d: shuffleKeys(r.d, seeds[i] + 1)}));
    const rotB = [...B.slice(rot % B.length), ...B.slice(0, rot % B.length)];
    const a = uid('A'), b = uid('B'); seedBatch(s, a, A, {columns: cols}); seedBatch(s, b, rotB, {columns: cols});
    const q = cmp(s, a, b);
    assert.equal(q.totals.changed_patients, 0); assert.equal(q.totals.before_rows, A.length); assert.equal(q.totals.after_rows, A.length);
    // Relabel every row of one unpadded ID with its padded spelling: exactly that ID leaves and the padded one arrives.
    const ids = [...new Set(A.map(r => r.patid))].filter(id => !id.startsWith('0')), target = ids[0];
    if (!target) return;
    const padded = `0${target}`, C = A.map(r => r.patid === target ? {patid: padded, d: {...r.d, 'Patient ID': padded}} : r), c = uid('C');
    seedBatch(s, c, C, {columns: cols});
    const moved = A.filter(r => r.patid === target).length, q2 = cmp(s, a, c);
    const byId = Object.fromEntries(q2.patients.map(p => [p.patid, p]));
    assert.equal(byId[target]?.change, 'only_before'); assert.equal(byId[target].removed_content_rows, moved);
    if (!A.some(r => r.patid === padded)) { assert.equal(byId[padded]?.change, 'only_after'); assert.equal(byId[padded].added_content_rows, moved); }
  }), {numRuns: runs(150)});
});

// B-DOC-253: a reference decision over single-field metadata differences.
const scopeKey = f => JSON.stringify(Object.keys(f).sort().map(k => [k, k === 'programs' ? [...f[k]].sort() : f[k]]));
const metaArb = fc.record({
  report: fc.constantFrom('census', 'census', 'census', 'discharge-reason'),
  start: fc.constantFrom('2026-01-01', '2026-02-01'), programs: fc.constantFrom(['ALL'], ['DIVI 645 Sunrise Blvd', 'DIVI 647 Sunrise Blvd'], ['DIVI 647 Sunrise Blvd', 'DIVI 645 Sunrise Blvd']),
  basis: fc.constantFrom(undefined, undefined, 'x'), extraCol: fc.constantFrom(null, null, 'Extra'), colOrder: fc.boolean(),
});
test('B-DOC-253 | a comparison runs only for two snapshots of the selected domain whose export scope and schema match, unless the difference is explicitly allowed, and an allowed difference stays flagged', t => {
  const s = memStore(t);
  fc.assert(fc.property(metaArb, metaArb, fc.constantFrom(undefined, false, true), fc.array(rowArb, {maxLength: 4}), (ma, mb, allow, rows) => {
    const mk = m => { const id = uid('M'), columns = [...(m.colOrder ? [...cols].reverse() : cols), ...(m.extraCol ? [m.extraCol] : [])];
      seedBatch(s, id, rows.map(toRow), {report: m.report, columns, filters: {start_date: m.start, programs: m.programs, ...(m.basis ? {date_basis: m.basis} : {})}}); return id; };
    const a = mk(ma), b = mk(mb), A = s.batch(a), B = s.batch(b);
    const sameScope = scopeKey(A.filters) === scopeKey(B.filters), sameSchema = JSON.stringify([...A.columns].sort()) === JSON.stringify([...B.columns].sort());
    const want = ma.report !== 'census' || mb.report !== 'census' ? 'NO_SNAPSHOT' : !allow && (!sameScope || !sameSchema) ? 'COMPARISON_SCOPE_MISMATCH' : 'ok';
    let got; try { got = cmp(s, a, b, allow === undefined ? {} : {allow_scope_difference: allow}); } catch (e) { if (!(e instanceof ReportError)) throw e; got = e.code; }
    assert.equal(typeof got === 'string' ? got : 'ok', want);
    if (want !== 'ok') return;
    assert.equal(got.review_flags.includes('different_export_scope'), !sameScope);
    assert.equal(got.review_flags.includes('different_source_schema'), !sameSchema);
    assert.equal(got.comparison.same_export_scope, sameScope); assert.equal(got.comparison.same_source_schema ?? got.comparison.same_schema, sameSchema);
    assert.equal(got.comparison.scope_difference_acknowledged, allow === true);
  }), {numRuns: runs(300)});
  // History domains need validated quality on both sides.
  const h1 = uid('H'), h2 = uid('H');
  seedBatch(s, h1, [], {report: 'medication-history', columns: cols, extra: {quality: {source_rows: 0}}}); seedBatch(s, h2, [], {report: 'medication-history', columns: cols});
  assert.equal(code(() => snapshotChanges(s, {domain: 'medications', before_snapshot_id: h1, after_snapshot_id: h2})), 'SOURCE_UNVALIDATED');
  // Malformed selectors are refused before any saved source is read.
  let reads = 0; const batch = s.batch.bind(s); s.batch = id => { reads++; return batch(id); };
  for (const v of [null, [], {domain: 'nope', before_snapshot_id: h1, after_snapshot_id: h1}, {domain: 'admissions', before_snapshot_id: '', after_snapshot_id: h1}, {domain: 'admissions', before_snapshot_id: h1, after_snapshot_id: h1, limit: 0},
    {domain: 'admissions', before_snapshot_id: h1, after_snapshot_id: h1, fields: []}, {domain: 'admissions', before_snapshot_id: h1, after_snapshot_id: h1, patids: ['7a']}, {domain: 'admissions', before_snapshot_id: h1, after_snapshot_id: h1, extra: 1},
    {domain: 'admissions', before_snapshot_id: h1, after_snapshot_id: h1, allow_scope_difference: 'yes'}]) assert.equal(code(() => snapshotChanges(s, v)), 'INVALID_QUERY', JSON.stringify(v));
  assert.equal(reads, 0); s.batch = batch;
});

// B-DOC-254: corrupt or inconsistent saved rows fail closed. No partial change list; no statement left running (VACUUM
// refuses to run while any statement of the connection is still stepping, so it detects a scan left open).
const corruptions = ['bad-json', 'not-object', 'bad-patid', 'records-up', 'records-down', 'row-deleted'];
test('B-DOC-254 | a comparison over a corrupt or count-inconsistent saved source fails SOURCE_READ_FAILED with no partial result and leaves no statement running', t => {
  const s = memStore(t);
  fc.assert(fc.property(fc.array(rowArb, {minLength: 1, maxLength: 8}), fc.array(rowArb, {minLength: 1, maxLength: 8}), fc.constantFrom(...corruptions), fc.boolean(), fc.nat(), fc.option(fc.subarray(['7', '007', '12', '3'], {minLength: 1}), {nil: undefined}), (A, B, how, sideA, at, patids) => {
    const a = uid('A'), b = uid('B'); seedBatch(s, a, A.map(toRow), {columns: cols}); seedBatch(s, b, B.map(toRow), {columns: cols});
    const id = sideA ? a : b, n = (sideA ? A : B).length, seq = at % n;
    if (how === 'bad-json') s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND seq=?').run('{"Patient ID":', id, seq);
    if (how === 'not-object') s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND seq=?').run('[1]', id, seq);
    if (how === 'bad-patid') s.db.prepare('UPDATE rows SET patid=? WHERE batch=? AND seq=?').run('7a', id, seq);
    if (how.startsWith('records-')) s.db.prepare("UPDATE batches SET d=json_set(d,'$.records',json_extract(d,'$.records')+?) WHERE id=?").run(how === 'records-up' ? 1 : -1, id);
    if (how === 'row-deleted') s.db.prepare('DELETE FROM rows WHERE batch=? AND seq=?').run(id, seq);
    let result; try { result = cmp(s, a, b, patids ? {patids} : {}); } catch (e) { result = e; }
    assert.ok(result instanceof ReportError, `${how} produced a result`); assert.equal(result.code, 'SOURCE_READ_FAILED');
    s.db.exec('VACUUM'); // throws "SQL statements in progress" when a scan was left open
    const c = uid('C'); seedBatch(s, c, A.map(toRow), {columns: cols});
    assert.equal(cmp(s, c, c).totals.changed_patients, 0);
  }), {numRuns: runs(150)});
});

// B-DOC-255: a cached comparison is reused only for the same request. Oracle: a second Store on the same file with retention
// off (cacheMaxEntries 0) answers every request from scratch; every cached answer must equal it, through imports in between.
test('B-DOC-255 | every comparison answer from the calculation cache equals an uncached computation of the same request (direction, fields, exact patient IDs), with imports between requests', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-prop-store-')), file = path.join(dir, 'reports.sqlite');
  const s = new Store(file), fresh = new Store(file); fresh.cacheMaxEntries = 0;
  t.after(async () => { s.close(); fresh.close(); await rm(dir, {recursive: true, force: true, maxRetries: 5}); });
  const pool = ['X', 'Y', 'Z'].map(p => uid(p));
  fc.assert(fc.property(fc.array(fc.array(rowArb, {maxLength: 8}), {minLength: 3, maxLength: 3}), fc.array(fc.record({
    a: fc.nat(2), b: fc.nat(2), fields: fc.option(fc.subarray(cols, {minLength: 1}), {nil: undefined}), patids: fc.option(fc.subarray(['7', '007', '12', '3'], {minLength: 1}), {nil: undefined}),
    limit: fc.integer({min: 1, max: 3}), offset: fc.nat(3), importFirst: fc.boolean()}), {minLength: 1, maxLength: 8}), (sides, reqs) => {
    s.db.exec('BEGIN'); // seeding in one transaction keeps the file-backed store fast; requests run after COMMIT
    const ids = pool.map(p => uid(p)); sides.forEach((rows, i) => seedBatch(s, ids[i], rows.map(toRow), {columns: cols})); s.db.exec('COMMIT');
    for (const r of reqs) {
      if (r.importFirst) seedBatch(s, uid('I'), sides[0].map(toRow), {columns: cols});
      const v = {before_snapshot_id: ids[r.a], after_snapshot_id: ids[r.b], ...(r.fields ? {fields: r.fields} : {}), ...(r.patids ? {patids: r.patids} : {}), limit: r.limit, offset: r.offset};
      // Each request is followed by its mirror (same fields and patients, opposite direction).
      for (const q of [v, {...v, before_snapshot_id: v.after_snapshot_id, after_snapshot_id: v.before_snapshot_id}]) {
        const got = (() => { try { return cmp(s, q.before_snapshot_id, q.after_snapshot_id, q); } catch (e) { return e.code; } })();
        const want = (() => { try { return cmp(fresh, q.before_snapshot_id, q.after_snapshot_id, q); } catch (e) { return e.code; } })();
        assert.deepStrictEqual(got, want, JSON.stringify(q));
      }
    }
  }), {numRuns: runs(40)});
  assert.ok(s.calculations.size > 0, 'the cache was exercised');
});

// B-DOC-256: medication and diagnosis history snapshots compare their original form rows, exactly as any other source rows
// would compare, and give no follow-up query that would point at normalized entries.
test('B-DOC-256 | history comparisons count and classify original form rows exactly as the same rows compare in a plain domain, with no normalized-entry follow-up queries', t => {
  const s = memStore(t);
  fc.assert(fc.property(fc.constantFrom(['medications', 'medication-history'], ['diagnoses', 'diagnosis-history']), fc.array(rowArb, {maxLength: 8}), fc.array(rowArb, {maxLength: 8}), ([domain, report], A, B) => {
    const ids = ['HA', 'HB', 'PA', 'PB'].map(uid), q = {extra: {quality: {source_rows: 0, entries: 0}}};
    seedBatch(s, ids[0], A.map(toRow), {report, columns: cols, ...q}); seedBatch(s, ids[1], B.map(toRow), {report, columns: cols, ...q});
    seedBatch(s, ids[2], A.map(toRow), {columns: cols}); seedBatch(s, ids[3], B.map(toRow), {columns: cols});
    const h = snapshotChanges(s, {domain, before_snapshot_id: ids[0], after_snapshot_id: ids[1], limit: 500}), p = cmp(s, ids[2], ids[3]);
    assert.deepStrictEqual(h.totals, p.totals);
    assert.equal(h.totals.before_rows, A.length); assert.equal(h.totals.after_rows, B.length);
    assert.deepStrictEqual(h.patients, p.patients.map(({example_queries, ...rest}) => rest));
    assert.ok(h.patients.every(x => !('example_queries' in x)));
  }), {numRuns: runs(150)});
});

// B-DOC-234: one underlying set of dated rows observed through two rolling windows (the later one shifted forward).
// Event-dated domains: nothing is ever "removed" because it aged out, and the additions are exactly the rows dated after
// the earlier window's end. Scheduled (future-dated) domains: both ends are aligned, so nothing changes at all.
const domainsFor = {
  discharges: {report: 'discharge-reason', field: 'Date of Discharge', kind: 'event', filters: {}},
  'services-closed': {report: 'provider-services-closed', field: 'Date of Service', kind: 'event', filters: {}},
  authorizations: {report: 'authorization-status', field: 'Begin Date', kind: 'scheduled', filters: {date_basis: 'authorization-start'}},
  'authorizations-end': {domain: 'authorizations', report: 'authorization-status', field: 'End Date', kind: 'scheduled', filters: {date_basis: 'authorization-end'}},
};
test('B-DOC-234 | the same rows seen through a later rolling window are never reported removed because they aged out; event domains add exactly the newly dated rows and future-dated domains report no change, and (fixed Dec 3 2026, DEFECT-STORE-03) any domain is refused as not comparable when the two windows share no day', t => {
  const s = memStore(t);
  fc.assert(fc.property(fc.constantFrom(...Object.keys(domainsFor)), fc.array(fc.record({patid: fc.constantFrom('7', '007', '12'), day: fc.option(fc.integer({min: -10, max: 80}), {nil: null}), n: fc.constantFrom('a', 'b')}), {maxLength: 14}),
    fc.integer({min: 0, max: 30}), fc.integer({min: 0, max: 40}), fc.integer({min: 0, max: 20}), fc.integer({min: 0, max: 20}), (name, D, s1, len, shiftStart, shiftEnd) => {
    const dm = domainsFor[name], domain = dm.domain ?? name, e1 = s1 + len, s2 = s1 + shiftStart, e2 = e1 + shiftEnd;
    if (s2 > e2) return;
    const columns = ['Patient ID', dm.field, 'N'];
    const capture = (lo, hi) => D.filter(r => r.day === null || r.day >= lo && r.day <= hi).map(r => ({patid: r.patid, d: {'Patient ID': r.patid, [dm.field]: r.day === null ? '' : mdy(r.day), N: r.n}}));
    const before = uid('W'), after = uid('W');
    seedBatch(s, before, capture(s1, e1), {report: dm.report, columns, generatedAt: '2026-11-01T20:00:00.000Z', filters: {start_date: ymdOf(s1), end_date: ymdOf(e1), ...dm.filters}});
    seedBatch(s, after, capture(s2, e2), {report: dm.report, columns, generatedAt: '2026-11-02T20:00:00.000Z', filters: {start_date: ymdOf(s2), end_date: ymdOf(e2), ...dm.filters}});
    const request = {domains: [domain], pins: {[domain]: {before, after}}, limit: 500};
    // DEFECT-STORE-03 (fixed Dec 3 2026): when the later window starts after the earlier one ends, the two captures share no
    // day. A scheduled domain used to answer "no change" (empty window), an event domain "every later row added"; both are
    // now refused as not comparable.
    if (s2 > e1) { assert.throws(() => savedChanges(s, request), e => e.code === 'COMPARISON_SCOPE_MISMATCH' && /share no day/.test(e.message)); return; }
    const r = savedChanges(s, request).domains[domain];
    assert.equal(r.state, 'compared', JSON.stringify(r.error));
    assert.equal(r.totals.removed_content_rows, 0, 'rows that only aged out are not removals');
    const added = dm.kind === 'event' ? D.filter(x => x.day !== null && x.day > e1 && x.day >= s2 && x.day <= e2).length : 0;
    assert.equal(r.totals.added_content_rows, added);
  }), {numRuns: runs(250), examples: [['discharges', [{patid: '7', day: 2, n: 'a'}, {patid: '12', day: 35, n: 'b'}], 0, 30, 1, 1]]});
});

// B-DOC-235: Length of Stay and Age move with the export date. A capture pair that differs only there shows no change by
// default; compare_all_columns brings back exactly the patients whose rows differ; without both columns whole rows compare.
const admCols = ['Patient ID', 'Date of Birth', 'Length of Stay', 'Age', 'N'];
test('B-DOC-235 | admissions captures that differ only in Length of Stay and Age show no changed patient by default, compare_all_columns restores exactly the patients whose rows differ, and other domains are untouched', t => {
  const s = memStore(t);
  fc.assert(fc.property(fc.array(fc.record({patid: fc.constantFrom('7', '007', '12'), dob: fc.constantFrom('1/1/1980', '2/2/1990'), los: fc.nat(400), age: fc.integer({min: 18, max: 90}), n: fc.constantFrom('a', 'b'), bump: fc.constantFrom(0, 0, 1, 2, 3)}), {minLength: 1, maxLength: 10}),
    fc.constantFrom('both', 'age-only', 'none'), (rows, mode) => {
    const columns = admCols.filter(c => mode === 'both' || c !== 'Length of Stay' && (mode === 'age-only' || c !== 'Age'));
    const make = (r, later) => ({patid: r.patid, d: Object.fromEntries(columns.map(c => [c, {'Patient ID': r.patid, 'Date of Birth': r.dob, 'Length of Stay': String(r.los + (later && r.bump & 1 ? 1 : 0)), Age: String(r.age + (later && r.bump & 2 ? 1 : 0)), N: r.n}[c]]))});
    const before = uid('V'), after = uid('V');
    seedBatch(s, before, rows.map(r => make(r, false)), {columns, generatedAt: '2026-11-01T20:00:00.000Z'});
    seedBatch(s, after, rows.map(r => make(r, true)), {columns, generatedAt: '2026-11-02T20:00:00.000Z'});
    const run = extra => savedChanges(s, {domains: ['admissions'], pins: {admissions: {before, after}}, limit: 500, ...extra}).domains.admissions;
    const dflt = run({}), all = run({compare_all_columns: true});
    const vol = ['Length of Stay', 'Age'].filter(c => columns.includes(c));
    assert.deepStrictEqual(dflt.column_handling.excluded_columns, vol);
    const multiset = later => { const m = {}; for (const r of rows) (m[r.patid] ??= []).push(JSON.stringify(make(r, later).d)); for (const k in m) m[k].sort(); return m; };
    const b = multiset(false), a = multiset(true), differ = Object.keys(b).filter(k => JSON.stringify(b[k]) !== JSON.stringify(a[k])).sort();
    assert.deepStrictEqual(all.patients.map(p => p.patid).sort(), differ);
    const onlyVolatile = mode !== 'none' || !differ.length;
    if (mode !== 'none') assert.equal(dflt.totals.changed_patients, 0);
    else assert.deepStrictEqual(dflt.patients, all.patients);
    assert.ok(onlyVolatile);
  }), {numRuns: runs(200)});
  // Other domains keep whole rows even when a column of the same name is present.
  const dc = ['Patient ID', 'Date of Discharge', 'Length of Stay'], x = uid('D'), y = uid('D');
  seedBatch(s, x, [{patid: '7', d: {'Patient ID': '7', 'Date of Discharge': '', 'Length of Stay': '1'}}], {report: 'discharge-reason', columns: dc, generatedAt: '2026-11-01T20:00:00.000Z'});
  seedBatch(s, y, [{patid: '7', d: {'Patient ID': '7', 'Date of Discharge': '', 'Length of Stay': '2'}}], {report: 'discharge-reason', columns: dc, generatedAt: '2026-11-02T20:00:00.000Z'});
  const d = savedChanges(s, {domains: ['discharges'], pins: {discharges: {before: x, after: y}}}).domains.discharges;
  assert.deepStrictEqual(d.column_handling.excluded_columns, []); assert.equal(d.totals.changed_patients, 1);
});
