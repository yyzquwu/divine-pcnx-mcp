// Property tests of the routing scopes in auto-reconnect.mjs: propagation routes, parallel routes under a random
// scheduler, failure dominance inside a scope, leaked capabilities, every public gate entry with and without a guard,
// routingAttempt's reserve/settle contract, attended authority, and the value-free journal. In-memory fs.
// This file never calls allowUngatedRoutingForTests: "no guard" must refuse here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { CODES, REFUSED, REASON_STOP_CODES, ATTENDED_MAX_MS, validState, isRefusal, routingAttempt, gateRoute, gatedBootstrap, installAutoReconnect, noteRoutingFailure, stopCodeFor, routingScope } from './auto-reconnect.mjs';
import { MIN, SEC, H, harness, readDisk, readJournal } from './prop-reconnect-support.mjs';

const T0 = Date.parse('2026-11-07T18:00:00Z');
const CFG = { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 };
const OK = { ready: true, reason: 'authenticated', popups: [], diagnostics: {} };
const notReady = reason => ({ ready: false, reason, popups: [], diagnostics: {} });
const REASONS = Object.keys(REASON_STOP_CODES).filter(r => !['latched', 'backoff', 'state_unwritable', 'failure_recorded', 'authority_ended'].includes(r));

// ---- B-DOC-058 one propagation route ------------------------------------------------------------------------------------
const arbOutcome = fc.oneof(fc.constant({ kind: 'ok' }), fc.constant({ kind: 'unclean' }), fc.constantFrom(...REASONS).map(reason => ({ kind: 'reason', reason })), fc.constant({ kind: 'throw' }));
test('B-DOC-058 | for every propagation route (k = 0..3 actions, any outcome: clean Home, not clean, any not-ready reason, an exception), the marker is on disk before the first action, the route is never budgeted, a failure is recorded exactly when k >= 1 and the outcome is not clean verified Home, and a route with no action writes nothing', async () => {
  await fc.assert(fc.asyncProperty(fc.nat(3), arbOutcome, fc.boolean(), async (k, out, history) => {
    const X = await harness({ cfg: CFG, start: T0 }), runner = { autoReconnect: X.g };
    if (history) { await X.g.settle(await X.g.reserve('sign_in'), { ok: true }); X.h.advance(MIN); }
    const fileBefore = X.fs.files.get('mem-ar\\auto-reconnect.json') ?? X.fs.files.get('mem-ar/auto-reconnect.json');
    const n0 = X.g.snapshot().consecutive_failures, attempts = X.g.snapshot().attempts_today;
    let diskAtFirst = null;
    const run = gateRoute(runner, { propagate: true, instrumented: true }, async cap => {
      for (let i = 0; i < k; i++) { const stop = await cap.prepare(); if (stop) return notReady(stop); if (i === 0) diskAtFirst = readDisk(X.fs, X.dir); cap.issued(); }
      if (out.kind === 'throw') throw new Error('synthetic');
      return out.kind === 'ok' ? OK : out.kind === 'unclean' ? { ...OK, clean: false } : notReady(out.reason);
    });
    if (out.kind === 'throw') await assert.rejects(run, /synthetic/); else await run;
    const failed = k >= 1 && out.kind !== 'ok';
    assert.equal(X.g.snapshot().consecutive_failures, n0 + (failed ? 1 : 0));
    if (failed) { const want = out.kind === 'reason' ? (REASON_STOP_CODES[out.reason] === 'identifier_required' ? 'session_expired' : REASON_STOP_CODES[out.reason]) : out.kind === 'throw' ? 'exception' : 'not_ready'; assert.equal(X.g.snapshot().last_failure_code, want); }
    if (k >= 1) assert.deepEqual([diskAtFirst?.in_flight, diskAtFirst?.in_flight_source], [true, 'propagation']);
    else assert.equal(X.fs.files.get('mem-ar\\auto-reconnect.json') ?? X.fs.files.get('mem-ar/auto-reconnect.json'), fileBefore, 'no action: nothing written');
    assert.equal(X.g.snapshot().attempts_today, attempts, 'not budgeted');
    assert.equal(X.g.snapshot().in_flight, false);
  }));
});

// ---- B-DOC-060 parallel routes ------------------------------------------------------------------------------------------
test('B-DOC-060 | for N parallel propagation routes with random action plans and any interleaving, no route acts after the first recorded failure, a verified Home is refused (and the streak kept) while any route is open, and when all succeed nothing is budgeted and in_flight ends false', async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({ actions: fc.integer({ min: 1, max: 3 }), fail: fc.option(fc.nat(3), { nil: null }) }), { minLength: 2, maxLength: 6 }), fc.boolean(), async (s, plans, streak) => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g, runner = { autoReconnect: g };
    if (streak) { await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' }); X.h.advance(H); }
    let actions = 0, failedAfter = null, open = 0, homeWhileOpen = 0;
    g.onRevoke(() => { failedAfter ??= actions; });
    const nBefore = g.snapshot().consecutive_failures;
    const routes = plans.map((p, idx) => gateRoute(runner, { propagate: true, instrumented: true }, async cap => {
      open++;
      try {
        for (let i = 0; i < p.actions; i++) {
          await s.schedule(Promise.resolve(), `r${idx} a${i}`);
          const stop = await cap.prepare(); if (stop) return notReady(stop);
          if (cap.validate()) return notReady('latched');
          actions++; cap.issued();
          if (await g.noteVerifiedHome()) homeWhileOpen++;
          if (p.fail === i) return notReady('timeout');
        }
        return OK;
      } finally { open--; }
    }).catch(e => { if (!isRefusal(e)) throw e; }));
    let done = 0; routes.forEach(p => p.then(() => done++));
    while (done < routes.length) { await s.waitAll(); await new Promise(r => setImmediate(r)); }
    await Promise.all(routes);
    if (failedAfter !== null) assert.equal(actions, failedAfter, 'no action after the first failure');
    assert.equal(homeWhileOpen, 0);
    if (failedAfter === null) { assert.equal(g.snapshot().consecutive_failures, nBefore, 'streak kept: routes do not reset it'); }
    assert.equal(g.snapshot().attempts_today, streak ? 1 : 0);
    assert.equal(g.snapshot().in_flight, false);
  }));
});

// ---- B-DOC-061 failure dominance; B-DOC-062 leaked capabilities ---------------------------------------------------------
const arbSub = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ t: 'gateOk' }) },
  { weight: 2, arbitrary: fc.constantFrom(...REASONS, 'weird_reason').map(reason => ({ t: 'gateFail', reason })) },
  { weight: 2, arbitrary: fc.constantFrom(...REASONS, 'weird_reason').map(reason => ({ t: 'note', reason })) },
  { weight: 1, arbitrary: fc.constant({ t: 'gateThrowCaught' }) },
  { weight: 1, arbitrary: fc.constant({ t: 'attemptThrowCaught' }) });
test('B-DOC-061 B-DOC-062 | inside a reservation or a propagation route, for any sequence of nested results (success, negative result, recorded failure, exception the caller catches), the first failure is the recorded outcome even when the route ends in success, nothing acts after it, the attempt counts once, and a capability leaked from the scope is refused after it closes', async () => {
  await fc.assert(fc.asyncProperty(fc.array(arbSub, { minLength: 1, maxLength: 8 }), fc.boolean(), async (subs, propagate) => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g, runner = { autoReconnect: g };
    let late = 0, first = null, leaked = null, anyAction = false;
    const act = r => async () => { if (first !== null) late++; anyAction = true; if (r instanceof Error) throw r; return r; };
    const body = async () => {
      leaked = routingScope()?.capability ?? null;
      for (const sub of subs) {
        switch (sub.t) {
          case 'gateOk': await gateRoute(runner, {}, act(OK)); break;
          case 'gateFail': { const before = late; let ran = false; await gateRoute(runner, {}, async () => { ran = true; return act(notReady(sub.reason))(); }); if (ran && late === before) first ??= stopCodeFor(sub.reason); break; }
          case 'note': noteRoutingFailure(sub.reason); first ??= stopCodeFor(sub.reason); break;
          case 'gateThrowCaught': { let ran = false; try { await gateRoute(runner, {}, async () => { ran = true; return act(new Error('synthetic'))(); }); } catch { /* the caller swallows it */ } if (ran) first ??= 'exception'; break; }
          case 'attemptThrowCaught': try { await routingAttempt(runner, { source: 'sign_in' }, async () => { throw new Error('synthetic'); }); } catch { /* swallowed */ } first ??= 'exception'; break;
        }
      }
      return OK;
    };
    let outerActed = false;
    if (propagate) await gateRoute(runner, { propagate: true, instrumented: true }, async cap => { const stop = await cap.prepare(); if (stop) return notReady(stop); cap.issued(); outerActed = true; return body(); });
    else await routingAttempt(runner, { source: 'sign_in', verify: async r => r?.ready === true }, body);
    const s = g.snapshot();
    assert.equal(late, 0, 'nothing acted after the first failure');
    if (first === null) assert.deepEqual([s.consecutive_failures, s.last_outcome], [0, 'ok']);
    else {
      assert.equal(s.consecutive_failures, 1, 'one attempt, one failure');
      assert.equal(s.last_failure_code, propagate && first === 'identifier_required' ? 'session_expired' : first);
    }
    assert.ok(outerActed || !propagate);
    assert.ok(leaked, 'a capability was visible inside the scope');
    assert.notEqual(leaked.validate(), null, 'leaked validate refused after close');
    assert.notEqual(await leaked.prepare(), null, 'leaked prepare refused after close');
  }), { examples: [[[{ t: 'gateFail', reason: 'timeout' }, { t: 'gateOk' }], true], [[{ t: 'note', reason: 'mfa_required' }, { t: 'gateOk' }], false], [[{ t: 'gateThrowCaught' }, { t: 'gateOk' }], true]] });
});

// ---- B-DOC-063 every public entry, with and without a guard --------------------------------------------------------------
const ENTRIES = ['gate', 'gatePropagate', 'attempt', 'attemptQuiet', 'bootstrap', 'bootstrapPropagate'];
test('B-DOC-063 | for every public routing entry (gateRoute, routingAttempt, gatedBootstrap; propagate or not; nested in an attempt or not) and every guard placement (none, the runner\'s own, process-wide, both), the routing callback runs only inside a durable reservation or route of the right guard; with no guard it never runs and the call is refused; a nested route never reserves again', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('none', 'own', 'installed', 'both'), fc.constantFrom(...ENTRIES), fc.boolean(), async (placement, entry, nested) => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g;
    const other = placement === 'both' ? (await harness({ cfg: CFG, start: T0, dir: 'mem-other' })).g : null;
    const runner = placement === 'own' || placement === 'both' ? { autoReconnect: g } : {};
    const uninstall = placement === 'installed' ? installAutoReconnect(g) : placement === 'both' ? installAutoReconnect(other) : () => {};
    let ran = 0, outside = 0;
    const callee = async () => { ran++; if (!g.state.in_flight || !readDisk(X.fs, X.dir)?.in_flight) outside++; return OK; };
    const call = () => {
      switch (entry) {
        case 'gate': return gateRoute(runner, {}, callee);
        case 'gatePropagate': return gateRoute(runner, { propagate: true }, callee);
        case 'attempt': return routingAttempt(runner, { source: 'sign_in', verify: async () => true }, () => gateRoute(runner, {}, callee));
        case 'attemptQuiet': return routingAttempt(runner, { source: 'sign_in', quiet: true, verify: async () => true }, () => gateRoute(runner, {}, callee));
        case 'bootstrap': return gatedBootstrap(runner, callee)({}, () => true, {});
        case 'bootstrapPropagate': return gatedBootstrap(runner, callee)({}, () => true, { propagate: true });
      }
    };
    let refused = null, result;
    try { result = nested && placement !== 'none' ? await routingAttempt(runner, { source: 'sign_in', verify: async () => true }, call) : await call(); }
    catch (e) { if (!isRefusal(e)) throw e; refused = e.code; }
    finally { uninstall(); }
    if (placement === 'none') {
      assert.equal(ran, 0);
      assert.ok(refused === CODES.STOPPED || (entry === 'attemptQuiet' && result === REFUSED), `${entry}: ${refused} ${String(result)}`);
      return;
    }
    assert.equal(ran, 1); assert.equal(outside, 0, 'the callback ran inside a durable reservation or route');
    if (placement === 'both') assert.equal(other.snapshot().attempts_today, 0, 'the runner\'s own guard wins');
    const propagated = !nested && (entry === 'gatePropagate' || entry === 'bootstrapPropagate');
    assert.equal(g.snapshot().attempts_today, propagated ? 0 : 1, 'one reservation, never two');
  }));
});

// ---- B-DOC-064 routingAttempt contract ----------------------------------------------------------------------------------
test('B-DOC-064 | for every routing behaviour (resolve, throw, throw a routing exception, record a challenge then resolve) and verifier (true, false, throws), routingAttempt reserves once before routing and settles once before it returns or throws: the outcome is ok only for a verified clean run, else the challenge\'s code, exception, or not_ready; the error is rethrown; a quiet refusal returns REFUSED without running or journaling', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('resolve', 'throw', 'routingThrow', 'challenge'), fc.constantFrom(...REASONS), fc.constantFrom('true', 'false', 'throws'), fc.boolean(), async (behaviour, reason, verifier, inBackoff) => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g, runner = { autoReconnect: g };
    if (inBackoff) await g.settle(await g.reserve('sign_in'), { ok: false, stop_code: 'timeout' });
    const n0 = g.snapshot().consecutive_failures, lines0 = readJournal(X.fs, X.dir).length;
    let ran = false, sawInFlight = null;
    const err = behaviour === 'routingThrow' ? Object.assign(new Error('synthetic'), { routing_exception: true }) : new Error('synthetic');
    const fn = async () => {
      ran = true; sawInFlight = readDisk(X.fs, X.dir)?.in_flight;
      if (behaviour === 'throw' || behaviour === 'routingThrow') throw err;
      if (behaviour === 'challenge') noteRoutingFailure(reason);
      return 'value';
    };
    const verify = async () => { if (verifier === 'throws') throw new Error('verify'); return verifier === 'true'; };
    if (inBackoff) {
      assert.equal(await routingAttempt(runner, { source: 'sign_in', quiet: true, verify }, fn), REFUSED);
      assert.equal(ran, false); assert.equal(readJournal(X.fs, X.dir).length, lines0, 'quiet: no journal line');
      return;
    }
    let thrown = null, out;
    try { out = await routingAttempt(runner, { source: 'sign_in', verify }, fn); } catch (e) { thrown = e; }
    assert.equal(sawInFlight, true, 'reserved before routing');
    const lines = readJournal(X.fs, X.dir).slice(lines0);
    assert.deepEqual(lines.filter(l => l.event === 'reserve' || l.event === 'outcome').map(l => l.event), ['reserve', 'outcome'], 'one reserve, one settle, before returning');
    assert.equal(g.snapshot().in_flight, false);
    if (behaviour === 'throw' || behaviour === 'routingThrow') { assert.equal(thrown, err); assert.equal(g.snapshot().last_failure_code, 'exception'); }
    else assert.equal(out, 'value');
    const ok = behaviour === 'resolve' && verifier === 'true';
    assert.equal(g.snapshot().consecutive_failures, n0 + (ok ? 0 : 1));
    if (behaviour === 'challenge') assert.equal(g.snapshot().last_failure_code, stopCodeFor(reason));
    if (behaviour === 'resolve' && !ok) assert.equal(g.snapshot().last_failure_code, 'not_ready');
  }));
});

// ---- B-DOC-053 attended authority ---------------------------------------------------------------------------------------
const arbAttendedOps = fc.array(fc.oneof(
  { weight: 3, arbitrary: fc.constant({ t: 'begin' }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('route'), i: fc.nat(3), k: fc.integer({ min: 1, max: 3 }), mid: fc.constantFrom(null, 'fail', 'page', 'advance') }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('claim'), i: fc.nat(3) }) },
  { weight: 2, arbitrary: fc.constant({ t: 'fail' }) },
  { weight: 1, arbitrary: fc.constant({ t: 'page' }) },
  { weight: 2, arbitrary: fc.constantFrom(60, 299, 300, 599, 600, 601, 3600).map(s => ({ t: 'advance', ms: s * SEC })) },
  { weight: 1, arbitrary: fc.constantFrom(-700, 700).map(s => ({ t: 'wall', ms: s * SEC })) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('end'), i: fc.nat(3) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('clear'), i: fc.nat(3) }) },
), { maxLength: 25, size: 'large' });
test('B-DOC-053 | for every interleaving of attended requests, routing passes, failures, page replacements, time steps (monotonic and wall), endAttended and clears, an authority routes at most one pass, acts only while it is active (not ended, at most ten minutes by either clock), on the failure generation of its arrival and on its own page, and gives attended credit only under the same conditions', async () => {
  await fc.assert(fc.asyncProperty(arbAttendedOps, async ops => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g, runner = { autoReconnect: g, page: { id: 0 }, ctx: {} };
    const auths = []; // {a, gen, mono0, wall0, ended, passes, page}
    const active = o => { if (o.ended) return false; if (Math.max(X.h.monotonic() - o.mono0, X.h.now - o.wall0) > ATTENDED_MAX_MS) { o.ended = true; return false; } return true; };
    for (const op of ops) {
      const o = auths.length ? auths[(op.i ?? 0) % auths.length] : null;
      switch (op.t) {
        case 'begin': auths.push({ a: g.beginAttended(), gen: g.state.failure_generation, mono0: X.h.monotonic(), wall0: X.h.now, ended: false, passes: 0 }); break;
        case 'fail': await g.latch('timeout', 'sign_in'); break;
        case 'page': runner.page = { id: runner.page.id + 1 }; break;
        case 'advance': X.h.advance(op.ms); break;
        case 'wall': X.h.jumpWall(op.ms); break;
        case 'end': if (o) { g.endAttended(o.a); o.ended = true; } break;
        case 'claim': if (o) { const want = active(o) && o.passes === 0; assert.equal(g.claimAttendedPass(o.a), want); if (want) o.passes++; } break;
        case 'clear': if (o) {
          const bound = active(o) && g.state.failure_generation === o.gen;
          const had = g.snapshot().consecutive_failures > 0;
          assert.equal(await g.clearAttended(o.a), bound && had);
        } break;
        case 'route': if (o) {
          const allowed = active(o) && o.passes === 0;
          let ran = false;
          const r = await routingAttempt(runner, { attended: o.a, source: 'sign_in', quiet: true }, async () => {
            ran = true; o.passes++; o.page = runner.page;
            for (let i = 0; i < op.k; i++) {
              if (i === 1 && op.mid === 'fail') await g.latch('timeout', 'sign_in');
              if (i === 1 && op.mid === 'page') runner.page = { id: runner.page.id + 1 };
              if (i === 1 && op.mid === 'advance') X.h.advance(ATTENDED_MAX_MS + SEC);
              const expect = active(o) && g.state.failure_generation === o.gen && runner.page === o.page;
              const stop = await routingScope().capability.prepare();
              assert.equal(stop === null, expect, `action ${i} allowed`);
              if (stop) { if (stop === 'authority_ended') o.ended = true; break; }
              routingScope().capability.issued();
            }
          });
          assert.equal(ran, allowed); if (!allowed) assert.equal(r, REFUSED);
        } break;
      }
    }
    for (const o of auths) assert.ok(o.passes <= 1);
  }));
});

// ---- B-DOC-056 value-free journal and state -----------------------------------------------------------------------------
const PLANT = '000999';
const arbHostile = fc.oneof(fc.constantFrom(`Jane Q Public ${PLANT}`, `https://pcnx.example.test/chart?id=${PLANT}`, `C:\\Users\\someone\\${PLANT}.pdf`, `mfa_required ${PLANT}`, `toString${PLANT}`), fc.string({ maxLength: 10 }).map(s => s + PLANT));
const JOURNAL_KEYS = new Set(['at', 'event', 'result', 'source', 'attempts_today', 'outcome', 'persisted', 'code', 'op', 'explicit', 'consecutive_failures', 'person_needed', 'next_allowed_at', 'by', 'after_failures', 'last_failure_code', 'routed', 'cleared', 'failure_generation']);
const valueFree = v => v === null || typeof v === 'boolean' || Number.isSafeInteger(v) || (typeof v === 'string' && (/^[A-Za-z_]+$/.test(v) || /^\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\d\.\d{3}Z)?$/.test(v)));
test('B-DOC-056 | for every trace whose externally supplied strings (reserve source (normalised), settle stop code, route result reason, thrown error text, propagation stop code) are hostile (names, URLs, paths, ids), every journal line and the state file hold only known keys with enum, boolean, integer or ISO-time values, and none of the planted text', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom('reserve', 'route', 'gateFail', 'gateThrow', 'attemptThrow'), arbHostile, fc.boolean()), { minLength: 1, maxLength: 12 }), async steps => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g, runner = { autoReconnect: g };
    for (const [kind, text, ok] of steps) {
      X.h.advance(H);
      try {
        if (kind === 'reserve') await g.settle(await g.reserve(text), ok ? { ok: true } : { ok: false, stop_code: text });
        if (kind === 'route') { const r = g.openRoute(); if (!(await g.prepareRoute(r))) await g.closeRoute(r, { issued: true, verified: ok, stop_code: text }); else await g.closeRoute(r, { issued: false, verified: false }); }
        if (kind === 'gateFail') await gateRoute(runner, { propagate: ok }, async () => notReady(text));
        if (kind === 'gateThrow') await gateRoute(runner, { propagate: ok }, async () => { throw new Error(text); });
        if (kind === 'attemptThrow') await routingAttempt(runner, { source: 'sign_in' }, async () => { throw Object.assign(new Error(text), { code: text }); }); // source is a literal at every production caller
      } catch (e) { if (!isRefusal(e) && !String(e.message).includes(PLANT)) throw e; }
    }
    const raw = X.fs.files.get(X.dir + (process.platform === 'win32' ? '\\' : '/') + 'auto-reconnect.jsonl') ?? '';
    assert.ok(!raw.includes(PLANT), 'no planted text in the journal');
    for (const line of readJournal(X.fs, X.dir)) for (const [k, v] of Object.entries(line)) { assert.ok(JOURNAL_KEYS.has(k), `journal key ${k}`); assert.ok(valueFree(v), `journal ${k}=${v}`); }
    const disk = readDisk(X.fs, X.dir);
    if (disk) { assert.ok(validState(disk)); assert.ok(!JSON.stringify(disk).includes(PLANT)); for (const [k, v] of Object.entries(disk)) assert.ok(valueFree(v), `state ${k}=${v}`); }
  }));
});

// ---- B-DOC-071 attended_connect journal line --------------------------------------------------------------------------
const OUTCOMES = ['routed', 'not_ready', 'authenticated', 'failed', 'busy'];
test('B-DOC-071 | for every sequence of attended Connect notes (with or without an authority, any outcome, routed or not) mixed with unattended attempts, the journal has exactly one attended_connect line per note, with its outcome, routed only when its authority issued an action, the generation at arrival, and none for unattended attempts', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.record({ t: fc.constant('note'), withAuth: fc.boolean(), outcome: fc.constantFrom(...OUTCOMES), actions: fc.nat(2), failBetween: fc.boolean(), cleared: fc.boolean() }), fc.record({ t: fc.constant('unattended'), ok: fc.boolean() })), { maxLength: 15 }), async ops => {
    const X = await harness({ cfg: CFG, start: T0 }), g = X.g;
    const want = [];
    for (const op of ops) {
      X.h.advance(H);
      if (op.t === 'unattended') { try { await g.settle(await g.reserve('sign_in'), op.ok ? { ok: true } : { ok: false, stop_code: 'timeout' }); } catch (e) { if (!isRefusal(e)) throw e; } continue; }
      const a = op.withAuth ? g.beginAttended() : null, gen = a ? g.state.failure_generation : null;
      if (a) a.actions = op.actions;
      if (op.failBetween) await g.latch('timeout', 'sign_in');
      await g.noteAttendedConnect(a, { outcome: op.outcome, cleared: op.cleared });
      want.push({ outcome: op.outcome, routed: !!a && op.actions > 0, cleared: op.cleared, failure_generation: a ? gen : g.state.failure_generation });
    }
    const got = readJournal(X.fs, X.dir).filter(l => l.event === 'attended_connect').map(l => ({ outcome: l.outcome, routed: l.routed, cleared: l.cleared, failure_generation: l.failure_generation }));
    assert.deepEqual(got, want);
  }));
});
