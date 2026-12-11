import {ReportError} from './report.mjs';
import {checkSnapshotAge,documentAttempts,snapshotPreflight,snapshotPreflightLimits} from './document-preflight.mjs';
const actions=['index','printout','profile','document','documents','loc','discover','chart'],fail=m=>{throw new ReportError('INVALID_QUERY',m);};
export function snapshotBulk(store,v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['patids','actions','snapshots_per_action','max_age_minutes'].includes(k)))fail('Use patids, actions, snapshots_per_action and optional max_age_minutes for bulk saved snapshot discovery.');
 checkSnapshotAge(v.max_age_minutes);
 const ids=v.patids,aa=v.actions??['chart','index','profile','loc'],n=v.snapshots_per_action??1;
 if(!Array.isArray(ids)||!ids.length||ids.length>50||ids.some(id=>typeof id!=='string'||!/^\d{1,12}$/.test(id))||new Set(ids).size!==ids.length)fail('Supply 1–50 distinct numeric-string chart IDs of 1–12 digits.');
 if(!Array.isArray(aa)||!aa.length||aa.some(a=>!actions.includes(a))||new Set(aa).size!==aa.length||!Number.isSafeInteger(n)||n<1||n>3||ids.length*aa.length*n>400)fail('Choose distinct supported actions and 1–3 snapshots per action, at most 400 requested snapshots.');
 const requested=ids.map(id=>[id,id.replace(/^0+(?=\d)/,'')]),spellings=new Map();
 for(const [id,patid] of requested){if(!spellings.has(patid))spellings.set(patid,[]);spellings.get(patid).push(id);}
 // Avoid driving multi-chart counts from the low-selectivity jobs_state index.
 const keys=[...spellings.keys()],pid="json_extract(d,'$.result.identity.patid')",act="json_extract(d,'$.filters.action')",where=`likely(state='complete') AND json_extract(d,'$.filters.report')='patient-documents' AND ${pid} IN (${keys.map(()=>'?').join(',')}) AND ${act} IN (${aa.map(()=>'?').join(',')})`,found=new Map(),saved=new Map(),now=Date.now();
 try{
  const sql=`WITH counts AS (SELECT ${pid} patid,${act} action,COUNT(*) records FROM jobs WHERE ${where} GROUP BY ${pid},${act}) SELECT c.*,(SELECT json_group_array(json_object('rid',rid,'j',json(d))) FROM (SELECT rowid rid,d FROM jobs WHERE state='complete' AND json_extract(d,'$.filters.report')='patient-documents' AND ${pid}=c.patid AND ${act}=c.action ORDER BY rowid DESC LIMIT ?)) snapshots FROM counts c ORDER BY c.patid,c.action`;
  for(const r of store.stmt(sql).all(...keys,...aa,n)){
   const k=JSON.stringify([r.patid,r.action]),ss=JSON.parse(r.snapshots);saved.set(k,ss[0]);found.set(k,{records:r.records,snapshots:ss.map(({j})=>({snapshot_id:j.id,action:j.filters.action,generated_at:j.result.generated_at||j.finished_at,identity:j.result.identity,records:j.result.records??j.result.pages??null,coverage:j.result.coverage,source_file:j.result.source_file,sha256:j.result.sha256,...(j.filters.index_snapshot_id?{index_snapshot_id:j.filters.index_snapshot_id,document_id:j.filters.document_id}:{}),saved_not_live:true}))});
  }
 }catch{throw new ReportError('SOURCE_READ_FAILED','Saved snapshot discovery could not be completed. No absence conclusion was accepted.');}
 const attempts=v.max_age_minutes===undefined?null:documentAttempts(store,keys,aa);
 const age=attempts?{max_age_minutes:v.max_age_minutes}:{};
 return {read_only:true,live_refresh_performed:false,observed_at:new Date(now).toISOString(),patient_count:ids.length,actions:aa,snapshots_per_action:n,...age,...(attempts?{preflight_limits:snapshotPreflightLimits}:{}),identity_policy:'Chart lookup normalizes displayed numeric padding; report PATIDs remain exact strings. Returned identity retains the saved ID. No report identities are merged.',source_hashes_checked:false,selection_note:'Newest completed job insertions per chart ID and action, not newest clinical event. Snapshot IDs pin subsequent saved reads; inventory pagination can change after later job completions.',patients:requested.map(([requested_patid,patid])=>{
  return {requested_patid,patid,padding_overlap_inputs:spellings.get(patid).filter(id=>id!==requested_patid),actions:Object.fromEntries(aa.map(action=>{
   const k=JSON.stringify([patid,action]),f=found.get(k)??{records:0,snapshots:[]},next=f.snapshots.length<f.records?f.snapshots.length:null;
   const entry={state:f.records?'available':'empty',records:f.records,snapshots:f.snapshots};
   if(attempts)entry.preflight=snapshotPreflight(saved.get(k),attempts.get(k),v.max_age_minutes,now);
   entry.next_offset=next;
   if(next!==null)entry.next_query={tool:'pcnx_patient_snapshots',arguments:{patid,action,limit:n,offset:next,...age}};
   if(!f.records)entry.no_match_note='No completed saved capture in this local inventory; this does not mean the chart or document is absent in PCNX.';
   return [action,entry];
  }))};
 }),limitations:['Discovery reads saved completion metadata only. Use saved readers to verify files, hashes, identity and scope before interpreting evidence.','Failed and pending attempts do not appear as completed snapshots. A previous completion can coexist with a later failed refresh.','A listed chart component or document preview is not proof of complete source-document coverage.']};
}
