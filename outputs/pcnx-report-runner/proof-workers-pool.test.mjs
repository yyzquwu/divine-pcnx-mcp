// Invariants of the BrowserWorkers pool life cycle (create, lease, return, set aside, recover, tear down).
// The REAL BrowserWorkers class runs against the scriptable fake world in proof-workers-support.mjs.
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {BrowserWorkers,KEEP_PERSON_TABS} from './browser-workers.mjs';
import {exploreReplay,fc} from './prop.mjs';
import {World,patchRunnerProbes,observePool,LIMIT,OUTCOMES,RELEASES,HOME,armNoPage,personHome,personCloseWindow,make,perform,recover,teardown,run} from './proof-workers-support.mjs';
import {FrozenBrowserWorkers} from './proof-workers-frozen.mjs';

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

// DEFECT-WORKERS-01 (fixed Dec 3 2026). A worker whose newPage failed and whose context close then failed is kept as
// 'cleanup_failed' with r.page === null. Before the fix resolveOne and reviewAll refused a window with no open page unless
// r.page was a closed page object, so this window could never be released short of a restart. Now a window whose context
// lists no open page leaves through the same closed-window path when its anchor page is closed or was never created.
test('INV-WORKERS-09 | TESTED, fixed Dec 3 2026 | a set-aside worker whose page was never created can be released once its context is gone',async()=>{
  for(const mode of ['closed','home','outs'])assert.equal(await recover(['acq:a:nopage'],mode),null);
});
test('INV-WORKERS-09 pin | since the Dec 3 2026 fix: a cleanup_failed worker with no page is still set aside, and every recovery path releases it',async()=>{
  for(const mode of ['closed','home','outs'])assert.equal(await recover(['acq:a:nopage'],mode),null,mode);
  const x=make();await perform(x,'acq:a:nopage');
  assert.deepEqual(observePool(x.w,x.world).held,[['a','cleanup_failed',false,'none',0]]);
  assert.equal(x.w.capacity(),LIMIT-1);
  const ctx=x.w.held.get('a').ctx;
  assert.equal(await x.w.resolveClosed(),1);assert.equal(ctx.closed,true,'released through the window\'s own close');
  assert.equal(x.w.held.size,0);assert.equal(x.w.capacity(),LIMIT);
  assert.equal(await teardown(['acq:a:nopage']),null,'teardown still releases it');
});
// The same exploration as INV-WORKERS-01..05 with the no-page outcome added, and in every state with no lease running the
// three recovery paths and teardown are replayed (as proof-workers-recovery does for the other outcomes).
test('INV-WORKERS-09 | PROVED-BOUNDED, fixed Dec 3 2026 | with a never-created page among the startup outcomes, every set-aside window can be recovered by each path and teardown closes every pool context (all sequences to depth 3)',async()=>{
  const res=await run({outcomes:[...OUTCOMES,'nopage'],maxDepth:Number(process.env.PCNX_PROOF_WORKERS09_DEPTH)||3,checkRecovery:true});
  assert.equal(res.counterexample,null,JSON.stringify(res.counterexample));
  assert.equal(res.complete,true);
  console.log(`[INV-WORKERS-09] states ${res.states}, transitions ${res.transitions}, depth ${res.depth}`);
});

// DEFECT-WORKERS-02 (fixed Dec 3 2026). close() used to await each window's close in a plain loop; one throw ended it:
// later windows stayed open, the separate review browser was not closed and the maps were not cleared. Now every window
// gets its close, then the review browser, then the bookkeeping is cleared, and the first failure is thrown unchanged.
test('INV-WORKERS-10 | TESTED, fixed Dec 3 2026 | teardown closes every pool window even when one close fails',async()=>{
  const x=make();await perform(x,'acq:a:surface');await perform(x,'acq:b:surface');
  [...x.w.held.values()][0].ctx.closeThrowsOnce=true;
  await x.w.close().catch(()=>{});
  assert.equal(x.world.contexts.filter(c=>c!==x.owner.ctx&&!c.closed).length,1,'only the failing context may stay open');
  assert.equal(x.w.held.size,0);
});
test('INV-WORKERS-10 pin | since the Dec 3 2026 fix: one failing held close no longer stops teardown; close() still rejects with that same failure',async()=>{
  for(const failing of [0,1]){
    const x=make();await perform(x,'acq:a:surface');await perform(x,'acq:b:surface');
    const ctxs=[...x.w.held.values()].map(r=>r.ctx);ctxs[failing].closeThrowsOnce=true;
    const review=x.world.browser();x.w.browser=review;
    await assert.rejects(x.w.close(),/Synthetic close failure/);
    assert.deepEqual(ctxs.map(c=>c.closed),ctxs.map((c,i)=>i!==failing),'every other window closed');
    assert.equal(review.closed,true,'the separate review browser closed');
    assert.equal(x.owner.browser.closed,false);assert.equal(x.owner.ctx.closed,false);
    for(const m of ['active','held','outs','reasons','heldKeys'])assert.equal(x.w[m].size,0,m);
    assert.equal(x.w.browser,null);
  }
  // Nothing fails: close() resolves exactly as before.
  const y=make();await perform(y,'acq:a:surface');await perform(y,'acq:b:ok');
  assert.equal(await y.w.close(),undefined);assert.equal(y.world.contexts.filter(c=>c!==y.owner.ctx&&!c.closed).length,0);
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

// DEFECT-WORKERS-03 (fixed Dec 3 2026). close() during an in-flight acquire, after newContext but before the worker's own
// close override existed, called Runner.prototype.close on the half-built worker: that only set r.ctx = null (the worker
// runner has no browser), so the new context stayed open, in the main browser when the owner is visible. The override is
// now installed as soon as the context exists, so that close() closes the new context, which holds no page yet.
test('INV-WORKERS-12 | TESTED, fixed Dec 3 2026 | teardown racing an in-flight acquire leaves no pool context open',async()=>{
  await fc.assert(fc.asyncProperty(fc.scheduler(),fc.integer({min:0,max:12}),async(s,closeAt)=>{
    const {world,owner}=await concurrent(s,[{id:'a',outcome:'ok',mode:'clean'}],{closeAt});
    assert.equal(world.contexts.filter(c=>c!==owner.ctx&&!c.closed).length,0);
  }),{numRuns:300});
});
test('INV-WORKERS-12 pin | since the Dec 3 2026 fix: close() between newContext and installSessionStorage closes the new, empty worker context; the acquire still ends in an error',async()=>{
  const world=new World(),owner=world.owner(),w=new BrowserWorkers(owner,LIMIT,{autoClose:false});
  // Hold addInitScript (installSessionStorage, right after newContext) until close() has run.
  let releaseInit;const gate=new Promise(r=>{releaseInit=r;});
  const orig=world.context.bind(world);world.context=b=>{const c=orig(b);c.addInitScript=()=>gate;return c;};
  const pending=w.acquire('a').catch(e=>e);
  while(!world.contexts.some(c=>c.browser_===owner.browser&&c!==owner.ctx))await new Promise(r=>setImmediate(r));
  await new Promise(r=>setImmediate(r));
  const ctx=world.contexts.find(c=>c.browser_===owner.browser&&c!==owner.ctx);
  await w.close();
  assert.equal(ctx.closed,true,'close() closed the worker context');assert.equal(ctx.pages_.length,0,'it held no page');
  releaseInit();
  const e=await pending;
  assert.equal(e instanceof Error,true);
  assert.equal(world.contexts.filter(c=>c!==owner.ctx&&!c.closed).length,0);
  assert.equal(owner.ctx.closed,false);assert.equal(owner.browser.closed,false);
  assert.deepEqual(world.closeCalls,[ctx],'exactly one close: the worker context');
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

// ---- Guard for DEFECT-WORKERS-01, -02 and -03 (and -04, -06 with their switches off, the default) ---------------------------
// Oracle: FrozenBrowserWorkers (proof-workers-frozen.mjs) is browser-workers.mjs exactly as at 571c1b8, before these fixes.
// One generated history runs on two fresh fake worlds, one with the live class and one with the frozen copy. After every
// step the whole observable state is compared: the step's return value or error (code and message), every pool map, the
// status() object, every context and page the world created (open or closed, surface, sign-in, URL) and the ordered list
// of context close calls. Steps: acquire (every startup outcome, including a failing newPage with or without a failing
// cleanup close), release (clean, unsafe, preserve, interrupted, failing close), mark out, a person returning a window to
// Home, closing it, closing only its anchor page or opening a tab in it, auto-close (on), a failing close armed on any open
// pool context at any point, resolveOuts, resolveClosed, review, showReview, close and cancel, and any step after them.
// The two may differ only at a step that meets a recorded failure, and only in the recorded way:
//   01  a recovery step (resolveOuts, resolveClosed, review) while a retained window has no page object and no open page:
//       the live pool also releases such windows (and, for review, which is all-or-nothing, the other windows whose every
//       page is at clean Home, which it releases today when that window is absent), closing exactly their contexts;
//   02  a pool close() that the frozen copy ends by throwing: the live close throws the same error, closed a superset of
//       the windows (the same calls first, in the same order) and cleared the bookkeeping.
// Any other difference fails. After the first allowed difference the two histories are no longer comparable and stop.
const pageState=p=>p?`${p.tag}:${p.closed?'closed':p.surface}:${p.authed?1:0}:${p.url_===HOME?'home':p.url_}`:'none';
function guardPool(Cls){const world=new World(),owner=world.owner(),w=new Cls(owner,3,{autoClose:true});return {world,owner,w};}
// Dec 8 2026: status() gained warm (browser-workers.mjs warm windows), which the frozen copy does not have. This guard runs the
// pool with the switch off (the constructor default), so the live field must be exactly the off state and is then left out.
const WARM_OFF={enabled:false,parked:0,opened:0,reused:0,discarded:{idle:0,unusable:0,limit:0,invalidated:0,stopping:0},retained:0,released_later:0,last_reuse_at:null};
function snap({w,world}){
  const {warm,...st}=w.status();
  if(warm!==undefined)assert.deepEqual(warm,WARM_OFF);
  return {
    active:[...w.active].map(([id,s])=>[id,s.runner?(s.runner.ctx?.tag??null):'no-runner',pageState(s.runner?.page)]),
    held:[...w.held].map(([k,r])=>[k,w.reasons.get(k)??null,w.outs.has(k),r?.ctx?.tag??null,pageState(r?.page)]),
    heldKeys:[...w.heldKeys],outs:[...w.outs.keys()],reasons:[...w.reasons],autoTried:[...w.autoTried],stopping:!!w.stopping,browser:w.browser?.tag??null,
    status:{...st,auto_close:{...st.auto_close,last:st.auto_close.last?{...st.auto_close.last,at:null}:null}},
    contexts:world.contexts.map(c=>({tag:c.tag,closed:c.closed,pages:c.pages_.map(p=>({tag:p.tag,closed:p.closed,surface:p.surface,authed:p.authed,url:p.url_}))})),
    closeCalls:world.closeCalls.map(c=>c.tag)
  };
}
const GUARD_IDS=['a','b','c'],GUARD_OUTCOMES=[...OUTCOMES,'nopage','newpage_fails','init_fails','init_nopage'];
const guardOp=fc.oneof(
  {arbitrary:fc.tuple(fc.constant('acq'),fc.constantFrom(...GUARD_IDS),fc.constantFrom(...GUARD_OUTCOMES)),weight:5},
  {arbitrary:fc.tuple(fc.constant('rel'),fc.constantFrom(...GUARD_IDS),fc.constantFrom(...RELEASES)),weight:4},
  {arbitrary:fc.tuple(fc.constantFrom('out','home','shut','tab','closeAnchor','auto','failClose'),fc.nat(3)),weight:5},
  {arbitrary:fc.tuple(fc.constantFrom('resolveOuts','resolveClosed','review','showReview','close','cancel')),weight:3}
);
async function guardStep(x,[op,a,b]){
  const {w,world,owner}=x;
  const heldAt=i=>{const ks=[...w.held.keys()];return ks.length?ks[i%ks.length]:null;};
  switch(op){
    case 'acq':
      if(b==='nopage')armNoPage(world);
      else if(b==='newpage_fails'){const orig=world.context.bind(world);world.context=br=>{const c=orig(br);c.newPageThrows=true;world.context=orig;return c;};world.arm('ok');}
      else if(b==='init_fails'||b==='init_nopage'){
        // installSessionStorage (browser-workers.mjs, right after newContext) fails; with init_nopage the cleanup close fails too.
        const orig=world.context.bind(world);
        world.context=br=>{const c=orig(br);c.addInitScript=async()=>{await world.tick();throw new Error('Synthetic init failure');};if(b==='init_nopage')c.closeThrowsOnce=true;world.context=orig;return c;};
        world.arm('ok');
      }
      else world.arm(b);
      return (await w.acquire(a))?.ctx?.tag??'runner';
    case 'rel':{const r=w.active.get(a)?.runner;if(r?.page&&b==='unsafe')r.page.surface='form';if(r?.ctx&&b==='close_throws')r.ctx.closeThrowsOnce=true;return await w.release(a,{preserve:b==='preserve',interrupted:b==='interrupted'});}
    case 'out':{const k=heldAt(a);if(k)w.markOut(k,{job_id:k,code:'WORKER_REVIEW_REQUIRED',report:null,since:'2026-12-03T12:00:00.000Z'});return k;}
    case 'home':{const k=heldAt(a);if(k)personHome(w.held.get(k));return k;}
    case 'shut':{const k=heldAt(a);if(k)personCloseWindow(w.held.get(k));return k;}
    // A person can open a tab only in a window they can see: a context with at least one open page.
    case 'tab':{const k=heldAt(a),r=k&&w.held.get(k);if(r?.ctx&&!r.ctx.closed&&r.ctx.pages().length){const p=world.page(r.ctx);p.url_=HOME;r.ctx.pages_.push(p);}return k;}
    case 'closeAnchor':{const k=heldAt(a),r=k&&w.held.get(k);if(r?.page)r.page.closed=true;return k;}
    case 'auto':{const k=heldAt(a);return k?await w.autoCloseHeld(k,{job:{id:'000999',filters:{report:'patient-documents',action:'index'}},error:{code:'PCNX_TIMEOUT'}}):null;}
    case 'failClose':{const cs=world.contexts.filter(c=>c!==owner.ctx&&!c.closed);if(!cs.length)return null;const c=cs[a%cs.length];c.closeThrowsOnce=true;return c.tag;}
    case 'resolveOuts':return await w.resolveOuts();
    case 'resolveClosed':return await w.resolveClosed();
    case 'review':return await w.reviewResolved();
    case 'showReview':return await w.showReview();
    case 'close':return await w.close();
    case 'cancel':return await w.cancel();
  }
  throw new Error('unknown guard op '+op);
}
async function guardOutcome(x,op){try{return {value:await guardStep(x,op)};}catch(e){return {error:{code:e?.code??null,message:String(e?.message??e)}};}}
const same=(a,b)=>{try{assert.deepStrictEqual(a,b);return true;}catch{return false;}};
const ctxIn=(s,tag)=>s.contexts.find(c=>c.tag===tag);
// A retained window of the recorded DEFECT-WORKERS-01 shape: no page object, and no open page in its context.
const noPageShape=(s,h)=>h[4]==='none'&&(h[3]===null||!ctxIn(s,h[3]).pages.some(p=>!p.closed));
// Close calls in the live run beyond the frozen run's (as a multiset); null when the live run lacks one of the frozen calls.
function extraCalls(sl,sf){
  const callsL=[...sl.closeCalls];
  for(const c of sf.closeCalls){const i=callsL.indexOf(c);if(i<0)return null;callsL.splice(i,1);}
  return callsL;
}
// The only extra close calls in the live run are of the given contexts, those are now closed, and nothing else differs.
function extraClosesOnly(sl,sf,tags){
  const callsL=extraCalls(sl,sf);
  if(!callsL?.length||!callsL.every(c=>tags.includes(c)))return false;
  if(sl.contexts.length!==sf.contexts.length)return false;
  const shut=c=>({...c,closed:true,pages:c.pages.map(p=>({...p,closed:true}))});
  return sl.contexts.every((c,i)=>same(c,sf.contexts[i])||tags.includes(c.tag)&&c.closed&&same(shut(c),shut(sf.contexts[i])));
}
const withoutWorld=s=>({...s,contexts:null,closeCalls:null});
// inherited: tags of the contexts of retained windows (in the frozen pool, before the step) whose runner still has the
// inherited Runner.close because acquire failed between newContext and the close override; each holds no open page.
function allowedDifference(op,before,inherited,rl,rf,sl,sf){
  const name=op[0];
  if(['resolveOuts','resolveClosed','review'].includes(name)){
    if(!before.held.some(h=>noPageShape(before,h)))return null;
    const keys=before.held.map(h=>h[0]),relF=keys.filter(k=>!sf.held.some(h=>h[0]===k)),relL=keys.filter(k=>!sl.held.some(h=>h[0]===k));
    if(!relF.every(k=>relL.includes(k)))return null;
    const extra=relL.filter(k=>!relF.includes(k));
    // Eligible windows: the no-page windows themselves and, for review only (all-or-nothing: the frozen copy refused every
    // window because of them), the windows today's review releases when no such window is present: every open page at
    // clean Home, or no open page and a closed anchor page (the person closed the window).
    const eligible=before.held.filter(h=>{
      if(noPageShape(before,h))return true;
      if(name!=='review')return false;
      const pages=ctxIn(before,h[3])?.pages.filter(p=>!p.closed)??[];
      return pages.length?pages.every(p=>p.surface==='home'&&p.authed&&p.url===HOME):/^p\d+:closed:/.test(h[4]);
    });
    if(!extra.every(k=>eligible.some(h=>h[0]===k)))return null;
    // Extra close calls only of eligible windows (released, or tried and failed again) and of inherited-close contexts.
    const tags=[...eligible.map(h=>h[3]),...inherited].filter(Boolean);
    if(!extra.length){
      const calls=extraCalls(sl,sf);
      return same(rl,rf)&&same(withoutWorld(sl),withoutWorld(sf))&&same(sl.contexts,sf.contexts)&&calls?.length&&calls.every(t=>tags.includes(t))?'01':null;
    }
    return extraClosesOnly(sl,sf,tags)?'01':null;
  }
  if(name==='close'&&rf.error){
    if(!rl.error||!same(rl.error,rf.error))return null;
    if(sl.active.length||sl.held.length||sl.heldKeys.length||sl.outs.length||sl.reasons.length||sl.browser!==null)return null;
    const openF=sf.contexts.filter(c=>!c.closed).map(c=>c.tag);
    if(!sl.contexts.filter(c=>!c.closed).every(c=>openF.includes(c.tag)||inherited.includes(c.tag)))return null;
    const callsL=sl.closeCalls.filter(t=>!inherited.includes(t)),callsF=sf.closeCalls.filter(t=>!inherited.includes(t));
    if(!same(callsL.slice(0,callsF.length),callsF))return null;
    return '02';
  }
  if(name==='close'&&inherited.length){
    // 03 in a sequential history: the frozen close only forgot these contexts; the live close closes them. If closing one
    // of them fails (a second failure armed on it), the live close reports that failure as any failed close does.
    if(!same(withoutWorld(sl),withoutWorld(sf)))return null;
    if(rl.error){const calls=extraCalls(sl,sf);if(!calls?.length||!calls.every(t=>inherited.includes(t)))return null;return '03';}
    return same(rl,rf)&&extraClosesOnly(sl,sf,inherited)?'03':null;
  }
  return null;
}
const inheritedNoPage=({w,world,owner})=>[...w.held.values()].filter(r=>r?.ctx&&!Object.hasOwn(r,'close')&&!r.ctx.closed&&!r.ctx.pages().length).map(r=>r.ctx.tag);
async function compareHistory(ops){
  const L=guardPool(BrowserWorkers),F=guardPool(FrozenBrowserWorkers);
  for(const [i,op] of ops.entries()){
    const before=snap(F),inherited=inheritedNoPage(F);
    const rl=await guardOutcome(L,op),rf=await guardOutcome(F,op);
    const sl=snap(L),sf=snap(F);
    if(same({r:rl,s:sl},{r:rf,s:sf}))continue;
    const kind=allowedDifference(op,before,inherited,rl,rf,sl,sf);
    if(!kind)return {kind:'bad',detail:{step:i,op,ops,rl,rf,sl,sf}};
    return {kind,step:i};
  }
  return {kind:'equal'};
}

// Concurrent guard (DEFECT-WORKERS-03). fast-check's scheduler cannot replay one interleaving on two pools, so this uses
// a seeded scheduler: every fake browser call waits, and the driver releases the waiting calls in the order a generated
// list of choices dictates. The same plan and choices run on the live pool and on the frozen copy; both make the same
// calls in the same order until their behaviour differs, so they see the same interleaving. Plans: up to four jobs
// (acquire with any startup outcome, then a clean, unsafe or preserving release), with or without a pool close() or
// cancel() started after a chosen number of calls. The results must be identical, except in an interleaving in which the
// frozen copy leaks a worker context (the recorded failure): there the live pool closes exactly those contexts, which hold
// no page, and everything else is identical.
function seeded(choices){
  const waiting=[];let n=0;
  return {
    tick:()=>new Promise(r=>waiting.push(r)),
    async drive(promise){
      let done=false;const all=promise.finally(()=>{done=true;});const end=Date.now()+20000;
      while(!done){
        await new Promise(r=>setImmediate(r));
        if(waiting.length)waiting.splice(choices[n++%choices.length]%waiting.length,1)[0]();
        else if(Date.now()>end)throw new Error('seeded scheduler: no progress');
      }
      return all;
    }
  };
}
async function concurrentRun(Cls,{plan,stop,stopAt,choices}){
  const s=seeded(choices),world=new World({tick:s.tick}),owner=world.owner(),w=new Cls(owner,LIMIT,{autoClose:false});
  const results=[];
  const jobs=plan.map(async ({id,outcome,mode},i)=>{
    await s.tick();world.arm(outcome);
    let r;try{r=await w.acquire(id);results.push([i,'acquired',r.ctx?.tag??null]);}catch(e){results.push([i,'acquire',e?.code??null,String(e?.message)]);return;}
    if(mode==='unsafe'&&r.page)r.page.surface='form';
    try{results.push([i,'release',await w.release(id,{preserve:mode==='preserve'})]);}catch(e){results.push([i,'release-error',e?.code??null]);}
  });
  if(stop!=='none')jobs.push((async()=>{for(let i=0;i<stopAt;i++)await s.tick();try{await w[stop]();results.push(['stop','ok']);}catch(e){results.push(['stop',e?.code??null,String(e?.message)]);}})());
  await s.drive(Promise.all(jobs));
  const leaked=world.contexts.filter(c=>c!==owner.ctx&&!c.closed&&![...w.active.values()].some(sl=>sl.runner?.ctx===c)&&![...w.held.values()].some(r=>r?.ctx===c));
  return {results,snap:snap({w,world}),leaked:leaked.map(c=>({tag:c.tag,pages:c.pages_.filter(p=>!p.closed).length}))};
}
// The recorded race, as the live pool now ends it: the pool state is identical; the only extra close calls are of the
// contexts the frozen copy leaked (which hold no page there); in the live run each is closed with every page in it (a
// newPage the acquire issued while close() was closing it); and the in-flight acquire still ends in an uncoded error
// (Playwright's own "Target closed" instead of a TypeError on the nulled context; the queue records any error of an
// interrupted job as INTERRUPTED, queue.mjs, so the job outcome is the same).
function raceDifferenceOk(l,f,tags){
  if(!same(withoutWorld(l.snap),withoutWorld(f.snap))||l.results.length!==f.results.length)return false;
  // Per job, not in finishing order: the close of the leaked context is one more await, so later steps may finish in
  // another order with the same outcomes.
  const uncodedAcquire=x=>x[1]==='acquire'&&x[2]===null;
  const byJob=rs=>[...rs].sort((a,b)=>String(a[0]).localeCompare(String(b[0]))||JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const lr=byJob(l.results),fr=byJob(f.results);
  if(!lr.every((x,i)=>same(x,fr[i])||uncodedAcquire(x)&&uncodedAcquire(fr[i])&&x[0]===fr[i][0]))return false;
  const calls=extraCalls(l.snap,f.snap);
  if(!calls?.length||!calls.every(t=>tags.includes(t)))return false;
  if(l.snap.contexts.length!==f.snap.contexts.length)return false;
  return l.snap.contexts.every((c,i)=>{const g=f.snap.contexts[i];return same(c,g)||tags.includes(c.tag)&&c.tag===g.tag&&c.closed&&c.pages.every(p=>p.closed)&&g.pages.length===0;});
}
const concPlan=fc.record({
  plan:fc.array(fc.record({id:fc.constantFrom('a','b','c'),outcome:fc.constantFrom('ok','surface','signout','notready','extra'),mode:fc.constantFrom('clean','unsafe','preserve')}),{minLength:1,maxLength:4}),
  stop:fc.constantFrom('none','none','close','cancel'),stopAt:fc.nat(14),
  choices:fc.array(fc.nat(7),{minLength:1,maxLength:40})
});

// Each recorded difference is reached by at least one history (the examples), so the guard is not vacuous about them.
const GUARD_KINDS=['01','02','03'];
const GUARD_EXAMPLES=[
  [[['acq','a','surface'],['acq','b','surface'],['failClose',0],['close']]],
  [[['acq','a','nopage'],['resolveClosed']]],
  [[['acq','a','nopage'],['acq','b','surface'],['home',1],['review']]],
  [[['acq','a','init_nopage'],['close']]],
  [[['acq','a','init_nopage'],['failClose',0],['close']]]
];
test('Guard DEFECT-WORKERS-01 -02 -03 -04 -06 | TESTED against the frozen 571c1b8 copy | every generated pool history (acquire, release, set aside, mark out, person actions, auto-close, review, resolve, showReview, close, cancel, a failing close armed at any step) gives identical results and state, except at the recorded failures and only in the recorded way',async()=>{
  const kinds={};
  await fc.assert(fc.asyncProperty(fc.array(guardOp,{minLength:1,maxLength:12}),async ops=>{
    const res=await compareHistory(ops);kinds[res.kind]=(kinds[res.kind]??0)+1;
    assert.notEqual(res.kind,'bad',JSON.stringify(res.detail));
  }),{numRuns:Number(process.env.PCNX_GUARD_RUNS)||3000,examples:GUARD_EXAMPLES});
  console.log('[guard sequential] '+JSON.stringify(kinds));
  assert.ok(kinds.equal>1000,'most histories must contain no recorded failure');
  for(const k of GUARD_KINDS)assert.ok(kinds[k]>0,`recorded difference ${k} never reached`);
});
test('Guard DEFECT-WORKERS-06 with KEEP_PERSON_TABS on | TESTED against the frozen 571c1b8 copy | every generated history in which no person opens a tab gives the same results as with the switch off: the rule changes nothing for windows holding only the connector\'s pages',async()=>{
  const was={...KEEP_PERSON_TABS};KEEP_PERSON_TABS.enabled=true;const kinds={};
  try{
    await fc.assert(fc.asyncProperty(fc.array(guardOp.filter(op=>op[0]!=='tab'),{minLength:1,maxLength:12}),async ops=>{
      const res=await compareHistory(ops);kinds[res.kind]=(kinds[res.kind]??0)+1;
      assert.notEqual(res.kind,'bad',JSON.stringify(res.detail));
    }),{numRuns:Number(process.env.PCNX_GUARD_RUNS)||1500});
  }finally{Object.assign(KEEP_PERSON_TABS,was);}
  console.log('[guard KEEP_PERSON_TABS on] '+JSON.stringify(kinds));
  assert.ok(kinds.equal>500);
});
test('Guard DEFECT-WORKERS-03 | TESTED against the frozen 571c1b8 copy | under the same seeded interleaving of concurrent acquires, releases and a close() or cancel() started at any point, the live pool and the frozen copy give identical results, except where the frozen copy leaks a worker context; there the live pool closes exactly those contexts, which hold no page',async()=>{
  const kinds={equal:0,leak:0};
  await fc.assert(fc.asyncProperty(concPlan,async c=>{
    const l=await concurrentRun(BrowserWorkers,c),f=await concurrentRun(FrozenBrowserWorkers,c);
    if(!GUARD_KINDS.includes('03')){assert.deepEqual(l,f);kinds.equal++;if(f.leaked.length)kinds.leak++;return;}
    assert.deepEqual(l.leaked,[],'the live pool leaked a context');
    if(same(l,f)){kinds.equal++;return;}
    assert.ok(f.leaked.length,'differs without a frozen leak: '+JSON.stringify({c,l,f}));
    assert.ok(f.leaked.every(x=>x.pages===0),'a frozen leak held a page');
    const tags=f.leaked.map(x=>x.tag);
    assert.ok(raceDifferenceOk(l,f,tags),'the live pool changed more than closing the leaked contexts: '+JSON.stringify({c,l,f}));
    kinds.leak++;
  }),{numRuns:Number(process.env.PCNX_GUARD_CRUNS)||600});
  console.log('[guard concurrent] '+JSON.stringify(kinds));
  assert.ok(kinds.equal>100);
});
