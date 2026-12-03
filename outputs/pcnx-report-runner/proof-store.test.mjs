// Store invariants: request keys, save/load round trips, append-only captures, the archive outbox row, start-up
// migrations, paging and the calculation cache. Real Store instances over temporary SQLite files or :memory:.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {Store, key} from './store.mjs';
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

// The raw key() accepts non-JSON values and a non-array programs value, which collide with different requests.
// Every caller passes validate()/validateDocuments() output (strings and arrays of strings, programs always an array),
// so these are unreachable today; the record exists so a new caller does not rely on key() for raw input.
test('INV-STORE-04 | COUNTEREXAMPLE | key() on raw input: a programs string, undefined, NaN or -0 never collides with a different request', {todo: 'DEFECT-STORE-02 (latent; unreachable through validate)'}, () => {
  assert.notEqual(key({report: 'census', programs: 'AB'}), key({report: 'census', programs: ['A', 'B']}));
  assert.notEqual(key({programs: ['ALL'], date_basis: undefined}), key({programs: ['ALL']}));
  assert.notEqual(key({programs: ['ALL'], n: NaN}), key({programs: ['ALL'], n: null}));
});
test('INV-STORE-04 pin | key() on raw input today: programs "AB" spreads to [A,B]; undefined drops; NaN prints null', () => {
  assert.equal(key({report: 'census', programs: 'BA'}), key({report: 'census', programs: ['A', 'B']}));
  assert.equal(key({programs: ['ALL'], date_basis: undefined}), key({programs: ['ALL']}));
  assert.equal(key({programs: ['ALL'], n: NaN}), key({programs: ['ALL'], n: null}));
  assert.throws(() => key({programs: null}), TypeError);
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
  raw.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run('legacy-bad', '{"report":"census","programs":null}', 'complete', '{}');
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

// The continuation of an unpinned query (no snapshot_id) re-selects "the latest ALL-sites capture" on every page
// (store.mjs:240). A capture that completes between two pages is read from offset k onward with no error and no
// continuation pin, so a paged listing silently mixes two captures (rows missed or repeated).
const unpinnedPaging = t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  const rows = tag => Array.from({length: 4}, (_, i) => ({patid: String(i), d: {'Patient ID': String(i), tag: `${tag}${i}`}}));
  seedBatch(s, 'X', rows('X'));
  const first = s.query('census', {limit: 2});
  seedBatch(s, 'Y', rows('Y'));
  return {first, second: () => s.query('census', {limit: 2, offset: first.next_offset})};
};
test('INV-STORE-14 | COUNTEREXAMPLE | a query continuation never mixes captures: a source that changes between pages is detected', {todo: 'DEFECT-STORE-01'}, t => {
  const {first, second} = unpinnedPaging(t);
  let page2; try { page2 = second(); } catch (e) { assert.equal(e.code, 'SOURCE_READ_FAILED'); return; }
  assert.equal(page2.snapshot.id, first.snapshot.id, 'page 2 must read the capture page 1 read');
});
test('INV-STORE-14 pin | today the second unpinned page reads the newer capture without error', t => {
  const {first, second} = unpinnedPaging(t);
  const page2 = second();
  assert.equal(first.snapshot.id, 'X'); assert.deepStrictEqual(first.rows.map(r => r.tag), ['X0', 'X1']);
  assert.equal(page2.snapshot.id, 'Y'); assert.deepStrictEqual(page2.rows.map(r => r.tag), ['Y2', 'Y3']);
  assert.equal('next_query' in first, false, 'no pinned continuation is offered');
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
