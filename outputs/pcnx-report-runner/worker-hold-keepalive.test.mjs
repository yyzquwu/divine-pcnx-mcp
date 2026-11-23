import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {holdPolicy} from './hold-policy.mjs';
import {keepAliveSkip,startKeepAlive,HOME_URL} from './keep-alive.mjs';
import {lockRepairSkip,startLockRepair} from './lock-repair.mjs';
import {pageKind} from './harmless-close.mjs';

// o-worker-hold (Nov 13 2026): one retained, isolated worker window (a completed census whose own window could not return
// Home) must not stop the MAIN window from being kept alive or lock-repaired. Synthetic objects only; nothing here can
// reach PCNX. The retained window's page and context throw on any action, so the tests prove nothing touches it.
const tick=()=>new Promise(r=>setImmediate(r));
async function until(fn){for(let i=0;i<500&&!fn();i++)await tick();assert.ok(fn());}
const census={report:'census',start_date:'2026-11-01',end_date:'2026-11-13',programs:['ALL'],format:'xlsx'};
// Every property other than the readable ones is an action that records itself and throws ('then' and symbols excepted,
// so promise resolution and inspection do not count as touching the window).
const guard=(target,label,touched)=>new Proxy(target,{get:(t,k)=>k in t||typeof k==='symbol'||k==='then'?t[k]:(...a)=>{touched.push(label+String(k));throw Error(`worker ${label}${String(k)} must not be called`);}});

// The worker's own window: Locked at a form route, in its own context. Only url/isClosed/evaluate (the allow-list's
// read-only probe) and ctx.pages/ctx.browser are readable; every action throws.
function lockedWorkerWindow(browser){
  const touched=[];
  const page=guard({url:()=>'https://lasapcpcnx.netsmartcloud.com/#/form/sessionid/SYNTHETIC',isClosed:()=>false,opener:async()=>null,
    evaluate:async()=>({editable_values:0,savers:false,logout:false,divine:true,dialogs:0,submits:[],discard:false,secret:0,login:true,hash:'#/form/sessionid/SYNTHETIC'})},'page.',touched);
  const ctx=guard({pages:()=>[page],browser:()=>browser},'ctx.',touched);
  return {page,ctx,touched};
}

class SyntheticWorkers extends BrowserWorkers{
  constructor(owner,limit,windowBrowser){super(owner,limit);this.windowBrowser=windowBrowser;this.windows=[];}
  async acquire(id){
    if(this.active.has(id)||this.active.size>=this.capacity())throw new ReportError('BUSY','busy',409);
    const w=lockedWorkerWindow(this.windowBrowser);this.windows.push(w);
    const owned=new Set([w.page]);
    const r={id,ctx:w.ctx,page:w.page,ownedPages:owned,createdPages:new Set(),status:async()=>({state:'ready'}),
      run:async()=>({cleanup_warning:'The verified report was saved, but PCNX could not finish returning Home. The browser was kept open for review.'}),
      close:async()=>{throw Error('the retained window must not be closed');}};
    this.active.set(id,{runner:r});return r;
  }
  async release(id,{preserve=false,interrupted=false}={}){const slot=this.active.get(id);if(!slot)return;this.active.delete(id);if(!interrupted&&preserve){this.keep(id,slot.runner,'preserved');return false;}return true;}
}

// The main window: a dedicated page in its own context and browser, at exact PCNX Home.
function mainRunner({locked=false}={}){
  const moves=[];
  const page={locked,url:()=>HOME_URL,isClosed:()=>false,evaluate:async()=>page.locked,viewportSize:()=>({width:1600,height:900}),mouse:{move:async(x,y)=>{moves.push([x,y]);}},
    click:()=>{throw Error('never clicks');},keyboard:{press:()=>{throw Error('never types');}}};
  const browser={name:'main-browser'};
  const runner={page,ctx:{pages:()=>[page]},browser,busy:false,authPending:false,passwordSubmission:null,connects:0,signedIn:!locked,
    status:async()=>({state:runner.signedIn?'ready':'sign_in_required'}),close:async()=>{},billingLifetime:{state:{},unresolved:()=>false},
    isAuthenticated:async()=>runner.signedIn,reportReviewResolved:async()=>runner.signedIn&&!page.locked,
    connect:async o=>{assert.deepEqual(o,{interactive:false,noRelaunch:true});runner.connects++;page.locked=false;runner.signedIn=true;return {state:'ready'};}};
  return {runner,page,moves,browser};
}

// Drives the production sequence through the real Queue and BrowserWorkers bookkeeping: the census completes and is saved,
// its window is kept (preserved), the allow-list declines it, and it becomes a local out. Queue idle, no hold.
async function retainedFixture(t,{locked=false,sameBrowser=false}={}){
  const main=mainRunner({locked});
  const workers=new SyntheticWorkers(main.runner,4,sameBrowser?main.browser:{name:'worker-browser'});
  const s=new Store(':memory:');
  const q=new Queue(s,main.runner,'unused',async()=>({}),{workers,policy:holdPolicy({})});
  t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  const j=q.submit(census);await q.wait(j.id);await until(()=>!q.busy);
  const done=s.job(j.id);
  assert.equal(done.state,'complete');assert.deepEqual([done.worker_hold.scope,done.worker_hold.reason],['worker','preserved']);
  assert.equal(q.paused,false);assert.equal(s.queueHold(),null);assert.equal(s.count(['queued','running','waiting_sign_in']),0);
  const st=workers.status();assert.deepEqual([st.active,st.review_required,st.available],[0,1,3]);assert.deepEqual(st.out.map(o=>o.reason),['preserved']);
  const slot={connecting:false};
  const withConnectSlot=async fn=>{const r=await q.exclusive(async()=>{if(slot.connecting||q.closing)return null;slot.connecting=true;try{return await fn();}finally{slot.connecting=false;}});return r?.value??null;};
  const reconnect={failures:0,check:()=>null,noteVerifiedHome:async()=>true};
  const win=workers.windows[0];
  return {...main,workers,q,s,slot,withConnectSlot,reconnect,win,isConnecting:()=>slot.connecting};
}
const untouched=f=>assert.deepEqual(f.win.touched,[],'nothing clicked, typed, navigated or closed in the retained window');

test('keep-alive: one retained worker and an idle queue still nudge the clean authenticated main Home',async t=>{
  const f=await retainedFixture(t);
  assert.equal(await keepAliveSkip({runner:f.runner,queue:f.q,isConnecting:f.isConnecting}),null);
  const k=startKeepAlive({runner:f.runner,queue:f.q,isConnecting:f.isConnecting,minutes:2});
  try{
    assert.equal(await k.tick(),null);assert.equal(await k.tick(),null);
    assert.equal(k.state.nudges,2);assert.equal(f.moves.length,2);assert.deepEqual(k.state.skip_counts,{});
  }finally{k.stop();}
  untouched(f);
});

test('keep-alive: every main-page skip reason still skips with a retained worker present, and is counted',async t=>{
  const f=await retainedFixture(t);
  const k=startKeepAlive({runner:f.runner,queue:f.q,isConnecting:f.isConnecting,minutes:2});t.after(()=>k.stop());
  const cases=[
    ['closing',()=>{f.q._closing=true;},()=>{f.q._closing=false;}],
    ['busy',()=>{f.q.busy=true;},()=>{f.q.busy=false;}],
    ['busy',()=>{f.q.paused=true;},()=>{f.q.paused=false;}],
    ['busy',()=>{f.slot.connecting=true;},()=>{f.slot.connecting=false;}],
    ['busy',()=>{f.q.active.set('main-job',{parallel:false});},()=>{f.q.active.delete('main-job');}],
    ['auth_in_progress',()=>{f.runner.authPending=true;},()=>{f.runner.authPending=false;}],
    ['auth_in_progress',()=>{f.runner.passwordSubmission={};},()=>{f.runner.passwordSubmission=null;}],
    ['auth_in_progress',()=>{f.runner.busy=true;},()=>{f.runner.busy=false;}],
    ['other_page',()=>{const p=f.page,o={isClosed:()=>false};f.runner.ctx={pages:()=>[p,o]};},()=>{const p=f.page;f.runner.ctx={pages:()=>[p]};}],
    ['not_home',()=>{f.page.url=()=>'https://lasapcpcnx.netsmartcloud.com/#/form/x';},()=>{f.page.url=()=>HOME_URL;}],
    ['locked',()=>{f.page.locked=true;},()=>{f.page.locked=false;}],
    ['not_clean_home',()=>{f.runner.reportReviewResolved=async()=>false;},()=>{f.runner.reportReviewResolved=async()=>true;}],
    ['no_page',()=>{f.runner.page=null;},()=>{f.runner.page=f.page;}],
  ];
  const counts={};
  for(const [want,set,reset] of cases){set();assert.equal(await k.tick(),want,want);counts[want]=(counts[want]||0)+1;reset();}
  assert.equal(f.moves.length,0,'no nudge on any unsafe surface');
  assert.deepEqual(k.state.skip_counts,counts);
  assert.equal(await k.tick(),null);assert.equal(f.moves.length,1);
  untouched(f);
});

test('lock repair: main page Locked with one retained isolated worker gets its one gated reconnect',async t=>{
  const f=await retainedFixture(t,{locked:true});
  assert.equal(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,workers:f.workers,isConnecting:f.isConnecting}),null);
  const repair=startLockRepair({runner:f.runner,queue:f.q,reconnect:f.reconnect,workers:f.workers,isConnecting:f.isConnecting,withConnectSlot:f.withConnectSlot,pollMs:3600000});
  t.after(()=>repair.stop());
  assert.equal(await repair.tick(),'ready');assert.equal(f.runner.connects,1);assert.equal(repair.state.attempts,1);
  assert.equal(await repair.tick(),'not_locked');assert.equal(f.runner.connects,1,'one attempt; the repaired page is left alone');
  assert.equal(f.workers.held.size,1,'the retained window stays out of the pool for a person');untouched(f);
});

test('lock repair still refuses for every main-page reason with a retained isolated worker present',async t=>{
  const f=await retainedFixture(t,{locked:true});
  const skip=()=>lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,workers:f.workers,isConnecting:f.isConnecting});
  f.q._closing=true;assert.equal(await skip(),'closing');f.q._closing=false;
  f.q.busy=true;assert.equal(await skip(),'busy');f.q.busy=false;
  f.q.paused=true;assert.equal(await skip(),'busy');f.q.paused=false;
  f.slot.connecting=true;assert.equal(await skip(),'busy');f.slot.connecting=false;
  f.q.active.set('main-job',{parallel:false});assert.equal(await skip(),'busy');f.q.active.delete('main-job');
  // Pending work, stored directly (no submit, so no pump starts it).
  const j=f.s.save({id:'pending-synthetic',filters:census,state:'queued',priority:'interactive',created_at:new Date().toISOString(),attempts:0});
  assert.equal(await skip(),'work_pending');f.s.save({...f.s.job(j.id),state:'failed',code:'SYNTHETIC',finished_at:new Date().toISOString()});
  f.runner.authPending=true;assert.equal(await skip(),'auth_in_progress');f.runner.authPending=false;
  f.runner.passwordSubmission={};assert.equal(await skip(),'auth_in_progress');f.runner.passwordSubmission=null;
  const p=f.page,o={isClosed:()=>false};f.runner.ctx={pages:()=>[p,o]};assert.equal(await skip(),'other_page');f.runner.ctx={pages:()=>[p]};
  f.page.locked=false;assert.equal(await skip(),'not_locked');f.page.locked=true;
  f.runner.page=null;assert.equal(await skip(),'no_page');f.runner.page=p;
  assert.equal(await skip(),null);assert.equal(f.runner.connects,0);untouched(f);
});

test('lock repair keeps refusing when the retained window is not provably apart from the main browser',async t=>{
  // A worker context inside the main browser: a reconnect's background handoff closes that browser, so it stays refused.
  const same=await retainedFixture(t,{locked:true,sameBrowser:true});
  const sameSkip=()=>lockRepairSkip({runner:same.runner,queue:same.q,reconnect:same.reconnect,workers:same.workers,isConnecting:same.isConnecting});
  assert.equal(await sameSkip(),'worker_retained');
  // 0.18.49: the shared-browser window stops blocking only when the main window is visible AND its loaded config keeps it
  // visible (no background handoff can close the browser). Every partial or unknown combination still refuses.
  same.runner.headless=false;assert.equal(await sameSkip(),'worker_retained','no loaded config');
  same.runner.auth={cfg:{}};assert.equal(await sameSkip(),'worker_retained','config does not say headless:false');
  same.runner.auth={cfg:{headless:true}};assert.equal(await sameSkip(),'worker_retained');
  same.runner.auth={cfg:{headless:false}};same.runner.headless=true;assert.equal(await sameSkip(),'worker_retained','main already in a background browser');
  same.runner.headless=undefined;assert.equal(await sameSkip(),'worker_retained');
  same.runner.headless=false;assert.equal(await sameSkip(),null,'visible main window that stays visible: repair may run');
  same.q.workerHoldGlobal=true;assert.equal(await sameSkip(),'worker_retained','a global hold still refuses');same.q.workerHoldGlobal=false;
  same.runner.auth=null;same.runner.headless=undefined;
  const f=await retainedFixture(t,{locked:true});
  const skip=()=>lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,workers:f.workers,isConnecting:f.isConnecting});
  // A global review hold on a retained window.
  f.q.workerHoldGlobal=true;assert.equal(await skip(),'worker_retained');f.q.workerHoldGlobal=false;
  // A retained window that is not a local out (for example a global-hold window kept beside it).
  const r={ctx:{browser:()=>({name:'other'})}};f.workers.keep('global-window',r,'surface_unsafe');assert.equal(await skip(),'worker_retained');f.workers.forget(f.workers.heldKey('global-window'),true);
  // Browser unknown (closed context, no browser(), or browser() throws): fail closed.
  const held=[...f.workers.held.values()][0],ctx=held.ctx;
  held.ctx=null;assert.equal(await skip(),'worker_retained');
  held.ctx={pages:()=>[]};assert.equal(await skip(),'worker_retained');
  held.ctx={browser:()=>{throw Error('synthetic');}};assert.equal(await skip(),'worker_retained');
  held.ctx={browser:()=>null};assert.equal(await skip(),'worker_retained');
  held.ctx=ctx;assert.equal(await skip(),null);
  // Workers without the new check (an older pool) keep today's refusal.
  assert.equal(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,workers:{held:new Map([['x',{}]])},isConnecting:f.isConnecting}),'worker_retained');
  assert.equal(f.runner.connects+same.runner.connects,0);
});

test('a Locked worker window is not on the harmless allow-list (unchanged): it stays for a person',async()=>{
  const w=lockedWorkerWindow({name:'worker-browser'});
  assert.equal(await pageKind(w.page,{anchor:true,job:{filters:census}}),'unknown');
  assert.deepEqual(w.touched,[]);
});
