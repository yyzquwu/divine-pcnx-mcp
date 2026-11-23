import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {BrowserWorkers} from './browser-workers.mjs';
import {Queue} from './queue.mjs';
import {Runner,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {Store} from './store.mjs';

const filters={report:'census',programs:['ALL'],start_date:'2026-11-01',end_date:'2026-11-22',format:'xlsx'};
const at=()=>new Date().toISOString();
test('a lost worker starts one value-free alert across repeated status checks',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-lost-alert-')),file=path.join(dir,'alerts.jsonl'),store=new Store(':memory:');
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const since=at();
  store.beginWorkerHold(randomUUID(),'synthetic-private-job',since,'held');
  const queue=new Queue(store,{},dir,null,{alerts:{file}});
  assert.equal(queue.workerReview.inspect().lost.length,1);
  assert.throws(()=>queue.workerReview.requireAvailable(),{code:'WORKER_REVIEW_ACK_REQUIRED'});
  const lines=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(lines.length,1);
  const {at:timestamp,...alert}=lines[0];assert.ok(Date.parse(timestamp));
  assert.deepEqual(alert,{event:'pcnx_hold_started',kind:'worker_review',code:'WORKER_REVIEW_ACK_REQUIRED',since,report:null,count:1});
});
const job=(id,state,extra={})=>({id,state,filters,created_at:at(),attempts:1,...extra});
async function fixture(t){
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-worker-restart-')),privateDir=path.join(dir,'private');
  await mkdir(privateDir);
  const apps=[];
  t.after(async()=>{for(const app of apps.reverse())await app.close({forceWorkerReview:true});await rm(dir,{recursive:true,force:true});});
  const file=path.join(privateDir,'reports.sqlite'), open=()=>new Store(file);
  const launch=async(runner,options={})=>{
    const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
    const app=await createServer({port:0,stateDir:dir,downloads:dir,runner,ownershipKernel,alertWebhook:'',autoRecoverPollMs:50,...options});
    apps.push(app);
    const request=async(route,body,{attended=false,token=true}={})=>{
      const headers={...(token?{'X-PCNX-Token':app.token}:{}),...(attended?{Origin:app.base,'Sec-Fetch-Site':'same-origin'}:{})};
      const options=body===undefined?{headers}:{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)};
      const r=await fetch(app.base+route,options);return {status:r.status,data:await r.json()};
    };
    return {app,request,status:async()=>(await request('/api/status')).data};
  };
  return {file,open,launch};
}

test('restart distinguishes active checkpoints from verified teardown, queued work and legacy job history',async t=>{
  const f=await fixture(t);
  let store=f.open();
  // A pre-lifecycle database had only job history and the older queue-wide hold table.
  store.db.exec("DROP TABLE active_worker_holds; DELETE FROM store_migrations WHERE id='active-worker-holds-v1'");
  store.save(job('legacy-settled','complete',{worker_hold:{scope:'worker'}}));
  store.close();
  store=f.open();
  const pool=new BrowserWorkers({},4),q=new Queue(store,{},'.',null,{workers:pool});
  assert.equal(q.paused,false);
  assert.deepEqual(store.workerHolds(),[]);
  for(const [id,state] of [['pending-result','complete'],['running-worker','running'],['waiting-worker','waiting_sign_in'],['cleaned','complete']]){
    store.save(job(id,state,state==='complete'?{result:{verified:true}}:{}));
    pool.workerReviewBegin(id);
  }
  pool.workerReviewRelease('cleaned',true);
  pool.keep('waiting-worker',{},'preserved');
  assert.deepEqual(store.workerHolds().map(r=>[r.job_id,r.phase]),[['pending-result','pending'],['running-worker','pending'],['waiting-worker','held']]);
  store.save(job('pre-browser-crash','running'));
  store.save(job('unstarted','queued'));
  store.close();

  store=f.open();
  try{
    const restored=new Queue(store,{},'.');
    assert.equal(restored.pauseReason,'report_review');
    assert.equal(restored.workerReview.inspect().lost.length,3);
    assert.throws(()=>restored.resume({reviewed:true}),{code:'WORKER_REVIEW_ACK_REQUIRED'});
    assert.deepEqual(store.job('pending-result').result,{verified:true});
    assert.equal(store.job('pending-result').state,'complete');
    assert.equal(store.job('cleaned').state,'complete');
    for(const id of ['running-worker','waiting-worker'])assert.equal(store.job(id).code,'INTERRUPTED');
    assert.equal(store.job('pre-browser-crash').requeues,1);
    assert.equal(store.job('unstarted').state,'queued');
  }finally{store.close();}
});

test('Connect keeps a retained serial task closed to new work until attended recovery succeeds',async t=>{
  const f=await fixture(t);
  let recoveries=0,opens=0;
  const runner={taskReviewOrigin:{serial:true},page:{isClosed:()=>true},status:async()=>({state:'review_required'}),
    open:async()=>{opens++;},reportReviewResolved:async()=>false,close:async()=>{},
    recoverSerialTaskHome:async current=>{recoveries++;assert.equal(current(),true);return false;}};
  const api=await f.launch(runner,{browserWorkers:1});
  api.app.queue.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED'});
  const post=async attended=>api.request('/api/session/open',{attended},{attended});
  assert.equal((await post(false)).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal(recoveries,0);
  assert.equal((await post(true)).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal(recoveries,1);assert.equal(opens,0);assert.equal(api.app.store.queueReview(),true);
});
function mainRunner({ready=true}={}){
  let proofValid=ready;
  const state={ready,connects:0,opens:0,loseProof:false,presented:0,closes:0};
  const runner={
    status:async()=>({state:state.ready?'ready':'closed'}),
    reportReviewResolved:async()=>state.ready,
    attendedHomeProof:async options=>{
      assert.deepEqual(options,{liveAuth:true});
      if(!state.ready)return null;
      proofValid=true;
      return {refresh:async()=>{if(state.loseProof)proofValid=false;return true;},valid:()=>proofValid,dispose:async()=>{}};
    },
    connect:async()=>{state.connects++;return runner.status();},
    open:async function(options){assert.equal(options.interactive,true);assert.ok(options.attended);state.opens++;installMainWindow(this,state,false);return this.status();},
    close:async()=>{},shutdownSurface:async()=>({safe:true})
  };
  return {runner,state};
}

function installMainWindow(runner,state,headless){
  let connected=true;
  const page={url:()=>origin+'/#/home',isClosed:()=>!connected,bringToFront:async()=>{assert.equal(headless,false);state.presented++;}};
  const ctx={browser:()=>browser,pages:()=>connected?[page]:[]};
  const browser={isConnected:()=>connected,contexts:()=>connected?[ctx]:[],close:async()=>{connected=false;state.closes++;}};
  Object.assign(runner,{page,ctx,browser,headless});
}

test('lost surface requires current attended acknowledgment and a stable Home, with chart and billing review separate',async t=>{
  const f=await fixture(t),seed=f.open();
  seed.beginWorkerHold(randomUUID(),'lost',at(),'held');
  seed.save(job('lost','waiting_sign_in'));
  seed.queueReview(true,{code:'REPORT_DATE_REVIEW_REQUIRED',report:'census'});
  seed.close();
  const {runner,state}=mainRunner({ready:false}),api=await f.launch(runner);
  let recoveries=0;
  runner.billingLifetime.recover=async()=>{recoveries++;};
  const {generation}= (await api.status()).worker_review;
  assert.equal(api.app.store.job('lost').code,'INTERRUPTED');
  for(const body of [{},{interactive:false},{attended:true},{billing_recovery:'catalog_only_after_review'},{billing_recovery:'enable'}]){
    assert.equal((await api.request('/api/session/open',body,{attended:body.attended===true})).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  }
  assert.equal(state.connects,0);
  assert.equal(recoveries,0);
  const request=(action,gen=generation,options={attended:true})=>api.request('/api/session/worker-review',{action,generation:gen},options);
  assert.equal((await request('acknowledge',generation,{attended:true,token:false})).status,401);
  assert.equal((await request('acknowledge',generation,{})).status,403);
  assert.equal((await request('open')).status,200);
  assert.equal(state.opens,1);
  assert.equal((await request('acknowledge')).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  state.ready=true;state.loseProof=true;
  assert.equal((await request('acknowledge')).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  assert.equal(api.app.store.workerHolds().length,1);
  state.loseProof=false;
  api.app.store.beginWorkerHold(randomUUID(),'second',at(),'held');
  assert.equal((await request('acknowledge')).data.code,'WORKER_REVIEW_CHANGED');
  const current=(await api.status()).worker_review.generation;
  assert.equal((await request('open',current)).status,200);
  const acknowledged=await request('acknowledge',current);
  assert.equal(acknowledged.status,200);
  assert.equal(acknowledged.data.paused_for_report_review,true);
  assert.equal(api.app.store.queueHold().code,'REPORT_DATE_REVIEW_REQUIRED');
  assert.equal((await request('acknowledge',current)).data.code,'WORKER_REVIEW_CHANGED');
  assert.deepEqual(api.app.store.workerHolds(),[]);
  assert.equal(recoveries,0);
  assert.equal((await api.request('/api/session/open',{})).status,200);
  assert.equal(recoveries,1);
  assert.equal(api.app.store.queueHold(),null);
});

function syntheticSurface(){
  let home=false,closed=false;
  const page={context:()=>shadowFreeContext,url:()=>origin+'/#/home',isClosed:()=>closed,evaluate:async()=>({home,logout:home,divine:home,clear:home})};
  const ctx={pages:()=>closed?[]:[page]};
  const r={page,ctx,workerTeardownHome:async()=>home,close:async()=>{closed=true;r.ctx=null;r.page=null;}};
  return {r,toHome:()=>{home=true;},closeOriginal:()=>{closed=true;},closed:()=>closed};
}

function multiSurface(count=2){
  const state={home:true,closes:0,shown:0,beforeProof:null,beforeClose:null};
  const pages=Array.from({length:count},()=>{
    let closed=false;
    return {context:()=>shadowFreeContext,url:()=>origin+'/#/home',isClosed:()=>closed,remove:()=>{closed=true;},
      evaluate:async()=>({home:state.home,logout:true,divine:true,clear:state.home}),
      bringToFront:async()=>{assert.equal(closed,false);state.shown++;}};
  });
  const ctx={pages:()=>pages.filter(p=>!p.isClosed())};
  const r={ctx,page:pages[0],headless:false,workerTeardownHome:async function(options){
    assert.ok(options.allowedPages.includes(this.page));
    assert.ok(!this.page.isClosed());
    await state.beforeProof?.();
    return state.home;
  },close:async({context=ctx}={})=>{
    assert.equal(context,ctx);state.closes++;
    await state.beforeClose?.();
    for(const page of pages)page.remove();
    r.ctx=null;r.page=null;
  }};
  return {r,pages,state};
}

const review=(api,action,generation)=>api.request('/api/session/worker-review',{action,generation},{attended:true});

for(const [index,kind] of ['anchor','popup'].entries()){
  test(`loss of the original ${kind} requires acknowledgment and proof of the survivor`,async t=>{
    const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
    const api=await f.launch(main),{app}=api,surface=multiSurface();
    app.store.save(job('partial','waiting_sign_in'));
    app.workers.workerReviewBegin('partial');
    const key=app.workers.keep('partial',surface.r,'preserved');
    app.workers.markOut(key,{job_id:'partial',since:at()});
    surface.pages[index].remove();
    assert.equal(await app.workers.resolveOuts(),0);
    assert.equal(await app.workers.reviewResolved(),false);
    assert.equal((await app.workers.autoCloseHeld(key)).reason,'changed');
    assert.equal(surface.state.closes,0);
    assert.equal(app.workers.capacity(),3);
    await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
    assert.equal(surface.pages[1-index].isClosed(),false);
    const {generation}=(await api.status()).worker_review;
    assert.equal((await review(api,'open',generation)).status,200);
    assert.equal(surface.state.shown,1);
    surface.state.home=false;
    assert.equal((await review(api,'acknowledge',generation)).data.code,'WORKER_REVIEW_REQUIRED');
    assert.equal(app.store.workerHolds().length,1);
    assert.equal(surface.state.closes,0);
    surface.state.home=true;
    assert.equal((await review(api,'acknowledge',generation)).status,200);
    assert.equal(surface.state.closes,1);
    assert.equal(surface.pages[1-index].isClosed(),true);
    assert.equal(app.store.job('partial').code,'INTERRUPTED');
    assert.equal(app.workers.capacity(),4);
    assert.deepEqual(app.store.workerHolds(),[]);
  });
}

test('a second vanished original changes the acknowledgment generation during proof',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const api=await f.launch(main),{app}=api,surface=multiSurface(3);
  app.workers.keep('changed',surface.r,'preserved');
  surface.pages[1].remove();
  const {generation}=(await api.status()).worker_review;
  assert.equal((await review(api,'open',generation)).status,200);
  const inside=Promise.withResolvers(),finish=Promise.withResolvers();
  surface.state.beforeProof=async()=>{inside.resolve();await finish.promise;};
  const pending=review(api,'acknowledge',generation);
  await inside.promise;
  surface.pages[2].remove();
  finish.resolve();
  assert.equal((await pending).data.code,'WORKER_REVIEW_CHANGED');
  assert.equal(surface.state.closes,0);
  assert.equal(surface.pages[0].isClosed(),false);
  const latest=(await api.status()).worker_review.generation;
  assert.notEqual(latest,generation);
  assert.equal((await review(api,'acknowledge',latest)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await review(api,'open',latest)).status,200);
  assert.equal((await review(api,'acknowledge',latest)).status,200);
});

test('a foreign page in the retained inventory cannot pass teardown by reaching Home',async()=>{
  const pool=new BrowserWorkers({},4),surface=multiSurface();
  surface.r.ownedPages=new Set([surface.pages[0]]);
  const key=pool.keep('foreign',surface.r,'preserved');
  pool.markOut(key,{job_id:'foreign',since:at()});
  await pool.presentHeldReview(()=>true);
  assert.equal(surface.state.shown,1);
  assert.equal(await pool.resolveOuts(),0);
  assert.equal(await pool.reviewResolved(),false);
  assert.equal(surface.state.closes,0);
});

test('a changed second worker during the first close leaves a recoverable acknowledgment batch',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const api=await f.launch(main),{app}=api,a=multiSurface(),b=multiSurface();
  app.workers.keep('first',a.r,'preserved');
  app.workers.keep('second',b.r,'preserved');
  a.pages[0].remove();b.pages[1].remove();
  const {generation}=(await api.status()).worker_review;
  assert.equal((await review(api,'open',generation)).status,200);
  a.state.beforeClose=()=>{b.state.home=false;};
  assert.equal((await review(api,'acknowledge',generation)).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal(a.state.closes,1);
  assert.equal(b.state.closes,0);
  assert.equal(app.store.workerHolds().length,2);
  assert.equal((await api.status()).worker_review.generation,generation);
  b.state.home=true;
  assert.equal((await review(api,'acknowledge',generation)).status,200);
  assert.equal(a.state.closes,1);
  assert.equal(b.state.closes,1);
  assert.deepEqual(app.store.workerHolds(),[]);
});

test('verified live teardown preserves waiting and queued coalescing and a running retry that starts during proof',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const pool=new BrowserWorkers({},4),queue=new Queue(store,{},'.',null,{workers:pool});
  queue.pump=async()=>{};
  for(const [index,state] of ['waiting_sign_in','queued','running'].entries()){
    const id=`coalesced-${state}`,scope={...filters,start_date:`2026-11-0${index+1}`},surface=multiSurface();
    const earlier=job(id,'waiting_sign_in',{filters:scope,last_started_at:at()});
    store.save(earlier);
    pool.workerReviewBegin(id);
    const key=pool.keep(id,surface.r,'preserved');
    pool.markOut(key,{job_id:id,since:at()});
    const inside=Promise.withResolvers(),finish=Promise.withResolvers();
    surface.state.beforeProof=async()=>{inside.resolve();await finish.promise;};
    const settling=pool.resolveOuts();
    await inside.promise;
    const current={...earlier,state,attempts:state==='running'?2:1};
    if(state==='running')pool.workerReviewBegin((store.save(current)).id);
    else store.save(current);
    const row=state==='running'?store.workerHolds().at(-1):null;
    assert.equal(queue.submit(scope).id,id);
    const joining=state==='waiting_sign_in'?null:queue.wait(id);
    finish.resolve();
    assert.equal(await settling,1);
    assert.deepEqual([store.job(id).state,store.job(id).attempts],[state,current.attempts]);
    assert.deepEqual(store.workerHolds(),row?[row]:[]);
    assert.equal(queue.submit(scope).id,id);
    if(row)pool.workerReviewRelease(id,true);
    store.save({...current,state:'complete',result:{verified:true}});
    queue.notify(id);
    if(joining)assert.deepEqual((await joining).result,{verified:true});
  }
});

test('loss acknowledgment and crash interruption only apply to their bound attempt, including v1 import',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const api=await f.launch(main),{app}=api,surface=multiSurface();
  app.store.save(job('newer','waiting_sign_in'));
  app.workers.workerReviewBegin('newer');
  app.workers.keep('newer',surface.r,'preserved');
  app.store.save(job('newer','waiting_sign_in',{attempts:2,last_started_at:at()}));
  surface.pages[0].remove();
  const {generation}=(await api.status()).worker_review;
  assert.equal((await review(api,'open',generation)).status,200);
  assert.equal((await review(api,'acknowledge',generation)).status,200);
  assert.deepEqual([app.store.job('newer').state,app.store.job('newer').attempts],['waiting_sign_in',2]);
  assert.equal(app.queue.submit(filters).id,'newer');

  await app.close({forceWorkerReview:true});
  let store=f.open();
  const pool=new BrowserWorkers({},4);
  new Queue(store,{},'.',null,{workers:pool});
  for(const id of ['stale-only','latest-pending']){
    store.save(job(id,'waiting_sign_in'));
    pool.workerReviewBegin(id);
    pool.keep(id,multiSurface().r,'preserved');
    store.save(job(id,id==='stale-only'?'queued':'running',{attempts:2,last_started_at:at()}));
    if(id==='latest-pending')pool.workerReviewBegin(id);
  }
  store.close();
  store=f.open();
  new Queue(store,{},'.');
  assert.equal(store.job('stale-only').state,'queued');
  assert.equal(store.job('latest-pending').code,'INTERRUPTED');
  store.settleWorkerHolds(store.workerHolds());
  store.db.exec("DROP TABLE worker_hold_attempts; DELETE FROM store_migrations WHERE id='worker-hold-attempts-v1'");
  store.db.prepare('INSERT INTO active_worker_holds VALUES (?,?,?,?)').run('legacy-row','legacy',at(),'held');
  store.save(job('legacy','waiting_sign_in'));
  store.close();
  store=f.open();
  try{
    new Queue(store,{},'.');
    assert.equal(store.workerHolds()[0].attempt,null);
    assert.equal(store.job('legacy').code,'INTERRUPTED');
  }finally{store.close();}
});

test('a partially lost worker remains gated after restart and its bound attempt is never replayed',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const before=await f.launch(main),surface=multiSurface();
  before.app.store.save(job('partial-restart','waiting_sign_in'));
  before.app.workers.workerReviewBegin('partial-restart');
  before.app.workers.keep('partial-restart',surface.r,'preserved');
  surface.pages[0].remove();
  const old=(await before.status()).worker_review.generation;
  await before.app.close({forceWorkerReview:true});
  const after=await f.launch(mainRunner().runner);
  const {generation}= (await after.status()).worker_review;
  assert.notEqual(generation,old);
  assert.equal(after.app.store.job('partial-restart').code,'INTERRUPTED');
  assert.equal((await review(after,'acknowledge',old)).data.code,'WORKER_REVIEW_CHANGED');
  assert.equal((await review(after,'open',generation)).status,200);
  assert.equal((await review(after,'acknowledge',generation)).status,200);
  assert.equal(after.app.store.job('partial-restart').attempts,1);
  assert.equal(after.app.store.job('partial-restart').code,'INTERRUPTED');
  assert.deepEqual(after.app.store.workerHolds(),[]);
});

test('a healthy headless Home must give way to a presented headed Home before acknowledgment',async t=>{
  const f=await fixture(t),seed=f.open();
  seed.beginWorkerHold(randomUUID(),'lost',at(),'held');seed.close();
  const {runner,state}=mainRunner();
  installMainWindow(runner,state,true);
  const api=await f.launch(runner);
  const {generation}=(await api.status()).worker_review;
  const headless=runner.page;
  assert.equal((await review(api,'acknowledge',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal(api.app.store.workerHolds().length,1);
  state.loseProof=true;
  assert.equal((await review(api,'open',generation)).data.code,'WORKER_REVIEW_UNAVAILABLE');
  assert.equal(runner.page,headless);
  assert.equal(state.closes,0);
  state.loseProof=false;
  assert.equal((await review(api,'open',generation)).status,200);
  assert.deepEqual([state.closes,state.opens,state.presented,runner.headless],[1,1,1,false]);
  assert.notEqual(runner.page,headless);
  assert.equal((await review(api,'acknowledge',generation)).status,200);
});

test('native Chrome presents a headed local fixture before accepting lost-worker review',{skip:process.platform!=='win32',timeout:60000},async t=>{
  const f=await fixture(t),seed=f.open(),{chromium}=await import('playwright');
  seed.beginWorkerHold(randomUUID(),'lost',at(),'held');seed.close();
  const browsers=[],modes=[];
  t.after(async()=>{for(const browser of browsers)await browser.close();});
  const launch=async options=>{
    const browser=await chromium.launch({...options,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
      '--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
    modes.push(options.headless);browsers.push(browser);
    const newContext=browser.newContext.bind(browser);
    browser.newContext=async opts=>{
      const ctx=await newContext({...opts,serviceWorkers:'block'});
      await ctx.routeWebSocket('**/*',ws=>ws.close());
      await ctx.route('**/*',route=>route.request().url()===origin+'/'
        ?route.fulfill({contentType:'text/html',body:'<!doctype html><div>AVPM | DIVI | Synthetic</div><button>Logout</button>'})
        :route.abort('blockedbyclient'));
      return ctx;
    };
    return browser;
  };
  const runner=new Runner(f.file,{chromium:{launch}});
  const hidden=await launch({channel:'chrome',headless:true});
  const ctx=await hidden.newContext(),page=await ctx.newPage();
  await page.goto(origin+'/#/home');
  Object.assign(runner,{browser:hidden,ctx,page,headless:true,auth:{
    cfg:{reuse_session:false,auto_sign_in:false,headless:true},session:{cookies:[],origins:[]}
  }});
  const api=await f.launch(runner);
  const {generation}=(await api.status()).worker_review;
  assert.equal((await review(api,'acknowledge',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await review(api,'open',generation)).status,200);
  assert.deepEqual(modes,[true,false]);
  assert.equal(hidden.isConnected(),false);
  assert.equal(runner.headless,false);
  const cdp=await runner.ctx.newCDPSession(runner.page);
  try{
    const {windowId,bounds}=await cdp.send('Browser.getWindowForTarget');
    assert.ok(windowId>0&&bounds.width>0&&bounds.height>0);
    assert.notEqual(bounds.windowState,'minimized');
  }finally{await cdp.detach();}
  assert.equal((await review(api,'acknowledge',generation)).status,200);
});

test('graceful stop refuses a live local review and ordinary worker Home can still clear it',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const api=await f.launch(main),{app}=api,surface=syntheticSurface();
  const key=app.workers.keep('local',surface.r,'preserved');
  app.workers.markOut(key,{job_id:'local',since:at()});
  assert.equal(app.queue.paused,false);
  assert.equal(app.workers.capacity(),3);
  assert.deepEqual(app.store.workerHolds().map(r=>r.phase),['held']);
  assert.equal((await api.request('/api/service/stop',{})).data.reason,'worker_review_required');
  await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
  assert.equal(app.queue.closing,false);
  assert.equal(surface.closed(),false);
  assert.equal(await app.workers.resolveOuts(),0);
  surface.toHome();
  const original=surface.r.ctx;
  surface.r.ctx={...original};
  assert.equal(await app.workers.resolveOuts(),0);
  surface.r.ctx=original;
  assert.equal(await app.workers.resolveOuts(),1);
  assert.equal(surface.closed(),true);
  assert.deepEqual(app.store.workerHolds(),[]);
  await app.close();
  const restarted=await f.launch(mainRunner().runner);
  assert.equal((await restarted.status()).worker_review,undefined);
});

test('an externally closed original cannot pass the live Home check',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const api=await f.launch(main),{app}=api,surface=syntheticSurface();
  const key=app.workers.keep('closed',surface.r,'preserved');
  app.workers.markOut(key,{job_id:'closed',since:at()});
  surface.toHome();surface.closeOriginal();
  assert.equal(await app.workers.resolveOuts(),0);
  assert.equal(await app.workers.reviewResolved(),false);
  const {generation}=(await api.status()).worker_review;
  assert.equal((await api.request('/api/session/worker-review',{action:'open',generation},{attended:true})).status,200);
  assert.equal((await api.request('/api/session/worker-review',{action:'acknowledge',generation},{attended:true})).status,200);
  assert.equal(app.workers.held.size,0);
  assert.deepEqual(app.store.workerHolds(),[]);
});

test('shutdown timeout leaves an active unverified worker and its shared browser open',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  let ownerCloses=0;main.close=async()=>{ownerCloses++;};
  const {app}=await f.launch(main,{shutdownGraceMs:1,shutdownAbortMs:1000}),surface=syntheticSurface();
  const id='active-surface',active={parallel:true};
  app.workers.workerReviewBegin(id);
  app.workers.active.set(id,{runner:surface.r,original:Object.freeze({ctx:surface.r.ctx,page:surface.r.page})});
  app.queue.active.set(id,active);
  try{
    await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
    assert.equal(ownerCloses,0);
    assert.equal(app.queue.closing,false);
    assert.equal(app.workers.stopping===true,false);
    assert.equal(active.interrupted,undefined);
    assert.equal(surface.closed(),false);
    assert.deepEqual(app.store.workerHolds().map(r=>r.phase),['pending']);
    surface.toHome();
    assert.equal(await app.workers.release(id),true);
    assert.deepEqual(app.store.workerHolds(),[]);
  }finally{
    app.queue.active.delete(id);
    app.workers.active.delete(id);
  }
});

test('an explicit reviewed stop preserves the durable row for the next service',async t=>{
  const f=await fixture(t),main=Object.assign(new Runner(f.file),mainRunner().runner);
  const {app}=await f.launch(main),surface=syntheticSurface();
  app.workers.keep('forced',surface.r,'preserved');
  app.store.save(job('forced','complete',{result:{verified:true}}));
  await app.close({forceWorkerReview:true});
  assert.equal(surface.closed(),true);
  const restarted=await f.launch(mainRunner().runner);
  assert.equal((await restarted.status()).worker_review.state,'acknowledgment_required');
  assert.deepEqual(restarted.app.store.job('forced').result,{verified:true});
});

test('a lost worker blocks startup billing recovery and acknowledgment leaves billing review pending',async t=>{
  const f=await fixture(t),seed=f.open(),owner={instance:randomUUID()};
  seed.beginWorkerHold(randomUUID(),'lost',at(),'held');seed.close();
  const {runner}=mainRunner();
  let unresolved=true,cleanups=0,recoveries=0;
  runner.billingLifetime={
    owner,state:{},unresolved:()=>unresolved,
    cleanProfiles:async()=>{cleanups++;},
    recover:async()=>{recoveries++;unresolved=false;}
  };
  const api=await f.launch(runner,{ownershipKernel:{lease:async()=>({owner,valid:()=>true,release:async()=>{}})}});
  assert.deepEqual([cleanups,recoveries],[0,0]);
  const {generation}=(await api.status()).worker_review;
  assert.equal((await api.request('/api/session/worker-review',{action:'open',generation},{attended:true})).status,200);
  assert.equal((await api.request('/api/session/worker-review',{action:'acknowledge',generation},{attended:true})).status,200);
  assert.equal(api.app.store.queueHold().report,'eob-summary');
  assert.deepEqual([cleanups,recoveries],[0,0]);
  assert.equal((await api.request('/api/session/open',{})).status,200);
  assert.equal(recoveries,1);
  assert.equal(api.app.store.queueHold(),null);
});

test('journal refusal blocks new browser checkpoints and ordinary resume',()=>{
  const store=new Store(':memory:');
  try{
    const pool=new BrowserWorkers({},4),q=new Queue(store,{},'.',null,{workers:pool});
    store.beginWorkerHold=()=>{throw Error('synthetic write failure');};
    assert.throws(()=>pool.workerReviewBegin('unopened'),{code:'WORKER_HOLD_JOURNAL_UNAVAILABLE'});
    assert.equal(q.paused,true);
    assert.throws(()=>q.resume({reviewed:true}),{code:'WORKER_HOLD_JOURNAL_UNAVAILABLE'});
    assert.deepEqual(store.workerHolds(),[]);
  }finally{store.close();}
});

test('a damaged journal fails startup instead of looking like an empty review list',async t=>{
  const f=await fixture(t),seed=f.open();
  seed.db.exec('DROP TABLE active_worker_holds');
  seed.close();
  await assert.rejects(f.launch(mainRunner().runner),{code:'WORKER_HOLD_JOURNAL_UNAVAILABLE'});
});

test('a damaged attempt journal cannot turn a bound checkpoint into a legacy interruption',async t=>{
  const f=await fixture(t),seed=f.open();
  seed.save(job('retry','waiting_sign_in'));
  seed.beginWorkerHold(randomUUID(),'retry',at(),'held',{bindAttempt:true});
  seed.save(job('retry','waiting_sign_in',{attempts:2}));
  seed.db.exec('DROP TABLE worker_hold_attempts');
  seed.close();
  await assert.rejects(f.launch(mainRunner().runner),{code:'WORKER_HOLD_JOURNAL_UNAVAILABLE'});
  const check=f.open();
  try{assert.deepEqual([check.job('retry').state,check.job('retry').attempts],['waiting_sign_in',2]);}
  finally{check.close();}
});

test('a stop during lost-worker verification prevents acknowledgment and keeps the row on restart',async t=>{
  const f=await fixture(t),seed=f.open();
  seed.beginWorkerHold(randomUUID(),'lost',at(),'held');seed.close();
  const {runner}=mainRunner();
  const proofEntered=Promise.withResolvers(),continueProof=Promise.withResolvers();
  runner.attendedHomeProof=async()=>({
    refresh:async()=>{proofEntered.resolve();await continueProof.promise;return true;},
    valid:()=>true,dispose:async()=>{}
  });
  const api=await f.launch(runner),{app}=api;
  const {generation}=(await api.status()).worker_review;
  assert.equal((await api.request('/api/session/worker-review',{action:'open',generation},{attended:true})).status,200);
  const acknowledgment=api.request('/api/session/worker-review',{action:'acknowledge',generation},{attended:true});
  await proofEntered.promise;
  const stopped=app.close();
  try{assert.equal(app.queue.closing,true);}finally{continueProof.resolve();}
  assert.equal((await acknowledgment).data.code,'WORKER_REVIEW_UNAVAILABLE');
  await stopped;
  const restarted=await f.launch(mainRunner().runner);
  const hold=(await restarted.status()).worker_review;
  assert.equal(hold.state,'acknowledgment_required');
  assert.notEqual(hold.generation,generation);
});

test('shutdown skips billing recovery when the worker journal fails while the owner closes',async t=>{
  const f=await fixture(t),{runner}=mainRunner();
  const entered=Promise.withResolvers(), finish=Promise.withResolvers();
  runner.run=async()=>{entered.resolve();await finish.promise;return {verified:true};};
  const {app}=await f.launch(runner,{shutdownGraceMs:0});
  const journal=app.queue.workerReview,inspect=journal.inspect;
  let fault=false,recoveries=0;
  journal.inspect=()=>fault?{fault:true,lost:[]}:inspect();
  runner.billingLifetime.recover=async()=>{recoveries++;};
  runner.close=async()=>{fault=true;finish.resolve();};
  const job=app.queue.submit(filters);
  try{
    await entered.promise;
    await assert.rejects(app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
    assert.equal(recoveries,0);
    assert.equal(app.store.job(job.id).code,'INTERRUPTED');
    assert.equal(app.server.listening,true);
    assert.equal(app.queue.closing,false);
  }finally{journal.inspect=inspect;finish.resolve();}
});
