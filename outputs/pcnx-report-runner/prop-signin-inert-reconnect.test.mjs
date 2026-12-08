// Dec 8 2026 (signin_inert_recovery): the retry schedule after a failed main-window pass that left an inert sign-in page.
// 1. On every sequence with no inert failure (switch on), and on every sequence at all with the switch off, the changed
//    AutoReconnect class behaves byte for byte like the frozen class of 096c5a3 (prop-signin-inert-frozen-reconnect.mjs):
//    every verdict and return value, snapshot, status message, in-memory state, state file, journal line and alert,
//    across restarts, wall-clock steps, routes, late outcomes and write faults.
// 2. The pure timing rule (signin-inert.mjs quickAttemptWait) with no quick attempt equals a frozen copy of today's rule.
// 3. With the switch on: an inert failure allows the next attempt about 30 s later, once; a second inert failure in a row
//    gives today's time; every other refusal (in flight, verification, budget, person wait) still applies.
// In-memory fs and injected clocks (prop-reconnect-support.mjs); no disk, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import * as fixed from './auto-reconnect.mjs';
import * as frozen from './prop-signin-inert-frozen-reconnect.mjs';
import { configureSigninInert, quickAttemptWait, INERT_QUICK_RETRY_MS } from './signin-inert.mjs';
import { MIN, SEC, memFs, clocks, toConfigJson, arbAdvance, arbConfig, arbStart, SOURCES_GEN, readJournal } from './prop-reconnect-support.mjs';

const DIR = 'mem-ar', T0 = Date.parse('2026-12-08T09:29:00Z');
const DEFAULT_CFG = { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 };
test.afterEach(() => configureSigninInert({}));

// ---- two instances on one clock: the changed class and the frozen oracle ---------------------------------------------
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
async function act(S, a) {
  const g = S.g, mod = S.mod;
  switch (a.t) {
    case 'reserve': {
      if (S.res) return 'skip';
      try { S.res = await (a.explicit ? mod.explicitRequest(() => g.reserve(a.src)) : g.reserve(a.src)); return 'granted'; } catch (e) { return verdictOf(mod, e); }
    }
    case 'settle': { if (!S.res) return 'skip'; const r = S.res; S.res = null; await g.settle(r, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); return 'settled'; }
    // What a main-window pass ending `timeout` on an inert page does: the scope records the failure (failRouting with the
    // reservation), signInRouted reports the inert verdict (the frozen class has no such method), then the attempt settles.
    case 'inertFail': {
      if (!S.res) return 'skip';
      const r = S.res; S.res = null;
      g.failRouting('timeout', a.src ?? 'sign_in', r);
      const noted = g.noteInertFailure?.(r) ?? false;
      await g.settle(r, { ok: false, stop_code: 'timeout' });
      return noted === true ? 'quick' : 'no_quick';
    }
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
      await g.closeRoute(route, { issued: route.durable, verified: ok && !g.routeRevoked(route), stop_code: ok ? 'not_ready' : a.outcome });
      return 'closed';
    }
    case 'check': return g.check(a.src, { explicit: a.explicit });
    case 'propagationBlocked': return g.propagationBlocked();
    case 'restart': S.g = await S.open(); S.res = null; S.routes = []; return 'restarted';
    default: throw new Error(`unknown action ${a.t}`);
  }
}
async function quiesce(S) { for (let i = 0; i < 20 && S.g.pendingAnnounce; i++) await S.g.pendingAnnounce; await S.g.writes; }
async function both(P, a) {
  switch (a.t) {
    case 'adv': P.h.advance(a.ms); return;
    case 'wall': P.h.jumpWall(a.ms); return;
    case 'fs': P.down.on = a.down; return;
    case 'toNext': { const n = P.a.g.snapshot().next_allowed_at; if (n) P.h.advance(Math.max(0, Date.parse(n) - P.h.now + a.d)); return; }
    case 'restart': P.h.newProcess(); break;
  }
  const ra = await act(P.a, a); await quiesce(P.a);
  const rb = await act(P.b, a); await quiesce(P.b);
  // The frozen class has no inert verdict, so an inert failure reads 'no_quick' there; the changed class must say the same
  // (the switch is off, or the sequence has no inert failure).
  assert.deepEqual(ra, rb, `result of ${JSON.stringify(a)}`);
}
const files = fs => [...fs.files.entries()].filter(([p]) => !p.endsWith('.tmp')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
async function sameOutputs(P, label) {
  const { a, b } = P;
  const sa = a.g.snapshot(), sb = b.g.snapshot();
  await quiesce(a); await quiesce(b);
  assert.deepEqual(sa, sb, `${label}: snapshot`);
  for (const src of ['sign_in', 'unscoped', 'propagation']) for (const explicit of [false, true]) assert.deepEqual(a.g.check(src, { explicit }), b.g.check(src, { explicit }), `${label}: check ${src} ${explicit}`);
  assert.deepEqual(a.g.propagationBlocked(), b.g.propagationBlocked(), `${label}: propagationBlocked`);
  await quiesce(a); await quiesce(b);
  assert.equal(a.g.statusMessage(), b.g.statusMessage(), `${label}: status message`);
  assert.deepEqual(a.g.state, b.g.state, `${label}: in-memory state`);
  assert.deepEqual(files(a.fs), files(b.fs), `${label}: state file, anchor, journal and every other file`);
  assert.deepEqual(a.alerts, b.alerts, `${label}: alerts`);
}

const ALL_CODES = [...fixed.FAILURE_CODES, 'whatever', 'timeout', 'not_ready'];
function arbActions({ inert }) {
  const arbCode = fc.constantFrom(...ALL_CODES);
  const a = [
    { weight: 6, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
    { weight: 2, arbitrary: fc.constantFrom(5, 29, 30, 31, 45, 60, 299, 301).map(s => ({ t: 'adv', ms: s * SEC })) },
    { weight: 3, arbitrary: fc.constantFrom(-1000, 0, 0, 1000).map(d => ({ t: 'toNext', d })) },
    { weight: 8, arbitrary: fc.record({ t: fc.constant('reserve'), src: fc.constantFrom(...SOURCES_GEN), explicit: fc.boolean() }) },
    { weight: 6, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: arbCode }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('latch'), code: arbCode, source: fc.constantFrom('propagation', 'sign_in', 'load') }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('routeOpen'), idle: fc.boolean() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('routeClose'), which: fc.nat(3), outcome: fc.oneof(fc.constant('ok'), arbCode) }) },
    { weight: 2, arbitrary: fc.constant({ t: 'home' }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('attended'), clear: fc.boolean() }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('check'), src: fc.constantFrom('sign_in', 'propagation'), explicit: fc.boolean() }) },
    { weight: 1, arbitrary: fc.constant({ t: 'propagationBlocked' }) },
    { weight: 1, arbitrary: fc.constant({ t: 'restart' }) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 6 * 3600 }).map(s => ({ t: 'wall', ms: -s * SEC })) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 600 }).map(m => ({ t: 'wall', ms: m * MIN })) },
    { weight: 1, arbitrary: fc.boolean().map(down => ({ t: 'fs', down })) },
  ];
  if (inert) a.push({ weight: 8, arbitrary: fc.record({ t: fc.constant('inertFail'), src: fc.constantFrom('sign_in', 'auto_sign_in') }) });
  return fc.array(fc.oneof(...a), { maxLength: 40, size: 'large' });
}
async function runPair(cfg, start, actions) {
  const P = await pair({ cfg, start });
  await sameOutputs(P, 'load');
  for (const [i, a] of actions.entries()) { await both(P, a); await sameOutputs(P, `step ${i} ${a.t}`); }
}

// ---- 1. identical to the frozen class -----------------------------------------------------------------------------------
test('signin-inert schedule 1a | switch on, no inert failure: every verdict, snapshot, state, file, journal line and alert equals the frozen class of 096c5a3', async () => {
  configureSigninInert({});
  await fc.assert(fc.asyncProperty(arbConfig, arbStart, arbActions({ inert: false }), runPair), {
    examples: [[DEFAULT_CFG, T0, [{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'settle', ok: false, code: 'timeout' }, { t: 'adv', ms: 31 * SEC }, { t: 'reserve', src: 'sign_in', explicit: false }, { t: 'toNext', d: 0 }, { t: 'reserve', src: 'sign_in', explicit: false }]]],
  });
});
test('signin-inert schedule 1b | switch off (config signin_inert_recovery:false), inert failures included: identical to the frozen class in every respect', async () => {
  assert.equal(configureSigninInert({ signin_inert_recovery: false }), false);
  await fc.assert(fc.asyncProperty(arbConfig, arbStart, arbActions({ inert: true }), runPair), {
    examples: [[DEFAULT_CFG, T0, [{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'inertFail', src: 'sign_in' }, { t: 'adv', ms: 31 * SEC }, { t: 'reserve', src: 'sign_in', explicit: false }, { t: 'check', src: 'sign_in', explicit: true }]]],
  });
});

// ---- 2. the pure timing rule without a quick attempt is today's rule ------------------------------------------------------
// FROZEN COPY of today's (096c5a3) AutoReconnect.check selection, as a function of the same inputs: consider() over the
// gap and failure waits (today), then the budget, which wins a tie. Never edit.
function todayRuleFrozen(today, budget) {
  let best = null;
  const consider = (remaining, code, reason) => { if (remaining > 0 && (!best || remaining >= best.remaining)) best = { remaining, code, reason }; };
  if (today) consider(today.remaining, today.code, today.reason);
  if (budget) consider(budget.remaining, budget.code, budget.reason);
  return best;
}
const arbWait = (code, reasons) => fc.option(fc.record({ remaining: fc.oneof(fc.integer({ min: 1, max: 3 * 3600000 }), fc.constantFrom(1, 1000, 29999, 30000, 30001, 300000)), code: fc.constant(code), reason: fc.constantFrom(...reasons) }), { nil: null });
test('signin-inert schedule 2 | quickAttemptWait with no quick attempt equals the frozen copy of today\'s rule for every input; with one it only ever shortens the gap/backoff wait to 30 s after the failure and never beats the budget', () => {
  fc.assert(fc.property(arbWait('AUTO_RECONNECT_COOLDOWN', ['gap', 'backoff', 'person_needed']), arbWait('AUTO_RECONNECT_BUDGET', ['budget']), fc.option(fc.record({ since_failure_ms: fc.integer({ min: 0, max: 600000 }) }), { nil: null }), (today, budget, quick) => {
    const plain = v => (v === null ? null : { ...v });
    assert.deepEqual(plain(quickAttemptWait(today, budget, null)), plain(todayRuleFrozen(today, budget)));
    const old = todayRuleFrozen(today, budget), now = quickAttemptWait(today, budget, quick);
    if (!quick) return;
    // Never later than today; never earlier than 30 s after the failure unless today already allowed it; budget unchanged.
    assert.ok((now?.remaining ?? 0) <= (old?.remaining ?? 0));
    if (budget) assert.ok((now?.remaining ?? 0) >= budget.remaining);
    const quickLeft = Math.max(0, INERT_QUICK_RETRY_MS - quick.since_failure_ms);
    assert.equal(now?.remaining ?? 0, Math.max(Math.min(today?.remaining ?? 0, quickLeft), budget?.remaining ?? 0));
  }));
});

// ---- 3. the quick attempt -------------------------------------------------------------------------------------------------
const ms = iso => Date.parse(iso);
async function single(cfg = DEFAULT_CFG) {
  const h = clocks(T0), down = { on: false }, fs = memFs({ fault: op => (down.on && ['open', 'write', 'rename', 'writeFile', 'append'].includes(op) ? 'EIO' : null) });
  const g = await fixed.AutoReconnect.open({ dir: DIR, config: toConfigJson(cfg), clock: h.clock, uptime: h.uptime, monotonic: h.monotonic, fs });
  const S = { mod: fixed, g, res: null, routes: [], fs, h, down };
  S.open = () => fixed.AutoReconnect.open({ dir: DIR, config: toConfigJson(cfg), clock: h.clock, uptime: h.uptime, monotonic: h.monotonic, fs });
  S.do = a => act(S, a).then(async r => { await quiesce(S); return r; });
  return S;
}
// Today's next_allowed_at for a plain failure streak (no budget, no person code): the later of the gap after the last
// attempt and the backoff step after the last failure.
const todayNext = (g, cfg = DEFAULT_CFG) => Math.max(ms(g.state.last_attempt_at) + cfg.gap * MIN, ms(g.state.last_failure_at) + cfg.backoff[Math.min(g.state.backoff_step, cfg.backoff.length) - 1] * MIN);

test('signin-inert schedule 3a | an inert failure allows the next attempt 30 s after the failure, once; that attempt failing inert again gives today\'s time', async () => {
  configureSigninInert({});
  const S = await single(), { g, h } = S;
  assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted');
  h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail', src: 'sign_in' }), 'quick');
  const failedAt = ms(g.state.last_failure_at);
  assert.equal(ms(g.snapshot().next_allowed_at), failedAt + 30 * SEC, 'about 30 s after the failure');
  h.advance(29 * SEC);
  const early = await S.do({ t: 'reserve', src: 'sign_in' });
  assert.deepEqual([early.code, early.reason], ['AUTO_RECONNECT_COOLDOWN', 'inert_retry']);
  h.advance(1 * SEC);
  assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted', 'the quick attempt');
  assert.equal(readJournal(S.fs, DIR).filter(e => e.event === 'reserve' && e.inert_quick === true).length, 1);
  h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail', src: 'sign_in' }), 'no_quick', 'a second inert failure in a row');
  assert.equal(ms(g.snapshot().next_allowed_at), todayNext(g), "today's schedule");
  assert.equal(ms(g.snapshot().next_allowed_at) - ms(g.state.last_failure_at), 10 * MIN);
  // A third in a row: still today's.
  h.advance(10 * MIN);
  assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted');
  h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail', src: 'sign_in' }), 'no_quick');
  assert.equal(ms(g.snapshot().next_allowed_at), todayNext(g));
});

test('signin-inert schedule 3b | an episode ends on a non-inert failure or a success: the next inert failure gets its quick attempt again; the quick attempt is used even when taken late', async () => {
  configureSigninInert({});
  const S = await single(), { g, h } = S;
  await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail' }), 'quick');
  h.advance(31 * SEC); await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC);
  await S.do({ t: 'settle', ok: false, code: 'timeout' }); // the quick attempt failed, not inert
  assert.equal(ms(g.snapshot().next_allowed_at), todayNext(g), "a non-inert failure: today's schedule");
  h.advance(10 * MIN); await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail' }), 'quick', 'a new episode');
  assert.equal(ms(g.snapshot().next_allowed_at), ms(g.state.last_failure_at) + 30 * SEC);
  // Taken late (after today's time would also allow it): still that episode's one quick attempt.
  h.advance(25 * MIN); await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail' }), 'no_quick');
  h.advance(30 * MIN); await S.do({ t: 'reserve', src: 'sign_in' });
  await S.do({ t: 'settle', ok: true });
  assert.equal(g.failures, 0);
  h.advance(5 * MIN); assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted'); h.advance(45 * SEC);
  assert.equal(await S.do({ t: 'inertFail' }), 'quick', 'after a success, a new episode');
});

test('signin-inert schedule 3c | every other refusal still applies: in flight, verification pending, person-needed wait, budget; a propagation failure or a restart ends the quick attempt', async () => {
  configureSigninInert({});
  // In flight: a second reservation is refused even inside the quick window.
  {
    const S = await single(), { g, h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    h.advance(31 * SEC);
    const route = g.openRoute(); assert.equal(await g.prepareRoute(route), 'backoff', 'propagation stays blocked by the backoff as today');
    await g.closeRoute(route, { issued: false, verified: false });
    assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted');
    const inFlight = g.check('sign_in'); assert.equal(inFlight.reason, 'in_flight');
  }
  // A propagation failure after the inert failure: no quick attempt (a failure that is not inert ends the episode).
  {
    const S = await single(), { g, h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    await g.latch('not_ready', 'propagation');
    h.advance(31 * SEC);
    assert.equal(ms(g.snapshot().next_allowed_at), todayNext(g));
  }
  // A person code recorded later (verification pending): watch-only, as today.
  {
    const S = await single(), { g, h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    await g.latch('mfa_required', 'sign_in');
    h.advance(31 * SEC);
    assert.equal(g.check('sign_in').code, 'AUTO_RECONNECT_VERIFICATION_PENDING');
  }
  // A person-needed wait (password prompt): an attempt started after the wait began ends it with its own timeout, as
  // today; when that pass left an inert page it then gets its quick attempt. While the wait holds there is none.
  {
    const S = await single(), { g, h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'settle', ok: false, code: 'credentials_required' });
    h.advance(10 * MIN); assert.equal(g.check('sign_in').reason, 'person_needed');
    h.advance(51 * MIN); await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC);
    // That attempt started after the wait began, so its own timeout ends the wait; it may then get its quick attempt.
    const r = await S.do({ t: 'inertFail' });
    assert.equal(g.state.person_needed, null); assert.equal(r, 'quick');
  }
  // Over the daily budget: the quick attempt does not bypass it.
  {
    const S = await single({ ...DEFAULT_CFG }), { g, h } = S;
    g.state = { ...g.state, day: fixed.pacificDay(h.now), attempts_day: 59 };
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    h.advance(31 * SEC);
    const v = g.check('sign_in'); assert.equal(v.code, 'AUTO_RECONNECT_BUDGET');
  }
  // A restart forgets the episode: today's schedule.
  {
    const S = await single(), { h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    h.newProcess(); await S.do({ t: 'restart' });
    h.advance(31 * SEC);
    assert.equal(ms(S.g.snapshot().next_allowed_at), todayNext(S.g));
  }
  // A failed reservation write does not use the quick attempt.
  {
    const S = await single(), { g, h } = S;
    await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
    h.advance(31 * SEC);
    S.down.on = true;
    const refused = await S.do({ t: 'reserve', src: 'sign_in' });
    assert.equal(refused.code, 'AUTO_RECONNECT_STATE_UNWRITABLE');
    S.down.on = false;
    assert.equal(await S.do({ t: 'reserve', src: 'sign_in' }), 'granted', 'still available after the failed write');
    assert.equal(readJournal(S.fs, DIR).filter(e => e.event === 'reserve' && e.inert_quick === true).length, 1);
    void g;
  }
});

test('signin-inert schedule 3d | an explicit Connect inside the quick window is allowed too (gap cut), and uses the episode\'s one quick attempt', async () => {
  configureSigninInert({});
  const S = await single(), { g, h } = S;
  await S.do({ t: 'reserve', src: 'sign_in' }); h.advance(45 * SEC); await S.do({ t: 'inertFail' });
  h.advance(10 * SEC);
  assert.equal(g.check('sign_in', { explicit: true }).reason, 'inert_retry');
  h.advance(21 * SEC);
  assert.equal(await S.do({ t: 'reserve', src: 'sign_in', explicit: true }), 'granted');
  await S.do({ t: 'settle', ok: false, code: 'timeout' });
  assert.equal(ms(g.snapshot().next_allowed_at), todayNext(g));
});

test('signin-inert schedule 3e | the switch is read afresh: on by default, off only for exactly false', () => {
  for (const [cfg, on] of [[{}, true], [undefined, true], [null, true], [{ signin_inert_recovery: true }, true], [{ signin_inert_recovery: 'false' }, true], [{ signin_inert_recovery: 0 }, true], [{ signin_inert_recovery: false }, false]]) assert.equal(configureSigninInert(cfg), on, JSON.stringify(cfg));
});
