// 0.18.49 (m-signin): Nov 13 overnight expiry. The unattended route clicked Enterprise; the owned Netsmart popup stopped at
// the pinned Netsmart ID step; the main page showed PCNX's real Angular Material waiting overlay and the fence refused
// Next (surface_changed). Later PCNX replaced the overlay with "Enterprise Login Error / Login session has expired. / OK"
// and every retry was refused for hours. Real headless Chrome on route-fulfilled local fixtures: every request is
// answered by a catch-all route and the host resolver maps every name to NOTFOUND, so nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Runner, origin } from './report.mjs';
import { BrowserWorkers } from './browser-workers.mjs';
import { restartOwnSignIn, dialogShapeRecord } from './auth.mjs';
import { AutoReconnect } from './auto-reconnect.mjs';
import { createServer } from './server.mjs';

const ID = 'synthetic', HASH = createHash('sha256').update(ID).digest('hex');
const NETSMART = 'https://auth.netsmartcloud.com/oauth2/fixture';
const HOME = '<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const CSS = '<style>mat-dialog-container,app-waiting-dialog,mat-spinner,mat-progress-spinner{display:block}.cdk-visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden}</style>';
const LOGIN = '<div id="app"><app-login><button id="app-login-niam-login-button" onclick="window.startSso()">Login with Enterprise Credentials</button></app-login></div>';
const PHRASE = 'Enterprise authentication in progress...';

// The real overlay: the known live snippet (billing-export.test.mjs) plus a circular spinner and Angular attributes.
const spinner = '<mat-spinner _ngcontent-ng-c45="" role="progressbar" mode="indeterminate" tabindex="-1" aria-valuemin="0" aria-valuemax="100" diameter="50" ng-reflect-diameter="50" class="mat-spinner mat-progress-spinner mat-primary mat-progress-spinner-indeterminate-animation" style="width:50px;height:50px"><svg preserveAspectRatio="xMidYMid meet" focusable="false" viewBox="0 0 45 45" style="width:50px;height:50px"><circle cx="50%" cy="50%" r="20" style="stroke-width:10%"></circle></svg></mat-spinner>';
const waitingHost = (phrase, inner = '') => `<app-waiting-dialog _nghost-ng-c45="" class="material-dialog ng-star-inserted"><div _ngcontent-ng-c45="" class="waiting-container"><!--container-->${spinner}<div _ngcontent-ng-c45="" id="app-waiting-dialog-message" aria-label="Waiting Message">${phrase}</div>${inner}</div></app-waiting-dialog>`;
const matDialog = (inner, attrs = 'role="dialog" aria-label="Waiting"') => `<div class="cdk-overlay-container"><div class="cdk-overlay-backdrop cdk-overlay-dark-backdrop cdk-overlay-backdrop-showing"></div><div class="cdk-global-overlay-wrapper" dir="ltr"><div id="cdk-overlay-0" class="cdk-overlay-pane"><div tabindex="0" class="cdk-visually-hidden cdk-focus-trap-anchor" aria-hidden="true"></div><mat-dialog-container tabindex="-1" aria-modal="true" ${attrs} id="mat-dialog-0" class="mat-dialog-container ng-tns-c12-0 ng-trigger ng-trigger-dialogContainer ng-star-inserted" style="transform:none">${inner}</mat-dialog-container><div tabindex="0" class="cdk-visually-hidden cdk-focus-trap-anchor" aria-hidden="true"></div></div></div></div>`;
const realOverlay = ({ phrase = PHRASE, inner = '', hosts = 1, attrs } = {}) => matDialog(Array.from({ length: hosts }, () => waitingHost(phrase, inner)).join(''), attrs);
const errorModal = ({ icon = '<mat-icon role="img" aria-hidden="true" class="mat-icon material-icons">error</mat-icon> ', title = 'Enterprise Login Error', message = 'Login session has expired.', actions = '<button mat-button class="mat-button" tabindex="0"><span class="mat-button-wrapper">OK</span><span class="mat-ripple"></span><span class="mat-button-focus-overlay"></span></button>' } = {}) =>
  matDialog(`<app-error-dialog class="material-dialog"><h1 mat-dialog-title class="mat-dialog-title">${icon}${title}</h1><div mat-dialog-content class="mat-dialog-content">${message}</div><div mat-dialog-actions class="mat-dialog-actions">${actions}</div></app-error-dialog>`, 'role="dialog"');

// Main page: the PCNX login page. Enterprise opens the owned popup and shows `overlay` over a hidden app (as Material
// does with aria-hidden on siblings). The popup's Next posts back; the main page then paints Home.
const mainPage = ({ overlay = realOverlay(), leftover = null, extra = '' } = {}) => `${CSS}${leftover ? LOGIN.replace('<div id="app">', '<div id="app" aria-hidden="true">') + leftover : LOGIN}${extra}<script>
window.startSso=()=>{window.enterprise=(window.enterprise||0)+1;window.open(${JSON.stringify(NETSMART)},'sso');document.getElementById('app').setAttribute('aria-hidden','true');document.body.insertAdjacentHTML('beforeend',${JSON.stringify(overlay)});};
addEventListener('message',e=>{if(e.data==='next'){window.nextReceived=(window.nextReceived||0)+1;document.body.innerHTML=${JSON.stringify(HOME)};}});
</script>`;
const POPUP = `<label>Netsmart ID<input id="idp-discovery-username" value="${ID}"></label><button id="idp-discovery-submit" onclick="window.opener&&window.opener.postMessage('next','*');setTimeout(()=>window.close(),50)">Next</button>`;

let browser;
test.before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] }); });
test.after(() => browser?.close());

async function fixture(t, { main = mainPage(), after = null, guardOpts = {} } = {}) {
  const ctx = await browser.newContext();
  t.after(() => ctx.close().catch(() => {}));
  const f = { mainLoads: 0, main, after };
  await ctx.route('**/*', r => {
    const url = r.request().url();
    if (url.startsWith('https://auth.netsmartcloud.com/')) return r.fulfill({ contentType: 'text/html', body: POPUP });
    if (url.startsWith(origin + '/') && r.request().resourceType() === 'document') { f.mainLoads++; return r.fulfill({ contentType: 'text/html', body: f.mainLoads > 1 && f.after !== null ? f.after : f.main }); }
    return r.fulfill({ contentType: 'text/html', body: '' });
  });
  const page = await ctx.newPage();
  await page.goto(`${origin}/#/home`);
  const dir = await mkdtemp(path.join(tmpdir(), 'pcnx-sio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const g = await AutoReconnect.open({ dir, ...guardOpts });
  const auth = { cfg: { auto_sign_in: true, reuse_session: false, headless: false, session_identifier_sha256: HASH }, saved: true, session: null, session_error: false, vault: { exists: async () => false, load: async () => { throw new Error('a credential must never be read'); }, save: async () => {} } };
  const r = new Runner('unused', { chromium }, { autoReconnect: g, prepareAuth: async () => auth, localVault: async () => ({ cfg: auth.cfg, vault: auth.vault }) });
  Object.assign(r, { browser, ctx, page, headless: false, auth, cleanHomeProofMs: 1500 });
  return Object.assign(f, { r, g, page, ctx });
}
const winVal = (p, k) => p.evaluate(k => window[k] ?? 0, k);
// Keep Runner.open, modalError, clean Home proof and BrowserWorkers.prepare on their real paths.
// Only the application transition itself is simulated, after the observer has sampled its first overlay.
const paintedHome=HOME.replace('<input aria-label','<input type="text" id="homeviewSearchText" placeholder="What can I help you find?" aria-label');
async function openingFixture(t,{app=paintedHome,phrase=PHRASE,extra='',transition}={}){
  const f=await fixture(t,{main:CSS+app+realOverlay({phrase})+extra});
  Object.assign(f.r,{openingOverlayPollMs:15,openingOverlayWaitMs:1000});
  await f.page.evaluate(()=>{window.clicks=0;document.addEventListener('click',()=>window.clicks++,true);});
  const evaluate=f.page.evaluate.bind(f.page);
  let reads=0;
  f.page.evaluate=async(fn,arg)=>{
    const value=await evaluate(fn,arg);
    if(arg?.probe==='opening_overlay'&&++reads===1&&transition)await transition(f,evaluate);
    return value;
  };
  f.reads=()=>reads;
  return f;
}
const paintHome=(_f,evaluate)=>evaluate(html=>{document.body.innerHTML=html;},paintedHome);
for(const phrase of [PHRASE,'Logging you in...']){
  test('a first worker wave waits through '+phrase+' on existing authenticated Home',async t=>{
    const f=await openingFixture(t,{phrase,transition:paintHome});
    const seed=await new BrowserWorkers(f.r,2).prepare();
    assert.equal(seed.page,f.page);assert.ok(f.reads()>=3);
    assert.equal(await winVal(f.page,'clicks'),0);assert.equal(f.g.snapshot().attempts_today,0);
  });
}
test('Connect observes an Enterprise overlay before the provider banner paints',async t=>{
  const f=await openingFixture(t,{app:LOGIN,transition:paintHome});
  assert.equal((await f.r.connect({interactive:false})).state,'ready');
  assert.equal(await winVal(f.page,'clicks'),0);assert.equal(f.g.snapshot().attempts_today,0);
});
test('a persistent overlay keeps its original main-window hold',async t=>{
  const f=await openingFixture(t);
  f.r.openingOverlayWaitMs=120;
  await assert.rejects(new BrowserWorkers(f.r,2).prepare(),e=>e.code==='UNEXPECTED_OPEN_FORM'&&e.main_surface===true);
  assert.ok(f.reads()>0);assert.equal(await winVal(f.page,'clicks'),0);
});
test('a clearing spinner with an edited Home control or a form still requires review',async t=>{
  for(const html of [
    paintedHome.replace('id="homeviewSearchText"','id="homeviewSearchText" value="edited"'),
    paintedHome+'<div id="customizeToggleSwitch"><input id="customizeToggle" type="checkbox" checked></div>',
    paintedHome+'<form>Review this form</form>',
    paintedHome+'<div id="nested"></div>',
  ]){
    const f=await openingFixture(t,{transition:(_f,evaluate)=>evaluate(markup=>{
      document.body.innerHTML=markup;
      document.querySelector('#nested')?.attachShadow({mode:'open'}).append(document.createElement('textarea'));
    },html)});
    await assert.rejects(f.r.open({interactive:false}),e=>e.code==='UNEXPECTED_OPEN_FORM');
    assert.equal(await winVal(f.page,'clicks'),0);assert.equal(f.g.snapshot().attempts_today,0);
  }
});
test('a changed window or a credential or review surface stops the observer',async t=>{
  for(const [label,transition,expected] of [
    ['new tab',f=>f.ctx.newPage(),'UNEXPECTED_OPEN_FORM'],
    ['password',(_f,evaluate)=>evaluate(()=>document.body.insertAdjacentHTML('beforeend','<input type="password">')),'UNEXPECTED_OPEN_FORM'],
    ['missing date',(_f,evaluate)=>evaluate(()=>{document.querySelector('.cdk-overlay-container').remove();document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start date is required</div>');}),'REPORT_DATE_REVIEW_REQUIRED'],
  ]){
    const f=await openingFixture(t,{phrase:'Logging you in...',transition});
    await assert.rejects(f.r.open({interactive:false}),e=>e.code===expected,label);
    assert.equal(await winVal(f.page,'clicks'),0);assert.equal(f.g.snapshot().attempts_today,0);
  }
});
const ALLOWED_SHAPE_KEYS = ['root', 'role', 'waiting_label', 'waiting_hosts', 'controls', 'buttons', 'focusable', 'nodes', 'shadow_roots', 'text', 'tags', 'roles', 'mat_waiting_refusal'];
const TAG_VOCAB = ['div', 'span', 'p', 'b', 'strong', 'i', 'em', 'small', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'svg', 'circle', 'path', 'g', 'img', 'button', 'input', 'a', 'label', 'style', 'mat-spinner', 'mat-progress-spinner', 'mat-icon', 'app-waiting-dialog', 'mat-dialog-container', 'mat-dialog-content', 'mat-dialog-actions', 'custom', 'other'];
const ROLE_VOCAB = ['progressbar', 'presentation', 'none', 'img', 'status', 'button', 'heading', 'document', 'alert', 'dialog', 'alertdialog', 'other'];
const REFUSALS = ['label', 'role', 'hosts', 'text', 'namespace', 'editable', 'tabindex', 'tag', 'attribute', 'descendant_role', 'none'];
const IMG = (attrs = '') => `<img src="spinner.gif" alt="Loading spinner" width="50" height="50" loading="eager" decoding="async"${attrs}>`;
function assertValueFree(record, forbidden) {
  const json = JSON.stringify(record);
  for (const s of forbidden) assert.ok(!json.includes(s), `diagnostics must not carry page text: ${s}`);
  assert.deepEqual(Object.keys(record).sort(), ['dialogs', 'first']);
  assert.ok(Number.isInteger(record.dialogs) && record.dialogs <= 9);
  for (const s of record.first) {
    assert.deepEqual(Object.keys(s).sort(), [...ALLOWED_SHAPE_KEYS].sort());
    assert.ok(['mat-dialog-container', 'div', 'dialog', 'other'].includes(s.root));
    assert.ok(['dialog', 'alertdialog', 'none', 'other'].includes(s.role));
    assert.ok(['empty', 'waiting', 'signin_error', 'other'].includes(s.text));
    for (const k of ['waiting_hosts', 'controls', 'buttons', 'focusable', 'shadow_roots']) assert.ok(Number.isInteger(s[k]) && s[k] <= 9, k);
    assert.ok(Number.isInteger(s.nodes) && s.nodes <= 99);
    assert.equal(typeof s.waiting_label, 'boolean');
    assert.ok(Array.isArray(s.tags) && s.tags.length <= 12 && new Set(s.tags).size === s.tags.length && s.tags.every(x => TAG_VOCAB.includes(x)), 'tags');
    assert.ok(Array.isArray(s.roles) && s.roles.length <= 6 && new Set(s.roles).size === s.roles.length && s.roles.every(x => ROLE_VOCAB.includes(x)), 'roles');
    assert.ok(s.mat_waiting_refusal === null || (s.root === 'mat-dialog-container' && REFUSALS.includes(s.mat_waiting_refusal)), 'mat_waiting_refusal');
  }
}

// (i) The Nov 13 surface: real overlay on main, owned popup at the pinned Netsmart ID step. Next is dispatched and the
// unattended fenced route (Runner.signIn, guard installed) ends at clean authenticated Home.
for (const [label, overlay] of [
  ['real Material overlay with spinner', realOverlay()],
  ['real overlay, Logging you in...', realOverlay({ phrase: 'Logging you in...' })],
  ['real overlay without role', realOverlay({ attrs: 'aria-label="Waiting"' })],
  ['real overlay with a plain img spinner', matDialog(waitingHost(PHRASE).replace(spinner, IMG()))],
  ['real overlay with an img spinner next to the svg one', realOverlay({ inner: IMG(' class="spin" aria-hidden="true"') })],
  ['idealised static div (unchanged path)', `<div role="dialog">Waiting ${PHRASE}</div>`],
]) test(`(i) ${label}: unattended route sends Next and completes to clean Home`, async t => {
  const f = await fixture(t, { main: mainPage({ overlay }) });
  await f.r.signIn({ interactive: false });
  const d = f.r.taskAuthDiagnostics;
  assert.deepEqual(d.actions, ['Enterprise', 'Next'], JSON.stringify(d));
  assert.equal(d.reason, 'authenticated'); assert.equal(d.surface, undefined);
  assert.equal(await winVal(f.page, 'enterprise'), 1); assert.equal(await winVal(f.page, 'nextReceived'), 1);
  assert.equal(await f.r.isAuthenticated(), true); assert.equal(await f.r.cleanHomeProof(), true);
  assert.equal(f.g.failures, 0); assert.equal(f.g.snapshot().in_flight, false);
});

// (ii) Anything interactive, extra or different refuses: Next is never sent.
for (const [label, overlay, refusal] of [
  ['a button', realOverlay({ inner: '<button>Cancel</button>' }), 'text'],
  ['an empty button', realOverlay({ inner: '<button></button>' }), 'tabindex'],
  ['a non-focusable empty button', realOverlay({ inner: '<button tabindex="-1"></button>' }), 'tag'],
  ['an input', realOverlay({ inner: '<input>' }), 'tabindex'],
  ['a focusable div', realOverlay({ inner: '<div tabindex="0"></div>' }), 'tabindex'],
  ['a link', realOverlay({ inner: '<a href="#x"></a>' }), 'tabindex'],
  ['a role=button span', realOverlay({ inner: '<span role="button"></span>' }), 'descendant_role'],
  ['contenteditable', realOverlay({ inner: '<div contenteditable="true"></div>' }), 'editable'],
  ['an iframe', realOverlay({ inner: '<iframe></iframe>' }), 'tabindex'],
  ['extra text', realOverlay({ inner: '<div>Please contact support</div>' }), 'text'],
  ['two app-waiting-dialog', realOverlay({ hosts: 2 }), 'hosts'],
  ['a different phrase', realOverlay({ phrase: 'Processing Report...' }), 'text'],
  ['a different aria-label', realOverlay({ attrs: 'role="dialog" aria-label="Session"' }), 'label'],
  ['alertdialog role', realOverlay({ attrs: 'role="alertdialog" aria-label="Waiting"' }), 'role'],
  ['an inline handler', realOverlay({ inner: '<div onclick="1"></div>' }), 'attribute'],
  ['a shadow-root input', realOverlay({ inner: '<div class="shadow-host"></div>' }), 'tabindex'],
  ['an img with usemap', realOverlay({ inner: IMG(' usemap="#m"') }), 'attribute'],
  ['an img with ismap', realOverlay({ inner: IMG(' ismap') }), 'attribute'],
  ['an img with an onclick attribute', realOverlay({ inner: IMG(' onclick="1"') }), 'attribute'],
  ['an img wrapped in a link', realOverlay({ inner: `<a href="#x">${IMG()}</a>` }), 'tabindex'],
  ['an img wrapped in a tabindex=-1 link', realOverlay({ inner: `<a tabindex="-1">${IMG()}</a>` }), 'tag'],
  ['the whole overlay inside a link', `<a href="#x">${realOverlay({ inner: IMG() })}</a>`, 'tag'],
  ['a focusable img', realOverlay({ inner: IMG(' tabindex="0"') }), 'tabindex'],
  ['an img with href',realOverlay({ inner: IMG(' href="#x"') }), 'attribute'],
  // 0.18.49 review: embedded browsing contexts and href under any namespace prefix.
  ['a fencedframe', realOverlay({ inner: '<fencedframe tabindex="-1"></fencedframe>' }), 'tag'],
  ['a portal', realOverlay({ inner: '<portal tabindex="-1"></portal>' }), 'tag'],
  ['a prefixed href on a div', realOverlay({ inner: '<div foo:href="#x"></div>' }), 'attribute'],
  ['an upper-case HREF on a span', realOverlay({ inner: '<span HREF="#x"></span>' }), 'attribute'],
  ['a prefixed href on an svg node', realOverlay({ inner: '<svg focusable="false"><g bar:href="#x"></g></svg>' }), 'attribute'],
  ['an xlink:href on an svg circle', realOverlay({ inner: '<svg focusable="false"><circle xlink:href="#x"></circle></svg>' }), 'attribute'],
  ['the sign-in error modal', errorModal(), 'label'],
]) test(`(ii) overlay with ${label} is refused with surface_changed and a value-free shape`, async t => {
  const f = await fixture(t, { main: mainPage({ overlay }) });
  if (label === 'a shadow-root input') await f.page.evaluate(() => { window.startSso0 = window.startSso; window.startSso = () => { window.startSso0(); document.querySelector('.shadow-host').attachShadow({ mode: 'open' }).innerHTML = '<input>'; }; });
  await f.r.signIn({ interactive: false });
  const d = f.r.taskAuthDiagnostics;
  assert.equal(d.reason, 'surface_changed', JSON.stringify(d));
  assert.deepEqual(d.actions, ['Enterprise', 'Next']);
  assert.equal(await winVal(f.page, 'nextReceived'), 0, 'Next was never sent');
  assert.deepEqual([d.surface.step, d.surface.control, d.surface.page, d.surface.check, d.surface.check_page], ['fence_before', 'Next', 'popup', 'dialog', 'main']);
  // (iv) the refused dialog's shape: fixed enums and capped counts only.
  assert.ok(d.surface.dialog, 'shape recorded'); assertValueFree(d.surface.dialog, ['Cancel', 'support', 'Processing', 'Enterprise', 'expired', 'Session', 'mat-dialog-0', 'spinner.gif', 'Loading', '#m', 'ng-c45']);
  assert.equal(d.surface.dialog.first[0].root, 'mat-dialog-container');
  // (v) the first matWaiting rule that refused, from the fence's own rule code.
  assert.equal(d.surface.dialog.first[0].mat_waiting_refusal, refusal, JSON.stringify(d.surface.dialog));
  const status = await f.r.status();
  assert.deepEqual(status.auth_session.last_task.surface.dialog, d.surface.dialog, 'reaches pcnx_status through last_task');
});

test('(iv) shape record: text classes for the real overlay variants', async t => {
  const f = await fixture(t, { main: mainPage({ overlay: realOverlay({ phrase: 'Processing Report...' }) }) });
  await f.r.signIn({ interactive: false });
  const s = f.r.taskAuthDiagnostics.surface.dialog.first[0];
  assert.deepEqual([s.root, s.role, s.waiting_label, s.waiting_hosts, s.controls, s.buttons, s.text], ['mat-dialog-container', 'dialog', true, 1, 0, 0, 'other']);
  assert.equal(s.mat_waiting_refusal, 'text');
});

test('(iv) shape record for an overlay refused for a button: refusal "tag", tags and roles from the fixed vocabularies', async t => {
  const f = await fixture(t, { main: mainPage({ overlay: realOverlay({ inner: '<button tabindex="-1"></button><x-widget></x-widget><marquee></marquee><span role="tooltip"></span>' }) }) });
  await f.r.signIn({ interactive: false });
  const d = f.r.taskAuthDiagnostics;
  assert.equal(d.reason, 'surface_changed'); assert.equal(await winVal(f.page, 'nextReceived'), 0);
  const s = d.surface.dialog.first[0];
  assertValueFree(d.surface.dialog, ['x-widget', 'marquee', 'tooltip', 'ng-c45']);
  assert.equal(s.mat_waiting_refusal, 'tag');
  for (const tag of ['app-waiting-dialog', 'div', 'mat-spinner', 'svg', 'circle', 'button', 'span', 'custom', 'other']) assert.ok(s.tags.includes(tag), `${tag} in ${s.tags}`);
  assert.ok(!s.tags.includes('mat-dialog-container'), 'descendants only');
  assert.deepEqual([...s.roles].sort(), ['other', 'progressbar']);
});

test('(iv) shape record for a non-Material dialog: no refusal enum, tags still reported', async t => {
  const f = await fixture(t, { main: mainPage({ leftover: '<div role="dialog">Review required<button>Close</button></div>' }), after: mainPage() });
  f.r.signInPopups = [];
  const out = await restartOwnSignIn(f.r);
  assert.equal(out.outcome, 'dialog');
  assertValueFree(out.dialog, ['Review', 'Close']);
  assert.deepEqual([out.dialog.first[0].root, out.dialog.first[0].mat_waiting_refusal, out.dialog.first[0].tags], ['div', null, ['button']]);
});

test('(iv) dialogShapeRecord sanitizes anything the page returns', () => {
  const hostile = { dialogs: 1e9, first: [{ root: 'Login session has expired.', role: 'x', waiting_label: 'yes', waiting_hosts: 500, controls: -3, buttons: 2.5, focusable: '1', nodes: 1e6, shadow_roots: null, text: 'Enterprise Login Error', leak: 'secret',
    tags: ['div', 'Login session has expired.', 'div', 'x-secret', 'custom', 'other', 1e9, null, { a: 1 }, ...TAG_VOCAB], roles: ['progressbar', 'secret-role', 'Enterprise', 'other', 'button', 'none', 'img', 'status', 'heading', 'alert'], mat_waiting_refusal: 'none' },
  { root: 'mat-dialog-container', tags: 'div', roles: { 0: 'img' } }, { root: 'mat-dialog-container' }, {}, {}] };
  const r = dialogShapeRecord(hostile, ['tag', 'Login session has expired.', 'label', 'none']);
  assertValueFree(r, ['expired', 'secret', 'Enterprise', 'x-secret']);
  assert.equal(r.first.length, 3); assert.deepEqual([r.dialogs, r.first[0].waiting_hosts, r.first[0].controls, r.first[0].nodes, r.first[0].text], [9, 9, -1, 99, 'other']);
  assert.equal(r.first[0].tags.length, 12); assert.deepEqual(r.first[0].tags.slice(0, 3), ['div', 'custom', 'other']);
  assert.equal(r.first[0].roles.length, 6); assert.deepEqual(r.first[0].roles.slice(0, 3), ['progressbar', 'other', 'button']);
  // A refusal is kept only for a sanitised mat-dialog-container root and only from the fixed enum; the page's own field is ignored.
  assert.deepEqual(r.first.map(s => s.mat_waiting_refusal), [null, null, 'label']);
  assert.deepEqual([r.first[1].tags, r.first[1].roles], [[], []]);
  assert.equal(dialogShapeRecord({ dialogs: 1, first: [{ root: 'mat-dialog-container' }] }, 'tag').first[0].mat_waiting_refusal, null, 'refusals must be an array');
  assert.deepEqual(dialogShapeRecord('text'), { dialogs: -1, first: [] });
});

// (iii) restartOwnSignIn on the signed-out main page.
const MAT_OK = tag => `<button mat-button class="mat-focus-indicator mat-button mat-button-base"><span class="mat-button-wrapper">OK</span><${tag} matripple class="mat-ripple mat-button-ripple"></${tag}><${tag} class="mat-button-focus-overlay"></${tag}></button>`;
const LEFT_OVERLAY = mainPage({ leftover: realOverlay() });
const ERROR = (o = {}) => mainPage({ leftover: errorModal(o) });
for (const [label, main, counter] of [
  ['the leftover real waiting overlay', LEFT_OVERLAY, null],
  ['Enterprise Login Error / Login session has expired. / OK (mat-icon ligature)', ERROR(), 'signin_error_resets'],
  ['the error modal with a "!" icon', ERROR({ icon: '<span class="icon">!</span>' }), 'signin_error_resets'],
  ['the error modal with a spaced "!" icon', ERROR({ icon: '<span class="icon">!</span> ' }), 'signin_error_resets'],
  ['the error modal with a CSS-only icon', ERROR({ icon: '' }), 'signin_error_resets'],
  ['the error modal, sign-in cancelled', ERROR({ message: 'Sign-in was cancelled.' }), 'signin_error_resets'],
  ['the error modal, popup closed', ERROR({ message: 'Login window was closed.' }), 'signin_error_resets'],
  ['the error modal, timed out', ERROR({ message: 'Login timed out.' }), 'signin_error_resets'],
  // 0.18.49 review: the strict grammar (subject, optional noun, optional auxiliary, end verb, optional by-user, period).
  ['the error modal, lower case and no period', ERROR({ message: 'login session has expired' }), 'signin_error_resets'],
  ['the error modal, popup closed by the user', ERROR({ message: 'Enterprise login popup closed by the user.' }), 'signin_error_resets'],
  ['the error modal, authentication request has been canceled', ERROR({ message: 'Authentication request has been canceled' }), 'signin_error_resets'],
  ['the error modal, sign in attempt was cancelled by user', ERROR({ message: 'Sign in attempt was cancelled by user.' }), 'signin_error_resets'],
  ['the error modal with a legacy Material OK button (span ripple)', ERROR({ actions: MAT_OK('span') }), 'signin_error_resets'],
  ['the error modal with a legacy Material OK button (div ripple)', ERROR({ actions: MAT_OK('div') }), 'signin_error_resets'],
  ['the error modal with an OK button holding a mat-icon and b/i/strong', ERROR({ actions: '<button><mat-icon role="img" aria-hidden="true"></mat-icon><b><i><strong>OK</strong></i></b></button>' }), 'signin_error_resets'],
  ['the error modal with input[type=button] OK', ERROR({ actions: '<input type="button" value="OK">' }), 'signin_error_resets'],
  ['the error modal with input[type=submit] OK', ERROR({ actions: '<input type="submit" value="OK">' }), 'signin_error_resets'],
]) test(`(iii) restartOwnSignIn reloads on ${label}; the next unattended sign-in passes the surface check and routes`, async t => {
  const f = await fixture(t, { main, after: mainPage() });
  f.r.signInPopups = [];
  assert.equal(await f.r.unattendedSurfaceClear(), false, 'stuck before the reset');
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['reloaded', true, 2]);
  assert.equal(f.r.authStats.signin_page_resets, 1);
  assert.equal(f.r.authStats.signin_error_resets, counter ? 1 : undefined);
  const status = await f.r.status();
  assert.equal(status.auth_session.last_restart.outcome, 'reloaded');
  assert.equal(await f.r.unattendedSurfaceClear(), true, 'nothing left to refuse the retry');
  await f.r.signIn({ interactive: false });
  assert.deepEqual(f.r.taskAuthDiagnostics.actions, ['Enterprise', 'Next']);
  assert.equal(await f.r.isAuthenticated(), true); assert.equal(f.g.failures, 0);
  assert.equal(await f.page.evaluate(() => document.querySelectorAll('button').length), 1, 'OK was never clicked: only Home is left');
});

for (const [label, message] of [
  ['an unknown message', 'Something went wrong.'],
  ['a locked account', 'Your account is locked.'],
  ['expired plus a person-only word', 'Login session has expired. Too many attempts.'],
  ['expired password', 'Your password has expired.'],
  ['a verification code', 'Verification code expired.'],
  ['an overlong message', 'Login session has expired. ' + 'x'.repeat(130)],
  // 0.18.49 review: everything outside the strict grammar, including the review's examples.
  ['an expired account', 'Your account has expired. Contact your administrator.'],
  ['an expired licence', 'Your license has expired.'],
  ['a closed session for a suspended account', 'Session closed: account suspended.'],
  ['a rejected MFA request', 'MFA request was rejected and the login cancelled.'],
  ['expired plus a help-desk sentence', 'Login session has expired. Please call the help desk.'],
  ['a leading article', 'The sign-in was cancelled.'],
  ['two periods', 'Login session has expired..'],
  ['an unknown subject', 'Password session has expired.'],
  ['an unknown noun', 'Login account was closed.'],
  ['a by-someone-else suffix', 'Login session was closed by the administrator.'],
]) test(`(iii) restartOwnSignIn does not reload for ${label} under the error title: signin_error_other`, async t => {
  const f = await fixture(t, { main: ERROR({ message }), after: mainPage() });
  f.r.signInPopups = [];
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['signin_error_other', false, 1]);
  assert.equal(f.r.authStats.signin_error_resets, undefined); assert.equal(f.r.authStats.signin_error_held, 1);
  assertValueFree(out.dialog, ['expired', 'locked', 'Something', 'Enterprise', 'Verification']);
  assert.equal(out.dialog.first[0].text, 'signin_error');
  assert.deepEqual((await f.r.status()).auth_session.last_restart.outcome, 'signin_error_other');
  assert.equal(await f.r.unattendedSurfaceClear(), false, 'the retry still refuses before routing');
  await assert.rejects(f.r.signIn({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(await winVal(f.page, 'enterprise'), 0, 'no routing attempted');
});

for (const [label, opts, outcome] of [
  ['a second control (close icon)', { actions: '<button aria-label="Close">x</button><button>OK</button>' }, 'signin_error_other'],
  ['a button not named OK', { actions: '<button>Retry</button>' }, 'signin_error_other'],
  ['an OK button with extra inner text', { actions: '<button><span class="mat-button-wrapper">OK</span><span>now</span></button>' }, 'signin_error_other'],
  ['an OK button with extra spaced inner text', { actions: '<button><span>OK</span> <div>Retry</div></button>' }, 'signin_error_other'],
  ['an OK button containing a nested link', { actions: '<button><span>OK</span><a href="#x"></a></button>' }, 'signin_error_other'],
  ['an OK button containing a non-focusable link', { actions: '<button><a>OK</a></button>' }, 'signin_error_other'],
  ['an OK button with a focusable span', { actions: '<button><span tabindex="0">OK</span></button>' }, 'signin_error_other'],
  ['an OK button with an img', { actions: '<button><img alt="">OK</button>' }, 'signin_error_other'],
  ['an OK button with a role=button span', { actions: '<button><span role="button">OK</span></button>' }, 'signin_error_other'],
  ['an input button not named OK', { actions: '<input type="button" value="OK now">' }, 'signin_error_other'],
  ['a text input with value OK', { actions: '<input type="text" value="OK">' }, 'signin_error_other'],
  ['an input in the modal', { message: 'Login session has expired.<input>' }, 'signin_error_other'],
  ['a two-token icon', { icon: '<span>big icon</span> ' }, 'dialog'],
  ['an icon token that is not a ligature word', { icon: '<span>Notice</span> ' }, 'signin_error_other'],
  ['a different title', { title: 'Session Warning' }, 'dialog'],
]) test(`(iii) restartOwnSignIn does not reload for an error modal with ${label}`, async t => {
  const f = await fixture(t, { main: ERROR(opts), after: mainPage() });
  f.r.signInPopups = [];
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads, f.r.authStats.signin_error_resets], [outcome, false, 1, undefined]);
});

test('(iii) restartOwnSignIn does not reload an unrelated dialog', async t => {
  const f = await fixture(t, { main: mainPage({ leftover: '<div role="dialog">Review required<button>Close</button></div>' }), after: mainPage() });
  f.r.signInPopups = [];
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['dialog', false, 1]);
});

test('(iii) restartOwnSignIn does not reload when authenticated (also when it turns authenticated during the checks)', async t => {
  for (const flip of [false, true]) {
    const f = await fixture(t, { main: ERROR(), after: mainPage() });
    f.r.signInPopups = [];
    let calls = 0; f.r.isAuthenticated = async () => flip ? ++calls > 1 : true;
    const out = await restartOwnSignIn(f.r);
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['signed_in_or_unknown', false, 1], `flip=${flip}`);
  }
});

test('(iii) restartOwnSignIn does not reload with a form, with Discard, off the Home route or with another page open', async t => {
  const cases = [
    ['form', mainPage({ leftover: errorModal(), extra: '<button id="nxSubmitButton_X">Process</button>' }), 'form'],
    ['discard', mainPage({ leftover: realOverlay(), extra: '<button>Discard</button>' }), 'form'],
  ];
  for (const [label, main, outcome] of cases) {
    const f = await fixture(t, { main, after: mainPage() }); f.r.signInPopups = [];
    const out = await restartOwnSignIn(f.r);
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], [outcome, false, 1], label);
  }
  {
    const f = await fixture(t, { main: ERROR(), after: mainPage() }); f.r.signInPopups = [];
    await f.page.evaluate(() => { history.replaceState(null, '', '/#/form/x'); });
    const out = await restartOwnSignIn(f.r);
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['not_home_route', false, 1]);
  }
  {
    const f = await fixture(t, { main: ERROR(), after: mainPage() }); f.r.signInPopups = [];
    const other = await f.ctx.newPage();
    const out = await restartOwnSignIn(f.r);
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads, other.isClosed()], ['other_page', false, 1, false]);
  }
});

// The Nov 13 sequence end to end: refused Next at the old fence is now sent; and the expiry modal left by an unanswered
// popup is reset by the retry restart (own pinned-ID popup closed, page reloaded) so the next unattended pass routes.
test('(iii) own pinned-ID popup left open behind the error modal: restart closes it, reloads, and the retry signs in', async t => {
  const f = await fixture(t, { main: mainPage({ overlay: errorModal() }), after: mainPage() });
  // Pass 1 as on Nov 13 once PCNX had replaced the overlay: Enterprise, popup opened, the main page shows the error modal.
  await f.r.signIn({ interactive: false });
  assert.equal(f.r.taskAuthDiagnostics.reason, 'surface_changed'); assert.equal(await winVal(f.page, 'nextReceived'), 0);
  assert.equal(f.r.signInPopups.length, 1); assert.ok(f.g.failures >= 1);
  assert.equal(await f.r.unattendedSurfaceClear(), false);
  const out = await restartOwnSignIn(f.r);
  assert.deepEqual([out.closed, out.outcome, out.reloaded], [1, 'reloaded', true]);
  assert.equal(f.r.authStats.signin_error_resets, 1); assert.equal(f.r.authStats.stale_signin_popups_closed, 1);
  assert.equal(await f.r.unattendedSurfaceClear(), true);
});

// 0.18.49 review fixes. An injected monotonic clock (ms) drives the reset gap and the transition timer.
const clockAt = () => { const c = { t: 1000 }; c.now = () => c.t; return c; };

test('(review 2) a reset is rate-limited: the modal comes back, one reload, then reset_wait until 5 minutes have passed', async t => {
  const f = await fixture(t, { main: ERROR(), after: ERROR() });
  f.r.signInPopups = [];
  const c = clockAt();
  let out = await restartOwnSignIn(f.r, { now: c.now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['reloaded', true, 2]);
  c.t += 60000;
  out = await restartOwnSignIn(f.r, { now: c.now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['reset_wait', false, 2], 'nothing changed inside the gap');
  assert.equal(f.r.lastSignInRestart.outcome, 'reset_wait');
  c.t += 5 * 60000 - 60000 - 1;
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'reset_wait', 'still 1 ms inside the gap');
  c.t += 1;
  out = await restartOwnSignIn(f.r, { now: c.now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['reloaded', true, 3], 'after the gap it may reload again');
  assert.deepEqual([f.r.authStats.signin_page_resets, f.r.authStats.signin_error_resets], [2, 2]);
  // reset_wait leaves the modal in place, so the retry is still refused before routing (no routing over a dialog).
  c.t += 1000;
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'reset_wait');
  await assert.rejects(f.r.signIn({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.equal(await winVal(f.page, 'enterprise'), 0);
});

test('(review 2) the default clock is the auto-reconnect guard\'s monotonic clock', async t => {
  const T = { now: Date.parse('2026-11-13T08:00:00.000Z'), up: 1000, mono: 1000 };
  const f = await fixture(t, { main: ERROR(), after: ERROR(), guardOpts: { clock: () => T.now, uptime: () => T.up, monotonic: () => T.mono } });
  f.r.signInPopups = [];
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'reloaded');
  assert.equal(f.r.lastSignInReloadAt, 1000);
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'reset_wait');
  T.mono += 5 * 60000;
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'reloaded');
});

for (const [label, overlay] of [
  ['the real Material overlay', realOverlay({ phrase: 'Logging you in...' })],
  ['a static waiting div', '<div role="dialog">Logging you in...</div>'],
]) test(`(review 5) "Logging you in..." (${label}) is not reloaded at first sight; only when still there 2 minutes later`, async t => {
  const main = mainPage({ leftover: overlay });
  const f = await fixture(t, { main, after: main });
  f.r.signInPopups = [];
  const c = clockAt();
  let out = await restartOwnSignIn(f.r, { now: c.now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['login_transition', false, 1]);
  c.t += 60000;
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'login_transition', 'one minute later: still waiting');
  c.t += 60000;
  out = await restartOwnSignIn(f.r, { now: c.now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['reloaded', true, 2], 'the same state 2 minutes after the first sighting');
  // After the reload the transition shows again: a new first sighting, then the reset gap still applies.
  c.t += 1000;
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'login_transition');
  c.t += 2 * 60000;
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'reset_wait', 'stuck again, but inside the 5-minute gap');
  c.t += 3 * 60000;
  assert.deepEqual([(await restartOwnSignIn(f.r, { now: c.now })).outcome, f.mainLoads], ['reloaded', 3]);
});

test('(review 5) a sighting is forgotten when the state goes away, and is per page', async t => {
  const f = await fixture(t, { main: mainPage({ leftover: realOverlay({ phrase: 'Logging you in...' }) }), after: mainPage() });
  f.r.signInPopups = [];
  const c = clockAt();
  assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'login_transition');
  // In between, the page showed something else (here: signed in): the earlier sighting no longer counts.
  const isAuth = f.r.isAuthenticated; f.r.isAuthenticated = async () => true;
  c.t += 60000; assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'signed_in_or_unknown');
  f.r.isAuthenticated = isAuth;
  c.t += 2 * 60000; assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'login_transition', 'a new first sighting');
  assert.equal(f.mainLoads, 1);
  // A sighting recorded for another page never counts for this one.
  f.r.loginTransitionSeen = { page: {}, at: 0 };
  c.t += 10 * 60000; assert.equal((await restartOwnSignIn(f.r, { now: c.now })).outcome, 'login_transition');
  assert.equal(f.mainLoads, 1);
});

test('(review 5) "Logging you in..." with the system chooser visible stays routable', async t => {
  const f = await fixture(t, { main: mainPage({ leftover: realOverlay({ phrase: 'Logging you in...' }) + '<div role="dialog"><h2 id="niam-system-code-header">Select system</h2></div>' }) });
  f.r.signInPopups = [];
  const out = await restartOwnSignIn(f.r, { now: clockAt().now });
  assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['routable', false, 1]);
});

test('(review 6) the last check before the reload: a changed dialog, ownership or auth state returns changed with no reload', async t => {
  const cases = [
    ['the error modal gains a second control', ERROR(), p => p.evaluate(() => document.querySelector('app-error-dialog').insertAdjacentHTML('beforeend', '<button>Retry</button>'))],
    ['the Enterprise overlay turns into Logging you in', LEFT_OVERLAY, p => p.evaluate(() => { document.getElementById('app-waiting-dialog-message').textContent = 'Logging you in...'; })],
    ['an unrelated dialog appears over a blank page', mainPage({ leftover: '' }).replace('<button id="app-login-niam-login-button" onclick="window.startSso()">Login with Enterprise Credentials</button>', ''), p => p.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Review required<button>Close</button></div>'))],
  ];
  for (const [label, main, mutate] of cases) {
    const f = await fixture(t, { main, after: mainPage() }); f.r.signInPopups = [];
    let calls = 0; f.r.isAuthenticated = async () => { if (++calls === 2) await mutate(f.page); return false; };
    const out = await restartOwnSignIn(f.r, { now: clockAt().now });
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads, calls], ['changed', false, 1, 2], label);
    assert.equal(f.r.lastSignInReloadAt, undefined, `${label}: no reload recorded`);
  }
  for (const [label, set] of [
    ['busy', r => { r.busy = true; }], ['authPending', r => { r.authPending = true; }], ['passwordSubmission', r => { r.passwordSubmission = {}; }],
    ['another runner page', r => { r.page = { isClosed: () => false, url: () => origin + '/#/home' }; }],
  ]) {
    const f = await fixture(t, { main: ERROR(), after: mainPage() }); f.r.signInPopups = [];
    let calls = 0; f.r.isAuthenticated = async () => { if (++calls === 2) set(f.r); return false; };
    const out = await restartOwnSignIn(f.r, { now: clockAt().now });
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads], ['changed', false, 1], label);
  }
  {
    const f = await fixture(t, { main: ERROR(), after: mainPage() }); f.r.signInPopups = [];
    let calls = 0, other = null; f.r.isAuthenticated = async () => { if (++calls === 2) other = await f.ctx.newPage(); return false; };
    const out = await restartOwnSignIn(f.r, { now: clockAt().now });
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads, other.isClosed()], ['changed', false, 1, false], 'another page opened');
  }
});

test('(review 6) a taskAuthInvalid-marked main page is never reloaded over the error modal or another dialog', async t => {
  for (const [label, main] of [['the error modal', ERROR()], ['an unrelated dialog', mainPage({ leftover: '<div role="dialog">Review required<button>Close</button></div>' })], ['a non-resettable error', ERROR({ message: 'Your account is locked.' })]]) {
    const f = await fixture(t, { main, after: mainPage() }); f.r.signInPopups = [];
    f.r.taskAuthInvalid = { context: f.ctx, anchor: f.page };
    assert.equal(await f.r.isAuthenticated(), false, 'deliberately false on the marked page');
    const out = await restartOwnSignIn(f.r, { now: clockAt().now });
    assert.deepEqual([out.outcome, out.reloaded, f.mainLoads, f.r.authStats.signin_error_resets], ['dialog', false, 1, undefined], label);
  }
  // The benign Enterprise overlay on the marked page is still reset (no dialog a person must answer).
  const f = await fixture(t, { main: LEFT_OVERLAY, after: mainPage() }); f.r.signInPopups = [];
  f.r.taskAuthInvalid = { context: f.ctx, anchor: f.page };
  assert.equal((await restartOwnSignIn(f.r, { now: clockAt().now })).outcome, 'reloaded');
});

test('(review 8) last_restart is recorded on the early returns too', async t => {
  const f = await fixture(t, { main: ERROR() }); f.r.signInPopups = [];
  f.r.busy = true;
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'auth_in_progress');
  assert.deepEqual(f.r.lastSignInRestart, { outcome: 'auth_in_progress', reloaded: false, closed: 0, left: 0 });
  f.r.busy = false;
  await f.page.close();
  assert.equal((await restartOwnSignIn(f.r)).outcome, 'no_page');
  assert.equal(f.r.lastSignInRestart.outcome, 'no_page');
  assert.equal((await f.r.status()).auth_session.last_restart.outcome, 'no_page');
  assert.equal((await restartOwnSignIn(null)).outcome, 'no_page', 'no runner at all is still an answer');
});

// Review fix 1: lock repair's connect never closes or launches a browser when the main page is gone.
test('(review 1) open/connect with noRelaunch: a closed main page closes and launches nothing; without it, unchanged', async t => {
  for (const noRelaunch of [true, false]) {
    const f = await fixture(t, { main: mainPage() });
    let closes = 0, launches = 0;
    f.r.browser = { isConnected: () => true, close: async () => { closes++; }, on() {} };
    f.r.pw = { chromium: { launch: async () => { launches++; throw new Error('synthetic launch'); } } };
    await f.page.close();
    if (noRelaunch) {
      const s = await f.r.connect({ interactive: false, noRelaunch: true });
      assert.equal(s.state, 'closed');
      assert.deepEqual([closes, launches, f.g.failures, f.g.snapshot().attempts_today], [0, 0, 0, 0], 'nothing closed, nothing launched, no routing failure');
      assert.equal(f.r.page, f.page, 'runner state kept');
      const s2 = await f.r.open({ interactive: false, noRelaunch: true });
      assert.equal(s2.state, 'closed'); assert.deepEqual([closes, launches], [0, 0]);
    } else {
      await assert.rejects(f.r.connect({ interactive: false }), /synthetic launch/);
      assert.deepEqual([closes, launches], [1, 1], 'today\'s path: the old browser is closed and a new one launched');
    }
  }
});

test('(review 1) lock repair passes noRelaunch: the main tab closed during the restart leaves the shared browser alone', async t => {
  const { startLockRepair } = await import('./lock-repair.mjs');
  const f = await fixture(t, { main: ERROR(), after: mainPage() });
  f.r.signInPopups = [];
  let closes = 0, launches = 0;
  f.r.browser = { isConnected: () => true, close: async () => { closes++; }, on() {} };
  f.r.pw = { chromium: { launch: async () => { launches++; throw new Error('synthetic launch'); } } };
  // The page looks locked to lock repair and a failure is behind it, so the restart runs; a person closes the tab then.
  const reconnect = { failures: 1, check: () => null, noteVerifiedHome: async () => true };
  const realReload = f.page.reload.bind(f.page);
  f.page.reload = async (...a) => { const r = await realReload(...a); await f.page.close(); return r; };
  const page = f.page;
  page.evaluate = (orig => async (fn, ...a) => (fn?.name === 'lockedHome' ? true : orig(fn, ...a)))(page.evaluate.bind(page));
  const queue = { closing: false, busy: false, active: new Map(), paused: false, store: { count: () => 0 }, exclusive: async fn => ({ value: await fn() }) };
  const repair = startLockRepair({ runner: f.r, queue, reconnect, workers: null, isConnecting: () => false, withConnectSlot: async fn => fn(), pollMs: 3600000 });
  t.after(() => repair.stop());
  assert.equal(await repair.tick(), 'closed');
  assert.equal(repair.state.last_restart, 'reloaded');
  assert.deepEqual([closes, launches], [0, 0], 'the main browser (and any retained window in it) survives');
  assert.deepEqual(repair.state.last_result.state, 'closed');
});

// Kept last: app.close() closes the runner's browser, which this file shares.
// Item 4, through the real server's recovery loop (tickRecover): the hold from pass 1 is retried at the backoff time,
// the restart resets the error modal, and the retry's connect passes unattendedSurfaceClear and routes to Home.
test('(iii) server recovery: after the expiry modal, the backoff retry resets the page and signs in; no unexpected_page wait', async t => {
  const T = { now: Date.parse('2026-11-13T08:00:00.000Z'), up: 1000, mono: 1000 };
  const f = await fixture(t, { main: mainPage({ overlay: errorModal() }), after: mainPage(), guardOpts: { clock: () => T.now, uptime: () => T.up, monotonic: () => T.mono } });
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-sio-srv-'));
  const downloads = path.join(stateDir, 'downloads'); await (await import('node:fs/promises')).mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner: f.r, autoReconnect: f.g, alertWebhook: '', browserWorkers: 1, autoRecoverDelays: [10, 10, 10], autoRecoverPollMs: 5 });
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
  const headers = { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' };
  const res = await fetch(app.base + '/api/session/open', { method: 'POST', headers, body: JSON.stringify({ interactive: false }) });
  const body = await res.json();
  assert.equal(body.state, 'sign_in_required'); assert.equal(body.auth_session.last_task.reason, 'surface_changed');
  assert.equal(body.auth_session.last_task.surface.dialog.first[0].text, 'signin_error');
  assert.ok(f.g.failures >= 1);
  const advance = ms => { T.now += ms; T.up += ms / 1000; T.mono += ms; };
  advance(5 * 60000);
  const end = Date.now() + 20000;
  while (Date.now() < end && app.queue.paused) await new Promise(r => setTimeout(r, 20));
  const s = await fetch(app.base + '/api/status', { headers }).then(r => r.json());
  assert.equal(app.queue.paused, false, JSON.stringify(s.hold));
  assert.equal(s.auth_session.signin_error_resets, 1); assert.equal(s.auth_session.stale_signin_popups_closed, 1);
  assert.equal(s.auth_session.last_restart.outcome, 'reloaded');
  assert.equal(await winVal(f.page, 'nextReceived'), 1); assert.equal(await f.r.isAuthenticated(), true);
});
