// Auth area, part 3: the legacy saved-credential loop (signInRouted without session_identifier_sha256, auth.mjs:932-1056).
// Production refuses this path before any page or vault access (INV-AUTH-34, proof-auth-surface.test.mjs); it runs only
// with no guard installed and the test exemption, which this file enables. The invariants below are therefore about
// latent behaviour: they matter if the path is ever re-enabled. Pages are scriptable fakes; values typed are synthetic.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { product } from './prop.mjs';
import { autoSignIn, credentialOrigin } from './auth.mjs';
import { sessionOrigin } from './session.mjs';
import { DIALOG_SELECTOR } from './report.mjs';
import { fakePage } from './proof-auth-support.mjs';

const USER = 'user000999@example.test', PASS = 'synthetic-Pw-000999';
const URLS = { microsoft: 'https://login.microsoftonline.com/common/login', netsmart: 'https://auth.netsmartcloud.com/signin', pcnx: 'https://lasapcpcnx.netsmartcloud.com/#/home', lookalike: 'https://login.microsoftonline.com.example.test/common', live: 'https://login.live.com/login' };

// The 100 ms pause between passes is mapped to setImmediate so a pass loop runs in microseconds; the loop's own
// deadline (Date.now() based) is unchanged.
async function fastPauses(fn) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => ms === 100 ? (setImmediate(f, ...a), { unref() {} }) : real(f, ms, ...a);
  try { return await fn(); } finally { globalThis.setTimeout = real; }
}
function legacyRunner(surface, { passwordSubmission = null } = {}) {
  const log = [], ctx = { pages: () => [page] };
  const page = fakePage({ context: () => ctx, role: () => ({ visible: false }), ...surface }, log);
  const runner = { page, ctx, passwordSubmission, authStats: {}, noteAuth() {}, isAuthenticated: async () => false,
    auth: { saved: true, cfg: {}, vault: { load: async () => ({ username: USER, password: PASS }) } } };
  return { runner, log };
}
function fixture(origin, field, body, dialog = false) {
  let url = URLS[origin];
  return {
    url: () => url,
    loc: s => s === 'body' ? { text: body } : s === DIALOG_SELECTOR ? { count: dialog ? 1 : 0 }
      : s === 'input[type="email"]:visible' ? { count: field === 'email' ? 1 : 0 } : s === 'input[type="password"]:visible' ? { count: field === 'password' ? 1 : 0 } : { count: 0 },
    role: (r, name) => ({ visible: (r === 'textbox' && name === 'Netsmart ID' && field === 'netsmartId') || (r === 'button' && ['Next', 'Sign in'].includes(name)) }),
  };
}
const typed = log => log.filter(([k]) => k === 'fill' || k === 'type');

// Domain: origin (5) x field shown (email, password, Netsmart ID, none) x body text (plain, verification, rejection)
// x a password submission already outstanding (no, yes) = 120 runs, each a whole autoSignIn call to its deadline.
test('INV-AUTH-37 INV-AUTH-38 INV-AUTH-39 | PROVED-EXHAUSTIVE | on a stable page the legacy loop types the password only into the exact Microsoft origin, at most once per call and never when a submission is already outstanding; the username goes only to the Microsoft email box or the Netsmart ID box; nothing is typed under a verification or rejection message', async () => {
  let n = 0, passwords = 0, usernames = 0;
  await fastPauses(async () => {
    for (const [origin, field, body, outstanding] of product(Object.keys(URLS), ['email', 'password', 'netsmartId', 'none'], ['', 'Verify your identity', 'Your password is incorrect'], [false, true])) {
      const { runner, log } = legacyRunner(fixture(origin, field, body), { passwordSubmission: outstanding ? { at: 1 } : null });
      await autoSignIn(runner, { timeout: 25 });
      const t = typed(log), label = JSON.stringify([origin, field, body, outstanding]);
      for (const [, , url, value] of t) {
        if (value === PASS) assert.ok(credentialOrigin(url), label);
        else { assert.equal(value, USER, label); assert.ok(credentialOrigin(url) || sessionOrigin(url) === 'https://auth.netsmartcloud.com', label); }
      }
      assert.ok(t.filter(x => x[3] === PASS).length <= 1, label);
      passwords += t.filter(x => x[3] === PASS).length; usernames += t.filter(x => x[3] === USER).length;
      if (outstanding) assert.equal(t.length, 0, label);
      if (body && origin === 'microsoft') assert.equal(t.length, 0, label);
      if (!['microsoft', 'netsmart'].includes(origin)) assert.equal(t.length, 0, label);
      n++;
    }
  });
  assert.equal(n, 120);
  assert.ok(passwords > 0 && usernames > 0, 'the typing paths are reachable in this domain');
});
// Bound: 1..3 consecutive autoSignIn calls on a page that keeps showing the Microsoft password box.
test('INV-AUTH-40 | PROVED-BOUNDED | the saved password is typed at most once across consecutive automatic calls: after it is typed, runner.passwordSubmission stays set and every later call stops before any credential step (bound: 3 calls)', async () => {
  await fastPauses(async () => {
    for (let calls = 1; calls <= 3; calls++) {
      const { runner, log } = legacyRunner(fixture('microsoft', 'password', ''));
      for (let i = 0; i < calls; i++) await autoSignIn(runner, { timeout: 25 });
      assert.equal(typed(log).filter(x => x[3] === PASS).length, 1, `${calls} calls`);
      assert.ok(runner.passwordSubmission);
      if (calls > 1) assert.match(runner.authMessage, /already submitted/);
      assert.ok(!runner.authMessage.includes(PASS) && !runner.authMessage.includes(USER));
    }
  });
});

// ---- counterexamples ---------------------------------------------------------------------------------------------
// The page's origin is read once per pass (auth.mjs:976) and is not re-read before the fill (:1033). Between them there
// are several awaits (body text, email count, password count, the vault read). If the page navigates to another
// origin in that window, the password is typed into the new document.
function redirectingFixture() {
  const f = fixture('microsoft', 'password', '');
  let url = URLS.microsoft, reads = 0;
  return { ...f, url: () => url, onRead() { if (++reads === 1) url = 'https://phish.example.test/login'; } };
}
test('INV-AUTH-41 | COUNTEREXAMPLE | the saved password is typed only while the page is on the exact Microsoft origin, even if the page navigates after the origin check', { todo: 'DEFECT-AUTH-04' }, async () => {
  await fastPauses(async () => {
    const { runner, log } = legacyRunner(redirectingFixture());
    await autoSignIn(runner, { timeout: 25 });
    for (const [, , url, value] of typed(log)) if (value === PASS) assert.ok(credentialOrigin(url), `password typed at ${url}`);
  });
});
test('DEFECT-AUTH-04 pin | a Microsoft page that navigates to another origin after the origin check receives the saved password at the new origin', async () => {
  await fastPauses(async () => {
    const { runner, log } = legacyRunner(redirectingFixture());
    await autoSignIn(runner, { timeout: 25 });
    assert.deepEqual(typed(log).filter(x => x[3] === PASS).map(x => x[2]), ['https://phish.example.test/login']);
  });
});
// The legacy loop never looks for an overlay or unexpected dialog before typing (no DIALOG_SELECTOR, Discard or form
// check anywhere in signInRouted), unlike every unattended routing action (fenceClear, auth.mjs:478-507).
test('INV-AUTH-42 | COUNTEREXAMPLE | no credential is typed while an overlay or unexpected dialog is visible on the page', { todo: 'DEFECT-AUTH-05' }, async () => {
  await fastPauses(async () => {
    const { runner, log } = legacyRunner(fixture('microsoft', 'password', '', true));
    await autoSignIn(runner, { timeout: 25 });
    assert.equal(typed(log).length, 0);
  });
});
test('DEFECT-AUTH-05 pin | with a visible dialog over the Microsoft password box, the legacy loop still types the saved password', async () => {
  await fastPauses(async () => {
    const { runner, log } = legacyRunner(fixture('microsoft', 'password', '', true));
    await autoSignIn(runner, { timeout: 25 });
    assert.equal(typed(log).filter(x => x[3] === PASS).length, 1);
  });
});
