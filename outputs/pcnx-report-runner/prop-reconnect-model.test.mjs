// Model-based property tests of the AutoReconnect scheduler (auto-reconnect.mjs). The real object and a reference
// model of the documented rules (prop-reconnect-support.mjs) run the same random sequences of reserve, settle,
// propagation routes, latches, verified Home, a person's Connect, restarts and clock steps, from start instants around
// both 2026 daylight-saving changes and Pacific midnight. After every step the snapshot, the refusal verdict, the
// failure generation, the status message, the alerts and the validity of the state in memory and on disk must agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { CODES, PERSON_STATUS_MESSAGES, PROPAGATION_BURST_MS, explicitRequest, isRefusal } from './auto-reconnect.mjs';
import { MIN, SEC, H, iso, arbStart, arbConfig, arbAction, arbAdvance, runTrace, harness, step, compareAll, memFs, WATCH } from './prop-reconnect-support.mjs';

const DEFAULT_CFG = { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 };
const T0 = Date.parse('2026-11-07T18:00:00Z');

test('B-DOC-038 B-DOC-039 B-DOC-041 B-DOC-042 B-DOC-047 B-DOC-052 B-DOC-054 B-DOC-055 B-DOC-065 B-DOC-066 B-DOC-067 B-DOC-068 B-DOC-069 B-DOC-070 | for every sequence of reserve/settle/routes/latches/verified Home/attended Connect/restarts and time steps (around DST and Pacific midnight), the real AutoReconnect agrees with the reference model of the documented rules at every step: backoff streak never stops, explicit Connect only waits the gap, over-budget spacing and Pacific-day rollover, watch-only and person waits, burst rule and session_expired mapping, alerts once per streak, durable across restart, status text, and every state it writes is valid', async () => {
  const original = {
    cfg: DEFAULT_CFG, start: T0,
    actions: [{ t: 'reserve', src: 'sign_in', explicit: false }, { t: 'settle', ok: false, code: 'timeout' }, { t: 'toNext', d: -1000 }, { t: 'reserve', src: 'sign_in', explicit: false }, { t: 'toNext', d: 0 },
      { t: 'reserve', src: 'sign_in', explicit: false }, { t: 'settle', ok: false, code: 'mfa_required' }, { t: 'adv', ms: 6 * H }, { t: 'reserve', src: 'sign_in', explicit: true }, { t: 'restart' }, { t: 'home' },
      { t: 'cycle', k: 62 }, { t: 'toNext', d: 0 }, { t: 'reserve', src: 'sign_in', explicit: false }],
  };
  await fc.assert(fc.asyncProperty(arbConfig, arbStart, fc.array(arbAction(), { maxLength: 50, size: 'large' }), async (cfg, start, actions) => {
    await runTrace({ cfg, start, actions });
  }), { examples: [[original.cfg, original.start, original.actions]] });
});

// After a backoff streak of length n (any codes that are not person codes), the wait before the next unattended
// attempt is backoff[min(n, len) - 1] after the failure, measured in real elapsed time, forever (no stop).
test('B-DOC-038 | a failure streak of any length is never a stop: after the n-th consecutive ordinary failure the next unattended attempt is allowed exactly backoff[min(n,len)-1] minutes (or the gap, if longer) after it, and refused one second before', async () => {
  await fc.assert(fc.asyncProperty(arbConfig, fc.integer({ min: 1, max: 14 }), fc.constantFrom('timeout', 'not_ready', 'exception', 'unknown', 'popup_limit', 'whatever'), async (cfg, n, code) => {
    const X = await harness({ cfg, start: T0 });
    for (let i = 1; i <= n; i++) {
      const r = await X.g.reserve('sign_in');
      await X.g.settle(r, { ok: false, stop_code: code });
      const wait = Math.max(cfg.backoff[Math.min(i, cfg.backoff.length) - 1] * MIN, cfg.gap * MIN);
      assert.equal(X.g.snapshot().next_allowed_at, iso(X.h.now + wait));
      X.h.advance(wait - SEC);
      await assert.rejects(X.g.reserve('sign_in'), e => isRefusal(e) && e.code === CODES.COOLDOWN);
      X.h.advance(SEC);
      assert.equal(X.g.check('sign_in'), null);
      assert.equal(X.g.stopped, false);
    }
  }));
});

// B-DOC-067 stated without the model: with only propagation failures, backoff_step equals the number of clusters,
// where a failure joins the previous cluster when it comes at most PROPAGATION_BURST_MS after the previous failure;
// restarts between failures do not change that (the persisted failure time is used).
test('B-DOC-067 | propagation failures cluster: backoff_step equals the number of bursts (a failure within 60 s of the previous failure joins its burst), in process and across restarts; a main-window failure always adds a step', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ gap: fc.oneof(fc.constantFrom(0, 1, 59, 60, 61, 120, 300).map(s => s * SEC), fc.integer({ min: 0, max: 400 }).map(s => s * SEC)), restart: fc.boolean(), main: fc.boolean() }), { minLength: 1, maxLength: 12 }),
    async events => {
      const cfg = { ...DEFAULT_CFG, backoff: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
      const X = await harness({ cfg, start: T0 });
      let steps = 0, last = null;
      for (const [i, e] of events.entries()) {
        X.h.advance(e.gap);
        if (e.restart) await X.reopen();
        const now = X.h.now;
        await X.g.latch('timeout', e.main ? 'sign_in' : 'propagation');
        if (e.main || i === 0 || now - last > PROPAGATION_BURST_MS) steps++;
        last = now;
        assert.equal(X.g.snapshot().backoff_step, Math.min(steps, X.g.snapshot().consecutive_failures));
        assert.equal(X.g.snapshot().backoff_step, steps);
      }
    }), { examples: [[[{ gap: 0, restart: false, main: false }, { gap: 0, restart: false, main: false }, { gap: 0, restart: false, main: false }, { gap: 0, restart: false, main: false }]], [[{ gap: 0, restart: false, main: false }, { gap: 360 * SEC, restart: false, main: false }, { gap: 360 * SEC, restart: false, main: false }]], [[{ gap: 0, restart: false, main: false }, { gap: 30 * SEC, restart: true, main: false }]]] });
});

// ---- real-object-only sequences (no model): watch-only waits, wall-clock jumps ------------------------------------
// A production-reachable action set: no latch() (it has no production caller), no verified Home, no attended clear.
const arbWatchAction = fc.oneof(
  { weight: 4, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('reserve'), explicit: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: fc.constantFrom('mfa_required', 'identity_unresolved', 'timeout', 'not_ready', 'credentials_required') }) },
  { weight: 3, arbitrary: fc.constant({ t: 'routeOpen' }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('routeClose'), outcome: fc.constantFrom('ok', 'ok', 'mfa_required', 'timeout') }) },
  { weight: 1, arbitrary: fc.constant({ t: 'restart' }) },
  { weight: 1, arbitrary: fc.constant({ t: 'attended' }) },
  { weight: 1, arbitrary: fc.integer({ min: 60, max: 3 * 3600 }).map(s => ({ t: 'wallBack', ms: s * SEC })) },
);
async function realStep(X, a) {
  const g = () => X.g;
  switch (a.t) {
    case 'adv': X.h.advance(a.ms); return null;
    case 'wallBack': X.h.jumpWall(-a.ms); g().check('sign_in'); return null;
    case 'reserve': try { X.res ??= null; const r = await (a.explicit ? explicitRequest(() => g().reserve('sign_in')) : g().reserve('sign_in')); X.res = r; return 'granted'; } catch (e) { if (!isRefusal(e)) throw e; return e.code; }
    case 'settle': if (X.res) { await g().settle(X.res, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); X.res = null; } return null;
    case 'routeOpen': { if (X.routes.length >= 2) return null; const r = g().openRoute(); if (await g().prepareRoute(r)) await g().closeRoute(r, { issued: false, verified: false }); else X.routes.push(r); return null; }
    case 'routeClose': { const r = X.routes.shift(); if (!r) return null; const ok = a.outcome === 'ok', revoked = g().routeRevoked(r); await g().closeRoute(r, { issued: true, verified: ok && !revoked, stop_code: ok ? 'not_ready' : a.outcome }); return null; }
    case 'restart': await X.reopen(); return null;
    case 'attended': { const auth = g().beginAttended(); await g().noteAttendedConnect(auth, { outcome: 'not_ready' }); return null; }
  }
}
// Runs the actions; returns the first action index at which a reservation was granted while a watch-only wait that
// no verified Home ended had been recorded earlier, or -1.
async function watchOnlyBreach(actions) {
  const X = await harness({ cfg: DEFAULT_CFG, start: T0 });
  let watching = false;
  for (const [i, a] of actions.entries()) {
    const r = await realStep(X, a);
    if (watching && r === 'granted') return i;
    if (WATCH.has(X.g.snapshot().person_needed)) watching = true;
  }
  return -1;
}
test('B-DOC-042 | TESTED, fixed Dec 3 2026 (DEFECT-RECONNECT-01) | once a verification (MFA) or unrecognised-identity prompt may be waiting, no unattended or explicit attempt is granted until a verified Home, whatever other failures, restarts or clock steps follow', async () => {
  await fc.assert(fc.asyncProperty(fc.array(arbWatchAction, { maxLength: 40, size: 'large' }), async actions => {
    assert.equal(await watchOnlyBreach(actions), -1);
  }));
});
// The four paths that ended the watch-only wait until Dec 3 2026 (these were pins of that behaviour). Each now records
// its failure (code, streak, generation) but keeps the wait: the reservation 10 minutes later is refused, the status
// still names the prompt, and a verified Home still ends it.
const MFA_THEN = rest => [{ t: 'reserve', explicit: false }, ...rest];
async function keptWait(actions, code) {
  assert.equal(await watchOnlyBreach(actions), -1);
  const X = await harness({ cfg: DEFAULT_CFG, start: T0 });
  const results = [];
  for (const a of actions) results.push(await realStep(X, a));
  assert.equal(results.at(-1), CODES.VERIFICATION, 'the attempt 10 minutes later is refused: a verification prompt may be waiting');
  const s = X.g.snapshot();
  assert.deepEqual([s.needs_person, s.person_needed, s.last_failure_code], [true, 'mfa_required', code]);
  assert.equal(X.g.statusMessage(), PERSON_STATUS_MESSAGES.mfa_required);
  for (const r of X.routes.splice(0)) await X.g.closeRoute(r, { issued: false, verified: false });
  assert.equal(await X.g.noteVerifiedHome(), true, 'a verified Home still ends it');
  assert.equal(X.g.snapshot().needs_person, false);
}
test('DEFECT-RECONNECT-01 pin (a), fixed Dec 3 2026 | a propagation route that acted during the attempt and closes after the MFA failure records not_ready but keeps the watch-only wait; no attempt is granted 10 minutes later', async () => {
  await keptWait(MFA_THEN([{ t: 'routeOpen' }, { t: 'settle', ok: false, code: 'mfa_required' }, { t: 'routeClose', outcome: 'ok' }, { t: 'adv', ms: 10 * MIN }, { t: 'reserve', explicit: false }]), 'not_ready');
});
test('DEFECT-RECONNECT-01 pin (b), fixed Dec 3 2026 | a worker MFA failure during a main attempt, then that attempt\'s late success, records unknown but keeps the watch-only wait', async () => {
  await keptWait(MFA_THEN([{ t: 'routeOpen' }, { t: 'routeClose', outcome: 'mfa_required' }, { t: 'settle', ok: true }, { t: 'adv', ms: 10 * MIN }, { t: 'reserve', explicit: false }]), 'unknown');
});
test('DEFECT-RECONNECT-01 pin (c), fixed Dec 3 2026 | the wall clock moving back more than two minutes while MFA may be waiting records clock_invalid but keeps the watch-only wait', async () => {
  await keptWait(MFA_THEN([{ t: 'settle', ok: false, code: 'mfa_required' }, { t: 'adv', ms: MIN }, { t: 'wallBack', ms: 5 * MIN }, { t: 'adv', ms: 15 * MIN }, { t: 'reserve', explicit: false }]), 'clock_invalid');
});
test('DEFECT-RECONNECT-01 pin (d), fixed Dec 3 2026 | a restart while a propagation route that started before the MFA failure is still marked in flight records interrupted but keeps the watch-only wait', async () => {
  await keptWait(MFA_THEN([{ t: 'routeOpen' }, { t: 'settle', ok: false, code: 'mfa_required' }, { t: 'restart' }, { t: 'adv', ms: 10 * MIN }, { t: 'reserve', explicit: false }]), 'interrupted');
});

// B-DOC-048: the wall clock may jump forward at any time; uptime and monotonic advance by the true elapsed time. The
// waits that are durations (minimum gap, failure backoff, person retry) must hold in true elapsed time: every granted
// unattended reservation is one the true-time model also allows. Budget is left out (the day boundary follows the wall).
function arbJumpActions(withRestart) {
  return fc.array(fc.oneof(
    { weight: 4, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
    { weight: 2, arbitrary: fc.oneof(fc.constantFrom(5, 30, 60, 600, 1440).map(m => m * MIN), fc.integer({ min: 1, max: 48 * 60 }).map(m => m * MIN)).map(ms => ({ t: 'jump', ms })) },
    { weight: 5, arbitrary: fc.record({ t: fc.constant('reserve'), explicit: fc.boolean() }) },
    { weight: 5, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: fc.constantFrom('timeout', 'credentials_required', 'not_ready') }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('latch'), code: fc.constantFrom('timeout', 'session_expired') }) },
    ...(withRestart ? [{ weight: 2, arbitrary: fc.constant({ t: 'restart' }) }] : []),
  ), { maxLength: 40, size: 'large' });
}
async function earlyGrant(actions) {
  const cfg = { ...DEFAULT_CFG, max: Infinity };
  const X = await harness({ cfg: { ...cfg, max: 144 }, start: T0 }), m = X.m;
  m.cfg = cfg;
  for (const [i, a] of actions.entries()) {
    const T = X.T();
    switch (a.t) {
      case 'adv': X.h.advance(a.ms); break;
      case 'jump': X.h.jumpWall(a.ms); break;
      case 'reserve': {
        let r = null;
        try { r = await (a.explicit ? explicitRequest(() => X.g.reserve('sign_in')) : X.g.reserve('sign_in')); } catch (e) { if (!isRefusal(e)) throw e; }
        if (r) { if (m.check(T, a.explicit)) return { at: i, model: m.check(T, a.explicit) }; m.reserve(T, a.explicit); X.res = r; }
        break;
      }
      case 'settle': if (X.res) { m.settle(T, a.ok, a.ok ? 'unknown' : a.code); await X.g.settle(X.res, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); X.res = null; } break;
      case 'latch': m.fail(a.code, 'propagation', T); await X.g.latch(a.code, 'propagation'); break;
      case 'restart': m.restart(T); await X.reopen(); break;
    }
  }
  return null;
}
test('B-DOC-048 | in one process, a forward wall-clock jump never shortens the minimum gap, a failure backoff or a person retry wait: every granted reservation is allowed by the true-elapsed-time model', async () => {
  await fc.assert(fc.asyncProperty(arbJumpActions(false), async actions => { assert.equal(await earlyGrant(actions), null); }), {
    examples: [[[{ t: 'reserve', explicit: false }, { t: 'settle', ok: false, code: 'timeout' }, { t: 'jump', ms: 24 * H }, { t: 'reserve', explicit: false }]]],
  });
});
test('B-DOC-048 | TESTED, fixed Dec 3 2026 (DEFECT-RECONNECT-02) | after a restart in the same boot, a forward wall-clock jump never shortens a failure backoff or person wait (only the documented reboot limit may)', async () => {
  await fc.assert(fc.asyncProperty(arbJumpActions(true), async actions => { assert.equal(await earlyGrant(actions), null); }), {
    examples: [[[{ t: 'latch', code: 'timeout' }, { t: 'jump', ms: 5 * MIN }, { t: 'restart' }, { t: 'reserve', explicit: false }]]],
  });
});
// The pin of the old behaviour (until Dec 3 2026 the 5-minute backoff was skipped here), now asserting the fix: the
// restarted connector reads the failure's uptime anchor and waits the 5 minutes in real elapsed time, no longer.
test('DEFECT-RECONNECT-02 pin, fixed Dec 3 2026 | a propagation failure, a 5-minute forward wall jump and a restart: the 5-minute backoff is kept in real elapsed time (refused at once and one second before, granted at 5 minutes)', async () => {
  const actions = [{ t: 'latch', code: 'timeout' }, { t: 'jump', ms: 5 * MIN }, { t: 'restart' }, { t: 'reserve', explicit: false }];
  assert.equal(await earlyGrant(actions), null);
  const X = await harness({ cfg: DEFAULT_CFG, start: T0 });
  await X.g.latch('timeout', 'propagation');
  X.h.jumpWall(5 * MIN); await X.reopen();
  await assert.rejects(X.g.reserve('sign_in'), e => isRefusal(e) && e.code === CODES.COOLDOWN && e.auto_reconnect_reason === 'backoff');
  assert.equal(X.g.snapshot().next_allowed_at, iso(X.h.now + 5 * MIN), 'the wait is the configured 5 minutes from the failure, measured in real time');
  X.h.advance(5 * MIN - SEC);
  assert.ok(X.g.check('sign_in'), 'still waiting one second before');
  X.h.advance(SEC);
  assert.equal(X.g.check('sign_in'), null, 'allowed at 5 real minutes');
});

// B-DOC-046: the wall clock moves back by d after some history. A last attempt more than FUTURE_TOLERANCE_MS ahead of
// the clock counts exactly one clock_invalid failure (running: at the next check; on load: any stored time), and the
// next allowed time is never frozen far ahead: at most the longest configured wait (plus the tolerance) after now.
test('B-DOC-046 | for every backward wall-clock step d after any history, clock_invalid is recorded exactly when a stored time is more than two minutes ahead of the clock, and next_allowed_at is never more than the longest configured wait ahead', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ adv: arbAdvance, ok: fc.boolean(), code: fc.constantFrom('timeout', 'not_ready', 'credentials_required'), settleAfter: fc.constantFrom(0, 30, 200).map(s => s * SEC) }), { maxLength: 6 }),
    fc.oneof(fc.constantFrom(0, 60, 119, 120, 121, 180, 3600, 86400 * 3).map(s => s * SEC), fc.integer({ min: 0, max: 86400 }).map(s => s * SEC)),
    fc.boolean(),
    async (history, d, viaLoad) => {
      const X = await harness({ cfg: DEFAULT_CFG, start: T0 });
      for (const e of history) {
        X.h.advance(e.adv);
        let r; try { r = await X.g.reserve('sign_in'); } catch (err) { if (!isRefusal(err)) throw err; continue; }
        X.h.advance(e.settleAfter);
        await X.g.settle(r, e.ok ? { ok: true } : { ok: false, stop_code: e.code });
      }
      const before = X.g.snapshot(), s = X.g.state;
      X.h.jumpWall(-d);
      const now = X.h.now, ahead = k => s[k] !== null && Date.parse(s[k]) > now + 120000;
      const expected = viaLoad ? ['last_attempt_at', 'last_failure_at', 'last_verified_auth_at', 'failing_since', 'person_needed_since'].some(ahead) : ahead('last_attempt_at');
      if (viaLoad) await X.reopen(); else X.g.check('sign_in');
      const after = X.g.snapshot();
      assert.equal(after.consecutive_failures, before.consecutive_failures + (expected ? 1 : 0));
      if (expected) assert.equal(after.last_failure_code, 'clock_invalid');
      if (after.next_allowed_at) assert.ok(Date.parse(after.next_allowed_at) - now <= Math.max(30, 5, 60) * MIN + 120000, `next_allowed_at ${after.next_allowed_at} is ${(Date.parse(after.next_allowed_at) - now) / MIN} min ahead`);
    }));
});
