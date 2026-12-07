// Bug properties for saved-source selection: snapshot discovery (snapshot-bulk.mjs), patient source resolution
// (source-context.mjs), readiness (source-readiness.mjs), source sets (source-set.mjs) and job data reads (live-data.mjs).
// Real Store instances over in-memory SQLite with invented rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Store, key} from './store.mjs';
import {snapshotBulk} from './snapshot-bulk.mjs';
import {patientSources, patientSource, patientDefinitions, patientDomains} from './source-context.mjs';
import {patientData} from './patient-data.mjs';
import {sourceReadiness} from './source-readiness.mjs';
import {sourceSet} from './source-set.mjs';
import {jobData, liveRequest, dataOptions} from './live-data.mjs';
import {ReportError, validate, programs as packaged} from './report.mjs';
import {fc} from './prop.mjs';
import {memStore, seedBatch, uid, runs, ymdOf} from './prop-store-support.mjs';

const codeOf = fn => { try { fn(); return 'ok'; } catch (e) { if (!(e instanceof ReportError)) throw e; return e.code; } };
const P1 = packaged[11], P2 = packaged[12];

// ------------------------------------------------------------------ B-DOC-251 bulk snapshot discovery
const actions = ['index', 'printout', 'profile', 'document', 'documents', 'loc', 'discover', 'chart'];
const canon = id => id.replace(/^0+(?=\d)/, '');
const docJob = fc.record({patid: fc.constantFrom('7', '007', '12', '0'), action: fc.constantFrom('chart', 'index', 'profile', 'loc'), state: fc.constantFrom('complete', 'complete', 'complete', 'failed', 'running'), report: fc.constantFrom('patient-documents', 'patient-documents', 'census'), cov: fc.constantFrom(undefined, null, {pages: 1}, {pages: 2})});
test('B-DOC-251 | bulk snapshot discovery equals, for every requested ID and action, the newest completed saved captures of that chart ID taken one at a time; padded and unpadded inputs stay separate entries; a source error is never an empty inventory', t => {
  fc.assert(fc.property(fc.array(docJob, {maxLength: 14}), fc.uniqueArray(fc.constantFrom('7', '007', '0007', '12', '012', '0', '5'), {minLength: 1, maxLength: 4}), fc.uniqueArray(fc.constantFrom('chart', 'index', 'profile', 'loc'), {minLength: 1, maxLength: 3}), fc.integer({min: 1, max: 3}), (jobs, ids, aa, n) => {
    const s = new Store(':memory:');
    try {
      jobs.forEach((j, i) => s.save({id: `job${i}`, filters: {report: j.report, action: j.action, patid: j.patid}, state: j.state, result: {identity: {patid: j.patid}, generated_at: `2026-11-0${1 + i % 9}T00:00:00.000Z`, records: i, ...(j.cov === undefined ? {} : {coverage: j.cov})}}));
      const bulk = snapshotBulk(s, {patids: ids, actions: aa, snapshots_per_action: n});
      assert.equal(bulk.patients.length, ids.length);
      bulk.patients.forEach((p, i) => {
        assert.equal(p.requested_patid, ids[i]); assert.equal(p.patid, canon(ids[i]));
        assert.deepStrictEqual(p.padding_overlap_inputs, ids.filter(x => x !== ids[i] && canon(x) === canon(ids[i])));
        for (const a of aa) {
          // Model: completed patient-documents jobs whose identity is exactly the canonical ID, newest insertion first.
          const match = jobs.map((j, k) => ({j, k})).filter(({j}) => j.state === 'complete' && j.report === 'patient-documents' && j.patid === canon(ids[i]) && j.action === a).reverse();
          const got = p.actions[a];
          assert.equal(got.records, match.length); assert.equal(got.state, match.length ? 'available' : 'empty');
          assert.deepStrictEqual(got.snapshots.map(x => x.snapshot_id), match.slice(0, n).map(({k}) => `job${k}`));
          got.snapshots.forEach((x, m) => assert.deepStrictEqual(x.coverage, match[m].j.cov));
          const single = snapshotBulk(s, {patids: [ids[i]], actions: [a], snapshots_per_action: n}).patients[0].actions[a];
          assert.deepStrictEqual(got, single);
        }
      });
      // A failing statement is SOURCE_READ_FAILED, never an empty inventory.
      const stmt = s.stmt; s.stmt = () => { throw new Error('disk I/O error'); };
      assert.equal(codeOf(() => snapshotBulk(s, {patids: ids, actions: aa, snapshots_per_action: n})), 'SOURCE_READ_FAILED');
      s.stmt = stmt;
    } finally { s.close(); }
  }), {numRuns: runs(150)});
});

// ------------------------------------------------------------------ B-DOC-258 / B-DOC-259 source resolution
const reportsByDomain = Object.fromEntries(patientDomains.map(d => [d, patientDefinitions[d].report]));
const batchArb = fc.record({domain: fc.constantFrom(...patientDomains), programs: fc.constantFrom(['ALL'], ['ALL'], [P1]), quality: fc.boolean(), failedAfter: fc.boolean(), empty: fc.boolean()});
const logSql = s => {
  const log = [], prepare = s.db.prepare.bind(s.db), stmt = s.stmt.bind(s);
  s.db.prepare = sql => { log.push(sql); return prepare(sql); };
  s.stmt = sql => { log.push(sql); return stmt(sql); };
  return {log, restore() { delete s.db.prepare; s.stmt = stmt; }};
};
const touchesPatients = sql => /\b(rows|history_entries)\b/i.test(sql);
test('B-DOC-258 | resolving patient sources reads source metadata only (never patient rows or entries), picks the same source the patient reader uses, and a metadata failure is an explicit source error', t => {
  fc.assert(fc.property(fc.array(batchArb, {maxLength: 10}), fc.uniqueArray(fc.constantFrom(...patientDomains), {minLength: 1, maxLength: 4}), fc.constantFrom('000999', '999'), fc.constantFrom('none', 'batch', 'freshness'), (batches, domains, patid, failure) => {
    const s = new Store(':memory:');
    try {
      batches.forEach((b, i) => {
        const id = `s${i}`, report = reportsByDomain[b.domain], spec = patientDefinitions[b.domain];
        seedBatch(s, id, b.empty ? [] : [{patid, d: {'Patient ID': patid}}], {report, filters: {programs: b.programs}, columns: ['Patient ID'], extra: spec.history && b.quality ? {quality: {source_rows: 1}} : {}});
        if (b.failedAfter) s.save({id: `f${i}`, filters: s.batch(id).filters, state: 'failed', code: 'PCNX_ERROR', created_at: new Date().toISOString()});
      });
      const spy = logSql(s);
      const clean = patientSources(s, {patids: [patid], domains}).sources;
      if (failure === 'batch') s.latest = () => { throw new Error('database disk image is malformed'); };
      if (failure === 'freshness') { const stmt = s.stmt; s.stmt = sql => { if (/FROM jobs WHERE k=\?/.test(sql)) throw new Error('database is locked'); return stmt(sql); }; }
      const out = patientSources(s, {patids: [patid], domains});
      assert.deepStrictEqual(spy.log.filter(touchesPatients), [], 'no patient-row SQL during resolution');
      spy.restore(); delete s.latest;
      for (const d of domains) {
        const q = out.sources[d];
        // A metadata or freshness failure is an explicit error, never "missing" or an empty source.
        if (failure === 'batch' || failure === 'freshness' && clean[d].state === 'available') { assert.equal(q.state, 'error', d); assert.equal(q.error.code, 'SOURCE_READ_FAILED'); assert.ok(!(d in out.snapshot_ids)); continue; }
        assert.deepStrictEqual(q.state, clean[d].state);
        // Agreement: the patient reader resolves the same snapshot, or the same unavailability.
        const read = patientData(s, {patid, domain: d});
        assert.equal(read.snapshot?.id ?? null, q.state === 'available' || q.state === 'unvalidated' ? q.snapshot.id : null, d);
        if (q.state === 'available') assert.equal(out.snapshot_ids[d], q.snapshot.id); else assert.ok(!(d in out.snapshot_ids));
      }
    } finally { s.close(); }
  }), {numRuns: runs(150)});
});

const authFields = patientDefinitions.authorizations.fields;
test('B-DOC-259 | every authorization source column that is present in a capture is mapped to its saved field (Funding Source, Care Manager and Request Submitted By included); absent columns map to null', t => {
  const s = memStore(t);
  assert.ok(['funding_source', 'care_manager', 'request_submitted_by'].every(k => k in authFields));
  fc.assert(fc.property(fc.subarray(Object.values(authFields)), fc.subarray(['Extra', 'Funding Source ', 'care manager']), (present, noise) => {
    const columns = ['Member ID', ...present.filter(c => c !== 'Member ID'), ...noise], id = uid('auth');
    seedBatch(s, id, [], {report: 'authorization-status', columns, filters: {date_basis: 'authorization-start'}});
    const q = patientSource(s, 'authorizations', id);
    assert.equal(q.state, 'available');
    for (const [k, col] of Object.entries(authFields)) assert.equal(q.field_map[k], columns.includes(col) ? col : null, k);
  }));
});

// ------------------------------------------------------------------ B-DOC-260 / B-HIST-064 readiness
const request = {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: [P1, P2]};
const exact = validate({...request, format: 'csv'});
const irrelevant = [
  {start_date: '2025-12-31'}, {end_date: '2026-02-01'}, {programs: ['ALL']}, {programs: [P1]}, {programs: [P1, P2, packaged[0]]}, {format: 'xlsx'}, {report: 'discharge-reason'},
];
const AGES = {fresh: -5 * 60000, old: -3 * 86400000, future: 2 * 3600000, invalid: null};
const stamp = age => AGES[age] === null ? 'not a date' : new Date(Date.now() + AGES[age]).toISOString();
const norm = r => { const c = structuredClone(r); delete c.checked_at; for (const q of c.requests) if (q.source) delete q.source.age_minutes; return c; };
test('B-DOC-260 | readiness picks the newest exact-scope CSV capture with a valid past timestamp, and adding captures or failed attempts of any other scope never changes its answer', t => {
  fc.assert(fc.property(fc.array(fc.constantFrom('fresh', 'old', 'future', 'invalid'), {maxLength: 3}), fc.array(fc.record({v: fc.nat(irrelevant.length - 1), age: fc.constantFrom('fresh', 'future'), failed: fc.boolean()}), {minLength: 1, maxLength: 6}), fc.constantFrom(0, 60, 1440), (exactAges, others, max) => {
    const s = new Store(':memory:');
    try {
      exactAges.forEach((age, i) => seedBatch(s, `e${i}`, [{patid: '000999'}], {filters: {start_date: exact.start_date, end_date: exact.end_date, programs: exact.programs}, generatedAt: stamp(age)}));
      const before = sourceReadiness(s, {requests: [request], max_age_minutes: max});
      // Reference: newest (by generated_at text, then insertion) exact capture; reusable only with a valid, non-future time within max.
      const order = exactAges.map((age, i) => ({age, i, at: stamp(age)})).sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : b.i - a.i);
      const chosen = order[0];
      const r = before.requests[0];
      assert.equal(r.source?.snapshot_id ?? null, chosen ? `e${chosen.i}` : null);
      const reusable = !!chosen && max > 0 && chosen.age === 'fresh';
      assert.equal(r.ready, reusable, JSON.stringify({exactAges, max, state: r.state, reasons: r.reasons}));
      if (chosen && ['future', 'invalid'].includes(chosen.age)) { assert.ok(r.reasons.includes('invalid_source_time')); assert.deepStrictEqual(before.snapshot_ids, {}); }
      others.forEach((o, i) => {
        const f = {...exact, ...irrelevant[o.v]};
        seedBatch(s, `o${i}`, [{patid: '000999'}], {report: f.report, filters: f, generatedAt: stamp(o.age)});
        if (o.failed) s.save({id: `of${i}`, filters: f, state: 'failed', code: 'PCNX_ERROR', created_at: new Date().toISOString()});
      });
      assert.deepStrictEqual(norm(sourceReadiness(s, {requests: [request], max_age_minutes: max})), norm(before));
    } finally { s.close(); }
  }), {numRuns: runs(200), examples: [[['fresh'], [{v: 2, age: 'fresh', failed: false}], 60]]});
});

test('B-HIST-064 | while the queue waits on a report review hold, no readiness request is reported ready or offered for reuse; each says review', t => {
  fc.assert(fc.property(fc.array(fc.constantFrom('fresh', 'old', 'future'), {maxLength: 3}), fc.constantFrom(0, 60, 1440), fc.boolean(), fc.boolean(), (ages, max, pending, signIn) => {
    const s = new Store(':memory:');
    try {
      ages.forEach((age, i) => seedBatch(s, `e${i}`, [{patid: '000999'}], {filters: {start_date: exact.start_date, end_date: exact.end_date, programs: exact.programs}, generatedAt: stamp(age)}));
      if (pending) s.save({id: 'p', filters: exact, state: signIn ? 'waiting_sign_in' : 'queued'});
      s.queueReview(true, {code: 'REPORT_DATE_REVIEW_REQUIRED', hold_since: new Date().toISOString()});
      const out = sourceReadiness(s, {requests: [request, {...request, report: 'discharge-reason'}], max_age_minutes: max});
      assert.equal(out.queue_waiting_report_review, true); assert.equal(out.ready, false); assert.deepStrictEqual(out.snapshot_ids, {});
      for (const r of out.requests) { assert.equal(r.state, 'review_required'); assert.equal(r.recommended_action, 'review'); assert.equal(r.ready, false); assert.ok(r.reasons.includes('queue_requires_report_review')); }
      const set = sourceSet(s, {requests: [request]});
      assert.equal(set.ready, false); assert.equal(set.windows[0].recommended_action, 'review');
    } finally { s.close(); }
  }), {numRuns: runs(100)});
});

// ------------------------------------------------------------------ B-DOC-261 source sets
const DAY = 86400000;
test('B-DOC-261 | a source set splits the period into consecutive bounded windows with no gap or overlap, judges each window on its own exact capture, and is ready only when every window is', t => {
  fc.assert(fc.property(fc.integer({min: 0, max: 300}), fc.integer({min: 1, max: 400}), fc.func(fc.boolean()), fc.constantFrom('progress-note-status', 'provider-services-closed', 'census'), (startDay, len, has, report) => {
    const s = new Store(':memory:');
    try {
      const start = new Date(Date.UTC(2024, 0, 1) + startDay * DAY).toISOString().slice(0, 10), end = new Date(Date.parse(start) + (len - 1) * DAY).toISOString().slice(0, 10);
      const req = {report, start_date: start, end_date: end, programs: ['ALL']};
      const plan = sourceSet(s, {requests: [req]}).windows.map(w => w.filters);
      // Partition: first starts at start, last ends at end, each next starts the day after the previous ends, each <= 31 days.
      assert.equal(plan[0].start_date, start); assert.equal(plan.at(-1).end_date, end);
      plan.forEach((w, i) => {
        assert.ok(w.start_date <= w.end_date); assert.ok((Date.parse(w.end_date) - Date.parse(w.start_date)) / DAY <= (report === 'census' ? 3660 : 30));
        if (i) assert.equal(Date.parse(w.start_date) - Date.parse(plan[i - 1].end_date), DAY);
      });
      const seeded = plan.map((w, i) => has(i)).map(Boolean);
      plan.forEach((w, i) => { if (seeded[i]) seedBatch(s, `w${i}`, [{patid: '000999'}], {report, filters: w}); });
      const set = sourceSet(s, {requests: [req]});
      assert.equal(set.window_count, plan.length);
      set.windows.forEach((w, i) => { assert.equal(w.ready, seeded[i]); assert.equal(w.state, seeded[i] ? 'ready' : 'missing'); assert.equal(w.source?.snapshot_id ?? null, seeded[i] ? `w${i}` : null); });
      assert.equal(set.ready, seeded.every(Boolean));
    } finally { s.close(); }
  }), {numRuns: runs(150)});
});

// ------------------------------------------------------------------ B-DOC-148 live / job data
const badPaging = fc.constantFrom({wait_ms: -1}, {wait_ms: 50001}, {wait_ms: 1.5}, {wait_ms: '10'}, {limit: 0}, {limit: 501}, {limit: null}, {offset: -1}, {offset: 2 ** 53}, {offset: '0'});
const goodPaging = fc.record({wait_ms: fc.integer({min: 0, max: 50000}), limit: fc.integer({min: 1, max: 500}), offset: fc.nat()}, {requiredKeys: []});
const filtersArb = fc.constantFrom({report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL']}, {report: 'nope'}, {report: 'census', start_date: '2026-02-30', end_date: '2026-03-01', programs: ['ALL']}, {}, {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: 'xlsx'});
test('B-DOC-148 | job data returns rows only from the job\'s own validated capture (never an earlier one, never for a pending, failed or sign-in job), and malformed paging is refused before any export is considered', t => {
  fc.assert(fc.property(filtersArb, fc.oneof(badPaging, goodPaging), (filters, paging) => {
    const bad = codeOf(() => dataOptions(paging)) !== 'ok';
    const got = codeOf(() => liveRequest({...filters, ...paging}));
    if (bad) assert.equal(got, 'INVALID_REQUEST', 'paging is checked first');
    else assert.equal(got, filters.format === 'xlsx' ? 'INVALID_REQUEST' : codeOf(() => validate({...filters, format: 'csv'})));
  }), {examples: [[{report: 'nope'}, {limit: 0}]]});
  const s = memStore(t);
  fc.assert(fc.property(fc.array(fc.record({patid: fc.constantFrom('7', '007')}), {maxLength: 7}), fc.constantFrom('queued', 'running', 'waiting_sign_in', 'failed', 'complete', 'complete-mismatch', 'complete-nobatch', 'complete-xlsx'), fc.integer({min: 1, max: 4}), fc.nat(8), (rows, kind, limit, offset) => {
    const filters = {report: 'census', start_date: '2026-01-01', end_date: '2026-01-31', programs: ['ALL'], format: kind === 'complete-xlsx' ? 'xlsx' : 'csv'};
    const earlier = uid('old'); seedBatch(s, earlier, [{patid: '000999'}], {filters}); // an earlier capture of the same request
    const id = uid('job');
    if (kind.startsWith('complete') && kind !== 'complete-nobatch') seedBatch(s, id, rows, {filters});
    const state = kind.startsWith('complete') ? 'complete' : kind;
    s.save({id, filters, state, result: {snapshot_id: kind === 'complete-mismatch' ? earlier : kind.startsWith('complete') ? id : undefined}});
    let r; try { r = jobData(s, id, {limit, offset}); } catch (e) { r = e; }
    if (kind === 'complete-xlsx') { assert.equal(r.code, 'UNSUPPORTED_RESULT'); return; }
    if (kind === 'complete-mismatch' || kind === 'complete-nobatch') { assert.ok(r instanceof ReportError, kind); assert.equal(r.code, 'SOURCE_READ_FAILED'); return; }
    if (state !== 'complete') { assert.equal(r.rows, null); assert.equal(r.records, null); assert.equal(r.snapshot, null); assert.equal(r.id, id); return; }
    assert.equal(r.snapshot.id, id);
    assert.deepStrictEqual(r.rows, JSON.parse(JSON.stringify(rows.slice(offset, offset + limit)))); // JSON form (fast-check may build null-prototype records)
    assert.deepStrictEqual(r.source_row_numbers, rows.slice(offset, offset + limit).map((_, i) => offset + i + 1));
    assert.equal(r.next_offset, offset + r.rows.length < rows.length ? offset + r.rows.length : null);
  }), {numRuns: runs(200)});
});
