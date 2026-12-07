// Datain invariants for patient identity: identity-match.mjs (pcnx_match over saved snapshots) and sage-client-search.mjs
// (live read-only Admission Client Search, pure parts). Identity = name plus date of birth. Invented names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc, product, RUNS} from './prop.mjs';
import {identityMatch, sourceNameKey, inputNameKey, idReports, nameDobReports} from './identity-match.mjs';
import {sageDob, validateSageRequest, sageCriteria, parseSageGrid, sageIdentityMatch, sageMatchAgrees, SAGE_NEAR_REASONS} from './sage-client-search.mjs';
import {canon as documentsCanon, nameKey} from './documents.mjs';
import {ReportError} from './report.mjs';
import {seedSnapshot, memoryStore, permutations, validYmd, ymd} from './proof-datain-support.mjs';

// ---- shared synthetic people ----------------------------------------------------------------------------------------
// Ground truth is structured (last, first, middle, dob, patid); the code only ever sees rendered strings.
const LASTS = ['Sample', 'Example-Doe', 'Testa', 'Ozzo', 'Van Exa'];
const FIRSTS = ['Ana', 'Ben', 'Cam', 'Dee'];
const MIDDLES = ['', 'Maria', 'B', 'Q.'];
const DOBS = ['1990-01-02', '1990-02-01', '1985-03-04', '2000-02-29'];
const IDS = ['000999', '999', '1001', '1002', '0077', '77', '3001'];
const us = (iso, pad) => { const [y, m, d] = iso.split('-'); return pad ? `${m}/${d}/${y}` : `${+m}/${+d}/${y}`; };
// Name variants the documented rule ignores: case, accents, spaces/hyphens inside the surname, middle names.
const vary = (s, v) => [s, s.toUpperCase(), s.toLowerCase(), s.replace(/a/, 'á'), s.replace(/-/g, ' '), s.replace(/ /g, '-')][v % 6];
const norm = s => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
const personArb = fc.record({last: fc.constantFrom(...LASTS), first: fc.constantFrom(...FIRSTS), middle: fc.constantFrom(...MIDDLES), dob: fc.constantFrom(...DOBS), patid: fc.constantFrom(...IDS), v: fc.nat(11), pad: fc.boolean(), fe: fc.boolean()});
const queryArb = fc.record({last: fc.constantFrom(...LASTS), first: fc.constantFrom(...FIRSTS), middle: fc.constantFrom(...MIDDLES), dob: fc.option(fc.constantFrom(...DOBS), {nil: undefined}), patid: fc.option(fc.constantFrom(...IDS, '0999', '00077', '5555'), {nil: undefined}), form: fc.constantFrom('split', 'comma', 'firstlast'), v: fc.nat(11)});
const renderSource = p => p.fe ? {patid: p.patid, Client: `${vary(p.last, p.v)}, ${vary([p.first, p.middle].filter(Boolean).join(' '), p.v >> 1)} (${p.patid})`, DOB: us(p.dob, p.pad)}
  : {patid: p.patid, 'Patient Name': `${vary(p.last, p.v)},${vary([p.first, p.middle].filter(Boolean).join(' '), p.v >> 1)}`, 'Date of Birth': us(p.dob, p.pad), 'Patient ID': p.patid, Program: 'Site A'};
const renderQuery = (q, i) => {
  const first = [q.first, q.middle].filter(Boolean).join(' '), name = q.form === 'split' ? {last_name: vary(q.last, q.v), first_name: vary(first, q.v >> 1)}
    : q.form === 'comma' ? {name: `${vary(q.last, q.v)}, ${vary(first, q.v >> 1)}`} : {name: `${vary(q.first, q.v)} ${vary(q.last, q.v >> 1).replace(/ /g, '-')}`};
  return {ref: `r${i}`, ...name, ...(q.dob ? {dob: q.dob} : {}), ...(q.patid ? {patid: q.patid} : {})};
};
function storeWith(people) {
  const s = memoryStore();
  seedSnapshot(s, 'c', 'census', people.filter(p => !p.fe).map(renderSource));
  seedSnapshot(s, 'fe', 'financial-eligibility-change', people.filter(p => p.fe).map(renderSource));
  return s;
}
// Ground truth: the ids whose saved record has the same surname (letters only), first given name and calendar DOB.
const truthIds = (people, q) => [...new Set(people.filter(p => norm(p.last) === norm(q.last) && norm(p.first) === norm(q.first) && p.dob === q.dob).map(p => p.patid))];
const savedIds = people => new Set(people.map(p => p.patid));

// ---- identity-match.mjs ---------------------------------------------------------------------------------------------
// The match is a function of (saved people, query). Against structured ground truth: a unique name+DOB outcome names the one id
// whose saved record has the same surname, first given name and DOB; several such ids give 'ambiguous'; none gives not_found.
// Random stores of up to 8 records drawn from 5 x 4 x 4 x 4 x 7 people with rendering variants.
test('INV-DATAIN-20 | TESTED | pcnx_match name+DOB outcomes agree with ground truth: unique only when exactly one id has the same surname, first given name and date of birth; several ids give ambiguous; none gives not_found', () => {
  fc.assert(fc.property(fc.array(personArb, {maxLength: 8}), fc.array(queryArb, {minLength: 1, maxLength: 6}), (people, qs) => {
    const s = storeWith(people);
    try {
      const out = identityMatch(s, {rows: qs.map(renderQuery)}).results;
      out.forEach((r, i) => {
        const q = qs[i], truth = q.dob ? truthIds(people, q) : [], ids = savedIds(people);
        // "First Last" input reads the last word as the surname (documented), so the test writes multi-word surnames hyphenated
        // there; a space-separated surname in that form is the documented not_found case, not a wrong match.
        if (q.form === 'firstlast' && q.last.includes(' ')) return;
        if (q.patid && ids.has(q.patid)) { assert.equal(r.outcome, 'exact_id'); assert.equal(r.patid, q.patid); return; }
        if (q.patid && [...ids].some(id => documentsCanon(id) === documentsCanon(q.patid))) { assert.ok(['padding_id', 'ambiguous'].includes(r.outcome)); return; }
        if (!q.dob) { assert.ok(['insufficient_input', 'not_found'].includes(r.outcome)); return; }
        if (truth.length === 1) { assert.equal(r.outcome, 'name_dob_unique', JSON.stringify({q, people})); assert.equal(r.patid, truth[0]); }
        else if (truth.length > 1) { assert.equal(r.outcome, 'ambiguous'); assert.deepEqual(r.candidates.map(c => c.patid).sort(), truth.slice(0, 5).sort()); }
        else assert.equal(r.outcome, 'not_found', JSON.stringify({q, people, r}));
      });
    } finally { s.close(); }
  }), {numRuns: RUNS > 200 ? RUNS : 150});
});

// Argument (identity-match.mjs:53, 77): the name key is `${last}|${first}|${dob}` where dob comes from savedDate (an exact
// calendar date or null), and an input without a valid ISO dob never builds a key (:77), so ix.people never joins two
// different dates of birth. Cross-check: a source DOB one day, one month or the day/month swap away from the query never matches.
test('INV-DATAIN-21 | PROVED-BY-ARGUMENT | pcnx_match never matches a name across two different dates of birth, and never matches a name without a date of birth', () => {
  fc.assert(fc.property(personArb, fc.constantFrom(...DOBS), fc.boolean(), (p, qdob, withDob) => {
    fc.pre(qdob !== p.dob);
    const s = storeWith([p]);
    try {
      const q = {last_name: p.last, first_name: p.first, ...(withDob ? {dob: qdob} : {})};
      const r = identityMatch(s, {rows: [q]}).results[0];
      assert.ok(['not_found', 'insufficient_input'].includes(r.outcome), JSON.stringify({p, q, r}));
    } finally { s.close(); }
  }));
});

test('INV-DATAIN-22 | TESTED | pcnx_match results do not depend on the order of the input rows or of the saved source rows (each input row is matched independently)', () => {
  fc.assert(fc.property(fc.array(personArb, {maxLength: 7}), fc.array(queryArb, {minLength: 1, maxLength: 5}), fc.nat(), fc.nat(), (people, qs, a, b) => {
    const rot = (l, k) => l.length ? [...l.slice(k % l.length), ...l.slice(0, k % l.length)].reverse() : l;
    const rows = qs.map(renderQuery);
    const s1 = storeWith(people), s2 = storeWith(rot(people, a));
    try {
      const r1 = identityMatch(s1, {rows}).results, r2 = identityMatch(s2, {rows: rot(rows, b)}).results;
      const view = r => ({ref: r.ref, outcome: r.outcome, patid: r.patid ?? null, cands: (r.candidates ?? []).map(c => c.patid).sort(), check: r.name_dob_check ?? null, flags: [...r.review_flags].sort(), other: [...(r.name_dob_other_patids ?? [])].sort()});
      const byRef = l => Object.fromEntries(l.map(r => [r.ref, view(r)]));
      // Candidate lists are cut to 5 (identity-match.mjs:84, 88); with at most 7 people the cut is never reached for name+DOB.
      assert.deepEqual(byRef(r2), byRef(r1));
      r1.forEach((r, i) => assert.equal(r.row_index, i));
    } finally { s1.close(); s2.close(); }
  }), {numRuns: RUNS > 200 ? RUNS : 120});
});

// Domain: saved ids drawn from {0077, 77, 077, 1001} (all 15 non-empty subsets) x requested id in {77, 0077, 077, 00077, 1001,
// 01001, 5555}: 105 cases. exact_id only for an id saved verbatim; padding_id only when exactly one saved id differs by leading
// zeros; several: ambiguous; never a different number.
test('INV-DATAIN-23 | PROVED-EXHAUSTIVE | an exact saved id is never merged with or redirected to another id; a leading-zero variant resolves only when it is the single candidate', () => {
  const pool = ['0077', '77', '077', '1001'];
  let n = 0;
  for (let mask = 1; mask < 16; mask++) {
    const saved = pool.filter((_, i) => mask & (1 << i)), s = memoryStore();
    try {
      seedSnapshot(s, 'au', 'authorization-status', saved.map(patid => ({patid, 'Member ID': patid, Program: 'Site A'})));
      for (const req of ['77', '0077', '077', '00077', '1001', '01001', '5555']) {
        const r = identityMatch(s, {rows: [{patid: req}]}).results[0], pads = saved.filter(x => x !== req && documentsCanon(x) === documentsCanon(req));
        if (saved.includes(req)) assert.deepEqual([r.outcome, r.patid], ['exact_id', req]);
        else if (pads.length === 1) assert.deepEqual([r.outcome, r.patid, r.review_flags[0]], ['padding_id', pads[0], 'leading_zero_difference']);
        else if (pads.length > 1) assert.deepEqual([r.outcome, r.candidates.map(c => c.patid).sort()], ['ambiguous', [...pads].sort()]);
        else assert.deepEqual([r.outcome, r.patid], ['not_found', undefined]);
        n++;
      }
    } finally { s.close(); }
  }
  assert.equal(n, 105);
});

test('INV-DATAIN-24 | TESTED | pcnx_match output never contains a saved name or date of birth', () => {
  fc.assert(fc.property(fc.array(personArb, {minLength: 1, maxLength: 6}), fc.array(queryArb, {minLength: 1, maxLength: 4}), (people, qs) => {
    const marked = people.map((p, i) => ({...p, last: `${p.last}zq${'xyzw'[i % 4]}`}));
    const s = storeWith(marked);
    try {
      const rows = qs.map((q, i) => ({ref: `r${i}`, ...(q.patid ? {patid: q.patid} : {}), last_name: marked[i % marked.length].last, first_name: q.first, ...(q.dob ? {dob: q.dob} : {})}));
      const text = JSON.stringify(identityMatch(s, {rows}).results.map(({ref, ...r}) => r));
      assert.doesNotMatch(text, /zq[xyzw]/i);
      for (const p of marked) { assert.ok(!text.includes(us(p.dob, true)) && !text.includes(us(p.dob, false)) && !text.includes(p.dob)); }
    } finally { s.close(); }
  }));
});

// Argument (identity-match.mjs:15-28): letters() removes accents (NFKD + combining marks), lower-cases and drops everything but
// a-z, whitespace, comma and hyphen; tokens() splits on whitespace and hyphens. The surname is all its tokens joined, the first
// name is the first token after the comma (source), the first token of first_name, or the first word of "First ... Last".
// So the key is invariant under case, accents, spaces and hyphens inside the surname, punctuation and middle names, and the three
// input forms agree with the source form. Cross-check below.
test('INV-DATAIN-25 | PROVED-BY-ARGUMENT | the saved-name key and the three input forms (last/first fields, "Last, First", "First Last") agree, ignoring case, accents, surname spaces and hyphens, apostrophes and middle names', () => {
  fc.assert(fc.property(fc.constantFrom(...LASTS, "O'Testa", 'Exa-Ample'), fc.constantFrom(...FIRSTS), fc.constantFrom(...MIDDLES), fc.nat(11), fc.nat(11), (last, first, middle, v, w) => {
    const full = [first, middle].filter(Boolean).join(' '), k = sourceNameKey(`${last},${full}`);
    assert.equal(k, `${norm(last)}|${norm(first)}`);
    assert.equal(sourceNameKey(`${vary(last, v)}, ${vary(full, w)} (000999)`), k);
    assert.equal(inputNameKey({last_name: vary(last, v), first_name: vary(full, w)}), k);
    assert.equal(inputNameKey({name: `${vary(last, v)}, ${vary(full, w)}`}), k);
    if (!last.includes(' ')) assert.equal(inputNameKey({name: `${vary(first, v)} ${middle} ${vary(last, w).replace(/ /g, '-')}`}), k);
  }));
});

test('INV-DATAIN-26 | TESTED | pcnx_match validation is total: any malformed request is refused with a ReportError before a saved source is read', () => {
  const s = memoryStore();
  try {
    let reads = 0; const stmt = s.stmt.bind(s); s.stmt = (...a) => { reads++; return stmt(...a); };
    const bad = fc.oneof(fc.anything(), fc.record({rows: fc.anything()}), fc.record({rows: fc.array(fc.dictionary(fc.constantFrom('ref', 'patid', 'name', 'last_name', 'first_name', 'dob', 'x'), fc.anything()), {maxLength: 3})}));
    fc.assert(fc.property(bad, v => {
      const before = reads;
      try { identityMatch(s, v); } catch (e) { assert.ok(e instanceof ReportError, String(e)); if (e.code === 'INVALID_QUERY') assert.equal(reads, before); return; }
      // Accepted: every row is a well-formed request (the validation rules restated).
      assert.ok(Array.isArray(v.rows) && v.rows.length >= 1 && v.rows.length <= 200);
      for (const r of v.rows) {
        if (r.patid !== undefined) assert.match(r.patid, /^\d{1,64}$/);
        if (r.dob !== undefined) assert.match(r.dob, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok(!(r.name !== undefined && (r.last_name !== undefined || r.first_name !== undefined)));
      }
    }));
  } finally { s.close(); }
});

test('INV-DATAIN-27 | PROVED-EXHAUSTIVE | only census and financial-eligibility-change carry name and DOB, and both are among the id reports (so every name match also counts as an id source)', () => {
  // Domain: the two exported constant tables.
  assert.deepEqual(Object.keys(nameDobReports).sort(), ['census', 'financial-eligibility-change']);
  for (const r of Object.keys(nameDobReports)) assert.ok(idReports.includes(r));
  assert.equal(new Set(idReports).size, idReports.length);
});

// ---- sage-client-search.mjs -------------------------------------------------------------------------------------------
// Domain: month token {0..13} and day token {0..32}, each unpadded and zero-padded, x year {0000,1899,1900,2000,2023,2024,2100,
// 2400,9999}, as M/D/YYYY, plus the same values as YYYY-MM-DD with 2-digit fields (9 x 14 x 33 = 4,158 ISO strings): 37,152
// strings. Output is the ISO date exactly when the input is a real Gregorian date, else null; so two different real dates
// never map to one output and an impossible date never becomes a real one.
test('INV-DATAIN-28 | PROVED-EXHAUSTIVE | sageDob maps M/D/YYYY and YYYY-MM-DD to the same ISO date exactly when the date is real, and to null otherwise', () => {
  const tokens = n => [...new Set(Array.from({length: n}, (_, i) => [String(i), String(i).padStart(2, '0')]).flat())];
  const ys = ['0000', '1899', '1900', '2000', '2023', '2024', '2100', '2400', '9999'];
  let n = 0;
  for (const [m, d, y] of product(tokens(14), tokens(33), ys)) { const ok = validYmd(+y, +m, +d); assert.equal(sageDob(`${m}/${d}/${y}`), ok ? ymd(+y, +m, +d) : null, `${m}/${d}/${y}`); n++; }
  for (const [m, d, y] of product(Array.from({length: 14}, (_, i) => String(i).padStart(2, '0')), Array.from({length: 33}, (_, i) => String(i).padStart(2, '0')), ys)) {
    const iso = `${y}-${m}-${d}`, ok = validYmd(+y, +m, +d); assert.equal(sageDob(iso), ok ? iso : null, iso); assert.equal(sageDob(` ${iso}\n`), ok ? iso : null); n++;
  }
  assert.equal(n, 24 * 43 * 9 + 14 * 33 * 9);
});

// Argument (sage-client-search.mjs:15-20): the request must be a plain object with only the four keys and action sage_lookup;
// names must be nonblank strings of at most 100 characters without CR, LF or NUL; dob must be a real ISO date between 1900-01-01
// and today (UTC). The result holds only those keys, names trimmed. Cross-check with arbitrary values (clock fixed).
test('INV-DATAIN-29 | PROVED-BY-ARGUMENT | the Sage lookup request validator is total and fail-closed: arbitrary input is refused with a ReportError or normalised to a bounded, real-dated request', t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 11, 3, 12)});
  const nameArb = fc.oneof(fc.string({maxLength: 110}), fc.constantFrom(' ', '\n', 'Ex\0', 'Example', ' Example Doe '), fc.anything());
  const dobArb = fc.oneof(fc.constantFrom(undefined, '2000-01-02', '2000-02-30', '1899-12-31', '1900-01-01', '2026-12-03', '2026-12-04', '01/02/2000', ' 2000-01-02'), fc.anything());
  fc.assert(fc.property(fc.oneof(fc.anything(), fc.record({action: fc.constantFrom('sage_lookup', 'lookup'), last_name: nameArb, first_name: nameArb, dob: dobArb}, {requiredKeys: ['action']})), v => {
    let r;
    try { r = validateSageRequest(v); } catch (e) { assert.ok(e instanceof ReportError && ['INVALID_REQUEST', 'INVALID_DATE'].includes(e.code), String(e)); return; }
    assert.ok(Object.keys(r).every(k => ['action', 'last_name', 'first_name', 'dob'].includes(k)));
    assert.equal(r.action, 'sage_lookup');
    for (const k of ['last_name', 'first_name']) if (k in r) { assert.ok(r[k].length > 0 && r[k] === r[k].trim() && !/[\r\n\0]/.test(r[k]) && v[k].length <= 100); }
    if ('dob' in r) assert.ok(sageDob(r.dob) === r.dob && r.dob >= '1900-01-01' && r.dob <= '2026-12-03');
    const c = sageCriteria(r);
    assert.ok(r.last_name.startsWith(c.last_name) && !/\s/.test(c.last_name));
  }));
});

// Argument (sage-client-search.mjs:22-32): columns are found by normalised header name, each of name/id/dob exactly once;
// every row is read through those indexes. So permuting the columns (headers and every row alike) cannot change the result,
// and a row of another width, a duplicated or missing key header, or an id that is not 1-12 digits with a nonzero digit is refused.
test('INV-DATAIN-30 | PROVED-BY-ARGUMENT | Sage grid parsing is independent of column order and refuses shifted rows, missing or duplicated key columns and non-numeric ids', () => {
  const base = ['Name', 'ID', 'Date Of Birth', 'Gender', 'Program'];
  const rowArb = fc.tuple(fc.constantFrom('EXAMPLE,ALPHA', 'SAMPLE, ANA B', 'TESTA,CAM'), fc.constantFrom('000999', '1001', '77'), fc.constantFrom('01/02/2000', '2/29/2024', '02/30/2000', ''), fc.constantFrom('F', 'M', ''), fc.constantFrom('Site A', ''));
  fc.assert(fc.property(fc.array(rowArb, {maxLength: 5}), fc.nat(119), (rows, k) => {
    const perms = [...permutations([0, 1, 2, 3, 4])], p = perms[k % perms.length];
    const want = parseSageGrid(base, rows.map(r => [...r]));
    assert.deepEqual(parseSageGrid(p.map(i => base[i]), rows.map(r => p.map(i => r[i]))), want);
    if (rows.length) assert.throws(() => parseSageGrid(base, [...rows.map(r => [...r]), ['x', '1', '01/02/2000', 'F']]), e => e.code === 'SAGE_GRID_CHANGED');
  }));
  for (const h of [['Name', 'ID', 'DOB'], ['Name', 'Name', 'ID', 'Date of Birth'], ['Client', 'ID', 'Date of Birth']]) assert.throws(() => parseSageGrid(h, []), e => e.code === 'SAGE_GRID_CHANGED');
  for (const id of ['', '0', '000', 'A12', '1234567890123', '12 3', '-1']) assert.throws(() => parseSageGrid(['Name', 'ID', 'Date of Birth'], [['X,Y', id, '01/02/2000']]), e => e.code === 'SAGE_ID_UNVERIFIED', id);
});

// Domain for 31-33: request in {full (first+DOB), no first, no DOB} x exhausted {true,false} x every candidate list of length 0-3
// drawn from 4 ids {999, 000999, 1001, 1002} x 4 names {EXAMPLE,ALPHA | Example, Alpha | EXAMPLE,ALPHA B | EXAMPLE,BETA}
// x 3 dobs {2000-01-02, 2000-02-01, null}: 48 candidates, 1+48+48^2+48^3 = 112,945 lists, 677,670 classifications.
const REQ = {action: 'sage_lookup', last_name: 'Example', first_name: 'Alpha', dob: '2000-01-02'};
const REQS = [REQ, {action: 'sage_lookup', last_name: 'Example', dob: '2000-01-02'}, {action: 'sage_lookup', last_name: 'Example', first_name: 'Alpha'}];
const CANDS = [...product(['999', '000999', '1001', '1002'], ['EXAMPLE,ALPHA', 'Example, Alpha', 'EXAMPLE,ALPHA B', 'EXAMPLE,BETA'], ['2000-01-02', '2000-02-01', null])].map(([id, name, dob]) => ({name, source_patid: id, patid: documentsCanon(id), dob, source_dob: dob ?? '13/45/2000'}));
function* lists() { yield []; for (const a of CANDS) { yield [a]; for (const b of CANDS) { yield [a, b]; for (const c of CANDS) yield [a, b, c]; } } }
const exactOf = (q, c) => q.first_name && q.dob && nameKey(c.name) === nameKey(`${q.first_name} ${q.last_name}`) && c.dob === q.dob;

test('INV-DATAIN-31 | PROVED-EXHAUSTIVE | a Sage lookup reports a unique match only after an exhausted search with first name and DOB, when exactly one Patient ID has an exact name+DOB candidate and no row of that ID shows another DOB or name', () => {
  let n = 0, unique = 0;
  for (const l of lists()) for (const q of REQS) for (const ex of [true, false]) {
    const r = sageIdentityMatch(q, l, ex); n++;
    assert.equal(r.clinical_identity_verified, false);
    if (r.status !== 'unique_name_dob_match') { assert.equal(r.source_patid, undefined); continue; }
    unique++;
    assert.ok(ex && q.first_name && q.dob);
    const ids = new Set(l.filter(c => exactOf(q, c)).map(c => c.patid));
    assert.equal(ids.size, 1);
    const [id] = ids;
    assert.equal(documentsCanon(r.source_patid), id);
    assert.equal(r.dob, q.dob);
    for (const c of l.filter(c => c.patid === id)) assert.ok(c.dob === q.dob && nameKey(c.name) === nameKey(l.find(x => exactOf(q, x)).name));
  }
  assert.equal(n, 112945 * 6);
  assert.ok(unique > 1000);
});

// Domain: the full request x every ordered list of 2-3 candidates from the 18 candidates with ids {999, 000999, 1001}, names
// {EXAMPLE,ALPHA | EXAMPLE,ALPHA B} and dobs {2000-01-02, 2000-02-01, null} (the 48-candidate set minus the name variants that
// only repeat a key and the fourth id; 6,156 lists), each in every permutation: 35,640 classifications.
test('INV-DATAIN-32 | PROVED-EXHAUSTIVE | the Sage match status and candidate id set do not depend on the order of the result rows', () => {
  const small = CANDS.filter(c => ['999', '000999', '1001'].includes(c.source_patid) && ['EXAMPLE,ALPHA', 'EXAMPLE,ALPHA B'].includes(c.name));
  assert.equal(small.length, 18);
  let n = 0;
  for (const l of [...product(small, small), ...product(small, small, small)]) {
    const want = sageIdentityMatch(REQ, l, true), set = [...want.exact_candidate_ids].sort();
    for (const p of permutations(l)) { const r = sageIdentityMatch(REQ, p, true); assert.equal(r.status, want.status); assert.deepEqual([...r.exact_candidate_ids].sort(), set); n++; }
  }
  assert.equal(n, 18 ** 2 * 2 + 18 ** 3 * 6);
});

// DEFECT-DATAIN-04, -05 and the additive part of -06 (fixed Dec 3 2026). The oracle is a frozen copy of sageIdentityMatch as
// it was before the fix (sage-client-search.mjs:33-39 at a114eba; nameKey is unchanged). `strip` removes the additive fields
// (exact_source_patids, near_candidates); everything else must be today's result except in the fixed cases.
const OLD_SAGE = (request, candidates, exhausted) => {
  const ids = new Set(), exact = candidates.filter(c => request.first_name && request.dob && nameKey(c.name) === nameKey(`${request.first_name} ${request.last_name}`) && c.dob === request.dob);
  for (const c of exact) ids.add(c.patid);
  const conflicting = exact.some(c => candidates.some(x => x.patid === c.patid && (x.dob !== c.dob || nameKey(x.name) !== nameKey(c.name))));
  const status = !exhausted ? 'incomplete_search' : !request.first_name || !request.dob ? 'missing_identifiers' : conflicting ? 'identity_conflict' : ids.size > 1 ? 'ambiguous_ids' : ids.size === 1 ? 'unique_name_dob_match' : 'no_exact_match';
  return {status, exact_candidate_ids: [...ids], ...(status === 'unique_name_dob_match' ? {source_patid: exact[0].source_patid, name: exact[0].name, dob: exact[0].dob} : {}), clinical_identity_verified: false};
};
const strip = ({exact_source_patids, near_candidates, ...rest}) => rest;
const oldExact = (q, c) => q.first_name && q.dob && nameKey(c.name) === nameKey(`${q.first_name} ${q.last_name}`) && c.dob === q.dob;
// Independent reference for the DEFECT-DATAIN-05 case (ASCII names only, as generated below).
const refLetters = s => s.toUpperCase().replace(/\b(JR|SR)\.?\s*$/, '').replace(/[^A-Z]/g, '');
const refSplitDiffers = (q, name) => { const p = name.split(','); if (p.length !== 2 || !q.first_name) return false; const [l, f] = p.map(refLetters), ql = refLetters(q.last_name), qf = refLetters(q.first_name); return !!(l && f && ql && qf) && (l !== ql || f !== qf); };
// Fixed case 05: a today-exact row printed LAST,FIRST whose split differs. Fixed case 04: the exact rows print more than one
// Patient ID for one chart number.
const fixedCase = (q, l) => {
  const ex = l.filter(c => oldExact(q, c));
  return ex.some(c => refSplitDiffers(q, c.name)) || new Set(ex.map(c => c.source_patid)).size > new Set(ex.map(c => c.patid)).size;
};

// Generated people, rendered the way real Sage rows are printed (FIRST [MIDDLE] LAST in capitals, no comma) and as LAST,FIRST.
const SUR = ['Garcia', 'Lopez', 'Lee', 'De', 'La', 'Cruz', "O'Brien", 'St.', 'John', 'Van', 'Exa', 'Smith', 'Jones', 'Del', 'Rio', 'Ng'];
const GIV = ['Ana', 'Mary', 'Ann', 'Jo', 'Marie', 'Belle', 'Alpha', 'Ben', 'John', 'Luz'];
const people = fc.record({last: fc.array(fc.constantFrom(...SUR), {minLength: 1, maxLength: 3}), first: fc.array(fc.constantFrom(...GIV), {minLength: 1, maxLength: 2}),
  suf: fc.constantFrom('', '', '', ' Jr', ' SR', ' Jr.'), join: fc.constantFrom(' ', ' ', '-', '  '), mask: fc.nat(), pad: fc.constantFrom('', ' ', '  ')});
const flip = (s, mask) => [...s].map((c, i) => (mask >> (i % 30)) & 1 ? c.toLowerCase() : c.toUpperCase()).join('');
const requestOf = (p, dob) => ({action: 'sage_lookup', last_name: (p.pad + flip(p.last.join(p.join) + p.suf, p.mask)).trim() || 'X', first_name: flip(p.first.join(' '), p.mask >> 3), dob});
const VARIANTS = ['same', 'same', 'mi', 'mn', 'shift', 'part', 'other', 'extra'];
const rowOf = (p, variant, form, id, dob, k) => {
  let first = [...p.first], last = [...p.last], mid = [];
  if (variant === 'mi') mid = ['ABQ'[k % 3]];
  if (variant === 'mn') mid = [['MAE', 'LUZ', 'ROSA'][k % 3], ...(k & 4 ? ['B'] : [])];
  if (variant === 'shift') { if (last.length > 1 && k & 1) first = [...first, last.shift()]; else if (first.length > 1) last = [first.pop(), ...last]; }
  if (variant === 'part' && last.length > 1) last = [last[k % last.length]];
  if (variant === 'other') first = [GIV[(GIV.indexOf(first[0]) + 1 + (k % 3)) % GIV.length]];
  if (variant === 'extra') last = [...last, SUR[k % SUR.length]];
  const sur = last.join(k & 8 ? '-' : ' ') + (k & 16 ? '' : p.suf), giv = [...first, ...mid].join(' ');
  const name = (form === 'real' ? `${giv} ${sur}` : `${sur}${k & 32 ? ', ' : ','}${giv}`).toUpperCase();
  return {name, source_patid: id, patid: documentsCanon(id), dob, source_dob: dob ?? '13/45/2000'};
};
const gridArb = fc.tuple(people, fc.array(fc.record({variant: fc.constantFrom(...VARIANTS), form: fc.constantFrom('real', 'real', 'comma'), id: fc.constantFrom('000999', '999', '1001', '0077', '77', '3001'),
  sameDob: fc.boolean(), k: fc.nat(63)}), {maxLength: 4}), fc.constantFrom('full', 'full', 'full', 'nofirst', 'nodob'), fc.boolean())
  .map(([p, rows, kind, ex]) => {
    const dob = '1990-01-02', q = requestOf(p, dob);
    if (kind === 'nofirst') delete q.first_name; if (kind === 'nodob') delete q.dob;
    return {q, l: rows.map(r => rowOf(p, r.variant, r.form, r.id, r.sameDob ? dob : '1985-03-04', r.k)), ex};
  });

test('DEFECT-DATAIN-04 DEFECT-DATAIN-05 DEFECT-DATAIN-06 | guard: for every request and grid (rows printed FIRST [MIDDLE] LAST with no comma as real Sage rows are, and LAST,FIRST) the result without the additive fields (exact_source_patids, near_candidates) is exactly today\'s, except when the exact rows print two Patient IDs for one chart number or a row printed LAST,FIRST splits the name differently', () => {
  let checked = 0, fixed = 0;
  fc.assert(fc.property(gridArb, ({q, l, ex}) => {
    const now = sageIdentityMatch(q, l, ex), old = OLD_SAGE(q, l, ex);
    if (fixedCase(q, l)) { fixed++; return; }
    checked++;
    assert.deepEqual(strip(now), old, JSON.stringify([q, l, ex]));
  }), {numRuns: Math.max(RUNS, 2000)});
  assert.ok(checked > fixed);
});
test('DEFECT-DATAIN-06 near_candidates | TESTED | every listed near candidate is a row of the grid with the requested date of birth, is not an exact match, has a recognised reason, and is listed once; the list is empty without a first name and DOB', () => {
  let listed = 0;
  fc.assert(fc.property(gridArb, ({q, l, ex}) => {
    const r = sageIdentityMatch(q, l, ex), keys = r.near_candidates.map(n => JSON.stringify([n.source_patid, n.name]));
    if (!q.first_name || !q.dob) assert.deepEqual(r.near_candidates, []);
    assert.equal(new Set(keys).size, keys.length); assert.deepEqual(keys, [...keys].sort());
    for (const n of r.near_candidates) {
      listed++;
      assert.equal(n.dob, q.dob); assert.ok(SAGE_NEAR_REASONS.includes(n.reason));
      assert.ok(l.some(c => c.source_patid === n.source_patid && c.name === n.name && c.dob === n.dob));
      if (n.reason !== 'name_parts_differ') assert.notEqual(nameKey(n.name), nameKey(`${q.first_name} ${q.last_name}`));
      else assert.ok(refSplitDiffers(q, n.name));
    }
  }), {numRuns: Math.max(RUNS, 2000)});
  assert.ok(listed > 0);
});

// DEFECT-DATAIN-04: two result rows whose Patient IDs differ only by leading zeros (000999 and 999) were merged by canon() into
// one id and reported as unique with whichever row came first. pcnx_match (identity-match.mjs:95) never merges exact source
// ids; since Dec 3 2026 the Sage match does not either: more than one printed Patient ID among the exact rows is ambiguous_ids.
test('INV-DATAIN-33 DEFECT-DATAIN-04 | PROVED-BOUNDED, fixed Dec 3 2026 | two different printed Patient IDs are never merged into one confident match, and the result does not depend on the order of the result rows', () => {
  const a = CANDS.find(c => c.source_patid === '000999' && c.name === 'EXAMPLE,ALPHA' && c.dob === REQ.dob), b = CANDS.find(c => c.source_patid === '999' && c.name === 'EXAMPLE,ALPHA' && c.dob === REQ.dob);
  for (const l of [[a, b], [b, a]]) {
    const r = sageIdentityMatch(REQ, l, true);
    assert.equal(r.status, 'ambiguous_ids'); assert.equal(r.source_patid, undefined);
    assert.deepEqual(r.exact_candidate_ids, ['999']); assert.deepEqual(r.exact_source_patids, ['000999', '999']);
  }
  // Every permutation of up to 4 rows gives the same result up to the order of exact_candidate_ids; `name` is the first
  // exact row's spelling (as before), so it is compared by name key, and exactly when the exact rows print one spelling.
  const pool = [...CANDS.filter(c => ['999', '000999', '1001'].includes(c.source_patid) && c.dob !== null), {name: 'ALPHA EXAMPLE', source_patid: '0999', patid: '999', dob: REQ.dob, source_dob: '01/02/2000'}, {name: 'ALPHA B EXAMPLE', source_patid: '1002', patid: '1002', dob: REQ.dob, source_dob: '01/02/2000'}];
  const norm = r => ({...r, exact_candidate_ids: [...r.exact_candidate_ids].sort(), name: r.name === undefined ? undefined : nameKey(r.name)});
  fc.assert(fc.property(fc.array(fc.constantFrom(...pool), {maxLength: 4}), fc.boolean(), (l, ex) => {
    const want = sageIdentityMatch(REQ, l, ex), exact = l.filter(c => oldExact(REQ, c));
    assert.deepEqual(want.exact_source_patids, [...new Set(exact.map(c => c.source_patid))].sort());
    if (new Set(exact.map(c => c.source_patid)).size > 1) assert.notEqual(want.status, 'unique_name_dob_match');
    for (const p of permutations(l)) {
      const r = sageIdentityMatch(REQ, p, ex);
      assert.deepEqual(norm(r), norm(want));
      if (new Set(exact.map(c => c.name)).size <= 1) assert.equal(r.name, want.name);
    }
  }), {numRuns: Math.max(RUNS, 500)});
});
test('DEFECT-DATAIN-04 pin | fixed Dec 3 2026: Sage rows 000999 and 999 with the same name and DOB give ambiguous_ids in both orders; one row repeated stays unique', () => {
  const a = CANDS.find(c => c.source_patid === '000999' && c.name === 'EXAMPLE,ALPHA' && c.dob === REQ.dob), b = CANDS.find(c => c.source_patid === '999' && c.name === 'EXAMPLE,ALPHA' && c.dob === REQ.dob);
  assert.deepEqual([sageIdentityMatch(REQ, [a, b], true).status, sageIdentityMatch(REQ, [a, b], true).source_patid, sageIdentityMatch(REQ, [b, a], true).source_patid], ['ambiguous_ids', undefined, undefined]);
  assert.deepEqual(strip(sageIdentityMatch(REQ, [a, a], true)), OLD_SAGE(REQ, [a, a], true));
  assert.equal(sageIdentityMatch(REQ, [a, a], true).source_patid, '000999');
  // A lookup saved before Dec 3 2026 has no added fields; the reader accepts it when everything else is what the code gives
  // now, and serves it with the added fields. A saved match that differs in anything else is refused, as before.
  const now = sageIdentityMatch(REQ, [a], true);
  assert.equal(sageMatchAgrees(now, now), true); assert.equal(sageMatchAgrees(strip(now), now), true); assert.equal(sageMatchAgrees(OLD_SAGE(REQ, [a], true), now), true);
  assert.equal(sageMatchAgrees({...strip(now), status: 'ambiguous_ids'}, now), false); assert.equal(sageMatchAgrees({...strip(now), exact_source_patids: []}, now), false);
  assert.equal(sageMatchAgrees(OLD_SAGE(REQ, [a, b], true), sageIdentityMatch(REQ, [a, b], true)), false);
  for (const bad of [null, undefined, [], 'x', {}]) assert.equal(sageMatchAgrees(bad, now), false);
});

// DEFECT-DATAIN-05: the Sage name key is all letters of "First Last" run together, so a row printed LAST,FIRST with a
// different split ("LEE,ANN MARIE" for last "Marie Lee", first "Ann") was a unique match. Since Dec 3 2026 a row with exactly
// one comma is an exact match only when the surname and the given name each have the requested letters (pcnx_match keeps
// the same boundary, `last|first`); such a row is listed in near_candidates with reason name_parts_differ.
// A row with no comma does not print the boundary. Every real Sage row is printed FIRST [MIDDLE] LAST with no comma
// (615 of 615 saved rows, Dec 3 2026), so for those the whole-name rule is kept on purpose and pinned below.
test('INV-DATAIN-34 DEFECT-DATAIN-05 | PROVED-BOUNDED, fixed Dec 3 2026 | a unique Sage match never joins a row printed LAST,FIRST whose surname differs from the request; that row is listed as a near candidate instead', () => {
  const q = {action: 'sage_lookup', last_name: 'Marie Lee', first_name: 'Ann', dob: '2000-01-02'}, row = {name: 'LEE,ANN MARIE', source_patid: '000999', patid: '999', dob: '2000-01-02'};
  const r = sageIdentityMatch(q, [row], true);
  assert.equal(r.status, 'no_exact_match');
  assert.deepEqual(r.near_candidates, [{source_patid: '000999', name: 'LEE,ANN MARIE', dob: '2000-01-02', reason: 'name_parts_differ'}]);
  fc.assert(fc.property(gridArb, ({q, l, ex}) => {
    const r = sageIdentityMatch(q, l, ex);
    for (const c of l.filter(c => oldExact(q, c) && refSplitDiffers(q, c.name))) {
      assert.ok(r.near_candidates.some(n => n.source_patid === c.source_patid && n.name === c.name && n.reason === 'name_parts_differ'));
    }
    if (r.status === 'unique_name_dob_match' && r.name.includes(',')) assert.ok(!refSplitDiffers(q, r.name));
  }), {numRuns: Math.max(RUNS, 2000)});
});
test('DEFECT-DATAIN-05 pin | fixed Dec 3 2026 for rows printed LAST,FIRST; rows printed with no comma keep the whole-name rule on purpose (the real grid does not print where the first name ends)', () => {
  const q1 = {action: 'sage_lookup', last_name: 'Marie Lee', first_name: 'Ann', dob: '2000-01-02'}, q2 = {action: 'sage_lookup', last_name: 'Cruz', first_name: 'Ana Belle', dob: '2000-01-02'};
  const row = name => ({name, source_patid: '000999', patid: '999', dob: '2000-01-02'});
  assert.equal(sageIdentityMatch(q1, [row('LEE,ANN MARIE')], true).status, 'no_exact_match');
  assert.equal(sageIdentityMatch(q2, [row('BELLE CRUZ,ANA')], true).status, 'no_exact_match');
  // Same surname, word gap only inside the given name ("ANA BELLE" / "ANABELLE"): still a match, the same deliberate
  // tolerance as SMITH, JO ANN = SMITH, JOANN in nameKey (B-HIST-051). The line between surname and given name is the fix.
  assert.equal(sageIdentityMatch(q2, [row('CRUZ,ANABELLE')], true).status, 'unique_name_dob_match');
  // Comma rows that split the same way still match (spacing, case, hyphens and particles ignored inside each part).
  assert.equal(sageIdentityMatch(q1, [row('MARIE LEE,ANN')], true).status, 'unique_name_dob_match');
  assert.equal(sageIdentityMatch(q2, [row('CRUZ, ANA BELLE')], true).status, 'unique_name_dob_match');
  assert.equal(sageIdentityMatch({...q1, last_name: 'Marie-Lee'}, [row('MARIE LEE,ANN')], true).status, 'unique_name_dob_match');
  // No comma: the boundary is not printed, so "ANN MARIE LEE" stays a unique match for either split, as before.
  assert.equal(sageIdentityMatch(q1, [row('ANN MARIE LEE')], true).status, 'unique_name_dob_match');
  assert.equal(sageIdentityMatch({...q1, last_name: 'Lee', first_name: 'Ann Marie'}, [row('ANN MARIE LEE')], true).status, 'unique_name_dob_match');
  assert.equal(sageIdentityMatch(q2, [row('ANABELLE CRUZ')], true).status, 'unique_name_dob_match');
});
// DEFECT-DATAIN-06 (consistency between the two matchers; may be intended strictness, owner's call): a Sage chart that differs from
// the request only by a middle initial ("KING,MARK A" vs first "Mark", last "King", same DOB) is classified no_exact_match, the
// same status as a search with no plausible candidate, while pcnx_match treats the same pair as one name (middle names
// ignored). This is the shape of the Nov 13 miss in the project notes (a client found only by reading middle-initial candidates).
test('INV-DATAIN-35 | COUNTEREXAMPLE | the Sage match and pcnx_match agree on whether two names are the same person-name (surname, first given name; middle names ignored)', {todo: 'DEFECT-DATAIN-06'}, () => {
  assert.equal(sourceNameKey('KING,MARK A'), inputNameKey({last_name: 'King', first_name: 'Mark'}));
  assert.notEqual(sageIdentityMatch({action: 'sage_lookup', last_name: 'King', first_name: 'Mark', dob: '2000-01-02'}, [{name: 'KING,MARK A', source_patid: '000999', patid: '999', dob: '2000-01-02'}], true).status, 'no_exact_match');
});
test('DEFECT-DATAIN-06 pin | a same-DOB chart with an added middle initial is still no_exact_match in the Sage match (the status rule is the owner\'s open decision) but is now listed in near_candidates (Dec 3 2026); pcnx_match gives the same name key', () => {
  const r = sageIdentityMatch({action: 'sage_lookup', last_name: 'King', first_name: 'Mark', dob: '2000-01-02'}, [{name: 'KING,MARK A', source_patid: '000999', patid: '999', dob: '2000-01-02'}], true);
  assert.equal(r.status, 'no_exact_match');
  assert.deepEqual(r.near_candidates, [{source_patid: '000999', name: 'KING,MARK A', dob: '2000-01-02', reason: 'middle_initial'}]);
  assert.equal(sourceNameKey('KING,MARK A'), 'king|mark');
});

// near_candidates (additive, Dec 3 2026): of the 37 saved real lookups that ended no_exact_match, 22 had the person in the grid
// with the requested date of birth and a middle initial, a middle name or a two-part surname. The status is unchanged; the
// rows are pointed out so the chart is read before anyone concludes the client is not in PCNX.
test('DEFECT-DATAIN-06 near_candidates | TESTED | a same-DOB row printed FIRST [MIDDLE] LAST that adds a middle initial or middle name, or keeps the first name and shares a surname word, is listed with its reason; the status is today\'s; other rows are not listed', () => {
  const q = {action: 'sage_lookup', last_name: 'Garcia Lopez', first_name: 'Ana', dob: '1990-01-02'};
  const row = (name, dob = '1990-01-02', id = '000999') => ({name, source_patid: id, patid: documentsCanon(id), dob, source_dob: dob});
  const reasons = l => sageIdentityMatch(q, l, true).near_candidates.map(n => `${n.name}:${n.reason}`);
  assert.deepEqual(reasons([row('ANA M GARCIA LOPEZ')]), ['ANA M GARCIA LOPEZ:middle_initial']);
  assert.deepEqual(reasons([row('ANA MARIA GARCIA LOPEZ')]), ['ANA MARIA GARCIA LOPEZ:middle_name']);
  assert.deepEqual(reasons([row('ANA MARIA B GARCIA-LOPEZ')]), ['ANA MARIA B GARCIA-LOPEZ:middle_name']);
  assert.deepEqual(reasons([row('ANA GARCIA')]), ['ANA GARCIA:surname_shares_word']);
  assert.deepEqual(reasons([row('ANA LOPEZ')]), ['ANA LOPEZ:surname_shares_word']);
  assert.deepEqual(reasons([row('ANA LOPEZ GARCIA')]), ['ANA LOPEZ GARCIA:surname_shares_word']);
  assert.deepEqual(reasons([row('ANA M GARCIA LOPEZ', '1990-02-01'), row('ANA GARCIA LOPEZ'), row('ANA RUIZ'), row('BEA GARCIA LOPEZ'), row('ANAB GARCIA')]), []);
  assert.equal(sageIdentityMatch(q, [row('ANA GARCIA LOPEZ')], true).status, 'unique_name_dob_match');
  assert.equal(sageIdentityMatch(q, [row('ANA M GARCIA LOPEZ')], true).status, 'no_exact_match');
  assert.deepEqual(sageIdentityMatch({...q, first_name: undefined}, [row('ANA M GARCIA LOPEZ')], true).near_candidates, []);
  // Order and duplicates do not matter: entries are listed once, sorted by Patient ID and name.
  assert.deepEqual(sageIdentityMatch(q, [row('ANA M GARCIA LOPEZ', undefined, '1001'), row('ANA GARCIA'), row('ANA GARCIA')], true).near_candidates.map(n => n.source_patid), ['000999', '1001']);
  // Generated: the reason follows the shape of the row; the status is today's (checked by the guard above).
  fc.assert(fc.property(people, fc.constantFrom('mi', 'mn', 'part'), fc.nat(63), fc.constantFrom('000999', '1001'), (p, variant, k, id) => {
    const qq = requestOf(p, '1990-01-02'), c = rowOf(p, variant, 'real', id, '1990-01-02', k & ~16);
    if (oldExact(qq, c)) return;
    const r = sageIdentityMatch(qq, [c], true), reason = r.near_candidates[0]?.reason;
    assert.equal(r.status, 'no_exact_match');
    if (variant === 'mi') assert.equal(reason, 'middle_initial', c.name);
    if (variant === 'mn') assert.equal(reason, 'middle_name', c.name);
    if (variant === 'part' && p.last.length > 1) assert.ok(['surname_shares_word', 'middle_name'].includes(reason), c.name);
  }), {numRuns: Math.max(RUNS, 1000)});
});

// Domain: names built from {ALPHA, BETA} x {EXAMPLE, SAMPLE} x suffix {'', JR, SR, Jr., III} x comma/no-comma form, compared
// pairwise (40 x 40 = 1,600 pairs). Suffix rule of documents.mjs:10-12: JR and SR are part of the key (father and son never
// share a key), other suffixes are plain letters; the key is symmetric because it is a function of each name alone.
test('INV-DATAIN-36 | PROVED-EXHAUSTIVE | the Sage name key separates Jr from Sr and from no suffix, and ignores case, spaces and punctuation', () => {
  const names = [...product(['ALPHA', 'BETA'], ['EXAMPLE', 'SAMPLE'], ['', ' JR', ' SR', ' Jr.', ' III'], [true, false])].map(([f, l, s, comma]) => ({f, l, s: s.trim().replace('.', '').toUpperCase(), text: comma ? `${l}${s},${f}` : `${f} ${l}${s}`}));
  let n = 0;
  for (const [a, b] of product(names, names)) {
    const same = a.f === b.f && a.l === b.l && a.s === b.s;
    assert.equal(nameKey(a.text) === nameKey(b.text), same, `${a.text} / ${b.text}`);
    assert.equal(nameKey(a.text.toLowerCase().replace(',', ', ')), nameKey(a.text));
    n++;
  }
  assert.equal(n, 1600);
});
