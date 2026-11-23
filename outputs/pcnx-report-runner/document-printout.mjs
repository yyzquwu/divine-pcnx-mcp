import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {guard,canon,nameKey} from './documents.mjs';
import {ReportError,provider,dateText,openExportDialog,HOME_BLOCKERS} from './report.mjs';
export {openExportDialog} from './report.mjs';
import {pdfPython} from './document-pdf.mjs';
import {setInquiryDates} from './inquiry.mjs';
import {viewerOrigin,viewerUrl,watchReportViewer} from './report-viewer-proof.mjs';

const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
export function verifyPrintout(pages,v,identity){
 const text=pages.map(p=>p.text).join('\n'),rx=/Parameters Selected:\s*Patient:\s*([^\n]*?)\s*\((\d+)\),\s*Date Range:\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/g,params=[...text.matchAll(rx)];
 const ids=[...text.matchAll(/Patient Name \(PATID\):[\s\S]{0,100}?\((\d+)\)/g)].map(m=>canon(m[1]));
 const providers=[...text.matchAll(/Provider:\s*([^\n]+)/g)].map(m=>m[1].trim());
 const identity_ok=params.length>0&&params.every(m=>canon(m[2])===identity.patid&&nameKey(m[1])===nameKey(identity.name))&&ids.length>0&&ids.every(p=>p===identity.patid)&&providers.length>0&&providers.every(s=>s===provider)&&text.includes(v.form.toUpperCase());
 const ranges_ok=params.length>0&&params.every(m=>iso(m[3])===v.start_date&&iso(m[4])===v.end_date);
 const field=v.form==='Progress Note Printout'?'Date of Service':'Medication Review Date',dates=[...text.matchAll(new RegExp(`${field}:\\s*(\\d{1,2}/\\d{1,2}/\\d{4})`,'g'))].map(m=>iso(m[1]));
 return {identity_ok,dates_ok:ranges_ok&&dates.length>0&&dates.every(d=>d>=v.start_date&&d<=v.end_date),date_field:field,document_dates:[...new Set(dates)],parameters_verified:ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text)};
}
export function describePrintout(pages,form,sha){
 const field=form==='Progress Note Printout'?'Date of Service':'Medication Review Date',starts=pages.map((p,i)=>new RegExp(`${field}:\\s*\\d{1,2}/\\d{1,2}/\\d{4}`).test(p.text)?i:-1).filter(i=>i>=0);
 return starts.map((i,k)=>{const end=starts[k+1]??pages.length,text=pages.slice(i,end).map(p=>p.text).join('\n'),value=label=>text.match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null,ds=value(field)?.match(/\d{1,2}\/\d{1,2}\/\d{4}/)?.[0],sig=text.match(/Final - Electronically Signed:\s*(\d{2}\/\d{2}\/\d{4});\s*([^\n]+)\s*Date\/Time:\s*([^\n]+)/);
  return {document_ref:`${sha}:p${i+1}-${end}`,source_record_id:null,document_type:form,first_page:i+1,last_page:end,service_date:field==='Date of Service'&&ds?iso(ds):null,document_date:ds?iso(ds):null,date_basis:field,site:value(form==='Progress Note Printout'?'Program':'Program Completing Form'),episode:null,service_type:value('Service Type'),note_type:value('Note Type'),service_start_time:value('Service Start Time'),service_end_time:value('Service End Time'),provider_name:value('Provider Name'),status:sig?'Final':/Draft - Electronically Signed:\s*\d{2}\//.test(text)?'Draft':null,finalized_date:sig?iso(sig[1]):null,finalized_time:sig?.[2].trim()||null,finalized_by:sig?.[3].trim()||null};
 });
}
// Page reads include only the documents covering those PDF pages, including continuations.
export function pagePrintoutMetadata(d,{limit=50,offset=0}={}){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 if(!Array.isArray(d?.pages)||d.documents!==undefined&&!Array.isArray(d.documents))throw new ReportError('SOURCE_CHANGED','Saved printout page metadata is invalid.',409);
 const derived=d.documents===undefined;
 if(derived&&(!['Progress Note Printout','Patient Medications Printout'].includes(d.form)||!/^([a-f0-9]{64})$/.test(d.pdf?.sha256||'')))throw new ReportError('SOURCE_CHANGED','Legacy printout provenance is incomplete.',409);
 const docs=derived?describePrintout(d.pages,d.form,d.pdf.sha256):d.documents;
 let end=0;
 for(const m of docs){
  if(!m||!Number.isInteger(m.first_page)||!Number.isInteger(m.last_page)||m.first_page<=end||m.last_page<m.first_page||m.last_page>d.pages.length)throw new ReportError('SOURCE_CHANGED','Saved printout metadata has invalid or overlapping page references.',409);
  end=m.last_page;
 }
 const first=offset<d.pages.length?offset+1:null,last=first===null?null:Math.min(d.pages.length,offset+limit);
 const fields=['document_ref','source_record_id','document_type','first_page','last_page','service_date','document_date','date_basis','site','episode','service_type','note_type','service_start_time','service_end_time','provider_name','status','finalized_date','finalized_time','finalized_by'];
 const documents=first===null?[]:docs.filter(m=>m.first_page<=last&&m.last_page>=first).map(m=>{
  const out={},truncated=[];
  for(const k of fields)if(Object.hasOwn(m,k)){
   const v=m[k];
   if(v!==null&&!['string','number','boolean'].includes(typeof v))throw new ReportError('SOURCE_CHANGED','Saved printout metadata contains an unsupported field value.',409);
   out[k]=typeof v==='string'&&v.length>500?(truncated.push(k),v.slice(0,500)):v;
  }
  return {...out,...(truncated.length?{truncated_fields:truncated}:{})};
 });
 return {documents_total:docs.length,documents,document_metadata_scope:{unit:'PDF pages',first_page:first,last_page:last,overlapping_documents:documents.length,derived,metadata_values_truncated:documents.some(m=>m.truncated_fields),limitations:['Metadata describes documents overlapping the returned PDF pages; page ranges refer to the original saved PDF.']}};
}
export async function openPrintoutViewer(p,{timeout=120000,element,viewerGuard=watchReportViewer({page:p,ctx:p.context()},p,'patient-documents',HOME_BLOCKERS)}={}){
 const process=element??await p.getByRole('button',{name:'Process',exact:true}).elementHandle({timeout:5000});
 const popup=p.waitForEvent('popup',{timeout});popup.catch(()=>{});
 const unverified=()=>new ReportError('WORKER_REVIEW_REQUIRED','The printout Process activation and its original viewer require review.',409);
 try{
  if(!await viewerGuard.process(process))throw unverified();
  const viewer=await viewerGuard.wait(popup);
  if(!viewerGuard.ownsPopup(viewer))throw unverified();
  return viewer;
 }finally{if(!element)await process.dispose().catch(()=>{});}
}
export async function printout(r,v,id,dir,identity,update,rememberInput,{acceptCapture,pinInput}={}){
 const p=r.page,med=v.form==='Patient Medications Printout',field=p.getByRole('textbox',{name:med?'Patient Name (PATID) search':'PATID search',exact:true});
 guard(p);const patient=await field.inputValue();
 if(canon(patient.match(/\((\d+)\)/)?.[1]||'')!==identity.patid)throw new ReportError('IDENTITY_MISMATCH','Printout patient differs from the verified chart.',409);
 const process=await p.getByRole('button',{name:'Process',exact:true}).elementHandle({timeout:5000});
 const viewerGuard=watchReportViewer(r,p,'patient-documents',HOME_BLOCKERS);
 let received=false,verifiedPrintout;
 const review=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED',received
  ?'The verified printout download is retained privately. Its original viewer requires review before cleanup.'
  :'The printout viewer requires review in its original window before a download can be accepted.',409),
  {worker_review_required:true,preserve_viewer:true,review_reason:viewerGuard.refusal()??'viewer_surface_unverified'});
 const requireViewer=async()=>{if(!await viewerGuard.clear())throw review();};
 try{
 const patientInput=await pinInput?.(field);
 await p.getByRole('button',{name:`${med?'Provider':'Select Provider(s)'} Clear`,exact:true}).click();
 await p.getByRole('option',{name:provider,exact:true}).click();
 const selected=await p.getByRole('option').evaluateAll(es=>es.filter(e=>e.classList.contains('ui-state-highlight')).map(e=>e.textContent.trim()));
 if(selected.length!==1||selected[0]!==provider)throw new ReportError('SCOPE_MISMATCH','Printout provider did not match Divine.',409);
 const start=p.getByRole('textbox',{name:'Start Date date',exact:true}),end=p.getByRole('textbox',{name:'End Date date',exact:true});
 const startInput=await pinInput?.(start),endInput=await pinInput?.(end);
 await setInquiryDates(p,startInput??start,endInput??end,v.start_date,v.end_date);
 guard(p);if(await field.inputValue()!==patient)throw new ReportError('IDENTITY_MISMATCH','Printout patient changed before generation.',409);
 if(await start.inputValue()!==dateText(v.start_date)||await end.inputValue()!==dateText(v.end_date))throw new ReportError('FILTER_MISMATCH','Printout dates changed before generation.',409);
 if(rememberInput){await rememberInput(field,patient);await rememberInput(start,dateText(v.start_date));await rememberInput(end,dateText(v.end_date));}
 update('Generating the patient-specific source printout');
 await acceptCapture?.([patientInput,startInput,endInput].filter(Boolean));
  const viewer=await openPrintoutViewer(p,{element:process,viewerGuard});
  await viewerGuard.wait(viewer.waitForURL(viewerUrl,{timeout:120000,waitUntil:'domcontentloaded'}));
  const frame=await viewerGuard.waitForControls(viewer,180000);if(!frame)throw review();
  await openExportDialog(frame,requireViewer);
  if(!await viewerGuard.selectFormat('Adobe Acrobat (PDF)'))throw review();
  const dl=await viewerGuard.receive(120000);
  if(!dl)throw review();
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.pdf`);await dl.saveAs(file);received=true;const b=await readFile(file);
  if(b.length<100||b.length>20*1024*1024||b.subarray(0,5).toString()!=='%PDF-')throw new ReportError('INVALID_DOWNLOAD','Printout was not a supported PDF.',502);
  const python=pdfPython();
  const {stdout}=await promisify(execFile)(python,[fileURLToPath(new URL('./pdf_text.py',import.meta.url)),file],{windowsHide:true,timeout:30000,maxBuffer:24*1024*1024});
  const pages=JSON.parse(stdout.split('\n').find(s=>s.startsWith('PCNX_PDF_JSON='))?.slice(14)||'null');if(!Array.isArray(pages))throw new ReportError('PDF_TEXT_UNAVAILABLE','PDF text extraction failed; original retained.',502);
  const verification=verifyPrintout(pages,v,identity);
  const data={action:'printout',form:v.form,identity,request:{patient,provider,start_date:v.start_date,end_date:v.end_date,verified_before_generation:true},pdf:{source_file:file,bytes:b.length,sha256:createHash('sha256').update(b).digest('hex'),source_origin:viewerOrigin},document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok,verification,pages,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['A patient/date-specific printout does not establish all chart or medication history.','Clinical date and identity checks are retained separately from report parameter checks.']}};
  data.documents=describePrintout(pages,v.form,data.pdf.sha256);
  await writeFile(path.join(dir,`${id}.printout-review.json`),JSON.stringify(data,null,2));
  if(!verification.identity_ok||!verification.dates_ok)throw new ReportError('DOCUMENT_IDENTITY_REVIEW','PDF identity/date labels require review; the original is retained privately and has not been accepted as a verified document.',422);
  verifiedPrintout=data;
  return data;
 }finally{
  await process.dispose().catch(()=>{});
  if(!await viewerGuard.finish()){
   const error=review();
   if(verifiedPrintout)Object.defineProperty(error,'verifiedPrintout',{value:verifiedPrintout});
   throw error;
  }
 }
}
