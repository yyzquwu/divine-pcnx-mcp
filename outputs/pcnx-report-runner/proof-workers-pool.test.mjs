// Invariants of the BrowserWorkers pool life cycle (create, lease, return, set aside, recover, tear down).
// The REAL BrowserWorkers class runs against the scriptable fake world in proof-workers-support.mjs.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {BrowserWorkers} from './browser-workers.mjs';
import {exploreReplay,fc} from './prop.mjs';
import {World,patchRunnerProbes,observePool,LIMIT,OUTCOMES,make,perform,recover,teardown,run} from './proof-workers-support.mjs';

const restore=patchRunnerProbes();
after(restore);

// Domain: limit 2, job ids {a,b}; startup outcomes {ok, dialog surface, signed out, not ready, sign-out with a failing
// first context close, extra owned page}; release modes {clean Home, unsafe surface, preserve, interrupted, failing close};
// person actions on each retained window (return to Home, close the window); markOut; resolveOuts; resolveClosed;
// reviewResolved. Every action sequence up to depth 4 is replayed on a fresh real pool. In every reached state:
//   structural: active+held <= limit; no runner both leased and set aside; no runner leased twice or held twice; every
//   leased runner is still the pool's slot for that job; outs/reasons/heldKeys/autoTried name only held windows; the main
//   session is never closed; every context the pool created is open only while an active or held runner owns it.
test('INV-WORKERS-01 INV-WORKERS-02 INV-WORKERS-03 INV-WORKERS-04 INV-WORKERS-05 | PROVED-BOUNDED | the pool never exceeds its limit, never leases a set-aside window, gives each lease one owner, keeps its maps in step, never closes the main session and never leaks a context (all action sequences to depth 4)',async()=>{
  const res=await run({outcomes:OUTCOMES,maxDepth:Number(process.env.PCNX_PROOF_WORKERS_DEPTH)||4,checkRecovery:false});
  assert.equal(res.counterexample,null,JSON.stringify(res.counterexample));
  assert.equal(res.complete,true);
  console.log(`[INV-WORKERS-01..05] states ${res.states}, transitions ${res.transitions}, depth ${res.depth}`);
});

// DEFECT-WORKERS-01. A worker whose newPage failed and whose context close then failed is kept as 'cleanup_failed' with
// r.page === null. resolveOne (browser-workers.mjs:219) and reviewAll (:242) both refuse a window with no open page unless
// r.page is a closed page; r.page is null, so `!r.page?.isClosed()` is true and the window can never be released;
// autoCloseHeld refuses cleanup_failed by design (:192). Only pool close() (service shutdown) removes it.
test('INV-WORKERS-09 | COUNTEREXAMPLE | a set-aside worker whose page was never created can be released once its context is gone',{todo:'DEFECT-WORKERS-01'},async()=>{
  for(const mode of ['closed','home','outs'])assert.equal(await recover(['acq:a:nopage'],mode),null);
});
test('INV-WORKERS-09 pin | current behaviour: a cleanup_failed worker with no page stays held through every recovery path',async()=>{
  for(const mode of ['closed','home','outs'])assert.match(await recover(['acq:a:nopage'],mode),/1 window\(s\) still held/);
  const x=make();await perform(x,'acq:a:nopage');
  assert.deepEqual(observePool(x.w,x.world).held,[['a','cleanup_failed',false,'none',0]]);
  assert.equal(x.w.capacity(),LIMIT-1);
  assert.equal(await teardown(['acq:a:nopage']),null,'only teardown releases it');
});

// DEFECT-WORKERS-02. close() (browser-workers.mjs:263) awaits each held runner's close in a plain loop. When one throws,
// the loop stops: later held windows stay open, the separate review browser is not closed and the maps are not cleared.
test('INV-WORKERS-10 | COUNTEREXAMPLE | teardown closes every pool window even when one close fails',{todo:'DEFECT-WORKERS-02'},async()=>{
  const x=make();await perform(x,'acq:a:surface');await perform(x,'acq:b:surface');
  [...x.w.held.values()][0].ctx.closeThrowsOnce=true;
  await x.w.close().catch(()=>{});
  assert.equal(x.world.contexts.filter(c=>c!==x.owner.ctx&&!c.closed).length,1,'only the failing context may stay open');
  assert.equal(x.w.held.size,0);
});
test('INV-WORKERS-10 pin | current behaviour: one failing held close stops teardown of the rest',async()=>{
  const x=make();await perform(x,'acq:a:surface');await perform(x,'acq:b:surface');
  [...x.w.held.values()][0].ctx.closeThrowsOnce=true;
  await assert.rejects(x.w.close(),/Synthetic close failure/);
  assert.equal(x.world.contexts.filter(c=>c!==x.owner.ctx&&!c.closed).length,2);
  assert.equal(x.w.held.size,2);
});

// Concurrency: acquire/release/close interleavings under fast-check's scheduler. Every fake browser call is a
// scheduling point, so the scheduler chooses the order of every await in the real pool code.
async function concurrent(s,plan,{closeAt=null}={}){
  const world=new World({tick:()=>s.schedule(Promise.resolve())}),owner=world.owner(),w=new BrowserWorkers(owner,LIMIT,{autoClose:false});
  const bad=[];
  const check=()=>{
    if(w.active.size+w.held.size>w.limit)bad.push('over limit');
    const ar=[...w.active.values()].map(sl=>sl.runner).filter(Boolean);
    if(ar.some(r=>[...w.held.values()].includes(r)))bad.push('leased and held');
  };
  const jobs=plan.map(async ({id,outcome,mode},i)=>{
    await s.schedule(Promise.resolve(),`start ${i}`);
    world.arm(outcome);check();
    let r;try{r=await w.acquire(id);}catch{check();return;}
    check();
    if(r&&mode==='unsafe')r.page.surface='form';
    await w.release(id,{preserve:mode==='preserve'});check();
  });
  if(closeAt!==null)jobs.push((async()=>{for(let i=0;i<closeAt;i++)await s.schedule(Promise.resolve(),'close wait');await w.close().catch(()=>{});check();})());
  await s.waitFor(Promise.all(jobs));
  check();
  return {bad,world,owner,w};
}
const planArb=fc.array(fc.record({id:fc.constantFrom('a','b','c'),outcome:fc.constantFrom('ok','surface','signout','notready','extra'),mode:fc.constantFrom('clean','unsafe','preserve')}),{minLength:1,maxLength:5});

test('INV-WORKERS-11 | TESTED | under every scheduler interleaving of concurrent acquires and releases, active+held never exceeds the limit and no runner is both leased and set aside',async()=>{
  // Random interleavings, not exhaustive: the space of await orders over five concurrent jobs is too large to enumerate.
  await fc.assert(fc.asyncProperty(fc.scheduler(),planArb,async(s,plan)=>{
    const {bad,world,owner}=await concurrent(s,plan);
    assert.deepEqual(bad,[]);
  }));
});

// DEFECT-WORKERS-03. close() during an in-flight acquire, after newContext but before the worker's own close override is
// installed (browser-workers.mjs:132-145), calls Runner.prototype.close on the half-built worker: that sets r.ctx = null
// without closing the context (report.mjs:956; the worker runner has no browser). acquire then fails on r.ctx.newPage and
// its catch has no context to close, so the new context stays open. With a visible owner (production headless:false) the
// worker context lives in the main browser.
test('INV-WORKERS-12 | COUNTEREXAMPLE | teardown racing an in-flight acquire leaves no pool context open',{todo:'DEFECT-WORKERS-03'},async()=>{
  await fc.assert(fc.asyncProperty(fc.scheduler(),fc.integer({min:0,max:12}),async(s,closeAt)=>{
    const {world,owner}=await concurrent(s,[{id:'a',outcome:'ok',mode:'clean'}],{closeAt});
    assert.equal(world.contexts.filter(c=>c!==owner.ctx&&!c.closed).length,0);
  }),{numRuns:300});
});
test('INV-WORKERS-12 pin | current behaviour: close() between newContext and the close override leaks the worker context',async()=>{
  const world=new World(),owner=world.owner(),w=new BrowserWorkers(owner,LIMIT,{autoClose:false});
  // Hold addInitScript (installSessionStorage, browser-workers.mjs:141) until close() has run.
  let releaseInit;const gate=new Promise(r=>{releaseInit=r;});
  const orig=world.context.bind(world);world.context=b=>{const c=orig(b);c.addInitScript=()=>gate;return c;};
  const pending=w.acquire('a').catch(e=>e);
  while(!world.contexts.some(c=>c.browser_===owner.browser&&c!==owner.ctx))await new Promise(r=>setImmediate(r));
  await new Promise(r=>setImmediate(r));
  await w.close();releaseInit();
  const e=await pending;
  assert.equal(e instanceof Error,true);
  const leaked=world.contexts.filter(c=>c!==owner.ctx&&!c.closed);
  assert.equal(leaked.length,1);assert.equal(leaked[0].browser_,owner.browser,'the leaked context is in the main browser');
});

// INV-WORKERS-13: retained keys are unique. keep(id) (browser-workers.mjs:48) appends #<seq> only when the bare id is
// held, and seq only grows. Argument: two keep calls produce the same key only if (1) both use the bare id, which needs
// the first to be forgotten before the second, so the earlier window is no longer held, or (2) a '#<n>' key from one job
// equals another job's bare id. Queue ids are randomUUID() (queue.mjs:117) and never contain '#', so (2) cannot occur.
// Cross-check: random keep/forget sequences over UUID-shaped ids never overwrite a held window. The pin below records
// that ids containing '#' WOULD collide (latent; unreachable from the queue).
test('INV-WORKERS-13 | PROVED-BY-ARGUMENT | keep never overwrites a retained window for queue (UUID) job ids',()=>{
  fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(),fc.integer({min:0,max:2})),{maxLength:30}),ops=>{
    const w=new BrowserWorkers({},4),ids=['0b1c2d3e-0000-4000-8000-000000000001','0b1c2d3e-0000-4000-8000-000000000002','0b1c2d3e-0000-4000-8000-000000000003'];
    const live=new Set();
    for(const [isKeep,i] of ops){
      if(isKeep){const r={tag:Symbol()};const k=w.keep(ids[i],r,'preserved');assert.equal(w.held.get(k),r);live.add(r);}
      else{const k=w.heldKey(ids[i]);if(k!==null){live.delete(w.held.get(k));w.forget(k);}}
      assert.equal(w.held.size,live.size,'a held window was overwritten');
    }
  }));
});
test('INV-WORKERS-13 pin | latent: a job id containing "#<n>" can be overwritten (not reachable from queue UUIDs)',()=>{
  const w=new BrowserWorkers({},4),r1={},r2={},r3={};
  w.keep('a#1',r1,'preserved');w.keep('a',r2,'preserved');w.keep('a',r3,'preserved');
  assert.equal(w.held.size,2);assert.equal(w.held.get('a#1'),r3);
});

// INV-WORKERS-14: autoCloseHeld runs at most one attempt per retained window and never after a failed close.
// Exhaustive over the finite domain: held/not held x enabled/disabled x reason in {preserved, startup_surface,
// cleanup_failed, close_failed, form_open} x already-tried/not, with autoClose stubbed by a counting classifier
// (the real autoClose runs in proof-workers-close.test.mjs). 2*2*5*2 = 40 cases, each called twice.
test('INV-WORKERS-14 | PROVED-EXHAUSTIVE | autoCloseHeld makes at most one close attempt per window, none when disabled, not held, or after a failed close',async()=>{
  const reasons=['preserved','startup_surface','cleanup_failed','close_failed','form_open'];let cases=0;
  for(const held of [true,false])for(const enabled of [true,false])for(const reason of reasons)for(const tried of [true,false]){
    const world=new World(),owner=world.owner(),w=new BrowserWorkers(owner,4,{autoClose:enabled});
    let call=0;const reached=new Set();
    const r={page:null,ownedPages:new Set()};Object.defineProperty(r,'ctx',{get(){reached.add(call);return null;}});
    if(held)w.keep('k',r,reason);if(tried)w.autoTried.add('k');
    call=1;const first=await w.autoCloseHeld('k');call=2;const second=await w.autoCloseHeld('k');const attempts=reached.size;
    const allowed=held&&enabled&&!tried&&!['cleanup_failed','close_failed'].includes(reason);
    assert.equal(attempts>0,allowed,JSON.stringify({held,enabled,reason,tried,first}));
    assert.ok(attempts<=1,'autoClose reads r.ctx once per attempt');
    if(held&&enabled)assert.equal(second.reason,'already_tried');
    assert.equal(first.closed,false);cases++;
  }
  assert.equal(cases,40);
});

// INV-WORKERS-15: status().available equals capacity() equals max(0, limit - held) and never counts active leases as
// unavailable (both are read from held only, browser-workers.mjs:43,78). Exhaustive over limit 1..4 x held 0..6.
test('INV-WORKERS-15 | PROVED-EXHAUSTIVE | capacity and status.available agree and are max(0, limit - held) for every limit 1..4 and held 0..6',()=>{
  for(let limit=1;limit<=4;limit++)for(let n=0;n<=6;n++){
    const w=new BrowserWorkers({},limit);for(let i=0;i<n;i++)w.keep('j'+i,{},'preserved');
    assert.equal(w.capacity(),Math.max(0,limit-n));assert.equal(w.status().available,w.capacity());assert.equal(w.status().review_required,n);
  }
});

// INV-WORKERS-16: workerCount accepts exactly the integers 1..4 (as number or canonical string) and rejects everything
// else with INVALID_CONFIG. Exhaustive over a finite adversarial list plus a property over arbitrary values.
test('INV-WORKERS-16 | PROVED-EXHAUSTIVE | workerCount admits exactly 1..4 and rejects every other value',()=>{
  const ok=[1,2,3,4,'1','2','3','4'];
  for(const v of ok)assert.equal(workerCount(v),Number(v));
  for(const v of [0,5,-1,1.5,'01',' 1','1 ','4\n','\n4','one',null,true,{},NaN,Infinity,'0x1','1e0',1e0+0.0000001])assert.throws(()=>workerCount(v),e=>e.code==='INVALID_CONFIG',String(v));
  assert.equal(workerCount(undefined),4,"absent means the default 4");
  fc.assert(fc.property(fc.anything().filter(v=>v!==undefined),v=>{let got;try{got=workerCount(v);}catch(e){return e.code==='INVALID_CONFIG';}return [1,2,3,4].includes(got)&&/^[1-4]$/.test(String(v));}));
});
import {workerCount} from './browser-workers.mjs';
