import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {Store} from './store.mjs';
import {documentCoverage} from './document-coverage.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex'),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
async function fixture(){
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-coverage-')),store=new Store(path.join(dir,'test.sqlite')),id=randomUUID(),file=path.join(dir,id+'.json');
 const entries=['Unread','Duplicate','Duplicate','Queued','Running','Waiting','Failed','Captured'].map((type,i)=>{const category='Clinical Documentation',cells=[type,'1','10/01/2026','10 AM','Fictional Author','Final'];return {document_id:id+':'+(i+1),category,document_type:type,episode:'1',status:'Final',metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}};});
 const data={action:'index',identity,identity_verified:true,entries,sections:[{category:'Clinical Documentation',source_total:8,captured_rows:8,captured_pages:1,view_exhausted:true,count_verified:true,rejected_rows:[]}],coverage:{all_visible_category_pages_captured:false,longitudinal_completeness:false},generated_at:'2026-10-10T00:00:00Z'},job={id,state:'complete',filters:{report:'patient-documents',action:'index',patid:'000123',programs:['ALL']},result:{source_file:file}};
 const save=async()=>{const b=JSON.stringify(data);await writeFile(file,b);job.result.sha256=hash(b);store.save(job);};await save();
 const detail=(i,state,extra={})=>{const key=randomUUID(),j={id:key,state,filters:{report:'patient-documents',action:'document',index_snapshot_id:id,document_id:entries[i].document_id,programs:['ALL']},result:{action:'document',identity,identity_verified:true,source_file:path.join(dir,key+'.json'),sha256:'a'.repeat(64),generated_at:'2026-10-10T01:00:00Z'},...extra};store.save(j);return j;};
 return {dir,store,id,file,data,job,save,detail};
}
test('manifest measures every state, pages exact references, and distinguishes completion metadata from reverified originals',async t=>{
 const f=await fixture();t.after(()=>f.store.close());f.detail(3,'queued');f.detail(4,'running');f.detail(5,'waiting_sign_in');f.detail(6,'failed',{code:'DOCUMENT_PREVIEW_UNSUPPORTED'});const done=f.detail(7,'complete');
 const d=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,limit:3});assert.equal(d.total_index_rows,8);assert.equal(d.duplicate_metadata_groups,1);assert.equal(d.duplicate_metadata_rows,2);assert.equal(d.eligible_unique_preview_count,6);assert.deepEqual(d.states,{unread:1,ambiguous:2,queued:1,running:1,waiting_sign_in:1,failed:1,preview_captured:1});assert.equal(d.next_offset,3);assert.equal(d.rows.length,3);assert.equal(d.source.parent_hash_verified,true);assert.equal(d.coverage.index_capture_complete,false);assert.equal(d.coverage.longitudinal_completeness,false);assert.equal(d.coverage.subsequent_detail_hashes_rechecked,false);
 const last=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,limit:3,offset:6});assert.equal(last.next_offset,null);assert.equal(last.rows[0].failure_code,'DOCUMENT_PREVIEW_UNSUPPORTED');assert.equal(last.rows[1].latest_detail_snapshot_id,done.id);assert.equal(last.rows[1].preview_recorded_at_completion,true);assert.equal(last.rows[1].detail_hash_rechecked,false);assert.equal(last.rows[1].source_original_verified,false);assert.match(last.coverage.detail_status_basis,/not opened or rehashed/);
});
test('newest exact detail attempt controls state, preserves earlier captures, and never joins duplicate metadata',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const done=f.detail(7,'complete'),failed=f.detail(7,'failed',{code:'DOCUMENT_SOURCE_CHANGED'});f.detail(1,'complete');
 const unrelated=f.detail(0,'complete');unrelated.filters.index_snapshot_id=randomUUID();f.store.save(unrelated);const wrongAction=f.detail(0,'complete');wrongAction.filters.action='printout';f.store.save(wrongAction);
 const d=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});assert.equal(d.rows[0].state,'unread');assert.equal(d.rows[1].state,'ambiguous');assert.equal(d.rows[2].state,'ambiguous');assert.equal(d.rows[1].preview_recorded_at_completion,true);assert.equal(d.rows[2].latest_detail_snapshot_id,null);assert.notEqual(d.rows[1].document_id,d.rows[2].document_id);assert.equal(d.rows[7].state,'failed');assert.equal(d.rows[7].latest_job_id,failed.id);assert.equal(d.rows[7].latest_detail_snapshot_id,done.id);assert.equal(d.states.preview_captured,0);
 const wrong=f.detail(0,'complete');wrong.result.identity={...identity,patid:'999'};f.store.save(wrong);const checked=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});assert.equal(checked.rows[0].state,'failed');assert.equal(checked.rows[0].failure_code,'DETAIL_METADATA_UNVERIFIED');assert.equal(checked.rows[0].latest_detail_snapshot_id,null);
});
test('conflicting completion references are unverified while legacy and matching completion metadata remain usable',async t=>{
 const f=await fixture();t.after(()=>f.store.close());
 for(const [i,key,value]of [[0,'index_snapshot_id',randomUUID()],[3,'document_id',f.id+':1'],[4,'parent_sha256','b'.repeat(64)]]){const j=f.detail(i,'complete');j.result[key]=value;f.store.save(j);}
 const legacy=f.detail(7,'complete'),matching=f.detail(6,'complete');Object.assign(matching.result,{index_snapshot_id:f.id,document_id:matching.filters.document_id,parent_sha256:f.job.result.sha256});f.store.save(matching);
 const d=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});
 for(const i of [0,3,4]){assert.equal(d.rows[i].state,'failed');assert.equal(d.rows[i].failure_code,'DETAIL_METADATA_UNVERIFIED');assert.equal(d.rows[i].preview_recorded_at_completion,false);assert.equal(d.rows[i].latest_detail_snapshot_id,null);}
 assert.equal(d.rows[7].latest_detail_snapshot_id,legacy.id);assert.equal(d.rows[6].latest_detail_snapshot_id,matching.id);assert.equal(d.preview_recorded_at_completion_count,2);assert.equal(d.coverage.subsequent_detail_hashes_rechecked,false);
});

test('parent identity, scope, path, hash and metadata are required before any status is accepted',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const read=()=>documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});
 f.job.result.source_file=path.join(f.dir,'other.json');f.store.save(f.job);await assert.rejects(read(),e=>e.code==='NO_SNAPSHOT');f.job.result.source_file=f.file;await f.save();
 await writeFile(f.file,JSON.stringify(f.data)+' ');await assert.rejects(read(),e=>e.code==='SOURCE_CHANGED');await f.save();
 f.data.identity={...identity,episode_scope:'Episode 1'};await f.save();await assert.rejects(read(),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');f.data.identity=identity;await f.save();
 f.job.result.identity={...identity,patid:'999'};await f.save();await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');f.job.result.identity={...identity,name:'OTHER EXAMPLE'};await f.save();await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');f.job.result.identity={...identity,patid:'000123'};await f.save();assert.equal((await read()).identity.patid,'123');
 f.data.entries[0].metadata_fingerprint='0'.repeat(64);await f.save();await assert.rejects(read(),e=>e.code==='SOURCE_CHANGED');
 for(const v of [null,{index_snapshot_id:'../../x'},{index_snapshot_id:f.id,limit:0},{index_snapshot_id:f.id,offset:Number.MAX_SAFE_INTEGER+1},{index_snapshot_id:f.id,sql:'SELECT 1'}])await assert.rejects(documentCoverage(f.store,f.dir,v),e=>e.code==='INVALID_QUERY');
});

test('malformed parent containers and identity metadata fail with controlled source errors',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const read=()=>documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});
 for(const d of [null,[],{...f.data,entries:[null]},{...f.data,sections:[null]}]){
  const bytes=JSON.stringify(d);await writeFile(f.file,bytes);f.job.result.sha256=hash(bytes);f.store.save(f.job);
  await assert.rejects(read(),e=>['SNAPSHOT_TYPE_MISMATCH','SOURCE_CHANGED'].includes(e.code));
 }
 await f.save();f.job.result.identity={patid:'123'};f.store.save(f.job);await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');
 f.job.result.identity=identity;f.job.filters.patid=123;f.store.save(f.job);await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');
});

test('coverage requires the requested name to match the verified parent identity',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const read=()=>documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});
 for(const name of ['OTHER EXAMPLE',' ',123,null]){f.job.filters.expected_name=name;f.store.save(f.job);await assert.rejects(read(),e=>e.code==='IDENTITY_MISMATCH');}
 f.job.filters.expected_name='Example, Alpha';f.store.save(f.job);assert.equal((await read()).identity.name,identity.name);
});

test('coverage verifies category counts and reads exact parent attempts through the partial index',async t=>{
 const f=await fixture();t.after(()=>f.store.close());f.detail(7,'complete');
 const plans=[],stmt=f.store.stmt.bind(f.store);t.mock.method(f.store,'stmt',sql=>{
  if(sql.includes("json_extract(d,'$.filters.index_snapshot_id')=?"))plans.push(f.store.db.prepare('EXPLAIN QUERY PLAN '+sql).all(f.id).map(r=>r.detail).join(' '));
  return stmt(sql);
 });
 f.data.sections[0].source_total=9;await f.save();const d=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id});
 assert.equal(d.categories.find(c=>c.category==='Clinical Documentation').count_verified,false);
 assert.equal(d.rows[7].state,'preview_captured');assert.equal(plans.length,1);assert.match(plans[0],/USING INDEX jobs_document_parent/);assert.doesNotMatch(plans[0],/SCAN jobs|TEMP B-TREE/);
});

test('exact document, category and state filters retain whole-index coverage and duplicate ambiguity',async t=>{
 const f=await fixture();t.after(()=>f.store.close());f.detail(7,'complete');const q=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,categories:['Clinical Documentation'],document_types:['Duplicate','Captured'],limit:1});assert.equal(q.total_index_rows,8);assert.equal(q.records,3);assert.equal(q.states.unread,5);assert.equal(q.matched_states.ambiguous,2);assert.equal(q.matched_states.preview_captured,1);assert.equal(q.rows[0].state,'ambiguous');assert.deepEqual(q.next_query.arguments.document_types,['Duplicate','Captured']);const n=await documentCoverage(f.store,f.dir,q.next_query.arguments);assert.equal(n.rows[0].document_id,f.id+':3');
 assert.equal((await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,document_types:['duplicate']})).records,0);const ready=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,states:['preview_captured']});assert.equal(ready.records,1);assert.equal(ready.rows[0].document_type,'Captured');assert.equal(ready.preview_recorded_at_completion_count,1);
});

test('bulk coverage matches independently checked single-index results while isolating missing and mismatched sources',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const missing=randomUUID(),q=await documentCoverage(f.store,f.dir,{indexes:[{index_snapshot_id:missing,expected_patid:'1'},{index_snapshot_id:f.id,expected_patid:'000123'}],document_types:['Unread','Duplicate'],rows_per_index:2}),one=await documentCoverage(f.store,f.dir,{index_snapshot_id:f.id,expected_patid:'123',document_types:['Unread','Duplicate'],limit:2});assert.equal(q.results[0].state,'unavailable');assert.equal(q.results[0].records,null);assert.deepEqual(q.results[1].rows,one.rows);assert.equal(q.results[1].source.parent_hash_verified,true);assert.equal(q.results[1].records,3);assert.equal(q.results[1].next_offset,2);assert.deepEqual(q.review_counts,{available:1,empty:0,unavailable:1});const next=await documentCoverage(f.store,f.dir,q.results[1].next_query.arguments);assert.equal(next.rows[0].document_id,f.id+':3');
 const wrong=await documentCoverage(f.store,f.dir,{indexes:[{index_snapshot_id:f.id,expected_patid:'124'}]});assert.equal(wrong.results[0].error.code,'IDENTITY_MISMATCH');assert.equal(wrong.results[0].records,null);
});

test('summary-only coverage keeps verified counts, exposes continuation and rechecks parent bytes on every call',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const args={indexes:[{index_snapshot_id:f.id,expected_patid:'123'}],rows_per_index:0},q=await documentCoverage(f.store,f.dir,args);assert.deepEqual(q.results[0].rows,[]);assert.equal(q.results[0].records,8);assert.equal(q.results[0].next_offset,0);assert.equal((await documentCoverage(f.store,f.dir,q.results[0].next_query.arguments)).rows[0].document_id,f.id+':1');await writeFile(f.file,JSON.stringify(f.data)+' ');const bad=await documentCoverage(f.store,f.dir,args);assert.equal(bad.results[0].state,'unavailable');assert.equal(bad.results[0].error.code,'SOURCE_CHANGED');assert.equal(bad.results[0].total_index_rows,null);await f.save();assert.equal((await documentCoverage(f.store,f.dir,args)).results[0].records,8);
});

test('filtered emptiness remains separate from incomplete, failed or missing index evidence',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const q=await documentCoverage(f.store,f.dir,{indexes:[{index_snapshot_id:f.id,expected_patid:'123'}],document_types:['Not Recorded In This Index']});assert.equal(q.results[0].state,'empty');assert.equal(q.results[0].records,0);assert.equal(q.results[0].total_index_rows,8);assert.equal(q.results[0].coverage.index_capture_complete,false);assert.equal(q.results[0].next_offset,null);assert.match(q.limitations.join(' '),/not proof/);
});

test('bulk selectors and exact filters reject invalid/coerced/mixed/unbounded requests before reads',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const item={index_snapshot_id:f.id,expected_patid:'123'},m=t.mock.method(f.store,'job',()=>{throw Error('Read before validation');});
 for(const v of [{indexes:[]},{indexes:[item,item]},{indexes:[{...item,expected_patid:123}]},{indexes:[{...item,index_snapshot_id:'bad'}]},{indexes:[{...item,extra:1}]},{indexes:Array.from({length:26},()=>({...item,index_snapshot_id:randomUUID()}))},{indexes:[item],limit:1},{indexes:[item],index_snapshot_id:f.id},{indexes:[item],rows_per_index:11},{indexes:[item],rows_per_index:-1},{indexes:[item],rows_per_index:1.5},{indexes:[item],states:['unknown']},{indexes:[item],categories:['unknown']},{indexes:[item],document_types:['A','A']},{indexes:[item],document_types:[]},{indexes:[item],document_types:[1]},{index_snapshot_id:f.id,expected_patid:'not-an-id'},{index_snapshot_id:f.id,states:[]}])await assert.rejects(documentCoverage(f.store,f.dir,v),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});

test('bulk coverage preserves request order and remains read-only',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const n=f.store.db.prepare('SELECT total_changes() n').get().n,q=await documentCoverage(f.store,f.dir,{indexes:[{index_snapshot_id:f.id,expected_patid:'123'},{index_snapshot_id:randomUUID(),expected_patid:'456'}]});assert.equal(q.results[0].expected_patid,'123');assert.equal(q.results[1].expected_patid,'456');assert.equal(f.store.db.prepare('SELECT total_changes() n').get().n,n);assert.equal(q.live_refresh_performed,false);
});

test('bulk continuation carries the page size, filters and chart ID into every later page',async t=>{
 const f=await fixture();t.after(()=>f.store.close());const ref={index_snapshot_id:f.id,expected_patid:'123'},scope={categories:['Clinical Documentation']};
 const first=await documentCoverage(f.store,f.dir,{indexes:[ref],rows_per_index:3,...scope}),r=first.results[0];
 assert.equal(r.rows.length,3);assert.equal(r.next_offset,3);assert.deepEqual(r.next_query.arguments,{...ref,...scope,limit:3,offset:3});
 const second=await documentCoverage(f.store,f.dir,r.next_query.arguments);assert.equal(second.limit,3);assert.equal(second.offset,3);assert.deepEqual(second.rows.map(x=>x.document_id),[f.id+':4',f.id+':5',f.id+':6']);
 const third=await documentCoverage(f.store,f.dir,second.next_query.arguments);assert.deepEqual(third.rows.map(x=>x.document_id),[f.id+':7',f.id+':8']);assert.equal(third.next_query,undefined);
});
