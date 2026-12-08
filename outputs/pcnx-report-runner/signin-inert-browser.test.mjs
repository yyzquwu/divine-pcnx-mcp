// Dec 8 2026 (signin_inert_recovery): the main window's signed-out sign-in page rendered without its stylesheet. The
// Enterprise button is disabled, the system chooser heading is visible and the chooser's dropdown trigger has no size, so
// routing finds nothing to act on; before this change every retry repeated 45 s of nothing until a person clicked.
// Real headless Chrome on route-fulfilled local fixtures: every request is answered by a catch-all route and the host
// resolver maps every name to NOTFOUND, so nothing leaves the machine. Invented names only.
// The fixture is the styled sign-in page (Enterprise, then the identity-provider popup with the pinned ID and Next, then
// the PrimeNG system dropdown and the DIVI choice); the inert page is the same document with its stylesheet request failing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Runner, origin } from './report.mjs';
import { restartOwnSignIn, autoSignIn } from './auth.mjs';
import { AutoReconnect } from './auto-reconnect.mjs';
import { configureSigninInert } from './signin-inert.mjs';
import { clocks } from './prop-reconnect-support.mjs';

const ID = 'synthetic', HASH = createHash('sha256').update(ID).digest('hex');
const NETSMART = 'https://auth.netsmartcloud.com/oauth2/fixture';
const HOME = '<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const CSS = `.p-dropdown{display:inline-flex;align-items:center;border:1px solid #999;min-width:240px;height:32px}
.p-hidden-accessible{border:0;clip:rect(0 0 0 0);height:1px;margin:-1px;overflow:hidden;padding:0;position:absolute;width:1px}
.p-dropdown-trigger{display:flex;width:32px;height:32px;cursor:pointer}.p-dropdown-trigger-icon{display:block;width:12px;height:12px}
.p-dialog-mask:not([hidden]){position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.4)}.p-dialog{background:#fff;padding:16px}`;
const DIVI = 'DIVINE HEALTHCARE SERVICES, INC. (DIVI) : Synthetic provider';
// The PCNX sign-in page. enterprise: 'enabled' | 'disabled'; chooser: shown from the start; sso: false = Enterprise does
// nothing; pickHome: the DIVI choice paints Home only after the provider step (default) or never ('never'); dialog (Follow-up
// 1): the chooser sits in a modal PrimeNG dialog (.p-dialog-mask > .p-dialog[role=dialog][aria-modal=true]), as it very
// likely does on the real page.
const SIGNIN = ({ enterprise = 'enabled', chooser = false, sso = true, pickHome = 'after_idp', extra = '', dialog = false } = {}) => `<!doctype html><html><head><link rel="stylesheet" href="${origin}/styles/pcnx-fixture.css"></head><body>
<div id="app"><app-login>
<label>System <select id="system-select"><option>SYNTHETIC</option></select></label>
<button id="app-login-niam-login-button"${enterprise === 'disabled' ? ' disabled' : ''} onclick="window.startSso()">Login with Enterprise Credentials</button>
${dialog ? `<div class="p-dialog-mask" id="chooser"${chooser ? '' : ' hidden'}><div class="p-dialog" role="dialog" aria-modal="true"><div>` : `<div id="chooser"${chooser ? '' : ' hidden'}>`}
<h3 id="niam-system-code-header">System Code</h3>
<div class="p-dropdown"><div class="p-hidden-accessible"><input type="text" readonly placeholder="Select System Code" aria-haspopup="listbox"></div><span class="p-dropdown-label p-placeholder">Select System Code</span><div class="p-dropdown-trigger" role="button" aria-label="dropdown trigger" aria-haspopup="listbox" onclick="window.openPanel()"><span class="p-dropdown-trigger-icon"></span></div></div>
<div class="p-dropdown-panel" id="panel" hidden><ul role="listbox"><li role="option" class="p-dropdown-item" onclick="window.pick()">${DIVI}</li></ul></div>
</div>${dialog ? '</div></div>' : ''}</app-login></div>${extra}
<script>
window.startSso=()=>{window.enterprise=(window.enterprise||0)+1;${sso ? `window.open(${JSON.stringify(NETSMART)},'sso');document.getElementById('app-login-niam-login-button').disabled=true;document.getElementById('chooser').hidden=false;` : ''}};
window.openPanel=()=>{window.opened=(window.opened||0)+1;document.getElementById('panel').hidden=false;};
window.pick=()=>{window.picked=(window.picked||0)+1;if(${pickHome === 'never' ? 'false' : 'window.idpDone'})document.body.innerHTML=${JSON.stringify(HOME)};};
addEventListener('message',e=>{if(e.data==='next'){window.nextReceived=(window.nextReceived||0)+1;window.idpDone=true;}});
</script></body></html>`;
// PCNX's real Angular Material waiting overlay (the live snippet used in signin-overlay.test.mjs), without its stylesheet.
const SPINNER = '<mat-spinner role="progressbar" mode="indeterminate" tabindex="-1" class="mat-spinner mat-progress-spinner mat-primary" style="width:50px;height:50px"><svg preserveAspectRatio="xMidYMid meet" focusable="false" viewBox="0 0 45 45" style="width:50px;height:50px"><circle cx="50%" cy="50%" r="20"></circle></svg></mat-spinner>';
const OVERLAY = phrase => `<div class="cdk-overlay-container"><div class="cdk-overlay-backdrop cdk-overlay-dark-backdrop cdk-overlay-backdrop-showing"></div><div class="cdk-global-overlay-wrapper" dir="ltr"><div id="cdk-overlay-0" class="cdk-overlay-pane"><div tabindex="0" class="cdk-visually-hidden cdk-focus-trap-anchor" aria-hidden="true"></div><mat-dialog-container tabindex="-1" aria-modal="true" role="dialog" aria-label="Waiting" id="mat-dialog-0" class="mat-dialog-container"><app-waiting-dialog class="material-dialog"><div class="waiting-container">${SPINNER}<div id="app-waiting-dialog-message" aria-label="Waiting Message">${phrase}</div></div></app-waiting-dialog></mat-dialog-container><div tabindex="0" class="cdk-visually-hidden cdk-focus-trap-anchor" aria-hidden="true"></div></div></div></div>`;
const POPUP = `<label>Netsmart ID<input id="idp-discovery-username" value="${ID}"></label><button id="idp-discovery-submit" onclick="window.opener&&window.opener.postMessage('next','*');setTimeout(()=>window.close(),50)">Next</button>`;

let browser;
test.before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] }); });
test.after(() => browser?.close());
test.afterEach(() => configureSigninInert({}));

// main: the first document; after: every later document (a reload); failCss: how many document loads lose their stylesheet.
async function fixture(t, { main, after = SIGNIN(), failCss = 1, popup = POPUP } = {}) {
  const ctx = await browser.newContext();
  t.after(() => ctx.close().catch(() => {}));
  const f = { mainLoads: 0, cssLoads: 0, main, after, popup };
  await ctx.route('**/*', r => {
    const url = r.request().url();
    if (url.startsWith('https://auth.netsmartcloud.com/')) return r.fulfill({ contentType: 'text/html', body: f.popup });
    if (url.endsWith('/styles/pcnx-fixture.css')) { f.cssLoads++; return f.mainLoads <= failCss ? r.abort('failed') : r.fulfill({ contentType: 'text/css', body: CSS }); }
    if (url.startsWith(origin + '/') && r.request().resourceType() === 'document') { f.mainLoads++; return r.fulfill({ contentType: 'text/html', body: f.mainLoads > 1 ? f.after : f.main }); }
    return r.fulfill({ contentType: 'text/html', body: '' });
  });
  const page = await ctx.newPage();
  await page.goto(`${origin}/#/home`);
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-inert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const h = clocks(Date.parse('2026-12-08T09:29:00Z'));
  const g = await AutoReconnect.open({ dir, clock: h.clock, uptime: h.uptime, monotonic: h.monotonic });
  const auth = { cfg: { auto_sign_in: true, reuse_session: false, headless: false, session_identifier_sha256: HASH }, saved: true, session: null, session_error: false, vault: { exists: async () => false, load: async () => { throw new Error('a credential must never be read'); }, save: async () => {} } };
  const r = new Runner('unused', { chromium }, { autoReconnect: g, prepareAuth: async () => auth, localVault: async () => ({ cfg: auth.cfg, vault: auth.vault }) });
  Object.assign(r, { browser, ctx, page, headless: false, auth, cleanHomeProofMs: 1500 });
  return Object.assign(f, { r, g, h, page, ctx, dir });
}
const winVal = (p, k) => p.evaluate(k => window[k] ?? 0, k);
const journal = async f => (await readFile(path.join(f.dir, 'auto-reconnect.jsonl'), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
const sinceFailure = f => Date.parse(f.g.snapshot().next_allowed_at) - Date.parse(f.g.state.last_failure_at);
const FORBIDDEN = ['DIVINE', 'Select System Code', 'System Code', 'netsmartcloud', 'Login with Enterprise', 'SYNTHETIC', ID];
function assertValueFree(d) {
  const json = JSON.stringify(d);
  for (const s of FORBIDDEN) assert.ok(!json.includes(s), `diagnostics must not carry page text: ${s}`);
}
// The inert facts the Dec 8 page shows, as recorded.
function assertDec8Facts(d, over = {}) {
  const x = d.inert_facts;
  assert.ok(x, JSON.stringify(d));
  assert.deepEqual(
    { enterprise_present: x.enterprise_present, enterprise_enabled: x.enterprise_enabled, enterprise_actionable: x.enterprise_actionable, chooser_heading: x.chooser_heading, dropdown_present: x.dropdown_present, dropdown_sized: x.dropdown_sized, dropdown_visible: x.dropdown_visible, choice_visible: x.choice_visible, dialogs: x.dialogs, chooser_in_dialog: x.chooser_in_dialog, fence_clear: x.fence_clear, login_overlay: x.login_overlay, form: x.form, discard: x.discard, logout_visible: x.logout_visible, home: x.home, stylesheets: x.stylesheets, stylesheet_links: x.stylesheet_links, stylesheet_links_unloaded: x.stylesheet_links_unloaded, stylesheet_links_unreadable: x.stylesheet_links_unreadable, stylesheet_links_empty: x.stylesheet_links_empty },
    { enterprise_present: true, enterprise_enabled: false, enterprise_actionable: false, chooser_heading: true, dropdown_present: true, dropdown_sized: false, dropdown_visible: false, choice_visible: false, dialogs: 0, chooser_in_dialog: false, fence_clear: true, login_overlay: false, ...over, form: false, discard: false, logout_visible: false, home: true, stylesheets: 1, stylesheet_links: 1, stylesheet_links_unloaded: 0, stylesheet_links_unreadable: 1, stylesheet_links_empty: 0 }, 'the failed stylesheet: Chromium keeps a sheet whose rules cannot be read');
  assert.ok(Number.isInteger(d.chooser_first_visible_ms) && d.chooser_first_visible_ms >= 0);
  assertValueFree(d);
}
// The next pass on the reloaded, styled page reaches authenticated Home through Enterprise, Next, dropdown and DIVI.
async function quickPassSucceeds(f) {
  f.h.advance(31000);
  assert.equal(f.g.check('auto_sign_in'), null, 'the quick attempt is allowed about 30 s after the failure');
  await autoSignIn(f.r, { timeout: 15000 });
  const d = f.r.taskAuthDiagnostics;
  assert.equal(d.reason, 'authenticated', JSON.stringify(d));
  assert.deepEqual(d.actions, ['Enterprise', 'Next', 'dropdown', 'DIVI']);
  assert.equal(await f.r.isAuthenticated(), true);
  assert.equal(f.g.failures, 0); assert.equal(f.g.snapshot().in_flight, false);
  assert.equal((await journal(f)).filter(e => e.event === 'reserve' && e.inert_quick === true).length, 1);
  assert.equal(f.r.signInInert, null);
}

// ---- 1 and 2: recognised, reloaded, signed in ------------------------------------------------------------------------------
test('1 | the inert page left from an earlier pass: a pass ends timeout with inert:true and the Dec 8 facts; restartOwnSignIn reloads it (kind inert); the quick pass on the reloaded styled page reaches Home', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true }) });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why, d.enterprise_actions, d.provider_actions, d.actions, d.action_ms, d.open_popups], ['timeout', true, 'none', 0, 0, undefined, [], 0], JSON.stringify(d));
  assert.deepEqual([d.enterprise_visible, d.system_chooser_visible, d.logout_visible], [true, true, false], 'the same visibility as the live record');
  assertDec8Facts(d);
  assert.equal(f.r.signInInert?.page, f.page);
  assert.equal(f.g.failures, 1); assert.equal(f.g.state.last_failure_code, 'timeout');
  assert.equal(sinceFailure(f), 30000, 'next attempt 30 s after the failure');
  assert.equal(await winVal(f.page, 'enterprise'), 0);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, out.kind], ['reloaded', true, 'inert']);
  assert.deepEqual(f.r.lastSignInRestart, { outcome: 'reloaded', reloaded: true, closed: 0, left: 0, kind: 'inert' });
  assert.equal(f.r.authStats.signin_inert_resets, 1); assert.equal(f.r.authStats.signin_page_resets, 1);
  assert.equal(f.mainLoads, 2); assert.equal(f.r.signInInert, null);
  await quickPassSucceeds(f);
});

test('2 | a pass that dispatched Enterprise and Next more than the quiet time before its end, then met the unstyled chooser: inert, reloaded, then Home', async t => {
  const f = await fixture(t, { main: SIGNIN() });
  await autoSignIn(f.r, { timeout: 6000, inertQuietMs: 2500 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why, d.actions, d.identifier_continuations, d.enterprise_actions, d.open_popups, d.owned_popups], ['timeout', true, 'none', ['Enterprise', 'Next'], 1, 1, 0, 1], JSON.stringify(d));
  assert.equal(d.action_ms.length, 2); assert.ok(d.action_ms.every(ms => ms < 3500), JSON.stringify(d.action_ms));
  assertDec8Facts(d);
  assert.equal(await winVal(f.page, 'enterprise'), 1); assert.equal(await winVal(f.page, 'nextReceived'), 1);
  assert.equal(sinceFailure(f), 30000);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.kind], ['reloaded', 'inert']);
  await quickPassSucceeds(f);
});

test('2b | the quick attempt meeting the inert page again: no second quick attempt (today\'s backoff), and the page is reset again only after the existing 5-minute reload gap', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true }), after: SIGNIN({ enterprise: 'disabled', chooser: true }), failCss: 99 });
  await autoSignIn(f.r, { timeout: 2500, inertQuietMs: 1000 });
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'reloaded');
  f.h.advance(31000);
  await autoSignIn(f.r, { timeout: 2500, inertQuietMs: 1000 });
  assert.equal(f.r.taskAuthDiagnostics.inert, true);
  assert.equal(sinceFailure(f), 10 * 60000, "today's second backoff step");
  f.h.advance(60000);
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'reset_wait', 'the existing reload rate limit');
  assert.equal(f.r.signInInert?.page, f.page, 'the mark is kept while the reload waits');
  f.h.advance(5 * 60000);
  assert.deepEqual([(await restartOwnSignIn(f.r)).outcome, f.mainLoads], ['reloaded', 3]);
});

// ---- 3: not inert, each separately ----------------------------------------------------------------------------------------
const INERT_PAGE = SIGNIN({ enterprise: 'disabled', chooser: true });
for (const [label, setup, why, restart] of [
  ['an own popup still open', { main: SIGNIN(), popup: '<p>Please wait</p>' }, 'popup', 'routable'],
  // Follow-up 1: an "Enterprise authentication in progress" overlay is accepted by the fence (see test a3); "Logging you in" is
  // left to restartOwnSignIn's own two-minute login-transition rule.
  ['a "Logging you in" waiting overlay', { main: SIGNIN({ enterprise: 'disabled', chooser: true, extra: '<div role="dialog">Waiting Logging you in...</div>' }) }, 'login_overlay', 'routable'],
  ['a dialog', { main: SIGNIN({ enterprise: 'disabled', chooser: true, extra: '<div role="dialog">Review required</div>' }) }, 'dialog', 'dialog'],
  ['a visible form', { main: SIGNIN({ enterprise: 'disabled', chooser: true, extra: '<button id="nxSubmitButton_FIXTURE">Process</button>' }) }, 'form', 'form'],
  ['a challenge page', { main: SIGNIN(), popup: '<p>Verify your identity</p><p>Open your Authenticator app</p>' }, 'reason', 'auth_in_progress'],
  ['another page in the context', { main: INERT_PAGE, otherPage: true }, 'other_page', 'other_page'],
  ['an authenticated page', { main: HOME }, 'reason', 'signed_in_or_unknown'],
  ['a visible, enabled dropdown trigger', { main: SIGNIN({ enterprise: 'disabled', chooser: true, pickHome: 'never' }), failCss: 0 }, 'dropdown', 'routable'],
  ['an enabled Enterprise button', { main: SIGNIN({ chooser: true, sso: false }) }, 'enterprise', 'routable'],
  ['a last action 5 seconds before the end (real 15 s quiet rule)', { main: SIGNIN(), timeout: 6000, quiet: undefined }, 'recent_action', 'routable'],
]) test(`3 | not inert: ${label}; nothing is marked, restartOwnSignIn behaves as before, the schedule is today's`, async t => {
  const f = await fixture(t, { main: setup.main, failCss: setup.failCss ?? 1, ...(setup.popup ? { popup: setup.popup } : {}) });
  if (setup.otherPage) await f.ctx.newPage();
  await autoSignIn(f.r, { timeout: setup.timeout ?? 3000, inertQuietMs: 'quiet' in setup ? setup.quiet : 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.equal(d.inert, false, JSON.stringify(d)); assert.equal(d.inert_why, why, JSON.stringify(d));
  assertValueFree(d);
  assert.equal(f.r.signInInert ?? null, null);
  if (why !== 'reason' || d.reason === 'mfa_required') assert.notEqual(f.g.snapshot().next_allowed_at && sinceFailure(f), 30000, 'no quick attempt');
  if (label === 'an authenticated page') { assert.equal(d.reason, 'authenticated'); assert.equal(f.g.failures, 0); }
  if (label === 'a challenge page') assert.equal(d.reason, 'mfa_required');
  if (label === 'a last action 5 seconds before the end (real 15 s quiet rule)') { assert.deepEqual(d.actions, ['Enterprise', 'Next']); const gap = 6000 - Math.max(...d.action_ms); assert.ok(gap < 15000, String(gap)); }
  const loads = f.mainLoads, out = await restartOwnSignIn(f.r);
  assert.equal(out.outcome, restart, JSON.stringify(out)); assert.equal(out.reloaded, false); assert.equal(out.kind, undefined);
  assert.equal(f.mainLoads, loads);
  assert.equal(f.r.authStats.signin_inert_resets ?? 0, 0);
});

// ---- 5: switch off ----------------------------------------------------------------------------------------------------------
for (const [label, main, opts] of [['the inert page from the start', INERT_PAGE, { timeout: 3000, inertQuietMs: 1000 }], ['after Enterprise and Next', SIGNIN(), { timeout: 6000, inertQuietMs: 2500 }]])
  test(`5 | signin_inert_recovery:false, ${label}: diagnostics still recorded, but no mark, no reload ('routable' as today) and today's schedule`, async t => {
    assert.equal(configureSigninInert({ signin_inert_recovery: false }), false);
    const f = await fixture(t, { main });
    await autoSignIn(f.r, opts);
    const d = f.r.taskAuthDiagnostics;
    assert.equal(d.inert, true, 'recorded'); assert.equal(f.r.signInInert ?? null, null, 'no mark');
    assert.equal(sinceFailure(f), 5 * 60000, "today's first backoff step");
    const out = await restartOwnSignIn(f.r);
    assert.deepEqual([out.outcome, out.reloaded, out.kind], ['routable', false, undefined]);
    assert.equal(f.mainLoads, 1);
    f.h.advance(31000);
    assert.equal(f.g.check('auto_sign_in')?.reason, 'backoff', 'no quick attempt');
  });

// ---- 6: routable without the mark, and the mark's lifetime ----------------------------------------------------------------
test('6 | routable without the mark (or with a mark for another page object, or after the page navigated) is unchanged; a page that changed before the reload is not reloaded', async t => {
  const f = await fixture(t, { main: INERT_PAGE, after: INERT_PAGE, failCss: 99 });
  assert.deepEqual([(await restartOwnSignIn(f.r)).outcome, f.mainLoads], ['routable', 1], 'no pass, no mark');
  const other = await f.ctx.newPage(); f.r.signInInert = { page: other, at: 0, actions: 0 }; await other.close();
  assert.deepEqual([(await restartOwnSignIn(f.r)).outcome, f.mainLoads], ['routable', 1], 'a mark for another page object');
  f.r.signInInert = null;
  await autoSignIn(f.r, { timeout: 2500, inertQuietMs: 1000 });
  assert.equal(f.r.signInInert?.page, f.page);
  await f.page.reload();
  assert.equal(f.r.signInInert, null, 'a navigation of the page clears the mark');
  assert.deepEqual([(await restartOwnSignIn(f.r)).outcome, f.mainLoads], ['routable', 2]);
  // Marked again, then the page shows a usable dropdown before restartOwnSignIn runs: the fresh re-read refuses the reload.
  f.h.advance(10 * 60000);
  await autoSignIn(f.r, { timeout: 2500, inertQuietMs: 1000 });
  assert.equal(f.r.signInInert?.page, f.page);
  await f.page.addStyleTag({ content: CSS });
  assert.deepEqual([(await restartOwnSignIn(f.r)).outcome, f.mainLoads], ['changed', 2], 'the page changed: nothing reloaded');
  // A successful pass clears the mark.
  f.r.signInInert = null;
});

// ---- Follow-up 1: the chooser inside a PrimeNG dialog the routing fence accepts ----------------------------------------
// (a) The chooser in .p-dialog-mask > .p-dialog[role=dialog][aria-modal=true], unstyled, Enterprise disabled outside it.
test('a | the chooser inside an unstyled modal p-dialog the fence accepts: inert, reloaded (kind inert), then Home on the styled reload', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true, dialog: true }), after: SIGNIN({ dialog: true }) });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why], ['timeout', true, 'none'], JSON.stringify(d));
  assertDec8Facts(d, { dialogs: 1, chooser_in_dialog: true, fence_clear: true });
  assert.equal(sinceFailure(f), 30000);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, out.kind, f.mainLoads], ['reloaded', true, 'inert', 2]);
  await quickPassSucceeds(f);
});
// (b) The same plus a second dialog the fence refuses: today's behaviour exactly.
test('b | the same plus a review dialog the fence refuses: inert:false, why dialog, nothing reloaded, today\'s schedule', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true, dialog: true, extra: '<div role="dialog">Review required</div>' }) });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why, d.inert_facts.dialogs, d.inert_facts.fence_clear], ['timeout', false, 'dialog', 2, false], JSON.stringify(d));
  assert.equal(f.r.signInInert ?? null, null);
  assert.equal(sinceFailure(f), 5 * 60000);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, out.kind, f.mainLoads], ['dialog', false, undefined, 1]);
});
// (c) The same as (a) plus PCNX's real Material waiting overlay left over. The fence accepts both dialogs.
//   "Enterprise authentication in progress...": inert (restartOwnSignIn already reloads that overlay without waiting, only
//     gap-limited; here the chooser behind it is dead and the pass was quiet for 15 s): reloaded, then Home.
//   "Logging you in...": not inert (why login_overlay): left to the existing login-transition rule; classify() says
//     routable because the chooser heading is visible, so nothing is reloaded, exactly as today.
test('c1 | (a) plus a leftover "Enterprise authentication in progress" Material overlay: inert, reloaded, then Home', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true, dialog: true, extra: OVERLAY('Enterprise authentication in progress...') }), after: SIGNIN({ dialog: true }) });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why], ['timeout', true, 'none'], JSON.stringify(d));
  assertDec8Facts(d, { dialogs: 2, chooser_in_dialog: true, fence_clear: true });
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.kind, f.mainLoads], ['reloaded', 'inert', 2]);
  await quickPassSucceeds(f);
});
test('c2 | (a) plus a leftover "Logging you in" Material overlay: not inert (login_overlay), not reloaded, today\'s schedule', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true, dialog: true, extra: OVERLAY('Logging you in...') }) });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why, d.inert_facts.fence_clear, d.inert_facts.login_overlay], ['timeout', false, 'login_overlay', true, true], JSON.stringify(d));
  assert.equal(f.r.signInInert ?? null, null);
  assert.equal(sinceFailure(f), 5 * 60000);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['routable', false, 1]);
});
test('c3 | a waiting overlay beside a working (styled) chooser in its dialog: routing uses the dropdown, the page is not inert (dropdown), nothing reloaded', async t => {
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true, dialog: true, pickHome: 'never', extra: OVERLAY('Enterprise authentication in progress...') }), failCss: 0 });
  await autoSignIn(f.r, { timeout: 3000, inertQuietMs: 1000 });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual([d.reason, d.inert, d.inert_why, d.actions], ['timeout', false, 'dropdown', ['dropdown', 'DIVI']], JSON.stringify(d));
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['routable', false, 1]);
});

// ---- 7: through the real server's recovery loop (tickRecover). Kept last: app.close() closes the shared browser. ---------
// One unattended Connect meets the inert page (a full 45 s pass, as live). The hold's recovery then retries 30 s after the
// failure (not at the 5-minute backoff): the restart reloads the page (kind inert) and the retry signs in to Home.
test('7 | server recovery: 30 s after an inert failure the hold retries, the restart reloads the page, the retry reaches Home and the queue resumes', async t => {
  const T = { now: Date.parse('2026-12-01T09:29:00.000Z'), up: 1000, mono: 1000 }; // in the real past: the server's own timers never wait on it
  const f = await fixture(t, { main: SIGNIN({ enterprise: 'disabled', chooser: true }) });
  const g = await AutoReconnect.open({ dir: f.dir, clock: () => T.now, uptime: () => T.up, monotonic: () => T.mono });
  f.r.autoReconnect = g;
  const { createServer } = await import('./server.mjs');
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-inert-srv-'));
  const downloads = path.join(stateDir, 'downloads'); await (await import('node:fs/promises')).mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner: f.r, autoReconnect: g, alertWebhook: '', browserWorkers: 1, autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5 });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
  const headers = { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' };
  const body = await fetch(app.base + '/api/session/open', { method: 'POST', headers, body: JSON.stringify({ interactive: false }) }).then(r => r.json());
  assert.equal(body.state, 'sign_in_required');
  assert.deepEqual([body.auth_session.last_task.reason, body.auth_session.last_task.inert, body.auth_session.last_task.inert_why], ['timeout', true, 'none'], JSON.stringify(body.auth_session.last_task));
  assert.equal(g.failures, 1);
  assert.equal(Date.parse(g.snapshot().next_allowed_at) - Date.parse(g.state.last_failure_at), 30000);
  const advance = ms => { T.now += ms; T.up += ms / 1000; T.mono += ms; };
  // Before 30 s nothing happens.
  advance(20000);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(f.mainLoads, 1); assert.equal(app.queue.paused, true);
  advance(11000);
  const end = Date.now() + 30000;
  while (Date.now() < end && app.queue.paused) await new Promise(r => setTimeout(r, 20));
  const s = await fetch(app.base + '/api/status', { headers }).then(r => r.json());
  assert.equal(app.queue.paused, false, JSON.stringify(s.hold));
  assert.equal(s.auth_session.signin_inert_resets, 1);
  assert.deepEqual([s.auth_session.last_restart.outcome, s.auth_session.last_restart.kind], ['reloaded', 'inert']);
  assert.equal(f.mainLoads, 2); assert.equal(await f.r.isAuthenticated(), true);
  assert.equal(s.auto_reconnect.consecutive_failures, 0);
});
