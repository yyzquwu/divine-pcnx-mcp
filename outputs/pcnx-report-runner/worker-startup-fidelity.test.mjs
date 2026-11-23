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

test('worker and document startup keep original surfaces and checkpoints',async t=>{
  const browser=await offlineBrowser(t);
  for(const entry of ['acquire','documents']){
    for(const kind of ['expired form','throw over form','raw OTP','email with blank popup','dialog','popup','closed page','replaced context','unknown Home','known sign-out']){
      await t.test(`${entry} with ${kind}`,async t=>{
        const owner=await ownerFor(t,browser),pool=new BrowserWorkers(owner,1),store=new Store(':memory:');
        t.after(()=>store.close());
        workerReviewJournal({store,workers:pool});
        let startup,originalContext,popup;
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
        assert.equal(retained.page,startup);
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
      worker.ctx.close=async()=>{closing.resolve();await closeGate.promise;return close();};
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
      assert.equal(page.isClosed(),false);
    }
    assert.equal(app.server.listening,true);
    assert.equal(queue.closing,false);
    assert.ok(!workers.stopping);
    await workers.acquire('reopened');assert.equal(await workers.release('reopened'),true);
  });
});
