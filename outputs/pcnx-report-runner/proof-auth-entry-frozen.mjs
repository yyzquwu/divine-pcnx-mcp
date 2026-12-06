// Test support (development only). A frozen copy of the sign-in entry decision in auth.mjs as it was at 394e43c, before
// the legacy saved-password loop was removed (Dec 5 2026): autoSignIn and the head of signInRouted, with the same
// imports from auto-reconnect.mjs. Two places are cut, and both are marked:
//  - the hash-pinned branch: routeTaskSession is private, so the frozen copy performs its first page access instead,
//    page.on('popup', ...), which is the first thing routeTaskSession does to its page (track(page)). The guard runs it
//    on a trap page that throws at the first access, so the real router and this copy stop at the same point;
//  - the legacy loop after the refusal: the frozen copy returns LEGACY_LOOP where the loop used to start.
// Used by the oracle guards in proof-auth-surface.test.mjs (no test exemption) and proof-auth-legacy.test.mjs (with it).
// Do not edit this copy to follow auth.mjs: it is the record of what the entry did on Dec 5 2026.
import { gateRoute, routingAttempt, routingScope, guardFor, routingExempt, installAutoReconnect } from './auto-reconnect.mjs';
import { fc } from './prop.mjs';
import { memFs, fakeClock, openGuard } from './proof-auth-support.mjs';

export const LEGACY_LOOP = Symbol('legacy saved-password loop entered');
export const REFUSAL_MESSAGE_394E43C = 'Saved-session routing requires session_identifier_sha256. Configure the verified identifier pin before unattended operation; sign in manually and use Connect PCNX for attended recovery.';

export async function autoSignInFrozen(runner, options = {}) {
  const auth = runner.auth;
  if (auth?.cfg?.session_identifier_sha256 && (runner.passwordSubmission || runner.authPending)) return;
  if (routingScope()) return signInRoutedFrozen(runner, options);
  return routingAttempt(runner, { source: 'auto_sign_in', verify: async () => !!(await runner.isAuthenticated?.()) }, () => signInRoutedFrozen(runner, options));
}
async function signInRoutedFrozen(runner, options) {
  const { timeout = 45000 } = options;
  const auth = runner.auth;
  if (auth?.cfg?.session_identifier_sha256) {
    // CUT: routeTaskSession(runner.page, ...) begins with track(page), whose first page access is page.on('popup', ...).
    void timeout;
    const result = await gateRoute(runner, { instrumented: true }, async () => { const page = runner.page; page.on('popup', () => {}); throw new Error('frozen copy: the trap page did not throw'); });
    runner.taskAuthDiagnostics = result.diagnostics;
    runner.signInPopups = result.ready ? [] : result.popups.filter(p => !p.isClosed());
    if (result.ready) { runner.authPending = false; runner.authMessage = ''; }
    else { runner.authPending = result.reason === 'mfa_required' || result.reason === 'identity_unresolved'; runner.authMessage = `Saved-session routing stopped (${result.reason}). No password was entered.`; }
    return;
  }
  if (guardFor(runner) || !routingExempt()) {
    runner.authMessage = REFUSAL_MESSAGE_394E43C;
    throw Object.assign(new Error(runner.authMessage), { code: 'SESSION_IDENTIFIER_REQUIRED' });
  }
  // CUT: the legacy saved-password loop started here (its first step was runner.authTrace = {...}, then ready()).
  return LEGACY_LOOP;
}

// ---- the guard harness ------------------------------------------------------------------------------------------
// One fixture: a runner whose page, context and vault are traps (any property read is recorded and throws), a guard
// placed on the runner, installed process-wide, both or neither, and 1-3 consecutive calls, unscoped or inside a
// routing attempt as Runner.signIn makes them. observeEntry runs one entry function on a fresh fixture and records
// everything it can see after each call: the result or error (code, name, message, own keys), the runner's auth fields,
// every trap access, isAuthenticated calls, and the guard's state and files.
const ABSENT = Symbol('absent');
const PINS = [ABSENT, undefined, null, '', 0, false, Number.NaN, -0, 'a'.repeat(64), 'F'.repeat(64), 'x', ' ', '0', 'false', 1, [], {}, ['a'.repeat(64)]];
const SUBMISSIONS = [null, undefined, { at: 1 }, 0, '', 'x', false, true];
const PENDING = [false, true, undefined, null, 0, 1, ''];
export const entrySpec = fc.record({
  authShape: fc.constantFrom('absent', 'null', 'empty', 'cfgNull', 'cfgUndefined', 'cfg', 'cfg', 'cfg'),
  pin: fc.constantFrom(...PINS.keys()),
  cfg: fc.record({ auto_sign_in: fc.boolean(), reuse_session: fc.boolean(), headless: fc.boolean(), credential_file: fc.constantFrom(undefined, 'login.dpapi', 'other.dpapi') }),
  saved: fc.constantFrom(true, false, undefined),
  session: fc.constantFrom(null, undefined, 'object'),
  submission: fc.constantFrom(...SUBMISSIONS.keys()),
  pending: fc.constantFrom(...PENDING.keys()),
  guard: fc.constantFrom('none', 'runner', 'installed', 'both'),
  advance: fc.array(fc.integer({ min: 0, max: 180 }), { minLength: 1, maxLength: 3 }),
  scoped: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
  options: fc.constantFrom('none', 'empty', 'timeout1', 'timeoutDefault', 'hosts'),
  authenticated: fc.constantFrom(false, true, 'throws'),
});
const OPTIONS = { none: undefined, empty: {}, timeout1: { timeout: 1 }, timeoutDefault: { timeout: 45000 }, hosts: { signinHosts: {} } };
const trap = (name, touches) => new Proxy({}, { get(_, prop) { touches.push(`${name}.${String(prop)}`); throw Object.assign(new Error(`trap: ${name} touched`), { code: 'TRAP_TOUCHED' }); }, has(_, prop) { touches.push(`${name} has ${String(prop)}`); return false; } });
function auth(spec, touches) {
  const cfg = { ...spec.cfg };
  if (PINS[spec.pin] !== ABSENT) cfg.session_identifier_sha256 = PINS[spec.pin];
  const vault = trap('vault', touches), session = spec.session === 'object' ? { session_storage: {} } : spec.session;
  switch (spec.authShape) {
    case 'absent': return undefined;
    case 'null': return null;
    case 'empty': return {};
    case 'cfgNull': return { cfg: null, vault, saved: spec.saved, session };
    case 'cfgUndefined': return { vault, saved: spec.saved, session };
    default: return { cfg, vault, saved: spec.saved, session };
  }
}
const clean = v => JSON.parse(JSON.stringify(v ?? null, (k, x) => typeof x === 'string' ? x.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'UUID') : x));
export async function observeEntry(entry, spec) {
  const touches = [], fs = memFs(), c = fakeClock();
  const g = spec.guard === 'none' ? null : await openGuard({ fs, c });
  let authCalls = 0;
  const runner = {
    page: trap('page', touches), ctx: trap('ctx', touches), auth: auth(spec, touches), authStats: {},
    passwordSubmission: SUBMISSIONS[spec.submission], authPending: PENDING[spec.pending], noteAuth() {},
    isAuthenticated: async () => { authCalls++; if (spec.authenticated === 'throws') throw new Error('synthetic isAuthenticated failure'); return spec.authenticated; },
  };
  if (spec.guard === 'runner' || spec.guard === 'both') runner.autoReconnect = g;
  const uninstall = spec.guard === 'installed' || spec.guard === 'both' ? installAutoReconnect(g) : () => {};
  const out = [];
  try {
    for (let i = 0; i < spec.advance.length; i++) {
      c.advance(spec.advance[i] * 60000);
      const before = touches.length, call = () => entry(runner, OPTIONS[spec.options]);
      let r;
      try {
        const v = spec.scoped[i] ? await routingAttempt(runner, { source: 'sign_in', verify: async () => false }, call) : await call();
        r = v === LEGACY_LOOP ? { kind: 'legacy' } : { kind: 'return', value: v === undefined ? 'undefined' : clean(v) };
      } catch (e) {
        r = { kind: 'throw', code: e?.code ?? null, name: e?.name ?? null, message: String(e?.message ?? e), keys: e && typeof e === 'object' ? Object.keys(e).sort() : [] };
      }
      out.push({ ...r, touches: touches.slice(before), authCalls,
        runner: clean({ authMessage: runner.authMessage, authPending: runner.authPending, passwordSubmission: runner.passwordSubmission, authTrace: runner.authTrace,
          taskAuthDiagnostics: runner.taskAuthDiagnostics, signInPopups: runner.signInPopups, authStats: runner.authStats, keys: Object.keys(runner).sort() }),
        guard: g ? clean({ state: g.state, snapshot: g.snapshot(), files: [...fs.files] }) : null });
    }
  } finally { uninstall(); }
  return out;
}
// The expected relation between the frozen copy's observation and the current code's. Identical, call by call, except
// where the frozen copy entered the legacy loop: there the current code must refuse exactly as production refuses,
// with the same code, message and runner message, touching nothing. Returns the number of such calls.
export function compareEntry(frozen, current, assert, label) {
  assert.equal(current.length, frozen.length, label);
  let removed = 0;
  for (let i = 0; i < frozen.length; i++) {
    const f = frozen[i], n = current[i], at = `${label} call ${i}`;
    if (f.kind !== 'legacy') { assert.deepEqual(n, f, at); continue; }
    removed++;
    assert.equal(n.kind, 'throw', at);
    assert.equal(n.code, 'SESSION_IDENTIFIER_REQUIRED', at);
    assert.equal(n.message, REFUSAL_MESSAGE_394E43C, at);
    assert.deepEqual(n.keys, ['code'], at);
    assert.equal(n.runner.authMessage, REFUSAL_MESSAGE_394E43C, at);
    assert.deepEqual(n.touches, [], at);
    assert.equal(n.guard, null, at);
  }
  return removed;
}
