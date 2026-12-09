import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {workerCount,parallelRead} from './browser-workers.mjs';

const f={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL'],format:'json'};
const tick=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function until(fn){for(let i=0;i<100&&!fn();i++)await tick();assert.ok(fn());}
function fixture(t,limit=2){
  const s=new Store(':memory:'),owner={status:async()=>({state:'ready'}),close:async()=>{}},seen=[],closed=[];
  const workers={limit,held:new Map(),invalidateAuth(){this.invalid=true;},acquire:async id=>({id,status:owner.status}),release:async id=>{closed.push(id);return true;}};
  const q=new Queue(s,owner,'unused',async()=>({verified:true}),{workers});q.paused=true;
  t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  return {q,s,owner,workers,seen,closed};
}
test('worker count is bounded and only known read operations parallelize',()=>{
  assert.equal(workerCount(),4);
  for(const n of [1,2,3,4,'2'])assert.equal(workerCount(n),Number(n));
  for(const n of [0,5,-1,1.5,'','02','1e0','true',true,null])assert.throws(()=>workerCount(n),e=>e.code==='INVALID_CONFIG');
  for(const report of ['census','patient-documents'])assert.equal(parallelRead({report}),true);
  for(const report of ['check-eft','billing-auth-probe','historical-eligibility','report-discovery','unknown'])assert.equal(parallelRead({report}),false);
});
test('four reads overlap, the fifth waits, and reentrant pumps cannot exceed the limit',async t=>{
  const {q,s,closed}=fixture(t,4),gates=new Map(),started=[];
  q.documents=async(v,id,update,r)=>{assert.equal(r.id,id);started.push(id);const g=deferred();gates.set(id,g);await g.promise;return {query:v.query,worker:r.id};};
  const jobs=['A','B','C','D','E'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();await until(()=>started.length===4);
  assert.equal(q.active.size,4);assert.equal(s.job(jobs[4].id).state,'queued');await Promise.all(Array.from({length:8},()=>q.pump()));assert.equal(started.length,4);
  gates.get(jobs[2].id).resolve();await q.wait(jobs[2].id);await until(()=>started.length===5);assert.equal(q.active.size,4);
  for(const j of jobs)gates.get(j.id).resolve();const done=await Promise.all(jobs.map(j=>q.wait(j.id)));assert.deepEqual(done.map(j=>j.result.query),['A','B','C','D','E']);assert.equal(new Set(closed).size,5);
});
test('four-worker review holds stop new starts and drain all three siblings before recovery',async t=>{
  const {q,s,workers}=fixture(t,4),gates=Array.from({length:4},deferred),started=[];
  q.documents=async v=>{const i=Number(v.query);started.push(i);await gates[i].promise;if(i===0)throw new ReportError('SIGN_IN_REQUIRED','synthetic');return {i};};
  const jobs=Array.from({length:5},(_,i)=>q.submit({...f,query:String(i)}));q.paused=false;void q.pump();await until(()=>started.length===4);gates[0].resolve();await q.wait(jobs[0].id);
  assert.equal(workers.invalid,true);assert.throws(()=>q.resume(),e=>e.code==='BUSY');for(let i=1;i<4;i++)gates[i].resolve();await Promise.all(jobs.slice(1,4).map(j=>q.wait(j.id)));assert.equal(s.job(jobs[4].id).state,'queued');assert.deepEqual(started,[0,1,2,3]);
});
test('two reads overlap, a third waits, and each result stays with its worker',async t=>{
  const {q,s,closed}=fixture(t),gates=new Map(),started=[];
  q.documents=async(v,id,update,r)=>{assert.equal(r.id,id);started.push(id);const g=deferred();gates.set(id,g);await g.promise;return {query:v.query,worker:r.id};};
  const jobs=['A','B','C'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();
  await until(()=>started.length===2);assert.equal(q.active.size,2);assert.equal(s.job(jobs[2].id).state,'queued');
  await Promise.all([q.pump(),q.pump(),q.pump()]);assert.equal(started.length,2);assert.equal(await q.exclusive(()=>assert.fail('must not acquire')),null);
  gates.get(jobs[1].id).resolve();await q.wait(jobs[1].id);await until(()=>started.length===3);
  for(const j of [jobs[0],jobs[2]])gates.get(j.id).resolve();
  const done=await Promise.all(jobs.map(j=>q.wait(j.id)));assert.deepEqual(done.map(j=>j.result.query),['A','B','C']);assert.deepEqual(done.map(j=>j.result.worker),jobs.map(j=>j.id));assert.equal(new Set(closed).size,3);
});
test('exclusive jobs form a barrier and cannot be starved by later reads',async t=>{
  const {q,owner}=fixture(t),a=deferred(),b=deferred(),order=[];
  q.documents=async v=>{order.push(v.query);if(v.query==='A')await a.promise;return {};};
  q.billing=async()=>{order.push('billing');assert.equal(q.active.size,1);await b.promise;return {};};
  owner.billingLifetime={state:{},unresolved:()=>false};
  const ja=q.submit({...f,query:'A'}),jb=q.submit({report:'check-eft',format:'pdf'}),jc=q.submit({...f,query:'C'});
  q.paused=false;void q.pump();await until(()=>order.length===1);assert.deepEqual(order,['A']);a.resolve();await q.wait(ja.id);await until(()=>order.length===2);assert.deepEqual(order,['A','billing']);b.resolve();await q.wait(jb.id);await q.wait(jc.id);assert.deepEqual(order,['A','billing','C']);
});
test('one worker losing auth stops new starts, drains its sibling, and blocks early resume',async t=>{
  const {q,s,workers}=fixture(t),a=deferred(),b=deferred(),started=[];
  q.documents=async v=>{started.push(v.query);if(v.query==='A'){await a.promise;throw new ReportError('SIGN_IN_REQUIRED','synthetic');}if(v.query==='B')await b.promise;return {};};
  const jobs=['A','B','C'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();await until(()=>started.length===2);a.resolve();assert.equal((await q.wait(jobs[0].id)).state,'waiting_sign_in');assert.equal(workers.invalid,true);assert.throws(()=>q.resume(),e=>e.code==='BUSY');
  b.resolve();await q.wait(jobs[1].id);await q.pump();assert.equal(s.job(jobs[2].id).state,'queued');assert.deepEqual(started,['A','B']);
});
test('cleanup retains verified evidence, holds the queue and forbids resume until worker review',async t=>{
  const {q,s,workers}=fixture(t);workers.limit=1;workers.release=async id=>{workers.held.set(id,{});return false;};q.documents=async()=>({verified:true});
  const a=q.submit(f),b=q.submit({...f,query:'SECOND'});q.paused=false;await q.pump();const done=await q.wait(a.id);
  assert.equal(done.state,'complete');assert.equal(done.result.verified,true);assert.ok(done.cleanup_warning);assert.equal(q.pauseReason,'report_review');assert.equal(s.job(b.id).state,'queued');assert.throws(()=>q.resume({reviewed:true}),e=>e.code==='WORKER_REVIEW_REQUIRED');
});
test('a completed body cannot free capacity until its browser cleanup finishes',async t=>{
  const {q,workers}=fixture(t),gate=deferred(),started=[];workers.limit=1;workers.release=async()=>{await gate.promise;return true;};q.documents=async v=>{started.push(v.query);return {};};
  const a=q.submit(f),b=q.submit({...f,query:'SECOND'});q.paused=false;void q.pump();await until(()=>started.length===1);await q.pump();assert.equal(q.active.size,1);assert.equal(started.length,1);assert.equal(await q.exclusive(()=>{}),null);gate.resolve();await q.wait(a.id);await q.wait(b.id);
});
test('warm closes do not churn queued work, and any freed slot wakes it immediately',async t=>{
  const {q,s,workers}=fixture(t,3),closes=[deferred(),deferred()],run=deferred(),started=[],acquired=[];
  workers.warmPending=new Set(closes.map(close=>close.promise));
  for(const close of closes)close.promise.then(()=>workers.warmPending.delete(close.promise));
  const {acquire,release}=workers,active=new Set();
  workers.acquire=async id=>{
    acquired.push(id);
    if(active.size+workers.warmPending.size>=workers.limit)throw Object.assign(new ReportError('BUSY','synthetic'),{worker_capacity:true});
    active.add(id);
    return acquire(id);
  };
  workers.release=async id=>{active.delete(id);return release(id);};
  q.documents=async v=>{started.push(v.query);if(v.query==='A')await run.promise;return {};};
  const a=q.submit({...f,query:'A'}),b=q.submit({...f,query:'B'});q.paused=false;void q.pump();
  try{
    await until(()=>started.includes('A'));
    for(let i=0;i<8;i++)await tick();
    assert.deepEqual(acquired,[a.id],'a spare slot works, a blocked job does not retry');
    assert.equal(s.job(b.id).state,'queued');assert.equal(s.job(b.id).attempts,0);
    closes[0].resolve();
    await until(()=>started.includes('B'));
    assert.equal(workers.warmPending.size,1,'the other close is still pending');
    assert.equal((await q.wait(b.id)).attempts,1);
  }finally{for(const close of closes)close.resolve();run.resolve();}
});
test('parallel failures do not replay a submitted operation',async t=>{
  const {q}=fixture(t);let calls=0;q.documents=async()=>{calls++;throw new ReportError('PCNX_TIMEOUT','synthetic');};const j=q.submit(f);q.paused=false;await q.pump();assert.equal((await q.wait(j.id)).state,'failed');assert.equal(calls,1);
});
test('invalid saved document references fail before a worker opens PCNX',async t=>{
  const {q,workers}=fixture(t);let opened=0;workers.acquire=async()=>{opened++;};q.preflight=async()=>{throw new ReportError('SOURCE_CHANGED','Synthetic source hash mismatch');};q.documents=async()=>assert.fail('must not capture');const j=q.submit(f);q.paused=false;await q.pump();assert.equal((await q.wait(j.id)).code,'SOURCE_CHANGED');assert.equal(opened,0);
});
test('a hold that starts during saved-source preflight prevents a later browser acquisition',async t=>{
  const {q,s,workers}=fixture(t),gate=deferred();let entered=0,opened=0;
  q.preflight=async()=>{entered++;await gate.promise;};workers.acquire=async()=>{opened++;};q.documents=async()=>assert.fail('must not capture');
  const j=q.submit(f);q.paused=false;void q.pump();await until(()=>entered===1);q.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});gate.resolve();await until(()=>!q.busy);assert.equal(opened,0);assert.equal(s.job(j.id).state,'queued');
});
test('graceful closing stops new starts while active reads drain',async t=>{
  const {q,s}=fixture(t),gate=deferred();let calls=0;q.documents=async()=>{calls++;await gate.promise;return {};};const jobs=['A','B','C'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();await until(()=>calls===2);q.closing=true;assert.throws(()=>q.submit(f),e=>e.code==='STOPPING');gate.resolve();await until(()=>!q.busy);assert.equal(s.job(jobs[2].id).state,'queued');assert.equal(calls,2);
});
