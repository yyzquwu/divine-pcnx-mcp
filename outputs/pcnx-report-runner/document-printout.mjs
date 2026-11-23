import {mkdir,writeFile,mkdtemp,copyFile,unlink,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {explicitPatientIdsMatch,guard,nameKey,patientIdFields,patientLabelIdentity,patientNameFields,printoutFieldAt,sameChartPatient,savedChartIdentityMatches} from './documents.mjs';
import {ReportError,provider,dateText,openExportDialog,HOME_BLOCKERS} from './report.mjs';
export {openExportDialog} from './report.mjs';
import {pdfPython} from './document-pdf.mjs';
import {setInquiryDates} from './inquiry.mjs';
import {viewerOrigin,viewerUrl,watchReportViewer} from './report-viewer-proof.mjs';
import {fingerprintPrintout} from './printout-io.mjs';

const iso=s=>{const [m,d,y]=s.split('/');return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;};
const date=String.raw`\d{1,2}/\d{1,2}/\d{4}`;
const dateField=form=>form==='Progress Note Printout'?'Date of Service':'Medication Review Date';
const clock=String.raw`:[0-5]\d(?::[0-5]\d)?`;
const time=String.raw`(?:(?:0?[1-9]|1[0-2])${clock}[^\S\r\n]*(?:AM|PM)|(?:[01]?\d|2[0-3])${clock})`;
const weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const dateValue=new RegExp(String.raw`^(${date})(?:(?:[^\S\r\n]+|,[^\S\r\n]*)(${time})(?:[^\S\r\n]*[-\p{Pd}−][^\S\r\n]*(${time}))?|[^\S\r\n]+\((${weekdays.join('|')})\)|(?:[^\S\r\n]*[-\p{Pd}−][^\S\r\n]*|[^\S\r\n]+(?:to|through|thru)[^\S\r\n]+)(${date}))?$`,'iu');
const legacyDateValue=new RegExp(String.raw`^\s*(${date})(?![\p{L}\p{N}/]|[^\S\r\n]*(?:[-/,;|]|to\b)[^\S\r\n]*\d{1,4}[/.-])`,'iu');
const serviceFields=String.raw`Date\s+of\s+Service|Service\s+Date(?:[ \t]*/[ \t]*Time)?|DOS`;
const medicationField=String.raw`Medication\s+Review\s+Date`;
const clinicalField=`${serviceFields}|${medicationField}`;
const fieldSeparator=String.raw`(?:\s*[:=#]|\s+[-\p{Pd}−](?=\s|$)|\s+(?=\d{1,4}[/.-]))`;
const visitField=String.raw`(Location|Duration|(?:Service )?(?:Start|End) Time|CPT Code)[ \t]*[:=][ \t]*`;
const neighboringField=new RegExp(String.raw`[^\S\r\n]+(?=(?:${clinicalField}|Provider(?: Name)?|Program(?: Completing Form)?|DOB|Date of Birth|Age|Phone|Telephone|Service (?:Type|Start Time|End Time)|Note(?: Type)?|Chart(?=[ \t]*#))\b${fieldSeparator}|${visitField})`,'iu');
const namedDate=String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?[ \t]+\d{1,2}\b`;
const continuedDate=new RegExp(String.raw`^(?:(?:[-\p{Pd}−/,;|+&]|(?:to|through|thru|until|and|or)\b)(?:$|[ \t]*(?:\d{1,4}[/.-]|${namedDate}))|\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$|${namedDate}(?:,?[ \t]+\d{4})?$)`,'iu');
const rescheduledDos=new RegExp(String.raw`^DOS[ \t]+${date}[ \t]+was[ \t]+(?:rescheduled|canceled|cancelled)\b`,'i');
const visitDetail=new RegExp(String.raw`(?:^|[^\S\r\n]+)${visitField}`,'gi');
const timeValue=new RegExp(String.raw`^${time}$`,'iu');
const visitValue={duration:/^\d{1,4}(?:\s*min(?:ute)?s?)?$/i,'cpt code':/^[a-z0-9]{5}$/i};
const dateInValue=new RegExp(String.raw`\b(?:\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{1,4})?|${namedDate})`,'iu');
function dateBoundary(line){
 const neighbor=line.search(neighboringField);
 return Math.min(neighbor<0?line.length:neighbor,patientNameFields(line)[0]?.index??line.length,patientIdFields(line)[0]?.index??line.length);
}
function visitDetailsAgree(tail){
 for(const match of tail.matchAll(visitDetail)){
  const rest=tail.slice(match.index+match[0].length),value=rest.slice(0,dateBoundary(rest)).trim();
  const field=match[1].toLowerCase();
  if(field==='location'? !value||dateInValue.test(value) : !(visitValue[field]??timeValue).test(value))return false;
 }
 return true;
}
const meridiem=s=>s.match(/(?:AM|PM)$/i)?.[0]?.toUpperCase();
function seconds(s){
 const [h,m,n=0]=s.match(/\d+/g).map(Number),period=meridiem(s);
 return ((period?h%12+(period==='PM'?12:0):h)*60+m)*60+n;
}
function clinicalDateValue(tail){
 const [line,next='',after='']=tail.trimStart().split(/\r?\n\s*/,3),end=dateBoundary(line);
 const parsed=line.slice(0,end).trim().match(dateValue);
 if(!parsed||continuedDate.test(next.trim())||continuedDate.test((next+' '+after).trim())||
    !visitDetailsAgree(line.slice(end).trimStart()))return null;
 const [,day,start,finish,weekday,lastDay]=parsed;
 if(lastDay&&iso(lastDay)!==iso(day))return null;
 if(weekday&&weekdays[new Date(iso(day)).getUTCDay()]?.toLowerCase()!==weekday.toLowerCase())return null;
 if(finish&&(!!meridiem(start)!==!!meridiem(finish)||seconds(finish)<seconds(start)))return null;
 return day;
}
function clinicalDates(text,field){
 const labels=field==='Date of Service'?serviceFields:medicationField;
 const label=new RegExp(String.raw`\b(?:${labels})\b${fieldSeparator}`,'giu');
 return [...text.matchAll(label)].filter(m=>printoutFieldAt(text,m.index)&&!rescheduledDos.test(text.slice(m.index)))
  .map(m=>clinicalDateValue(text.slice(m.index+m[0].length)));
}
export function legacyPrintoutDates(pages,field){
 const dates=pages.map(p=>p.text).join('\n').split(field+':').slice(1).map(value=>value.match(legacyDateValue)?.[1]);
 return dates.length>0&&dates.every(Boolean)?[...new Set(dates.map(iso))]:null;
}
const matchingPatient=(text,identity)=>sameChartPatient(patientLabelIdentity(text),identity);
const identityContinuation=/^\s*(?:[([]\s*(?:\d|PATID\b|MRN\b|ID\b)|ID\s*[:=#]|(?:DOB|Age|Phone|Telephone):)/i;
const nativeHeading=/^(?:[/|]\s*)?[\p{L}][\p{L}\p{M}.,'’ -]{1,100}\s+(?:\(\s*\d+\s*\)|\[\s*\d+\s*\])$/u;
const wrappedHeadingId=/^(?:[([]\s*)?\d+\s*[)\]]$/;
const shortNameLabel=/^(?:Patient|Client)\s*[:=]$/i;
const displayName=/^\p{Lu}[\p{L}\p{M}.'’-]*(?:[ ,]+\p{Lu}[\p{L}\p{M}.'’-]*)*$/u;
const adjacentDob=new RegExp(String.raw`^DOB:\s*(?:${date})?$`,'i');
const pageChrome=/^(?:(?:PROGRESS NOTE PRINTOUT|PATIENT MEDICATIONS PRINTOUT)(?:\s+(?:[-–]\s+)?\(?continued\)?)?|Page\s+\d+(?:\s*(?:of|\/)\s*\d+)?)$/i;
const printedAt=new RegExp(String.raw`^Printed:\s*${date}(?:\s+${time})?$`,'iu');
const numberedSection=/^(?:PROBLEM|GROUP SESSION) \([1-9]\d?\)$/;
const pageField=new RegExp(String.raw`^(?:Parameters Selected|Provider(?: Name)?|Program(?: Completing Form)?|DOB|Date of Birth|${clinicalField})\b${fieldSeparator}`,'iu');
const pageDate=new RegExp(String.raw`^(?:${clinicalField})\b${fieldSeparator}`,'iu');
function pageHeadings(page){
 const headings=[];
 // Later tuples have heading meaning when they introduce a clinical date.
 const lines=page.split(/\r?\n/).map(s=>s.trim().replace(/[^\S\r\n]+/g,' ')).filter(Boolean);
 let leading=true;
 for(let i=0;i<lines.length;i++){
  const line=lines[i];
  if(!rescheduledDos.test(line)&&(line===provider||pageChrome.test(line)||printedAt.test(line)||pageField.test(line)||patientIdFields(line,true)[0]?.index===0))continue;
  const name=patientNameFields(line)[0];
  if(name?.index===0&&(!shortNameLabel.test(name[0])||nativeHeading.test(line.slice(name[0].length).trim())))continue;
  const next=lines[i+1]??'';
  const wrapped=!nativeHeading.test(line)&&wrappedHeadingId.test(next)&&nativeHeading.test(line+' '+next);
  const heading=wrapped?line+' '+next:line,following=lines[i+(wrapped?2:1)]??'';
  const introducesDate=pageDate.test(following)&&!rescheduledDos.test(following);
  if((leading||introducesDate)&&nativeHeading.test(heading)&&(!numberedSection.test(heading)||introducesDate))headings.push(heading);
  else if(!numberedSection.test(heading))leading=false;
  if(wrapped)i++;
 }
 return headings;
}
function printedPatients(page){
 const labels=patientNameFields(page,true).filter(m=>!/Parameters Selected:\s*$/i.test(page.slice(Math.max(0,m.index-100),m.index)));
 // Return one value per label, including empty values. A later patient
 // label cannot supply a missing value for the preceding label.
 return labels.flatMap((m,i)=>{
  const lines=page.slice(m.index+m[0].length,labels[i+1]?.index).split(/\r?\n/);
  let next=0,patient='';
  // Some extracts place the DOB label between a patient label and its value.
  while(next<lines.length&&(!patient||adjacentDob.test(patient)))patient=lines[next++].trim();
  if(adjacentDob.test(patient))patient='';
  const first=patient;
  while(next<lines.length){
   const line=lines[next].trim();
   if(!identityContinuation.test(line)&&patientIdFields(line)[0]?.index!==0&&!nativeHeading.test(line))break;
   patient+='\n'+line;next++;
  }
  // Bare Client/Patient labels also introduce quoted speech in note bodies.
  if(shortNameLabel.test(m[0])&&patient&&!displayName.test(first.split(/[([]/,1)[0].trim())&&
   !nativeHeading.test(first)&&!patientIdFields(patient).length)return [];
  return [{patient,nameOnly:!m[0].includes('(')}];
 });
}
export function verifyPrintout(pages,v,identity){
 const text=pages.map(p=>p.text).join('\n'),rx=new RegExp(String.raw`Parameters Selected:\s*Patient:\s*([^\r\n]+?(?:\r?\n[ \t]*[([][^\r\n]+?)?),\s*Date Range:\s*(${date})\s*-\s*(${date})(?![\d/])`,'gi'),params=[...text.matchAll(rx)];
 const completeParams=params.length>0&&params.length===[...text.matchAll(/Parameters Selected:/gi)].length;
 const parameterPatient=completeParams&&params.every(m=>matchingPatient(m[1],identity));
 const printed=pages.flatMap(p=>printedPatients(p.text)).map(({patient,nameOnly})=>({
  matches:matchingPatient(patient,identity),
  supplemental:nameOnly&&displayName.test(patient)&&nameKey(patient)===nameKey(identity.name)
 }));
 const providers=[...text.matchAll(/\bProvider\s*:/gi)].filter(m=>printoutFieldAt(text,m.index)).map(m=>{
  const value=text.slice(m.index+m[0].length).trimStart().split(/\r?\n/,1)[0];
  const next=Math.min(patientNameFields(value)[0]?.index??value.length,patientIdFields(value)[0]?.index??value.length);
  return value.slice(0,next).trim();
 });
 const pageIdentity=pages.every(({text})=>explicitPatientIdsMatch(text,identity.patid)&&pageHeadings(text).every(heading=>matchingPatient(heading,identity)));
 const inspectable=pages.every(({text,coverage})=>text.trim()?coverage===undefined||coverage==='text':coverage==='blank');
 const identity_ok=inspectable&&parameterPatient&&printed.some(p=>p.matches)&&printed.every(p=>p.matches||p.supplemental)&&pageIdentity&&providers.length>0&&providers.every(s=>s===provider)&&['Progress Note Printout','Patient Medications Printout'].includes(v.form)&&text.split(/\r?\n/).some(line=>line.trim()===v.form.toUpperCase());
 const ranges_ok=completeParams&&params.every(m=>iso(m[2])===v.start_date&&iso(m[3])===v.end_date);
 const field=dateField(v.form),dates=pages.flatMap(p=>clinicalDates(p.text,field)).map(value=>value&&iso(value));
 const dates_ok=inspectable&&ranges_ok&&dates.length>0&&dates.every(d=>d!==null&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d&&d>=v.start_date&&d<=v.end_date);
 return {identity_ok,dates_ok,date_field:field,document_dates:[...new Set(dates.filter(Boolean))],parameters_verified:parameterPatient&&ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text)};
}
export function describePrintout(pages,form,sha){
 const field=dateField(form),starts=pages.map((p,i)=>({i,ds:clinicalDates(p.text,field).find(Boolean)})).filter(p=>p.ds);
 return starts.map(({i,ds},k)=>{const end=starts[k+1]?.i??pages.length,text=pages.slice(i,end).map(p=>p.text).join('\n'),value=label=>text.match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null,sig=text.match(/Final - Electronically Signed:\s*(\d{2}\/\d{2}\/\d{4});\s*([^\n]+)\s*Date\/Time:\s*([^\n]+)/);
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
 const unverified=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The original printout Process window requires review.',409),
  {worker_review_required:true,review_reason:viewerGuard.refusal()??'viewer_process_unverified'});
 try{
  if(!await viewerGuard.process(process))throw unverified();
  const viewer=await viewerGuard.wait(popup);
  if(!await viewerGuard.bindPopup(viewer))throw unverified();
  return viewer;
 }catch(error){
  if(viewerGuard.refusal())throw unverified();
  throw error;
 }finally{if(!element)await process.dispose().catch(()=>{});}
}
export async function printout(r,v,id,dir,identity,update,rememberInput,{acceptCapture,pinInput}={}){
 const p=r.page,med=v.form==='Patient Medications Printout',field=p.getByRole('textbox',{name:med?'Patient Name (PATID) search':'PATID search',exact:true});
 guard(p);const patient=await field.inputValue();
 if(!matchingPatient(patient,identity)||!savedChartIdentityMatches(identity,identity)||!sameChartPatient({patid:v.patid??identity.patid,name:v.expected_name??identity.name},identity))throw new ReportError('IDENTITY_MISMATCH','Printout patient differs from the verified chart.',409);
 const process=await p.getByRole('button',{name:'Process',exact:true}).elementHandle({timeout:5000});
 const viewerGuard=watchReportViewer(r,p,'patient-documents',HOME_BLOCKERS);
 let received=false,verifiedPrintout,primary;
 const review=()=>Object.assign(new ReportError('WORKER_REVIEW_REQUIRED',verifiedPrintout
  ?'The verified printout download is retained privately. Its original viewer requires review before cleanup.'
  :received?'The original printout file is retained privately. Its viewer requires review before cleanup.':'The printout viewer requires review in its original window before a download can be accepted.',409),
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
  await mkdir(dir,{recursive:true});const file=path.join(dir,`${id}.pdf`),stage=await mkdtemp(path.join(dir,'.printout-')),copy=path.join(stage,'download.pdf');
  try{
   await dl.saveAs(copy);
   if(!viewerGuard.receiptCurrent())throw review();
   await copyFile(copy,file,constants.COPYFILE_EXCL);
  }finally{await unlink(copy).catch(()=>{});await rmdir(stage).catch(()=>{});}
  received=true;
  const fingerprint=await fingerprintPrintout(file,{
   limited:()=>new ReportError('PDF_VALIDATION_UNAVAILABLE','Printout exceeds the supported PDF size. The original is retained privately.',503),
   changed:()=>new ReportError('INVALID_DOWNLOAD','Printout was not a supported PDF.',502)
  },{validate:true});
  const python=pdfPython();
  let pages;
  try{const {stdout}=await promisify(execFile)(python,[fileURLToPath(new URL('./pdf_text.py',import.meta.url)),file,'--inspect'],{windowsHide:true,timeout:30000,maxBuffer:24*1024*1024});pages=JSON.parse(stdout.split('\n').find(s=>s.startsWith('PCNX_PDF_JSON='))?.slice(14)||'null');}catch{}
  if(!Array.isArray(pages)||!pages.length||pages.length>200||pages.some((p,i)=>p?.page!==i+1||typeof p.text!=='string'||!['text','blank','uninspectable'].includes(p.coverage))){
   viewerGuard.retain('printout_text_unavailable');
   throw new ReportError('PDF_TEXT_UNAVAILABLE','PDF text extraction failed; original retained.',502);
  }
  const verification=verifyPrintout(pages,v,identity);
  const reviewFile=path.join(dir,`${id}.printout-review.json`);
  if(!verification.identity_ok||!verification.dates_ok||!verification.parameters_verified||verification.empty_marker){
   viewerGuard.retain(pages.some(p=>p.coverage==='uninspectable')?'printout_page_uninspectable':'catalog_result_mismatch');
   await writeFile(reviewFile,JSON.stringify({code:'DOCUMENT_IDENTITY_REVIEW',document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok}),{flag:'wx'}).catch(()=>{});
   throw Object.assign(new ReportError('DOCUMENT_IDENTITY_REVIEW','PDF identity/date labels require review; the original is retained privately and has not been accepted as a verified document.',422),
    {worker_review_required:true,preserve_viewer:true});
  }
  if(!viewerGuard.acceptResultScope())throw review();
  const data={action:'printout',form:v.form,identity,request:{patient,provider,start_date:v.start_date,end_date:v.end_date,verified_before_generation:true},pdf:{source_file:file,...fingerprint,source_origin:viewerOrigin},document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok,verification,pages,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['A patient/date-specific printout does not establish all chart or medication history.','Clinical date and identity checks are retained separately from report parameter checks.']}};
  data.documents=describePrintout(pages,v.form,data.pdf.sha256);
  await writeFile(reviewFile,JSON.stringify(data,null,2),{flag:'wx'});
  verifiedPrintout=data;
  return data;
 }catch(error){primary=error;throw error;}
 finally{
  await process.dispose().catch(()=>{});
  if(!await viewerGuard.finish()){
   const error=review();
   if(primary instanceof ReportError&&primary.code!=='WORKER_REVIEW_REQUIRED'){
    Object.assign(primary,{worker_review_required:true,preserve_viewer:true,review_reason:error.review_reason});
   }else{
    if(verifiedPrintout)Object.defineProperty(error,'verifiedPrintout',{value:verifiedPrintout});
    throw error;
   }
  }
 }
}
