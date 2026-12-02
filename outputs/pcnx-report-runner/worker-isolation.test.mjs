import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {holdPolicy} from './hold-policy.mjs';

// 0.18.45 workstream A: one worker window that needs a person takes only that worker out of the pool.
const f={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL'],format:'json'};
const tick=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function until(fn){for(let i=0;i<500&&!fn();i++)await tick();assert.ok(fn());}
const review=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','Synthetic own-window surface.',409),{worker_review_required:true});
// Real BrowserWorkers bookkeeping (keys, outs, capacity, auto-close gate) with synthetic contexts: nothing to close, so
// the allow-list classifier finds no window and the hold rules decide.
class SyntheticWorkers extends BrowserWorkers{
  constructor(limit){super({},limit);this.unsafe=new Set();this.closed=[];}
  async acquire(id){if(this.active.has(id)||this.active.size>=this.capacity())throw new ReportError('BUSY','busy',409);const r={id,status:async()=>({state:'ready'})};this.active.set(id,{runner:r});return r;}
  async release(id,{preserve=false,interrupted=false}={}){const slot=this.active.get(id);if(!slot)return;this.active.delete(id);if(!interrupted&&(preserve||this.unsafe.has(id))){this.keep(id,slot.runner,preserve?'preserved':'not_at_home');return false;}this.closed.push(id);return true;}
}
async function fixture(t,{limit=4,policy={}}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-isolation-')),file=path.join(dir,'alerts.jsonl');
  const s=new Store(':memory:'),owner={status:async()=>({state:'ready'}),close:async()=>{},billingLifetime:{state:{},unresolved:()=>false}},workers=new SyntheticWorkers(limit);
  const q=new Queue(s,owner,'unused',async()=>({verified:true}),{workers,alerts:{file},policy:holdPolicy(policy)});q.paused=true;
  t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  const alerts=async()=>(await readFile(file,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
  return {q,s,workers,owner,alerts};
}
test('one retained worker window: that job fails with its code, the worker is out, the other workers keep running',async t=>{
  const {q,s,workers,alerts}=await fixture(t),started=[];
  q.documents=async v=>{started.push(v.query);if(v.query==='A')throw review();return {query:v.query};};
  const jobs=['A','B','C','D','E'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();
  const a=await q.wait(jobs[0].id);await Promise.all(jobs.slice(1).map(j=>q.wait(j.id)));
  assert.equal(a.state,'failed');assert.equal(a.code,'WORKER_REVIEW_REQUIRED');assert.equal(a.worker_hold.scope,'worker');assert.equal(a.worker_hold.reason,'preserved');assert.match(a.cleanup_warning,/other workers continue/);
  for(const j of jobs.slice(1))assert.equal(s.job(j.id).state,'complete');
  assert.equal(q.paused,false);assert.equal(q.pauseReason,null);assert.equal(s.queueHold(),null);assert.equal(workers.held.size,1);assert.equal(workers.capacity(),3);
  const st=workers.status();assert.equal(st.available,3);assert.deepEqual(st.out.map(o=>[o.job_id,o.code,o.report,o.reason]),[[a.id,'WORKER_REVIEW_REQUIRED','patient-documents','preserved']]);
  const lines=await alerts();assert.equal(lines.length,1);assert.deepEqual(Object.keys(lines[0]).sort(),['at','code','event','kind','report','since']);
  assert.deepEqual([lines[0].event,lines[0].kind,lines[0].code,lines[0].report],['pcnx_hold_started','worker','WORKER_REVIEW_REQUIRED','patient-documents']);
  // A local out never blocks an ordinary resume (for example after a sign-in hold).
  q.paused=true;q.pauseReason='sign_in';assert.doesNotThrow(()=>q.resume());
});
test('a second worker taken out within the window falls back to the global review hold',async t=>{
  const {q,s,workers}=await fixture(t);
  q.documents=async v=>{if(['A','B'].includes(v.query))throw review();return {};};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);assert.equal(q.paused,false);
  const b=q.submit({...f,query:'B'});await q.wait(b.id);await until(()=>!q.busy);const c=q.submit({...f,query:'C'});await q.pump();
  assert.equal(q.pauseReason,'report_review');assert.equal(q.workerHoldGlobal,true);assert.equal(s.job(b.id).worker_hold.reason,'second_worker_within_window');assert.equal(s.queueHold().job_id,b.id);
  assert.equal(s.job(c.id).state,'queued');assert.throws(()=>q.resume({reviewed:true}),e=>e.code==='WORKER_REVIEW_REQUIRED');
  for(const k of [...workers.held.keys()])workers.forget(k);q.resume({reviewed:true});await q.wait(c.id);assert.equal(s.job(c.id).state,'complete');assert.equal(q.workerHoldGlobal,false);
});
test('a resolved worker does not make the next single retained window global',async t=>{
  const {q,s,workers}=await fixture(t);
  q.documents=async()=>{throw review();};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);
  workers.forget(workers.heldKey(a.id));
  const b=q.submit({...f,query:'B'});await q.wait(b.id);
  assert.equal(s.job(b.id).worker_hold.scope,'worker');
  assert.equal(workers.held.size,1);assert.equal(q.paused,false);
});
test('outs further apart than the window stay local until no worker is left',async t=>{
  const {q,s,workers}=await fixture(t,{limit:2});
  q.documents=async v=>{if(v.query!=='OK')throw review();return {};};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);
  for(const m of workers.outs.values())m.since=new Date(Date.now()-31*60000).toISOString();
  const b=q.submit({...f,query:'B'});await q.wait(b.id);await until(()=>!q.busy);
  // Limit 2: the second window leaves no worker, so the global hold applies even outside the window.
  assert.equal(s.job(b.id).worker_hold.reason,'no_worker_left');assert.equal(q.pauseReason,'report_review');
});
test('outs further apart than the window both stay local while workers remain',async t=>{
  const {q,s,workers}=await fixture(t,{policy:{worker_hold_window_minutes:5}});
  q.documents=async v=>{if(v.query!=='OK')throw review();return {};};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);
  for(const m of workers.outs.values())m.since=new Date(Date.now()-6*60000).toISOString();
  const b=q.submit({...f,query:'B'});await q.wait(b.id);const ok=q.submit({...f,query:'OK'});await q.wait(ok.id);
  assert.equal(workers.outs.size,2);assert.equal(q.paused,false);assert.equal(s.job(ok.id).state,'complete');assert.equal(workers.capacity(),2);
});
test('authentication keeps the global sign-in pause; the retained window is out, not a review hold',async t=>{
  const {q,s,workers}=await fixture(t,{limit:2}),gate=deferred(),started=[];let first=true;
  q.documents=async v=>{started.push(v.query);if(v.query==='A'&&first){first=false;workers.unsafe.add(q.store.jobs(['running']).find(j=>j.filters.query==='A').id);throw new ReportError('SIGN_IN_REQUIRED','synthetic');}await gate.promise;return {};};
  const jobs=['A','B','C'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();await until(()=>started.length===2);
  const a=await q.wait(jobs[0].id);assert.equal(a.state,'waiting_sign_in');assert.equal(q.pauseReason,'sign_in');
  await until(()=>workers.outs.size===1);assert.equal([...workers.outs.values()][0].code,'SIGN_IN_REQUIRED');assert.equal(s.queueHold(),null);workers.unsafe.clear();
  gate.resolve();await q.wait(jobs[1].id);await until(()=>!q.busy);assert.equal(s.job(jobs[2].id).state,'queued');assert.deepEqual(started,['A','B']);gate.promise=Promise.resolve();
  // Sign-in verified elsewhere: the waiting job and the queue resume although the window is still retained.
  q.resume();await Promise.all([q.wait(jobs[0].id),q.wait(jobs[2].id)]);assert.equal(s.job(jobs[2].id).state,'complete');assert.equal(workers.held.size,1);
});
test('exclusive work waits while a worker is out, reads pass it, and it runs first once the window is resolved',async t=>{
  const {q,s,workers}=await fixture(t),order=[];
  q.documents=async v=>{order.push(v.query);if(v.query==='A')throw review();return {};};
  q.billing=async()=>{order.push('billing');assert.equal(q.active.size,1);assert.equal(workers.held.size,0);return {};};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);
  const bill=q.submit({report:'check-eft',format:'pdf'}),r1=q.submit({...f,query:'R1'});await q.wait(r1.id);
  const deferredJob=s.job(bill.id);assert.equal(deferredJob.state,'queued');assert.ok(deferredJob.deferred_since);assert.match(deferredJob.message,/exclusive PCNX work/);assert.deepEqual(order,['A','R1']);
  for(const k of [...workers.outs.keys()])workers.forget(k);void q.pump();await q.wait(bill.id);
  assert.equal(s.job(bill.id).state,'complete');assert.equal(s.job(bill.id).deferred_since,undefined);assert.deepEqual(order,['A','R1','billing']);
});
test('isolate_worker_holds=false restores the 0.18.44 global review hold',async t=>{
  const {q,s,workers}=await fixture(t,{policy:{isolate_worker_holds:false}});
  q.documents=async v=>{if(v.query==='A')throw review();return {};};
  const a=q.submit({...f,query:'A'});q.paused=false;await q.pump();await q.wait(a.id);await until(()=>!q.busy);const b=q.submit({...f,query:'B'});await q.pump();
  assert.equal(q.pauseReason,'report_review');assert.equal(s.job(b.id).state,'queued');assert.equal(workers.outs.size,0);assert.equal(s.queueHold().job_id,a.id);
});
test('a completed job whose window was retained keeps its evidence and only that worker is out',async t=>{
  const {q,s,workers}=await fixture(t);q.documents=async()=>({verified:true});
  const a=q.submit(f);workers.unsafe.add(a.id);q.paused=false;await q.pump();const done=await q.wait(a.id);
  assert.equal(done.state,'complete');assert.equal(done.result.verified,true);assert.ok(done.cleanup_warning);assert.equal(done.worker_hold.reason,'not_at_home');assert.equal(q.paused,false);
});
