import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Runner,origin,HOME_URL,HOME_BLOCKERS,DOCUMENT_CHART_URL} from './report.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {originalViewerPages,viewerOrigin,watchReportViewer} from './report-viewer-proof.mjs';
import {openPrintoutViewer} from './document-printout.mjs';
import {workerReviewJournal} from './hold-policy.mjs';
import {Store} from './store.mjs';

let browser;
test.before(async()=>{browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});});
test.after(()=>browser?.close());
async function fixture(t){
 const ctx=await browser.newContext(),anchor=await ctx.newPage(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-doc-life-'));
 t.after(async()=>{await ctx.close();await rm(dir,{recursive:true,force:true});});
 const html=`<div>AVPM | DIVI | Fictional provider</div><button id="logout">Logout</button><input aria-label="What can I help you find?" oninput="search(this)">
 <table id="candidate" hidden><tr><td>ALPHA EXAMPLE (000123)</td></tr></table><table id="forms" hidden><tr><td><button>Undock Progress Note Printout</button></td><td onclick="openForm()">Progress Note Printout</td></tr></table>
 <script>function search(el){const form=el.value==='Progress Note Printout';forms.hidden=!form;candidate.hidden=!el.value||form;if(el.value&&window.changeSearch)el.value='changed';}
 function openForm(){location.hash='/form/printout';forms.hidden=true;document.body.insertAdjacentHTML('beforeend',
 '<form><button type="button" id="nxSubmitButton_FIXTURE_PROCESS">Process</button><button type="button" onclick="localStorage.discards=1">Discard</button><input id="clinic-default" type="checkbox" checked><input id="radio-default" type="radio" name="radio" checked><input id="radio-other" type="radio" name="radio"><select id="site"><option value="1" selected>First</option><option value="2">Second</option></select></form>');}</script>`;
 await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await anchor.goto(origin+'/#/home');await anchor.evaluate(()=>sessionStorage.setItem('fixture_auth','synthetic-session'));
 const r=new Runner(dir);Object.assign(r,{browser,ctx,page:anchor,headless:true,auth:{cfg:{reuse_session:true,headless:true},vault:{save:async(kind,value)=>{saves.push({kind,value});if(cacheFault)throw Error('cache unavailable');}}},canAutoSignIn:async()=>false});
 let opens=0,releases=0,cacheFault=false;const saves=[],tasks=[],markers=[],acquire=r.acquireTaskPage.bind(r);
 r.open=async()=>{opens++;return {state:'ready'};};r.close=async()=>{throw Error('Document workflow must not close its authenticated browser.');};
 r.acquireTaskPage=async options=>{const task=await acquire(options);tasks.push(task.page);markers.push(await task.page.evaluate(()=>sessionStorage.getItem('fixture_auth')));return {...task,release:async opts=>{releases++;await task.release(opts);}};};
 const run=(v={action:'lookup',query:'123'})=>documents(r,validateDocuments(v),randomUUID(),dir,()=>{});
 return {browser,ctx,anchor,r,dir,saves,tasks,markers,run,counts:()=>({opens,releases}),failCache:()=>{cacheFault=true;}};
}

test('lookup and needs-selection returns checkpoint authentication without rewriting unchanged state',async t=>{
 const f=await fixture(t),first=await f.run(),second=await f.run({action:'index',query:'OTHER PERSON'});
 assert.equal(first.candidates.length,1);assert.equal(second.state,'needs_selection');assert.equal(second.identity_verified,false);assert.equal(JSON.parse(await readFile(second.source_file,'utf8')).state,'needs_selection');
 assert.deepEqual(f.counts(),{opens:2,releases:2});assert.equal(f.tasks.length,2);assert.notEqual(f.tasks[0],f.tasks[1]);assert.ok(f.tasks.every(p=>p.isClosed()));assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.r.page,f.anchor);assert.equal(f.r.ctx,f.ctx);assert.equal(f.r.browser,f.browser);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);assert.equal(await f.anchor.locator('input').inputValue(),'');assert.equal(await f.anchor.evaluate(()=>sessionStorage.getItem('fixture_auth')),'synthetic-session');assert.deepEqual(f.markers,['synthetic-session','synthetic-session']);assert.equal(f.saves.filter(s=>s.kind==='session').length,1);assert.equal(f.r.authStats.session_unchanged,1);assert.deepEqual(f.saves.at(-1).value,f.r.auth.session);
});

test('an altered search stays open for review and cannot checkpoint authentication',async t=>{
 const f=await fixture(t),acquire=f.r.acquireTaskPage;f.r.acquireTaskPage=async options=>{const task=await acquire(options);await task.page.evaluate(()=>window.changeSearch=true);return task;};
 await assert.rejects(f.run(),{code:'WORKER_REVIEW_REQUIRED',worker_review_required:true});assert.deepEqual(f.counts(),{opens:1,releases:1});assert.equal(f.tasks[0].isClosed(),false);assert.equal(f.anchor.isClosed(),false);assert.equal(f.r.page,f.tasks[0]);assert.equal(f.r.busy,false);assert.equal(f.saves.length,0);assert.equal(await f.r.page.locator('input').inputValue(),'changed');
});

test('verified token rotation seeds the next task while a later anchor refresh takes precedence',async t=>{
 const f=await fixture(t),acquire=f.r.acquireTaskPage;let first=true;
 f.r.acquireTaskPage=async options=>{const task=await acquire(options);if(first){first=false;await task.page.evaluate(()=>sessionStorage.setItem('fixture_auth','verified-rotation'));}return task;};
 await f.run();await f.run();assert.deepEqual(f.markers,['synthetic-session','verified-rotation']);assert.equal(await f.anchor.evaluate(()=>sessionStorage.getItem('fixture_auth')),'synthetic-session');
 await f.anchor.evaluate(()=>sessionStorage.setItem('fixture_auth','newer-anchor-token'));await f.run();assert.equal(f.markers.at(-1),'newer-anchor-token');assert.ok(f.tasks.every(p=>p.isClosed()));assert.equal(f.r.page,f.anchor);assert.equal(f.saves.filter(s=>s.kind==='session').length,2);assert.equal(f.r.authStats.session_unchanged,1);assert.deepEqual(f.saves.at(-1).value.session_storage[origin],[['fixture_auth','newer-anchor-token']]);
});

test('cache failures cannot invalidate a completed document result or close the authenticated context',async t=>{
 const f=await fixture(t);f.failCache();const result=await f.run();assert.equal(result.candidates.length,1);assert.ok(await readFile(result.source_file));assert.equal(f.r.page,f.anchor);assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);assert.deepEqual(f.counts(),{opens:1,releases:1});
});

test('a recognized stale report cannot block a fresh document page or change its preserved filters',async t=>{
 const f=await fixture(t);await f.anchor.goto(origin+'/#/form/report');await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_USER_Report133">Process</button><input id="draft" value="PRESERVED_REPORT_FILTER">'));
 const result=await f.run();assert.equal(result.candidates.length,1);assert.equal(f.anchor.url(),origin+'/#/form/report');assert.equal(await f.anchor.locator('#draft').inputValue(),'PRESERVED_REPORT_FILTER');assert.deepEqual(f.counts(),{opens:1,releases:1});assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.r.page,f.anchor);
 await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button id="nxSubmitButton_USER_Report170">Other report</button>'));
 await assert.rejects(f.run(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(f.counts(),{opens:1,releases:1});assert.equal(await f.anchor.locator('#draft').inputValue(),'PRESERVED_REPORT_FILTER');
});

test('a sign-in redirect stays open and cannot overwrite the previously saved session',async t=>{
 const f=await fixture(t);await f.run();const before=f.saves.length,acquire=f.r.acquireTaskPage;
 f.r.acquireTaskPage=async options=>{const task=await acquire(options);await task.page.evaluate(()=>sessionStorage.setItem('fixture_auth','unverified-rotation'));await task.page.goto('https://login.microsoftonline.com/fictional');return task;};
 await assert.rejects(f.run(),{code:'WORKER_REVIEW_REQUIRED',worker_review_required:true});assert.equal(f.saves.length,before);assert.equal(f.r.page,f.tasks[1]);assert.deepEqual(f.ctx.pages(),[f.anchor,f.tasks[1]]);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);
 assert.equal(await f.r.recoverSerialTaskHome(()=>true),false);
 await f.tasks[1].close();assert.equal(await f.r.recoverSerialTaskHome(()=>true),true);assert.equal(f.r.page,f.anchor);
 f.r.acquireTaskPage=acquire;await f.run();assert.equal(f.markers.at(-1),'synthetic-session');
});

test('pre-existing forms and failed sign-in preflight never acquire, save, discard or close user work',async t=>{
 const f=await fixture(t);await f.anchor.goto(origin+'/#/form/unowned');await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button>Discard</button><input id="draft" value="UNSAVED_SYNTHETIC">'));
 await assert.rejects(f.run(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(f.counts(),{opens:0,releases:0});assert.equal(await f.anchor.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(f.saves.length,0);assert.equal(f.tasks.length,0);assert.equal(f.anchor.isClosed(),false);
 await f.anchor.goto(origin+'/#/home');await f.anchor.reload();f.r.status=async()=>({state:'sign_in_required'});await assert.rejects(f.run(),e=>e.code==='SIGN_IN_REQUIRED');assert.deepEqual(f.counts(),{opens:1,releases:0});assert.equal(f.tasks.length,0);assert.equal(f.saves.length,0);assert.equal(f.r.page,f.anchor);assert.equal(f.browser.isConnected(),true);
});

test('document discovery releases a proven form without Discard and retains changed surfaces with the saved result',async t=>{
 for(const mode of ['normal','checkbox','radio','select','verification','replacement submit','replacement discard','popup','same-origin redirect'])await t.test(mode,async t=>{
  const f=await fixture(t),acquire=f.r.acquireTaskPage;
  f.r.acquireTaskPage=async options=>{
   const task=await acquire(options);
   return {...task,release:async opts=>{
    const popup=mode==='popup'?task.page.waitForEvent('popup',{timeout:5000}):null;
    await task.page.evaluate(mode=>{
     if(mode==='checkbox')document.querySelector('#clinic-default').checked=false;
     if(mode==='radio')document.querySelector('#radio-other').checked=true;
     if(mode==='select')document.querySelector('#site').value='2';
     if(mode==='verification')document.body.insertAdjacentHTML('beforeend','<div role="alertdialog"><input autocomplete="one-time-code"></div>');
     if(mode==='replacement submit'||mode==='replacement discard'){
      const control=document.querySelector(mode==='replacement submit'?'#nxSubmitButton_FIXTURE_PROCESS':'form button:nth-child(2)');control.replaceWith(control.cloneNode(true));
     }
     if(mode==='popup')window.open('/unknown-popup');
     if(mode==='same-origin redirect')location.hash='/unexpected';
    },mode);
    if(popup)await popup;
    await task.release(opts);
   }};
  };
  const result=await f.run({action:'discover',form:'Progress Note Printout'}),bytes=await readFile(result.source_file);
  assert.equal(result.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(await f.anchor.evaluate(()=>localStorage.discards||null),null);
  assert.equal(f.tasks[0].isClosed(),mode==='normal');
  assert.equal(result.review_required,mode==='normal'?undefined:true);
  assert.equal(f.saves.length,mode==='normal'?1:0);
  assert.equal(f.anchor.isClosed(),false);
  if(mode==='popup')assert.equal(f.ctx.pages().length,3);
 });
});

test('discovery whose bound form leaves before capture preserves the task without publishing evidence',async t=>{
 const f=await fixture(t),acquire=f.r.acquireTaskPage,id=randomUUID();let checks=0;
 f.r.acquireTaskPage=async options=>{
  const task=await acquire(options);
  return {...task,captureClear:async proof=>{
   if(proof.formProof&&++checks===2)await task.page.evaluate(()=>{document.querySelector('form').remove();location.hash='/home';});
   return task.captureClear(proof);
  }};
 };
 await assert.rejects(documents(f.r,validateDocuments({action:'discover',form:'Progress Note Printout'}),id,f.dir,()=>{}),{code:'WORKER_REVIEW_REQUIRED'});
 await assert.rejects(readFile(path.join(f.dir,`${id}.json`)),{code:'ENOENT'});
 assert.equal(checks,2);assert.equal(f.tasks[0].isClosed(),false);assert.equal(f.r.taskReviewOrigin.serial,true);
});

test('serial chart release accepts owned All Episodes and retains late edits at Home or on the chart',async t=>{
 for(const mode of ['normal','home edit','chart edit','redirect home replacement','closed authority'])await t.test(mode,async t=>{
  const f=await fixture(t),task=await f.r.acquireTaskPage({documentTask:true}),p=task.page;
  await p.evaluate(({mode,href})=>{
   if(mode!=='home edit')location.hash=new URL(href).hash;
   document.body.insertAdjacentHTML('beforeend','<select aria-label="Header Episode"><option value="first" selected>First Episode</option><option value="all">All Episodes</option></select>');
   if(mode.endsWith('edit'))document.body.insertAdjacentHTML('beforeend','<textarea>Synthetic unsaved work</textarea>');
  },{mode,href:DOCUMENT_CHART_URL});
  const element=await p.getByRole('combobox',{name:'Header Episode'}).elementHandle(),value=await element.selectOption({label:'All Episodes'});
  if(mode==='redirect home replacement')await p.reload();
  if(mode==='closed authority')await p.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<textarea>Synthetic unsaved work</textarea>'));
  const release=()=>task.release({ownedInputs:[{element,value}]});
  if(mode==='normal')await release();else await assert.rejects(release,{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(p.isClosed(),mode==='normal');
  if(mode==='normal')return;
  if(mode.endsWith('edit'))assert.equal(await p.locator('textarea').inputValue(),'Synthetic unsaved work');
  assert.equal(await f.r.recoverSerialTaskHome(()=>true),false);
  await p.goto(HOME_URL);await p.reload();
  if(mode==='closed authority'){
   let checks=0;assert.equal(await f.r.recoverSerialTaskHome(()=>++checks<4),false);assert.equal(p.isClosed(),false);
  }
  assert.equal(await f.r.recoverSerialTaskHome(()=>true),true);
  assert.equal(p.isClosed(),true);assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.r.page,f.anchor);
 });
});

test('serial release preserves a native verification prompt until attended review',async t=>{
 const f=await fixture(t),task=await f.r.acquireTaskPage({documentTask:true}),p=task.page;
 const waiting=p.waitForEvent('dialog',{timeout:3000});let answered=false;
 const response=p.evaluate(()=>confirm('Synthetic verification')).then(()=>{answered=true;});response.catch(()=>{});
 const dialog=await waiting;
 try{
  await assert.rejects(task.release(),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(p.isClosed(),false);assert.equal(answered,false);assert.equal(f.saves.length,0);
 }finally{await dialog.dismiss();await response;}
 assert.equal(await f.r.recoverSerialTaskHome(()=>true),true);assert.equal(p.isClosed(),true);assert.equal(f.r.page,f.anchor);
});

test('serial acquire and release retain every original viewer across loss and late registration',async t=>{
 const url=viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic=serial';
 for(const mode of ['closed','omitted','late'])await t.test(mode,async t=>{
  const f=await fixture(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const journal=workerReviewJournal({store,runner:f.r}),id=randomUUID();
  store.save({id,filters:validateDocuments({action:'lookup',query:'123'}),state:'running',attempts:1,last_started_at:new Date().toISOString()});
  const checkpoint=journal.beginSerial(id),task=await f.r.acquireTaskPage({documentTask:true}),p=task.page;
  await p.evaluate(({url,mode})=>{
   const process=document.createElement('button');process.textContent='Process';document.body.append(process);
   process.onclick=()=>{if(mode==='late')window.deliver=()=>window.open(url);else window.open(url);};
  },{url,mode});
  const guard=watchReportViewer(f.r,p,'patient-documents',HOME_BLOCKERS);
  const pages=f.ctx.pages.bind(f.ctx);
  let viewer;
  if(mode==='late'){
   const element=await p.getByRole('button',{name:'Process'}).elementHandle();
   assert.equal(await guard.process(element),true);await element.dispose();
  }else{
   viewer=await openPrintoutViewer(p,{timeout:5000,viewerGuard:guard});
   if(mode==='closed')await viewer.close();
   else f.ctx.pages=()=>pages().filter(page=>page!==viewer);
  }
  assert.equal(await guard.finish({preserve:true}),false);
  const release=mode==='late'?{preserveSurface:true}:undefined;
  await assert.rejects(task.release(release),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(journal.finishSerial(checkpoint,f.r.taskReviewOrigin),true);
  try{
   if(mode==='late'){
    assert.equal(journal.liveSerial(),checkpoint);
    const pending=p.waitForEvent('popup',{timeout:5000});
    await p.evaluate(()=>window.deliver());
    viewer=await pending;
   }else assert.ok(f.r.taskReviewOrigin.pages.includes(viewer));
   assert.equal(originalViewerPages(f.r,f.ctx).has(viewer),true);
   const recorded=journal.serialSurface();
   assert.ok(recorded.checkpoint.pages.includes(viewer));
   assert.equal(journal.liveSerial(),null);
   assert.equal(recorded.reviewable,mode!=='omitted');
   assert.equal(journal.inspect().lost.length,1);
   assert.equal(await f.r.recoverSerialTaskHome(()=>true),false);
   assert.equal(p.isClosed(),false);
   assert.equal(viewer.isClosed(),mode==='closed');
  }finally{f.ctx.pages=pages;}
 });
});
