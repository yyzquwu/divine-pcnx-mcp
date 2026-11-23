import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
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
    pool.workerReviewBegin(id);
    store.save(job(id,state,state==='complete'?{result:{verified:true}}:{}));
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

function mainRunner({ready=true}={}){
  let proofValid=ready;
  const state={ready,connects:0,opens:0,loseProof:false};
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
    open:async options=>{assert.equal(options.interactive,true);assert.ok(options.attended);state.opens++;return runner.status();},
    close:async()=>{},shutdownSurface:async()=>({safe:true})
  };
  return {runner,state};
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
  const page={url:()=>origin+'/#/home',isClosed:()=>closed,evaluate:async()=>({home,logout:home,divine:home,clear:home})};
  const ctx={pages:()=>closed?[]:[page]};
  const r={page,ctx,workerTeardownHome:async()=>home,close:async()=>{closed=true;r.ctx=null;r.page=null;}};
  return {r,toHome:()=>{home=true;},closeOriginal:()=>{closed=true;},closed:()=>closed};
}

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
  app.workers.active.set(id,{runner:surface.r});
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
