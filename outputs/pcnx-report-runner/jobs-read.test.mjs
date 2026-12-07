import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import { Store } from './store.mjs';
import { jobsRead } from './jobs-read.mjs';
import {createTestServer as createServer} from './test-vault.mjs';

const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
const save=(s,state,extra={})=>s.save({id:randomUUID(),filters:{report:'census',programs:['ALL']},state,message:state,created_at:'2026-10-14T00:00:00Z',...extra});

async function apiFixture(t,status=async()=>({state:'ready'})){
  const root=await mkdtemp(path.join(tmpdir(),'pcnx-job-privacy-'));
  const app=await createServer({port:0,stateDir:path.join(root,'state'),downloads:path.join(root,'downloads'),
    runner:{status,close:async()=>{}},alertWebhook:'',statusProbeMs:50});
  t.after(()=>app.close());
  return {store:app.store,get:async route=>(await fetch(app.base+route,{headers:{'X-PCNX-Token':app.token},signal:AbortSignal.timeout(2000)})).json()};
}

test('single failed chart job status does not echo private selectors',async t=>{
  const {store,get}=await apiFixture(t),filters={report:'patient-documents',action:'chart',format:'json',patid:'000123',expected_name:'SYNTHETIC PERSON'};
  const job=save(store,'failed',{filters,code:'WORKER_REVIEW_REQUIRED'});
  const status=await get('/api/jobs/'+job.id);
  assert.deepEqual(status.filters,{report:'patient-documents',action:'chart',format:'json'});
  assert.equal(status.code,'WORKER_REVIEW_REQUIRED');
  assert.deepEqual(store.job(job.id).filters,filters);
});

test('concurrent status calls return queue metadata through a stalled browser probe',async t=>{
  let resolveProbe,calls=0;
  const {get}=await apiFixture(t,()=>{calls++;return calls===1?new Promise(r=>resolveProbe=r):{state:'ready'};});
  try{
    const statuses=await Promise.all([get('/api/status'),get('/api/status')]);
    assert.equal(calls,1);
    for(const s of statuses){assert.equal(s.state,'status_unavailable');assert.equal(s.browser_status,'timed_out');assert.equal(s.queued,0);}
  }finally{resolveProbe?.({state:'ready'});}
  assert.equal((await get('/api/status')).state,'ready');
});

test('multi-job reader validates bounds and exact IDs before any query',()=>{
  const id=randomUUID(),store={stmt(){throw Error('must not query');}};
  for(const v of [null,[],{}, {ids:[]},{ids:[id,id]},{ids:Array.from({length:51},()=>randomUUID())},{ids:[123]},{ids:[' '+id]},{ids:['../'+id]},{ids:['x']},{ids:[id],wait:1}])assert.throws(()=>jobsRead(store,v),e=>e.code==='INVALID_QUERY');
});

test('one indexed read preserves requested order, mixed states and missing IDs without mutation',t=>{
  const s=make(t),a=save(s,'complete',{result:{snapshot_id:randomUUID(),rows:['large evidence'],source_file:'private.csv'}}),b=save(s,'running'),c=save(s,'waiting_sign_in',{code:'SIGN_IN_REQUIRED'}),d=save(s,'queued'),e=save(s,'failed',{code:'PCNX_TIMEOUT',finished_at:'2026-10-14T01:00:00Z'}),missing=randomUUID(),ids=[d.id,a.id,missing,e.id,c.id,b.id],before=s.jobs(),calls=[],stmt=s.stmt.bind(s);
  s.stmt=sql=>{calls.push(sql);return stmt(sql);};
  const r=jobsRead(s,{ids});s.stmt=stmt;
  assert.equal(calls.length,1);assert.match(calls[0],/SELECT id,d FROM jobs WHERE id IN/);assert.deepEqual(r.jobs.map(j=>j.id),ids);assert.deepEqual(r.counts,{queued:1,running:1,waiting_sign_in:1,complete:1,failed:1,cancelled:0,not_found:1,error:0});assert.equal(r.all_terminal,false);assert.equal(r.next_poll_seconds,5);assert.equal(r.jobs[1].terminal,true);assert.equal(r.jobs[2].terminal,false);assert.equal(r.jobs[4].terminal,false);assert.deepEqual(r.jobs[1].result,{snapshot_id:a.result.snapshot_id});assert.equal(r.jobs[3].code,'PCNX_TIMEOUT');assert.deepEqual(s.jobs(),before);
  const plan=s.db.prepare('EXPLAIN QUERY PLAN '+calls[0]).all(...ids).map(r=>r.detail).join(' ');assert.match(plan,/SEARCH jobs USING INDEX/);
});

test('completed partial documents retain compact outcome and references without narratives',t=>{
  const s=make(t),ref=randomUUID(),a=save(s,'complete',{filters:{report:'patient-documents',action:'documents',programs:['ALL'],patid:'123'},result:{snapshot_id:randomUUID(),index_snapshot_id:ref,batch_status:'partial',counts:{requested:2,captured:1,failed:1,not_attempted:0,private:'omit'},warnings:['source incomplete'],stop_error:{code:'DOCUMENT_PREVIEW_EMPTY',message:'Preview unavailable.',phase:'capture',document_id:ref+':2',stack:'omit'},items:[{document:'omit'}],coverage:{large:'omit'},identity:{name:'omit'}}}),b=save(s,'complete',{result:{snapshot_id:randomUUID(),action:'chart',components:[{action:'profile',snapshot_id:ref,records:3,coverage:{large:'omit'},source_file:'private.json'}]}});
  const r=jobsRead(s,{ids:[a.id,b.id]});assert.equal(r.all_terminal,true);assert.equal(r.next_poll_seconds,null);assert.equal(r.jobs[0].state,'complete');assert.equal(r.jobs[0].result.batch_status,'partial');assert.deepEqual(r.jobs[0].result.counts,{requested:2,captured:1,failed:1,not_attempted:0});assert.deepEqual(r.jobs[0].result.stop_error,{code:'DOCUMENT_PREVIEW_EMPTY',message:'Preview unavailable.',phase:'capture',document_id:ref+':2'});assert.deepEqual(r.jobs[0].result.warnings,['source incomplete']);assert.equal(r.jobs[0].result.items,undefined);assert.equal(r.jobs[0].result.identity,undefined);assert.deepEqual(r.jobs[0].filters,{report:'patient-documents',action:'documents'});assert.deepEqual(r.jobs[1].result.components,[{action:'profile',snapshot_id:ref,records:3}]);assert.match(r.completion_note,/partial/);
});

test('bounds compact arrays, keeps absent batch details unknown, and isolates corrupt saved jobs',t=>{
  const s=make(t),a=save(s,'complete',{result:{batch_status:'partial',warnings:Array.from({length:12},(_,i)=>'warning '+i),components:Array.from({length:12},()=>({snapshot_id:randomUUID()}))}}),b=save(s,'waiting_sign_in'),c=save(s,'complete');
  s.db.prepare('UPDATE jobs SET d=? WHERE id=?').run('null',c.id);
  const r=jobsRead(s,{ids:[a.id,b.id,c.id]});assert.equal(r.jobs[0].result.warnings.length,10);assert.equal(r.jobs[0].result.warnings_truncated,true);assert.equal(r.jobs[0].result.components.length,10);assert.equal(r.jobs[0].result.components_truncated,true);assert.equal(r.jobs[0].result.stop_error,undefined);assert.equal(r.jobs[0].result.counts,undefined);assert.equal(r.jobs[2].code,'JOB_READ_FAILED');assert.equal(r.all_terminal,false);assert.equal(r.next_poll_seconds,null);assert.equal(r.counts.waiting_sign_in,1);
});

test('cancelled attempts are terminal without polling or being counted as completed',t=>{
  const s=make(t),a=save(s,'cancelled',{code:'CANCELLED',message:'Cancelled before execution.',finished_at:'2026-10-14T01:00:00Z'}),b=save(s,'failed'),before=s.jobs(),r=jobsRead(s,{ids:[a.id,b.id]});
  assert.equal(r.all_terminal,true);assert.equal(r.next_poll_seconds,null);assert.equal(r.counts.cancelled,1);assert.equal(r.counts.complete,0);assert.equal(r.counts.failed,1);assert.equal(r.jobs[0].state,'cancelled');assert.equal(r.jobs[0].terminal,true);assert.equal(r.jobs[0].code,'CANCELLED');assert.equal(r.jobs[0].message,'Cancelled before execution.');assert.equal(r.jobs[0].finished_at,a.finished_at);assert.equal(r.jobs[0].result,null);assert.match(r.completion_note,/does not mean success/);assert.deepEqual(s.jobs(),before);
  const active=save(s,'queued'),mixed=jobsRead(s,{ids:[a.id,active.id]});assert.equal(mixed.all_terminal,false);assert.equal(mixed.next_poll_seconds,5);assert.equal(mixed.counts.cancelled,1);assert.equal(mixed.counts.queued,1);
});
