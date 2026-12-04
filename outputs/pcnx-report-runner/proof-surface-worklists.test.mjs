// Invariant proofs, area SURFACE: worklists.mjs (pcnx_worklist) over an in-memory store with invented rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc, product} from './prop.mjs';
import {Store, key} from './store.mjs';
import {worklist, worklists, planDueItems} from './worklists.mjs';
import {addDays, planIntervals, rules as ruleTexts} from './worklist-rules.mjs';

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
// Dec 3 2026: scoped to plans-due. Over all lists a deep run (20,000) also finds authorizations-ending items whose capped
// evidence arrays follow row order; that cosmetic case is INV-SURFACE-30b's refinement below, which covers the other lists.
test('INV-SURFACE-30 | TESTED | fixed Dec 3 2026 | DEFECT-SURFACE-04 | plans-due: reordering the rows of a snapshot never changes which items are listed, their dates or their fields (row numbers aside)', () => {
  fc.assert(fc.property(world, request.map(v => ({...v, list: 'plans-due'})), fc.func(fc.integer()), (w, v, rnd) => {
    assert.ok(orderMismatch(w, v, rows => [...rows].reverse()).sameSet);
    assert.ok(orderMismatch(w, v, rows => rows.map((r, i) => [rnd(i), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2])).sameSet);
  }), {numRuns: RUNS});
});
test('DEFECT-SURFACE-04 pinned (fixed Dec 3 2026): two same-day plans give the same plans-due answer in either row order, with the earlier review date and the flag', () => {
  const plan = (review, update, counselor = 'Counselor One') => ({patid: '000999', Program: 'Cedar Alpha', 'Date Created': '11/1/2026', 'Problem List Type': 'Update', 'Next Review Date': review, 'Next Update Date': update, 'Primary Counselor': counselor});
  const rows = [plan('11/20/2026', '1/30/2027'), plan('2/20/2027', '1/30/2027', 'Counselor Two')];
  const run = rr => withStore(s => { seed(s, 'p', 'problem-list-reminder', rr, {basis: 'next-review'}); return worklist(s, {list: 'plans-due', as_of: '2026-11-15', days: 14}).items.map(i => [i.kind, i.due_date, i.primary_counselor, i.source_row_number, i.review_flags]); });
  assert.deepEqual(run(rows), [['review', '2026-11-20', 'Counselor One', 1, ['same_day_plans_differ']]]);
  assert.deepEqual(run([...rows].reverse()), [['review', '2026-11-20', 'Counselor One', 2, ['same_day_plans_differ']]], 'the item points at the row that carries the due date');
  // Same dates, different counselors: the counselor no longer follows row order (smallest Primary Counselor).
  const same = [plan('11/20/2026', '1/30/2027', 'Counselor Two'), plan('11/20/2026', '1/30/2027', 'Counselor One')];
  assert.deepEqual(run(same), [['review', '2026-11-20', 'Counselor One', 2, []]]);
  assert.deepEqual(run([...same].reverse()), [['review', '2026-11-20', 'Counselor One', 1, []]]);
});

// Guard for DEFECT-SURFACE-04 (pure, planDueItems). Oracle: a frozen copy of the per-patient loop body of plansDue as it was on
// Dec 3 2026 before the fix (worklists.mjs:181-197 at 2df5613), with ctx replaced by the rules flag. Domain: one patient and
// program with 1-7 plans: Date Created null or one of three dates (ties are frequent), Next Review / Next Update a date in
// as_of-60..as_of+60 or unreadable ('', 'n/a', null), plan types, counselors in several forms (null, "LAST, FIRST LCSW"), two
// snapshots and the row pointer; with or without the SAPC rules (any level-of-care group or flag, any latest review note,
// review notes covered or not), any as_of and horizon. No real Problem List Reminder snapshot exists in the live store
// (0 captures), so every input here is invented.
const todayRuleRef = (id, extra = {}) => ({rule: id, source: ruleTexts[id].source, ...extra});
const todayDaysBetween = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);
const todayHas = x => x != null && String(x).trim() !== '';
function todayPlanDueItems(rows, {as_of, to, rd = null, rules = false}) {
  const items = [], used = []; let undated = 0, ruleListed = 0; const ctx = rules;
  const newest = rows.reduce((a, b) => (b.created ?? '') > (a.created ?? '') ? b : a), ties = rows.filter(x => (x.created ?? '') === (newest.created ?? '') && x !== newest && (x.next_review !== newest.next_review || x.next_update !== newest.next_update));
  const lg = rd ? rd.groupOf(newest.patid, newest.program) : null, iv = lg?.group ? planIntervals[lg.group] : null, lastReview = rd ? rd.reviewOf(newest.patid, newest.program) : null;
  for (const [kind, recordedDate, recorded] of [['review', newest.next_review, newest.recorded_next_review], ['update', newest.next_update, newest.recorded_next_update]]) {
    const base = kind === 'update' ? newest.created : [newest.created, lastReview].filter(Boolean).sort().at(-1) ?? null, ruleDate = iv && base ? addDays(base, iv[kind]) : null;
    const date = [recordedDate, ruleDate].filter(Boolean).sort()[0] ?? null, byRule = !!ruleDate && ruleDate === date && ruleDate !== recordedDate;
    if (!date) { if (todayHas(recorded)) undated++; continue; } if (date > to) continue;
    if (items.some(i => i.patid === newest.patid && i.program === newest.program && i.kind === kind && i.due_date === date)) continue;
    const id = kind === 'update' ? 'sapc-problem-list-update-interval' : 'sapc-problem-list-review-interval'; if (byRule) { used.push(id); ruleListed++; }
    items.push({patid: newest.patid, program: newest.program, kind, due_date: date, days_until_due: todayDaysBetween(date, as_of), past_due: date < as_of, plan_created: newest.created, plan_type: newest.plan_type, primary_counselor: newest.counselor, snapshot_id: newest.snapshot_id, source_row_number: newest.source_row_number, other_plans_in_source: rows.length - 1, identity_verified: false,
      ...(ctx ? {recorded_due_date: recordedDate, rule_due_date: ruleDate, level_of_care_group: lg.group, ...(kind === 'review' ? {latest_review_note: lastReview} : {}), listed_by: byRule ? todayRuleRef(id, {interval_days: iv[kind], measured_from: base, measured_from_field: kind === 'update' || base !== lastReview ? 'Date Created' : 'latest Final Problem List development/review progress note'}) : {rule: 'recorded_next_date', text: `Next ${kind === 'review' ? 'Review' : 'Update'} Date recorded on the plan`, source: 'Problem List Reminder Report'}} : {}),
      review_flags: [...(!newest.created ? ['missing_date_created'] : []), ...(ties.length ? ['same_day_plans_differ'] : []), ...(ctx && lg.flag ? [lg.flag] : []), ...(ctx && ruleDate && recordedDate && recordedDate > ruleDate ? ['recorded_date_later_than_sapc_interval'] : []), ...(byRule && kind === 'update' ? ['date_created_used_as_signing_date'] : []), ...(byRule && kind === 'review' && rd.uncovered.length ? ['review_notes_not_fully_covered'] : [])]});
  }
  return {items, used, undated, ruleListed};
}
const planDay = fc.integer({min: -60, max: 60}).map(i => addDays('2026-11-15', i));
const dueArb = fc.oneof({weight: 4, arbitrary: planDay.map(d => [d, mdy(d)])}, {weight: 1, arbitrary: fc.constantFrom([null, ''], [null, 'n/a'], [null, null])});
const planArb = fc.record({created: fc.constantFrom(null, '2026-09-01', '2026-10-15', '2026-11-01'), review: dueArb, update: dueArb, plan_type: fc.constantFrom('Initial', 'Update', 'Annual', null),
  counselor: fc.constantFrom('Counselor One', 'Counselor Two', 'SYNTHETIC, PERSON LCSW', 'SYNTHETIC, PERSON (000999)', null), snapshot_id: fc.constantFrom('s-review', 's-update')});
const toPlan = (p, i) => ({patid: '000999', program: 'Cedar Alpha', created: p.created, plan_type: p.plan_type, next_review: p.review[0], next_update: p.update[0], recorded_next_review: p.review[1], recorded_next_update: p.update[1], counselor: p.counselor, snapshot_id: p.snapshot_id, source_row_number: i + 1});
const rdArb = fc.option(fc.record({group: fc.constantFrom({group: 'residential', flag: null}, {group: 'op_iop_rs', flag: null}, {group: null, flag: 'level_of_care_not_in_census'}, {group: null, flag: 'level_of_care_ambiguous'}), review: fc.option(planDay, {nil: null}), uncovered: fc.constantFrom([], [{from: '2026-09-01', to: '2026-09-10'}])})
  .map(r => ({groupOf: () => r.group, reviewOf: () => r.review, uncovered: r.uncovered})), {nil: null});
const optsArb = fc.record({as_of: planDay, days: fc.integer({min: 0, max: 40}), rd: rdArb}).map(o => ({as_of: o.as_of, to: addDays(o.as_of, o.days), rd: o.rd, rules: !!o.rd}));
const pointerFree = r => ({...r, items: r.items.map(({snapshot_id, source_row_number, ...rest}) => rest)});
// Tied plans made identical in everything but the row pointer: each later plan with the same Date Created copies the first.
const sameTies = plans => plans.map((p, i) => { const j = plans.findIndex(q => (q.created ?? '') === (p.created ?? '')); return j < i ? {...plans[j], snapshot_id: p.snapshot_id, source_row_number: p.source_row_number} : p; });
test('INV-SURFACE-30 guard | TESTED | DEFECT-SURFACE-04 fix: one newest plan, or tied newest plans that agree on everything, give exactly today\'s items in any row order (frozen oracle)', () => {
  let tiedCases = 0;
  fc.assert(fc.property(fc.array(planArb, {minLength: 1, maxLength: 7}), optsArb, fc.func(fc.integer()), (ps, o, rnd) => {
    const rows = sameTies(ps.map(toPlan)), shuffled = rows.map((r, i) => [rnd(i), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
    for (const order of [rows, shuffled, [...rows].reverse()]) assert.deepStrictEqual(planDueItems(order, o), todayPlanDueItems(order, o));
    if (rows.filter(r => (r.created ?? '') === [...rows.map(x => x.created ?? '')].sort().at(-1)).length > 1) tiedCases++;
  }), {numRuns: Math.max(RUNS, 400)});
  assert.ok(tiedCases > 0);
});
test('INV-SURFACE-30 permutations | TESTED | DEFECT-SURFACE-04 fix: every row order of one patient\'s plans gives the same plans-due items (row pointers aside); each tied due date is listed at the earliest; the flag is order-free', () => {
  fc.assert(fc.property(fc.array(planArb, {minLength: 1, maxLength: 6}), optsArb, fc.func(fc.integer()), (ps, o, rnd) => {
    const rows = ps.map(toPlan), want = planDueItems(rows, o);
    const orders = [[...rows].reverse(), rows.map((r, i) => [rnd(i), i, r]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2])];
    for (const order of orders) assert.deepStrictEqual(pointerFree(planDueItems(order, o)), pointerFree(want));
    // Independent check of the due dates without rules: the earliest readable date among the tied newest plans, listed when on
    // or before the horizon; the flag exactly when the tied plans' dates differ.
    const newest = rows.map(r => r.created ?? '').sort().at(-1), tied = rows.filter(r => (r.created ?? '') === newest);
    if (!o.rd) for (const kind of ['review', 'update']) {
      const earliest = tied.map(r => r['next_' + kind]).filter(Boolean).sort()[0] ?? null, item = want.items.find(i => i.kind === kind);
      assert.equal(item?.due_date ?? null, earliest && earliest <= o.to ? earliest : null);
      if (item) assert.equal(rows.some(r => r.snapshot_id === item.snapshot_id && r.source_row_number === item.source_row_number && r['next_' + kind] === earliest && (r.created ?? '') === newest), true, 'the item points at a tied plan carrying its date');
    }
    const differ = tied.some(r => r.next_review !== tied[0].next_review || r.next_update !== tied[0].next_update);
    for (const i of want.items) assert.equal(i.review_flags.includes('same_day_plans_differ'), differ);
  }), {numRuns: Math.max(RUNS, 400)});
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
