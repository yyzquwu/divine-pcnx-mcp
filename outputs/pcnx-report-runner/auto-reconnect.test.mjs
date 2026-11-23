// 0.18.43 auto-reconnect guard: unit tests; 0.18.45 (workstream H): always on, retry with backoff instead of a stop.
// Fakes only: injected clock/uptime/monotonic, temp directories, and an injectable fs for fault cases. No browser, no
// network, no connector port, no live state.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutoReconnect, CODES, pacificDay, nextPacificMidnight, reconnectConfig, validState, validStateV1, freshState, routingAttempt, gateRoute, gatedBootstrap, installAutoReconnect, stopCodeFor, REASON_STOP_CODES, STOP_CODES, PERSON_CODES, ATTENDED_MAX_MS, isRefusal, REFUSED, routingScope, explicitRequest, FAILURE_ALERT_AT } from './auto-reconnect.mjs';
import { alertHold } from './queue.mjs';
import { ReportError } from './report.mjs';

const T0 = Date.parse('2026-11-07T18:00:00.000Z'); // 10:00 PST
const MIN = 60000;
const GAP10 = { auto_reconnect_min_gap_minutes: 10 };
const dirs = [];
test.after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-ar-')); dirs.push(d); return d; };
function clock(start = T0, up = 500000) {
  const t = { now: start, up, mono: 1000 };
  return { t, clock: () => t.now, uptime: () => t.up, monotonic: () => t.mono, advance(ms) { t.now += ms; t.up += ms / 1000; t.mono += ms; } };
}
async function make({ dir, c = clock(), config = {}, fs, alerts = [] } = {}) {
  dir ??= await tempDir();
  const g = await AutoReconnect.open({ dir, config, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, alert: p => alerts.push(p), ...(fs ? { fs } : {}) });
  return { g, dir, c, alerts };
}
const journal = async dir => (await readFile(path.join(dir, 'auto-reconnect.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));
const stateOnDisk = async dir => JSON.parse(await readFile(path.join(dir, 'auto-reconnect.json'), 'utf8'));
const refusal = code => e => isRefusal(e) && e.code === code && e.status === 409;
const faultFs = over => ({ ...fsp, ...over });
const fail = code => async () => { throw Object.assign(new Error('synthetic fault'), { code }); };
const failOnce = async (g, code = 'timeout') => g.settle(await g.reserve('sign_in'), { ok: false, stop_code: code });
const iso = ms => new Date(ms).toISOString();

// ---- state, load and fail-closed (one failure, never a stop) -----------------------------------------------------
test('missing state file is fresh state and is journaled; the snapshot says plainly that nothing is stopped', async () => {
  const { g, dir } = await make();
  assert.equal(g.stopped, false);
  assert.deepEqual((await journal(dir)).map(j => [j.event, j.result]), [['load', 'fresh']]);
  const s = g.snapshot();
  assert.deepEqual(Object.keys(s), ['version', 'stopped', 'stop_code', 'max_per_day', 'min_gap_minutes', 'backoff_minutes', 'person_retry_minutes', 'retrying', 'consecutive_failures', 'backoff_step', 'last_failure_code', 'last_failure_at', 'failing_since', 'needs_person', 'person_needed', 'person_needed_since', 'in_flight', 'attempts_today', 'last_attempt_at', 'last_outcome', 'last_verified_auth_at', 'next_allowed_at']);
  assert.deepEqual(s, { version: 2, stopped: false, stop_code: null, max_per_day: 60, min_gap_minutes: 5, backoff_minutes: [5, 10, 20, 30], person_retry_minutes: 60, retrying: false, consecutive_failures: 0, backoff_step: 0, last_failure_code: null, last_failure_at: null, failing_since: null, needs_person: false, person_needed: null, person_needed_since: null, in_flight: false, attempts_today: 0, last_attempt_at: null, last_outcome: null, last_verified_auth_at: null, next_allowed_at: null });
});
for (const [name, content] of [['corrupt JSON', '{"version":2,'], ['empty file', ''], ['wrong type', JSON.stringify({ ...freshState(T0), in_flight: 'no' })], ['unknown key', JSON.stringify({ ...freshState(T0), extra: 1 })], ['missing key', JSON.stringify((({ day, ...r }) => r)(freshState(T0)))], ['failures without code', JSON.stringify({ ...freshState(T0), consecutive_failures: 1, backoff_step: 1, failing_since: iso(T0), last_failure_at: iso(T0) })], ['unknown failure code', JSON.stringify({ ...freshState(T0), consecutive_failures: 1, backoff_step: 1, failing_since: iso(T0), last_failure_at: iso(T0), last_failure_code: 'whatever' })], ['array', '[]'], ['negative count', JSON.stringify({ ...freshState(T0), day: '2026-11-07', attempts_day: -1 })], ['version 3', JSON.stringify({ ...freshState(T0), version: 3 })]]) {
  test(`load on ${name}: one state_invalid failure with the normal retry wait (no stop), journal, valid file`, async () => {
    const dir = await tempDir(); await writeFile(path.join(dir, 'auto-reconnect.json'), content);
    const { g, c } = await make({ dir });
    assert.equal(g.stopped, false); assert.equal(g.snapshot().last_failure_code, 'state_invalid'); assert.equal(g.snapshot().consecutive_failures, 1);
    assert.ok(validState(await stateOnDisk(dir)), 'a valid state replaced the invalid file');
    assert.ok((await journal(dir)).some(j => j.event === 'load' && j.result === 'failure' && j.code === 'state_invalid'));
    await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.next_allowed_at === iso(T0 + 5 * MIN), 'first backoff step from load');
    c.advance(5 * MIN);
    await g.settle(await g.reserve('sign_in'), { ok: true });
    assert.equal(g.snapshot().consecutive_failures, 0);
  });
}
test('load when the state file is unreadable (EACCES) or is a directory: one failure, retried on schedule', async () => {
  for (const code of ['EACCES', 'EISDIR', 'EBUSY']) {
    const { g } = await make({ fs: faultFs({ readFile: fail(code) }) });
    assert.equal(g.stopped, false, code); assert.equal(g.snapshot().last_failure_code, 'state_invalid'); assert.ok(g.snapshot().next_allowed_at);
  }
  const dir = await tempDir(); await mkdir(path.join(dir, 'auto-reconnect.json'));
  const { g } = await make({ dir });
  assert.equal(g.snapshot().last_failure_code, 'state_invalid');
});
test('load counts interrupted when in_flight was left true (crash between reserve and settle), and retries after the backoff', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await g.reserve('sign_in'); // process "crashes" here: never settles
  const disk = await stateOnDisk(dir); assert.equal(disk.in_flight, true); assert.equal(disk.attempts_day, 1);
  c.advance(2 * MIN);
  const { g: next } = await make({ dir, c });
  assert.equal(next.stopped, false); assert.equal(next.snapshot().last_failure_code, 'interrupted'); assert.equal(next.snapshot().in_flight, false);
  assert.equal(next.snapshot().last_outcome, 'failed'); assert.equal(next.snapshot().attempts_today, 1, 'the interrupted attempt stays counted');
  assert.equal(next.snapshot().next_allowed_at, iso(T0 + 7 * MIN), 'backoff from the restart that found the interrupted attempt');
  assert.equal((await stateOnDisk(dir)).in_flight, false);
  c.advance(5 * MIN);
  assert.equal(next.check(), null);
});
test('load counts clock_invalid when last_attempt_at is more than two minutes in the future, re-anchored at now', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.t.now = T0 - 90000; // wall clock moved back 90 s: tolerated
  assert.equal((await make({ dir, c })).g.snapshot().consecutive_failures, 0);
  c.t.now = T0 - 3 * MIN; // three minutes in the future
  const { g: next } = await make({ dir, c });
  assert.equal(next.stopped, false); assert.equal(next.snapshot().last_failure_code, 'clock_invalid');
  assert.equal(next.snapshot().last_attempt_at, iso(T0 - 3 * MIN), 'stored times re-anchored at the new now');
});
test('a running process counts clock_invalid when the wall clock falls more than two minutes behind its last attempt', async () => {
  const c = clock(), { g } = await make({ c });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.t.now -= 5 * MIN;
  await assert.rejects(g.reserve('sign_in'), refusal(CODES.COOLDOWN));
  assert.equal(g.snapshot().last_failure_code, 'clock_invalid'); assert.equal(g.stopped, false);
});
test('a 0.18.43/44 state file migrates to version 2: a stop becomes one ordinary failure, never a stop or a person wait', async () => {
  const c = clock(), dir = await tempDir();
  const v1 = { version: 1, stopped: true, stopped_since: iso(T0 - 6 * 3600000), stop_code: 'mfa_required', stop_generation: 3, in_flight: false, in_flight_since: null, in_flight_source: null, day: '2026-11-07', attempts_day: 4, last_attempt_at: iso(T0 - 6 * 3600000), last_attempt_uptime_s: 100, last_outcome: 'failed', last_verified_auth_at: null, cleared_at: null, cleared_by: null, updated_at: iso(T0 - 6 * 3600000), stop_id: '8b1d3f0e-0000-4000-8000-000000000000', attended_recovery: null };
  assert.equal(validStateV1(v1), true);
  await writeFile(path.join(dir, 'auto-reconnect.json'), JSON.stringify(v1));
  const { g } = await make({ dir, c });
  const s = g.snapshot();
  assert.deepEqual([s.stopped, s.version, s.consecutive_failures, s.last_failure_code, s.needs_person, s.attempts_today], [false, 2, 1, 'mfa_required', false, 4]);
  assert.equal(g.check(), null, 'the old stop is long past its first backoff step: an attempt is allowed now');
  assert.equal(validState(await stateOnDisk(dir)), true); assert.equal((await stateOnDisk(dir)).version, 2);
  assert.ok((await journal(dir)).some(j => j.event === 'load' && j.result === 'migrated'));
});

// ---- reserve / settle / backoff / budget / cooldown ---------------------------------------------------------------
test('reserve persists in_flight, count and last attempt before returning; settle(ok) records verified authentication', async () => {
  const c = clock(), { g, dir } = await make({ c });
  const r = await g.reserve('sign_in');
  const disk = await stateOnDisk(dir);
  assert.equal(disk.in_flight, true); assert.equal(disk.in_flight_source, 'sign_in'); assert.equal(disk.attempts_day, 1); assert.equal(disk.day, '2026-11-07'); assert.equal(disk.last_attempt_at, iso(T0));
  assert.equal(g.snapshot().in_flight, true);
  c.advance(5000);
  await g.settle(r, { ok: true });
  const after = await stateOnDisk(dir);
  assert.equal(after.in_flight, false); assert.equal(after.last_outcome, 'ok'); assert.equal(after.last_verified_auth_at, iso(T0 + 5000)); assert.equal(after.consecutive_failures, 0);
  await g.settle(r, { ok: false }); assert.equal(g.snapshot().consecutive_failures, 0, 'a settled reservation cannot settle twice');
});
test('a non-success records one failure before settle returns and schedules the next attempt; no alert below three', async () => {
  const dir = await tempDir(), file = path.join(dir, 'alerts.jsonl');
  const c = clock(), g = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, alert: p => alertHold({ file }, p) });
  await failOnce(g, 'timeout');
  assert.equal(g.stopped, false);
  const disk = await stateOnDisk(dir);
  assert.deepEqual([disk.consecutive_failures, disk.last_failure_code, disk.in_flight, disk.last_outcome, disk.failing_since, disk.person_needed], [1, 'timeout', false, 'failed', iso(T0), null]);
  assert.equal(await readFile(file, 'utf8').catch(e => e.code), 'ENOENT', 'no alert for one failure');
  assert.deepEqual((await journal(dir)).map(j => j.event), ['load', 'reserve', 'outcome']);
  await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.auto_reconnect_reason === 'backoff' && e.next_allowed_at === iso(T0 + 5 * MIN));
  assert.equal(g.snapshot().attempts_today, 1, 'a refusal is not an attempt');
  assert.equal(g.snapshot().next_allowed_at, iso(T0 + 5 * MIN));
});
test('retry after failure with backoff 5, 10, 20, then 30 minutes repeating, indefinitely; success ends the streak', async () => {
  const c = clock(), { g } = await make({ c });
  const waits = [];
  for (let i = 0; i < 7; i++) {
    const start = c.t.now;
    await failOnce(g);
    const next = Date.parse(g.snapshot().next_allowed_at);
    waits.push((next - start) / MIN);
    c.advance(next - start - 1000);
    await assert.rejects(g.reserve('sign_in'), refusal(CODES.COOLDOWN), 'nothing early');
    c.advance(1000);
  }
  assert.deepEqual(waits, [5, 10, 20, 30, 30, 30, 30]);
  assert.equal(g.snapshot().consecutive_failures, 7); assert.equal(g.stopped, false);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step, g.snapshot().retrying], [0, 0, false]);
  assert.equal(g.snapshot().next_allowed_at, iso(c.t.now + 5 * MIN), 'after success only the minimum gap applies');
});
test('one alert line at the third failure in a row and one when it recovers; never repeated in the streak, never after restart', async () => {
  const dir = await tempDir(), file = path.join(dir, 'alerts.jsonl'), c = clock();
  const open = () => AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, alert: p => alertHold({ file }, p) });
  let g = await open();
  for (let i = 0; i < FAILURE_ALERT_AT; i++) { await failOnce(g, i === 2 ? 'exception' : 'timeout'); c.advance(31 * MIN); }
  const lines = () => readFile(file, 'utf8').then(t => t.trim().split('\n').map(l => JSON.parse(l)));
  let got = await lines();
  assert.equal(got.length, 1);
  assert.deepEqual(Object.keys(got[0]), ['at', 'event', 'kind', 'code', 'since', 'report']);
  assert.deepEqual({ ...got[0], at: undefined }, { at: undefined, event: 'auto_reconnect_failing', kind: 'sign_in_retrying', code: 'exception', since: iso(T0), report: null });
  assert.match([got[0].event, got[0].kind].join(' '), /hold|sign.?in/i, 'Watch-Health counts event/kind labels matching hold|sign.?in');
  g = await open(); // restart: the alert flag is durable
  await failOnce(g); c.advance(31 * MIN); await failOnce(g); c.advance(31 * MIN);
  assert.equal((await lines()).length, 1, 'not repeated');
  await g.settle(await g.reserve('sign_in'), { ok: true });
  got = await lines();
  assert.equal(got.length, 2);
  assert.deepEqual({ ...got[1], at: undefined }, { at: undefined, event: 'auto_reconnect_recovered', kind: 'reconnected', code: 'timeout', since: iso(T0), report: null });
  assert.doesNotMatch([got[1].event, got[1].kind].join(' '), /hold|sign.?in/i, 'recovery is not counted as a new problem');
});
test('retries survive a restart: the streak, its backoff step and next time are durable and nothing is stopped', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await failOnce(g); c.advance(5 * MIN); await failOnce(g);
  const before = g.snapshot();
  c.advance(2 * MIN);
  const { g: next } = await make({ dir, c });
  const after = next.snapshot();
  assert.deepEqual([after.stopped, after.consecutive_failures, after.backoff_step, after.next_allowed_at], [false, 2, 2, before.next_allowed_at]);
  assert.equal(after.next_allowed_at, iso(T0 + 5 * MIN + 10 * MIN));
  c.advance(8 * MIN);
  await next.settle(await next.reserve('sign_in'), { ok: true });
  assert.equal(next.snapshot().consecutive_failures, 0);
});
test('unknown failure codes are recorded as unknown', async () => {
  const { g } = await make();
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'something_new' });
  assert.equal(g.snapshot().last_failure_code, 'unknown');
});
test('cooldown is continuous: refused with next_allowed_at until min gap, not counted', async () => {
  const c = clock(), { g } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.advance(4 * MIN);
  await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.next_allowed_at === iso(T0 + 10 * MIN) && e.retry_after_seconds === 360);
  assert.equal(g.snapshot().next_allowed_at, iso(T0 + 10 * MIN));
  assert.equal(g.snapshot().attempts_today, 1);
  c.advance(6 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.equal(g.snapshot().attempts_today, 2);
});
test('budget exhaustion is temporary: over 60 a day attempts slow to one an hour, never stop, and the day rolls over', async () => {
  const c = clock(Date.parse('2026-11-07T16:00:00.000Z')), { g } = await make({ c, config: GAP10 }); // 08:00 PST
  for (let i = 0; i < 60; i++) { await g.settle(await g.reserve('sign_in'), { ok: true }); c.advance(10 * MIN); }
  const last = c.t.now - 10 * MIN;
  await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.BUDGET)(e) && e.next_allowed_at === iso(last + 60 * MIN));
  assert.equal(g.stopped, false, 'budget is not a stop');
  c.advance(50 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' });
  assert.equal(g.snapshot().attempts_today, 61, 'the 61st attempt ran, an hour after the 60th');
  await assert.rejects(g.reserve('sign_in'), refusal(CODES.BUDGET));
  // Near the Pacific rollover the wait ends at midnight instead.
  c.advance(Date.parse('2026-11-08T07:40:00.000Z') - c.t.now);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.equal(g.check()?.next_allowed_at, '2026-11-08T08:00:00.000Z');
  c.advance(20 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.equal(g.snapshot().attempts_today, 1);
});
test('config: max_per_day 60..144 (an existing 12 is raised to 60), min_gap 5..60 (5), backoff list, person retry 30..1440 (60)', () => {
  const d = { max_per_day: 60, min_gap_minutes: 5, backoff_minutes: [5, 10, 20, 30], person_retry_minutes: 60, over_budget_minutes: 60 };
  assert.deepEqual(reconnectConfig({}), d);
  assert.deepEqual(reconnectConfig({ auto_reconnect_max_per_day: 12, auto_reconnect_min_gap_minutes: 5 }), d, 'the live 0.18.44 config.json gets the new defaults');
  assert.deepEqual(reconnectConfig({ auto_reconnect_max_per_day: 0, auto_reconnect_min_gap_minutes: 1 }), d);
  assert.deepEqual(reconnectConfig({ auto_reconnect_max_per_day: 999, auto_reconnect_min_gap_minutes: 600, auto_reconnect_person_retry_minutes: 99999 }), { ...d, max_per_day: 144, min_gap_minutes: 60, person_retry_minutes: 1440 });
  assert.deepEqual(reconnectConfig({ auto_reconnect_max_per_day: '12', auto_reconnect_min_gap_minutes: null, auto_reconnect_backoff_minutes: 'x' }), d);
  assert.deepEqual(reconnectConfig({ auto_reconnect_max_per_day: 99.9, auto_reconnect_backoff_minutes: [2, 4] }), { ...d, max_per_day: 99, backoff_minutes: [2, 4] });
  assert.deepEqual(reconnectConfig({ auto_reconnect_backoff_minutes: 15 }).backoff_minutes, [15]);
  for (const bad of [[], [0], [5, 241], [1.5], Array(11).fill(5)]) assert.deepEqual(reconnectConfig({ auto_reconnect_backoff_minutes: bad }).backoff_minutes, [5, 10, 20, 30]);
});
test('a configured backoff schedule is enforced', async () => {
  const c = clock(), { g } = await make({ c, config: { auto_reconnect_backoff_minutes: [7, 45] } });
  await failOnce(g); assert.equal(g.snapshot().next_allowed_at, iso(T0 + 7 * MIN));
  c.advance(7 * MIN); await failOnce(g); assert.equal(g.snapshot().next_allowed_at, iso(T0 + 52 * MIN));
});

// ---- midnight, DST and clocks ------------------------------------------------------------------------------------
test('pacificDay and nextPacificMidnight across both 2026 DST changes', () => {
  assert.equal(pacificDay(Date.parse('2026-11-08T07:59:59Z')), '2026-11-07');
  assert.equal(pacificDay(Date.parse('2026-11-08T08:00:00Z')), '2026-11-08');
  assert.equal(nextPacificMidnight(Date.parse('2026-11-07T18:00:00Z')), Date.parse('2026-11-08T08:00:00Z'));
  assert.equal(nextPacificMidnight(Date.parse('2026-10-31T20:00:00Z')), Date.parse('2026-11-01T07:00:00Z'));
  assert.equal(pacificDay(Date.parse('2026-11-01T08:30:00Z')), '2026-11-01');
  assert.equal(pacificDay(Date.parse('2026-11-01T09:30:00Z')), '2026-11-01');
  assert.equal(nextPacificMidnight(Date.parse('2026-11-01T12:00:00Z')), Date.parse('2026-11-02T08:00:00Z'));
  assert.equal(nextPacificMidnight(Date.parse('2026-03-08T12:00:00Z')), Date.parse('2026-03-09T07:00:00Z'));
  assert.equal(nextPacificMidnight(Date.parse('2026-03-07T12:00:00Z')), Date.parse('2026-03-08T08:00:00Z'));
});
test('a failure streak and its backoff continue across Pacific midnight (no daily reset of the retries)', async () => {
  const c = clock(Date.parse('2026-11-08T07:50:00.000Z')), { g } = await make({ c }); // 23:50 PST Nov 7
  await failOnce(g); c.advance(5 * MIN); await failOnce(g); // 23:55, step 2: 10 minutes
  assert.equal(g.snapshot().next_allowed_at, '2026-11-08T08:05:00.000Z');
  c.advance(10 * MIN); // 00:05 Nov 8
  assert.equal(g.snapshot().attempts_today, 0, 'new Pacific day');
  assert.equal(g.snapshot().consecutive_failures, 2, 'the streak is not reset by midnight');
  await failOnce(g);
  assert.equal(g.snapshot().next_allowed_at, '2026-11-08T08:25:00.000Z', 'third step: 20 minutes');
});
test('cooldown spans Pacific midnight continuously while the day count rolls over', async () => {
  const c = clock(Date.parse('2026-11-08T07:58:00.000Z')), { g } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.advance(5 * MIN);
  await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.next_allowed_at === '2026-11-08T08:08:00.000Z');
  assert.equal(g.snapshot().attempts_today, 0, 'new Pacific day');
  c.advance(5 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.equal(g.snapshot().attempts_today, 1);
});
test('cooldown spans the repeated 01:00 hour on the fall-back day (UTC elapsed time, not local time)', async () => {
  const c = clock(Date.parse('2026-11-01T08:55:00.000Z')), { g } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.advance(5 * MIN);
  await assert.rejects(g.reserve('sign_in'), refusal(CODES.COOLDOWN));
  c.advance(5 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.equal(g.snapshot().attempts_today, 2, 'same Pacific day');
});
test('cooldown across the spring-forward gap uses real elapsed time', async () => {
  const c = clock(Date.parse('2026-03-08T09:55:00.000Z')), { g } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.advance(6 * MIN);
  await assert.rejects(g.reserve('sign_in'), refusal(CODES.COOLDOWN));
  c.advance(4 * MIN);
  await g.settle(await g.reserve('sign_in'), { ok: true });
});
test('Sol r2 finding 8: a fresh process after a forward wall-clock jump still honours the cooldown (boot uptime anchor)', async () => {
  const c = clock(), { g, dir } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.t.now += 60 * MIN; c.t.up += 60; c.t.mono += 60000;
  const { g: fresh } = await make({ dir, c, config: GAP10 });
  await assert.rejects(fresh.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.next_allowed_at === iso(c.t.now + 9 * MIN));
  assert.equal(fresh.snapshot().attempts_today, 1);
  c.t.up += 9 * 60; c.t.now += 9 * MIN; c.t.mono += 9 * MIN;
  await fresh.settle(await fresh.reserve('sign_in'), { ok: true });
});
test('same process: a forward wall-clock jump does not shorten the backoff (in-process monotonic)', async () => {
  const c = clock(), { g } = await make({ c });
  await failOnce(g);
  c.t.now += 3 * 60 * MIN; c.t.up += 120; c.t.mono += 120000;
  await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.auto_reconnect_reason === 'backoff');
});
test('same boot: a forward wall-clock jump across midnight does not reset the day count', async () => {
  const c = clock(Date.parse('2026-11-07T16:00:00.000Z'), 1000), { g, dir } = await make({ c, config: GAP10 }); // 08:00 PST; the 60th attempt is at 17:50 PST
  for (let i = 0; i < 60; i++) { await g.settle(await g.reserve('sign_in'), { ok: true }); c.advance(i < 59 ? 10 * MIN : 0); }
  c.t.now += 24 * 60 * MIN; c.t.up += 20 * 60; c.t.mono += 20 * MIN; // wall says tomorrow, 20 real minutes passed
  const { g: fresh } = await make({ dir, c, config: GAP10 });
  await assert.rejects(fresh.reserve('sign_in'), refusal(CODES.BUDGET));
});
test('documented limit: after a reboot the cooldown restarts from boot (uptime is a lower bound of elapsed time)', async () => {
  const c = clock(), { g, dir } = await make({ c, config: GAP10 });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  c.t.now += 2 * 60 * MIN; c.t.up = 120;
  const { g: fresh } = await make({ dir, c, config: GAP10 });
  await assert.rejects(fresh.reserve('sign_in'), refusal(CODES.COOLDOWN));
  c.t.up = 600; c.t.now += 8 * MIN;
  await fresh.settle(await fresh.reserve('sign_in'), { ok: true });
});

// ---- persistence faults and crash points ------------------------------------------------------------------------
test('state that cannot be persisted before routing refuses STATE_UNWRITABLE and records no attempt', async () => {
  for (const over of [{ open: fail('EACCES') }, { rename: fail('EPERM') }, { rename: fail('ENOSPC') }]) {
    const c = clock(), dir = await tempDir();
    const good = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic });
    const g = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs: faultFs(over) });
    await assert.rejects(g.reserve('sign_in'), refusal(CODES.UNWRITABLE));
    assert.deepEqual([g.snapshot().in_flight, g.snapshot().attempts_today, g.snapshot().last_attempt_at, g.inFlight], [false, 0, null, 0]);
    assert.equal(good.snapshot().consecutive_failures, 0);
    const left = (await fsp.readdir(dir)).filter(f => f.endsWith('.tmp'));
    assert.deepEqual(left, [], 'no orphan temp file');
  }
});
test('crash between route and settle (settle cannot write): failure in memory now, interrupted after restart', async () => {
  const c = clock(), dir = await tempDir();
  let broken = false;
  const fs = faultFs({ rename: async (a, b) => { if (broken) throw Object.assign(new Error('x'), { code: 'EIO' }); return fsp.rename(a, b); } });
  const g = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs });
  const r = await g.reserve('sign_in');
  broken = true;
  await g.settle(r, { ok: false, stop_code: 'timeout' });
  assert.equal(g.snapshot().consecutive_failures, 1, 'counted in memory');
  assert.equal((await stateOnDisk(dir)).in_flight, true, 'disk still shows the reservation');
  const { g: next } = await make({ dir, c });
  assert.equal(next.snapshot().last_failure_code, 'interrupted'); assert.equal(next.stopped, false);
  const dir2 = await tempDir(); broken = false;
  const g2 = await AutoReconnect.open({ dir: dir2, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs });
  const r2 = await g2.reserve('sign_in'); broken = true;
  await g2.settle(r2, { ok: true });
  assert.equal(g2.snapshot().consecutive_failures, 0);
  assert.equal((await make({ dir: dir2, c })).g.snapshot().last_failure_code, 'interrupted', 'an unwritten success is conservative after restart');
});
test('the state file is replaced by rename from a temp file (atomic) and stays valid after every operation', async () => {
  const renames = [], dir = await tempDir(), c = clock();
  const fs = faultFs({ rename: async (a, b) => { renames.push([path.basename(a), path.basename(b)]); return fsp.rename(a, b); } });
  const g = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs });
  const r = await g.reserve('sign_in'); assert.ok(validState(await stateOnDisk(dir)));
  await g.settle(r, { ok: false, stop_code: 'not_ready' }); assert.ok(validState(await stateOnDisk(dir)));
  await g.noteVerifiedHome(); assert.ok(validState(await stateOnDisk(dir)));
  assert.ok(renames.length >= 3 && renames.every(([a, b]) => /^auto-reconnect\.json\.\d+\.[0-9a-f-]+\.tmp$/.test(a) && b === 'auto-reconnect.json'));
});

// ---- concurrency -------------------------------------------------------------------------------------------------
test('concurrent reservations: exactly one wins; the rest are refused COOLDOWN and not counted', async () => {
  const { g } = await make();
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => g.reserve('sign_in')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.code === CODES.COOLDOWN));
  assert.equal(g.snapshot().attempts_today, 1);
  await g.settle(results.find(r => r.status === 'fulfilled').value, { ok: true });
});

// ---- verified Home, a person's Connect, person-only prompts ------------------------------------------------------
test('any verified clean Home ends the streak (no person needed), journaled; not while anything routes', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await failOnce(g); c.advance(5 * MIN);
  const r = await g.reserve('sign_in');
  assert.equal(await g.noteVerifiedHome(), false, 'a reservation in flight settles itself');
  await g.settle(r, { ok: false, stop_code: 'timeout' });
  const route = g.openRoute();
  assert.equal(await g.noteVerifiedHome(), false, 'an open route blocks it too');
  await g.closeRoute(route, { issued: false, verified: false });
  c.advance(MIN);
  assert.equal(await g.noteVerifiedHome(), true);
  const disk = await stateOnDisk(dir);
  assert.deepEqual([disk.consecutive_failures, disk.backoff_step, disk.last_reset_by, disk.last_verified_auth_at], [0, 0, 'verified_home', iso(c.t.now)]);
  assert.ok((await journal(dir)).some(j => j.event === 'reset' && j.by === 'verified_home' && j.after_failures === 2));
  assert.equal(await g.noteVerifiedHome(), false, 'nothing to end');
});
test('a person\'s Connect: verified Home resets as attended; any outcome restarts the backoff; the authority stays one request', async () => {
  const c = clock(), { g, dir } = await make({ c });
  for (let i = 0; i < 4; i++) { await failOnce(g); c.advance(31 * MIN); }
  await failOnce(g);
  assert.equal(g.snapshot().next_allowed_at, iso(c.t.now + 30 * MIN));
  const a = g.beginAttended();
  await g.noteAttendedConnect(a, { outcome: 'not_ready' });
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step, g.snapshot().next_allowed_at], [5, 0, iso(c.t.now + 5 * MIN)], 'restarted backoff: only the minimum gap remains');
  const b = g.beginAttended(); c.advance(1000);
  assert.equal(await g.clearAttended(b), true);
  const disk = await stateOnDisk(dir);
  assert.deepEqual([disk.consecutive_failures, disk.last_reset_by], [0, 'attended']);
  for (const bad of [undefined, null, true, {}, { generation: g.state.failure_generation, active: true }]) assert.equal(await g.clearAttended(bad), false);
});
test('an authority bound to an older failure generation ends; it cannot reset a failure that came after it began', async () => {
  const c = clock(), { g } = await make({ c });
  const a = g.beginAttended();
  await failOnce(g, 'timeout');
  assert.equal(await g.clearAttended(a), false);
  assert.equal(g.snapshot().consecutive_failures, 1);
});
test('attended authority: one routing pass, ended by endAttended, and at most ten minutes', async () => {
  const c = clock(), { g } = await make({ c });
  const a = g.beginAttended();
  assert.equal(g.claimAttendedPass(a), true); assert.equal(g.claimAttendedPass(a), false, 'a new pass needs a new click');
  g.endAttended(a); assert.equal(g.attendedActive(a), false); assert.equal(await g.clearAttended(a), false);
  const b = g.beginAttended();
  c.advance(ATTENDED_MAX_MS - 1000); assert.equal(g.attendedActive(b), true);
  c.advance(2000); assert.equal(g.attendedActive(b), false); assert.equal(g.claimAttendedPass(b), false);
  const d = g.beginAttended(); c.t.now += ATTENDED_MAX_MS + 1000;
  assert.equal(g.attendedActive(d), false);
});
test('a late success inside a revoked generation is not success', async () => {
  const c = clock(), { g } = await make({ c });
  const r = await g.reserve('sign_in');
  await g.latch('mfa_required', 'propagation');
  await g.settle(r, { ok: true });
  assert.equal(g.snapshot().last_outcome, 'failed', 'a failure elsewhere during the attempt dominates its late success');
  assert.equal(g.snapshot().consecutive_failures, 2);
});
test('no retry storm while a verification prompt may be waiting: watch-only, durable across restart, one alert, ended by Home', async () => {
  const c = clock(), { g, dir, alerts } = await make({ c });
  await failOnce(g, 'mfa_required');
  const s = g.snapshot();
  assert.deepEqual([s.needs_person, s.person_needed, s.next_allowed_at, s.stopped], [true, 'mfa_required', null, false]);
  for (const hours of [1, 6, 30]) {
    c.t.now = T0 + hours * 3600000; c.t.up = 500000 + hours * 3600; c.t.mono = 1000 + hours * 3600000;
    await assert.rejects(g.reserve('sign_in'), refusal(CODES.VERIFICATION));
    await assert.rejects(explicitRequest(() => g.reserve('sign_in')), refusal(CODES.VERIFICATION), 'an explicit Connect does not send another prompt either');
  }
  assert.equal(g.snapshot().attempts_today, 0, 'no attempt in any of those days');
  const { g: next } = await make({ dir, c });
  await assert.rejects(next.reserve('sign_in'), refusal(CODES.VERIFICATION), 'a restart does not start a prompt-sending attempt');
  assert.deepEqual(alerts.map(a => [a.event, a.kind, a.code]), [['auto_reconnect_needs_person', 'sign_in_needs_person', 'mfa_required']]);
  assert.equal(await next.noteVerifiedHome(), true);
  assert.equal(next.check(), null, 'Home verified: retries resume');
});
for (const code of ['credentials_required', 'identifier_required', 'account_prompt']) {
  test(`person-only prompt ${code}: retried at most once an hour (no prompt is sent), explicit Connect is not refused`, async () => {
    const c = clock(), { g, alerts } = await make({ c });
    await failOnce(g, code);
    assert.equal(g.snapshot().next_allowed_at, iso(T0 + 60 * MIN));
    assert.equal(g.snapshot().needs_person, true);
    c.advance(30 * MIN);
    await assert.rejects(g.reserve('sign_in'), e => refusal(CODES.COOLDOWN)(e) && e.auto_reconnect_reason === 'person_needed');
    await explicitRequest(async () => g.settle(await g.reserve('sign_in'), { ok: false, stop_code: code }));
    assert.equal(g.snapshot().attempts_today, 2);
    assert.equal(alerts.filter(a => a.event === 'auto_reconnect_needs_person').length, 1, 'one alert line for the prompt');
    assert.ok(PERSON_CODES.has(code));
  });
}
test('an explicit Connect is never refused because of an earlier failure: no backoff, no budget; the minimum gap stays', async () => {
  const c = clock(), { g } = await make({ c });
  for (let i = 0; i < 5; i++) { await failOnce(g); c.advance(Date.parse(g.snapshot().next_allowed_at) - c.t.now); }
  await failOnce(g);
  await assert.rejects(g.reserve('sign_in'), refusal(CODES.COOLDOWN));
  await assert.rejects(explicitRequest(() => g.reserve('sign_in')), e => refusal(CODES.COOLDOWN)(e) && e.auto_reconnect_reason === 'gap', 'within the minimum gap');
  c.advance(5 * MIN);
  assert.equal(g.check('sign_in', { explicit: true }), null);
  await explicitRequest(async () => g.settle(await g.reserve('sign_in'), { ok: true }));
  assert.equal(g.snapshot().consecutive_failures, 0);
});

// ---- propagation routes -------------------------------------------------------------------------------------------
const ACT = async cap => { const stop = await cap.prepare(); if (stop) return stop; cap.issued(); return null; };
test('propagation: a route that issues no action is not an attempt, writes nothing and records no failure', async () => {
  const { g, dir } = await make(), runner = { autoReconnect: g };
  for (const reason of ['timeout', 'task_closed', 'mfa_required']) {
    const r = await gateRoute(runner, { propagate: true, instrumented: true }, async () => ({ ready: false, reason }));
    assert.equal(r.reason, reason);
  }
  assert.equal(g.snapshot().consecutive_failures, 0);
  await assert.rejects(stateOnDisk(dir), e => e.code === 'ENOENT', 'no state written');
  assert.equal(g.snapshot().in_flight, false);
});
test('propagation: the in-flight marker is durable before the first action and is not charged to the budget', async () => {
  const { g, dir } = await make(), runner = { autoReconnect: g };
  let during;
  const r = await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); during = await stateOnDisk(dir); return { ready: true, reason: 'authenticated' }; });
  assert.equal(r.ready, true);
  assert.deepEqual([during.in_flight, during.in_flight_source, during.attempts_day, during.last_attempt_at], [true, 'propagation', 0, null]);
  const after = await stateOnDisk(dir);
  assert.deepEqual([after.in_flight, after.last_outcome, g.snapshot().attempts_today, g.check()], [false, 'ok', 0, null]);
  for (let i = 0; i < 20; i++) await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); return { ready: true, reason: 'authenticated' }; });
  assert.equal(g.snapshot().attempts_today, 0); assert.equal(g.check(), null, 'no cooldown either');
});
for (const reason of ['timeout', 'popup_limit', 'bootstrap_unavailable', 'task_closed', 'ownership_changed', 'identifier_changed', 'mfa_required', 'credentials_required', 'account_prompt']) {
  test(`propagation: after an action, ${reason} is a failure and the next propagation action waits for the retry`, async () => {
    const c = clock(), { g } = await make({ c }), runner = { autoReconnect: g };
    await g.settle(await g.reserve('sign_in'), { ok: true });
    await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); return { ready: false, reason }; });
    // A Netsmart ID prompt seen by propagation (no ID hash) is session_expired, not a person-needed identifier_required.
    const code = REASON_STOP_CODES[reason] === 'identifier_required' ? 'session_expired' : REASON_STOP_CODES[reason];
    assert.equal(g.stopped, false); assert.equal(g.snapshot().last_failure_code, code); assert.equal(g.snapshot().in_flight, false);
    let clicked = 0;
    const expected = reason === 'mfa_required' ? CODES.VERIFICATION : CODES.COOLDOWN;
    await assert.rejects(gateRoute(runner, { propagate: true, instrumented: true }, async cap => { const stop = await cap.prepare(); if (stop) return { ready: false, reason: stop }; clicked++; return { ready: true }; }), refusal(expected));
    assert.equal(clicked, 0);
  });
}
test('propagation: an exception after an action is a failure; before any action it is not', async () => {
  const { g } = await make(), runner = { autoReconnect: g };
  await assert.rejects(gateRoute(runner, { propagate: true, instrumented: true }, async () => { throw new Error('before'); }), /before/);
  assert.equal(g.snapshot().consecutive_failures, 0);
  await assert.rejects(gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); throw new Error('after'); }), /after/);
  assert.equal(g.snapshot().last_failure_code, 'exception'); assert.equal(g.snapshot().consecutive_failures, 1);
});
test('propagation: authenticated but not clean after an action is not verified success', async () => {
  const { g } = await make(), runner = { autoReconnect: g };
  await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); return { ready: true, reason: 'authenticated', clean: false }; });
  assert.equal(g.snapshot().last_failure_code, 'not_ready');
});
test('propagation: a crash after the marker counts interrupted on the next load', async () => {
  const c = clock(), { g, dir } = await make({ c });
  const route = g.openRoute();
  assert.equal(await g.prepareRoute(route), null);
  c.advance(MIN);
  const { g: next } = await make({ dir, c });
  assert.equal(next.snapshot().last_failure_code, 'interrupted'); assert.equal(next.stopped, false);
});
test('propagation: if the marker cannot be persisted nothing acts and the refusal is STATE_UNWRITABLE', async () => {
  const { g } = await make({ fs: faultFs({ rename: fail('EIO') }) }), runner = { autoReconnect: g };
  let acted = 0;
  await assert.rejects(gateRoute(runner, { propagate: true, instrumented: true }, async cap => { const stop = await cap.prepare(); if (stop) return { ready: false, reason: stop }; acted++; return { ready: true }; }), refusal(CODES.UNWRITABLE));
  assert.equal(acted, 0); assert.equal(g.snapshot().consecutive_failures, 0); assert.equal(g.snapshot().in_flight, false); assert.equal(g.inFlight, 0);
});
test('propagation: a failure whose write fails is not lost, because the marker on disk counts it on the next load', async () => {
  const c = clock(), dir = await tempDir();
  let broken = false;
  const fs = faultFs({ rename: async (a, b) => { if (broken) throw Object.assign(new Error('x'), { code: 'EIO' }); return fsp.rename(a, b); } });
  const g = await AutoReconnect.open({ dir, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs }), runner = { autoReconnect: g };
  await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); broken = true; return { ready: false, reason: 'timeout' }; });
  assert.equal(g.snapshot().consecutive_failures, 1, 'in memory now');
  assert.equal((await stateOnDisk(dir)).in_flight, true, 'the marker stays on disk');
  const { g: next } = await make({ dir, c });
  assert.equal(next.snapshot().last_failure_code, 'interrupted');
});
test('propagation: parallel routes share tracking; the first failure revokes the other before its next action; no reset meanwhile', async () => {
  const c = clock(), { g } = await make({ c }), runner = { autoReconnect: g };
  let release, entered, second;
  const started = new Promise(r => entered = r), wait = new Promise(r => release = r);
  const pending = gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); entered(); await wait; second = await cap.prepare(); return { ready: true, reason: 'authenticated' }; });
  await started;
  await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); return { ready: false, reason: 'timeout' }; });
  assert.equal(g.snapshot().consecutive_failures, 1); assert.equal(g.snapshot().in_flight, true, 'the other route is still tracked');
  assert.equal(await g.noteVerifiedHome(), false, 'cannot reset while a route is pending');
  release(); await pending;
  assert.equal(second, 'latched');
  assert.equal(g.snapshot().in_flight, false);
});
test('stop codes map every bootstrapTaskSession reason, exceptions and not-ready outcomes', async () => {
  const auth = await readFile(new URL('./auth.mjs', import.meta.url), 'utf8');
  const reasons = new Set([...auth.matchAll(/(?:reason|challenge)\s*=\s*'([a-z_]+)'/g)].map(m => m[1]));
  for (const r of reasons) if (r !== 'authenticated') assert.ok(Object.hasOwn(REASON_STOP_CODES, r), `auth.mjs reason ${r} has a failure code`);
  for (const code of Object.values(REASON_STOP_CODES)) assert.ok(STOP_CODES.has(code));
  for (const code of PERSON_CODES) assert.ok(STOP_CODES.has(code));
  assert.equal(stopCodeFor('mfa_required'), 'mfa_required');
  assert.equal(stopCodeFor('bootstrap_unavailable'), 'exception');
  assert.equal(stopCodeFor('never_seen_before'), 'unknown');
  assert.equal(stopCodeFor(null, new Error('boom')), 'exception');
  assert.equal(stopCodeFor(null, new ReportError('SESSION_REUSE_UNAVAILABLE', 'x', 409)), 'not_ready');
  assert.equal(stopCodeFor('authenticated'), 'not_ready');
  assert.equal(stopCodeFor(null), 'not_ready');
});
test('journal and state are value-free: enums, booleans, counts and ISO times only', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await g.settle(await g.reserve('sign_in'), { ok: true }); c.advance(MIN);
  await assert.rejects(g.reserve('verification'));
  c.advance(10 * MIN); await g.settle(await g.reserve('session_reuse_cold'), { ok: false, stop_code: 'credentials_required' });
  for (let i = 0; i < 3; i++) { c.advance(61 * MIN); await failOnce(g, 'timeout'); }
  await g.noteAttendedConnect(g.beginAttended(), { outcome: 'not_ready' });
  c.advance(3 * MIN); await g.clearAttended(g.beginAttended());
  const allowed = new Set(['at', 'event', 'result', 'source', 'attempts_today', 'outcome', 'persisted', 'code', 'op', 'explicit', 'consecutive_failures', 'person_needed', 'next_allowed_at', 'by', 'after_failures', 'last_failure_code', 'routed', 'cleared', 'failure_generation']);
  for (const line of await journal(dir)) for (const [k, v] of Object.entries(line)) {
    assert.ok(allowed.has(k), `journal key ${k}`);
    assert.ok(v === null || typeof v === 'boolean' || Number.isSafeInteger(v) || (typeof v === 'string' && (/^[A-Za-z_]+$/.test(v) || /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v))), `journal value ${k}=${v}`);
  }
  const disk = await stateOnDisk(dir); assert.equal(validState(disk), true);
  for (const [k, v] of Object.entries(disk)) assert.ok(v === null || typeof v === 'boolean' || typeof v === 'number' || /^[A-Za-z_]+$/.test(v) || /^\d{4}-\d\d-\d\d(T[\d:.]+Z)?$/.test(v), `state ${k}`);
});
test('refusals are journaled once per minute per code and source (no flood from pollers)', async () => {
  const c = clock(), { g, dir } = await make({ c });
  await failOnce(g);
  for (let i = 0; i < 5; i++) await assert.rejects(g.reserve('sign_in'));
  await assert.rejects(g.reserve('verification', { quiet: false }));
  assert.equal((await journal(dir)).filter(j => j.event === 'refuse').length, 2);
});

// ---- routing scopes and the choke point --------------------------------------------------------------------------
test('routingAttempt: reserve before routing, settle before returning, verify decides the outcome', async () => {
  const { g } = await make();
  const runner = { autoReconnect: g };
  let sawInFlight;
  const out = await routingAttempt(runner, { source: 'sign_in', verify: async r => r === 'home' }, async () => { sawInFlight = g.snapshot().in_flight; return 'home'; });
  assert.equal(out, 'home'); assert.equal(sawInFlight, true);
  assert.equal(g.snapshot().in_flight, false, 'settled before routingAttempt returned'); assert.equal(g.snapshot().last_outcome, 'ok');
});
test('routingAttempt: an exception counts exception once and rethrows; a challenge reason recorded in scope becomes the code', async () => {
  const c = clock(), { g } = await make({ c }), runner = { autoReconnect: g };
  await assert.rejects(routingAttempt(runner, { source: 'sign_in' }, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(g.snapshot().last_failure_code, 'exception'); assert.equal(g.snapshot().consecutive_failures, 1, 'one attempt, one failure');
  const { g: g2 } = await make(), r2 = { autoReconnect: g2 };
  const raw = gatedBootstrap(r2, async () => ({ ready: false, reason: 'account_prompt', popups: [], diagnostics: {} }));
  await routingAttempt(r2, { source: 'sign_in', verify: async () => false }, () => raw({}, () => false, {}));
  assert.equal(g2.snapshot().last_failure_code, 'account_prompt'); assert.equal(g2.snapshot().consecutive_failures, 1);
});
test('gateRoute: an unscoped route (a future caller that forgot its scope) is reserved, budgeted and retried on schedule', async () => {
  const c = clock(), { g } = await make({ c }), runner = { autoReconnect: g };
  let calls = 0;
  const route = gatedBootstrap(runner, async () => { calls++; return { ready: false, reason: 'timeout', popups: [], diagnostics: {} }; });
  const r = await route({}, () => false, {});
  assert.equal(r.reason, 'timeout'); assert.equal(calls, 1);
  assert.equal(g.snapshot().last_failure_code, 'timeout'); assert.equal(g.snapshot().attempts_today, 1);
  await assert.rejects(route({}, () => false, {}), refusal(CODES.COOLDOWN)); assert.equal(calls, 1);
  c.advance(5 * MIN);
  await route({}, () => false, {}); assert.equal(calls, 2, 'retried after the backoff');
});
test('gateRoute: a propagation callee that cannot report actions is assumed to act: budget-free, a failure on any non-success, refused in the wait', async () => {
  const { g } = await make(), runner = { autoReconnect: g };
  let reason = 'authenticated', calls = 0;
  const route = gatedBootstrap(runner, async () => { calls++; return { ready: reason === 'authenticated', reason, popups: [], diagnostics: {} }; });
  await g.settle(await g.reserve('sign_in'), { ok: true });
  for (let i = 0; i < 20; i++) assert.equal((await route({}, () => true, { propagate: true })).ready, true);
  assert.equal(g.snapshot().attempts_today, 1, 'propagation is not budgeted');
  reason = 'timeout'; await route({}, () => false, { propagate: true });
  assert.equal(g.snapshot().last_failure_code, 'timeout');
  const before = calls;
  await assert.rejects(route({}, () => true, { propagate: true }), refusal(CODES.COOLDOWN));
  assert.equal(calls, before);
});
test('gateRoute: nested routing inside one reservation does not reserve again; attended scope bypasses the wait and budget', async () => {
  const c = clock(), { g } = await make({ c }), runner = { autoReconnect: g };
  const route = gatedBootstrap(runner, async () => ({ ready: true, reason: 'authenticated', popups: [], diagnostics: {} }));
  await routingAttempt(runner, { source: 'sign_in', verify: async () => true }, async () => { await route({}, () => true, {}); await route({}, () => true, {}); });
  assert.equal(g.snapshot().attempts_today, 1);
  c.advance(5 * MIN); await failOnce(g, 'mfa_required');
  let attendedCalls = 0;
  await routingAttempt(runner, { attended: g.beginAttended(), source: 'sign_in' }, async () => { assert.equal(routingScope().mode, 'attended'); await route({}, () => true, {}); attendedCalls++; });
  assert.equal(attendedCalls, 1); assert.equal(g.snapshot().attempts_today, 2, 'attended is not budgeted');
  assert.equal(g.snapshot().needs_person, true, 'attended routing alone does not reset; verified Home does');
});
test('quiet routingAttempt returns REFUSED without journaling (observe-only callers)', async () => {
  const { g, dir } = await make(), runner = { autoReconnect: g };
  await failOnce(g);
  let ran = false;
  assert.equal(await routingAttempt(runner, { source: 'verification', quiet: true }, async () => { ran = true; }), REFUSED);
  assert.equal(ran, false);
  assert.equal((await journal(dir)).filter(j => j.event === 'refuse').length, 0);
});
test('the process-wide guard gates a runner without its own guard; with no guard at all routing is refused', async () => {
  const { g } = await make();
  const uninstall = installAutoReconnect(g);
  try {
    await failOnce(g);
    const route = gatedBootstrap({}, async () => ({ ready: true }));
    await assert.rejects(route({}, () => true, {}), refusal(CODES.COOLDOWN));
  } finally { uninstall(); }
  let called = 0;
  await assert.rejects(gatedBootstrap({}, async () => { called++; return { ready: true }; })({}, () => true, {}), refusal(CODES.STOPPED));
  assert.equal(called, 0);
});
