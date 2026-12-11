import { patientSources } from './source-context.mjs';
import { savedDate } from './patient-data.mjs';
import { ReportError } from './report.mjs';

const domains=['services-closed','services-submitted','progress-notes'];
const maxCachedDates=1024;
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
const fail=m=>{throw new ReportError('INVALID_QUERY',m);};
const empty=state=>({state,source_rows:null,group_count:null,groups:null,patients:null,next_offset:null});

// Scan each selected patient/source once. Latest dates are recorded evidence, not care status.
export function patientActivity(store,v) {
  if(!obj(v)||Object.keys(v).some(k=>!['patids','as_of','domains','snapshot_ids','limit','offset'].includes(k)))fail('Use supported patient activity selectors.');
  if(typeof v.as_of!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.as_of)||savedDate(v.as_of)!==v.as_of)fail('Supply a valid YYYY-MM-DD as_of date.');
  const selected=v.domains??domains,limit=v.limit??100,offset=v.offset??0;
  if(!Array.isArray(selected)||!selected.length||selected.some(d=>!domains.includes(d)))fail('Choose service-closed, service-submitted or progress-note evidence domains.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)fail('Use limit 1–500 and a nonnegative safe offset.');
  const q=patientSources(store,{patids:v.patids,domains:selected,snapshot_ids:v.snapshot_ids}),results={},dates=new Map();
  for(const domain of selected) {
    const src=q.sources[domain];
    if(src.state!=='available'){results[domain]=empty(src.state);continue;}
    const fm=src.field_map;
    if(src.snapshot.records>0&&(!fm.program||!fm.service_date)){results[domain]={...empty('unavailable'),error:{code:'ACTIVITY_FIELDS_UNAVAILABLE',message:'Source program or Date of Service field is unavailable.'}};continue;}
    try {
      const groups=new Map(),counts=new Map(v.patids.map(id=>[id,0])),paths=['program','status','service_date','voided_date'].map(k=>fm[k]?'$.'+JSON.stringify(fm[k]):null);
      const sql=`SELECT patid,seq,${paths.map((_,i)=>'json_extract(d,?) v'+i).join(',')} FROM rows WHERE batch=? AND patid IN (${v.patids.map(()=>'?').join(',')})`;
      let source_rows=0;
      for(const r of store.stmt(sql).iterate(...paths,src.snapshot.id,...v.patids)) {
        source_rows++;counts.set(r.patid,counts.get(r.patid)+1);
        const k=JSON.stringify([r.patid,r.v0,r.v1]);
        if(!groups.has(k))groups.set(k,{patid:r.patid,program:r.v0,status:r.v1,source_rows:0,missing_dates:0,unreadable_dates:0,after_as_of_rows:0,voided_date_populated_rows:0,latest_date:null,latest_tie_count:0,latest_source_rows:[]});
        let d=dates.get(r.v2);
        if(d===undefined){d=savedDate(r.v2);if(dates.size<maxCachedDates)dates.set(r.v2,d);}
        const g=groups.get(k),ref={source_row_number:r.seq+1,recorded_date:r.v2,service_date:d,...(fm.voided_date?{voided_date:r.v3}:{})};g.source_rows++;
        if(r.v3!=null&&String(r.v3).trim())g.voided_date_populated_rows++;
        if(!d){g[r.v2==null||!String(r.v2).trim()?'missing_dates':'unreadable_dates']++;continue;}
        if(d>v.as_of){g.after_as_of_rows++;continue;}
        if(!g.latest_date||d>g.latest_date){g.latest_date=d;g.latest_tie_count=0;g.latest_source_rows=[];}
        if(d===g.latest_date){g.latest_tie_count++;g.latest_source_rows.push(ref);g.latest_source_rows.sort((a,b)=>a.source_row_number-b.source_row_number);g.latest_source_rows.length=Math.min(3,g.latest_source_rows.length);}
      }
      const all=[...groups.values()].sort((a,b)=>v.patids.indexOf(a.patid)-v.patids.indexOf(b.patid)||String(a.program??'').localeCompare(String(b.program??''))||String(a.status??'').localeCompare(String(b.status??''))),page=all.slice(offset,offset+limit);
      for(const g of page){g.days_since_latest=g.latest_date?(Date.parse(v.as_of)-Date.parse(g.latest_date))/86400000:null;g.latest_references_truncated=g.latest_tie_count>g.latest_source_rows.length;}
      const next=offset+page.length<all.length?offset+page.length:null;
      results[domain]={state:source_rows?'available':'empty',source_rows,group_count:all.length,groups:page,patients:v.patids.map(patid=>({patid,state:counts.get(patid)?'available':'empty',source_rows:counts.get(patid)})),limit,offset,next_offset:next,...(next!==null?{next_query:{tool:'pcnx_patient_activity',arguments:{...v,domains:[domain],snapshot_ids:{[domain]:src.snapshot.id},limit,offset:next}}}:{})};
    } catch {results[domain]={...empty('error'),error:{code:'SOURCE_READ_FAILED',message:'Saved activity source could not be read. No inactivity or absence conclusion can be drawn.'}};}
  }
  return {read_only:true,live_refresh_performed:false,as_of:v.as_of,patids:v.patids,identity_policy:q.identity_policy,snapshot_ids:q.snapshot_ids,sources:q.sources,results,
    limitations:['Each program and recorded status remains a separate group within its own source; episodes and identities are never joined.','Latest date is the maximum readable recorded Date of Service on or before as_of across all matching source rows, independent of preview order.','Missing/unreadable dates, later dates, repeated rows and populated void dates remain visible. No row is treated as a qualified, paid or finalized service merely because it has a date.','Three source-row references per latest-date tie are retained; inspect all matching source rows when tie counts are larger. Missing sources or no matching rows do not establish inactivity.','Export date parameters and freshness do not establish complete service history. This tool makes no Active/Inactive, housing or discharge decision.']};
}
