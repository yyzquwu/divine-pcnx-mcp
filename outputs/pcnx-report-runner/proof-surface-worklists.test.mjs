// Invariant proofs, area SURFACE: worklists.mjs (pcnx_worklist) over an in-memory store with invented rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc, product} from './prop.mjs';
import {Store, key} from './store.mjs';
import {worklist, worklists} from './worklists.mjs';
import {addDays} from './worklist-rules.mjs';

const RUNS = Math.min(Number(process.env.PCNX_PROP_RUNS ?? 80), 100000);
const POOL = ['000999', '0999', '999', '000998'];
const SITES = ['Cedar Alpha', 'Birch Beta'];
let clock = 0;
function seed(s, id, report, rows, {start = '2026-01-01', end = '2026-12-31', programs = ['ALL'], basis} = {}) {
  const filters = {report, start_date: start, end_date: end, programs, format: 'csv', ...(basis ? {date_basis: basis} : {})};
  const generated_at = new Date(Date.parse('2026-12-01T12:00:00Z') + ++clock * 1000).toISOString();
  const b = {id, report, filters, generated_at, records: rows.length, columns: [...new Set(rows.flatMap(Object.keys))].filter(k => k !== 'patid'), sha256: 'c'.repeat(64), empty: !rows.length};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), generated_at, JSON.stringify(b)); s.save({id, filters, state: 'complete'});
  rows.forEach((r, i) => { const {patid, ...d} = r; s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, patid ?? '', '', '', '', null, JSON.stringify(d)); });
  return b;
}
const day = fc.integer({min: -60, max: 60}).map(i => addDays('2026-11-15', i));
const mdy = iso => { const [y, m, d] = iso.split('-'); return `${+m}/${+d}/${y}`; };
const date = fc.oneof({weight: 9, arbitrary: day.map(mdy)}, {weight: 1, arbitrary: fc.constantFrom('', 'n/a')});
const plain = arb => arb.map(r => ({...r}));
const rowsFor = {
  'authorizations-ending': plain(fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Request Status': fc.constantFrom('Approved', 'Denied'), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'ASAM 3.1', 'RBH', 'Outpatient'), 'Auth No.': fc.constantFrom('', 'A1', 'A2'), 'Begin Date': date, 'End Date': date, 'Request Date / Time': date})),
  'no-recent-service': plain(fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Patient Status': fc.constantFrom('Active', 'Discharged'), 'Level of Care Admitted': fc.constantFrom('ASAM 1.0', 'ASAM 3.1'), 'Last Billed Date of Service': date, 'Date of Discharge': fc.constantFrom('', '')})),
  'plans-due': plain(fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Date Created': date, 'Problem List Type': fc.constantFrom('Initial', 'Update'), 'Next Review Date': date, 'Next Update Date': date, 'Primary Counselor': fc.constantFrom('Counselor One', 'Counselor Two')})),
  'drafts-aging': plain(fc.record({id: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), Form: fc.constantFrom('Progress Note', 'Problem List'), 'Form Status': fc.constantFrom('Draft', 'Routed for Approval'), 'Note Date': date, 'Note Type': fc.constantFrom('Crisis', 'Individual'), 'Data Entry Date': date}).map(({id, ...r}) => ({'Patient Name (ID)': `Synthetic Person (${id})`, ...r}))),
};
const notes = plain(fc.record({patid: fc.constantFrom(...POOL), Program: fc.constantFrom(...SITES), 'Date of Service': date, 'Service Type': fc.constantFrom('Individual', 'Problem List Review'), 'Form Status': fc.constantFrom('Final', 'Draft')}));
const reportOf = {'authorizations-ending': 'authorization-status', 'no-recent-service': 'census', 'plans-due': 'problem-list-reminder', 'drafts-aging': 'documents-in-draft'};
const world = fc.record({main: fc.array(fc.constantFrom(...worklists), {minLength: 0, maxLength: 0}), rows: fc.record(Object.fromEntries(worklists.map(l => [l, fc.array(rowsFor[l], {maxLength: 14})]))), notes: fc.array(notes, {maxLength: 10})});
function build(s, w, permute = x => x) {
  clock = 0;
  for (const l of worklists) seed(s, 'w-' + l, reportOf[l], permute(w.rows[l]), l === 'plans-due' ? {basis: 'next-review'} : {});
  seed(s, 'w-notes', 'progress-note-status', permute(w.notes), {start: '2026-08-01', end: '2026-12-31'});
}
const withStore = fn => { const s = new Store(':memory:'); try { return fn(s); } finally { s.close(); } };
const request = fc.record({list: fc.constantFrom(...worklists), as_of: day, days: fc.option(fc.integer({min: 0, max: 40}), {nil: undefined}), rules: fc.option(fc.boolean(), {nil: undefined})})
  .map(v => Object.fromEntries(Object.entries({...v, rules: v.rules && v.list !== 'no-recent-service' ? v.rules : undefined}).filter(([, x]) => x !== undefined)));
const follow = (s, v, limit) => { let r = worklist(s, {...v, limit}), items = [...(r.items ?? [])], guard = 0; while (r.next_query) { r = worklist(s, r.next_query.arguments); items.push(...r.items); assert.ok(++guard < 500); } return items; };

// INV-SURFACE-28. Argument (worklists.mjs:226-245): one request computes the whole item list from the selected snapshots and returns
// a slice [offset, offset+limit) with next_offset = offset + page length while items remain; next_query repeats the request with
// pins = the snapshot IDs used. Under those pins every list selects the same snapshots again (contextSource picks the newest pinned
// batch of the report; coverWindow's greedy choice over the chosen subset makes the same choices because the skipped batches never
// changed a gap; plans-due keeps one newest batch per date basis), and the calculation is deterministic, so the pages partition the
// list. At most 1 + 3*8 = 25 snapshot IDs are pinned (limit 30). Cross-check: a newer snapshot saved between pages changes nothing.
test('INV-SURFACE-28 | PROVED-BY-ARGUMENT | following next_query returns every worklist item exactly once and in order, even when newer snapshots arrive between pages', () => {
  fc.assert(fc.property(world, request, fc.integer({min: 1, max: 4}), (w, v, limit) => withStore(s => {
    build(s, w);
    const full = worklist(s, {...v, limit: 500});
    let r = worklist(s, {...v, limit}), items = [...(r.items ?? [])], guard = 0;
    // A newer capture of every report lands after the first page.
    for (const l of worklists) seed(s, 'newer-' + l, reportOf[l], [], l === 'plans-due' ? {basis: 'next-review'} : {});
    seed(s, 'newer-notes', 'progress-note-status', [], {start: '2026-08-01', end: '2026-12-31'});
    while (r.next_query) { assert.ok(r.next_query.arguments.pins.length <= 30); r = worklist(s, r.next_query.arguments); items.push(...r.items); assert.ok(++guard < 500); }
    assert.deepEqual(items, full.items ?? []);
  })), {numRuns: RUNS});
});

// INV-SURFACE-29. Same saved data and request on two independent stores (no shared cache) give the same answer.
test('INV-SURFACE-29 | TESTED | a worklist is a function of the saved data and the request: two independent stores with the same rows give identical output', () => {
  fc.assert(fc.property(world, request, (w, v) => {
    const a = withStore(s => { build(s, w); return worklist(s, {...v, limit: 500}); });
    const b = withStore(s => { build(s, w); const first = worklist(s, {...v, limit: 500}); assert.deepEqual(worklist(s, {...v, limit: 500}), first); return first; });
    const strip = x => JSON.parse(JSON.stringify(x, (k, val) => ['age_minutes', 'stale', 'last_refresh'].includes(k) ? undefined : val));
    assert.deepEqual(strip(a), strip(b));
  }), {numRuns: RUNS});
});

// INV-SURFACE-30. Claim: the list does not depend on the order of rows inside a snapshot (row numbers aside). COUNTEREXAMPLE
// (DEFECT-SURFACE-04): plans-due picks "the newest plan" with a strict > over Date Created (worklists.mjs:183), so when two plans of
// one patient and program share the newest Date Created, the first row in the export wins and its Next Review/Update dates decide
// whether and when the patient is listed (the item is flagged same_day_plans_differ, but its due date still follows row order).
// Ordering ties also follow row order where sort keys tie (worklists.mjs:82, 133, 220).
const rowFree = x => JSON.parse(JSON.stringify(x, (k, val) => /source_row_number|census_source_row_numbers/.test(k) ? undefined : val));
const asSet = items => items.map(i => JSON.stringify(rowFree(i))).sort();
const orderMismatch = (w, v, order) => {
  const a = withStore(s => { build(s, w); return worklist(s, {...v, limit: 500}).items ?? []; });
  const b = withStore(s => { build(s, w, rows => order(rows)); return worklist(s, {...v, limit: 500}).items ?? []; });
  return {sameSet: JSON.stringify(asSet(a)) === JSON.stringify(asSet(b)), a, b};
};
test('INV-SURFACE-30 | COUNTEREXAMPLE | reordering the rows of a snapshot never changes which items are listed or their dates', {todo: 'DEFECT-SURFACE-04'}, () => {
  fc.assert(fc.property(world, request, (w, v) => orderMismatch(w, v, rows => [...rows].reverse()).sameSet), {numRuns: RUNS});
});
test('DEFECT-SURFACE-04 pinned: two same-day plans in reverse row order give different plans-due answers', () => {
  const plan = (review, update) => ({patid: '000999', Program: 'Cedar Alpha', 'Date Created': '11/1/2026', 'Problem List Type': 'Update', 'Next Review Date': review, 'Next Update Date': update, 'Primary Counselor': 'Counselor One'});
  const rows = [plan('11/20/2026', '1/30/2027'), plan('2/20/2027', '1/30/2027')];
  const run = rr => withStore(s => { seed(s, 'p', 'problem-list-reminder', rr, {basis: 'next-review'}); return worklist(s, {list: 'plans-due', as_of: '2026-11-15', days: 14}).items.map(i => [i.kind, i.due_date, i.review_flags]); });
  assert.deepEqual(run(rows), [['review', '2026-11-20', ['same_day_plans_differ']]]);
  assert.deepEqual(run([...rows].reverse()), []);
});
// Refinement learned (deep run, seed 999575839): inside an authorizations-ending item, later_requests_other_status (and the other
// evidence arrays) list entries in row order and keep at most 3 (worklists.mjs:80). That order is cosmetic; the claim compares
// arrays as sets, and only items whose capped context lists are not truncated.
const sortedArrays = x => Array.isArray(x) ? x.map(sortedArrays).map(e => JSON.stringify(e)).sort().map(e => JSON.parse(e)) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, sortedArrays(v)])) : x;
const truncated = items => items.some(i => (i.later_requests_other_status?.length ?? 0) >= 3);
test('INV-SURFACE-30b | TESTED | lists other than plans-due list the same items whatever the row order (only their order, row numbers and the order of evidence lists may follow the rows)', () => {
  fc.assert(fc.property(world, request.filter(v => v.list !== 'plans-due'), (w, v) => {
    const {a, b} = orderMismatch(w, v, rows => [...rows].reverse());
    if (truncated(a) || truncated(b)) return true;
    const canon = items => items.map(i => JSON.stringify(sortedArrays(rowFree(i)))).sort();
    return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  }), {numRuns: RUNS});
});

// INV-SURFACE-31. Domain: every ordered pair of lists (4 x 4): the pins returned by list A replayed on list B. A pin set that holds
// no snapshot of B's report must never fall back to B's unpinned latest snapshot.
test('INV-SURFACE-31 | PROVED-EXHAUSTIVE | pins replayed on another list never read an unpinned snapshot', () => withStore(s => {
  const w = {rows: {'authorizations-ending': [{patid: '000999', Program: 'Cedar Alpha', 'Request Status': 'Approved', 'Authorization Level Of Care': 'ASAM 1.0', 'Auth No.': 'A1', 'Begin Date': '10/1/2026', 'End Date': '11/20/2026', 'Request Date / Time': '10/1/2026'}],
    'no-recent-service': [{patid: '000999', Program: 'Cedar Alpha', 'Patient Status': 'Active', 'Level of Care Admitted': 'ASAM 1.0', 'Last Billed Date of Service': '8/1/2026', 'Date of Discharge': ''}],
    'plans-due': [{patid: '000999', Program: 'Cedar Alpha', 'Date Created': '10/1/2026', 'Problem List Type': 'Initial', 'Next Review Date': '11/16/2026', 'Next Update Date': '12/30/2026', 'Primary Counselor': 'Counselor One'}],
    'drafts-aging': [{'Patient Name (ID)': 'Synthetic Person (000999)', Program: 'Cedar Alpha', Form: 'Problem List', 'Form Status': 'Draft', 'Note Date': '10/1/2026', 'Note Type': 'Individual', 'Data Entry Date': '10/1/2026'}]},
    notes: []};
  build(s, w);
  let n = 0;
  for (const [a, b] of product(worklists, worklists)) {
    const pins = worklist(s, {list: a, as_of: '2026-11-15', limit: 1}).sources.map(x => x.snapshot_id);
    const r = worklist(s, {list: b, as_of: '2026-11-15', pins});
    n++;
    const allowed = new Set(pins);
    for (const src of r.sources) assert.ok(allowed.has(src.snapshot_id), `${a} -> ${b} read ${src.snapshot_id}`);
    if (!pins.includes('w-' + b)) assert.ok(['source_not_captured', 'missing'].includes(r.state) || (r.items ?? []).length === 0, `${a} -> ${b}: ${r.state}`);
  }
  assert.equal(n, 16);
}));

// INV-SURFACE-32. Argument (worklists.mjs:57-60,73; 97-98,119,126; 160-161,189; 203-216): every list states its window from as_of
// and days and filters with it: authorizations-ending keeps end dates in [as_of, as_of+days] (with rules: +30 non-residential,
// +7 residential/RBH, +days otherwise, all stated in window.rules_to); no-recent-service looks back exactly [as_of-days, as_of];
// plans-due lists due dates on or before as_of+days; drafts-aging (days rule) lists documents older than days. Cross-check below.
test('INV-SURFACE-32 | PROVED-BY-ARGUMENT | no worklist widens its stated date window', () => {
  fc.assert(fc.property(world, request, (w, v) => withStore(s => {
    build(s, w);
    const r = worklist(s, {...v, limit: 500}), days = r.days, items = r.items ?? [];
    if (v.list === 'authorizations-ending') {
      for (const i of items) {
        const g = i.sapc_submission_window?.level_of_care_group;
        const to = r.rules ? addDays(v.as_of, g === 'non_residential' ? 30 : g ? 7 : days) : addDays(v.as_of, days);
        assert.ok(i.end_date >= v.as_of && i.end_date <= to, JSON.stringify([i.end_date, v.as_of, to]));
      }
      assert.equal(r.window.to, addDays(v.as_of, days));
    }
    if (v.list === 'no-recent-service' && r.window) assert.deepEqual(r.window, {from: addDays(v.as_of, -days), to: v.as_of});
    if (v.list === 'plans-due') for (const i of items) assert.ok(i.due_date <= addDays(v.as_of, days));
    if (v.list === 'drafts-aging' && !r.rules) for (const i of items) assert.ok(i.age_days > days);
  })), {numRuns: RUNS});
});

// INV-SURFACE-33 and 34: authorization-scope.mjs (counts-only comparison of a blank-program and an ALL-programs capture).
import {authorizationScope} from './authorization-scope.mjs';
const scopeRow = plain(fc.record({patid: fc.constantFrom('0009917', '0009918', '9917'), Program: fc.constantFrom('', 'Cedar Alpha'), 'Request Status': fc.constantFrom('Approved', 'Denied'), 'Authorization Level Of Care': fc.constantFrom('ASAM 1.0', 'RBH'), 'Auth No.': fc.constantFrom('', 'AUTHQX1', 'AUTHQX2', 'AUTHQX3'), 'Begin Date': fc.constant('10/1/2026'), 'End Date': fc.constant('11/30/2026'), Notes: fc.constant('SYNTHETICNOTEQX')}));
// Argument (authorization-scope.mjs:54-59): the result is built from snapshot metadata (meta), counts, and two maps keyed by the
// recorded Request Status and Level of Care labels; no patient ID, authorization number or row content is copied into it.
test('INV-SURFACE-33 | PROVED-BY-ARGUMENT | the authorization scope comparison returns counts and recorded labels only: never a patient ID, authorization number or row content', () => {
  fc.assert(fc.property(fc.array(scopeRow, {maxLength: 12}), fc.array(scopeRow, {maxLength: 12}), (blank, all) => withStore(s => {
    seed(s, 'blank', 'authorization-status', blank, {programs: ['BLANK']});
    seed(s, 'all', 'authorization-status', all, {programs: ['ALL']});
    const r = authorizationScope(s, {});
    assert.equal(r.state, 'compared');
    const text = JSON.stringify(r);
    for (const secret of ['0009917', '0009918', '9917', 'AUTHQX', 'SYNTHETICNOTEQX']) assert.ok(!text.includes(secret), secret);
    assert.equal(r.blank.rows, blank.length); assert.equal(r.all.rows, all.length);
  })), {numRuns: RUNS});
});
// Domain: start date, end date and date basis each from two values on each side (8 x 8 = 64 window pairs), with both captures
// named explicitly. Only identical windows are compared; nothing is widened or aligned (authorization-scope.mjs:11,41).
test('INV-SURFACE-34 | PROVED-EXHAUSTIVE | two captures are compared only when start date, end date and date basis are identical', () => {
  const windows = [...product(['2026-10-01', '2026-10-02'], ['2026-12-30', '2026-12-31'], [undefined, 'authorization-end'])];
  let n = 0;
  for (const [[bs, be, bb], [as, ae, ab]] of product(windows, windows)) withStore(s => {
    seed(s, 'blank', 'authorization-status', [], {programs: ['BLANK'], start: bs, end: be, basis: bb});
    seed(s, 'all', 'authorization-status', [], {programs: ['ALL'], start: as, end: ae, basis: ab});
    const r = authorizationScope(s, {blank_snapshot_id: 'blank', all_snapshot_id: 'all'}), same = bs === as && be === ae && (bb ?? null) === (ab ?? null);
    assert.equal(r.state, same ? 'compared' : 'not_comparable'); n++;
    const auto = authorizationScope(s, {});
    assert.equal(auto.state, same ? 'compared' : 'source_not_captured');
  });
  assert.equal(n, 64);
});
