// Auth area, part 1: the auto-reconnect guard (auto-reconnect.mjs). Implicit invariants, proved or refuted against the
// REAL AutoReconnect class with an in-memory fs and injected clocks (proof-auth-support.mjs). No browser, no network.
// Deep run: PCNX_PROOF_DEPTH=6 PCNX_PROP_RUNS=20000 PCNX_PROP_SEED=random node --test proof-auth-reconnect.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, explore, exploreReplay, product } from './prop.mjs';
import {
  AutoReconnect, CODES, REFUSAL_CODES, PERSON_STATUS_MESSAGES, REASON_STOP_CODES, STOP_CODES, PERSON_CODES, WATCH_ONLY_CODES, SOURCES, PROPAGATION_CODE_MAP,
  RECONNECT_DEFAULTS, reconnectConfig, validState, validStateV1, freshState, migrateV1, refusalError, isRefusal, stopCodeFor,
  explicitRequest, pacificDay, nextPacificMidnight, routingAttempt, gateRoute, noteRoutingFailure, routingScope, REFUSED,
} from './auto-reconnect.mjs';
import { memFs, fakeClock, openGuard, observeGuard, stateFile, journalFile, journalLines, MIN, T0, rel } from './proof-auth-support.mjs';

const DEPTH = Math.max(1, Number(process.env.PCNX_PROOF_DEPTH ?? 4) || 4);
const iso = ms => new Date(ms).toISOString();
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// ---- the exploration harness --------------------------------------------------------------------------------------
// One harness = one process lifetime chain over a shared in-memory disk. Actions:
//   reserve / explicit  unattended reservation (explicit = an explicit Connect request), kept open until settled
//   ok / fail:<code>    settle the open reservation (no-op without one)
//   home                noteVerifiedHome()
//   tick5 / tick31      real time passes (wall, uptime and monotonic together)
//   back                the wall clock alone moves back 10 minutes (NTP correction)
//   restart             the process dies (open reservations are lost) and a new guard loads the same disk
//   fsdown / fsup       state writes start / stop failing
//   route               a propagation route (new tab/worker) opens and prepares its first action; kept open if allowed
//   routeOk / routeFail close the oldest open route after an issued action, verified / failed (identifier prompt)
const ACTIONS = ['reserve', 'explicit', 'ok', 'fail:timeout', 'fail:mfa_required', 'fail:credentials_required', 'home', 'tick5', 'tick31', 'back', 'restart', 'fsdown', 'fsup', 'route', 'routeOk', 'routeFail'];
// Journal and alert vocabulary: anything outside it (page text, a URL, a credential) is a leak.
const EVENTS = new Set(['load', 'reserve', 'outcome', 'failure', 'reset', 'refuse', 'persist_failed', 'clock_skew', 'backoff_restart', 'attended_connect']);
const VOCAB = new Set([...EVENTS, ...STOP_CODES, ...REFUSAL_CODES, ...SOURCES, 'fresh', 'migrated', 'retrying', 'ok', 'failure', 'failed', 'no_action', 'success', 'verified_home', 'attended',
  'reserve', 'settle', 'load', 'reset', 'backoff_restart', 'auto_reconnect_needs_person', 'auto_reconnect_failing', 'auto_reconnect_recovered', 'sign_in_needs_person', 'sign_in_retrying', 'reconnected', 'not_ready']);
const JOURNAL_KEYS = new Set(['at', 'event', 'result', 'code', 'source', 'consecutive_failures', 'person_needed', 'next_allowed_at', 'persisted', 'op', 'attempts_today', 'explicit', 'outcome', 'by', 'after_failures', 'last_failure_code', 'routed', 'cleared', 'failure_generation']);
const ALERT_KEYS = new Set(['event', 'kind', 'code', 'since', 'report']);
function leak(record, keys) {
  for (const [k, v] of Object.entries(record)) {
    if (!keys.has(k)) return `unknown key ${k}`;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) continue;
    if (typeof v === 'string' && (VOCAB.has(v) || ISO_RE.test(v))) continue;
    return `value outside the fixed vocabulary at ${k}`;
  }
  return null;
}

async function makeHarness() {
  const fs = memFs(), c = fakeClock(), alerts = [];
  return { fs, c, alerts, g: await openGuard({ fs, c, alerts }), open: [], routes: [], lastReserveTruth: null, viol: null, journalSeen: 0, alertsSeen: 0, personClears: [] };
}
const gapMs = RECONNECT_DEFAULTS.min_gap_minutes * MIN;
async function perform(h, a) {
  const before = h.g.state?.person_needed ?? null;
  const v = m => { h.viol ??= m; };
  if (a === 'reserve' || a === 'explicit') {
    const watch = WATCH_ONLY_CODES.has(before), hadOpen = h.open.length > 0;
    try {
      const r = await (a === 'explicit' ? explicitRequest(() => h.g.reserve('sign_in')) : h.g.reserve('sign_in'));
      if (watch) v('an attempt was reserved while a verification prompt may be waiting');
      if (hadOpen) v('two unattended reservations open at once');
      if (h.lastReserveTruth !== null && h.c.t.truth - h.lastReserveTruth < gapMs) v('two attempts closer than the minimum gap');
      h.lastReserveTruth = h.c.t.truth; h.open.push(r);
    } catch (e) { if (!isRefusal(e)) v('reserve threw something other than a clean refusal'); }
  } else if (a === 'ok' || a.startsWith('fail:')) {
    const r = h.open.shift();
    if (r) await h.g.settle(r, a === 'ok' ? { ok: true } : { ok: false, stop_code: a.slice(5) });
  } else if (a === 'route') {
    const watch = WATCH_ONLY_CODES.has(before), route = h.g.openRoute(), stop = await h.g.prepareRoute(route);
    if (stop === null) { if (watch) v('a propagation route acted while a verification prompt may be waiting'); h.routes.push(route); }
    else await h.g.closeRoute(route, { issued: false, verified: false });
  } else if (a === 'routeOk' || a === 'routeFail') {
    const r = h.routes.shift();
    if (r) await h.g.closeRoute(r, a === 'routeOk' ? { issued: true, verified: true } : { issued: true, verified: false, stop_code: 'identifier_required' });
  } else if (a === 'home') await h.g.noteVerifiedHome();
  else if (a === 'tick5') h.c.advance(5 * MIN);
  else if (a === 'tick31') h.c.advance(31 * MIN);
  else if (a === 'back') h.c.t.wall -= 10 * MIN;
  else if (a === 'restart') { h.c.restartProcess(); h.open = []; h.routes = []; h.g = await openGuard({ fs: h.fs, c: h.c, alerts: h.alerts }); }
  else if (a === 'fsdown') h.fs.failWrites = true;
  else if (a === 'fsup') h.fs.failWrites = false;
  const after = h.g.state?.person_needed ?? null;
  if (before !== null && after !== before) h.personClears.push({ action: a, from: before, to: after });
  // Every new journal line and alert must be value-free.
  const lines = journalLines(h.fs);
  for (const l of lines.slice(h.journalSeen)) { const bad = leak(l, JOURNAL_KEYS); if (bad) v('journal: ' + bad); }
  h.journalSeen = lines.length;
  for (const al of h.alerts.slice(h.alertsSeen)) { const bad = leak(al, ALERT_KEYS); if (bad) v('alert: ' + bad); }
  h.alertsSeen = h.alerts.length;
}
function observe(h) {
  let disk = null;
  if (h.fs.files.has(stateFile)) { try { const d = JSON.parse(h.fs.files.get(stateFile)); disk = validState(d) ? observeGuard({ state: d, inFlight: 0, routesOpen: 0, lastAttemptMono: null, lastFailureMono: null }, h.c) : 'INVALID'; } catch { disk = 'UNPARSEABLE'; } }
  return observeGuard(h.g, h.c, {
    memValid: validState(h.g.state), disk, open: h.open.length, openRoutes: h.routes.length, fsdown: h.fs.failWrites, viol: h.viol,
    sinceReserve: h.lastReserveTruth === null ? null : rel(h.c.t.truth, h.lastReserveTruth),
  });
}
const sameStateInvariant = o => {
  if (o.viol) return o.viol;
  if (!o.memValid) return 'in-memory state is not a valid version-2 state';
  if (o.disk === 'INVALID' || o.disk === 'UNPARSEABLE') return 'the state file on disk is not a valid version-2 state';
  if (o.step > o.cf) return 'backoff_step exceeds consecutive_failures';
  if (o.cf === 0 && o.person !== null) return 'a person-needed wait without a failure streak';
  if (o.open > 1) return 'more than one open reservation';
  if (o.mem_in_flight !== o.open + o.openRoutes) return 'in-flight count differs from open reservations plus durable routes';
  if (o.routes !== o.openRoutes) return 'open route count differs';
  if (o.in_flight !== (o.mem_in_flight > 0) && !o.fsdown && o.disk !== null) return 'in_flight flag differs from the in-flight count';
  return true;
};
const run = (actions, invariant, maxDepth = DEPTH) => exploreReplay({
  make: makeHarness, perform, observe, actions: () => actions, invariant, maxDepth, maxStates: 400000,
});

// INV-AUTH-01..06 are checked together on one exploration (one state space, several invariants).
// Domain: every sequence of the 16 actions above up to DEPTH (default 4; deep run 6), default config, from an empty
// disk at T0. Merged states have the same observation (all state fields, timestamps relative to the wall clock and
// bucketed beyond 61 minutes, in-memory counters, the disk state and the open reservation count). Bucketing is sound
// for these depths: every wait in the default config is <= 60 minutes, and no path is long enough to reach the day
// budget (60) or a Pacific day rollover (T0 is 10:00 Pacific; the longest path adds < 4 hours).
test('INV-AUTH-01 INV-AUTH-02 INV-AUTH-03 INV-AUTH-04 INV-AUTH-05 INV-AUTH-06 | PROVED-BOUNDED | the guard keeps a valid versioned state in memory and on disk, never reserves or lets a propagation route act while a verification prompt may be waiting, never has two unattended attempts open, keeps its in-flight count equal to open reservations plus durable routes, keeps the minimum gap between attempts in real time even when the wall clock moves back or the process restarts, keeps backoff_step <= consecutive_failures, and journals/alerts only fixed-vocabulary values', async () => {
  const r = await run(ACTIONS, sameStateInvariant);
  console.log(`[INV-AUTH-01..06] depth ${DEPTH}: ${r.states} states, ${r.transitions} transitions, complete=${r.complete}`);
  assert.equal(r.counterexample, null, r.counterexample && `${r.counterexample.reason} after ${JSON.stringify(r.counterexample.path)}`);
  assert.equal(r.complete, true);
});

// ---- needs_person is never cleared without evidence ---------------------------------------------------------------
// Evidence that a person-needed wait is over: a verified sign-in (settle ok, noteVerifiedHome) or a fresh attempt's own
// outcome (settle fail). A restart, the clock, a refused reservation or a write failure is not evidence.
const EVIDENCE = new Set(['ok', 'fail:timeout', 'fail:mfa_required', 'fail:credentials_required', 'home', 'routeOk', 'routeFail']);
const personInvariant = (o, ctx) => o.viol ?? (o.clearedWithoutEvidence ? `person_needed cleared by ${o.clearedWithoutEvidence}` : true);
// unwritten: a restart that drops a wait the state file never held (every write since the person failure failed) is
// the part of DEFECT-AUTH-01 that is still open; with allowUnwritten it is set aside so the rest can be proved.
const trackedPerform = allowUnwritten => async (h, a) => {
  let diskPerson = null;
  const memPerson = h.g.state?.person_needed ?? null;
  if (a === 'restart' && h.fs.files.has(stateFile)) { try { diskPerson = JSON.parse(h.fs.files.get(stateFile)).person_needed ?? null; } catch { diskPerson = null; } }
  const seen = h.personClears.length;
  await perform(h, a);
  const fresh = h.personClears.slice(seen);
  if (allowUnwritten && a === 'restart' && diskPerson !== memPerson) h.personClears.splice(seen, fresh.length);
  const bad = h.personClears.find(x => !EVIDENCE.has(x.action));
  if (bad) h.clearedWithoutEvidence ??= `${bad.action} (${bad.from} -> ${bad.to})`;
};
const explorePerson = allowUnwritten => exploreReplay({ make: makeHarness, perform: trackedPerform(allowUnwritten), observe: h => ({ ...observe(h), clearedWithoutEvidence: h.clearedWithoutEvidence ?? null }), actions: () => ACTIONS, invariant: personInvariant, maxDepth: DEPTH, maxStates: 400000 });
test('INV-AUTH-07 | PROVED-BOUNDED, fixed Dec 3 2026 (DEFECT-AUTH-01) | a person-needed wait (needs_person) is cleared only by evidence: a verified sign-in or a new attempt\'s own outcome; never by the clock, a restart, a refused reservation or a write failure (except a restart after every write since the person failure failed, the part still open below)', async () => {
  const r = await explorePerson(true);
  console.log(`[INV-AUTH-07] depth ${DEPTH}: ${r.states} states, ${r.transitions} transitions, complete=${r.complete}`);
  assert.equal(r.counterexample, null, r.counterexample && `${r.counterexample.reason} after ${JSON.stringify(r.counterexample.path)}`);
  assert.equal(r.complete, true);
});
test('INV-AUTH-07 | COUNTEREXAMPLE (part still open) | a person-needed wait whose state write failed survives a restart', { todo: 'DEFECT-AUTH-01' }, async () => {
  const r = await explorePerson(false);
  assert.equal(r.counterexample, null, r.counterexample && `${r.counterexample.reason} after ${JSON.stringify(r.counterexample.path)}`);
});
// Pin (a) was the wrong behaviour on the first minimal reproduction found by the exploration above; it now asserts the fix.
test('DEFECT-AUTH-01 pin (a), fixed Dec 3 2026 | a wall clock moved back > 2 minutes records clock_invalid but keeps the watch-only mfa_required wait: no unattended or explicit attempt 10 minutes later, until a verified Home', async () => {
  const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
  await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'mfa_required' });
  assert.equal(g.snapshot().needs_person, true);
  assert.equal(g.check('sign_in')?.code, CODES.VERIFICATION, 'watch-only before the clock moves');
  c.t.wall -= 10 * MIN; // NTP correction; no person did anything
  assert.equal(g.check('sign_in')?.code, CODES.VERIFICATION);
  assert.equal(g.snapshot().person_needed, 'mfa_required', 'the mfa wait is kept');
  assert.ok(Date.parse(g.snapshot().person_needed_since) <= c.t.wall, 'its start is re-anchored with every other stored time, never in the future');
  assert.equal(g.snapshot().last_failure_code, 'clock_invalid');
  assert.equal(g.statusMessage(), PERSON_STATUS_MESSAGES.mfa_required);
  c.advance(10 * MIN);
  await assert.rejects(g.reserve('sign_in'), e => isRefusal(e) && e.code === CODES.VERIFICATION);
  await assert.rejects(explicitRequest(() => g.reserve('sign_in')), e => isRefusal(e) && e.code === CODES.VERIFICATION);
  assert.equal(await g.noteVerifiedHome(), true, 'a verified Home still ends it');
  assert.equal(g.snapshot().needs_person, false);
  assert.equal(g.check('sign_in'), null);
});
// Pin (b) is the part still open: the person failure never reached the state file, so the next process cannot know it.
test('DEFECT-AUTH-01 pin (b), still open | an mfa_required settle whose write fails, then a restart, loads as interrupted with no person-needed wait', async () => {
  const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
  const r = await g.reserve('sign_in');
  fs.failWrites = true;
  await g.settle(r, { ok: false, stop_code: 'mfa_required' });
  assert.equal(g.snapshot().person_needed, 'mfa_required');
  fs.failWrites = false; c.advance(MIN); c.restartProcess();
  const g2 = await openGuard({ fs, c });
  assert.equal(g2.snapshot().last_failure_code, 'interrupted');
  assert.equal(g2.snapshot().person_needed, null, 'CURRENT BEHAVIOUR: watch-only wait lost across the restart');
  c.advance(5 * MIN);
  assert.equal(g2.check('sign_in'), null, 'an unattended attempt is allowed 5 minutes later');
});

// ---- versioned state file: unknown or newer versions are refused, never misread ----------------------------------
// Argument: validStateV1 requires s.version === 1 (auto-reconnect.mjs:172) and validState requires s.version === 2
// (auto-reconnect.mjs:179); load() adopts the parsed object only when one of them holds (:345-352), otherwise it
// starts from freshState + one state_invalid failure and preserves the raw bytes in auto-reconnect.json.invalid-<now>
// (:346-350). Cross-check: any otherwise-valid state with any other version value (number, string, null, missing).
test('INV-AUTH-08 | PROVED-BY-ARGUMENT | a state file with any version other than 1 or 2 is refused: nothing from it is adopted, the raw file is preserved, and it counts as exactly one state_invalid failure', async () => {
  const otherVersion = fc.oneof(fc.integer().filter(n => n !== 1 && n !== 2), fc.constantFrom('2', '1', 2.5, 3, 99, null, true, [], {}), fc.double().filter(n => n !== 1 && n !== 2));
  await fc.assert(fc.asyncProperty(otherVersion, fc.boolean(), fc.integer({ min: 0, max: 50 }), async (version, drop, attempts) => {
    const fs = memFs(), c = fakeClock();
    const body = { ...freshState(T0 - MIN), day: pacificDay(T0), attempts_day: attempts, last_attempt_at: iso(T0 - MIN), last_attempt_uptime_s: 1, version };
    if (drop) delete body.version;
    const raw = JSON.stringify(body);
    fs.files.set(stateFile, raw);
    const g = await openGuard({ fs, c });
    const s = g.snapshot();
    assert.equal(s.version, 2); assert.equal(s.consecutive_failures, 1); assert.equal(s.last_failure_code, 'state_invalid');
    assert.equal(s.attempts_today, 0, 'the refused file\'s attempt count is not adopted');
    assert.equal([...fs.files.entries()].filter(([k, v]) => k.startsWith(stateFile + '.invalid-') && v === raw).length, 1);
    assert.equal(validState(JSON.parse(fs.files.get(stateFile))), true);
  }), { numRuns: Math.min(300, Number(process.env.PCNX_PROP_RUNS ?? 200)) });
});
// Argument: validState is a conjunction of checks on exactly the 22 KEYS (exactKeys, :170) with per-key types; any
// extra key, missing key or wrong type returns false. Cross-check: a random single-key corruption of a valid state.
test('INV-AUTH-09 | TESTED | validState accepts a version-2 state only with exactly the known keys: adding any key, deleting any key, or replacing any value with a value of another type is refused', () => {
  const base = freshState(T0);
  const keys = Object.keys(base);
  fc.assert(fc.property(fc.constantFrom(...keys), fc.oneof(fc.string(), fc.integer({ min: -5, max: 5 }), fc.constantFrom(null, true, false, [], {}, 'x', -1, 1.5)), fc.string({ minLength: 1 }).filter(k => !keys.includes(k) && k !== '__proto__'), (k, val, extra) => {
    assert.equal(validState({ ...base, [extra]: 1 }), false);
    const { [k]: _, ...missing } = base; assert.equal(validState(missing), false);
    const changed = { ...base, [k]: val };
    if (validState(changed)) assert.ok(typeof val === typeof base[k] || base[k] === null || val === null, `a ${typeof val} accepted for ${k}`);
  }));
});
test('INV-AUTH-10 | PROVED-BY-ARGUMENT | migrating a valid version-1 file never produces a person-needed or watch-only wait, and always yields a valid version-2 state', () => {
  // migrateV1 (:192-197) starts from freshState (person_needed null) and only sets streak fields; it never sets person_needed.
  fc.assert(fc.property(fc.boolean(), fc.constantFrom(...STOP_CODES), fc.integer({ min: 0, max: 99 }), fc.integer({ min: 0, max: 1000 }), (stopped, code, gen, attempts) => {
    const at = iso(T0 - 3600000);
    const v1 = { version: 1, stopped, stopped_since: stopped ? at : null, stop_code: stopped ? code : null, stop_generation: gen, in_flight: false, in_flight_since: null, in_flight_source: null, day: '2026-11-07', attempts_day: attempts, last_attempt_at: at, last_attempt_uptime_s: 1, last_outcome: 'failed', last_verified_auth_at: null, cleared_at: null, cleared_by: null, updated_at: at };
    assert.equal(validStateV1(v1), true);
    const v2 = migrateV1(v1, T0);
    assert.equal(validState(v2), true); assert.equal(v2.person_needed, null); assert.equal(v2.consecutive_failures, stopped ? 1 : 0);
  }));
});

// ---- the back-off schedule ----------------------------------------------------------------------------------------
test('INV-AUTH-11 | PROVED-BY-ARGUMENT | reconnectConfig is total and always returns bounded values: max_per_day 60..144, min_gap 5..60, a backoff list of 1..10 integers each 1..240, person_retry 30..1440, over_budget 30..240', () => {
  // Argument: every field is clampInt(v, def, lo, hi) (:128, Math.min/max of a finite floor, else the default inside
  // [lo,hi]) or the backoff list, which is copied only when it passes the exact shape check (:140), else the default.
  const anyVal = fc.oneof(fc.anything(), fc.double(), fc.integer(), fc.array(fc.integer({ min: -5, max: 300 }), { maxLength: 12 }));
  fc.assert(fc.property(fc.record({ auto_reconnect_max_per_day: anyVal, auto_reconnect_min_gap_minutes: anyVal, auto_reconnect_backoff_minutes: anyVal, auto_reconnect_person_retry_minutes: anyVal, auto_reconnect_over_budget_minutes: anyVal }, { requiredKeys: [] }), cfg => {
    const r = reconnectConfig(cfg);
    const inRange = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    assert.ok(inRange(r.max_per_day, 60, 144)); assert.ok(inRange(r.min_gap_minutes, 5, 60)); assert.ok(inRange(r.person_retry_minutes, 30, 1440)); assert.ok(inRange(r.over_budget_minutes, 30, 240));
    assert.ok(Array.isArray(r.backoff_minutes) && r.backoff_minutes.length >= 1 && r.backoff_minutes.length <= 10 && r.backoff_minutes.every(v => inRange(v, 1, 240)));
  }));
  for (const junk of [undefined, null, 'x', 7, [], {}]) assert.deepEqual(reconnectConfig(junk).backoff_minutes, [5, 10, 20, 30]);
});
test('INV-AUTH-12 | PROVED-BY-ARGUMENT | the back-off wait is capped and eventually constant: backoffMs(0)=0, backoffMs(n) <= max(list) minutes, and backoffMs(n) = last(list) minutes for every n >= list length', () => {
  // Argument: backoffMs (:252) is b[min(n, len) - 1] * 60000 for n > 0, else 0. For n >= len the index is len-1.
  fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 240 }), { minLength: 1, maxLength: 10 }), fc.integer({ min: 0, max: 1e6 }), (list, n) => {
    const g = new AutoReconnect({ dir: 'X:\\none', config: { auto_reconnect_backoff_minutes: list }, fs: memFs() });
    const ms = g.backoffMs(n);
    if (n === 0) assert.equal(ms, 0);
    else { assert.ok(ms <= Math.max(...list) * MIN); if (n >= list.length) assert.equal(ms, list.at(-1) * MIN); }
  }));
});
test('INV-AUTH-13 | PROVED-EXHAUSTIVE | with the default schedule the back-off wait is monotone non-decreasing in the failure step (domain: n = 0..10, and n >= 4 is constant by INV-AUTH-12)', () => {
  const g = new AutoReconnect({ dir: 'X:\\none', fs: memFs() });
  const waits = Array.from({ length: 11 }, (_, n) => g.backoffMs(n));
  assert.deepEqual(waits.slice(0, 5), [0, 5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN]);
  for (let n = 1; n < waits.length; n++) assert.ok(waits[n] >= waits[n - 1]);
});
// The configured list is accepted in any order (:140), so a later failure can wait less than an earlier one.
// Dec 3 2026 (section E): left open on purpose. The live config is not known, and either refusing a non-monotone list or
// sorting it would change the waits on a machine that has one. The README now says the order is the operator's choice.
test('INV-AUTH-14 | COUNTEREXAMPLE | for every accepted auto_reconnect_backoff_minutes the back-off wait is monotone non-decreasing in the failure step', { todo: 'DEFECT-AUTH-02' }, () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 240 }), { minLength: 1, maxLength: 10 }), list => {
    const g = new AutoReconnect({ dir: 'X:\\none', config: { auto_reconnect_backoff_minutes: list }, fs: memFs() });
    for (let n = 1; n <= list.length; n++) assert.ok(g.backoffMs(n + 1) >= g.backoffMs(n));
  }));
});
test('DEFECT-AUTH-02 pin | the config [2, 1] is accepted and the second failure waits less than the first', () => {
  assert.deepEqual(reconnectConfig({ auto_reconnect_backoff_minutes: [2, 1] }).backoff_minutes, [2, 1]);
  const g = new AutoReconnect({ dir: 'X:\\none', config: { auto_reconnect_backoff_minutes: [2, 1] }, fs: memFs() });
  assert.ok(g.backoffMs(2) < g.backoffMs(1));
});

// ---- failure codes and person-needed classification ----------------------------------------------------------------
test('INV-AUTH-15 | PROVED-EXHAUSTIVE | every routing reason maps to a known failure code, and the person-only reasons map to exactly the person-needed codes (domain: all 19 REASON_STOP_CODES keys, plus "authenticated", null and one unknown string)', () => {
  for (const reason of [...Object.keys(REASON_STOP_CODES), 'authenticated', null, 'never-seen-reason']) {
    const code = stopCodeFor(reason);
    assert.ok(STOP_CODES.has(code), `${reason} -> ${code}`);
  }
  const person = Object.keys(REASON_STOP_CODES).filter(r => PERSON_CODES.has(stopCodeFor(r)));
  assert.deepEqual(person.sort(), ['account_prompt', 'credentials_required', 'identifier_changed', 'identifier_required', 'identity_unresolved', 'mfa_required']);
  assert.deepEqual([...WATCH_ONLY_CODES].sort(), ['identity_unresolved', 'mfa_required']);
  // A surface the fence refused (unknown dialog, Discard, an open form) is surface_changed: an ordinary retryable failure.
  assert.equal(stopCodeFor('surface_changed'), 'not_ready');
  assert.equal(PERSON_CODES.has(stopCodeFor('surface_changed')), false);
});
test('INV-AUTH-16 | PROVED-EXHAUSTIVE | one failure of each code from each source sets needs_person exactly for the person codes, makes it watch-only exactly for mfa_required and identity_unresolved, and a propagation identifier_required becomes session_expired (domain: 15 failure codes x {sign_in, propagation})', async () => {
  for (const [code, source] of product([...STOP_CODES], ['sign_in', 'propagation'])) {
    const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
    if (source === 'sign_in') await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: code });
    else await g.latch(code, 'propagation');
    const s = g.snapshot(), mapped = source === 'propagation' && Object.hasOwn(PROPAGATION_CODE_MAP, code) ? PROPAGATION_CODE_MAP[code] : code;
    assert.equal(s.last_failure_code, mapped, `${code}/${source}`);
    assert.equal(s.person_needed, PERSON_CODES.has(mapped) ? mapped : null, `${code}/${source}`);
    c.advance(31 * MIN);
    const v = g.check('sign_in');
    if (WATCH_ONLY_CODES.has(mapped)) assert.equal(v?.code, CODES.VERIFICATION, `${code}/${source} must stay watch-only`);
    else if (PERSON_CODES.has(mapped)) assert.equal(v?.reason, 'person_needed', `${code}/${source} waits the person interval`);
    else assert.equal(v, null, `${code}/${source} allowed after the back-off`);
    // Even an explicit Connect does not start an attempt while a verification prompt may be waiting.
    if (WATCH_ONLY_CODES.has(mapped)) assert.equal(explicitRequest(() => g.check('sign_in'))?.code, CODES.VERIFICATION);
  }
});
test('INV-AUTH-17 | PROVED-EXHAUSTIVE | a refusal error carries only a fixed message for its code (never caller text), a positive integer retry_after_seconds when it has a future next_allowed_at, and is recognised by isRefusal (domain: 5 codes x 3 reasons x 3 next_allowed_at shapes)', () => {
  const messages = new Set();
  for (const [code, reason, next] of product(Object.values(CODES), ['gap', 'backoff', 'secret-looking <b>text</b> P@ssw0rd'], [undefined, iso(T0 + 61500), iso(T0 - 1000)])) {
    const e = refusalError({ code, reason, next_allowed_at: next }, T0);
    assert.equal(isRefusal(e), true); assert.equal(e.status, 409); assert.equal(e.code, code);
    assert.ok(!e.message.includes('P@ssw0rd') && !e.message.includes('<b>'));
    messages.add(`${code}:${e.message}`);
    if (next && Date.parse(next) > T0) assert.equal(e.retry_after_seconds, 62); else assert.equal(e.retry_after_seconds, undefined);
  }
  assert.equal(messages.size, Object.values(CODES).length, 'exactly one message per code');
});

// ---- Pacific day arithmetic (the daily budget) -----------------------------------------------------------------------
// Domain: every hour of 2026 and 2027 Pacific time (17,520 instants) plus every minute of the four DST-change days
// (5,760 instants). nextPacificMidnight is a pure function of ms; between sampled instants pacificDay is constant except
// at midnight, which the minute sweep of the DST days and the property below both cover.
test('INV-AUTH-18 | PROVED-EXHAUSTIVE | nextPacificMidnight(ms) is the first whole second of the next Pacific calendar day, including on DST-change days', () => {
  const check = ms => {
    const n = nextPacificMidnight(ms), day = pacificDay(ms);
    assert.ok(n > ms); assert.equal(n % 1000, 0); assert.notEqual(pacificDay(n), day); assert.equal(pacificDay(n - 1000), day);
    assert.ok(n - ms <= 25 * 3600000);
  };
  for (let ms = Date.parse('2026-01-01T08:00:00Z'); ms < Date.parse('2028-01-01T08:00:00Z'); ms += 3600000) check(ms);
  for (const d of ['2026-03-08', '2026-11-01', '2027-03-14', '2027-11-07']) for (let ms = Date.parse(d + 'T00:00:00Z'); ms < Date.parse(d + 'T00:00:00Z') + 86400000; ms += MIN) check(ms);
  fc.assert(fc.property(fc.integer({ min: Date.parse('2000-01-01T00:00:00Z'), max: Date.parse('2060-01-01T00:00:00Z') }), check));
});

// ---- routing scopes: failure dominates, one attempt counts once -------------------------------------------------------
// Domain: every script of length 0..3 over {fail(reason), nestedGate(ready), nestedGate(not ready), throw} run inside
// one routingAttempt whose verifier says "authenticated", plus a final result. The real routingAttempt/gateRoute/
// noteRoutingFailure run on a real guard. 4^0+4^1+4^2+4^3 = 85 scripts x 2 final results.
test('INV-AUTH-19 | PROVED-EXHAUSTIVE | inside one unattended attempt the first recorded failure is sticky: the attempt settles as exactly one failure whatever later succeeds, and as success only when nothing failed', async () => {
  const steps = ['fail', 'gateOk', 'gateBad', 'throw'];
  const scripts = [[]];
  for (let len = 1; len <= 3; len++) for (const s of product(...Array(len).fill(steps))) scripts.push(s);
  let count = 0;
  for (const [script, finalReady] of product(scripts, [true, false])) {
    const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
    const runner = { autoReconnect: g };
    let shouldFail = !finalReady, threw = false;
    try {
      await routingAttempt(runner, { source: 'sign_in', verify: async r => r?.ready === true }, async () => {
        for (const step of script) {
          if (step === 'fail') { noteRoutingFailure('surface_changed'); shouldFail = true; }
          if (step === 'gateOk') await gateRoute(runner, { instrumented: true }, async cap => { assert.equal(cap, routingScope().capability); return { ready: true, reason: 'authenticated' }; });
          if (step === 'gateBad') { await gateRoute(runner, { instrumented: true }, async () => ({ ready: false, reason: 'timeout' })); shouldFail = true; }
          if (step === 'throw') { shouldFail = true; throw new Error('synthetic'); }
        }
        return { ready: finalReady };
      });
    } catch (e) { threw = true; assert.equal(e.message, 'synthetic'); }
    const s = g.snapshot();
    assert.equal(s.consecutive_failures, shouldFail ? 1 : 0, `${JSON.stringify(script)} final=${finalReady}`);
    assert.equal(s.last_outcome, shouldFail ? 'failed' : 'ok');
    assert.equal(s.in_flight, false); assert.equal(g.inFlight, 0); assert.equal(s.attempts_today, 1);
    assert.equal(threw, script.includes('throw'));
    count++;
  }
  assert.equal(count, 170);
});
test('INV-AUTH-20 | PROVED-EXHAUSTIVE | an attended authority gives exactly one routing pass; a second routingAttempt with the same authority is refused without routing (domain: quiet x second call)', async () => {
  for (const quiet of [false, true]) {
    const fs = memFs(), c = fakeClock(), g = await openGuard({ fs, c });
    const runner = { autoReconnect: g, page: {}, ctx: {} }, a = g.beginAttended();
    let calls = 0;
    await routingAttempt(runner, { attended: a }, async () => { calls++; });
    const second = routingAttempt(runner, { attended: a, quiet }, async () => { calls++; });
    if (quiet) assert.equal(await second, REFUSED); else await assert.rejects(second, e => isRefusal(e) && e.code === CODES.STOPPED);
    assert.equal(calls, 1);
    assert.equal(g.snapshot().attempts_today, 0, 'an attended pass is not budgeted');
  }
});
test('INV-AUTH-21 | PROVED-BY-ARGUMENT | with no guard installed and no test exemption, every routing entry refuses before calling the router', async () => {
  // routingAttempt (:711) and gateRoute (:767) both start with `if (!guard) { if (routingExempt()) ...; throw }`.
  // This file never calls allowUngatedRoutingForTests, so routingExempt() is false here.
  let calls = 0;
  await assert.rejects(routingAttempt({}, {}, async () => { calls++; }), e => isRefusal(e) && e.code === CODES.STOPPED);
  await assert.rejects(gateRoute({}, {}, async () => { calls++; }), e => isRefusal(e) && e.code === CODES.STOPPED);
  await assert.rejects(gateRoute({}, { propagate: true }, async () => { calls++; }), e => isRefusal(e) && e.code === CODES.STOPPED);
  assert.equal(await routingAttempt({}, { quiet: true }, async () => { calls++; }), REFUSED);
  assert.equal(calls, 0);
});
