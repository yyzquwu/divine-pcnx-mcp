import {readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';
import {pagePrintoutMetadata} from './document-printout.mjs';
import {canon,nameKey} from './documents.mjs';
import {snapshotBulk} from './snapshot-bulk.mjs';
import {checkSnapshotAge} from './document-preflight.mjs';
import {checkSnapshotCompact,compactSnapshots} from './snapshot-compact.mjs';
import {validateSageRequest,sageIdentityMatch,sageMatchAgrees,sageDob,sageCriteria} from './sage-client-search.mjs';
const evidence=async file=>{try{return await readFile(file);}catch{throw new ReportError('SOURCE_UNAVAILABLE','Saved source evidence could not be read.',404);}};
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const reference=(parent,id)=>uuid(parent)&&typeof id==='string'&&id.startsWith(parent+':')&&/^\d{1,8}$/.test(id.slice(37));
const invalid=()=>{throw new ReportError('SOURCE_CHANGED','Saved document structure is invalid.',409);};
// DEFECT-DOCS-06 (Dec 3 2026): a name-only request (filters.query) is rechecked against the saved identity the way
// filters.expected_name is: a nonblank string with the same name key as the saved name. It refuses only a saved name that
// differs; a saved identity with no name has nothing to contradict and is decided by the other checks, as before.
// Pure; used by all three readers.
export function queryNameMatches(query,identity){
 if(typeof query!=='string'||!query.trim())return false;
 if(!obj(identity)||identity.name===undefined)return true;
 return typeof identity.name==='string'&&nameKey(query)===nameKey(identity.name);
}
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

// DEFECT-DOCS-05 (Dec 3 2026): is the printout PDF recorded in a saved printout (pdf.source_file) the file
// <dir>/<snapshot id>.pdf? Yes when its text resolves to that path (the only rule before Dec 3, unchanged) or, as
// documentFile and verifySavedPdf decide for the JSON and the preview PDF, when its name is exactly <id>.pdf, its folder
// resolves to the real folder of dir, and it resolves to the same real file as <dir>/<id>.pdf, which is itself that
// folder's <id>.pdf. Anything else is no, including a path that cannot be resolved (refused as SOURCE_CHANGED, as
// before). Reads file-system metadata only (realpath), never the bytes; the hash check stays with the caller.
// Returns {accepted, rule}: rule 'same_text' (accepted before Dec 3 too), 'same_real_file' (new), or null.
export async function printoutPdfMatch(source,dir,id){
 const no={accepted:false,rule:null};
 if(typeof source!=='string')return no;
 const pdf=path.join(dir,`${id}.pdf`),s=path.resolve(source);
 if(s===path.resolve(pdf))return {accepted:true,rule:'same_text'};
 if(typeof id!=='string'||!/^[-a-f0-9]{36}$/.test(id)||path.basename(s)!==`${id}.pdf`)return no;
 try{
  const [base,parent]=await Promise.all([realpath(dir),realpath(path.dirname(s))]);
  if(parent!==base)return no;
  const [actual,saved]=await Promise.all([realpath(pdf),realpath(s)]);
  return actual===path.join(base,`${id}.pdf`)&&saved===actual?{accepted:true,rule:'same_real_file'}:no;
 }catch{return no;}
}

export async function readDocuments(store,dir,v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['snapshot_id','limit','offset','expected_action','category','document_type','status'].includes(k))||!/^[-a-f0-9]{36}$/.test(v.snapshot_id||''))throw new ReportError('INVALID_QUERY','Supply a document snapshot ID and supported paging/filter options.');
 if(v.expected_action!==undefined&&!['lookup','sage_lookup','index','printout','profile','document','documents','loc','chart'].includes(v.expected_action))throw new ReportError('INVALID_QUERY','Unsupported document snapshot type.');
 for(const k of ['category','document_type','status'])if(v[k]!==undefined&&(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250))throw new ReportError('INVALID_QUERY',`Invalid ${k} filter.`);
 const limit=v.limit??50,offset=v.offset??0;
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Limit must be 1–100 and offset nonnegative.');
 const j=store.job(v.snapshot_id),file=path.join(dir,`${v.snapshot_id}.json`);
 if(!j||j.state!=='complete'||j.filters?.report!=='patient-documents'||typeof j.result?.source_file!=='string')throw new ReportError('NO_SNAPSHOT','No completed patient document snapshot matched.',404);
 const b=await evidence(await documentFile(dir,v.snapshot_id,j.result.source_file));
 if(createHash('sha256').update(b).digest('hex')!==j.result.sha256)throw new ReportError('SOURCE_CHANGED','Saved document evidence failed its hash check.',409);
 let d;try{d=JSON.parse(b);}catch{throw new ReportError('SOURCE_CHANGED','Saved document evidence is not valid JSON.',409);}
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
 for(const [field,actions] of [['entries',['index']],['pages',['printout']],['profile',['profile']],['document',['document']],['chart_summary',['loc','discover']],['components',['chart']],['items',['documents']]])if(d[field]!==undefined&&!actions.includes(action))invalid();
 if(action==='sage_lookup'){
  const request=validateSageRequest(d.request),expected=validateSageRequest(Object.fromEntries(['action','last_name','first_name','dob'].filter(k=>j.filters[k]!==undefined).map(k=>[k,j.filters[k]])));
  if(d.criteria!==undefined&&JSON.stringify(d.criteria)!==JSON.stringify(sageCriteria(request)))invalid();
  if(JSON.stringify(request)!==JSON.stringify(expected)||d.method!=='Admission (Outpatient) > Client Search'||d.read_only_surface_verified!==true||d.changed_clinical_records!==false||d.identity!=null||d.identity_verified!==false||!Array.isArray(d.candidates)||d.candidates.some(c=>typeof c.name!=='string'||!c.name.trim()||typeof c.source_patid!=='string'||!/^\d{1,12}$/.test(c.source_patid)||!/[1-9]/.test(c.source_patid)||c.patid!==canon(c.source_patid)||c.dob!==sageDob(c.source_dob))||!sageMatchAgrees(d.identity_match,sageIdentityMatch(request,d.candidates,d.coverage?.visible_results_exhausted===true)))invalid();
  // A lookup saved before Dec 3 2026 is served with the fields added since (recomputed from its verified rows).
  d.identity_match=sageIdentityMatch(request,d.candidates,d.coverage?.visible_results_exhausted===true);
 }
 if(!['lookup','sage_lookup','discover'].includes(action)&&!obj(d.identity))throw new ReportError('IDENTITY_MISMATCH','Saved patient identity is missing or invalid.',409);
 if(!['lookup','sage_lookup','discover'].includes(action)&&d.identity_verified!==undefined&&d.identity_verified!==true)throw new ReportError('IDENTITY_MISMATCH','Saved patient identity was not verified.',409);
 sameIdentity(d.identity,d.identity);
 sameIdentity(j.result.identity,d.identity);
 if(!needsSelection&&j.filters.patid)sameIdentity({patid:j.filters.patid,...(j.filters.expected_name?{name:j.filters.expected_name}:{})},d.identity);
 if(!needsSelection&&j.filters.expected_name)sameIdentity({patid:d.identity?.patid,name:j.filters.expected_name},d.identity);
 if(!needsSelection&&j.filters.query!==undefined&&d.identity!=null&&!queryNameMatches(j.filters.query,d.identity))throw new ReportError('IDENTITY_MISMATCH','Saved source identity differs from its recorded patient identity.',409);
 for(const part of ['profile','document','chart_summary'])sameIdentity(d[part]?.identity,d.identity);
 if(action==='document'){
  if(!reference(j.filters.index_snapshot_id,j.filters.document_id)||d.index_snapshot_id!==j.filters.index_snapshot_id||d.document_id!==j.filters.document_id||!digest(d.parent_sha256))invalid();
  if(d.document?.document!==undefined&&(!obj(d.document.document)||d.document.document.document_id!==d.document_id))invalid();
  for(const k of ['index_snapshot_id','document_id','parent_sha256'])if(j.result[k]!==undefined&&j.result[k]!==d[k])invalid();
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
 if(action==='printout'&&!d.pdf)invalid();
 if(d.pdf){const pdf=path.join(dir,`${v.snapshot_id}.pdf`);if(!(await printoutPdfMatch(d.pdf.source_file,dir,v.snapshot_id)).accepted||createHash('sha256').update(await evidence(pdf)).digest('hex')!==d.pdf.sha256)throw new ReportError('SOURCE_CHANGED','Original PDF failed its path/hash check.',409);}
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
 if(d.pages){delete source.documents;delete source.derived_documents;Object.assign(source,pagePrintoutMetadata(d,{limit,offset}));}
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
