// Auth area, part 3: the legacy saved-credential loop (signInRouted without session_identifier_sha256). Production
// always refused it before any page or vault access (INV-AUTH-34, proof-auth-surface.test.mjs); it ran only with no
// guard installed and the test exemption, which this file enables. Anson decided on Dec 5 2026 to remove it. The tests
// below show the path is gone even under the exemption, and that the refusal is what production has always given.
// Pages are scriptable fakes; values are synthetic.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fc } from './prop.mjs';
import { autoSignIn } from './auth.mjs';
import { DIALOG_SELECTOR } from './report.mjs';
import { fakePage, memFs, fakeClock, openGuard } from './proof-auth-support.mjs';
import { autoSignInFrozen, observeEntry, compareEntry, entrySpec, REFUSAL_MESSAGE_394E43C } from './proof-auth-entry-frozen.mjs';

const USER = 'user000999@example.test', PASS = 'synthetic-Pw-000999';
const URLS = { microsoft: 'https://login.microsoftonline.com/common/login' };
const SRC = readFileSync(new URL('./auth.mjs', import.meta.url), 'utf8');

// The two former counterexample pages, unchanged: a Microsoft password page that navigates to another origin after its
// first read (DEFECT-AUTH-04), and one with a visible dialog over the password box (DEFECT-AUTH-05).
function fixture(field, dialog = false) {
  const url = URLS.microsoft;
  return {
    url: () => url,
    loc: s => s === 'body' ? { text: '' } : s === DIALOG_SELECTOR ? { count: dialog ? 1 : 0 }
      : s === 'input[type="password"]:visible' ? { count: field === 'password' ? 1 : 0 } : { count: 0 },
    role: (r, name) => ({ visible: r === 'button' && ['Next', 'Sign in'].includes(name) }),
  };
}
function redirectingFixture() {
  const f = fixture('password');
  let url = URLS.microsoft, reads = 0;
  return { ...f, url: () => url, onRead() { if (++reads === 1) url = 'https://phish.example.test/login'; } };
}
// Every property read of the page, its context or the vault is recorded; actions are logged by fakePage as before.
function watched(name, target, touches) {
  return new Proxy(target, { get(t, prop, recv) { touches.push(`${name}.${String(prop)}`); return Reflect.get(t, prop, recv); } });
}
async function attempt(surface, { guarded }) {
  const log = [], touches = [], ctx = { pages: () => [page] };
  const page = fakePage({ context: () => ctx, role: () => ({ visible: false }), ...surface }, log);
  let loads = 0;
  const vault = { load: async () => { loads++; return { username: USER, password: PASS }; }, exists: async () => { loads++; return true; } };
  const g = guarded ? await openGuard({ fs: memFs(), c: fakeClock() }) : null;
  const runner = { page: watched('page', page, touches), ctx: watched('ctx', ctx, touches), passwordSubmission: null, authStats: {}, noteAuth() {}, isAuthenticated: async () => false,
    ...(g ? { autoReconnect: g } : {}), auth: { saved: true, cfg: { auto_sign_in: true }, vault: watched('vault', vault, touches) } };
  let error = null;
  try { await autoSignIn(runner, { timeout: 25 }); } catch (e) { error = e; }
  return { error, log, touches, loads, runner, guard: g ? g.snapshot() : null };
}
function assertRefusedUntouched(r, label) {
  assert.equal(r.error?.code, 'SESSION_IDENTIFIER_REQUIRED', label);
  assert.equal(r.error.message, REFUSAL_MESSAGE_394E43C, label);
  assert.deepEqual(Object.keys(r.error), ['code'], label);
  assert.equal(r.runner.authMessage, REFUSAL_MESSAGE_394E43C, label);
  assert.deepEqual([r.log, r.touches, r.loads], [[], [], 0], `${label}: no page action, no page or vault read`);
}
const assertNoLoopInSource = () => {
  assert.deepEqual([...SRC.matchAll(/\.fill\(/g)].length, 0, 'auth.mjs types nothing');
  assert.equal(/creds|load\('login'\)|credentialOrigin/.test(SRC), false, 'auth.mjs reads no saved login');
};

test('INV-AUTH-41 DEFECT-AUTH-04 | REMOVED Dec 5 2026 | the legacy saved-password loop is gone: a Microsoft page that navigates to another origin after the origin check (the former counterexample) receives nothing, even ungated with the test exemption; the call is refused with SESSION_IDENTIFIER_REQUIRED before any page or vault read, exactly as production (guard installed) refuses it today', async () => {
  const ungated = await attempt(redirectingFixture(), { guarded: false });
  assertRefusedUntouched(ungated, 'ungated, exemption on');
  const prod = await attempt(redirectingFixture(), { guarded: true });
  assertRefusedUntouched(prod, 'guard installed');
  assert.equal(prod.guard.consecutive_failures, 1, 'the refused attempt still counts as one failure, as before');
  assertNoLoopInSource();
});
test('INV-AUTH-42 DEFECT-AUTH-05 | REMOVED Dec 5 2026 | the legacy saved-password loop is gone: with a visible dialog over the Microsoft password box (the former counterexample) nothing is typed, even ungated with the test exemption; the call is refused with SESSION_IDENTIFIER_REQUIRED before any page or vault read, exactly as production (guard installed) refuses it today', async () => {
  const ungated = await attempt(fixture('password', true), { guarded: false });
  assertRefusedUntouched(ungated, 'ungated, exemption on');
  const prod = await attempt(fixture('password', true), { guarded: true });
  assertRefusedUntouched(prod, 'guard installed');
  assert.equal(prod.guard.consecutive_failures, 1, 'the refused attempt still counts as one failure, as before');
  assertNoLoopInSource();
});

// Guard for the removal, test-exemption setting (this file enables it; proof-auth-surface.test.mjs has the production
// setting). Same domain and oracle as there (proof-auth-entry-frozen.mjs, the entry as it was at 394e43c). Every call
// gives exactly what the frozen copy gives, except a call the frozen copy sent into the legacy loop: that one is now
// refused with the production code and message and touches nothing. Such calls happen only with no guard and no pin.
test('LEGACY-LOOP-REMOVED guard (test exemption) | PROVED-BOUNDED | Dec 5 2026 | with the test exemption on, the sign-in entry changes only where the frozen copy entered the legacy loop (no guard, no pin), and there it now refuses exactly as production does; every other call is identical, call by call', async () => {
  let removed = 0, same = 0;
  await fc.assert(fc.asyncProperty(entrySpec, async spec => {
    const frozen = await observeEntry(autoSignInFrozen, spec), current = await observeEntry(autoSignIn, spec);
    const r = compareEntry(frozen, current, assert, JSON.stringify(spec));
    if (r) assert.equal(spec.guard, 'none', 'the legacy loop was reachable only with no guard');
    removed += r; same += frozen.length - r;
  }), { numRuns: Math.max(300, Number(process.env.PCNX_PROP_RUNS ?? 200) * 3) });
  assert.ok(removed > 0 && same > 0, `both kinds of call are reached (${removed} former loop entries, ${same} unchanged calls)`);
});
