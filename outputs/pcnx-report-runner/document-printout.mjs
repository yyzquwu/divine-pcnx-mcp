import {mkdir,writeFile,mkdtemp,copyFile,unlink,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {explicitPatientIdsMatch,guard,nameKey,patientIdFields,patientLabelIdentity,patientNameFields,printoutFieldAt,sameChartPatient,savedChartIdentityMatches} from './documents.mjs';
import {ReportError,provider,dateText,openExportDialog,HOME_BLOCKERS} from './report.mjs';
export {openExportDialog} from './report.mjs';
import {setInquiryDates} from './inquiry.mjs';
import {viewerOrigin,viewerUrl,watchReportViewer} from './report-viewer-proof.mjs';
import {inspectPrintout,readPrintout} from './printout-io.mjs';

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
function dateContinues(next,after){
 return continuedDate.test(next.trim())||continuedDate.test((next+' '+after).trim());
}
function clinicalDateValue(tail){
 const [line,next='',after='']=tail.trimStart().split(/\r?\n\s*/,3),end=dateBoundary(line);
 const parsed=line.slice(0,end).trim().match(dateValue);
 if(!parsed||dateContinues(next,after)||
    !visitDetailsAgree(line.slice(end).trimStart()))return null;
 const [,day,start,finish,weekday,lastDay]=parsed;
 if(lastDay&&iso(lastDay)!==iso(day))return null;
 if(weekday&&weekdays[new Date(iso(day)).getUTCDay()]?.toLowerCase()!==weekday.toLowerCase())return null;
 if(finish&&(!!meridiem(start)!==!!meridiem(finish)||seconds(finish)<seconds(start)))return null;
 return day;
}
function clinicalDateFields(text,field){
 const labels=field==='Date of Service'?serviceFields:medicationField;
 const label=new RegExp(String.raw`\b(?:${labels})\b${fieldSeparator}`,'giu');
 return [...text.matchAll(label)].filter(m=>printoutFieldAt(text,m.index)&&!rescheduledDos.test(text.slice(m.index)))
  .map(m=>({at:m.index,day:clinicalDateValue(text.slice(m.index+m[0].length))}));
}
export function legacyPrintoutDates(pages,field){
 const dates=pages.map(p=>p.text).join('\n').split(field+':').slice(1).map(value=>value.match(legacyDateValue)?.[1]);
 return dates.length>0&&dates.every(Boolean)?[...new Set(dates.map(iso))]:null;
}
const matchingPatient=(text,identity)=>sameChartPatient(patientLabelIdentity(text),identity);
const identityContinuation=/^\s*(?:[([]\s*(?:\d|PATID\b|MRN\b|ID\b)|ID\s*[:=#]|(?:DOB|Age|Phone|Telephone):)/i;
const nativeHeading=/^(?:[/|]\s*)?([\p{L}][\p{L}\p{M}.,'’ -]{0,100}?)\s+(?:\(\s*(\d+)\s*\)|\[\s*(\d+)\s*\])$/u;
const wrappedHeadingId=/^(?:[([]\s*)?\d+\s*[)\]]$/;
const wrappedHeading=(line,next)=>wrappedHeadingId.test(next)&&nativeHeading.test(line+' '+next);
const shortNameLabel=/^(?:Patient|Client)\s*[:=]$/i;
const displayName=/^\p{Lu}[\p{L}\p{M}.'’-]*(?:[ ,]+\p{Lu}[\p{L}\p{M}.'’-]*)*$/u;
const adjacentDob=new RegExp(String.raw`^DOB:\s*(?:${date})?$`,'i');
const pageChrome=/^(?:PROGRESS NOTE PRINTOUT|PATIENT MEDICATIONS PRINTOUT)(?:\s+(?:[-–]\s+)?\(?continued\)?)?$/i;
const pageNumber=/^Page\s+\d+(?:\s*(?:of|\/)\s*\d+)?$/i;
const printedAt=new RegExp(String.raw`^Printed:\s*${date}(?:\s+${time})?$`,'iu');
const numberedSection=/^(?:Problem|Group Session|Episode) (?:\([1-9]\d?\)|\[[1-9]\d?\])$/i;
const staffCredential=/[ ,]+(?:LMFT|LCSW|LPCC|LPC|RN|LVN|LPN|PsyD|Ph\.?D\.?|M\.D\.)$/;
const nameParticle=/ (?:(?:d[aeiou]|del|della|la|le|van|von|der|den) )+/g;
const quotedReference=/^(?:The (?:name|identity) was (?:quoted|mentioned|discussed) above|(?:The )?clinician (?:quoted|mentioned|discussed) that (?:name|identity) in the (?:note|narrative))[.!?]?$/i;
const pageField=new RegExp(String.raw`^(?:Parameters Selected|Provider(?: Name)?|Program(?: Completing Form)?|DOB|Date of Birth|${clinicalField})\b${fieldSeparator}`,'iu');
const pageDate=new RegExp(String.raw`^(?:${clinicalField})\b${fieldSeparator}`,'iu');
const noteField=/^(?:Note Type|Service Type|Provider Name|Program(?: Completing Form)?|(?:Service )?(?:Start|End) Time|Location|Duration|CPT Code)\s*[:=]/i;
const patientDemographic=/^(?:DOB|Date of Birth|Age|Phone|Telephone)\s*[:=]/i;
const otherHeaderId=/^(?:Encounter|Episode|Payer Member|Insurance|Program) ID\s*[:=#]/i;
const pageSection=/^Clinical Documentation(?:\s+[-–]\s+continued)?$/i;
const pageFurniture=line=>line===provider||pageChrome.test(line)||pageNumber.test(line)||pageSection.test(line)||printedAt.test(line);
const formField=line=>!rescheduledDos.test(line)&&(pageField.test(line)||noteField.test(line)||patientDemographic.test(line)||otherHeaderId.test(line)||patientIdFields(line,true)[0]?.index===0);
const pageLines=page=>[...page.matchAll(/[^\r\n]+/g)].map(m=>({at:m.index,line:m[0].trim().replace(/[^\S\r\n]+/g,' ')})).filter(l=>l.line);
function patientHeading(line){
 const [,name,round,square]=line.match(nativeHeading)??[];
 if(!name||numberedSection.test(line))return false;
 const person=name.replace(nameParticle,' ');
 const staff=person.replace(staffCredential,'');
 if(staff!==person&&staff.includes(' ')&&displayName.test(staff))return false;
 return displayName.test(person)||((round??square).length>=4&&person.split(/[ ,]+/).length<=4);
}
function pageHeadings(page){
 const headings=[];
 const lines=pageLines(page);
 for(let i=0;i<lines.length;i++){
  const {at,line}=lines[i];
  const next=lines[i+1]?.line??'';
  const wrapped=!nativeHeading.test(line)&&wrappedHeading(line,next);
  const heading=wrapped?line+' '+next:line,after=i+(wrapped?2:1);
  if(patientHeading(heading)){
   const before=lines[i-1]?.line??'',following=lines[after]?.line??'';
   // An unqualified patient-shaped line is evidence anywhere on the page.
   // An explicit prose reference between narrative lines can mark a quotation.
   if(!(quotedReference.test(following)&&(rescheduledDos.test(before)||/[.!?]$/.test(before)&&!pageFurniture(before)&&!formField(before)))){
    let introduction=false;
    for(let j=after;j<lines.length&&formField(lines[j].line);j++){
     if(pageDate.test(lines[j].line)||/^Note Type\s*[:=]/i.test(lines[j].line)){introduction=true;break;}
    }
    headings.push({at,heading,introduction});
   }
  }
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
   if(!identityContinuation.test(line)&&patientIdFields(line)[0]?.index!==0)break;
   patient+='\n'+line;next++;
  }
  // Bare Client/Patient labels also introduce quoted speech in note bodies.
  if(shortNameLabel.test(m[0])&&patient&&!displayName.test(first.split(/[([]/,1)[0].trim())&&
   !nativeHeading.test(first)&&!patientIdFields(patient).length)return [];
  return [{at:m.index,patient,nameOnly:!m[0].includes('(')}];
 });
}
export function verifyPrintout(pages,v,identity){
 const text=pages.map(p=>p.text).join('\n'),rx=new RegExp(String.raw`Parameters Selected:\s*Patient:\s*([^\r\n]+?(?:\r?\n[ \t]*[([][^\r\n]+?)?),\s*Date Range:\s*(${date})\s*-\s*(${date})(?![\d/])([^\r\n]*)`,'gi'),params=[...text.matchAll(rx)];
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
 const pageIdentity=pages.every(({text})=>explicitPatientIdsMatch(text,identity.patid)&&pageHeadings(text).every(({heading})=>matchingPatient(heading,identity)));
 const inspectable=pages.every(({text,coverage})=>text.trim()?coverage===undefined||coverage==='text':coverage==='blank');
 const identity_ok=inspectable&&parameterPatient&&printed.some(p=>p.matches)&&printed.every(p=>p.matches||p.supplemental)&&pageIdentity&&providers.length>0&&providers.every(s=>s===provider)&&['Progress Note Printout','Patient Medications Printout'].includes(v.form)&&text.split(/\r?\n/).some(line=>line.trim()===v.form.toUpperCase());
 const field=dateField(v.form),ranges_ok=completeParams&&params.every(m=>{
  const [next='',after='']=text.slice(m.index+m[0].length).trimStart().split(/\r?\n\s*/,2);
  const suffix=m[4].trim();
  const suffixOk=!suffix||suffix.toLowerCase()===`(${field.toLowerCase()})`||/^inclusive$/i.test(suffix)||pageNumber.test(suffix)||printedAt.test(suffix);
  return suffixOk&&!dateContinues(next,after)&&!/^Date Range\s*:/i.test(next)&&iso(m[2])===v.start_date&&iso(m[3])===v.end_date;
 });
 const dates=pages.flatMap(p=>clinicalDateFields(p.text,field)).map(({day})=>day&&iso(day));
 const dates_ok=inspectable&&ranges_ok&&dates.length>0&&dates.every(d=>d!==null&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d&&d>=v.start_date&&d<=v.end_date);
 return {identity_ok,dates_ok,date_field:field,document_dates:[...new Set(dates.filter(Boolean))],parameters_verified:parameterPatient&&ranges_ok,empty_marker:/No Data Found for Selected Parameters/i.test(text)};
}
const lineStart=(text,at)=>text.lastIndexOf('\n',at-1)+1;
const signature=new RegExp(String.raw`^[ \t]*(Final|Draft) - Electronically Signed:\s*(${date})(?:;\s*([^\r\n]+?)\s*Date/Time:\s*([^\r\n]+))?`,'gim');
const finalSignatureAtEnd=text=>{
 const body=text.trimEnd(),sig=[...body.matchAll(signature)].at(-1);
 return sig?.[1].toLowerCase()==='final'&&!!sig[3]?.trim()&&!!sig[4]?.trim()&&sig.index+sig[0].length===body.length;
};
const notePreamble=line=>pageFurniture(line)||formField(line)||
 /^(?:Patient|Client) Name\b/i.test(line)||patientHeading(line);
function preamble(text,datesOnly=false){
 const lines=pageLines(text);
 for(let i=0;i<lines.length;i++){
  const {line}=lines[i],next=lines[i+1]?.line??'';
  if(notePreamble(line)&&(!datesOnly||!noteField.test(line)))continue;
  if(!wrappedHeading(line,next)||!patientHeading(line+' '+next))return false;
  i++;
 }
 return true;
}
function noteStarts(pages,field){
 const starts=[];
 for(const [page,{text}] of pages.entries()){
  const dates=clinicalDateFields(text,field);
  if(!dates.length)continue;
  const headers=[
   ...pageHeadings(text).filter(h=>h.introduction).map(h=>h.at),
   ...printedPatients(text).filter(h=>patientLabelIdentity(h.patient)&&!text.slice(lineStart(text,h.at),h.at).trim()).map(h=>lineStart(text,h.at))
  ].sort((a,b)=>a-b);
  let prior,headerIndex=0,latestHeader;
  for(const {at,day} of dates){
   if(!day)return null;
   const line=lineStart(text,at),afterPrior=prior?text.indexOf('\n',prior.at)+1:0;
   // Work in extracted text order. The last complete patient header in the
   // new note's preamble can establish a boundary within a physical page.
   while(headerIndex<headers.length&&headers[headerIndex]<=at)latestHeader=headers[headerIndex++];
   const header=latestHeader>=afterPrior&&(!prior||latestHeader>prior.at)&&preamble(text.slice(latestHeader,line))?latestHeader:undefined;
   let cut=0;
   if(!prior){
    if(starts.length&&!preamble(text.slice(0,line))){
     if(header===undefined)return null;
     cut=header;
    }
    if(starts.length&&iso(day)===iso(starts.at(-1).day)&&header===undefined)return null;
   }else if(header!==undefined&&line>prior.line){
    cut=header;
   }else if(line>prior.line&&finalSignatureAtEnd(text.slice(afterPrior,line))){
    cut=line;
   }else{
    const onlyFields=line===prior.line||preamble(text.slice(afterPrior,line));
    if(onlyFields&&iso(day)===iso(prior.day)){
     prior={at,line,day};
     continue;
    }
    // A page containing only header fields may list distinct date-only
    // records. Without a new heading, any note content makes the split unsafe.
    if(!onlyFields||line===prior.line||!preamble(text,true))return null;
    cut=line;
   }
   if(cut&&cut===header&&noteField.test(pageLines(text.slice(afterPrior,cut)).at(-1)?.line??''))return null;
   starts.push({page,cut,day});
   prior={at,line,day};
  }
 }
 return starts;
}
export function describePrintout(pages,form,sha){
 const field=dateField(form),starts=noteStarts(pages,field);
 if(!starts)return null;
 const docs=[];
 for(const [k,{page,cut,day}] of starts.entries()){
  const next=starts[k+1],end=next?next.page+Number(next.cut>0):pages.length;
  const text=pages.slice(page,end).map((p,i)=>p.text.slice(i?0:cut,page+i===next?.page?next.cut:undefined)).join('\n');
  const value=label=>text.match(new RegExp(`${label}:\\s*([^\\n]+)`))?.[1]?.trim()||null;
  const [sig,...otherSignatures]=text.matchAll(signature),final=sig?.[1].toLowerCase()==='final';
  if(otherSignatures.some(m=>m.slice(1).some((s,i)=>s?.trim()!==sig[i+1]?.trim())))return null;
  if(final&&(!sig[3]||!sig[4]))return null;
  if(next&&iso(next.day)===iso(day)&&!sig)return null;
  docs.push({document_ref:`${sha}:p${page+1}-${end}${cut?'@'+cut:''}`,source_record_id:null,document_type:form,first_page:page+1,last_page:end,service_date:field==='Date of Service'?iso(day):null,document_date:iso(day),date_basis:field,site:value(form==='Progress Note Printout'?'Program':'Program Completing Form'),episode:null,service_type:value('Service Type'),note_type:value('Note Type'),service_start_time:value('Service Start Time'),service_end_time:value('Service End Time'),provider_name:value('Provider Name'),status:final?'Final':sig?'Draft':null,finalized_date:final?iso(sig[2]):null,finalized_time:final?sig[3].trim():null,finalized_by:final?sig[4].trim():null});
 }
 return docs;
}
// Page reads include only the documents covering those PDF pages, including continuations.
export function pagePrintoutMetadata(d,{limit=50,offset=0}={},sourceDocuments){
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 if(!Array.isArray(d?.pages)||d.documents!==undefined&&!Array.isArray(d.documents))throw new ReportError('SOURCE_CHANGED','Saved printout page metadata is invalid.',409);
 const derived=d.documents===undefined;
 if(derived&&(!['Progress Note Printout','Patient Medications Printout'].includes(d.form)||!/^([a-f0-9]{64})$/.test(d.pdf?.sha256||'')))throw new ReportError('SOURCE_CHANGED','Legacy printout provenance is incomplete.',409);
 const source=sourceDocuments??(derived?describePrintout(d.pages,d.form,d.pdf.sha256):undefined),docs=derived?source:d.documents;
 if(!docs)throw new ReportError('DOCUMENT_IDENTITY_REVIEW','Saved printout note boundaries require review.',409);
 let end=0;
 for(const [i,m] of docs.entries()){
  const split=m?.first_page===end&&source?.[i]?.first_page===end&&source[i-1]?.last_page===end;
  if(!m||!Number.isInteger(m.first_page)||!Number.isInteger(m.last_page)||!split&&m.first_page<=end||m.last_page<m.first_page||m.last_page>d.pages.length)throw new ReportError('SOURCE_CHANGED','Saved printout metadata has invalid page references.',409);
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
  const {data:pdfBytes,...fingerprint}=await readPrintout(file,{
   limited:()=>new ReportError('PDF_VALIDATION_UNAVAILABLE','Printout exceeds the supported PDF size. The original is retained privately.',503),
   changed:()=>new ReportError('INVALID_DOWNLOAD','Printout was not a supported PDF.',502)
  });
  const pages=await inspectPrintout(pdfBytes,()=>{
   viewerGuard.retain('printout_text_unavailable');
   return new ReportError('PDF_TEXT_UNAVAILABLE','PDF page text and graphical coverage could not be inspected. The original is retained privately.',502);
  });
  const verification=verifyPrintout(pages,v,identity);
  const verified=verification.identity_ok&&verification.dates_ok&&verification.parameters_verified&&!verification.empty_marker;
  const documents=verified?describePrintout(pages,v.form,fingerprint.sha256):null;
  const reviewFile=path.join(dir,`${id}.printout-review.json`);
  if(!documents){
   const uninspectable=pages.some(p=>p.coverage==='uninspectable');
   viewerGuard.retain(verified?'printout_note_boundaries_unverified':uninspectable?'printout_page_uninspectable':'catalog_result_mismatch');
   await writeFile(reviewFile,JSON.stringify({code:'DOCUMENT_IDENTITY_REVIEW',document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok}),{flag:'wx'}).catch(()=>{});
   throw Object.assign(new ReportError('DOCUMENT_IDENTITY_REVIEW',verified?'PDF note boundaries or signatures require review; the original is retained privately.':uninspectable
    ?'A PDF page contains content whose identity and dates require visual review. The original is retained privately.'
    :'PDF identity/date labels require review; the original is retained privately and has not been accepted as a verified document.',422),
    {worker_review_required:true,preserve_viewer:true});
  }
  if(!viewerGuard.acceptResultScope())throw review();
  const data={action:'printout',form:v.form,identity,request:{patient,provider,start_date:v.start_date,end_date:v.end_date,verified_before_generation:true},pdf:{source_file:file,...fingerprint,source_origin:viewerOrigin},document_identity_verified:verification.identity_ok,document_dates_verified:verification.dates_ok,verification,pages,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false,limitations:['A patient/date-specific printout does not establish all chart or medication history.','Clinical date and identity checks are retained separately from report parameter checks.']}};
  data.documents=documents;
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
