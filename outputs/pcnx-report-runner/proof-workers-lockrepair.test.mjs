// lock-repair.mjs: the idle Locked-screen repair of the main page.
// The REAL exported functions run against fake runners, queues and pages whose every answer is chosen by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {keepAliveMinutes,keepAliveSkip,startKeepAlive,HOME_URL} from './keep-alive.mjs';
import {reloadLockedHome} from './idle-session.mjs';
import {lockRepairSkip,startLockRepair,lockRepairEnabled} from './lock-repair.mjs';
import {CODES} from './auto-reconnect.mjs';
import {product,fc,explore} from './prop.mjs';

// Exploration depth for INV-WORKERS-34 and -42: 2 in the committed suite; deep runs set PCNX_PROOF_WORKERS_DEPTH (3 was run).
const DEPTH=Number(process.env.PCNX_PROOF_WORKERS_DEPTH)||2;

// ---------- lock-repair ----------

test('INV-WORKERS-40 | PROVED-EXHAUSTIVE | lockRepairEnabled is false exactly for the boolean false',()=>{
  for(const v of [false,true,undefined,null,0,1,'false','',{},[]])assert.equal(lockRepairEnabled({lock_repair:v}),v!==false);
  for(const cfg of [undefined,null,{}])assert.equal(lockRepairEnabled(cfg),true);
});

const LR={
  closing:[false,true],busy:[false,true],inSlot:[false,true],active:[0,1],paused:[false,true],connecting:[false,true],pending:[0,1],
  workers:['none','held_apart','held_shared','held_global','held_apart_throws'],page:['open','closed','null'],
  runnerFlag:['none','busy','authPending'],other:['none','stale','foreign'],locked:[true,false,'throws'],failures:[0,1],authed:[true,false,'throws','missing']
};
function lrWorld(c){
  const page=c.page==='null'?null:{isClosed:()=>c.page==='closed',evaluate:async()=>{if(c.locked==='throws')throw new Error('x');return c.locked;}};
  const extra={isClosed:()=>false};
  const runner={page,ctx:page?{pages:()=>c.other==='none'?[page]:[page,extra]}:null,busy:c.runnerFlag==='busy',authPending:c.runnerFlag==='authPending',passwordSubmission:null,
    signInPopups:c.other==='stale'?[extra]:[],auth:{cfg:{}}};
  if(c.authed!=='missing')runner.isAuthenticated=async()=>{if(c.authed==='throws')throw new Error('x');return c.authed;};
  const queue={closing:c.closing,busy:c.busy,active:new Map(c.active?[['j',{}]]:[]),paused:c.paused,workerHoldGlobal:c.workers==='held_global',
    store:{count:()=>c.pending}};
  const workers=c.workers==='none'?null:{held:new Map([['k',{}]]),heldApart:()=>{if(c.workers==='held_apart_throws')throw new Error('x');return c.workers==='held_apart'||c.workers==='held_global';}};
  return {runner,queue,workers,reconnect:{failures:c.failures},isConnecting:()=>c.connecting,inSlot:c.inSlot};
}
// Domain: the product of LR (2^7 * 5 * 3^4 * 2 * 4 = 414,720 cases; the 82,944 with a throwing heldApart are covered by the pin). null (repair may run) exactly when nothing is
// closing, busy (outside the caller's own slot), active, paused, connecting or pending; no retained window could share
// the main browser; the main page is open with its context and no sign-in is in progress; no other page is open; and
// either the page is the Locked Home, or a previous attempt failed and the page is provably signed out. A throwing
// heldApart is a TypeError-free refusal only if caught: see the pin below.
test('INV-WORKERS-41 | PROVED-EXHAUSTIVE | lockRepairSkip admits a repair only for an idle, unshared, single-page main window that is Locked or provably signed out after a failure',async()=>{
  const keys=Object.keys(LR);let n=0,admitted=0;const thrown=[];
  for(const vals of product(...keys.map(k=>LR[k]))){
    const c=Object.fromEntries(keys.map((k,i)=>[k,vals[i]]));
    if(c.workers==='held_apart_throws')continue; // covered by the pin below
    const got=await lockRepairSkip(lrWorld(c));
    const ok=!c.closing&&(c.inSlot||!c.busy)&&!c.active&&!c.paused&&!c.connecting&&!c.pending&&
      (c.workers==='none'||c.workers==='held_apart')&&c.page==='open'&&c.runnerFlag==='none'&&c.other==='none'&&
      (c.locked===true||c.failures>0&&c.authed===false);
    if(ok){assert.equal(got,null,JSON.stringify(c));admitted++;}
    else assert.ok(['closing','busy','work_pending','worker_retained','no_page','auth_in_progress','stale_popup','other_page','not_locked','signed_in'].includes(got),JSON.stringify({c,got}));
    n++;
  }
  console.log(`[INV-WORKERS-41] ${n} cases, ${admitted} admit a repair`);
});
test('INV-WORKERS-41 pin | a throwing heldApart is reported as worker_retained only because BrowserWorkers.heldApart catches internally; lockRepairSkip itself would reject',async()=>{
  const c={closing:false,busy:false,inSlot:false,active:0,paused:false,connecting:false,pending:0,workers:'held_apart_throws',page:'open',runnerFlag:'none',other:'none',locked:true,failures:0,authed:false};
  await assert.rejects(lockRepairSkip(lrWorld(c)),/x/);
  // The real heldApart never throws (browser-workers.mjs:65-72 wraps everything in try/catch), and startLockRepair's
  // tick catches any rejection as 'error' (lock-repair.mjs:105), so no repair runs either way.
});

// tick: at most one connect per tick; connect only after the gate admitted (check() null) and only inside the slot after
// the in-slot recheck; always {interactive:false,noRelaunch:true}; attempts never negative.
// Domain: every sequence of up to DEPTH ticks (2 committed, 3 in the deep run) where each tick picks a gate answer {admit, cooldown with a time, verification,
// other refusal}, a connect result {ready, sign_in_required, budget refusal, throws}, whether the slot is free, whether the
// page is Locked, and whether the in-slot recheck sees a job start; the fake clock advances 1 minute per tick.
test('INV-WORKERS-42 | PROVED-BOUNDED | lock repair calls connect at most once per tick, only after the gate admits it, only inside the slot after a passing recheck, never interactively',async()=>{
  const GATE=['admit','cooldown','verification','refused'],RESULT=['ready','sign_in_required','budget','throws'],SLOT=['free','taken'],LOCK=[true,false],RACE=[false,true];
  const steps=[...product(GATE,RESULT,SLOT,LOCK,RACE)];
  const run=async path=>{
    let clock=Date.parse('2026-06-01T08:00:00Z'),inSlot=false,connects=0;const bad=[];
    const page={isClosed:()=>false,locked:true,evaluate:async()=>page.locked};
    const queue={closing:false,busy:false,active:new Map(),paused:false,store:{count:()=>0}};
    let cur;
    const runner={page,ctx:{pages:()=>[page]},auth:{cfg:{}},isAuthenticated:async()=>!page.locked,reportReviewResolved:async()=>!page.locked,
      connect:async o=>{connects++;cur.connects++;if(!inSlot)bad.push('connect outside the slot');if(o?.interactive!==false||o?.noRelaunch!==true)bad.push('interactive connect');
        if(cur.gateAtTick!=='admit')bad.push('connect without gate admission');
        if(cur.result==='throws')throw new Error('x');if(cur.result==='ready'){page.locked=false;return {state:'ready'};}if(cur.result==='budget')return {state:'error',code:CODES.BUDGET};return {state:'sign_in_required'};}};
    const reconnect={failures:0,check(){const g=cur.gate;cur.gateAtTick=g;if(g==='admit')return null;if(g==='cooldown')return {code:CODES.COOLDOWN,next_allowed_at:new Date(clock+120000).toISOString()};if(g==='verification')return {code:CODES.VERIFICATION};return {code:'X'};},noteVerifiedHome:async()=>{}};
    const withConnectSlot=async fn=>{if(cur.slot==='taken')return null;queue.busy=true;inSlot=true;try{if(cur.race)queue.active.set('job',{});return await fn();}finally{inSlot=false;queue.busy=false;queue.active.delete('job');}};
    const lr=startLockRepair({runner,queue,reconnect,workers:null,withConnectSlot,pollMs:3600000,now:()=>clock});
    try{
      for(const [gate,result,slot,locked,race] of path){
        cur={gate,result,slot,race,connects:0,gateAtTick:null};page.locked=locked;
        await lr.tick();
        if(cur.connects>1)bad.push('two connects in one tick');
        if(lr.state.attempts<0)bad.push('negative attempts');
        clock+=60000;
      }
    }finally{lr.stop();}
    return bad;
  };
  const res=await explore({initial:[{p:[]}],actions:()=>steps,apply:(s,a)=>({p:[...s.p,a]}),key:s=>JSON.stringify(s.p),
    invariant:async s=>{const b=await run(s.p);return b.length?b.join('; '):true;},maxDepth:DEPTH});
  assert.equal(res.counterexample,null,JSON.stringify(res.counterexample));assert.equal(res.complete,true);
  console.log(`[INV-WORKERS-42] ${res.states} tick sequences`);
});

// Never loops: with a gate that admits only when the clock reaches its next allowed time (backoff after each failure),
// a run of N ticks makes no more connects than the gate admitted; two overlapping ticks never both reach connect.
test('INV-WORKERS-43 | TESTED | lock repair never retries faster than the gate admits and never runs two attempts at once',async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.record({advance:fc.integer({min:0,max:40*60000}),overlap:fc.boolean()}),{minLength:1,maxLength:25}),fc.array(fc.integer({min:1,max:30}),{minLength:1,maxLength:6}),async(ticks,backoffMin)=>{
    let clock=0,next=0,admitted=0,connects=0,inFlight=0,maxInFlight=0,fails=0;
    const page={isClosed:()=>false,evaluate:async()=>true};
    const queue={closing:false,busy:false,active:new Map(),paused:false,store:{count:()=>0}};
    const reconnect={get failures(){return fails;},check(){if(clock<next)return {code:CODES.COOLDOWN,next_allowed_at:new Date(next).toISOString()};admitted++;return null;}};
    const runner={page,ctx:{pages:()=>[page]},auth:{cfg:{}},isAuthenticated:async()=>false,
      connect:async()=>{connects++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);await new Promise(r=>setImmediate(r));inFlight--;fails++;next=clock+backoffMin[Math.min(fails,backoffMin.length)-1]*60000;return {state:'sign_in_required'};}};
    const withConnectSlot=async fn=>{if(queue.busy)return null;queue.busy=true;try{return await fn();}finally{queue.busy=false;}};
    const lr=startLockRepair({runner,queue,reconnect,withConnectSlot,pollMs:3600000,now:()=>clock});
    try{for(const t of ticks){clock+=t.advance;await (t.overlap?Promise.all([lr.tick(),lr.tick()]):lr.tick());}}finally{lr.stop();}
    assert.ok(connects<=admitted,`${connects} connects for ${admitted} admissions`);
    assert.ok(maxInFlight<=1);
    assert.ok(lr.state.attempts>=0&&lr.state.attempts===connects);
  }),{numRuns:300});
});
