import {readFile,realpath,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError,provider} from './report.mjs';
import {describePrintout,legacyPrintoutDates,pagePrintoutMetadata,verifyPrintout} from './document-printout.mjs';
import {canon,nameKey,patientLabelIdentity,savedChartIdentityMatches,sameChartPatient,validPatid,validateDocuments} from './documents.mjs';
import {jobAttempt} from './catalog-evidence.mjs';
import {snapshotBulk} from './snapshot-bulk.mjs';
import {checkSnapshotAge} from './document-preflight.mjs';
import {checkSnapshotCompact,compactSnapshots} from './snapshot-compact.mjs';
import {validateSageRequest,sageIdentityMatch,sageDob,sageCriteria} from './sage-client-search.mjs';
import {readBoundedFile} from './bounded-file.mjs';
import {inspectPrintout,readPrintout,maxPrintoutMetadataBytes} from './printout-io.mjs';
const evidence=async file=>{try{return await readFile(file);}catch{throw new ReportError('SOURCE_UNAVAILABLE','Saved source evidence could not be read.',404);}};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const reference=(parent,id)=>uuid(parent)&&typeof id==='string'&&id.startsWith(parent+':')&&/^\d{1,8}$/.test(id.slice(37));
const invalid=()=>{throw new ReportError('SOURCE_CHANGED','Saved document structure is invalid.',409);};
const hash=b=>createHash('sha256').update(b).digest('hex');
const maxSavedPrintoutProofs=32,savedPrintoutProofs=new WeakMap();
const coldReads={active:0,limit:4,queue:[],maxWaiting:4};
const cachedReads={active:0,limit:1,queue:[],maxWaiting:15};
async function readWithPrintoutSlot(lane,read){
 if(lane.active<lane.limit)lane.active++;
 else{
  if(lane.queue.length>=lane.maxWaiting){
   throw Object.assign(new ReportError('PDF_VALIDATION_UNAVAILABLE','Saved PDF inspection is busy. Retry the read.',503),{retry_after_seconds:2});
  }
  await new Promise(resolve=>lane.queue.push(resolve));
 }
 try{return await read();}
 finally{
  const next=lane.queue.shift();
  if(next)next();else lane.active--;
 }
}
export const documentCategories=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
function sameIdentity(a,b){
 if(a==null)return;
 if(!obj(a)||!obj(b)||typeof a.patid!=='string'||!/^\d{1,12}$/.test(a.patid)||typeof b.patid!=='string'||!/^\d{1,12}$/.test(b.patid)||canon(a.patid)!==canon(b.patid)||a.name!==undefined&&(typeof a.name!=='string'||!a.name.trim()||typeof b.name!=='string'||nameKey(a.name)!==nameKey(b.name)))throw new ReportError('IDENTITY_MISMATCH','Saved source identity differs from its recorded patient identity.',409);
}

// Release-directory junctions may name the same private evidence. Only the
// exact UUID file directly inside the trusted canonical directory is eligible.
export async function documentFile(dir,id,source){
 const file=path.resolve(dir,id+'.json'),no=()=>{throw new ReportError('NO_SNAPSHOT','No matching private document evidence file.',404);};
 if(path.basename(path.resolve(source))!==id+'.json')no();
 try{
  const [base,parent]=await Promise.all([realpath(dir),realpath(path.dirname(path.resolve(source)))]);
  if(parent!==base)no();
  const [actual,saved]=await Promise.all([realpath(file),realpath(source)]);
  if(actual!==path.join(base,id+'.json')||saved!==actual)no();
  return actual;
 }catch(e){if(e instanceof ReportError)throw e;throw new ReportError('SOURCE_UNAVAILABLE','Saved document evidence could not be read.',404);}
}

async function readEvidence(dir,id,j){
 const file=await documentFile(dir,id,j.result.source_file),max=16*1024*1024,isIndex=j.filters.action==='index';
 const tooLarge=()=>{throw new ReportError('SOURCE_TOO_LARGE','Document index exceeds the supported evidence size.',422);};
 const isPrintout=j.filters.action==='printout';
 const cap=isIndex?max:isPrintout?maxPrintoutMetadataBytes:null;
 const sourceUnavailable=()=>new ReportError('SOURCE_UNAVAILABLE','Saved document evidence could not be read.',404);
 const b=cap?await readBoundedFile(file,cap,{
  limited:isIndex?tooLarge:()=>new ReportError('SOURCE_TOO_LARGE','Saved printout metadata exceeds the supported evidence size. The original is retained.',422),
  changed:sourceUnavailable
 }).catch(e=>{throw e instanceof ReportError?e:sourceUnavailable();}):await evidence(file);
 if(hash(b)!==j.result.sha256)throw new ReportError('SOURCE_CHANGED','Saved document evidence failed its hash check.',409);
 try{return JSON.parse(b);}catch{throw new ReportError('SOURCE_CHANGED','Saved document evidence is not valid JSON.',409);}
}

function verifyIndex(d,j,id){
 const {identity}=d??{},r=j.result,f=j.filters;
 if(!obj(d)||d.action!=='index'||r.action!==undefined&&r.action!=='index'||d.identity_verified!==true||!obj(identity)||identity.verified_in_chart_header!==true||identity.episode_scope!=='All Episodes'||!sameChartPatient(identity,identity)||!Array.isArray(d.entries))throw new ReportError('SNAPSHOT_TYPE_MISMATCH','A verified All Episodes document index is required.',422);
 const mismatch=()=>{throw new ReportError('IDENTITY_MISMATCH','Saved index patient or episode evidence conflicts with its recorded request.',409);};
 if(!savedChartIdentityMatches(identity,identity)||r.identity!==undefined&&(!obj(r.identity)||!savedChartIdentityMatches(r.identity,identity))||r.identity_verified!==undefined&&r.identity_verified!==true)mismatch();
 for(const source of [d,d.source,r])if(source){
  for(const k of ['header','selected_client','source_patid','source_text','selected_client_verified'])if(Object.hasOwn(source,k)&&!savedChartIdentityMatches({...identity,[k]:source[k]},identity))mismatch();
  if(source.candidates===undefined)continue;
  if(!Array.isArray(source.candidates)||source.candidates.some(c=>!obj(c)))invalid();
  const selected=source.candidates.filter(c=>validPatid(c.patid)&&canon(c.patid)===canon(identity.patid));
  if(selected.length!==1||typeof selected[0].name!=='string'||!savedChartIdentityMatches({...selected[0],name:identity.name,search_name:selected[0].name},identity))mismatch();
 }
 // Validate recorded request fields using the live request contract. Older
 // snapshots can omit the request fields and retain their recorded identity.
 let request;
 if(f.patid!==undefined||f.query!==undefined){try{request=validateDocuments({action:'index',...Object.fromEntries(['patid','query','expected_name'].filter(k=>Object.hasOwn(f,k)).map(k=>[k,f[k]]))});}catch{mismatch();}}
 const query=request?.query?.trim();
 const patid=request?.patid??(validPatid(query)?query:undefined);
 if(patid!==undefined&&canon(patid)!==canon(identity.patid)||query!==undefined&&patid===undefined&&nameKey(query)!==nameKey(identity.name)||f.expected_name!==undefined&&(typeof f.expected_name!=='string'||nameKey(f.expected_name)!==nameKey(identity.name)))mismatch();
 if(d.snapshot_id!==undefined&&d.snapshot_id!==id||r.snapshot_id!==undefined&&r.snapshot_id!==id||j.id!==id||[d.parent_snapshot_id,r.parent_snapshot_id].some(x=>x!==undefined&&x!==j.parent_snapshot_id)||[d.attempt,r.attempt].some(x=>x!==undefined&&x!==jobAttempt(j)))invalid();
 if(d.snapshot_id!==undefined&&typeof identity.header!=='string'||(d.attempt!==undefined||r.attempt!==undefined)&&(r.attempt!==d.attempt||r.snapshot_id!==id||d.snapshot_id!==id||typeof identity.selected_client!=='string'))invalid();
 const t=Date.parse(d.generated_at),start=Date.parse(j.last_started_at),end=Date.parse(j.finished_at);
 if(d.generated_at!==undefined&&(typeof d.generated_at!=='string'||!Number.isFinite(t))||r.generated_at!==undefined&&r.generated_at!==d.generated_at||Number.isFinite(start)&&(!Number.isFinite(t)||t<start)||Number.isFinite(end)&&Number.isFinite(t)&&t>end)invalid();
 if(d.sections!==undefined&&(!Array.isArray(d.sections)||d.sections.some(s=>!obj(s))))invalid();
 const ids=new Set(),groups=new Map();
 for(const e of d.entries){
  const cells=e?.source?.cells;
  if(!obj(e)||!reference(id,e.document_id)||ids.has(e.document_id)||!documentCategories.includes(e.category)||!Array.isArray(cells)||cells.length!==6||cells.some(c=>typeof c!=='string')||!cells[0]||cells[0]!==e.document_type||hash(JSON.stringify([e.category,cells]))!==e.metadata_fingerprint)invalid();
  ids.add(e.document_id);groups.set(e.metadata_fingerprint,(groups.get(e.metadata_fingerprint)??0)+1);
 }
 return {ids,groups};
}

export async function readSavedIndex(store,dir,id,{exactPath=false}={}){
 const j=store.job(id),file=path.resolve(dir,id+'.json');
 if(j?.state!=='complete'||j.filters?.report!=='patient-documents'||j.filters.action!=='index'||typeof j.result?.source_file!=='string'||exactPath&&path.resolve(j.result.source_file)!==file)throw new ReportError('NO_SNAPSHOT','No completed document index matched.',404);
 const d=await readEvidence(dir,id,j);
 return {d,j,file,...verifyIndex(d,j,id)};
}

function savedPrintoutProofKey(job,id,sha256){
 if(!digest(sha256))return undefined;
 const {patid,form,start_date,end_date}=job.filters;
 const name=job.result.identity?.name;
 const chart=validPatid(patid)&&typeof name==='string'&&nameKey(name);
 return JSON.stringify([sha256,form,start_date,end_date,chart?[canon(patid),chart]:id]);
}

async function savedPrintoutPages(store,dir,id,d,job,cachedProof){
 const {result,filters:{form,start_date,end_date}}=job;
 const file=path.join(dir,`${id}.pdf`),changed=()=>new ReportError('SOURCE_CHANGED','Original PDF failed its path, size or hash check.',409);
 if(typeof d.pdf.source_file!=='string'||path.resolve(d.pdf.source_file)!==path.resolve(file))throw changed();
 const {data,bytes,sha256}=await readPrintout(file,{
  limited:()=>new ReportError('SOURCE_TOO_LARGE','Saved printout PDF exceeds the supported evidence size. The original is retained.',422),changed
 }).catch(e=>{throw e instanceof ReportError?e:new ReportError('SOURCE_UNAVAILABLE','Saved source evidence could not be read.',404);});
 if(sha256!==d.pdf.sha256||d.pdf.bytes!==undefined&&bytes!==d.pdf.bytes||
  result.pdf&&(result.pdf.sha256!==sha256||result.pdf.bytes!==undefined&&result.pdf.bytes!==bytes))throw changed();
 const review=message=>new ReportError('DOCUMENT_IDENTITY_REVIEW',message+' The original PDF is retained privately.',409);
 // A fallback reader may indent a cell or add a final newline. Keep the
 // interior whitespace, blank rows, line order, and physical pages intact.
 const textDigest=text=>hash(text);
 const edgeDigest=text=>hash(text.replace(/\r\n?/g,'\n').replace(/^[ \t]+|[ \t]+$/gm,'').replace(/\n+$/,''));
 const scope={form,start_date,end_date};
 const meaning=pages=>{
  const verification=verifyPrintout(pages,scope,d.identity);
  if(!verification.identity_ok||!verification.dates_ok||!verification.parameters_verified||verification.empty_marker)return null;
  const documents=describePrintout(pages,form,sha256);
  if(!documents?.length)return null;
  const spans=documents.map(({document_ref,...note})=>{
   const cut=document_ref.split('@')[1];
   // A changed character offset is harmless only if the cut stays on the
   // exact same extracted row of the same physical page.
   const startRow=cut===undefined?0:pages[note.first_page-1].text.slice(0,Number(cut)).split(/\r\n?|\n/).length-1;
   return {startRow,...note};
  });
  return hash(JSON.stringify([scope,canon(d.identity.patid),nameKey(d.identity.name),verification,spans]));
 };
 let proofs=savedPrintoutProofs.get(store);
 if(!proofs){proofs=new Map();savedPrintoutProofs.set(store,proofs);}
 // Meaning is specific to the verified chart and submitted filters. A queued
 // read may reuse it once its own PDF path, size and hashes have been checked.
 const key=savedPrintoutProofKey(job,id,sha256);
 let inspection=cachedProof??proofs.get(key);
 if(!inspection){
  inspection=inspectPrintout(data,()=>new ReportError('PDF_TEXT_UNAVAILABLE','Saved PDF page text and graphical coverage could not be inspected. The original is retained privately.',409)).then(pages=>{
   return Object.assign(pages.map(({page,text,coverage})=>({page,textSha256:textDigest(text),edgeSha256:edgeDigest(text),coverage})),
    {meaning:meaning(pages)});
  });
  if(proofs.size>=maxSavedPrintoutProofs)proofs.delete(proofs.keys().next().value);
  proofs.set(key,inspection);
 }
 let proof;
 try{proof=await inspection;}
 catch(error){if(proofs.get(key)===inspection)proofs.delete(key);throw error;}
 if(proofs.get(key)===inspection)proofs.set(key,proof);
 if(proof.some(p=>p.coverage==='uninspectable'))throw review('A saved PDF page contains content whose identity and dates require visual review.');
 if(proof.length!==d.pages.length||d.pages.some(({page,text,coverage},i)=>page!==proof[i].page||
  edgeDigest(text)!==proof[i].edgeSha256||coverage!==undefined&&coverage!==proof[i].coverage))
  throw review('Saved page text, count or coverage conflicts with the original PDF.');
 const pages=d.pages.map(({page,text},i)=>({page,text,coverage:proof[i].coverage}));
 if(d.pages.some(({text},i)=>textDigest(text)!==proof[i].textSha256)&&(!proof.meaning||proof.meaning!==meaning(pages)))
  throw review('Saved page identity, dates, signatures or note boundaries disagree with the original PDF.');
 return pages;
}

export async function readDocuments(store,dir,v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['snapshot_id','limit','offset','expected_action','category','document_type','status'].includes(k))||!/^[-a-f0-9]{36}$/.test(v.snapshot_id||''))throw new ReportError('INVALID_QUERY','Supply a document snapshot ID and supported paging/filter options.');
 if(v.expected_action!==undefined&&!['lookup','sage_lookup','index','printout','profile','document','documents','loc','chart'].includes(v.expected_action))throw new ReportError('INVALID_QUERY','Unsupported document snapshot type.');
 for(const k of ['category','document_type','status'])if(v[k]!==undefined&&(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250))throw new ReportError('INVALID_QUERY',`Invalid ${k} filter.`);
 const limit=v.limit??50,offset=v.offset??0;
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 const j=store.job(v.snapshot_id);
 if(!j||j.state!=='complete'||j.filters?.report!=='patient-documents'||typeof j.result?.source_file!=='string')throw new ReportError('NO_SNAPSHOT','No completed patient document snapshot matched.',404);
 if(j.filters.action!=='printout')return readSavedDocument(store,dir,v,j,limit,offset);
 const proof=savedPrintoutProofs.get(store)?.get(savedPrintoutProofKey(j,v.snapshot_id,j.result.pdf?.sha256));
 const cached=Array.isArray(proof)?proof:undefined;
 return readWithPrintoutSlot(cached?cachedReads:coldReads,()=>readSavedDocument(store,dir,v,j,limit,offset,cached));
}

async function readSavedDocument(store,dir,v,j,limit,offset,cachedProof){
 const file=path.join(dir,`${v.snapshot_id}.json`);
 const d=await readEvidence(dir,v.snapshot_id,j);
 if(!obj(d)||['entries','pages','candidates','sections','components','items'].some(k=>d[k]!==undefined&&(!Array.isArray(d[k])||d[k].some(r=>!obj(r))))||['profile','document','chart_summary','pdf'].some(k=>d[k]!==undefined&&!obj(d[k])))invalid();
 for(const [part,key] of [['profile','episodes'],['document','lines'],['document','fields'],['chart_summary','assessments']])if(d[part]?.[key]!==undefined&&(!Array.isArray(d[part][key])||d[part][key].some(r=>!obj(r))))invalid();
 if(d.profile?.source!==undefined&&!obj(d.profile.source)||d.document?.fields?.some(f=>typeof f.label!=='string')||d.pages?.some(p=>typeof p.text!=='string')||d.document?.lines?.some(l=>typeof l.text!=='string'))invalid();
 // Early releases saved controls/candidates without an action or chart identity.
 // Only unverified lookup candidates remain readable; these cannot become clinical rows.
 const legacy=d.action===undefined&&d.identity==null&&j.result.identity==null&&typeof d.controls==='string'&&Object.keys(d).every(k=>['url','form','candidates','identity','identity_verified','controls','generated_at','changed_clinical_records'].includes(k));
 const legacyCandidates=legacy&&Array.isArray(d.candidates)&&d.candidates.every(c=>typeof c.patid==='string'&&/^\d{1,12}$/.test(c.patid)&&typeof c.source_text==='string'&&Object.keys(c).every(k=>['patid','source_patid','name','source_text'].includes(k))&&(c.name===undefined||typeof c.name==='string')&&(c.source_patid===undefined||typeof c.source_patid==='string'&&/^\d{1,12}$/.test(c.source_patid)&&canon(c.source_patid)===canon(c.patid)));
 if(legacy&&(j.filters.action==='discover'&&d.candidates===undefined||j.filters.action==='index'&&legacyCandidates))throw new ReportError('NO_SNAPSHOT','Legacy evidence contains control discovery or candidates only; no verified patient index or clinical rows are available.',404);
 const action=d.action??(j.filters.action==='discover'?'discover':j.filters.action==='lookup'&&legacyCandidates&&d.identity_verified===false?'lookup':null),needsSelection=action==='lookup'&&d.state==='needs_selection'&&d.identity_verified===false&&d.identity==null&&Array.isArray(d.candidates);
 if(action!==j.filters.action&&!needsSelection||j.result.action!==undefined&&j.result.action!==action||v.expected_action&&action!==v.expected_action&&!(needsSelection&&j.filters.action===v.expected_action))throw new ReportError('SNAPSHOT_TYPE_MISMATCH','This saved snapshot belongs to a different patient tool.',409);
 if(action==='index')verifyIndex(d,j,v.snapshot_id);
 for(const [field,actions] of [['entries',['index']],['pages',['printout']],['pdf',['printout']],['profile',['profile']],['document',['document']],['chart_summary',['loc','discover']],['components',['chart']],['items',['documents']]])if(d[field]!==undefined&&!actions.includes(action))invalid();
 if(action==='sage_lookup'){
  const request=validateSageRequest(d.request),expected=validateSageRequest(Object.fromEntries(['action','last_name','first_name','dob'].filter(k=>j.filters[k]!==undefined).map(k=>[k,j.filters[k]])));
  if(d.criteria!==undefined&&JSON.stringify(d.criteria)!==JSON.stringify(sageCriteria(request)))invalid();
  if(JSON.stringify(request)!==JSON.stringify(expected)||d.method!=='Admission (Outpatient) > Client Search'||d.read_only_surface_verified!==true||d.changed_clinical_records!==false||d.identity!=null||d.identity_verified!==false||!Array.isArray(d.candidates)||d.candidates.some(c=>typeof c.name!=='string'||!c.name.trim()||typeof c.source_patid!=='string'||!/^\d{1,12}$/.test(c.source_patid)||!/[1-9]/.test(c.source_patid)||c.patid!==canon(c.source_patid)||c.dob!==sageDob(c.source_dob))||JSON.stringify(d.identity_match)!==JSON.stringify(sageIdentityMatch(request,d.candidates,d.coverage?.visible_results_exhausted===true)))invalid();
 }
 if(!['lookup','sage_lookup','discover'].includes(action)&&!obj(d.identity))throw new ReportError('IDENTITY_MISMATCH','Saved patient identity is missing or invalid.',409);
 if(!['lookup','sage_lookup','discover'].includes(action)&&d.identity_verified!==undefined&&d.identity_verified!==true)throw new ReportError('IDENTITY_MISMATCH','Saved patient identity was not verified.',409);
 sameIdentity(d.identity,d.identity);
 sameIdentity(j.result.identity,d.identity);
 if(!needsSelection&&j.filters.patid)sameIdentity({patid:j.filters.patid,...(j.filters.expected_name?{name:j.filters.expected_name}:{})},d.identity);
 if(!needsSelection&&j.filters.expected_name)sameIdentity({patid:d.identity?.patid,name:j.filters.expected_name},d.identity);
 for(const part of ['profile','document','chart_summary'])sameIdentity(d[part]?.identity,d.identity);
 let printoutDocuments;
 if(action==='printout'){
  const {identity,request,verification}=d,f=j.filters,r=j.result;
  if(!d.pdf||!Array.isArray(d.pages)||!d.pages.length||d.pages.length>200||d.pages.some((p,i)=>!obj(p)||p.page!==i+1||typeof p.text!=='string'))invalid();
  if(!validPatid(f.patid)||canon(f.patid)!==canon(identity.patid)||!savedChartIdentityMatches(identity,identity)||r.identity!==undefined&&!savedChartIdentityMatches(r.identity,identity)||!sameChartPatient(patientLabelIdentity(request?.patient),identity)||request.provider!==provider||request.verified_before_generation!==true)throw new ReportError('IDENTITY_MISMATCH','Saved printout request or patient verification evidence conflicts.',409);
  d.pages=await savedPrintoutPages(store,dir,v.snapshot_id,d,j,cachedProof);
  const computed=verifyPrintout(d.pages,f,identity);
  const agrees=k=>JSON.stringify(computed[k])===JSON.stringify(verification[k]);
  // A legacy receipt may list only the exact title-case date labels. Every
  // extracted date still has to pass the current range check before reuse.
  const datesAgree=()=>agrees('document_dates')||Array.isArray(verification.document_dates)&&JSON.stringify(legacyPrintoutDates(d.pages,computed.date_field))===JSON.stringify(verification.document_dates);
  if(d.form!==f.form||request.start_date!==f.start_date||request.end_date!==f.end_date||!computed?.identity_ok||!computed?.dates_ok||!computed.parameters_verified||computed.empty_marker||d.document_identity_verified!==true||d.document_dates_verified!==true||['document_identity_verified','document_dates_verified'].some(k=>r[k]!==undefined&&r[k]!==true)||!obj(verification)||Object.keys(computed).some(k=>k!=='document_dates'&&!agrees(k))||!datesAgree())throw new ReportError('DOCUMENT_IDENTITY_REVIEW','Saved printout identity or date verification evidence conflicts.',409);
  d.verification={...verification,document_dates:computed.document_dates};
  printoutDocuments=describePrintout(d.pages,d.form,d.pdf.sha256);
  const conflict=()=>{throw new ReportError('DOCUMENT_IDENTITY_REVIEW','Saved note boundaries or metadata conflict with the original printout pages.',409);};
  if(!printoutDocuments)conflict();
  if(Array.isArray(d.documents)){
   if(d.documents.length!==printoutDocuments.length)conflict();
   for(const [i,doc] of d.documents.entries()){
    if(!obj(doc))invalid();
    const page=printoutDocuments[i];
    if(doc.first_page!==page.first_page||doc.last_page!==page.last_page)conflict();
    for(const field of ['document_ref','document_date','service_date','date_basis','status','finalized_date','finalized_time','finalized_by']){
     if(doc[field]!=null&&doc[field]!==page[field])conflict();
     doc[field]=page[field];
    }
    // Older parsers could include the next label in a descriptive value.
    // Return these fields from the verified note span on every read.
    for(const field of ['site','service_type','note_type','service_start_time','service_end_time','provider_name'])doc[field]=page[field];
   }
  }
 }
 if(action==='document'||action==='documents'){
  const identity={...d.identity,episode_scope:'All Episodes'};
  const supplemental=[...(j.result.identity!=null?[j.result.identity]:[]),...(d.document?.identity!==undefined?[d.document.identity]:[])];
  // Older completion metadata could repeat only the patient ID.
  const sources=[d.identity,...supplemental.map(source=>j.result.metadata_fingerprint===undefined&&obj(source)&&source.name===undefined?{...source,name:identity.name}:source)];
  if(sources.some(source=>!savedChartIdentityMatches(source,identity))||j.result.identity_verified!==undefined&&j.result.identity_verified!==true||d.document?.source_selection_verified!==undefined&&d.document.source_selection_verified!==true||d.document?.preview_identity_context_verified!==undefined&&d.document.preview_identity_context_verified!==true)throw new ReportError('IDENTITY_MISMATCH','Saved document patient, episode or verification evidence conflicts.',409);
 }
 if(action==='document'){
  if(!obj(d.document)||!reference(j.filters.index_snapshot_id,j.filters.document_id)||d.index_snapshot_id!==j.filters.index_snapshot_id||d.document_id!==j.filters.document_id||!digest(d.parent_sha256))invalid();
  if(d.document?.document!==undefined&&(!obj(d.document.document)||d.document.document.document_id!==d.document_id))invalid();
  for(const k of ['index_snapshot_id','document_id','parent_sha256'])if(j.result[k]!==undefined&&j.result[k]!==d[k])invalid();
  const ref=d.document.document;
  if(j.result.metadata_fingerprint!==undefined){
   if(!digest(j.result.metadata_fingerprint)||j.result.metadata_fingerprint!==ref?.metadata_fingerprint||ref.source_metadata===undefined)invalid();
   if(d.identity_verified!==true||j.result.identity_verified!==true||!j.result.identity||!d.document.identity||d.document.source_selection_verified!==true||d.document.preview_identity_context_verified!==true)throw new ReportError('IDENTITY_MISMATCH','Saved document publication lacks its required verification evidence.',409);
  }
  if(ref?.source_metadata!==undefined){
   const cells=ref.source_metadata;
   if(!Array.isArray(cells)||cells.length!==6||cells.some(c=>typeof c!=='string')||cells[0]!==ref.document_type||typeof ref.category!=='string'||createHash('sha256').update(JSON.stringify([ref.category,cells])).digest('hex')!==ref.metadata_fingerprint)invalid();
  }
  if(d.document?.preview_pdf!==undefined){
   const x=d.document.source_extraction,pdf=d.document.preview_pdf,lines=d.document.lines;
   if(!obj(pdf)||!Number.isInteger(pdf.pages)||pdf.pages<1||pdf.pages>200||x?.method!=='verified_embedded_pdf'||x.page_count!==pdf.pages||x.all_pdf_pages_processed!==true||!Array.isArray(x.page_metadata)||x.page_metadata.length!==pdf.pages||x.page_metadata.some(m=>!obj(m))||!Array.isArray(lines))invalid();
   let last=1;const counts=Array(pdf.pages).fill(0);
   for(const [i,l]of lines.entries()){if(l.line!==i+1||!Number.isInteger(l.page)||l.page<last||l.page>pdf.pages||!l.text.trim())invalid();counts[l.page-1]++;last=l.page;}
   if(x.page_metadata.some((m,i)=>m.page!==i+1||m.line_count!==counts[i]||m.text_available!==(counts[i]>0)||!digest(m.text_sha256))||x.pdf_text_pages!==counts.filter(n=>n>0).length||d.document.text_sha256!==createHash('sha256').update(JSON.stringify(lines)).digest('hex'))invalid();
   await (await import('./document-pdf.mjs')).verifySavedPdf(dir,v.snapshot_id,pdf);
  }else if(d.document?.source_extraction?.method==='verified_embedded_pdf')invalid();
  if(d.document?.rendered_images!==undefined){if(!Array.isArray(d.document.rendered_images)||d.document.source_extraction?.method!=='verified_rendered_image_preview'||d.document.lines?.length!==0||d.document.source_extraction.image_count!==d.document.rendered_images.length)invalid();await (await import('./document-images.mjs')).verifyImages(dir,v.snapshot_id,d.document.rendered_images);}
 }
 if(action==='documents'){
  const ids=j.filters.document_ids;
  if(!uuid(j.filters.index_snapshot_id)||d.index_snapshot_id!==j.filters.index_snapshot_id||!digest(d.parent_sha256)||!Array.isArray(ids)||ids.length<1||ids.length>5||new Set(ids).size!==ids.length||ids.some(id=>!reference(d.index_snapshot_id,id))||!Array.isArray(d.items)||d.items.length!==ids.length)invalid();
  for(const [i,item]of d.items.entries())if(item.document_id!==ids[i]||!['preview_captured','failed','not_attempted'].includes(item.state)||(item.state==='not_attempted'?item.snapshot_id!==null:!uuid(item.snapshot_id))||item.sha256!==undefined&&!digest(item.sha256))invalid();
  const counts={requested:ids.length,captured:d.items.filter(i=>i.state==='preview_captured').length,failed:d.items.filter(i=>i.state==='failed').length,not_attempted:d.items.filter(i=>i.state==='not_attempted').length};
  if(!obj(d.counts)||Object.entries(counts).some(([k,n])=>d.counts[k]!==n)||d.records!==undefined&&d.records!==ids.length||d.stop_error!=null&&!obj(d.stop_error)||d.batch_status!==(counts.captured<ids.length||d.stop_error!=null?'partial':'complete'))invalid();
  for(const k of ['index_snapshot_id','parent_sha256','batch_status'])if(j.result[k]!==undefined&&j.result[k]!==d[k])invalid();
 }
 let rows=({lookup:d.candidates,sage_lookup:d.candidates,index:d.entries,printout:d.pages,profile:d.profile?.episodes,document:d.document?.lines,documents:d.items,loc:d.chart_summary?.assessments,discover:d.chart_summary?.assessments,chart:d.components})[action];
 if(action==='document'&&d.document.rendered_images)rows=d.document.rendered_images;
 if(d.chart_summary?.assessment_state!==undefined){const s=d.chart_summary;if(!['available','visible_empty','unavailable'].includes(s.assessment_state)||!Array.isArray(s.assessments)||(s.assessment_state==='available')!==!!s.assessments.length||s.records!==undefined&&s.records!==(s.assessment_state==='unavailable'?null:s.assessments.length))invalid();}
 const filters=Object.fromEntries(['category','document_type','status'].filter(k=>v[k]!==undefined).map(k=>[k,v[k].trim()]));
 if(Object.keys(filters).length&&!d.entries)throw new ReportError('INVALID_QUERY','Document metadata filters require a saved document index.');
 if(d.entries)rows=rows.filter(r=>Object.entries(filters).every(([k,value])=>String(r[k]??'').toLowerCase()===value.toLowerCase()));
 if(!Array.isArray(rows))throw new ReportError('NO_SNAPSHOT','This snapshot contains control discovery only.',404);
 const pageRows=rows.slice(offset,offset+limit);
 const {controls,entries,pages,candidates,components,items,...source}=d;
 if(action==='documents')source.coverage={...source.coverage,child_source_hashes_rechecked:false,child_status_basis:'Saved batch manifest metadata only; read each child snapshot to verify its evidence hash.'};
 if(source.profile){const {episodes,...profile}=source.profile;const {header_semantics,header_cells,...meta}=profile.source||{};source.profile={...profile,source:{...meta,raw_header_evidence_in_source_file:!!header_semantics}};}
 if(source.document){const {lines,text,fields,rendered_images,...document}=source.document;source.document={...document,field_labels:[...new Set((fields||[]).map(f=>f.label))],field_count:fields?.length||0,...(rendered_images?{rendered_image_count:rendered_images.length,text_available:false}:{} )};}
 if(source.document?.source_extraction?.method==='verified_paginated_pdf_preview'||source.document?.coverage?.paginated_preview===true){
  const x=source.document.source_extraction,total=x?.reported_page_count;
  if(!obj(x)||x.method!=='verified_paginated_pdf_preview'||!Number.isSafeInteger(total)||total<1||total>100||x.captured_page_count!==total||x.all_reported_pages_captured!==true||!Array.isArray(x.page_metadata)||x.page_metadata.length!==total||x.page_metadata.some((m,i)=>!obj(m)||m.page!==i+1||!digest(m.sha256)||!Number.isSafeInteger(m.line_count)||m.line_count<1||!Number.isSafeInteger(m.bytes)||m.bytes<1))invalid();
  const counts=Array(total).fill(0);let last=1;
  for(const r of rows){if(!Number.isSafeInteger(r.page)||r.page<last||r.page>total)invalid();counts[r.page-1]++;last=r.page;}
  if(x.page_metadata.some((m,i)=>m.line_count!==counts[i]))invalid();
  const selected=new Set(pageRows.map(r=>r.page));source.document.source_extraction={...x,page_metadata:x.page_metadata.filter(m=>selected.has(m.page)),page_metadata_scope:'pages_present_in_returned_lines',page_metadata_total:total};
 }
 if(source.chart_summary){const {assessments,source_table,source_tables,table_layout,...summary}=source.chart_summary;source.chart_summary=summary;}
 if(d.pages){delete source.documents;delete source.derived_documents;Object.assign(source,pagePrintoutMetadata(d,{limit,offset},printoutDocuments));}
 return {snapshot_id:j.id,source:{...source,source_file:file,sha256:j.result.sha256},record_unit:d.items?'requested document previews':d.components?'captured chart components':d.pages?'pages':d.entries?'document index rows':d.profile?'visible episode options':d.document?.rendered_images?'rendered preview images':d.document?'visible document text lines':d.chart_summary?'recorded ASAM assessment rows':'patient candidates',...(Object.keys(filters).length?{filters}:{}),records:d.chart_summary?.assessment_state==='unavailable'?null:rows.length,limit,offset,next_offset:offset+limit<rows.length?offset+limit:null,rows:pageRows};
}

export function patientSnapshots(store,v={}){
 checkSnapshotCompact(v?.compact);
 if(v?.compact===true){const {compact,...args}=v;const q=compactSnapshots(patientSnapshots(store,args));if(q.patients)for(const p of q.patients)for(const a of Object.values(p.actions))if(a.next_query)a.next_query.arguments.compact=true;return q;}
 if(v&&Object.hasOwn(v,'compact')){const {compact,...args}=v;return patientSnapshots(store,args);}
 if(v&&Object.hasOwn(v,'patids'))return snapshotBulk(store,v);
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['patid','action','limit','offset','max_age_minutes'].includes(k))||typeof v.patid!=='string'||!/^\d{1,12}$/.test(v.patid))throw new ReportError('INVALID_QUERY','Supply an exact numeric patient ID and optional action/limit/offset/max_age_minutes.');
 checkSnapshotAge(v.max_age_minutes);
 if(v.action!==undefined&&!['index','printout','profile','document','documents','loc','discover','chart'].includes(v.action))throw new ReportError('INVALID_QUERY','Choose a supported patient snapshot action.');
 const limit=v.limit??20,offset=v.offset??0,patid=v.patid.replace(/^0+(?=\d)/,'');
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 const where="state='complete' AND json_extract(d,'$.filters.report')='patient-documents' AND json_extract(d,'$.result.identity.patid')=?"+(v.action?" AND json_extract(d,'$.filters.action')=?":""),args=[patid,...(v.action?[v.action]:[])];
 const records=store.stmt(`SELECT COUNT(*) n FROM jobs WHERE ${where}`).get(...args).n;
 const snapshots=store.stmt(`SELECT d FROM jobs WHERE ${where} ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r=>{const j=JSON.parse(r.d);return {snapshot_id:j.id,action:j.filters.action,generated_at:j.result.generated_at||j.finished_at,identity:j.result.identity,records:j.result.records??j.result.pages??null,coverage:j.result.coverage,source_file:j.result.source_file,sha256:j.result.sha256,...(j.filters.index_snapshot_id?{index_snapshot_id:j.filters.index_snapshot_id,document_id:j.filters.document_id}:{}),saved_not_live:true};});
 const pre=v.max_age_minutes===undefined?null:snapshotBulk(store,{patids:[patid],actions:v.action?[v.action]:['index','printout','profile','document','documents','loc','discover','chart'],max_age_minutes:v.max_age_minutes});
 return {patid,identity_policy:'PCNX chart ID normalized from displayed numeric padding; original source ID remains in identity.',records,limit,offset,next_offset:offset+snapshots.length<records?offset+snapshots.length:null,snapshots,...(pre?{preflight:{observed_at:pre.observed_at,max_age_minutes:pre.max_age_minutes,selection:'Newest completed snapshot per action, independent of the inventory page offset.',actions:Object.fromEntries(Object.entries(pre.patients[0].actions).map(([a,r])=>[a,r.preflight])),limits:pre.preflight_limits}}:{})};
}
