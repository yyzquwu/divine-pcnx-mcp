// Own page (Dec 8 2026): a patient lookup and a Sage lookup (Admission Client Search) run on their warm worker window's own
// page (Runner.acquireTaskPage ownPage) instead of a new tab with its own sign-in; Sage lookups become pool reads while warm
// windows are on; a document task or Sage lookup that finds the main window not clean before opening anything waits.
// Real headless Chrome against synthetic fixture pages; the REAL Runner, BrowserWorkers, Queue, Store, documents and Sage code.
// Synthetic only: invented names (ALPHA EXAMPLE) and chart numbers (000999); no network, no patient data.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,ReportError,origin} from './report.mjs';
import {bootstrapTaskSession} from './auth.mjs';
import {BrowserWorkers,parallelRead,WARM_LOG} from './browser-workers.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {sageClientLookup} from './sage-client-search.mjs';
import {Store} from './store.mjs';
import {Queue,SAGE_WAIT_MESSAGE} from './queue.mjs';
import {holdPolicy,MAX_SURFACE_REQUEUES,HOLD_DEFAULTS,sageLookupLimit,escalateStarved} from './hold-policy.mjs';
import {jobTiming} from './job-timing.mjs';

WARM_LOG.enabled=false;
const SAGE_HEADERS=['Info','Score','Name','ID','Date Of Birth','Social Security Number'];
// One synthetic PCNX: Home with the search box; a patient query shows two candidate rows; "Admission" shows the
// Admission (Outpatient) form row, which opens a read-only Client Search whose Cancel returns to Home.
// STUCK: the query also shows a Discard button (a form surface the lookup did not open). STICKY: rows never hide.
const PCNX=`<div>AVPM | DIVI | Fictional provider</div><button id="logout">Logout</button><main></main><script>
const main=document.querySelector('main');let sticky=false;
function home(){main.innerHTML='<input aria-label="What can I help you find?" id="homeSearch"><table><tbody id="rows"></tbody></table>';
 homeSearch.oninput=()=>{const v=homeSearch.value;if(v==='STICKY')sticky=true;if(!v&&sticky)return;rows.innerHTML='';if(!v)return;
  if(v==='Admission'){rows.innerHTML='<tr><td><button>Undock Admission (Outpatient)</button></td><td>Admission (Outpatient)</td></tr>';rows.querySelectorAll('td')[1].onclick=openSearch;return;}
  rows.innerHTML='<tr><td>ALPHA EXAMPLE (000999)</td></tr><tr><td>BETA EXAMPLE (000998)</td></tr>';
  if(v==='STUCK')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');};}
function openSearch(){main.innerHTML='<h4>Opening: Admission (Outpatient) [Read-only]</h4><h4>Client Search</h4><label>Last Name<input id="last"></label><label>First Name<input id="first"></label><label>Date of Birth<input id="dob"></label><button id="nx-admission-search-search">Search</button><table id="grid"><thead><tr>'+${JSON.stringify(SAGE_HEADERS)}.map(s=>'<th>'+s+'</th>').join('')+'</tr></thead><tbody><tr><td colspan="6"></td></tr></tbody></table><button id="nx-admission-search-cancel">Cancel</button>';
 document.querySelector('#nx-admission-search-search').onclick=async()=>{const r=await fetch('/clientSearch',{method:'POST',body:JSON.stringify({last_name:last.value,first_name:first.value,dob:dob.value})});await r.json();
  document.querySelector('#grid tbody').innerHTML='<tr><td>Info</td><td>100</td><td>EXAMPLE,ALPHA</td><td>000999</td><td>01/02/2000</td><td>synthetic</td></tr>';};
 document.querySelector('#nx-admission-search-cancel').onclick=()=>{if(last.value==='Elsewhere'){location.hash='#/other';home();}else home();};}
home();</script>`;
const LOOKUP=q=>validateDocuments({action:'lookup',query:q});
const SAGE=(first='Alpha',last='Example')=>validateDocuments({action:'sage_lookup',last_name:last,first_name:first,dob:'2000-01-02'});

// The main window, a pool of worker windows (warm on or off) and a real Queue. Counts: routing calls (every sign-in routing,
// worker startup and task tab), pages created in worker contexts, worker contexts.
async function world(t,{warm=true,limit=2,pool=true,sage}={}){
  const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true}),dir=await mkdtemp(path.join(os.tmpdir(),'own-page-'));
  const route=async r=>{const u=new URL(r.request().url());if(u.pathname==='/clientSearch')return r.fulfill({contentType:'application/json',body:'{"done":true}'});return r.fulfill({contentType:'text/html',body:PCNX});};
  const ctx=await browser.newContext();await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const n={routes:0,workerPages:0,workerContexts:0};
  const routing=async(...a)=>{n.routes++;return bootstrapTaskSession(...a);};
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}},{bootstrapTaskSession:routing});
  Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:true},vault:{save:async()=>{}}}});owner.open=async()=>owner.status();
  const newContext=browser.newContext.bind(browser);
  browser.newContext=async o=>{const c=await newContext(o);n.workerContexts++;c.on('page',()=>n.workerPages++);await c.route('**/*',route);return c;};
  const workers=pool?new BrowserWorkers(owner,limit,{autoClose:false,warm:warm?{}:false}):null;
  const store=new Store(':memory:'),q=new Queue(store,owner,dir,async()=>({}),{workers,alerts:{},policy:holdPolicy({auto_close_harmless_windows:false,...(sage===undefined?{}:{sage_lookup_parallel:sage})})});
  const hooks={before:null,tasks:[]},wrapped=new WeakSet();
  q.documents=async(v,id,update,r=owner)=>{
    if(r!==owner&&!wrapped.has(r)){wrapped.add(r);const acquire=r.acquireTaskPage.bind(r);r.acquireTaskPage=async o=>{if(hooks.before)await hooks.before(r,v);const anchor=r.page,task=await acquire(o);hooks.tasks.push({options:o,own:task.page===anchor,window:r});return task;};}
    return documents(r,v,id,dir,update,store);
  };
  t.after(async()=>{q.closing=true;for(let i=0;i<100&&q.busy;i++)await new Promise(r=>setTimeout(r,20));try{await workers?.close();}catch{}store.close();await ctx.close().catch(()=>{});await releaseBrowser(browser);});
  const run=async filters=>{const j=q.submit(filters,0,{coalesce:false});await q.pump();return q.wait(j.id,{timeoutMs:60000});};
  return {browser,dir,owner,page,workers,q,store,n,hooks,run};
}
const searchValue=r=>r.page.getByRole('textbox',{name:'What can I help you find?',exact:true}).inputValue();

// ---- parallelRead and the switch ---------------------------------------------------------------------------------------
test('parallelRead: a Sage lookup is a pool read only with {warm:true}; every one-argument call answers as before',()=>{
  const sage=SAGE(),lookup=LOOKUP('ALPHA EXAMPLE');
  assert.equal(parallelRead(sage),false);assert.equal(parallelRead(sage,{warm:false}),false);assert.equal(parallelRead(sage,null),false);assert.equal(parallelRead(sage,{warm:'yes'}),false);
  assert.equal(parallelRead(sage,{warm:true}),true);
  for(const o of [undefined,{warm:true},{warm:false}])assert.equal(parallelRead(lookup,o),true);
  for(const o of [undefined,{warm:true}]){assert.equal(parallelRead({report:'historical-eligibility'},o),false);assert.equal(parallelRead(null,o),false);assert.equal(parallelRead({report:'report-discovery'},o),false);}
  assert.equal(jobTiming({task_own_page:true}).task_own_page,true);assert.equal(jobTiming({task_own_page:'true'}).task_own_page,undefined);
});
test('ownPageAllowed: only a pool window opened with warm windows on, while they are still on',async t=>{
  const w=await world(t,{warm:true});
  assert.equal(w.owner.ownPageAllowed(),false,'the main runner never');
  const r=await w.workers.acquire('a');assert.equal(r.ownPageAllowed(),true);
  w.workers.setWarm(false);assert.equal(r.ownPageAllowed(),false,'switched off at run time');
  w.workers.setWarm({});assert.equal(r.ownPageAllowed(),true);
  await w.workers.release('a');
  w.workers.setWarm(false);const s=await w.workers.acquire('b');w.workers.setWarm({});
  assert.equal(s.warm,undefined);assert.equal(s.ownPageAllowed(),false,'a window opened while off stays on the tab path');
  await w.workers.release('b');
});

// ---- B. own page on a warm pool window ----------------------------------------------------------------------------------
test('B | lookup and Sage lookup run on the window\'s own page: no new tab, no task routing; the window is parked and reused',async t=>{
  const w=await world(t,{warm:true,limit:1});
  const a=await w.run(LOOKUP('ALPHA EXAMPLE'));
  assert.equal(a.state,'complete',JSON.stringify(a));
  assert.equal(a.performance.task_own_page,true);assert.equal(a.performance.worker_reused,false);assert.ok(Number.isSafeInteger(a.performance.task_page_ms));
  assert.deepEqual(a.result.candidates.map(c=>c.patid),['999','998']);
  assert.equal(w.n.workerContexts,1);assert.equal(w.n.workerPages,1,'only the window\'s own page');assert.equal(w.n.routes,1,'only the window\'s own startup routing');
  assert.equal(w.workers.parked.length,1);const r=w.workers.parked[0].r;
  assert.equal(await searchValue(r),'','the lookup cleared the search text it typed');
  assert.deepEqual(w.hooks.tasks.map(x=>[x.options.ownPage,x.own]),[[true,true]]);
  const b=await w.run(SAGE());
  assert.equal(b.state,'complete',JSON.stringify(b));assert.equal(b.performance.worker_reused,true);assert.equal(b.performance.task_own_page,true);
  assert.equal(b.result.identity_match.status,'unique_name_dob_match');assert.equal(b.result.identity_match.source_patid,'000999');
  const c=await w.run(LOOKUP('BETA EXAMPLE'));
  assert.equal(c.state,'complete');assert.equal(c.performance.worker_reused,true);assert.equal(c.performance.task_own_page,true);
  assert.equal(w.n.workerContexts,1);assert.equal(w.n.workerPages,1);assert.equal(w.n.routes,1);
  assert.equal(w.hooks.tasks.every(x=>x.own&&x.window===r),true);
  assert.equal(w.owner.authStats.task_pages,0,'the main runner opened no task tab');assert.equal(w.q.paused,false);
  assert.equal(w.workers.status().warm.reused,2);
});
test('B | Sage lookups are pool reads with warm windows on: two run at once in two windows (sage_lookup_parallel 2), beside a patient lookup',async t=>{
  const w=await world(t,{warm:true,limit:2,sage:2});
  const jobs=[w.q.submit(SAGE('Alpha'),0,{coalesce:false}),w.q.submit(SAGE('Alpha Middle'),0,{coalesce:false})];await w.q.pump();
  const done=await Promise.all(jobs.map(j=>w.q.wait(j.id,{timeoutMs:60000})));
  for(const j of done){assert.equal(j.state,'complete',JSON.stringify(j));assert.ok(Number.isSafeInteger(j.performance.worker_acquire_ms),'ran in a worker window');assert.equal(j.performance.task_own_page,true);}
  assert.equal(w.n.workerContexts,2,'they ran at the same time');assert.equal(w.owner.authStats.task_pages,0);
  const lookups=await Promise.all([w.run(LOOKUP('ALPHA EXAMPLE')),w.run(SAGE())]);
  for(const j of lookups){assert.equal(j.state,'complete');assert.equal(j.performance.worker_reused,true);}
  assert.equal(w.n.workerContexts,2);assert.equal(w.n.routes,2);
});

// ---- B. refusals, each separately ----------------------------------------------------------------------------------------
const REFUSALS={
  second_page:async r=>{const p=await r.ctx.newPage();await p.goto(origin+'/#/home');},
  dialog:async r=>{await r.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Synthetic prompt</div>'));},
  signed_out:async r=>{await r.page.evaluate(()=>document.querySelector('#logout').remove());}
};
for(const [name,inject] of Object.entries(REFUSALS))for(const kind of ['lookup','sage'])test(`B | refused (${name}, ${kind}): WORKER_REVIEW_REQUIRED, nothing opened, the window is kept as a local out, the queue is not paused`,async t=>{
  const w=await world(t,{warm:true,limit:2});
  const warmup=await w.run(LOOKUP('ALPHA EXAMPLE'));assert.equal(warmup.state,'complete');
  const pagesBefore=w.n.workerPages+(name==='second_page'?1:0),routesBefore=w.n.routes;
  let window=null;w.hooks.before=async(r)=>{window=r;await inject(r);};
  const j=await w.run(kind==='lookup'?LOOKUP('BETA EXAMPLE'):SAGE());
  assert.equal(j.state,'failed');assert.equal(j.code,'WORKER_REVIEW_REQUIRED',JSON.stringify(j));
  assert.equal(w.hooks.tasks.length,1,'only the warm-up got a task page');
  assert.equal(w.n.workerPages,pagesBefore,'no task tab was opened');assert.equal(w.n.routes,routesBefore,'no routing');
  assert.equal(window.page.isClosed(),false);assert.equal(w.workers.held.size,1);assert.equal(w.workers.outsLocal(),true);
  assert.equal(w.q.paused,false);assert.equal(w.store.queueHold(),null);assert.equal(w.q.workerHoldGlobal,false);
  assert.equal(j.worker_hold.scope,'worker');
});
test('B | release not back at Home: the job fails with the review code, the window is kept (not parked, not closed), the queue is not paused',async t=>{
  const w=await world(t,{warm:true,limit:2});
  const j=await w.run(LOOKUP('STUCK'));
  assert.equal(j.state,'failed');assert.equal(j.code,'WORKER_REVIEW_REQUIRED',JSON.stringify(j));
  assert.equal(w.workers.parked.length,0);assert.equal(w.workers.held.size,1);const r=[...w.workers.held.values()][0];
  assert.equal(r.page.isClosed(),false);assert.equal(await r.page.getByRole('button',{name:'Discard',exact:true}).isVisible(),true,'left exactly as it was');
  assert.equal(w.q.paused,false);assert.equal(w.store.queueHold(),null);assert.equal(j.worker_hold.scope,'worker');
  assert.equal(w.n.workerPages,1);
});
test('B | a Sage lookup whose Client Search does not return to Home: review code, window kept, queue not paused',async t=>{
  const w=await world(t,{warm:true,limit:2});
  const j=await w.run(SAGE('Alpha','Elsewhere'));
  assert.equal(j.state,'failed');assert.equal(j.code,'WORKER_REVIEW_REQUIRED',JSON.stringify(j));assert.match(j.message,/Search stopped: SAGE_SEARCH_CLEANUP_REQUIRED/);
  assert.equal(w.workers.parked.length,0);assert.equal(w.workers.held.size,1);const r=[...w.workers.held.values()][0];
  assert.equal(r.page.isClosed(),false);assert.equal(r.page.url(),origin+'/#/other','left exactly where it was');
  assert.equal(w.q.paused,false);assert.equal(w.store.queueHold(),null);assert.equal(j.worker_hold.scope,'worker');
});
test('B | a search that cannot be cleared keeps the window for review',async t=>{
  const w=await world(t,{warm:true,limit:2});
  w.hooks.before=async r=>{r.ctx.setDefaultTimeout(400);};
  const j=await w.run(LOOKUP('STICKY'));
  assert.equal(j.state,'failed');assert.equal(j.code,'WORKER_REVIEW_REQUIRED',JSON.stringify(j));
  assert.equal(w.workers.parked.length,0);assert.equal(w.workers.held.size,1);assert.equal(w.q.paused,false);
});

// ---- warm windows off: exactly as before ----------------------------------------------------------------------------------
test('switch off: a lookup opens its own tab and routes it; a Sage lookup is exclusive on the main runner with its own tab; results identical to switch on',async t=>{
  const off=await world(t,{warm:false,limit:2});
  const a=await off.run(LOOKUP('ALPHA EXAMPLE'));
  assert.equal(a.state,'complete');assert.equal('task_own_page' in a.performance,false);assert.equal('worker_reused' in a.performance,false);
  assert.equal(off.n.workerContexts,1);assert.equal(off.n.workerPages,2,'the window\'s page and the task tab');assert.equal(off.n.routes,2,'window startup and task tab');
  assert.deepEqual(off.hooks.tasks.map(x=>[x.options.ownPage,x.own]),[[true,false]],'asked, not honoured');
  const b=await off.run(SAGE());
  assert.equal(b.state,'complete');assert.equal('worker_acquire_ms' in b.performance,false,'not a pool job');assert.equal('task_own_page' in b.performance,false);
  assert.equal(off.n.workerContexts,1,'no worker window for it');assert.equal(off.owner.authStats.task_pages,1,'its own tab on the main runner');assert.equal(off.n.routes,3);
  const on=await world(t,{warm:true,limit:2});
  const a2=await on.run(LOOKUP('ALPHA EXAMPLE')),b2=await on.run(SAGE());
  assert.deepEqual(a2.result.candidates,a.result.candidates);assert.deepEqual(b2.result.identity_match,b.result.identity_match);assert.equal(b2.result.records,b.result.records);
});
test('no pool: a lookup and a Sage lookup run on the main runner with their own tab',async t=>{
  const w=await world(t,{pool:false});
  for(const f of [LOOKUP('ALPHA EXAMPLE'),SAGE()]){const j=await w.run(f);assert.equal(j.state,'complete');assert.equal('task_own_page' in j.performance,false);}
  assert.equal(w.owner.authStats.task_pages,2);assert.equal(w.owner.authStats.task_session_restored,2);
});

// ---- chart actions never ask for the own page ---------------------------------------------------------------------------
test('chart and printout actions never ask for ownPage; only lookup does',async()=>{
  const cases=[{action:'lookup',query:'ALPHA EXAMPLE'},{action:'index',patid:'999'},{action:'profile',patid:'999'},{action:'loc',patid:'999'},{action:'chart',patid:'999'},
    {action:'printout',patid:'999',form:'Progress Note Printout',start_date:'2026-01-01',end_date:'2026-01-31'},{action:'discover',form:'Progress Note Printout',patid:'999'},{action:'discover',form:'Patient Medications Printout'}];
  for(const c of cases){
    const seen=[],stop=new Error('stop after acquire');
    const r={preserveTaskReview:true,page:null,open:async()=>{},status:async()=>({state:'ready'}),guardReportForm:async()=>{},acquireTaskPage:async o=>{seen.push(o);throw stop;}};
    r.page={isClosed:()=>false,url:()=>origin+'/#/home'};
    await assert.rejects(documents(r,validateDocuments(c),randomUUID(),os.tmpdir(),()=>{}),e=>e===stop);
    assert.equal(seen.length,1);assert.equal(seen[0].ownPage===true,c.action==='lookup',c.action);
  }
  // document / documents resolve their saved index first; they reach the same call with their own action (never lookup).
});

// ---- A. main window not clean before the task opened anything: wait, never fail ----------------------------------------
const formOn=async page=>{await page.evaluate(()=>{location.hash='#/form/unknown';document.body.insertAdjacentHTML('beforeend','<button id="discard">Discard</button>');});};
const formOff=async page=>{await page.evaluate(()=>{document.querySelector('#discard')?.remove();location.hash='#/home';});};
for(const [label,opts,filters] of [['Sage lookups, warm windows off (exclusive)',{warm:false},()=>[SAGE('Alpha'),SAGE('Alpha Middle'),SAGE('Alpha Other')]],
  ['Sage lookups and lookups, no pool',{pool:false},()=>[SAGE('Alpha'),LOOKUP('ALPHA EXAMPLE'),SAGE('Alpha Middle')]]])
test(`A | ${label}: the main window shows a form; none fails, the queue holds once, all run after clean Home`,async t=>{
  const w=await world(t,opts);await formOn(w.page);
  const starts=[];const start=w.q.startHold.bind(w.q);w.q.startHold=(reason,o)=>{starts.push([reason,o?.code,o?.autoRelease]);return start(reason,o);};
  const jobs=filters().map(f=>w.q.submit(f,0,{coalesce:false}));await w.q.pump();
  for(let i=0;i<200&&w.q.busy;i++)await new Promise(r=>setTimeout(r,25));
  const mid=jobs.map(j=>w.store.job(j.id));
  assert.deepEqual(mid.map(j=>j.state),['queued','queued','queued'],JSON.stringify(mid.map(j=>[j.state,j.code,j.message])));
  assert.equal(mid[0].surface_requeues,1);assert.equal(mid[0].attempts,0,'a surface wait is not an attempt');
  assert.equal(w.q.paused,true);assert.equal(w.q.pauseReason,'report_review');assert.equal(w.q.holdAutoRelease,true);
  assert.deepEqual(starts,[['report_review','UNEXPECTED_OPEN_FORM',true]],'one hold');assert.equal(w.q.holdStats.surface_requeues,1);
  assert.equal(w.owner.authStats.task_pages,0,'nothing was opened');assert.equal(w.n.workerContexts,0,'no worker window was opened');
  await formOff(w.page);w.q.resume({reviewed:true});
  const done=await Promise.all(jobs.map(j=>w.q.wait(j.id,{timeoutMs:60000})));
  assert.deepEqual(done.map(j=>j.state),['complete','complete','complete'],JSON.stringify(done.map(j=>[j.state,j.code])));
  assert.equal(starts.length,1);assert.ok(MAX_SURFACE_REQUEUES>=1);
});
// With warm windows on, Sage lookups are pool reads: the pool's existing preparation check meets the main-window form first
// (browser-workers.mjs prepare, main_surface), with the same outcome: they wait under one auto-releasing review hold.
test('A | Sage lookups, warm windows on (pool reads): the main window shows a form; none fails, one hold, all run after clean Home',async t=>{
  const w=await world(t,{warm:true,limit:2});await formOn(w.page);
  const fresh=[];const start=w.q.startHold.bind(w.q);w.q.startHold=(reason,o)=>{if(w.q.pauseReason!==reason)fresh.push([reason,o?.code,o?.autoRelease]);return start(reason,o);};
  const jobs=[SAGE('Alpha'),SAGE('Alpha Middle'),SAGE('Alpha Other')].map(f=>w.q.submit(f,0,{coalesce:false}));await w.q.pump();
  for(let i=0;i<200&&w.q.busy;i++)await new Promise(r=>setTimeout(r,25));
  const mid=jobs.map(j=>w.store.job(j.id));
  assert.deepEqual(mid.map(j=>j.state),['queued','queued','queued'],JSON.stringify(mid.map(j=>[j.state,j.code,j.message])));
  assert.deepEqual(fresh,[['report_review','WORKER_REVIEW_REQUIRED',true]],'one hold');assert.equal(w.q.holdAutoRelease,true);
  assert.equal(w.n.workerContexts,0,'no worker window was opened');
  await formOff(w.page);w.q.resume({reviewed:true});
  const done=await Promise.all(jobs.map(j=>w.q.wait(j.id,{timeoutMs:60000})));
  assert.deepEqual(done.map(j=>j.state),['complete','complete','complete'],JSON.stringify(done.map(j=>[j.state,j.code])));
  assert.equal(done.every(j=>j.performance.task_own_page===true),true);
});
// Unit: which errors are marked. A pool window's pre-open error is not; an error once the task has its page is not.
for(const which of ['documents','sage'])test(`A | ${which}: only a main-runner error raised before the task opened anything is marked main_surface`,async()=>{
  const call=r=>which==='documents'?documents(r,LOOKUP('ALPHA EXAMPLE'),randomUUID(),os.tmpdir(),()=>{}):sageClientLookup(r,SAGE(),randomUUID(),os.tmpdir(),()=>{});
  const page={isClosed:()=>false,url:()=>origin+'/#/home'};
  const surface=()=>new ReportError('UNEXPECTED_OPEN_FORM','synthetic form on the main window',409);
  for(const [step,pool,marked] of [['guard',false,true],['guard',true,false],['open',false,true],['open',true,false],['status',false,false]]){
    const e=surface(),r={page,preserveTaskReview:pool||undefined,guardReportForm:async()=>{if(step==='guard')throw e;},open:async()=>{if(step==='open')throw e;},status:async()=>({state:step==='status'?'sign_in_required':'ready'}),acquireTaskPage:async()=>{throw new Error('not reached');}};
    await assert.rejects(call(r),x=>step==='status'?x.code==='SIGN_IN_REQUIRED'&&x.main_surface===undefined:x===e&&x.main_surface===(marked||undefined),`${step} pool=${pool}`);
  }
  // Raised by acquireTaskPage itself (its own rules decide) or after the task has its page: never marked here.
  const inside=surface(),r={page,guardReportForm:async()=>{},open:async()=>{},status:async()=>({state:'ready'}),acquireTaskPage:async()=>{throw inside;}};
  await assert.rejects(call(r),x=>x===inside&&x.main_surface===undefined);
  const after=surface(),bad={isClosed:()=>false,url:()=>{throw after;},getByRole:()=>{throw after;},locator:()=>{throw after;},evaluate:async()=>{throw after;}};
  const r2={page,guardReportForm:async()=>{},open:async()=>{},status:async()=>({state:'ready'}),acquireTaskPage:async()=>({page:bad,release:async()=>{}})};
  await assert.rejects(call(r2),x=>x===after&&x.main_surface===undefined);
});

// ---- Follow-up 1: Sage lookups that are pool reads run at most sage_lookup_parallel at once (default 1) -----------------
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const REPORT={report:'census',start_date:'2026-12-01',end_date:'2026-12-01',programs:['ALL'],format:'xlsx'};
// Counts Sage lookups running inside Queue.execute (documents), optionally holding chosen ones at the start (before anything
// is opened); a catalog report read is answered by a stub run on its worker window.
function track(w,{hold=[]}={}){
  const inner=w.q.documents,gates=new Map(hold.map(n=>[n,deferred()])),started=[],s={running:0,max:0,started,gates,report:deferred(),entered:new Map(hold.map(n=>[n,deferred()]))};
  w.q.documents=async(v,id,u,r)=>{
    if(v.action!=='sage_lookup')return inner(v,id,u,r);
    s.running++;s.max=Math.max(s.max,s.running);started.push(v.first_name);
    try{s.entered.get(v.first_name)?.resolve();await gates.get(v.first_name)?.promise;return await inner(v,id,u,r);}finally{s.running--;}
  };
  const acquire=w.workers?.acquire.bind(w.workers);
  if(acquire)w.workers.acquire=async id=>{const r=await acquire(id);r.run=async()=>{s.report.resolve(s.running);return {name:'synthetic.xlsx'};};return r;};
  return s;
}
const sub=(w,f)=>w.q.submit(f,0,{coalesce:false});
const waitAll=(w,jobs)=>Promise.all(jobs.map(j=>w.q.wait(j.id,{timeoutMs:60000})));
test('F1 | limit 1 (default): three Sage lookups never run two at once, run in order on one kept window; a report read passes them',async t=>{
  const w=await world(t,{warm:true,limit:2});assert.equal(sageLookupLimit(w.q.policy),1);
  const s=track(w,{hold:['Alpha']});
  const jobs=[sub(w,SAGE('Alpha')),sub(w,SAGE('Bravo')),sub(w,SAGE('Charlie')),sub(w,REPORT)];void w.q.pump(); // pump awaits the jobs it starts
  await s.entered.get('Alpha').promise;
  assert.equal(await s.report.promise,1,'the report read started while the first Sage lookup was running');
  for(const j of jobs.slice(1,3)){const x=w.store.job(j.id);assert.equal(x.state,'queued');assert.equal(x.message,SAGE_WAIT_MESSAGE);assert.equal(x.deferred_since,undefined);assert.equal(x.attempts,0);}
  // Even with a retained window present and a clock far ahead, a waiting Sage lookup is never the starved job.
  const outs=w.workers.outsLocal;w.workers.outsLocal=()=>true;
  try{assert.equal(escalateStarved(w.q,{now:Date.now()+48*3600e3}),false);}finally{w.workers.outsLocal=outs;}
  assert.equal(w.q.workerHoldGlobal,false);assert.equal(w.q.paused,false);assert.equal(w.store.queueHold(),null);
  s.gates.get('Alpha').resolve();
  const done=await waitAll(w,jobs);
  assert.deepEqual(done.map(j=>j.state),['complete','complete','complete','complete'],JSON.stringify(done.map(j=>[j.state,j.code])));
  assert.equal(s.max,1);assert.deepEqual(s.started,['Alpha','Bravo','Charlie']);
  assert.deepEqual(done.slice(0,3).map(j=>j.performance.worker_reused),[false,true,true]);
  const sageWindows=w.hooks.tasks.map(x=>x.window);assert.equal(sageWindows.length,3);assert.equal(new Set(sageWindows).size,1,'the second and third reused the first one\'s window');
  assert.equal(done[3].performance.worker_reused,false,'the report read ran in a second window beside it');
});
test('F1 | limit 2: two Sage lookups run at once, the third waits in place',async t=>{
  const w=await world(t,{warm:true,limit:3,sage:2});assert.equal(sageLookupLimit(w.q.policy),2);
  const s=track(w,{hold:['Alpha','Bravo']});
  const first=sub(w,SAGE('Alpha'));void w.q.pump();
  // Worker startup can finish in either order. Hold Alpha inside the lookup before filling the second slot.
  await s.entered.get('Alpha').promise;
  const jobs=[first,sub(w,SAGE('Bravo')),sub(w,SAGE('Charlie'))];void w.q.pump();
  await s.entered.get('Bravo').promise;
  assert.equal(s.running,2);const third=w.store.job(jobs[2].id);assert.equal(third.state,'queued');assert.equal(third.message,SAGE_WAIT_MESSAGE);assert.equal(third.deferred_since,undefined);
  s.gates.get('Alpha').resolve();s.gates.get('Bravo').resolve();
  const done=await waitAll(w,jobs);assert.deepEqual(done.map(j=>j.state),['complete','complete','complete']);
  assert.equal(s.max,2);assert.deepEqual(s.started,['Alpha','Bravo','Charlie']);
});
test('F1 | sage_lookup_parallel: integer 1..8, anything else 1; the policy object and its status shape are unchanged',()=>{
  for(const v of [1,2,5,8])assert.equal(holdPolicy({sage_lookup_parallel:v}).sage_lookup_parallel,v);
  for(const v of [0,9,-1,1.5,'2',null,undefined,true,[2],{}])assert.equal(holdPolicy({sage_lookup_parallel:v}).sage_lookup_parallel,1,JSON.stringify(v));
  for(const cfg of [undefined,null,{},'x'])assert.equal(holdPolicy(cfg).sage_lookup_parallel,1);
  for(const p of [undefined,null,{},{sage_lookup_parallel:0},{sage_lookup_parallel:'3'}])assert.equal(sageLookupLimit(p),1);
  assert.equal(sageLookupLimit({sage_lookup_parallel:4}),4);
  const p=holdPolicy({sage_lookup_parallel:3});
  assert.deepEqual(p,{...HOLD_DEFAULTS});assert.deepEqual(Object.keys(p),Object.keys(HOLD_DEFAULTS));assert.equal('sage_lookup_parallel' in {...p},false,'not in the status block');
});
test('F1 | warm off: Sage lookups stay exclusive on the main runner, one at a time, with no Sage wait message',async t=>{
  const w=await world(t,{warm:false,limit:2,sage:2});const s=track(w);
  const messages=[];const save=w.store.save.bind(w.store);w.store.save=j=>{messages.push(j.message);return save(j);};
  const jobs=[sub(w,SAGE('Alpha')),sub(w,SAGE('Bravo')),sub(w,SAGE('Charlie'))];await w.q.pump();
  const done=await waitAll(w,jobs);assert.deepEqual(done.map(j=>j.state),['complete','complete','complete']);
  assert.equal(s.max,1);assert.deepEqual(s.started,['Alpha','Bravo','Charlie']);
  for(const j of done){assert.equal('worker_acquire_ms' in j.performance,false);assert.equal('task_own_page' in j.performance,false);}
  assert.equal(messages.includes(SAGE_WAIT_MESSAGE),false);assert.equal(w.n.workerContexts,0);assert.equal(w.owner.authStats.task_pages,3);
});
