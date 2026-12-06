// Invariants of the request key, saved-capture reuse, freshness policy, Pacific days, export windows, usage
// accounting, job reads and caller labels (store.key as used by queue.mjs, freshness.mjs, cached-fetch.mjs,
// export-policy.mjs, usage.mjs, jobs-read.mjs, job-timing.mjs, caller.mjs, mcp-caller.mjs). Ids INV-QUEUE-25..40.
// Everything runs on the real exported functions; stores are in-memory SQLite. Synthetic data only.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fc, product} from './prop.mjs';
import {Store, key} from './store.mjs';
import {programs} from './report.mjs';
import {reports} from './catalog.mjs';
import {configureFreshness, policyFor, policyAllows, pacificDay, pacificDayBounds, savedSnapshot, DEFAULT_POLICY, DEFAULT_OTHER} from './freshness.mjs';
import {exportWindows, boundExport} from './export-policy.mjs';
import {fetchRequest} from './cached-fetch.mjs';
import {usageReport, recordUsage, noteReuse, noteJoin} from './usage.mjs';
import {jobsRead} from './jobs-read.mjs';
import {jobTiming} from './job-timing.mjs';
import {callerSlug, withCaller, currentCaller, takeBodyCaller, UNKNOWN} from './caller.mjs';
import {tagServer} from './mcp-caller.mjs';

after(() => configureFreshness({}));
const DAY = 86400000, MIN = 60000;
const iso = ms => new Date(ms).toISOString();
const ymd = ms => iso(ms).slice(0, 10);
const P = programs.filter(p => p !== 'ALL').slice(0, 3);

// ---------------------------------------------------------------------------------------------------------------
// The request key (store.mjs:14), which decides coalescing (Store.pending) and saved reuse (Store.cached).
// Argument: key() sorts the top-level property names and the programs array, then JSON-encodes. JSON.stringify of
// values with a fixed property order is injective, so two filters share a key exactly when they agree on every
// top-level property (undefined counts as absent) with programs compared as sorted lists. Nested objects are not
// re-sorted, which can only split a key, never merge two scopes. Cross-check below on validated-shape filters.
const filtersArb = fc.record({
  report: fc.constantFrom('census', 'progress-note-status', 'authorization-status', 'diagnosis-history'),
  start_date: fc.constantFrom('2026-11-01', '2026-11-02'), end_date: fc.constantFrom('2026-11-20', '2026-11-30'),
  programs: fc.oneof(fc.constant(['ALL']), fc.shuffledSubarray(P, {minLength: 1})),
  format: fc.constantFrom('csv', 'xlsx'),
  date_basis: fc.constantFrom(undefined, 'authorization-end', 'authorization-start')
}, {requiredKeys: ['report', 'start_date', 'end_date', 'programs', 'format']});
const shuffleKeys = (f, seed) => Object.fromEntries(Object.entries(f).sort((a, b) => ((a[0].charCodeAt(0) * seed) % 7) - ((b[0].charCodeAt(0) * seed) % 7)));
const sameScope = (a, b) => ['report', 'start_date', 'end_date', 'format', 'date_basis'].every(k => a[k] === b[k]) && JSON.stringify([...a.programs].sort()) === JSON.stringify([...b.programs].sort());
test('INV-QUEUE-25 | PROVED-BY-ARGUMENT | the request key ignores property order and program order, and two validated requests share a key exactly when they ask for the same report, dates, programs, format and date basis', () => {
  fc.assert(fc.property(filtersArb, filtersArb, fc.integer({min: 1, max: 6}), (a, b, seed) => {
    const a2 = shuffleKeys({...a, programs: [...a.programs].reverse()}, seed);
    assert.equal(key(a), key(a2));
    assert.equal(key(a) === key(b), sameScope(a, b));
  }), {numRuns: Math.max(1000, Number(process.env.PCNX_PROP_RUNS ?? 1000))});
});

// ---------------------------------------------------------------------------------------------------------------
// Saved-capture reuse (freshness.savedSnapshot over Store.cached). Batches are written with the exact statement
// Store.ingest uses (store.mjs:165): INSERT INTO batches VALUES (job id, report, key(job.filters), generated_at, d).
const insertBatch = (store, j, generated_at, extra = {}) => store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)')
  .run(j.id, j.filters.report, key(j.filters), generated_at, JSON.stringify({id: j.id, report: j.filters.report, filters: j.filters, generated_at, ...extra}));
const reuseWorld = fc.record({
  captures: fc.array(fc.record({f: filtersArb, ageMin: fc.oneof(fc.integer({min: -3, max: 1600}), fc.constantFrom(0, 59, 60, 61, 179, 180, 181, 359, 360, 361, 719, 720, 721, 1439, 1440, 1441)),
    quality: fc.boolean(), later: fc.constantFrom(null, null, 'failed', 'waiting_sign_in', 'queued', 'complete')}), {maxLength: 10}),
  req: filtersArb, reorder: fc.integer({min: 1, max: 6}),
  maxAge: fc.constantFrom(-5, 0, 1, 30, 60, 180, 360, 720, 1440),
  cfg: fc.constantFrom({}, {freshness_policy: {enabled: false}}, {freshness_policy: {reports: {census: 0}}}, {freshness_policy: {reports: {census: {minutes: 1440, same_day: false}}, default: 1440}})
});
test('INV-QUEUE-26 | TESTED | a reused capture always has exactly the requested key (report, dates, programs, format, date basis), is never older than the larger of max_age_minutes and the report policy, never from the future, never reused past a later failed or sign-in-waiting attempt, never a history report without quality, never when max_age_minutes is 0 or less; a policy-allowed reuse is on the same Pacific day when the policy says so', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(reuseWorld, w => {
    store.db.exec('DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs;');
    configureFreshness(w.cfg);
    const now = Date.now();
    for (const c of w.captures) {
      const j = store.save({id: randomUUID(), filters: c.f, state: 'complete', created_at: iso(now - c.ageMin * MIN), attempts: 1});
      insertBatch(store, j, iso(now - c.ageMin * MIN), c.quality ? {quality: {ok: true}} : {});
      if (c.later) store.save({id: randomUUID(), filters: c.f, state: c.later, created_at: iso(now), attempts: 1});
    }
    const req = shuffleKeys({...w.req, programs: [...w.req.programs].reverse()}, w.reorder);
    const hit = savedSnapshot(store, req, w.maxAge, {now});
    if (!(w.maxAge > 0)) { assert.equal(hit, null); return; }
    if (!hit) return;
    const j = hit.job, b = store.batch(j.id), gen = Date.parse(b.generated_at);
    assert.equal(key(j.filters), key(req));
    assert.ok(sameScope(j.filters, w.req));
    const policy = req.format === 'csv' ? policyFor(req.report) : null;
    const age = (Date.now() - gen) / MIN;
    assert.ok(gen <= Date.now() + MIN, 'future capture');
    assert.ok(age <= Math.max(w.maxAge, policy?.minutes ?? 0) + 0.05, `age ${age} > max(${w.maxAge}, ${policy?.minutes})`);
    if (hit.reuse.allowed_by === 'report_policy') {
      assert.ok(policy && policy.minutes > w.maxAge && age <= policy.minutes + 0.05);
      if (policy.same_day) assert.equal(pacificDay(gen), pacificDay(now));
    } else assert.ok(age <= w.maxAge + 0.05);
    if (reports.find(r => r.id === req.report)?.history) assert.ok(b.quality);
    const lastForKey = store.db.prepare('SELECT id,state FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(key(req));
    assert.ok(!(lastForKey.id !== j.id && ['failed', 'waiting_sign_in'].includes(lastForKey.state)));
  }), {numRuns: Math.max(500, Number(process.env.PCNX_PROP_RUNS ?? 500))});
  configureFreshness({}); store.close();
});

// The saved-data read path (cached-fetch.fetchRequest): a request longer than 31 days is answered with a plan whose
// parts tile the requested range exactly, each at most 31 days, each saved part matching only its own window.
test('INV-QUEUE-27 | TESTED | a saved-data window plan tiles the requested range exactly (no gap, no overlap, at most 31 days per part) and marks a part saved only for a capture of exactly that part\'s window and scope', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(fc.integer({min: 0, max: 700}), fc.integer({min: 31, max: 200}), fc.array(fc.nat(8), {maxLength: 4}), fc.boolean(),
    (startOff, len, savedIdx, otherScope) => {
      store.db.exec('DELETE FROM archive_outbox; DELETE FROM batches; DELETE FROM jobs;');
      const s = Date.parse('2025-01-01') + startOff * DAY, e = s + len * DAY;
      const req = {report: 'progress-note-status', start_date: ymd(s), end_date: ymd(e), programs: ['ALL']};
      const wins = exportWindows({...req, format: 'csv'});
      for (const i of savedIdx) if (wins[i]) {
        const f = otherScope ? {...wins[i], programs: [P[0]]} : wins[i];
        const j = store.save({id: randomUUID(), filters: f, state: 'complete', created_at: iso(Date.now()), attempts: 1});
        insertBatch(store, j, iso(Date.now() - MIN));
      }
      const out = fetchRequest(store, {...req, max_age_minutes: 60});
      assert.ok(out.plan, 'a range over 31 days is planned, never exported or reused whole');
      const parts = out.plan.parts;
      assert.equal(parts[0].filters.start_date, req.start_date); assert.equal(parts.at(-1).filters.end_date, req.end_date);
      for (let i = 0; i < parts.length; i++) {
        const a = Date.parse(parts[i].filters.start_date), b = Date.parse(parts[i].filters.end_date);
        assert.ok(b >= a && (b - a) / DAY + 1 <= 31);
        if (i) assert.equal(a, Date.parse(parts[i - 1].filters.end_date) + DAY);
        if (parts[i].state === 'saved') assert.equal(key(store.job(parts[i].snapshot_id).filters), key(parts[i].filters));
        assert.equal(parts[i].state === 'saved', !otherScope && savedIdx.includes(i));
      }
    }), {numRuns: 300});
  store.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Freshness policy configuration and the reuse rule.
test('INV-QUEUE-28 | TESTED | configureFreshness never throws on any config value; afterwards every catalog report has a policy of 0..1440 minutes with a boolean same_day, and a non-catalog id (including inherited property names) has none', () => {
  const policyLike = fc.oneof(fc.integer({min: -5, max: 2000}), fc.record({minutes: fc.oneof(fc.integer({min: -5, max: 2000}), fc.string()), same_day: fc.oneof(fc.boolean(), fc.string())}, {requiredKeys: []}), fc.anything());
  const ids = fc.constantFrom(...reports.map(r => r.id), 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'not-a-report', 'Census', '');
  const cfg = fc.oneof(fc.anything(), fc.record({freshness_policy: fc.oneof(fc.anything(), fc.record({enabled: fc.oneof(fc.boolean(), fc.anything()), default: policyLike, reports: fc.oneof(fc.dictionary(ids, policyLike), fc.anything()), extra: fc.anything()}, {requiredKeys: []}))}));
  fc.assert(fc.property(cfg, c => {
    configureFreshness(c);
    for (const r of reports) {
      const p = policyFor(r.id);
      assert.ok(Number.isInteger(p.minutes) && p.minutes >= 0 && p.minutes <= 1440, JSON.stringify(p));
      assert.equal(typeof p.same_day, 'boolean');
    }
    for (const id of ['constructor', 'toString', '__proto__', 'not-a-report', 'Census', '', undefined]) assert.equal(policyFor(id), null);
  }), {numRuns: Math.max(1000, Number(process.env.PCNX_PROP_RUNS ?? 1000))});
  configureFreshness({});
  for (const r of reports) assert.deepEqual(policyFor(r.id), {report: r.id, ...(DEFAULT_POLICY[r.id] ?? DEFAULT_OTHER), source: 'default'});
});

// Argument (freshness.mjs:77-81): policyAllows is the conjunction minutes > 0, finite time, -1 <= age <= minutes and
// (not same_day or the same Pacific calendar day). Cross-check over times dense around midnights and the 2026 DST days.
test('INV-QUEUE-29 | PROVED-BY-ARGUMENT | the freshness rule never allows a capture older than the policy, more than a minute in the future, from another Pacific day under same_day, or under a 0-minute policy', () => {
  const edges = ['2026-03-08T09:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T08:00:00Z', '2026-11-01T09:00:00Z', '2026-12-31T07:59:59Z', '2026-06-15T07:00:00Z'].map(Date.parse);
  const t = fc.oneof(fc.constantFrom(...edges).chain(e => fc.integer({min: -1500 * MIN, max: 1500 * MIN}).map(d => e + d)), fc.integer({min: Date.parse('2020-01-01'), max: Date.parse('2035-01-01')}));
  fc.assert(fc.property(fc.integer({min: 0, max: 1440}), fc.boolean(), t, t, (minutes, same_day, ms, now) => {
    const ok = policyAllows({minutes, same_day}, ms, now), age = (now - ms) / MIN;
    if (ok) { assert.ok(minutes > 0 && age >= -1 && age <= minutes); if (same_day) assert.equal(pacificDay(ms), pacificDay(now)); }
    else assert.ok(!(minutes > 0 && age >= -1 && age <= minutes && (!same_day || pacificDay(ms) === pacificDay(now))));
  }), {numRuns: Math.max(5000, Number(process.env.PCNX_PROP_RUNS ?? 5000))});
  assert.equal(policyAllows(null, Date.now()), false); assert.equal(policyAllows({minutes: 60, same_day: false}, NaN), false);
});

// Domain: every calendar day 1990-01-01 .. 2045-12-31 (20,454 days), covering every DST change in that span under
// both the pre-2007 and current US rules (and the tz data the runtime ships).
test('INV-QUEUE-30 | PROVED-EXHAUSTIVE | Pacific day bounds tile time: each day is [its local midnight, next local midnight), 23 h on the spring change, 25 h on the autumn change, 24 h otherwise, and pacificDay agrees with the bounds at both edges', () => {
  let days = 0, short = 0, long = 0, prevEnd = null;
  for (let ms = Date.parse('1990-01-01T12:00:00Z'); ms <= Date.parse('2045-12-31T12:00:00Z'); ms += DAY) {
    const d = ymd(ms), [s, e] = pacificDayBounds(d); days++;
    assert.ok(Number.isFinite(s) && Number.isFinite(e), d);
    assert.equal(pacificDay(s), d); assert.equal(pacificDay(e - 1), d); assert.notEqual(pacificDay(s - 1), d); assert.notEqual(pacificDay(e), d);
    const h = (e - s) / 3600000;
    assert.ok([23, 24, 25].includes(h), `${d} ${h}`);
    if (h === 23) short++; if (h === 25) long++;
    if (prevEnd !== null) assert.equal(s, prevEnd);
    prevEnd = e;
  }
  assert.equal(days, 20454); assert.equal(short, 56); assert.equal(long, 56);
});

// ---------------------------------------------------------------------------------------------------------------
// Export windows (export-policy.mjs). Domain: every start day 2027-01-01 .. 2028-12-31 (731 days, leap day 2028-02-29
// included) x every inclusive length 1..125 days = 91,375 ranges, for progress-note-status and census. exportWindows depends on the
// report only through membership of the fixed set `large` (export-policy.mjs:3-5); the other two large ids are checked to
// be members below, so they behave exactly like progress-note-status.
// Dates are UTC calendar days, so day arithmetic is translation-invariant: any other start behaves like one of these.
test('INV-QUEUE-31 | PROVED-EXHAUSTIVE | export windows tile the request exactly (first starts at start_date, last ends at end_date, consecutive, at most 31 inclusive days each); boundExport refuses exactly the large-report ranges over 31 days, and other reports pass through unchanged', () => {
  let ranges = 0;
  for (const id of ['provider-services-closed', 'provider-services-submitted']) assert.equal(exportWindows({report: id, start_date: '2027-01-01', end_date: '2027-03-01'}).length, 2);
  for (const report of ['progress-note-status', 'census']) {
    for (let s = Date.parse('2027-01-01'); s <= Date.parse('2028-12-31'); s += DAY) for (let len = 1; len <= 125; len++) {
      const f = {report, start_date: ymd(s), end_date: ymd(s + (len - 1) * DAY), programs: ['ALL'], format: 'csv'};
      const w = exportWindows(f); ranges++;
      const large = report !== 'census';
      if (!large) { assert.equal(w.length, 1); assert.equal(w[0], f); }
      else {
        assert.equal(w[0].start_date, f.start_date); assert.equal(w.at(-1).end_date, f.end_date);
        let total = 0;
        for (let i = 0; i < w.length; i++) {
          const a = Date.parse(w[i].start_date), b = Date.parse(w[i].end_date), n = (b - a) / DAY + 1;
          if (!(n >= 1 && n <= 31) || (i && a !== Date.parse(w[i - 1].end_date) + DAY)) assert.fail(`${f.start_date}+${len}`);
          if (w[i].report !== report || w[i].programs !== f.programs || w[i].format !== 'csv') assert.fail('scope changed');
          total += n;
        }
        if (total !== len || w.length !== Math.ceil(len / 31)) assert.fail(`${f.start_date}+${len}: ${total}/${w.length}`);
      }
      let threw = false; try { boundExport(f); } catch (e) { threw = e.code === 'EXPORT_WINDOW_TOO_LARGE'; }
      if (threw !== (large && len > 31)) assert.fail(`boundExport ${report} ${len}`);
    }
  }
  assert.equal(ranges, 2 * 731 * 125);
});

// ---------------------------------------------------------------------------------------------------------------
// Usage accounting (usage.mjs).
const jobArb = fc.record({
  t: fc.oneof(fc.integer({min: Date.parse('2026-03-06T00:00:00Z'), max: Date.parse('2026-03-11T00:00:00Z')}), fc.integer({min: Date.parse('2026-10-30T00:00:00Z'), max: Date.parse('2026-11-04T00:00:00Z')})),
  state: fc.constantFrom('complete', 'failed', 'queued', 'running', 'waiting_sign_in', 'cancelled'),
  code: fc.constantFrom(undefined, 'PCNX_TIMEOUT', 'bad code', 'X'.repeat(70)),
  by: fc.constantFrom(undefined, '', 'alpha', 'beta'), report: fc.constantFrom('census', 'progress-note-status', 'patient-documents', undefined),
  start: fc.option(fc.integer({min: -60, max: 3600})), run: fc.option(fc.integer({min: -10, max: 4000})), win: fc.constantFrom('a', 'b')
});
test('INV-QUEUE-32 | TESTED | usage totals always add up: jobs = completed + failed + pending = the sum over rows; failed = the sum of failures by code; reused_by_policy <= reused; every job created on a requested Pacific day (DST days included) is counted exactly once and no other', () => {
  const store = new Store(':memory:');
  fc.assert(fc.property(fc.array(jobArb, {maxLength: 25}), fc.constantFrom(['2026-03-08', '2026-03-08'], ['2026-03-07', '2026-03-09'], ['2026-11-01', '2026-11-01'], ['2026-10-31', '2026-11-02'], ['2026-03-06', '2026-11-03']), (jobs, [from, to]) => {
    store.db.exec('DELETE FROM jobs;');
    for (const g of jobs) store.save({id: randomUUID(), filters: {report: g.report, start_date: g.win === 'a' ? '2026-11-01' : '2026-11-02', end_date: '2026-11-20', programs: ['ALL'], format: 'csv'},
      state: g.state, code: g.code, requested_by: g.by, created_at: iso(g.t), ...(g.start === null ? {} : {started_at: iso(g.t + g.start * 1000)}), ...(g.start === null || g.run === null ? {} : {finished_at: iso(g.t + g.start * 1000 + g.run * 1000)})});
    const span = (Date.parse(to) - Date.parse(from)) / DAY + 1;
    if (span > 92) { assert.throws(() => usageReport(store, {from, to, include_freshness: false})); return; }
    const u = usageReport(store, {from, to, include_freshness: false});
    const T = u.totals, sum = k => u.by_day_caller_kind.reduce((s, r) => s + r[k], 0);
    assert.equal(T.jobs, T.completed + T.failed + T.pending);
    for (const k of ['jobs', 'completed', 'failed', 'pending', 'reused', 'joined', 'long_running']) assert.equal(T[k], sum(k), k);
    for (const r of u.by_day_caller_kind) assert.equal(Object.values(r.failed_by_code).reduce((a, b) => a + b, 0), r.failed);
    assert.ok(T.reused_by_policy <= T.reused);
    const expected = jobs.filter(g => pacificDay(g.t) >= from && pacificDay(g.t) <= to).length;
    assert.equal(T.jobs, expected);
    for (const r of u.by_day_caller_kind) assert.ok(r.day >= from && r.day <= to);
  }), {numRuns: Math.max(300, Number(process.env.PCNX_PROP_RUNS ?? 300))});
  store.close();
});

test('INV-QUEUE-33 | TESTED | every reuse and join event recorded today is counted once in usage (reused, reused_by_policy, joined), and a failed usage write never throws', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom('reuse-policy', 'reuse-age', 'join'), {maxLength: 12}), evs => {
    const store = new Store(':memory:');
    for (const e of evs) {
      if (e === 'join') assert.equal(noteJoin(store, {id: randomUUID(), filters: {report: 'census'}, state: 'queued'}, 'alpha'), true);
      else assert.equal(noteReuse(store, {report: 'census', programs: ['ALL']}, {snapshot_id: randomUUID(), allowed_by: e === 'reuse-policy' ? 'report_policy' : 'requested_max_age'}, 'beta'), true);
    }
    const today = pacificDay(Date.now()), u = usageReport(store, {from: today, to: today, include_freshness: false});
    assert.equal(u.totals.reused, evs.filter(e => e !== 'join').length);
    assert.equal(u.totals.reused_by_policy, evs.filter(e => e === 'reuse-policy').length);
    assert.equal(u.totals.joined, evs.filter(e => e === 'join').length);
    store.close();
    assert.equal(recordUsage(store, {kind: 'reused', filters: {report: 'census'}}), false); // closed database
  }), {numRuns: 50});
  assert.equal(recordUsage(null, {kind: 'x'}), false); assert.equal(recordUsage({db: {exec: () => { throw new Error('x'); }}}, {kind: 'x'}), false);
});

// ---------------------------------------------------------------------------------------------------------------
// Job reads (jobs-read.mjs) and timing metrics (job-timing.mjs): allow-lists, so stored extras never leak.
const MARK = 'MARK-000999';
test('INV-QUEUE-34 | TESTED | a job read returns only allow-listed fields (no filter other than report, action and target; no stored extra such as a patient id), counts that add up to the request, and terminal only for complete, failed or cancelled', () => {
  const store = new Store(':memory:');
  const extra = fc.dictionary(fc.constantFrom('patid', 'patient_name', 'rows', 'chart', 'note', 'dob'), fc.constant(MARK));
  fc.assert(fc.property(fc.array(fc.record({state: fc.constantFrom('queued', 'running', 'waiting_sign_in', 'complete', 'failed', 'cancelled', 'weird'), extra, fextra: extra, rextra: extra,
    perf: fc.dictionary(fc.constantFrom('attempt', 'waiting_ms', 'patid', 'report_download_ms'), fc.oneof(fc.nat(), fc.constant(MARK), fc.constant(-1))), corrupt: fc.boolean(), present: fc.boolean()}), {minLength: 1, maxLength: 12}), list => {
    store.db.exec('DELETE FROM jobs;');
    const ids = list.map(() => randomUUID());
    list.forEach((x, i) => {
      if (!x.present) return;
      const j = {id: ids[i], state: x.state, filters: {report: 'patient-documents', action: 'chart', target: 'T', ...x.fextra}, result: {records: 1, ...x.rextra}, performance: x.perf, requested_by: 'alpha', ...x.extra};
      store.save(j);
      if (x.corrupt) store.db.prepare('UPDATE jobs SET d=? WHERE id=?').run(JSON.stringify({id: randomUUID(), state: 'complete', note: MARK}), ids[i]); // readable JSON, wrong job: the DB refuses non-JSON (json_extract indexes)
    });
    const out = jobsRead(store, {ids});
    assert.ok(!JSON.stringify(out).includes(MARK));
    assert.equal(out.requested, ids.length); assert.equal(out.jobs.length, ids.length);
    assert.equal(Object.values(out.counts).reduce((a, b) => a + b, 0) + out.jobs.filter(j => !['queued', 'running', 'waiting_sign_in', 'complete', 'failed', 'cancelled', 'not_found', 'error'].includes(j.state)).length, ids.length);
    for (const j of out.jobs) { assert.equal(j.terminal, ['complete', 'failed', 'cancelled'].includes(j.state)); assert.deepEqual(Object.keys(j.filters ?? {}).filter(k => !['report', 'action', 'target'].includes(k)), []); }
    assert.equal(out.all_terminal, out.jobs.every(j => j.terminal));
  }), {numRuns: 300});
  for (const bad of [{}, {ids: []}, {ids: ['x']}, {ids: [ids0(), ids0()]}, {ids: Array.from({length: 51}, randomUUID)}, {ids: [randomUUID()], extra: 1}, null, []])
    assert.throws(() => jobsRead(store, bad), e => e.code === 'INVALID_QUERY');
  store.close();
});
const fixedId = randomUUID(); function ids0() { return fixedId; }

test('INV-QUEUE-35 | TESTED | job timing keeps only the listed metric names, each a non-negative safe integer or a boolean, and is idempotent (auth telemetry aside)', () => {
  fc.assert(fc.property(fc.oneof(fc.anything(), fc.dictionary(fc.constantFrom('attempt', 'waiting_ms', 'local_ingest_ms', 'chart_ready', 'waiting_seen', 'patid', 'name', '__proto__'), fc.oneof(fc.integer(), fc.double(), fc.boolean(), fc.string(), fc.constant(2 ** 60)))), v => {
    const t = jobTiming(v);
    for (const [k, x] of Object.entries(t)) {
      assert.ok(!['patid', 'name'].includes(k));
      assert.ok(typeof x === 'boolean' || (Number.isSafeInteger(x) && x >= 0), `${k}=${x}`);
    }
    assert.deepEqual(jobTiming(t), t);
  }), {numRuns: Math.max(2000, Number(process.env.PCNX_PROP_RUNS ?? 2000))});
});

// ---------------------------------------------------------------------------------------------------------------
// Caller labels (caller.mjs, mcp-caller.mjs).
// Argument (caller.mjs:8-12): after the first pass the label holds only [a-z0-9._-], has no run of two separators,
// starts and ends with [a-z0-9] and is at most 48 long; every step of a second pass is then the identity.
test('INV-QUEUE-36 | PROVED-BY-ARGUMENT | a caller label is null or a canonical slug ([a-z0-9] at both ends, only a-z 0-9 . _ -, no doubled separator, at most 48 characters), and normalising twice changes nothing', () => {
  const s = fc.oneof(fc.string(), fc.string({unit: 'grapheme', maxLength: 300}), fc.string({unit: fc.constantFrom('-', '.', '_', 'A', 'z', '0', ' ', 'İ', 'ß', 'K'), maxLength: 120}), fc.anything());
  fc.assert(fc.property(s, v => {
    const a = callerSlug(v);
    if (a === null) return;
    assert.match(a, /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/); assert.ok(a.length <= 48); assert.doesNotMatch(a, /[-._]{2}/);
    assert.equal(callerSlug(a), a);
  }), {numRuns: Math.max(5000, Number(process.env.PCNX_PROP_RUNS ?? 5000))});
  assert.equal(callerSlug(''), null); assert.equal(callerSlug('...'), null); assert.equal(callerSlug(5), null);
});

test('INV-QUEUE-37 | TESTED | the HTTP caller scope always yields a slug or "unknown"; a body requested_by is removed before route validation and only a valid label replaces the header label', async () => {
  await fc.assert(fc.asyncProperty(fc.anything(), fc.anything(), async (header, bodyLabel) => {
    await withCaller(header, async () => {
      const before = currentCaller();
      assert.ok(before === UNKNOWN || callerSlug(before) === before);
      const body = {report: 'census', requested_by: bodyLabel};
      takeBodyCaller(body);
      assert.ok(!Object.hasOwn(body, 'requested_by'));
      assert.equal(currentCaller(), callerSlug(bodyLabel) ?? before);
    });
  }), {numRuns: 500});
  assert.equal(currentCaller(), UNKNOWN);
});

// Domain: readOnlyHint {true, false, absent} x name {pcnx_report, pcnx_connect, pcnx_workflow}
// x inputSchema {absent, plain, already has requested_by} x call label {absent, valid, invalid} x env label {absent,
// valid} x client name {absent, valid} = 3*3*3*3*2*2 = 324 registrations and calls. Dec 5 2026: the schema {true, false}
// dimension went with tagServer's schema option, which only the legacy toolset (removed in 0.19.0) set to false.
test('INV-QUEUE-38 | PROVED-EXHAUSTIVE | MCP tagging adds requested_by only to job-creating tools, strips it from the arguments the tool sees, and every API call carries a slug or "unknown" chosen in the documented order (argument, PCNX_REQUESTED_BY, client name)', async () => {
  let n = 0;
  for (const [ro, name, inSchema, arg, envLabel, client] of product([true, false, 'absent'], ['pcnx_report', 'pcnx_connect', 'pcnx_workflow'],
    ['absent', 'plain', 'has'], ['absent', 'Valid Label', '***'], ['absent', 'Env-Label'], ['absent', 'Client One'])) {
    n++;
    const registered = {}, calls = [];
    const server = {registerTool: (nm, cfg, cb) => { registered[nm] = {cfg, cb}; }, server: {getClientVersion: () => client === 'absent' ? undefined : {name: client}}};
    const api = tagServer(server, (url, body, opts) => { calls.push(opts.requestedBy); return {}; }, {env: envLabel === 'absent' ? {} : {PCNX_REQUESTED_BY: envLabel}});
    const inputSchema = inSchema === 'absent' ? undefined : inSchema === 'plain' ? {report: 'x'} : {report: 'x', requested_by: 'own'};
    let seen;
    server.registerTool(name, {inputSchema, ...(ro === 'absent' ? {} : {annotations: {readOnlyHint: ro}})}, async v => { seen = v; await api('/x', {}); return {}; });
    const reg = registered[name];
    const tagged = ro === false && !['pcnx_connect', 'pcnx_workflow'].includes(name) && inSchema === 'plain';
    assert.equal(!!reg.cfg.inputSchema?.requested_by && inSchema !== 'has', tagged);
    await reg.cb(arg === 'absent' ? {report: 'r'} : {report: 'r', requested_by: arg}, {});
    if (tagged) assert.ok(!('requested_by' in seen));
    const fallback = callerSlug(envLabel === 'absent' ? undefined : envLabel) ?? callerSlug(client === 'absent' ? undefined : client) ?? UNKNOWN;
    const want = tagged ? callerSlug(arg === 'absent' ? undefined : arg) ?? fallback : fallback;
    assert.equal(calls[0], want);
    assert.ok(calls[0] === UNKNOWN || callerSlug(calls[0]) === calls[0]);
  }
  assert.equal(n, 324);
});
