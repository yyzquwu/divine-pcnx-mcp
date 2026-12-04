// Comparison and saved-read invariants: snapshot-changes algebra, paging, the worker's byte-equal result, saved-changes
// selection and windows, compact coverage references, bulk discovery, pinned job data, source readiness and source sets.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store, key} from './store.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {savedChanges, fairWindow, changeDomains, selectChangePair, emptyWindow} from './saved-changes.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';
import {compactSnapshots} from './snapshot-compact.mjs';
import {snapshotBulk} from './snapshot-bulk.mjs';
import {jobData} from './live-data.mjs';
import {sourceReadiness} from './source-readiness.mjs';
import {sourceSet} from './source-set.mjs';
import {patientSource} from './source-context.mjs';
import {programs as packagedPrograms} from './report.mjs';
import {savedDate} from './patient-data.mjs';
import {fc, RUNS, product} from './prop.mjs';
import {runs, tempDir, seedBatch} from './proof-store-support.mjs';

const columns = ['Patient ID', 'S', 'N'];
const rowArb = fc.record({patid: fc.constantFrom('1', '01', '2', '10', '007'), S: fc.constantFrom('a', 'b', ''), N: fc.constantFrom(null, '', 'x')}, {requiredKeys: ['patid', 'S']})
  .map(r => ({patid: r.patid, d: {'Patient ID': r.patid, S: r.S, ...('N' in r ? {N: r.N} : {})}}));
const sideArb = fc.array(rowArb, {maxLength: 10});
let counter = 0;
const seedPair = (s, A, B) => { const a = `A${counter}`, b = `B${counter++}`; seedBatch(s, a, A, {columns}); seedBatch(s, b, B, {columns}); return [a, b]; };
const changes = (s, a, b, extra = {}) => snapshotChanges(s, {domain: 'admissions', before_snapshot_id: a, after_snapshot_id: b, limit: 500, ...extra});
const swapChange = c => c === 'only_before' ? 'only_after' : c === 'only_after' ? 'only_before' : c;
const mirrorPatient = p => ({patid: p.patid, change: swapChange(p.change), before_rows: p.after_rows, after_rows: p.before_rows, added_content_rows: p.removed_content_rows, removed_content_rows: p.added_content_rows,
  before_content_examples: p.after_content_examples, after_content_examples: p.before_content_examples, examples_truncated: p.examples_truncated, identity_verified: p.identity_verified,
  example_queries: Object.fromEntries([['before', p.example_queries.after], ['after', p.example_queries.before]].filter(([, x]) => x))});
const mirrorTotals = t => ({before_rows: t.after_rows, after_rows: t.before_rows, before_patients: t.after_patients, after_patients: t.before_patients, unchanged_patients: t.unchanged_patients, changed_patients: t.changed_patients,
  only_before: t.only_after, only_after: t.only_before, changed_in_both: t.changed_in_both, added_content_rows: t.removed_content_rows, removed_content_rows: t.added_content_rows});
const counts = q => q.patients.map(p => [p.patid, p.change, p.before_rows, p.after_rows, p.added_content_rows, p.removed_content_rows]);
const memStore = t => { const s = new Store(':memory:'); t.after(() => s.close()); return s; };

// ---------------------------------------------------------------- comparison algebra

// Argument (snapshot-changes.mjs:44-57): per patient, each side is reduced to a map content-hash -> occurrence count; for each
// hash n = after count - before count; added = sum of positive n, removed = sum of -n over negative n. With A on both sides
// every n is 0, so no patient is listed and every patient counts as unchanged.
test('INV-STORE-20 | PROVED-BY-ARGUMENT | changes(A, A) is empty: no changed patients, every patient unchanged', t => {
  const s = memStore(t);
  fc.assert(fc.property(sideArb, A => {
    const [a] = seedPair(s, A, []);
    const q = changes(s, a, a);
    assert.deepStrictEqual(q.patients, []);
    assert.equal(q.totals.changed_patients, 0); assert.equal(q.totals.added_content_rows, 0); assert.equal(q.totals.removed_content_rows, 0);
    assert.equal(q.totals.unchanged_patients, new Set(A.map(r => r.patid)).size);
  }));
});

// Argument: swapping the sides negates every n (lines 56-57), so added and removed swap, only_before and only_after swap
// (left/right swap), and the example references swap sides; the patient order is the patid merge order, which does not
// depend on which side is which.
test('INV-STORE-21 | PROVED-BY-ARGUMENT | changes(B, A) is the exact mirror image of changes(A, B), examples and follow-up queries included', t => {
  const s = memStore(t);
  fc.assert(fc.property(sideArb, sideArb, (A, B) => {
    const [a, b] = seedPair(s, A, B);
    const ab = changes(s, a, b), ba = changes(s, b, a);
    assert.deepStrictEqual(ba.patients.map(mirrorPatient), ab.patients);
    assert.deepStrictEqual(mirrorTotals(ba.totals), ab.totals);
  }));
});

// Independent oracle: per patient, the multiset intersection I of the two sides' row contents (whole rows; a missing member,
// null and "" are three different contents). Applying the change to A means removing |A|-|I| rows and adding |B|-|I| rows;
// the result is B exactly when removed = |A|-|I| and added = |B|-|I|, and unchanged patients have A = B as multisets.
test('INV-STORE-22 | PROVED-BY-ARGUMENT | applying changes(A, B) to A gives B as a multiset, per patient, with duplicates and null/blank/missing kept apart', t => {
  const s = memStore(t);
  const content = r => JSON.stringify(Object.entries(r.d).sort(([x], [y]) => x < y ? -1 : 1));
  fc.assert(fc.property(sideArb, sideArb, (A, B) => {
    const [a, b] = seedPair(s, A, B);
    const q = changes(s, a, b), byId = new Map(q.patients.map(p => [p.patid, p]));
    for (const id of new Set([...A, ...B].map(r => r.patid))) {
      const ca = A.filter(r => r.patid === id).map(content), cb = B.filter(r => r.patid === id).map(content);
      const left = [...cb]; let inter = 0;
      for (const c of ca) { const i = left.indexOf(c); if (i >= 0) { left.splice(i, 1); inter++; } }
      const p = byId.get(id);
      if (inter === ca.length && inter === cb.length) { assert.equal(p, undefined, `patient ${id} unchanged`); continue; }
      assert.equal(p.removed_content_rows, ca.length - inter); assert.equal(p.added_content_rows, cb.length - inter);
      assert.equal(p.before_rows, ca.length); assert.equal(p.after_rows, cb.length);
      assert.equal(p.change, !ca.length ? 'only_after' : !cb.length ? 'only_before' : 'changed_in_both');
    }
  }));
});

// Argument: the scan groups rows by patid (in a Map over rows read in stored order; the original ORDER BY patid scan is
// the fallback) and keeps only per-content counts, so the storage order of rows (seq) affects only which source row
// numbers are quoted as examples, never a count or a classification.
test('INV-STORE-23 | PROVED-BY-ARGUMENT | the change list (counts and classification) does not depend on row order on either side', t => {
  const s = memStore(t);
  fc.assert(fc.property(sideArb, sideArb, fc.infiniteStream(fc.nat()), (A, B, rnd) => {
    const shuffle = xs => xs.map(x => [rnd.next().value, x]).sort((p, q) => p[0] - q[0]).map(([, x]) => x);
    const [a, b] = seedPair(s, A, B), [a2, b2] = seedPair(s, shuffle(A), shuffle(B));
    const q1 = changes(s, a, b), q2 = changes(s, a2, b2);
    assert.deepStrictEqual(counts(q2), counts(q1)); assert.deepStrictEqual(q2.totals, q1.totals);
  }));
});

// Bound: k = 0..15 changed patients (plus unchanged ones), every limit 1..k+1, pages followed through next_query.arguments.
// Beyond the bound: the full list is computed once per (sources, selectors) and sliced by offset/limit (line 65), and
// next_offset is offset+returned while below changed_patients (line 67).
test('INV-STORE-24 | PROVED-BOUNDED | comparison pages followed through next_query list every changed patient exactly once, for every page size', t => {
  const s = memStore(t);
  let cases = 0;
  for (let k = 0; k <= 15; k++) {
    const A = Array.from({length: k + 2}, (_, i) => ({patid: String(100 + i), d: {'Patient ID': String(100 + i), S: 'a'}}));
    const B = A.map((r, i) => i < k ? {patid: r.patid, d: {...r.d, S: 'b'}} : r);
    const [a, b] = seedPair(s, A, B), full = changes(s, a, b).patients.map(p => p.patid);
    assert.equal(full.length, k);
    for (let limit = 1; limit <= k + 1; limit++) {
      const got = []; let args = {domain: 'admissions', before_snapshot_id: a, after_snapshot_id: b, limit};
      for (let pages = 0; ; pages++) {
        assert.ok(pages <= k + 1);
        const q = snapshotChanges(s, args); got.push(...q.patients.map(p => p.patid));
        if (q.next_offset === null) { assert.equal(q.next_query, undefined); break; }
        assert.equal(q.next_query.tool, 'pcnx_snapshot_changes'); args = q.next_query.arguments;
      }
      assert.deepStrictEqual(got, full); cases++;
    }
  }
  t.diagnostic(`${cases} (k, limit) cases`);
});

test('INV-STORE-25 | TESTED | a write to the store while a comparison runs (this or another connection) fails the comparison instead of returning a mixed result', async t => {
  const dir = await tempDir(t), file = path.join(dir, 'mid.sqlite');
  const s = new Store(file), other = new DatabaseSync(file);
  try {
    const A = [{patid: '1', d: {'Patient ID': '1', S: 'a'}}], B = [{patid: '1', d: {'Patient ID': '1', S: 'b'}}];
    const [a, b] = seedPair(s, A, B);
    let seq = 50;
    const writers = {other: () => other.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run('unrelated', seq++, '9', '', '', '', null, '{}'),
      own: () => s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run('unrelated', seq++, '9', '', '', '', null, '{}')};
    other.exec('PRAGMA foreign_keys=OFF'); s.db.exec('PRAGMA foreign_keys=OFF');
    for (const [where, method] of product(Object.keys(writers), ['batch', 'fresh'])) {
      let fired = false;
      const wrapped = Object.create(s, {[method]: {value(...x) { const r = s[method].apply(this, x); if (!fired) { fired = true; writers[where](); } return r; }}});
      s.calculations.clear();
      assert.throws(() => changes(wrapped, a, b), e => e.code === 'SOURCE_READ_FAILED', `${where} write during ${method}`);
      assert.ok(fired);
      assert.equal(changes(s, a, b).totals.changed_patients, 1, 'a retry after the write succeeds');
    }
  } finally { other.close(); s.close(); }
});

test('INV-STORE-26 | TESTED | the comparison worker returns byte-for-byte the direct result for snapshot comparisons and saved changes, and errors with the same code', async t => {
  const dir = await tempDir(t), file = path.join(dir, 'w.sqlite');
  const s = new Store(file), w = new ComparisonWorker(file, {maxPending: 2});
  try {
    const day = d => `2026-11-0${d}T20:00:00.000Z`;
    const cases = fc.sample(fc.tuple(sideArb, sideArb), {numRuns: runs(25), seed: 7});
    const ids = cases.map(([A, B], i) => { seedBatch(s, `wa${i}`, A, {columns, generatedAt: day(1)}); seedBatch(s, `wb${i}`, B, {columns, generatedAt: day(2)}); return [`wa${i}`, `wb${i}`]; });
    const same = async (v, op) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const direct = () => { try { return JSON.stringify((op === 'changes' ? savedChanges : snapshotChanges)(s, v)); } catch (e) { return `error ${e.code}`; } };
        const d1 = direct(); let viaWorker; try { viaWorker = JSON.stringify(await w.request(v, op)); } catch (e) { viaWorker = `error ${e.code}`; } const d2 = direct();
        if (d1 === d2) { assert.equal(viaWorker, d1); return; } // age_minutes ticked over between the reads; retry
      }
      assert.fail('direct result unstable');
    };
    for (const [a, b] of ids) for (const extra of [{}, {limit: 1}, {fields: ['S']}, {patids: ['01', '1']}]) await same({domain: 'admissions', before_snapshot_id: a, after_snapshot_id: b, ...extra});
    await same({domain: 'admissions', before_snapshot_id: 'missing', after_snapshot_id: 'wb0'});
    await same({domains: ['admissions'], limit: 2}, 'changes');
    await same({domains: ['admissions'], pins: {admissions: {before: 'wa1', after: 'wb1'}}}, 'changes');
    const burst = Array.from({length: 3}, () => w.request({domain: 'admissions', before_snapshot_id: 'wa0', after_snapshot_id: 'wb0'}).then(() => 'ok', e => e.code));
    assert.deepStrictEqual((await Promise.all(burst)).sort(), ['COMPARISON_BUSY', 'ok', 'ok'], 'the pending budget is enforced');
  } finally { await w.close(); s.close(); }
});

// ---------------------------------------------------------------- saved changes: windows and selection

// Domain (exhaustive): every change domain (authorizations with each of its three date bases and with none), and every
// before/after window whose four ends are drawn from {2026-01-01, 2026-02-01, 2026-03-01, "bad"}: 11 domain variants x 4^4.
// Checked on the real fairWindow: equal windows -> same_window; null exactly when there is no row date, the starts differ
// and the windows differ; otherwise from = the later valid start, and to = the after end (event dates) or the earlier
// valid end (scheduled dates).
const fwDates = ['2026-01-01', '2026-02-01', '2026-03-01', 'bad'];
const fwVariants = [...Object.keys(changeDomains).filter(d => d !== 'authorizations').map(d => [d, undefined]), ...['authorization-entry', 'authorization-start', 'authorization-end', undefined].map(b => ['authorizations', b])];
const valid = d => d !== 'bad';
test('INV-STORE-27 | PROVED-EXHAUSTIVE | fairWindow picks the same, a null or the aligned window exactly by its rules, for every window pair over 4 dates', () => {
  let n = 0;
  for (const [[domain, basis], bs, be, as, ae] of product(fwVariants, fwDates, fwDates, fwDates, fwDates)) {
    const mk = (start_date, end_date) => ({filters: {start_date, end_date, ...(basis ? {date_basis: basis} : {})}});
    const r = fairWindow(domain, mk(bs, be), mk(as, ae)), date = changeDomains[domain](mk(as, ae)); n++;
    if (bs === as && be === ae) { assert.deepStrictEqual(r, {rule: 'same_window', window: null}); continue; }
    if (!date) { assert.deepStrictEqual(r, bs === as ? {rule: 'same_start_later_end', window: null} : null); continue; }
    const from = [bs, as].filter(valid).sort().at(-1) ?? null;
    const to = date[1] === 'event' ? (valid(ae) ? ae : null) : [be, ae].filter(valid).sort()[0] ?? null;
    assert.deepStrictEqual(r, {rule: bs === as ? 'same_start_later_end' : 'aligned_window', window: {field: date[0], from, to, kind: date[1]}});
  }
  assert.equal(n, 11 * 256);
});

// Two captures whose export windows share no day were compared anyway before Dec 3 2026 (DEFECT-STORE-03). Later window
// wholly after the earlier one: an event-dated domain kept the later window, the earlier capture had no row in it, and every
// row was "added"; a scheduled domain got an empty window (from after to) and "0 changed". Later window wholly before the
// earlier one: an empty window, "0 changed". fairWindow itself still returns those windows (INV-STORE-27 above is
// unchanged); the selection (selectChangePair) and the pinned path now treat a dated pair that shares no day as "no
// comparison". Test-local definition, independent of the source: a pair with an aligned window shares no day when the
// window is empty, or when all four dates are valid, both windows are well formed and one ends before the other starts.
const disjoint = {before: {filters: {start_date: '2026-01-01', end_date: '2026-01-31', date_basis: 'authorization-start'}}, after: {filters: {start_date: '2026-03-01', end_date: '2026-03-31', date_basis: 'authorization-start'}}};
const noSharedDay = (before, after, fw) => {
  if (!fw?.window) return false;
  if (fw.window.from && fw.window.to && fw.window.from > fw.window.to) return true;
  const [bs, be, as, ae] = [before.filters.start_date, before.filters.end_date, after.filters.start_date, after.filters.end_date];
  return [bs, be, as, ae].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && savedDate(d) === d) && bs <= be && as <= ae && (be < as || ae < bs);
};
test('INV-STORE-28 | PROVED-EXHAUSTIVE | fixed Dec 3 2026 | DEFECT-STORE-03 | pcnx_changes never compares two dated captures whose windows share no day (either direction); every pair that shares a day is still selected exactly', () => {
  let n = 0; const seen = {empty: 0, earlierWhollyBefore: 0, earlierWhollyAfter: 0, sharedSingleDay: 0};
  for (const [[domain, basis], bs, be, as, ae] of product(fwVariants, fwDates, fwDates, fwDates, fwDates)) {
    const mk = (id, day, start_date, end_date) => ({id, generated_at: `2026-11-0${day}T20:00:00.000Z`, records: 0, columns: [], filters: {programs: ['ALL'], start_date, end_date, ...(basis ? {date_basis: basis} : {})}});
    const before = mk('b', 1, bs, be), after = mk('a', 2, as, ae), fw = fairWindow(domain, before, after);
    const isEmpty = !!(fw?.window?.from && fw.window.to && fw.window.from > fw.window.to), none = noSharedDay(before, after, fw);
    assert.equal(emptyWindow(fw), isEmpty);
    if (fw?.window) { seen.empty += isEmpty; seen.earlierWhollyBefore += none && be < as; seen.earlierWhollyAfter += none && ae < bs; seen.sharedSingleDay += !none && [bs, be, as, ae].every(valid) && (be === as || ae === bs); }
    for (const allow of [false, true]) {
      const r = selectChangePair([after, before], domain, allow ? {allow_scope_difference: true} : {}); n++;
      if (r.state === 'selected' && r.window) assert.ok(!noSharedDay(r.before, r.after, r), `${domain}/${basis} ${bs}..${be} vs ${as}..${ae}`);
      if (fw && !none) assert.deepStrictEqual(r, {state: 'selected', after, before, ...fw, skipped_newer: []});
      else if (allow) assert.deepStrictEqual([r.state, r.rule, r.window], ['selected', 'different_window_allowed', null]);
      else { assert.equal(r.state, 'not_comparable'); assert.equal(r.error.code, 'COMPARISON_SCOPE_MISMATCH'); assert.equal(r.skipped_newer[0].reason, none ? 'earlier_capture_windows_do_not_overlap' : 'no_earlier_capture_with_a_comparable_window'); }
    }
  }
  assert.equal(n, 2 * 11 * 256); for (const [k, c] of Object.entries(seen)) assert.ok(c > 0, k);
  // The two recorded minimal inputs, the other direction for an event domain, and shared single days, which stay comparisons.
  const one = (domain, b, a) => selectChangePair([{id: 'a', generated_at: '2026-03-02T20:00:00.000Z', filters: {programs: ['ALL'], ...a}}, {id: 'b', generated_at: '2026-02-01T20:00:00.000Z', filters: {programs: ['ALL'], ...b}}], domain, {});
  assert.equal(one('authorizations', disjoint.before.filters, disjoint.after.filters).state, 'not_comparable');
  assert.equal(one('discharges', {start_date: '2026-02-01', end_date: '2026-02-01'}, {start_date: '2026-01-01', end_date: '2026-01-01'}).state, 'not_comparable');
  assert.equal(one('services-closed', {start_date: '2026-10-01', end_date: '2026-10-31'}, {start_date: '2026-11-01', end_date: '2026-11-30'}).state, 'not_comparable');
  assert.deepStrictEqual(one('discharges', {start_date: '2026-01-01', end_date: '2026-02-01'}, {start_date: '2026-02-01', end_date: '2026-02-01'}).window, {field: 'Date of Discharge', from: '2026-02-01', to: '2026-02-01', kind: 'event'});
  assert.deepStrictEqual(one('services-closed', {start_date: '2026-10-01', end_date: '2026-11-01'}, {start_date: '2026-11-01', end_date: '2026-11-30'}).window, {field: 'Date of Service', from: '2026-11-01', to: '2026-11-30', kind: 'event'});
});
test('INV-STORE-28 pin | fixed Dec 3 2026: two authorization captures with disjoint windows are not comparable; allow_scope_difference compares the whole captures', t => {
  assert.deepStrictEqual(fairWindow('authorizations', disjoint.before, disjoint.after).window, {field: 'Begin Date', from: '2026-03-01', to: '2026-01-31', kind: 'scheduled'});
  const s = memStore(t), cols = ['Member ID', 'Begin Date', 'Request Status'];
  const rows = (id, date) => [{patid: id, d: {'Member ID': id, 'Begin Date': date, 'Request Status': 'Approved'}}];
  seedBatch(s, 'auth-jan', rows('000999', '01/15/2026'), {report: 'authorization-status', columns: cols, filters: disjoint.before.filters, generatedAt: '2026-02-01T20:00:00.000Z'});
  seedBatch(s, 'auth-mar', rows('000998', '03/15/2026'), {report: 'authorization-status', columns: cols, filters: disjoint.after.filters, generatedAt: '2026-03-02T20:00:00.000Z'});
  const r = savedChanges(s, {domains: ['authorizations']}).domains.authorizations;
  assert.equal(r.state, 'not_comparable'); assert.equal(r.error.code, 'COMPARISON_SCOPE_MISMATCH'); assert.match(r.error.message, /share no day/);
  assert.equal(r.totals, undefined, 'no change count is given');
  assert.deepStrictEqual([r.candidate.before.snapshot_id, r.candidate.after.snapshot_id], ['auth-jan', 'auth-mar']);
  assert.deepStrictEqual(r.skipped_newer.map(x => [x.snapshot_id, x.reason]), [['auth-mar', 'earlier_capture_windows_do_not_overlap'], ['auth-jan', 'no_earlier_day_capture']]);
  const allowed = savedChanges(s, {domains: ['authorizations'], allow_scope_difference: true}).domains.authorizations;
  assert.equal(allowed.state, 'compared'); assert.equal(allowed.rule, 'different_window_allowed'); assert.equal(allowed.comparison.window, undefined);
  assert.deepStrictEqual([allowed.totals.only_before, allowed.totals.only_after, allowed.totals.changed_patients], [1, 1, 2]);
  // Pinned: refused with the same code, and whole captures with allow_scope_difference.
  const pins = {authorizations: {before: 'auth-jan', after: 'auth-mar'}};
  assert.throws(() => savedChanges(s, {domains: ['authorizations'], pins}), e => e.code === 'COMPARISON_SCOPE_MISMATCH' && /share no day/.test(e.message));
  const pinned = savedChanges(s, {domains: ['authorizations'], pins, allow_scope_difference: true}).domains.authorizations;
  assert.deepStrictEqual([pinned.state, pinned.rule, pinned.totals.changed_patients], ['compared', 'different_window_allowed', 2]);
  // An older capture that does overlap is used instead of the newer disjoint one.
  const s2 = memStore(t);
  seedBatch(s2, 'auth-mar-early', rows('000998', '03/10/2026'), {report: 'authorization-status', columns: cols, filters: {start_date: '2026-03-01', end_date: '2026-03-15', date_basis: 'authorization-start'}, generatedAt: '2026-01-20T20:00:00.000Z'});
  seedBatch(s2, 'auth-jan', rows('000999', '01/15/2026'), {report: 'authorization-status', columns: cols, filters: disjoint.before.filters, generatedAt: '2026-02-01T20:00:00.000Z'});
  seedBatch(s2, 'auth-mar', rows('000998', '03/15/2026'), {report: 'authorization-status', columns: cols, filters: disjoint.after.filters, generatedAt: '2026-03-02T20:00:00.000Z'});
  const moved = savedChanges(s2, {domains: ['authorizations']}).domains.authorizations;
  assert.deepStrictEqual([moved.state, moved.rule, moved.window_handling.before.snapshot_id, moved.window_handling.from, moved.window_handling.to], ['compared', 'same_start_later_end', 'auth-mar-early', '2026-03-01', '2026-03-15']);
  assert.equal(moved.totals.changed_patients, 1);
});
test('INV-STORE-28 pin (event direction) | fixed Dec 3 2026: a November-window services capture is not compared with the previous day\'s October-window capture (it used to report every row added); the older November capture is used', t => {
  const s = memStore(t), cols = ['Patient ID', 'Date of Service', 'N'];
  const rows = (id, date) => [{patid: id, d: {'Patient ID': id, 'Date of Service': date, N: 'x'}}];
  const cap = (store, id, date, start_date, end_date, at) => seedBatch(store, id, rows('000999', date), {report: 'provider-services-closed', columns: cols, filters: {start_date, end_date}, generatedAt: at});
  cap(s, 'nov-1', '11/01/2026', '2026-11-01', '2026-11-30', '2026-11-01T20:00:00.000Z');
  cap(s, 'oct-2', '10/15/2026', '2026-10-01', '2026-10-31', '2026-11-02T20:00:00.000Z');
  cap(s, 'nov-3', '11/01/2026', '2026-11-01', '2026-11-30', '2026-11-03T20:00:00.000Z');
  const r = savedChanges(s, {domains: ['services-closed']}).domains['services-closed'];
  assert.deepStrictEqual([r.state, r.rule, r.window_handling.before.snapshot_id, r.window_handling.after.snapshot_id, r.totals.changed_patients], ['compared', 'same_window', 'nov-1', 'nov-3', 0]);
  const s2 = memStore(t);
  cap(s2, 'oct-2', '10/15/2026', '2026-10-01', '2026-10-31', '2026-11-02T20:00:00.000Z');
  cap(s2, 'nov-3', '11/01/2026', '2026-11-01', '2026-11-30', '2026-11-03T20:00:00.000Z');
  const refused = savedChanges(s2, {domains: ['services-closed']}).domains['services-closed'];
  assert.deepStrictEqual([refused.state, refused.error.code, refused.skipped_newer[0].reason], ['not_comparable', 'COMPARISON_SCOPE_MISMATCH', 'earlier_capture_windows_do_not_overlap']);
  assert.match(refused.error.message, /2026-10-01 to 2026-10-31 and the later one 2026-11-01 to 2026-11-30/);
  assert.throws(() => savedChanges(s2, {domains: ['services-closed'], pins: {'services-closed': {before: 'oct-2', after: 'nov-3'}}}), e => e.code === 'COMPARISON_SCOPE_MISMATCH');
});

// Guard for DEFECT-STORE-03. Oracle: a frozen copy of the pair selection as it was on Dec 3 2026 before the fix (pick() over
// a record list, with fairWindow inlined as it was). Domain: generated capture lists of 1-12 records in any stored order
// (newest-first is typical, not assumed) over every change domain and authorization date basis: month windows, rolling
// windows ending on the capture day, fixed long windows, single-day windows, same-day recaptures, site-only and multi-site
// captures, an unreadable date, capture times on both sides of the Pacific midnight, and requests with or without
// start_date, since and allow_scope_difference; each list is also tried in reverse stored order, so an earlier-day capture
// can hold a later window than the newer one (both directions). Claim: whenever today's selected pair shares a day
// (noSharedDay false, which includes no-date domains, same_window and same_start_later_end), the new selection is
// deep-equal to it (same after, before, rule, window, skipped_newer, error); when it does not, the new one is another pair
// that shares a day, the whole-capture fallback (allow_scope_difference) or COMPARISON_SCOPE_MISMATCH. No new selection
// with a window ever fails to share a day.
const todayObj = v => v && typeof v === 'object' && !Array.isArray(v);
const todayYmd = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && savedDate(v) === v;
const todayPacific = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'});
const todayDay = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? todayPacific.format(new Date(t)) : null; };
const todayScope = (a, b) => JSON.stringify([...(a.filters?.programs ?? [])].sort()) === JSON.stringify([...(b.filters?.programs ?? [])].sort()) && (a.filters?.date_basis ?? '') === (b.filters?.date_basis ?? '');
const todayMeta = b => ({snapshot_id: b.id, generated_at: b.generated_at, pacific_day: todayDay(b.generated_at), start_date: b.filters?.start_date ?? null, end_date: b.filters?.end_date ?? null, programs: b.filters?.programs ?? null, date_basis: b.filters?.date_basis ?? null, records: b.records});
function todayFairWindow(domain, before, after) {
  const f = before.filters ?? {}, g = after.filters ?? {}, date = changeDomains[domain](after);
  if (f.start_date === g.start_date && f.end_date === g.end_date) return {rule: 'same_window', window: null};
  if (!date) return f.start_date === g.start_date ? {rule: 'same_start_later_end', window: null} : null;
  const [field, kind] = date, from = [f.start_date, g.start_date].filter(todayYmd).sort().at(-1) ?? null, to = kind === 'event' ? (todayYmd(g.end_date) ? g.end_date : null) : [f.end_date, g.end_date].filter(todayYmd).sort()[0] ?? null;
  return {rule: f.start_date === g.start_date ? 'same_start_later_end' : 'aligned_window', window: {field, from, to, kind}};
}
function todaySelect(records, domain, v) {
  const all = records.filter(b => todayObj(b?.filters) && Array.isArray(b.filters.programs));
  const allSites = all.filter(b => b.filters.programs.length === 1 && b.filters.programs[0] === 'ALL' && todayDay(b.generated_at) && (v.start_date === undefined || b.filters.start_date === v.start_date));
  if (!allSites.length) return {state: 'missing', error: {code: 'NO_SNAPSHOT', message: 'No saved ALL-sites snapshot of this report' + (v.start_date ? ' with that start_date' : '') + '. Missing saved data is unknown, not "no changes".'}};
  const skipped = []; let fallback = null;
  for (const after of allSites.slice(0, 10)) {
    const day = todayDay(after.generated_at), idx = all.indexOf(after);
    const earlier = all.slice(idx + 1).filter(b => todayScope(b, after) && (v.start_date === undefined || b.filters.start_date === v.start_date) && todayDay(b.generated_at) && todayDay(b.generated_at) < day && (v.since === undefined || todayDay(b.generated_at) <= v.since));
    for (const before of earlier) { const fw = todayFairWindow(domain, before, after); if (fw) return {state: 'selected', after, before, ...fw, skipped_newer: skipped}; }
    if (earlier.length && !fallback) fallback = {after, before: earlier[0]};
    skipped.push({...todayMeta(after), reason: earlier.length ? 'no_earlier_capture_with_a_comparable_window' : 'no_earlier_day_capture'});
  }
  if (fallback && v.allow_scope_difference) return {state: 'selected', ...fallback, rule: 'different_window_allowed', window: null, skipped_newer: skipped.slice(0, skipped.findIndex(s => s.snapshot_id === fallback.after.id))};
  return {state: fallback ? 'not_comparable' : 'no_previous_capture', skipped_newer: skipped, ...(fallback ? {candidate: {after: todayMeta(fallback.after), before: todayMeta(fallback.before)}} : {}), error: fallback ? {code: 'COMPARISON_SCOPE_MISMATCH', message: 'The previous capture has a different start date and this report has no row date to align windows. Set allow_scope_difference after reviewing both windows, or pass start_date.'} : {code: 'NO_SNAPSHOT', message: 'No earlier-day capture with the same report, sites and date basis' + (v.since ? ' on or before since' : '') + '. Missing saved data is unknown, not "no changes".'}};
}
const iso = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const captureArb = fc.record({
  day: fc.integer({min: 1, max: 6}), hour: fc.constantFrom('02', '07', '08', '15', '23'), minute: fc.integer({min: 0, max: 59}),
  programs: fc.oneof({weight: 6, arbitrary: fc.constant(['ALL'])}, {weight: 1, arbitrary: fc.constantFrom(['Cedar Alpha'], ['Birch Beta', 'Cedar Alpha'], ['Cedar Alpha', 'Birch Beta'])}),
  basis: fc.constantFrom('authorization-entry', 'authorization-start', 'authorization-end', undefined),
  window: fc.oneof(
    fc.integer({min: 8, max: 12}).map(m => ['month', m]),
    fc.constantFrom(['rolling', 30], ['rolling', 31], ['rolling', 7], ['rolling', 0]),
    fc.constantFrom(['fixed', '2020-01-01', '2026-12-31'], ['fixed', '2026-01-01', '2026-11-30'], ['fixed', '2026-11-01', '2026-11-01'], ['fixed', '2027-01-01', '2027-03-31']),
    fc.constant(['bad'])),
});
const toRecord = (c, i) => {
  const capDay = iso(2026, 11, c.day + (Number(c.hour) < 8 ? -1 : 0)); // the Pacific day for UTC hours before 08
  const [start_date, end_date] = c.window[0] === 'month' ? [iso(2026, c.window[1], 1), iso(2026, c.window[1] + 1, 0)] : c.window[0] === 'rolling' ? [iso(2026, 11, Number(capDay.slice(8)) - c.window[1]), capDay] : c.window[0] === 'fixed' ? [c.window[1], c.window[2]] : ['2026-02-30', capDay];
  return {id: `cap-${i}`, report: 'x', generated_at: `2026-11-0${c.day}T${c.hour}:${String(c.minute).padStart(2, '0')}:00.000Z`, records: i, columns: ['Patient ID'], filters: {programs: c.programs, start_date, end_date, ...(c.basis ? {date_basis: c.basis} : {})}};
};
const listArb = fc.array(captureArb, {minLength: 1, maxLength: 12}).chain(caps => {
  const recs = caps.map(toRecord);
  // Same-day recaptures: sometimes repeat a capture's window an hour later.
  return fc.tuple(fc.constant(recs), fc.boolean(), fc.boolean()).map(([r, recap, newestFirst]) => {
    const list = recap && r.length ? [...r, {...r[0], id: 'recap', generated_at: r[0].generated_at.replace(/T(\d\d)/, (m, h) => `T${String(Math.min(23, Number(h) + 1)).padStart(2, '0')}`)}] : r;
    return newestFirst ? [...list].sort((a, b) => b.generated_at.localeCompare(a.generated_at)) : list;
  });
});
const requestArb = fc.record({start_date: fc.option(fc.constantFrom('2026-11-01', '2026-10-01', '2020-01-01', '2026-10-05'), {nil: undefined}), since: fc.option(fc.constantFrom('2026-11-02', '2026-11-04', '2026-10-31'), {nil: undefined}), allow_scope_difference: fc.option(fc.boolean(), {nil: undefined})})
  .map(v => Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)));
test('INV-STORE-28 guard | TESTED | DEFECT-STORE-03 fix: every selection whose two windows share a day is exactly today\'s (frozen oracle over generated capture lists, both directions)', () => {
  const tally = {identical: 0, moved_to_older_or_other_capture: 0, became_not_comparable: 0, became_whole_capture_allowed: 0, old_earlier_wholly_before: 0, old_earlier_wholly_after_or_empty: 0};
  fc.assert(fc.property(fc.constantFrom(...fwVariants), listArb, requestArb, fc.boolean(), ([domain, basis], list, v, reverse) => {
    const based = basis === undefined ? list : list.map(r => ({...r, filters: {...r.filters, date_basis: r.filters.date_basis ?? basis}}));
    const records = reverse ? [...based].reverse() : based;
    const old = todaySelect(records, domain, v), now = selectChangePair(records, domain, v);
    if (now.state === 'selected' && now.window) assert.ok(!noSharedDay(now.before, now.after, now) && (!now.window.from || !now.window.to || now.window.from <= now.window.to));
    const oldNone = old.state === 'selected' && noSharedDay(old.before, old.after, old);
    if (!oldNone) { assert.deepStrictEqual(now, old); tally.identical++; return; }
    if (old.before.filters.end_date < old.after.filters.start_date) tally.old_earlier_wholly_before++; else tally.old_earlier_wholly_after_or_empty++;
    if (now.state === 'selected' && now.rule === 'different_window_allowed') { assert.equal(v.allow_scope_difference, true); tally.became_whole_capture_allowed++; return; }
    if (now.state === 'selected') { assert.ok(now.after !== old.after || now.before !== old.before); tally.moved_to_older_or_other_capture++; return; }
    assert.equal(now.state, 'not_comparable'); assert.equal(now.error.code, 'COMPARISON_SCOPE_MISMATCH'); tally.became_not_comparable++;
  }), {numRuns: runs(3000)});
  assert.ok(tally.identical > 0 && tally.moved_to_older_or_other_capture + tally.became_not_comparable > 0, JSON.stringify(tally));
  if (process.env.PCNX_GUARD_TALLY) console.log('[guard STORE-03]', JSON.stringify(tally));
});

test('INV-STORE-29 | TESTED | saved changes compare the newest comparable ALL-sites capture with a capture of the same report, sites and date basis from an earlier Pacific day', t => {
  const s = memStore(t);
  const capArb = fc.record({programs: fc.constantFrom(['ALL'], [packagedPrograms[0]], [packagedPrograms[1], packagedPrograms[0]]), day: fc.integer({min: 1, max: 4}), hour: fc.constantFrom('03', '07', '09', '20'), start: fc.constantFrom('2026-01-01', '2026-02-01'), report: fc.constantFrom('census', 'discharge-reason')});
  let run = 0;
  fc.assert(fc.property(fc.array(capArb, {minLength: 1, maxLength: 7}), caps => {
    const tag = `s${run++}`; s.db.exec('DELETE FROM rows; DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs');
    caps.forEach((c, i) => seedBatch(s, `${tag}-${i}`, [{patid: '1', d: {'Patient ID': '1', 'Date of Discharge': '01/05/2026', v: String(i)}}], {report: c.report, columns: ['Patient ID', 'Date of Discharge', 'v'], filters: {programs: c.programs, start_date: c.start, end_date: '2026-03-31'}, generatedAt: `2026-11-0${c.day}T${c.hour}:00:00.000Z`}));
    const r = savedChanges(s, {domains: ['admissions', 'discharges']});
    for (const [domain, report] of [['admissions', 'census'], ['discharges', 'discharge-reason']]) {
      const d = r.domains[domain]; if (d.state !== 'compared') continue;
      const before = s.batch(d.window_handling.before.snapshot_id), after = s.batch(d.window_handling.after.snapshot_id);
      assert.equal(before.report, report); assert.equal(after.report, report);
      assert.deepStrictEqual(after.filters.programs, ['ALL']);
      assert.deepStrictEqual([...before.filters.programs].sort(), [...after.filters.programs].sort());
      assert.ok(d.window_handling.before.pacific_day < d.window_handling.after.pacific_day);
    }
  }), {numRuns: runs(150)});
});

// Argument (saved-changes.mjs:76-81, 100): next_query carries pins {before, after}; a pinned page skips selection (pick)
// entirely and reads those two immutable captures, so later captures cannot change what page 2 compares.
test('INV-STORE-30 | PROVED-BY-ARGUMENT | a saved-changes continuation compares the same two captures even after newer captures arrive; pages cover the list once', t => {
  const s = memStore(t), cols = ['Patient ID', 'S'];
  const mk = (n, v) => Array.from({length: n}, (_, i) => ({patid: String(i), d: {'Patient ID': String(i), S: v}}));
  seedBatch(s, 'old', mk(5, 'a'), {columns: cols, generatedAt: '2026-11-01T20:00:00.000Z'});
  seedBatch(s, 'new', mk(5, 'b'), {columns: cols, generatedAt: '2026-11-02T20:00:00.000Z'});
  const full = savedChanges(s, {domains: ['admissions']}).domains.admissions.patients.map(p => p.patid);
  const p1 = savedChanges(s, {domains: ['admissions'], limit: 2}).domains.admissions;
  seedBatch(s, 'newer', mk(5, 'c'), {columns: cols, generatedAt: '2026-11-03T20:00:00.000Z'});
  const got = p1.patients.map(p => p.patid); let next = p1.next_query;
  while (next) { const d = savedChanges(s, next.arguments).domains.admissions; assert.equal(d.window_handling.before.snapshot_id, 'old'); assert.equal(d.window_handling.after.snapshot_id, 'new'); got.push(...d.patients.map(p => p.patid)); next = d.next_query; }
  assert.deepStrictEqual(got, full);
  assert.equal(savedChanges(s, {domains: ['admissions']}).domains.admissions.window_handling.after.snapshot_id, 'newer', 'an unpinned call moves on');
});

// ---------------------------------------------------------------- compact references, bulk discovery, pinned job data

// Argument (snapshot-compact.mjs:5-8): refs are assigned by the JSON text of the coverage value, first occurrence first,
// and profiles[ref] holds that first value; for JSON data (what the store holds) equal JSON text means equal values.
test('INV-STORE-31 | PROVED-BY-ARGUMENT | compact coverage references resolve to exactly the original coverage; equal values share a reference, different values never do', () => {
  const cov = fc.oneof(fc.constant(undefined), fc.constantFrom({pages: 1}, {pages: 2}, {pages: 1, complete: true}, null, 'partial', [1, 2], [2, 1], {nested: {a: '01'}}, {nested: {a: '1'}}));
  fc.assert(fc.property(fc.array(cov, {maxLength: 8}), fc.boolean(), (covs, nested) => {
    const snaps = covs.map((c, i) => ({snapshot_id: `s${i}`, ...(c === undefined ? {} : {coverage: structuredClone(c)})}));
    const q = nested ? {patients: [{actions: {chart: {snapshots: snaps}}}]} : {snapshots: snaps};
    const out = compactSnapshots(structuredClone(q)), list = nested ? out.patients[0].actions.chart.snapshots : out.snapshots;
    list.forEach((s, i) => {
      if (covs[i] === undefined) { assert.equal('coverage_ref' in s, false); return; }
      assert.deepStrictEqual(out.coverage_profiles[s.coverage_ref], covs[i]);
      list.forEach((u, j) => { if (covs[j] !== undefined) assert.equal(u.coverage_ref === s.coverage_ref, JSON.stringify(covs[i]) === JSON.stringify(covs[j])); });
    });
  }));
});

test('INV-STORE-32 | TESTED | bulk discovery gives padded and unpadded spellings of one chart ID the same saved snapshots and names each other as overlaps', t => {
  const s = memStore(t);
  let run = 0;
  fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom('7', '999', '0'), fc.constantFrom('chart', 'index', 'profile', 'loc'), fc.constantFrom('complete', 'failed')), {maxLength: 8}), fc.constantFrom('7', '999', '0'), (saved, base) => {
    const tag = `bk${run++}`; s.db.exec("DELETE FROM jobs");
    saved.forEach(([patid, action, state], i) => s.save({id: `${tag}-${i}`, filters: {report: 'patient-documents', action, patid, programs: ['ALL'], format: 'json'}, state, result: {identity: {patid}, generated_at: '2026-11-01T00:00:00.000Z'}}));
    const spellings = [base, `0${base}`, `00${base}`];
    const r = snapshotBulk(s, {patids: spellings, snapshots_per_action: 3});
    const strip = p => JSON.stringify(p.actions);
    assert.equal(new Set(r.patients.map(strip)).size, 1, 'one answer for every spelling');
    for (const p of r.patients) assert.deepStrictEqual(p.padding_overlap_inputs, spellings.filter(x => x !== p.requested_patid));
    const want = saved.filter(([patid, action, state]) => patid === base && action === 'chart' && state === 'complete').length;
    assert.equal(r.patients[0].actions.chart.records, want);
  }), {numRuns: runs(150)});
});

// Bound: n = 0..12 saved rows, every limit 1..n+1. jobData reads one job's own batch by id (live-data.mjs:23-25), ordered by
// seq with LIMIT/OFFSET, so pages are pinned to the job and later captures cannot enter them.
test('INV-STORE-33 | PROVED-BOUNDED | job data pages are pinned to the job: every row exactly once in source order with its source row number, for every page size', t => {
  const s = memStore(t);
  let cases = 0;
  for (let n = 0; n <= 12; n++) {
    seedBatch(s, `jd${n}`, Array.from({length: n}, (_, i) => ({patid: '000999', d: {'Patient ID': '000999', tag: i}})));
    seedBatch(s, `jd${n}-later`, [{patid: '1', d: {'Patient ID': '1', tag: 'later'}}]);
    for (let limit = 1; limit <= n + 1; limit++) {
      const got = [], nums = []; let offset = 0;
      for (;;) { const q = jobData(s, `jd${n}`, {limit, offset}); got.push(...q.rows.map(r => r.tag)); nums.push(...q.source_row_numbers); if (q.next_offset === null) break; offset = q.next_offset; }
      assert.deepStrictEqual(got, Array.from({length: n}, (_, i) => i)); assert.deepStrictEqual(nums, Array.from({length: n}, (_, i) => i + 1)); cases++;
    }
  }
  s.save({id: 'jd-running', filters: {report: 'census', programs: ['ALL'], format: 'csv'}, state: 'running'});
  assert.equal(jobData(s, 'jd-running').rows, null, 'no rows before completion');
  s.save({...s.job('jd3'), result: {snapshot_id: 'jd4'}});
  assert.throws(() => jobData(s, 'jd3'), e => e.code === 'SOURCE_READ_FAILED', 'a job pointing at another capture is refused');
  t.diagnostic(`${cases} (n, limit) cases`);
});

// ---------------------------------------------------------------- readiness and source sets

const reqArb = fc.record({programs: fc.constantFrom(['ALL'], [packagedPrograms[0]], [packagedPrograms[0], packagedPrograms[1]], [packagedPrograms[1], packagedPrograms[0]]), start_date: fc.constantFrom('2026-01-01', '2026-01-02'), end_date: fc.constantFrom('2026-01-31', '2026-02-28')});
test('INV-STORE-34 | TESTED | readiness offers only a capture whose export parameters equal the request exactly (programs as a set), the newest such capture', t => {
  const s = memStore(t);
  let run = 0;
  fc.assert(fc.property(fc.array(fc.tuple(reqArb, fc.integer({min: 1, max: 50})), {maxLength: 8}), reqArb, (caps, want) => {
    const tag = `rd${run++}`; s.db.exec('DELETE FROM rows; DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs');
    caps.forEach(([f, minutes], i) => seedBatch(s, `${tag}-${i}`, [{patid: '1', d: {'Patient ID': '1'}}], {filters: f, generatedAt: new Date(Date.now() - minutes * 60000).toISOString()}));
    const r = sourceReadiness(s, {requests: [{report: 'census', ...want}], max_age_minutes: 60}).requests[0];
    const same = ([f]) => f.start_date === want.start_date && f.end_date === want.end_date && JSON.stringify([...f.programs].sort()) === JSON.stringify([...want.programs].sort());
    const matches = caps.map((c, i) => [c, i]).filter(([c]) => same(c)).sort(([[, m1], i1], [[, m2], i2]) => m1 - m2 || i2 - i1);
    assert.equal(r.source?.snapshot_id ?? null, matches.length ? `${tag}-${matches[0][1]}` : null);
  }), {numRuns: runs(200)});
});

test('INV-STORE-35 | TESTED | a source set\'s fingerprint does not depend on request order or program order, and a respelled duplicate request is refused', t => {
  const s = memStore(t);
  seedBatch(s, 'ss-1', [{patid: '1', d: {'Patient ID': '1'}}], {filters: {programs: [packagedPrograms[0], packagedPrograms[1]], start_date: '2026-01-01', end_date: '2026-01-31'}});
  fc.assert(fc.property(fc.uniqueArray(reqArb, {minLength: 1, maxLength: 4, selector: r => JSON.stringify([[...r.programs].sort(), r.start_date, r.end_date])}), fc.infiniteStream(fc.nat()), (reqs, rnd) => {
    const requests = reqs.map(r => ({report: 'census', ...r}));
    const respelled = requests.map(r => ({...r, programs: [...r.programs].reverse()})).map(x => [rnd.next().value, x]).sort((p, q) => p[0] - q[0]).map(([, x]) => x);
    const a = sourceSet(s, {requests}), b = sourceSet(s, {requests: respelled});
    assert.equal(b.source_fingerprint, a.source_fingerprint);
    assert.throws(() => sourceSet(s, {requests: [...requests, respelled[0]]}), e => e.code === 'INVALID_QUERY');
  }), {numRuns: runs(100)});
});

test('INV-STORE-36 | TESTED | the default patient source is the newest ALL-sites capture of the domain\'s own report, never a site-only or other-report capture', t => {
  const s = memStore(t);
  let run = 0;
  fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom('census', 'discharge-reason'), fc.constantFrom(['ALL'], [packagedPrograms[0]])), {maxLength: 6}), caps => {
    const tag = `ps${run++}`; s.db.exec('DELETE FROM rows; DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs');
    caps.forEach(([report, programs], i) => seedBatch(s, `${tag}-${i}`, [], {report, filters: {programs}}));
    const q = patientSource(s, 'admissions');
    const want = caps.map((c, i) => [c, i]).filter(([[r, p]]) => r === 'census' && p[0] === 'ALL').at(-1);
    assert.equal(q.state === 'available' ? q.snapshot.id : null, want ? `${tag}-${want[1]}` : null);
  }), {numRuns: runs(150)});
});
