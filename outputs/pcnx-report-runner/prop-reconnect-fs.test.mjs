// Fault and crash properties of auto-reconnect.mjs persistence: a crash at any fs step, a write fault at any stage of
// the reservation or propagation marker, concurrent reservations, and a propagation failure whose own write fails.
// In-memory fs with op-level fault and crash injection (prop-reconnect-support.mjs); no disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc } from './prop.mjs';
import { AutoReconnect, CODES, validState, isRefusal, routingAttempt, gateRoute, explicitRequest } from './auto-reconnect.mjs';
import { MIN, SEC, H, memFs, clocks, STATE_FILE, readDisk, harness, arbAdvance } from './prop-reconnect-support.mjs';

const T0 = Date.parse('2026-11-07T18:00:00Z');
const CFG = { max: 60, gap: 5, backoff: [5, 10, 20, 30], person: 60, over: 60 };
const isStateOp = p => typeof p === 'string' && p.includes('auto-reconnect.json');

// ---- B-DOC-045 B-DOC-050 crash at any fs step ------------------------------------------------------------------------
const arbOps = fc.array(fc.oneof(
  { weight: 3, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('reserve'), explicit: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: fc.constantFrom('timeout', 'mfa_required', 'credentials_required', 'not_ready') }) },
  { weight: 2, arbitrary: fc.constant({ t: 'route' }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('routeClose'), ok: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ t: 'home' }) },
), { minLength: 1, maxLength: 25, size: 'large' });
test('B-DOC-045 B-DOC-050 | for every operation sequence and a crash at every possible fs step, the state file on disk always parses and is valid, a reload counts an attempt or route that was durably in flight as exactly one interrupted failure (never zero, never twice), and a second reload adds nothing', async () => {
  await fc.assert(fc.asyncProperty(arbOps, fc.integer({ min: 1, max: 400 }), async (ops, K) => {
    const fs = memFs({ fault: (op, p, n) => (n === K ? 'crash' : null) });
    const X = await harness({ cfg: CFG, start: T0, fs });
    let outstanding = false;
    for (const a of ops) {
      if (fs.crashed) break;
      switch (a.t) {
        case 'adv': X.h.advance(a.ms); break;
        case 'reserve': if (!X.res) { try { X.res = await (a.explicit ? explicitRequest(() => X.g.reserve('sign_in')) : X.g.reserve('sign_in')); outstanding = !fs.crashed; } catch (e) { if (!isRefusal(e)) throw e; } } break;
        case 'settle': if (X.res) { outstanding = false; await X.g.settle(X.res, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); X.res = null; } break;
        case 'route': if (X.routes.length < 2) { const r = X.g.openRoute(); if (await X.g.prepareRoute(r)) await X.g.closeRoute(r, { issued: false, verified: false }); else X.routes.push(r); } break;
        case 'routeClose': { const r = X.routes.shift(); if (r) await X.g.closeRoute(r, { issued: true, verified: a.ok, stop_code: 'timeout' }); break; }
        case 'home': await X.g.noteVerifiedHome(); break;
      }
    }
    const raw = fs.files.get(STATE_FILE(X.dir));
    let disk;
    if (raw !== undefined) { disk = JSON.parse(raw); assert.ok(validState(disk), 'the file on disk is a complete valid state'); }
    const durableRoute = X.routes.some(r => r.durable);
    fs.crash(); fs.revive(); fs.fault = null; X.h.advance(MIN);
    await X.reopen();
    const s = X.g.snapshot();
    assert.ok(validState(X.g.state));
    if (disk) {
      assert.equal(s.consecutive_failures, disk.consecutive_failures + (disk.in_flight ? 1 : 0));
      if (disk.in_flight) assert.equal(s.last_failure_code, 'interrupted');
    }
    // The attempt (or route) was durably in flight and never settled: it must be counted.
    if ((outstanding && fs.trace.length) || durableRoute) { assert.ok(disk?.in_flight, 'in_flight was on disk'); assert.equal(s.last_failure_code, 'interrupted'); }
    const n = s.consecutive_failures;
    X.h.advance(MIN); await X.reopen();
    assert.equal(X.g.snapshot().consecutive_failures, n, 'a second reload counts nothing more');
  }), { examples: [[[{ t: 'reserve', explicit: false }, { t: 'settle', ok: false, code: 'timeout' }], 30]] });
});

// ---- B-DOC-049 write fault before routing ------------------------------------------------------------------------------
const arbFault = fc.record({ op: fc.constantFrom('open', 'write', 'sync', 'close', 'rename'), code: fc.constantFrom('EIO', 'ENOSPC', 'EPERM', 'EACCES', 'EBUSY'), times: fc.constantFrom(1, 2, 4, 99) });
test('B-DOC-049 | for a write fault at any stage (open, write, sync, close, rename; once or repeated) of the reservation or of the propagation marker, the routing callback runs only when the in-flight marker is on disk; otherwise it never runs, the refusal is STATE_UNWRITABLE, and the disk and the attempt count are as before', async () => {
  await fc.assert(fc.asyncProperty(arbFault, fc.boolean(), fc.boolean(), async (f, propagate, history) => {
    let armed = false, left = f.times;
    const fs = memFs({ fault: (op, p) => (armed && isStateOp(p) && op === f.op && left-- > 0 ? f.code : null) });
    const X = await harness({ cfg: CFG, start: T0, fs }), runner = { autoReconnect: X.g };
    if (history) { await X.g.settle(await X.g.reserve('sign_in'), { ok: true }); X.h.advance(10 * MIN); }
    const before = fs.files.get(STATE_FILE(X.dir)), attempts = X.g.snapshot().attempts_today;
    let ran = 0, diskAtAction;
    const act = async cap => { const stop = await cap.prepare(); if (stop) return { ready: false, reason: stop }; diskAtAction = readDisk(fs, X.dir); ran++; cap.issued(); return { ready: true, reason: 'authenticated' }; };
    armed = true;
    let refusal = null;
    try {
      if (propagate) await gateRoute(runner, { propagate: true, instrumented: true }, act);
      else await routingAttempt(runner, { source: 'sign_in', verify: async r => r?.ready === true }, () => gateRoute(runner, { instrumented: true }, act));
    } catch (e) { if (!isRefusal(e)) throw e; refusal = e.code; }
    armed = false;
    if (ran) {
      assert.equal(diskAtAction?.in_flight, true, 'marker durable before the action');
      if (!propagate) assert.equal(diskAtAction.attempts_day, attempts + 1);
    } else {
      assert.equal(refusal, CODES.UNWRITABLE);
      assert.equal(fs.files.get(STATE_FILE(X.dir)), before, 'disk unchanged');
      assert.equal(X.g.snapshot().attempts_today, attempts, 'no attempt recorded');
      assert.equal(X.g.snapshot().in_flight, false);
      assert.equal(X.g.snapshot().consecutive_failures, 0, 'a refusal is not a failure');
    }
  }), { examples: [[{ op: 'rename', code: 'EIO', times: 99 }, false, false], [{ op: 'open', code: 'ENOSPC', times: 1 }, true, true]] });
});

// ---- B-DOC-051 concurrent reservations ---------------------------------------------------------------------------------
test('B-DOC-051 | for N concurrent reserve calls (1..50, mixed explicit and unattended, after any short history, with or without a failure announcement pending), at most one is granted: the first that check() allows; earlier ones get their own refusal and later ones COOLDOWN; attempts grow by exactly the number granted', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 50 }), fc.constantFrom('none', 'fail', 'ok', 'mfa'), fc.boolean(), fc.nat(3), async (explicit, history, pending, delay) => {
    const fs = memFs();
    const slow = { ...fs, open: async (...a) => { for (let i = 0; i < delay; i++) await new Promise(r => setImmediate(r)); return fs.open(...a); } };
    const X = await harness({ cfg: CFG, start: T0, fs: slow });
    if (history !== 'none') { await X.g.settle(await X.g.reserve('sign_in'), history === 'ok' ? { ok: true } : { ok: false, stop_code: history === 'mfa' ? 'mfa_required' : 'timeout' }); X.h.advance(5 * MIN); }
    if (pending) X.g.failRouting('timeout', 'propagation');
    const attempts = X.g.snapshot().attempts_today;
    const results = await Promise.all(explicit.map(e => (e ? explicitRequest(() => X.g.reserve('sign_in')) : X.g.reserve('sign_in')).then(() => 'granted', err => { if (!isRefusal(err)) throw err; return err.code; })));
    const granted = results.filter(r => r === 'granted').length;
    assert.ok(granted <= 1);
    const w = results.indexOf('granted');
    if (w >= 0) for (const r of results.slice(w + 1)) assert.equal(r, CODES.COOLDOWN);
    assert.equal(X.g.snapshot().attempts_today, (history === 'none' ? 0 : 1) + granted);
    assert.equal(attempts, history === 'none' ? 0 : 1);
    // Who wins: with no pending announcement, the first caller that a synchronous check allows.
    if (!pending) {
      const fresh = await harness({ cfg: CFG, start: T0 });
      if (history !== 'none') { await fresh.g.settle(await fresh.g.reserve('sign_in'), history === 'ok' ? { ok: true } : { ok: false, stop_code: history === 'mfa' ? 'mfa_required' : 'timeout' }); fresh.h.advance(5 * MIN); }
      assert.equal(w, explicit.findIndex(e => fresh.g.check('sign_in', { explicit: e }) === null));
    }
  }), { examples: [[[false, false, false], 'none', false, 1]] });
});

// ---- B-DOC-059 a propagation failure whose own write fails ------------------------------------------------------------
test('B-DOC-059 B-DOC-045 | when a route or reservation acted and its failure cannot be written (fault at any write stage, from then on), the failure holds in memory now and after a restart it is counted exactly once', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('open', 'write', 'sync', 'rename'), fc.boolean(), fc.nat(3), async (stage, propagation, prior) => {
    let broken = false;
    const fs = memFs({ fault: (op, p) => (broken && isStateOp(p) && op === stage ? 'EIO' : null) });
    const X = await harness({ cfg: CFG, start: T0, fs });
    for (let i = 0; i < prior; i++) { await X.g.settle(await X.g.reserve('sign_in'), { ok: false, stop_code: 'timeout' }); X.h.advance(H); }
    const n0 = X.g.snapshot().consecutive_failures;
    if (propagation) {
      const route = X.g.openRoute();
      assert.equal(await X.g.prepareRoute(route), null);
      broken = true;
      await X.g.closeRoute(route, { issued: true, verified: false, stop_code: 'timeout' });
    } else {
      const r = await X.g.reserve('sign_in');
      broken = true;
      await X.g.settle(r, { ok: false, stop_code: 'timeout' });
    }
    assert.equal(X.g.snapshot().consecutive_failures, n0 + 1, 'in memory now');
    assert.ok(X.g.check('sign_in'), 'and it waits');
    broken = false; X.h.advance(MIN);
    await X.reopen();
    assert.equal(X.g.snapshot().consecutive_failures, n0 + 1, 'exactly once after restart');
    assert.ok(['interrupted', 'timeout'].includes(X.g.snapshot().last_failure_code));
  }));
});
