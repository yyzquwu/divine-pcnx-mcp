import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Runner,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {Store} from './store.mjs';

const home='<div>AVPM | DIVI | Synthetic only</div><button>Logout</button><input aria-label="What can I help you find?">';
const filters={report:'patient-documents',action:'lookup',query:'SYNTHETIC',format:'json',programs:['ALL']};
const tick=()=>new Promise(r=>setTimeout(r,10));
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function until(fn){const end=Date.now()+10000;while(Date.now()<end&&!fn())await tick();assert.ok(fn());}
// Dec 5 2026: app.close() that ends SHUTDOWN_INCOMPLETE keeps the HTTP server listening and the database and lease retained,
// by design, until a later close completes. Under load (G7: other browser test files beside this one) Chrome's close outlasted
// shutdownAbortMs, the after hook closed only the browsers, and the listening server kept this file's process alive until the
// limiter killed it 40 minutes later. The hook now retries close (bounded) once the browsers are closed, and still fails with
// the first error, so a slow close is reported, not hidden.
async function releaseRetained(app){const end=Date.now()+60000;for(;;){try{await app.close();return;}catch(e){if(e?.code!=='SHUTDOWN_INCOMPLETE'||Date.now()>end)throw e;await new Promise(r=>setTimeout(r,250));}}}
async function closeFixture(app,browsers){
  let failure=null;try{await app?.close();}catch(e){failure=e;}finally{for(const b of browsers())await b?.close();}
  if(!failure)return;
  if(failure.code==='SHUTDOWN_INCOMPLETE'){try{await releaseRetained(app);}catch(e){throw new AggregateError([failure,e],'app.close stayed incomplete after the browsers were closed');}}
  throw failure;
}
async function fixture(t,{visible=false,...options}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-worker-life-')),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
  let app,workerBrowser,launches=0;
  t.after(()=>closeFixture(app,()=>[workerBrowser,browser]));
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  const configure=b=>{const nc=b.newContext.bind(b);b.newContext=async opts=>{const c=await nc(opts);await c.route('**/*',route);return c;};};configure(browser);
  const ctx=await browser.newContext(),page=await ctx.newPage();await page.goto(origin+'/#/home');
  const pw={chromium:{launch:async opts=>{assert.equal(opts.headless,false);launches++;if(!visible)return browser;workerBrowser=await chromium.launch(opts);configure(workerBrowser);return workerBrowser;}}};
  const r=new Runner(dir,pw);Object.assign(r,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:true}}});r.open=async()=>r.status();
  app=await createServer({port:0,stateDir:dir,downloads:dir,runner:r,browserWorkers:4,alertWebhook:'',...options});
  return {app,r,page,browser,dir,workerBrowser:()=>workerBrowser,launches:()=>launches};
}
test('fixture closes Chrome when server startup rejects',async t=>{
  const failure=Error('Synthetic billing lease failure'),launch=chromium.launch.bind(chromium);
  let browser;
  t.mock.method(chromium,'launch',async opts=>{browser=await launch(opts);return browser;});
  t.after(()=>browser?.close());
  await t.test('startup rejection is preserved',async setup=>{
    await assert.rejects(fixture(setup,{ownershipKernel:{lease:async()=>{throw failure;}}}),e=>e===failure);
  });
  assert.equal(browser.isConnected(),false);
});
test('a headless anchor uses a real visible original worker window that can be reviewed and resumed',async t=>{
  const f=await fixture(t,{visible:true});let worker;
  f.app.queue.documents=async(v,id,u,w)=>{worker=w;await w.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));return {cleanup_warning:'Synthetic warning'};};
  const j=f.app.queue.submit(filters);await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(f.app.workers.held.size,1);assert.equal(worker.headless,false);assert.notEqual(worker.ctx.browser(),f.browser);assert.equal(f.launches(),1);
  assert.ok(!(await worker.page.evaluate(()=>navigator.userAgent)).includes('HeadlessChrome'));assert.ok((await f.page.evaluate(()=>navigator.userAgent)).includes('HeadlessChrome'));
  // 0.18.45: the retained window is out of the pool only; Connect and other work are not blocked by it.
  assert.equal(f.app.queue.paused,false);assert.equal(f.app.workers.outs.size,1);
  const held=await fetch(f.app.base+'/api/session/open',{method:'POST',headers:{'X-PCNX-Token':f.app.token,'Content-Type':'application/json'},body:JSON.stringify({interactive:false})});assert.equal(held.status,200);assert.equal(worker.page.isClosed(),false);assert.equal(f.app.workers.held.size,1);
  await worker.page.evaluate(()=>document.querySelector('[role="dialog"]').remove());
  assert.equal(await f.app.workers.resolveOuts(),1);assert.equal(f.app.queue.paused,false);assert.equal(f.app.workers.held.size,0);assert.equal(worker.ctx,null);assert.equal((await f.r.status()).state,'ready');
});
for(const kind of ['date','form','extra-page','popup','bootstrap-throw'])test(`authenticated ${kind} during bootstrap is retained as durable review without invalidating auth`,async t=>{
  const f=await fixture(t);let owned;
  f.r.bootstrapTaskSession=async p=>{owned=p;let popup;if(['date','bootstrap-throw'].includes(kind))await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));else if(kind==='form')await p.evaluate(()=>{location.hash='/form/unexpected';document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_unknown">Process</button>');});else if(kind==='popup'){const pending=p.waitForEvent('popup');await p.evaluate(()=>window.open('/warning'));popup=await pending;await popup.waitForLoadState('domcontentloaded');await popup.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));}else await p.context().newPage();if(kind==='bootstrap-throw')throw Error('Synthetic bootstrap interruption');return {ready:true,popups:popup?[popup]:[]};};
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'failed');assert.ok(['REPORT_DATE_REVIEW_REQUIRED','WORKER_REVIEW_REQUIRED'].includes(done.code));assert.equal(f.r.taskAuthInvalid,undefined);assert.equal((await f.r.status()).state,'ready');assert.equal(f.app.queue.paused,false);
  // 0.18.45: an empty extra page this job's own context opened is on the owner's allow-list (blank_popup): the
  // worker window is closed through its teardown and Home proven. Every other surface keeps only that worker out.
  if(kind==='extra-page'){assert.equal(owned.isClosed(),true);assert.equal(f.app.workers.held.size,0);assert.equal(done.worker_hold.scope,'auto_closed');assert.equal(done.worker_hold.rule,'blank_popup');}
  else{assert.equal(owned.isClosed(),false);assert.equal(f.app.workers.held.size,1);assert.equal(done.worker_hold.scope,'worker');assert.deepEqual(f.app.workers.status().out.map(o=>o.job_id),[j.id]);}
  const read=new Store(path.join(f.dir,'private','reports.sqlite'),{readOnly:true});try{assert.equal(read.queueHold(),null);}finally{read.close();}
});
test('app.close drains accepted work before closing its pages and preserves queued jobs',async t=>{
  const f=await fixture(t,{shutdownGraceMs:5000}),gate=deferred();let worker;
  f.app.workers.limit=1;f.app.queue.documents=async(v,id,u,w)=>{worker=w;await gate.promise;assert.equal(w.page.isClosed(),false);return {verified:true};};
  const first=f.app.queue.submit(filters),second=f.app.queue.submit({...filters,query:'SECOND'});await until(()=>!!worker);
  const close=f.app.close();await new Promise(r=>setTimeout(r,50));assert.equal(worker.page.isClosed(),false);assert.equal(f.browser.isConnected(),true);gate.resolve();await close;
  const s=new Store(path.join(f.dir,'private','reports.sqlite'));try{assert.equal(s.job(first.id).state,'complete');assert.equal(s.job(first.id).result.verified,true);assert.equal(s.job(second.id).state,'queued');assert.equal(s.queueHold(),null);}finally{s.close();}
});
test('shutdown grace expiry interrupts a blocked read promptly without a spurious review hold',async t=>{
  const f=await fixture(t,{shutdownGraceMs:20,shutdownAbortMs:10000});let entered=false;
  f.app.queue.documents=async(v,id,u,w)=>{entered=true;await w.page.waitForFunction(()=>false,{timeout:60000});return {};};
  const j=f.app.queue.submit(filters);await until(()=>entered);const start=Date.now();await f.app.close();assert.ok(Date.now()-start<15000);
  const s=new Store(path.join(f.dir,'private','reports.sqlite'));try{const saved=s.job(j.id);assert.equal(saved.state,'failed');assert.equal(saved.code,'INTERRUPTED');assert.equal(saved.interrupted_by_shutdown,true);assert.equal(s.queueHold(),null);}finally{s.close();}
});
test('an unresponsive operation makes close fail within its bound and retains the open database and lease until it settles',async t=>{
  const f=await fixture(t,{shutdownGraceMs:20,shutdownAbortMs:1000}),gate=deferred();let entered=false;
  f.app.queue.documents=async()=>{entered=true;await gate.promise;return {};};const j=f.app.queue.submit(filters);await until(()=>entered);
  const start=Date.now();try{await assert.rejects(f.app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');assert.ok(Date.now()-start<4000);assert.equal(f.app.server.listening,true);assert.equal(f.app.queue.closing,true);assert.equal(f.app.store.job(j.id).state,'running');}finally{gate.resolve();}
  await until(()=>!f.app.queue.busy);assert.equal(f.app.store.job(j.id).code,'INTERRUPTED');await f.app.close();assert.equal(f.app.server.listening,false);
});
test('an idle browser teardown is bounded and a later retry releases retained ownership',async t=>{
  const f=await fixture(t,{shutdownGraceMs:10,shutdownAbortMs:100}),gate=deferred(),original=f.r.close.bind(f.r);let entered=false;
  f.r.close=async()=>{entered=true;await gate.promise;await original();};const start=Date.now();
  try{await assert.rejects(f.app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');assert.ok(Date.now()-start<2000);assert.equal(entered,true);assert.equal(f.app.server.listening,true);assert.equal(f.app.store.jobs().length,0);}finally{gate.resolve();}
  await until(()=>f.r.browser===null);f.r.close=original;await f.app.close();assert.equal(f.app.server.listening,false);
});
for(const kind of ['date','form','popup','bootstrap-throw'])test(`real document ${kind} startup retains the task and review surfaces until verified resolution`,async t=>{
  // Dec 8 2026: these drive the task-tab path (the second routing call is the lookup's task tab). With warm windows on, a
  // lookup runs on its window's own page instead (own-page.test.mjs), so the tab path is pinned here with warm windows off.
  const f=await fixture(t);f.app.workers.setWarm(false);const bootstrap=f.r.bootstrapTaskSession;let calls=0,task,popup;
  f.r.bootstrapTaskSession=async(p,ready,options)=>{const result=await bootstrap(p,ready,options);if(++calls===2){task=p;if(kind==='popup'){const pending=p.waitForEvent('popup');await p.evaluate(()=>window.open('/warning'));popup=await pending;await popup.waitForLoadState('domcontentloaded');await popup.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));result.popups.push(popup);}else if(kind==='form')await p.evaluate(()=>{location.hash='/form/unexpected';document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_unknown">Process</button>');});else await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));if(kind==='bootstrap-throw')throw Error('Synthetic task bootstrap interruption');}return result;};
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'failed');assert.equal(f.app.queue.pauseReason,null);assert.equal(f.app.workers.outs.size,1);assert.equal(f.app.workers.held.size,1);const held=[...f.app.workers.held.values()][0];assert.equal(held.page,task);assert.equal(task.isClosed(),false);if(popup)assert.equal(popup.isClosed(),false);assert.equal(f.r.taskAuthInvalid,undefined);
  assert.equal(await f.app.workers.reviewResolved(),false);if(popup)await popup.close();if(kind==='form'){await task.goto(origin+'/#/home');await task.reload();}else await task.evaluate(()=>document.querySelector('[role="dialog"]')?.remove());
  let resolved=false;const end=Date.now()+10000;while(Date.now()<end&&!resolved){resolved=await f.app.workers.reviewResolved();if(!resolved)await tick();}assert.equal(resolved,true);f.app.queue.resume({reviewed:true});assert.equal(f.app.queue.paused,false);assert.equal(f.app.store.job(j.id).state,'failed');
});
test('shutdown retry keeps prior in-flight billing teardown attached until it settles',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-late-close-')),body=deferred(),billing=deferred();let entered=false,settled=false;
  const runner={status:async()=>({state:'ready'}),close:async()=>{}},app=await createServer({port:0,stateDir:dir,downloads:dir,runner,alertWebhook:'',shutdownGraceMs:10,shutdownAbortMs:50});
  t.after(async()=>{body.resolve();billing.resolve();await app.close();});
  runner.billingLifetime.recover=async()=>{await billing.promise;settled=true;};app.queue.documents=async()=>{entered=true;await body.promise;return {};};
  const j=app.queue.submit(filters);await until(()=>entered);await assert.rejects(app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');body.resolve();await until(()=>!app.queue.busy);
  await assert.rejects(app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');assert.equal(settled,false);assert.equal(app.server.listening,true);assert.equal(app.store.job(j.id).code,'INTERRUPTED');billing.resolve();await app.close();assert.equal(settled,true);assert.equal(app.server.listening,false);
});
for(const kind of ['warning','popup','form'])test(`real document ${kind} appearing after startup is preserved during release`,async t=>{
  const f=await fixture(t);f.app.workers.setWarm(false); // the task-tab path, as above
  const bootstrap=f.r.bootstrapTaskSession;let calls=0,task;
  f.r.bootstrapTaskSession=async(p,ready,options)=>{const result=await bootstrap(p,ready,options);if(++calls===2){task=p;await p.setContent(home.replace('<input aria-label="What can I help you find?">',`<input aria-label="What can I help you find?" oninput="candidate.hidden=!this.value;if(this.value){${kind==='popup'?"window.open('/warning')":kind==='form'?"document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id=nxSubmitButton_unknown>Process</button>')":"document.body.insertAdjacentHTML('beforeend','<div role=dialog>Start Date missing</div>')"}}"><table id="candidate" hidden><tr><td>SYNTHETIC EXAMPLE (00123)</td></tr></table>`));}return result;};
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'failed');assert.equal(f.app.queue.pauseReason,null);assert.equal(f.app.workers.outs.size,1);assert.equal(f.app.workers.held.size,1);const held=[...f.app.workers.held.values()][0];assert.equal(held.page,task);assert.equal(task.isClosed(),false);assert.equal(f.r.taskAuthInvalid,undefined);assert.equal(await f.app.workers.reviewResolved(),false);
});
for(const kind of ['readonly-chart','owned-printout'])test(`${kind} task cleanup still succeeds without a review hold`,async t=>{
  const f=await fixture(t);
  f.app.queue.documents=async(v,id,u,w)=>{
    const task=await w.acquireTaskPage();
    await task.page.evaluate(kind=>{location.hash=kind==='readonly-chart'?'/docking/view/chart':'/form/printout';if(kind==='owned-printout')document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_OWNED_READ">Process</button><div role="alertdialog" aria-label="Form Return"><p>Progress Note Printout has completed. Do you wish to return to form?</p><button onclick="this.parentElement.remove()">Yes</button><button>No</button></div>');},kind);
    await task.release(kind==='owned-printout'?{ownedSubmitId:'nxSubmitButton_OWNED_READ',ownedForm:'Progress Note Printout'}:{});return {verified:true};
  };
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);assert.equal(done.state,'complete');assert.equal(f.app.queue.paused,false);assert.equal(f.app.workers.held.size,0);
});
