import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {BrowserWorkers} from './browser-workers.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {workerReviewJournal} from './hold-policy.mjs';
import {Runner,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {Store} from './store.mjs';

const home='<p>AVPM | DIVI | Synthetic</p><button>Logout</button><input aria-label="What can I help you find?">';
const signIn='<button id="app-login-niam-login-button">Login with Enterprise Credentials</button>';
const form='<button>Discard</button><button id="nxSubmitButton_fixture">Process</button><input aria-label="Pending field" value="synthetic">';
const otp='<input autocomplete="one-time-code" aria-label="Synthetic code">';
const filters=validateDocuments({action:'lookup',query:'SYNTHETIC'});
const review={code:'WORKER_REVIEW_REQUIRED',worker_review_required:true};
const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve};};

async function offlineBrowser(t){
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const newContext=browser.newContext.bind(browser);
  browser.newContext=async opts=>{
    const ctx=await newContext(opts);
    await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:home}));
    return ctx;
  };
  return browser;
}

async function ownerFor(t,browser){
  const ctx=await browser.newContext(),page=await ctx.newPage();
  await page.goto(`${origin}/#/home`);
  const runner=new Runner('unused');
  Object.assign(runner,{browser,ctx,page,headless:false,auth:{cfg:{headless:false,reuse_session:false}},open:async()=>runner.status(),background:async()=>{}});
  t.after(async()=>{if(browser.isConnected())for(const context of browser.contexts())await context.close();});
  return runner;
}

test('startup faults before the first page have a recoverable checkpoint outcome',async t=>{
  const browser=await offlineBrowser(t);
  for(const mode of ['no context handle','verified empty context','empty close retry','surviving page','browser disconnected']){
    await t.test(mode,async t=>{
      const owner=await ownerFor(t,browser),pool=new BrowserWorkers(owner,1);
      const store=new Store(':memory:');t.after(()=>store.close());
      const journal=workerReviewJournal({store,workers:pool});
      const newContext=browser.newContext.bind(browser);
      t.after(()=>{browser.newContext=newContext;});
      let survivor;
      browser.newContext=async options=>{
        if(mode==='no context handle')throw Error('Synthetic context creation failure');
        const ctx=await newContext(options),newPage=ctx.newPage.bind(ctx);
        if(mode==='empty close retry'){
          const close=ctx.close.bind(ctx);ctx.close=async()=>{ctx.close=close;throw Error('Synthetic context close refusal');};
        }
        ctx.newPage=async()=>{
          if(mode==='browser disconnected')await browser.close();
          if(mode==='surviving page'){survivor=await newPage();await survivor.setContent(form);}
          throw Error('Synthetic page creation failure');
        };
        return ctx;
      };
      await assert.rejects(pool.acquire('failed-start'));
      assert.equal(pool.active.size,0);
      const {lost,fault}=journal.inspect();
      assert.equal(fault,false);
      if(mode==='surviving page'){
        assert.equal(pool.held.size,1);assert.equal(lost.length,0);
        assert.equal(await pool.reviewResolved(),false);assert.equal(survivor.isClosed(),false);
        // newPage never returned this handle. Preserve the unproven page until a person closes it.
        await survivor.goto(origin+'/#/home');assert.equal(await pool.reviewResolved(),false);
        await survivor.close();const missing=journal.inspect().lost;assert.equal(missing.length,1);
        assert.equal(await pool.resolveLost(journal.liveLost(missing),()=>true),true);
        journal.acknowledge(missing);
      }else if(mode==='empty close retry'||mode==='browser disconnected'){
        assert.equal(pool.held.size,1);assert.equal(lost.length,1);
        assert.equal(await pool.resolveLost(journal.liveLost(lost),()=>true),true);journal.acknowledge(lost);
      }else{
        assert.equal(pool.held.size,0);
        assert.equal(lost.length,mode==='no context handle'?1:0);
        if(lost.length)journal.acknowledge(lost);
      }
      assert.equal(store.workerHolds().length,0);
      assert.deepEqual(browser.contexts(),mode==='browser disconnected'?[]:[owner.ctx]);
    });
  }
});

test('worker and document startup keep original surfaces and checkpoints',async t=>{
  const browser=await offlineBrowser(t);
  for(const entry of ['acquire','documents']){
    for(const kind of ['expired form','throw over form','raw OTP','email with blank popup','dialog','popup','closed page','replaced context','unknown Home','known sign-out']){
      await t.test(`${entry} with ${kind}`,async t=>{
        const owner=await ownerFor(t,browser),pool=new BrowserWorkers(owner,1),store=new Store(':memory:');
        t.after(()=>store.close());
        workerReviewJournal({store,workers:pool});
        let startup,originalContext,popup,anchor;
        owner.bootstrapTaskSession=async (page,ready,{allowedPages}={})=>{
          if(entry==='documents'&&!allowedPages)return {ready:true,popups:[]};
          startup=page;originalContext=page.context();
          if(kind==='expired form'||kind==='throw over form')await page.setContent(signIn+form);
          if(kind==='raw OTP')await page.setContent(home+otp);
          if(kind==='email with blank popup')await page.setContent(`${home}<input type="email" aria-label="Synthetic sign-in">`);
          if(kind==='dialog')await page.setContent('<div role="dialog">Unexpected synthetic dialog</div>');
          if(kind==='popup'||kind==='email with blank popup')popup=await originalContext.newPage();
          if(kind==='closed page')await page.close();
          if(kind==='replaced context'){
            const runner=pool.active.get('probe').runner;
            runner.ctx=await browser.newContext();runner.page=await runner.ctx.newPage();await runner.page.goto(`${origin}/#/home`);
          }
          if(kind==='unknown Home')await page.setContent('<p>Unrecognized synthetic screen</p>');
          if(kind==='known sign-out')await page.setContent(signIn);
          if(kind==='throw over form')throw Error('Synthetic bootstrap error');
          return {ready:kind==='raw OTP'||kind==='popup',popups:popup?[popup]:[],diagnostics:{reason:'timeout'}};
        };
        const signedOut=kind==='known sign-out';
        const expected=signedOut?{code:'SIGN_IN_REQUIRED'}:review;
        if(entry==='acquire')await assert.rejects(pool.acquire('probe'),expected);
        else{
          const worker=await pool.acquire('probe');
          anchor=worker.page;
          await assert.rejects(documents(worker,filters,'probe','unused',()=>{}),expected);
          assert.equal(await pool.release('probe',{preserve:!signedOut}),signedOut);
        }
        assert.equal(owner.page.isClosed(),false);
        assert.equal(pool.active.size,0);
        if(signedOut){
          assert.equal(startup.isClosed(),true);
          assert.deepEqual(store.workerHolds(),[]);
          return;
        }
        assert.equal(pool.held.size,1);
        assert.deepEqual(store.workerHolds().map(row=>[row.job_id,row.phase]),[['probe','held']]);
        const retained=pool.retained.get('probe');
        assert.equal(retained.ctx,originalContext);
        assert.equal(retained.page,anchor??startup);
        assert.ok(retained.pages.includes(startup));
        assert.equal(startup.isClosed(),kind==='closed page');
        assert.equal(pool.held.get('probe').requiresManualStartupReview===true,kind!=='popup');
        if(popup)assert.equal(popup.isClosed(),false);
        if(kind.includes('form'))assert.equal(await startup.getByRole('textbox',{name:'Pending field'}).inputValue(),'synthetic');
        if(kind==='raw OTP')assert.equal(await startup.locator('[autocomplete="one-time-code"]').isVisible(),true);
        if(kind==='email with blank popup'){
          assert.deepEqual(await pool.autoCloseHeld('probe',{job:{filters},error:review}),{closed:false,reason:'manual_startup_review'});
          assert.equal(await startup.locator('[type="email"]').isVisible(),true);
          assert.equal(popup.isClosed(),false);
        }
        if(kind==='popup'){
          assert.deepEqual(await pool.autoCloseHeld('probe',{job:{filters},error:review}),{closed:true,verified:true,rule:'blank_popup'});
          assert.deepEqual(store.workerHolds(),[]);
        }
      });
    }
  }
});

test('shutdown defers interruption and reopens the pool on worker review refusal',async t=>{
  const browser=await offlineBrowser(t);
  for(const timing of ['during proof','during context close'])await t.test(timing,async t=>{
    const owner=await ownerFor(t,browser),dir=await mkdtemp(path.join(tmpdir(),'pcnx-worker-stop-'));
    owner.close=async()=>{await owner.ctx?.close();owner.ctx=null;owner.page=null;};
    const ownershipKernel={lease:async()=>({owner:{instance:'synthetic'},valid:()=>true,release:async()=>{}})};
    const app=await createServer({port:0,stateDir:dir,downloads:dir,runner:owner,browserWorkers:2,alertWebhook:'',ownershipKernel,shutdownGraceMs:20,shutdownAbortMs:1500});
    const {workers,queue}=app,entered=deferred(),body=deferred(),closing=deferred(),closeGate=deferred();
    t.after(async()=>{body.resolve();closeGate.resolve();await app.close({forceWorkerReview:true});await rm(dir,{recursive:true,force:true});});
    queue.documents=async (v,id,update,runner)=>{
      entered.resolve(runner);
      if(timing==='during proof')await body.promise;
      else await runner.page.waitForFunction(()=>false,{timeout:10000});
      return {verified:true};
    };
    const job=queue.submit(filters),worker=await entered.promise;
    if(timing==='during proof'){
      const prove=worker.workerTeardownHome.bind(worker);let first=true;
      worker.workerTeardownHome=async opts=>{
        if(!first)return prove(opts);
        first=false;
        await worker.page.setContent(home+form);body.resolve();await queue.wait(job.id);
        return false;
      };
      await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
      assert.notEqual(app.store.job(job.id).code,'INTERRUPTED');
      assert.equal(worker.page.isClosed(),false);
    }else{
      const close=worker.ctx.close.bind(worker.ctx);
      let closeCalls=0;
      worker.ctx.close=async()=>{closeCalls++;closing.resolve();await closeGate.promise;return close();};
      const firstClose=assert.rejects(app.close(),{code:'SHUTDOWN_INCOMPLETE'});
      await Promise.race([closing.promise,firstClose.then(()=>assert.fail('Cancellation did not reach the fixture context close.'))]);
      const ctx=await browser.newContext(),page=await ctx.newPage(),other=new Runner('unused');
      await page.goto(`${origin}/#/home`);await page.setContent(home+form);Object.assign(other,{ctx,page});
      workers.keep('late-review',other,'preserved');
      await firstClose;
      await assert.rejects(app.close(),{code:'SHUTDOWN_INCOMPLETE'});
      assert.equal(queue.closing,true);assert.equal(workers.stopping,true);
      const result=assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
      closeGate.resolve();await result;await queue.wait(job.id);
      assert.equal(closeCalls,1);
      assert.equal(page.isClosed(),false);
    }
    assert.equal(app.server.listening,true);
    assert.equal(queue.closing,false);
    assert.ok(!workers.stopping);
    await workers.acquire('reopened');assert.equal(await workers.release('reopened'),true);
  });
});

test('a document worker keeps its missing original and surviving clean pages',async t=>{
  const browser=await offlineBrowser(t);
  for(const isolate of [true,false]){
    for(const mode of ['normal release','concurrent shutdown','late task page','clean release']){
      await t.test(`${mode}, isolation ${isolate}`,async t=>{
        const owner=await ownerFor(t,browser),dir=await mkdtemp(path.join(tmpdir(),'pcnx-worker-loss-'));
        owner.close=async()=>{await owner.ctx?.close();owner.ctx=null;owner.page=null;};
        const ownershipKernel={lease:async()=>({owner:{instance:'synthetic'},valid:()=>true,release:async()=>{}})};
        const app=await createServer({port:0,stateDir:dir,downloads:dir,runner:owner,browserWorkers:2,alertWebhook:'',ownershipKernel,shutdownGraceMs:20,shutdownAbortMs:1500});
        const {workers,queue,store}=app,entered=deferred(),finish=deferred(),late=mode==='late task page';
        t.after(async()=>{finish.resolve();await app.close({forceWorkerReview:true});await rm(dir,{recursive:true,force:true});});
        queue.policy.isolate_worker_holds=isolate;
        let taskPage,extraPage,calls=0;
        queue.documents=async (v,id,update,runner)=>{
          calls++;
          const anchor=runner.page,ctx=runner.ctx;
          if(late){
            const newPage=ctx.newPage.bind(ctx);
            ctx.newPage=async()=>{
              entered.resolve({runner,anchor,ctx});
              await finish.promise;
              taskPage=await newPage();
              await taskPage.goto(origin+'/#/home');
              extraPage=await newPage();
              await extraPage.goto(origin+'/#/home');
              return taskPage;
            };
          }
          const task=await runner.acquireTaskPage();
          taskPage=task.page;
          runner.busy=true;
          entered.resolve({runner,anchor,ctx});
          try{await finish.promise;return {verified:true};}
          finally{try{await task.release();}finally{runner.busy=false;}}
        };
        const job=queue.submit(filters),{runner,anchor,ctx}=await entered.promise;
        const checkpoint=store.workerHolds()[0],original=workers.active.get(job.id).original;
        assert.equal(original.ctx,ctx);
        assert.equal(original.page,anchor);
        assert.equal(Object.isFrozen(original),true);
        assert.equal(checkpoint.phase,'pending');
        assert.equal(store.job(job.id).state,'running');
        assert.equal(queue.submit(filters).id,job.id);
        assert.equal(calls,1);
        const clean=mode==='clean release';
        if(!clean)await anchor.close();
        if(mode==='concurrent shutdown'||late){
          await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
          assert.equal(queue.closing,false);
          assert.ok(!workers.stopping);
          assert.equal(queue.active.get(job.id).interrupted,undefined);
          assert.equal(store.job(job.id).state,'running');
          assert.deepEqual(store.workerHolds().map(r=>[r.id,r.phase]),[[checkpoint.id,'held']]);
          if(!late)assert.equal(taskPage.isClosed(),false);
        }
        const done=queue.wait(job.id,{timeoutMs:5000});
        finish.resolve();
        const outcome=await done;
        assert.equal(outcome.attempts,1);
        assert.equal(workers.active.size,0);
        if(clean){
          assert.equal(outcome.state,'complete');
          assert.deepEqual(outcome.result,{verified:true});
          assert.equal(taskPage.isClosed(),true);
          assert.equal(anchor.isClosed(),true);
          assert.deepEqual(store.workerHolds(),[]);
          return;
        }
        assert.equal(outcome.state,'failed');
        assert.equal(outcome.code,'WORKER_REVIEW_REQUIRED');
        assert.deepEqual(store.workerHolds().map(r=>[r.id,r.phase]),[[checkpoint.id,'held']]);
        assert.equal(workers.held.get(job.id),runner);
        assert.equal(workers.retained.get(job.id).page,anchor);
        const expectedSurvivors=extraPage?[taskPage,extraPage]:[taskPage];
        assert.deepEqual(workers.heldSurface(job.id).pages,expectedSurvivors);
        assert.equal(workers.heldSurface(job.id).loss,1);
        assert.equal(taskPage.isClosed(),false);
        assert.equal(owner.page.isClosed(),false);
        assert.equal(workers.outs.size,0);
        const status=await (await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();
        assert.equal(status.worker_review.state,'acknowledgment_required');
        assert.equal(status.paused_for_report_review,true);
        assert.equal(await workers.reviewResolved(),false);
        const retry=queue.submit(filters);
        assert.notEqual(retry.id,job.id);
        assert.equal(queue.submit(filters).id,retry.id);
        assert.equal(store.job(retry.id).state,'queued');
        assert.equal(calls,1);
        const {lost}=queue.workerReview.inspect(),survivors=queue.workerReview.liveLost(lost);
        assert.equal(await workers.resolveLost(survivors,()=>true),true);
        assert.ok(expectedSurvivors.every(page=>page.isClosed()));
        queue.workerReview.acknowledge(lost);
        assert.deepEqual(store.workerHolds(),[]);
        assert.equal(store.job(job.id).code,'WORKER_REVIEW_REQUIRED');
      });
    }
  }
});

test('task ownership failure before switching tabs retains the live anchor and task pages',async t=>{
  const browser=await offlineBrowser(t),owner=await ownerFor(t,browser),pool=new BrowserWorkers(owner,2);
  const store=new Store(':memory:');t.after(()=>store.close());
  const journal=workerReviewJournal({store,workers:pool});
  const worker=await pool.acquire('early-task'),{ctx,page:anchor}=worker,newPage=ctx.newPage.bind(ctx);
  let taskPage,extraPage;
  ctx.newPage=async()=>{
    taskPage=await newPage();
    extraPage=await newPage();
    return taskPage;
  };
  await assert.rejects(worker.acquireTaskPage(),review);
  assert.equal(worker.page,anchor);
  assert.equal(await pool.release('early-task',{preserve:true}),false);
  assert.equal(pool.retained.get('early-task').page,anchor);
  const pages=[anchor,taskPage,extraPage];
  assert.deepEqual(pool.heldSurface('early-task').pages,pages);
  assert.deepEqual(journal.inspect().lost,[]);
  assert.deepEqual(store.workerHolds().map(row=>row.phase),['held']);
  assert.equal(await pool.reviewResolved(),false);
  assert.ok(pages.every(page=>!page.isClosed()));
  await Promise.all([taskPage,extraPage].map(page=>page.goto(origin+'/#/home')));
  assert.equal(await pool.reviewResolved(),true);
  assert.ok(pages.every(page=>page.isClosed()));
  assert.deepEqual(store.workerHolds(),[]);
});

test('a late worker invalidates a cancellation proof without closing either context',async t=>{
  const browser=await offlineBrowser(t),owner=await ownerFor(t,browser),pool=new BrowserWorkers(owner,2);
  const store=new Store(':memory:');t.after(()=>store.close());
  workerReviewJournal({store,workers:pool});
  const first=await pool.acquire('first'),entered=deferred(),finish=deferred();
  const prove=first.workerTeardownHome.bind(first);
  first.workerTeardownHome=async()=>{entered.resolve();await finish.promise;return prove();};
  let interrupted=false;
  const cancelled=assert.rejects(pool.cancel(()=>{interrupted=true;}),{code:'WORKER_REVIEW_REQUIRED'});
  await entered.promise;
  let second;
  try{second=await pool.acquire('late');}
  finally{finish.resolve();}
  await cancelled;
  assert.equal(interrupted,false);
  assert.equal(first.page.isClosed(),false);
  assert.equal(second.page.isClosed(),false);
  assert.deepEqual(store.workerHolds().map(row=>row.phase),['pending','pending']);
  assert.deepEqual(await Promise.all([pool.release('first'),pool.release('late')]),[true,true]);
  assert.deepEqual(store.workerHolds(),[]);
});
