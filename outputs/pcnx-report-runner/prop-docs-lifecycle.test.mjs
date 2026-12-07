// Property tests for past bugs of the docs area, part 3: printout viewer ownership and cleanup, the final item of a
// document batch, and saved printout evidence. No browser: pages are scripted fakes (proof-docs-support.fakePage or
// small event fakes below). Invented data only. Also the failure sidecar of a document task (documents.mjs catch).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fc,product,RUNS} from './prop.mjs';
import {openPrintoutViewer,printout,PRINTOUT_VIEWER_BINDING} from './document-printout.mjs';
import {resolveBatch,captureDocumentBatch,closeVerifiedPreview} from './document-batch.mjs';
import {readDocuments} from './document-store.mjs';
import {provider,origin,DIALOG_SELECTOR,ReportError} from './report.mjs';
import {canon,nameKey} from './documents.mjs';
import {reportCode,reportSurface} from './report-diagnostics.mjs';
import {ALPHA,ORIGIN,cats,hash,entry,cellsFor,seedIndex,seedSnapshot,workspace,fakePage,roles} from './proof-docs-support.mjs';

const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-025 / DEFECT-DOCS-12: openPrintoutViewer registers page.waitForEvent('popup') and then clicks Process.
// Fixed in part Dec 3 2026: the wait carries a predicate that is true only once this printout's Process click has
// been called (PRINTOUT_VIEWER_BINDING), as REPORT_VIEWER_BINDING does for the report viewer.
// Model (Playwright's waiter: a popup the predicate rejects is skipped and the wait goes on): popups opened before
// the call are never delivered ("early"); popups delivered after the wait is registered and before the Process click
// is called ("pre"); popups delivered after the click is called and before the owned viewer ("between"); the owned
// viewer; popups after it ("late").
// In the real function only synchronous code (getByRole) runs between registering the wait and calling the click, so
// Playwright cannot deliver a "pre" popup there: with a real browser the binding changes nothing observable today.
// The "between" shapes (a popup that arrives after the click call, before the owned viewer) are still adopted.
function popupPage(early,between,late,pre=0){
  const waiters=[],popups=[],log=[];let n=0;
  const open=kind=>{const pg={kind,id:++n,closed:false,close:async()=>{pg.closed=true;log.push('close');}};popups.push(pg);
    for(const w of [...waiters])if(!w.predicate||w.predicate(pg)){waiters.splice(waiters.indexOf(w),1);w.resolve(pg);}return pg;};
  for(let i=0;i<early;i++)open('foreign');
  const page={
    waitForEvent(event,opts){assert.equal(event,'popup');assert.ok(opts.timeout>0);log.push('wait');return new Promise(resolve=>waiters.push({resolve,predicate:opts.predicate}));},
    getByRole(role,o){assert.deepEqual([role,o],['button',{name:'Process',exact:true}]);for(let i=0;i<pre;i++)open('foreign');
      return {click:async()=>{log.push('click');for(let i=0;i<between;i++)open('foreign');open('owned');for(let i=0;i<late;i++)open('foreign');}};}
  };
  return {page,popups,log};
}
// Frozen copy of openPrintoutViewer as it was before Dec 3 2026 (the oracle of the guard).
async function openPrintoutViewerBefore(p,{timeout=120000}={}){
 const popup=p.waitForEvent('popup',{timeout});popup.catch(()=>{});
 await p.getByRole('button',{name:'Process',exact:true}).click();
 return await popup;
}
const SHAPES=[...product([0,1,2],[0,1,2],[0,1,2],[0,1,2])];// early x between x late x pre, 81 shapes
const kindOf=async(fn,shape,opts)=>{const {page,popups,log}=popupPage(...shape),v=await fn(page,opts);return {kind:v.kind,id:v.id,closed:popups.filter(p=>p.closed).length,log:log.join(',')};};
// GUARD (DEFECT-DOCS-12): for every arrival order in which the code before the fix ended with the owned viewer, the result is the same
// popup, with the same one wait and one click and nothing closed; with the switch off the function is the old one on every order.
test('B-HIST-025 | guard: for every arrival order in which openPrintoutViewer took its own viewer before the fix, it takes the same viewer with one wait, one click and nothing closed; with the binding off it equals the old function on every order',async()=>{
  let owned=0;
  for(const shape of SHAPES){
    const before=await kindOf(openPrintoutViewerBefore,shape),now=await kindOf(openPrintoutViewer,shape),off=await kindOf(openPrintoutViewer,shape,{bound:false});
    assert.deepEqual(off,before,shape.join(','));
    if(before.kind==='owned'){owned++;assert.deepEqual(now,before,shape.join(','));}
    assert.equal(now.log,'wait,click',shape.join(','));assert.equal(now.closed,0);
  }
  assert.equal(owned,9);assert.equal(PRINTOUT_VIEWER_BINDING,true);
});
test('B-HIST-025 | TESTED, fixed in part Dec 3 2026 | a popup delivered after the wait is registered and before this printout\'s Process click is called is never adopted; the printout takes its own viewer',async()=>{
  for(const shape of SHAPES.filter(([,between])=>between===0))assert.equal((await kindOf(openPrintoutViewer,shape)).kind,'owned',shape.join(','));
});
test('B-HIST-025 | OPEN DEFECT (rest) | a popup that opens after this printout\'s Process click is called and before its own viewer is never adopted',{todo:'DEFECT-DOCS-12'},async()=>{
  for(const shape of SHAPES){const {page}=popupPage(...shape);assert.equal((await openPrintoutViewer(page)).kind,'owned',shape.join(','));}
});
test('B-HIST-025 pin | DEFECT-DOCS-12 (fixed in part Dec 3 2026): a popup delivered before the Process click is called is skipped; one opened after the click call and before the owned viewer is still adopted; earlier and later ones are not',async()=>{
  const got=async(...s)=>(await kindOf(openPrintoutViewer,s)).kind;
  assert.equal(await got(0,1,0),'foreign');assert.equal(await got(2,1,2),'foreign');
  assert.equal(await got(1,0,0),'owned');assert.equal(await got(0,0,1),'owned');
  assert.equal(await got(0,0,0,1),'owned');assert.equal(await got(2,0,2,2),'owned');assert.equal(await got(0,1,0,1),'foreign');
  assert.equal((await kindOf(openPrintoutViewerBefore,[0,0,0,1])).kind,'foreign');
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-061 and B-HIST-024: printout() cleanup (document-printout.mjs:92). A viewer showing a dialog is kept for
// review when the run preserves task review; without preserveTaskReview the owned viewer is always closed.
// The fake answers the calls printout() makes up to the viewer; the viewer then fails at one of two points.
function printoutPage(S){
  const dates={};
  return fakePage((chain,method,args)=>{
    const rs=roles(chain),first=rs[0];
    if(chain.length===0){if(method==='url')return origin+'/#/home';if(method==='on'||method==='off')return;if(method==='waitForEvent'){S.events.push('wait');return S.viewer;}}
    if(first==='textbox:PATID search'&&method==='inputValue')return 'DOE, JOHN (000999)';
    if(first==='button:Select Provider(s) Clear'&&method==='click')return S.events.push('clear');
    if(first===`option:${provider}`&&method==='click')return S.events.push('provider');
    if(first==='option:'&&method==='evaluateAll')return [provider];
    if(first==='textbox:Start Date date'||first==='textbox:End Date date'){if(method==='fill'){dates[first]=args[0];return;}if(method==='press')return;if(method==='inputValue')return dates[first];}
    if(first==='button:Process'&&method==='click')return S.events.push('process');
    S.unexpected.push(`${rs.join('>')}.${method}`);throw new Error('unexpected fake call');
  });
}
function viewerFake(S,{dialog,failAt}){
  return {isClosed:()=>S.closed,url:()=>failAt==='origin'?'https://other.invalid/AvatarNX-ReportViewer/View.aspx?x=1':'x',
    waitForURL:async()=>{if(failAt==='load')throw new Error('viewer did not load');},
    locator:sel=>{assert.equal(sel,DIALOG_SELECTOR);return {count:async()=>dialog?1:0};},
    close:async()=>{S.closed=true;S.events.push('close');}};
}
const V={form:'Progress Note Printout',patid:'000999',start_date:'2026-10-01',end_date:'2026-10-31'};
test('B-HIST-061 B-HIST-024 | exhaustive over preserveTaskReview x dialog on the viewer x failure point (load timeout, wrong viewer origin): the viewer is kept exactly when task review is preserved and a dialog is showing; otherwise the owned viewer is closed once',async t=>{
  const w=await workspace(t);
  for(const [preserve,dialog,failAt] of product([true,false],[true,false],['load','origin'])){
    const S={events:[],unexpected:[],closed:false};S.viewer=viewerFake(S,{dialog,failAt});
    const code=await codeOf(printout({page:printoutPage(S),ctx:{},preserveTaskReview:preserve},V,randomUUID(),w.dir,{patid:'999',name:'DOE, JOHN'},()=>{}));
    const label=JSON.stringify({preserve,dialog,failAt});
    assert.deepEqual(S.unexpected,[],label);
    assert.equal(code,failAt==='origin'?'UNVERIFIED_ORIGIN':'viewer did not load',label);
    assert.deepEqual(S.events.slice(0,4),['clear','provider','wait','process'],label);
    assert.equal(S.events.filter(e=>e==='close').length,preserve&&dialog?0:1,label);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-059 / DEFECT-DOCS-13: captureDocumentBatch (document-batch.mjs:91,95) never re-verifies the LAST item's live
// preview: it is marked cleanup_state "not_needed_final_item" and the batch finishes without reading the page again.
const capturedFor=(identity,e,kind)=>({identity,document:{document_id:e.document_id,document_type:e.document_type,category:e.category,metadata_fingerprint:e.metadata_fingerprint,source_record_id:null,source_metadata:e.source.cells},
  source_selection_verified:true,selection_evidence:{mode:'aria-selected',transition_verified:true,matching_visible_rows:1,preclick_source_verified:true},preview_identity_context_verified:true,
  source_extraction:{text:{method:'native_inner_text'},pdf:{method:'verified_paginated_pdf_preview'},embedded:{method:'verified_embedded_pdf'},webnow:{method:'native_inner_text',viewer_kind:'netsmart_contentapps'},images:{method:'native_inner_text'}}[kind],
  ...(kind==='images'?{rendered_images:[{index:1,sha256:hash('img')}]}:{}),lines:[{line:1,text:'Synthetic line'}],fields:[],text_sha256:hash('Synthetic line'),generated_at:new Date().toISOString()});
async function finalOnlyBatch(w,kind){
  const idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:[entry(idx,1,cats[4],cellsFor('Fictional Assessment',1))]});
  const resolved=await resolveBatch(w.store,w.dir,{index_snapshot_id:x.id,document_ids:[`${x.id}:1`]});
  // The page has lost the preview: every read of it fails.
  let pageCalls=0;const p=fakePage(()=>{pageCalls++;throw new Error('preview gone');});
  const data=await captureDocumentBatch(w.store,w.dir,randomUUID(),p,{...ALPHA},resolved,()=>{},async(page,identity,e)=>capturedFor(identity,e,kind));
  return {data,pageCalls};
}
const KINDS=['text','pdf','embedded','webnow','images'];
// Fixed Dec 3 2026: the final item gets the read-only part of closeVerifiedPreview (no Close All lookup, no click); a
// failure keeps the published child and is reported like an earlier cleanup failure.
// The saved read applies only to the text kind: the other synthetic captures lack the evidence their readers recheck.
const childPublished=async(w,item,read=true)=>{const j=w.store.job(item.snapshot_id);assert.equal(j.state,'complete');assert.equal(hash(await readFile(j.result.source_file)),item.sha256);if(read)assert.equal((await readDocuments(w.store,w.dir,{snapshot_id:item.snapshot_id,expected_action:'document'})).rows.length,1);};
test('B-HIST-059 | TESTED fixed Dec 3 2026 | every batch item, including the last, has its live preview re-verified before the batch finishes; a final preview that can no longer be read is not reported as cleanly finished, and its published child is kept',async t=>{
  const w=await workspace(t);
  for(const kind of KINDS){
    const {data,pageCalls}=await finalOnlyBatch(w,kind),item=data.items[0];
    assert.ok(pageCalls>0,kind);assert.notEqual(item.cleanup_state,'not_needed_final_item',kind);
    assert.deepEqual([data.batch_status,item.state,item.cleanup_state,item.final_preview_verified,data.stop_error?.phase],['partial','preview_captured','failed',false,'cleanup'],kind);
    await childPublished(w,item,kind==='text');
  }
});
test('B-HIST-059 pin | DEFECT-DOCS-13 behaviour since Dec 3 2026: on a page that can no longer be read, the final item of every preview kind is read (the read fails), kept as captured and published, marked cleanup failed with its code, and the batch is partial with a cleanup stop error; nothing is clicked',async t=>{
  const w=await workspace(t);
  for(const kind of KINDS){
    const {data,pageCalls}=await finalOnlyBatch(w,kind),item=data.items[0];
    assert.equal(pageCalls,1,kind);assert.equal(data.batch_status,'partial',kind);
    assert.deepEqual([item.state,item.cleanup_state,item.cleanup_failure_code],['preview_captured','failed','DOCUMENT_BATCH_FAILED'],kind);
    assert.deepEqual(data.counts,{requested:1,captured:1,failed:0,not_attempted:0},kind);
    assert.deepEqual({phase:data.stop_error.phase,code:data.stop_error.code,document_id:data.stop_error.document_id},{phase:'cleanup',code:'DOCUMENT_BATCH_FAILED',document_id:item.document_id},kind);
  }
});

// A scripted page answering every call closeVerifiedPreview makes for a plain text preview (as proof-docs-batch's
// batchPage), with a log of every call so clicks and other changes can be counted.
function loggedBatchPage(S){
  return fakePage((chain,method,args)=>{
    const rs=roles(chain),first=rs[0],last=rs.at(-1),n=chain.length;S.calls.push(`${rs.join('>')}.${method}`);
    if(n===0&&method==='url')return ORIGIN+'/#/home';
    if(first==='link:Client Name'&&n===1){if(method==='count')return 1;if(method==='innerText')return S.header;}
    if(first==='combobox:Header Episode'){if(n===1&&method==='count')return 1;if(n===2&&method==='allTextContents')return [S.episode];}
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
        if(method==='click'){S.clicks.push(S.open?.document_id);S.open=null;return;}
      }
    }
    if(first?.startsWith('tabpanel:')&&cats.includes(first.slice(9))){
      if(n===1&&method==='count')return 1;
      if(n===2&&method==='evaluateAll')return S.open&&S.open.category===first.slice(9)?[{aria:'true',highlight:false,cells:S.open.source.cells}]:[];
    }
    S.unexpected.push(`${rs.join('>')}.${method}`);throw new Error('unexpected fake call');
  });
}
// captureDocumentBatch as it was at 2df5613 (before the fix), the oracle. It calls the shipped closeVerifiedPreview, whose
// close path the fix leaves as it was (document-batch.test.mjs, proof-docs-batch.test.mjs INV-DOCS-40).
const sameBefore=(a,b)=>typeof a?.patid==='string'&&/^\d{1,12}$/.test(a.patid)&&typeof b?.patid==='string'&&/^\d{1,12}$/.test(b.patid)&&canon(a.patid)===canon(b.patid)&&typeof a.name==='string'&&!!a.name.trim()&&typeof b.name==='string'&&nameKey(a.name)===nameKey(b.name);
const safeErrorBefore=e=>({code:e instanceof ReportError&&/^[A-Z][A-Z0-9_]{1,63}$/.test(e.code||'')?e.code:'DOCUMENT_BATCH_FAILED',message:'Document batch stopped at this item. Review the failure code; previous verified captures remain available.'});
async function captureDocumentBatchBefore(store,dir,parentId,p,identity,resolved,update,capture){
 const source=resolved.source,items=resolved.entries.map(e=>({document_id:e.document_id,category:e.category,document_type:e.document_type,state:'not_attempted',snapshot_id:null,failure_code:null,message:null,cleanup_state:'not_attempted'}));let stop_error=null;
 for(const [index,entry] of resolved.entries.entries()){
  const id=randomUUID(),started=new Date().toISOString(),item=items[index],filters={report:'patient-documents',action:'document',index_snapshot_id:source.snapshot_id,document_id:entry.document_id,programs:['ALL'],format:'json'};
  update(`Reading document ${index+1} of ${items.length}`);let captured;
  try{
   captured=await capture(p,identity,entry,update,{image_dir:dir,image_id:id});
   if(captured?.source_selection_verified!==true||captured.preview_identity_context_verified!==true||!sameBefore(captured.identity,identity)||captured.document?.document_id!==entry.document_id||captured.document?.metadata_fingerprint!==entry.metadata_fingerprint||!Array.isArray(captured.lines))throw new ReportError('DOCUMENT_CAPTURE_UNVERIFIED','The child capture did not preserve its verified document reference.',409);
   const records=captured.rendered_images?.length??captured.lines.length,record_unit=captured.rendered_images?'rendered preview images':'visible document text lines',generated_at=new Date().toISOString(),data={action:'document',identity,identity_verified:true,document:captured,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,parent_snapshot_id:parentId,generated_at,changed_clinical_records:false},source_file=path.resolve(dir,id+'.json'),b=JSON.stringify(data,null,2),result={snapshot_id:id,action:'document',source_file,sha256:hash(b),identity,identity_verified:true,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,parent_snapshot_id:parentId,generated_at,records,record_unit,coverage:captured.coverage};
   await writeFile(source_file,b,{flag:'wx'});store.save({id,parent_snapshot_id:parentId,filters,state:'complete',created_at:started,finished_at:generated_at,attempts:1,message:'Verified read-only preview captured by document batch.',result});
   Object.assign(item,{state:'preview_captured',snapshot_id:id,generated_at,records,record_unit,sha256:result.sha256,cleanup_state:index===items.length-1?'not_needed_final_item':'pending'});
  }catch(e){
   const error=safeErrorBefore(e),finished_at=new Date().toISOString();store.save({id,parent_snapshot_id:parentId,filters,state:'failed',code:error.code,message:error.message,created_at:started,finished_at,attempts:1});Object.assign(item,{state:'failed',snapshot_id:id,failure_code:error.code,message:error.message});stop_error={...error,phase:'capture',document_id:entry.document_id};break;
  }
  if(index<items.length-1)try{await closeVerifiedPreview(p,identity,entry,captured);item.cleanup_state='closed';}catch(e){const error=safeErrorBefore(e);item.cleanup_state='failed';item.cleanup_failure_code=error.code;stop_error={...error,phase:'cleanup',document_id:entry.document_id};break;}
 }
 const counts={requested:items.length,captured:items.filter(i=>i.state==='preview_captured').length,failed:items.filter(i=>i.state==='failed').length,not_attempted:items.filter(i=>i.state==='not_attempted').length};
 return {action:'documents',identity,identity_verified:true,index_snapshot_id:source.snapshot_id,parent_sha256:source.sha256,items,batch_status:stop_error?'partial':'complete',counts,records:items.length,stop_error,coverage:{single_browser_session:true,stop_on_first_failure:true,automatic_resume:false,parent_job_completion_means:'The bounded batch attempt finished; inspect batch_status and every item. It does not mean every document was captured.',completed_children_published_individually:true,preview_only:true,full_document_completeness:false,longitudinal_completeness:false,limitations:['Each preview retains its own source hash and capture time.','Failed and unattempted rows are not absent documents. Request exact remaining IDs to retry.','Metadata duplicates remain ambiguous; DOM references are not stable source record identifiers.','A captured preview is not a verified original document or a complete chart.']},generated_at:new Date().toISOString(),changed_clinical_records:false};
}
// Per-item outcomes while the page stays readable: captured; capture throws; capture returns another patient; the
// preview has no Close All control (S.closeOk false while it is open). Items run in order; the batch stops at a failure.
const OUTCOMES=['ok','throw','unverified','no_close'];
async function guardRun(w,x,outcomes,run){
  const ids=outcomes.map((_,i)=>`${x.id}:${i+1}`),resolved=await resolveBatch(w.store,w.dir,{index_snapshot_id:x.id,document_ids:ids});
  const S={header:'DOE, JOHN (000999)',episode:'All Episodes',open:null,closeOk:true,clicks:[],calls:[],unexpected:[]},p=loggedBatchPage(S);
  const capture=async(page,identity,e)=>{
    const o=outcomes[ids.indexOf(e.document_id)];S.closeOk=o!=='no_close';
    if(o==='throw')throw new ReportError('DOCUMENT_PREVIEW_EMPTY','synthetic',422);
    S.open=e;return capturedFor(o==='unverified'?{...ALPHA,patid:'555',name:'ROE, JANE'}:identity,e,'text');
  };
  const data=await run(w.store,w.dir,randomUUID(),p,{...ALPHA},resolved,()=>{},capture);
  return {data,S};
}
const strip=d=>({...d,generated_at:null,items:d.items.map(({snapshot_id,generated_at,sha256,final_preview_verified,...i})=>({...i,snapshot:snapshot_id!==null}))});
const CHANGES=/\.(click|dblclick|fill|press|type|check|uncheck|selectOption|setInputFiles|dispatchEvent|tap|hover|focus|clear|setChecked|close)$/;
test('B-HIST-059 DEFECT-DOCS-13 | PROVED-BOUNDED | guard: for every vector of item outcomes over {captured, capture throws, another patient, no Close All control} in batches of 1 to 3 on a page that stays readable (84 batches), the batch ends exactly as before the fix (frozen 2df5613 oracle: items, states, cleanup states, counts, stop error, coverage) apart from final_preview_verified true on a captured last item, with the same clicks and no other changing call; the final check only reads',async t=>{
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:[0,1,2].map(i=>entry(idx,i+1,cats[i+3],cellsFor('Form '+i,i)))});let n=0,finals=0;
  for(let size=1;size<=3;size++)for(const outcomes of product(...Array(size).fill(OUTCOMES))){
    n++;const label=outcomes.join(',');
    const before=await guardRun(w,x,outcomes,captureDocumentBatchBefore),now=await guardRun(w,x,outcomes,captureDocumentBatch);
    assert.deepEqual(before.S.unexpected,[],label);assert.deepEqual(now.S.unexpected,[],label);
    assert.deepEqual(strip(now.data),strip(before.data),label);
    assert.deepEqual(now.S.clicks,before.S.clicks,label);
    assert.deepEqual(now.S.calls.filter(c=>CHANGES.test(c)),before.S.calls.filter(c=>CHANGES.test(c)),label);
    const last=now.data.items.at(-1),checked=last.state==='preview_captured';
    for(const i of now.data.items.slice(0,-1))assert.equal(i.final_preview_verified,undefined,label);
    assert.equal(last.final_preview_verified,checked?true:undefined,label);
    if(checked){finals++;assert.ok(now.S.calls.length>before.S.calls.length,label);assert.equal(now.data.batch_status,before.data.batch_status,label);}
    else assert.deepEqual(now.S.calls,before.S.calls,label);
  }
  assert.equal(n,84);t.diagnostic(`${n} batches, ${finals} with a checked final item`);
});
// The final preview changes after its capture while the page stays readable: another patient in the header, another
// episode, the preview gone, the source row no longer selected. Each is now a cleanup failure on the final item.
test('B-HIST-059 DEFECT-DOCS-13 | TESTED | a final preview that changed after capture (header patient, episode, preview closed, source row unselected) makes the batch partial with a cleanup failure on the last item, keeps every published child, and clicks only the earlier items\' Close All',async t=>{
  const w=await workspace(t),idx=randomUUID(),x=await seedIndex(w,{id:idx,entries:[0,1].map(i=>entry(idx,i+1,cats[i+3],cellsFor('Form '+i,i)))});
  const want={header:'IDENTITY_MISMATCH',episode:'SCOPE_MISMATCH',closed:'DOCUMENT_CLEANUP_UNVERIFIED',row:'DOCUMENT_CLEANUP_UNVERIFIED'};
  for(const [change,code] of Object.entries(want)){
    const ids=[`${x.id}:1`,`${x.id}:2`],resolved=await resolveBatch(w.store,w.dir,{index_snapshot_id:x.id,document_ids:ids});
    const S={header:'DOE, JOHN (000999)',episode:'All Episodes',open:null,closeOk:true,clicks:[],calls:[],unexpected:[]},p=loggedBatchPage(S);
    const capture=async(page,identity,e)=>{S.open=e;const d=capturedFor(identity,e,'text');if(e.document_id===ids[1]){if(change==='header')S.header='ROE, JANE (000555)';if(change==='episode')S.episode='Episode 2';if(change==='closed')S.open=null;if(change==='row')S.open={...e,category:cats[0]};}return d;};
    const data=await captureDocumentBatch(w.store,w.dir,randomUUID(),p,{...ALPHA},resolved,()=>{},capture),[a,b]=data.items;
    assert.deepEqual(S.unexpected,[],change);assert.deepEqual(S.clicks,[ids[0]],change);
    assert.deepEqual([data.batch_status,a.cleanup_state,b.state,b.cleanup_state,b.cleanup_failure_code,b.final_preview_verified],['partial','closed','preview_captured','failed',code,false],change);
    assert.deepEqual([data.stop_error.phase,data.stop_error.code,data.stop_error.document_id],['cleanup',code,ids[1]],change);
    assert.deepEqual(data.counts,{requested:2,captured:2,failed:0,not_attempted:0},change);
    await childPublished(w,a);await childPublished(w,b);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-054: a saved printout is served only while its JSON matches the job's hash and its PDF matches the hash
// recorded in that JSON; any changed byte of either is refused (document-store.mjs:46-47,99) and nothing is rewritten.
async function savedPrintout(w,texts){
  const id=randomUUID(),pdfBytes=Buffer.from('%PDF-1.4\n'+texts.join('\n')+'\n%%EOF'),pdfFile=path.join(w.dir,id+'.pdf');await writeFile(pdfFile,pdfBytes);
  const generated_at=new Date().toISOString(),pages=texts.map((text,i)=>({page:i+1,text}));
  const data={action:'printout',form:'Progress Note Printout',identity:ALPHA,identity_verified:true,pdf:{source_file:pdfFile,bytes:pdfBytes.length,sha256:hash(pdfBytes)},pages,generated_at};
  const s=await seedSnapshot(w,{id,action:'printout',data,filters:{patid:'000999',form:'Progress Note Printout',start_date:'2026-10-01',end_date:'2026-10-31'},result:{pdf:data.pdf}});
  return {...s,pdfFile,pdfBytes,pages};
}
const textArb=fc.array(fc.constantFrom('Date of Service: 10/05/2026','Service Type: Individual','Heart Rate: 72','City, ST 90805','Final - Electronically Signed: 10/05/2026; 09:00 AM Date/Time: SYNTHETIC'),{minLength:1,maxLength:4}).map(ls=>ls.join('\n'));
test('B-HIST-054 B-DOC-122 | a saved printout is served with exactly its saved pages while untouched, and any single changed byte of its JSON or its PDF (same length), or a missing PDF, is refused with a source error; reads change no file',async t=>{
  const w=await workspace(t);
  await fc.assert(fc.asyncProperty(fc.array(textArb,{minLength:1,maxLength:3}),fc.constantFrom('none','json','pdf','pdf-missing'),fc.nat(),async(texts,what,at)=>{
    const s=await savedPrintout(w,texts),read=()=>readDocuments(w.store,w.dir,{snapshot_id:s.id});
    if(what==='json'){const b=Buffer.from(s.bytes);const i=at%b.length;b[i]=b[i]===0x20?0x21:0x20;await writeFile(s.file,b);}
    if(what==='pdf'){const b=Buffer.from(s.pdfBytes);const i=at%b.length;b[i]^=1;await writeFile(s.pdfFile,b);}
    if(what==='pdf-missing')await rm(s.pdfFile);
    const before=[await readFile(s.file).catch(()=>null),await readFile(s.pdfFile).catch(()=>null)];
    if(what==='none'){const r=await read();assert.deepEqual(r.rows,s.pages);assert.equal(r.records,texts.length);}
    else assert.ok(['SOURCE_CHANGED','SOURCE_UNAVAILABLE'].includes(await codeOf(read())),what);
    assert.deepEqual([await readFile(s.file).catch(()=>null),await readFile(s.pdfFile).catch(()=>null)],before);
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:25});// file I/O per run: 25 by default, PCNX_PROP_RUNS for deep runs
});

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-033: a failed document task writes <id>.failure.json = {code: reportCode(e.code), surface: reportSurface(p),
// document_diagnostics?} (documents.mjs catch). Whatever the page holds (URL path, query and hash, any value a read
// returns) and whatever the error code says, no page text reaches the code or the surface; both are fixed vocabulary.
// (document_diagnostics come from captureDetail's in-page reader and are not covered here.)
const canaryArb=fc.stringMatching(/^[A-Z]{3}[a-z0-9]{3,8}$/).map(s=>'Cy'+s);
test('B-HIST-033 | the failure sidecar code and surface never contain any text from the page or the error, whatever the page URL and every read return',async()=>{
  await fc.assert(fc.asyncProperty(canaryArb,fc.constantFrom('path','query','hash','form-hash'),fc.constantFrom('string','number','object','throw','closed'),async(canary,where,reads)=>{
    const url={path:`${origin}/${canary}/#/home`,query:`${origin}/?q=${canary}#/home`,hash:`${origin}/#/${canary}`,'form-hash':`${origin}/#/form/${canary}`}[where];
    const p=fakePage((chain,method)=>{
      if(chain.length===0&&method==='url')return url;
      if(chain.length===0&&method==='isClosed')return reads==='closed';
      if(reads==='throw')throw new Error(canary);
      return reads==='string'?canary:reads==='number'?7:{text:canary,[canary]:canary};
    });
    const surface=await reportSurface(p,{ownedPopupCount:1,timeoutMs:200}),sidecar=JSON.stringify({code:reportCode(canary),surface});
    assert.ok(!sidecar.includes(canary),sidecar);assert.equal(reportCode(canary),'OTHER_REPORT_ERROR');
  }),{numRuns:process.env.PCNX_PROP_RUNS?RUNS:60});
});
