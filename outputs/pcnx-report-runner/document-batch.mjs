import {mkdir,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {HOME_BLOCKERS,ReportError} from './report.mjs';
import {sameChartPatient,verifyChartContext} from './documents.mjs';
import {resolveDocument,captureDetail,verifyDocumentSource,verifyCapturedPreview,disposeCapturedPreview,writeDocumentEvidence} from './document-detail.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=(code,message,status=409)=>{throw new ReportError(code,message,status);};
const safeError=e=>({code:e instanceof ReportError&&/^[A-Z][A-Z0-9_]{1,63}$/.test(e.code||'')?e.code:'DOCUMENT_BATCH_FAILED',message:'Document batch stopped at this item. Review the failure code; previous verified captures remain available.'});

// Resolve every exact reference before the caller opens a browser session.
export async function resolveBatch(store,dir,v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['index_snapshot_id','document_ids'].includes(k))||!uuid.test(v.index_snapshot_id||'')||!Array.isArray(v.document_ids)||v.document_ids.length<1||v.document_ids.length>5||new Set(v.document_ids).size!==v.document_ids.length||v.document_ids.some(id=>typeof id!=='string'||!id.startsWith(v.index_snapshot_id+':')||!/^\d{1,8}$/.test(id.slice(37))))fail('INVALID_QUERY','Supply one index snapshot and 1–5 distinct exact document IDs.',400);
 const all=[];for(const id of v.document_ids)all.push(await resolveDocument(store,dir,v.index_snapshot_id,id));
 const {identity,source}=all[0],jobIdentity=store.job(v.index_snapshot_id)?.result?.identity;
 if(jobIdentity&&!sameChartPatient(jobIdentity,identity)||all.some(r=>!sameChartPatient(r.identity,identity)||r.identity.episode_scope!=='All Episodes'||r.source.sha256!==source.sha256))fail('IDENTITY_MISMATCH','Document batch references do not share one verified patient and index.');
 return {identity,source,entries:all.map(r=>r.entry)};
}

const blocked=Object.entries(HOME_BLOCKERS).filter(([key])=>key!=='embedded').flatMap(([,selector])=>selector.split(',')).map(s=>`${s}:visible`).join(',');
const embeddedSelector='iframe,frame,object,embed';
async function checkWorkerPreview(p,viewer,worker,frame,pageControl){
 const stop=()=>fail('DOCUMENT_CLEANUP_UNVERIFIED','An unverified field, frame or surface prevents closing the captured preview.');
 if(!worker.owns()||await p.locator(blocked).count()||await p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible())stop();
 const inputs=[];
 for(const field of worker.ownedInputs)if(await field.element.evaluate(e=>e.isConnected).catch(()=>false))inputs.push(field);
 const safe=await p.locator(`${embeddedSelector},input:visible,button:visible,[role="button"]:visible`).evaluateAll((els,{frame,pageControl,inputs})=>{
  const embeds=els.filter(e=>e.matches('iframe,frame,object,embed'));
  if(frame?(embeds.length!==1||embeds[0]!==frame.element||embeds[0].getAttribute('src')!==frame.src||embeds[0].hasAttribute('srcdoc')):embeds.length)return false;
  return els.every(e=>{
   if(e.matches('button,[role="button"],input[type="button"],input[type="submit"]')){
    const label=(e.getAttribute('aria-label')||e.innerText||e.value||'').trim();
    return !/^(?:save|submit|sign|finali[sz]e|discard)\b/i.test(label);
   }
   if(e===pageControl||!e.matches('input:not([readonly]):not([disabled])'))return true;
   if(e.matches('input[type="checkbox"],input[type="radio"]'))return !e.checked;
   return !e.value.trim()||inputs.findLast(x=>x.element===e)?.value===e.value;
  });
 },{frame,pageControl,inputs});
 if(!safe||await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||!await worker.choicesClear?.()||!worker.owns())stop();
}

// Reuse the capture proof immediately before clicking the pinned close control.
export async function closeVerifiedPreview(p,identity,entry,captured,worker){
 const stop=()=>fail('DOCUMENT_CLEANUP_UNVERIFIED','The exact read-only preview or its close control could not be verified.');
 const anchor=p.getByRole('button',{name:'Console Widget Viewer Undock Widget',exact:true});
 let closeControl,frame,pageControl;
 try{
  if(await anchor.count()!==1)stop();
  const viewer=anchor.locator('xpath=ancestor::*[.//button[normalize-space(.)="Open Record"] and .//button[normalize-space(.)="Close All"] and .//button[normalize-space(.)="Print"]][1]'),panels=viewer.getByRole('tabpanel',{includeHidden:true}),close=viewer.getByRole('button',{name:'Close All',exact:true});
  if(await viewer.count()!==1||await panels.count()!==1||await close.count()!==1||!await close.isEnabled()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())stop();
  closeControl=await close.elementHandle({timeout:1000});
  await verifyCapturedPreview(captured,p,identity,entry);
  if(worker){
   const method=captured.source_extraction?.method,webnow=captured.source_extraction?.viewer_kind==='netsmart_contentapps';
   let imageFrame;
   if(method==='verified_embedded_pdf'||webnow){
    const frames=panels.locator('iframe,frame');if(await frames.count()!==1)stop();
    frame={element:await frames.elementHandle({timeout:1000})};frame.src=await frame.element.getAttribute('src');
    if(webnow)imageFrame=await frame.element.contentFrame();
   }
   if(method==='verified_paginated_pdf_preview')pageControl=await panels.getByRole('spinbutton',{name:'Page',exact:true}).elementHandle({timeout:1000});
   if(!worker.owns()||webnow&&!imageFrame||!await opaqueShadowClear(p,imageFrame?{frameUrls:[p.url(),imageFrame.url()]}:undefined))stop();
   if(imageFrame&&await imageFrame.locator(`${blocked},${embeddedSelector},input:not(#current-page-display):visible,select:visible`).count())stop();
   await checkWorkerPreview(p,viewer,worker,frame,pageControl);
   await verifyCapturedPreview(captured,p,identity,entry);
  }
  if(worker&&!worker.owns()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()||await close.count()!==1||!await close.evaluate((e,expected)=>e===expected,closeControl))stop();
  await closeControl.click({timeout:5000});
  await panels.first().waitFor({state:'detached',timeout:5000});
  await verifyChartContext(p,identity,{requiredSelection:!!worker});
  if(await panels.count())stop();
 }finally{await Promise.allSettled([frame?.element,pageControl,closeControl].filter(Boolean).map(handle=>handle.dispose()));await disposeCapturedPreview(captured);}
}

export async function captureDocumentBatch(store,dir,parentId,p,identity,resolved,update=()=>{},capture=captureDetail,worker){
 if(!uuid.test(parentId||'')||!sameChartPatient(identity,resolved?.identity)||identity.episode_scope!=='All Episodes'||identity.verified_in_chart_header!==true||resolved?.identity?.verified_in_chart_header!==true||!uuid.test(resolved?.source?.snapshot_id||'')||!Array.isArray(resolved.entries)||resolved.entries.length<1||resolved.entries.length>5||new Set(resolved.entries.map(e=>e.document_id)).size!==resolved.entries.length)fail('INVALID_QUERY','One pre-resolved verified document batch is required.',400);
 const checked=await resolveBatch(store,dir,{index_snapshot_id:resolved.source.snapshot_id,document_ids:resolved.entries.map(e=>e.document_id)});
 if(!sameChartPatient(checked.identity,identity)||checked.source.sha256!==resolved.source.sha256||checked.source.source_file!==resolved.source.source_file||JSON.stringify(checked.entries)!==JSON.stringify(resolved.entries))fail('SOURCE_CHANGED','The verified parent index changed after batch preflight.');
 await mkdir(dir,{recursive:true});const source=resolved.source,items=resolved.entries.map(e=>({document_id:e.document_id,category:e.category,document_type:e.document_type,state:'not_attempted',snapshot_id:null,failure_code:null,message:null,cleanup_state:'not_attempted'}));let stop_error=null;
 for(const [index,entry] of resolved.entries.entries()){
  const id=randomUUID(),started=new Date().toISOString(),item=items[index],filters={report:'patient-documents',action:'document',index_snapshot_id:source.snapshot_id,document_id:entry.document_id,programs:['ALL'],format:'json'};
  update(`Reading document ${index+1} of ${items.length}`);let captured;
  try{
   captured=await capture(p,identity,entry,update,{image_dir:dir,image_id:id,acceptCapture:worker?.acceptCapture,requiredSelection:!!worker,
    verifySource:()=>verifyDocumentSource(store,dir,source,identity,entry),
    publish:async document=>{
     const records=document.rendered_images?.length??document.lines.length,record_unit=document.rendered_images?'rendered preview images':'visible document text lines',generated_at=document.generated_at,data={action:'document',identity,identity_verified:true,document,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,parent_snapshot_id:parentId,generated_at,changed_clinical_records:false},source_file=path.resolve(dir,id+'.json'),b=JSON.stringify(data,null,2),result={snapshot_id:id,action:'document',source_file,sha256:hash(b),identity,identity_verified:true,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,metadata_fingerprint:document.document.metadata_fingerprint,parent_snapshot_id:parentId,generated_at,records,record_unit,coverage:document.coverage};
     await writeDocumentEvidence(source_file,b);
     try{store.save({id,parent_snapshot_id:parentId,filters,state:'complete',created_at:started,finished_at:generated_at,attempts:1,message:'Verified read-only preview captured by document batch.',result});}
     catch(e){await unlink(source_file).catch(()=>{});throw e;}
     Object.assign(item,{state:'preview_captured',snapshot_id:id,generated_at,records,record_unit,sha256:result.sha256,cleanup_state:!worker&&index===items.length-1?'not_needed_final_item':'pending'});
    }});
   if(item.state!=='preview_captured')fail('DOCUMENT_CAPTURE_UNVERIFIED','The child capture did not publish verified evidence.');
  }catch(e){
   await disposeCapturedPreview(captured);
   const error=safeError(e),finished_at=new Date().toISOString();store.save({id,parent_snapshot_id:parentId,filters,state:'failed',code:error.code,message:error.message,created_at:started,finished_at,attempts:1});
   const review_required=e?.worker_review_required===true||e?.preserve_viewer===true||['IDENTITY_MISMATCH','SCOPE_MISMATCH'].includes(error.code);
   if(review_required&&index===0&&worker)throw e;
   Object.assign(item,{state:'failed',snapshot_id:id,failure_code:error.code,message:error.message});stop_error={...error,phase:'capture',document_id:entry.document_id,...(review_required?{review_required}: {})};break;
  }
  if(item.cleanup_state!=='pending')await disposeCapturedPreview(captured);
  else try{await closeVerifiedPreview(p,identity,entry,captured,worker);item.cleanup_state='closed';}catch(e){const error=safeError(e);item.cleanup_state='failed';item.cleanup_failure_code=error.code;stop_error={...error,phase:'cleanup',document_id:entry.document_id};break;}
 }
 const counts={requested:items.length,captured:items.filter(i=>i.state==='preview_captured').length,failed:items.filter(i=>i.state==='failed').length,not_attempted:items.filter(i=>i.state==='not_attempted').length};
 return {action:'documents',identity,identity_verified:true,index_snapshot_id:source.snapshot_id,parent_sha256:source.sha256,items,batch_status:stop_error?'partial':'complete',counts,records:items.length,stop_error,coverage:{single_browser_session:true,stop_on_first_failure:true,automatic_resume:false,parent_job_completion_means:'The bounded batch attempt finished; inspect batch_status and every item. It does not mean every document was captured.',completed_children_published_individually:true,preview_only:true,full_document_completeness:false,longitudinal_completeness:false,limitations:['Each preview retains its own source hash and capture time.','Failed and unattempted rows are not absent documents. Request exact remaining IDs to retry.','Metadata duplicates remain ambiguous; DOM references are not stable source record identifiers.','A captured preview is not a verified original document or a complete chart.']},generated_at:new Date().toISOString(),changed_clinical_records:false};
}
