import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {workerCount,parallelRead} from './browser-workers.mjs';

const f={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL'],format:'json'};
const saved=n=>({report:'patient-documents',action:'document',index_snapshot_id:'00000000-0000-0000-0000-000000000000',document_id:`00000000-0000-0000-0000-000000000000:${n}`,format:'json'});
const tick=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function until(fn){for(let i=0;i<100&&!fn();i++)await tick();assert.ok(fn());}
function fixture(t,limit=2){
  const s=new Store(':memory:'),owner={status:async()=>({state:'ready'}),close:async()=>{}},seen=[],closed=[];
  const gates=[],gate=()=>{const g=deferred();gates.push(g);return g;};
  const workers={limit,held:new Map(),invalidateAuth(){this.invalid=true;},acquire:async id=>({id,status:owner.status}),release:async id=>{closed.push(id);return true;}};
  const q=new Queue(s,owner,'unused',async()=>({verified:true}),{workers});q.paused=true;
  t.after(async()=>{q.closing=true;for(const g of gates)g.resolve();while(q.busy)await tick();s.close();});
  return {q,s,owner,workers,seen,closed,gate};
}
test('worker count is bounded and only known read operations parallelize',()=>{
  assert.equal(workerCount(),4);
  for(const n of [1,2,3,4,'2'])assert.equal(workerCount(n),Number(n));
  for(const n of [0,5,-1,1.5,'','02','1e0','true',true,null])assert.throws(()=>workerCount(n),e=>e.code==='INVALID_CONFIG');
  assert.equal(parallelRead({report:'census'}),true);
  assert.equal(parallelRead(f),true);
  for(const action of [undefined,'unknown','sage_lookup'])assert.equal(parallelRead({...f,action}),false);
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
test('a waiting exclusive backfills idle slots once and drains readers through cleanup',async t=>{
  const {q,s,workers,gate}=fixture(t,4),[a,b,c,cleanup,billing]=Array.from({length:5},gate),order=[];
  const reads={A:a,B:b,C:c};
  q.documents=async v=>{order.push(v.query);await reads[v.query]?.promise;return {};};
  q.billing=async(r,v)=>{order.push(v.report);assert.equal(q.active.size,1);await billing.promise;return {};};
  const read=query=>q.submit({...f,query}),ja=read('A');
  const first=q.submit({report:'check-eft',format:'pdf'}),second=q.submit({report:'eob-summary',format:'pdf'});
  const jb=read('B'),jc=read('C'),jd=read('D'),waiting=read('E');
  workers.release=async id=>{if(id===jd.id)await cleanup.promise;return true;};
  q.paused=false;void q.pump();await until(()=>order.length>=4);
  assert.deepEqual(order,['A','B','C','D']);assert.equal(q.active.size,4);
  for(const [job,g] of [[jb,b],[jc,c]]){
    g.resolve();await until(()=>!q.active.has(job.id));
    await Promise.all(Array.from({length:8},()=>q.pump()));
    assert.equal(s.job(waiting.id).state,'queued');
  }
  const late=read('LATE');await q.pump();assert.equal(s.job(late.id).state,'queued');
  a.resolve();await until(()=>!q.active.has(ja.id));await q.pump();
  assert.equal(s.job(jd.id).state,'complete');assert.ok(q.active.has(jd.id));assert.equal(s.job(first.id).state,'queued');
  cleanup.resolve();await until(()=>order.includes('check-eft'));
  await q.pump();assert.deepEqual(order,['A','B','C','D','check-eft']);
  billing.resolve();await until(()=>!q.busy&&s.job(late.id).state==='complete');
  assert.equal(s.job(second.id).state,'complete');assert.deepEqual(order,['A','B','C','D','check-eft','eob-summary','E','LATE']);
});
test('a retained local window defers a latched exclusive until worker capacity returns',async t=>{
  const {q,s,workers,gate}=fixture(t,2),a=gate(),order=[];
  workers.capacity=()=>workers.limit-workers.held.size;
  workers.outsLocal=()=>workers.held.size>0;
  q.documents=async v=>{order.push(v.query);if(v.query==='A')await a.promise;return {};};
  q.billing=async()=>{assert.equal(workers.held.size,0);order.push('billing');return {};};
  const read=query=>q.submit({...f,query}),ja=read('A'),bill=q.submit({report:'check-eft',format:'pdf'},0,{priority:'operational'});
  q.paused=false;void q.pump();await until(()=>order.includes('A'));
  workers.held.set('synthetic-window',{});await q.pump();
  const local=read('LOCAL');await q.pump();
  assert.ok(s.job(bill.id).deferred_since);assert.equal(s.job(local.id).state,'queued');
  a.resolve();await until(()=>s.job(local.id).state==='complete'&&!q.busy);
  assert.deepEqual(order,['A','LOCAL']);
  workers.held.clear();const late=read('LATE');
  await until(()=>s.job(late.id).state==='complete'&&!q.busy);
  assert.deepEqual(order,['A','LOCAL','billing','LATE']);assert.equal(s.job(bill.id).deferred_since,undefined);
  assert.equal(s.job(ja.id).state,'complete');
});
test('a removed barrier lets the next eligible exclusive use the available idle slot',async t=>{
  const {q,s,gate}=fixture(t),a=gate(),order=[];
  q.documents=async v=>{order.push(v.query);if(v.query==='A')await a.promise;return {};};
  q.billing=async(r,v)=>{order.push(v.report);return {};};
  const read=query=>q.submit({...f,query}),first=read('A'),expired=q.submit({report:'check-eft',format:'pdf'});
  q.paused=false;void q.pump();await until(()=>order.includes('A'));
  const next=q.submit({report:'eob-summary',format:'pdf'}),bypass=read('B');
  s.save({...s.job(expired.id),state:'failed',code:'HOLD_WAIT_EXPIRED'});
  await until(()=>s.job(bypass.id).state==='complete'&&!q.active.has(bypass.id));
  assert.deepEqual(order,['A','B']);assert.equal(s.job(next.id).state,'queued');
  a.resolve();await until(()=>s.job(next.id).state==='complete'&&!q.busy);
  assert.equal(s.job(first.id).state,'complete');assert.deepEqual(order,['A','B','eob-summary']);
});
test('restart restores a review hold and ranks queued jobs without the old barrier',async t=>{
  const {q,s,owner,workers,gate}=fixture(t),a=gate(),order=[];
  q.documents=async()=>{order.push('A');await a.promise;return {};};
  const first=q.submit(f),bill=q.submit({report:'check-eft',format:'pdf'},0,{priority:'operational'});
  q.paused=false;void q.pump();await until(()=>order.includes('A'));
  q.closing=true;a.resolve();await until(()=>!q.busy);
  assert.equal(s.job(first.id).state,'complete');assert.equal(s.job(bill.id).state,'queued');
  s.queueReview(true,{code:'REPORT_DATE_REVIEW_REQUIRED',hold_since:new Date().toISOString()});
  const restarted=new Queue(s,owner,'unused',null,{workers});
  try{
    restarted.documents=async()=>{order.push('fresh');return {};};
    restarted.billing=async()=>{order.push('billing');return {};};
    const fresh=restarted.submit({...f,query:'FRESH'});
    await restarted.pump();assert.equal(restarted.pauseReason,'report_review');assert.deepEqual(order,['A']);
    restarted.resume({reviewed:true});await until(()=>s.job(bill.id).state==='complete'&&!restarted.busy);
    assert.equal(s.job(fresh.id).state,'complete');assert.deepEqual(order,['A','fresh','billing']);
  }finally{restarted.closing=true;while(restarted.busy)await tick();}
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
test('parallel failures do not replay a submitted operation',async t=>{
  const {q}=fixture(t);let calls=0;q.documents=async()=>{calls++;throw new ReportError('PCNX_TIMEOUT','synthetic');};const j=q.submit(f);q.paused=false;await q.pump();assert.equal((await q.wait(j.id)).state,'failed');assert.equal(calls,1);
});
test('four blocked saved checks leave the browser free and coalesced requests validate once',async t=>{
  const {q,s,workers,gate}=fixture(t,4),checks=Array.from({length:5},gate),cleanup=gate(),checked=[],acquired=[],order=[];
  q.preflight=async v=>{
    if(v.action!=='document')return;
    const n=Number(v.document_id.split(':')[1]);checked.push(n);await checks[n].promise;
  };
  q.documents=async v=>{order.push(v.query??v.document_id);return {};};
  q.billing=async()=>{order.push('billing');await cleanup.promise;return {};};
  const acquire=workers.acquire;
  workers.acquire=async id=>{acquired.push(id);return acquire(id);};
  const jobs=checks.map((_,i)=>q.submit(saved(i),0,{priority:'backfill'}));
  q.paused=false;void q.pump();await until(()=>checked.length===4);
  assert.equal(q.active.size,0);assert.equal(q.busy,false);assert.deepEqual(checked,[0,1,2,3]);
  assert.equal(q.submit(saved(0)).id,jobs[0].id);assert.equal(s.job(jobs[0].id).priority,'interactive');
  const ready=q.submit({...f,query:'READY'});
  await until(()=>s.job(ready.id).state==='complete'&&!q.busy);
  assert.deepEqual(acquired,[ready.id]);assert.deepEqual(checked,[0,1,2,3]);
  const bill=q.submit({report:'check-eft',format:'pdf'});
  await until(()=>order.includes('billing'));
  checks[0].resolve();await until(()=>q.validating.size===3);await q.pump();
  assert.deepEqual(acquired,[ready.id]);assert.equal(s.job(jobs[0].id).state,'queued');
  cleanup.resolve();await until(()=>s.job(jobs[0].id).state==='complete'&&checked.length===5);
  assert.equal(s.job(bill.id).state,'complete');assert.deepEqual(acquired,[ready.id,jobs[0].id]);
  assert.deepEqual(checked,[0,1,2,3,4]);
  for(const g of checks)g.resolve();
  await until(()=>jobs.every(j=>s.job(j.id).state==='complete')&&!q.busy);
  assert.equal(new Set(acquired).size,6);assert.equal(acquired.length,6);
});
test('invalid saved document references fail before a worker opens PCNX',async t=>{
  const {q,workers}=fixture(t);let opened=0;workers.acquire=async()=>{opened++;};q.preflight=async()=>{throw new ReportError('SOURCE_CHANGED','Synthetic source hash mismatch');};q.documents=async()=>assert.fail('must not capture');const j=q.submit(saved(0));q.paused=false;await q.pump();const done=await q.wait(j.id);assert.equal(done.code,'SOURCE_CHANGED');assert.equal(done.attempts,1);assert.equal(opened,0);
});
test('unsupported persisted document actions fail without touching either browser',async t=>{
  const {q,s,workers,owner}=fixture(t),j=q.submit(f);
  s.save({...j,filters:{...f,action:'unsupported'}});
  let touched=0;workers.acquire=owner.status=q.documents=async()=>{touched++;};
  q.paused=false;await q.pump();assert.equal((await q.wait(j.id)).code,'INVALID_REQUEST');assert.equal(touched,0);
});
test('a hold during saved-source preflight defers worker acquisition until reviewed resume',async t=>{
  const {q,s,workers,gate}=fixture(t),check=gate();let entered=0,opened=0;
  q.preflight=async()=>{entered++;await check.promise;};
  const acquire=workers.acquire;workers.acquire=async id=>{opened++;return acquire(id);};q.documents=async()=>({});
  const j=q.submit(saved(0));q.paused=false;void q.pump();await until(()=>entered===1);
  q.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});check.resolve();await until(()=>!q.validating.size);
  assert.equal(opened,0);assert.equal(s.job(j.id).state,'queued');assert.equal(s.job(j.id).attempts,0);
  assert.throws(()=>q.resume(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');q.resume({reviewed:true});
  await until(()=>s.job(j.id).state==='complete'&&!q.busy);assert.equal(entered,2);assert.equal(opened,1);
});
test('saved-source preflight rechecks when review starts and clears while validation is in progress',async t=>{
  const {q,s,workers,gate}=fixture(t),checks=[gate(),gate()];let entered=0,opened=0;
  q.preflight=async()=>{await checks[entered++].promise;};
  const acquire=workers.acquire;workers.acquire=async id=>{opened++;return acquire(id);};q.documents=async()=>({});
  const j=q.submit(saved(0));q.paused=false;void q.pump();await until(()=>entered===1);
  q.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});q.resume({reviewed:true});
  checks[0].resolve();await until(()=>entered===2);
  assert.equal(opened,0);assert.equal(s.job(j.id).state,'queued');
  checks[1].resolve();await until(()=>s.job(j.id).state==='complete'&&!q.busy);assert.equal(opened,1);
});
test('an unexpected worker journal error pauses admissions without rejecting the pump',async t=>{
  const {q,s,workers}=fixture(t);let touched=0;
  q.workerReview.requireAvailable=()=>{throw new Error('synthetic journal error');};
  q.preflight=workers.acquire=q.billing=async()=>{touched++;};
  const jobs=[q.submit(saved(0)),q.submit({...f,query:'READY'}),q.submit({report:'check-eft',format:'pdf'})];
  q.paused=false;await q.pump();
  assert.equal(touched,0);assert.equal(q.pauseReason,'report_review');assert.equal(s.queueHold().code,'WORKER_HOLD_JOURNAL_UNAVAILABLE');
  for(const j of jobs)assert.equal(s.job(j.id).state,'queued');
});
test('closing drains local validation and leaves a job queued without opening a worker',async t=>{
  const {q,s,workers,gate}=fixture(t),check=gate();let entered=0,opened=0;
  q.preflight=async()=>{entered++;await check.promise;};workers.acquire=async()=>{opened++;};
  const j=q.submit(saved(0));q.paused=false;void q.pump();await until(()=>entered===1);
  q.closing=true;assert.equal(q.busy,true);check.resolve();await until(()=>!q.busy);
  assert.equal(s.job(j.id).state,'queued');assert.equal(s.job(j.id).attempts,0);assert.equal(opened,0);
});
test('graceful closing stops new starts while active reads drain',async t=>{
  const {q,s}=fixture(t),gate=deferred();let calls=0;q.documents=async()=>{calls++;await gate.promise;return {};};const jobs=['A','B','C'].map(query=>q.submit({...f,query}));q.paused=false;void q.pump();await until(()=>calls===2);q.closing=true;assert.throws(()=>q.submit(f),e=>e.code==='STOPPING');gate.resolve();await until(()=>!q.busy);assert.equal(s.job(jobs[2].id).state,'queued');assert.equal(calls,2);
});
