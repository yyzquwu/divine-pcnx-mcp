// 0.18.43 auto-reconnect: real headless Chrome on route-fulfilled fixtures, with a guard installed. No request leaves the
// browser: every URL is fulfilled by a catch-all route, and the test guard makes all hostnames unresolvable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { sharedBrowser, releaseBrowser } from './browser-fixture.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runner, origin } from './report.mjs';
import { AutoReconnect } from './auto-reconnect.mjs';

const home = '<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const locked = `<h1>Locked</h1><input id="homeviewSearchText" type="text" aria-label="What can I help you find?" placeholder="What can I help you find?">
<button id="app-login-niam-unlock-button" onmousedown="window.onDown&&window.onDown()" onclick="window.clicks=(window.clicks||0)+1;document.body.innerHTML=${JSON.stringify(home).replaceAll('"', '&quot;')}">Login with Enterprise Credentials</button>`;
const HASH = 'a'.repeat(64);
async function fixture(t, body = locked) {
  const browser = await sharedBrowser({ channel: 'chrome', headless: true, chromiumSandbox: true });
  t.after(() => releaseBrowser(browser));
  const ctx = await browser.newContext();
  await ctx.route('**/*', r => r.fulfill({ contentType: 'text/html', body }));
  const page = await ctx.newPage();
  await page.goto(`${origin}/#/home`);
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-arb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const g = await AutoReconnect.open({ dir });
  const auth = { cfg: { auto_sign_in: true, reuse_session: false, headless: false, session_identifier_sha256: HASH }, saved: true, session: null, vault: { exists: async () => false, load: async () => null, save: async () => {} } };
  const r = new Runner('unused', { chromium }, { autoReconnect: g, prepareAuth: async () => auth });
  Object.assign(r, { browser, ctx, page, headless: false, auth, cleanHomeProofMs: 1500 });
  return { r, g, page, ctx };
}
test('the idle-lock exception works under an installed guard: locked Home routes to one verified attempt', async t => {
  const f = await fixture(t);
  assert.equal((await f.r.open({ interactive: false })).state, 'ready');
  assert.equal(await f.page.evaluate(() => window.clicks), 1);
  const s = f.g.snapshot();
  assert.deepEqual([s.stopped, s.last_outcome, s.attempts_today, s.in_flight], [false, 'ok', 1, false]);
  assert.equal((await f.r.open({ interactive: false })).state, 'ready');
  assert.equal(f.g.snapshot().attempts_today, 1, 'reusing the authenticated page is free');
});
test('PCNX\'s own waiting dialog does not block routing', async t => {
  const f = await fixture(t, `${locked}<div role="dialog" aria-label="Waiting">Logging you in...</div>`);
  await f.page.evaluate(() => document.querySelector('[role=dialog]').remove());
  await f.page.evaluate(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'Logging you in...'; document.body.append(d); });
  const r = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { identifierHash: HASH, timeout: 3000, propagate: true });
  assert.equal(await f.page.evaluate(() => window.clicks), 1, 'the waiting dialog is part of sign-in');
  assert.equal(r.ready, true);
});
test('a form dialog is not a waiting dialog: no click, no attempt', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'Start Date missing'; document.body.append(d); });
  const r = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { identifierHash: HASH, timeout: 1500, propagate: true });
  assert.equal(r.reason, 'surface_changed');
  assert.equal(await f.page.evaluate(() => window.clicks ?? 0), 0);
  assert.equal(f.g.snapshot().consecutive_failures, 0, 'no action was issued');
});
test('atomic fence: a dialog appearing during the click itself is blocked before PCNX sees it, and counts as a failure', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => { window.onDown = () => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = 'Start Date missing'; document.body.append(d); }; });
  const r = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { identifierHash: HASH, timeout: 3000, propagate: true });
  assert.equal(await f.page.evaluate(() => window.clicks ?? 0), 0, 'the application handler never ran');
  assert.equal(r.reason, 'surface_changed');
  assert.equal(f.g.stopped, false); assert.equal(f.g.snapshot().consecutive_failures, 1); assert.equal(f.g.snapshot().last_failure_code, 'not_ready');
});
