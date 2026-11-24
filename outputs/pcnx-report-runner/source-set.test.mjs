import test from 'node:test';
import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {sourceSet} from './source-set.mjs';

const req={report:'progress-note-status',start_date:'2026-07-01',end_date:'2026-09-30',programs:['ALL']};
function batch(s,f,id,records=1){const filters={...f,format:'csv'},b={id,report:f.report,filters,generated_at:new Date().toISOString(),records,unique_clients:records,columns:['Patient ID'],sha256:id.padEnd(64,'0'),empty:records===0};const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(id,f.report,key(filters),b.generated_at,JSON.stringify(b));s.save({id,filters,state:'complete',result});}
test('whole-period source preflight splits bounded windows and never treats a missing middle window as zero',()=>{
  const s=new Store(':memory:');try{let q=sourceSet(s,{requests:[req]});assert.equal(q.window_count,3);assert.equal(q.ready,false);assert.deepEqual(q.windows.map(w=>[w.filters.start_date,w.filters.end_date]),[['2026-07-01','2026-07-31'],['2026-08-01','2026-08-31'],['2026-09-01','2026-09-30']]);batch(s,q.windows[0].filters,'a');batch(s,q.windows[2].filters,'c',0);q=sourceSet(s,{requests:[req]},{receipt:id=>({state:id==='a'?'published':'held'})});assert.deepEqual(q.windows.map(w=>w.state),['ready','missing','empty']);assert.equal(q.ready,false);assert.equal(q.windows[1].source,null);assert.equal(q.windows[2].database.state,'held');assert.equal(q.windows[0].source.source_file,undefined);assert.deepEqual(s.jobs().map(j=>j.id).sort(),['a','c']);}finally{s.close();}
});
test('source-set fingerprint follows intended revisions while current refresh failure is reevaluated',()=>{
  const s=new Store(':memory:');try{const r={...req,end_date:'2026-07-31'};batch(s,r,'a');let q=sourceSet(s,{requests:[r]});const fp=q.source_fingerprint;assert.equal(q.ready,true);s.save({id:'failure',filters:q.windows[0].filters,state:'failed',created_at:new Date(Date.now()+1).toISOString()});q=sourceSet(s,{requests:[r]});assert.equal(q.ready,false);assert.equal(q.source_fingerprint,fp);batch(s,r,'b');assert.notEqual(sourceSet(s,{requests:[r]}).source_fingerprint,fp);}finally{s.close();}
});
test('overlapping source requirements are visible and duplicate exact requests are rejected',()=>{
  const s=new Store(':memory:');try{assert.deepEqual(sourceSet(s,{requests:[{...req,end_date:'2026-07-31'},{...req,start_date:'2026-07-15',end_date:'2026-08-01'}]}).overlapping_windows,[[0,1]]);assert.throws(()=>sourceSet(s,{requests:[req,req]}),e=>e.code==='INVALID_QUERY');assert.throws(()=>sourceSet(s,{requests:[req],max_age_minutes:-1}),e=>e.code==='INVALID_QUERY');}finally{s.close();}
});
test('fresh saved windows remain usable while current queue sign-in hold remains visible',()=>{
  const s=new Store(':memory:');try{const r={...req,end_date:'2026-07-31'};batch(s,r,'a');const a=sourceSet(s,{requests:[r]});s.save({id:'signin',state:'waiting_sign_in',filters:{...r,start_date:'2026-06-01',end_date:'2026-06-30',format:'csv'}});const b=sourceSet(s,{requests:[r]});assert.equal(b.ready,true);assert.equal(b.queue_waiting_sign_in,true);assert.equal(a.queue_waiting_sign_in,false);assert.equal(a.source_fingerprint,b.source_fingerprint);}finally{s.close();}
});
test('program selection order does not change exact source-set identity or submit another export',()=>{
  const s=new Store(':memory:');try{const r={...req,end_date:'2026-07-31',programs:['DIVI 1200 Walnut Ave','DIVI 17303 Bixby Ave']};batch(s,r,'a');const a=sourceSet(s,{requests:[r]}),b=sourceSet(s,{requests:[{...r,programs:[...r.programs].reverse()}]});assert.equal(a.ready,true);assert.equal(b.ready,true);assert.equal(a.source_fingerprint,b.source_fingerprint);assert.equal(b.windows[0].source.snapshot_id,'a');assert.deepEqual(s.jobs().map(j=>j.id),['a']);}finally{s.close();}
});
