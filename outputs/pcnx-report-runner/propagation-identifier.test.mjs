// Nov 13 2026: a Netsmart ID prompt seen by a propagation route (task tab or worker context, no ID hash) means the
// shared session expired and the main window must sign in again. It is session_expired (retryable), never a person-needed
// wait, and propagation failures in one burst raise the backoff step to at most 1, so the main window's own sign-in is
// tried after the first backoff however many workers failed at once. Separate events escalate (0.18.49 review).
// Fakes only: injected clock/uptime/monotonic and temp directories. No browser, no network, no live state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutoReconnect, CODES, gateRoute, gatedBootstrap, routingAttempt, isRefusal, validState, STOP_CODES, PERSON_CODES, FAILING_STATUS_MESSAGE, PERSON_STATUS_MESSAGES } from './auto-reconnect.mjs';

const T0 = Date.parse('2026-11-13T14:45:00.000Z'); // 06:45 PST
const MIN = 60000;
const dirs = [];
test.after(() => Promise.all(dirs.map(d => rm(d, { recursive: true, force: true }))));
const tempDir = async () => { const d = await mkdtemp(path.join(tmpdir(), 'pcnx-pi-')); dirs.push(d); return d; };
function clock(start = T0, up = 500000) {
  const t = { now: start, up, mono: 1000 };
  return { t, clock: () => t.now, uptime: () => t.up, monotonic: () => t.mono, advance(ms) { t.now += ms; t.up += ms / 1000; t.mono += ms; } };
}
async function make({ dir, c = clock(), config = {}, alerts = [] } = {}) {
  dir ??= await tempDir();
  const g = await AutoReconnect.open({ dir, config, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, alert: p => alerts.push(p) });
  return { g, dir, c, alerts, runner: { autoReconnect: g } };
}
const journal = async dir => (await readFile(path.join(dir, 'auto-reconnect.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));
const stateOnDisk = async dir => JSON.parse(await readFile(path.join(dir, 'auto-reconnect.json'), 'utf8'));
const refusal = (code, reason) => e => isRefusal(e) && e.code === code && (reason === undefined || e.auto_reconnect_reason === reason);
const iso = ms => new Date(ms).toISOString();
const ACT = async cap => { const stop = await cap.prepare(); if (stop) return stop; cap.issued(); return null; };
// A worker context of an already verified session: one Enterprise click, then the Netsmart ID prompt.
const workerFails = (runner, reason = 'identifier_required') => gateRoute(runner, { propagate: true, instrumented: true }, async cap => { const stop = await ACT(cap); return stop ? { ready: false, reason: stop } : { ready: false, reason }; });
// N worker contexts that all clicked before any of them saw the prompt (the production case: same second).
function simultaneous(runner, n, reason = 'identifier_required') {
  let issued = 0, go;
  const all = new Promise(r => { go = r; });
  return Promise.all(Array.from({ length: n }, () => gateRoute(runner, { propagate: true, instrumented: true }, async cap => {
    const stop = await ACT(cap); if (stop) throw new Error('worker refused before its click: ' + stop);
    if (++issued === n) go();
    await all;
    return { ready: false, reason };
  })));
}
// A verified session that then expired overnight: the last main-window attempt was long ago.
async function expiredSession(opts = {}) {
  const f = await make(opts);
  await f.g.settle(await f.g.reserve('sign_in'), { ok: true });
  f.c.advance(10 * 3600000);
  return f;
}
const signInFails = async (g, code) => g.settle(await g.reserve('sign_in'), { ok: false, stop_code: code });

test('(i) a propagation route with one action ending identifier_required is session_expired: retryable, no person needed', async () => {
  for (const reason of ['identifier_required', 'identifier_changed']) {
    const { g, dir, runner, c, alerts } = await expiredSession();
    const r = await workerFails(runner, reason);
    assert.equal(r.ready, false);
    const s = g.snapshot();
    assert.deepEqual([s.last_failure_code, s.person_needed, s.needs_person, s.consecutive_failures, s.backoff_step, s.in_flight], ['session_expired', null, false, 1, 1, false], reason);
    assert.equal(s.next_allowed_at, iso(c.t.now + 5 * MIN), 'the first backoff, not the person retry interval');
    assert.equal(g.statusMessage(), FAILING_STATUS_MESSAGE);
    const disk = await stateOnDisk(dir);
    assert.deepEqual([disk.last_failure_code, disk.person_needed, disk.backoff_step], ['session_expired', null, 1], 'durable before return');
    assert.equal(validState(disk), true);
    const fail = (await journal(dir)).filter(e => e.event === 'failure');
    assert.equal(fail.length, 1);
    assert.deepEqual([fail[0].code, fail[0].source, fail[0].person_needed, fail[0].consecutive_failures], ['session_expired', 'propagation', null, 1]);
    assert.equal(alerts.filter(a => a.event === 'auto_reconnect_needs_person').length, 0, 'no person alert');
    // Propagation stays blocked while the streak waits.
    await assert.rejects(workerFails(runner), refusal(CODES.COOLDOWN, 'backoff'));
    assert.equal(g.snapshot().consecutive_failures, 1, 'a refused route is not another failure');
  }
});

test('(i) the closeRoute stop_code path maps identifier_required the same way', async () => {
  const { g, c } = await expiredSession();
  const route = g.openRoute();
  assert.equal(await g.prepareRoute(route), null);
  await g.closeRoute(route, { issued: true, verified: false, stop_code: 'identifier_required' });
  const s = g.snapshot();
  assert.deepEqual([s.last_failure_code, s.person_needed, s.backoff_step, s.consecutive_failures, s.in_flight], ['session_expired', null, 1, 1, false]);
  assert.equal(s.next_allowed_at, iso(c.t.now + 5 * MIN));
});

test('(ii) four simultaneous worker failures leave backoff_step 1 and the main window allowed after the first backoff', async () => {
  const { g, dir, runner, c, alerts } = await expiredSession();
  const results = await simultaneous(runner, 4);
  assert.ok(results.every(r => r.ready === false));
  const s = g.snapshot();
  assert.deepEqual([s.consecutive_failures, s.backoff_step, s.person_needed, s.last_failure_code, s.in_flight], [4, 1, null, 'session_expired', false]);
  assert.equal(validState(await stateOnDisk(dir)), true);
  // One value-free failure line per worker (each line reports the state when it is written, so the counts can coincide).
  assert.deepEqual((await journal(dir)).filter(e => e.event === 'failure').map(e => [e.code, e.source, e.person_needed]),
    [1, 2, 3, 4].map(() => ['session_expired', 'propagation', null]));
  assert.equal(alerts.filter(a => a.event === 'auto_reconnect_failing').length, 1, 'the third-failure alert still fires once');
  assert.equal(alerts.filter(a => a.event === 'auto_reconnect_needs_person').length, 0);
  c.advance(4 * MIN);
  assert.deepEqual([g.check('sign_in', { explicit: false })?.code, g.check('sign_in', { explicit: false })?.reason], [CODES.COOLDOWN, 'backoff']);
  c.advance(1 * MIN);
  assert.equal(g.check('sign_in', { explicit: false }), null, 'main window allowed 5 minutes after the failures');
  // The main window's own sign-in then reaches Home: the streak ends.
  await g.settle(await g.reserve('sign_in'), { ok: true });
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step], [0, 0]);
});

// 0.18.49 review: the exemption covers one burst only. Propagation failures in separate events escalate like any other.
test('(ii) four propagation failures within the same second stay at step 1 (latch path)', async () => {
  const { g, c } = await expiredSession();
  for (let i = 0; i < 4; i++) { await g.latch('timeout', 'propagation'); c.advance(200); }
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step, g.snapshot().last_failure_code], [4, 1, 'timeout']);
  // Exactly at the burst limit (60 s after the previous failure) is still the same burst.
  c.advance(60000 - 200);
  await g.latch('timeout', 'propagation');
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step], [5, 1]);
});

test('(ii) propagation failures 6 minutes apart escalate 1, 2, 3 (waits 5, 10, 20 min)', async () => {
  const { g, c } = await expiredSession();
  const waits = [5, 10, 20];
  for (let i = 0; i < 3; i++) {
    await g.latch('identifier_required', 'propagation');
    const s = g.snapshot();
    assert.deepEqual([s.consecutive_failures, s.backoff_step, s.last_failure_code, s.person_needed], [i + 1, i + 1, 'session_expired', null]);
    assert.equal(s.next_allowed_at, iso(c.t.now + waits[i] * MIN));
    assert.ok(s.backoff_step <= s.consecutive_failures);
    c.advance(6 * MIN);
  }
  // Through the real gate: each worker failure after the previous wait has passed (the main page still looks signed in).
  const { g: g2, runner, c: c2 } = await expiredSession();
  for (let i = 0; i < 3; i++) {
    await workerFails(runner);
    assert.deepEqual([g2.snapshot().consecutive_failures, g2.snapshot().backoff_step], [i + 1, i + 1]);
    assert.equal(g2.snapshot().next_allowed_at, iso(c2.t.now + waits[i] * MIN));
    c2.advance((waits[i] + 1) * MIN);
  }
});

test('(ii) a burst after the monotonic clock is lost (restart) is judged by the persisted failure time', async () => {
  const { g, dir, c } = await expiredSession();
  await g.latch('timeout', 'propagation');
  const { g: next } = await make({ dir, c });
  c.advance(10000);
  await next.latch('timeout', 'propagation');
  assert.deepEqual([next.snapshot().consecutive_failures, next.snapshot().backoff_step], [2, 1]);
  c.advance(6 * MIN);
  const { g: later } = await make({ dir, c });
  await later.latch('timeout', 'propagation');
  assert.deepEqual([later.snapshot().consecutive_failures, later.snapshot().backoff_step], [3, 2]);
});

test('(ii) the state survives a restart and reloads cleanly with session_expired', async () => {
  const { g, dir, runner, c } = await expiredSession();
  await simultaneous(runner, 2);
  const before = g.snapshot();
  const { g: next } = await make({ dir, c });
  const after = next.snapshot();
  assert.deepEqual([after.consecutive_failures, after.backoff_step, after.last_failure_code, after.person_needed], [2, 1, 'session_expired', null]);
  assert.equal(after.next_allowed_at, before.next_allowed_at);
  assert.equal((await journal(dir)).at(-1).result, 'retrying');
  assert.ok(STOP_CODES.has('session_expired')); assert.ok(!PERSON_CODES.has('session_expired'));
});

test('(iii) a sign_in failure with identifier_required still needs a person and waits 60 minutes', async () => {
  const { g, c, alerts } = await expiredSession();
  await signInFails(g, 'identifier_required');
  let s = g.snapshot();
  assert.deepEqual([s.last_failure_code, s.person_needed, s.needs_person, s.backoff_step], ['identifier_required', 'identifier_required', true, 1]);
  assert.equal(s.next_allowed_at, iso(c.t.now + 60 * MIN));
  assert.equal(g.statusMessage(), PERSON_STATUS_MESSAGES.identifier_required);
  assert.equal(alerts.filter(a => a.event === 'auto_reconnect_needs_person').length, 1);
  // Through the real scope path too: a gated route reporting identifier_required inside a sign_in attempt.
  const { g: g2, runner: r2, c: c2 } = await expiredSession();
  const raw = gatedBootstrap(r2, async () => ({ ready: false, reason: 'identifier_required', popups: [], diagnostics: {} }));
  await routingAttempt(r2, { source: 'sign_in', verify: async () => false }, () => raw({}, () => false, {}));
  s = g2.snapshot();
  assert.deepEqual([s.last_failure_code, s.person_needed], ['identifier_required', 'identifier_required']);
  assert.equal(s.next_allowed_at, iso(c2.t.now + 60 * MIN));
});

test('(iii) a later propagation ID prompt neither sets nor clears an earlier main-window person-needed wait', async () => {
  const { g, runner, c } = await expiredSession();
  await signInFails(g, 'identifier_required');
  c.advance(60 * MIN);
  await workerFails(runner);
  const s = g.snapshot();
  // A separate event (60 minutes later): the step escalates; the person wait is what decides the interval.
  assert.deepEqual([s.last_failure_code, s.person_needed, s.consecutive_failures, s.backoff_step], ['session_expired', 'identifier_required', 2, 2]);
  assert.equal(s.next_allowed_at, iso(c.t.now + 60 * MIN), 'the person retry interval is kept');
});

test('(iv) propagation credentials_required, mfa_required, account_prompt and identity_unresolved are unchanged', async () => {
  for (const reason of ['credentials_required', 'account_prompt']) {
    const { g, runner, c } = await expiredSession();
    await workerFails(runner, reason);
    const s = g.snapshot();
    assert.deepEqual([s.last_failure_code, s.person_needed], [reason, reason], reason);
    assert.equal(s.next_allowed_at, iso(c.t.now + 60 * MIN), reason);
    await assert.rejects(workerFails(runner), refusal(CODES.COOLDOWN, 'person_needed'));
  }
  for (const reason of ['mfa_required', 'identity_unresolved']) {
    const { g, runner, c } = await expiredSession();
    await workerFails(runner, reason);
    assert.deepEqual([g.snapshot().last_failure_code, g.snapshot().person_needed], [reason, reason], reason);
    c.advance(6 * 3600000);
    assert.equal(g.check('sign_in', { explicit: false })?.code, CODES.VERIFICATION, 'watch-only still stops routing');
    await assert.rejects(workerFails(runner), refusal(CODES.VERIFICATION));
  }
});

test('(v) a sign_in failure after propagation failures escalates normally from step 1 to 2', async () => {
  const { g, runner, c } = await expiredSession();
  await simultaneous(runner, 4);
  assert.equal(g.snapshot().backoff_step, 1);
  c.advance(5 * MIN);
  await signInFails(g, 'timeout');
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step], [5, 2]);
  assert.equal(g.snapshot().next_allowed_at, iso(c.t.now + 10 * MIN));
  c.advance(10 * MIN);
  await signInFails(g, 'timeout');
  assert.deepEqual([g.snapshot().backoff_step, g.snapshot().next_allowed_at], [3, iso(c.t.now + 20 * MIN)]);
  // A propagation failure in a later event (20 minutes on) escalates too.
  c.advance(20 * MIN);
  await workerFails(runner);
  assert.deepEqual([g.snapshot().consecutive_failures, g.snapshot().backoff_step], [7, 4]);
});

test('(vi) a verified Home still clears the streak', async () => {
  const { g, dir, runner, alerts } = await expiredSession();
  await simultaneous(runner, 4);
  assert.equal(await g.noteVerifiedHome(), true);
  const s = g.snapshot();
  assert.deepEqual([s.consecutive_failures, s.backoff_step, s.person_needed, s.retrying, s.next_allowed_at], [0, 0, null, false, null]);
  const disk = await stateOnDisk(dir);
  assert.deepEqual([disk.consecutive_failures, disk.backoff_step, disk.last_reset_by], [0, 0, 'verified_home']);
  assert.ok(alerts.some(a => a.event === 'auto_reconnect_recovered'));
  // Propagation resumes after Home.
  const r = await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { await ACT(cap); return { ready: true, reason: 'authenticated' }; });
  assert.equal(r.ready, true);
});
