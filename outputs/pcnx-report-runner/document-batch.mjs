import {mkdir,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {HOME_BLOCKERS,ReportError} from './report.mjs';
import {guard,canon,nameKey} from './documents.mjs';
import {resolveDocument,captureDetail,readPreview} from './document-detail.mjs';
import {verifyCapturedPdfPreview} from './document-viewer.mjs';
import {verifyLiveImages} from './document-images.mjs';
import {verifyEmbeddedPdf} from './document-pdf.mjs';
import {verifyWebnow} from './document-webnow.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=(code,message,status=409)=>{throw new ReportError(code,message,status);};
const same=(a,b)=>typeof a?.patid==='string'&&/^\d{1,12}$/.test(a.patid)&&typeof b?.patid==='string'&&/^\d{1,12}$/.test(b.patid)&&canon(a.patid)===canon(b.patid)&&typeof a.name==='string'&&!!a.name.trim()&&typeof b.name==='string'&&nameKey(a.name)===nameKey(b.name);
const safeError=e=>({code:e instanceof ReportError&&/^[A-Z][A-Z0-9_]{1,63}$/.test(e.code||'')?e.code:'DOCUMENT_BATCH_FAILED',message:'Document batch stopped at this item. Review the failure code; previous verified captures remain available.'});

// Resolve every exact reference before the caller opens a browser session.
export async function resolveBatch(store,dir,v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['index_snapshot_id','document_ids'].includes(k))||!uuid.test(v.index_snapshot_id||'')||!Array.isArray(v.document_ids)||v.document_ids.length<1||v.document_ids.length>5||new Set(v.document_ids).size!==v.document_ids.length||v.document_ids.some(id=>typeof id!=='string'||!id.startsWith(v.index_snapshot_id+':')||!/^\d{1,8}$/.test(id.slice(37))))fail('INVALID_QUERY','Supply one index snapshot and 1–5 distinct exact document IDs.',400);
 const all=[];for(const id of v.document_ids)all.push(await resolveDocument(store,dir,v.index_snapshot_id,id));
 const {identity,source}=all[0],jobIdentity=store.job(v.index_snapshot_id)?.result?.identity;
 if(jobIdentity&&!same(jobIdentity,identity)||all.some(r=>!same(r.identity,identity)||r.identity.episode_scope!=='All Episodes'||r.source.sha256!==source.sha256))fail('IDENTITY_MISMATCH','Document batch references do not share one verified patient and index.');
 return {identity,source,entries:all.map(r=>r.entry)};
}

async function checkContext(p,identity){
 guard(p);const header=p.getByRole('link',{name:'Client Name',exact:true}),ep=p.getByRole('combobox',{name:'Header Episode',exact:true});
 if(await header.count()!==1||await ep.count()!==1)fail('IDENTITY_MISMATCH','Batch patient controls are missing or ambiguous.');
 const h=await header.innerText(),m=h.match(/^(.+?)\s*\((\d{1,12})\)/);
 if(!m||[...h.matchAll(/\((\d+)\)/g)].length!==1||!same({name:m[1],patid:m[2]},identity))fail('IDENTITY_MISMATCH','The patient changed before preview cleanup.');
 const selected=await ep.locator('option:checked').allTextContents();if(identity.episode_scope!=='All Episodes'||selected.length!==1||selected[0].trim()!=='All Episodes')fail('SCOPE_MISMATCH','All Episodes changed before preview cleanup.');
 guard(p);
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

// Only close the single successfully captured read-only preview owned by this request.
export async function closeVerifiedPreview(p,identity,entry,captured,worker){
 if(captured?.source_selection_verified!==true||captured.preview_identity_context_verified!==true||!same(captured.identity,identity)||captured.document?.document_id!==entry.document_id||captured.document?.metadata_fingerprint!==entry.metadata_fingerprint)fail('DOCUMENT_CLEANUP_UNVERIFIED','Only the verified preview captured by this request may be closed.');
 await checkContext(p,identity);
 const anchor=p.getByRole('button',{name:'Console Widget Viewer Undock Widget',exact:true});if(await anchor.count()!==1)fail('DOCUMENT_CLEANUP_UNVERIFIED','One owned Console viewer is required.');
 const viewer=anchor.locator('xpath=ancestor::*[.//button[normalize-space(.)="Open Record"] and .//button[normalize-space(.)="Close All"] and .//button[normalize-space(.)="Print"]][1]');
 const escaped=entry.document_type.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),content=viewer.getByRole('tabpanel',{name:new RegExp(`^${escaped}(?:\\s*[\\uE000-\\uF8FF]*)?$`)});
 if(await viewer.count()!==1||await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||await content.count()!==1||!await content.isVisible())fail('DOCUMENT_CLEANUP_UNVERIFIED','The owned preview is missing, changed or accompanied by another panel.');
 const pdf=captured.source_extraction?.method==='verified_paginated_pdf_preview',embedded=captured.source_extraction?.method==='verified_embedded_pdf',webnow=captured.source_extraction?.viewer_kind==='netsmart_contentapps';
 if(await content.evaluate(e=>e.isContentEditable)||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('DOCUMENT_CLEANUP_UNVERIFIED','An editable form prevents preview cleanup.');
 if(!pdf&&!embedded&&!webnow){const controls=await content.locator('*').evaluateAll(es=>({unsafe:es.length>4000||es.some(e=>!!e.getClientRects().length&&!['hidden','collapse'].includes(getComputedStyle(e).visibility)&&(e.isContentEditable||['IFRAME','FRAME'].includes(e.tagName)||e.matches('input,select,textarea')&&!e.disabled&&!e.readOnly))}));if(controls.unsafe)fail('DOCUMENT_CLEANUP_UNVERIFIED','An editable form, unverified frame or excessive structure prevents preview cleanup.');}
 const selection=async()=>{
  const panel=p.getByRole('tabpanel',{name:entry.category,exact:true});if(await panel.count()!==1)fail('DOCUMENT_CLEANUP_UNVERIFIED','The source category changed before cleanup.');
  const rows=await panel.locator('tr:not([role]),[role="row"]').evaluateAll(es=>es.filter(e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')).map(e=>({aria:e.getAttribute('aria-selected'),highlight:e.matches('.p-selectable-row.p-highlight'),cells:[...e.querySelectorAll('td:not([role]),[role="cell"]')].filter(c=>!!c.getClientRects().length&&!c.closest('[hidden],[aria-hidden="true"]')).map(c=>c.textContent.trim())})));
  const aria=rows.filter(r=>r.aria==='true'),high=rows.filter(r=>r.highlight),mode=captured.selection_evidence?.mode,chosen=mode==='aria-selected'?aria:mode==='pcnx-highlight'&&!rows.some(r=>r.aria!==null)?high:[];
  if(rows.some(r=>r.aria!==null&&!['true','false'].includes(r.aria))||chosen.length!==1||high.length>1||high.length===1&&high[0]!==chosen[0]||hash(JSON.stringify([entry.category,chosen[0].cells]))!==entry.metadata_fingerprint)fail('DOCUMENT_CLEANUP_UNVERIFIED','The captured source row is no longer uniquely selected.');
 };await selection();
 const close=viewer.getByRole('button',{name:'Close All',exact:true});if(await close.count()!==1||!await close.isEnabled())fail('DOCUMENT_CLEANUP_UNVERIFIED','One enabled owned preview close control is required.');
 const frames=content.locator('iframe,frame');let frame,pageControl,closeControl,imageFrame;
 const verifyEmbedded=()=>verifyEmbeddedPdf(content,async()=>{
  await checkContext(p,identity);await selection();const d=await content.evaluate(readPreview);
  if(await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||!await content.isVisible()||!await viewer.getByRole('button',{name:'Print',exact:true}).isEnabled()||await viewer.getByRole('progressbar').count()||d.busy||d.editable||d.readonly_controls||d.extraction.native_controls_total||d.extraction.iframe_count!==1||d.extraction.limit_exceeded||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('DOCUMENT_CLEANUP_UNVERIFIED','Embedded PDF scope or readiness changed before cleanup.');
  if(worker)await checkWorkerPreview(p,viewer,worker,frame,pageControl);
 },captured.preview_pdf,frame?.element);
 try{
 if(worker){
  closeControl=await close.elementHandle({timeout:1000});
  if(embedded||webnow){
   if(await frames.count()!==1)fail('DOCUMENT_CLEANUP_UNVERIFIED','Exactly one captured embedded preview is required.');
   frame={element:await frames.elementHandle({timeout:1000})};frame.src=await frame.element.getAttribute('src');
   if(webnow)imageFrame=await frame.element.contentFrame();
  }
  if(pdf)pageControl=await content.getByRole('spinbutton',{name:'Page',exact:true}).elementHandle({timeout:1000});
  if(!worker.owns()||webnow&&!imageFrame||!await opaqueShadowClear(p,imageFrame?{frameUrls:[p.url(),imageFrame.url()]}:undefined))fail('DOCUMENT_CLEANUP_UNVERIFIED','The captured preview could not be checked for inaccessible controls.');
 }
 await checkContext(p,identity);
 if(embedded&&!worker)await verifyEmbedded();
 if(webnow){
  const verify=async()=>{await checkContext(p,identity);await selection();const d=await content.evaluate(readPreview);if(await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||!await content.isVisible()||!await viewer.getByRole('button',{name:'Print',exact:true}).isEnabled()||await viewer.getByRole('progressbar').count()||d.busy||d.editable||d.readonly_controls||d.extraction.native_controls_total||d.extraction.iframe_count!==1||d.extraction.limit_exceeded)fail('DOCUMENT_CLEANUP_UNVERIFIED','Embedded image viewer changed before cleanup.');};
  await verifyWebnow(content,verify,captured);
 }
 if(captured.rendered_images&&!webnow){
  const verify=async()=>{await checkContext(p,identity);await selection();const d=await content.evaluate(readPreview);if(await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||!await content.isVisible()||!await viewer.getByRole('button',{name:'Print',exact:true}).isEnabled()||await viewer.getByRole('progressbar').count()||d.busy||d.editable||d.readonly_controls||d.extraction.iframe_count||d.extraction.limit_exceeded||hash(d.text)!==captured.text_sha256||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('DOCUMENT_CLEANUP_UNVERIFIED','Image preview scope or readiness changed before cleanup.');};
  await verifyLiveImages(content,verify,captured.rendered_images);
 }
 if(pdf){
  const ready=async()=>await content.count()===1&&await content.isVisible()&&await viewer.getByRole('button',{name:'Print',exact:true}).isEnabled()&&await viewer.getByRole('progressbar').count()===0;
  if(!await ready())fail('DOCUMENT_CLEANUP_UNVERIFIED','The verified PDF preview stopped being ready before cleanup.');
  const proof=await verifyCapturedPdfPreview({content,source:captured.source_extraction,inspect:locator=>locator.evaluate(readPreview)});
  if(proof?.verified!==true)fail('DOCUMENT_CLEANUP_UNVERIFIED','The final PDF page could not be verified before cleanup.');
  await checkContext(p,identity);await selection();if(!await ready()||await viewer.getByRole('tabpanel',{includeHidden:true}).count()!==1||await p.getByRole('button',{name:'Discard',exact:true}).isVisible())fail('DOCUMENT_CLEANUP_UNVERIFIED','The verified PDF preview stopped being ready before cleanup.');
 }
 if(worker){
  if(imageFrame&&await imageFrame.locator(`${blocked},${embeddedSelector},input:not(#current-page-display):visible,select:visible`).count())fail('DOCUMENT_CLEANUP_UNVERIFIED','The embedded image viewer contains an unverified field or frame.');
  await checkContext(p,identity);await selection();
  if(!embedded&&!webnow&&!pdf&&!captured.rendered_images){
   const d=await content.evaluate(readPreview);
   if(d.busy||d.editable||d.readonly_controls||d.extraction.iframe_count||d.extraction.limit_exceeded||hash(d.text)!==captured.text_sha256)fail('DOCUMENT_CLEANUP_UNVERIFIED','The captured text changed before cleanup.');
  }
  if(!embedded)await checkWorkerPreview(p,viewer,worker,frame,pageControl);
  if(!await close.evaluate((e,expected)=>e===expected,closeControl))fail('DOCUMENT_CLEANUP_UNVERIFIED','The verified preview close control changed.');
  if(embedded)await verifyEmbedded();
  if(!worker.owns())fail('DOCUMENT_CLEANUP_UNVERIFIED','The captured preview is no longer owned by this request.');
  await closeControl.click({timeout:5000});
 }else await close.click();
 await content.waitFor({state:'detached',timeout:5000});await checkContext(p,identity);
 if(await viewer.getByRole('tabpanel',{includeHidden:true}).count())fail('DOCUMENT_CLEANUP_UNVERIFIED','The preview did not close completely.');
 }finally{await Promise.allSettled([frame?.element,pageControl,closeControl].filter(Boolean).map(handle=>handle.dispose()));}
}

export async function captureDocumentBatch(store,dir,parentId,p,identity,resolved,update=()=>{},capture=captureDetail,worker){
 if(!uuid.test(parentId||'')||!same(identity,resolved?.identity)||identity.episode_scope!=='All Episodes'||identity.verified_in_chart_header!==true||resolved?.identity?.verified_in_chart_header!==true||!uuid.test(resolved?.source?.snapshot_id||'')||!Array.isArray(resolved.entries)||resolved.entries.length<1||resolved.entries.length>5||new Set(resolved.entries.map(e=>e.document_id)).size!==resolved.entries.length)fail('INVALID_QUERY','One pre-resolved verified document batch is required.',400);
 const checked=await resolveBatch(store,dir,{index_snapshot_id:resolved.source.snapshot_id,document_ids:resolved.entries.map(e=>e.document_id)});
 if(!same(checked.identity,identity)||checked.source.sha256!==resolved.source.sha256||checked.source.source_file!==resolved.source.source_file||JSON.stringify(checked.entries)!==JSON.stringify(resolved.entries))fail('SOURCE_CHANGED','The verified parent index changed after batch preflight.');
 await mkdir(dir,{recursive:true});const source=resolved.source,items=resolved.entries.map(e=>({document_id:e.document_id,category:e.category,document_type:e.document_type,state:'not_attempted',snapshot_id:null,failure_code:null,message:null,cleanup_state:'not_attempted'}));let stop_error=null;
 for(const [index,entry] of resolved.entries.entries()){
  const id=randomUUID(),started=new Date().toISOString(),item=items[index],filters={report:'patient-documents',action:'document',index_snapshot_id:source.snapshot_id,document_id:entry.document_id,programs:['ALL'],format:'json'};
  update(`Reading document ${index+1} of ${items.length}`);let captured;
  try{
   captured=await capture(p,identity,entry,update,{image_dir:dir,image_id:id,acceptCapture:worker?.acceptCapture});
   if(captured?.source_selection_verified!==true||captured.preview_identity_context_verified!==true||!same(captured.identity,identity)||captured.document?.document_id!==entry.document_id||captured.document?.metadata_fingerprint!==entry.metadata_fingerprint||!Array.isArray(captured.lines))fail('DOCUMENT_CAPTURE_UNVERIFIED','The child capture did not preserve its verified document reference.');
   const records=captured.rendered_images?.length??captured.lines.length,record_unit=captured.rendered_images?'rendered preview images':'visible document text lines',generated_at=new Date().toISOString(),data={action:'document',identity,identity_verified:true,document:captured,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,parent_snapshot_id:parentId,generated_at,changed_clinical_records:false},source_file=path.resolve(dir,id+'.json'),b=JSON.stringify(data,null,2),result={snapshot_id:id,action:'document',source_file,sha256:hash(b),identity,identity_verified:true,index_snapshot_id:source.snapshot_id,document_id:entry.document_id,parent_sha256:source.sha256,parent_snapshot_id:parentId,generated_at,records,record_unit,coverage:captured.coverage};
   await writeFile(source_file,b,{flag:'wx'});store.save({id,parent_snapshot_id:parentId,filters,state:'complete',created_at:started,finished_at:generated_at,attempts:1,message:'Verified read-only preview captured by document batch.',result});
   Object.assign(item,{state:'preview_captured',snapshot_id:id,generated_at,records,record_unit,sha256:result.sha256,cleanup_state:!worker&&index===items.length-1?'not_needed_final_item':'pending'});
  }catch(e){
   const error=safeError(e),finished_at=new Date().toISOString();store.save({id,parent_snapshot_id:parentId,filters,state:'failed',code:error.code,message:error.message,created_at:started,finished_at,attempts:1});
   const review_required=e?.worker_review_required===true||e?.preserve_viewer===true;
   if(review_required&&index===0)throw e;
   Object.assign(item,{state:'failed',snapshot_id:id,failure_code:error.code,message:error.message});stop_error={...error,phase:'capture',document_id:entry.document_id,...(review_required?{review_required}: {})};break;
  }
  if(item.cleanup_state==='pending')try{await closeVerifiedPreview(p,identity,entry,captured,worker);item.cleanup_state='closed';}catch(e){const error=safeError(e);item.cleanup_state='failed';item.cleanup_failure_code=error.code;stop_error={...error,phase:'cleanup',document_id:entry.document_id};break;}
 }
 const counts={requested:items.length,captured:items.filter(i=>i.state==='preview_captured').length,failed:items.filter(i=>i.state==='failed').length,not_attempted:items.filter(i=>i.state==='not_attempted').length};
 return {action:'documents',identity,identity_verified:true,index_snapshot_id:source.snapshot_id,parent_sha256:source.sha256,items,batch_status:stop_error?'partial':'complete',counts,records:items.length,stop_error,coverage:{single_browser_session:true,stop_on_first_failure:true,automatic_resume:false,parent_job_completion_means:'The bounded batch attempt finished; inspect batch_status and every item. It does not mean every document was captured.',completed_children_published_individually:true,preview_only:true,full_document_completeness:false,longitudinal_completeness:false,limitations:['Each preview retains its own source hash and capture time.','Failed and unattempted rows are not absent documents. Request exact remaining IDs to retry.','Metadata duplicates remain ambiguous; DOM references are not stable source record identifiers.','A captured preview is not a verified original document or a complete chart.']},generated_at:new Date().toISOString(),changed_clinical_records:false};
}
