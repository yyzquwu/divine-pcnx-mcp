// Bug properties for the data side of the queue area: caller labels on jobs and joins (caller.mjs, usage.mjs), the
// saved-capture reuse rule (freshness.mjs over Store.cached), Pacific days across modules, freshness configuration
// errors, multi-job reads (jobs-read.mjs) and usage grouping (usage.mjs). Each property compares the REAL exported
// functions with an independent reference written from the documented rule. Synthetic data only.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fc} from './prop.mjs';
import {Store, key} from './store.mjs';
import {Queue} from './queue.mjs';
import {reports} from './catalog.mjs';
import {configureFreshness, freshnessConfig, policyFor, pacificDay, pacificDayBounds, savedSnapshot, DEFAULT_POLICY, DEFAULT_OTHER} from './freshness.mjs';
import {pacificDay as reconnectPacificDay} from './auto-reconnect.mjs';
import {pacificDay as changesPacificDay} from './saved-changes.mjs';
import {usageReport, withCallers} from './usage.mjs';
import {jobsRead} from './jobs-read.mjs';
import {callerSlug, withCaller, UNKNOWN} from './caller.mjs';
import {censusFilters, iso, tempDir, removeDir} from './prop-queue-support.mjs';

const dir = tempDir('pcnx-prop-queue-data-');
after(() => { configureFreshness({}); removeDir(dir); });
const RUNS = n => Math.max(n, Number(process.env.PCNX_PROP_RUNS ?? n));
const MIN = 60000, DAY = 86400000;
const CATALOG = reports.map(r => r.id);
const HISTORY = new Set(reports.filter(r => r.history).map(r => r.id));

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-082: the caller label is stored on the job by its first submitter; every later identical submission is a
// join recorded under its own label; the label never changes which job is returned.
const label = fc.oneof(fc.constantFrom(undefined, '', 'alpha', 'Alpha', 'beta-bot', 'x\r\nSet-Cookie: a=b', '  ', 'a'.repeat(300), 'ünïcode', '..', '_-_'), fc.string({maxLength: 20}), fc.string({unit: 'grapheme', maxLength: 10}));
test('B-DOC-082 | for every sequence of submissions of a few requests under random caller labels (header-injection, unicode, very long, empty, absent) inside or outside an HTTP caller scope, each job is the one an unlabelled run would give, its requested_by is the first submitter\'s slug (else the scope\'s, else "unknown"), its joined_by lists every later submitter\'s slug with counts in order of first join, and no stored label contains anything outside [a-z0-9._-]', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(fc.array(fc.oneof(
    {weight: 4, arbitrary: fc.record({t: fc.constant('submit'), tag: fc.integer({min: 0, max: 2}), by: label, scope: fc.option(label)})},
    {weight: 1, arbitrary: fc.record({t: fc.constant('complete'), tag: fc.integer({min: 0, max: 2})})}), {minLength: 1, maxLength: 20}), events => {
    store.db.exec('DELETE FROM jobs;'); try { store.db.exec('DELETE FROM usage_events;'); } catch {}
    const q = new Queue(store, {status: async () => ({state: 'ready'})}, dir, async () => {}); q.paused = true; q.pauseReason = 'sign_in'; q.pump = async () => {};
    const model = new Map(); // tag -> {id, by, joins: Map}
    for (const e of events) {
      if (e.t === 'complete') { const m = model.get(e.tag); if (m) { store.save({...store.job(m.id), state: 'complete'}); model.delete(e.tag); } continue; }
      const run = () => q.submit(censusFilters(String(e.tag)), 0, {requested_by: e.by});
      const r = e.scope === null ? run() : withCaller(e.scope, run);
      const who = callerSlug(e.by) ?? (e.scope === null ? UNKNOWN : callerSlug(e.scope) ?? UNKNOWN);
      const m = model.get(e.tag);
      if (!m) { assert.notEqual(r.reused, true); model.set(e.tag, {id: r.id, by: who, joins: new Map()}); }
      else { assert.equal(r.id, m.id); assert.equal(r.reused, true); m.joins.set(who, (m.joins.get(who) ?? 0) + 1); }
    }
    for (const m of model.values()) {
      const j = withCallers(store, store.job(m.id));
      assert.equal(j.requested_by, m.by);
      assert.deepEqual(j.joined_by ?? [], [...m.joins].map(([requested_by, joins]) => ({requested_by, joins})));
      for (const l of [j.requested_by, ...(j.joined_by ?? []).map(x => x.requested_by)]) assert.match(l, /^[a-z0-9._-]+$/);
    }
    q.closing = true;
  }), {numRuns: RUNS(300)});
  store.close();
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-128: the reuse rule, as an "if and only if", for one saved capture of a key and one request.
const insertBatch = (store, id, f, gen, extra = {}) => store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id, f.report, key(f), gen, JSON.stringify({id, report: f.report, filters: f, generated_at: gen, ...extra}));
const scopeArb = fc.record({report: fc.constantFrom('census', 'progress-note-status', 'county-aid-code', 'diagnosis-history'), programs: fc.constantFrom(['ALL'], ['ALPHA UNIT', 'BETA UNIT'], ['BETA UNIT', 'ALPHA UNIT'], ['ALPHA UNIT']),
  format: fc.constantFrom('csv', 'xlsx'), date_basis: fc.constantFrom(undefined, 'authorization-end'), start_date: fc.constantFrom('2026-11-01', '2026-11-02')});
const shape = s => { const f = {report: s.report, start_date: s.start_date, end_date: '2026-11-20', programs: s.programs, format: s.format}; if (s.date_basis) f.date_basis = s.date_basis; return f; };
const boundaryAges = [60, 180, 360, 720].flatMap(b => [b - 0.02, b + 0.02]);
test('B-DOC-128 | for every saved capture (age, Pacific day, exact or near-miss scope, validated history quality, a later failed or sign-in-waiting attempt) and request (max_age_minutes, report policy configuration), the capture is reused if and only if max_age > 0, the scope is exactly the same (program order aside), it is validated and not superseded by a later failed attempt, it is not from the future, and its age is within max_age or, for a CSV catalog export, within a larger report policy (and on the same Pacific day when the policy says so); the reuse names the rule that allowed it', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(scopeArb, fc.boolean(), scopeArb, fc.oneof(fc.double({min: -3, max: 1500, noNaN: true}), fc.constantFrom(...boundaryAges, -0.5, -2)), fc.boolean(), fc.constantFrom(null, 'failed', 'waiting_sign_in', 'complete'),
    fc.constantFrom(-1, 0, 1, 30, 60, 179, 360, 1440), fc.constantFrom({}, {freshness_policy: {enabled: false}}, {freshness_policy: {reports: {census: 0}}}, {freshness_policy: {reports: {census: {minutes: 1440, same_day: false}, 'county-aid-code': {same_day: false}}, default: 30}}),
    (capS, sameScope, reqS, ageMin, quality, later, maxAge, cfg) => {
      store.db.exec('DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs;');
      configureFreshness(cfg);
      const now = Date.now(), gen = now - Math.round(ageMin * MIN);
      const capF = shape(capS), reqF = sameScope ? {...capF, programs: [...capF.programs].reverse()} : shape(reqS);
      const id = randomUUID();
      store.save({id, filters: capF, state: 'complete', created_at: iso(gen), attempts: 1});
      insertBatch(store, id, capF, iso(gen), quality ? {quality: {ok: true}} : {});
      if (later) store.save({id: randomUUID(), filters: capF, state: later, created_at: iso(now), attempts: 1});
      const hit = savedSnapshot(store, reqF, maxAge, {now});
      // Reference, written from the rule in freshness.mjs:3-8 and the Store.cached guards (store.mjs:122-128).
      const exact = key(capF) === key(reqF);
      const valid = (!HISTORY.has(capF.report) || quality) && !['failed', 'waiting_sign_in'].includes(later) && gen <= now + MIN;
      const age = (now - gen) / MIN;
      const p = reqF.format === 'csv' ? policyFor(reqF.report) : null;
      const byAge = age <= maxAge;
      const byPolicy = !!p && p.minutes > maxAge && age >= -1 && age <= p.minutes && (!p.same_day || pacificDay(gen) === pacificDay(now));
      const want = maxAge > 0 && exact && valid && (byAge || byPolicy);
      assert.equal(!!hit, want, JSON.stringify({capF, reqF, ageMin, quality, later, maxAge, cfg, byAge, byPolicy}));
      if (hit) {
        assert.equal(hit.job.id, id);
        assert.equal(hit.reuse.allowed_by, byAge ? 'requested_max_age' : 'report_policy');
      }
    }), {numRuns: RUNS(1000)});
  configureFreshness({}); store.close();
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-129: one Pacific calendar for every module.
const DST = ['2026-03-08T10:00:00Z', '2026-11-01T09:00:00Z', '2027-03-14T10:00:00Z', '2027-11-07T09:00:00Z', '2026-03-08T08:00:00Z', '2026-11-01T07:00:00Z', '2026-12-31T08:00:00Z'].map(Date.parse);
const instant = fc.oneof(fc.integer({min: Date.parse('2000-01-01'), max: Date.parse('2040-01-01')}), fc.tuple(fc.constantFrom(...DST), fc.integer({min: -3 * 3600000, max: 3 * 3600000})).map(([a, d]) => a + d), fc.tuple(fc.constantFrom(...DST), fc.integer({min: -2000, max: 2000})).map(([a, d]) => a + d));
test('B-DOC-129 | for every instant (dense around midnights and the daylight-saving changes), the Pacific day bounds of its day contain it, the day before the start and at the end are other days, the length is 23, 24 or 25 hours, and freshness, auto-reconnect and saved-changes all name the same Pacific day', () => {
  fc.assert(fc.property(instant, t => {
    const d = pacificDay(t), [s, e] = pacificDayBounds(d);
    assert.ok(s <= t && t < e, `${iso(t)} outside [${iso(s)}, ${iso(e)})`);
    assert.equal(pacificDay(s), d); assert.notEqual(pacificDay(s - 1), d); assert.notEqual(pacificDay(e), d); assert.equal(pacificDay(e - 1), d);
    assert.ok([23, 24, 25].includes((e - s) / 3600000));
    assert.equal(reconnectPacificDay(t), d);
    assert.equal(changesPacificDay(iso(t)), d);
  }), {numRuns: RUNS(5000)});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-130: configuration errors are exactly the invalid entries; valid ones apply; configuring is idempotent.
// Ids are drawn from the catalog, well-formed unknown ids, malformed ids; inherited property names such as
// "constructor" are left out (see the report: they resolve to Object.prototype as a base, a cosmetic quirk).
const entryArb = fc.oneof(fc.integer({min: -5, max: 1500}), fc.constantFrom(0, 1440, 1441, -1, 1.5, '60', null, true, []),
  fc.record({minutes: fc.oneof(fc.integer({min: -2, max: 1442}), fc.constantFrom('5', 1.5)), same_day: fc.oneof(fc.boolean(), fc.constant('yes'))}, {requiredKeys: []}),
  fc.record({minutes: fc.integer({min: 0, max: 1440}), extra: fc.constant(1)}));
const idArb = fc.constantFrom(...CATALOG, 'not-a-report', 'future-report-1', 'Bad Id', '', '-x', 'a'.repeat(65), 'census ');
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
function refEntry(v, base) {
  if (Number.isInteger(v) && v >= 0 && v <= 1440) return {minutes: v, same_day: base.same_day};
  if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => k === 'minutes' || k === 'same_day')) {
    const minutes = v.minutes === undefined ? base.minutes : v.minutes, same_day = v.same_day === undefined ? base.same_day : v.same_day;
    if (Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440 && typeof same_day === 'boolean') return {minutes, same_day};
  }
  return null;
}
function refConfig(fp) {
  let errors = 0, enabled = true, other = {...DEFAULT_OTHER};
  const over = {};
  if (fp === undefined) return {errors, enabled, other, over};
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) return {errors: 1, enabled, other, over};
  for (const k of Object.keys(fp)) if (!['enabled', 'default', 'reports'].includes(k)) errors++;
  if (fp.enabled !== undefined) { if (typeof fp.enabled === 'boolean') enabled = fp.enabled; else errors++; }
  if (fp.default !== undefined) { const e = refEntry(fp.default, DEFAULT_OTHER); if (e) other = e; else errors++; }
  if (fp.reports !== undefined) {
    if (!fp.reports || typeof fp.reports !== 'object' || Array.isArray(fp.reports)) errors++;
    else for (const [id, x] of Object.entries(fp.reports)) {
      if (!ID.test(id)) { errors++; continue; }
      const e = refEntry(x, Object.hasOwn(DEFAULT_POLICY, id) ? DEFAULT_POLICY[id] : other); if (e) over[id] = e; else errors++;
    }
  }
  return {errors, enabled, other, over};
}
test('B-DOC-130 | for every freshness_policy value (objects with valid and invalid enabled, default and per-report entries, extra keys, malformed ids, non-objects), every catalog report gets the valid override, else its named default, else the configured or built-in general default (0 minutes when disabled); policy_errors has exactly one entry per invalid item; and configuring the same value twice gives the same result', () => {
  const fpArb = fc.oneof(fc.constantFrom(undefined, null, [], 'x', 5),
    fc.record({enabled: fc.oneof(fc.boolean(), fc.constantFrom('false', 0)), default: entryArb, reports: fc.oneof(fc.dictionary(idArb, entryArb, {maxKeys: 6}), fc.constantFrom([], 'x', null)), extra: fc.constant(1), other: fc.constant(2)}, {requiredKeys: []}));
  fc.assert(fc.property(fpArb, fp => {
    const cfg = fp === undefined ? {} : {freshness_policy: fp};
    const a = configureFreshness(cfg), b = configureFreshness(cfg);
    assert.deepEqual(a, b, 'idempotent');
    const r = refConfig(fp);
    assert.equal(a.errors.length, r.errors, JSON.stringify(fp));
    assert.equal(a.enabled, r.enabled);
    for (const p of a.policies) {
      const want = !r.enabled ? {minutes: 0, same_day: false} : r.over[p.report] ?? (Object.hasOwn(DEFAULT_POLICY, p.report) ? DEFAULT_POLICY[p.report] : r.other);
      assert.deepEqual({minutes: p.minutes, same_day: p.same_day}, {minutes: want.minutes, same_day: want.same_day}, p.report);
    }
    assert.deepEqual(freshnessConfig().errors, a.errors);
  }), {numRuns: RUNS(2000)});
  configureFreshness({});
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-146: multi-job reads keep request order, mark missing ids, isolate corrupt rows and equal single reads.
test('B-DOC-146 | for every list of 1..50 distinct job ids (saved in any state, saved with an unreadable or mismatched body, or never saved, in any order), jobsRead returns exactly one entry per requested id in request order, each equal to reading that id alone, missing ids as not_found and unreadable ones as error (neither terminal), never changes the store, counts each state once (cancelled terminal but not complete), and refuses duplicates, more than 50, non-UUIDs or extra keys before reading', () => {
  const store = new Store(':memory:');
  const entry = fc.record({kind: fc.constantFrom('saved', 'saved', 'saved', 'missing', 'mismatched', 'nonobject'), state: fc.constantFrom('queued', 'running', 'waiting_sign_in', 'complete', 'failed', 'cancelled')});
  fc.assert(fc.property(fc.array(entry, {minLength: 1, maxLength: 50}), fc.nat(), (list, rot) => {
    store.db.exec('DELETE FROM jobs;');
    const ids = list.map(() => randomUUID());
    list.forEach((x, i) => {
      if (x.kind === 'missing') return;
      store.save({id: ids[i], state: x.state, filters: {report: 'census'}, created_at: iso(Date.now()), attempts: 1});
      if (x.kind === 'mismatched') store.db.prepare('UPDATE jobs SET d=? WHERE id=?').run(JSON.stringify({id: randomUUID(), state: 'complete'}), ids[i]);
      if (x.kind === 'nonobject') store.db.prepare('UPDATE jobs SET d=? WHERE id=?').run(JSON.stringify({id: ids[i]}), ids[i]);
    });
    const order = ids.map((_, i) => ids[(i + rot) % ids.length]);
    const before = store.db.prepare('SELECT id,d FROM jobs ORDER BY id').all();
    const out = jobsRead(store, {ids: order});
    assert.deepEqual(store.db.prepare('SELECT id,d FROM jobs ORDER BY id').all(), before, 'read-only');
    assert.deepEqual(out.jobs.map(j => j.id), order);
    const kindOf = new Map(ids.map((id, i) => [id, list[i]]));
    out.jobs.forEach(j => {
      assert.deepEqual(j, jobsRead(store, {ids: [j.id]}).jobs[0]);
      const x = kindOf.get(j.id);
      const want = x.kind === 'missing' ? 'not_found' : x.kind === 'saved' ? x.state : 'error';
      assert.equal(j.state, want);
      assert.equal(j.terminal, ['complete', 'failed', 'cancelled'].includes(want));
    });
    for (const s of ['queued', 'running', 'waiting_sign_in', 'complete', 'failed', 'cancelled', 'not_found', 'error']) assert.equal(out.counts[s], out.jobs.filter(j => j.state === s).length);
    assert.equal(out.all_terminal, out.jobs.every(j => j.terminal));
  }), {numRuns: RUNS(300)});
  const u = randomUUID();
  for (const bad of [{ids: [u, u]}, {ids: Array.from({length: 51}, randomUUID)}, {ids: [u.toUpperCase().replace(/-/g, '')]}, {ids: [u], extra: true}, {ids: []}, {ids: u}])
    assert.throws(() => jobsRead(store, bad), e => e.code === 'INVALID_QUERY');
  store.close();
});

// ---------------------------------------------------------------------------------------------------------------
// B-DOC-268: usage rows equal a reference group-by over the same job metadata, and no data rows are read.
const usageJob = fc.record({
  t: fc.oneof(fc.integer({min: Date.parse('2026-11-01T05:00:00Z'), max: Date.parse('2026-11-03T12:00:00Z')}), fc.constantFrom(Date.parse('2026-11-02T07:59:59.999Z'), Date.parse('2026-11-02T08:00:00.000Z'), Date.parse('2026-11-01T06:59:59.999Z'), Date.parse('2026-11-01T07:00:00.000Z'))),
  state: fc.constantFrom('complete', 'failed', 'queued', 'running', 'waiting_sign_in'), code: fc.constantFrom(undefined, 'PCNX_TIMEOUT', 'HOLD_WAIT_EXPIRED', 'lower', ''),
  by: fc.constantFrom(undefined, '', 'alpha', 'beta'), report: fc.constantFrom('census', 'progress-note-status', 'patient-documents', undefined), action: fc.constantFrom(undefined, 'lookup'),
  wait: fc.option(fc.integer({min: -5, max: 900})), run: fc.option(fc.integer({min: -5, max: 2000}))
});
test('B-DOC-268 | for every set of invented job metadata spanning Pacific midnights and the autumn daylight-saving change, every usage row (day, caller, kind) has exactly the jobs, completed, failed, failures by code, pending, browser seconds and long runs of a reference group-by over the same metadata, the totals are the sums, and the report reads no data rows', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(fc.array(usageJob, {maxLength: 25}), fc.constantFrom(['2026-11-01', '2026-11-03'], ['2026-11-02', '2026-11-02'], ['2026-11-01', '2026-11-01']), fc.integer({min: 1, max: 20}), (jobs, [from, to], longMin) => {
    store.db.exec('DELETE FROM jobs;');
    for (const g of jobs) store.save({id: randomUUID(), filters: {report: g.report, ...(g.action ? {action: g.action} : {}), start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'csv'},
      state: g.state, code: g.code, requested_by: g.by, created_at: iso(g.t), ...(g.wait === null ? {} : {started_at: iso(g.t + g.wait * 1000)}), ...(g.wait === null || g.run === null ? {} : {finished_at: iso(g.t + g.wait * 1000 + g.run * 1000)})});
    const prepared = [];
    const realStmt = store.stmt.bind(store);
    store.stmt = sql => { prepared.push(sql); return realStmt(sql); };
    let u;
    try { u = usageReport(store, {from, to, include_freshness: false, long_running_minutes: longMin}); } finally { store.stmt = realStmt; }
    // Only job metadata, usage events and the schema catalog are read: never the rows or history tables.
    for (const sql of prepared) for (const [, t] of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)) assert.ok(['jobs', 'usage_events', 'sqlite_master'].includes(t), `reads table ${t}: ${sql}`);
    assert.ok(prepared.length > 0);
    const ref = new Map();
    for (const g of jobs) {
      const day = pacificDay(g.t); if (day < from || day > to) continue;
      const by = g.by ? g.by : 'unknown', kind = `${g.report ?? 'unknown'}${g.action ? `:${g.action}` : ''}`, k = `${day}|${by}|${kind}`;
      const r = ref.get(k) ?? {day, requested_by: by, kind, jobs: 0, completed: 0, failed: 0, failed_by_code: {}, pending: 0, browser: 0, long_running: 0};
      ref.set(k, r); r.jobs++;
      if (g.state === 'complete') r.completed++;
      else if (g.state === 'failed') { r.failed++; const c = g.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(g.code) ? g.code : 'UNSPECIFIED'; r.failed_by_code[c] = (r.failed_by_code[c] ?? 0) + 1; }
      else r.pending++;
      if (g.wait !== null && g.run !== null && g.run >= 0) { r.browser += g.run; if (g.run > longMin * 60) r.long_running++; }
    }
    const rows = u.by_day_caller_kind.filter(r => r.jobs > 0);
    assert.equal(rows.length, ref.size);
    for (const row of rows) {
      const r = ref.get(`${row.day}|${row.requested_by}|${row.kind}`);
      assert.ok(r, `unexpected row ${row.day} ${row.requested_by} ${row.kind}`);
      assert.deepEqual({jobs: row.jobs, completed: row.completed, failed: row.failed, failed_by_code: row.failed_by_code, pending: row.pending, long_running: row.long_running}, {jobs: r.jobs, completed: r.completed, failed: r.failed, failed_by_code: r.failed_by_code, pending: r.pending, long_running: r.long_running});
      assert.ok(Math.abs(row.browser_seconds - r.browser) <= 0.5);
    }
    for (const k of ['jobs', 'completed', 'failed', 'pending', 'long_running']) assert.equal(u.totals[k], rows.reduce((s, r) => s + r[k], 0), k);
  }), {numRuns: RUNS(300)});
  store.close();
});
