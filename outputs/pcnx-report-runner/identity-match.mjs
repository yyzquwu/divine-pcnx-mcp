import {savedDate} from './patient-data.mjs';
import {ReportError} from './report.mjs';

// pcnx_match: bulk identity matching against saved snapshots only. Per input row: exact ID, an ID that differs only
// by leading zeros, a unique name + date-of-birth match, ambiguous, or not found in saved data (unknown, not absent).
// Never chooses between candidates and never returns source names or dates of birth.
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v),fail=(m,c='INVALID_QUERY')=>{throw new ReportError(c,m);};
const ymd=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&savedDate(v)===v;
const canon=id=>id.replace(/^0+(?=\d)/,'');
const allSites=b=>Array.isArray(b?.filters?.programs)&&b.filters.programs.length===1&&b.filters.programs[0]==='ALL';
// Reports whose saved rows carry a patient ID. Only census and financial-eligibility-change also carry date of birth.
export const idReports=['census','authorization-status','discharge-reason','progress-note-status','county-aid-code','financial-eligibility-change','provider-services-closed','provider-services-submitted'];
export const nameDobReports={census:{name:'Patient Name',dob:'Date of Birth'},'financial-eligibility-change':{name:'Client',dob:'DOB'}};
// Letters only, lower case, folded, never deleted (DEFECT-DATAIN-13, Dec 3 2026): accents come off Latin letters (NFKD),
// Latin letters with no decomposition fold by FOLD (ø→o, ß→ss, æ→ae …), letters of other scripts are kept with their marks.
// Digits and punctuation other than comma and hyphen are dropped. ASCII input gives exactly the key it gave before.
const FOLD={ø:'o',ł:'l',đ:'d',ð:'d',ß:'ss',æ:'ae',œ:'oe',þ:'th',ı:'i'};
const letters=s=>String(s??'').normalize('NFKD').toLowerCase().normalize('NFKD').replace(/[øłđðßæœþı]/g,c=>FOLD[c])
  .replace(/(^|[^\p{L}\p{M}]|[a-z])\p{M}+/gu,'$1').replace(/[^\p{L}\p{M}\s,-]/gu,'');
const tokens=s=>letters(s).split(/[\s-]+/).filter(Boolean);
// Source names are "Last,First Middle" (census) or "Last, First Middle (PATID)" (financial eligibility).
export function sourceNameKey(raw) {
  const s=String(raw??'').replace(/\(\s*\d+\s*\)\s*$/,''),i=s.indexOf(',');if(i<1)return null;
  const last=tokens(s.slice(0,i)).join(''),first=tokens(s.slice(i+1))[0];return last&&first?`${last}|${first}`:null;
}
// Input: last_name + first_name, or name as "Last, First" or "First [Middle] Last".
export function inputNameKey(r) {
  if(r.last_name!==undefined||r.first_name!==undefined){const last=tokens(r.last_name).join(''),first=tokens(r.first_name)[0];return last&&first?`${last}|${first}`:null;}
  if(r.name===undefined)return null;if(String(r.name).includes(','))return sourceNameKey(r.name);
  const w=letters(r.name).split(/\s+/).filter(x=>x.replace(/-/g,''));if(w.length<2)return null;
  const last=w.at(-1).replace(/-/g,''),first=tokens(w[0])[0];return last&&first?`${last}|${first}`:null;
}
function selectSources(store,ids) {
  const out={};
  for(const report of idReports){
    let b=null;
    if(ids?.[report]){b=store.batch(ids[report]);if(!b||b.report!==report)fail(`snapshot_ids.${report} is not a saved ${report} snapshot.`,'NO_SNAPSHOT');}
    else{
      const list=[];for(const r of store.stmt("SELECT d FROM batches WHERE report=? AND json_extract(d,'$.filters.programs')='[\"ALL\"]' ORDER BY rowid DESC LIMIT 40").iterate(report)){try{list.push(JSON.parse(r.d));}catch{}}
      // Census windows vary; take the widest (earliest start) ALL-sites census captured within 72 hours of the newest.
      if(report==='census'&&list.length){const t=Date.parse(list[0].generated_at);b=list.filter(x=>Date.parse(x.generated_at)>=t-72*36e5).reduce((a,x)=>(x.filters.start_date??'9')<(a.filters.start_date??'9')?x:a);}
      else b=list[0]??null;
    }
    out[report]=b;
  }
  return out;
}
function indexes(store,sources) {
  const key=JSON.stringify(['identity-index-v1',Object.values(sources).map(b=>b&&[b.id,b.sha256,b.records])]);
  return store.calculation(key,()=>{
    const ids={},people={},byId={};
    for(const [report,b] of Object.entries(sources)){
      if(!b)continue;ids[report]={};
      for(const r of store.stmt('SELECT patid,COUNT(*) n FROM rows WHERE batch=? GROUP BY patid').iterate(b.id))ids[report][r.patid]=r.n;
      const nd=nameDobReports[report];if(!nd||!b.columns?.includes(nd.name)||!b.columns?.includes(nd.dob))continue;
      for(const r of store.stmt('SELECT patid,json_extract(d,?) n,json_extract(d,?) b FROM rows WHERE batch=?').iterate('$.'+JSON.stringify(nd.name),'$.'+JSON.stringify(nd.dob),b.id)){
        const nk=sourceNameKey(r.n),dob=savedDate(r.b);if(!nk||!dob)continue;const k=`${nk}|${dob}`;
        (people[k]??=[]).includes(r.patid)||people[k].push(r.patid);(byId[r.patid]??=[]).includes(k)||byId[r.patid].push(k);
      }
    }
    return {ids,people,byId};
  });
}

export function identityMatch(store,v) {
  if(!obj(v)||Object.keys(v).some(k=>!['rows','snapshot_ids'].includes(k)))fail('Use rows and optional snapshot_ids.');
  if(!Array.isArray(v.rows)||!v.rows.length||v.rows.length>200)fail('Supply 1–200 rows.');
  for(const r of v.rows){
    if(!obj(r)||Object.keys(r).some(k=>!['ref','patid','name','last_name','first_name','dob'].includes(k)))fail('Each row may have ref, patid, name or last_name/first_name, and dob.');
    if(r.patid!==undefined&&(typeof r.patid!=='string'||!/^\d{1,64}$/.test(r.patid)))fail('patid must be a numeric string; leading zeros are kept.');
    for(const k of ['ref','name','last_name','first_name'])if(r[k]!==undefined&&(typeof r[k]!=='string'||!r[k].trim()||r[k].length>100))fail(`${k} must be 1–100 characters.`);
    if(r.name!==undefined&&(r.last_name!==undefined||r.first_name!==undefined))fail('Use name or last_name/first_name, not both.');
    if(r.dob!==undefined&&!ymd(r.dob))fail('dob must be a valid YYYY-MM-DD date.');
  }
  if(v.snapshot_ids!==undefined&&(!obj(v.snapshot_ids)||Object.entries(v.snapshot_ids).some(([k,id])=>!idReports.includes(k)||typeof id!=='string'||!id.trim()||id.length>250)))fail(`snapshot_ids maps report names (${idReports.join(', ')}) to saved snapshot IDs.`);
  const revision=store.dataStamp(),sources=selectSources(store,v.snapshot_ids);let ix;
  try{ix=indexes(store,sources);}catch(e){if(e instanceof ReportError)throw e;throw new ReportError('SOURCE_READ_FAILED','Saved identity sources could not be read. No match or absence conclusion can be drawn.');}
  const canonIndex={};for(const [report,m] of Object.entries(ix.ids))for(const id of Object.keys(m))(canonIndex[canon(id)]??=new Set()).add(id);
  const foundIn=id=>Object.entries(ix.ids).filter(([,m])=>m[id]).map(([report,m])=>({report,source_rows:m[id]}));
  const results=v.rows.map((r,row_index)=>{
    const nk=inputNameKey(r),key=nk&&r.dob?`${nk}|${r.dob}`:null,byName=key?(ix.people[key]??[]):[],out={row_index,...(r.ref!==undefined?{ref:r.ref}:{}),identity_verified:false};
    const nameCheck=id=>{if(!key)return 'not_checked';const ks=ix.byId[id];return !ks?'no_name_dob_in_saved_sources':ks.includes(key)?'agrees':'differs';};
    if(r.patid!==undefined){
      const exact=foundIn(r.patid);
      if(exact.length){const check=nameCheck(r.patid),other=byName.filter(id=>id!==r.patid);return {...out,outcome:'exact_id',patid:r.patid,found_in:exact,name_dob_check:check,...(other.length?{name_dob_other_patids:other.slice(0,5)}:{}),review_flags:[...(check==='differs'?['name_dob_differs_from_id']:[]),...(other.length?['name_dob_also_matches_other_id']:[])]};}
      const pads=[...(canonIndex[canon(r.patid)]??[])].filter(id=>id!==r.patid);
      if(pads.length===1){const id=pads[0];return {...out,outcome:'padding_id',requested_patid:r.patid,patid:id,found_in:foundIn(id),name_dob_check:nameCheck(id),review_flags:['leading_zero_difference',...(nameCheck(id)==='differs'?['name_dob_differs_from_id']:[])]};}
      if(pads.length>1)return {...out,outcome:'ambiguous',requested_patid:r.patid,candidates:pads.slice(0,5).map(id=>({patid:id,basis:'leading_zero_difference',found_in:foundIn(id)})),review_flags:['several_padding_candidates']};
    }
    if(!key)return {...out,outcome:r.patid!==undefined?'not_found':'insufficient_input',...(r.patid!==undefined?{requested_patid:r.patid}:{}),review_flags:[...(r.patid!==undefined?['id_not_in_saved_sources']:[]),...(nk&&!r.dob?['name_without_dob_not_matched']:[]),...(!nk&&(r.name||r.last_name||r.first_name)?['name_unreadable']:[])]};
    if(byName.length===1)return {...out,outcome:'name_dob_unique',...(r.patid!==undefined?{requested_patid:r.patid}:{}),patid:byName[0],found_in:foundIn(byName[0]),review_flags:[...(r.patid!==undefined?['supplied_id_not_in_saved_sources']:[])]};
    if(byName.length>1)return {...out,outcome:'ambiguous',...(r.patid!==undefined?{requested_patid:r.patid}:{}),candidates:byName.slice(0,5).map(id=>({patid:id,basis:'name_dob',found_in:foundIn(id)})),review_flags:['several_ids_share_name_dob']};
    return {...out,outcome:'not_found',...(r.patid!==undefined?{requested_patid:r.patid}:{}),review_flags:['not_in_saved_sources']};
  });
  store.sourceUnchanged(revision);
  const sourceList=Object.entries(sources).map(([report,b])=>{if(!b)return {report,state:'missing'};const f=store.fresh(b);return {report,state:'available',snapshot_id:b.id,generated_at:b.generated_at,start_date:b.filters.start_date??null,end_date:b.filters.end_date??null,all_sites:allSites(b),records:b.records,sha256:b.sha256??null,stale:f.stale,carries_name_and_dob:!!(nameDobReports[report]&&b.columns?.includes(nameDobReports[report].name)&&b.columns?.includes(nameDobReports[report].dob))};});
  const counts={};for(const r of results)counts[r.outcome]=(counts[r.outcome]??0)+1;
  return {read_only:true,live_refresh_performed:false,row_count:results.length,outcome_counts:counts,sources:sourceList,
    match_rules:['exact_id: the supplied ID appears in at least one saved source. padding_id: only an ID that differs by leading zeros appears. Exact source IDs are never merged.','name_dob_unique: exactly one patient ID has a saved census or financial-eligibility record with the same last name, first given name and date of birth (case, accents, spaces, hyphens and middle names ignored). Several IDs: ambiguous; no candidate is chosen.','name_dob_check compares a found ID with the supplied name and date of birth using the same rule.'],
    limitations:['Only census and financial-eligibility-change snapshots carry date of birth; other reports confirm only that an ID appears. Patients outside the selected census window and without a financial-eligibility change are not matchable by name.','not_found means not in these saved snapshots: unknown, not absent from PCNX. Use pcnx_sage_client_lookup for a live read-only search.','Results are candidates for review, not verified identities. Names without a date of birth are never matched.'],
    results};
}
