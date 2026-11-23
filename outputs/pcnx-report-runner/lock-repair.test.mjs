import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {startLockRepair,lockRepairSkip,lockRepairEnabled} from './lock-repair.mjs';
import {AutoReconnect,CODES} from './auto-reconnect.mjs';

// 0.18.45 workstream A: an idle lock with no hold gets a gated, non-interactive reconnect. Workstream H: it follows the
// guard's retry schedule (no longer one attempt per lock episode) and runs inside the queue's exclusive slot.
// Synthetic page objects only.
// The server's slot (server.mjs): the queue's exclusive slot, so Queue.pump cannot start a job beside the attempt.
const serverSlot=(q,state)=>async fn=>{const r=await q.exclusive(async()=>{if(state.connecting||q.closing)return null;state.connecting=true;try{return await fn();}finally{state.connecting=false;}});return r?.value??null;};
function fixture(t,{locked=true,gate=null,failures=0,result={state:'ready'},reconnect}={}){
  const s=new Store(':memory:'),page={locked,isClosed:()=>false,evaluate:async()=>page.locked};
  const runner={page,ctx:{pages:()=>[page]},connects:0,signedIn:false,isAuthenticated:async()=>runner.signedIn,reportReviewResolved:async()=>runner.signedIn,
    connect:async o=>{assert.deepEqual(o,{interactive:false,noRelaunch:true});runner.connects++;const r=typeof result==='function'?await result(runner):result;if(r.state==='ready'){page.locked=false;runner.signedIn=true;}return r;}};
  reconnect??={failures,gateValue:gate,check(){return this.gateValue;},noteVerifiedHome:async()=>{reconnect.homes=(reconnect.homes||0)+1;reconnect.failures=0;return true;}};
  const q=new Queue(s,{status:async()=>({state:'ready'}),close:async()=>{}},'unused',async()=>({}));
  const slot={connecting:false};
  const repair=startLockRepair({runner,queue:q,reconnect,workers:null,isConnecting:()=>slot.connecting,withConnectSlot:serverSlot(q,slot),pollMs:3600000,now:()=>t.now?.()??Date.now()});
  t.after(()=>{repair.stop();q.closing=true;s.close();});
  return {s,q,page,runner,reconnect,repair,slot};
}
const tempDir=async t=>{const d=await mkdtemp(path.join(tmpdir(),'pcnx-lr-'));t.after(()=>rm(d,{recursive:true,force:true}));return d;};
function fakeClock(start=Date.parse('2026-11-12T00:30:00.000Z')){const c={now:start,up:1000,mono:1000};return {c,opts:{clock:()=>c.now,uptime:()=>c.up,monotonic:()=>c.mono},advance(ms){c.now+=ms;c.up+=ms/1000;c.mono+=ms;}};}
test('config: on by default, off only with lock_repair=false',()=>{assert.equal(lockRepairEnabled({}),true);assert.equal(lockRepairEnabled({lock_repair:false}),false);assert.equal(lockRepairEnabled({lock_repair:'false'}),true);});
test('an idle locked page gets one non-interactive reconnect and is repaired',async t=>{
  const f=fixture(t);
  assert.equal(await f.repair.tick(),'ready');assert.equal(f.runner.connects,1);assert.equal(f.repair.state.attempts,1);assert.equal(f.repair.state.last_result.state,'ready');
  assert.equal(await f.repair.tick(),'not_locked');assert.equal(f.runner.connects,1);
});
test('lock repair retries: a failed attempt is repeated on the guard backoff (5, 10, 20, 30 min) on the same locked page, then repaired',async t=>{
  const k=fakeClock();t.now=()=>k.c.now;
  const g=await AutoReconnect.open({dir:await tempDir(t),...k.opts});
  let failuresLeft=4;
  const f=fixture(t,{reconnect:g,result:async()=>{const r=await g.reserve('sign_in');if(failuresLeft-->0){await g.settle(r,{ok:false,stop_code:'exception'});return {state:'sign_in_required'};}await g.settle(r,{ok:true});return {state:'ready'};}});
  const at=[];
  for(let i=0;i<200&&f.runner.connects<5;i++){const before=f.runner.connects;await f.repair.tick();if(f.runner.connects>before)at.push((k.c.now-Date.parse('2026-11-12T00:30:00.000Z'))/60000);k.advance(60000);}
  assert.deepEqual(at,[0,5,15,35,65],'every retry on schedule, none early, none skipped');
  assert.equal(f.repair.state.last_result.state,'ready');assert.equal(g.snapshot().consecutive_failures,0);
  assert.equal(await f.repair.tick(),'not_locked');
});
test('the guard wait, budget and verification watch are respected; nothing is attempted early',async t=>{
  const later=new Date(Date.now()+600000).toISOString(),cool=fixture(t,{gate:{code:'AUTO_RECONNECT_COOLDOWN',next_allowed_at:later}});
  assert.equal(await cool.repair.tick(),'waiting_allowed_time');assert.equal(cool.repair.state.next_at,later);assert.equal(await cool.repair.tick(),'waiting_allowed_time');assert.equal(cool.runner.connects,0);
  const budget=fixture(t,{gate:{code:'AUTO_RECONNECT_BUDGET',next_allowed_at:later}});assert.equal(await budget.repair.tick(),'waiting_allowed_time');assert.equal(budget.runner.connects,0);
  const mfa=fixture(t,{gate:{code:CODES.VERIFICATION}});
  for(let i=0;i<5;i++)assert.equal(await mfa.repair.tick(),'verification_pending');
  assert.equal(mfa.runner.connects,0,'no prompt-sending attempt while verification may be waiting');
});
test('after a failure, a page left signed out without the Locked screen is retried; a page a person signed in ends the streak',async t=>{
  const f=fixture(t,{locked:false,failures:1,result:{state:'sign_in_required'}});
  assert.equal(await f.repair.tick(),'sign_in_required');assert.equal(f.runner.connects,1,'Enterprise login / chooser page left by a failed attempt is retried');
  const none=fixture(t,{locked:false,failures:0});assert.equal(await none.repair.tick(),'not_locked');assert.equal(none.runner.connects,0,'no failure behind it: not ours');
  const person=fixture(t,{locked:false,failures:2});person.runner.signedIn=true;
  assert.equal(await person.repair.tick(),'signed_in');assert.equal(person.reconnect.homes,1,'verified clean Home ends the streak with no Connect');assert.equal(person.runner.connects,0);
});
test('lock repair holds the queue exclusive slot: a job submitted during the attempt starts only after it',async t=>{
  let during=null;
  const f=fixture(t,{result:async runner=>{const j=f.q.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'});await new Promise(r=>setTimeout(r,30));during={busy:f.q.busy,state:f.s.job(j.id).state,id:j.id};return {state:'ready'};}});
  f.q.paused=false;
  assert.equal(await f.repair.tick(),'ready');
  assert.deepEqual([during.busy,during.state],[true,'queued'],'Queue.pump did not start the job beside the attempt');
  assert.equal(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,isConnecting:()=>false,inSlot:true}),'work_pending','in-slot re-check still sees pending work');
  f.q.busy=true;assert.notEqual(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,isConnecting:()=>false,inSlot:true}),'busy','inSlot skips only the queue.busy test');f.q.busy=false;
});
test('an own stale sign-in popup with no prompt is closed inside the slot before the retry; a prompt or a foreign page is left alone',async t=>{
  const mk=(body,url='https://auth.netsmartcloud.com/x')=>{const p={closed:false,isClosed:()=>p.closed,url:()=>url,close:async()=>{p.closed=true;},locator:sel=>({innerText:async()=>body,count:async()=>0}),getByRole:()=>({isVisible:async()=>false})};return p;};
  const f=fixture(t,{failures:1,result:{state:'sign_in_required'}}),stale=mk('Signing you in');
  f.runner.signInPopups=[stale];f.runner.ctx={pages:()=>[f.page,stale]};
  assert.equal(await f.repair.tick(),'stale_popup_closed');assert.equal(stale.closed,true);assert.equal(f.repair.state.stale_popups_closed,1);
  assert.equal(await f.repair.tick(),'sign_in_required','the next tick retries');
  const m=fixture(t,{failures:1}),prompt=mk('Approve sign in request','https://login.microsoftonline.com/x');
  m.runner.signInPopups=[prompt];m.runner.ctx={pages:()=>[m.page,prompt]};
  assert.equal(await m.repair.tick(),'stale_popup');assert.equal(prompt.closed,false,'a verification prompt is a person\'s');
  const o=fixture(t,{failures:1}),foreign=mk('x');o.runner.signInPopups=[];o.runner.ctx={pages:()=>[o.page,foreign]};
  assert.equal(await o.repair.tick(),'other_page');assert.equal(foreign.closed,false);
  assert.equal(m.runner.connects+o.runner.connects,0);
});
test('never beside work, a hold, a Connect, another page or a retained window',async t=>{
  const f=fixture(t);
  f.q.paused=true;assert.equal(await f.repair.tick(),'busy');f.q.paused=false;
  f.q.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'});f.q.closing=true;assert.equal(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,isConnecting:()=>false}),'closing');f.q.closing=false;
  assert.equal(await lockRepairSkip({runner:f.runner,queue:f.q,reconnect:f.reconnect,isConnecting:()=>false}),'work_pending');
  const g=fixture(t);assert.equal(await lockRepairSkip({runner:g.runner,queue:g.q,reconnect:g.reconnect,isConnecting:()=>true}),'busy');
  assert.equal(await lockRepairSkip({runner:g.runner,queue:g.q,reconnect:g.reconnect,workers:{held:new Map([['x',{}]])},isConnecting:()=>false}),'worker_retained');
  const other={isClosed:()=>false};g.runner.ctx={pages:()=>[g.page,other]};assert.equal(await lockRepairSkip({runner:g.runner,queue:g.q,reconnect:g.reconnect,isConnecting:()=>false}),'other_page');
  g.runner.ctx={pages:()=>[g.page]};g.runner.authPending=true;assert.equal(await lockRepairSkip({runner:g.runner,queue:g.q,reconnect:g.reconnect,isConnecting:()=>false}),'auth_in_progress');
  assert.equal(g.runner.connects+f.runner.connects,0);
});
test('a budget refusal at connect time is not an attempt and waits for the next allowed time',async t=>{
  const f=fixture(t,{result:{state:'sign_in_required',code:'AUTO_RECONNECT_BUDGET'}});
  assert.equal(await f.repair.tick(),'sign_in_required');assert.equal(f.repair.state.attempts,0);assert.equal(f.repair.state.last_result.code,'AUTO_RECONNECT_BUDGET');
});
