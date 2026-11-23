import './test-routing-exemption.mjs';
import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {Runner,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {Store} from './store.mjs';
import {buildServer} from './mcp-server.mjs';
import {closeVaultWorkers} from './vault.mjs';

// Each service fixture has its own temporary vault. Retire its Windows helper before the next service starts.
afterEach(closeVaultWorkers);

const home='<div>AVPM | DIVI | Synthetic only</div><button>Logout</button><input aria-label="What can I help you find?">';
const filters={report:'patient-documents',action:'lookup',query:'SYNTHETIC',format:'json',programs:['ALL']};
const tick=()=>new Promise(r=>setTimeout(r,10));
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function until(fn){const end=Date.now()+10000;while(Date.now()<end&&!fn())await tick();assert.ok(fn());}
async function fixture(t,{visible=false,...options}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-worker-life-')),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
  const nativeClose=browser.close.bind(browser);
  let originalClose,app;
  // Setup can fail before the service acquires its lease and registers its own cleanup.
  t.after(async()=>{if(!app)await nativeClose();});
  browser.close=(...args)=>{
    const pending=nativeClose(...args);
    originalClose??=pending;
    return pending;
  };
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  const configure=b=>{const nc=b.newContext.bind(b);b.newContext=async opts=>{const c=await nc(opts);await c.route('**/*',route);return c;};};configure(browser);
  const ctx=await browser.newContext(),page=await ctx.newPage();await page.goto(origin+'/#/home');
  let workerBrowser,launches=0;
  const pw={chromium:{launch:async opts=>{assert.equal(opts.headless,false);launches++;if(!visible)return browser;workerBrowser=await chromium.launch(opts);configure(workerBrowser);return workerBrowser;}}};
  const r=new Runner(dir,pw);Object.assign(r,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:true}}});r.open=async()=>r.status();
  app=await createServer({port:0,stateDir:dir,downloads:dir,runner:r,browserWorkers:4,alertWebhook:'',...options});
  t.after(async()=>{
    // All test assertions using the original windows are complete. Dispose only
    // this fixture's native resources, then verify the listener and lease close.
    try{
      for(const owned of new Set([workerBrowser,browser].filter(Boolean))){
        try{for(const ctx of owned.contexts())await ctx.close();}
        finally{await owned.close();}
      }
      if(originalClose)await originalClose;
    }finally{
      await app.close({forceWorkerReview:true});
    }
    assert.equal(app.server.listening,false);
    assert.equal(r.billingOwnership.valid(),false);
  });
  return {app,r,page,browser,dir,workerBrowser:()=>workerBrowser,launches:()=>launches,originalClose:()=>originalClose};
}

test('fixture releases its browser when the service cannot acquire its lease',async t=>{
  const launch=chromium.launch.bind(chromium),failure=new Error('Synthetic lease refusal');
  let browser;
  t.mock.method(chromium,'launch',async options=>{browser=await launch(options);return browser;});
  t.after(async()=>{if(browser?.isConnected())await browser.close();});
  await t.test('setup propagates the lease refusal',async child=>{
    await assert.rejects(fixture(child,{ownershipKernel:{lease:async()=>{throw failure;}}}),error=>error===failure);
  });
  assert.ok(browser);
  assert.equal(browser.isConnected(),false);
});

// A disconnected Playwright transport can precede Windows Chrome process/temporary
// profile cleanup. Verify the service retains ownership during that specific refusal
// and releases it only after the original native close finishes.
async function finishShutdown(f,t){
  const start=performance.now(),e=await f.app.close().then(()=>null,error=>error);
  const firstResponseMs=performance.now()-start;
  if(e){
    assert.equal(e.code,'SHUTDOWN_INCOMPLETE');
    assert.equal(f.browser.isConnected(),false);
    assert.equal(f.app.server.listening,true);
    assert.equal(f.r.billingOwnership.valid(),true);
    assert.equal(f.app.queue.busy,false);
    const native=f.originalClose();
    assert.ok(native instanceof Promise);
    t.diagnostic('Chrome disconnected before its close completed. The service retained its lease until retry.');
    let timer;
    try{await Promise.race([native,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Original fixture browser close remained pending')),60000);})]);}
    finally{clearTimeout(timer);}
    await f.app.close();
  }
  assert.equal(f.app.server.listening,false);
  assert.equal(f.r.billingOwnership.valid(),false);
  return firstResponseMs;
}
test('a headless anchor uses a real visible original worker window that can be reviewed and resumed',async t=>{
  const f=await fixture(t,{visible:true});let worker,runs=0;
  f.app.queue.documents=async(v,id,u,w)=>{worker=w;runs++;await w.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing <input aria-label="Retained value" value="fixture"><button onclick="this.parentElement.remove()">Done</button></div>'));return {cleanup_warning:'Synthetic warning'};};
  const j=f.app.queue.submit(filters);await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(f.app.workers.held.size,1);assert.equal(worker.headless,false);assert.notEqual(worker.ctx.browser(),f.browser);assert.equal(f.launches(),1);
  assert.ok(!(await worker.page.evaluate(()=>navigator.userAgent)).includes('HeadlessChrome'));assert.ok((await f.page.evaluate(()=>navigator.userAgent)).includes('HeadlessChrome'));
  assert.equal(f.app.queue.paused,false);assert.equal(f.app.workers.outs.size,1);
  assert.equal(f.app.store.workerHolds().length,1);
  const original=worker.page,context=worker.ctx,focus=original.bringToFront.bind(original),show=f.app.workers.showReview.bind(f.app.workers);
  let showCalls=0,workerFocus=0,anchorFocus=0;
  f.app.workers.showReview=async()=>{showCalls++;await show();};
  original.bringToFront=async()=>{workerFocus++;await focus();};
  f.page.bringToFront=async()=>{anchorFocus++;};
  const connect=(body,headers={})=>fetch(f.app.base+'/api/session/open',{method:'POST',headers:{'X-PCNX-Token':f.app.token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const sameOrigin={Origin:f.app.base,'Sec-Fetch-Site':'same-origin'};
  for(const body of [{interactive:false},{attended:true,interactive:false},{}]){
    const response=await connect(body,sameOrigin);assert.equal(response.status,200);
    assert.equal((await response.json()).worker_windows_out,1);
  }
  assert.deepEqual([showCalls,workerFocus,anchorFocus],[0,0,0]);
  const response=await connect({attended:true},sameOrigin);assert.equal(response.status,409);
  assert.equal((await response.json()).code,'WORKER_REVIEW_REQUIRED');
  assert.deepEqual([showCalls,workerFocus,anchorFocus],[1,1,0]);
  assert.equal(worker.page,original);assert.equal(worker.ctx,context);
  assert.equal(await original.getByRole('textbox',{name:'Retained value'}).inputValue(),'fixture');
  await original.getByRole('button',{name:'Done'}).click();
  assert.equal(await f.app.workers.resolveOuts(),1);assert.equal(f.app.queue.paused,false);assert.equal(f.app.workers.held.size,0);assert.equal(f.app.store.workerHolds().length,0);assert.equal(worker.ctx,null);assert.equal((await f.r.status()).state,'ready');assert.equal(runs,1);assert.equal(f.launches(),1);
});
test('default callable MCP Connect stays in the background and manual Connect remains interactive',async t=>{
  const f=await fixture(t),opens=[];
  let focus=0;
  f.page.bringToFront=async()=>{focus++;};
  f.r.open=async({interactive})=>{
    opens.push(interactive);
    if(!interactive)return {state:'sign_in_required'};
    await f.page.bringToFront();return f.r.status();
  };
  const api=async(url,body)=>{
    const response=await fetch(f.app.base+url,{method:'POST',headers:{'X-PCNX-Token':f.app.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);return response.json();
  };
  const server=buildServer({api,toolset:'compact'}),client=new Client({name:'synthetic-connect',version:'1'});
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);await client.connect(clientTransport);
  let result;
  try{result=await client.callTool({name:'pcnx_connect',arguments:{}});}finally{await client.close();}
  assert.equal(JSON.parse(result.content[0].text).state,'sign_in_required');
  assert.deepEqual(opens,[false]);assert.equal(focus,0);
  assert.equal((await api('/api/session/open',{interactive:true})).state,'ready');
  assert.deepEqual(opens,[false,false,true]);assert.equal(focus,1);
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
  const j=f.app.queue.submit(filters);await until(()=>entered);
  const save=f.app.store.save.bind(f.app.store);let interruptedAt;
  f.app.store.save=job=>{const result=save(job);if(job.id===j.id&&job.code==='INTERRUPTED')interruptedAt??=Date.now();return result;};
  const start=Date.now(),firstResponseMs=await finishShutdown(f,t);
  assert.ok(interruptedAt>=start&&interruptedAt-start<15000,'The blocked read must be durably interrupted within the grace/abort deadline.');
  assert.ok(firstResponseMs<15000,'The first shutdown request must succeed or return its bounded refusal promptly.');
  const s=new Store(path.join(f.dir,'private','reports.sqlite'));try{const saved=s.job(j.id);assert.equal(saved.state,'failed');assert.equal(saved.code,'INTERRUPTED');assert.equal(saved.interrupted_by_shutdown,true);assert.equal(s.queueHold(),null);}finally{s.close();}
});
test('an unresponsive operation makes close fail within its bound and retains the open database and lease until it settles',async t=>{
  const f=await fixture(t,{shutdownGraceMs:20,shutdownAbortMs:1000}),gate=deferred();let entered=false;
  f.app.queue.documents=async()=>{entered=true;await gate.promise;return {};};const j=f.app.queue.submit(filters);await until(()=>entered);
  const start=Date.now();try{await assert.rejects(f.app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');assert.ok(Date.now()-start<4000);assert.equal(f.app.server.listening,true);assert.equal(f.app.queue.closing,true);assert.equal(f.app.store.job(j.id).state,'running');}finally{gate.resolve();}
  await until(()=>!f.app.queue.busy);assert.equal(f.app.store.job(j.id).code,'INTERRUPTED');await finishShutdown(f,t);
});
test('an idle browser teardown is bounded and a later retry releases retained ownership',async t=>{
  const f=await fixture(t,{shutdownGraceMs:10,shutdownAbortMs:100}),gate=deferred(),original=f.r.close.bind(f.r);let entered=false;
  f.r.close=async()=>{entered=true;await gate.promise;await original();};const start=Date.now();
  try{await assert.rejects(f.app.close(),e=>e.code==='SHUTDOWN_INCOMPLETE');assert.ok(Date.now()-start<2000);assert.equal(entered,true);assert.equal(f.app.server.listening,true);assert.equal(f.app.store.jobs().length,0);}finally{gate.resolve();}
  await until(()=>f.r.browser===null);f.r.close=original;await f.app.close();assert.equal(f.app.server.listening,false);
});
for(const kind of ['date','form','popup','bootstrap-throw'])test(`real document ${kind} startup retains the task and review surfaces until verified resolution`,async t=>{
  const f=await fixture(t);const bootstrap=f.r.bootstrapTaskSession;let calls=0,anchor,task,popup;
  f.r.bootstrapTaskSession=async(p,ready,options)=>{const result=await bootstrap(p,ready,options);if(++calls===1)anchor=p;if(calls===2){task=p;if(kind==='popup'){const pending=p.waitForEvent('popup');await p.evaluate(()=>window.open('/warning'));popup=await pending;await popup.waitForLoadState('domcontentloaded');await popup.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));result.popups.push(popup);}else if(kind==='form')await p.evaluate(()=>{location.hash='/form/unexpected';document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_unknown">Process</button>');});else await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));if(kind==='bootstrap-throw')throw Error('Synthetic task bootstrap interruption');}return result;};
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'failed');assert.equal(f.app.queue.pauseReason,null);assert.equal(f.app.workers.outs.size,1);assert.equal(f.app.workers.held.size,1);const held=[...f.app.workers.held.values()][0];assert.ok(held.page===anchor);assert.ok(anchor!==task);assert.equal(anchor.isClosed(),false);assert.ok(f.app.workers.heldSurface(f.app.workers.heldKey(j.id)).pages.includes(task));assert.equal(task.isClosed(),false);if(popup)assert.equal(popup.isClosed(),false);assert.equal(f.r.taskAuthInvalid,undefined);
  assert.equal(await f.app.workers.reviewResolved(),false);if(popup)await popup.goto(origin+'/#/home');if(kind==='form'){await task.goto(origin+'/#/home');await task.reload();}else await task.evaluate(()=>document.querySelector('[role="dialog"]')?.remove());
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
for(const kind of ['warning','popup','form','draft form','unowned input','replaced search','unverified frame'])test(`real document ${kind} appearing after startup is preserved without publishing lookup evidence`,async t=>{
  const f=await fixture(t);const bootstrap=f.r.bootstrapTaskSession;let calls=0,anchor,task;
  f.r.bootstrapTaskSession=async(p,ready,options)=>{
    const result=await bootstrap(p,ready,options);
    if(++calls===1)anchor=p;
    if(calls===2){
      task=p;
      await p.setContent(home+'<table id="candidate" hidden><tr><td>SYNTHETIC EXAMPLE (00123)</td></tr></table>');
      await p.evaluate(kind=>document.querySelector('input').addEventListener('input',event=>{
        document.querySelector('#candidate').hidden=!event.target.value;
        if(!event.target.value)return;
        if(kind==='replaced search'){
          const replacement=event.target.cloneNode(true);
          replacement.value=event.target.value;
          event.target.replaceWith(replacement);
          return;
        }
        const html={warning:'<div role="dialog">Start Date missing</div>',form:'<button>Discard</button><button id="nxSubmitButton_unknown">Process</button>',
          'unowned input':'<input value="Synthetic draft">',
          'draft form':'<form><textarea>Unsaved synthetic note</textarea><button>Save draft</button></form>',
          'unverified frame':'<iframe sandbox srcdoc="<input autocomplete=one-time-code>"></iframe>'};
        if(kind==='popup')window.open('/warning');else document.body.insertAdjacentHTML('beforeend',html[kind]);
      }),kind);
    }
    return result;
  };
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  await assert.rejects(readFile(path.join(f.dir,'private','documents',j.id+'.json')),{code:'ENOENT'});
  assert.equal(done.state,'failed');assert.equal(f.app.queue.pauseReason,null);assert.equal(f.app.workers.outs.size,1);assert.equal(f.app.workers.held.size,1);const held=[...f.app.workers.held.values()][0];assert.ok(held.page===anchor);assert.ok(anchor!==task);assert.equal(anchor.isClosed(),false);assert.ok(f.app.workers.heldSurface(f.app.workers.heldKey(j.id)).pages.includes(task));assert.equal(task.isClosed(),false);if(kind==='draft form')assert.equal(await task.locator('textarea').inputValue(),'Unsaved synthetic note');assert.equal(f.r.taskAuthInvalid,undefined);assert.equal(await f.app.workers.reviewResolved(),false);
});
test('a warning first appearing at lookup cleanup retains the original verified bytes and window',async t=>{
  const f=await fixture(t),acquire=f.app.workers.acquire.bind(f.app.workers);
  let page,bytes,reads=0;
  f.app.workers.acquire=async id=>{
    const worker=await acquire(id),acquireTask=worker.acquireTaskPage.bind(worker);
    worker.acquireTaskPage=async options=>{
      const task=await acquireTask(options);page=task.page;reads++;
      await page.locator('body').evaluate(e=>{
        e.insertAdjacentHTML('beforeend','<table hidden><tr><td>SYNTHETIC EXAMPLE (00123)</td></tr></table>');
        e.querySelector('input').addEventListener('input',()=>{e.querySelector('table').hidden=false;});
      });
      return {...task,release:async opts=>{
        const file=path.join(f.dir,'private','documents',id+'.json');
        if(!opts.preserveSurface){
          bytes=await readFile(file);
          await page.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>'));
        }
        await task.release(opts);
      }};
    };
    return worker;
  };
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id);await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'complete',JSON.stringify({code:done.code,message:done.message,reads,saved:!!bytes}));assert.equal(done.attempts,1);assert.equal(reads,1);assert.equal(done.result.review_required,true);
  assert.deepEqual(await readFile(done.result.source_file),bytes);
  assert.equal(done.result.sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(JSON.parse(bytes).candidates.length,1);
  assert.equal(page.isClosed(),false);assert.equal(f.app.store.workerHolds().length,1);
});
test('an owned printout submit cannot authorize closing a second form',async t=>{
  const f=await fixture(t);let page;
  f.app.queue.documents=async(v,id,u,w)=>{
    const task=await w.acquireTaskPage();page=task.page;
    await page.evaluate(()=>{
      location.hash='/form/printout';
      document.body.insertAdjacentHTML('beforeend','<form><button id="nxSubmitButton_OWNED_READ">Process</button></form><form><label>Draft<input value="Synthetic text"></label></form>');
    });
    await task.release({ownedSubmitId:'nxSubmitButton_OWNED_READ',ownedForm:'Progress Note Printout'});
    return {};
  };
  const j=f.app.queue.submit(filters),done=await f.app.queue.wait(j.id,{timeoutMs:12000});await until(()=>!f.app.queue.busy);
  assert.equal(done.state,'failed');assert.equal(f.app.workers.held.size,1);
  assert.equal(await page.getByLabel('Draft').inputValue(),'Synthetic text');
  assert.equal(f.app.store.workerHolds().length,1);
});
for(const kind of ['prefilled search','closed-root prompt'])test(`document startup preserves a ${kind} before the first lookup write`,async t=>{
  const f=await fixture(t),bootstrap=f.r.bootstrapTaskSession;
  let calls=0,page;
  f.r.bootstrapTaskSession=async(p,...args)=>{
    const result=await bootstrap(p,...args);
    if(++calls===2){
      page=p;
      await p.evaluate(kind=>{
        const input=document.querySelector('input');
        document.body.dataset.writes='0';
        input.oninput=()=>document.body.dataset.writes='1';
        if(kind==='prefilled search')input.value='Existing synthetic text';
        else document.body.appendChild(document.createElement('div')).attachShadow({mode:'closed'}).innerHTML='<input autocomplete="one-time-code">';
      },kind);
    }
    return result;
  };
  const job=f.app.queue.submit(filters);
  assert.equal((await f.app.queue.wait(job.id)).state,'failed');
  await until(()=>!f.app.queue.busy);
  assert.equal(page.isClosed(),false);
  assert.equal(await page.locator('body').getAttribute('data-writes'),'0');
  if(kind==='prefilled search')assert.equal(await page.locator('input').inputValue(),'Existing synthetic text');
  assert.equal(f.app.store.workerHolds().length,1);
});
for(const owned of [false,true])test(`chart cleanup ${owned?'accepts an exact task-owned':'preserves an unowned'} populated editable field outside a form`,async t=>{
  const f=await fixture(t);let page;
  f.app.queue.documents=async(v,id,u,w)=>{
    const task=await w.acquireTaskPage();page=task.page;
    await page.evaluate(()=>{location.hash='/docking/view/chart';document.body.insertAdjacentHTML('beforeend','<input aria-label="Draft" value="Synthetic edit">');});
    const element=await page.getByLabel('Draft').evaluateHandle(e=>e);
    try{await task.release({ownedInputs:owned?[{element,value:'Synthetic edit'}]:[]});}
    finally{await element.dispose();}
    return {};
  };
  const job=f.app.queue.submit(filters);
  assert.equal((await f.app.queue.wait(job.id)).state,owned?'complete':'failed');
  await until(()=>!f.app.queue.busy);
  assert.equal(page.isClosed(),owned);
  if(!owned)assert.equal(await page.getByLabel('Draft').inputValue(),'Synthetic edit');
  assert.equal(f.app.store.workerHolds().length,owned?0:1);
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
