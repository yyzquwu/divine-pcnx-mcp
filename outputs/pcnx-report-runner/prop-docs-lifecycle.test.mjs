// Property tests for past bugs of the docs area, part 3: printout viewer ownership and cleanup, the final item of a
// document batch, and saved printout evidence. No browser: pages are scripted fakes (proof-docs-support.fakePage or
// small event fakes below). Invented data only. Also the failure sidecar of a document task (documents.mjs catch).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fc,product,RUNS} from './prop.mjs';
import {openPrintoutViewer,printout} from './document-printout.mjs';
import {resolveBatch,captureDocumentBatch} from './document-batch.mjs';
import {readDocuments} from './document-store.mjs';
import {provider,origin,DIALOG_SELECTOR} from './report.mjs';
import {reportCode,reportSurface} from './report-diagnostics.mjs';
import {ALPHA,ORIGIN,cats,hash,entry,cellsFor,seedIndex,seedSnapshot,workspace,fakePage,roles} from './proof-docs-support.mjs';

const codeOf=async p=>{try{await p;return 'ok';}catch(e){return e.code||e.message;}};

// ---------------------------------------------------------------------------------------------------------------
// B-HIST-025 / DEFECT-DOCS-12: openPrintoutViewer (document-printout.mjs:56-60) registers page.waitForEvent('popup')
// and then clicks Process; Playwright resolves that wait with the FIRST popup of the page after registration, whoever
// opened it. Model: popups opened before the call are never delivered ("early"); popups opened after registration
// and before the owned viewer ("between"); the owned viewer; popups after it ("late").
function popupPage(early,between,late){
  const listeners=[],popups=[];let n=0;
  const open=kind=>{const pg={kind,id:++n,closed:false,close:async()=>{pg.closed=true;}};popups.push(pg);const l=listeners.shift();if(l)l(pg);return pg;};
  for(let i=0;i<early;i++)open('foreign');
  const page={
    waitForEvent(event,opts){assert.equal(event,'popup');assert.ok(opts.timeout>0);return new Promise(resolve=>listeners.push(resolve));},
    getByRole(role,o){assert.deepEqual([role,o],['button',{name:'Process',exact:true}]);return {click:async()=>{for(let i=0;i<between;i++)open('foreign');open('owned');for(let i=0;i<late;i++)open('foreign');}};}
  };
  return {page,popups};
}
const SHAPES=[...product([0,1,2],[0,1,2],[0,1,2])];// early x between x late, 27 shapes
test('B-HIST-025 | guard: when no other popup opens between the wait and the owned Process popup, openPrintoutViewer returns the owned viewer and closes nothing',async()=>{
  for(const [early,between,late] of SHAPES){
    if(between)continue;
    const {page,popups}=popupPage(early,between,late),v=await openPrintoutViewer(page);
    assert.equal(v.kind,'owned',`${early},${between},${late}`);assert.ok(popups.every(p=>!p.closed));
  }
});
test('B-HIST-025 | OPEN DEFECT | for every order of popup arrivals, openPrintoutViewer adopts only the popup opened by its own Process click, never a popup someone else opened',{todo:'DEFECT-DOCS-12'},async()=>{
  for(const [early,between,late] of SHAPES){const {page}=popupPage(early,between,late);assert.equal((await openPrintoutViewer(page)).kind,'owned',`${early},${between},${late}`);}
});
test('B-HIST-025 pin | DEFECT-DOCS-12 current behaviour: a popup opened after the wait is registered and before the owned viewer is adopted; earlier and later ones are not',async()=>{
  const got=async(e,b,l)=>(await openPrintoutViewer(popupPage(e,b,l).page)).kind;
  assert.equal(await got(0,1,0),'foreign');assert.equal(await got(2,1,2),'foreign');
  assert.equal(await got(1,0,0),'owned');assert.equal(await got(0,0,1),'owned');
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
test('B-HIST-059 | OPEN DEFECT | every batch item, including the last, has its live preview re-verified before the batch finishes; a final preview that can no longer be read is not reported as cleanly finished',{todo:'DEFECT-DOCS-13'},async t=>{
  const w=await workspace(t);
  for(const kind of KINDS){const {data,pageCalls}=await finalOnlyBatch(w,kind);assert.ok(pageCalls>0,kind);assert.notEqual(data.items[0].cleanup_state,'not_needed_final_item',kind);}
});
test('B-HIST-059 pin | DEFECT-DOCS-13 current behaviour: the final item of every preview kind is finished without one read of the live page',async t=>{
  const w=await workspace(t);
  for(const kind of KINDS){
    const {data,pageCalls}=await finalOnlyBatch(w,kind);
    assert.equal(pageCalls,0,kind);assert.equal(data.batch_status,'complete',kind);
    assert.deepEqual([data.items[0].state,data.items[0].cleanup_state],['preview_captured','not_needed_final_item'],kind);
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
