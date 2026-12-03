// Invariant proofs, docs area, part 5: document batches (document-batch.mjs), cross-checked with the saved-batch
// reader (document-store.readDocuments) and coverage (document-coverage.documentCoverage).
// The browser is a scripted fake (proof-docs-support.fakePage); capture is the injected `capture` parameter.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {product} from './prop.mjs';
import {ReportError} from './report.mjs';
import {validateDocuments} from './documents.mjs';
import {resolveBatch,captureDocumentBatch} from './document-batch.mjs';
import {readDocuments} from './document-store.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {ALPHA,BETA,ORIGIN,cats,hash,entry,cellsFor,seedIndex,workspace,fakePage,roles} from './proof-docs-support.mjs';

const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};
const exists=async f=>{try{await stat(f);return true;}catch{return false;}};

// The fake answers exactly the calls closeVerifiedPreview makes for a plain text preview (document-batch.mjs:37-76);
// any other call is recorded as unexpected and fails the test.
function batchPage(S){
  return fakePage((chain,method,args)=>{
    const rs=roles(chain),first=rs[0],last=rs.at(-1),n=chain.length;
    if(n===0&&method==='url')return ORIGIN+'/#/home';
    if(first==='link:Client Name'&&n===1){if(method==='count')return 1;if(method==='innerText')return S.header;}
    if(first==='combobox:Header Episode'){if(n===1&&method==='count')return 1;if(n===2&&method==='allTextContents')return ['All Episodes'];}
    if(first==='button:Discard'&&method==='isVisible')return false;
    if(first==='button:Console Widget Viewer Undock Widget'){
      if(n===1&&method==='count')return 1;
      if(n===2&&method==='count')return 1;
      if(n===3&&last==='tabpanel::hidden'&&method==='count')return S.open?1:0;
      if(n>=3&&last==='tabpanel:/re/'){
        const re=chain[2].args[1].name,mine=!!S.open&&re.test(S.open.document_type);
        if(n===3&&method==='count')return mine?1:0;
        if(n===3&&method==='isVisible')return mine;
        if(n===3&&method==='evaluate')return false;
        if(n===3&&method==='waitFor'){if(S.open)throw new Error('still open');return;}
        if(n===4&&method==='evaluateAll')return {unsafe:false};
      }
      if(n===3&&last==='button:Close All'){
        if(method==='count')return S.closeOk?1:0;if(method==='isEnabled')return true;
        if(method==='click'){S.clicks.push(['Close All',S.open?.document_id]);S.open=null;return;}
      }
    }
    if(first?.startsWith('tabpanel:')&&cats.includes(first.slice(9))){
      if(n===1&&method==='count')return 1;
      if(n===2&&method==='evaluateAll')return S.open&&S.open.category===first.slice(9)?[{aria:'true',highlight:false,cells:S.open.source.cells}]:[];
    }
    S.unexpected.push(`${rs.join('>')}|${chain.map(s=>s.kind).join('>')}.${method}`);
    throw new Error('unexpected fake call');
  });
}
const captured=(identity,e)=>({identity,document:{document_id:e.document_id,document_type:e.document_type,category:e.category,metadata_fingerprint:e.metadata_fingerprint,source_record_id:null,source_metadata:e.source.cells},source_selection_verified:true,selection_evidence:{mode:'aria-selected',transition_verified:true,matching_visible_rows:1,preclick_source_verified:true},preview_identity_context_verified:true,source_extraction:{method:'native_inner_text'},lines:[{line:1,text:'Synthetic line'}],fields:[],text_sha256:hash('Synthetic line'),generated_at:new Date().toISOString(),changed_clinical_records:false,coverage:{preview_only:true}});
const PHI_MESSAGE='DOE, JOHN (000999) preview text';

async function runBatch(w,x,outcomes){
  const ids=outcomes.map((_,i)=>`${x.id}:${i+1}`),resolved=await resolveBatch(w.store,w.dir,{index_snapshot_id:x.id,document_ids:ids});
  const S={header:'DOE, JOHN (000999)',open:null,closeOk:true,clicks:[],unexpected:[],captureCalls:[]},p=batchPage(S),parentId=randomUUID();
  const capture=async(page,identity,e)=>{
    const i=ids.indexOf(e.document_id),o=outcomes[i];S.captureCalls.push(e.document_id);S.closeOk=o!=='cleanup_fail';
    if(o==='throw')throw new ReportError('DOCUMENT_PREVIEW_EMPTY',PHI_MESSAGE,422);
    if(o==='throw_plain')throw new Error(PHI_MESSAGE);
    S.open=e;return captured(o==='unverified'?BETA:identity,e);
  };
  const data=await captureDocumentBatch(w.store,w.dir,parentId,p,{...ALPHA},resolved,()=>{},capture);
  return {data,S,ids,parentId};
}

// INV-DOCS-40. Bound: every vector of per-item outcomes over {captured, capture throws, capture returns another
// patient, cleanup control missing} for batches of 1..3 items (4 + 16 + 64 = 84 batches), with every other part of the
// pipeline real. Batches of 4 or 5 items add no new transition: the loop body (document-batch.mjs:83-96) is the same
// for every index except the last, which skips cleanup, and both are covered.
const OUTCOMES=['ok','throw','unverified','cleanup_fail'];
test('INV-DOCS-40 | PROVED-BOUNDED | in a document batch each item gets its own outcome, a failure stops the batch without marking any other item captured, counts add up, and complete means every item was captured',async t=>{
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:[0,1,2].map(i=>entry(idx,i+1,cats[i+3],cellsFor('Form '+i,i)))});let n=0;
  for(let size=1;size<=3;size++)for(const outcomes of product(...Array(size).fill(OUTCOMES))){
    n++;const {data,S,ids,parentId}=await runBatch(w,x,outcomes),label=outcomes.join(',');
    assert.deepEqual(S.unexpected,[],label);
    const stopAt=outcomes.findIndex((o,i)=>o==='throw'||o==='unverified'||o==='cleanup_fail'&&i<size-1);
    assert.equal(data.items.length,size);
    for(const [i,item] of data.items.entries()){
      assert.equal(item.document_id,ids[i]);
      const jobs=w.store.stmt("SELECT d FROM jobs WHERE json_extract(d,'$.parent_snapshot_id')=? AND json_extract(d,'$.filters.document_id')=?").all(parentId,ids[i]).map(r=>JSON.parse(r.d));
      if(stopAt>=0&&i>stopAt){assert.equal(item.state,'not_attempted',label);assert.equal(item.snapshot_id,null);assert.equal(jobs.length,0);continue;}
      assert.equal(jobs.length,1,label);assert.equal(jobs[0].id,item.snapshot_id);
      const file=path.join(w.dir,item.snapshot_id+'.json');
      if(i===stopAt&&outcomes[i]!=='cleanup_fail'){assert.equal(item.state,'failed',label);assert.equal(jobs[0].state,'failed');assert.equal(await exists(file),false);continue;}
      assert.equal(item.state,'preview_captured',label);assert.equal(jobs[0].state,'complete');
      const b=await readFile(file),d=JSON.parse(b);assert.equal(hash(b),item.sha256);assert.equal(jobs[0].result.sha256,item.sha256);
      assert.equal(d.document.document.document_id,ids[i]);assert.equal(d.identity.patid,ALPHA.patid);assert.equal(jobs[0].result.identity.patid,ALPHA.patid);
      assert.equal(item.cleanup_state,i===size-1?'not_needed_final_item':i===stopAt?'failed':'closed',label);
      const child=await readDocuments(w.store,w.dir,{snapshot_id:item.snapshot_id,expected_action:'document'});assert.equal(child.rows.length,1);
    }
    const c=data.counts;assert.equal(c.requested,size);assert.equal(c.captured+c.failed+c.not_attempted,size);
    assert.equal(data.batch_status,c.captured===size&&!data.stop_error?'complete':'partial');
    assert.equal(data.batch_status==='complete',stopAt<0,label);
    if(data.stop_error){assert.ok(!JSON.stringify(data).includes(PHI_MESSAGE));assert.equal(data.stop_error.document_id,ids[stopAt]);}
    assert.deepEqual(S.clicks.map(([,d])=>d),data.items.filter(i=>i.cleanup_state==='closed').map(i=>i.document_id),label);
    assert.deepEqual(S.captureCalls,ids.slice(0,stopAt<0?size:stopAt+1));
    // The manifest this batch produces is accepted by the saved-batch reader as the documents.mjs caller saves it.
    const file=path.join(w.dir,parentId+'.json'),b=JSON.stringify(data,null,2);await writeFile(file,b,{flag:'wx'});
    w.store.save({id:parentId,filters:validateDocuments({action:'documents',index_snapshot_id:x.id,document_ids:ids}),state:'complete',created_at:data.generated_at,finished_at:data.generated_at,result:{snapshot_id:parentId,action:'documents',identity:ALPHA,identity_verified:true,batch_status:data.batch_status,records:size,source_file:file,sha256:hash(b),generated_at:data.generated_at}});
    const saved=await readDocuments(w.store,w.dir,{snapshot_id:parentId,expected_action:'documents'});assert.equal(saved.rows.length,size);assert.equal(saved.source.batch_status,data.batch_status);
  }
  assert.equal(n,84);
  // Coverage of the shared index reflects the newest attempt per row: never preview_captured for a failed attempt.
  const q=await documentCoverage(w.store,w.dir,{index_snapshot_id:x.id});
  for(const r of q.rows)if(r.state==='preview_captured'){const j=w.store.job(r.latest_job_id);assert.equal(j.state,'complete');assert.equal(j.result.identity.patid,ALPHA.patid);}
});

test('INV-DOCS-41 | PROVED-EXHAUSTIVE | a failing item never leaks its error text into the batch, its job or the saved manifest',async t=>{
  // Domain: the two failure kinds (ReportError with a code, plain Error) x position 1..3 in a 3-item batch = 6 batches.
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:[0,1,2].map(i=>entry(idx,i+1,cats[i],cellsFor('Form '+i,i)))});
  for(const [kind,at] of product(['throw','throw_plain'],[0,1,2])){
    const outcomes=['ok','ok','ok'];outcomes[at]=kind;const {data,parentId}=await runBatch(w,x,outcomes);
    const jobs=w.store.stmt("SELECT d FROM jobs WHERE json_extract(d,'$.parent_snapshot_id')=?").all(parentId).map(r=>r.d).join('\n');
    assert.ok(!JSON.stringify(data).includes(PHI_MESSAGE));assert.ok(!jobs.includes(PHI_MESSAGE));
    assert.equal(data.stop_error.code,kind==='throw'?'DOCUMENT_PREVIEW_EMPTY':'DOCUMENT_BATCH_FAILED');
  }
});

// INV-DOCS-42. Domain (complete): request lists of length 0..7 that are distinct, contain one duplicate, or contain
// one reference to another snapshot (8 + 6 + 7 = 21 requests), against an index with 7 rows.
test('INV-DOCS-42 | PROVED-EXHAUSTIVE | a batch is resolved only for 1 to 5 distinct references into one index, all for one verified patient',async t=>{
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:Array.from({length:7},(_,i)=>entry(idx,i+1,cats[i],cellsFor('Form '+i,i)))});
  const other=randomUUID(),lists=[];
  for(let len=0;len<=7;len++)lists.push([Array.from({length:len},(_,i)=>`${idx}:${i+1}`),len>=1&&len<=5]);
  for(let len=2;len<=7;len++)lists.push([[...Array.from({length:len-1},(_,i)=>`${idx}:${i+1}`),`${idx}:1`],false]);
  for(let len=1;len<=7;len++)lists.push([[...Array.from({length:len-1},(_,i)=>`${idx}:${i+1}`),`${other}:1`],false]);
  for(const [ids,ok] of lists){
    let out;const r=await codeOf(resolveBatch(w.store,w.dir,{index_snapshot_id:idx,document_ids:ids}).then(o=>{out=o;}));
    assert.equal(r,ok?'ok':'INVALID_QUERY',JSON.stringify(ids));
    if(out){assert.deepEqual(out.entries.map(e=>e.document_id),ids);assert.deepEqual(out.identity,ALPHA);assert.equal(out.source.sha256,hash(x.bytes));}
  }
  assert.equal(lists.length,21);
});

test('INV-DOCS-43 | PROVED-EXHAUSTIVE | a batch never starts for a different patient than its resolved index',async t=>{
  // Domain: identity variants passed to captureDocumentBatch (same, padded number, other number, other name,
  // header not verified, other scope) = 6 calls; none but the first two reach capture.
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx}),resolved=await resolveBatch(w.store,w.dir,{index_snapshot_id:idx,document_ids:[idx+':1']});
  for(const [identity,ok] of [[ALPHA,true],[{...ALPHA,patid:'000999'},true],[{...ALPHA,patid:'555'},false],[{...ALPHA,name:'ROE, JANE'},false],[{...ALPHA,verified_in_chart_header:false},false],[{...ALPHA,episode_scope:'Episode #1'},false]]){
    let calls=0;const S={header:'DOE, JOHN (000999)',open:null,closeOk:true,clicks:[],unexpected:[]};
    const r=await codeOf(captureDocumentBatch(w.store,w.dir,randomUUID(),batchPage(S),identity,resolved,()=>{},async(pg,id,e)=>{calls++;S.open=e;return captured(id,e);}));
    assert.equal(r,ok?'ok':'INVALID_QUERY',JSON.stringify(identity));assert.equal(calls,ok?1:0);
  }
});
