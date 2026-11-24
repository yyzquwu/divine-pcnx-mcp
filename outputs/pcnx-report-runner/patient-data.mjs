import { ReportError } from './report.mjs';
import { isoDate } from './history.mjs';
import { patientNameFields } from './catalog-plans-drafts.mjs';
import { catalogScopeIssue } from './catalog-evidence.mjs';

import { patientDefinitions as defs, patientDomains, patientReports, identityPolicy as identity, selectionNote as selection, patientSource as resolvePatientSource } from './source-context.mjs';
export { patientDomains, patientReports };
const noMatch = 'No matching rows in this saved source and query scope. This does not establish absence of enrollment, coverage, services, financial records, medications or diagnoses.';
const fail = (msg,code='INVALID_QUERY') => { throw new ReportError(code,msg); };
const obj = v => v && typeof v==='object' && !Array.isArray(v);
const validId = v => typeof v==='string' && /^\d{1,64}$/.test(v);
const jsonPath = k => '$.'+JSON.stringify(k);
const parsers = new WeakSet();
const nameFields = {'census':['Patient Name'],'authorization-status':['First Name','Last Name'],'county-aid-code':['Name'],'financial-eligibility-change':['Client'],'provider-services-closed':['Client Name'],'provider-services-submitted':['Client Name'],'discharge-reason':['Client Name'],'medication-history':['Patient Name'],'diagnosis-history':['Client Name (PATID)'],'progress-note-status':['Patient Name']};
Object.assign(nameFields, patientNameFields); // 0.18.45
export const savedDate = v => typeof v==='string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v ? v : isoDate(v);
const blank = (base,state,code,message,snapshot=null) => ({...base,state,snapshot,error:{code,message},records:null,unique_clients:null,source_rows:null,patient_source_rows:null,rows:null,source_row_numbers:null,next_offset:null});

function validate(v) {
  const allowed=['patid','domain','snapshot_id','limit','offset','site','status','date_field','date_from','date_to','source_row_numbers'];
  if(!obj(v)||Object.keys(v).some(k=>!allowed.includes(k)))fail('Use supported patient data filters.');
  if(!validId(v.patid))fail('PATID must be an exact string of 1–64 digits; preserve leading zeros.');
  if(!patientDomains.includes(v.domain))fail('Select a supported patient data domain.');
  const d=defs[v.domain],limit=v.limit??100,offset=v.offset??0;
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)fail('Limit must be 1–500 and offset a nonnegative safe integer.');
  if(v.source_row_numbers!==undefined&&(!Array.isArray(v.source_row_numbers)||!v.source_row_numbers.length||v.source_row_numbers.length>50||v.source_row_numbers.some(n=>!Number.isSafeInteger(n)||n<1)||new Set(v.source_row_numbers).size!==v.source_row_numbers.length||!v.snapshot_id))fail('Use 1–50 distinct positive source row numbers with an explicit snapshot_id.');
  for(const k of ['snapshot_id','site','status','date_field','date_from','date_to'])if(v[k]!==undefined&&(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250))fail(`Invalid ${k}.`);
  if(v.site&&!d.fields.program)fail('This source has no program/site field.');
  if(v.date_field&&!d.dates.includes(v.date_field)||(v.date_from||v.date_to)&&!v.date_field)fail('Choose an explicit supported recorded date_field.');
  for(const k of ['date_from','date_to'])if(v[k]&&(!/^\d{4}-\d{2}-\d{2}$/.test(v[k])||savedDate(v[k])!==v[k]))fail('Use valid YYYY-MM-DD query dates.');
  if(v.date_from&&v.date_to&&v.date_from>v.date_to)fail('Date range is reversed.');
  return {d,limit,offset};
}

export function patientData(store,v) {
  const {d,limit,offset}=validate(v),base={patid:v.patid,domain:v.domain,report:d.report,identity_policy:identity,selection_note:selection,interpretation:d.note,filters:{...v},limit,offset,supported_date_fields:d.dates};
  let b;
  try {
    const q=resolvePatientSource(store,v.domain,v.snapshot_id);
    if(q.state!=='available')return blank(base,q.state,q.error.code,q.error.message,q.snapshot);
    const {snapshot,field_map:fm}=q;
    b=q.batch;
    const table=d.history?'history_entries':'rows',w=['batch=?','patid=?'],args=[b.id,v.patid];
    if(v.source_row_numbers){w.push(`seq IN (${v.source_row_numbers.map(()=>'?').join(',')})`);args.push(...v.source_row_numbers.map(n=>n-1));}
    const expr=k=>{
      if(!fm[k])fail(`The selected snapshot has no source field for ${k}.`,'UNAVAILABLE_FILTER');
      args.push(jsonPath(fm[k]));return 'json_extract(d,?)';
    };
    for(const [k,field] of [['site','program'],['status','status']])if(v[k])w.push(`${expr(field)}=? COLLATE NOCASE`),args.push(v[k].trim());
    if(v.date_from||v.date_to) {
      if(!d.history&&!parsers.has(store.db)){store.db.function('pcnx_saved_date',{deterministic:true},savedDate);parsers.add(store.db);}
      for(const [k,op] of [['date_from','>='],['date_to','<=']])if(v[k]){const e=expr(v.date_field);w.push(`${d.history?e:`pcnx_saved_date(${e})`}${op}?`);args.push(v[k]);}
    }
    const where=w.join(' AND '),counts=store.stmt(`SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients,COUNT(DISTINCT seq) source_rows FROM ${table} WHERE ${where}`).get(...args);
    const rr=store.stmt(`SELECT seq,d FROM ${table} WHERE ${where} ORDER BY seq${d.history?',slot':''} LIMIT ? OFFSET ?`).all(...args,limit,offset);
    const patientSource=store.stmt('SELECT COUNT(*) n FROM rows WHERE batch=? AND patid=?').get(b.id,v.patid).n;
    return {...base,state:counts.records?'available':'empty',snapshot,source_selection:v.snapshot_id?'explicit_snapshot':'latest_validated_all_sites',all_sites:b.filters.programs.length===1&&b.filters.programs[0]==='ALL',snapshot_empty:b.empty===true,...counts,patient_source_rows:patientSource,field_map:fm,field_map_kind:d.history?'normalized_history_entry':'source_column',record_unit:d.history?(v.domain==='medications'?'recorded medication slot':'source diagnosis row'):'source report row',rows:rr.map(r=>JSON.parse(r.d)),source_row_numbers:rr.map(r=>r.seq+1),next_offset:offset+rr.length<counts.records?offset+rr.length:null,...(!counts.records?{no_match_note:noMatch}:{}),date_filter_note:'Inclusive comparison of the explicitly selected recorded date. Missing or unreadable dates do not match. This is not an active-during-period calculation.'};
  } catch(e) {
    if(e instanceof ReportError)throw e;
    return blank(base,'error','SOURCE_READ_FAILED','Saved source could not be read. No absence or clinical conclusion can be drawn.',b||null);
  }
}

function selectDomains(v,overview=false) {
  if(!obj(v)||Object.keys(v).some(k=>!['patid','domains','snapshot_ids',...(overview?['limit']:[])].includes(k)))fail('Use supported patient overview or ID discovery filters.');
  if(!validId(v.patid))fail('PATID must be an exact string of 1–64 digits; preserve leading zeros.');
  const domains=v.domains??patientDomains,limit=v.limit??3,ids=v.snapshot_ids??{};
  if(!Array.isArray(domains)||!domains.length||domains.some(k=>!patientDomains.includes(k))||new Set(domains).size!==domains.length)fail('Choose unique supported domains.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Overview limit must be 1–100 rows per domain.');
  if(!obj(ids)||Object.entries(ids).some(([k,id])=>!domains.includes(k)||typeof id!=='string'||!id.trim()||id.length>250))fail('snapshot_ids must map selected domains to saved snapshot IDs.');
  return {domains,limit,ids};
}

export function patientOverview(store,v) {
  const {domains,limit,ids}=selectDomains(v,true);
  const data=Object.fromEntries(domains.map(domain=>{const r=patientData(store,{patid:v.patid,domain,limit,...(ids[domain]?{snapshot_id:ids[domain]}:{})});for(const k of ['identity_policy','selection_note','date_filter_note'])delete r[k];return [domain,r];}));
  return {patid:v.patid,identity_policy:identity,selection_note:selection,read_only:true,live_refresh_performed:false,limit_per_domain:limit,domains:data,completeness:'Saved-source overview only. Missing sources and zero matches do not prove absence. Each domain is independently dated and paged; records are not merged across episodes or reports.'};
}

export function patientIds(store,v) {
  if(obj(v)&&Object.hasOwn(v,'patids'))return patientIdsBatch(store,v);
  const {domains,ids}=selectDomains(v),canonical=v.patid.replace(/^0+(?=\d)/,''),variants=Array.from({length:65-canonical.length},(_,i)=>canonical.padStart(canonical.length+i,'0'));
  const result=Object.fromEntries(domains.map(domain=>{
    const d=defs[domain],base={domain,report:d.report,source:null,candidate_id_count:null,matching_source_rows:null,candidates:null,identity_verified:false};
    try {
      let b=ids[domain]?store.batch(ids[domain]):store.latest(d.report,!!d.history);
      if(!b&&d.history&&!ids[domain])b=store.latest(d.report);
      if(!b||b.report!==d.report)return [domain,{...base,state:'missing',error:{code:'NO_SNAPSHOT',message:'No matching saved source. Source absence does not establish patient absence.'}}];
      const fresh=store.fresh(b),source={snapshot_id:b.id,report:b.report,filters:b.filters,generated_at:b.generated_at,coverage_start:b.coverage_start,coverage_end:b.coverage_end,date_basis:b.date_basis,sha256:b.sha256,stale:fresh.stale,age_minutes:fresh.age_minutes,last_refresh:fresh.last_refresh,selection:ids[domain]?'explicit_snapshot':d.history&&!b.quality?'latest_all_sites_unvalidated':'latest_validated_all_sites'};base.source=source;
      if(fresh.patient_scope_status==='unresolved'||fresh.date_scope_status==='unresolved')
        return [domain,{...base,source:{...source,patient_scope_status:fresh.patient_scope_status,date_scope_status:fresh.date_scope_status},
          state:'unvalidated',error:catalogScopeIssue(b.report)}];
      if(d.history&&!b.quality)return [domain,{...base,source,state:'unvalidated',error:{code:'HISTORY_NOT_VALIDATED',message:'Legacy history source lacks validated history quality; refresh before using identity candidates.'}}];
      const rr=store.stmt(`SELECT patid,COUNT(*) source_rows FROM rows WHERE batch=? AND patid IN (${variants.map(()=>'?').join(',')}) GROUP BY patid ORDER BY length(patid),patid`).all(b.id,...variants);
      const cols=nameFields[d.report].filter(c=>b.columns?.includes(c)),paths=cols.map(jsonPath);
      const candidates=rr.map(r=>{
        const nn=cols.length?store.stmt(`SELECT ${cols.map((_,i)=>`json_extract(d,?) n${i}`).join(',')} FROM rows WHERE batch=? AND patid=? AND (${cols.map(()=>"NULLIF(TRIM(json_extract(d,?)),'') IS NOT NULL").join(' OR ')}) GROUP BY ${cols.map((_,i)=>'n'+i).join(',')} ORDER BY MIN(seq) LIMIT 4`).all(...paths,b.id,r.patid,...paths):[];
        return {patid:r.patid,source_rows:r.source_rows,identity_verified:false,observed_names:nn.slice(0,3).map(n=>Object.fromEntries(cols.map((c,i)=>[c,n['n'+i]]))),observed_names_truncated:nn.length>3,name_fields_available:cols};
      });
      return [domain,{...base,state:candidates.length?'candidates':'empty',source,candidate_id_count:candidates.length,matching_source_rows:rr.reduce((n,r)=>n+r.source_rows,0),candidates,...(!candidates.length?{no_match_note:'No numeric-padding candidates in this saved source scope. This does not establish absence of a patient or records.'}:{})}];
    } catch {
      return [domain,{...base,state:'error',error:{code:'SOURCE_READ_FAILED',message:'Saved identity candidates could not be read. No identity or absence conclusion can be drawn.'}}];
    }
  }));
  return {requested_patid:v.patid,numeric_padding_key:canonical,read_only:true,live_refresh_performed:false,identity_policy:'Numeric padding equivalence produces candidates only. Exact source IDs remain separate and are never merged. Verify source identity, including observed names and chart context, before querying or combining records. Observed names are limited source evidence, not verified identities.',selection_note:selection,domains:result};
}

function patientIdsBatch(store,v) {
  const {patids,...rest}=v;
  if(!Array.isArray(patids)||!patids.length||patids.length>50||patids.some(id=>!validId(id))||new Set(patids).size!==patids.length||Object.hasOwn(rest,'patid'))fail('Supply either patid or 1–50 distinct exact numeric-string patids.');
  const {domains,ids}=selectDomains({...rest,patid:patids[0]}),first=patientIds(store,{patid:patids[0],domains,snapshot_ids:ids}),canonical=id=>id.replace(/^0+(?=\d)/,''),keys=[...new Set(patids.map(canonical))],variants=keys.flatMap(k=>Array.from({length:65-k.length},(_,i)=>k.padStart(k.length+i,'0'))),marks=variants.map(()=>'?').join(','),sources={},pinned={};
  const patients=patids.map(patid=>({requested_patid:patid,numeric_padding_key:canonical(patid),identity_verified:false,padding_overlap_inputs:patids.filter(id=>id!==patid&&canonical(id)===canonical(patid)),domains:{}}));
  for(const domain of domains) {
    const q=first.domains[domain],available=['candidates','empty'].includes(q.state),src=sources[domain]={state:available?'available':q.state,report:q.report,...q.source,...(q.error?{error:q.error}:{})};let candidates=new Map();
    if(available)try {
      pinned[domain]=src.snapshot_id;
      const b=store.batch(src.snapshot_id),cols=nameFields[q.report].filter(c=>b.columns?.includes(c)),paths=cols.map(jsonPath),names=cols.length?`(SELECT json_group_array(json(n)) FROM (SELECT json_object(${cols.map(()=> '?,json_extract(d,?)').join(',')}) n FROM rows WHERE batch=? AND patid=c.patid AND (${cols.map(()=>"NULLIF(TRIM(json_extract(d,?)),'') IS NOT NULL").join(' OR ')}) GROUP BY n ORDER BY MIN(seq) LIMIT 4))`:"'[]'";
      const sql=`WITH counts AS (SELECT patid,COUNT(*) source_rows FROM rows WHERE batch=? AND patid IN (${marks}) GROUP BY patid) SELECT c.*,${names} names FROM counts c ORDER BY length(patid),patid`,args=[b.id,...variants,...(cols.length?[...cols.flatMap((c,i)=>[c,paths[i]]),b.id,...paths]:[])];
      for(const r of store.stmt(sql).all(...args)){const k=canonical(r.patid),nn=JSON.parse(r.names);if(!candidates.has(k))candidates.set(k,[]);candidates.get(k).push({patid:r.patid,source_rows:r.source_rows,identity_verified:false,observed_names:nn.slice(0,3),observed_names_truncated:nn.length>3,name_fields_available:cols});}
    } catch {src.state='error';src.error={code:'SOURCE_READ_FAILED',message:'Saved identity candidates could not be read. No identity or absence conclusion can be drawn.'};delete pinned[domain];}
    for(const p of patients){const cc=candidates.get(p.numeric_padding_key)??[];p.domains[domain]=src.state==='available'?{state:cc.length?'candidates':'empty',candidate_id_count:cc.length,matching_source_rows:cc.reduce((n,c)=>n+c.source_rows,0),candidates:cc,identity_verified:false,...(!cc.length?{no_match_note:'No numeric-padding candidates in this saved source scope. This does not establish absence of a patient or records.'}:{})}:{state:src.state,candidate_id_count:null,matching_source_rows:null,candidates:null,identity_verified:false};}
  }
  return {read_only:true,live_refresh_performed:false,patient_count:patients.length,identity_policy:first.identity_policy,selection_note:first.selection_note,snapshot_ids:pinned,sources,patients,limitations:['Shared source metadata applies to every returned patient/domain cell; retain its dates, scope, hash and refresh state.','Padding-equivalent input IDs remain separate; padding_overlap_inputs flags repeated candidate sets without joining identities.','Deduplicate repeated external-board IDs before this call, then map results back to every original board item. Missing board IDs require separate identity review.']};
}
