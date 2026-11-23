import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
import {jobsRead} from './jobs-read.mjs';

const filters={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL']};
function fixture(t,runner){
 const store=new Store(':memory:'),queue=new Queue(store,runner,'unused');t.after(()=>{queue.closing=true;store.close();});return queue;
}

test('a verified serial catalog result survives its main viewer review hold',async t=>{
 let runs=0;
 const q=fixture(t,{status:async()=>({state:'ready'}),run:async()=>{runs++;return {review_required:true,cleanup_warning:'Synthetic viewer remains open'};}});
 const job=q.submit({report:'census',format:'xlsx',programs:['ALL']});
 const done=await q.wait(job.id,{timeoutMs:3000});
 assert.equal(done.state,'complete');assert.equal(done.result.review_required,true);
 assert.equal(q.pauseReason,'report_review');assert.equal(q.store.queueReview(),true);assert.equal(runs,1);
});

test('verified serial document evidence remains complete under durable main review',async t=>{
 let runs=0;
 const q=fixture(t,{status:async()=>({state:'ready'})});
 q.documents=async()=>{runs++;return {snapshot_id:'verified-synthetic',review_required:true};};
 const job=q.submit(filters),saved=await q.wait(job.id,{timeoutMs:3000});
 assert.equal(saved.state,'complete');assert.equal(saved.result.snapshot_id,'verified-synthetic');
 assert.equal(q.pauseReason,'report_review');assert.equal(q.store.queueReview(),true);assert.equal(runs,1);
});

test('saved-session restoration can run without saved-password auto sign-in',async t=>{
 let called=0,legacy=0;const q=fixture(t,{status:async()=>({state:'closed'}),canConnect:async()=>true,canAutoSignIn:async()=>{legacy++;return false;}});
 q.documents=async()=>{called++;return {synthetic:true};};const j=q.submit(filters),done=await q.wait(j.id);
 assert.equal(done.state,'complete');assert.equal(called,1);assert.equal(legacy,0);
});

test('a failed session restore pauses once and resumes the same job only after explicit connection',async t=>{
 let called=0,signed=false;const q=fixture(t,{status:async()=>({state:signed?'ready':'closed'}),canConnect:async()=>true});
 q.documents=async()=>{called++;if(!signed)throw new ReportError('SIGN_IN_REQUIRED','Synthetic verification required',409);return {synthetic:true};};
 const first=q.submit(filters),waiting=await q.wait(first.id);assert.equal(waiting.state,'waiting_sign_in');assert.equal(waiting.attempts,1);assert.equal(q.paused,true);
 const next=q.submit({...filters,query:'SECOND SYNTHETIC'});await q.pump();assert.equal(called,1);assert.equal(q.store.job(next.id).state,'queued');
 signed=true;q.resume();assert.equal((await q.wait(first.id)).state,'complete');assert.equal((await q.wait(next.id)).state,'complete');assert.equal(called,3);
});

test('explicit session capability denial never falls back to password login',async t=>{
 let calls=0;const q=fixture(t,{status:async()=>({state:'closed'}),canConnect:async()=>false,canAutoSignIn:async()=>{calls++;return true;}});
 q.documents=async()=>{calls++;};assert.equal((await q.wait(q.submit(filters).id)).state,'waiting_sign_in');assert.equal(calls,0);
});

test('legacy runners retain the existing canAutoSignIn queue contract',async t=>{
 const q=fixture(t,{status:async()=>({state:'closed'}),canAutoSignIn:async()=>true});q.documents=async()=>({synthetic:true});assert.equal((await q.wait(q.submit(filters).id)).state,'complete');
});

test('restart preserves authentication pause without attempting repeated restoration',async t=>{
 const store=new Store(':memory:');let calls=0;store.save({id:'synthetic-waiting',state:'waiting_sign_in',filters,attempts:1});
 const q=new Queue(store,{status:async()=>{calls++;return {state:'closed'};},canConnect:async()=>true},'unused');t.after(()=>{q.closing=true;store.close();});
 const next=q.submit({...filters,query:'SECOND SYNTHETIC'});await q.pump();assert.equal(q.paused,true);assert.equal(calls,0);assert.equal(store.job(next.id).state,'queued');
});

test('timing checkpoints survive completion while rejecting private or unbounded diagnostic fields',async t=>{
 const q=fixture(t,{status:async()=>({state:'ready'})});q.documents=async(f,id,update)=>{update('Reading synthetic chart',{preflight_ms:12,chart_navigation_ms:55,chart_network_idle:false,attempt:999,token:'PRIVATE_DIAGNOSTIC',patient_search_ms:Infinity,task_page_ms:-1,chart_selection_ms:'10',extra:{narrative:'PRIVATE_DIAGNOSTIC'}});assert.equal(q.store.job(id).performance.chart_navigation_ms,55);return {synthetic:true};};
 const done=await q.wait(q.submit(filters).id);assert.ok(Number.isFinite(Date.parse(done.started_at)));assert.equal(done.started_at,done.last_started_at);assert.deepEqual(done.performance,{attempt:1,preflight_ms:12,chart_navigation_ms:55,chart_network_idle:false});const compact=jobsRead(q.store,{ids:[done.id]});assert.deepEqual(compact.jobs[0].performance,done.performance);assert.ok(!JSON.stringify(compact).includes('PRIVATE_DIAGNOSTIC'));
});

test('retry timing is bound to the current attempt and cannot reuse a previous navigation duration',async t=>{
 let runs=0,closed=0,first;const q=fixture(t,{status:async()=>({state:'ready'}),close:async()=>{closed++;}});q.documents=async(f,id,update)=>{runs++;if(runs===1){first=q.store.job(id).started_at;update('Synthetic first attempt',{chart_navigation_ms:9000,chart_network_idle:false});throw new ReportError('PCNX_ERROR','Synthetic failure');}update('Synthetic retry',{preflight_ms:2});return {synthetic:true};};const done=await q.wait(q.submit(filters).id);assert.equal(runs,2);assert.equal(closed,0);assert.equal(done.started_at,first);assert.equal(done.attempts,2);assert.deepEqual(done.performance,{attempt:2,preflight_ms:2});assert.ok(Date.parse(done.last_started_at)>=Date.parse(first));
});

test('sign-in resume retains the first start while new-attempt metrics replace interrupted metrics',async t=>{
 let signed=false;const q=fixture(t,{status:async()=>({state:'ready'})});q.documents=async(f,id,update)=>{update('Synthetic auth',{preflight_ms:signed?2:99});if(!signed)throw new ReportError('SIGN_IN_REQUIRED','Synthetic sign-in');return {synthetic:true};};const id=q.submit(filters).id,paused=await q.wait(id);assert.equal(paused.performance.preflight_ms,99);signed=true;q.resume();const done=await q.wait(id);assert.equal(done.started_at,paused.started_at);assert.equal(done.performance.preflight_ms,2);assert.equal(done.performance.attempt,2);
});

test('compact timing filters historical malformed diagnostics independently of the queue writer',t=>{
 const q=fixture(t,{}),j=q.submit(filters);q.paused=true;q.store.save({...j,state:'complete',performance:{attempt:1,preflight_ms:5,chart_network_idle:true,chart_navigation_ms:NaN,patient_search_ms:'PRIVATE_DIAGNOSTIC',token:'PRIVATE_DIAGNOSTIC'}});assert.deepEqual(jobsRead(q.store,{ids:[j.id]}).jobs[0].performance,{attempt:1,preflight_ms:5,chart_network_idle:true});
});
