import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {dates,inquire} from './inquiry.mjs';
import {Runner,dateText,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {AutoReconnect} from './auto-reconnect.mjs';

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
 function open270(){record('open_270');location.hash='/inquiry270';area.innerHTML=${JSON.stringify(form)};}
 function patient(id){document.getElementById('results').innerHTML='<tr onclick="selectPatient(this)"><td>Client Name</td><td>Synthetic ('+id+')</td><td>${dob}</td></tr>';}
 function selectPatient(row){area.querySelector('input').value=row.cells[1].textContent;row.remove();}
 function options(which){const box=document.getElementById('options');box.innerHTML='<div role="option"></div>';box.firstChild.textContent=which==='episode'?${JSON.stringify(ep)}:'(1)DMC Medi-Cal';box.firstChild.onclick=()=>{if(which==='guarantor')document.getElementById('guarantor').textContent=box.firstChild.textContent;box.replaceChildren();};}
 function dateChange(value){fetch('/handleComponentEvent',{method:'POST',body:value});}
 function processRequest(){record('process');area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Compile complete.</p><button onclick="accept(this)">OK</button></div>');if(mode==='dialog')area.insertAdjacentHTML('beforeend','<div role="dialog"><p>Unexpected warning</p><button onclick="record(\\'unexpected\\')">Continue</button></div>');}
 function accept(button){
  record('ok');button.parentElement.remove();
  // 0.18.57: like live PCNX, the response re-renders the 270 form: every control is a new element and the patient
  // and dates are cleared. 'url' re-renders it under another URL; 'form' adds another visible Discard.
  if(mode!=='normal'&&mode!=='dialog'){if(mode==='url')location.hash='/other-form';area.innerHTML=${JSON.stringify(form)};}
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
  return {...task,release:async opts=>{assert.deepEqual(opts,{requiredHome:true});await release(opts);events.push('release');}};
 };
 return {dir,ctx,anchor,runner,events,lifecycle,routes,propagations,autoReconnect,cleanup};
}

// 0.18.57: 'rerender' is the live PCNX behaviour (the form is re-rendered after the response); 'normal' keeps the old fake.
for(const surface of ['normal','rerender'])test(`three queued inquiries reuse the headed main context and each discard and release its own 270 form (${surface})`,{timeout:90000},async t=>{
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
 }
 assert.deepEqual(f.events,Array.from({length:3},()=>['acquire','propagate','open_270','process','ok','discard','release']).flat());
 assert.deepEqual(f.lifecycle,[]);
 assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.runner.page,f.anchor);assert.equal(f.anchor.url(),home);
 assert.equal(await f.anchor.getByRole('textbox',{name:'What can I help you find?'}).inputValue(),'');
 const completed=app.store.job(jobs[0].id).result;
 const cached=await inquire({PATID:completed.patid,month},null,path.dirname(completed.source_file));
 assert.equal(cached.cached,true);assert.equal(cached.response_sha256,JSON.parse(await readFile(completed.source_file,'utf8')).response_sha256);
});

for(const surface of ['normal','rerender'])test(`three inquiries in a row each propagate the session to a new tab that needs it, with no main sign-in (${surface})`,{timeout:90000},async t=>{
 const f=await fixture(t,{surface});
 for(const patid of ['00123','00456','00789']){
  const result=await inquire({PATID:patid,month},f.runner,f.dir);
  assert.equal(result.status,'Response captured and identity/date checked',result.error);
  assert.equal(result.coverage,'Active Medicaid');assert.equal(result.posted,false);assert.equal(result.request_scope_verified,true);
  assert.equal(result.cleanup_status,undefined);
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
 url:{events:['ok'],visible:'Discard'},
 form:{events:['ok'],visible:null,check:async f=>assert.equal(await f.runner.page.getByRole('button',{name:'Discard',exact:true}).count(),2)},
 'late-dialog':{events:['ok'],visible:'Session notice'},
 confirm:{events:['ok','discard'],visible:'Discard changes?'},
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
 const cached=await inquire({PATID:'00123',month},null,f.dir);
 assert.equal(cached.cached,true);assert.equal(cached.coverage,'Active Medicaid');assert.equal(f.events.length,4+c.events.length);
});
