import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from './store.mjs';
import { ReportError } from './report.mjs';
import { readDocuments, patientSnapshots } from './document-store.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const identity = {patid:'123',source_patid:'000123',name:'SYNTHETIC EXAMPLE',verified_in_chart_header:true,episode_scope:'All Episodes'};
async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-patient-integration-')),store=new Store(':memory:');
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const seed=async(action,data={},result={},state='complete')=>{
    const id=randomUUID(),file=path.join(dir,id+'.json'),d={action,identity,identity_verified:true,generated_at:'2026-10-10T12:00:00.000Z',coverage:{longitudinal_completeness:false},...data},bytes=JSON.stringify(d);
    await writeFile(file,bytes);
    const j=store.save({id,filters:{report:'patient-documents',action,programs:['ALL'],format:'json'},state,result:{identity,generated_at:d.generated_at,source_file:file,sha256:sha(bytes),records:d.entries?.length??d.profile?.episodes?.length??d.document?.lines?.length??null,coverage:d.coverage,...result}});
    return {id,file,d,j};
  };
  return {store,dir,seed,read:v=>readDocuments(store,dir,v)};
}
const controlled = e => e instanceof ReportError;

test('saved LOC paging keeps unavailable different from explicit empty and excludes the unpaged source table',async t=>{
 const f=await fixture(t),assessments=[{'Actual Level of Care':'Synthetic A'},{'Actual Level of Care':'Synthetic B'}];
 const x=await f.seed('loc',{chart_summary:{assessments,source_table:[['unpaged evidence']],records:2,assessment_state:'available',coverage:{placement_level_of_care:null}}});
 const q=await f.read({snapshot_id:x.id,expected_action:'loc',limit:1});assert.equal(q.records,2);assert.equal(q.next_offset,1);assert.deepEqual(q.rows,[assessments[0]]);assert.equal('source_table' in q.source.chart_summary,false);assert.equal('assessments' in q.source.chart_summary,false);
 for(const state of ['unavailable','visible_empty']){const y=await f.seed('loc',{chart_summary:{assessments:[],assessment_state:state,records:state==='unavailable'?null:0}});const r=await f.read({snapshot_id:y.id,expected_action:'loc'});assert.equal(r.records,state==='unavailable'?null:0);assert.equal(r.next_offset,null);}
});

test('saved profile paging retains provenance while excluding unrequested episode rows',async t=>{
  const f=await fixture(t),episodes=Array.from({length:4},(_,i)=>({episode_id:String(i+1),source:{label:`Synthetic episode ${i+1}`}}));
  const x=await f.seed('profile',{profile:{state:'verified_visible_profile',episodes,demographics:{gender:{value:null,state:'unknown'}},coverage:{longitudinal_completeness:false}}});
  const q=await f.read({snapshot_id:x.id,expected_action:'profile',limit:2,offset:1});
  assert.equal(q.records,4);assert.equal(q.next_offset,3);assert.deepEqual(q.rows,episodes.slice(1,3));assert.equal(q.source.sha256,x.j.result.sha256);assert.deepEqual(q.source.identity,identity);
  assert.equal('episodes' in q.source.profile,false);assert.equal(q.source.profile.demographics.gender.value,null);
  assert.deepEqual((await f.read({snapshot_id:x.id,expected_action:'profile',limit:2,offset:3})).rows,episodes.slice(3));
  await assert.rejects(f.read({snapshot_id:x.id,expected_action:'document'}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
  await assert.rejects(f.read({snapshot_id:x.id,category:'Clinical Documentation'}),e=>e.code==='INVALID_QUERY');
});

test('document detail pages lines without returning full field values outside the requested page',async t=>{
  const f=await fixture(t),index_snapshot_id=randomUUID(),document_id=index_snapshot_id+':1',secret='SYNTHETIC NARRATIVE ONLY ON THE LAST LINE',lines=[{line:1,text:'Synthetic first line'},{line:2,text:'Synthetic second line'},{line:3,text:secret}];
  const x=await f.seed('document',{index_snapshot_id,document_id,parent_sha256:'a'.repeat(64),document:{document:{document_id,document_type:'Synthetic form'},identity,lines,fields:[{label:'Narrative',value:secret}],text:lines.map(r=>r.text).join('\n'),text_sha256:sha(JSON.stringify(lines)),coverage:{preview_only:true,full_document_completeness:false}}});
  Object.assign(x.j.filters,{index_snapshot_id,document_id});f.store.save(x.j);
  const q=await f.read({snapshot_id:x.id,expected_action:'document',limit:1});
  assert.equal(q.records,3);assert.equal(q.next_offset,1);assert.deepEqual(q.rows,[lines[0]]);assert.equal(q.source.document.coverage.full_document_completeness,false);
  assert.equal('lines' in q.source.document,false);assert.equal('text' in q.source.document,false);assert.equal(JSON.stringify(q).includes(secret),false);
  assert.deepEqual((await f.read({snapshot_id:x.id,expected_action:'document',offset:2,limit:1})).rows,[lines[2]]);
});

test('native PDF detail metadata follows returned line pages and retains complete source provenance',async t=>{
 const f=await fixture(t),parent=randomUUID(),document_id=parent+':1',lines=Array.from({length:6},(_,i)=>({line:i+1,page:Math.floor(i/2)+1,text:'Synthetic line '+(i+1)})),page_metadata=[1,2,3].map(page=>({page,sha256:sha('Synthetic page '+page),line_count:2,bytes:40}));
 const source_extraction={method:'verified_paginated_pdf_preview',reported_page_count:3,captured_page_count:3,all_reported_pages_captured:true,rendered_text_bytes:120,text_hash_basis:'Synthetic page text hash basis',original_document_verified:false,page_metadata};
 const x=await f.seed('document',{index_snapshot_id:parent,document_id,parent_sha256:'a'.repeat(64),document:{document:{document_id},identity,lines,source_extraction,coverage:{paginated_preview:true,reported_page_count:3,captured_page_count:3,all_reported_preview_pages_captured:true,full_document_completeness:false}}});Object.assign(x.j.filters,{index_snapshot_id:parent,document_id});f.store.save(x.j);
 const before=sha(await readFile(x.file)),q=await f.read({snapshot_id:x.id,expected_action:'document',offset:1,limit:3}),meta=q.source.document.source_extraction;
 assert.deepEqual(q.rows,lines.slice(1,4));assert.deepEqual(meta.page_metadata,page_metadata.slice(0,2));assert.equal(meta.page_metadata_scope,'pages_present_in_returned_lines');assert.equal(meta.page_metadata_total,3);assert.equal(meta.reported_page_count,3);assert.equal(meta.captured_page_count,3);assert.equal(meta.all_reported_pages_captured,true);assert.equal(meta.text_hash_basis,source_extraction.text_hash_basis);assert.equal(meta.rendered_text_bytes,120);assert.equal(q.source.sha256,x.j.result.sha256);assert.equal(q.next_offset,4);
 const end=await f.read({snapshot_id:x.id,offset:6,limit:3});assert.deepEqual(end.rows,[]);assert.deepEqual(end.source.document.source_extraction.page_metadata,[]);assert.equal(end.source.document.source_extraction.reported_page_count,3);assert.equal(end.next_offset,null);assert.equal(sha(await readFile(x.file)),before);
 for(const change of [d=>{delete d.document.source_extraction;},d=>{d.document.source_extraction.page_metadata={};},d=>{d.document.source_extraction.page_metadata[0]=null;},d=>{d.document.source_extraction.page_metadata[1].page=1;},d=>{d.document.source_extraction.page_metadata[0].line_count=1;},d=>{d.document.source_extraction.captured_page_count=2;},d=>{d.document.lines[0].page=4;}]){
  const d=structuredClone(x.d);change(d);const bytes=JSON.stringify(d);await writeFile(x.file,bytes);x.j.result.sha256=sha(bytes);f.store.save(x.j);await assert.rejects(f.read({snapshot_id:x.id}),e=>e.code==='SOURCE_CHANGED');
 }
});

test('detail source references must match the requested parent and optional completion metadata',async t=>{
 const f=await fixture(t),parent=randomUUID(),refs={index_snapshot_id:parent,document_id:parent+':1',parent_sha256:'a'.repeat(64)};
 const seed=async()=>{const x=await f.seed('document',{...refs,document:{document:{document_id:refs.document_id},identity,lines:[{line:1,text:'Synthetic detail'}]}});Object.assign(x.j.filters,{index_snapshot_id:parent,document_id:refs.document_id});f.store.save(x.j);return x;};
 const valid=await seed();assert.equal((await f.read({snapshot_id:valid.id})).records,1);
 Object.assign(valid.j.result,refs);f.store.save(valid.j);assert.equal((await f.read({snapshot_id:valid.id})).records,1);
 for(const change of [
  x=>{x.d.index_snapshot_id=randomUUID();},x=>{x.d.document_id=parent+':2';},x=>{x.d.parent_sha256='invalid';},
  x=>{x.d.document.document.document_id=parent+':2';},x=>{x.d.document.document=null;},
  x=>{x.j.filters.document_id=randomUUID()+':1';},x=>{delete x.j.filters.index_snapshot_id;},
  x=>{x.j.result.index_snapshot_id=randomUUID();},x=>{x.j.result.document_id=parent+':2';},x=>{x.j.result.parent_sha256='b'.repeat(64);}
 ]){const x=await seed();change(x);const b=JSON.stringify(x.d);await writeFile(x.file,b);x.j.result.sha256=sha(b);f.store.save(x.j);await assert.rejects(f.read({snapshot_id:x.id,expected_action:'document'}),e=>e.code==='SOURCE_CHANGED');}
});

test('batch manifests bind ordered references and validate counts, states and child identifiers without opening child files',async t=>{
 const f=await fixture(t),parent=randomUUID(),ids=[1,2,3].map(n=>parent+':'+n);
 const seed=async()=>{const x=await f.seed('documents',{index_snapshot_id:parent,parent_sha256:'a'.repeat(64),batch_status:'partial',records:3,counts:{requested:3,captured:1,failed:1,not_attempted:1},stop_error:{code:'DOCUMENT_PREVIEW_EMPTY'},items:[{document_id:ids[0],state:'preview_captured',snapshot_id:randomUUID(),sha256:'b'.repeat(64)},{document_id:ids[1],state:'failed',snapshot_id:randomUUID(),failure_code:'DOCUMENT_PREVIEW_EMPTY'},{document_id:ids[2],state:'not_attempted',snapshot_id:null}]});Object.assign(x.j.filters,{index_snapshot_id:parent,document_ids:ids});f.store.save(x.j);return x;};
 const x=await seed(),q=await f.read({snapshot_id:x.id,expected_action:'documents',limit:1});assert.equal(q.records,3);assert.equal(q.next_offset,1);assert.equal(q.source.items,undefined);assert.equal(q.source.coverage.child_source_hashes_rechecked,false);assert.equal(q.rows[0].state,'preview_captured');
 assert.equal((await f.read({snapshot_id:x.id,offset:2})).rows[0].state,'not_attempted');
 for(const change of [
  x=>{x.d.index_snapshot_id=randomUUID();},x=>{x.d.items.reverse();},x=>{x.j.filters.document_ids=[ids[0],ids[0],ids[2]];},
  x=>{x.d.parent_sha256='bad';},x=>{x.d.counts.captured=3;},x=>{x.d.counts.requested='3';},x=>{x.d.batch_status='complete';},
  x=>{x.d.items[0].snapshot_id=null;},x=>{x.d.items[0].sha256='bad';},x=>{x.d.items[1].snapshot_id=null;},
  x=>{x.d.items[2].snapshot_id=randomUUID();},x=>{x.d.items[2].state='unknown';},x=>{x.d.records=2;},x=>{x.d.stop_error='error';}
 ]){const x=await seed();change(x);const b=JSON.stringify(x.d);await writeFile(x.file,b);x.j.result.sha256=sha(b);f.store.save(x.j);await assert.rejects(f.read({snapshot_id:x.id}),e=>e.code==='SOURCE_CHANGED');}
 for(const stop_error of [null,{code:'DOCUMENT_CLEANUP_UNVERIFIED'}]){
  const x=await seed();x.d.items=x.d.items.map(i=>({...i,state:'preview_captured',snapshot_id:randomUUID(),sha256:'b'.repeat(64)}));x.d.counts={requested:3,captured:3,failed:0,not_attempted:0};x.d.stop_error=stop_error;x.d.batch_status=stop_error?'partial':'complete';const b=JSON.stringify(x.d);await writeFile(x.file,b);x.j.result.sha256=sha(b);f.store.save(x.j);assert.equal((await f.read({snapshot_id:x.id})).source.batch_status,x.d.batch_status);
 }
});

test('saved index filters match exact metadata case-insensitively and page only matching rows',async t=>{
  const f=await fixture(t),entries=[
    {document_id:'a',category:'Clinical Documentation',document_type:'Synthetic note',status:'Final'},
    {document_id:'b',category:'Clinical Documentation',document_type:'Synthetic note',status:'Draft'},
    {document_id:'c',category:'Historical Forms',document_type:'Synthetic note',status:'Final'},
    {document_id:'d',category:'Clinical Documentation',document_type:'Synthetic note',status:'Final'}
  ],x=await f.seed('index',{entries,sections:[{category:'Clinical Documentation',count_verified:true}]});
  const v={snapshot_id:x.id,expected_action:'index',category:'clinical documentation',document_type:'Synthetic NOTE',status:' final ',limit:1};
  const q=await f.read(v);assert.equal(q.records,2);assert.equal(q.next_offset,1);assert.deepEqual(q.rows,[entries[0]]);assert.equal('entries' in q.source,false);assert.equal(q.source.sections[0].count_verified,true);
  assert.deepEqual((await f.read({...v,offset:1})).rows,[entries[3]]);
  const z=await f.read({...v,status:'Finalized'});assert.equal(z.records,0);assert.deepEqual(z.rows,[]);assert.equal(z.next_offset,null);
  for(const k of ['category','document_type','status'])await assert.rejects(f.read({snapshot_id:x.id,[k]:{bad:'type'}}),e=>e.code==='INVALID_QUERY');
});

test('patient snapshot discovery preserves canonical/source identity, action filters, and insertion-order paging',async t=>{
  const f=await fixture(t),a=await f.seed('index',{entries:[]}),b=await f.seed('profile',{profile:{episodes:[{episode_id:'1'}]}}),c=await f.seed('discover',{});
  await f.seed('document',{identity:{...identity,patid:'999',source_patid:'000999'},document:{lines:[]}},{identity:{...identity,patid:'999',source_patid:'000999'}});
  await f.seed('profile',{profile:{episodes:[]}}, {},'failed');
  const q=patientSnapshots(f.store,{patid:'000123',limit:2});
  assert.equal(q.patid,'123');assert.equal(q.records,3);assert.deepEqual(q.snapshots.map(x=>x.snapshot_id),[c.id,b.id]);assert.equal(q.next_offset,2);assert.equal(q.snapshots[0].identity.source_patid,'000123');assert.equal(q.snapshots[0].saved_not_live,true);
  assert.deepEqual(patientSnapshots(f.store,{patid:'123',limit:2,offset:2}).snapshots.map(x=>x.snapshot_id),[a.id]);
  const profile=patientSnapshots(f.store,{patid:'123',action:'profile'});assert.equal(profile.records,1);assert.equal(profile.snapshots[0].records,1);
  assert.equal(patientSnapshots(f.store,{patid:'123',action:'discover'}).snapshots[0].snapshot_id,c.id);
  assert.equal(patientSnapshots(f.store,{patid:'124'}).records,0);
});

test('ambiguous patient selection remains candidates for its original tool and cannot masquerade as another snapshot type',async t=>{
  const f=await fixture(t),candidates=[{patid:'123',name:'SYNTHETIC EXAMPLE'},{patid:'124',name:'SYNTHETIC EXAMPLE'}];
  const x=await f.seed('profile',{action:'lookup',state:'needs_selection',identity:null,identity_verified:false,candidates},{identity:null});
  const q=await f.read({snapshot_id:x.id,expected_action:'profile',limit:1});assert.equal(q.source.state,'needs_selection');assert.equal(q.source.identity_verified,false);assert.equal(q.records,2);assert.deepEqual(q.rows,[candidates[0]]);
  await assert.rejects(f.read({snapshot_id:x.id,expected_action:'document'}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
  assert.equal(patientSnapshots(f.store,{patid:'123'}).records,0);
});

test('missing, unfinished, malformed and off-directory result paths fail with controlled source errors',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.read({snapshot_id:randomUUID()}),e=>e.code==='NO_SNAPSHOT');
  const queued=await f.seed('profile',{profile:{episodes:[]}}, {},'queued');await assert.rejects(f.read({snapshot_id:queued.id}),e=>e.code==='NO_SNAPSHOT');
  for(const result of [undefined,null,{}, {source_file:null},{source_file:123},{source_file:path.join(f.dir,'..','outside.json')}]){
    const x=await f.seed('profile',{profile:{episodes:[]}});f.store.save({...x.j,result});
    await assert.rejects(f.read({snapshot_id:x.id}),controlled);
  }
  const absent=await f.seed('profile',{profile:{episodes:[]}});await rm(absent.file);await assert.rejects(f.read({snapshot_id:absent.id}),controlled);
  const wrongReport=await f.seed('profile',{profile:{episodes:[]}});f.store.save({...wrongReport.j,filters:{...wrongReport.j.filters,report:'census'}});await assert.rejects(f.read({snapshot_id:wrongReport.id}),e=>e.code==='NO_SNAPSHOT');
});

test('hash tampering, invalid evidence shapes and divergent identity metadata never return accepted patient rows',async t=>{
  const f=await fixture(t),tampered=await f.seed('profile',{profile:{episodes:[]}});await writeFile(tampered.file,JSON.stringify({...tampered.d,identity:{patid:'999'}}));
  await assert.rejects(f.read({snapshot_id:tampered.id}),e=>e.code==='SOURCE_CHANGED');
  for(const data of [{entries:{}},{profile:{episodes:{}}},{document:{lines:{}}},{pages:[{page:1,text:'Synthetic'}],pdf:{source_file:null,sha256:'x'}},{action:'profile',identity:{...identity,patid:'999'},profile:{episodes:[]}}]){
    const x=await f.seed('profile',data);await assert.rejects(f.read({snapshot_id:x.id}),controlled);
  }
  const badJson=await f.seed('profile',{profile:{episodes:[]}});await writeFile(badJson.file,'{');f.store.save({...badJson.j,result:{...badJson.j.result,sha256:sha('{')}});await assert.rejects(f.read({snapshot_id:badJson.id}),controlled);
});

test('document and snapshot paging reject unsafe offsets and wrong field types before SQL or file reads',async t=>{
  const f=await fixture(t),x=await f.seed('profile',{profile:{episodes:[]}});
  for(const v of [{limit:0},{limit:101},{offset:-1},{offset:Number.MAX_SAFE_INTEGER+1},{offset:1e100},{offset:'1'}]){
    await assert.rejects(f.read({snapshot_id:x.id,...v}),e=>e.code==='INVALID_QUERY');
    assert.throws(()=>patientSnapshots(f.store,{patid:'123',...v}),e=>e.code==='INVALID_QUERY');
  }
  for(const v of [{patid:123},{patid:' 123'},{patid:'1 OR 1=1'},{patid:'123',action:'lookup'},{patid:'123',sql:'select 1'}])assert.throws(()=>patientSnapshots(f.store,v),e=>e.code==='INVALID_QUERY');
});

test('saved source action and patient names must agree with job, request and nested capture identities',async t=>{
 const f=await fixture(t);
 const wrongName=await f.seed('profile',{profile:{episodes:[]}},{identity:{...identity,name:'OTHER SYNTHETIC'}});
 await assert.rejects(f.read({snapshot_id:wrongName.id}),e=>e.code==='IDENTITY_MISMATCH');
 const wrongType=await f.seed('profile',{action:'document',document:{lines:[]}});
 await assert.rejects(f.read({snapshot_id:wrongType.id,expected_action:'document'}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
 const wrongSummary=await f.seed('profile',{profile:{episodes:[]}},{action:'document'});
 await assert.rejects(f.read({snapshot_id:wrongSummary.id}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
 const wrongNested=await f.seed('document',{document:{identity:{...identity,name:'OTHER SYNTHETIC'},lines:[]}});
 await assert.rejects(f.read({snapshot_id:wrongNested.id}),e=>e.code==='IDENTITY_MISMATCH');
 const wrongRequest=await f.seed('profile',{profile:{episodes:[]}});f.store.save({...wrongRequest.j,filters:{...wrongRequest.j.filters,patid:'999'}});
 await assert.rejects(f.read({snapshot_id:wrongRequest.id}),e=>e.code==='IDENTITY_MISMATCH');
 const legacy=await f.seed('profile',{identity:{patid:'000123'},identity_verified:undefined,profile:{episodes:[]}},{identity:undefined});
 assert.equal((await f.read({snapshot_id:legacy.id})).records,0);
 const discover=await f.seed('discover',{action:undefined,chart_summary:{assessments:[],assessment_state:'visible_empty',records:0}});
 assert.equal((await f.read({snapshot_id:discover.id})).records,0);
});

test('malformed nested source containers and contradictory LOC states return controlled source errors',async t=>{
 const f=await fixture(t),cases=[
  ['index',{entries:[null]}],['index',{entries:[],sections:[null]}],
  ['document',{document:{lines:[],fields:{bad:true}}}],['document',{document:{lines:[null]}}],
  ['document',{document:{lines:[],fields:[null]}}],['document',{document:{lines:[],fields:[{label:42}]}}],['document',{document:{lines:[{text:42}]}}],
  ['printout',{pages:[{page:1,text:42}]}],['printout',{pages:[{page:1,text:'Synthetic page'}],documents:[]}],
  ['profile',{profile:{episodes:[],source:'invalid'}}],['profile',{entries:[],profile:{episodes:[]}}],
  ['loc',{chart_summary:{assessments:[{}],assessment_state:'unavailable',records:null}}],
  ['loc',{chart_summary:{assessments:[],assessment_state:'available',records:0}}],
  ['loc',{chart_summary:{assessments:[],assessment_state:'visible_empty',records:1}}]
 ];
 for(const [action,data] of cases){const x=await f.seed(action,data);await assert.rejects(f.read({snapshot_id:x.id}),e=>e.code==='SOURCE_CHANGED');}
 const unverified=await f.seed('profile',{identity_verified:false,profile:{episodes:[]}});
 await assert.rejects(f.read({snapshot_id:unverified.id}),e=>e.code==='IDENTITY_MISMATCH');
});

test('chart manifests page component references independently and remain discoverable without duplicated arrays',async t=>{
 const f=await fixture(t),components=['profile','index','loc'].map(action=>({action,snapshot_id:randomUUID(),sha256:'a'.repeat(64),records:action==='index'?40:action==='profile'?2:null}));
 const x=await f.seed('chart',{components}),q=await f.read({snapshot_id:x.id,expected_action:'chart',limit:1});
 assert.equal(q.record_unit,'captured chart components');assert.equal(q.records,3);assert.equal(q.next_offset,1);assert.deepEqual(q.rows,[components[0]]);assert.equal('components' in q.source,false);
 assert.deepEqual((await f.read({snapshot_id:x.id,expected_action:'chart',limit:2,offset:1})).rows,components.slice(1));
 assert.equal(patientSnapshots(f.store,{patid:'123',action:'chart'}).snapshots[0].snapshot_id,x.id);
 await assert.rejects(f.read({snapshot_id:x.id,expected_action:'index'}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
 for(const components of [{},[null]]){const bad=await f.seed('chart',{components});await assert.rejects(f.read({snapshot_id:bad.id}),e=>e.code==='SOURCE_CHANGED');}
 const ambiguous=await f.seed('chart',{action:'lookup',state:'needs_selection',identity:null,identity_verified:false,candidates:[{patid:'123',name:'SYNTHETIC EXAMPLE'}]},{identity:null});
 assert.equal((await f.read({snapshot_id:ambiguous.id,expected_action:'chart'})).record_unit,'patient candidates');
});

test('actionless legacy evidence permits only unverified lookup candidates and never promotes controls into an index',async t=>{
 const f=await fixture(t),candidates=[{patid:'123',source_text:'SYNTHETIC SEARCH RESULT'}],legacy={action:undefined,identity:undefined,coverage:undefined,controls:'Synthetic controls',candidates,identity_verified:false};
 const lookup=await f.seed('lookup',legacy,{identity:undefined}),q=await f.read({snapshot_id:lookup.id,expected_action:'lookup'});
 assert.equal(q.record_unit,'patient candidates');assert.equal(q.source.identity_verified,false);assert.deepEqual(q.rows,candidates);
 const index=await f.seed('index',{...legacy,identity_verified:true},{identity:undefined});f.store.save({...index.j,filters:{...index.j.filters,patid:'123'}});
 await assert.rejects(f.read({snapshot_id:index.id,expected_action:'index'}),e=>e.code==='NO_SNAPSHOT');
 const discover=await f.seed('discover',{...legacy,candidates:undefined,identity_verified:undefined,form:'Synthetic form'},{identity:undefined});f.store.save({...discover.j,filters:{...discover.j.filters,patid:'123'}});
 await assert.rejects(f.read({snapshot_id:discover.id}),e=>e.code==='NO_SNAPSHOT');
 for(const [action,extra] of [['lookup',{identity_verified:true}],['profile',{}],['index',{entries:[]}],['lookup',{candidates:[{source_text:'Missing ID'}]}]]){
  const x=await f.seed(action,{...legacy,...extra},{identity:undefined});await assert.rejects(f.read({snapshot_id:x.id}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
 }
 await writeFile(lookup.file,JSON.stringify(lookup.d)+' ');await assert.rejects(f.read({snapshot_id:lookup.id}),e=>e.code==='SOURCE_CHANGED');
 await writeFile(discover.file,JSON.stringify(discover.d)+' ');await assert.rejects(f.read({snapshot_id:discover.id}),e=>e.code==='SOURCE_CHANGED');
});
