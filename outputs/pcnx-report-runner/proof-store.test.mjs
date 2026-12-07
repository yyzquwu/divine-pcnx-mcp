// Store invariants: request keys, save/load round trips, append-only captures, the archive outbox row, start-up
// migrations, paging and the calculation cache. Real Store instances over temporary SQLite files or :memory:.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {Store, key, continuationVerdict, CONTINUATION_CHECK, CONTINUATION_WINDOW_MS} from './store.mjs';
import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {buildServer} from './mcp-server.mjs';
import {validate, programs as packagedPrograms, provider} from './report.mjs';
import {fc, RUNS, product, subsets, explore, exploreReplay} from './prop.mjs';
import {runs, tempDir, ingestCensus, censusColumns, censusFilters, seedBatch, fingerprint, dump, cellArb, patidArb} from './proof-store-support.mjs';

const permutations = a => a.length <= 1 ? [a] : a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p]));
const shuffleKeys = (o, order) => Object.fromEntries(order.map(i => Object.entries(o)[i]));

// ---------------------------------------------------------------- request key

// Argument (store.mjs:14): key() builds a new object whose own keys are Object.keys(f) sorted (string order), and whose
// 'programs' value is a sorted copy; JSON.stringify then emits keys in that insertion order. The output therefore depends
// only on the set of (key, value) pairs and on programs as a multiset, never on the order either was supplied in.
test('INV-STORE-01 | PROVED-BY-ARGUMENT | the request key is the same for any order of filter fields and any order of programs', () => {
  const filterArb = fc.record({report: fc.string(), start_date: fc.string(), end_date: fc.string(), format: fc.string(), programs: fc.array(fc.string(), {maxLength: 5}), date_basis: fc.option(fc.string(), {nil: undefined})}, {requiredKeys: ['programs']});
  fc.assert(fc.property(filterArb, fc.infiniteStream(fc.nat()), (f, rnd) => {
    const entries = Object.entries(f).filter(([, v]) => v !== undefined);
    const order = entries.map((_, i) => i).sort((a, b) => (rnd.next().value % 3) - 1 || a - b);
    const g = Object.fromEntries(order.map(i => entries[i]));
    const progs = [...f.programs].sort(() => (rnd.next().value % 3) - 1);
    assert.equal(key({...g, programs: progs}), key(f));
  }));
});

// Argument: for JSON values (strings, finite non-negative-zero numbers, booleans, null, arrays, plain objects) JSON.stringify
// is injective: strings are quoted with every quote, backslash and control character escaped, so no value can contain an
// unescaped separator; numbers print without quotes, so 1 and "1" differ; null prints as null, never as "" or as an absent
// member. After the canonicalisation of INV-STORE-01 equal keys therefore mean equal (fields, values, programs multiset).
// Cross-check: adversarial values (separators inside strings, numbers vs numeric strings, null vs "" vs missing, arrays in
// both orders, nested objects) and a structural oracle.
test('INV-STORE-02 | PROVED-BY-ARGUMENT | different requests (JSON values) never share a key: separators, 1 vs "1", null vs "" vs missing, array order outside programs', () => {
  const nasty = fc.constantFrom('', ',', '":"', '"programs":', '\\', '\\"', '}', '{', '[', ']', '1', '01', 'null', '\u0000', ' ', 'ALL', 'a","b');
  const val = fc.letrec(tie => ({
    v: fc.oneof({depthSize: 'small', maxDepth: 2},
      nasty, fc.string({maxLength: 4}), fc.integer({min: -3, max: 3}).map(n => n === 0 ? 0 : n), fc.constant(null), fc.boolean(),
      fc.array(tie('v'), {maxLength: 3}), fc.dictionary(fc.constantFrom('a', 'b', '"'), tie('v'), {maxKeys: 2})),
  })).v;
  const fArb = fc.dictionary(fc.constantFrom('report', 'programs', 'start_date', 'date_basis', 'a,b', '"x"', 'document_ids'), val, {maxKeys: 4})
    .map(f => (Array.isArray(f.programs) && f.programs.every(p => typeof p === 'string')) || !('programs' in f) ? f : {...f, programs: [String(JSON.stringify(f.programs))]});
  // Oracle: top-level field set compared as a set; programs as a sorted list; every other array in order; nested object
  // members in order (key() does not reorder nested objects; no request filter has one: validate() and
  // validateDocuments() return strings and arrays of strings only).
  const tree = v => Array.isArray(v) ? ['A', v.map(tree)] : v && typeof v === 'object' ? ['O', Object.entries(v).map(([k, x]) => [k, tree(x)])] : ['P', typeof v, v];
  const canon = f => Object.keys(f).sort().map(k => [k, tree(k === 'programs' ? [...f[k]].sort() : f[k])]);
  fc.assert(fc.property(fArb, fArb, (a, b) => {
    let same = true; try { assert.deepStrictEqual(canon(a), canon(b)); } catch { same = false; }
    assert.equal(key(a) === key(b), same);
  }), {numRuns: Math.max(RUNS, 2000)});
});

// Domain (exhaustive): 6 (report, date basis) variants [census; authorization-status x 3 bases; problem-list-reminder x 2],
// 6 ordered date pairs from 3 dates, programs = ALL or every non-empty subset of three packaged program names in every
// order (16 spellings of 8 scopes), formats csv/xlsx, and each validated object also with its fields in reverse order:
// 6*6*16*2 = 1152 validated inputs, each in 2 field orders = 2304 key computations, 6*6*8*2 = 576 distinct requests. Values outside behave alike: key() treats every field except programs as an
// opaque JSON value (INV-STORE-02), so other dates, reports and program names only rename these values.
test('INV-STORE-03 | PROVED-EXHAUSTIVE | validated filters: equal requests in any spelling share one key and the 576 distinct requests get 576 keys', () => {
  const dates = ['2026-01-01', '2026-01-02', '2026-02-01'], three = packagedPrograms.slice(0, 3);
  const variants = [['census', undefined], ...['authorization-end', 'authorization-start', 'authorization-entry'].map(b => ['authorization-status', b]), ...['next-review', 'next-update'].map(b => ['problem-list-reminder', b])];
  const scopes = [['ALL'], ...[...subsets(three)].filter(s => s.length).flatMap(s => permutations(s))];
  const byKey = new Map(), byRequest = new Map();
  let inputs = 0;
  for (const [[report, basis], [start, end], progs, format] of product(variants, [...product(dates, dates)], scopes, ['csv', 'xlsx'])) {
    if (start > end) continue;
    const f = validate({report, start_date: start, end_date: end, programs: progs, format, ...(basis ? {date_basis: basis} : {})});
    const request = JSON.stringify([report, basis ?? null, start, end, [...progs].sort(), format]);
    for (const g of [f, shuffleKeys(f, Object.keys(f).map((_, i, a) => a.length - 1 - i))]) {
      inputs++;
      const k = key(g);
      if (byRequest.has(request)) assert.equal(byRequest.get(request), k, `two spellings of ${request}`); else byRequest.set(request, k);
      if (byKey.has(k)) assert.equal(byKey.get(k), request, `collision ${k}`); else byKey.set(k, request);
    }
  }
  assert.equal(inputs, 2304);
  assert.equal(byRequest.size, 576);
  assert.equal(byKey.size, 576);
});

// The raw key() accepted a non-array programs value, which collided with a different request ('BA' spread to ['A','B']) or
// threw (null). Fixed Dec 3 2026 (DEFECT-STORE-02, programs part): only an array (or other iterable object) is spread and
// sorted; any other programs value is keyed as its JSON value. Every caller passes validate()/validateDocuments() output
// (programs always an array), so none of this was reachable; saved jobs (11,674 with an array, 18 without programs) keep
// their keys byte for byte (guard below).
test('INV-STORE-04 | PROVED-BY-ARGUMENT | key() on raw input: a programs value that is not an array never collides with a different request and never throws | DEFECT-STORE-02 programs part fixed Dec 3 2026', () => {
  // Argument: a non-iterable programs value is passed to JSON.stringify unchanged, and INV-STORE-02 shows JSON.stringify of the
  // canonicalised object is injective on JSON values; a string or null can never print as an array.
  assert.notEqual(key({report: 'census', programs: 'AB'}), key({report: 'census', programs: ['A', 'B']}));
  assert.notEqual(key({report: 'census', programs: 'BA'}), key({report: 'census', programs: ['A', 'B']}));
  const progVal = fc.oneof(fc.string({maxLength: 4}), fc.constant(null), fc.integer(), fc.boolean(), fc.dictionary(fc.constantFrom('a', '0', 'length'), fc.string({maxLength: 2}), {maxKeys: 2}), fc.array(fc.string({maxLength: 3}), {maxLength: 4}));
  const sameProgs = (a, b) => JSON.stringify(Array.isArray(a) ? ['A', [...a].sort()] : ['V', a]) === JSON.stringify(Array.isArray(b) ? ['A', [...b].sort()] : ['V', b]);
  fc.assert(fc.property(progVal, progVal, (a, b) => {
    let ka, kb; assert.doesNotThrow(() => { ka = key({report: 'census', programs: a}); kb = key({report: 'census', programs: b}); });
    assert.equal(ka === kb, sameProgs(a, b), JSON.stringify([a, b]));
  }), {numRuns: 3000});
});
// What is left of DEFECT-STORE-02: undefined members, NaN and -0. key() keys a request exactly as its JSON copy (the jobs and
// batches tables store JSON, store.mjs re-keys stored rows from JSON at start-up, and queue.mjs compares key(filters) with
// key() of a job read back from JSON), so an undefined member equals a missing one and NaN equals null by design: telling
// them apart would make a request differ from its own saved copy, and refusing them would need proof that no filter builder
// passes an optional member as undefined. Left open on purpose (see reports/fix-latent-data.md).
test('INV-STORE-04b | OPEN DEFECT | key() on raw input: undefined, NaN or -0 never collides with a different request (left open: they key like their own JSON copy)', {todo: 'DEFECT-STORE-02 (undefined/NaN/-0 part; by design, see fix-latent-data.md)'}, () => {
  assert.notEqual(key({programs: ['ALL'], date_basis: undefined}), key({programs: ['ALL']}));
  assert.notEqual(key({programs: ['ALL'], n: NaN}), key({programs: ['ALL'], n: null}));
});
test('INV-STORE-04 pin | key() on raw input: programs "BA" is keyed as the string (not [A,B]) and null as null (no TypeError); undefined still drops and NaN still prints null', () => {
  assert.notEqual(key({report: 'census', programs: 'BA'}), key({report: 'census', programs: ['A', 'B']}));
  assert.equal(key({report: 'census', programs: 'BA'}), '{"programs":"BA","report":"census"}');
  assert.equal(key({programs: null}), '{"programs":null}');
  assert.notEqual(key({programs: null}), key({}));
  assert.equal(key({programs: new Set(['B', 'A'])}), key({programs: ['A', 'B']})); // another iterable object is still spread, as before
  assert.equal(key({programs: ['ALL'], date_basis: undefined}), key({programs: ['ALL']}));
  assert.equal(key({programs: ['ALL'], n: NaN}), key({programs: ['ALL'], n: null}));
});

// Guard for DEFECT-STORE-02. Oracle: key() exactly as at commit 9ec381a, frozen here. Byte-identical keys over (a) the whole
// validated domain of INV-STORE-03 (2,304 key computations), every catalog report x basis x format with ALL and with every
// single packaged program, and (b) random filters with JSON values in every field, programs an array of any JSON values or
// absent (the two shapes the 11,692 saved job requests have).
const oldKey = f => JSON.stringify(Object.fromEntries(Object.keys(f).sort().map(k=>[k,k==='programs'?[...f[k]].sort():f[k]])));
test('DEFECT-STORE-02 guard | PROVED-EXHAUSTIVE on the validated domain, TESTED on JSON filters | key() is byte-identical to the 9ec381a key() whenever programs is an array or absent', async () => {
  const dates = ['2026-01-01', '2026-01-02', '2026-02-01'], three = packagedPrograms.slice(0, 3);
  const variants = [['census', undefined], ...['authorization-end', 'authorization-start', 'authorization-entry'].map(b => ['authorization-status', b]), ...['next-review', 'next-update'].map(b => ['problem-list-reminder', b])];
  const scopes = [['ALL'], ...[...subsets(three)].filter(s => s.length).flatMap(s => permutations(s))];
  let n = 0;
  for (const [[report, basis], [start, end], progs, format] of product(variants, [...product(dates, dates)], scopes, ['csv', 'xlsx'])) {
    if (start > end) continue;
    const f = validate({report, start_date: start, end_date: end, programs: progs, format, ...(basis ? {date_basis: basis} : {})});
    for (const g of [f, shuffleKeys(f, Object.keys(f).map((_, i, a) => a.length - 1 - i))]) { assert.equal(key(g), oldKey(g)); n++; }
  }
  assert.equal(n, 2304);
  const {reports} = await import('./catalog.mjs');
  for (const spec of reports) for (const basis of spec.date_bases ? Object.keys(spec.date_bases) : [undefined]) for (const format of spec.formats) for (const progs of [['ALL'], ...packagedPrograms.map(p => [p])]) {
    let f; try { f = validate({report: spec.id, start_date: '2026-11-01', end_date: '2026-11-02', programs: progs, format, ...(basis ? {date_basis: basis} : {})}); } catch { continue; }
    assert.equal(key(f), oldKey(f)); assert.equal(key(JSON.parse(JSON.stringify(f))), oldKey(f)); n++;
  }
  assert.ok(n > 2304 + reports.length, String(n));
  const val = fc.jsonValue({maxDepth: 2});
  const fArb = fc.record({report: val, start_date: val, end_date: val, format: val, date_basis: val, document_ids: val, patid: val, programs: fc.array(val, {maxLength: 5})}, {requiredKeys: []});
  // Same key, or the same error (an array element with no usable toString makes sort throw in both).
  const keyOutcome = (k, f) => { try { return k(f); } catch (e) { return 'threw ' + e.name; } };
  fc.assert(fc.property(fArb, f => { assert.equal(keyOutcome(key, f), keyOutcome(oldKey, f)); }), {numRuns: 4000});
});

// fresh() finds the latest attempt for a snapshot's report scope with SQL (json_extract on the stored key) rather than with
// key(); the two must agree on how programs are spelled, for any Unicode program text.
test('INV-STORE-05 | TESTED | fresh() matches attempts by (report, programs as a set, date basis) exactly as the request key spells them, for any Unicode program text', t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  const progArb = fc.oneof(fc.constantFrom('ALL', 'a/b', '\u0001', '\b', '\n', '\u007f', ' ', 'é', 'é', '"q"', '\\', '😀', ' ', packagedPrograms[8]), fc.string({unit: 'binary', maxLength: 4}).filter(x => x.isWellFormed()));
  const scopeArb = fc.record({programs: fc.uniqueArray(progArb, {minLength: 1, maxLength: 3}), date_basis: fc.constantFrom(undefined, '', null, 'authorization-end'), end_date: fc.constantFrom('2026-01-02', '2026-01-03')});
  let n = 0;
  fc.assert(fc.property(scopeArb, fc.array(fc.tuple(scopeArb, fc.boolean(), fc.constantFrom('failed', 'complete', 'waiting_sign_in')), {maxLength: 6}), (scope, attempts) => {
    const run = `r${n++}`, report = `proof-${run}`;
    const mk = sc => ({report, start_date: '2026-01-01', end_date: sc.end_date, programs: sc.programs, format: 'csv', ...(sc.date_basis !== undefined ? {date_basis: sc.date_basis} : {})});
    const filters = mk(scope), b = {id: `${run}-b`, report, filters, generated_at: new Date().toISOString()};
    let expected = null;
    attempts.forEach(([sc, reorder, state], i) => {
      const f = mk(sc); if (reorder) f.programs = [...f.programs].reverse();
      s.save({id: `${run}-j${i}`, filters: f, state});
      const same = JSON.stringify([...f.programs].sort()) === JSON.stringify([...filters.programs].sort()) && (f.date_basis || '') === (filters.date_basis || '');
      if (same) expected = `${run}-j${i}`;
    });
    assert.equal(s.fresh(b).last_refresh?.id ?? null, expected);
  }), {numRuns: runs(300)});
});

// ---------------------------------------------------------------- save and load

test('INV-STORE-06 | TESTED | a saved job reads back as its JSON form: leading zeros, null, blank and missing members kept; one row per id; k and state columns follow the job', t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  const jv = fc.oneof(fc.constant(null), fc.constant(''), patidArb, cellArb, fc.integer(), fc.boolean());
  const jobArb = fc.record({id: fc.constantFrom('j1', 'j2', '000999'), state: fc.constantFrom('queued', 'running', 'complete', 'failed', 'waiting_sign_in'),
    filters: fc.record({report: fc.constantFrom('census', 'patient-documents'), programs: fc.uniqueArray(fc.constantFrom('ALL', 'B', 'A'), {minLength: 1}), patid: fc.option(patidArb, {nil: undefined})}),
    result: fc.dictionary(fc.constantFrom('patid', 'records', 'note', 'snapshot_id'), jv, {maxKeys: 3}), message: fc.option(jv, {nil: undefined})}, {requiredKeys: ['id', 'state', 'filters']});
  fc.assert(fc.property(fc.array(jobArb, {minLength: 1, maxLength: 6}), jobs => {
    s.db.exec('DELETE FROM jobs');
    const last = new Map();
    for (const j of jobs) { s.save(structuredClone(j)); last.set(j.id, j); }
    for (const [id, j] of last) {
      assert.deepStrictEqual(s.job(id), JSON.parse(JSON.stringify(j)));
      const r = s.db.prepare('SELECT k,state FROM jobs WHERE id=?').get(id);
      assert.equal(r.k, key(j.filters)); assert.equal(r.state, j.state);
    }
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, last.size);
  }), {numRuns: runs(300)});
});

// Through the real CSV import: every record row comes back as {header: raw cell} in source order, duplicates stay
// duplicate, blank cells stay "", leading zeros and surrounding spaces stay in the raw cell, and the rows table's patid is
// the trimmed digit string (never a number).
test('INV-STORE-07 | TESTED | ingest then read gives back every source record in order: duplicates, blanks, spaces, Unicode and leading-zero IDs kept', async t => {
  const dir = await tempDir(t);
  const s = new Store(':memory:'); t.after(() => s.close());
  const idCell = fc.tuple(patidArb, fc.constantFrom('', ' ', '  ')).map(([id, pad]) => pad + id + pad);
  const rowArb = fc.tuple(idCell, cellArb, fc.constantFrom(packagedPrograms[0], packagedPrograms[8], 'Unlisted X'), cellArb, fc.constantFrom('7/1/2024', '', '13/40/2024'), cellArb);
  let n = 0;
  await fc.assert(fc.asyncProperty(fc.array(rowArb, {minLength: 1, maxLength: 8}), fc.nat(), async (distinct, dupSeed) => {
    const rows = [...distinct]; if (dupSeed % 2) rows.splice(dupSeed % rows.length, 0, rows[dupSeed % rows.length]);
    const id = `ing-${n++}`;
    const b = await ingestCensus(s, dir, id, rows);
    assert.equal(b.records, rows.length);
    assert.equal(b.unique_clients, new Set(rows.map(r => r[0].trim())).size);
    const expected = rows.map(r => Object.fromEntries(censusColumns.map((c, i) => [c, r[i]])));
    const q = s.query('census', {snapshot_id: id, limit: 500});
    assert.deepStrictEqual(q.rows, expected);
    assert.equal(q.records, rows.length);
    assert.deepStrictEqual(s.db.prepare('SELECT patid FROM rows WHERE batch=? ORDER BY seq').all(id).map(r => r.patid), rows.map(r => r[0].trim()));
    for (const pid of new Set(rows.map(r => r[0].trim()))) assert.equal(s.query('census', {snapshot_id: id, patid: pid, limit: 500}).records, rows.filter(r => r[0].trim() === pid).length, `exact patid ${pid}`);
    assert.equal(s.job(id).state, 'complete'); assert.equal(s.job(id).result.snapshot_id, id);
  }), {numRuns: runs(60)});
});

// ---------------------------------------------------------------- append-only captures and the outbox row

// Bound: every sequence of up to 4 actions from {ingest new capture with content A, ingest new capture with content B,
// re-ingest an existing capture id (must fail), save job metadata of an existing capture, page a saved capture}, each
// replayed on a fresh real store. Checked after every action: each earlier capture's batch row, rows and history rows are
// byte-identical to what they were right after it committed; every batch has exactly one outbox row; a failed ingest
// leaves no batch, rows or outbox row behind.
async function appendOnlyExploration(t) {
  const dir = await tempDir(t);
  const contents = {A: [['000999', 'Invented, One', packagedPrograms[0], 'Active', '7/1/2024', ''], ['000999', 'Invented, One', packagedPrograms[0], 'Active', '7/1/2024', ''], ['999', 'Invented, Two', packagedPrograms[1], 'Discharged', '7/2/2024', '9/1/2026']], B: [['0007', ' Invented Three ', packagedPrograms[2], '', '', '']]};
  const filters = censusFilters(), at = new Date(Date.now() - 600000).toISOString();
  for (const [c, rows] of Object.entries(contents)) {
    const name = `content-${c}.csv`, q = v => `"${String(v).replace(/"/g, '""')}"`;
    await writeFile(path.join(dir, name), ['"Census Report"', censusColumns.map(q).join(','), ...rows.map(r => r.map(q).join(','))].join('\r\n') + '\r\n');
    await writeFile(path.join(dir, `${name}.json`), JSON.stringify({report: 'census', provider, start_date: filters.start_date, end_date: filters.end_date, records: rows.length, generated_at: at, programs: ['ALL']}));
  }
  // A re-import of an existing id is not saved as a job first (that would be a job write, not an import).
  const ingestAs = (st, id, c, save = true) => { const j = {id, filters, state: 'running', result: {name: `content-${c}.csv`, records: contents[c].length}}; if (save) st.store.save(j); return st.store.ingest(j, dir); };
  const check = st => {
    for (const [id, fp] of st.created) if (fingerprint(st.store, id) !== fp) st.violations.push(`capture ${id} changed`);
    const bad = st.store.db.prepare('SELECT COUNT(*) n FROM batches b WHERE (SELECT COUNT(*) FROM archive_outbox o WHERE o.snapshot_id=b.id)<>1').get().n;
    if (bad) st.violations.push(`${bad} batches without exactly one outbox row`);
    if (st.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n !== st.created.size) st.violations.push('outbox rows differ from committed captures');
    if (st.store.db.prepare('SELECT COUNT(*) n FROM batches').get().n !== st.created.size) st.violations.push('batch without a committed ingest');
  };
  return exploreReplay({
    make: () => ({store: new Store(':memory:'), created: new Map(), contents: [], failures: 0, violations: []}),
    dispose: st => st.store.close(),
    actions: o => o.captures < 3 ? ['new-A', 'new-B', ...(o.captures ? ['reingest', 'save-meta', 'page'] : [])] : ['reingest', 'save-meta', 'page'],
    perform: async (st, a) => {
      try {
        if (a.startsWith('new-')) { const id = `cap-${st.created.size}`, c = a.slice(4); await ingestAs(st, id, c); st.created.set(id, fingerprint(st.store, id)); st.contents.push(c); }
        else if (a === 'reingest') { const job = st.store.db.prepare("SELECT d FROM jobs WHERE id='cap-0'").get().d; await assert.rejects(ingestAs(st, 'cap-0', 'B', false)); st.failures++; if (st.store.db.prepare("SELECT d FROM jobs WHERE id='cap-0'").get().d !== job) st.violations.push('failed re-import changed the saved job'); }
        else if (a === 'save-meta') { const j = st.store.job('cap-0'); j.message = `note ${st.failures}`; st.store.save(j); }
        else if (a === 'page') st.store.query('census', {snapshot_id: 'cap-0', limit: 1, offset: 1});
      } catch (e) { st.violations.push(`${a}: ${e.message}`); }
      check(st);
    },
    observe: st => ({captures: st.created.size, contents: st.contents, failures: Math.min(st.failures, 1), violations: st.violations}),
    invariant: o => o.violations.length ? o.violations.join('; ') : true,
    maxDepth: 4,
  });
}
test('INV-STORE-08 | PROVED-BOUNDED | captures are append-only: no later capture, failed re-import, job save or read changes an earlier capture', async t => {
  const r = await appendOnlyExploration(t);
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
  t.diagnostic(`states ${r.states}, transitions ${r.transitions}, depth ${r.depth}`);
});
// Argument for the outbox half (store.mjs:34, 163-179): the archive_capture trigger inserts the outbox row inside the same
// INSERT INTO batches statement, which runs inside the ingest's BEGIN IMMEDIATE ... COMMIT; a failure before COMMIT rolls back
// batch, rows, history and outbox row together. The bounded exploration above checks it on the real code.
test('INV-STORE-09 | PROVED-BOUNDED | every committed capture has exactly one archive outbox row, created in the same transaction; a failed import leaves none', async t => {
  const r = await appendOnlyExploration(t);
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
});

// ---------------------------------------------------------------- start-up migrations

// Argument (store.mjs:53-70): each migration is guarded by its marker row (or, for the hold column, by the schema) and runs
// with the marker insert in one BEGIN IMMEDIATE transaction, so a second open finds the marker and does nothing; the key
// rewrite is itself idempotent because key(JSON.parse(key(f))) === key(f) (sorted keys and sorted programs are fixed points).
test('INV-STORE-10 | PROVED-BY-ARGUMENT | start-up migrations: opening twice equals opening once; legacy keys become key(filters) and nothing else changes', async t => {
  const dir = await tempDir(t);
  let n = 0;
  const fArb = fc.record({report: fc.constantFrom('census', 'authorization-status'), programs: fc.uniqueArray(fc.constantFrom('ALL', 'B', 'A', 'é'), {minLength: 1, maxLength: 3}), start_date: fc.constant('2026-01-01'), date_basis: fc.option(fc.constant('authorization-end'), {nil: undefined})}, {requiredKeys: ['report', 'programs']});
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fArb, fc.boolean()), {minLength: 1, maxLength: 5}), async list => {
    const file = path.join(dir, `m${n++}.sqlite`);
    new Store(file).close();
    const raw = new DatabaseSync(file);
    const legacy = list.map(([f, rev], i) => { const k = JSON.stringify(rev ? Object.fromEntries(Object.entries(f).reverse()) : f); raw.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(`j${i}`, k, 'complete', JSON.stringify({id: `j${i}`, filters: f})); raw.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(`j${i}`, f.report, k, '2026-01-01T00:00:00.000Z', JSON.stringify({id: `j${i}`, filters: f})); return {k, f}; });
    raw.exec("DELETE FROM store_migrations WHERE id='canonical-request-keys-v1'");
    raw.close();
    const once = (() => { const s = new Store(file); const d = dump(s.db); s.close(); return d; })();
    const twice = (() => { const s = new Store(file); const d = dump(s.db); s.close(); return d; })();
    assert.deepStrictEqual(twice, once);
    once.jobs.forEach((r, i) => { assert.equal(r.k, key(legacy[i].f)); assert.equal(r.d, JSON.stringify({id: `j${i}`, filters: legacy[i].f})); });
    once.batches.forEach((r, i) => { assert.equal(r.k, key(legacy[i].f)); assert.equal(r.d, JSON.stringify({id: `j${i}`, filters: legacy[i].f})); });
    assert.equal(once.store_migrations.filter(m => m.id === 'canonical-request-keys-v1').length, 1);
  }), {numRuns: runs(15)});
});

test('INV-STORE-11 | TESTED | a migration that fails leaves every table as it was and does not mark itself applied', async t => {
  const dir = await tempDir(t), file = path.join(dir, 'fail.sqlite');
  const s = new Store(file);
  seedBatch(s, 'keep-1', [{patid: '000999', Name: 'Invented'}]);
  s.queueReview(true, {code: 'X'});
  s.close();
  const raw = new DatabaseSync(file);
  // Fault injector: a stored key whose programs cannot be sorted (an element with a toString that is not a function) makes
  // key() throw a TypeError inside the canonical-key migration. Until Dec 3 2026 this used programs:null, which key() threw
  // on; DEFECT-STORE-02 keys that value as null instead.
  raw.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run('legacy-bad', '{"report":"census","programs":[{"toString":""},{}]}', 'complete', '{}');
  raw.exec("DELETE FROM store_migrations; ALTER TABLE queue_review_hold RENAME TO qrh_old; CREATE TABLE queue_review_hold (id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO queue_review_hold(id) VALUES (1); DROP TABLE qrh_old;");
  const before = dump(raw), schema = raw.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
  raw.close();
  assert.throws(() => new Store(file), TypeError);
  const after = new DatabaseSync(file);
  assert.deepStrictEqual(dump(after), before);
  assert.deepStrictEqual(after.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all(), schema, 'no column added by a rolled-back migration');
  after.close();
});

// ---------------------------------------------------------------- paging

// Bound: batches of n = 0..12 rows; every limit 1..n+1; unfiltered and filtered by one of two patids ('1' vs '01', which
// must not be merged). Pages are followed by next_offset from offset 0. Beyond the bound: the page query is
// ORDER BY seq LIMIT ? OFFSET ? over one immutable batch (store.mjs:252) with seq unique per batch (PRIMARY KEY(batch,seq)),
// and next_offset is offset+returned while below the filtered count (store.mjs:254), so larger n and limits behave alike.
test('INV-STORE-12 | PROVED-BOUNDED | query pages, followed by next_offset, contain every matching row exactly once in source order, for every page size', t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  let cases = 0;
  for (let n = 0; n <= 12; n++) {
    const rows = Array.from({length: n}, (_, i) => ({patid: i % 3 ? '1' : '01', d: {'Patient ID': i % 3 ? '1' : '01', tag: `row-${i}`}}));
    seedBatch(s, `p${n}`, rows);
    for (const patid of [undefined, '1', '01']) {
      const want = rows.filter(r => !patid || r.patid === patid).map(r => r.d.tag);
      for (let limit = 1; limit <= n + 1; limit++) {
        const got = []; let offset = 0, pages = 0;
        for (;;) {
          const q = s.query('census', {snapshot_id: `p${n}`, limit, offset, ...(patid ? {patid} : {})});
          got.push(...q.rows.map(r => r.tag)); pages++;
          assert.ok(pages <= n + 2, 'paging terminates');
          if (q.next_offset === null) break;
          assert.equal(q.next_offset, offset + q.rows.length); offset = q.next_offset;
        }
        assert.deepStrictEqual(got, want); cases++;
      }
    }
  }
  t.diagnostic(`${cases} (n, filter, limit) cases`);
});

test('INV-STORE-13 | PROVED-BOUNDED | history pages, followed by next_offset, contain every entry exactly once in (source row, slot) order, for every page size', t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  let cases = 0;
  for (let n = 0; n <= 10; n++) {
    const id = `h${n}`, filters = {report: 'medication-history', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'csv'};
    s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, filters.report, key(filters), new Date().toISOString(), JSON.stringify({id, report: filters.report, filters, generated_at: new Date().toISOString(), quality: {source_rows: n}}));
    const want = [];
    for (let seq = 0; seq < n; seq++) for (let slot = 1; slot <= 1 + (seq % 3); slot++) { s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(id, seq, slot, '000999', null, null, JSON.stringify({tag: `${seq}.${slot}`})); want.push(`${seq}.${slot}`); }
    for (let limit = 1; limit <= want.length + 1; limit++) {
      const got = []; let offset = 0;
      for (;;) { const q = s.history('medication-history', {snapshot_id: id, limit, offset}); got.push(...q.rows.map(r => r.tag)); if (q.next_offset === null) break; offset = q.next_offset; }
      assert.deepStrictEqual(got, want); cases++;
    }
  }
  t.diagnostic(`${cases} (n, limit) cases`);
});

// The continuation of an unpinned query (no snapshot_id) re-selects "the latest ALL-sites capture" on every page. Before
// Dec 3 2026 a capture that completed between two pages was read from offset k onward with no error and no continuation
// pin, so a paged listing silently mixed two captures (rows missed or repeated). DEFECT-STORE-01 (fixed Dec 3 2026): a page
// with a next page carries next_query pinned to its capture, and an unpinned later page is refused when this Store served
// the earlier page of the same listing from a capture that is no longer the default (store.mjs continuationVerdict).
const unpinnedPaging = t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  const rows = tag => Array.from({length: 4}, (_, i) => ({patid: String(i), d: {'Patient ID': String(i), tag: `${tag}${i}`}}));
  // Distinct content, so distinct hashes (a real ingest hashes the exported bytes).
  seedBatch(s, 'X', rows('X'), {extra: {sha256: '1'.repeat(64)}});
  const first = s.query('census', {limit: 2});
  seedBatch(s, 'Y', rows('Y'), {extra: {sha256: '2'.repeat(64)}});
  return {s, first, second: () => s.query('census', {limit: 2, offset: first.next_offset})};
};
test('INV-STORE-14 | TESTED | fixed Dec 3 2026 | a query continuation never mixes captures: a source that changes between pages is detected', t => {
  const {first, second} = unpinnedPaging(t);
  let page2; try { page2 = second(); } catch (e) { assert.equal(e.code, 'SOURCE_READ_FAILED'); return; }
  assert.equal(page2.snapshot.id, first.snapshot.id, 'page 2 must read the capture page 1 read');
});
test('INV-STORE-14 pin | fixed Dec 3 2026: page 1 offers next_query pinned to its capture; the unpinned second page is refused and names that capture; the pinned continuation and a restart at offset 0 both work', t => {
  const {s, first, second} = unpinnedPaging(t);
  assert.equal(first.snapshot.id, 'X'); assert.deepStrictEqual(first.rows.map(r => r.tag), ['X0', 'X1']);
  assert.deepStrictEqual(first.next_query, {limit: 2, snapshot_id: 'X', offset: 2});
  assert.equal(first.next_offset, 2);
  assert.throws(second, e => e.code === 'SOURCE_READ_FAILED' && e.status === 409 && /snapshot_id "X"/.test(e.message) && /offset 0/.test(e.message));
  const pinned = s.query('census', first.next_query);
  assert.equal(pinned.snapshot.id, 'X'); assert.deepStrictEqual(pinned.rows.map(r => r.tag), ['X2', 'X3']);
  assert.equal(pinned.next_offset, null); assert.equal('next_query' in pinned, false, 'no next page, no next_query');
  const restart = s.query('census', {limit: 2});
  assert.equal(restart.snapshot.id, 'Y'); assert.deepStrictEqual(restart.rows.map(r => r.tag), ['Y0', 'Y1']);
  // Once the new capture has been served for this listing, unpinned later pages answer as before the fix.
  assert.deepStrictEqual(second().rows.map(r => r.tag), ['Y2', 'Y3']);
});

// End to end through the compact MCP tool: pcnx_query returns next_query as a ready pcnx_query call pinned to the capture page 1
// read; following it after a newer capture still reads that capture; dropping the pin is refused with the instruction.
test('INV-STORE-14 mcp | TESTED | fixed Dec 3 2026 | pcnx_query next_query is a pinned pcnx_query call and an unpinned later page after a capture change is refused', async t => {
  const {s, first} = unpinnedPaging(t);
  const api = async (url, body) => { if (url !== '/api/data/census') throw new Error('unexpected ' + url); return JSON.parse(JSON.stringify(s.query('census', body))); };
  const server = buildServer({api, readFile: async () => Buffer.alloc(0), toolset: 'compact'});
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({name: 'store-14', version: '1'}); await client.connect(ct);
  t.after(() => client.close());
  const callTool = async args => { const r = await client.callTool({name: 'pcnx_query', arguments: args}); return {error: r.isError === true, data: JSON.parse(r.content[0].text)}; };
  assert.equal(first.snapshot.id, 'X');
  // Y is now the newest capture. A first page reads Y and offers a pinned continuation.
  const p1 = await callTool({domain: 'census', limit: 2, fields: ['tag']});
  assert.equal(p1.error, false); assert.equal(p1.data.snapshot.id, 'Y'); assert.deepStrictEqual(p1.data.rows, [{tag: 'Y0'}, {tag: 'Y1'}]);
  assert.deepStrictEqual(p1.data.next_query, {tool: 'pcnx_query', arguments: {domain: 'census', limit: 2, snapshot_id: 'Y', offset: 2, fields: ['tag']}});
  const p2 = await callTool(p1.data.next_query.arguments);
  assert.equal(p2.error, false); assert.deepStrictEqual(p2.data.rows, [{tag: 'Y2'}, {tag: 'Y3'}]); assert.equal('next_query' in p2.data, false);
  // Capture Z arrives. The unpinned continuation of the listing just read from Y is refused, naming Y; pinned to Y it works.
  seedBatch(s, 'Z', Array.from({length: 4}, (_, i) => ({patid: String(i), d: {'Patient ID': String(i), tag: `Z${i}`}})), {extra: {sha256: '3'.repeat(64)}});
  const refused = await callTool({domain: 'census', limit: 2, offset: 2});
  assert.equal(refused.error, true); assert.equal(refused.data.code, 'SOURCE_READ_FAILED');
  assert.match(refused.data.message, /snapshot_id "Y"/); assert.match(refused.data.message, /newest capture is now Z/);
  const y2 = await callTool({domain: 'census', snapshot_id: 'Y', limit: 2, offset: 2});
  assert.equal(y2.error, false); assert.deepStrictEqual(y2.data.rows.map(r => r.tag), ['Y2', 'Y3']);
});

// Frozen copy of store.mjs at 2df5613 (before DEFECT-STORE-01): default selection (latest), query() and history() answers.
// The guard's oracle. Validation is not copied: the guard generates only valid calls.
const frozenLatest = (s, report, history = false) => {
  for (const r of s.db.prepare("SELECT d FROM batches WHERE report=? AND json_extract(d,'$.filters.programs')='[\"ALL\"]' ORDER BY rowid DESC").all(report)) { const b = JSON.parse(r.d); if (!history || b.quality) return b; }
};
const frozenQuery = (s, report, v) => {
  const limit = v.limit ?? 100, offset = v.offset ?? 0;
  const b = v.snapshot_id ? s.batch(v.snapshot_id) : frozenLatest(s, report);
  if (!b || b.report !== report) return {code: 'NO_SNAPSHOT'};
  const w = ['batch=?'], args = [b.id];
  for (const [k, c] of [['patid', 'patid'], ['site', 'site'], ['status', 'status'], ['level_of_care', 'loc']]) if (v[k]) { w.push(`${c}=? COLLATE NOCASE`); args.push(v[k].trim()); }
  const where = w.join(' AND ');
  const totals = s.db.prepare(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where}`).get(...args);
  const groups = s.db.prepare(`SELECT site site,status status,COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE ${where} GROUP BY 1,2 ORDER BY 1,2`).all(...args);
  const rows = s.db.prepare(`SELECT d FROM rows WHERE ${where} ORDER BY seq LIMIT ? OFFSET ?`).all(...args, limit, offset).map(r => JSON.parse(r.d));
  return {snapshot: s.fresh(b), filters: v, ...totals, groups: structuredClone(groups), rows, offset, limit, next_offset: offset + rows.length < totals.records ? offset + rows.length : null};
};
const frozenHistory = (s, report, v) => {
  const limit = v.limit ?? 100, offset = v.offset ?? 0;
  const b = v.snapshot_id ? s.batch(v.snapshot_id) : frozenLatest(s, report, true);
  if (!b || b.report !== report || !b.quality) return {code: 'NO_SNAPSHOT'};
  const w = ['batch=?'], args = [b.id];
  if (v.patid) { w.push('patid=?'); args.push(v.patid.trim()); }
  if (v.status) { w.push('status=? COLLATE NOCASE'); args.push(v.status.trim()); }
  const where = w.join(' AND ');
  const counts = s.db.prepare(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients,COUNT(DISTINCT seq) source_rows FROM history_entries WHERE ${where}`).get(...args);
  const rows = s.db.prepare(`SELECT d FROM history_entries WHERE ${where} ORDER BY seq,slot LIMIT ? OFFSET ?`).all(...args, limit, offset).map(r => JSON.parse(r.d));
  return {snapshot: s.fresh(b), filters: v, ...counts, record_unit: 'recorded medication slot; repeated form history retained', rows, limit, offset, next_offset: offset + rows.length < counts.records ? offset + rows.length : null, date_filter_note: 'Inclusive filter on the selected recorded date. Missing/unreadable dates do not match. This is not an active-during-quarter calculation.'};
};
// Guard captures: census rows (patid, site, status) or medication-history entries, ALL sites or one site, each with a hash
// that identifies its content (a repeat of the previous capture's content keeps its hash, as a real re-export of the same bytes).
const guardCapture = (s, id, report, all, cells, sha) => {
  const filters = {report, start_date: '2026-01-01', end_date: '2026-01-31', programs: all ? ['ALL'] : ['SITE A'], format: 'csv'}, at = new Date(Date.now() - 600000).toISOString();
  const b = {id, report, filters, generated_at: at, imported_at: new Date().toISOString(), records: cells.length, sha256: sha, ...(report === 'medication-history' ? {quality: {source_rows: cells.length}} : {})};
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, report, key(filters), at, JSON.stringify(b));
  s.save({id, filters, state: 'complete', result: {snapshot_id: id}});
  cells.forEach(([patid, site, status], i) => {
    if (report === 'census') s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id, i, patid, site, status, '', null, JSON.stringify({'Patient ID': patid, tag: `${id}.${i}`}));
    else s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(id, i, 1, patid, site, status, JSON.stringify({patid, tag: `${id}.${i}`}));
  });
};
const guardCell = fc.tuple(fc.constantFrom('000999', '999', '000998'), fc.constantFrom('SITE A', 'SITE B'), fc.constantFrom('Active', 'Discharged', 'active'));
const guardOp = fc.oneof(
  {weight: 2, arbitrary: fc.record({op: fc.constant('capture'), report: fc.constantFrom('census', 'medication-history'), all: fc.constantFrom(true, true, true, false), repeat: fc.constantFrom(false, false, true), cells: fc.array(guardCell, {maxLength: 7})})},
  {weight: 5, arbitrary: fc.record({op: fc.constant('read'), report: fc.constantFrom('census', 'medication-history'), pin: fc.constantFrom('none', 'none', 'none', 'newest', 'oldest', 'other-report'), offset: fc.oneof(fc.constant('follow'), fc.constant('follow'), fc.nat({max: 8})), limit: fc.integer({min: 1, max: 4}), filter: fc.constantFrom('none', 'none', 'patid', 'status', 'status-padded')})});

// Guard for DEFECT-STORE-01. Generated sequences of captures (census and medication history, ALL sites or one site, empty to 7
// rows, some repeating the previous capture's content) interleaved with query()/history() calls (first pages, pinned to the
// newest, the oldest or another report's capture, unpinned at offset 0, at a random offset or following the previous answer's
// next_offset, with patid/status filters, limits 1-4). Oracle: the frozen 2df5613 code above. Every answer equals the
// oracle byte for byte apart from the added next_query; next_query is present exactly when next_offset is not null and
// pins the capture that was read; a refusal (SOURCE_READ_FAILED) happens exactly when the model below finds positive
// evidence: an unpinned, offset > 0 call whose same listing (report, filters) this Store answered earlier, unpinned, from
// another capture with that next_offset and different content, and never from the current default capture. So first pages,
// pinned calls and unpinned later pages without such evidence (in particular when no capture arrived) answer as today.
test('INV-STORE-14 guard | TESTED | first pages, pinned pages and unpinned later pages without positive evidence answer exactly as the frozen pre-fix query()/history(); next_query pins the capture read; refusals happen only on evidence', t => {
  const tally = {first: 0, pinned: 0, unpinnedLater: 0, refused: 0, noSnapshot: 0, withNext: 0};
  fc.assert(fc.property(fc.array(guardCell, {minLength: 3, maxLength: 7}), fc.array(guardCell, {minLength: 3, maxLength: 7}), fc.array(guardOp, {minLength: 1, maxLength: 24}), (census0, history0, rest) => {
    // Each sequence starts with one ALL-sites capture per report, so most reads have a default capture to page through.
    const ops = [{op: 'capture', report: 'census', all: true, repeat: false, cells: census0}, {op: 'capture', report: 'medication-history', all: true, repeat: false, cells: history0}, ...rest];
    const s = new Store(':memory:'), ids = {census: [], 'medication-history': []}, served = [], lastNext = new Map();
    let n = 0;
    try {
      for (const o of ops) {
        if (o.op === 'capture') {
          const id = `c${n++}`, prev = ids[o.report].at(-1), cells = o.repeat && prev ? prev.cells : o.cells;
          const sha = (o.repeat && prev ? prev.sha : createHash('sha256').update(id).digest('hex'));
          guardCapture(s, id, o.report, o.all, cells, sha); ids[o.report].push({id, cells, sha, all: o.all}); continue;
        }
        const other = o.report === 'census' ? 'medication-history' : 'census';
        const pin = o.pin === 'newest' ? ids[o.report].at(-1)?.id : o.pin === 'oldest' ? ids[o.report][0]?.id : o.pin === 'other-report' ? ids[other][0]?.id : undefined;
        const filter = o.filter === 'patid' ? {patid: '000999'} : o.filter === 'status' ? {status: 'active'} : o.filter === 'status-padded' ? {status: ' Active '} : {};
        const fkey = JSON.stringify([o.report, filter]);
        const offset = o.offset === 'follow' ? lastNext.get(fkey) ?? 0 : o.offset;
        const v = {...(pin ? {snapshot_id: pin} : {}), ...filter, limit: o.limit, ...(offset || o.offset !== 'follow' ? {offset} : {})};
        const oracle = (o.report === 'census' ? frozenQuery : frozenHistory)(s, o.report, v);
        let got; try { got = o.report === 'census' ? s.query(o.report, v) : s.history(o.report, v); } catch (e) { got = {code: e.code, error: e}; }
        if (oracle.code) { assert.equal(got.code, oracle.code); tally.noSnapshot++; continue; }
        const cur = ids[o.report].find(c => c.id === oracle.snapshot.id), off = v.offset ?? 0;
        // Model of the evidence rule (all calls fall inside the window).
        const same = served.filter(e => e.fkey === fkey), matches = same.filter(e => e.next === off && e.id !== cur.id);
        const evidence = !pin && off > 0 && !same.some(e => e.id === cur.id) && matches.length > 0 && !matches.some(e => e.sha === cur.sha && e.records === cur.cells.length);
        if (evidence) {
          assert.equal(got.code, 'SOURCE_READ_FAILED', `expected a refusal: ${JSON.stringify({v, served: same, cur: cur.id})}`);
          assert.ok(matches.some(e => got.error.message.includes(`snapshot_id "${e.id}"`)), got.error.message);
          tally.refused++; continue;
        }
        assert.equal(got.code, undefined, `unexpected refusal ${got.code}: ${JSON.stringify({v, served: same, cur: cur.id})}`);
        const {next_query, ...rest} = got;
        assert.equal(JSON.stringify(rest), JSON.stringify(oracle));
        if (oracle.next_offset === null) assert.equal('next_query' in got, false);
        else { assert.deepStrictEqual(next_query, {...v, snapshot_id: oracle.snapshot.id, limit: o.limit, offset: oracle.next_offset}); tally.withNext++; }
        if (!pin) served.push({fkey, id: oracle.snapshot.id, next: oracle.next_offset, sha: cur.sha, records: cur.cells.length});
        if (oracle.next_offset !== null) lastNext.set(fkey, oracle.next_offset); else lastNext.delete(fkey);
        tally[pin ? 'pinned' : off === 0 ? 'first' : 'unpinnedLater']++;
      }
    } finally { s.close(); }
  }), {numRuns: runs(300)});
  assert.ok(tally.refused > 0 && tally.unpinnedLater > 0 && tally.pinned > 0 && tally.first > 0, JSON.stringify(tally));
  t.diagnostic(JSON.stringify(tally));
});

// Domain (exhaustive): enabled {on, off} x snapshot_id {absent, 'X'} x offset {0, 1, 2} x current capture {X, Y} x served =
// every set of 0 to 2 entries from a pool of 40 (capture X or Y; next_offset 1, 2 or null; served now, exactly one window
// ago, just outside the window or in the future; content of its own capture or a copy of the other capture's content, the
// copy only with a next_offset): 821 lists, 2 x 2 x 3 x 2 x 821 = 19,704 cases.
// The verdict refuses exactly when the check is on, the call is unpinned, offset > 0, no entry inside the window was served
// from the current capture, and at least one entry inside the window ended at this offset on another capture, none of which
// had the current capture's content; a refusal names those captures, newest first. A future time stamp never counts.
test('INV-STORE-14 decision | PROVED-EXHAUSTIVE | continuationVerdict refuses only on positive evidence that the earlier page came from a replaced capture', () => {
  const W = CONTINUATION_WINDOW_MS, now = 10 * W, sha = c => c.repeat(64);
  const caps = {X: {id: 'X', sha256: sha('1'), records: 4}, Y: {id: 'Y', sha256: sha('2'), records: 4}};
  // copied: the entry's capture holds the OTHER capture's content (same hash and count), e.g. an X entry equal to current Y.
  const entries = [];
  for (const id of ['X', 'Y']) for (const next of [1, 2, null]) for (const age of [0, W, W + 1, -1]) for (const copied of [false, true]) {
    if (copied && next === null) continue; // a null next_offset never matches an offset, so content is irrelevant there
    const other = id === 'X' ? 'Y' : 'X';
    entries.push({snapshot_id: id, next_offset: next, at: now - age, sha256: copied ? caps[other].sha256 : caps[id].sha256, records: 4});
  }
  assert.equal(entries.length, 40);
  const lists = [[]];
  for (let i = 0; i < entries.length; i++) { lists.push([entries[i]]); for (let j = i + 1; j < entries.length; j++) lists.push([entries[i], entries[j]]); }
  assert.equal(lists.length, 821);
  let n = 0, refusals = 0;
  for (const enabled of [true, false]) for (const snapshot_id of [undefined, 'X']) for (const offset of [0, 1, 2]) for (const cur of ['X', 'Y']) for (const served of lists) {
    const current = caps[cur];
    const v = continuationVerdict({offset, snapshot_id, current, served, now, window_ms: W, enabled});
    const recent = served.filter(e => now - e.at >= 0 && now - e.at <= W);
    const matches = recent.filter(e => e.next_offset === offset && e.snapshot_id !== cur);
    const want = enabled && snapshot_id === undefined && offset > 0 && !recent.some(e => e.snapshot_id === cur) && matches.length > 0 && !matches.some(e => e.sha256 === current.sha256 && e.records === current.records);
    assert.equal(v.refuse, want, JSON.stringify({enabled, snapshot_id, offset, cur, served}));
    if (want) { assert.deepStrictEqual(v.earlier, [...new Set([...matches].sort((a, b) => b.at - a.at).map(e => e.snapshot_id))]); refusals++; }
    assert.equal(continuationVerdict({offset, snapshot_id, current, served, now, window_ms: W, enabled}).refuse, v.refuse, 'same input, same verdict');
    n++;
  }
  assert.equal(n, 2 * 2 * 3 * 2 * lists.length);
  assert.ok(refusals > 0);
  assert.equal(continuationVerdict({offset: 2, current: caps.Y, served: [{snapshot_id: 'X', next_offset: 2, at: now, sha256: sha('1'), records: 4}], now}).refuse, CONTINUATION_CHECK, 'defaults: the exported switch and window');
});

// ---------------------------------------------------------------- calculation cache

test('INV-STORE-15 | TESTED | the cached query summary always equals a fresh count, across writes by this or another connection and metadata-only job saves', async t => {
  const dir = await tempDir(t);
  let n = 0;
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('q', 'q1', 'ext', 'own', 'save', 'ext-del'), {minLength: 1, maxLength: 14}), async ops => {
    const file = path.join(dir, `c${n++}.sqlite`), s = new Store(file), other = new DatabaseSync(file);
    try {
      seedBatch(s, 'X', [{patid: '1', d: {'Patient ID': '1'}}, {patid: '01', d: {'Patient ID': '01'}}]);
      let seq = 10;
      for (const op of ops) {
        if (op === 'ext') other.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run('X', seq++, seq % 2 ? '1' : '01', '', '', '', null, '{}');
        else if (op === 'ext-del') other.exec("DELETE FROM rows WHERE batch='X' AND seq=(SELECT MAX(seq) FROM rows WHERE batch='X')");
        else if (op === 'own') s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run('X', seq++, '1', '', '', '', null, '{}');
        else if (op === 'save') { const j = s.job('X'); j.message = `m${seq++}`; s.save(j); }
        else {
          const patid = op === 'q1' ? '1' : undefined;
          const q = s.query('census', {snapshot_id: 'X', ...(patid ? {patid} : {})});
          const want = s.db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT patid) u FROM rows WHERE batch='X'${patid ? " AND patid='1'" : ''}`).get();
          assert.equal(q.records, want.n, `after ${ops.join(',')}`); assert.equal(q.unique_clients, want.u);
        }
      }
    } finally { other.close(); s.close(); }
  }), {numRuns: runs(40)});
});

// ---------------------------------------------------------------- report-review hold

// Bound: every sequence of up to 6 actions from {hold with metadata a, hold with metadata b, release, close and reopen the
// store}, each replayed on a fresh store file. Checked: queueReview() is true exactly when a hold is recorded, and
// queueHold() returns the metadata of the first hold since the last release (repeated holds never move it), across restarts.
test('INV-STORE-16 | PROVED-BOUNDED | the report-review hold is durable and keeps the first hold\'s metadata until released', async t => {
  const dir = await tempDir(t);
  let n = 0;
  const r = await exploreReplay({
    make: () => { const file = path.join(dir, `q${n++}.sqlite`); return {file, store: new Store(file), model: null}; },
    dispose: st => st.store.close(),
    actions: () => ['hold-a', 'hold-b', 'release', 'reopen'],
    perform: (st, a) => {
      if (a === 'reopen') { st.store.close(); st.store = new Store(st.file); return; }
      if (a === 'release') { st.store.queueReview(false); st.model = null; return; }
      const meta = {code: a, hold_since: a === 'hold-a' ? '2026-01-01T00:00:00Z' : '2026-02-01T00:00:00Z'};
      st.store.queueReview(true, meta); st.model ??= meta;
    },
    observe: st => ({held: st.store.queueReview(), hold: st.store.queueHold(), model: st.model}),
    invariant: o => o.held === (o.model !== null) && JSON.stringify(o.hold) === JSON.stringify(o.model) || `held ${o.held} hold ${JSON.stringify(o.hold)} expected ${JSON.stringify(o.model)}`,
    maxDepth: 6,
  });
  assert.equal(r.counterexample, null, JSON.stringify(r.counterexample));
  assert.equal(r.complete, true);
  t.diagnostic(`states ${r.states}, transitions ${r.transitions}, closed ${r.closed}`);
});
// Recorded behaviour, not a defect in the deployed shape (one writing Store per service): the in-memory reviewHold flag is
// per instance, so a release written by another Store on the same file is not seen by an instance that set the hold.
test('INV-STORE-16 note | the hold flag is per Store instance: a release by another instance leaves this one reporting a hold', async t => {
  const dir = await tempDir(t), file = path.join(dir, 'two.sqlite');
  const a = new Store(file), b = new Store(file);
  try {
    a.queueReview(true, {code: 'X'}); b.queueReview(false);
    assert.equal(a.queueReview(), true); assert.equal(a.queueHold(), null); assert.equal(b.queueReview(), false);
  } finally { a.close(); b.close(); }
});
