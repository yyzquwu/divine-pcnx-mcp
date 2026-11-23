import {mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError,origin,HOME_URL,DOCUMENT_CHART_URL,DIALOG_SELECTOR,homeDomVerified,ownedSearchReceipt,rememberOwnedSearch,taskChoiceClear} from './report.mjs';
import {validateSageRequest as validateSage} from './sage-client-search.mjs';

export function guard(p){if(new URL(p.url()).origin!==origin)throw new ReportError('UNVERIFIED_ORIGIN','Document access stopped: the browser is not on the approved PCNX origin.',403);}
export const canon=s=>s.replace(/^0+(?=\d)/,'');
const suffix=s=>s.toUpperCase().match(/\b(JR|SR)\.?\s*$/)?.[1]||'';
const baseName=s=>s.replace(/\b(JR|SR)\.?\s*$/i,'').split(',').reverse().join(' ').toUpperCase().replace(/[^A-Z0-9]/g,'');
export const nameKey=s=>baseName(s)+suffix(s);
const searchNameMatches=(a,b)=>nameKey(a)===nameKey(b)||(!suffix(a)&&!!suffix(b)&&baseName(a)===baseName(b));
export function chartIdentityMatches(header,hit,v){
 const name=header.replace(/\s*\(\d+\).*$/,'');
 return canon(header.match(/\((\d+)\)/)?.[1]||'')===hit.patid&&nameKey(name)===nameKey(v.expected_name||hit.name)&&searchNameMatches(hit.name,name);
}
export function resolvePatient(candidates,v){
 const hits=candidates.filter(c=>v.patid?c.patid===canon(v.patid):nameKey(c.name)===nameKey(v.query));
 return hits.length===1&&(!v.expected_name||(v.patid?searchNameMatches(hits[0].name,v.expected_name):nameKey(hits[0].name)===nameKey(v.expected_name)))?hits[0]:null;
}
const workerDocumentActions=new Set(['discover','lookup','index','printout','profile','document','documents','loc','chart']);
export const isWorkerDocumentAction=action=>workerDocumentActions.has(action);
export const isDocumentAction=action=>action==='sage_lookup'||isWorkerDocumentAction(action);
export function validateDocuments(v){
 if(v?.action==='sage_lookup')return {report:'patient-documents',...(validateSage(v)),programs:['ALL'],format:'json'};
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['action','query','patid','form','start_date','end_date','expected_name','index_snapshot_id','document_id','document_ids','episode','loc_episode'].includes(k))||!isDocumentAction(v.action))throw new ReportError('INVALID_REQUEST','Use a supported document action.');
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
 let clock=Date.now();const mark=(key,message)=>{const now=Date.now();update(message,{[key]:Math.max(0,now-clock)});clock=now;};
 let parent,ownedSubmitId,formProof;
 if(v.action==='document'){
  parent=await (await import('./document-detail.mjs')).resolveDocument(store,dir,v.index_snapshot_id,v.document_id);
  v={...v,patid:parent.identity.patid,expected_name:parent.identity.name};
 }
 if(v.action==='documents'){
  parent=await (await import('./document-batch.mjs')).resolveBatch(store,dir,{index_snapshot_id:v.index_snapshot_id,document_ids:v.document_ids});
  v={...v,patid:parent.identity.patid,expected_name:parent.identity.name};
 }
 if(r.taskReviewOrigin?.serial)throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The existing document task requires review in its original window.',409),{worker_review_required:true});
 if(r.page&&!r.page.isClosed()){guard(r.page);await r.guardReportForm();}
 await r.open({interactive:false});guard(r.page);
 if((await r.status()).state!=='ready')throw new ReportError('SIGN_IN_REQUIRED','Complete normal PCNX verification.',409);
 await r.guardReportForm();
 mark('preflight_ms','Preparing a dedicated PCNX page');
 const task=await r.acquireTaskPage({documentTask:true}),p=task.page,ownedInputs=[],handles=[];
 let identity=null,chartSummary=null,preserveSurface=false,completedCapture,headerEpisode;
 const cleanupReview=()=>{
   preserveSurface=true;
   Object.assign(completedCapture,{review_required:true,cleanup_warning:'The document results were saved. Review the original task window before more work starts.'});
 };
 const review=()=>{
   preserveSurface=true;
   throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The original document page could not be verified for capture and was preserved for review.',409),{worker_review_required:true});
 };
 const acceptCapture=async(options={})=>{
   let clear;
   try{clear=await task.captureClear({ownedInputs,...options});}
   catch(e){if(e?.worker_review_required||e?.code==='SIGN_IN_REQUIRED')throw e;}
   if(!clear)review();
 };
 const acceptChart=(options={})=>acceptCapture({...options,requiredInputs:[headerEpisode.element,...(options.requiredInputs??[])]});
 const previewGuard={ownedInputs,acceptCapture:acceptChart,owns:()=>task.owns()&&[HOME_URL,DOCUMENT_CHART_URL].includes(p.url()),choicesClear:()=>task.choicesClear(ownedInputs)};
 const pin=async locator=>{
   const element=await locator.elementHandle({timeout:3000});handles.push(element);return element;
 };
 const rememberInput=async(locator,value)=>{
   const element=await pin(locator);
   ownedInputs.push({element,value});
   return element;
 };
 const fillSearch=async(search,value,globalSearch=true)=>{
   if(task.owns?.()===false)review();
   const previous=ownedInputs.findLast(field=>typeof field.value==='string');
   const element=await rememberInput(search,value);
   if(!previous&&(!await homeDomVerified(p)||r.page!==p||r.ctx!==p.context()))review();
   const retained=previous&&await previous.element.evaluate(e=>e.isConnected).catch(()=>false)?previous:null;
   if(!await element.evaluate((e,prior)=>e.isConnected&&(e.value===''||e===prior?.element&&e.value===prior.value),retained))review();
   await element.fill(value);
   if(globalSearch)await rememberOwnedSearch(p,element,value,'document');
 };
 const bindForm=async()=>{
   const process=p.getByRole('button',{name:'Process',exact:true}),visibleSubmit=p.locator('[id^="nxSubmitButton_"]:visible');
   await process.waitFor({state:'visible',timeout:25000});
   guard(p);
   if(await visibleSubmit.count()!==1||await process.count()!==1||await p.locator(DIALOG_SELECTOR).count())review();
   const submit=await pin(process),discardControl=p.getByRole('button',{name:'Discard',exact:true}).filter({visible:true});
   if(await discardControl.count()!==1)review();
   const discard=await pin(discardControl),href=p.url();
   if(!task.owns()||!await visibleSubmit.evaluate((e,expected)=>e===expected,submit)||!task.owns()||p.url()!==href)review();
   ownedSubmitId=await submit.getAttribute('id');formProof={submit,discard,href};
 };
 const rememberScope=async({chart_view,header},chartEpisode)=>{
   if(!ownedInputs.some(field=>field.element===chartEpisode))ownedInputs.push({element:chartEpisode,value:[chart_view.value],labels:[chart_view.label]});
   Object.assign(headerEpisode,{value:[header.value],labels:[header.label]});
   await acceptChart({requiredInputs:[chartEpisode]});
 };
 const locOptions={pinEpisode:pin,acceptScope:rememberScope};
 r.busy=true;
 try{
  mark('task_page_ms','Inspecting approved PCNX document controls');
  const discard=p.getByRole('button',{name:'Discard',exact:true});
  guard(p);if(p.url()!==HOME_URL||await discard.isVisible())throw new ReportError('FORM_OPEN','The owned document page did not open at an empty PCNX Home.',409);
  if(!await homeDomVerified(p)||!await taskChoiceClear(p))review();
  if(['lookup','index','profile','document','documents','loc','chart'].includes(v.action)||v.patid){
   const query=v.patid||v.query,search=p.getByRole('textbox',{name:'What can I help you find?',exact:true});
   if(await search.inputValue()!=='')review();
   await p.getByRole('row').filter({hasText:/\(\d+\)/}).first().waitFor({state:'hidden'});await fillSearch(search,query);
   const searchElement=ownedInputs.at(-1).element,assertSearch=async()=>{
    const searchReceipt=await ownedSearchReceipt(p);
    await acceptCapture({requiredInputs:[searchElement],searchReceipt});
    if(!searchReceipt||p.url()!==HOME_URL||!await search.evaluate((e,element)=>e===element,searchElement,{timeout:1000}).catch(()=>false))review();
   };
   await assertSearch();
   const resultPattern=v.patid?new RegExp(`\\(0*${canon(v.patid)}\\)`):/\(\d+\)/;
   await p.getByRole('row').filter({hasText:resultPattern}).first().waitFor({state:'visible',timeout:30000}).catch(()=>{});
   await assertSearch();
   const rr=await p.getByRole('row').allTextContents(),candidates=rr.filter(s=>/\(\d+\)/.test(s)).map(s=>({patid:canon(s.match(/\((\d+)\)/)[1]),source_patid:s.match(/\((\d+)\)/)[1],name:s.split('\n').map(s=>s.trim()).find(s=>/\(\d+\)/.test(s))?.replace(/\s*\(\d+\).*$/,''),source_text:s.replace(/\s+/g,' ').trim()}));
   await assertSearch();
   mark('patient_search_ms','Patient search completed');
   if(v.action!=='lookup'){
    const hit=resolvePatient(candidates,v);
    if(!hit){
     const data={action:'lookup',request:v,state:'needs_selection',candidates,identity_verified:false,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['No unique exact patient/name match. Review candidates and use a confirmed patient ID.']}},file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await mkdir(dir,{recursive:true});await assertSearch();await writeFile(file,b,{flag:'wx'});return completedCapture={snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),...data};
    }
    const target=hit.patid,row=p.getByRole('row').filter({hasText:new RegExp(`\\(0*${target}\\)`) });guard(p);await row.click();
    await p.getByRole('link',{name:'Client Name',exact:true}).filter({hasText:new RegExp(`\\(0*${target}\\)`)}).waitFor({state:'visible',timeout:15000});guard(p);
    const header=await p.getByRole('link',{name:'Client Name',exact:true}).innerText();
    if(!chartIdentityMatches(header,hit,v))throw new ReportError('IDENTITY_MISMATCH','Selected chart header did not match the requested patient.',409);
    const ep=p.getByRole('combobox',{name:'Header Episode',exact:true}),episodeControl=await rememberInput(ep,[]);
    headerEpisode=ownedInputs.at(-1);headerEpisode.value=await episodeControl.selectOption({label:'All Episodes'});headerEpisode.labels=['All Episodes'];
    const episode_scope=(await ep.locator('option:checked').innerText()).trim();if(episode_scope!=='All Episodes')throw new ReportError('SCOPE_MISMATCH','All Episodes was not retained.',409);
    identity={...hit,name:header.replace(/\s*\(\d+\).*$/,''),search_name:hit.name,header,episode_scope,verified_in_chart_header:true,...(v.expected_name?{expected_name:v.expected_name,expected_name_verified:true}:{})};
    await acceptChart();
    mark('chart_selection_ms','Opening read-only chart controls');
    if(['index','profile','document','documents','loc','chart'].includes(v.action)){const at=Date.now();guard(p);await (await import('./chart-navigation.mjs')).openDocumentChart(p,identity);const timing=await (await import('./chart-ready.mjs')).waitChartReady(p,identity);update('Reading chart evidence',{...timing,chart_navigation_ms:Math.max(0,Date.now()-at)});}
   }
   if(v.action==='chart'){
    const {captureChartBundle,saveChartBundle}=await import('./chart-bundle.mjs');
    const children=await captureChartBundle(p,identity,update,{loc_episode:v.loc_episode,acceptCapture:acceptChart,locOptions});
    return completedCapture=await saveChartBundle(store,dir,id,identity,children);
   }
   if(v.action==='documents'){
    const data=await (await import('./document-batch.mjs')).captureDocumentBatch(store,dir,id,p,identity,parent,update,undefined,previewGuard),file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);
    await mkdir(dir,{recursive:true});await writeFile(file,b,{flag:'wx'});
    completedCapture={snapshot_id:id,action:'documents',identity,identity_verified:true,batch_status:data.batch_status,records:data.items.length,coverage:data.coverage,generated_at:data.generated_at,source_file:file,sha256:createHash('sha256').update(b).digest('hex')};
    if(preserveSurface||data.stop_error?.review_required||data.stop_error?.phase==='cleanup')cleanupReview();
    return completedCapture;
   }
   if(v.action==='loc'){
    update('Reading patient ASAM records in the requested episode scope');
    await acceptChart();
    const chart_summary=await (await import('./chart-summary.mjs')).captureChartSummary(p,identity,{episode:v.episode},locOptions),data={action:'loc',identity,identity_verified:true,chart_summary,generated_at:new Date().toISOString(),changed_clinical_records:false};
    await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b,{flag:'wx'});
    return completedCapture={snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),action:'loc',identity,identity_verified:true,generated_at:data.generated_at,records:chart_summary.records,coverage:chart_summary.coverage};
   }
   if(['profile','document'].includes(v.action)){
    await acceptChart();
    update(v.action==='profile'?'Reading labeled patient information and all visible episodes':'Reading the selected chart document preview');
    const data={action:v.action,identity,identity_verified:true,...(v.action==='profile'?{profile:await (await import('./patient-profile.mjs')).captureProfile(p,identity)}:{document:await (await import('./document-detail.mjs')).captureDetail(p,identity,parent.entry,update,{image_dir:dir,image_id:id,acceptCapture:acceptChart}),index_snapshot_id:v.index_snapshot_id,document_id:v.document_id,parent_sha256:parent.source.sha256}),generated_at:new Date().toISOString(),changed_clinical_records:false};
    await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);if(v.action==='profile')await acceptChart();await writeFile(file,b,{flag:'wx'});
    const result={snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),action:v.action,identity,identity_verified:true,generated_at:data.generated_at,records:v.action==='profile'?data.profile.episodes.length:data.document.rendered_images?.length??data.document.lines.length,coverage:(data.profile||data.document).coverage};
    completedCapture=result;
    if(v.action==='document'){
     try{
      const {closeVerifiedPreview}=await import('./document-batch.mjs');
      await closeVerifiedPreview(p,identity,parent.entry,data.document,previewGuard);
     }catch{cleanupReview();}
    }
    return result;
   }
   if(v.action==='discover'&&v.patid&&!v.form){update('Reading patient-specific ASAM chart summary');chartSummary=await (await import('./chart-summary.mjs')).captureChartSummary(p,identity,{},locOptions);}
   const index=v.action==='index'?await (await import('./document-index.mjs')).captureIndex(p,identity,id,update):{};
   if(['lookup','index'].includes(v.action)){
    const data={action:v.action,url:p.url(),candidates,identity,identity_verified:!!identity,...index,controls:await p.locator('body').ariaSnapshot(),generated_at:new Date().toISOString(),changed_clinical_records:false};
    await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await (identity?acceptChart():assertSearch());await writeFile(file,b,{flag:'wx'});
    return completedCapture={snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),url:data.url,generated_at:data.generated_at,candidates,identity,identity_verified:data.identity_verified,records:data.entries?.length,coverage:data.coverage||{longitudinal_completeness:false,limitations:['Search candidates only; no chart selected. Search completeness is not established.']}};
   }
  }
  if(v.form){
   await fillSearch(p.getByRole('textbox',{name:'What can I help you find?',exact:true}),v.form);
   const row=p.getByRole('row').filter({has:p.getByRole('button',{name:`Undock ${v.form}`,exact:true})});
   guard(p);if(!task.owns()||await discard.isVisible()||await p.locator(`${DIALOG_SELECTOR},[id^="nxSubmitButton_"]:visible`).count())review();
   await row.getByText(v.form,{exact:true}).click();await bindForm();
   if(v.patid&&await p.getByRole('textbox',{name:'Select Client',exact:true}).isVisible()){
    const field=p.getByRole('textbox',{name:'Select Client',exact:true});guard(p);await fillSearch(field,v.patid,false);
    const hit=p.getByRole('row').filter({hasText:new RegExp(`\\(0*${canon(v.patid)}\\)`)});await hit.first().waitFor({state:'visible'});
    if(await hit.count()!==1)throw new ReportError('PATIENT_AMBIGUOUS','Patient ID is not unique in the live selection.',409);
    guard(p);await hit.click();await p.getByRole('button',{name:'OK',exact:true}).click();await p.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});
   }
   if(v.action==='discover'&&identity){
    const patient=p.getByRole('textbox',{name:v.form==='Patient Medications Printout'?'Patient Name (PATID) search':'PATID search',exact:true});
    if(await patient.isVisible()){
     const value=await patient.inputValue(),match=value.match(/^(.*?)\s*\((\d+)\)\s*$/);
     if(value&&(!match||canon(match[2])!==identity.patid||!searchNameMatches(match[1],identity.name)))review();
     if(value)await rememberInput(patient,value);
    }
   }
  }
  if(v.action==='printout'){
   const {printout}=await import('./document-printout.mjs');let data;
   try{data=await printout(r,v,id,dir,identity,update,rememberInput,{pinInput:pin,acceptCapture:requiredInputs=>acceptCapture({ownedSubmitId,ownedForm:v.form,formProof,requiredInputs})});}
   catch(e){
    if(!e?.worker_review_required||e.verifiedPrintout?.document_identity_verified!==true||e.verifiedPrintout?.document_dates_verified!==true)throw e;
    data=e.verifiedPrintout;preserveSurface=true;
   }
   const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await writeFile(file,b,{flag:'wx'});
   completedCapture={snapshot_id:id,source_file:file,sha256:createHash('sha256').update(b).digest('hex'),identity,pdf:data.pdf,pages:data.pages.length,document_count:data.documents.length,document_identity_verified:data.document_identity_verified,document_dates_verified:data.document_dates_verified,generated_at:data.generated_at,coverage:data.coverage};
   if(preserveSurface)cleanupReview();
   return completedCapture;
  }
  const acceptDiscovery=()=>v.form?acceptCapture({ownedSubmitId,ownedForm:v.form,formProof}):identity?acceptChart():acceptCapture();
  await acceptDiscovery();const data={url:p.url(),form:v.form||null,identity,...(chartSummary?{chart_summary:chartSummary}:{}),controls:await p.locator('body').ariaSnapshot(),generated_at:new Date().toISOString(),changed_clinical_records:false};
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.json`),b=JSON.stringify(data,null,2);await acceptDiscovery();await writeFile(file,b,{flag:'wx'});
  return completedCapture={source_file:file,sha256:createHash('sha256').update(b).digest('hex'),url:data.url,generated_at:data.generated_at,identity,form:data.form,...(chartSummary?{chart_summary:chartSummary}:{})};
 }catch(e){
  if(e.preserve_viewer)preserveSurface=true;
  // A detached/redirected owned page must not hide the operation's original error.
  try{guard(p);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,`${id}.failure.json`),JSON.stringify({url:p.url(),controls:await p.locator('body').ariaSnapshot(),error:String(e.message),...(e.document_diagnostics?{document_diagnostics:e.document_diagnostics}:{}),generated_at:new Date().toISOString()},null,2));}catch{}
  throw e;
 }finally{
  try{await task.release({ownedSubmitId,ownedForm:v.form,formProof,ownedInputs,preserveSurface,completedPrintout:completedCapture?.document_identity_verified===true&&completedCapture?.document_dates_verified===true});}
  catch(e){if(!completedCapture||!e?.worker_review_required)throw e;cleanupReview();}
  finally{r.busy=false;await Promise.allSettled(handles.map(element=>element.dispose()));}
 }
}
