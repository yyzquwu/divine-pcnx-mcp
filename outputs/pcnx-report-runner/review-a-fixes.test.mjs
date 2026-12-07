// 0.18.45 integration: tests for the Nov 11 2026 safety review of workstream A (fixes 1, 2, 4-10). Synthetic objects only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {holdPolicy,startHoldWatch,expireWaiting,escalateStarved} from './hold-policy.mjs';
import {startLockRepair,exclusiveConnectSlot} from './lock-repair.mjs';

const tick=()=>new Promise(r=>setImmediate(r));
async function until(fn,n=2000){for(let i=0;i<n&&!fn();i++)await tick();assert.ok(fn());}
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
const docs={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL'],format:'json'};
const census={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const review=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','Synthetic own-window surface.',409),{worker_review_required:true});
const surface=()=>Object.assign(new ReportError('UNEXPECTED_OPEN_FORM','Synthetic main-window dialog.',409),{main_surface:true});

class SyntheticWorkers extends BrowserWorkers{
  constructor(limit){super({},limit);this.unsafe=new Set();this.autoCalls=[];this.autoResult=null;}
  async acquire(id){if(this.active.has(id)||this.active.size>=this.capacity())throw new ReportError('BUSY','busy',409);const r={id,status:async()=>({state:'ready'})};this.active.set(id,{runner:r});return r;}
  async release(id,{preserve=false,interrupted=false}={}){const slot=this.active.get(id);if(!slot)return;this.active.delete(id);if(!interrupted&&(preserve||this.unsafe.has(id))){this.keep(id,slot.runner,preserve?'preserved':'not_at_home');return false;}return true;}
  // A harmless-looking window: the real classifier is replaced by a configured answer, and every call is recorded.
  async autoCloseHeld(key,{job,error}={}){this.autoCalls.push({key,code:error?.code});if(!this.autoResult)return {closed:false,reason:'clean_home'};const r=this.autoResult;if(r.closed)this.forget(key);return r;}
}
async function fixture(t,{limit=4,policy={},runner={}}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-review-a-')),file=path.join(dir,'alerts.jsonl');
  const s=new Store(':memory:'),owner={home:true,status:async()=>({state:'ready'}),close:async()=>{},reportReviewResolved:async()=>owner.home,billingLifetime:{state:{},unresolved:()=>false},...runner},workers=limit?new SyntheticWorkers(limit):null;
  const q=new Queue(s,owner,'unused',async()=>({verified:true}),{workers,alerts:{file},policy:holdPolicy(policy)});
  t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  const alerts=async()=>(await readFile(file,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
  return {q,s,workers,owner,alerts};
}

test('fix 1: sign-in hold + a parallel job failing on a main-window dialog + two clean-Home checks never resume',async t=>{
  // After workstream H there is no stop (stopped is always false); the rule rests on waiting_sign_in and person-needed prompts.
  const {q,s,workers,owner}=await fixture(t),gate=deferred(),reconnect={stopped:false,personNeeded:'mfa_required'};
  q.documents=async v=>{if(v.query==='A')throw new ReportError('SIGN_IN_REQUIRED','synthetic',409);await gate.promise;throw surface();};
  const a=q.submit({...docs,query:'A'}),b=q.submit({...docs,query:'B'});void q.pump();
  await until(()=>s.job(a.id).state==='waiting_sign_in');assert.equal(q.pauseReason,'sign_in');
  gate.resolve();await until(()=>!q.busy&&s.job(b.id).state==='queued');
  // The surface hold replaced the sign-in pause, but it may not release itself: it began on top of sign-in.
  assert.equal(q.pauseReason,'report_review');assert.equal(q.holdAutoRelease,false);
  const watch=startHoldWatch({queue:q,runner:owner,workers,reconnect,resume:async()=>q.resume({reviewed:true}),pollMs:3600000});t.after(()=>watch.stop());
  for(let i=0;i<4;i++)await watch.tick();
  assert.equal(q.paused,true);assert.equal(watch.state.auto_released,0);assert.equal(s.job(a.id).state,'waiting_sign_in');
  // Even an auto-release hold (one that began first) stays while a person-only prompt is pending, and while any job waits for sign-in.
  q.holdAutoRelease=true;for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true);
  reconnect.personNeeded=null;for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true,'a job still waits for sign-in');
  reconnect.personNeeded='mfa_required';s.save({...s.job(a.id),state:'failed',code:'X'});for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true,'a person-only sign-in prompt is pending');
  reconnect.personNeeded=null;owner.home=false;for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true,'never before verified clean Home');owner.home=true;
  await watch.tick();await watch.tick();assert.equal(q.paused,false,'clears once none applies');
});

test('fix 1: startHold never starts an auto-release hold on top of a sign-in pause',async t=>{
  const {q}=await fixture(t,{limit:0});
  q.startHold('sign_in',{code:'SIGN_IN_REQUIRED'});q.startHold('report_review',{code:'UNEXPECTED_OPEN_FORM',autoRelease:true});
  assert.equal(q.pauseReason,'report_review');assert.equal(q.holdAutoRelease,false);
  q.resume({reviewed:true});q.startHold('report_review',{code:'UNEXPECTED_OPEN_FORM',autoRelease:true});assert.equal(q.holdAutoRelease,true);
});

test('fix 2: a job submitted during a lock repair does not start until the repair ends',async t=>{
  const s=new Store(':memory:'),gate=deferred(),page={locked:true,isClosed:()=>false,evaluate:async()=>page.locked};let runs=0,connecting=false;
  const runner={page,ctx:{pages:()=>[page]},connects:0,status:async()=>({state:'ready'}),close:async()=>{},run:async()=>{runs++;assert.equal(connecting,false,'a job never runs beside the routing pass');return {name:'x.xlsx',format:'xlsx'};},
    connect:async()=>{runner.connects++;await gate.promise;page.locked=false;return {state:'ready'};}};
  const q=new Queue(s,runner,'unused',async()=>({}));t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  const slot=exclusiveConnectSlot({queue:q,isConnecting:()=>connecting,setConnecting:v=>{connecting=v;}});
  const repair=startLockRepair({runner,queue:q,reconnect:{stopped:false,check:()=>null},workers:null,isConnecting:()=>connecting,withConnectSlot:slot,pollMs:3600000});t.after(()=>repair.stop());
  const pass=repair.tick();await until(()=>runner.connects===1);
  const j=q.submit(census);for(let i=0;i<50;i++)await tick();
  assert.equal(s.job(j.id).state,'queued');assert.equal(runs,0);assert.equal(q.busy,true);
  gate.resolve();assert.equal(await pass,'ready');
  assert.equal((await q.wait(j.id)).state,'complete');assert.equal(runs,1);
  // While a job holds the slot, a repair never claims it.
  assert.equal(await slot(async()=>'claimed'),'claimed');q.busy=true;assert.equal(await slot(async()=>'claimed'),null);q.busy=false;
});

test('fix 4: a failed or changed auto-close falls back to the global hold; an unverified Home proof does too',async t=>{
  for(const [result,reason,code] of [[{closed:false,reason:'close_failed'},'auto_close_close_failed','WORKER_REVIEW_REQUIRED'],[{closed:false,reason:'changed'},'auto_close_changed','WORKER_REVIEW_REQUIRED'],[{closed:true,verified:false,rule:'own_chart_view'},null,'WORKER_AUTO_CLOSE_UNVERIFIED']]){
    const {q,s,workers}=await fixture(t);workers.autoResult=result;
    q.documents=async()=>{throw review();};
    const a=q.submit(docs);q.paused=false;void q.pump();const done=await q.wait(a.id);await until(()=>!q.busy);
    assert.equal(q.pauseReason,'report_review',JSON.stringify(result));assert.equal(q.workerHoldGlobal,true);assert.equal(workers.outs.size,0);
    if(reason)assert.equal(s.job(done.id).worker_hold.reason,reason);else assert.equal(s.job(done.id).worker_hold.scope,'auto_closed_unverified');
    assert.equal(s.queueHold().code,code);
  }
});

test('fix 5: exclusive work deferred behind an out window longer than the window escalates to the global hold',async t=>{
  const {q,s,workers}=await fixture(t);q.documents=async v=>{if(v.query==='A')throw review();return {};};q.billing=async()=>({});
  const a=q.submit({...docs,query:'A'});void q.pump();await q.wait(a.id);await until(()=>!q.busy);assert.equal(workers.outs.size,1);
  const bill=q.submit({report:'check-eft',format:'pdf'});await until(()=>!!s.job(bill.id).deferred_since);
  assert.equal(escalateStarved(q),false,'not yet starved');
  s.save({...s.job(bill.id),deferred_since:new Date(Date.now()-31*60000).toISOString()});
  assert.equal(escalateStarved(q),true);
  assert.equal(q.pauseReason,'report_review');assert.equal(q.workerHoldGlobal,true);assert.equal(s.job(bill.id).worker_hold.reason,'exclusive_starved');assert.equal(s.job(bill.id).state,'queued');
  assert.throws(()=>q.resume({reviewed:true}),e=>e.code==='WORKER_REVIEW_REQUIRED');
  assert.equal(workers.status().out.length,1); // what server.mjs reports as worker_windows_out
});

test('fix 6: no auto-close after a sign-in failure, even for a harmless-looking window',async t=>{
  const {q,s,workers}=await fixture(t,{limit:2});workers.autoResult={closed:true,verified:true,rule:'own_chart_view'};
  q.documents=async v=>{workers.unsafe.add(s.jobs(['running']).find(j=>j.filters.query===v.query).id);throw new ReportError('SIGN_IN_REQUIRED','synthetic',409);};
  const a=q.submit({...docs,query:'A'});void q.pump();await q.wait(a.id);await until(()=>workers.held.size===1&&!q.busy);
  assert.deepEqual(workers.autoCalls,[]);assert.equal(workers.held.size,1);assert.equal([...workers.outs.values()][0].code,'SIGN_IN_REQUIRED');
});

test('the cluster rule counts retained sign-in outs and keeps resolved outs in history only',async t=>{
  const {q,s,workers}=await fixture(t);q.documents=async v=>{if(['A','B'].includes(v.query))throw review();return {};};
  const a=q.submit({...docs,query:'A'});void q.pump();await q.wait(a.id);await until(()=>!q.busy);
  for(const k of [...workers.outs.keys()])workers.forget(k); // a person returned it to Home: back in the pool
  assert.equal(workers.recentOuts(30*60000),1);
  const b=q.submit({...docs,query:'B'});await q.wait(b.id);await until(()=>!q.busy);
  assert.equal(s.job(b.id).worker_hold.scope,'worker');assert.equal(q.workerHoldGlobal,false);
  const w=new SyntheticWorkers(4);w.keep('x',{},'preserved');w.markOut('x',{since:new Date().toISOString(),auth:true});assert.equal(w.recentOuts(60000),1);
  assert.equal(w.recentOuts(60000,Date.now(),{retainedOnly:true}),1);
  w.outLog[0].since=new Date(Date.now()-120000).toISOString();assert.equal(w.recentOuts(60000),0);
});

test('fix 8: a main-window surface wait does not use up the automatic PCNX_TIMEOUT retry',async t=>{
  let runs=0;const {q,s,owner}=await fixture(t,{limit:0});
  owner.run=async()=>{runs++;if(runs===1)throw surface();if(runs===2)throw new ReportError('PCNX_TIMEOUT','synthetic timeout',504);return {name:'x.xlsx',format:'xlsx'};};
  const j=q.submit(census);await until(()=>q.paused&&!q.busy);assert.equal(s.job(j.id).attempts,0);
  q.resume({reviewed:true});const done=await q.wait(j.id);
  assert.equal(done.state,'complete');assert.equal(runs,3);
});

test('fix 9: expiry counts from the later of creation and the hold, says honestly what ran, and writes one count-only alert',async t=>{
  const {q,s,owner,alerts}=await fixture(t,{limit:0,policy:{hold_wait_max_hours:2}});
  owner.run=async()=>{throw new ReportError('SIGN_IN_REQUIRED','synthetic',409);};
  const waiting=await q.wait(q.submit(census).id);assert.equal(waiting.state,'waiting_sign_in');
  // An old queued job (created 5 hours ago) does not expire just because a hold began 1 hour ago.
  const old=q.submit({...census,start_date:'2026-10-02'});s.save({...s.job(old.id),created_at:new Date(Date.now()-5*3600000).toISOString()});
  s.save({...s.job(waiting.id),hold_since:new Date(Date.now()-3600000).toISOString()});
  assert.deepEqual(expireWaiting(q),[]);
  const expired=expireWaiting(q,{now:Date.now()+3600000+60000});assert.deepEqual(expired.sort(),[waiting.id,old.id].sort());
  assert.match(s.job(waiting.id).message,/had started before the wait/);assert.doesNotMatch(s.job(waiting.id).message,/Nothing was opened/);
  assert.match(s.job(old.id).message,/Nothing was opened for it in PCNX/);
  const lines=(await alerts()).filter(l=>l.event==='pcnx_wait_expired');assert.equal(lines.length,1);
  assert.deepEqual(Object.keys(lines[0]).sort(),['at','code','count','event','report','since']);assert.equal(lines[0].count,2);assert.equal(lines[0].report,null);
});

test('fix 10: an automatic release is logged as pcnx_review_cleared, never with "hold" or "sign in" in event or kind',async t=>{
  const {q,owner,alerts}=await fixture(t,{limit:0});owner.home=false;
  owner.run=async()=>{if(!owner.home)throw surface();return {name:'x.xlsx',format:'xlsx'};};
  const j=q.submit(census);await until(()=>q.paused&&!q.busy);assert.equal(q.holdAutoRelease,true);owner.home=true;
  const watch=startHoldWatch({queue:q,runner:owner,workers:null,reconnect:{stopped:false},resume:async()=>q.resume({reviewed:true}),pollMs:3600000});t.after(()=>watch.stop());
  await watch.tick();await watch.tick();assert.equal(q.paused,false);await q.wait(j.id);
  const last=(await alerts()).at(-1);assert.equal(last.event,'pcnx_review_cleared');assert.doesNotMatch(`${last.event} ${last.kind}`,/hold|sign.?in/i);
});
