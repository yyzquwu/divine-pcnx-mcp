import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {dates,inquire,selectGeneric} from './inquiry.mjs';
import {Runner,dateText,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {AutoReconnect} from './auto-reconnect.mjs';

// 0.18.58: the cleanup probe holds counts and booleans only (no text values), plus which check clicked Discard.
const countKeys=['discard_visible_count','client_search_count','textarea_271_count','submit_count','dialog_count'];
function assertProbe(probe,decision,extra={}){
 assert.ok(probe,'cleanup_probe recorded');assert.equal(probe.decision,decision);
 for(const k of countKeys)assert.ok(Number.isInteger(probe[k])&&probe[k]>=0,k);
 for(const k of ['url_equals_formUrl','owned_page','discard_enabled','discard_in_dialog','discard_is_submit'])assert.equal(typeof probe[k],'boolean',k);
 assert.deepEqual(Object.keys(probe).sort(),[...countKeys,'url_equals_formUrl','owned_page','discard_enabled','discard_in_dialog','discard_is_submit','union_by_tag_role','decision'].sort());
 for(const [k,v] of Object.entries(probe.union_by_tag_role))assert.ok(/^[a-z0-9-]+(\/[a-z]+)?$/.test(k)&&Number.isInteger(v),k);
 assert.ok(!JSON.stringify(probe).includes('00123')&&!JSON.stringify(probe).includes('Medicaid'));
 for(const [k,v] of Object.entries(extra))assert.equal(probe[k],v,k);
}
const home=origin+'/#/home',month=new Date().toISOString().slice(0,7),{a}=dates(month);
const banner='<header>AVPM | DIVI | Synthetic provider <button>Logout</button></header>';
const dob='01/02/1990',raw='Date Of Birth: 1990-01-02\nEligibility or Benefit Information 1: Active Coverage (1)\nService Type: Health Benefit Plan Coverage\nInsurance Type: Medicaid';
const ep='Episode # 2 Admit : '+dateText(a)+' Discharge : None Program : DIVINE HEALTHCARE SERVICES, INC.';
const title='Real Time Inquiry (270) Request';
const search='<input aria-label="What can I help you find?">';
const login='<button onclick="record(\'login\')">Login with Enterprise Credentials</button>';
const form=`<main>
 <button onclick="discard()">Discard</button>
 <input aria-label="Client ID search" oninput="patient(this.value)">
 <table><tbody id="results"></tbody></table>
 <div class="p-dropdown"><div role="combobox" aria-label="Episode Number">Episode</div><button aria-label="dropdown trigger" onclick="options('episode')">▼</button></div>
 <div class="p-dropdown"><div role="combobox" aria-label="Guarantor" id="guarantor">Guarantor</div><button aria-label="dropdown trigger" onclick="options('guarantor')">▼</button></div>
 <div id="options"></div>
 <label><input type="radio">Generic</label>
 <input aria-label="From Date" onchange="dateChange(this.value)">
 <input aria-label="Through Date" onchange="dateChange(this.value)">
 <textarea aria-label="271 Eligibility Benefit Response Data textarea"></textarea>
 <button onclick="processRequest()">Process Request</button>
 <button id="nxSubmitButton_fixture" onclick="record('posted')">Post</button>
</main>`;

// 0.18.56: like live PCNX, a new task tab lands on login until the verified session is propagated to it. The fake
// propagation (the runner's gated bootstrapTaskSession with propagate:true, under a real AutoReconnect guard) reloads
// the tab with the session granted. taskLogin: propagation cannot authenticate the tab.
async function fixture(t,{signedIn=true,taskLogin=false,surface='normal'}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-inquiry-fixture-'));
 // 0.18.58 'submit-discard': the form's Discard is itself an nxSubmitButton_* (the only one), as live PCNX may render it.
 const formHtml=surface==='submit-discard'?form.replace('<button onclick="discard()">','<button id="nxSubmitButton_discard" onclick="discard()">').replace(/\n <button id="nxSubmitButton_fixture"[^\n]*/,''):form;
 const browser=await chromium.launch({channel:'chrome',chromiumSandbox:true,headless:true});
 const cleanup=[];
 t.after(async()=>{
  try{for(const fn of cleanup)await fn();}
  finally{await browser.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
 });
 const ctx=await browser.newContext(),events=[],lifecycle=[],routes=[],propagations=[];let grant=false;
 await ctx.exposeFunction('record',v=>events.push(v));
 const markup=`${banner}<div id="page"></div><script>
 const area=document.getElementById('page'), mode=${JSON.stringify(surface)};
 function showHome(){location.hash='/home';area.innerHTML=${JSON.stringify(search)};area.querySelector('input').oninput=()=>{area.insertAdjacentHTML('beforeend',${JSON.stringify(`<table><tr><td onclick="open270()">${title}</td></tr></table>`)});};}
 function open270(){record('open_270');location.hash='/inquiry270';area.innerHTML=${JSON.stringify(formHtml)};if(mode==='slow-generic')slowGeneric();}
 // 'slow-generic': background long-polling never lets the page go network-idle, and the Generic radio checks and
 // unlocks the date fields only after a delay.
 function slowGeneric(){
  const dates=[...area.querySelectorAll('input[aria-label$="Date"]')],radio=area.querySelector('input[type="radio"]');
  for(const d of dates)d.disabled=true;
  const poll=()=>fetch('/poll').catch(()=>{}).finally(()=>{if(area.contains(radio))poll();});poll();
  radio.onclick=e=>{e.preventDefault();setTimeout(()=>{radio.checked=true;},300);setTimeout(()=>{for(const d of dates)d.disabled=false;},600);};
 }
 function patient(id){document.getElementById('results').innerHTML='<tr onclick="selectPatient(this)"><td>Client Name</td><td>Synthetic ('+id+')</td><td>${dob}</td></tr>';}
 function selectPatient(row){area.querySelector('input').value=row.cells[1].textContent;row.remove();}
 function options(which){const box=document.getElementById('options');box.innerHTML='<div role="option"></div>';box.firstChild.textContent=which==='episode'?${JSON.stringify(ep)}:'(1)DMC Medi-Cal';box.firstChild.onclick=()=>{if(which==='guarantor')document.getElementById('guarantor').textContent=box.firstChild.textContent;box.replaceChildren();};}
 function dateChange(value){fetch('/handleComponentEvent',{method:'POST',body:value});}
 function processRequest(){record('process');area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Compile complete.</p><button onclick="accept(this)">OK</button></div>');if(mode==='dialog')area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Unexpected warning</p><button onclick="record(\\'unexpected\\')">Continue</button></div>');}
 function accept(button){
  record('ok');button.parentElement.remove();
  // 0.18.57: like live PCNX, the response re-renders the 270 form: every control is a new element and the patient
  // and dates are cleared. 'url' re-renders it under another URL; 'form' adds another visible Discard.
  if(mode!=='normal'&&mode!=='dialog'){if(mode==='url')location.hash='/other-form';area.innerHTML=${JSON.stringify(formHtml)};}
  if(mode==='form')area.insertAdjacentHTML('beforeend','<section><button onclick="record(\\'foreign_discard\\')">Discard</button></section>');
  area.querySelector('textarea').value=${JSON.stringify(raw)};
  if(mode==='late-dialog')area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Session notice</p><button onclick="record(\\'unexpected\\')">Continue</button></div>');
 }
 function discard(){
  record('discard');
  if(mode==='confirm'){area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Discard changes?</p><button onclick="record(\\'confirm_yes\\');showHome()">Yes</button><button>No</button></div>');return;}
  showHome();
 }
 showHome();
 </script>`;
 await ctx.route('**/*',async route=>{
  const url=new URL(route.request().url());
  assert.equal(url.origin,origin);
  if(url.pathname==='/handleComponentEvent')return route.fulfill({status:204});
  if(url.pathname==='/poll'){await new Promise(r=>setTimeout(r,1000));return route.fulfill({status:204}).catch(()=>{});}
  routes.push(url.href);
  await route.fulfill({contentType:'text/html',body:!signedIn||routes.length>1&&(taskLogin||!grant)?login:markup});
 });
 const anchor=await ctx.newPage();await anchor.goto(home);
 const autoReconnect=await AutoReconnect.open({dir:path.join(dir,'auto-reconnect')});
 const propagate=async(page,ready,opts)=>{
  assert.equal(opts?.propagate,true,'task tabs may only propagate the verified session');assert.deepEqual(opts.allowedPages,[anchor]);
  events.push('propagate');propagations.push(page);
  grant=true;try{await page.reload({waitUntil:'domcontentloaded'});}finally{grant=false;}
  const end=Date.now()+2000;let ok=false;while(!(ok=await ready())&&Date.now()<end)await new Promise(r=>setTimeout(r,25));
  return {ready:ok,reason:ok?'authenticated':'timeout',popups:[],diagnostics:{reason:ok?'authenticated':'timeout'}};
 };
 const runner=new Runner(dir,{chromium:{launch:()=>assert.fail('No new browser')}},{bootstrapTaskSession:propagate,autoReconnect});
 Object.assign(runner,{ctx,page:anchor,browser,headless:false,auth:{saved:false,cfg:{headless:true,reuse_session:false}}});
 for(const name of ['open','close','signIn','background','canConnect'])runner[name]=()=>{lifecycle.push(name);throw Error('Unexpected runner lifecycle call');};
 const acquire=runner.acquireTaskPage.bind(runner);
 runner.acquireTaskPage=async opts=>{
  assert.deepEqual(opts,{reuseOnly:true});events.push('acquire');
  const task=await acquire(opts),release=task.release;
  // 0.18.58 'stripped': once the response has been read (the inquiry detaches its request trace first thing in cleanup),
  // the Client ID search box is gone and the 271 textarea is renamed, with a hidden dialog mask left in the page.
  // Only the first off('request') after OK (the inquiry detaching its trace; Playwright's networkidle waits also use
  // request listeners earlier) triggers it, once per task.
  if(surface==='stripped'){const off=task.page.off.bind(task.page);let done=false;task.page.off=(event,...rest)=>{if(event==='request'&&!done&&events.at(-1)==='ok'){done=true;task.page.evaluate(()=>{if(!document.querySelector('textarea'))return;document.querySelector('input[aria-label="Client ID search"]')?.remove();document.querySelector('textarea').setAttribute('aria-label','Response');document.getElementById('page').insertAdjacentHTML('beforeend','<div class="p-dialog-mask" style="display:none"></div>');}).catch(()=>{});}return off(event,...rest);};}
  return {...task,release:async opts=>{assert.deepEqual(opts,{requiredHome:true});await release(opts);events.push('release');}};
 };
 return {dir,ctx,anchor,runner,events,lifecycle,routes,propagations,autoReconnect,cleanup};
}

// 0.18.57: 'rerender' is the live PCNX behaviour (the form is re-rendered after the response); 'normal' keeps the old fake.
for(const surface of ['normal','rerender','stripped','submit-discard'])test(`three queued inquiries reuse the headed main context and each discard and release its own 270 form (${surface})`,{timeout:90000},async t=>{
 const f=await fixture(t,{surface});
 const app=await createServer({port:0,stateDir:path.join(f.dir,'state'),downloads:path.join(f.dir,'downloads'),runner:f.runner,browserWorkers:4,autoRecoverPollMs:60000,alertWebhook:''});
 f.cleanup.push(async()=>{f.runner.close=async()=>{};await app.close();});
 const jobs=await Promise.all(['00123','00456','00789'].map(async patid=>{
  const res=await fetch(app.base+'/api/eligibility/inquire',{method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:JSON.stringify({patid,month})});
  assert.equal(res.status,202);return await res.json();
 }));
 for(const q of jobs){
  const j=await app.queue.wait(q.id);
  assert.equal(j.state,'complete',j.message);
  assert.equal(j.result.coverage,'Active Medicaid');assert.equal(j.result.posted,false);
  const evidence=JSON.parse(await readFile(j.result.source_file,'utf8'));
  assert.equal(evidence.request_submitted,true);assert.equal(evidence.request_scope_verified,true);
  assertProbe(evidence.cleanup_probe,surface==='normal'?'strict':'post_submission',{url_equals_formUrl:true,owned_page:true,discard_visible_count:1,discard_enabled:true,discard_in_dialog:false,submit_count:1,dialog_count:0,discard_is_submit:surface==='submit-discard'});
 }
 assert.deepEqual(f.events,Array.from({length:3},()=>['acquire','propagate','open_270','process','ok','discard','release']).flat());
 assert.deepEqual(f.lifecycle,[]);
 assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.runner.page,f.anchor);assert.equal(f.anchor.url(),home);
 assert.equal(await f.anchor.getByRole('textbox',{name:'What can I help you find?'}).inputValue(),'');
 const completed=app.store.job(jobs[0].id).result;
 const cached=await inquire({PATID:completed.patid,month},null,path.dirname(completed.source_file));
 assert.equal(cached.cached,true);assert.equal(cached.response_sha256,JSON.parse(await readFile(completed.source_file,'utf8')).response_sha256);
});

for(const surface of ['normal','rerender','stripped','submit-discard'])test(`three inquiries in a row each propagate the session to a new tab that needs it, with no main sign-in (${surface})`,{timeout:90000},async t=>{
 const f=await fixture(t,{surface});
 for(const patid of ['00123','00456','00789']){
  const result=await inquire({PATID:patid,month},f.runner,f.dir);
  assert.equal(result.status,'Response captured and identity/date checked',result.error);
  assert.equal(result.coverage,'Active Medicaid');assert.equal(result.posted,false);assert.equal(result.request_scope_verified,true);
  assert.equal(result.cleanup_status,undefined);
  assertProbe(result.cleanup_probe,surface==='normal'?'strict':'post_submission',{submit_count:1,discard_is_submit:surface==='submit-discard',...surface==='stripped'?{client_search_count:0,textarea_271_count:0}:{client_search_count:1,textarea_271_count:1}});
  assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.runner.page,f.anchor);assert.equal(f.anchor.url(),home);
  assert.equal(await f.anchor.locator('[role="dialog"]').count(),0);
 }
 assert.deepEqual(f.events,Array.from({length:3},()=>['acquire','propagate','open_270','process','ok','discard','release']).flat());
 assert.equal(new Set(f.propagations).size,3);assert.ok(f.propagations.every(p=>p!==f.anchor&&p.isClosed()));
 // Only the anchor plus one goto and one propagated reload per inquiry; never a main-runner lifecycle or sign-in call.
 assert.equal(f.routes.length,1+3*2);assert.deepEqual(f.lifecycle,[]);
 assert.equal(f.autoReconnect.state.consecutive_failures,0);
});

test('the signed-out main runner returns SIGN_IN_REQUIRED without another page or routing',async t=>{
 const f=await fixture(t,{signedIn:false});
 await assert.rejects(inquire({PATID:'00123',month},f.runner,f.dir),{code:'SIGN_IN_REQUIRED'});
 assert.deepEqual(f.events,['acquire']);assert.deepEqual(f.lifecycle,[]);assert.equal(f.routes.length,1);
 assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.runner.page,f.anchor);
});

test('a task tab that propagation cannot authenticate never clicks Enterprise and fails SIGN_IN_REQUIRED',async t=>{
 const f=await fixture(t,{taskLogin:true});
 const wait=f.runner.waitAuthenticated.bind(f.runner);
 f.runner.waitAuthenticated=p=>wait(p,150);
 await assert.rejects(inquire({PATID:'00123',month},f.runner,f.dir),{code:'SIGN_IN_REQUIRED'});
 assert.deepEqual(f.events,['acquire','propagate']);assert.deepEqual(f.lifecycle,[]);assert.equal(f.routes.length,3);
 assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.runner.page,f.anchor);
});

test('an unexpected dialog at Process Request stays open for review without a dismissal or Discard',async t=>{
 const f=await fixture(t,{surface:'dialog'});
 await assert.rejects(inquire({PATID:'00123',month},f.runner,f.dir),{code:'WORKER_REVIEW_REQUIRED'});
 assert.deepEqual(f.events,['acquire','propagate','open_270','process']);assert.deepEqual(f.lifecycle,[]);
 assert.equal(f.ctx.pages().length,2);assert.notEqual(f.runner.page,f.anchor);assert.equal(f.anchor.url(),home);
 assert.equal(await f.runner.page.getByText('Unexpected warning',{exact:true}).isVisible(),true);
 const evidence=JSON.parse(await readFile(path.join(f.dir,month+'_00123.json'),'utf8'));
 assert.equal(evidence.status,'Needs review');assert.equal(evidence.posted,false);
});

// 0.18.57: after a verified response, cleanup is refused (no click at all) when the re-rendered page is not provably
// the inquiry's own 270 form: another URL, a second visible Discard, or a dialog. A confirmation after Discard is
// never clicked (live PCNX shows none). Each case keeps the verified result (cacheable) and stops for review.
const refused={
 url:{events:['ok'],visible:'Discard',probe:{url_equals_formUrl:false,discard_visible_count:1}},
 form:{events:['ok'],visible:null,probe:{url_equals_formUrl:true,discard_visible_count:2},check:async f=>assert.equal(await f.runner.page.getByRole('button',{name:'Discard',exact:true}).count(),2)},
 'late-dialog':{events:['ok'],visible:'Session notice',probe:{url_equals_formUrl:true,discard_visible_count:1,dialog_count:1}},
 confirm:{events:['ok','discard'],visible:'Discard changes?',decision:'post_submission',probe:{dialog_count:0}},
};
for(const [surface,c] of Object.entries(refused))test(`after a verified response, a ${surface} page is preserved for review with the result kept`,{timeout:60000},async t=>{
 const f=await fixture(t,{surface});
 await assert.rejects(inquire({PATID:'00123',month},f.runner,f.dir),{code:'WORKER_REVIEW_REQUIRED'});
 assert.deepEqual(f.events,['acquire','propagate','open_270','process',...c.events]);assert.deepEqual(f.lifecycle,[]);
 assert.equal(f.ctx.pages().length,2);assert.notEqual(f.runner.page,f.anchor);assert.equal(f.anchor.url(),home);
 if(c.visible)assert.equal(await f.runner.page.getByText(c.visible,{exact:true}).isVisible(),true);
 await c.check?.(f);
 const file=path.join(f.dir,month+'_00123.json'),evidence=JSON.parse(await readFile(file,'utf8'));
 assert.equal(evidence.status,'Response captured and identity/date checked');assert.equal(evidence.cleanup_status,'Needs review');
 assert.equal(evidence.identity_verified,true);assert.equal(evidence.request_scope_verified,true);assert.equal(evidence.posted,false);
 assertProbe(evidence.cleanup_probe,c.decision??'declined',c.probe);
 const cached=await inquire({PATID:'00123',month},null,f.dir);
 assert.equal(cached.cached,true);assert.equal(cached.coverage,'Active Medicaid');assert.equal(f.events.length,4+c.events.length);
});

test('an inquiry under constant background traffic proceeds once Generic and the date fields are ready',{timeout:60000},async t=>{
 const f=await fixture(t,{surface:'slow-generic'}),started=performance.now();
 const result=await inquire({PATID:'00123',month},f.runner,f.dir);
 assert.equal(result.status,'Response captured and identity/date checked',result.error);
 assert.equal(result.coverage,'Active Medicaid');assert.equal(result.request_scope_verified,true);
 assert.deepEqual(f.events,['acquire','propagate','open_270','process','ok','discard','release']);
 // A page-wide networkidle wait would stall for its full 10 s timeout here.
 assert.ok(performance.now()-started<8000,'inquiry was not held by background traffic');
});

async function genericPage(t,{checkAfter=300,enableAfter=600,ignoreClicks=0,check=true,enable=true}={}){
 const browser=await chromium.launch({channel:'chrome',chromiumSandbox:true,headless:true});t.after(()=>browser.close());
 const page=await browser.newPage(),clicks=[];
 await page.exposeFunction('clicked',()=>clicks.push(performance.now()));
 await page.route('**/*',async route=>{
  if(new URL(route.request().url()).pathname==='/poll'){await new Promise(r=>setTimeout(r,1000));return route.fulfill({status:204}).catch(()=>{});}
  await route.fulfill({contentType:'text/html',body:`<label><input type="radio">Generic</label>
<input aria-label="From Date" disabled><input aria-label="Through Date" disabled>
<script>
 const poll=()=>fetch('/poll').catch(()=>{}).finally(poll);poll();
 const radio=document.querySelector('input[type="radio"]'),dates=[...document.querySelectorAll('input[aria-label$="Date"]')];let ignored=${ignoreClicks};
 radio.onclick=e=>{clicked();e.preventDefault();if(ignored-->0)return;
  if(${check})setTimeout(()=>{radio.checked=true;},${checkAfter});
  if(${enable})setTimeout(()=>{for(const d of dates)d.disabled=false;},${enableAfter});};
</script>`});
 });
 await page.goto(origin+'/generic');
 const start=page.getByRole('textbox',{name:/^From Date/}),end=page.getByRole('textbox',{name:/Through Date/});
 return {page,start,end,clicks};
}

test('Generic readiness waits for the delayed radio and date fields despite background traffic',async t=>{
 const g=await genericPage(t),began=performance.now();
 await selectGeneric(g.page,g.start,g.end);
 assert.equal(g.clicks.length,1);
 assert.equal(await g.page.getByRole('radio').isChecked(),true);
 assert.equal(await g.start.isEditable(),true);assert.equal(await g.end.isEditable(),true);
 const took=performance.now()-began;assert.ok(took>=550&&took<3000,`ready after ${Math.round(took)} ms`);
});

test('Generic readiness retries a click the page ignored',async t=>{
 const g=await genericPage(t,{ignoreClicks:1});
 await selectGeneric(g.page,g.start,g.end,{timeoutMs:1000});
 assert.equal(g.clicks.length,2);assert.equal(await g.page.getByRole('radio').isChecked(),true);
});

test('Generic readiness gives up after two bounded attempts',async t=>{
 const missing=await genericPage(t,{check:false,enable:false});let began=performance.now();
 await assert.rejects(selectGeneric(missing.page,missing.start,missing.end,{timeoutMs:400}),{message:'Generic inquiry type missing'});
 assert.equal(missing.clicks.length,2);assert.ok(performance.now()-began<3000);
 const locked=await genericPage(t,{enable:false});began=performance.now();
 await assert.rejects(selectGeneric(locked.page,locked.start,locked.end,{timeoutMs:600}),{message:'Inquiry date fields not ready'});
 assert.equal(locked.clicks.length,2);assert.ok(performance.now()-began<3000);
});
