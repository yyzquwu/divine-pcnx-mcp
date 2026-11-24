import test from 'node:test';
import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import assert from 'node:assert/strict';
import { Store, key } from './store.mjs';
import { validate, programs } from './report.mjs';
import { sourceReadiness } from './source-readiness.mjs';
import { configureFreshness } from './freshness.mjs';

const req = {report:'census',start_date:'2026-01-01',end_date:'2026-10-01'};
const f = (r=req) => validate({...r,programs:r.programs||['ALL'],format:'csv'});
const ago = m => new Date(Date.now()-m*60000).toISOString();
function batch(s,id,r=req,mins=5,extra={},verified=true) {
  const filters=f(r), b={id,report:r.report,filters,generated_at:ago(mins),imported_at:ago(mins),coverage_start:r.start_date,coverage_end:r.end_date,date_basis:'Source date parameter',programs:filters.programs,sha256:'a'.repeat(64),source_file:`${id}.csv`,records:2,unique_clients:1,empty:false,...extra};
  const result=verified?verifiedCatalogScopeFixture(b):undefined;
  s.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,r.report,key(filters),b.generated_at,JSON.stringify(b));
  s.save({id,filters,result,state:'complete',created_at:ago(mins+1),finished_at:ago(mins)}); return b;
}
const attempt = (s,id,r,state,extra={}) => s.save({id,filters:f(r),state,created_at:ago(1),...extra});
const read = (s,r=req,max_age_minutes=60) => sourceReadiness(s,{requests:[r],max_age_minutes});
const fixture = fn => {const s=new Store(':memory:');try{fn(s);}finally{s.close();}};

test('selects latest exact source time; narrower, wider, site-only and XLSX snapshots do not replace it',()=>fixture(s=>{
  batch(s,'exact'); batch(s,'narrow',{...req,start_date:'2026-09-01'},1); batch(s,'wide',{...req,start_date:'2025-01-01'},1);
  batch(s,'site',{...req,programs:[programs[0]]},1); batch(s,'older-exact',req,30);
  const x={...f(),format:'xlsx'};s.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run('xlsx',req.report,key(x),ago(0),JSON.stringify({id:'xlsx',filters:x}));
  const result=read(s), a=result.requests[0];
  assert.equal(result.ready,true); assert.deepEqual(result.snapshot_ids,{census:'exact'}); assert.equal(a.source.snapshot_id,'exact');
  assert.equal(a.source.coverage_start,req.start_date);assert.equal(a.source.sha256,'a'.repeat(64));assert.equal(a.source.records,2);assert.equal(a.last_attempt.id,'older-exact');
  assert.deepEqual(a.request,req);assert.equal(a.filters.format,'csv');assert.deepEqual(a.filters.programs,['ALL']);assert.equal(a.recommended_action,'reuse');
  assert.equal(result.live_refresh_performed,false);assert.match(result.limitations,/do not guarantee/);
}));

test('program sets normalize order but ALL and site scopes remain distinct',()=>fixture(s=>{
  const r={...req,programs:programs.slice(0,2)};batch(s,'sites',r);batch(s,'all',req,1);
  assert.equal(read(s,{...r,programs:[...r.programs].reverse()}).requests[0].source.snapshot_id,'sites');
  assert.equal(read(s,{...r,programs:[programs[0]]}).requests[0].state,'missing');
}));

test('authorization and diagnosis date bases must match exactly',()=>fixture(s=>{
  for(const [report,a,b] of [['authorization-status','authorization-end','authorization-entry'],['diagnosis-history','diagnosis-date','diagnosis-entry']]){
    const r={...req,report,date_basis:a};batch(s,report,r,5,report==='diagnosis-history'?{quality:{source_rows:2,entries:2}}:{});
    assert.equal(read(s,{...r,date_basis:b}).requests[0].state,'missing');assert.equal(read(s,r).ready,true);
  }
}));

test('exact failure retains last validated source; other date scopes cannot contaminate readiness',()=>fixture(s=>{
  batch(s,'saved');attempt(s,'unrelated',{...req,start_date:'2026-09-01'},'failed');assert.equal(read(s).ready,true);
  attempt(s,'failure',req,'failed',{code:'IMPORT_INVALID',message:'Previous data retained.'});
  const r=read(s),a=r.requests[0];assert.equal(r.ready,false);assert.deepEqual(r.snapshot_ids,{});assert.equal(a.state,'failed');assert.equal(a.source.snapshot_id,'saved');assert.equal(a.source.stale,true);assert.equal(a.last_attempt.code,'IMPORT_INVALID');assert.equal(a.recommended_action,'refresh');
  batch(s,'recovered',req,0);assert.equal(read(s).requests[0].state,'ready');
}));

test('pending takes priority over fresh or absent sources and exposes the resumable job',()=>fixture(s=>{
  batch(s,'saved');attempt(s,'queued',req,'queued');let a=read(s).requests[0];assert.equal(a.state,'pending');assert.equal(a.recommended_action,'wait');assert.equal(a.pending_job.id,'queued');assert.equal(a.source.snapshot_id,'saved');assert.equal(a.ready,false);
  s.save({...s.job('queued'),state:'waiting_sign_in',code:'SIGN_IN_REQUIRED'});a=read(s,req,0).requests[0];assert.equal(a.state,'waiting_sign_in');assert.equal(a.recommended_action,'connect');
  s.save({...s.job('queued'),state:'running'});a=read(s,req,0).requests[0];assert.equal(a.recommended_action,'wait');
  const r={...req,start_date:'2026-02-01'};attempt(s,'missing-pending',r,'queued');assert.equal(read(s,r).requests[0].state,'pending');
  attempt(s,'global-signin',{...req,start_date:'2026-03-01'},'waiting_sign_in');assert.equal(read(s,r).requests[0].recommended_action,'connect');
}));

test('missing, validated empty, stale and max_age=0 remain distinct',()=>fixture(s=>{
  assert.equal(read(s).requests[0].state,'missing');batch(s,'empty',req,2,{records:0,unique_clients:0,empty:true});
  let a=read(s).requests[0];assert.equal(a.state,'empty');assert.equal(a.ready,true);assert.equal(a.source.empty,true);
  // 0.18.45: a 2-minute census source is within its freshness policy; policy 0 restores the plain max_age rule.
  a=read(s,req,1).requests[0];assert.equal(a.state,'empty');assert.ok(a.reasons.includes('source_within_report_freshness_policy'));assert.equal(a.source.allowed_by,'report_policy');
  configureFreshness({freshness_policy:{reports:{census:0}}});
  try{a=read(s,req,1).requests[0];assert.equal(a.state,'stale');assert.equal(a.recommended_action,'refresh');}finally{configureFreshness({});}
  a=read(s,req,0).requests[0];assert.equal(a.ready,false);assert.ok(a.reasons.includes('fresh_export_required'));assert.deepEqual(a.refresh_request,{...req,programs:['ALL'],max_age_minutes:0});
}));

test('history requires saved quality and can use an older validated exact source',()=>fixture(s=>{
  const r={...req,report:'medication-history'};batch(s,'legacy',r);let a=read(s,r).requests[0];assert.equal(a.state,'unvalidated');assert.equal(a.source,null);assert.equal(a.unvalidated_snapshot_id,'legacy');
  batch(s,'validated',r,10,{quality:{source_rows:2,entries:2}});a=read(s,r).requests[0];assert.equal(a.ready,true);assert.equal(a.source.snapshot_id,'validated');assert.equal(a.source.quality.entries,2);
}));

test('invalid and future source timestamps cannot produce reusable IDs',()=>fixture(s=>{
  batch(s,'future',req,-10);let a=read(s).requests[0];assert.equal(a.ready,false);assert.ok(a.reasons.includes('invalid_source_time'));
}));

test('rejects malformed filters, duplicate reports, unsupported inputs and invalid ages before reading',()=>{
  const noStore={};
  for(const v of [null,[],{}, {requests:[]},{requests:Array(11).fill(req)}, {requests:[req],extra:true}, {requests:[null]}, {requests:[{...req,format:'xlsx'}]}, {requests:[{...req,programs:null}]}, {requests:[{...req,start_date:'2026-02-30'}]}, {requests:[{...req,end_date:'2025-01-01'}]}, {requests:[{...req,report:'bad'}]}, {requests:[{...req,date_basis:'diagnosis-date'}]}, {requests:[{...req,report:'diagnosis-history'}]}, {requests:[req,{...req,start_date:'2026-02-01'}]}, ...[-1,1441,1.5,'60',null,NaN,Infinity].map(max_age_minutes=>({requests:[req],max_age_minutes}))])
    assert.throws(()=>sourceReadiness(noStore,v),e=>e.code==='INVALID_QUERY'||e.code?.startsWith('INVALID_')||['UNSUPPORTED_REPORT'].includes(e.code));
});

test('planning has no writes or exports and preserves independent readiness per report',()=>fixture(s=>{
  batch(s,'saved');const before=s.db.prepare('SELECT total_changes() n').get().n;
  const r=sourceReadiness(s,{requests:[req,{...req,report:'progress-note-status'}]});
  assert.equal(r.ready,false);assert.deepEqual(r.snapshot_ids,{census:'saved'});assert.equal(r.requests[1].state,'missing');assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);
}));

test('Progress Note Status readiness excludes historical periods and selects a verified capture',()=>fixture(s=>{
  const r={...req,report:'progress-note-status'};
  batch(s,'old',r,2,{},false);
  let a=read(s,r).requests[0];
  assert.equal(a.state,'unvalidated');assert.equal(a.source,null);assert.ok(a.reasons.includes('date_scope_unresolved'));
  batch(s,'verified',r,3);
  a=read(s,r).requests[0];
  assert.equal(a.ready,true);assert.equal(a.source.snapshot_id,'verified');
}));

test('an older verified source stays ready with the newer unresolved exact capture visible',()=>fixture(s=>{
  const r={...req,report:'progress-note-status'};
  const kept=batch(s,'verified',r,3);
  batch(s,'newer-unresolved',r,2,{},false);
  const source=read(s,r).requests[0];
  assert.equal(source.ready,true);
  assert.equal(source.source.snapshot_id,kept.id);
  assert.equal(source.unvalidated_snapshot_id,'newer-unresolved');
  assert.ok(source.reasons.includes('date_scope_unresolved'));
  assert.deepEqual(s.fresh(kept).newer_unvalidated_snapshot,{id:'newer-unresolved',code:'DATE_SCOPE_REVIEW_REQUIRED'});
}));
