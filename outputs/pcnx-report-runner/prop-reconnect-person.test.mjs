// DEFECT-RECONNECT-01 / DEFECT-AUTH-01 (fixed Dec 3 2026): a person-needed wait is not ended by a failure that is not
// the outcome of an attempt started after the wait began. Guards for that fix:
// 1. On every sequence with no person code, the fixed AutoReconnect behaves byte for byte like the frozen class of
//    commit 57a54f1 (prop-reconnect-frozen-fixture.mjs): every reserve verdict, route verdict, snapshot, status message,
//    in-memory state, state file, journal line, alert and return value, including wall-clock steps, restarts, routes,
//    late outcomes and state-write faults.
// 2. Once a person code is recorded, the wait (needs_person, its code or a stronger one, the status message) holds until
//    one of the documented exits: a verified Home, an attended clear, a success, or the outcome of an attempt or route
//    started after the wait began.
// 3. Every exit that ended a wait before the fix still ends it, in every state the fixed class can reach.
// In-memory fs and injected clocks (prop-reconnect-support.mjs); no disk, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import * as fixed from './auto-reconnect.mjs';
import * as frozen from './prop-reconnect-frozen-fixture.mjs';
import { MIN, SEC, H, memFs, clocks, toConfigJson, arbAdvance, arbConfig, arbStart, SOURCES_GEN, STATE_FILE, JOURNAL_FILE, PERSON, WATCH, Model } from './prop-reconnect-support.mjs';

const DIR = 'mem-ar', T0 = Date.parse('2026-11-07T18:00:00Z');
const DEFAULT_CFG = { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 };
const NON_PERSON = [...fixed.FAILURE_CODES].filter(c => !PERSON.has(c));
// Files the fixed class may add beside the state file without the frozen class (the DEFECT-RECONNECT-02 failure anchor).
const EXTRA_FILES = new Set([fixed.FAILURE_ANCHOR_FILE].filter(Boolean));
// Refusal lines follow the per-(code, source) throttle since DEFECT-RECONNECT-04 (the frozen class remembered only the
// last pair, so interleaved refusals wrote more lines there). They are left out of the line-for-line comparison and
// checked by the new rule instead (refuseLinesOk); one caller's refusal lines are compared with the frozen class in
// prop-reconnect-pure.test.mjs.
const isRefuse = line => line.includes('"event":"refuse"');
const comparableFiles = fs => [...fs.files.entries()].filter(([p]) => !p.endsWith('.tmp') && !EXTRA_FILES.has(p.split(/[\\/]/).pop()))
  .map(([p, v]) => [p, p.endsWith('.jsonl') ? String(v).split('\n').filter(l => !isRefuse(l)).join('\n') : v]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
function refuseLinesOk(fs, label) {
  const last = new Map(); // per process, as before: a restart (a 'load' line) starts the throttle empty
  for (const l of String(fs.files.get(JOURNAL_FILE(DIR)) ?? '').split('\n').filter(Boolean)) {
    if (l.includes('"event":"load"')) { last.clear(); continue; }
    if (!isRefuse(l)) continue;
    const e = JSON.parse(l), k = `${e.code}|${e.source}`, at = Date.parse(e.at);
    if (last.has(k)) assert.ok(at - last.get(k) >= 60000, `${label}: ${k} journaled twice within a minute`);
    last.set(k, at);
  }
}

// ---- two instances on one clock: the fixed class and the frozen oracle -----------------------------------------------
async function pair({ cfg = DEFAULT_CFG, start = T0 } = {}) {
  const h = clocks(start), down = { on: false };
  const fault = op => (down.on && ['open', 'write', 'rename', 'writeFile', 'append'].includes(op) ? 'EIO' : null);
  const side = mod => {
    const fs = memFs({ fault }), alerts = [];
    const open = () => mod.AutoReconnect.open({ dir: DIR, config: toConfigJson(cfg), clock: h.clock, uptime: h.uptime, monotonic: h.monotonic, fs, alert: p => alerts.push(p) });
    return { mod, fs, alerts, open, g: null, res: null, routes: [] };
  };
  const P = { h, down, cfg, a: side(fixed), b: side(frozen) };
  P.a.g = await P.a.open(); P.b.g = await P.b.open();
  return P;
}
const verdictOf = (mod, e) => { if (!mod.isRefusal(e)) throw e; return { code: e.code, reason: e.auto_reconnect_reason ?? null, next: e.next_allowed_at ?? null, retry: e.retry_after_seconds ?? null }; };
// One action on one side. Returns what the caller can observe.
async function act(S, a, h) {
  const g = S.g, mod = S.mod;
  switch (a.t) {
    case 'reserve': {
      if (S.res) return 'skip';
      try { S.res = await (a.explicit ? mod.explicitRequest(() => g.reserve(a.src)) : g.reserve(a.src)); return 'granted'; } catch (e) { return verdictOf(mod, e); }
    }
    case 'settle': { if (!S.res) return 'skip'; const r = S.res; S.res = null; await g.settle(r, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); return 'settled'; }
    case 'latch': return g.latch(a.code, a.source);
    case 'home': return g.noteVerifiedHome();
    case 'attended': { const auth = g.beginAttended(); await g.noteAttendedConnect(auth, { outcome: a.clear ? 'authenticated' : 'not_ready' }); return a.clear ? g.clearAttended(auth) : false; }
    case 'routeOpen': {
      if (S.routes.length >= 3) return 'skip';
      const route = g.openRoute();
      if (a.idle) { S.routes.push(route); return 'idle'; }
      const stop = await g.prepareRoute(route);
      if (stop) await g.closeRoute(route, { issued: false, verified: false }); else S.routes.push(route);
      return stop;
    }
    case 'routeClose': {
      if (!S.routes.length) return 'skip';
      const [route] = S.routes.splice(a.which % S.routes.length, 1), ok = a.outcome === 'ok';
      // What propagationRoute passes: a revoked route's scope failure maps to not_ready.
      await g.closeRoute(route, { issued: route.durable, verified: ok && !g.routeRevoked(route), stop_code: ok ? 'not_ready' : a.outcome });
      return 'closed';
    }
    case 'check': return g.check(a.src, { explicit: a.explicit });
    case 'propagationBlocked': return g.propagationBlocked();
    case 'restart': S.g = await S.open(); S.res = null; S.routes = []; return 'restarted';
    default: throw new Error(`unknown action ${a.t}`);
  }
}
async function both(P, a) {
  switch (a.t) {
    case 'adv': P.h.advance(a.ms); return;
    case 'wall': P.h.jumpWall(a.ms); return;
    case 'fs': P.down.on = a.down; return;
    case 'toNext': { const n = P.a.g.snapshot().next_allowed_at; if (n) P.h.advance(Math.max(0, Date.parse(n) - P.h.now + a.d)); return; }
    case 'restart': P.h.newProcess(); break;
  }
  const ra = await act(P.a, a, P.h); await quiesce(P.a);
  const rb = await act(P.b, a, P.h); await quiesce(P.b);
  assert.deepEqual(ra, rb, `result of ${JSON.stringify(a)}`);
}
// A failure found inside check() (a wall clock that moved back) is announced asynchronously; wait for both sides.
async function quiesce(S) { for (let i = 0; i < 20 && S.g.pendingAnnounce; i++) await S.g.pendingAnnounce; await S.g.writes; }
async function sameOutputs(P, label) {
  const { a, b } = P;
  const sa = a.g.snapshot(), sb = b.g.snapshot();
  await quiesce(a); await quiesce(b);
  assert.deepEqual(sa, sb, `${label}: snapshot`);
  assert.equal(a.g.statusMessage(), b.g.statusMessage(), `${label}: status message`);
  assert.deepEqual(a.g.state, b.g.state, `${label}: in-memory state`);
  assert.deepEqual(comparableFiles(a.fs), comparableFiles(b.fs), `${label}: state file, journal and every other file`);
  refuseLinesOk(a.fs, label);
  assert.deepEqual(a.alerts, b.alerts, `${label}: alerts`);
  assert.equal(a.g.personNeeded, b.g.personNeeded);
  assert.equal(a.g.failures, b.g.failures);
}

// ---- 1. no person code: identical to the frozen class ------------------------------------------------------------------
const arbNonPersonCode = fc.constantFrom(...NON_PERSON, 'whatever', 'timeout', 'not_ready');
// mode 'restart': restarts but no forward wall step; mode 'jump': forward wall steps but no restart. Backward steps in
// both. (A forward step followed by a restart is where DEFECT-RECONNECT-02 changes the wait; see that guard.)
function arbNoPersonActions(mode) {
  const a = [
    { weight: 6, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
    { weight: 3, arbitrary: fc.constantFrom(-1000, 0, 0, 1000).map(d => ({ t: 'toNext', d })) },
    { weight: 8, arbitrary: fc.record({ t: fc.constant('reserve'), src: fc.constantFrom(...SOURCES_GEN), explicit: fc.boolean() }) },
    { weight: 8, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: arbNonPersonCode }) },
    { weight: 2, arbitrary: fc.oneof(fc.record({ t: fc.constant('latch'), code: arbNonPersonCode, source: fc.constantFrom('propagation', 'sign_in', 'load') }), fc.constant({ t: 'latch', code: 'identifier_required', source: 'propagation' })) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('routeOpen'), idle: fc.boolean() }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('routeClose'), which: fc.nat(3), outcome: fc.oneof(fc.constant('ok'), fc.constant('ok'), fc.constant('identifier_required'), arbNonPersonCode) }) },
    { weight: 2, arbitrary: fc.constant({ t: 'home' }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('attended'), clear: fc.boolean() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('check'), src: fc.constantFrom('sign_in', 'propagation'), explicit: fc.boolean() }) },
    { weight: 1, arbitrary: fc.constant({ t: 'propagationBlocked' }) },
    { weight: 1, arbitrary: fc.oneof(fc.constantFrom(60, 121, 600, 3600).map(s => s * SEC), fc.integer({ min: 1, max: 6 * 3600 }).map(s => s * SEC)).map(ms => ({ t: 'wall', ms: -ms })) },
    { weight: 1, arbitrary: fc.boolean().map(down => ({ t: 'fs', down })) },
  ];
  if (mode === 'restart') a.push({ weight: 2, arbitrary: fc.constant({ t: 'restart' }) });
  if (mode === 'jump') a.push({ weight: 2, arbitrary: fc.oneof(fc.constantFrom(5, 30, 60, 600, 1440).map(m => m * MIN), fc.integer({ min: 1, max: 48 * 60 }).map(m => m * MIN)).map(ms => ({ t: 'wall', ms })) });
  return fc.array(fc.oneof(...a), { maxLength: 50, size: 'large' });
}
async function runPair(cfg, start, actions) {
  const P = await pair({ cfg, start });
  await sameOutputs(P, 'load');
  for (const [i, a] of actions.entries()) { await both(P, a); await sameOutputs(P, `step ${i} ${a.t}`); }
}
for (const mode of ['restart', 'jump']) {
  test(`DEFECT-RECONNECT-01 guard (${mode === 'restart' ? 'restarts and backward wall steps' : 'forward and backward wall steps'}) | for every sequence with no person code (reserve, explicit Connect, settle, latch, routes revoked or not, late outcomes, verified Home, attended Connect, checks, write faults), the fixed class is identical to the frozen class of 57a54f1: every verdict and return value, snapshot, status message, in-memory state, state file, journal line and alert`, async () => {
    await fc.assert(fc.asyncProperty(arbConfig, arbStart, arbNoPersonActions(mode), runPair), {
      examples: [[DEFAULT_CFG, T0, [{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'routeOpen', idle: false }, { t: 'settle', ok: false, code: 'timeout' }, { t: 'routeClose', which: 0, outcome: 'ok' }, { t: 'adv', ms: 10 * MIN }, { t: 'reserve', src: 'sign_in', explicit: false }, { t: 'wall', ms: -10 * MIN }, { t: 'check', src: 'sign_in', explicit: false }, ...(mode === 'restart' ? [{ t: 'routeOpen', idle: false }, { t: 'restart' }] : [])]]],
    });
  });
}

// ---- 2. a person-needed wait holds until a documented exit -------------------------------------------------------------
const rank = fixed.personWaitRank;
const arbPersonCode = fc.constantFrom(...PERSON);
const arbAnyCode = fc.oneof(arbPersonCode, arbNonPersonCode);
const arbPersonActions = fc.array(fc.oneof(
  { weight: 5, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
  { weight: 2, arbitrary: fc.constantFrom(-1000, 0, 1000).map(d => ({ t: 'toNext', d })) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('reserve'), src: fc.constantFrom('sign_in', 'session_reuse', 'auto_sign_in'), explicit: fc.boolean() }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: arbAnyCode }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('latch'), code: arbAnyCode, source: fc.constantFrom('propagation', 'sign_in') }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('routeOpen'), idle: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('routeClose'), which: fc.nat(3), outcome: fc.oneof(fc.constant('ok'), arbAnyCode) }) },
  { weight: 1, arbitrary: fc.constant({ t: 'home' }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('attended'), clear: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ t: 'restart' }) },
  { weight: 1, arbitrary: fc.integer({ min: 121, max: 6 * 3600 }).map(s => ({ t: 'wall', ms: -s * SEC })) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 600 }).map(m => ({ t: 'wall', ms: m * MIN })) },
), { maxLength: 50, size: 'large' });
// Steps only the fixed class; returns the first step at which the wait ended or weakened without an exit, or null.
async function personBreach(actions, cfg = DEFAULT_CFG) {
  const P = await pair({ cfg }), S = P.a;
  let epoch = 0, last = null;
  for (const [i, a] of actions.entries()) {
    const before = S.g.state.person_needed;
    // A token taken while this very wait held is a new attempt or route: its own outcome may end the wait.
    let token = null;
    if (a.t === 'settle') token = S.res;
    if (a.t === 'routeClose' && S.routes.length) token = S.routes[a.which % S.routes.length];
    switch (a.t) {
      case 'adv': P.h.advance(a.ms); break;
      case 'wall': P.h.jumpWall(a.ms); S.g.check('sign_in'); break;
      case 'toNext': { const n = S.g.snapshot().next_allowed_at; if (n) P.h.advance(Math.max(0, Date.parse(n) - P.h.now + a.d)); break; }
      case 'restart': P.h.newProcess(); await act(S, a); break;
      default: {
        const r = await act(S, a);
        if (a.t === 'reserve' && r === 'granted') S.res.epoch = before ? epoch : -1;
        if (a.t === 'routeOpen' && r === null) S.routes.at(-1).epoch = before ? epoch : -1;
        last = r;
      }
    }
    const after = S.g.state.person_needed;
    if (before && rank(after) < rank(before)) {
      const exit = (['home', 'attended'].includes(a.t) && last === true) || (token && token.epoch === epoch);
      if (!exit) return { at: i, before, after, action: a };
    }
    if (after !== before) epoch++;
    if (after) {
      assert.equal(S.g.snapshot().needs_person, true);
      assert.equal(S.g.snapshot().person_needed, after);
      assert.equal(S.g.statusMessage(), fixed.PERSON_STATUS_MESSAGES[after], 'the status says a person is needed, with this prompt');
      if (WATCH.has(after)) {
        const v = S.g.check('sign_in', { explicit: true });
        assert.ok(v, 'watch-only: not even an explicit Connect');
        if (!S.g.snapshot().in_flight) assert.equal(v.code, fixed.CODES.VERIFICATION, 'watch-only: VERIFICATION_PENDING once nothing is in flight');
        assert.ok(S.g.propagationBlocked(), 'watch-only: no propagation route either');
      }
    }
    last = null;
  }
  return null;
}
test('DEFECT-RECONNECT-01 DEFECT-AUTH-01 | TESTED, fixed Dec 3 2026 | once a person code is recorded, needs_person stays set (with that code or a stronger one), the status message names the prompt and a watch-only wait refuses every attempt and route, until a verified Home, an attended clear, a success, or the outcome of an attempt or route started while the wait held; whatever revoked routes, late outcomes, latches, restarts and wall-clock steps come between', async () => {
  await fc.assert(fc.asyncProperty(arbPersonActions, async actions => { assert.deepEqual(await personBreach(actions), null); }), {
    examples: [
      [[{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'routeOpen', idle: false }, { t: 'settle', ok: false, code: 'mfa_required' }, { t: 'routeClose', which: 0, outcome: 'ok' }, { t: 'adv', ms: 10 * MIN }, { t: 'reserve', src: 'sign_in', explicit: false }]],
      [[{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'settle', ok: false, code: 'credentials_required' }, { t: 'adv', ms: 61 * MIN }, { t: 'routeOpen', idle: false }, { t: 'routeOpen', idle: true }, { t: 'routeClose', which: 1, outcome: 'timeout' }, { t: 'wall', ms: -10 * MIN }, { t: 'restart' }]],
    ],
  });
});

// ---- 3. every exit still ends the wait --------------------------------------------------------------------------------
// After any prefix (with person codes), each exit ends a person-needed wait in the fixed class exactly when it ends it
// in the frozen class run over the same prefix: today's exits are all kept. Nothing in flight is needed for a verified
// Home, so open work is closed first (reservation settled as failed, routes closed without an action), as a real
// connector does before Home is checked.
const EXITS = ['home', 'restart-home', 'attended-clear', 'retry-success'];
async function applyExit(S, exit, h, cfg) {
  const g = () => S.g;
  if (S.res) { await g().settle(S.res, { ok: false, stop_code: 'not_ready' }); S.res = null; }
  for (const r of S.routes.splice(0)) await g().closeRoute(r, { issued: false, verified: false });
  if (exit === 'restart-home') { h.newProcess(); S.g = await S.open(); }
  if (exit === 'home' || exit === 'restart-home') return g().noteVerifiedHome();
  if (exit === 'attended-clear') { const a = g().beginAttended(); await g().noteAttendedConnect(a, { outcome: 'authenticated' }); return g().clearAttended(a); }
  // retry-success: wait for the next allowed attempt (hourly person retry, or the backoff), then succeed.
  // (After a backward wall step with no attempt recorded, the wait is measured from a failure time ahead of the wall
  // clock and next_allowed_at understates it, in both classes alike: keep advancing to it until the retry is allowed.)
  for (let i = 0; i < 400 && g().check('sign_in'); i++) { const n = g().snapshot().next_allowed_at; if (!n) break; h.advance(Math.max(SEC, Date.parse(n) - h.now)); }
  if (g().check('sign_in')) return 'refused';
  await g().settle(await g().reserve('sign_in'), { ok: true });
  return 'settled';
}
test('DEFECT-RECONNECT-01 DEFECT-AUTH-01 | TESTED, fixed Dec 3 2026 | every exit that ends a person-needed wait before the fix still ends it after any prefix: a verified Home (in this process or after a restart) and an attended clear always end it; for an hourly prompt, the next allowed retry that succeeds ends it; a watch-only prompt still refuses that retry', async () => {
  await fc.assert(fc.asyncProperty(arbPersonActions, fc.constantFrom(...EXITS), async (actions, exit) => {
    const P = await pair();
    for (const a of actions) {
      if (['adv', 'wall', 'toNext', 'fs'].includes(a.t)) { await both(P, a).catch(() => {}); continue; }
      if (a.t === 'restart') P.h.newProcess();
      await act(P.a, a, P.h); await act(P.b, a, P.h);
    }
    const hadA = P.a.g.state.person_needed, hadB = P.b.g.state.person_needed;
    // (The two runs may differ from the first stale failure on: the frozen class can then make an attempt the fixed class
    // refuses, and only that attempt's own prompt exists in the frozen run. The step property above covers the fixed run.)
    const ra = await applyExit(P.a, exit, P.h, DEFAULT_CFG), rb = await applyExit(P.b, exit, P.h, DEFAULT_CFG);
    const pa = P.a.g.state.person_needed, pb = P.b.g.state.person_needed;
    if (exit !== 'retry-success') {
      assert.equal(pa, null, `${exit} ends the fixed class's wait (${hadA})`);
      assert.equal(pb, null, `${exit} ends the frozen class's wait (${hadB})`);
      assert.equal(P.a.g.snapshot().needs_person, false);
      // (a clock correction found by that snapshot may start a new ordinary streak; never a person wait)
      assert.ok([null, fixed.FAILING_STATUS_MESSAGE].includes(P.a.g.statusMessage()));
    } else {
      if (WATCH.has(hadA)) assert.equal(ra, 'refused', 'a watch-only wait refuses the retry');
      else assert.equal(pa, null, `the successful retry ends the fixed class's ${hadA} wait`);
      if (hadB && !WATCH.has(hadB)) assert.equal(pb, null, 'the frozen class: the successful retry ends its hourly wait too');
      // (The frozen class can lose its own watch-only wait during this very exit, to a clock correction or the stale
      // failure of the attempt closed first: that is DEFECT-RECONNECT-01 itself, so its retry verdict is not compared.)
    }
  }), { examples: [[[{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'routeOpen', idle: false }, { t: 'settle', ok: false, code: 'mfa_required' }, { t: 'routeClose', which: 0, outcome: 'ok' }], 'home']] });
});

// ---- state file compatibility across versions ---------------------------------------------------------------------------
// The fix adds no key and no value to auto-reconnect.json (DEFECT-RECONNECT-01 keeps its marker in memory only), so a
// state file written by either class loads the same way in the other: a rollback sees exactly the file it would have
// written itself, and an upgrade reads today's file unchanged.
test('DEFECT-RECONNECT-01 | TESTED | a state file written by the fixed class loads in the frozen class (a rollback), and one written by the frozen class loads in the fixed class (an upgrade), to the same state, snapshot and status, with no state_invalid failure, whatever person-needed wait it holds', async () => {
  await fc.assert(fc.asyncProperty(arbPersonActions, fc.boolean(), async (actions, rollback) => {
    const P = await pair(), W = rollback ? P.a : P.b;
    for (const a of actions) {
      if (a.t === 'adv') { P.h.advance(a.ms); continue; }
      if (['wall', 'toNext', 'fs'].includes(a.t)) continue;
      if (a.t === 'restart') P.h.newProcess();
      await act(W, a, P.h);
    }
    for (const r of W.routes.splice(0)) await W.g.closeRoute(r, { issued: false, verified: false });
    if (W.res) { await W.g.settle(W.res, { ok: false, stop_code: 'not_ready' }); W.res = null; }
    await W.g.writes;
    const raw = W.fs.files.get(STATE_FILE(DIR));
    if (raw === undefined) return; // nothing was ever written
    assert.ok(fixed.validState(JSON.parse(raw)) && frozen.validState(JSON.parse(raw)), 'both versions accept the file');
    P.h.advance(MIN); P.h.newProcess();
    const loaded = {};
    for (const [name, mod] of [['fixed', fixed], ['frozen', frozen]]) {
      const fs = memFs(); fs.files.set(STATE_FILE(DIR), raw);
      const g = await mod.AutoReconnect.open({ dir: DIR, config: toConfigJson(DEFAULT_CFG), clock: P.h.clock, uptime: P.h.uptime, monotonic: P.h.monotonic, fs });
      loaded[name] = { state: g.state, snap: g.snapshot(), status: g.statusMessage(), journal: fs.files.get(JOURNAL_FILE(DIR)) };
    }
    assert.deepEqual(loaded.fixed, loaded.frozen);
    const written = JSON.parse(raw);
    assert.equal(loaded.fixed.state.consecutive_failures, written.consecutive_failures, 'loading adds no failure (no state_invalid)');
    assert.equal(loaded.fixed.state.person_needed, written.person_needed, 'the person-needed wait in the file is kept by both');
  }));
});

// ---- 4. DEFECT-RECONNECT-02: forward wall steps and restarts ------------------------------------------------------------
// With no person code, the fixed class equals the frozen class step for step until the first step where they differ; at
// that step the only difference allowed is the fix itself: the fixed class still waits (COOLDOWN backoff) where the
// frozen class does not, the true-elapsed-time model also says to wait, and the fixed class's wait ends no later than
// the model's. At every step the fixed class's next_allowed_at is at most the longest configured wait ahead.
const arbJumpRestart = fc.array(fc.oneof(
  { weight: 5, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
  { weight: 3, arbitrary: fc.oneof(fc.constantFrom(1, 5, 30, 60, 600, 1440).map(m => m * MIN), fc.integer({ min: 1, max: 48 * 60 }).map(m => m * MIN)).map(ms => ({ t: 'wall', ms })) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('reserve'), src: fc.constant('sign_in'), explicit: fc.boolean() }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: arbNonPersonCode }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('latch'), code: arbNonPersonCode, source: fc.constantFrom('propagation', 'sign_in') }) },
  { weight: 3, arbitrary: fc.constant({ t: 'restart' }) },
), { maxLength: 40, size: 'large' });
async function jumpGuard(cfg, start, actions) {
  const P = await pair({ cfg: { ...cfg, max: 144 }, start }), m = new Model({ ...cfg, max: Infinity });
  const T = () => P.h.c.start + P.h.c.T, longest = Math.max(...cfg.backoff, cfg.gap, cfg.person, cfg.over) * MIN;
  const remainingOf = next => (next ? Date.parse(next) - P.h.now : 0);
  // The wait the fixed class's own backoff step and the gap leave in real elapsed time (the model's event times are the
  // true times of the same events). The model's step can be lower after a restart (it sees a burst in true time where
  // both classes measure the burst on the wall clock, a pre-existing difference in the conservative direction that this
  // fix does not change), so the bound uses the class's own step.
  const realRemaining = () => {
    const st = P.a.g.state, b = cfg.backoff, f = st.consecutive_failures && st.backoff_step ? b[Math.min(st.backoff_step, b.length) - 1] * MIN : 0;
    const since = Math.min(m.since(T()), m.lastFailureAt === null ? Infinity : T() - m.lastFailureAt);
    return Math.max(cfg.gap * MIN - m.since(T()), f - since);
  };
  const justify = (label, fixedNext, frozenNext) => {
    const real = realRemaining();
    assert.ok(real > 0, `${label}: the fixed class waits longer than the frozen class only while its own wait has not passed in real elapsed time`);
    // (Equal waits happen when the gap and the now-longer backoff end together: the refusal then names backoff, not gap.)
    assert.ok(remainingOf(fixedNext) >= remainingOf(frozenNext), `${label}: the fixed class waits longer, never shorter`);
    assert.ok(remainingOf(fixedNext) <= Math.max(1000, real) + 1000, `${label}: the fixed wait ends no later than real elapsed time says (${remainingOf(fixedNext)} vs ${real})`);
    return 'diverged';
  };
  for (const [i, a] of actions.entries()) {
    const label = `step ${i} ${a.t}`;
    const probe = P.a.g.snapshot(); P.b.g.snapshot(); // both sides alike: a snapshot can journal clock_skew
    assert.ok(remainingOf(probe.next_allowed_at) <= longest + 1000, `${label}: next_allowed_at at most the longest configured wait ahead`);
    if (a.t === 'adv') { P.h.advance(a.ms); continue; }
    if (a.t === 'wall') { P.h.jumpWall(a.ms); continue; }
    const hadRes = !!P.a.res, Tm = T();
    if (a.t === 'restart') P.h.newProcess();
    const ra = await act(P.a, a, P.h); await quiesce(P.a);
    const rb = await act(P.b, a, P.h); await quiesce(P.b);
    if (a.t === 'reserve' && JSON.stringify(ra) !== JSON.stringify(rb)) {
      assert.notEqual(ra, 'granted', `${label}: only the fixed class may wait longer`);
      assert.equal(ra.code, fixed.CODES.COOLDOWN); assert.equal(ra.reason, 'backoff');
      if (rb !== 'granted') assert.equal(rb.code, ra.code);
      return justify(label, ra.next, rb === 'granted' ? null : rb.next);
    }
    assert.deepEqual(ra, rb, label);
    switch (a.t) {
      // (That a grant never comes before the model allows is the defect property itself: B-DOC-048 in
      // prop-reconnect-model.test.mjs. Here the model only follows the same events in real time.)
      case 'reserve': if (ra === 'granted') { m.lastAttemptAt = Tm; m.res = { gen: m.gen }; } break;
      case 'settle': if (hadRes) m.settle(Tm, a.ok, a.ok ? 'unknown' : a.code); break;
      case 'latch': m.fail(a.code, a.source, Tm); break;
      case 'restart': m.restart(Tm); break;
    }
    try { await sameOutputs(P, label); }
    catch (e) {
      const sa = P.a.g.snapshot(), sb = P.b.g.snapshot();
      if (JSON.stringify({ ...sa, next_allowed_at: null }) !== JSON.stringify({ ...sb, next_allowed_at: null }) || sa.next_allowed_at === sb.next_allowed_at) throw e;
      return justify(label, sa.next_allowed_at, sb.next_allowed_at);
    }
  }
  return 'same';
}
test('DEFECT-RECONNECT-02 guard | TESTED, fixed Dec 3 2026 | for every sequence of reserves, settles, latches, restarts, forward wall steps and time steps with no person code, the fixed class is identical to the frozen class of 57a54f1 until the first step where they differ, where the fixed class only still waits (backoff) while the true-elapsed-time model also waits and ends its wait no later than the model; next_allowed_at is never more than the longest configured wait ahead', async () => {
  let diverged = 0, runs = 0;
  // Non-decreasing schedules only: with a decreasing one (accepted today, DEFECT-AUTH-02) the burst rule, which after a
  // restart reads the wall clock in both classes, can miss a burst after a forward step and pick a later, shorter step.
  const rising = arbConfig.filter(c => c.backoff.every((v, i, b) => i === 0 || v >= b[i - 1]));
  await fc.assert(fc.asyncProperty(rising, arbStart, arbJumpRestart, async (cfg, start, actions) => { runs++; if (await jumpGuard(cfg, start, actions) === 'diverged') diverged++; }), {
    examples: [[DEFAULT_CFG, T0, [{ t: 'latch', code: 'timeout', source: 'propagation' }, { t: 'wall', ms: 5 * MIN }, { t: 'restart' }, { t: 'reserve', src: 'sign_in', explicit: false }]]],
  });
  // Before the fix no sequence reaches that step (the classes are equal); after it about 8% do (200 runs: about 16).
  console.log(`[DEFECT-RECONNECT-02 guard] ${runs} sequences, ${diverged} reached a step where the fix waits longer`);
});
