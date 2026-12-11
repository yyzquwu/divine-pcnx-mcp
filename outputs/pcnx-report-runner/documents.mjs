import {mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError,origin} from './report.mjs';
import {reportCode,reportSurface} from './report-diagnostics.mjs';
import {validateSageRequest as validateSage} from './sage-client-search.mjs';

export function guard(p){if(new URL(p.url()).origin!==origin)throw new ReportError('UNVERIFIED_ORIGIN','Document access stopped: the browser is not on the approved PCNX origin.',403);}
export const canon=s=>s.replace(/^0+(?=\d)/,'');
const suffix=s=>s.toUpperCase().match(/\b(JR|SR)\.?\s*$/)?.[1]||'';
// Name keys fold letters, never delete them (DEFECT-DOCS-01, Dec 3 2026): accents come off Latin letters (NFKD), Latin
// letters with no decomposition fold by FOLD (Ø→O, ß→SS, Æ→AE …), letters of other scripts are kept with their marks.
// Every ASCII name keeps exactly the key it had, and the key is a pure function of the name.
const FOLD={Ø:'O',Ł:'L',Đ:'D',Ð:'D',Æ:'AE',Œ:'OE',Þ:'TH',ẞ:'SS'};
const fold=s=>s.toUpperCase().normalize('NFKD').toUpperCase().replace(/[ØŁĐÐÆŒÞẞ]/g,c=>FOLD[c]).replace(/(^|[^\p{L}\p{M}]|[A-Z])\p{M}+/gu,'$1').replace(/[^\p{L}\p{M}0-9]/gu,'');
const baseName=s=>fold(s.replace(/\b(JR|SR)\.?\s*$/i,'').split(',').reverse().join(' '));
export const nameKey=s=>baseName(s)+suffix(s);
// A name that identity rests on must contain a letter: a name-only request or an expected name with no letter matches
// nobody. A request by chart number with no expected name is anchored by the number and is decided as before.
const lettered=s=>/\p{L}/u.test(baseName(s));
const searchNameMatches=(a,b)=>nameKey(a)===nameKey(b)||(!suffix(a)&&!!suffix(b)&&baseName(a)===baseName(b));
// A chart header must show exactly one chart number, the rule parseProfile, captureIndex, batch cleanup and the ASAM capture
// already apply (DEFECT-DOCS-02, Dec 3 2026).
export function chartIdentityMatches(header,hit,v){
 const name=header.replace(/\s*\(\d+\).*$/,'');
 return [...header.matchAll(/\((\d+)\)/g)].length===1&&canon(header.match(/\((\d+)\)/)?.[1]||'')===hit.patid&&(!v.expected_name||lettered(v.expected_name))&&nameKey(name)===nameKey(v.expected_name||hit.name)&&searchNameMatches(hit.name,name);
}
export function resolvePatient(candidates,v){
 const hits=candidates.filter(c=>v.patid?c.patid===canon(v.patid):lettered(v.query)&&nameKey(c.name)===nameKey(v.query));
 return hits.length===1&&(!v.expected_name||(lettered(v.expected_name)&&(v.patid?searchNameMatches(hits[0].name,v.expected_name):nameKey(hits[0].name)===nameKey(v.expected_name))))?hits[0]:null;
}
// The patient-documents actions this version runs (DEFECT-WORKERS-05, Dec 5 2026): submit validation (below) and dispatch
// (Queue.execute, queue.mjs) both read this one list. sage_lookup is validated by sage-client-search.mjs.
export const DOCUMENT_ACTIONS=Object.freeze(['discover','lookup','index','printout','profile','document','documents','loc','chart','sage_lookup']);
export function validateDocuments(v){
 if(v?.action==='sage_lookup')return {report:'patient-documents',...(validateSage(v)),programs:['ALL'],format:'json'};
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['action','query','patid','form','start_date','end_date','expected_name','index_snapshot_id','document_id','document_ids','episode','loc_episode'].includes(k))||!DOCUMENT_ACTIONS.includes(v.action))throw new ReportError('INVALID_REQUEST','Use a supported document action.');
 const allowed={discover:['action','form','patid','expected_name'],lookup:['action','query'],index:['action','patid','query','expected_name'],profile:['action','patid','query','expected_name'],loc:['action','patid','query','expected_name','episode'],chart:['action','patid','query','expected_name','loc_episode'],document:['action','index_snapshot_id','document_id'],documents:['action','index_snapshot_id','document_ids'],printout:['action','patid','form','start_date','end_date','expected_name']};if(Object.keys(v).some(k=>!allowed[v.action].includes(k)))throw new ReportError('INVALID_REQUEST','Unsupported fields for this document action.');
 if(v.form!==undefined&&!['Progress Note Printout','Patient Medications Printout'].includes(v.form))throw new ReportError('INVALID_REQUEST','Unsupported printout.');
 if((v.action==='lookup'||v.query!==undefined)&&(typeof v.query!=='string'||v.query.trim().length<2||v.query.length>100||/[\r\n\0]/.test(v.query)))throw new ReportError('INVALID_REQUEST','Supply a patient ID or name of 2 to 100 characters.');
 if(v.patid!==undefined&&(typeof v.patid!=='string'||!/^\d{1,12}$/.test(v.patid)))throw new ReportError('INVALID_REQUEST','Invalid patient ID.');
 if(['index','profile','loc','chart'].includes(v.action)&&Boolean(v.patid)===Boolean(v.query))throw new ReportError('INVALID_REQUEST','Supply exactly one patient ID or full name.');
 if(v.action==='document'&&(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.index_snapshot_id||'')||typeof v.document_id!=='string'||!v.document_id.startsWith(v.index_snapshot_id+':')||!/^\d{1,8}$/.test(v.document_id.slice(37))))throw new ReportError('INVALID_REQUEST','Supply the index snapshot ID and its exact document_id.');
 if(v.action==='documents'&&(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.index_snapshot_id||'')||!Array.isArray(v.document_ids)||!v.document_ids.length||v.document_ids.length>5||new Set(v.document_ids).size!==v.document_ids.length||v.document_ids.some(id=>typeof id!=='string'||!id.startsWith(v.index_snapshot_id+':')||!/^\d{1,8}$/.test(id.slice(37)))))throw new ReportError('INVALID_REQUEST','Supply one index snapshot and 1–5 distinct exact document_ids from it.');
 if(v.action==='printout'&&!v.patid)throw new ReportError('INVALID_REQUEST','Supply the exact numeric patient ID.');
 if(v.expected_name!==undefined&&(typeof v.expected_name!=='string'||!v.expected_name.trim()||v.expected_name.length>150))throw new ReportError('INVALID_REQUEST','Invalid expected name.');
 for(const k of ['episode','loc_episode'])if(v[k]!==undefined&&(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250))throw new ReportError('INVALID_REQUEST','Supply an exact observed episode label or value.');
 if(v.action==='printout'){
  if(!v.form)throw new ReportError('INVALID_REQUEST','Choose a supported printout.');
  for(const k of ['start_date','end_date'])if(typeof v[k]!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v[k])||!Number.isFinite(Date.parse(v[k]))||new Date(v[k]).toISOString().slice(0,10)!==v[k])throw new ReportError('INVALID_DATE','Use valid YYYY-MM-DD printout dates.');
  if(v.start_date>v.end_date||Date.parse(v.end_date)-Date.parse(v.start_date)>365*86400000)throw new ReportError('INVALID_RANGE','Printout dates must span at most 366 inclusive days.');
 }
 return {report:'patient-documents',...v,programs:['ALL'],format:'json'};
}
export async function documents(r,v,id,dir,update,store){
 if(v.action==='sage_lookup')return (await import('./sage-client-search.mjs')).sageClientLookup(r,v,id,dir,update);
 let clock=Date.now();const mark=(key,message,extra)=>{const now=Date.now();update(message,{...extra,[key]:Math.max(0,now-clock)});clock=now;};
 let parent,ownedSubmitId,ownedSearch,ownedPdfPage;
 if(v.action==='document'){
  parent=await (await import('./document-detail.mjs')).resolveDocument(store,dir,v.index_snapshot_id,v.document_id);
  v={...v,patid:parent.identity.patid,expected_name:parent.identity.name};
 }
 if(v.action==='documents'){
  parent=await (await import('./document-batch.mjs')).resolveBatch(store,dir,{index_snapshot_id:v.index_snapshot_id,document_ids:v.document_ids});
  v={...v,patid:parent.identity.patid,expected_name:parent.identity.name};
 }
 // Dec 8 2026: these checks run before the task opens or touches anything; on the main runner a surface they meet is the
 // main window's, so the queue waits under the review hold instead of failing (mainSurface, as Runner.run does).
 try{
 if(r.page&&!r.page.isClosed()){guard(r.page);await r.guardReportForm();}
 await r.open({interactive:false});guard(r.page);
 if((await r.status()).state!=='ready')throw new ReportError('SIGN_IN_REQUIRED','Complete normal PCNX verification.',409);
 await r.guardReportForm();
 }catch(e){throw await preOpenError(r,e);}
 mark('preflight_ms','Preparing a dedicated PCNX page');
 // Dec 8 2026: a lookup (search only, no chart) asks for the worker window's own page (Runner.acquireTaskPage ownPage).
 const task=await r.acquireTaskPage(v.action==='lookup'&&!v.form&&!v.patid?{readOnly:!v.form,ownPage:true}:{readOnly:!v.form}),p=task.page;let identity=null,chartSummary=null;
 r.busy=true;
 try{
  mark('task_page_ms','Inspecting approved PCNX document controls',task.ownPage===true?{task_own_page:true}:undefined);
  const discard=p.getByRole('button',{name:'Discard',exact:true});
  guard(p);if(!p.url().endsWith('/home')||await discard.isVisible())throw new ReportError('FORM_OPEN','The owned document page did not open at an empty PCNX Home.',409);
  if(['lookup','index','profile','document','documents','loc','chart'].includes(v.action)||v.patid){
   const query=v.patid||v.query,search=p.getByRole('textbox',{name:'What can I help you find?',exact:true});await search.fill('');
   await p.getByRole('row').filter({hasText:/\(\d+\)/}).first().waitFor({state:'hidden'});await search.fill(query);ownedSearch=query;
   const resultPattern=v.patid?new RegExp(`\\(0*${canon(v.patid)}\\)`):/\(\d+\)/;
   await p.getByRole('row').filter({hasText:resultPattern}).first().waitFor({state:'visible',timeout:30000}).catch(()=>{});
   guard(p);if(await search.inputValue()!==query)throw new ReportError('SEARCH_CHANGED','Patient search changed before results were captured.',409);
   const rr=await p.getByRole('row').allTextContents(),candidates=rr.filter(s=>/\(\d+\)/.test(s)).map(s=>({patid:canon(s.match(/\((\d+)\)/)[1]),source_patid:s.match(/\((\d+)\)/)[1],name:s.split('\n').map(s=>s.trim()).find(s=>/\(\d+\)/.test(s))?.replace(/\s*\(\d+\).*$/,''),source_text:s.replace(/\s+/g,' ').trim()}));
   mark('patient_search_ms','Patient search completed');
   if(v.action!=='lookup'){
    const hit=resolvePatient(candidates,v);
    if(!hit){
     const data={action:'lookup',request:v,state:'needs_selection',candidates,identity_verified:false,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['No unique exact patient/name match. Review candidates and use a confirmed patient ID.']}},file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await mkdir(dir,{recursive:true});await writeFile(file,b);return {snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),...data};
    }
    const target=hit.patid,row=p.getByRole('row').filter({hasText:new RegExp(`\\(0*${target}\\)`) });guard(p);await row.click();
    await p.getByRole('link',{name:'Client Name',exact:true}).filter({hasText:new RegExp(`\\(0*${target}\\)`)}).waitFor({state:'visible',timeout:15000});guard(p);
    const header=await p.getByRole('link',{name:'Client Name',exact:true}).innerText();
    if(!chartIdentityMatches(header,hit,v))throw new ReportError('IDENTITY_MISMATCH','Selected chart header did not match the requested patient.',409);
    const ep=p.getByRole('combobox',{name:'Header Episode',exact:true});await ep.selectOption({label:'All Episodes'});
    const episode_scope=(await ep.locator('option:checked').innerText()).trim();if(episode_scope!=='All Episodes')throw new ReportError('SCOPE_MISMATCH','All Episodes was not retained.',409);
    identity={...hit,name:header.replace(/\s*\(\d+\).*$/,''),search_name:hit.name,header,episode_scope,verified_in_chart_header:true,...(v.expected_name?{expected_name:v.expected_name,expected_name_verified:true}:{})};
    mark('chart_selection_ms','Opening read-only chart controls');
    if(['index','profile','document','documents','loc','chart'].includes(v.action)){const at=Date.now();guard(p);await (await import('./chart-navigation.mjs')).openDocumentChart(p,identity);const timing=await (await import('./chart-ready.mjs')).waitChartReady(p,identity);update('Reading chart evidence',{...timing,chart_navigation_ms:Math.max(0,Date.now()-at)});}
   }
   if(v.action==='chart'){
    const {captureChartBundle,saveChartBundle}=await import('./chart-bundle.mjs');
    const children=await captureChartBundle(p,identity,update,{loc_episode:v.loc_episode});
    return await saveChartBundle(store,dir,id,identity,children);
   }
   if(v.action==='documents'){
    // Dec 11 2026: the batch leaves its final verified preview open; when that is a paginated PDF, its page is handed to the
    // release (ownedPdfPage) so the preview's own Page box is not taken for an edited field. Only a complete batch whose final
    // item was captured and re-verified (final_preview_verified) names a page; any other outcome releases exactly as before.
    const {captureDetail}=await import('./document-detail.mjs'),{ownedPdfPreviewPage}=await import('./document-viewer.mjs');let lastCapture=null;
    const data=await (await import('./document-batch.mjs')).captureDocumentBatch(store,dir,id,p,identity,parent,update,async(...a)=>lastCapture=await captureDetail(...a)),file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);
    const final=data.items.at(-1);if(data.batch_status==='complete'&&final?.state==='preview_captured'&&final.final_preview_verified===true)ownedPdfPage=ownedPdfPreviewPage(lastCapture);
    await mkdir(dir,{recursive:true});await writeFile(file,b,{flag:'wx'});
    return {snapshot_id:id,action:'documents',identity,identity_verified:true,batch_status:data.batch_status,records:data.items.length,coverage:data.coverage,generated_at:data.generated_at,source_file:file,sha256:createHash('sha256').update(b).digest('hex')};
   }
   if(v.action==='loc'){
    update('Reading patient ASAM records in the requested episode scope');
    const chart_summary=await (await import('./chart-summary.mjs')).captureChartSummary(p,identity,{episode:v.episode}),data={action:'loc',identity,identity_verified:true,chart_summary,generated_at:new Date().toISOString(),changed_clinical_records:false};
    await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b);
    return {snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),action:'loc',identity,identity_verified:true,generated_at:data.generated_at,records:chart_summary.records,coverage:chart_summary.coverage};
   }
   if(['profile','document'].includes(v.action)){
    update(v.action==='profile'?'Reading labeled patient information and all visible episodes':'Reading the selected chart document preview');
    const data={action:v.action,identity,identity_verified:true,...(v.action==='profile'?{profile:await (await import('./patient-profile.mjs')).captureProfile(p,identity)}:{document:await (await import('./document-detail.mjs')).captureDetail(p,identity,parent.entry,update,{image_dir:dir,image_id:id}),index_snapshot_id:v.index_snapshot_id,document_id:v.document_id,parent_sha256:parent.source.sha256}),generated_at:new Date().toISOString(),changed_clinical_records:false};
    // Dec 11 2026: a single document read also leaves its verified preview open (see the documents batch above).
    if(v.action==='document')ownedPdfPage=(await import('./document-viewer.mjs')).ownedPdfPreviewPage(data.document);
    await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b);
    return {snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),action:v.action,identity,identity_verified:true,generated_at:data.generated_at,records:v.action==='profile'?data.profile.episodes.length:data.document.rendered_images?.length??data.document.lines.length,coverage:(data.profile||data.document).coverage};
   }
   if(v.action==='discover'&&v.patid&&!v.form){update('Reading patient-specific ASAM chart summary');chartSummary=await (await import('./chart-summary.mjs')).captureChartSummary(p,identity);}
   const index=v.action==='index'?await (await import('./document-index.mjs')).captureIndex(p,identity,id,update):{};
   const data={action:v.action,url:p.url(),candidates,identity,identity_verified:!!identity,...index,controls:await p.locator('body').ariaSnapshot(),generated_at:new Date().toISOString(),changed_clinical_records:false};
   await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b);
   if(['lookup','index'].includes(v.action))return {snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),url:data.url,generated_at:data.generated_at,candidates,identity,identity_verified:data.identity_verified,records:data.entries?.length,coverage:data.coverage||{longitudinal_completeness:false,limitations:['Search candidates only; no chart selected. Search completeness is not established.']}};
  }
  if(v.form){
   await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).fill(v.form);
   const row=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${v.form}`,exact:true})});
   guard(p);await row.getByText(v.form,{exact:true}).click();await p.getByRole('button',{name:'Process',exact:true}).waitFor({state:'visible',timeout:25000});
   const submits=await p.locator('[id^="nxSubmitButton_"]:visible').evaluateAll(es=>es.map(e=>e.id));if(submits.length===1)ownedSubmitId=submits[0];
   if(v.patid&&await p.getByRole('textbox',{name:'Select Client',exact:true}).isVisible()){
    const field=p.getByRole('textbox',{name:'Select Client',exact:true});guard(p);await field.fill(v.patid);
    const hit=p.getByRole('row').filter({hasText:new RegExp(`\\(0*${canon(v.patid)}\\)`)});await hit.first().waitFor({state:'visible'});
    if(await hit.count()!==1)throw new ReportError('PATIENT_AMBIGUOUS','Patient ID is not unique in the live selection.',409);
    guard(p);await hit.click();await p.getByRole('button',{name:'OK',exact:true}).click();await p.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});
   }
  }
  if(v.action==='printout'){
   const data=await (await import('./document-printout.mjs')).printout(r,v,id,dir,identity,update),file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b);
   return {snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),identity,pdf:data.pdf,pages:data.pages.length,document_count:data.documents.length,document_identity_verified:data.document_identity_verified,clipped_headings_accepted:data.verification?.clipped_headings_accepted??0,document_dates_verified:data.document_dates_verified,generated_at:data.generated_at,coverage:data.coverage};
  }
  guard(p);const data={url:p.url(),form:v.form||null,identity,...(chartSummary?{chart_summary:chartSummary}:{}),controls:await p.locator('body').ariaSnapshot(),generated_at:new Date().toISOString(),changed_clinical_records:false};
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b);
  if(v.form&&await discard.isVisible()){guard(p);await discard.click();await p.waitForURL(`${origin}/#/home`);}
  return {source_file:file,sha256:createHash('sha256').update(b).digest('hex'),url:data.url,generated_at:data.generated_at,identity,form:data.form,...(chartSummary?{chart_summary:chartSummary}:{})};
 }catch(e){
  // A detached/redirected owned page must not hide the operation's original error.
  try{await mkdir(dir,{recursive:true});await writeFile(path.join(dir,`${id}.failure.json`),JSON.stringify({code:reportCode(e.code),surface:await reportSurface(p),...(e.document_diagnostics?{document_diagnostics:e.document_diagnostics}:{}),generated_at:new Date().toISOString()},null,2));}catch{}
  throw e;
 }finally{try{
  const cleared=task.ownPage===true&&ownedSearch!==undefined?await clearOwnSearch(p):true;
  await task.release({ownedSubmitId,ownedForm:v.form,ownedSearch,ownedPdfPage});
  if(!cleared)throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The patient search could not be cleared from the worker window. Its original window was preserved for review.',409),{worker_review_required:true});
 }finally{r.busy=false;}}
}
// Dec 8 2026 (own page): the window's own page stays open after a lookup, so the search text the task typed is cleared the
// way the task clears it before typing (empty the same box, then wait for the result rows to hide). The only page action the
// own page adds. False when either step fails: release still runs its review (which finds any text left), and the caller then
// fails the job for review so the window is kept, never parked or closed.
async function clearOwnSearch(p){
 try{guard(p);await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).fill('');await p.getByRole('row').filter({hasText:/\(\d+\)/}).first().waitFor({state:'hidden'});return true;}catch{return false;}
}
// Dec 8 2026: an error met before the task opened anything. On the main runner a main-window surface code is marked
// (hold-policy.mjs mainSurface; loaded lazily: hold-policy imports queue.mjs, which imports this module); a pool window's
// error is returned unchanged. Never replaces the error.
async function preOpenError(r,e){
 if(r?.preserveTaskReview)return e;
 try{return (await import('./hold-policy.mjs')).mainSurface(e);}catch{return e;}
}
