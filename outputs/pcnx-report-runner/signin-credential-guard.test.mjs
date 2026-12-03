import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createTestServer as createServer} from './test-vault.mjs';
import {Runner,origin} from './report.mjs';
import {autoSignIn} from './auth.mjs';

// A synthetic Microsoft password page driven through the real Runner and autoSignIn. The password field records every fill,
// and the Sign in click can fail after the password was typed, as a real timeout would.
function passwordPage({clickFault = true, fillFault = false} = {}) {
  const st = {fills: [], clicks: 0, home: false, clickFault, fillFault, body: 'Enter password'};
  const button = name => ({isVisible: async () => true, isEnabled: async () => true, click: async () => {
    if (name === 'Sign in') { st.clicks++; if (st.clickFault) throw Object.assign(new Error('page.click: Timeout 5000ms exceeded at https://login.microsoftonline.com/?code=SECRET-CODE'), {name: 'TimeoutError'}); }
  }});
  const page = {
    on() {}, off() {}, opener: async () => null, isClosed: () => false, bringToFront: async () => {},
    url: () => st.home ? origin + '/#/home' : 'https://login.microsoftonline.com/common/login?s=SECRET-CODE',
    getByRole: (role, o = {}) => button(o.name), getByText: () => ({last: () => button('x')}),
    locator: s => ({isVisible: async () => false, count: async () => (!st.home && s.includes('password') ? 1 : 0), fill: async v => { st.fills.push(v); if (st.fillFault) throw Object.assign(new Error('fill failed after typing'), {name: 'TimeoutError'}); }, innerText: async () => st.home ? 'AVPM | DIVI | Synthetic' : st.body})
  };
  return {st, page};
}
function runnerFor(page, {headless = true} = {}) {
  const r = new Runner('unused');
  Object.assign(r, {ctx: {pages: () => [page]}, page, headless, auth: {saved: true, cfg: {headless, reuse_session: false}, vault: {load: async () => ({username: 'synthetic.user@example.test', password: 'synthetic-password'})}}});
  return r;
}

test('an ambiguous failure after the password was typed is never followed by another automatic password entry', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page);
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  assert.deepEqual(st.fills, ['synthetic-password']); assert.equal((await r.status()).auth_session.credential_outcome_unknown, true);
  for (let n = 0; n < 3; n++) {
    const s = await r.open({interactive: false});
    assert.equal(s.state, 'sign_in_required'); assert.match(r.authMessage, /outcome is unknown/); assert.doesNotMatch(r.authMessage, /Signing in/);
  }
  assert.equal(st.fills.length, 1, 'no second password entry'); assert.equal(st.clicks, 1);
  assert.equal(logged.mock.calls.length, 1); assert.doesNotMatch(logged.mock.calls[0].arguments[0], /SECRET|synthetic|https?:/i);
});

test('a failure while typing the password also counts as submitted', async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage({fillFault: true});
  const r = runnerFor(page);
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  await r.open({interactive: false}); await r.open({interactive: false});
  assert.equal(st.fills.length, 1);
});

test('the same holds when the click returns normally but the outcome is never confirmed', async () => {
  const {st, page} = passwordPage({clickFault: false});
  const r = runnerFor(page);
  await autoSignIn(r, {timeout: 300});
  assert.equal(st.fills.length, 1); assert.ok(r.passwordSubmission);
  await autoSignIn(r, {timeout: 300});
  assert.equal(st.fills.length, 1, 'a second invocation does not reset the guard'); assert.match(r.authMessage, /outcome is unknown/);
});

test('a delayed Microsoft rejection after the unknown outcome is recognized and still sends nothing', async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page);
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  st.body = 'Your account or password is incorrect.';
  assert.equal((await r.open({interactive: false})).state, 'sign_in_required');
  assert.match(r.authMessage, /rejected the saved login/); assert.equal(st.fills.length, 1);
});

test('a delayed successful sign-in clears the unknown outcome, and a later lock may be signed in again', async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page);
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  st.home = true;
  assert.equal((await r.open({interactive: false})).state, 'ready');
  assert.equal(r.passwordSubmission, null); assert.equal((await r.status()).auth_session.credential_outcome_unknown, false);
  st.home = false; st.clickFault = false;
  await autoSignIn(r, {timeout: 300});
  assert.equal(st.fills.length, 2, 'a provably clean lock can be signed in again');
});

test("only a person's Connect PCNX may enter the saved password again", async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page, {headless: false});
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  await r.open({interactive: false});
  assert.equal(st.fills.length, 1);
  await assert.rejects(r.open({interactive: true}), e => e.code === 'SIGN_IN_REQUIRED');
  assert.equal(st.fills.length, 2, 'the person-initiated attempt tried once');
  await r.open({interactive: false});
  assert.equal(st.fills.length, 2, 'and automatic attempts are blocked again afterwards');
});

// 0.18.45 (H): what the server really does. createServer always installs the auto-reconnect guard, so the legacy credential
// loop above (reachable only ungated, in tests) is refused before any vault read or page action. Replaces the 0.18.43 test
// "automatic recovery makes one password entry, then stops for a person", which failed on the untouched 0.18.44 baseline
// for exactly this reason (SESSION_IDENTIFIER_REQUIRED, zero entries): under the guard there is no password entry at all.
test('under the server guard no path types a password: without the identifier pin the legacy loop is refused, nothing retries it', async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page); let loads = 0; r.auth.vault.load = async () => { loads++; return {username: 'synthetic.user@example.test', password: 'synthetic-password'}; };
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-credguard-')), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({port: 0, stateDir, downloads, runner: r, alertWebhook: '', autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5});
  try {
    const h = {'X-PCNX-Token': app.token};
    for (let n = 0; n < 3; n++) {
      const res = await fetch(app.base + '/api/session/open', {method: 'POST', headers: {...h, 'Content-Type': 'application/json'}, body: JSON.stringify({interactive: false})});
      // The first is refused by the missing pin; later ones inside the 5-minute gap are refused before routing at all.
      assert.equal(res.status, 409); assert.equal((await res.json()).code, n === 0 ? 'SESSION_IDENTIFIER_REQUIRED' : 'AUTO_RECONNECT_COOLDOWN');
    }
    await new Promise(x => setTimeout(x, 300));
    assert.deepEqual([st.fills.length, st.clicks, loads], [0, 0, 0], 'no credential typed, no Sign in click, login.dpapi never read');
    assert.equal(app.queue.paused, false, 'a configuration error starts no sign-in hold, so no retry schedule runs');
  } finally { await app.close(); await rm(stateDir, {recursive: true, force: true}); }
});
// The live configuration (auto_sign_in true, session_identifier_sha256 set): saved-session routing only. A Microsoft
// password page is a person-only prompt; the always-on retries reach it on their schedule and never type into it.
test('live configuration: scheduled retries over hours meet a password page and never read or type a credential', async () => {
  const {AutoReconnect} = await import('./auto-reconnect.mjs');
  const {st, page} = passwordPage({clickFault: false});
  const ctx = {pages: () => [page]};
  Object.assign(page, {context: () => ctx, evaluate: async () => false});
  const r = runnerFor(page); r.ctx = ctx; let loads = 0;
  r.auth = {saved: true, cfg: {headless: true, reuse_session: false, auto_sign_in: true, session_identifier_sha256: 'a'.repeat(64)}, vault: {load: async () => { loads++; return null; }, exists: async () => true}};
  const c = {now: Date.parse('2026-11-12T00:30:00.000Z'), up: 1000, mono: 1000};
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-credguard-live-'));
  try {
    r.autoReconnect = await AutoReconnect.open({dir, clock: () => c.now, uptime: () => c.up, monotonic: () => c.mono});
    for (let n = 1; n <= 6; n++) {
      const s = await r.connect({interactive: false});
      assert.equal(s.state, 'sign_in_required');
      assert.equal(r.autoReconnect.snapshot().attempts_today, n); assert.equal(r.autoReconnect.snapshot().last_failure_code, 'credentials_required');
      await assert.rejects(r.connect({interactive: false}), e => e.code === 'AUTO_RECONNECT_COOLDOWN', 'not inside the hourly interval');
      c.now += 61 * 60000; c.up += 61 * 60; c.mono += 61 * 60000;
    }
    assert.deepEqual([st.fills.length, st.clicks, loads, r.passwordSubmission ?? null], [0, 0, 0, null], 'six scheduled retries: nothing typed, nothing read, nothing submitted');
  } finally { await rm(dir, {recursive: true, force: true}); }
});
test('the ungated legacy bound still holds under repeated scheduled-style retries: one entry, then only a person', async t => {
  t.mock.method(console, 'error', () => {});
  const {st, page} = passwordPage();
  const r = runnerFor(page);
  await assert.rejects(r.open({interactive: false}), e => e.code === 'SIGN_IN_REQUIRED');
  for (let n = 0; n < 20; n++) await r.connect({interactive: false}).catch(() => {});
  assert.equal(st.fills.length, 1, 'twenty automatic retries never typed it again'); assert.ok(r.passwordSubmission);
});
