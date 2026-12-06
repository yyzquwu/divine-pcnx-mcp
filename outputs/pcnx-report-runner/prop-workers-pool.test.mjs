// Bug properties for the worker pool (browser-workers.mjs) and its hold decision (hold-policy.mjs settleWorkerHold).
// The REAL BrowserWorkers runs against the fake browser world of proof-workers-support.mjs (extended in
// prop-workers-support.mjs so that held-window teardown uses the REAL Runner.workerTeardownHome / homeProof).
// Synthetic only.
import test,{mock,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {product} from './prop.mjs';
import {Runner,origin} from './report.mjs';
import {BrowserWorkers,parallelRead,CAREFUL_CANCEL,KEEP_PERSON_TABS,connectorOwnsAll} from './browser-workers.mjs';
import {classifyWorker} from './harmless-close.mjs';
import {validateDocuments,DOCUMENT_ACTIONS} from './documents.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {World} from './proof-workers-support.mjs';
import {FrozenBrowserWorkers} from './proof-workers-frozen.mjs';
import {reports} from './catalog.mjs';
import {settleWorkerHold} from './hold-policy.mjs';
import {armNoPage} from './proof-workers-support.mjs';
import {makePool,patchProbes,retain,foreignPage,fakeQueue,personHome,personCloseWindow,HOME,ProbeWorld} from './prop-workers-support.mjs';

// The real Runner.isAuthenticated, captured before the probes are patched (B-DOC-076 runs it on a real Runner).
const realIsAuthenticated=Runner.prototype.isAuthenticated;
let restore;
before(()=>{restore=patchProbes({realTeardown:true});});
after(()=>restore?.());

const T0=Date.parse('2026-06-01T12:00:00.000Z');
const coded=async p=>{try{return {value:await p};}catch(e){return {error:e};}};

// ---- B-DOC-072 B-HIST-001 B-DOC-131: the settle decision -----------------------------------------------------------
// Reference (README 0.18.45 + fix 9867ba8): for a newly retained window, the hold is global iff isolation is off, or the
// pool has no worker left, or (not an authentication failure and) another window that is STILL retained as an out was
// taken out within worker_hold_window_minutes. A window already returned to the pool never counts (B-HIST-001, the Dec 1
// outage). The owner's auto-close is tried only when isolation and auto-close are on and it is not a sign-in failure.
const step=fc.oneof(
  {weight:4,arbitrary:fc.record({k:fc.constant('retain'),auth:fc.boolean()})},
  {weight:3,arbitrary:fc.record({k:fc.constant('resolve'),i:fc.nat({max:3})})},
  {weight:3,arbitrary:fc.record({k:fc.constant('advance'),d:fc.constantFrom('w-1','w','w+1','zero','half','big')})}
);
const settleCase=fc.record({limit:fc.integer({min:1,max:4}),isolate:fc.oneof({weight:4,arbitrary:fc.constant(true)},{weight:1,arbitrary:fc.constant(false)}),
  windowMin:fc.constantFrom(5,30,240),autoclose:fc.boolean(),steps:fc.array(step,{minLength:1,maxLength:10})});
// The Dec 1 shape: one out, returned to the pool, then a second retain inside the window.
const DEC1={limit:4,isolate:true,windowMin:30,autoclose:false,steps:[{k:'retain',auth:false},{k:'resolve',i:0},{k:'advance',d:'half'},{k:'retain',auth:false}]};
async function runSettle(c){
  mock.timers.enable({apis:['Date'],now:T0});
  try{
    const {w}=makePool({limit:c.limit});
    const q=fakeQueue(w,{isolate_worker_holds:c.isolate,worker_hold_window_minutes:c.windowMin,auto_close_harmless_windows:c.autoclose});
    const autoCalls=[];const orig=w.autoCloseHeld.bind(w);w.autoCloseHeld=async(key,o)=>{autoCalls.push(key);return orig(key,o);};
    const wms=c.windowMin*60000,model=[];let n=0;
    for(const s of c.steps){
      if(s.k==='advance'){const d={'w-1':wms-1,w:wms,'w+1':wms+1,zero:0,half:Math.floor(wms/2),big:3*wms}[s.d];mock.timers.setTime(Date.now()+d);continue;}
      if(s.k==='resolve'){
        const outs=model.filter(m=>m.out);if(!outs.length)continue;
        const m=outs[s.i%outs.length];personHome(w.held.get(m.key));
        assert.equal(await w.resolveOuts(),1,'a window returned to clean Home rejoins the pool');
        model.splice(model.indexOf(m),1);continue;
      }
      if(model.length>=c.limit)continue;
      const id=`job${++n}`,{key}=await retain(w,id);
      const before=autoCalls.length,now=Date.now();
      const j={id,filters:{report:'census'}},error=s.auth?{code:'SIGN_IN_REQUIRED'}:{code:'PCNX_TIMEOUT'};
      const recent=model.filter(m=>m.out&&now-m.since<=wms).length;
      const want=!c.isolate?'isolation_disabled':model.length+1>=c.limit?'no_worker_left':!s.auth&&recent>=1?'second_worker_within_window':'out';
      await settleWorkerHold(q,j,key,error);
      const ctx=JSON.stringify({c,step:s,model,want,got:j.worker_hold});
      assert.equal(autoCalls.length-before,c.isolate&&c.autoclose&&!s.auth?1:0,'auto-close tried only when allowed and never after a sign-in failure: '+ctx);
      if(want==='out'){assert.equal(j.worker_hold.scope,'worker',ctx);assert.ok(w.outs.has(key),ctx);model.push({key,out:true,since:now});}
      else{assert.equal(j.worker_hold.scope,'global',ctx);assert.equal(j.worker_hold.reason,want,ctx);assert.ok(!w.outs.has(key),ctx);model.push({key,out:false,since:now});}
      assert.equal(w.outsLocal(),model.every(m=>m.out),ctx);
    }
  }finally{mock.timers.reset();}
}
test('B-DOC-072 B-HIST-001 B-DOC-131 | for every trace of retained windows (review or sign-in), returns to the pool and clock moves, a new retained window is held globally exactly when isolation is off, no worker is left, or another window still out was taken out within the window; returned windows never count; auto-close is tried only when allowed and never after a sign-in failure',async()=>{
  await fc.assert(fc.asyncProperty(settleCase,runSettle),{examples:[[DEC1]]});
});

// ---- B-DOC-073: closed retained windows release, open ones stay --------------------------------------------------------
test('B-DOC-073 | resolveClosed releases exactly the retained windows a person has closed, never closes a window that is still open, and releases nothing while a lease is running',async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:2,max:4}),fc.array(fc.constantFrom('closed','form','home','dialog'),{minLength:1,maxLength:4}),fc.boolean(),async(limit,states,lease)=>{
    states=states.slice(0,limit-(lease?1:0));if(!states.length)return;
    const {world,w}=makePool({limit});
    const wins=[];for(const [i,s] of states.entries()){const {key,r}=await retain(w,'h'+i,{surface:s==='closed'?'form':s});wins.push({key,r,ctx:r.ctx,s});if(s==='closed')personCloseWindow(r);}
    if(lease)await w.acquire('busy');
    const closesBefore=world.closeCalls.length;
    const n=await w.resolveClosed();
    const want=lease?[]:wins.filter(x=>x.s==='closed');
    assert.equal(n,want.length);
    for(const x of wins){
      assert.equal(w.held.has(x.key),!want.includes(x),x.s);
      if(x.s!=='closed')assert.ok(!world.closeCalls.slice(closesBefore).includes(x.ctx),'closed a window that is still open: '+x.s);
    }
    if(lease)assert.equal(world.closeCalls.length,closesBefore);
  }));
});

// ---- B-DOC-074: release keeps every unsafe or unverifiable surface ----------------------------------------------------
// Exhaustive over preserve x interrupted x surface {home, form, dialog, extra page, closed page} x close throws (40 cases).
test('B-DOC-074 | release closes a worker only when it is interrupted or its surface is verified safe and the close succeeds; any other end state keeps the window with a fixed reason and no close attempt',async()=>{
  let cases=0;
  for(const [preserve,interrupted,surface,throws] of product([false,true],[false,true],['home','form','dialog','extra','closed'],[false,true])){
    const {world,w}=makePool({limit:2});
    const r=await w.acquire('a'),ctx=r.ctx;
    if(surface==='form'||surface==='dialog')r.page.surface=surface;
    if(surface==='extra'){const p=await ctx.newPage();p.url_=HOME;}
    if(surface==='closed')r.page.closed=true;
    ctx.closeThrowsOnce=throws;
    const res=await w.release('a',{preserve,interrupted});
    const unsafe={form:'form_open',dialog:'form_open',extra:'extra_pages_open',closed:'surface_unknown'}[surface];
    const want=preserve&&!interrupted?'preserved':!interrupted&&unsafe?unsafe:throws?'close_failed':'closed';
    const tag=JSON.stringify({preserve,interrupted,surface,throws});
    assert.equal(w.active.size,0,tag);
    if(want==='closed'){assert.equal(res,true,tag);assert.equal(w.held.size,0,tag);assert.ok(ctx.closed,tag);}
    else{
      assert.equal(res,false,tag);assert.equal(w.heldReason(w.heldKey('a')),want,tag);assert.ok(!ctx.closed,tag);
      assert.equal(world.closeCalls.includes(ctx),want==='close_failed',tag);
    }
    cases++;
  }
  assert.equal(cases,40);
});

// ---- B-DOC-075: a stopping pool starts nothing ------------------------------------------------------------------------
test('B-DOC-075 | once cancel() or close() has begun, every acquire (new, or in flight at any await) ends in an error, and cancel() leaves no worker context open',async()=>{
  await fc.assert(fc.asyncProperty(fc.constantFrom('cancel','close'),fc.integer({min:0,max:2}),fc.nat({max:40}),fc.boolean(),async(stop,leases,at,inflight)=>{
    const {world,w,owner}=makePool({limit:4});
    for(let i=0;i<leases;i++)await w.acquire('l'+i);
    let ticks=0,stopped=null;
    if(inflight){
      // cancel() or close() at the at-th await of an in-flight acquire (close() mid-acquire was skipped here until
      // DEFECT-WORKERS-03 was fixed on Dec 3 2026).
      world.tick=()=>{if(++ticks===at+1&&!stopped)stopped=w[stop]().catch(()=>{});return Promise.resolve();};
      const res=await coded(w.acquire('x'));
      world.tick=()=>Promise.resolve();
      if(!stopped)return;
      await stopped;
      if(res.value){assert.fail('acquire succeeded after cancel() began');}
      // Learned: the in-flight acquire may end with Playwright's own uncoded error (its context was closed under it); the
      // queue turns any error of an interrupted job into INTERRUPTED (queue.mjs:212), so only 'ends in an error' is required.
      assert.ok(res.error,'acquire neither succeeded nor failed');
    }else await w[stop]();
    const contexts=world.contexts.length;
    for(const id of ['n1','n2']){const res=await coded(w.acquire(id));assert.equal(res.error?.code,'STOPPING');}
    assert.equal(world.contexts.length,contexts,'a stopping pool created a context');
    {const open=world.contexts.filter(c=>c!==owner.ctx&&!c.closed&&![...w.held.values()].some(r=>r.ctx===c));assert.equal(open.length,0,'worker context left open');}
  }));
});

// ---- B-DOC-076: no review proof while a lease runs; invalidateAuth pins the owner anchor -------------------------------
test('B-DOC-076 | while any worker lease is running, reviewResolved and resolveClosed release and close nothing, whatever the retained windows show',async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:2,max:4}),fc.array(fc.constantFrom('home','form','closed'),{minLength:1,maxLength:3}),async(limit,states)=>{
    states=states.slice(0,limit-1);
    const {world,w}=makePool({limit});
    for(const [i,s] of states.entries()){const {r}=await retain(w,'h'+i);if(s==='home')personHome(r);if(s==='closed')personCloseWindow(r);}
    await w.acquire('busy');
    const held=[...w.held.keys()],closes=world.closeCalls.length;
    assert.equal(await w.reviewResolved(),false);
    assert.equal(await w.resolveClosed(),0);
    assert.deepEqual([...w.held.keys()],held);assert.equal(world.closeCalls.length,closes);
  }));
});
test('B-DOC-076 | after invalidateAuth the owner reports its own anchor unauthenticated (without reading it) until its context or anchor changes',async()=>{
  const page=(tag)=>({tag,reads:0,isClosed:()=>false,url(){this.reads++;return HOME;},locator:()=>({count:async()=>0,innerText:async()=>'AVPM | DIVI | Synthetic'}),getByRole:()=>({isVisible:async()=>true})});
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('swap_page','swap_ctx','other_page','same'),{maxLength:5}),async ops=>{
    const owner=new Runner('unused',null,{bootstrapTaskSession:Object.assign(async()=>({}),{__autoReconnectGated:true})});
    const ctx0={},p0=page('p0');owner.ctx=ctx0;owner.page=p0;
    new BrowserWorkers(owner,2).invalidateAuth();
    for(const op of ops){
      if(op==='swap_page')owner.page=page('p'+Math.random());
      if(op==='swap_ctx')owner.ctx={};
      const target=op==='other_page'?page('o'):owner.page;
      const pinned=owner.ctx===ctx0&&target===p0;
      const reads=target.reads;
      assert.equal(await realIsAuthenticated.call(owner,target),!pinned,op);
      if(pinned)assert.equal(target.reads,reads,'read the invalidated anchor');
    }
  }));
});

// ---- B-DOC-077: one fresh context per worker --------------------------------------------------------------------------
test('B-DOC-077 | every leased worker gets its own fresh browser context from the session snapshot: never the main context, never another live worker\'s context',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom('acq','rel'),fc.constantFrom('a','b','c','d')),{minLength:1,maxLength:12}),async ops=>{
    const {world,owner,w}=makePool({limit:4});
    const made=[];const nc=owner.browser.newContext.bind(owner.browser);owner.browser.newContext=async o=>{const c=await nc(o);made.push({c,o});return c;};
    for(const [op,id] of ops){
      if(op==='acq'&&!w.active.has(id))await coded(w.acquire(id));else if(op==='rel')await w.release(id);
      const live=[...w.active.values()].map(s=>s.runner?.ctx).filter(Boolean),kept=[...w.held.values()].map(r=>r?.ctx).filter(c=>c&&!c.closed);
      assert.equal(new Set([...live,...kept]).size,live.length+kept.length,'two workers (leased or set aside) share a context');
      for(const c of live){assert.notEqual(c,owner.ctx);const m=made.find(x=>x.c===c);assert.ok(m,'a worker context not created for it');assert.equal(m.o.acceptDownloads,true);assert.ok(m.o.storageState,'no session snapshot');}
    }
    assert.ok(world.contexts.includes(owner.ctx));
  }));
});

// ---- B-DOC-078 B-HIST-006 B-HIST-013: startup outcomes ----------------------------------------------------------------
// Reference table for one acquire. timeout: the bootstrap gave up waiting (reason 'timeout') but the page is at verified
// clean Home -> continue (B-HIST-006). timeout_dialog: same with a dialog left -> review. signout: no live authentication on
// a page with no other surface -> plain sign-in loss, worker closed, owner untouched (base design, see bugs-workers.md on
// B-HIST-013). Every review surface stays open and held; the main session is never closed or invalidated.
const STARTUP={ok:'lease',timeout:'lease',surface:'review',timeout_dialog:'review',extra:'review',notready:'review',signout:'signin',cleanup_throws:'cleanup',nopage:'cleanup'};
async function startup(w,world,owner,id,outcome){
  if(outcome==='nopage')armNoPage(world);else world.arm(['timeout','timeout_dialog'].includes(outcome)?'ok':outcome);
  const orig=owner.bootstrapTaskSession;
  if(outcome.startsWith('timeout'))owner.bootstrapTaskSession=Object.assign(async p=>{await world.tick();if(outcome==='timeout_dialog')p.surface='dialog';return {ready:false,reason:'timeout',popups:[]};},{__autoReconnectGated:true});
  const contexts=world.contexts.length;
  try{return {res:await coded(w.acquire(id)),ctx:world.contexts[contexts]};}finally{owner.bootstrapTaskSession=orig;}
}
test('B-DOC-078 B-HIST-006 B-HIST-013 | every worker startup outcome has its one fixed result: verified Home (also after a propagation timeout) leases; any review surface is kept open and held without touching the owner\'s authentication; plain sign-in loss closes only the worker; a failed close is held',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...Object.keys(STARTUP)),{minLength:1,maxLength:4}),async outcomes=>{
    const {world,owner,w}=makePool({limit:4});let n=0;
    for(const o of outcomes){
      const id='s'+(++n),{res,ctx}=await startup(w,world,owner,id,o),kind=STARTUP[o],key=w.heldKey(id),tag=o;
      if(kind==='lease'){assert.ok(res.value,tag+' '+res.error?.code);assert.equal(key,null);await w.release(id,{interrupted:true});continue;}
      assert.ok(res.error?.code,tag);assert.ok(!w.active.has(id),tag);
      if(kind==='review'){assert.equal(res.error.worker_review_required,true,tag);assert.equal(w.heldReason(key),'startup_surface',tag);assert.ok(!ctx.closed,tag);}
      if(kind==='signin'){assert.equal(res.error.code,'SIGN_IN_REQUIRED',tag);assert.equal(res.error.worker_auth_failed,true,tag);assert.equal(key,null,tag);assert.ok(ctx.closed,tag);}
      if(kind==='cleanup'){assert.equal(res.error.code,'WORKER_CLEANUP_FAILED',tag);assert.equal(w.heldReason(key),'cleanup_failed',tag);}
      assert.equal(owner.taskAuthInvalid,undefined,'startup invalidated the owner session');
      assert.ok(!owner.page.closed&&!owner.ctx.closed&&!world.closeCalls.includes(owner.ctx),'startup closed the main session');
      if(w.held.size>=w.limit)break;
    }
  }),{examples:[[['timeout']],[['surface']],[['signout']]]});
});

// ---- B-DOC-079 B-HIST-005: teardown fails closed on any change across its awaits ----------------------------------------
// One mutation of a retained window, injected at every await (tick) of reviewResolved or resolveOuts: a page added (owned or
// a person's tab), a page closed, a dialog, sign-out, or navigation away from Home. Oracle: reviewResolved starts no close
// after any change to a window still held; resolveOuts never closes the changed window (other windows are independent).
const MUTATIONS=['add_foreign','add_owned','close_page','dialog','signout','navigate'];
function mutate(world,r,kind){
  const ctx=r.ctx,pages=ctx.pages();
  if(kind==='add_foreign'){foreignPage(world,ctx);}
  if(kind==='add_owned'){const p=foreignPage(world,ctx);r.ownedPages?.add(p);r.createdPages?.add(p);}
  if(kind==='close_page')pages[0].closed=true;
  if(kind==='dialog')pages[0].surface='dialog';
  if(kind==='signout')pages[0].authed=false;
  if(kind==='navigate')pages[0].url_=origin+'/#/chart/000999';
}
async function teardownRun({n,op,target,kind,at}){
  const {world,w}=makePool({limit:3});
  const wins=[];for(let i=0;i<n;i++){const {key,r}=await retain(w,'h'+i);personHome(r);wins.push({key,r,ctx:r.ctx});if(op==='outs')w.markOut(key,{since:new Date().toISOString()});}
  const t=wins[target%n];let ticks=0,mutated=null,started=op==='review';
  // resolveOuts captures each window's inventory when its own resolveOne starts; a change before that is not a race.
  const one=w.resolveOne.bind(w);w.resolveOne=(key,o)=>{if(key===t.key)started=true;return one(key,o);};
  world.tick=()=>{if(++ticks===at&&at!==null&&!mutated&&started&&w.held.get(t.key)===t.r&&t.ctx&&!t.ctx.closed){mutate(world,t.r,kind);mutated={closes:world.closeCalls.length,began:world.closeCalls.includes(t.ctx)};}return Promise.resolve();};
  if(op==='review')await w.reviewResolved();else await w.resolveOuts();
  world.tick=()=>Promise.resolve();
  return {world,w,wins,t,mutated,ticks};
}
// Exhaustive (bounded): n in 1..3 retained windows x op {review, outs} x every target window x 6 mutation kinds x EVERY
// await (tick) of the run (the dry run counts them; about 3,100 runs in all). A random tick was too sparse: the critical
// await (the final fence, 1 of ~11 per window) was often missed, so the revert of the post-fence recheck survived.
test('B-DOC-079 B-HIST-005 | a retained window that changes at any await of review or out-resolution is never closed afterwards, and review starts no further close once any retained window changed',async()=>{
  let runs=0,applied=0;
  for(const n of [1,2,3])for(const op of ['review','outs'])for(let target=0;target<n;target++)for(const kind of MUTATIONS){
    const c={n,op,target,kind};
    const dry=await teardownRun({...c,at:null});
    assert.equal(dry.w.held.size,0,'a clean pool at Home must fully release');
    for(let at=1;at<=dry.ticks;at++){
      const {world,w,t,mutated}=await teardownRun({...c,at});runs++;
      // Learned: a change to a window whose own close has already begun is moot (the page dies with the context), so the
      // oracle applies only to changes made before that window's close started.
      if(!mutated||mutated.began)continue;applied++;
      const tag=JSON.stringify({...c,at,mutated});
      assert.ok(!t.ctx.closed,'closed a changed window: '+tag);assert.equal(w.held.get(t.key),t.r,'released a changed window: '+tag);
      if(op==='review')assert.equal(world.closeCalls.length,mutated.closes,'review closed another window after a change: '+tag);
    }
  }
  assert.ok(applied>runs/3,`mutations applied ${applied} of ${runs}`);
  console.log(`[B-DOC-079] ${runs} runs, ${applied} with a mutation`);
});

// ---- B-HIST-010: cancel closes worker windows without proof (OPEN) ------------------------------------------------------
const cancelCase=fc.array(fc.constantFrom('home','form','dialog','extra','signedout'),{minLength:1,maxLength:4});
async function cancelRun(surfaces){
  const {world,w}=makePool({limit:4});const ws=[];
  for(const [i,s] of surfaces.entries()){const r=await w.acquire('a'+i);
    if(s==='form'||s==='dialog')r.page.surface=s;if(s==='signedout')r.page.authed=false;if(s==='extra')foreignPage(world,r.ctx);
    ws.push({s,ctx:r.ctx});}
  await w.cancel();return ws;
}
test('B-HIST-010 | OPEN DEFECT in the default configuration | cancel() closes an active worker context only when that worker is a single page at verified clean authenticated Home; any other surface stays open for review',{todo:'DEFECT-WORKERS-04 (built behind CAREFUL_CANCEL, off by default; see the switch-on tests below)'},async()=>{
  await fc.assert(fc.asyncProperty(cancelCase,async surfaces=>{
    for(const x of await cancelRun(surfaces))if(x.s!=='home')assert.ok(!x.ctx.closed,'cancel closed a worker showing '+x.s);
  }),{examples:[[['dialog']]]});
});
test('DEFECT-WORKERS-04 pin | current behaviour: cancel() closes an active worker whose page shows a dialog (or a form, or a second page)',async()=>{
  for(const s of ['dialog','form','extra']){const [x]=await cancelRun([s]);assert.equal(x.ctx.closed,true,s);}
});

// ---- DEFECT-WORKERS-04: the careful rule exists behind CAREFUL_CANCEL, OFF by default (Dec 3 2026) ----------------------
// Off (default), cancel() behaves exactly as the frozen 571c1b8 copy (proof-workers-frozen.mjs): checked here over every
// mix of worker surfaces, and for every pool path by the history guard in proof-workers-pool. The todo test above stays
// pending because it describes the default configuration. The tests below turn the switch on for their own duration only.
const withSwitch=async(sw,fn,extra={})=>{const was={...sw};Object.assign(sw,{enabled:true},extra);try{return await fn();}finally{Object.assign(sw,was);}};
async function cancelRunWith(Cls,surfaces){
  const world=new ProbeWorld(),owner=world.owner(),w=new Cls(owner,4,{autoClose:false});const ws=[];
  for(const [i,s] of surfaces.entries()){const r=await w.acquire('a'+i);
    if(s==='form'||s==='dialog')r.page.surface=s;if(s==='signedout')r.page.authed=false;if(s==='extra')foreignPage(world,r.ctx);if(s==='closed')r.page.closed=true;
    ws.push({s,ctx:r.ctx});}
  let error=null;try{await w.cancel();}catch(e){error=e?.message??String(e);}
  return {closed:ws.map(x=>x.ctx.closed),calls:world.closeCalls.map(c=>c.tag),active:[...w.active.keys()],stopping:w.stopping,error};
}
const cancelMix=fc.array(fc.constantFrom('home','form','dialog','extra','signedout','closed'),{minLength:0,maxLength:4});
test('DEFECT-WORKERS-04 guard | with CAREFUL_CANCEL off (the default) cancel() does exactly what the frozen 571c1b8 copy does for every mix of worker surfaces',async()=>{
  assert.equal(CAREFUL_CANCEL.enabled,false,'the switch must be off by default');
  await fc.assert(fc.asyncProperty(cancelMix,async surfaces=>{
    assert.deepEqual(await cancelRunWith(BrowserWorkers,surfaces),await cancelRunWith(FrozenBrowserWorkers,surfaces));
  }),{numRuns:300});
});
test('B-HIST-010 with CAREFUL_CANCEL on | TESTED, switch off by default | cancel() closes an active worker only when it is one page proved at clean authenticated Home; a form, a dialog, a second page, a signed-out page or a closed anchor stays open',async()=>{
  await withSwitch(CAREFUL_CANCEL,()=>fc.assert(fc.asyncProperty(cancelMix,async surfaces=>{
    const res=await cancelRunWith(BrowserWorkers,surfaces);
    assert.deepEqual(res.closed,surfaces.map(s=>s==='home'),JSON.stringify(surfaces));
    assert.equal(res.error,null);assert.equal(res.stopping,true);
  }),{numRuns:300,examples:[[['dialog']],[['home','form','extra','signedout']]]}));
  assert.equal(CAREFUL_CANCEL.enabled,false,'the switch is restored');
});
test('B-HIST-010 with CAREFUL_CANCEL on | the shutdown abort stays time-bounded: workers whose pages never answer are kept open and cancel() returns within the proof budget, closing the proved one',async()=>{
  await withSwitch(CAREFUL_CANCEL,async()=>{
    const {w}=makePool({limit:4});
    const never=()=>new Promise(()=>{});
    const hung=[];for(const id of ['h1','h2'])hung.push(await w.acquire(id));
    const home=await w.acquire('home');
    for(const r of hung){const p=r.page;p.evaluate=never;p.locator=()=>({count:never,innerText:never});p.getByRole=()=>({isVisible:never});}
    const t0=performance.now();await w.cancel();const ms=performance.now()-t0;
    assert.ok(ms<1500,`cancel took ${Math.round(ms)} ms with a 200 ms proof budget`);
    for(const r of hung)assert.equal(r.ctx.closed,false,'a worker that never answered was closed');
    assert.equal(home.ctx.closed,true,'the worker proved at Home was not closed');
  },{proofMs:200});
});

// ---- B-HIST-011: showReview ----------------------------------------------------------------------------------------------
// Checked against the real code: in the base every worker runner is headed (browser-workers.mjs:129, r.headless=false, in a
// visible browser, :80-86), so "headless workers brought to front" cannot arise. A person's own tab inside a retained window
// IS brought forward; that is presentation only (bringToFront changes no page state) and is what review asks the person
// to look at, so it is pinned here as intended, not reported as a defect (see bugs-workers.md).
test('B-HIST-011 | showReview brings forward, one at a time, exactly the open pages of retained windows (including a person\'s own tab in one), never an active worker\'s page or the main session, and touches nothing else',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.record({foreign:fc.boolean(),closeOne:fc.boolean()}),{minLength:1,maxLength:3}),fc.boolean(),async(spec,lease)=>{
    const {world,owner,w}=makePool({limit:4});
    for(const [i,s] of spec.entries()){const {r}=await retain(w,'h'+i);if(s.foreign)foreignPage(world,r.ctx);if(s.closeOne&&r.ctx.pages().length>1)r.ctx.pages()[1].closed=true;}
    const busy=lease?await w.acquire('busy'):null;
    const fronted=[];let inFlight=0;
    for(const p of world.pages){p.bringToFront=async()=>{inFlight++;assert.equal(inFlight,1,'two pages brought forward at once');fronted.push(p);await world.tick();inFlight--;};}
    const closes=world.closeCalls.length,urls=world.pages.map(p=>[p.url_,p.surface,p.closed]);
    await w.showReview();
    const want=[...w.held.values()].flatMap(r=>r.ctx.pages().filter(p=>!p.closed));
    assert.deepEqual(new Set(fronted),new Set(want));assert.equal(fronted.length,want.length);
    assert.ok(!fronted.includes(owner.page));if(busy)assert.ok(!fronted.some(p=>busy.ctx.pages_.includes(p)));
    assert.equal(world.closeCalls.length,closes);assert.deepEqual(world.pages.map(p=>[p.url_,p.surface,p.closed]),urls);
  }));
});

// ---- B-HIST-012: parallelRead admits unknown document actions (OPEN) ------------------------------------------------------
// The supported worker document actions are documents.mjs:24's list minus sage_lookup (exclusive, documents.mjs:23).
const WORKER_DOC_ACTIONS=['discover','lookup','index','printout','profile','document','documents','loc','chart'];
const CATALOG=reports.map(r=>r.id);
const filters=fc.oneof(
  fc.record({report:fc.constant('patient-documents'),action:fc.oneof(fc.constantFrom(...WORKER_DOC_ACTIONS,'sage_lookup','bogus','Lookup',' lookup','lookup ','sage-lookup','retired_action','',null,0),fc.string(),fc.anything())}),
  fc.record({report:fc.oneof(fc.constantFrom(...CATALOG,'check-eft','report-discovery','historical-eligibility'),fc.string()),action:fc.anything()},{requiredKeys:['report']})
);
const allowed=f=>CATALOG.includes(f.report)&&f.report!=='patient-documents'||f.report==='patient-documents'&&WORKER_DOC_ACTIONS.includes(f.action);
// Dec 3 2026 (worker-pool fix round, section E rule): left open then. documents() (documents.mjs) does not re-check the
// action when a queued job runs; an unknown or missing action is not refused there but runs a discover-like read (task
// page, a patient search when patid is set, a page snapshot).
// Decided Dec 5 2026 (Anson): such a job is refused where jobs are dispatched (Queue.execute, queue.mjs), before any browser
// work, with the submit route's code INVALID_REQUEST. The known actions are one exported constant, DOCUMENT_ACTIONS
// (documents.mjs), shared by submit validation and dispatch. parallelRead is unchanged: the refused job does no browser work
// in either class, and every known action keeps today's class and runner (guard below).
// Live store, Dec 5 2026 (11,845 saved jobs): actions present are index, document, documents, printout, profile, chart, loc,
// lookup, sage_lookup, discover; all ten are in DOCUMENT_ACTIONS, so no saved job is refused.
const dispatchOwner=()=>{const o={statusCalls:0,status:async()=>{o.statusCalls++;return {state:'ready'};},close:async()=>{}};return o;};
// One queued job through the real Queue: which runner documents() received, whether its slot was parallel, the outcome.
async function dispatchRun(f,{withWorkers}){
  const store=new Store(':memory:'),owner=dispatchOwner(),worker={id:'worker',status:async()=>({state:'ready'})};
  const seen={acquired:0,released:0,documents:[],refusedBeforeStatus:null};
  const workers=withWorkers?{limit:2,held:new Map(),invalidateAuth(){},acquire:async()=>{seen.acquired++;return worker;},release:async()=>{seen.released++;return true;}}:null;
  const q=new Queue(store,owner,'unused',async()=>{throw new Error('no inquiry here');},{workers});
  q.documents=async(v,id,update,r)=>{seen.documents.push({runner:r===worker?'worker':r===owner?'main':'other',parallel:q.active.get(id)?.parallel,action:v.action});return {synthetic:true};};
  const j=store.save({id:'job-1',filters:f,state:'queued',priority:'interactive',created_at:new Date().toISOString(),attempts:0});
  await q.pump();
  const done=store.job(j.id);q.closing=true;store.close();
  return {state:done.state,code:done.code??null,message:done.message,attempts:done.attempts,acquired:seen.acquired,released:seen.released,documents:seen.documents,mainStatusCalls:owner.statusCalls};
}
// Frozen copy of today's dispatch decision (394e43c: browser-workers.mjs parallelRead and queue.mjs pump/execute): the class
// is parallel exactly when workers exist and parallelRead holds; a parallel job runs on a worker window, a serial one on the
// main runner; a patient-documents job of either class goes to documents().
const frozenParallelRead=f=>f?.report==='patient-documents'&&f.action!=='sage_lookup'||!!reports.find(r=>r.id===f?.report);
const frozenDispatch=(f,withWorkers)=>{const parallel=withWorkers&&frozenParallelRead(f);return {state:'complete',runner:parallel?'worker':'main',parallel,acquired:parallel?1:0};};
const docExtras=fc.record({query:fc.oneof(fc.string({maxLength:40}),fc.constantFrom('SMITH, JOHN','Doe Jr.','000999','(555) 010-0000','O\'Brien-Núñez')),patid:fc.stringMatching(/^\d{1,12}$/),
  expected_name:fc.string({maxLength:40}),form:fc.constantFrom('Progress Note Printout','Patient Medications Printout'),start_date:fc.constant('2026-01-01'),end_date:fc.constant('2026-01-31'),
  index_snapshot_id:fc.uuid(),episode:fc.string({maxLength:20})},{requiredKeys:[]});
test('DEFECT-WORKERS-05 guard | TESTED Dec 5 2026 | every known document action is dispatched exactly as today: same runner, same parallel or serial class, completed by documents(), with or without workers',async()=>{
  assert.deepEqual([...DOCUMENT_ACTIONS].sort(),[...WORKER_DOC_ACTIONS,'sage_lookup'].sort());
  for(const a of ['index','document','documents','printout','profile','chart','loc','lookup','sage_lookup','discover'])assert.ok(DOCUMENT_ACTIONS.includes(a),a+' (present in the live store) must stay known');
  await fc.assert(fc.asyncProperty(fc.constantFrom(...DOCUMENT_ACTIONS),docExtras,fc.boolean(),async(action,extra,withWorkers)=>{
    const f={report:'patient-documents',...extra,action,programs:['ALL'],format:'json'};
    const got=await dispatchRun(f,{withWorkers}),want=frozenDispatch(f,withWorkers);
    assert.equal(parallelRead(f),frozenParallelRead(f));
    assert.equal(got.state,want.state,JSON.stringify(f));assert.equal(got.acquired,want.acquired);assert.equal(got.released,want.acquired);
    assert.deepEqual(got.documents,[{runner:want.runner,parallel:want.parallel,action}]);
  }),{numRuns:400,examples:DOCUMENT_ACTIONS.flatMap(a=>[[a,{},true],[a,{},false]])});
});
test('DEFECT-WORKERS-05 guard | TESTED Dec 5 2026 | parallelRead is unchanged against the frozen copy over every filter shape',()=>{
  fc.assert(fc.property(filters,f=>{assert.equal(parallelRead(f),frozenParallelRead(f),JSON.stringify(f));}),{numRuns:2000});
});
const docActionValue=fc.oneof(fc.constantFrom(...WORKER_DOC_ACTIONS,'sage_lookup','bogus','Lookup',' lookup','lookup ','sage-lookup','retired_action','',null,0,'constructor','toString'),fc.string({maxLength:12}),fc.jsonValue({maxDepth:2}));
test('B-HIST-012 | TESTED, fixed Dec 5 2026 | a queued patient-documents job runs only with a known action; any other action, or none, fails INVALID_REQUEST before any browser work, in either class',async()=>{
  await fc.assert(fc.asyncProperty(fc.option(docActionValue,{nil:undefined}),fc.boolean(),async(action,withWorkers)=>{
    const f={report:'patient-documents',query:'SYNTHETIC',programs:['ALL'],format:'json',...(action===undefined?{}:{action})};
    const got=await dispatchRun(f,{withWorkers});
    if(DOCUMENT_ACTIONS.includes(action)){assert.equal(got.state,'complete');assert.equal(got.documents.length,1);return;}
    assert.deepEqual({state:got.state,code:got.code,acquired:got.acquired,released:got.released,documents:got.documents.length,mainStatusCalls:got.mainStatusCalls},
      {state:'failed',code:'INVALID_REQUEST',acquired:0,released:0,documents:0,mainStatusCalls:0},JSON.stringify(f));
  }),{numRuns:300,examples:[['bogus',true],[undefined,true],[null,false],['Lookup',true]]});
});
test('DEFECT-WORKERS-05 pin | Dec 5 2026 behaviour: an unknown, retired or missing patient-documents action keeps its class but fails INVALID_REQUEST at dispatch; no worker window is acquired and documents() never runs',async()=>{
  for(const action of ['bogus','retired_action','Lookup','',null])assert.equal(parallelRead({report:'patient-documents',action}),true,String(action));
  assert.equal(parallelRead({report:'patient-documents',action:'sage_lookup'}),false);
  for(const action of ['bogus','retired_action','Lookup','',null,undefined]){
    const got=await dispatchRun({report:'patient-documents',query:'SYNTHETIC',...(action===undefined?{}:{action})},{withWorkers:true});
    assert.deepEqual({state:got.state,code:got.code,acquired:got.acquired,documents:got.documents.length,attempts:got.attempts},{state:'failed',code:'INVALID_REQUEST',acquired:0,documents:0,attempts:1},String(action));
    assert.match(got.message,/does not support/);
  }
  // The submit route refuses the same requests with the same code (and HTTP status 400).
  for(const action of ['bogus','retired_action','Lookup','',null])assert.throws(()=>validateDocuments({action,query:'SYNTHETIC'}),e=>e.code==='INVALID_REQUEST'&&e.status===400);
});
test('DEFECT-WORKERS-05 facts | the actions documents.mjs accepts are exactly WORKER_DOC_ACTIONS plus sage_lookup; each of them is routed today as a fix must keep it; a validated request always carries its action',()=>{
  const unsupported=a=>{try{validateDocuments({action:a});return false;}catch(e){return e.message==='Use a supported document action.';}};
  for(const a of [...WORKER_DOC_ACTIONS,'sage_lookup'])assert.equal(unsupported(a),false,a);
  for(const a of ['bogus','retired_action','Lookup',' lookup','',null,undefined,0])assert.equal(unsupported(a),true,String(a));
  for(const a of WORKER_DOC_ACTIONS)assert.equal(parallelRead({report:'patient-documents',action:a}),true,a);
  const ok=validateDocuments({action:'lookup',query:'Synthetic Person'});assert.equal(ok.action,'lookup');assert.equal(ok.report,'patient-documents');
});

// ---- B-HIST-014: a page the connector did not open passes teardown (OPEN) --------------------------------------------------
async function foreignRun({op,url,surface}){
  const {world,w}=makePool({limit:2});
  const {key,r}=await retain(w,'h');personHome(r);const tab=foreignPage(world,r.ctx,{url,surface});
  if(op==='outs')w.markOut(key,{since:new Date().toISOString()});
  if(op==='outs')await w.resolveOuts();else await w.reviewResolved();
  return {w,key,r,tab};
}
test('B-HIST-014 | OPEN DEFECT in the default configuration | a retained window holding a page the connector did not open (a person\'s tab) is never closed or returned to the pool by review or out-resolution',{todo:'DEFECT-WORKERS-06 (built behind KEEP_PERSON_TABS, off by default; see the switch-on tests below)'},async()=>{
  await fc.assert(fc.asyncProperty(fc.record({op:fc.constantFrom('outs','review'),url:fc.constantFrom(HOME,'about:blank',origin+'/#/chart/000999'),surface:fc.constantFrom('home','form')}),async c=>{
    const {w,key,tab}=await foreignRun(c);
    assert.ok(w.held.has(key)&&!tab.closed,JSON.stringify(c));
  }),{examples:[[{op:'outs',url:HOME,surface:'home'}]]});
});
test('DEFECT-WORKERS-06 pin | current behaviour: a person\'s tab at clean Home in a retained window passes the real Home proof; the window is closed with the tab and the worker rejoins the pool',async()=>{
  for(const op of ['outs','review']){const {w,key,r,tab}=await foreignRun({op,url:HOME,surface:'home'});
    assert.equal(w.held.has(key),false,op);assert.equal(tab.closed,true,op);assert.equal(r.ctx,null,op);assert.equal(r.ownedPages.has(tab),false,op);}
  // A person's tab anywhere else keeps the window (the proof does require Home).
  for(const url of ['about:blank',origin+'/#/chart/000999']){const {w,key,tab}=await foreignRun({op:'outs',url,surface:'home'});assert.ok(w.held.has(key)&&!tab.closed,url);}
});

// ---- DEFECT-WORKERS-06: the careful rule exists behind KEEP_PERSON_TABS, OFF by default (Dec 3 2026) -------------------
// Off (default), review and out-resolution behave exactly as the frozen 571c1b8 copy: checked here with a person's tabs in
// the window, and for every pool path by the history guard in proof-workers-pool. The todo test above stays pending
// because it describes the default configuration. The tests below turn the switch on for their own duration only.
test('DEFECT-WORKERS-06 guard | with KEEP_PERSON_TABS off (the default) review and out-resolution do exactly what the frozen 571c1b8 copy does with a person\'s tabs in the window',async()=>{
  assert.equal(KEEP_PERSON_TABS.enabled,false,'the switch must be off by default');
  await fc.assert(fc.asyncProperty(fc.record({op:fc.constantFrom('outs','review'),url:fc.constantFrom(HOME,'about:blank',origin+'/#/chart/000999'),surface:fc.constantFrom('home','form'),tabs:fc.integer({min:0,max:2})}),async c=>{
    const run=async Cls=>{
      const world=new ProbeWorld(),owner=world.owner(),w=new Cls(owner,2,{autoClose:false});
      const {key,r}=await retain(w,'h');personHome(r);const tabs=[];for(let i=0;i<c.tabs;i++)tabs.push(foreignPage(world,r.ctx,c));
      if(c.op==='outs')w.markOut(key,{since:'2026-12-03T12:00:00.000Z'});
      const res=c.op==='outs'?await w.resolveOuts():await w.reviewResolved();
      return {res,held:w.held.has(key),tabs:tabs.map(t=>t.closed),calls:world.closeCalls.map(x=>x.tag)};
    };
    assert.deepEqual(await run(BrowserWorkers),await run(FrozenBrowserWorkers),JSON.stringify(c));
  }),{numRuns:100});
});
test('B-HIST-014 with KEEP_PERSON_TABS on | TESTED, switch off by default | a retained window holding a page the connector did not open is never closed or returned to the pool by review or out-resolution',async()=>{
  await withSwitch(KEEP_PERSON_TABS,()=>fc.assert(fc.asyncProperty(fc.record({op:fc.constantFrom('outs','review'),url:fc.constantFrom(HOME,'about:blank',origin+'/#/chart/000999'),surface:fc.constantFrom('home','form')}),async c=>{
    const {w,key,tab}=await foreignRun(c);
    assert.ok(w.held.has(key)&&!tab.closed,JSON.stringify(c));
  }),{examples:[[{op:'outs',url:HOME,surface:'home'}]]}));
  assert.equal(KEEP_PERSON_TABS.enabled,false,'the switch is restored');
});
test('B-HIST-014 with KEEP_PERSON_TABS on | the window returns to the pool once the person closes their tab; pages the connector created, and popups whose opener is its own page, never keep it',async()=>{
  await withSwitch(KEEP_PERSON_TABS,async()=>{
    for(const op of ['outs','review']){
      const {world,w}=makePool({limit:2});
      const {key,r}=await retain(w,'h');personHome(r);const tab=foreignPage(world,r.ctx);
      if(op==='outs')w.markOut(key,{since:'2026-12-03T12:00:00.000Z'});
      const again=()=>op==='outs'?w.resolveOuts():w.reviewResolved();
      await again();assert.ok(w.held.has(key)&&!tab.closed,op+': kept while the tab is open');
      tab.closed=true;await again();assert.equal(w.held.has(key),false,op+': released once the person closed the tab');
      const y=makePool({limit:2});const k2=await retain(y.w,'p');personHome(k2.r);
      const popup=foreignPage(y.world,k2.r.ctx);popup.opener=async()=>k2.r.page;
      const made=await k2.r.ctx.newPage();made.url_=HOME;
      if(op==='outs')y.w.markOut(k2.key,{since:'2026-12-03T12:00:00.000Z'});
      await (op==='outs'?y.w.resolveOuts():y.w.reviewResolved());
      assert.equal(y.w.held.has(k2.key),false,op+': the connector\'s own pages kept the window');
      assert.equal(popup.closed&&made.closed,true,op);
    }
  });
});
test('KEEP_PERSON_TABS provenance rule | connectorOwnsAll agrees with harmless-close.mjs classifyWorker on which page inventories hold a page the connector did not open',async()=>{
  let provenanceRefusals=0;
  await fc.assert(fc.asyncProperty(fc.array(fc.record({owned:fc.boolean(),opener:fc.oneof(fc.constant(null),fc.constant('throws'),fc.nat(4)),closed:fc.boolean()}),{maxLength:4}),fc.boolean(),async(extra,hasOwned)=>{
    const world=new World(),ctx=world.context(world.browser()),anchor=world.page(ctx);ctx.pages_.push(anchor);
    const pages=extra.map(()=>{const p=world.page(ctx);ctx.pages_.push(p);return p;});
    extra.forEach((e,i)=>{const p=pages[i];p.closed=e.closed;p.opener=async()=>{if(e.opener==='throws')throw new Error('gone');return e.opener===null?null:[anchor,...pages][e.opener%(pages.length+1)];};});
    const ownedBase=()=>hasOwned?new Set([anchor,...pages.filter((p,i)=>extra[i].owned)]):undefined;
    const a={ctx,page:anchor,ownedPages:ownedBase(),createdPages:new Set()},b={ctx,page:anchor,ownedPages:ownedBase(),createdPages:new Set()};
    const c=await classifyWorker(a,{job:{filters:{report:'patient-documents',action:'index'}},budgetMs:50});
    const verdicts=[c.reason==='provenance',!await connectorOwnsAll(b,ctx.pages())];if(verdicts[0])provenanceRefusals++;
    assert.equal(verdicts[0],verdicts[1],JSON.stringify({extra,hasOwned,reason:c.reason??null,rule:c.rule??null}));
  }),{numRuns:500});
  assert.ok(provenanceRefusals>50&&provenanceRefusals<450,`both verdicts must occur (${provenanceRefusals} of 500 refused)`);
});

// ---- B-DOC-150: heldApart -------------------------------------------------------------------------------------------------
// Exhaustive: held windows 0..2, each window's browser {main, separate, none, throws} x out {yes,no}, owner.headless
// {true,false}, loaded cfg.headless {true,false,absent}: 1+8+64 = 73 pool shapes x 6 owner configs = 438 cases.
test('B-DOC-150 | heldApart is true exactly when every retained window is a local out in a browser other than the main one, or in the main browser while the main window is visible and configured to stay visible (0.18.49); anything unreadable is false',()=>{
  const main={tag:'main'},other={tag:'other'};let cases=0;
  const win=[];for(const b of ['main','separate','none','throws'])for(const out of [true,false])win.push({b,out});
  const shapes=[[]];for(const a of win){shapes.push([a]);for(const b of win)shapes.push([a,b]);}
  for(const shape of shapes)for(const [oh,ch] of product([true,false],[true,false,undefined])){
    const owner={browser:main,headless:oh,auth:ch===undefined?{}:{cfg:{headless:ch}}};
    const w=new BrowserWorkers(owner,4);
    shape.forEach((s,i)=>{const r={ctx:s.b==='none'?{}:{browser:()=>{if(s.b==='throws')throw new Error('gone');return s.b==='main'?main:other;}}};const key=w.keep('k'+i,r,'preserved');if(s.out)w.markOut(key,{since:new Date().toISOString()});});
    const stays=oh===false&&ch===false;
    const want=shape.length>0&&shape.every(s=>s.out)&&shape.every(s=>s.b==='separate'||s.b==='main'&&stays);
    assert.equal(w.heldApart(),want,JSON.stringify({shape,oh,ch}));cases++;
  }
  assert.equal(cases,73*6);
});
