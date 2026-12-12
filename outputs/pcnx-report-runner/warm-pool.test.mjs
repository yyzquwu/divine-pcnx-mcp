// Warm worker windows (Dec 8 2026, browser-workers.mjs): a worker window whose job finished at proved clean signed-in Home
// is parked and handed to the next job instead of being closed and a new one signed in.
// The REAL BrowserWorkers runs against the fake browser world of proof-workers-support.mjs / prop-workers-support.mjs.
// Synthetic only: no patient data, no network, no real browser. Chart numbers like 000999 are invented.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {ReportError,origin} from './report.mjs';
import {BrowserWorkers,warmPolicy,warmLockedClose,WARM_DEFAULTS,WARM_LOG,KEEP_PERSON_TABS} from './browser-workers.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {holdPolicy,settleWorkerHold} from './hold-policy.mjs';
import {jobTiming} from './job-timing.mjs';
import {ProbeWorld,patchProbes,HOME,fakeQueue,retain} from './prop-workers-support.mjs';

let restore;
before(()=>{restore=patchProbes({realTeardown:true});WARM_LOG.enabled=false;});
after(()=>{restore?.();WARM_LOG.enabled=true;});

// Fake pages that also answer the warm discard rule's one in-page read (value-free facts).
class WarmWorld extends ProbeWorld{
  page(ctx){
    const p=super.page(ctx),w=this,plain=p.evaluate;
    p.evaluate=async(fn,arg)=>{
      if(arg&&typeof arg==='object'&&arg.warm_facts===true){
        w.factReads=(w.factReads||0)+1;await w.tick();if(p.closed)throw new Error('Target closed');if(p.unreadable)throw new Error('Synthetic unreadable page');
        return {origin_pcnx:p.url_.startsWith(origin+'/'),dialogs:p.surface==='dialog'?1:0,submits:p.surface==='form'?1:0,discard:p.surface==='form',lock_control:p.surface==='locked',typed:0};
      }
      return plain(fn,arg);
    };
    return p;
  }
}
// An injectable clock: now, setTimeout and clearTimeout, advanced by hand.
function clock(t0=Date.parse('2026-12-08T10:00:00.000Z')){
  const c={t:t0,timers:[],seq:0,now:()=>c.t,
    setTimeout:(fn,ms)=>{const h={id:++c.seq,at:c.t+Math.max(0,ms),fn,unrefd:false,unref(){h.unrefd=true;return h;}};c.timers.push(h);return h;},
    clearTimeout:h=>{c.timers=c.timers.filter(x=>x!==h);},
    advance(ms){c.t+=ms;const due=c.timers.filter(h=>h.at<=c.t).sort((a,b)=>a.at-b.at);c.timers=c.timers.filter(h=>!due.includes(h));for(const h of due)h.fn();}};
  return c;
}
const IDLE=240000;
function pool({limit=2,warm=true,opts={}}={}){
  const world=new WarmWorld(),owner=world.owner(),c=clock(),outs=[];
  owner.status=async()=>({state:'ready'});owner.close=async()=>{};
  const calls={boot:0,newContext:0};
  const boot=owner.bootstrapTaskSession;
  owner.bootstrapTaskSession=Object.assign(async(...a)=>{calls.boot++;return boot(...a);},{__autoReconnectGated:true});
  const nc=owner.browser.newContext.bind(owner.browser);owner.browser.newContext=async(...a)=>{calls.newContext++;return nc(...a);};
  const w=new BrowserWorkers(owner,limit,{autoClose:false,warm:warm?{now:c.now,setTimeout:c.setTimeout,clearTimeout:c.clearTimeout,onOut:o=>outs.push(o),...opts}:false});
  const mine=()=>world.contexts.filter(x=>x!==owner.ctx);
  return {world,owner,w,c,calls,outs,created:()=>mine().length,open:()=>mine().filter(x=>!x.closed).length};
}
async function job(w,id,{completed=true,surface}={}){const r=await w.acquire(id);if(surface)r.page.surface=surface;const released=await w.release(id,{completed});return {r,released};}
const parkedRunners=w=>w.parked.map(e=>e.r);
// Replace the owner's anchor page (a reconnect in the main window): the seed identity changes.
function newOwnerPage(world,owner){owner.page.closed=true;const p=world.page(owner.ctx);p.url_=HOME;owner.ctx.pages_.push(p);owner.page=p;world.ownerParts.page=p;}

// ---- config and pure rules ---------------------------------------------------------------------------------------
test('warmPolicy: the switch defaults on when the key is absent; every value falls back to its default when invalid, never throws',()=>{
  assert.deepEqual(warmPolicy({}),{...WARM_DEFAULTS});
  assert.deepEqual(warmPolicy(undefined),{...WARM_DEFAULTS});
  assert.deepEqual(warmPolicy(null),{...WARM_DEFAULTS});
  assert.deepEqual(WARM_DEFAULTS,{warm_workers:true,warm_worker_idle_seconds:240,warm_worker_max_jobs:40,warm_worker_max_age_minutes:45});
  assert.equal(warmPolicy({warm_workers:false}).warm_workers,false);
  assert.equal(warmPolicy({warm_workers:'false'}).warm_workers,true);
  assert.deepEqual(warmPolicy({warm_worker_idle_seconds:30,warm_worker_max_jobs:200,warm_worker_max_age_minutes:1}),{warm_workers:true,warm_worker_idle_seconds:30,warm_worker_max_jobs:200,warm_worker_max_age_minutes:1});
  for(const bad of [29,541,1.5,'240',null,-1,Infinity])assert.equal(warmPolicy({warm_worker_idle_seconds:bad}).warm_worker_idle_seconds,240);
  for(const bad of [0,201,2.5,'40'])assert.equal(warmPolicy({warm_worker_max_jobs:bad}).warm_worker_max_jobs,40);
  for(const bad of [0,241,'45',NaN])assert.equal(warmPolicy({warm_worker_max_age_minutes:bad}).warm_worker_max_age_minutes,45);
  const hostile=new Proxy({},{get(){throw new Error('hostile');}});
  assert.deepEqual(warmPolicy(hostile),{...WARM_DEFAULTS});
});
test('warmLockedClose: closes only a single own PCNX page showing its lock or sign-in control with no dialog, form, Discard or typed text; anything unread or unknown keeps it',()=>{
  const lock={read:'ok',pages:1,own_page:true,origin_pcnx:true,dialogs:0,submits:0,discard:false,lock_control:true,typed:0};
  assert.equal(warmLockedClose(lock),true);
  for(const [k,v] of [['read','unreadable'],['read','skipped'],['pages',2],['pages',0],['own_page',false],['origin_pcnx',false],['dialogs',1],['submits',1],['discard',true],['lock_control',false],['typed',1],['dialogs','0'],['lock_control','true']])
    assert.equal(warmLockedClose({...lock,[k]:v}),false,`${k}=${v}`);
  for(const bad of [null,undefined,{},'lock',[],new Proxy({},{get(){throw new Error('hostile');}})])assert.equal(warmLockedClose(bad),false);
  fc.assert(fc.property(fc.record({read:fc.constantFrom('ok','unreadable','skipped'),pages:fc.nat(3),own_page:fc.boolean(),origin_pcnx:fc.boolean(),dialogs:fc.nat(2),submits:fc.nat(2),discard:fc.boolean(),lock_control:fc.boolean(),typed:fc.nat(2)}),f=>{
    assert.equal(warmLockedClose(f),f.read==='ok'&&f.pages===1&&f.own_page&&f.origin_pcnx&&!f.dialogs&&!f.submits&&!f.discard&&f.lock_control&&!f.typed);
  }),{numRuns:500});
});

// ---- 1. switch off ---------------------------------------------------------------------------------------------
test('1 | switch off (the constructor default): one context created, signed in and closed per job, exactly as before',async()=>{
  for(const opts of [{warm:false},{}]){
    const world=new WarmWorld(),owner=world.owner();let boots=0;
    const boot=owner.bootstrapTaskSession;owner.bootstrapTaskSession=Object.assign(async(...a)=>{boots++;return boot(...a);},{__autoReconnectGated:true});
    const w='warm' in opts?new BrowserWorkers(owner,2,{autoClose:false,warm:false}):new BrowserWorkers(owner,2,{autoClose:false});
    for(const id of ['a','b','c']){const r=await w.acquire(id);assert.equal(r.warmReused,undefined,'no reuse mark when off');assert.equal(await w.release(id,{completed:true}),true);assert.ok(r.ctx===null);}
    const mine=world.contexts.filter(x=>x!==owner.ctx);
    assert.equal(mine.length,3);assert.ok(mine.every(x=>x.closed));assert.equal(boots,3);
    assert.equal(w.parked.length,0);assert.deepEqual(w.status().warm,{enabled:false,parked:0,opened:0,reused:0,discarded:{idle:0,unusable:0,limit:0,invalidated:0,stopping:0},retained:0,released_later:0,last_reuse_at:null});
  }
});

// ---- 2. two jobs in a row ----------------------------------------------------------------------------------------
test('2 | two jobs one after the other: one context, one sign-in routing; the second acquire creates and routes nothing and gets the same window',async()=>{
  const x=pool();
  const a=await x.w.acquire('a');assert.equal(a.warmReused,false);
  assert.equal(await x.w.release('a',{completed:true}),true);
  assert.equal(x.open(),1,'the window stays open, parked');assert.deepEqual(parkedRunners(x.w),[a]);
  assert.equal(x.w.active.size,0);assert.equal(x.w.held.size,0);
  const before={nc:x.calls.newContext,boot:x.calls.boot,pages:x.world.pages.length};
  const b=await x.w.acquire('b');
  assert.equal(b,a,'the parked window is handed to the next job');assert.equal(b.ownerJob,'b');assert.equal(b.warmReused,true);
  assert.deepEqual({nc:x.calls.newContext,boot:x.calls.boot,pages:x.world.pages.length},before,'no newContext, no routing, no new page');
  assert.equal(x.created(),1);assert.equal(x.calls.boot,1);
  const s=x.w.status().warm;assert.equal(s.reused,1);assert.equal(s.opened,1);assert.equal(s.parked,0);assert.equal(s.enabled,true);
  assert.equal(s.last_reuse_at,new Date(x.c.now()).toISOString());
  await x.w.close();assert.equal(x.open(),0);
});

// ---- 3. four at once, then four more ------------------------------------------------------------------------------
test('3 | four jobs at once, then four more: four contexts in total',async()=>{
  const x=pool({limit:4});
  const first=await Promise.all(['a','b','c','d'].map(id=>x.w.acquire(id)));
  assert.equal(x.created(),4);
  assert.deepEqual(await Promise.all(['a','b','c','d'].map(id=>x.w.release(id,{completed:true}))),[true,true,true,true]);
  assert.equal(x.w.parked.length,4);
  const second=await Promise.all(['e','f','g','h'].map(id=>x.w.acquire(id)));
  assert.equal(x.created(),4,'no fifth context');assert.equal(x.calls.boot,4);
  assert.deepEqual(new Set(second),new Set(first));assert.equal(new Set(second).size,4);
  assert.equal(x.w.status().warm.reused,4);
  await Promise.all(['e','f','g','h'].map(id=>x.w.release(id,{completed:true})));
  assert.equal(x.w.parked.length+x.w.active.size+x.w.held.size,4);
  await x.w.close();assert.equal(x.open(),0);
});

// ---- 4. reuse refused ----------------------------------------------------------------------------------------------
// Each case through the real Queue: job 1 parks its window, the case changes it, job 2 runs. The parked window is closed or
// retained as a local out (warm_surface); a fresh window serves job 2; the queue is never paused.
const DOC={report:'patient-documents',action:'lookup',query:'SYNTHETIC 000999',programs:['ALL'],format:'json'};
function queueOn(x){
  const s=new Store(':memory:'),q=new Queue(s,x.owner,'unused',async()=>({}),{workers:x.w,alerts:{},policy:holdPolicy({})});
  q.documents=async(v,id,update,r)=>{if(v.query==='FAIL')throw new ReportError('PCNX_TIMEOUT','synthetic failure',502);return {worker:r.ownerJob};};
  return {s,q,run:async f=>{const j=q.submit(f??{...DOC,query:'SYNTHETIC '+Math.random()});await q.pump();return q.wait(j.id,{timeoutMs:5000});},
    done:async()=>{q.closing=true;for(let i=0;i<50&&q.busy;i++)await new Promise(r=>setImmediate(r));s.close();}};
}
const CASES={
  owner_changed:{change:x=>newOwnerPage(x.world,x.owner),path:'closed',reason:'invalidated'},
  second_page:{change:async(x,r)=>{const p=await r.ctx.newPage();p.url_=HOME;},path:'retained',reason:'unusable'},
  dialog:{change:(x,r)=>{r.page.surface='dialog';},path:'retained',reason:'unusable'},
  locked:{change:(x,r)=>{r.page.surface='locked';r.page.authed=false;},path:'closed',reason:'unusable'}
};
for(const [name,k] of Object.entries(CASES))test(`4 | reuse refused (${name}): ${k.path}, a fresh window serves the job, the queue is never paused`,async()=>{
  const x=pool({limit:2}),Q=queueOn(x);
  try{
    const j1=await Q.run();assert.equal(j1.state,'complete');assert.equal(j1.performance.worker_reused,false);
    const [r1]=parkedRunners(x.w);assert.ok(r1);const ctx1=r1.ctx;
    await k.change(x,r1);
    const j2=await Q.run();
    assert.equal(j2.state,'complete',JSON.stringify(j2));assert.equal(j2.performance.worker_reused,false,'a fresh window served it');
    assert.equal(x.created(),2);assert.equal(x.calls.boot,2);
    assert.equal(Q.q.paused,false);assert.equal(Q.s.queueHold(),null);assert.equal(Q.q.workerHoldGlobal,false);
    const st=x.w.status();assert.equal(st.warm.discarded[k.reason],1);
    if(k.path==='closed'){assert.equal(ctx1.closed,true);assert.equal(x.w.held.size,0);assert.equal(st.warm.retained,0);assert.equal(x.outs.length,0);}
    else{
      assert.equal(ctx1.closed,false,'never closed');assert.equal(x.w.held.size,1);
      const key=[...x.w.held.keys()][0];assert.equal(x.w.held.get(key),r1);assert.equal(x.w.heldReason(key),'warm_surface');assert.ok(x.w.outs.has(key));assert.equal(x.w.outsLocal(),true);
      assert.deepEqual(st.out.map(o=>o.reason),['warm_surface']);assert.equal(st.warm.retained,1);assert.equal(x.outs.length,1);
      // The existing watch returns it to the pool once a person puts it back at clean Home.
      for(const p of r1.ctx.pages())if(p!==r1.page)p.closed=true;r1.page.surface='home';
      assert.equal(await x.w.resolveOuts(),1);assert.equal(x.w.held.size,0);assert.equal(ctx1.closed,true);
    }
    const j3=await Q.run();assert.equal(j3.state,'complete');assert.equal(j3.performance.worker_reused,true,'the fresh window was parked and reused');
  }finally{await Q.done();await x.w.close();}
});
test('4 | a retained parked window never counts toward the cluster rule: the next retained job window stays a local out',async()=>{
  const x=pool({limit:4});
  await job(x.w,'a');const [r]=parkedRunners(x.w);r.page.surface='dialog';
  await x.w.acquire('b');assert.equal(x.w.held.size,1);
  await x.w.release('b',{completed:true});
  const q=fakeQueue(x.w,{worker_hold_window_minutes:30,auto_close_harmless_windows:false});
  const {key}=await retain(x.w,'c');const j={id:'c',filters:{report:'census'}};
  await settleWorkerHold(q,j,key,{code:'PCNX_TIMEOUT'});
  assert.equal(j.worker_hold.scope,'worker',JSON.stringify(j.worker_hold));assert.equal(q.workerHoldGlobal,false);assert.deepEqual(q.holds,[]);
  await x.w.close();
});

// ---- 5. never parked --------------------------------------------------------------------------------------------
test('5 | a failed job, an interrupted job and a preserved job are never parked',async()=>{
  for(const [mode,opts] of [['failed',{completed:false}],['no-outcome',{}],['interrupted',{completed:true,interrupted:true}],['preserved',{completed:true,preserve:true}]]){
    const x=pool();const r=await x.w.acquire('a'),ctx=r.ctx;
    const res=await x.w.release('a',opts);
    assert.equal(x.w.parked.length,0,mode);
    if(mode==='preserved'){assert.equal(res,false);assert.equal(x.w.heldReason(x.w.heldKey('a')),'preserved');assert.equal(ctx.closed,false);}
    else{assert.equal(res,true,mode);assert.equal(ctx.closed,true,mode);}
    await x.w.close();
  }
  // An unsafe surface on a completed job: today's retained path, not parked.
  const x=pool();const {released}=await job(x.w,'a',{surface:'form'});assert.equal(released,false);assert.equal(x.w.parked.length,0);assert.equal(x.w.heldReason(x.w.heldKey('a')),'form_open');
  // A task-auth mark or a signed-out page: closed as today.
  for(const spoil of [r=>{r.taskAuthInvalid={context:r.ctx,anchor:r.page};},r=>{r.page.authed=false;}]){
    const y=pool();const r=await y.w.acquire('a');spoil(r);const ctx=r.ctx;assert.equal(await y.w.release('a',{completed:true}),true);assert.equal(ctx.closed,true);assert.equal(y.w.parked.length,0);
  }
});

// ---- 6. idle timer ------------------------------------------------------------------------------------------------
test('6 | the idle timer closes a parked window; one timer, unref\'d, cleared when nothing is parked',async()=>{
  const x=pool();const {r}=await job(x.w,'a');const ctx=r.ctx;
  assert.equal(x.c.timers.length,1);assert.equal(x.c.timers[0].unrefd,true);
  x.c.advance(IDLE-1);await x.w.warmDrain();assert.equal(ctx.closed,false);
  x.c.advance(1);assert.equal(x.w.parked.length,0,'taken out synchronously');await x.w.warmDrain();
  assert.equal(ctx.closed,true);assert.equal(x.w.status().warm.discarded.idle,1);assert.equal(x.c.timers.length,0);
  // Two windows parked at different times: each leaves at its own deadline, still one timer.
  const y=pool();const ra=await y.w.acquire('a'),rb=await y.w.acquire('b');
  await y.w.release('a',{completed:true});y.c.advance(100000);await y.w.release('b',{completed:true});
  assert.equal(y.c.timers.length,1);
  y.c.advance(IDLE-100000);await y.w.warmDrain();assert.deepEqual(parkedRunners(y.w),[rb]);assert.equal(ra.ctx,null);
  y.c.advance(100000);await y.w.warmDrain();assert.equal(y.w.parked.length,0);assert.equal(rb.ctx,null);assert.equal(y.c.timers.length,0);
});
test('6 | timer and acquire in the same tick: the window is either reused or closed, never both',async()=>{
  // Timer first: it takes the window synchronously; the acquire then opens a fresh one.
  {const x=pool();const {r}=await job(x.w,'a');const ctx=r.ctx;
    const pending=x.w.acquire('b');x.c.advance(IDLE);const got=await pending;await x.w.warmDrain();
    assert.notEqual(got,r);assert.equal(ctx.closed,true);assert.equal(x.world.closeCalls.filter(c=>c===ctx).length,1);assert.equal(x.created(),2);
    await x.w.close();}
  // Acquire first: it has taken the window when the timer fires inside its Home proof; the timer finds nothing.
  {const x=pool();const {r}=await job(x.w,'a');const ctx=r.ctx;
    const orig=x.w.requireHome.bind(x.w);let fired=false;x.w.requireHome=async(...a)=>{if(!fired){fired=true;x.c.advance(IDLE);}return orig(...a);};
    const got=await x.w.acquire('b');await x.w.warmDrain();
    assert.equal(fired,true);assert.equal(got,r);assert.equal(ctx.closed,false);assert.equal(x.world.closeCalls.includes(ctx),false);assert.equal(x.w.status().warm.discarded.idle,0);
    await x.w.close();}
});

// ---- 7. limits -------------------------------------------------------------------------------------------------
test('7 | jobs-served limit: the window that reaches it is closed at release, as today',async()=>{
  const x=pool({opts:{maxJobs:2}});
  const {r}=await job(x.w,'a');assert.equal(x.w.parked.length,1);
  const b=await x.w.acquire('b');assert.equal(b,r);const ctx=r.ctx;
  assert.equal(await x.w.release('b',{completed:true}),true);assert.equal(ctx.closed,true);assert.equal(x.w.parked.length,0);
  assert.equal(x.w.status().warm.discarded.limit,1);
  const c=await x.w.acquire('c');assert.notEqual(c,r);assert.equal(x.created(),2);await x.w.close();
});
test('7 | age limit: reached during a job it is closed at release; reached while parked it is closed at the next acquire',async()=>{
  const x=pool({opts:{maxAgeMinutes:1}});
  const r=await x.w.acquire('a'),ctx=r.ctx;x.c.advance(60000);
  assert.equal(await x.w.release('a',{completed:true}),true);assert.equal(ctx.closed,true);assert.equal(x.w.parked.length,0);
  const {r:r2}=await job(x.w,'b');assert.equal(x.w.parked.length,1);x.c.advance(60000);
  const r3=await x.w.acquire('c');await x.w.warmDrain();
  assert.notEqual(r3,r2);assert.equal(r2.ctx,null);assert.equal(x.w.status().warm.discarded.limit,2);
  await x.w.close();
});

// ---- 8. teardown and invalidation ----------------------------------------------------------------------------------
for(const how of ['invalidateAuth','cancel','close','setWarm(false)'])test(`8 | ${how} with parked windows leaves no parked context open`,async()=>{
  const x=pool({limit:3});
  const rs=await Promise.all(['a','b','c'].map(id=>x.w.acquire(id)));
  await Promise.all(['a','b'].map(id=>x.w.release(id,{completed:true})));
  assert.equal(x.w.parked.length,2);
  if(how==='invalidateAuth'){x.w.invalidateAuth();assert.equal(x.w.parked.length,0,'taken synchronously');await x.w.warmDrain();assert.equal(x.w.status().warm.discarded.invalidated,2);}
  else if(how==='cancel'){await x.w.cancel();assert.equal(x.w.status().warm.discarded.stopping,2);}
  else if(how==='close'){await x.w.close();assert.equal(x.w.status().warm.discarded.stopping,2);}
  else{x.w.setWarm(false);await x.w.warmDrain();assert.equal(x.w.status().warm.enabled,false);}
  assert.equal(x.w.parked.length,0);
  for(const r of rs.slice(0,2))assert.equal(r.ctx,null,how);
  assert.equal(x.c.timers.length,0,'no idle timer left');
  if(how==='cancel'||how==='close')assert.equal(x.open(),0);
  else{assert.equal(x.open(),1);await x.w.release('c',{completed:true});}
  if(how==='setWarm(false)')assert.equal(x.w.parked.length,0,'off: closed as today');
  await x.w.close();assert.equal(x.open(),0);
});
test('8 | a background handoff of the owner\'s browser first discards parked windows that live in it; nothing parked keeps today\'s order',async()=>{
  for(const parked of [true,false]){
    const x=pool();const order=[];
    if(parked)await job(x.w,'a');
    x.owner.auth.cfg.headless=true; // the owner is visible now and would hand off to a background browser
    x.owner.background=async()=>{order.push(['background',x.w.parked.length,x.open()]);};
    const opened=x.owner.open;x.owner.open=async(...a)=>{order.push(['open']);return opened(...a);};
    const r=await x.w.acquire('b');
    assert.deepEqual(order,[['open'],['background',0,0]],JSON.stringify({parked,order}));
    assert.equal(r.warmReused,false);if(parked)assert.equal(x.w.status().warm.discarded.invalidated,1);
    await x.w.close();
  }
  // A parked window that cannot be closed (a dialog) is retained, and the handoff is skipped while it is held, as today.
  const x=pool();await job(x.w,'a');x.w.parked[0].r.page.surface='dialog';
  x.owner.auth.cfg.headless=true;let handoffs=0;x.owner.background=async()=>{handoffs++;};
  await x.w.acquire('b');assert.equal(handoffs,0);assert.equal(x.w.held.size,1);assert.equal(x.w.heldReason([...x.w.held.keys()][0]),'warm_surface');
  await x.w.close();
});

test('worker auth | revocation during preparation rejects the prepared lease and frees its slot',async t=>{
  const x=pool();t.after(()=>x.w.close());
  const storage=x.owner.ctx.storageState.bind(x.owner.ctx);
  x.owner.ctx.storageState=async(...a)=>{
    const result=await storage(...a);
    x.w.invalidateAuth();x.owner.taskAuthInvalid=null; // New proof doesn't restore an earlier lease.
    return result;
  };
  await assert.rejects(x.w.acquire('a'),{code:'SIGN_IN_REQUIRED'});
  assert.equal(x.calls.newContext,0);
  assert.equal(x.w.active.size,0);
  assert.equal(x.open(),0);
});

test('worker auth | an independently marked owner is refused while a mark for another anchor is ignored',async t=>{
  const x=pool();t.after(()=>x.w.close());
  x.owner.taskAuthInvalid={context:x.owner.ctx,anchor:x.owner.page};
  await assert.rejects(x.w.acquire('a'),{code:'SIGN_IN_REQUIRED'});
  assert.equal(x.calls.newContext,0);
  newOwnerPage(x.world,x.owner);
  assert.ok(await x.w.acquire('b'));
  assert.equal(x.calls.newContext,1);
});

test('worker auth | revocation during a parked proof discards the old window without opening a replacement',async t=>{
  const x=pool();t.after(()=>x.w.close());
  const {r}=await job(x.w,'a'),ctx=r.ctx;
  const home=x.w.requireHome.bind(x.w);
  x.w.requireHome=async(...a)=>{
    const result=await home(...a);x.w.invalidateAuth();return result;
  };
  await assert.rejects(x.w.acquire('b'),{code:'SIGN_IN_REQUIRED'});
  assert.equal(x.calls.newContext,1);
  assert.equal(x.w.status().warm.reused,0);
  assert.equal(ctx.closed,true);
  assert.equal(x.w.active.size,0);
  assert.equal(x.w.parked.length,0);
  assert.equal(x.c.timers.length,0);
});

test('worker auth | revocation retires an active window on release and verified auth allows new leases',async t=>{
  const x=pool();t.after(()=>x.w.close());
  const a=await x.w.acquire('a'),ctx=a.ctx;
  x.w.invalidateAuth();
  assert.equal(ctx.closed,false,'revocation does not interrupt a running job');
  await assert.rejects(x.w.acquire('b'),{code:'SIGN_IN_REQUIRED'});
  assert.equal(x.calls.newContext,1);
  x.owner.taskAuthInvalid=null; // The fake owner has verified a new session.
  assert.equal(await x.w.release('a',{completed:true}),true);
  assert.equal(ctx.closed,true);
  assert.equal(x.w.parked.length,0);
  const b=await x.w.acquire('b');
  assert.notEqual(b,a);
  assert.equal(x.calls.newContext,2);
  await x.w.release('b',{completed:true});
  assert.equal(await x.w.acquire('c'),b);
});

test('worker auth | revocation before context creation releases the reservation without opening a context',async t=>{
  const x=pool();t.after(()=>x.w.close());
  const browser=x.w.reviewBrowser.bind(x.w);
  x.w.reviewBrowser=async(...a)=>{
    const result=await browser(...a);x.w.invalidateAuth();return result;
  };
  await assert.rejects(x.w.acquire('a'),e=>e.code==='SIGN_IN_REQUIRED'&&!e.worker_auth_failed);
  assert.equal(x.calls.newContext,0);
  assert.equal(x.w.active.size,0);
});

test('worker auth | revoked startup closes an allocated context without handing out a lease',async t=>{
  const x=pool();t.after(()=>x.w.close());
  const create=x.owner.browser.newContext.bind(x.owner.browser);
  x.owner.browser.newContext=async(...a)=>{
    const ctx=await create(...a);x.w.invalidateAuth();return ctx;
  };
  await assert.rejects(x.w.acquire('a'),{code:'SIGN_IN_REQUIRED'});
  assert.equal(x.created(),1);
  assert.equal(x.open(),0);
  assert.equal(x.calls.boot,0);
  assert.equal(x.w.active.size,0);
  assert.equal(x.w.held.size,0);
  assert.equal(x.owner.ctx.closed,false);
});

// ---- 9. property: random sequences on a model pool ------------------------------------------------------------------
const IDS=['a','b','c','d'];
const seen={reused:0,retained:0,idle:0,unusable:0,invalidated:0,limit:0,released_later:0,runs:0};
const MODES=['completed','completed','completed','completed','failed','interrupted','preserve','unsafe'];
const cmd=fc.oneof(
  {weight:8,arbitrary:fc.record({k:fc.constant('job'),id:fc.constantFrom(...IDS),boot:fc.constantFrom('ok','ok','ok','ok','surface','notready'),mode:fc.constantFrom(...MODES)})},
  {weight:3,arbitrary:fc.record({k:fc.constant('acq'),id:fc.constantFrom(...IDS),boot:fc.constantFrom('ok','ok','ok','surface','notready')})},
  {weight:3,arbitrary:fc.record({k:fc.constant('rel'),id:fc.constantFrom(...IDS),mode:fc.constantFrom(...MODES)})},
  {weight:2,arbitrary:fc.record({k:fc.constant('tick'),ms:fc.constantFrom(1000,IDLE-1,IDLE,IDLE+5000)})},
  {weight:1,arbitrary:fc.record({k:fc.constant('invalidate')})},
  {weight:1,arbitrary:fc.record({k:fc.constant('owner')})},
  {weight:3,arbitrary:fc.record({k:fc.constant('surface'),i:fc.nat(3),s:fc.constantFrom('dialog','locked','extra','closed','form','home','unreadable')})},
  {weight:2,arbitrary:fc.record({k:fc.constant('resolve')})},
  {weight:2,arbitrary:fc.record({k:fc.constant('lockout')})},
  {weight:3,arbitrary:fc.record({k:fc.constant('watch')})}
);
async function runModel(limit,cmds,maxJobs){
  const x=pool({limit,opts:{maxJobs}});const {w,world,owner}=x;
  // Home-proof ledger: every requireHome that passed, tagged with the acquire in progress.
  let current=null;const orig=w.requireHome.bind(w);w.requireHome=async(r,...a)=>{const tag=current;await orig(r,...a);tag?.add(r);};
  const leased=new Map();const bad=[];
  const check=step=>{
    const parked=parkedRunners(w),active=[...w.active.values()].map(s=>s.runner).filter(Boolean),held=[...w.held.values()];
    const all=[...parked,...active,...held];
    if(new Set(all).size!==all.length)bad.push('a window in two of parked/active/held');
    if(parked.length+w.active.size+w.held.size>limit)bad.push(`parked ${parked.length} + active ${w.active.size} + held ${w.held.size} > ${limit}`);
    const openCtx=world.contexts.filter(c=>c!==owner.ctx&&!c.closed);
    const live=new Set(all.map(r=>r.ctx).filter(c=>c&&!c.closed));
    if(openCtx.length!==live.size||openCtx.some(c=>!live.has(c)))bad.push(`open contexts ${openCtx.length} != windows ${live.size}`);
    if(owner.ctx.closed||world.closeCalls.includes(owner.ctx))bad.push('the main session was closed');
    for(const k of w.outs.keys())if(!w.held.has(k))bad.push('out without a held window');
    if(w.warmTimer&&!parked.length)bad.push('idle timer armed with nothing parked');
    if(bad.length)throw new Error(`after ${JSON.stringify(step)}: ${bad.join('; ')}`);
  };
  try{
    for(const s of cmds){
      if(s.k==='acq'||s.k==='job'){
        if(w.active.has(s.id))continue;
        world.arm(s.boot);current=new Set();
        try{const r=await w.acquire(s.id);if(!current.has(r))bad.push(`job ${s.id} got a window without a Home proof in its acquire`);leased.set(s.id,r);}
        catch(e){if(!e?.code)bad.push('uncoded acquire error '+e);}
        finally{current=null;world.arm('ok');}
        if(s.k==='job'&&w.active.get(s.id)?.runner){const r=w.active.get(s.id).runner;if(s.mode==='unsafe')r.page.surface='form';await w.release(s.id,{completed:s.mode==='completed',interrupted:s.mode==='interrupted',preserve:s.mode==='preserve'});leased.delete(s.id);}
      }else if(s.k==='rel'){
        const r=w.active.get(s.id)?.runner;if(!r)continue;
        if(s.mode==='unsafe')r.page.surface='form';
        await w.release(s.id,{completed:s.mode==='completed',interrupted:s.mode==='interrupted',preserve:s.mode==='preserve'});leased.delete(s.id);
      }else if(s.k==='tick')x.c.advance(s.ms);
      else if(s.k==='invalidate')w.invalidateAuth();
      else if(s.k==='owner')newOwnerPage(world,owner);
      else if(s.k==='resolve'){ // a person returns every retained window to clean Home; the watch returns it to the pool
        for(const [key,r] of w.held){for(const p of r?.ctx?.pages?.()??[])if(p!==r.page)p.closed=true;if(r?.page&&!r.page.closed){r.page.surface='home';r.page.authed=true;r.page.url_=HOME;r.page.unreadable=false;}if(!w.outs.has(key))w.markOut(key,{job_id:key,code:'WORKER_REVIEW_REQUIRED',report:null,since:new Date().toISOString()});}
        await w.resolveOuts();
      }
      else if(s.k==='lockout'){ // PCNX replaces whatever a retained parked window showed with its lock screen
        for(const [key,r] of w.held)if(w.outs.get(key)?.warm&&r?.page&&!r.page.closed){r.page.surface='locked';r.page.authed=false;r.page.unreadable=false;}
      }else if(s.k==='watch'){ // the 15 s watch pass with no person action: no out other than a warm one leaves unless at clean Home
        const stay=[...w.held].filter(([key,r])=>!w.outs.get(key)?.warm&&!(r?.page&&!r.page.closed&&r.page.surface==='home'&&r.page.authed&&r.page.url_===HOME&&r.ctx.pages().length===1)).map(([key,r])=>[key,r,r.ctx]);
        const lockedWarm=[...w.held].filter(([key,r])=>w.outs.get(key)?.warm&&r?.page&&!r.page.closed&&r.page.surface==='locked'&&!r.page.unreadable&&r.ctx.pages().length===1).map(([key])=>key);
        await w.resolveOuts();
        for(const [key,r,ctx] of stay)if(w.held.get(key)!==r||ctx.closed)bad.push('the watch released a non-warm out that was not at clean Home');
        for(const key of lockedWarm)if(w.held.has(key))bad.push('a warm out showing only the lock screen stayed out');
      }else if(s.k==='surface'){
        const e=w.parked[s.i%Math.max(1,w.parked.length)];if(!e)continue;const p=e.r.page;
        if(s.s==='extra'){const q=await e.r.ctx.newPage();q.url_=HOME;}
        else if(s.s==='closed')p.closed=true;
        else if(s.s==='locked'){p.surface='locked';p.authed=false;}
        else if(s.s==='unreadable'){p.unreadable=true;p.surface='form';}
        else if(s.s==='home'){p.surface='home';p.authed=true;}
        else p.surface=s.s;
      }
      await w.warmDrain();
      check(s);
    }
    for(const id of [...w.active.keys()])await w.release(id,{completed:true});
    await w.warmDrain();check({k:'drain'});
    const st=w.status().warm;seen.runs++;seen.reused+=st.reused;seen.retained+=st.retained;seen.released_later+=st.released_later;for(const k of ['idle','unusable','invalidated','limit'])seen[k]+=st.discarded[k];
  }finally{await w.close().catch(()=>{});}
  const left=world.contexts.filter(c=>c!==owner.ctx&&!c.closed).length;
  if(left)throw new Error(`close left ${left} context(s) open`);
}
test('9 | property: over random acquires, releases, timer ticks, invalidations, owner changes and surface changes, no window is in two places, the pool never exceeds its limit, every handed window passed the Home proof in its own acquire, and open contexts equal the pool\'s windows',async t=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:1,max:4}),fc.array(cmd,{minLength:1,maxLength:40,size:'+1'}),fc.constantFrom(2,40),runModel),
    {numRuns:Number(process.env.PCNX_PROP_RUNS??250)});
  // The generator reaches every path (a property that never parks or never discards would prove nothing).
  for(const k of ['reused','retained','idle','unusable','invalidated','limit','released_later'])assert.ok(seen[k]>0,`no run reached ${k}: ${JSON.stringify(seen)}`);
  t.diagnostic('paths reached: '+JSON.stringify(seen));
});
test('4 | capacity: a parked window kept for review that takes the last free worker puts the job back in line (not failed, no hold); it runs once a worker is free',async()=>{
  const x=pool({limit:2}),Q=queueOn(x);
  try{
    const {key:k1}=await retain(x.w,'person');                          // one window already out for review
    x.w.markOut(k1,{job_id:'person',code:'WORKER_REVIEW_REQUIRED',report:null,since:new Date().toISOString()});
    const j1=await Q.run();assert.equal(j1.state,'complete');assert.equal(x.w.parked.length,1);
    x.w.parked[0].r.page.surface='dialog';                              // the parked window changes while parked
    const j=Q.q.submit({...DOC,query:'SYNTHETIC 000999 SECOND'});await Q.q.pump();
    for(let i=0;i<50&&Q.s.job(j.id).state==='running';i++)await new Promise(r=>setImmediate(r));
    const queued=Q.s.job(j.id);
    assert.equal(queued.state,'queued',JSON.stringify(queued));assert.equal(queued.attempts,0);assert.equal(queued.message,'Waiting for a free browser worker.');
    assert.equal(x.w.held.size,2);assert.equal(x.w.active.size,0);assert.equal(x.created(),2,'no window beyond the limit');
    assert.equal(Q.q.paused,false);assert.equal(Q.s.queueHold(),null);assert.equal(Q.q.workerHoldGlobal,false);
    // A person returns both windows to clean Home; the watch returns them to the pool and the job runs.
    for(const r of x.w.held.values()){r.page.surface='home';r.page.authed=true;r.page.url_=HOME;}
    assert.equal(await x.w.resolveOuts(),2);await Q.q.pump();
    const done=await Q.q.wait(j.id,{timeoutMs:5000});assert.equal(done.state,'complete');assert.equal(done.attempts,1);
  }finally{await Q.done();await x.w.close();}
});

// ---- 10. Queue end to end --------------------------------------------------------------------------------------------
test('10 | Queue.execute records worker_reused; a failed job does not park; the field passes the timing allow-list',async()=>{
  const x=pool({limit:2}),Q=queueOn(x);
  try{
    const a=await Q.run();assert.equal(a.state,'complete');assert.equal(a.performance.worker_reused,false);assert.ok(Number.isSafeInteger(a.performance.worker_acquire_ms));
    assert.equal(x.w.parked.length,1);
    const b=await Q.run();assert.equal(b.state,'complete');assert.equal(b.performance.worker_reused,true);
    const r=x.w.parked[0].r,ctx=r.ctx;
    const f=await Q.run({...DOC,query:'FAIL'});assert.equal(f.state,'failed');assert.equal(f.performance.worker_reused,true);
    assert.equal(x.w.parked.length,0,'a failed job\'s window is never parked');assert.equal(ctx.closed,true);
    assert.equal(jobTiming(b.performance).worker_reused,true);assert.equal(jobTiming({worker_reused:'yes'}).worker_reused,undefined);
    assert.equal(x.created(),1,'all three jobs ran in the one window');
  }finally{await Q.done();await x.w.close();}
  // Switch off: no worker_reused field at all (the job record is as before).
  const y=pool({warm:false}),R=queueOn(y);
  try{const a=await R.run();assert.equal(a.state,'complete');assert.equal('worker_reused' in a.performance,false);assert.equal(y.open(),0);}
  finally{await R.done();await y.w.close();}
});

// ---- Follow-up 1 (Dec 8 2026) ----------------------------------------------------------------------------------------
// FU1-1: a retained parked window (warm_surface) leaves by itself in the watch's resolveOuts pass once it shows only PCNX's
// own lock screen (or its context is gone); the dialog keeps it; a non-warm out is never touched by this rule.
test('FU1-1 | retained for a dialog, then the lock screen: the next watch pass closes it, capacity returns, the queue was never paused',async()=>{
  const x=pool({limit:2}),Q=queueOn(x);
  try{
    const j1=await Q.run();assert.equal(j1.state,'complete');
    const r=x.w.parked[0].r,ctx=r.ctx;r.page.surface='dialog';
    x.c.advance(IDLE);await x.w.warmDrain();                              // the idle timer meets the dialog: retained
    const key=[...x.w.held.keys()][0];assert.equal(x.w.heldReason(key),'warm_surface');assert.equal(x.w.capacity(),1);
    assert.equal(await x.w.resolveOuts(),0,'the dialog is still there: the window stays out');assert.equal(ctx.closed,false);assert.ok(x.w.outs.has(key));
    r.page.surface='locked';r.page.authed=false;                          // PCNX replaced it with its lock screen
    const reads=x.world.factReads;
    assert.equal(await x.w.resolveOuts(),1);assert.ok(x.world.factReads>reads,'decided on a fresh read');
    assert.equal(ctx.closed,true);assert.equal(x.w.held.size,0);assert.equal(x.w.outs.size,0);assert.equal(x.w.capacity(),2);
    assert.equal(x.w.status().warm.released_later,1);
    assert.equal(Q.q.paused,false);assert.equal(Q.s.queueHold(),null);assert.equal(Q.q.workerHoldGlobal,false);
    const j2=await Q.run();assert.equal(j2.state,'complete');
  }finally{await Q.done();await x.w.close();}
});
test('FU1-1 | the rule never touches a non-warm out, a warm out with a second page, a typed or unreadable lock page; a gone warm out is forgotten',async()=>{
  // A job's own window kept for review and shown the lock screen: today's rules only (it stays).
  {const x=pool();const {key,r}=await retain(x.w,'job');x.w.markOut(key,{job_id:'job',code:'WORKER_REVIEW_REQUIRED',report:null,since:new Date().toISOString()});
    r.page.surface='locked';r.page.authed=false;const reads=x.world.factReads??0;
    assert.equal(await x.w.resolveOuts(),0);assert.equal(r.ctx.closed,false);assert.ok(x.w.held.has(key));assert.equal(x.world.factReads??0,reads,'no read for a non-warm out');
    assert.equal(x.w.status().warm.released_later,0);await x.w.close();}
  const retainedWarm=async()=>{const x=pool();await job(x.w,'a');const r=x.w.parked[0].r;r.page.surface='dialog';x.c.advance(IDLE);await x.w.warmDrain();return {x,r,key:[...x.w.held.keys()][0]};};
  for(const variant of ['second_page','unreadable']){
    const {x,r,key}=await retainedWarm();r.page.surface='locked';r.page.authed=false;
    if(variant==='second_page'){const p=await r.ctx.newPage();p.url_=HOME;}else r.page.unreadable=true;
    assert.equal(await x.w.resolveOuts(),0,variant);assert.equal(r.ctx.closed,false,variant);assert.ok(x.w.held.has(key),variant);await x.w.close();
  }
  {const {x,r,key}=await retainedWarm();const ctx=r.ctx;ctx.browser=()=>({isConnected:()=>false}); // its browser went away
    assert.equal(await x.w.resolveOuts(),1);assert.ok(!x.w.held.has(key));assert.equal(r.ctx,null);assert.equal(x.w.status().warm.released_later,1);await x.w.close();}
});
test('FU1-1 | KEEP_PERSON_TABS on: a page the connector did not open keeps a warm out, as in resolveOne',async()=>{
  const was=KEEP_PERSON_TABS.enabled;KEEP_PERSON_TABS.enabled=true;
  try{
    const x=pool();await job(x.w,'a');const r=x.w.parked[0].r;r.page.surface='dialog';x.c.advance(IDLE);await x.w.warmDrain();
    const key=[...x.w.held.keys()][0];r.page.surface='locked';r.page.authed=false;
    r.ownedPages.delete(r.page);                                          // provenance lost: not provable as the connector's
    assert.equal(await x.w.resolveOuts(),0);assert.equal(r.ctx.closed,false);assert.ok(x.w.held.has(key));
    r.ownedPages.add(r.page);assert.equal(await x.w.resolveOuts(),1);assert.equal(r.ctx,null);
    await x.w.close();
  }finally{KEEP_PERSON_TABS.enabled=was;}
});

// FU1-2: a reused window is seeded like a fresh one: r.auth.session is this acquire's seed snapshot; its taskSeed is kept.
test('FU1-2 | reuse: the window gets this acquire\'s session snapshot (as a fresh window does), the same cfg, and keeps its task seed',async()=>{
  const x=pool();const seeds=[];const prep=x.w.prepare.bind(x.w);x.w.prepare=async()=>{const s=await prep();seeds.push(s);return s;};
  x.owner.auth.session.session_storage={synthetic_key:'v1'};
  const a=await x.w.acquire('a');const cfg=a.auth.cfg;assert.equal(a.auth.session,seeds[0].snapshot);assert.equal(a.auth.session.session_storage.synthetic_key,'v1');
  const marker={context:a.ctx,anchor:a.page,baseline:{},latest:{}};a.taskSeed=marker;
  await x.w.release('a',{completed:true});
  x.owner.auth.session.session_storage={synthetic_key:'v2'};             // the main session moved on
  const b=await x.w.acquire('b');assert.equal(b,a);
  assert.equal(b.auth.session,seeds[1].snapshot,'this acquire\'s snapshot, not the birth one');assert.equal(b.auth.session.session_storage.synthetic_key,'v2');
  assert.equal(b.auth.cfg,cfg);assert.deepEqual(b.auth.cfg,{auto_sign_in:false,reuse_session:false,headless:false});assert.equal(b.taskSeed,marker);
  await x.w.close();
});

test('Only an explicit PDF cleanup opt-in follows a reused worker, including revocation',async()=>{
  const x=pool();let first;
  try{
    for(const [i,flag] of [undefined,true,'true',true,false].entries()){
      x.owner.auth.cfg.verified_pdf_cleanup=flag;
      const id='option-'+i,r=await x.w.acquire(id);
      first??=r;assert.equal(r,first);
      const expected={auto_sign_in:false,reuse_session:false,headless:false};
      if(flag===true)expected.verified_pdf_cleanup=true;
      assert.deepEqual(r.auth.cfg,expected);
      await x.w.release(id,{completed:true});
    }
  }finally{await x.w.close();}
});

// FU1-3: a usable window whose slot is gone (pool not stopping) goes back to the parked list with its time; nothing else moves.
test('FU1-3 | a usable parked window whose slot was released during the proof is parked again with its time; other parked windows are untouched',async()=>{
  const x=pool({limit:3});
  const r1=await x.w.acquire('a'),r2=await x.w.acquire('b');
  await x.w.release('a',{completed:true});x.c.advance(1000);await x.w.release('b',{completed:true});
  const before=x.w.parked.map(e=>({r:e.r,at:e.at}));assert.deepEqual(before.map(e=>e.r),[r1,r2]);
  const orig=x.w.requireHome.bind(x.w);x.w.requireHome=async(r,...a)=>{await orig(r,...a);x.w.active.delete('c');};
  await assert.rejects(x.w.acquire('c'),e=>e.code==='BUSY'&&e.worker_capacity===true);
  assert.deepEqual(x.w.parked.map(e=>({r:e.r,at:e.at})),before,'same windows, same order, same times');
  assert.equal(r1.ctx.closed,false);assert.equal(r2.ctx.closed,false);assert.equal(x.created(),2);
  const st=x.w.status().warm;assert.deepEqual(st.discarded,{idle:0,unusable:0,limit:0,invalidated:0,stopping:0});assert.equal(st.reused,0);
  assert.equal(x.c.timers.length,1);assert.equal(x.c.timers[0].at,before[0].at+IDLE,'the idle deadline is still the oldest window\'s');
  x.w.requireHome=orig;assert.equal(await x.w.acquire('d'),r2);
  await x.w.close();
});
