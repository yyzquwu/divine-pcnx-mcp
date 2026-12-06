// Bug properties for the Store itself (store.mjs): hold metadata on upgraded databases, indexed lookups against a plain
// full-scan reference, and the calculation cache against a reference LRU model. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {copyFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {Store, key} from './store.mjs';
import {programs as packaged} from './report.mjs';
import {fc} from './prop.mjs';
import {seedBatch, runs} from './prop-store-support.mjs';

const P1 = packaged[11], P2 = packaged[12];
async function scratch(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-prop-store-'));
  const open = [];
  t.after(async () => { for (const s of open) try { s.close(); } catch {} await rm(dir, {recursive: true, force: true, maxRetries: 5}); });
  return {dir, track: s => (open.push(s), s)};
}

// ------------------------------------------------------------------ B-DOC-262 hold metadata on old databases
// Templates: a fresh database, one created before the hold metadata column existed (no queue_review_hold.d), and the same
// with a hold already recorded. Each case copies a template, so a store is not rebuilt per case.
test('B-DOC-262 | the report-review hold keeps its first metadata until release, is null after release, and survives reopening, also on a database created before hold metadata existed', async t => {
  const {dir, track} = await scratch(t);
  const tpl = name => path.join(dir, `${name}.sqlite`);
  new Store(tpl('fresh')).close();
  for (const [name, hold] of [['old', false], ['old-hold', true]]) {
    new Store(tpl(name)).close();
    const db = new DatabaseSync(tpl(name));
    db.exec('PRAGMA journal_mode=DELETE; ALTER TABLE queue_review_hold DROP COLUMN d;'); if (hold) db.exec('INSERT INTO queue_review_hold (id) VALUES (1)'); db.close();
  }
  new DatabaseSync(tpl('fresh')).exec('PRAGMA journal_mode=DELETE');
  let n = 0;
  const op = fc.oneof(fc.record({op: fc.constant('start'), meta: fc.option(fc.record({code: fc.constantFrom('REPORT_DATE_REVIEW_REQUIRED', 'SIGN_IN_REQUIRED'), job_id: fc.constantFrom('j1', 'j2'), hold_since: fc.constantFrom('2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')}), {nil: undefined})}),
    fc.constant({op: 'release'}), fc.constant({op: 'reopen'}));
  await fc.assert(fc.asyncProperty(fc.constantFrom('fresh', 'old', 'old-hold'), fc.array(op, {maxLength: 8}), async (origin, ops) => {
    const file = path.join(dir, `c${n++}.sqlite`); copyFileSync(tpl(origin), file);
    let s = track(new Store(file)), model = origin === 'old-hold' ? {} : null;
    const check = () => { assert.deepStrictEqual(s.queueHold(), model); assert.equal(s.queueReview(), model !== null); };
    check();
    for (const o of ops) {
      if (o.op === 'start') { s.queueReview(true, o.meta); if (model === null) model = o.meta ? JSON.parse(JSON.stringify(o.meta)) : {}; }
      if (o.op === 'release') { s.queueReview(false); model = null; }
      if (o.op === 'reopen') { s.close(); s = track(new Store(file)); }
      check();
    }
    s.close();
  }), {numRuns: runs(60)});
});

// ------------------------------------------------------------------ B-DOC-266 indexed lookups vs a full scan
const filtersArb = fc.record({report: fc.constantFrom('census', 'authorization-status', 'medication-history'), start_date: fc.constantFrom('2026-01-01', '2026-02-01'), programs: fc.constantFrom(['ALL'], [P1], [P1, P2], [P2, P1]), format: fc.constantFrom('csv', 'csv', 'xlsx'), basis: fc.constantFrom('authorization-start', 'authorization-end')})
  .map(({report, start_date, programs, format, basis}) => ({report, start_date, end_date: '2026-02-28', programs, format, ...(report === 'authorization-status' ? {date_basis: basis} : {})}));
const MIN = 60000, AGE = [-5, -30, -30, -120, -2000, 120, null];
const sortedPrograms = f => JSON.stringify([...f.programs].sort());
test('B-DOC-266 | indexed pending, latest ALL-sites, freshness, cached-reuse and snapshot listing give exactly the answers of a plain full scan over the same saved jobs and captures', t => {
  fc.assert(fc.property(fc.array(fc.oneof(
    fc.record({kind: fc.constant('job'), f: filtersArb, state: fc.constantFrom('queued', 'running', 'waiting_sign_in', 'failed', 'complete')}),
    fc.record({kind: fc.constant('batch'), f: filtersArb, age: fc.constantFrom(...AGES_IDX()), quality: fc.boolean()})), {maxLength: 16}), filtersArb, fc.option(fc.nat(), {freq: 3}), fc.constantFrom(1, 60, 1440, 100000), (items, randomProbe, pickIdx, mins) => {
    // The probe is usually the request of a saved item, so reuse, pending and failed-refresh rules are reached often.
    const probe = pickIdx !== null && items.length ? items[pickIdx % items.length].f : randomProbe;
    const s = new Store(':memory:'), now = Date.now();
    try {
      items.forEach((it, i) => {
        if (it.kind === 'job') s.save({id: `j${i}`, filters: it.f, state: it.state, code: it.state === 'failed' ? 'PCNX_ERROR' : undefined});
        else seedBatch(s, `b${i}`, [{patid: '000999'}], {report: it.f.report, filters: it.f, generatedAt: AGE[it.age] === null ? 'not a date' : new Date(now + AGE[it.age] * MIN).toISOString(), extra: it.quality ? {quality: {source_rows: 1}} : {}});
      });
      const jobs = s.db.prepare('SELECT d FROM jobs ORDER BY rowid').all().map(r => JSON.parse(r.d));
      const batches = s.db.prepare('SELECT d FROM batches ORDER BY rowid').all().map(r => JSON.parse(r.d));
      // pending: first queued/running/waiting job of exactly this request.
      const refPending = f => jobs.find(j => key(j.filters) === key(f) && ['queued', 'running', 'waiting_sign_in'].includes(j.state));
      assert.deepStrictEqual(s.pending(probe), refPending(probe));
      // latest: newest ALL-sites capture of the report (with quality when history).
      for (const report of ['census', 'authorization-status', 'medication-history']) for (const h of [false, true])
        assert.deepStrictEqual(s.latest(report, h), [...batches].reverse().find(b => b.report === report && sortedPrograms(b.filters) === '["ALL"]' && (!h || b.quality)), `${report} ${h}`);
      // fresh: the newest attempt with the same report, programs as a set and date basis.
      const refFresh = b => {
        const a = [...jobs].reverse().find(j => j.filters.report === b.filters.report && sortedPrograms(j.filters) === sortedPrograms(b.filters) && (j.filters.date_basis || '') === (b.filters.date_basis || ''));
        const failed = a && ['failed', 'waiting_sign_in'].includes(a.state) && a.id !== b.id;
        return {stale: now - Date.parse(b.generated_at) > 86400000 || !!failed, last_refresh: a ? {id: a.id, state: a.state, code: a.code, message: a.message} : null};
      };
      const strip = ({age_minutes, ...x}) => x;
      for (const b of batches) { const got = strip(s.fresh(b)), want = refFresh(b); assert.deepStrictEqual({stale: got.stale, last_refresh: got.last_refresh}, want, b.id); }
      assert.deepStrictEqual(s.snapshots().map(x => x.id), [...batches].reverse().slice(0, 100).map(b => b.id));
      // cached: newest capture of exactly this request within mins, unless invalid/future time, history without quality,
      // or the newest attempt of the request is a later failed or sign-in attempt.
      const cutoff = new Date(Date.now() - mins * MIN).toISOString();
      const cand = [...batches].reverse().find(b => key(b.filters) === key(probe) && b.generated_at >= cutoff);
      const last = [...jobs].reverse().find(j => key(j.filters) === key(probe));
      const refCached = !cand || !Number.isFinite(Date.parse(cand.generated_at)) || Date.parse(cand.generated_at) > Date.now() + 60000 || cand.report === 'medication-history' && !cand.quality || last && last.id !== cand.id && ['failed', 'waiting_sign_in'].includes(last.state) ? null : jobs.find(j => j.id === cand.id);
      assert.deepStrictEqual(s.cached(probe, mins), refCached ?? null);
    } finally { s.close(); }
  }), {numRuns: runs(250), examples: [[[{kind: 'batch', f: {report: 'census', start_date: '2026-01-01', end_date: '2026-02-28', programs: ['ALL'], format: 'csv'}, age: 0, quality: false}, {kind: 'job', f: {report: 'census', start_date: '2026-01-01', end_date: '2026-02-28', programs: ['ALL'], format: 'csv'}, state: 'failed'}], {report: 'census', start_date: '2026-01-01', end_date: '2026-02-28', programs: ['ALL'], format: 'csv'}, 0, 60]]});
});
function AGES_IDX() { return AGE.map((_, i) => i); }

// ------------------------------------------------------------------ B-DOC-267 calculation cache vs an LRU model
// Small bounds (3 entries, 400 bytes, 1 s) so every boundary is reached. Writes: through this connection (raw SQL), through
// another connection, a known metadata-only job save, and a write made during a calculation. Every answer must equal the
// value computed on the data visible at that read, and calculate() must run exactly when the model says it misses.
test('B-DOC-267 | the calculation cache never serves a value from before a write or after its expiry, never retains a failed or mixed calculation, and stays within its entry and byte bounds', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-prop-store-')), file = path.join(dir, 'reports.sqlite');
  const s = new Store(file), other = new DatabaseSync(file);
  t.after(async () => { s.close(); other.close(); await rm(dir, {recursive: true, force: true, maxRetries: 5}); });
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  s.cacheMaxEntries = 3; s.cacheMaxBytes = 400; s.cacheTtlMs = 1000;
  let version = 0, seq = 0;
  const value = (id, size) => ({id, version, pad: 'x'.repeat(size)});
  const opArb = fc.oneof({weight: 6, arbitrary: fc.record({op: fc.constant('calc'), id: fc.constantFrom('a', 'b', 'c', 'd', 'e'), size: fc.constantFrom(10, 60, 150, 390)})},
    {weight: 2, arbitrary: fc.record({op: fc.constant('tick'), ms: fc.constantFrom(1, 300, 999, 1000, 1001)})},
    fc.constant({op: 'raw'}), fc.constant({op: 'external'}), fc.constant({op: 'save'}), fc.record({op: fc.constant('fail'), id: fc.constantFrom('a', 'b')}), fc.record({op: fc.constant('mixed'), id: fc.constantFrom('a', 'b')}));
  fc.assert(fc.property(fc.array(opArb, {maxLength: 25}), ops => {
    s.calculations.clear(); s.calculationBytes = 0; s.cacheStamp = s.dataStamp();
    let model = new Map(), dirty = false; // id -> {value, bytes, expires}
    const bytesOf = (id, v) => Buffer.byteLength(id) + Buffer.byteLength(JSON.stringify(v));
    for (const o of ops) {
      const at = Date.now();
      if (o.op === 'tick') { t.mock.timers.tick(o.ms); continue; }
      if (o.op === 'raw') { s.db.prepare('INSERT INTO store_migrations VALUES (?,?)').run(`prop-${++seq}`, 'x'); version++; dirty = true; continue; }
      if (o.op === 'external') { other.prepare('INSERT INTO store_migrations VALUES (?,?)').run(`prop-${++seq}`, 'x'); version++; dirty = true; continue; }
      if (o.op === 'save') { s.save({id: 'meta', filters: {report: 'census'}, state: 'failed'}); if (!s.calculations.size || dirty) dirty = true; assert.equal(model.size, s.calculations.size); continue; }
      // A calculation: the model first drops everything after a write, then expired entries.
      if (dirty) { model.clear(); dirty = false; }
      for (const [k, c] of model) if (c.expires <= at) model.delete(k);
      if (o.op === 'fail') {
        const hit = model.get(o.id);
        if (hit) { assert.deepStrictEqual(s.calculation(o.id, () => { throw new Error('boom'); }), hit.value); model.delete(o.id); model.set(o.id, hit); }
        else { assert.throws(() => s.calculation(o.id, () => { throw new Error('boom'); }), /boom/); assert.ok(!s.calculations.has(o.id)); }
      } else if (o.op === 'mixed') {
        const hit = model.get(o.id);
        let r; try { r = s.calculation(o.id, () => { other.prepare('INSERT INTO store_migrations VALUES (?,?)').run(`prop-${++seq}`, 'x'); version++; return value(o.id, 10); }); } catch (e) { r = e; }
        if (hit) { assert.deepStrictEqual(r, hit.value); model.delete(o.id); model.set(o.id, hit); }
        else { assert.equal(r.code, 'SOURCE_READ_FAILED', 'a calculation that saw a write is not returned'); model.clear(); assert.equal(s.calculations.size, 0); }
      } else {
        let called = false;
        const got = s.calculation(o.id, () => { called = true; return value(o.id, o.size); });
        const hit = model.get(o.id);
        assert.equal(called, !hit, `calculate ran for ${o.id}: ${called}, model hit ${!!hit}`);
        if (hit) { assert.deepStrictEqual(got, hit.value); model.delete(o.id); model.set(o.id, hit); }
        else {
          assert.deepStrictEqual(got, value(o.id, o.size));
          const bytes = bytesOf(o.id, got);
          if (bytes <= 400) { for (let used = [...model.values()].reduce((n, c) => n + c.bytes, 0); model.size >= 3 || used + bytes > 400; used = [...model.values()].reduce((n, c) => n + c.bytes, 0)) model.delete(model.keys().next().value); model.set(o.id, {value: got, bytes, expires: at + 1000}); }
        }
        assert.equal(got.version, version, 'never a value computed before the latest write');
      }
      assert.deepStrictEqual([...s.calculations.keys()], [...model.keys()]);
      assert.ok(s.calculations.size <= 3); assert.ok(s.calculationBytes <= 400);
      assert.equal(s.calculationBytes, [...s.calculations.values()].reduce((n, c) => n + c.bytes, 0));
    }
  }), {numRuns: runs(300), examples: [[['a', 'b', 'c', 'd', 'a'].map(id => ({op: 'calc', id, size: 10}))]]});
});

test('B-DOC-267 | mutating a returned query summary never changes a later answer', t => {
  const s = new Store(':memory:'); t.after(() => s.close());
  seedBatch(s, 'q1', [{patid: '7'}, {patid: '007'}, {patid: '7'}], {filters: {}});
  fc.assert(fc.property(fc.constantFrom(undefined, '7', '007'), patid => {
    const v = patid ? {patid} : {}, first = s.query('census', v), want = structuredClone(first);
    first.groups.forEach(g => { g.records = -1; g.site = 'changed'; }); first.groups.push({site: 'x'}); first.records = -5;
    const again = s.query('census', v);
    assert.deepStrictEqual({records: again.records, groups: again.groups}, {records: want.records, groups: want.groups});
  }), {numRuns: 20});
});

// ------------------------------------------------------------------ B-DOC-265 migrations are all-or-nothing
// A legacy database (markers removed) with 0-5 jobs whose keys are not canonical, and optionally one job whose legacy key makes
// key() throw at any position in the scan (programs holding an element with no usable toString, so sorting it throws). Expected: with the bad key, opening fails and every table is byte-identical to before
// (no key rewritten, no marker); without it, every key is canonical, both markers exist, and a second open changes nothing.
test('B-DOC-265 | a start-up migration either rewrites every legacy key and records its markers, or, when it fails at any point of the scan, changes nothing at all', async t => {
  const {dir} = await scratch(t);
  const tpl = path.join(dir, 'tpl.sqlite'); { const s = new Store(tpl); s.close(); const d = new DatabaseSync(tpl); d.exec('PRAGMA journal_mode=DELETE'); d.close(); }
  let n = 0;
  const dumpAll = db => JSON.stringify(['jobs', 'batches', 'store_migrations', 'archive_outbox'].map(tb => db.prepare(`SELECT * FROM ${tb} ORDER BY rowid`).all()));
  await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 5}), fc.option(fc.nat(5), {nil: null}), async (count, badAt) => {
    const file = path.join(dir, `m${n++}.sqlite`); copyFileSync(tpl, file);
    const raw = new DatabaseSync(file);
    const legacy = i => JSON.stringify({start_date: '2026-01-01', report: 'census', programs: [P2, P1], end_date: `2026-02-0${i + 1}`});
    for (let i = 0; i <= count; i++) {
      if (badAt !== null && i === Math.min(badAt, count)) raw.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(`bad${i}`, '{"report":"census","programs":[{"toString":""},{}]}', 'complete', '{}'); // unsortable programs: key() throws (was programs:null until DEFECT-STORE-02, Dec 3 2026)
      if (i < count) raw.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(`j${i}`, legacy(i), 'complete', JSON.stringify({id: `j${i}`}));
    }
    raw.exec('DELETE FROM store_migrations');
    const before = dumpAll(raw); raw.close();
    if (badAt !== null) {
      assert.throws(() => new Store(file));
      const after = new DatabaseSync(file); try { assert.equal(dumpAll(after), before, 'nothing changed'); } finally { after.close(); }
      return;
    }
    new Store(file).close();
    const db = new DatabaseSync(file);
    try {
      for (const r of db.prepare('SELECT k FROM jobs').all()) assert.equal(r.k, key(JSON.parse(r.k)));
      assert.deepStrictEqual(db.prepare('SELECT id FROM store_migrations ORDER BY id').all().map(r => r.id), ['canonical-request-keys-v1', 'initial-archive-outbox-v1']);
      const once = dumpAll(db); db.close(); new Store(file).close();
      const again = new DatabaseSync(file); try { assert.equal(dumpAll(again), once, 'second open changes nothing'); } finally { again.close(); }
    } finally { try { db.close(); } catch {} }
  }), {numRuns: runs(40), examples: [[3, 2], [5, 5]]});
});
