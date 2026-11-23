import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Runner,ReportError,origin,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {documents,validateDocuments} from './documents.mjs';

const spec=reportById('progress-note-status'),vo='https://lasapcnx.netsmartcloud.com';
const filters={report:spec.id,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
const csv='"Progress Note Status Report"\r\n"Patient ID","Patient Name","Date of Service","Status"\r\n"00123","Fictional Person","10/01/2026","Final"\r\n';
const auth='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';
const home=auth+`<input aria-label="What can I help you find?" oninput="candidate.hidden=!['123','456'].includes(this.value);candidate.querySelector('td').textContent=this.value==='123'?'ALPHA EXAMPLE (000123)':'BETA EXAMPLE (000456)'"><table hidden id="candidate"><tr><td>ALPHA EXAMPLE (000123)</td></tr></table><div role="row"><button>Undock ${spec.form}</button><span onclick="window.form()">${spec.form}</span></div>`;
const form=auth+`<button onclick="window.home()">Discard</button><button id="nxSubmitButton_${spec.form_id}" onclick="window.run()">Process</button><button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div><div role="option" class="ui-state-highlight">${programs[0]}</div><input aria-label="PATID [Leave Blank to Select All] search"><input aria-label="Start Date date"><input aria-label="End Date date"><button>Select Program(s) [Leave Blank to Select All] Clear</button><button>Select Program(s) [Leave Blank to Select All] All</button>`;
const dialog=`<div role="alertdialog" aria-label="Form Return"><p>${spec.form} has completed. Do you wish to return to form?</p><button onclick="window.form()">Yes</button></div>`;
const main=`<script>window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};window.form=()=>{location.hash='/form/report';document.body.innerHTML=${JSON.stringify(form)}};window.run=()=>{document.body.innerHTML=${JSON.stringify(dialog)};window.open('${vo}/AvatarNX-ReportViewer/View.aspx?synthetic')};onload=home;</script>`;
const controls='<button onclick="document.querySelector(\'#options\').hidden=false">Export</button><iframe id="report_iframe" src="/heading"></iframe><div id="options" hidden><select id="FormatOptions"><option>Separated Values (CSV)</option></select><input id="Delimiter"><input id="Separator"><label><input type="radio">Isolate Page/Report Sections</label><label><input type="radio">Isolate Group Sections</label><label><input type="checkbox">Preserve Date Formatting</label><label><input type="checkbox">Preserve Number Formatting</label><button onclick="location.href=\'/download\'">Ok</button></div>';

async function fixture(t,{homeDelay=0,parallel=false,holdControls,retainQuery=false}={}){
 const browser=await chromium.launch({channel:'chrome',headless:true}),ctx=await browser.newContext({acceptDownloads:true});t.after(()=>browser.close());
 const routeHandler=async route=>{
  const u=new URL(route.request().url());
  if(u.pathname==='/controls')await holdControls?.();
  if(u.pathname==='/download')return route.fulfill({contentType:'text/csv',headers:{'Content-Disposition':'attachment; filename="synthetic.csv"'},body:csv});
  const app=homeDelay?main.replace('location.hash=\'/home\';document.body.innerHTML=',`location.hash='/home';document.body.innerHTML='<p>Loading</p>';setTimeout(()=>document.body.innerHTML=`).replace('};window.form=',`,${homeDelay})};window.form=`):main;
  const retained=retainQuery?`<script>
    const drawHome=window.home,drawForm=window.form;let originalSearch;
    window.form=()=>{originalSearch=document.querySelector('input[aria-label="What can I help you find?"]')||originalSearch;drawForm();};
    window.home=()=>{drawHome();if(originalSearch)document.querySelector('input[aria-label="What can I help you find?"]').replaceWith(originalSearch);};
  </script>`:'';
  return route.fulfill({contentType:'text/html',body:u.origin===origin?app+retained:u.pathname==='/controls'?controls:u.pathname==='/heading'?'<p>Date Range: 10/01/2026 - 10/02/2026</p>':'<iframe id="Viewer" src="/controls"></iframe>'});
 };
 await ctx.route('**/*',routeHandler);
 if(parallel){const create=browser.newContext.bind(browser);browser.newContext=async options=>{const c=await create(options);await c.route('**/*',routeHandler);return c;};}
 const p=await ctx.newPage();await p.goto(origin+'/#/home');await p.getByRole('button',{name:'Logout',exact:true}).waitFor();
 let saves=0,closes=0;
 const r=new Runner(await mkdtemp(path.join(os.tmpdir(),'pcnx-home-')));Object.assign(r,{ctx,page:p,browser,headless:true,auth:{saved:false,cfg:{reuse_session:true},vault:{save:async()=>{saves++;}}}});
 if(parallel)r.pw={chromium:{launch:async()=>browser}};
 const close=r.close.bind(r);r.close=async()=>{closes++;await close();};
 return {r,p,ctx,counts:()=>({saves,closes})};
}

async function waitForFixture(condition,stage){
 const deadline=Date.now()+45000;
 while(!condition()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,15));
 assert.ok(condition(),stage);
}
test('a live report export overlaps a patient read with independently verified saved results',async t=>{
 let unblock,atViewer=false;const gate=new Promise(r=>unblock=r);
 const f=await fixture(t,{parallel:true,holdControls:async()=>{atViewer=true;await gate;}}),store=new Store(':memory:'),workers=new BrowserWorkers(f.r,2),q=new Queue(store,f.r,f.r.dir,null,{workers});
 t.after(async()=>{unblock();q.closing=true;try{await waitForFixture(()=>!q.busy,'queue did not drain');}finally{await workers.close();store.close();}});
 q.documents=(v,id,update,r)=>documents(r,v,id,f.r.dir,update,store);
 const report=q.submit(filters);await waitForFixture(()=>atViewer,'report did not reach the synthetic viewer');
 const lookup=q.submit(validateDocuments({action:'lookup',query:'123'}));
 const read=await q.wait(lookup.id,{timeoutMs:45000});assert.equal(read.state,'complete');assert.equal(read.result.candidates[0].patid,'123');assert.equal(store.job(report.id).state,'running');await waitForFixture(()=>workers.active.size===1,'lookup context did not close');
 unblock();const exported=await q.wait(report.id);assert.equal(exported.state,'complete');assert.equal(exported.result.records,1);assert.equal(await readFile(path.join(f.r.dir,exported.result.name),'utf8'),csv);
 await waitForFixture(()=>!q.busy,'export did not drain');assert.equal(q.paused,false);assert.equal(f.r.browser.contexts().length,1);assert.ok(f.r.browser.contexts()[0]===f.ctx&&f.r.page===f.p);assert.equal((await f.r.status()).session_surface.at_home,true);
});
test('four jobs run together: two verified CSV downloads and two independent patient reads',async t=>{
 let unblock,n=0;const gate=new Promise(r=>unblock=r);
 const f=await fixture(t,{parallel:true,retainQuery:true,holdControls:async()=>{n++;await gate;}}),store=new Store(':memory:'),workers=new BrowserWorkers(f.r),q=new Queue(store,f.r,f.r.dir,null,{workers});
 t.after(async()=>{unblock();q.closing=true;try{await waitForFixture(()=>!q.busy,'queue did not drain');}finally{await workers.close();store.close();}});
 q.documents=(v,id,update,r)=>documents(r,v,id,f.r.dir,update,store);q.paused=true;
 const reports=[q.submit(filters),q.submit({...filters,programs:[programs[0]]})],reads=['123','456'].map(query=>q.submit(validateDocuments({action:'lookup',query})));
 q.paused=false;void q.pump();assert.equal(q.active.size,4);await waitForFixture(()=>n===2,'both reports did not reach their synthetic viewers');
 const read=await Promise.all(reads.map(j=>q.wait(j.id,{timeoutMs:45000})));assert.deepEqual(read.map(j=>j.state),['complete','complete']);assert.deepEqual(read.map(j=>j.result.candidates[0].patid),['123','456']);assert.ok(reports.every(j=>store.job(j.id).state==='running'));
 unblock();const downloaded=await Promise.all(reports.map(j=>q.wait(j.id,{timeoutMs:45000})));assert.ok(downloaded.every(j=>j.state==='complete'&&j.result.records===1));assert.notEqual(downloaded[0].result.name,downloaded[1].result.name);
 await waitForFixture(()=>!q.busy,'exports did not drain');for(const j of downloaded)assert.equal(await readFile(path.join(f.r.dir,j.result.name),'utf8'),csv);assert.equal(q.paused,false);assert.equal(f.r.browser.contexts().length,1);assert.ok(f.r.browser.contexts()[0]===f.ctx);
});

test('two complete CSV exports reuse one signed-in page and finish at Home without login routing',async t=>{
 const f=await fixture(t,{retainQuery:true}),unrelated=await f.ctx.newPage();await unrelated.goto('https://unrelated.example/');
 for(let n=0;n<2;n++){
  const timing={},result=await f.r.run(filters,`synthetic-${n}`,(message,metrics)=>Object.assign(timing,metrics));assert.equal(result.records,1);assert.equal(result.cleanup_warning,undefined);
  assert.deepEqual(Object.keys(timing).sort(),['report_cleanup_ms','report_connect_ms','report_download_ms','report_export_options_ms','report_filters_ms','report_render_ms','report_validate_ms']);assert.ok(Object.values(timing).every(v=>Number.isSafeInteger(v)&&v>=0));
  assert.equal(await readFile(path.join(f.r.dir,result.name),'utf8'),csv);assert.equal(f.r.page,f.p);assert.equal(f.p.isClosed(),false);
  assert.equal(await f.p.getByRole('textbox',{name:'What can I help you find?',exact:true}).inputValue(),spec.form);
  assert.equal((await f.r.status()).session_surface.at_home,true);assert.equal((await f.r.status()).state,'ready');assert.equal(f.ctx.pages().length,2);assert.ok(f.ctx.pages().includes(f.p)&&f.ctx.pages().includes(unrelated));
 }
 assert.deepEqual(f.counts(),{saves:1,closes:0});assert.equal(f.r.authStats.session_unchanged,1);assert.equal(f.r.authStats.report_page_reused,2);assert.equal(f.r.authStats.report_home_returns,2);
 assert.equal(f.r.authStats.task_pages,0);assert.equal(f.r.authStats.credential_fallback,0);assert.equal(f.r.authStats.browser_launches,0);
});

test('viewer timeout after Process preserves the original popup and requires review without replay',async t=>{
 const f=await fixture(t),store=new Store(':memory:'),q=new Queue(store,f.r,f.r.dir);t.after(()=>{q.closing=true;store.close();});
 const run=f.r.run.bind(f.r);let attempts=0;
 f.r.run=(v,id,update)=>run(v,id,message=>{update(message);if(message==='Waiting for report export controls'&&++attempts===1)throw Object.assign(new Error('Synthetic viewer timeout'),{name:'TimeoutError'});});
 const done=await q.wait(q.submit(filters).id);assert.equal(done.state,'failed');assert.equal(done.code,'WORKER_REVIEW_REQUIRED');
 assert.equal(done.attempts,1);assert.equal(attempts,1);assert.equal(q.paused,true);assert.deepEqual(store.snapshots(),[]);
 const [anchor,viewer]=f.ctx.pages();assert.equal(f.r.page,anchor);assert.equal(anchor,f.p);assert.equal(await viewer.opener(),anchor);
 assert.equal(await anchor.getByRole('alertdialog',{name:'Form Return',exact:true}).isVisible(),true);
 assert.equal(f.counts().closes,0);assert.equal(f.r.authStats.report_home_returns,0);assert.equal(f.r.authStats.task_pages,0);
});

test('existing report or clinical forms are preserved before acquiring the report page',async t=>{
 const f=await fixture(t);
 for(const body of [form,auth+'<button>Discard</button><button id="nxSubmitButton_clinical">Submit</button>']){
  await f.p.evaluate(body=>{location.hash='/form/existing';document.body.innerHTML=body;},body);
  await assert.rejects(f.r.run(filters,'blocked',()=>{}),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(await f.p.locator('body').innerHTML(),body);
 }
 assert.equal(f.counts().closes,0);assert.equal(f.r.authStats.report_page_reused,0);
});

test('changed clinical form or unmatched return dialog is never discarded by cleanup',async t=>{
 const f=await fixture(t);
 for(const body of [auth+'<button onclick="window.discarded=true">Discard</button><button id="nxSubmitButton_clinical">Submit</button>',dialog.replace(spec.form,'Unrelated form')]){
  await f.p.evaluate(()=>window.home());const task=await f.r.acquireReportPage(spec);
  await f.p.evaluate(body=>{location.hash='/form/changed';document.body.innerHTML=body;},body);
  await assert.rejects(task.release(),{code:'WORKER_REVIEW_REQUIRED',review_reason:'catalog_form_unverified'});
  assert.equal(await f.p.evaluate(()=>!!window.discarded),false);assert.equal(await f.p.locator('body').innerHTML(),body);assert.equal(f.p.isClosed(),false);
 }
});

test('expired authentication pauses instead of closing or repeatedly retrying the browser',async t=>{
 const f=await fixture(t),store=new Store(':memory:'),q=new Queue(store,f.r,f.r.dir);t.after(()=>{q.closing=true;store.close();});
 const run=f.r.run.bind(f.r);f.r.run=(v,id,update)=>run(v,id,message=>{update(message);if(message==='Opening report filters')throw new ReportError('SIGN_IN_REQUIRED','Synthetic expired session',409);});
 const done=await q.wait(q.submit(filters).id);assert.equal(done.state,'waiting_sign_in');assert.equal(done.attempts,1);assert.equal(q.paused,true);assert.equal(f.p.isClosed(),false);assert.equal(f.counts().closes,0);
});

test('session cache failure cannot turn a verified export into a duplicate retry',async t=>{
 const f=await fixture(t);f.r.auth.vault.save=async()=>{throw Error('Synthetic disk failure');};
 const result=await f.r.run(filters,'cache-failure',()=>{});assert.equal(result.records,1);assert.equal(result.cleanup_warning,undefined);assert.equal((await f.r.status()).session_surface.at_home,true);assert.equal(f.r.authStats.session_save_failed,1);
});

test('Home navigation waits for the authenticated controls after the URL changes',async t=>{
 const f=await fixture(t,{homeDelay:500}),result=await f.r.run(filters,'delayed-home',()=>{});
 assert.equal(result.cleanup_warning,undefined);assert.equal(f.r.authStats.report_home_returns,1);assert.equal(f.r.authStats.report_cleanup_failed,0);assert.equal((await f.r.status()).session_surface.at_home,true);
});
