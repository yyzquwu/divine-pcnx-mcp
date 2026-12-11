import {readFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';
import {canon,nameKey} from './documents.mjs';
import {queryNameMatches} from './document-store.mjs';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
const states=['unread','ambiguous','queued','running','waiting_sign_in','failed','preview_captured'];
const hash=b=>createHash('sha256').update(b).digest('hex');
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const fail=(code,message,status=409)=>{throw new ReportError(code,message,status);};
const guidance={unread:'Request a read-only detail using this exact index snapshot and document_id.',ambiguous:'Metadata is duplicated in the parent index. Obtain a stable source identifier or independently verified printout; do not choose a row by ordinal.',queued:'Poll the existing latest_job_id; do not submit a duplicate request.',running:'Poll the existing latest_job_id until it finishes.',waiting_sign_in:'Complete normal PCNX verification, then resume the existing queue.',failed:'Review failure_code and the existing job. A previous saved detail may still be available; refresh the index if source metadata changed.',preview_captured:'Read latest_detail_snapshot_id through the saved detail reader, which rechecks evidence hashes.'};
const counts=()=>Object.fromEntries(states.map(s=>[s,0]));
function checkFilters(v){
 for(const [k,allowed,max] of [['categories',cats,8],['states',states,7],['document_types',null,30]])if(v[k]!==undefined&&(!Array.isArray(v[k])||!v[k].length||v[k].length>max||v[k].some(x=>typeof x!=='string'||!x.trim()||x.length>250||allowed&&!allowed.includes(x))||new Set(v[k]).size!==v[k].length))fail('INVALID_QUERY',`Use distinct exact supported ${k}; document types match the recorded title.`,400);
}
function completionValid(j,dir,identity,parentHash){
 const r=j.result;
 return j.state==='complete'&&uuid.test(j.id)&&r?.action==='document'&&typeof r.source_file==='string'&&path.resolve(r.source_file)===path.resolve(dir,j.id+'.json')&&/^[a-f0-9]{64}$/.test(r.sha256||'')&&r.identity_verified===true&&typeof r.identity?.patid==='string'&&(r.identity.patid===identity.patid||canon(r.identity.patid)===canon(identity.patid))&&typeof r.identity.name==='string'&&(r.identity.name===identity.name||nameKey(r.identity.name)===nameKey(identity.name))&&['index_snapshot_id','document_id'].every(k=>r[k]===undefined||r[k]===j.filters[k])&&(r.parent_sha256===undefined||r.parent_sha256===parentHash);
}

async function coverageBatch(store,dir,v){
 if(!obj(v)||Object.keys(v).some(k=>!['indexes','rows_per_index','categories','document_types','states'].includes(k)))fail('INVALID_QUERY','Use indexes, rows_per_index and supported filters for bulk coverage.',400);
 const ii=v.indexes,n=v.rows_per_index??2;
 if(!Array.isArray(ii)||!ii.length||ii.length>25||ii.some(x=>!obj(x)||Object.keys(x).some(k=>!['index_snapshot_id','expected_patid'].includes(k))||!uuid.test(x.index_snapshot_id||'')||typeof x.expected_patid!=='string'||!/^\d{1,12}$/.test(x.expected_patid))||new Set(ii.map(x=>x.index_snapshot_id)).size!==ii.length||!Number.isSafeInteger(n)||n<0||n>10)fail('INVALID_QUERY','Use 1–25 distinct exact index IDs, each with its expected numeric-string chart ID, and 0–10 rows_per_index.',400);
 checkFilters(v);const filters=Object.fromEntries(['categories','document_types','states'].filter(k=>v[k]!==undefined).map(k=>[k,v[k]])),results=[];
 // Verify one bounded source file at a time. Never cache an unverified file or
 // let one unavailable patient become an empty result for the other patients.
 for(const x of ii)try{
  const q=await documentCoverage(store,dir,{...x,...filters,limit:Math.max(1,n)}),{observed_at,limit,offset,rows,next_query,...summary}=q,next=n<q.records?n:null;
  results.push({...x,state:q.records?'available':'empty',...summary,rows:n?rows:[],next_offset:next,...(next!==null?{next_query:{tool:'pcnx_document_coverage',arguments:{...x,...filters,limit:Math.max(1,n),offset:next}}}:{})});
 }catch(e){results.push({...x,state:'unavailable',records:null,rows:null,total_index_rows:null,next_offset:null,error:{code:e instanceof ReportError?e.code:'SOURCE_READ_FAILED',message:e instanceof ReportError?e.message:'Saved coverage could not be verified. No document-absence conclusion can be drawn.'}});}
 return {read_only:true,live_refresh_performed:false,observed_at:new Date().toISOString(),index_count:ii.length,rows_per_index:n,filters,results,review_counts:{available:results.filter(r=>r.state==='available').length,empty:results.filter(r=>r.state==='empty').length,unavailable:results.filter(r=>r.state==='unavailable').length},limitations:['Every available parent index was rehashed and checked against the expected chart ID. Hashes of subsequent detail files are not rechecked by this coverage manifest.','State counts and category coverage describe the full saved index; records and matched_states describe the exact filtered selection.','No matching index rows is not proof that a clinical document is absent, overdue or incomplete. No care, compliance, housing or monday.com update decision is made.']};
}
export async function documentCoverage(store,dir,v){
 if(v&&Object.hasOwn(v,'indexes'))return coverageBatch(store,dir,v);
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['index_snapshot_id','expected_patid','limit','offset','categories','document_types','states'].includes(k))||!uuid.test(v.index_snapshot_id||''))fail('INVALID_QUERY','Supply an exact index_snapshot_id and supported paging or filter options.',400);
 checkFilters(v);
 if(v.expected_patid!==undefined&&(typeof v.expected_patid!=='string'||!/^\d{1,12}$/.test(v.expected_patid)))fail('INVALID_QUERY','expected_patid must be a numeric-string chart ID of 1–12 digits.',400);
 const limit=v.limit??50,offset=v.offset??0;if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)fail('INVALID_QUERY','Limit must be 1–100 and offset a nonnegative safe integer.',400);
 const id=v.index_snapshot_id,j=store.job(id),file=path.resolve(dir,id+'.json');
 if(!j||j.state!=='complete'||j.filters?.report!=='patient-documents'||j.filters.action!=='index'||typeof j.result?.source_file!=='string'||path.resolve(j.result.source_file)!==file)fail('NO_SNAPSHOT','No completed document index matched this exact source path.',404);
 let b;try{if((await stat(file)).size>16*1024*1024)fail('SOURCE_TOO_LARGE','Parent index exceeds the supported evidence size.',422);b=await readFile(file);}catch(e){if(e instanceof ReportError)throw e;fail('SOURCE_UNAVAILABLE','The saved parent index could not be read.',404);}
 if(b.length>16*1024*1024)fail('SOURCE_TOO_LARGE','Parent index exceeds the supported evidence size.',422);if(hash(b)!==j.result.sha256)fail('SOURCE_CHANGED','Parent index failed its original hash check.');
 let d;try{d=JSON.parse(b);}catch{fail('SOURCE_CHANGED','Parent index is not valid saved JSON.');}
  if(!obj(d)||d.action!=='index'||d.identity_verified!==true||d.identity?.verified_in_chart_header!==true||typeof d.identity.name!=='string'||!d.identity.name.trim()||typeof d.identity.patid!=='string'||!/^\d{1,12}$/.test(d.identity.patid)||d.identity.episode_scope!=='All Episodes'||!Array.isArray(d.entries))fail('SNAPSHOT_TYPE_MISMATCH','A verified All Episodes document index is required.',422);
  if(v.expected_patid!==undefined&&canon(v.expected_patid)!==canon(d.identity.patid))fail('IDENTITY_MISMATCH','The verified parent index does not match the expected chart ID.');
  if(j.filters.patid!==undefined&&(typeof j.filters.patid!=='string'||canon(j.filters.patid)!==canon(d.identity.patid)))fail('IDENTITY_MISMATCH','The parent index identity differs from its requested patient.');
  if(j.filters.expected_name!==undefined&&(typeof j.filters.expected_name!=='string'||!j.filters.expected_name.trim()||nameKey(j.filters.expected_name)!==nameKey(d.identity.name)))fail('IDENTITY_MISMATCH','The parent index identity differs from its requested name.');
  if(j.filters.query!==undefined&&!queryNameMatches(j.filters.query,d.identity))fail('IDENTITY_MISMATCH','The parent index identity differs from its requested name.');
  if(j.result.identity!=null&&(!obj(j.result.identity)||typeof j.result.identity.patid!=='string'||typeof j.result.identity.name!=='string'||canon(j.result.identity.patid)!==canon(d.identity.patid)||nameKey(j.result.identity.name)!==nameKey(d.identity.name)))fail('IDENTITY_MISMATCH','The parent index identity differs from its saved completion metadata.');
  if(d.sections!==undefined&&(!Array.isArray(d.sections)||d.sections.some(s=>!obj(s))))fail('SOURCE_CHANGED','Parent category metadata is invalid.');
 const ids=new Set(),groups=new Map();
 for(const e of d.entries){
   if(!obj(e))fail('SOURCE_CHANGED','Parent document references or source metadata could not be verified.');
   const cells=e.source?.cells;
  if(typeof e.document_id!=='string'||!e.document_id.startsWith(id+':')||!/^\d{1,8}$/.test(e.document_id.slice(id.length+1))||ids.has(e.document_id)||!cats.includes(e.category)||!Array.isArray(cells)||cells.length!==6||cells.some(s=>typeof s!=='string')||!cells[0]||e.document_type!==cells[0]||e.metadata_fingerprint!==hash(JSON.stringify([e.category,cells])))fail('SOURCE_CHANGED','Parent document references or source metadata could not be verified.');
  ids.add(e.document_id);groups.set(e.metadata_fingerprint,(groups.get(e.metadata_fingerprint)||0)+1);
 }
 const latest=new Map(),captured=new Map(),sql="SELECT d FROM jobs WHERE json_extract(d,'$.filters.report')='patient-documents' AND json_extract(d,'$.filters.action')='document' AND json_extract(d,'$.filters.index_snapshot_id')=? ORDER BY rowid DESC";
  for(const r of store.stmt(sql).iterate(id)){const job=JSON.parse(r.d),doc=job.filters.document_id;if(!ids.has(doc))continue;if(!latest.has(doc))latest.set(doc,job);if(!captured.has(doc)&&completionValid(job,dir,d.identity,j.result.sha256))captured.set(doc,job);}
 const totals=counts(),rows=d.entries.map(e=>{
  const last=latest.get(e.document_id),saved=captured.get(e.document_id),duplicate=groups.get(e.metadata_fingerprint)>1,badCompletion=last?.state==='complete'&&last!==saved;
  const state=duplicate?'ambiguous':!last?'unread':badCompletion?'failed':last.state==='complete'?'preview_captured':['queued','running','waiting_sign_in','failed'].includes(last.state)?last.state:'failed';totals[state]++;
  return {document_id:e.document_id,category:e.category,document_type:e.document_type,episode:e.episode??null,document_date:e.document_date??null,service_date:e.service_date??null,date_basis:e.date_basis??null,time:e.time??null,author:e.author??null,status:e.status??null,historical:e.historical===true,source_record_id:e.source_record_id??null,metadata_fingerprint:e.metadata_fingerprint,source_metadata:e.source.cells,duplicate_metadata_rows:groups.get(e.metadata_fingerprint),eligible_unique_preview:!duplicate,state,latest_job_id:last?.id??null,latest_job_state:last?.state??null,latest_detail_snapshot_id:saved?.id??null,detail_captured_at:saved?.finished_at||saved?.result?.generated_at||null,failure_code:badCompletion?'DETAIL_METADATA_UNVERIFIED':last?.state==='failed'?last.code||'DETAIL_FAILED':last&&!['complete','queued','running','waiting_sign_in','failed'].includes(last.state)?'UNKNOWN_JOB_STATE':null,preview_recorded_at_completion:!!saved,detail_hash_rechecked:false,source_original_verified:false,recovery:guidance[state]};
 });
 const sections=Array.isArray(d.sections)?d.sections:[],categories=cats.map(category=>{
  const rr=rows.filter(r=>r.category===category),ss=sections.filter(s=>s.category===category),s=ss.length===1?ss[0]:null,cc=counts();for(const r of rr)cc[r.state]++;
   return {category,captured_index_rows:rr.length,source_total:Number.isSafeInteger(s?.source_total)&&s.source_total>=0?s.source_total:null,captured_pages:s?.captured_pages??null,view_exhausted:s?.view_exhausted===true,count_verified:s?.count_verified===true&&s.captured_rows===rr.length&&s.source_total===rr.length,rejected_rows:Array.isArray(s?.rejected_rows)?s.rejected_rows.length:null,states:cc};
 });
 const dup=[...groups.values()].filter(n=>n>1),indexComplete=d.coverage?.all_visible_category_pages_captured===true&&categories.every(c=>c.view_exhausted&&c.count_verified);
 const filtered=rows.filter(r=>(!v.categories||v.categories.includes(r.category))&&(!v.document_types||v.document_types.includes(r.document_type))&&(!v.states||v.states.includes(r.state))),matched=counts(),filters=Object.fromEntries(['categories','document_types','states'].filter(k=>v[k]!==undefined).map(k=>[k,v[k]]));for(const r of filtered)matched[r.state]++;
 return {index_snapshot_id:id,identity:d.identity,observed_at:new Date().toISOString(),read_only:true,live_refresh_performed:false,source:{source_file:file,sha256:j.result.sha256,parent_hash_verified:true,generated_at:d.generated_at||j.finished_at||null},parent_coverage:d.coverage??null,coverage:{captured_index_only:true,index_capture_complete:indexComplete,longitudinal_completeness:false,all_original_documents_verified:false,subsequent_detail_hashes_rechecked:false,detail_status_basis:'Matching saved job completion metadata only; detail files were not opened or rehashed by this manifest.',latest_job_selection:'Newest matching job insertion per exact document_id; previous completed captures are retained separately.',limitations:['Index rows and duplicate metadata are not counts of unique clinical documents.','Unique metadata permits a preview attempt; it does not prove this form supports a read-only preview.','A completed preview is not an independently verified original or full document.','Unread, incomplete, unavailable, or failed evidence does not prove the patient lacks that document.']},total_index_rows:rows.length,categories,duplicate_metadata_groups:dup.length,duplicate_metadata_rows:dup.reduce((n,c)=>n+c,0),duplicate_metadata_extra_rows:dup.reduce((n,c)=>n+c-1,0),eligible_unique_preview_count:rows.filter(r=>r.eligible_unique_preview).length,preview_recorded_at_completion_count:rows.filter(r=>r.preview_recorded_at_completion).length,states:totals,record_unit:'captured document index rows',filters,matched_states:matched,records:filtered.length,limit,offset,next_offset:offset+limit<filtered.length?offset+limit:null,...(offset+limit<filtered.length?{next_query:{tool:'pcnx_document_coverage',arguments:{...v,limit,offset:offset+limit}}}:{}),rows:filtered.slice(offset,offset+limit)};
}
