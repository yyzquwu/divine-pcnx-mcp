// 0.18.43 auto-reconnect, Sol round 2 browser probes adopted as regressions: real headless Chrome on route-fulfilled fixtures, with a guard installed. No request leaves the
// browser: every URL is fulfilled by a catch-all route, and the test guard makes all hostnames unresolvable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { freshContext } from './browser-fixture.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runner, origin } from './report.mjs';
import { bootstrapTaskSession } from './auth.mjs';
import { AutoReconnect } from './auto-reconnect.mjs';
// 0.18.45 (H): there is no stop. The old `stopped` expectation means: this routing recorded a failure (the retry streak).
const failed=g=>g.failures>0;

const home = '<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const locked = `<h1>Locked</h1><input id="homeviewSearchText" type="text" aria-label="What can I help you find?" placeholder="What can I help you find?">
<button id="app-login-niam-unlock-button" onmousedown="window.onDown&&window.onDown()" onclick="window.clicks=(window.clicks||0)+1;document.body.innerHTML=${JSON.stringify(home).replaceAll('"', '&quot;')}">Login with Enterprise Credentials</button>`;
const HASH = 'a'.repeat(64);
async function fixture(t, body = locked) {
  const ctx = await freshContext({ channel: 'chrome', headless: true, chromiumSandbox: true }), browser = ctx.browser();
  t.after(() => ctx.close());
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

const enterpriseWrap = (page, wrap) => { const role = page.getByRole.bind(page); page.getByRole = (r, o) => { const loc = role(r, o); if (o?.name === 'Login with Enterprise Credentials') wrap(loc); return loc; }; };
const clicks = p => p.evaluate(() => window.clicks ?? 0);
test('finding 3: a stop landing during the awaited DOM fence means Enterprise is never dispatched', async t => {
  const f = await fixture(t); let inject = true;
  enterpriseWrap(f.page, loc => { const evaluate = loc.evaluate.bind(loc); loc.evaluate = async (...a) => { const result = await evaluate(...a); if (inject) { inject = false; await f.g.latch('mfa_required'); } return result; }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000 }).catch(e => ({ refused: e.code }));
  assert.equal(failed(f.g), true); assert.equal(await clicks(f.page), 0);
  assert.equal(result.refused ?? result.reason, result.refused ? 'AUTO_RECONNECT_COOLDOWN' : 'latched'); // 0.18.45 (H): a revoked route is refused as a wait, not a stop
});
test('finding 3: a stop landing after dispatch but before delivery cancels the click in the page', async t => {
  const f = await fixture(t);
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await f.g.latch('mfa_required'); await new Promise(r => setTimeout(r, 200)); return click(...a); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000 });
  assert.equal(await clicks(f.page), 0, 'the application handler never ran'); assert.equal(result.ready, false); assert.equal(result.reason, 'surface_changed'); assert.equal(failed(f.g), true);
});
test('finding 3: flags left on a page by an earlier route do not block the next one', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => { globalThis.__pcnxRoutingRevoked = true; globalThis.__pcnxRoutingBlocked = true; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000 });
  assert.equal(result.ready, true); assert.equal(await clicks(f.page), 1); assert.equal(failed(f.g), false);
});
test('finding 5: an allowed anchor showing a form stops routing before any click', async t => {
  const f = await fixture(t), anchor = await f.ctx.newPage(); await anchor.goto(origin + '/#/form/foreign');
  await anchor.setContent('<button>Discard</button><button id="nxSubmitButton_OTHER">Process</button>');
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, allowedPages: [anchor], timeout: 2000 });
  assert.equal(result.ready, false); assert.equal(result.reason, 'surface_changed'); assert.equal(await clicks(f.page), 0);
  assert.equal(failed(f.g), false, 'no action, no attempt');
});
test('finding 5: an allowed anchor acquiring a form after the click fails the final proof', async t => {
  const f = await fixture(t), anchor = await f.ctx.newPage(); await anchor.goto(origin + '/#/home'); await anchor.setContent(home);
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await click(...a); await anchor.evaluate(() => { document.body.innerHTML = '<button>Discard</button>'; }); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, allowedPages: [anchor], timeout: 8000 });
  assert.equal(result.clean, false); assert.equal(failed(f.g), true);
});
test('finding 5: a clean allowed anchor does not stop a normal route', async t => {
  const f = await fixture(t), anchor = await f.ctx.newPage(); await anchor.goto(origin + '/#/home'); await anchor.setContent(home);
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, allowedPages: [anchor], timeout: 2000 });
  assert.equal(result.ready, true); assert.equal(result.clean, true); assert.equal(failed(f.g), false); assert.equal(f.g.state.last_outcome, 'ok');
});
const transportError = () => Object.assign(Error('synthetic response lost after delivered click'), { name: 'TimeoutError' });
test('finding 7: a delivered click with a transport error settles on fresh clean-Home proof', async t => {
  const f = await fixture(t);
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await click(...a); throw transportError(); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000 });
  assert.equal(await clicks(f.page), 1); assert.equal(result.ready, true); assert.equal(result.clean, true); assert.equal(result.reason, 'authenticated');
  assert.equal(result.diagnostics.delivery_error_recovered, true); assert.equal(failed(f.g), false); assert.equal(f.g.state.last_outcome, 'ok'); assert.equal(f.g.snapshot().in_flight, false);
});
test('finding 7: no proof within the bound still latches, and nothing is clicked again', async t => {
  const f = await fixture(t);
  enterpriseWrap(f.page, loc => { loc.click = async () => { throw transportError(); }; });
  const start = Date.now(), result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000, deliveryProofMs: 300 });
  assert.equal(result.ready, false); assert.equal(result.reason, 'bootstrap_unavailable'); assert.equal(failed(f.g), true); assert.equal(await clicks(f.page), 0);
  assert.ok(Date.now() - start < 1500, 'bounded');
});
test('finding 7: a challenge seen during the proof dominates and is the stop code', async t => {
  const f = await fixture(t);
  await f.ctx.route('https://login.microsoftonline.com/**', r => r.fulfill({ contentType: 'text/html', body: 'Approve sign in request' }));
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await click(...a); await f.page.evaluate(() => { window.open('https://login.microsoftonline.com/fixture'); }); await new Promise(r => setTimeout(r, 300)); throw transportError(); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000, deliveryProofMs: 800 });
  assert.equal(result.ready, false); assert.equal(result.reason, 'mfa_required'); assert.equal(failed(f.g), true); assert.equal(f.g.state.last_failure_code, 'mfa_required');
});
test('finding 7: an unresolved owned popup keeps Home from counting as proof', async t => {
  const f = await fixture(t);
  await f.ctx.route('https://auth.netsmartcloud.com/**', r => r.fulfill({ contentType: 'text/html', body: 'Working' }));
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await click(...a); await f.page.evaluate(() => { window.open('https://auth.netsmartcloud.com/fixture'); }); await new Promise(r => setTimeout(r, 300)); throw transportError(); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000, deliveryProofMs: 500 });
  assert.equal(result.ready, false); assert.equal(failed(f.g), true);
});
test('finding 7: a stop landing during the proof ends it, with no success recorded', async t => {
  const f = await fixture(t);
  enterpriseWrap(f.page, loc => { const click = loc.click.bind(loc); loc.click = async (...a) => { await click(...a); await f.g.latch('mfa_required'); throw transportError(); }; });
  const result = await f.r.bootstrapTaskSession(f.page, () => f.r.isAuthenticated(), { propagate: true, timeout: 2000 });
  assert.equal(result.ready, false); assert.equal(failed(f.g), true); assert.notEqual(f.g.state.last_outcome, 'ok');
});

// Sol's positive probes, unchanged.
test('identity-provider anchor cannot hide an unowned extra PCNX form',async t=>{
  const f=await fixture(t),other=await f.ctx.newPage();await other.goto(origin+'/#/form/foreign');await other.setContent('<button>Discard</button>');
  await f.ctx.route('https://auth.netsmartcloud.com/**',r=>r.fulfill({contentType:'text/html',body:'<label>Netsmart ID<input id="idp-discovery-username" value="synthetic"></label><button id="idp-discovery-submit" onclick="window.clicked=true">Next</button>'}));
  await f.page.goto('https://auth.netsmartcloud.com/fixture');
  const {createHash}=await import('node:crypto');
  const result=await bootstrapTaskSession(f.page,async()=>false,{runner:f.r,propagate:true,identifierHash:createHash('sha256').update('synthetic').digest('hex'),timeout:2000});
  assert.equal(result.reason,'surface_changed');assert.equal(await f.page.evaluate(()=>window.clicked??false),false);assert.equal(failed(f.g),false);
});
test('normal four-way propagation: Enterprise then clean Home, no stale marker or budget use',async t=>{
  const f=await fixture(t);let clicks=0;const start=performance.now();
  await Promise.all(Array.from({length:4},async()=>{
    const c=await f.r.browser.newContext();await c.route('**/*',r=>r.fulfill({contentType:'text/html',body:locked}));
    try{for(let i=0;i<5;i++){
      const p=await c.newPage();await p.goto(origin+'/#/home');
      const result=await bootstrapTaskSession(p,()=>f.r.isAuthenticated(p),{runner:f.r,propagate:true,timeout:10000});
      assert.equal(result.ready,true);assert.equal(result.clean,true);clicks+=await p.evaluate(()=>window.clicks??0);await p.close();
    }}finally{await c.close();}
  }));
  console.log(JSON.stringify({probe:'normal_parallel_browser',routes:20,clicks,elapsed_ms:Math.round(performance.now()-start)}));
  assert.ok(clicks>0&&clicks<=20);assert.equal(failed(f.g),false);assert.equal(f.g.snapshot().in_flight,false);assert.equal(f.g.snapshot().attempts_today,0);
});

// r7: supported open-shadow routing boundaries and clean controls.
const surfaces={form:'<button id="nxSubmitButton_OTHER">Process</button>',dialog:'<dialog open>Review required</dialog>',discard:'<button aria-label="Discard">X</button>',waiting:'<div role="dialog">Waiting Logging you in...</div>',chooser:'<div role="dialog"><div id="niam-system-code-header">System</div><button>dropdown trigger</button></div>'};
const nested=(page,html)=>page.evaluate(html=>{const host=document.body.appendChild(document.createElement('div')),root=host.attachShadow({mode:'open'});root.innerHTML='<div id="nested"></div>';root.querySelector('#nested').attachShadow({mode:'open'}).innerHTML=html;},html);
const route=f=>f.r.bootstrapTaskSession(f.page,()=>f.r.isAuthenticated(),{propagate:true,allowedPages:f.allowed||[],timeout:2000,deliveryProofMs:300});
async function settled(f,stopped){assert.equal(failed(f.g),stopped);assert.equal(failed(await AutoReconnect.open({dir:f.g.dir})),stopped);assert.equal(f.g.snapshot().attempts_today,0);assert.equal(f.g.snapshot().in_flight,false);}
for(const kind of ['form','dialog'])test(`r7 allowed anchor nested ${kind} during durable preparation has no action or latch`,async t=>{
 const f=await fixture(t),anchor=await f.ctx.newPage();await anchor.goto(origin+'/#/home');await anchor.setContent(home);f.allowed=[anchor];
 const prepare=f.g.prepareRoute.bind(f.g);f.g.prepareRoute=async(...args)=>{const result=await prepare(...args);await nested(anchor,surfaces[kind]);return result;};
 const result=await route(f);assert.equal(result.ready,false);assert.equal(result.reason,'surface_changed');assert.equal(await clicks(f.page),0);await settled(f,false);
});

for(const where of ['owned','allowed'])for(const kind of ['form','dialog','discard'])test(`r7 nested ${where} ${kind} before action has zero clicks and no stop`,async t=>{
 const f=await fixture(t);let target=f.page;
 if(where==='allowed'){target=await f.ctx.newPage();await target.goto(origin+'/#/home');await target.setContent(home);f.allowed=[target];}
 await nested(target,surfaces[kind]);const result=await route(f);
 assert.equal(result.ready,false);assert.equal(result.reason,'surface_changed');assert.equal(await clicks(f.page),0);await settled(f,false);assert.equal(f.g.state.last_outcome,null);
});
for(const kind of ['form','dialog'])test(`r7 nested ${kind} after preparation blocks composed shadow Enterprise event`,async t=>{
 const f=await fixture(t);await f.page.setContent('');await nested(f.page,locked);
 await f.page.evaluate(html=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML='<div id="inner"></div>';h.shadowRoot.querySelector('#inner').attachShadow({mode:'open'}).innerHTML=html;};},surfaces[kind]);
 const result=await route(f);assert.equal(await clicks(f.page),0);assert.equal(result.reason,'surface_changed');assert.equal(result.ready,false);await settled(f,true);
});
for(const where of ['owned','allowed'])for(const kind of ['form','dialog','waiting','chooser'])test(`r7 final clean refuses ${where} nested ${kind} introduced after delivered action`,async t=>{
 const f=await fixture(t);let target=f.page;
 if(where==='allowed'){target=await f.ctx.newPage();await target.goto(origin+'/#/home');await target.setContent(home);f.allowed=[target];}
 enterpriseWrap(f.page,loc=>{const click=loc.click.bind(loc);loc.click=async(...args)=>{await click(...args);await nested(target,surfaces[kind]);};});
 const result=await route(f);assert.equal(await clicks(f.page),1);assert.equal(result.clean,false);await settled(f,true);assert.notEqual(f.g.state.last_outcome,'ok');
});
for(const kind of ['form','dialog'])test(`r7 delivered click error cannot waive nested shadow ${kind}`,async t=>{
 const f=await fixture(t),anchor=await f.ctx.newPage();await anchor.goto(origin+'/#/home');await anchor.setContent(home);f.allowed=[anchor];
 enterpriseWrap(f.page,loc=>{const click=loc.click.bind(loc);loc.click=async(...args)=>{await click(...args);await nested(anchor,surfaces[kind]);throw Object.assign(Error('synthetic delivered response loss'),{name:'TimeoutError'});};});
 const result=await route(f);assert.equal(await clicks(f.page),1);assert.equal(result.ready,false);assert.equal(result.reason,'surface_changed');assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
for(const kind of ['clean','waiting','chooser'])test(`r7 nested-root ${kind} sign-in remains permitted`,async t=>{
 const f=await fixture(t);await f.page.setContent('');await nested(f.page,locked+(surfaces[kind]||'<div></div>'));
 const result=await route(f);assert.equal(await clicks(f.page),1);assert.equal(result.ready,true);assert.equal(result.clean,true);await settled(f,false);
});
test('r7 waiting dialog with nested shadow interactive control is not benign',async t=>{
 const f=await fixture(t);await f.page.evaluate(()=>{const d=document.body.appendChild(document.createElement('div'));d.setAttribute('role','dialog');d.innerHTML='Waiting Logging you in...<div></div>';d.querySelector('div').attachShadow({mode:'open'}).innerHTML='<input>';});
 const result=await route(f);assert.equal(result.ready,false);assert.equal(await clicks(f.page),0);await settled(f,false);
});
for(const unsafe of [false,true])test(`r7 nested DIVI composed capture unsafe=${unsafe}`,async t=>{
 const f=await fixture(t);await f.page.setContent('');await nested(f.page,`<div role="dialog"><div id="niam-system-code-header">System</div><button onmousedown="window.onDown&&window.onDown()" onclick="window.clicks=(window.clicks||0)+1;document.body.innerHTML=${JSON.stringify(home).replaceAll('"','&quot;')}">DIVINE HEALTHCARE SERVICES, INC. (DIVI) :</button></div>`);
 if(unsafe)await f.page.evaluate(()=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML='<dialog open>Review</dialog>';};});
 const result=await route(f);assert.equal(await clicks(f.page),unsafe?0:1);assert.equal(result.ready,!unsafe);await settled(f,unsafe);
});
for(const unsafe of [false,true])test(`r7 nested Next composed capture unsafe=${unsafe}`,async t=>{
 const f=await fixture(t);await f.page.goto('https://auth.netsmartcloud.com/fixture');await f.page.setContent('');
 await nested(f.page,'<label>Netsmart ID<input id="idp-discovery-username" value="synthetic"></label><button id="idp-discovery-submit" onclick="location.href=\''+origin+'/#/home\'">Next</button>');
 await f.ctx.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:home}));
 let nextClicks=0;await f.page.exposeFunction('observedNext',()=>nextClicks++);await f.page.locator('#idp-discovery-submit').evaluate(el=>el.addEventListener('click',()=>window.observedNext()));
 if(unsafe){const locator=f.page.locator.bind(f.page);f.page.locator=(s,...args)=>{const loc=locator(s,...args);if(s==='#idp-discovery-submit'){const evaluate=loc.evaluate.bind(loc);loc.evaluate=async(fn,...a)=>{if(fn.name!=='surfaceFence')await nested(f.page,surfaces.dialog);return evaluate(fn,...a);};}return loc;};}
 const {createHash}=await import('node:crypto');const result=await f.r.bootstrapTaskSession(f.page,()=>f.r.isAuthenticated(),{propagate:true,timeout:2000,identifierHash:createHash('sha256').update('synthetic').digest('hex')});
 assert.equal(nextClicks,unsafe?0:1);assert.equal(result.ready,!unsafe);await settled(f,unsafe);
});

// r8: prove names with the unchanged production Home selector before exercising the real capture event.
const r8names={
 input:['<input type="button" value="Discard">',true],
 submit:['<input type="submit" value="Discard">',true],
 reset:['<input type="reset" value="Discard">',true],
 labelled:['<span id="label">Discard</span><button aria-labelledby="label">Keep</button>',true],
 precedence:['<span id="label">Discard</span><button aria-labelledby="label" aria-label="Keep">Keep</button>',true],
 reverseConflict:['<span id="label">Keep</span><button aria-labelledby="label" aria-label="Discard">Discard</button>',false],
 multiple:['<span id="a"> </span><span id="b"> Discard </span><button aria-labelledby="a b">Keep</button>',true],
 repeated:['<span id="a">Discard</span><button aria-labelledby="a a">Keep</button>',true],
 order:['<span id="a">Keep</span><span id="b">Discard</span><button aria-labelledby="b a">Keep</button>',false],
 whitespace:['<button aria-label=" \t Discard \n ">Keep</button>',true],
 normalized:['<button aria-label="Dis&#x200b;card">Keep</button>',true],
 referenceLabel:['<span id="a" aria-label="Discard">Keep</span><button aria-labelledby="a">Keep</button>',true],
 hiddenReference:['<span id="a" hidden>Discard</span><button aria-labelledby="a">Keep</button>',true],
 hiddenDescendant:['<span id="a">Discard<span hidden>Keep</span></span><button aria-labelledby="a">Keep</button>',true],
 title:['<button title="Discard"></button>',true],
 emptyReference:['<span id="a"></span><button aria-labelledby="a" aria-label="Discard">Keep</button>',true],
 titleWhitespace:['<button title="Discard">   </button>',true],
 nestedText:['<button><span>Dis</span><span>card</span></button>',true],
 inputOverride:['<input type="button" value="Discard" aria-label="Keep">',false],
 nativeDefaults:['<input type="submit"><input type="reset"><input type="button" value="Keep">',false],
 image:['<input type="image" alt="Discard">',true],
 unsupportedDescendant:['<button><span aria-label="Discard">Keep</span></button>',true],
 ambiguous:['<span id="a">Keep</span><span id="a">Discard</span><button aria-labelledby="a">Keep</button>',false,true],
 missing:['<button aria-labelledby="missing">Keep</button>',false,true],
 chained:['<span id="a" aria-labelledby="b">Keep</span><span id="b">Keep</span><button aria-labelledby="a">Keep</button>',false,true],
};
for(const [kind,[html,discard,conservative=false]]of Object.entries(r8names))test('r8 accessible name capture '+kind,async t=>{
 const f=await fixture(t);await f.page.setContent(home);await nested(f.page,html);
 assert.equal(await f.page.getByRole('button',{name:'Discard',exact:true}).count(),discard?1:0,'actual Home role/name semantics');
 assert.equal(await f.r.reportReviewResolved(),!discard,'actual Home proof');
 await f.page.setContent(locked);
 await f.page.evaluate(html=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML='<div id="inner"></div>';h.shadowRoot.querySelector('#inner').attachShadow({mode:'open'}).innerHTML=html;};},html);
 const result=await route(f),unsafe=discard||conservative;
 assert.equal(await clicks(f.page),unsafe?0:1);assert.equal(result.ready,!unsafe);await settled(f,unsafe);
});
test('r8 IDREF resolution stays in the supported shadow scope',async t=>{
 const f=await fixture(t);await f.page.evaluate(()=>{document.body.insertAdjacentHTML('beforeend','<span id="label">Keep</span>');window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML='<span id="label">Discard</span><button aria-labelledby="label">Keep</button>';};});
 const result=await route(f);assert.equal(result.ready,false);assert.equal(await clicks(f.page),0);assert.equal(await f.page.getByRole('button',{name:'Discard',exact:true}).count(),1);await settled(f,true);
});
for(const type of ['button','submit','reset'])test('r8 intended native Enterprise '+type,async t=>{
 const f=await fixture(t);await f.page.setContent(`<input type="${type}" value="Login with Enterprise Credentials" onclick="window.clicks=(window.clicks||0)+1;document.body.innerHTML=${JSON.stringify(home).replaceAll('"','&quot;')}">`);
 const result=await route(f);assert.equal(result.ready,true);assert.equal(await clicks(f.page),1);await settled(f,false);
});
for(const control of ['Enterprise','dropdown','DIVI','Next'])for(const mode of ['return','false','throw','unreadable'])test(`r8 shared blocked result ${control} ${mode}`,async t=>{
 const f=await fixture(t);let observed=false,armed=0;
 const insert=()=>nested(f.page,surfaces.dialog);
 if(control!=='Enterprise'){
  await f.page.setContent('');
  if(control==='Next'){
   await f.page.goto('https://auth.netsmartcloud.com/fixture');await f.page.setContent('');
   await nested(f.page,'<label>Netsmart ID<input id="idp-discovery-username" value="synthetic"></label><button id="idp-discovery-submit" onclick="window.clicks=(window.clicks||0)+1">Next</button>');
  }else await nested(f.page,`<div role="dialog"><div id="niam-system-code-header">System</div>${control==='dropdown'?'<button aria-label="dropdown trigger" onmousedown="window.onDown()" onclick="window.clicks=(window.clicks||0)+1">Open</button>':''}<button id="choice" style="display:${control==='dropdown'?'none':'block'}" onmousedown="window.onDown()" onclick="window.clicks=(window.clicks||0)+1;document.body.innerHTML=${JSON.stringify(home).replaceAll('"','&quot;')}">DIVINE HEALTHCARE SERVICES, INC. (DIVI) :</button></div>`);
 }
 if(control!=='Next')await f.page.evaluate(()=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.id='unsafe';h.attachShadow({mode:'open'}).innerHTML='<dialog open>Review</dialog>';};});
 const after=async value=>{
  observed=await f.page.evaluate(()=>globalThis.__pcnxRoutingBlocked===true);assert.equal(observed,true);
  // Observation-only wrapper removes the transient fixture after the real application click was canceled.
  await f.page.evaluate(()=>{document.body.innerHTML='<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';});
  if(mode==='unreadable'){const evaluate=f.page.evaluate.bind(f.page);f.page.evaluate=async(fn,...args)=>{if(String(fn).includes('__pcnxRoutingBlocked'))throw Error('synthetic lost postdispatch observation');return evaluate(fn,...args);};}
  if(mode==='throw'||mode==='unreadable')throw transportError();return mode==='false'?false:value;
 };
 const wrap=loc=>{
  const evaluate=loc.evaluate.bind(loc);loc.evaluate=async(fn,...args)=>{if(fn.name==='surfaceFence'){armed++;return evaluate(fn,...args);}if(control==='Next'){await insert();return after(await evaluate(fn,...args));}return evaluate(fn,...args);};
  if(control!=='Next'){const click=loc.click.bind(loc);loc.click=async(...args)=>after(await click(...args));}return loc;
 };
 if(control==='Enterprise')enterpriseWrap(f.page,wrap);
 if(control==='dropdown'){const get=f.page.getByRole.bind(f.page);f.page.getByRole=(r,o)=>{const loc=get(r,o);return o?.name==='dropdown trigger'?wrap(loc):loc;};}
 if(control==='DIVI'){const get=f.page.getByText.bind(f.page);f.page.getByText=(...args)=>{const loc=get(...args),last=loc.last.bind(loc);loc.last=()=>wrap(last());return loc;};}
 if(control==='Next'){const get=f.page.locator.bind(f.page);f.page.locator=(s,...args)=>s==='#idp-discovery-submit'?wrap(get(s,...args)):get(s,...args);}
 const {createHash}=await import('node:crypto');
 const result=await f.r.bootstrapTaskSession(f.page,()=>f.r.isAuthenticated(),{propagate:true,timeout:3000,identifierHash:createHash('sha256').update('synthetic').digest('hex')});
 assert.equal(observed,true);assert.equal(armed,1,'no subsequent action may re-arm/reset the negative');assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.equal(result.reason,mode==='unreadable'?'bootstrap_unavailable':'surface_changed');assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
 await f.page.goto(origin+'/#/home');await f.page.setContent(locked);
 await assert.rejects(route(f),e=>e.code==='AUTO_RECONNECT_COOLDOWN'&&!!e.next_allowed_at);assert.equal(armed,1); // 0.18.45 (H): waits for the retry, no stop
});

// r9: bounded referenced-root semantics and document/action acknowledgement regressions. All routes remain synthetic.
const r9roots={
 select:'<select id="l"><option>Keep</option><option selected>Discard</option></select>',
 textarea:'<textarea id="l">Keep</textarea>',
 inputRange:'<input id="l" type="range" aria-valuetext="Discard">',
 inputNumber:'<input id="l" type="number" value="7">',
 meter:'<meter id="l" value="0.5">Keep</meter>',
 progress:'<progress id="l" value="0.5">Keep</progress>',
 output:'<output id="l">Keep</output>',
 option:'<select><option id="l" selected>Keep</option></select>',
 editable:'<div contenteditable><span id="l">Keep</span></div>',
 valueWithoutRole:'<span id="l" aria-valuetext="Discard">Keep</span>',
 ...Object.fromEntries(['slider','spinbutton','scrollbar','progressbar','meter','textbox','searchbox','combobox','listbox','tree','grid','switch','unknown slider','presentation slider'].map(role=>['role-'+role,`<div id="l" role="${role}" aria-valuetext="Discard">Keep</div>`]))
};
for(const [kind,root]of Object.entries(r9roots))test('r9 referenced root refuses unsupported '+kind,async t=>{
 const f=await fixture(t),html=root+'<button aria-labelledby="l">Keep</button>';
 await f.page.setContent(home);await nested(f.page,html);
 if(kind==='textarea')await f.page.locator('textarea').evaluate(el=>el.value='Discard');
 const actual=await f.page.getByRole('button',{name:'Discard',exact:true}).count(),proof=await f.r.reportReviewResolved();
 console.log(JSON.stringify({root:kind,actualHomeDiscard:actual,homeProof:proof,policy:'unsupported-root-refusal'}));
 if(['select','textarea','role-slider'].includes(kind)){assert.equal(actual,1);assert.equal(proof,false);}
 await f.page.setContent(locked);
 await f.page.evaluate(({html,kind})=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div')),a=h.attachShadow({mode:'open'});a.innerHTML='<div></div>';const b=a.querySelector('div').attachShadow({mode:'open'});b.innerHTML=html;if(kind==='textarea')b.querySelector('textarea').value='Discard';};},{html,kind});
 const result=await route(f);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,true);
});

async function r9control(t,control){
 const f=await fixture(t);f.control=control;
 if(control==='Next'){
  await f.page.goto('https://auth.netsmartcloud.com/fixture');
  await f.page.setContent('<label>Netsmart ID<input id="idp-discovery-username" value="synthetic"></label><button id="idp-discovery-submit" onclick="window.clicks=(window.clicks||0)+1">Next</button>');
 }else if(control!=='Enterprise')await f.page.setContent(`<div role="dialog"><div id="niam-system-code-header">System</div>${control==='dropdown'?'<button aria-label="dropdown trigger" onmousedown="window.onDown&&window.onDown()" onclick="window.clicks=(window.clicks||0)+1">Open</button>':''}<button id="choice" style="display:${control==='dropdown'?'none':'block'}" onmousedown="window.onDown&&window.onDown()" onclick="window.clicks=(window.clicks||0)+1">DIVINE HEALTHCARE SERVICES, INC. (DIVI) :</button></div>`);
 f.wrap=wrap=>{
  if(control==='Enterprise')enterpriseWrap(f.page,wrap);
  if(control==='dropdown'){const get=f.page.getByRole.bind(f.page);f.page.getByRole=(r,o)=>{const loc=get(r,o);return o?.name==='dropdown trigger'?wrap(loc):loc;};}
  if(control==='DIVI'){const get=f.page.getByText.bind(f.page);f.page.getByText=(...args)=>{const loc=get(...args),last=loc.last.bind(loc);loc.last=()=>wrap(last());return loc;};}
  if(control==='Next'){const get=f.page.locator.bind(f.page);f.page.locator=(s,...args)=>s==='#idp-discovery-submit'?wrap(get(s,...args)):get(s,...args);}
 };
 f.run=async()=>{const {createHash}=await import('node:crypto');return f.r.bootstrapTaskSession(f.page,()=>f.r.isAuthenticated(),{propagate:true,timeout:4000,deliveryProofMs:300,identifierHash:createHash('sha256').update('synthetic').digest('hex')});};
 return f;
}
for(const control of ['Enterprise','dropdown','DIVI','Next'])for(const mode of ['missing','replaced','wrong-action','wrong-document','wrong-control','stale'])test(`r9 ${control} refuses ${mode} marker before delivery`,async t=>{
 const f=await r9control(t,control);let arms=0;
 f.wrap(loc=>{const evaluate=loc.evaluate.bind(loc);loc.evaluate=async(fn,...args)=>{
  const out=await evaluate(fn,...args);
  if(fn.name==='surfaceFence'){
   arms++;
   await f.page.evaluate(mode=>{const r=globalThis.__pcnxRoutingAction.read();
    if(mode==='missing')delete globalThis.__pcnxRoutingAction;
    else{if(mode==='wrong-action')r.id='other';if(mode==='wrong-document')r.documentId='other';if(mode==='wrong-control')r.control='other';r.state=mode==='stale'?'delivered':'armed';globalThis.__pcnxRoutingAction={read:()=>r};}
   },mode);
  }return out;
 };return loc;});
 const result=await f.run();assert.equal(arms,1);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
for(const control of ['Enterprise','dropdown','DIVI','Next'])for(const mode of ['missing','stale','replaced'])test(`r9 ${control} refuses ${mode} same-document acknowledgement after delivery`,async t=>{
 const f=await r9control(t,control);let actual=0;
 await f.page.exposeFunction('r9Observed',()=>actual++);
 await f.page.evaluate(()=>{addEventListener('click',()=>window.r9Observed());});
 const after=async()=>f.page.evaluate(mode=>{const r=globalThis.__pcnxRoutingAction?.read();if(mode==='missing')delete globalThis.__pcnxRoutingAction;else globalThis.__pcnxRoutingAction={read:()=>({...r,id:mode==='stale'?'earlier-action':r.id,state:'delivered'})};document.body.innerHTML='<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';},mode);
 f.wrap(loc=>{if(control==='Next'){const evaluate=loc.evaluate.bind(loc);loc.evaluate=async(fn,...a)=>{const value=await evaluate(fn,...a);if(fn.name==='surfaceFence')return value;await after();throw transportError();};}else{const click=loc.click.bind(loc);loc.click=async(...a)=>{await click(...a);await after();throw transportError();};}return loc;});
 const result=await f.run();assert.equal(actual,1);assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
for(const control of ['Enterprise','dropdown','DIVI','Next'])test(`r9 ${control} acknowledged clean full navigation retains native delivery`,async t=>{
 const f=await r9control(t,control);let observed=[];
 await f.ctx.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:home}));
 await f.page.exposeFunction('r9Observed',value=>observed.push(value));
 await f.page.evaluate(()=>{for(const b of document.querySelectorAll('button'))b.onclick=e=>{window.r9Observed({trusted:e.isTrusted});location.href='https://lasapcpcnx.netsmartcloud.com/?r9=clean#/home';};});
 // Keep exact Home URL required by production proof while forcing a complete document navigation.
 await f.ctx.route(origin+'/?r9=clean**',r=>r.fulfill({contentType:'text/html',body:home+'<script>history.replaceState(null,"","/#/home")</script>'}));
 f.wrap(loc=>{if(control!=='Next'){const click=loc.click.bind(loc);loc.click=async(...a)=>{const nav=f.page.waitForNavigation({waitUntil:'domcontentloaded',timeout:3000});await click(...a);await nav;};}return loc;});
 const result=await f.run();assert.equal(observed.length,1);assert.equal(observed[0].trusted,control!=='Next');assert.equal(result.ready,true);assert.equal(result.clean,true);await settled(f,false);
});
for(const control of ['Enterprise','dropdown','DIVI','Next'])test(`r9 ${control} old capture block then clean full reload stays failed`,async t=>{
 const f=await r9control(t,control);let observed=null;
 await f.ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:home+'<script>history.replaceState(null,"","/#/home")</script>'}));
 await f.page.exposeFunction('r9Observed',value=>{observed=value;});
 await f.page.evaluate(()=>{addEventListener('click',()=>setTimeout(()=>{const x={blocked:globalThis.__pcnxRoutingBlocked===true,clicks:window.clicks||0};window.r9Observed(x);if(x.blocked)location.href='https://lasapcpcnx.netsmartcloud.com/#/home';},0),true);});
 const insert=()=>nested(f.page,'<dialog open>Review</dialog>');
 f.wrap(loc=>{
  if(control==='Next'){const evaluate=loc.evaluate.bind(loc);loc.evaluate=async(fn,...a)=>{if(fn.name==='surfaceFence')return evaluate(fn,...a);await insert();const nav=f.page.waitForNavigation({waitUntil:'domcontentloaded',timeout:3000});const value=await evaluate(fn,...a);await nav;return value;};}
  else{const click=loc.click.bind(loc);loc.click=async(...a)=>{await f.page.evaluate(()=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML='<dialog open>Review</dialog>';};});const nav=f.page.waitForNavigation({waitUntil:'domcontentloaded',timeout:3000});await click(...a);await nav;};}
  return loc;
 });
 const result=await f.run();assert.deepEqual(observed,{blocked:true,clicks:0});assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
for(const kind of ['reload-without-delivery','closed-page','closed-context','lost-bridge'])test('r9 unresolved '+kind+' cannot borrow later Home',async t=>{
 const f=await fixture(t);await f.ctx.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:home}));
 enterpriseWrap(f.page,loc=>{const click=loc.click.bind(loc);loc.click=async(...a)=>{
  if(kind==='closed-page')await f.page.close();
  else if(kind==='closed-context')await f.ctx.close();
  else if(kind==='lost-bridge'){
   await f.page.evaluate(()=>{for(const k of Object.getOwnPropertyNames(globalThis))if(k.startsWith('__pcnxCapture_'))globalThis[k]=()=>Promise.reject(Error('lost acknowledgement'));});
   await click(...a);await f.page.reload();
  }else await f.page.reload();
  throw transportError();
 };});
 const result=await route(f);assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
for(const field of ['id','control','documentId'])test('r9 bridge ignores wrong '+field+' receipt with no delivery',async t=>{
 const f=await fixture(t);let sent=false;
 enterpriseWrap(f.page,loc=>{loc.click=async()=>{
  sent=await f.page.evaluate(async field=>{const receipt={...globalThis.__pcnxRoutingAction.read(),state:'delivered',[field]:'other'};const channel=Object.getOwnPropertyNames(globalThis).find(k=>k.startsWith('__pcnxCapture_'));await globalThis[channel](receipt);globalThis.__pcnxRoutingBlocked=false;document.body.innerHTML='<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';return true;},field);
  return false;
 };});
 const result=await route(f);assert.equal(sent,true);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
});
test('r9 same-page concurrent route cannot re-arm before acknowledgement',async t=>{
 const f=await fixture(t);let entered,release,arms=0;
 const atDispatch=new Promise(r=>entered=r),hold=new Promise(r=>release=r);
 t.after(()=>release());
 enterpriseWrap(f.page,loc=>{const evaluate=loc.evaluate.bind(loc),click=loc.click.bind(loc);loc.evaluate=async(fn,...a)=>{if(fn.name==='surfaceFence')arms++;return evaluate(fn,...a);};loc.click=async(...a)=>{entered();await hold;return click(...a);};});
 const first=route(f);await atDispatch;
 const second=await route(f).catch(e=>({ready:false,reason:e.code}));
 assert.equal(second.ready,false);assert.equal(arms,1);assert.equal(await clicks(f.page),0);
 release();const result=await first;assert.equal(result.ready,true);assert.equal(await clicks(f.page),1);await settled(f,false);
});

// r10: narrow static waiting exception, shared action retirement, and observation of the retained r7 prerequisite.
const r10widgets={
 slider:'<div role="slider" tabindex="0" aria-valuenow="1"></div>',radio:'<div role="radio" aria-checked="false"></div>',
 fallback:'<div role="unsupported searchbox"></div>',spinbutton:'<div role="spinbutton"></div>',
 treeitem:'<div role="treeitem"></div>',columnheader:'<div role="columnheader"></div>',gridcell:'<div role="gridcell"></div>',
 focusable:'<span tabindex="0"></span>',negativeTabindex:'<span tabindex="-1"></span>',accesskey:'<span accesskey="x"></span>',
 editable:'<span contenteditable="true"></span>',explicitNoneditable:'<span contenteditable="false"></span>',
 nativeSelect:'<select><option></option></select>',nativeRange:'<input type="range">',nativeMedia:'<audio controls></audio>',
 nativeSummary:'<details><summary></summary></details>',state:'<span aria-expanded="false"></span>',slot:'<slot></slot>',svg:'<svg></svg>'
};
for(const [kind,widget]of Object.entries(r10widgets))for(const phase of ['before','capture'])test(`r10 waiting ${kind} ${phase} refuses without application action`,async t=>{
 const f=await fixture(t),html='<div role="dialog">Waiting Logging you in...<div id="content"></div></div>';
 const insert=({html,widget})=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML=html;h.shadowRoot.querySelector('#content').attachShadow({mode:'open'}).innerHTML=widget;};
 if(phase==='before')await f.page.evaluate(insert,{html,widget});
 else await f.page.evaluate(({html,widget})=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML=html;h.shadowRoot.querySelector('#content').attachShadow({mode:'open'}).innerHTML=widget;};},{html,widget});
 const result=await route(f);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.equal(result.reason,'surface_changed');
 await settled(f,phase==='capture');assert.equal(f.g.state.last_outcome,phase==='capture'?'failed':null);
});
for(const phase of ['before','capture'])test(`r10 waiting inherited editability ${phase} refuses`,async t=>{
 const f=await fixture(t),html='<div contenteditable="true"><div role="dialog">Waiting Logging you in...</div></div>';
 if(phase==='before')await nested(f.page,html);
 else await f.page.evaluate(html=>{window.onDown=()=>{const h=document.body.appendChild(document.createElement('div'));h.attachShadow({mode:'open'}).innerHTML=html;};},html);
 const result=await route(f);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,phase==='capture');
});
for(const html of ['<div role="dialog"><span>Waiting </span><p>Logging you in...</p></div>','<dialog open>Waiting Logging you in...</dialog>'])test('r10 static waiting markup remains permitted '+html,async t=>{
 const f=await fixture(t);await nested(f.page,html);const result=await route(f);assert.equal(await clicks(f.page),1);assert.equal(result.ready,true);assert.equal(result.clean,true);await settled(f,false);
});
async function r10audit(page){
 await page.evaluate(()=>{const add=window.addEventListener,remove=window.removeEventListener,active=new Set();
  window.addEventListener=function(type,fn,opts){if(type==='click'&&opts===true)active.add(fn);return add.call(this,type,fn,opts);};
  window.removeEventListener=function(type,fn,opts){if(type==='click'&&opts===true)active.delete(fn);return remove.call(this,type,fn,opts);};
  window.r10listeners=()=>active.size;
 });
}
for(const control of ['Enterprise','dropdown','DIVI','Next'])for(const mode of ['throw','false','replaced-unknown'])test(`r10 ${control} ${mode} retires listener before attended pass`,async t=>{
 const f=await r9control(t,control),methods={getByRole:f.page.getByRole,getByText:f.page.getByText,locator:f.page.locator};await r10audit(f.page);
 const fail=async()=>{if(mode==='replaced-unknown')await f.page.evaluate(()=>{globalThis.__pcnxRoutingAction={read:()=>({id:'foreign'})};});if(mode==='throw')throw transportError();return false;};
 f.wrap(loc=>{if(control==='Next'){const evaluate=loc.evaluate.bind(loc);loc.evaluate=(fn,...a)=>fn.name==='surfaceFence'?evaluate(fn,...a):fail();}else loc.click=fail;return loc;});
 const result=await f.run();assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);assert.equal(await clicks(f.page),0);await settled(f,true);
 assert.equal(await f.page.evaluate(()=>window.r10listeners()),0);assert.equal(await f.page.evaluate(()=>globalThis.__pcnxRoutingDocument.read()),undefined);
 Object.assign(f.page,methods);
 // Same page/control. Only the synthetic application's successful response is changed, never routing authority.
 await f.page.evaluate(()=>{for(const b of document.querySelectorAll('button'))b.onclick=()=>{window.clicks=(window.clicks||0)+1;history.replaceState(null,'','https://lasapcpcnx.netsmartcloud.com/#/home');document.body.innerHTML='<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><input aria-label="What can I help you find?">';};});
 if(control==='Next')await f.ctx.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:home}));
 if(control==='Next')await f.page.locator('#idp-discovery-submit').evaluate(el=>el.onclick=()=>{window.clicks=(window.clicks||0)+1;location.href='https://lasapcpcnx.netsmartcloud.com/#/home';});
 const {routingAttempt}=await import('./auto-reconnect.mjs'),{createHash}=await import('node:crypto'),a=f.g.beginAttended();
 const attended=await routingAttempt(f.r,{attended:a,source:'r10_attended'},()=>f.r.bootstrapTaskSession(f.page,()=>f.r.isAuthenticated(),{timeout:4000,identifierHash:createHash('sha256').update('synthetic').digest('hex')}));
 assert.equal(attended.ready,true,'retired capture must not intercept authorized attended recovery');
 if(control!=='Next'){assert.equal(await clicks(f.page),1);assert.equal(await f.page.evaluate(()=>window.r10listeners()),0);}
 // Routing authority alone does not clear the latch; real attended clean-Home commit remains required.
 assert.equal(failed(f.g),true);
});
test('r10 outstanding revoked native dispatch remains guarded until it settles',async t=>{
 const f=await fixture(t);await r10audit(f.page);let entered,release;
 const started=new Promise(r=>entered=r),hold=new Promise(r=>release=r);t.after(()=>release());
 enterpriseWrap(f.page,loc=>{const click=loc.click.bind(loc);loc.click=async(...a)=>{entered();await hold;return click(...a);};});
 const pending=route(f);await started;assert.equal(await f.page.evaluate(()=>window.r10listeners()),1);
 await f.g.latch('mfa_required');assert.equal(await f.page.evaluate(()=>window.r10listeners()),1);
 release();const result=await pending;assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,true);assert.equal(await f.page.evaluate(()=>window.r10listeners()),0);
});
test('r10 pending slot stays occupied until renderer retirement finishes',async t=>{
 const f=await fixture(t);await r10audit(f.page);const evaluate=f.page.evaluate.bind(f.page);let entered,release,held=false;
 const started=new Promise(r=>entered=r),hold=new Promise(r=>release=r);t.after(()=>release());
 f.page.evaluate=async(fn,...a)=>{if(String(fn).includes('__pcnxRoutingDocument?.retire')&&!held){held=true;entered();await hold;}return evaluate(fn,...a);};
 const first=route(f);await started;await f.page.setContent(locked);
 const second=await route(f).catch(e=>({ready:false,reason:e.code}));assert.equal(second.ready,false);assert.equal(await clicks(f.page),1);
 await f.page.setContent(home);release();const result=await first;assert.equal(result.ready,true);await settled(f,false);assert.equal(await f.page.evaluate(()=>window.r10listeners()),0);
});

// Observation-only hooks on the unchanged historical case. The entire r9 file above remains an exact byte prefix.
// Delegation calls the same native click, renderer callback and gated router; assertions and time bounds are untouched.
let r10historical;
test.beforeEach(t=>{
 if(t.name!=='r7 final clean refuses allowed nested form introduced after delivered action')return;
 const obs=r10historical={probe:'retained-r7-allowed-form',dispatchStarted:false,dispatchReturned:false,dispatchThrew:false,inserted:false,forms:null,result:null,stop:null},restores=[];
 Object.defineProperty(Runner.prototype,'bootstrapTaskSession',{configurable:true,set(fn){
  Object.defineProperty(this,'bootstrapTaskSession',{configurable:true,writable:true,value:async(...a)=>{
   const [page,,opts]=a,anchor=opts.allowedPages[0],proto=Object.getPrototypeOf(page.getByRole('button'));
   const click=proto.click,evaluate=anchor.evaluate;
   proto.click=async function(...args){obs.dispatchStarted=true;try{const v=await click.apply(this,args);obs.dispatchReturned=true;return v;}catch(e){obs.dispatchThrew=true;obs.dispatchError={name:e.name,message:e.message};throw e;}};
   anchor.evaluate=async function(fn,...args){const value=await evaluate.call(this,fn,...args);if(args[0]===surfaces.form){obs.forms=await anchor.locator('[id^="nxSubmitButton_"]:visible').count();obs.inserted=obs.forms>0;}return value;};
   restores.push(()=>{proto.click=click;anchor.evaluate=evaluate;});
   try{const value=await fn(...a);obs.result=value;obs.finalProof=value.clean??null;return value;}catch(e){obs.routeError={name:e.name,message:e.message};throw e;}
   finally{obs.stop=this.autoReconnect.snapshot();obs.finalForms=await anchor.locator('[id^="nxSubmitButton_"]:visible').count().catch(()=>null);}
  }});
 }});
 t.after(()=>{for(const restore of restores.reverse())restore();delete Runner.prototype.bootstrapTaskSession;console.log(JSON.stringify(obs));r10historical=undefined;});
});

// r11: effective Chromium CSS editing, not HTML isContentEditable, defines static waiting.
const r11kinds=['direct','inherited','class','stylesheet','inherited-host','outer-ancestor','nested-open-root','plaintext-direct','plaintext-inherited','plaintext-host','read-only','plainstyle'];
async function r11setup(page,kind){
 await page.evaluate(kind=>{
  window.r11insert=(inactive=false)=>{
   const host=document.body.appendChild(document.createElement('div'));host.id='r11host';
   const outer=host.attachShadow({mode:'open'}),inner=outer.appendChild(document.createElement('div')),root=inner.attachShadow({mode:'open'});
   const d=root.appendChild(document.createElement('div'));d.setAttribute('role','dialog');d.append('Waiting ');
   // Chromium resets editing at each shadow boundary unless explicitly inherited.
   if(kind.includes('host')||kind==='outer-ancestor'){inner.style.webkitUserModify='inherit';d.style.webkitUserModify='inherit';}
   let parent=d;if(kind==='nested-open-root')parent=d.appendChild(document.createElement('div')).attachShadow({mode:'open'});
   const target=parent.appendChild(document.createElement('span'));target.id='r11target';target.textContent='Logging you in...';target.style.cssText='display:inline-block;min-width:120px;min-height:24px';
   const mode=kind.startsWith('plaintext')?'read-write-plaintext-only':'read-write';
   const apply=()=>{
    if(kind==='class'||kind==='stylesheet'){
     const style=root.insertBefore(document.createElement('style'),d);style.textContent='.r11editing{-webkit-user-modify:'+mode+'}';
     if(kind==='class')target.className='r11editing';else{style.textContent='#r11target{-webkit-user-modify:'+mode+'}';}
    }else if(kind.includes('host'))host.style.webkitUserModify=mode;
    else if(kind==='outer-ancestor')inner.style.webkitUserModify=mode;
    else if(kind==='inherited'||kind==='plaintext-inherited')d.style.webkitUserModify=mode;
    else if(kind==='read-only')target.style.webkitUserModify='read-only';
    else if(kind==='plainstyle')d.style.cssText='color:rgb(30,40,50);padding:4px';
    else target.style.webkitUserModify=mode;
   };
   window.r11apply=apply;if(!inactive)apply();window.r11target=target;window.r11dialog=d;
  };
  window.r11observe=()=>{const e=window.r11target,b=e?.getBoundingClientRect();return {dialog:!!window.r11dialog?.isConnected,width:b?.width,height:b?.height,mode:e&&getComputedStyle(e).getPropertyValue('-webkit-user-modify'),contentEditable:e?.isContentEditable,applicationClicks:window.clicks||0};};
 },kind);
}
for(const kind of r11kinds)for(const phase of ['before','immediate','capture'])test(`r11 effective CSS ${kind} ${phase}`,async t=>{
 const f=await fixture(t),editable=!['read-only','plainstyle'].includes(kind),mode=kind.startsWith('plaintext')?'read-write-plaintext-only':'read-write';
 await f.page.setContent(home);await r11setup(f.page,kind);await f.page.evaluate(()=>window.r11insert());
 assert.equal(await f.r.reportReviewResolved(),false,'actual Home rejects the nested dialog');
 const props=await f.page.evaluate(()=>window.r11observe());assert.equal(props.mode,editable?mode:'read-only');assert.equal(props.contentEditable,false);
 let keyboard=null;
 if(editable){const loc=f.page.locator('#r11target'),before=await loc.innerText();await loc.click();await f.page.keyboard.press('End');await f.page.keyboard.type('X');keyboard={before,after:await loc.innerText()};assert.notEqual(keyboard.after,keyboard.before,'actual native keyboard proves editing');}
 await f.page.setContent(locked);await r11setup(f.page,kind);
 await f.page.evaluate(()=>{window.r11captured=null;addEventListener('click',()=>{window.r11captured=window.r11observe();},true);});
 if(phase==='before')await f.page.evaluate(()=>window.r11insert());
 else if(phase==='capture')await f.page.evaluate(()=>{window.onDown=()=>window.r11insert();});
 else enterpriseWrap(f.page,loc=>{const click=loc.click.bind(loc);loc.click=async(...a)=>{await f.page.evaluate(()=>window.r11insert());return click(...a);};});
 const result=await route(f),observed=await f.page.evaluate(()=>window.r11captured),n=await clicks(f.page);
 console.log(JSON.stringify({probe:'r11-effective-css',kind,phase,props,keyboard,observed,result,clicks:n,stop:f.g.snapshot()}));
 if(phase!=='before'||!editable){assert.ok(observed?.dialog);assert.ok(observed.width>0&&observed.height>0);assert.equal(observed.mode,editable?mode:'read-only');assert.equal(observed.applicationClicks,0);}
 assert.equal(n,editable?0:1);assert.equal(result.ready,!editable);await settled(f,editable&&phase!=='before');
 assert.equal(f.g.state.last_outcome,editable?(phase==='before'?null:'failed'):'ok');
});
for(const kind of ['direct','inherited','class','stylesheet','inherited-host','plaintext-host'])test(`r11 effective CSS ${kind} changes in capture task`,async t=>{
 const f=await fixture(t);await r11setup(f.page,kind);await f.page.evaluate(()=>{
  window.r11insert(true);addEventListener('click',()=>{window.r11apply();window.r11captured=window.r11observe();},true);
 });
 assert.equal(await f.page.locator('#r11target').evaluate(e=>getComputedStyle(e).webkitUserModify),'read-only');
 const result=await route(f),observed=await f.page.evaluate(()=>window.r11captured);
 assert.ok(observed.dialog&&observed.width>0&&observed.height>0);assert.equal(observed.applicationClicks,0);assert.equal(observed.mode,kind.startsWith('plaintext')?'read-write-plaintext-only':'read-write');
 assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,true);
 console.log(JSON.stringify({probe:'r11-capture-change',kind,observed,result,stop:f.g.snapshot()}));
});
for(const mode of ['missing','empty','unsupported','throws'])for(const phase of ['before','capture'])test(`r11 computed CSS ${mode} ${phase} refuses unknown state`,async t=>{
 const f=await fixture(t);await r11setup(f.page,'plainstyle');
 await f.page.evaluate(({mode,phase})=>{
  const install=()=>{window.r11insert();const computed=window.getComputedStyle;window.getComputedStyle=function(e,...a){const s=computed.call(this,e,...a);if(e!==window.r11target)return s;return new Proxy(s,{get(s,k){if(k!=='getPropertyValue'){const v=Reflect.get(s,k,s);return typeof v==='function'?v.bind(s):v;}if(mode==='missing')return undefined;return prop=>{if(prop!=='-webkit-user-modify')return s.getPropertyValue(prop);if(mode==='throws')throw Error('unreadable computed editing');return mode==='empty'?'':'unsupported';};}});};};
  if(phase==='before')install();else window.onDown=install;
 },{mode,phase});
 const result=await route(f);assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,phase==='capture');
 assert.equal(f.g.state.last_outcome,phase==='capture'?'failed':null);
});
for(const kind of ['host-reset','hidden-descendant','child-readonly-override'])for(const phase of ['before','capture'])test(`r11 conservative CSS ${kind} ${phase}`,async t=>{
 const f=await fixture(t);await r11setup(f.page,'plainstyle');
 await f.page.evaluate(({kind,phase})=>{
  const install=()=>{window.r11insert();
   if(kind==='host-reset')document.querySelector('#r11host').style.webkitUserModify='read-write';
   else if(kind==='hidden-descendant'){const e=window.r11dialog.appendChild(document.createElement('span'));e.style.cssText='display:none;-webkit-user-modify:read-write';}
   else{window.r11dialog.style.webkitUserModify='read-write';window.r11target.style.webkitUserModify='read-only';}
   const e=kind==='host-reset'?document.querySelector('#r11host'):kind==='hidden-descendant'?window.r11dialog.lastChild:window.r11dialog;
   window.r11ancestor={target:getComputedStyle(window.r11target).webkitUserModify,editing:getComputedStyle(e).webkitUserModify,clicks:window.clicks||0};
  };
  if(phase==='before')install();else window.onDown=install;
 },{kind,phase});
 const result=await route(f),observed=await f.page.evaluate(()=>window.r11ancestor);
 assert.deepEqual(observed,{target:'read-only',editing:'read-write',clicks:0});assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);await settled(f,phase==='capture');
 console.log(JSON.stringify({probe:'r11-conservative-css',kind,phase,observed,result,stop:f.g.snapshot()}));
});

// r12: full-classifier exceptions, matching uncertainty and synchronous bridge failure fail closed.
async function r12fault(page,kind,phase='capture'){
 await page.evaluate(({kind,phase})=>{
  const install=e=>{
   window.r12hits=0;const fail=()=>{window.r12hits++;throw Error('synthetic classification unavailable');};
   const host=document.body.appendChild(document.createElement('div')),root=host.attachShadow({mode:'open'});
   root.innerHTML='<div role="dialog">Waiting <span>Logging you in...</span></div><button>Ordinary</button>';
   const d=root.firstElementChild,b=root.lastElementChild,box=d.getBoundingClientRect();
   window.r12observed={connected:d.isConnected,width:box.width,height:box.height,clicks:window.clicks||0,trusted:e?.isTrusted};
   window.r12original=globalThis.__pcnxRoutingDocument?.read();
   if(kind==='visibility')d.getClientRects=fail;
   if(kind==='unknown-visibility'){const computed=getComputedStyle;window.getComputedStyle=function(n,...a){return n===d?{visibility:undefined}:computed.call(this,n,...a);};window.r12hits++;}
   if(kind==='style-api'){const computed=getComputedStyle;window.getComputedStyle=function(n,...a){return n===d?fail():computed.call(this,n,...a);};}
   if(kind==='tree-early'){const query=document.querySelectorAll.bind(document);document.querySelectorAll=s=>s.startsWith('[role="dialog"]')?fail():query(s);}
   if(kind==='tree-late'){const query=document.querySelectorAll.bind(document);document.querySelectorAll=s=>s==='button,input,summary,[role]'?fail():query(s);}
   if(kind==='waiting-text')Object.defineProperty(d,'childNodes',{get:fail});
   if(kind==='name'){const get=b.getAttribute.bind(b);b.getAttribute=a=>a==='aria-labelledby'?fail():get(a);}
   if(kind==='matching')e.composedPath=fail;
   if(kind==='receipt'||kind==='receipt-clean'){
    if(kind==='receipt')d.getClientRects=fail;
    const channel=Object.getOwnPropertyNames(globalThis).find(k=>k.startsWith('__pcnxCapture_'));
    globalThis[channel]=r=>{window.r12receipt={...r};window.r12cancelledAtReceipt=e.defaultPrevented;return fail();};
   }
   // Observe after this guard's synchronous callback but before Node can retire its document marker.
   // A timer races retirement; the bridge wrapper delegates the exact original call/result/exception.
   if(e){const channel=Object.getOwnPropertyNames(globalThis).find(k=>k.startsWith('__pcnxCapture_')),send=globalThis[channel];
    globalThis[channel]=function(...args){try{return send.apply(this,args);}finally{queueMicrotask(()=>{window.r12after={cancelled:e.defaultPrevented,blocked:globalThis.__pcnxRoutingBlocked,receipt:globalThis.__pcnxRoutingDocument.read()};});}};
   }
  };
  if(phase==='before')install();else addEventListener('click',install,{capture:true,once:true});
 },{kind,phase});
}
for(const control of ['Enterprise','dropdown','DIVI','Next'])for(const kind of ['visibility','unknown-visibility','style-api','tree-early','tree-late','waiting-text','name','matching','receipt','receipt-clean'])test(`r12 capture ${control} ${kind} cancels before application`,async t=>{
 const f=await r9control(t,control);await r12fault(f.page,kind);
 const result=await f.run(),observed=await f.page.evaluate(()=>({before:window.r12observed,after:window.r12after,original:window.r12original,hits:window.r12hits,receipt:window.r12receipt,cancelledAtReceipt:window.r12cancelledAtReceipt}));
 assert.ok(observed.hits>0);assert.ok(observed.before.connected&&observed.before.width>0&&observed.before.height>0);assert.equal(observed.before.clicks,0);assert.equal(observed.before.trusted,control!=='Next');
 assert.equal(observed.after.cancelled,true);assert.equal(observed.after.blocked,true);assert.equal(observed.after.receipt.state,'blocked');
 for(const key of ['id','control','documentId'])assert.equal(observed.after.receipt[key],observed.original[key]);
 if(kind==='receipt'){assert.equal(observed.cancelledAtReceipt,true);assert.equal(observed.receipt.state,'blocked');}
 if(kind==='receipt-clean')assert.equal(observed.receipt.state,'delivered');
 assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.notEqual(result.diagnostics.delivery_error_recovered,true);await settled(f,true);
 assert.equal(await f.page.evaluate(()=>globalThis.__pcnxRoutingDocument.read()),undefined,'original listener retired');
 console.log(JSON.stringify({probe:'r12-classifier',control,kind,observed,result,clicks:await clicks(f.page),stop:f.g.snapshot()}));
});
for(const kind of ['visibility','unknown-visibility','style-api','tree-early','tree-late','waiting-text','name'])test(`r12 preparation ${kind} no action budget or latch`,async t=>{
 const f=await fixture(t);await r12fault(f.page,kind,'before');const result=await route(f);
 assert.equal(await clicks(f.page),0);assert.equal(result.ready,false);assert.equal(f.g.snapshot().attempts_today,0);assert.equal(f.g.snapshot().last_attempt_at,null);await settled(f,false);
 console.log(JSON.stringify({probe:'r12-preparation',kind,result,clicks:await clicks(f.page),stop:f.g.snapshot()}));
});
