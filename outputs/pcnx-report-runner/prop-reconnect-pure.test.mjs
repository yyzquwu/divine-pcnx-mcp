// Property tests of the pure parts of auto-reconnect.mjs and of load(): config normalisation, the version-1 migration,
// load on any content, the Pacific calendar (checked against an independent DST rule), stop codes, validState, and the
// refusal journal throttle. In-memory fs (prop-reconnect-support.mjs); no disk, network or clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { AutoReconnect, reconnectConfig, RECONNECT_DEFAULTS, validState, validStateV1, migrateV1, freshState, pacificDay, nextPacificMidnight, stopCodeFor, REASON_STOP_CODES, FAILURE_CODES, STOP_CODES, SOURCES, CODES, isRefusal } from './auto-reconnect.mjs';
import { ReportError } from './report.mjs';
import * as Frozen from './prop-reconnect-frozen-fixture.mjs';
import { MIN, SEC, H, iso, memFs, clocks, pday, nextMid, STATE_FILE, readDisk, readJournal, harness, DIR } from './prop-reconnect-support.mjs';

const T0 = Date.parse('2026-11-07T18:00:00Z');

// ---- B-DOC-040 reconnectConfig --------------------------------------------------------------------------------------
const arbValue = fc.oneof(
  fc.integer({ min: -1000, max: 3000 }), fc.constantFrom(0, 1, 4, 5, 12, 29, 30, 59, 60, 61, 143, 144, 145, 240, 241, 1440, 1441, -0, NaN, Infinity, -Infinity, 99.9, 4.99, 5.5),
  fc.double({ min: -1e4, max: 1e4 }), fc.string({ maxLength: 4 }), fc.constantFrom('12', '60', null, undefined, true, false), fc.constant({}),
  fc.array(fc.integer({ min: -5, max: 300 }), { maxLength: 12 }), fc.array(fc.double({ min: 0, max: 50 }), { maxLength: 3 }));
const KEYS = { max_per_day: 'auto_reconnect_max_per_day', min_gap_minutes: 'auto_reconnect_min_gap_minutes', backoff_minutes: 'auto_reconnect_backoff_minutes', person_retry_minutes: 'auto_reconnect_person_retry_minutes', over_budget_minutes: 'auto_reconnect_over_budget_minutes' };
// The documented rule, written independently.
const clampSpec = (v, def, lo, hi) => typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : def;
function configSpec(cfg) {
  const b = cfg[KEYS.backoff_minutes], list = typeof b === 'number' ? [b] : b;
  const okList = Array.isArray(list) && list.length >= 1 && list.length <= 10 && list.every(v => Number.isInteger(v) && v >= 1 && v <= 240);
  return { max_per_day: clampSpec(cfg[KEYS.max_per_day], 60, 60, 144), min_gap_minutes: clampSpec(cfg[KEYS.min_gap_minutes], 5, 5, 60), backoff_minutes: okList ? [...list] : [5, 10, 20, 30],
    person_retry_minutes: clampSpec(cfg[KEYS.person_retry_minutes], 60, 30, 1440), over_budget_minutes: clampSpec(cfg[KEYS.over_budget_minutes], 60, 30, 240) };
}
test('B-DOC-040 | for every JSON-ish value in every auto_reconnect_* key, reconnectConfig returns the documented normalisation: max_per_day 60..144 (12 and every lower value become 60), gap 5..60, person retry 30..1440, over-budget 30..240, a valid backoff list or the default; the result is always in range and normalising it again changes nothing', () => {
  fc.assert(fc.property(fc.record(Object.fromEntries(Object.values(KEYS).map(k => [k, arbValue])), { requiredKeys: [] }), cfg => {
    const out = reconnectConfig(cfg);
    assert.deepEqual(out, configSpec(cfg));
    assert.ok(out.max_per_day >= 60 && out.max_per_day <= 144 && out.min_gap_minutes >= 5 && out.min_gap_minutes <= 60 && out.person_retry_minutes >= 30 && out.person_retry_minutes <= 1440);
    assert.deepEqual(reconnectConfig(Object.fromEntries(Object.entries(KEYS).map(([k, j]) => [j, out[k]]))), out, 'idempotent');
  }), { examples: [[{ auto_reconnect_max_per_day: 12, auto_reconnect_min_gap_minutes: 5 }], [{ auto_reconnect_max_per_day: '12' }], [{ auto_reconnect_backoff_minutes: 15 }], [{ auto_reconnect_backoff_minutes: [] }]] });
  for (const v of [undefined, null, {}, 'x']) assert.deepEqual(reconnectConfig(v), { ...RECONNECT_DEFAULTS, backoff_minutes: [5, 10, 20, 30] });
});

// ---- B-DOC-043 version-1 migration ----------------------------------------------------------------------------------
const arbIsoBefore = end => fc.integer({ min: (end - 400 * 86400000) / 1000, max: end / 1000 }).map(s => iso(s * 1000));
const arbV1 = fc.record({
  stopped: fc.boolean(), stop_code: fc.constantFrom(...STOP_CODES), stop_generation: fc.nat(1000), in_flight: fc.boolean(), src: fc.constantFrom(...SOURCES),
  day: fc.option(fc.constantFrom('2026-11-07', '2026-11-06', '2025-12-31'), { nil: null }), attempts: fc.nat(200), lastAttempt: fc.option(arbIsoBefore(T0), { nil: null }), up: fc.nat(1e6),
  outcome: fc.constantFrom(null, 'ok', 'failed'), verified: fc.option(arbIsoBefore(T0), { nil: null }), since: arbIsoBefore(T0), cleared: fc.option(arbIsoBefore(T0), { nil: null }),
  extra: fc.boolean(),
}).map(r => ({
  version: 1, stopped: r.stopped, stopped_since: r.stopped ? r.since : null, stop_code: r.stopped ? r.stop_code : null, stop_generation: r.stop_generation,
  in_flight: r.in_flight, in_flight_since: r.in_flight ? r.since : null, in_flight_source: r.in_flight ? r.src : null, day: r.day, attempts_day: r.day ? r.attempts : 0,
  last_attempt_at: r.lastAttempt, last_attempt_uptime_s: r.lastAttempt ? r.up : null, last_outcome: r.outcome, last_verified_auth_at: r.verified, cleared_at: r.cleared, cleared_by: null, updated_at: r.since,
  ...(r.extra ? { stop_id: '00000000-0000-4000-8000-000000000999', attended_recovery: null } : {}),
}));
test('B-DOC-043 | for every valid version-1 state file, migration gives a valid version-2 state with no stop and no person wait: a stop is exactly one ordinary failure with its code, the day count, last attempt and generation are kept, and loading the file does the same and writes version 2 back', async () => {
  await fc.assert(fc.asyncProperty(arbV1, async v1 => {
    assert.ok(validStateV1(v1), 'generator makes valid v1 states');
    const m = migrateV1(v1, T0);
    assert.ok(validState(m));
    assert.deepEqual([m.consecutive_failures, m.backoff_step, m.person_needed, m.last_failure_code, m.failing_since], v1.stopped ? [1, 1, null, v1.stop_code, v1.stopped_since] : [0, 0, null, null, null]);
    assert.deepEqual([m.day, m.attempts_day, m.last_attempt_at, m.last_attempt_uptime_s, m.last_verified_auth_at, m.failure_generation], [v1.day, v1.attempts_day, v1.last_attempt_at, v1.last_attempt_uptime_s, v1.last_verified_auth_at, v1.stop_generation]);
    // Through load (the clock is after every stored time, so no clock_invalid).
    const fs = memFs(), dir = 'mem-v1', h = clocks(T0 + 2 * H);
    fs.files.set(STATE_FILE(dir), JSON.stringify(v1));
    const g = await AutoReconnect.open({ dir, fs, clock: h.clock, uptime: h.uptime, monotonic: h.monotonic });
    const s = g.snapshot();
    assert.deepEqual([s.stopped, s.needs_person, s.consecutive_failures], [false, false, (v1.stopped ? 1 : 0) + (v1.in_flight ? 1 : 0)]);
    if (v1.in_flight) assert.equal(s.last_failure_code, 'interrupted'); else if (v1.stopped) assert.equal(s.last_failure_code, v1.stop_code);
    assert.equal(readDisk(fs, dir).version, 2);
    assert.ok(validState(readDisk(fs, dir)));
  }));
});

// ---- B-DOC-044 load on any content ----------------------------------------------------------------------------------
const VALID_V2 = [freshState(T0), { ...freshState(T0), day: '2026-11-07', attempts_day: 3, last_attempt_at: iso(T0 - H), last_attempt_uptime_s: 100, last_outcome: 'failed', failure_generation: 4, consecutive_failures: 2, backoff_step: 2, failing_since: iso(T0 - 2 * H), last_failure_at: iso(T0 - H), last_failure_code: 'credentials_required', person_needed: 'credentials_required', person_needed_since: iso(T0 - H), alerted_person: true },
  { ...freshState(T0), in_flight: true, in_flight_since: iso(T0 - MIN), in_flight_source: 'propagation' }, { ...freshState(T0), last_verified_auth_at: iso(T0 + 10 * MIN) }];
const arbMutation = fc.oneof(
  fc.record({ op: fc.constant('drop'), key: fc.constantFrom(...Object.keys(freshState(0))) }),
  fc.record({ op: fc.constant('add'), key: fc.constantFrom('extra', 'stopped', 'stop_code', '__proto__x'), value: fc.jsonValue({ maxDepth: 1 }) }),
  fc.record({ op: fc.constant('set'), key: fc.constantFrom(...Object.keys(freshState(0))), value: fc.oneof(fc.jsonValue({ maxDepth: 1 }), fc.constantFrom(-1, 1.5, 'whatever', '2026-13-45', 3, 2, 1, null, true)) }));
const arbContent = fc.oneof(
  { weight: 2, arbitrary: fc.string({ maxLength: 40 }) },
  { weight: 2, arbitrary: fc.jsonValue({ maxDepth: 2 }).map(v => JSON.stringify(v) ?? '') },
  { weight: 4, arbitrary: fc.tuple(fc.constantFrom(...VALID_V2), fc.array(arbMutation, { maxLength: 3 })).map(([s, ms]) => { const o = { ...s }; for (const m of ms) { if (m.op === 'drop') delete o[m.key]; else o[m.key] = m.value; } return JSON.stringify(o); }) },
  { weight: 1, arbitrary: fc.constantFrom(...VALID_V2).map(s => JSON.stringify(s)) },
  { weight: 1, arbitrary: arbV1.map(s => JSON.stringify(s)) },
  { weight: 1, arbitrary: fc.constantFrom('', '{', '[]', 'null', '{"version":2,', JSON.stringify({ ...freshState(T0), version: 3 })) });
test('B-DOC-044 | for every state file content (any string, any JSON, mutated valid states, v1 states) and every read error, load never throws, leaves a valid state in memory and on disk, and counts exactly one failure (state_invalid) when the content is not a valid state, none when it is missing; a valid state is kept', async () => {
  await fc.assert(fc.asyncProperty(fc.oneof({ weight: 9, arbitrary: arbContent }, { weight: 1, arbitrary: fc.constantFrom('ENOENT', 'EACCES', 'EISDIR', 'EBUSY', 'EPERM', DIR) }), async content => {
    const dir = 'mem-load', h = clocks(T0 + 2 * H);
    const fs = memFs({ fault: (op, p) => (op === 'readFile' && typeof content === 'string' && /^E[A-Z]+$/.test(content) && content !== 'ENOENT' ? content : null) });
    if (content === DIR) fs.files.set(STATE_FILE(dir), DIR);
    else if (!/^E[A-Z]+$/.test(content)) fs.files.set(STATE_FILE(dir), content);
    const g = await AutoReconnect.open({ dir, fs, clock: h.clock, uptime: h.uptime, monotonic: h.monotonic });
    assert.ok(validState(g.state), 'valid in memory');
    if (content === 'ENOENT') { assert.equal(g.snapshot().consecutive_failures, 0); return; }
    if (content !== DIR) assert.ok(validState(readDisk(fs, dir)), 'valid on disk');
    let parsed; try { parsed = JSON.parse(content); } catch { parsed = undefined; }
    const ok = typeof content === 'string' && (validState(parsed) || validStateV1(parsed));
    if (!ok) {
      assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().last_failure_code], [1, 'state_invalid']);
      assert.equal(g.check('sign_in')?.code, CODES.COOLDOWN, 'retried on the normal schedule, not refused for ever');
    } else {
      const base = validState(parsed) ? parsed : migrateV1(parsed, h.now);
      assert.ok(g.snapshot().consecutive_failures >= base.consecutive_failures && g.snapshot().consecutive_failures <= base.consecutive_failures + 1);
      if (g.snapshot().consecutive_failures === base.consecutive_failures + 1) assert.ok(['interrupted', 'clock_invalid'].includes(g.snapshot().last_failure_code));
      assert.equal(g.snapshot().attempts_today === 0 || g.state.day === base.day, true);
    }
  }), { examples: [['{"version":2,'], ['EACCES'], [DIR]] });
});

// ---- B-DOC-047 Pacific calendar --------------------------------------------------------------------------------------
// Every minute of the four days around both 2026 changes plus random instants 2024-2030, checked against an
// independent rule (prop-reconnect-support.mjs pday/nextMid).
test('B-DOC-047 | pacificDay is the America/Los_Angeles calendar date and nextPacificMidnight is the first instant of the next Pacific day, for every minute of both 2026 DST weekends and random instants 2024-2030 (checked against an independent US DST rule)', () => {
  const check = t => {
    assert.equal(pacificDay(t), pday(t), `pacificDay ${iso(t)}`);
    const n = nextPacificMidnight(t);
    assert.equal(n, nextMid(t), `nextPacificMidnight ${iso(t)}`);
    assert.ok(n > t); assert.notEqual(pacificDay(n), pacificDay(t)); assert.equal(pacificDay(n - 1), pacificDay(t));
  };
  for (const day of ['2026-03-07', '2026-03-08', '2026-10-31', '2026-11-01']) for (let m = 0; m < 26 * 60; m++) check(Date.parse(day + 'T06:00:00Z') + m * MIN);
  fc.assert(fc.property(fc.oneof(fc.integer({ min: Date.parse('2024-01-01T00:00:00Z'), max: Date.parse('2030-12-31T00:00:00Z') }), fc.constantFrom(...['2026-03-08T10:00:00Z', '2026-11-01T09:00:00Z', '2026-11-01T08:59:59.999Z', '2026-03-08T07:59:59.999Z', '2026-11-08T08:00:00Z'].map(Date.parse))), check));
});

// ---- B-DOC-055 stop codes --------------------------------------------------------------------------------------------
const PROTO_NAMES = Object.getOwnPropertyNames(Object.prototype);
const arbReason = fc.oneof(fc.constantFrom(...Object.keys(REASON_STOP_CODES), 'authenticated', '', null, undefined), fc.string({ maxLength: 12 }), fc.constantFrom(...PROTO_NAMES));
const arbError = fc.oneof(fc.constant(undefined), fc.constant(null), fc.constant(new Error('synthetic')), fc.constant(Object.assign(new Error('x'), { routing_exception: true })),
  fc.constantFrom('SIGN_IN_REQUIRED', 'SESSION_REUSE_UNAVAILABLE', 'OTHER').map(c => new ReportError(c, 'synthetic', 409)), fc.constantFrom('string thrown', 0, { code: 'SIGN_IN_REQUIRED' }));
// The documented mapping, restricted to reasons that are not Object.prototype member names (see DEFECT-RECONNECT-03).
function stopSpec(reason, error) {
  if (reason && reason !== 'authenticated') return Object.hasOwn(REASON_STOP_CODES, reason) ? REASON_STOP_CODES[reason] : 'unknown';
  if (error?.routing_exception) return 'exception';
  if (error) return error instanceof ReportError && ['SIGN_IN_REQUIRED', 'SESSION_REUSE_UNAVAILABLE'].includes(error.code) ? 'not_ready' : 'exception';
  return 'not_ready';
}
test('B-DOC-055 | for every reason string that is not an Object.prototype member name and every thrown value, stopCodeFor gives the documented code (mapped reason, else unknown; no reason: exception or not_ready), always a member of FAILURE_CODES, and validState accepts a state carrying any member', () => {
  fc.assert(fc.property(arbReason.filter(r => !PROTO_NAMES.includes(r)), arbError, (reason, error) => {
    const code = stopCodeFor(reason, error);
    assert.equal(code, stopSpec(reason, error));
    assert.ok(FAILURE_CODES.has(code));
  }), { examples: [['never_seen_before', undefined], ['identifier_changed', undefined], [null, new Error('boom')], ['authenticated', undefined]] });
  for (const code of FAILURE_CODES) assert.ok(validState({ ...freshState(T0), consecutive_failures: 1, backoff_step: 1, failing_since: iso(T0), last_failure_at: iso(T0), last_failure_code: code }), code);
});
test('B-DOC-055 | TESTED, fixed Dec 3 2026 (DEFECT-RECONNECT-03) | for every reason string, including every Object.prototype member name, stopCodeFor returns a member of FAILURE_CODES', () => {
  for (const name of PROTO_NAMES) assert.equal(stopCodeFor(name), 'unknown', name);
  fc.assert(fc.property(arbReason, arbError, (reason, error) => { assert.ok(FAILURE_CODES.has(stopCodeFor(reason, error)), String(reason)); }));
});
// Guard: the function as it was at 57a54f1, frozen. For every reason and error that is not an Object.prototype member
// name the result is exactly today's. For those names today's value was never stored (#applyFailure turned anything that
// is not a failure code into unknown, see the pin), so nothing reachable changes.
const stopCodeFor57a54f1 = (reason, error) => {
  if (reason && reason !== 'authenticated') return REASON_STOP_CODES[reason] ?? 'unknown';
  if (error?.routing_exception) return 'exception';
  if (error) return error instanceof ReportError && ['SIGN_IN_REQUIRED', 'SESSION_REUSE_UNAVAILABLE'].includes(error.code) ? 'not_ready' : 'exception';
  return 'not_ready';
};
test('DEFECT-RECONNECT-03 guard | for every reason (every mapped key, authenticated, empty, null, undefined, any string, near-miss spellings, numbers) that is not an Object.prototype member name, and every thrown value, stopCodeFor equals the frozen 57a54f1 function', () => {
  const nearMiss = Object.keys(REASON_STOP_CODES).flatMap(k => [k.toUpperCase(), ` ${k}`, `${k} `, k.replace('_', '-')]);
  const arbAnyReason = fc.oneof(arbReason, fc.string({ maxLength: 40 }), fc.integer(), fc.constantFrom(...nearMiss));
  fc.assert(fc.property(arbAnyReason.filter(r => !PROTO_NAMES.includes(r)), arbError, (reason, error) => { assert.equal(stopCodeFor(reason, error), stopCodeFor57a54f1(reason, error)); }));
  for (const reason of Object.keys(REASON_STOP_CODES)) for (const error of [undefined, new Error('x')]) assert.equal(stopCodeFor(reason, error), stopCodeFor57a54f1(reason, error), reason);
});
test('DEFECT-RECONNECT-03 pin, fixed Dec 3 2026 | stopCodeFor(\'toString\'), (\'__proto__\') and (\'constructor\') return unknown; a settle with it stores unknown, as it always did', async () => {
  assert.equal(stopCodeFor('toString'), 'unknown');
  assert.equal(stopCodeFor('__proto__'), 'unknown');
  assert.equal(stopCodeFor('constructor'), 'unknown');
  const X = await harness({ cfg: { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 }, start: T0 });
  await X.g.settle(await X.g.reserve('sign_in'), { ok: false, stop_code: stopCodeFor('constructor') });
  assert.equal(X.g.snapshot().last_failure_code, 'unknown');
});

// ---- B-DOC-057 refusal journal throttle -------------------------------------------------------------------------------
const arbRefusals = fc.array(fc.record({ code: fc.constantFrom(CODES.COOLDOWN, CODES.BUDGET, CODES.VERIFICATION), source: fc.constantFrom('sign_in', 'propagation', 'session_reuse'), dt: fc.oneof(fc.constantFrom(0, 1, 59, 60, 61).map(s => s * SEC), fc.integer({ min: 0, max: 200 }).map(s => s * SEC)) }), { maxLength: 40 });
async function refusalLines(events) {
  const X = await harness({ cfg: { max: 60, gap: 5, backoff: [5], person: 60, over: 60 }, start: T0 });
  const out = [];
  for (const e of events) { X.h.advance(e.dt); const before = readJournal(X.fs, X.dir).length; await X.g.noteRefusal(e.code, e.source); out.push({ ...e, at: X.h.now, line: readJournal(X.fs, X.dir).length > before }); }
  return out;
}
test('B-DOC-057 | for a stream of refusals of one code and source at any times, a journal line is written exactly for the first and for each one at least 60 s after the last line written', async () => {
  await fc.assert(fc.asyncProperty(arbRefusals.map(es => es.map(e => ({ ...e, code: CODES.COOLDOWN, source: 'sign_in' }))), async events => {
    let last = null;
    for (const e of await refusalLines(events)) { const want = last === null || e.at - last >= 60 * SEC; assert.equal(e.line, want); if (want) last = e.at; }
  }));
});
test('B-DOC-057 | TESTED, fixed Dec 3 2026 (DEFECT-RECONNECT-04) | for any interleaved stream of refusals, each (code, source) is journaled at most once in any 60-second window, and exactly for its first refusal and each one at least 60 s after its last line', async () => {
  await fc.assert(fc.asyncProperty(arbRefusals, async events => {
    const out = await refusalLines(events), lines = out.filter(e => e.line);
    for (const a of lines) for (const b of lines) if (a !== b && a.code === b.code && a.source === b.source) assert.ok(Math.abs(a.at - b.at) >= 60 * SEC, `${a.code}/${a.source} twice within a minute`);
    const last = new Map();
    for (const e of out) { const k = `${e.code}|${e.source}`, want = !last.has(k) || e.at - last.get(k) >= 60 * SEC; assert.equal(e.line, want, k); if (want) last.set(k, e.at); }
  }));
});
// Guard: the frozen class of 57a54f1 as the oracle. One caller (one code and source, any times, the wall clock also
// stepping back): the journal is the same, line for line and time for time. Only interleaved streams change.
async function refusalJournals(events, Klass) {
  const h = clocks(T0), fs = memFs(), g = new Klass({ dir: 'mem-ar', clock: h.clock, uptime: h.uptime, monotonic: h.monotonic, fs });
  for (const e of events) { h.advance(e.dt); if (e.back) h.jumpWall(-e.back); await g.noteRefusal(e.code, e.source); }
  return readJournal(fs, 'mem-ar');
}
const arbOneCaller = fc.tuple(fc.constantFrom(...Object.values(CODES)), fc.constantFrom(...SOURCES, 'unscoped'), fc.array(fc.record({ dt: fc.oneof(fc.constantFrom(0, 1, 59, 60, 61).map(s => s * SEC), fc.integer({ min: 0, max: 200 }).map(s => s * SEC), fc.integer({ min: 0, max: 120000 })), back: fc.oneof(fc.constant(0), fc.constant(0), fc.constant(0), fc.integer({ min: 1, max: 300 }).map(s => s * SEC)) }), { maxLength: 40 }))
  .map(([code, source, es]) => es.map(e => ({ ...e, code, source })));
test('DEFECT-RECONNECT-04 guard | for every stream of refusals from one caller (one code and one source, any spacing including sub-second, the wall clock stepping back), the journal equals the frozen 57a54f1 class line for line', async () => {
  await fc.assert(fc.asyncProperty(arbOneCaller, async events => {
    assert.deepEqual(await refusalJournals(events, AutoReconnect), await refusalJournals(events, Frozen.AutoReconnect));
  }));
});
test('DEFECT-RECONNECT-04 pin, fixed Dec 3 2026 | two sources alternating within one second: each writes its first line only (the frozen class wrote one every time)', async () => {
  const events = [0, 1, 2, 3].map(i => ({ code: CODES.COOLDOWN, source: i % 2 ? 'propagation' : 'sign_in', dt: SEC }));
  assert.deepEqual((await refusalLines(events)).map(e => e.line), [true, true, false, false]);
  assert.equal((await refusalJournals(events, Frozen.AutoReconnect)).length, 4);
  assert.equal((await refusalJournals(events, AutoReconnect)).length, 2);
});
