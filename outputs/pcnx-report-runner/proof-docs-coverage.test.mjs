// Invariant proofs, docs area, part 3: coverage arithmetic (document-coverage) and document references (resolveDocument).
// Temporary folders only (os.tmpdir); invented identities; nothing touches a browser or the live connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile,rm,unlink,symlink,mkdtemp,copyFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fc,product,RUNS} from './prop.mjs';
import {Store} from './store.mjs';
import {canon,nameKey,validateDocuments} from './documents.mjs';
import {documentFile,readDocuments} from './document-store.mjs';
import {submitDocuments} from './document-cache.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {resolveDocument} from './document-detail.mjs';
import {verifySavedPdf} from './document-pdf.mjs';
import {verifyImages} from './document-images.mjs';
import {saveChartBundle} from './chart-bundle.mjs';
import {ALPHA,BETA,cats,hash,entry,cellsFor,seedIndex,seedSnapshot,tree,workspace,fingerprint} from './proof-docs-support.mjs';

const junction=(target,at)=>symlink(target,at,'junction');
const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};
const readers=(w,id,docId)=>({read:()=>readDocuments(w.store,w.dir,{snapshot_id:id,expected_action:'index'}),resolve:()=>resolveDocument(w.store,w.dir,id,docId),coverage:()=>documentCoverage(w.store,w.dir,{index_snapshot_id:id})});

// ---------------------------------------------------------------------------------------------------------------
// INV-DOCS-30 / 31: coverage arithmetic and state meaning.
const jobStates=['queued','running','waiting_sign_in','failed','complete_valid','complete_other_patient','complete_wrong_parent','paused'];
async function seedCoverage(w,{types,jobs,sectionsMode,flag}){
  const id=randomUUID(),entries=types.map(([c,ty],i)=>entry(id,i+1,cats[c],cellsFor('Form '+ty,ty)));
  const byCat=cats.map(c=>entries.filter(e=>e.category===c).length);
  const sections=sectionsMode==='none'?undefined:cats.map((category,i)=>({category,source_total:sectionsMode==='short'&&i===4?byCat[i]+1:byCat[i],captured_rows:byCat[i],captured_pages:1,view_exhausted:true,count_verified:true,rejected_rows:[]}));
  const x=await seedIndex(w,{id,entries,sections,coverage:{all_visible_category_pages_captured:flag,longitudinal_completeness:false}});
  for(const [i,list] of jobs.entries()){const e=entries[i%Math.max(1,entries.length)];if(!e)break;for(const s of list){
    const jid=randomUUID(),complete=s.startsWith('complete');
    w.store.save({id:jid,state:complete?'complete':s,code:s==='failed'?'DOCUMENT_PREVIEW_EMPTY':undefined,filters:{report:'patient-documents',action:'document',index_snapshot_id:id,document_id:e.document_id,programs:['ALL'],format:'json'},...(complete?{result:{action:'document',source_file:path.resolve(w.dir,jid+'.json'),sha256:'b'.repeat(64),identity_verified:true,identity:s==='complete_other_patient'?BETA:ALPHA,index_snapshot_id:id,document_id:e.document_id,parent_sha256:s==='complete_wrong_parent'?'c'.repeat(64):hash(x.bytes)}}:{})});
  }}
  return x;
}
const coverageArb=fc.record({types:fc.array(fc.tuple(fc.integer({min:0,max:7}),fc.integer({min:0,max:3})),{maxLength:12}),jobs:fc.array(fc.array(fc.constantFrom(...jobStates),{maxLength:3}),{maxLength:12}),sectionsMode:fc.constantFrom('none','exact','short'),flag:fc.boolean(),
  filter:fc.record({categories:fc.option(fc.subarray(cats,{minLength:1}),{nil:undefined}),states:fc.option(fc.subarray(['unread','ambiguous','queued','running','waiting_sign_in','failed','preview_captured'],{minLength:1}),{nil:undefined}),limit:fc.integer({min:1,max:5}),offset:fc.nat({max:14})},{requiredKeys:['limit','offset']})});
test('INV-DOCS-30 | TESTED | coverage counts add up: every index row has exactly one state, category and filter totals sum to their row counts, and duplicates are counted once each',async t=>{
  // Random testing; the arithmetic itself is argued in the report (each row increments one counter once,
  // document-coverage.mjs:64,68,72).
  const w=await workspace(t);
  await fc.assert(fc.asyncProperty(coverageArb,async s=>{
    const x=await seedCoverage(w,s),v={index_snapshot_id:x.id,...Object.fromEntries(Object.entries(s.filter).filter(([,v])=>v!==undefined))};
    const q=await documentCoverage(w.store,w.dir,v),sum=o=>Object.values(o).reduce((a,b)=>a+b,0),N=x.entries.length;
    assert.equal(q.total_index_rows,N);assert.equal(sum(q.states),N);
    assert.equal(q.categories.reduce((a,c)=>a+c.captured_index_rows,0),N);
    for(const c of q.categories)assert.equal(sum(c.states),c.captured_index_rows);
    for(const st of Object.keys(q.states))assert.equal(q.categories.reduce((a,c)=>a+c.states[st],0),q.states[st]);
    assert.equal(sum(q.matched_states),q.records);
    assert.equal(q.duplicate_metadata_rows,q.states.ambiguous);
    assert.equal(q.eligible_unique_preview_count+q.duplicate_metadata_rows,N);
    assert.equal(q.duplicate_metadata_extra_rows,q.duplicate_metadata_rows-q.duplicate_metadata_groups);
    assert.ok(q.preview_recorded_at_completion_count<=N);
    assert.equal(new Set(q.rows.map(r=>r.document_id)).size,q.rows.length);
    assert.equal(q.rows.length,Math.max(0,Math.min(v.limit,q.records-v.offset)));
    assert.equal(q.next_offset,v.offset+v.limit<q.records?v.offset+v.limit:null);
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:80});
});
test('INV-DOCS-31 | TESTED | coverage never reports a complete index, or a captured preview, that the evidence does not support',async t=>{
  const w=await workspace(t);
  await fc.assert(fc.asyncProperty(coverageArb,async s=>{
    const x=await seedCoverage(w,s),q=await documentCoverage(w.store,w.dir,{index_snapshot_id:x.id,limit:100});
    if(q.coverage.index_capture_complete){assert.equal(s.flag,true);assert.notEqual(s.sectionsMode,'none');for(const c of q.categories){assert.equal(c.count_verified,true);assert.equal(c.source_total,c.captured_index_rows);}}
    if(s.sectionsMode!=='exact'||!s.flag)assert.equal(q.coverage.index_capture_complete,false);
    const jobsFor=d=>w.store.stmt("SELECT d FROM jobs WHERE json_extract(d,'$.filters.document_id')=? ORDER BY rowid DESC").all(d).map(r=>JSON.parse(r.d));
    for(const r of q.rows){
      const js=jobsFor(r.document_id);
      if(r.state==='unread')assert.equal(js.length,0);
      if(r.state==='ambiguous')assert.ok(r.duplicate_metadata_rows>1);
      if(r.state==='preview_captured'){assert.equal(js[0].state,'complete');assert.equal(js[0].result.identity.patid,ALPHA.patid);assert.equal(js[0].result.parent_sha256,hash(x.bytes));assert.equal(r.latest_detail_snapshot_id,js[0].id);}
      if(r.latest_detail_snapshot_id){const j=js.find(j=>j.id===r.latest_detail_snapshot_id);assert.equal(j.result.identity.patid,ALPHA.patid);assert.equal(j.result.parent_sha256,hash(x.bytes));}
      assert.equal(r.detail_hash_rechecked,false);assert.equal(r.source_original_verified,false);
    }
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:80});
});

// INV-DOCS-32. Domain (complete): 4 indexes; every subset of them broken, all broken ones in the same one of 4 ways
// (bytes changed, file missing, wrong expected chart number, unknown snapshot): 1 + 15 x 4 = 61 bulk requests.
// Mixed kinds need no separate case: each index is read in its own try/catch (document-coverage.mjs:30-33) and its
// result depends only on its own file, job and expected number.
test('INV-DOCS-32 | PROVED-EXHAUSTIVE | bulk coverage gives one result per index and a broken index never changes another index result',async t=>{
  const w=await workspace(t),ok=[];
  for(let i=0;i<4;i++){const id=randomUUID();ok.push(await seedIndex(w,{id,entries:[entry(id,1,cats[i],cellsFor('Form'+i)),entry(id,2,cats[i],cellsFor('Other'+i))]}));}
  const single=[];for(const x of ok){const {observed_at,...q}=await documentCoverage(w.store,w.dir,{index_snapshot_id:x.id,expected_patid:'000999',limit:2});single.push(q);}
  let n=0;
  const vectors=[['ok','ok','ok','ok'],...[...product([1,2,3,4,5,6,7,8,9,10,11,12,13,14,15],['bytes','missing','wrong_patid','unknown'])].map(([mask,kind])=>[0,1,2,3].map(i=>mask&(1<<i)?kind:'ok'))];
  for(const kinds of vectors){
    for(const [i,k] of kinds.entries()){await rm(ok[i].file,{force:true});if(k!=='missing')await writeFile(ok[i].file,k==='bytes'?ok[i].bytes+' ':ok[i].bytes);}
    const indexes=kinds.map((k,i)=>({index_snapshot_id:k==='unknown'?randomUUID():ok[i].id,expected_patid:k==='wrong_patid'?'000555':'000999'}));
    const q=await documentCoverage(w.store,w.dir,{indexes,rows_per_index:2});n++;
    assert.equal(q.results.length,4);assert.equal(q.review_counts.available+q.review_counts.empty+q.review_counts.unavailable,4);
    for(const [i,k] of kinds.entries()){
      const r=q.results[i];assert.equal(r.index_snapshot_id,indexes[i].index_snapshot_id);
      if(k==='ok'){assert.equal(r.state,'available');assert.equal(r.records,single[i].records);assert.deepEqual(r.states,single[i].states);assert.deepEqual(r.rows,single[i].rows);assert.deepEqual(r.identity,single[i].identity);}
      else{assert.equal(r.state,'unavailable');assert.equal(r.rows,null);assert.equal(r.records,null);}
    }
  }
  assert.equal(n,61);
});

test('INV-DOCS-33 | TESTED | a document reference resolves only to the one index row with that exact id, and only when its metadata is unique',async t=>{
  const w=await workspace(t);
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.integer({min:0,max:2}),fc.integer({min:0,max:2})),{minLength:1,maxLength:8}),fc.integer({min:1,max:10}),async(spec,ask)=>{
    const id=randomUUID(),entries=spec.map(([c,ty],i)=>entry(id,i+1,cats[c],cellsFor('Form'+ty,ty))),x=await seedIndex(w,{id,entries}),docId=`${id}:${ask}`;
    let out;const r=await codeOf(resolveDocument(w.store,w.dir,id,docId).then(o=>{out=o;}));
    const e=entries.find(e=>e.document_id===docId);
    if(!e)return assert.equal(r,'DOCUMENT_NOT_FOUND');
    const dup=entries.filter(o=>o.metadata_fingerprint===e.metadata_fingerprint).length>1;
    assert.equal(r,dup?'DOCUMENT_AMBIGUOUS':'ok');
    if(out){assert.deepEqual(out.entry,e);assert.deepEqual(out.identity,ALPHA);assert.equal(out.source.sha256,hash(x.bytes));}
    assert.equal(await codeOf(resolveDocument(w.store,w.dir,id,`${id}:0${ask}`)),'DOCUMENT_NOT_FOUND');
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:50});
});

