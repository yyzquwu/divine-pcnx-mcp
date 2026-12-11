import {snapshotChanges} from './snapshot-changes.mjs';
import {patientReports,savedDate} from './patient-data.mjs';
import {ReportError} from './report.mjs';

// pcnx_changes: "what changed since the previous capture" without snapshot IDs. Picks the newest ALL-sites snapshot
// ("after") and the newest same-report, same-programs, same-date-basis snapshot captured on an earlier Pacific day
// (or on/before `since`) ("before") whose export window overlaps it, then reuses snapshotChanges. Saved data only; never
// queues or changes anything.
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v),fail=(m,c='INVALID_QUERY')=>{throw new ReportError(c,m);};
const ymd=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&savedDate(v)===v;
const pacificFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'});
export const pacificDay=iso=>{const t=Date.parse(iso);return Number.isFinite(t)?pacificFormat.format(new Date(t)):null;};
// Row date used to align windows. event: dates of things that happened (a later window end adds genuinely new rows);
// scheduled: dates that may lie in the future (both window ends are aligned). null: no row date; only identical start dates compare.
const authorizationDates={'authorization-entry':['Request Date / Time','event'],'authorization-start':['Begin Date','scheduled'],'authorization-end':['End Date','scheduled']};
export const changeDomains={
  admissions:()=>null,
  discharges:()=>['Date of Discharge','event'],
  authorizations:b=>authorizationDates[b.filters?.date_basis]??null,
  'services-closed':()=>['Date of Service','event'],
  'services-submitted':()=>['Date of Service','event'],
  'progress-notes':()=>['Date of Service','event'],
  'financial-eligibility':()=>['Date of Change','event'],
  coverage:()=>null,
};
export const defaultChangeDomains=['admissions','discharges','authorizations','services-closed','services-submitted'];
// L (Nov 12 2026): columns PCNX recomputes from the export date, so they differ between any two captures without any record
// changing. Census "Length of Stay" alone made 520 of 521 "changed" patients in two same-size live captures 21.5 h apart;
// "Age" moves on every birthday and is derived from Date of Birth, which stays compared. Excluded by default (only when both
// captures have the same columns) and always named in column_handling; compare_all_columns: true restores whole rows.
// Other domains were checked on the same day's live pairs (discharges, authorizations, services, progress notes, coverage,
// financial eligibility): no single column accounted for any of their differences, so nothing else is excluded.
export const volatileColumns={admissions:['Length of Stay','Age']};
const volatileReason='PCNX recomputes these from the export date (days since admission; age from date of birth), so they change between captures without any record changing.';
const sameScope=(a,b)=>JSON.stringify([...(a.filters?.programs??[])].sort())===JSON.stringify([...(b.filters?.programs??[])].sort())&&(a.filters?.date_basis??'')===(b.filters?.date_basis??'');
const sameSchema=(a,b)=>JSON.stringify([...(a.columns??[])].sort())===JSON.stringify([...(b.columns??[])].sort());
const meta=b=>({snapshot_id:b.id,generated_at:b.generated_at,pacific_day:pacificDay(b.generated_at),start_date:b.filters?.start_date??null,end_date:b.filters?.end_date??null,programs:b.filters?.programs??null,date_basis:b.filters?.date_basis??null,records:b.records});

// The fair comparison for one before/after pair, or null when only an explicitly allowed scope difference remains.
export function fairWindow(domain,before,after) {
  const f=before.filters??{},g=after.filters??{},date=changeDomains[domain](after);
  if(f.start_date===g.start_date&&f.end_date===g.end_date)return {rule:'same_window',window:null};
  if(!date)return f.start_date===g.start_date?{rule:'same_start_later_end',window:null}:null;
  const [field,kind]=date,from=[f.start_date,g.start_date].filter(ymd).sort().at(-1)??null,to=kind==='event'?(ymd(g.end_date)?g.end_date:null):[f.end_date,g.end_date].filter(ymd).sort()[0]??null;
  return {rule:f.start_date===g.start_date?'same_start_later_end':'aligned_window',window:{field,from,to,kind}};
}

// DEFECT-STORE-03 (Dec 3 2026): a dated pair (one with an aligned window) is not a comparison when the two captures share
// no day. Two tests, either one suffices:
// - windowsShareNoDay: all four export dates are valid, each window starts on or before its end, and one window ends
//   before the other starts, in either direction. (Two windows with the same valid start always share that day, so
//   same_start_later_end pairs never meet it; same_window pairs have no aligned window.)
//   An earlier window wholly before the later one left every dated later row "added" (the earlier capture never looked
//   there); a later window wholly before the earlier one left every row outside an empty window and "0 changed".
// - emptyWindow: the aligned window starts after it ends (both ends present). This also covers what the first test cannot
//   see: an export date missing or unreadable on one side, or a window that starts after its own end (as since c118896).
// A shared single day (from === to, or one window ending on the day the other starts) is a valid comparison.
export const emptyWindow=fw=>!!(fw?.window&&ymd(fw.window.from)&&ymd(fw.window.to)&&fw.window.from>fw.window.to);
export const windowsShareNoDay=(before,after)=>{const f=before?.filters??{},g=after?.filters??{};return [f.start_date,f.end_date,g.start_date,g.end_date].every(ymd)&&f.start_date<=f.end_date&&g.start_date<=g.end_date&&(f.end_date<g.start_date||g.end_date<f.start_date);};
export const sharesNoDay=(fw,before,after)=>!!fw?.window&&(emptyWindow(fw)||windowsShareNoDay(before,after));
const disjointText=(before,after,what)=>`${what} share no day: the earlier capture covers ${before.filters?.start_date} to ${before.filters?.end_date} and the later one ${after.filters?.start_date} to ${after.filters?.end_date}, so no row date can be compared on both sides. A "no changes" or "all added" answer would be false.`;

// Pair selection for pcnx_changes, pure: records are the saved snapshot records of one report, newest first (as stored:
// objects with id, generated_at, filters, columns, records), domain a key of changeDomains, v the request (start_date,
// since, allow_scope_difference). Returns {state:'selected',after,before,rule,window,skipped_newer} or the missing /
// no-previous / not-comparable state with its error. For an after capture, earlier captures are tried newest first and the
// first with a fair window that shares a day is used; a dated pair that shares no day (sharesNoDay) is skipped like a
// pair with no fair window.
export function selectChangePair(records,domain,v={}) {
  const all=records.filter(b=>obj(b?.filters)&&Array.isArray(b.filters.programs));
  const skipped=[];let fallback=null;
  const matchesStart=b=>v.start_date===undefined||b.filters.start_date===v.start_date;
  for(const after of all) {
    if(skipped.length===10)break;
    if(after.filters.programs.length!==1||after.filters.programs[0]!=='ALL'||!matchesStart(after))continue;
    const day=pacificDay(after.generated_at);
    if(!day)continue;
    let firstEarlier=null,disjoint=false;
    for(let i=all.indexOf(after)+1;i<all.length;i++){
      const before=all[i];
      if(!matchesStart(before)||!sameScope(before,after))continue;
      const earlierDay=pacificDay(before.generated_at);
      if(!earlierDay||earlierDay>=day||(v.since!==undefined&&!(earlierDay<=v.since)))continue;
      firstEarlier??=before;
      const fw=fairWindow(domain,before,after);
      if(sharesNoDay(fw,before,after)){disjoint=true;continue;}
      if(fw)return {state:'selected',after,before,...fw,skipped_newer:skipped};
    }
    if(firstEarlier&&!fallback)fallback={after,before:firstEarlier};
    skipped.push({...meta(after),reason:!firstEarlier?'no_earlier_day_capture':disjoint?'earlier_capture_windows_do_not_overlap':'no_earlier_capture_with_a_comparable_window'});
  }
  if(!skipped.length)return {state:'missing',error:{code:'NO_SNAPSHOT',message:'No saved ALL-sites snapshot of this report'+(v.start_date?' with that start_date':'')+'. Missing saved data is unknown, not "no changes".'}};
  if(fallback&&v.allow_scope_difference)return {state:'selected',...fallback,rule:'different_window_allowed',window:null,skipped_newer:skipped.slice(0,skipped.findIndex(s=>s.snapshot_id===fallback.after.id))};
  const fallbackWindow=fallback?fairWindow(domain,fallback.before,fallback.after):null;
  return {state:fallback?'not_comparable':'no_previous_capture',skipped_newer:skipped,...(fallback?{candidate:{after:meta(fallback.after),before:meta(fallback.before)}}:{}),error:fallback?{code:'COMPARISON_SCOPE_MISMATCH',message:sharesNoDay(fallbackWindow,fallback?.before,fallback?.after)?`${disjointText(fallback.before,fallback.after,'The previous capture\'s and this capture\'s export windows')} No earlier capture shares a day with it. Set allow_scope_difference to compare the whole captures after reviewing both windows, or pass start_date.`:'The previous capture has a different start date and this report has no row date to align windows. Set allow_scope_difference after reviewing both windows, or pass start_date.'}:{code:'NO_SNAPSHOT',message:'No earlier-day capture with the same report, sites and date basis'+(v.since?' on or before since':'')+'. Missing saved data is unknown, not "no changes".'}};
}

// Reads the saved records of one report newest first, as stored, and selects the pair (selectChangePair drops unusable records).
function pick(store,domain,report,v) {
  const all=[];
  for(const r of store.stmt('SELECT d FROM batches WHERE report=? ORDER BY rowid DESC').iterate(report)){try{all.push(JSON.parse(r.d));}catch{}}
  return selectChangePair(all,domain,v);
}

export function savedChanges(store,v) {
  if(!obj(v)||Object.keys(v).some(k=>!['domains','since','start_date','allow_scope_difference','pins','limit','offset','compare_all_columns'].includes(k)))fail('Use supported change selectors.');
  if(v.compare_all_columns!==undefined&&typeof v.compare_all_columns!=='boolean')fail('compare_all_columns must be boolean.');
  const domains=v.domains??defaultChangeDomains,limit=v.limit??100,offset=v.offset??0;
  if(!Array.isArray(domains)||!domains.length||domains.some(d=>!Object.hasOwn(changeDomains,d))||new Set(domains).size!==domains.length)fail(`domains must be distinct values of: ${Object.keys(changeDomains).join(', ')}.`);
  for(const k of ['since','start_date'])if(v[k]!==undefined&&!ymd(v[k]))fail(`${k} must be a valid YYYY-MM-DD date.`);
  if(v.allow_scope_difference!==undefined&&typeof v.allow_scope_difference!=='boolean')fail('allow_scope_difference must be boolean.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)fail('Use limit 1–500 and a nonnegative safe offset.');
  if(v.pins!==undefined&&(!obj(v.pins)||Object.entries(v.pins).some(([d,p])=>!domains.includes(d)||!obj(p)||Object.keys(p).sort().join()!=='after,before'||[p.before,p.after].some(id=>typeof id!=='string'||!id.trim()||id.length>250))))fail('pins maps selected domains to {before, after} snapshot IDs from a previous pcnx_changes page.');
  const results={};
  for(const domain of domains) {
    const report=patientReports[domain],pin=v.pins?.[domain];let sel;
    if(pin){
      const before=store.batch(pin.before),after=store.batch(pin.after);
      if(!before||!after||before.report!==report||after.report!==report||!sameScope(before,after))fail('Pinned snapshots must exist, belong to the domain and share sites and date basis.','NO_SNAPSHOT');
      const aligned=fairWindow(domain,before,after),disjoint=sharesNoDay(aligned,before,after);
      const fw=(disjoint?null:aligned)??(v.allow_scope_difference?{rule:'different_window_allowed',window:null}:null);
      if(!fw)fail(disjoint?`${disjointText(before,after,'The pinned snapshots\' export windows')} Set allow_scope_difference to compare the whole captures.`:'Pinned snapshots have different start dates and no row date to align them. Set allow_scope_difference.','COMPARISON_SCOPE_MISMATCH');
      sel={state:'selected',before,after,...fw,skipped_newer:[]};
    } else sel=pick(store,domain,report,v);
    if(sel.state!=='selected'){results[domain]={state:sel.state,report,...(sel.candidate?{candidate:sel.candidate}:{}),skipped_newer:sel.skipped_newer??[],error:sel.error};continue;}
    const {before,after,rule,window}=sel;
    if(!sameSchema(before,after)&&!v.allow_scope_difference){results[domain]={state:'not_comparable',report,candidate:{after:meta(after),before:meta(before)},skipped_newer:sel.skipped_newer,error:{code:'COMPARISON_SCOPE_MISMATCH',message:'The two captures have different source columns. Review both, then set allow_scope_difference.'}};continue;}
    const filtersDiffer=JSON.stringify(before.filters)!==JSON.stringify(after.filters)||!sameSchema(before,after);
    const vol=(volatileColumns[domain]??[]).filter(c=>before.columns.includes(c)&&after.columns.includes(c)),exclude=!v.compare_all_columns&&sameSchema(before,after)?vol:[];
    const fields=exclude.length?after.columns.filter(c=>!exclude.includes(c)):null;
    const column_handling={excluded_columns:exclude,compared:fields?'all other columns':'whole rows',...(exclude.length?{reason:volatileReason,include_with:{compare_all_columns:true}}:{}),...(vol.length&&!exclude.length?{not_excluded:vol,not_excluded_reason:v.compare_all_columns?'compare_all_columns was set.':'The two captures have different columns, so whole rows are compared.'}:{})};
    let q;
    try{q=snapshotChanges(store,{domain,before_snapshot_id:before.id,after_snapshot_id:after.id,...(fields?{fields}:{}),...(filtersDiffer?{allow_scope_difference:true}:{}),limit,offset},window&&{field:window.field,from:window.from,to:window.to});}
    catch(e){if(!(e instanceof ReportError)||e.code==='INVALID_QUERY')throw e;results[domain]={state:'error',report,candidate:{after:meta(after),before:meta(before)},error:{code:e.code,message:e.message}};continue;}
    const {next_query,limitations,read_only,live_refresh_performed,...rest}=q;
    results[domain]={state:'compared',report,rule,
      window_handling:{rule,before:meta(before),after:meta(after),capture_gap_hours:Math.round((Date.parse(after.generated_at)-Date.parse(before.generated_at))/36e5*10)/10,
        ...(window?{aligned_on:window.field,date_kind:window.kind,from:window.from,to:window.to}:{}),
        explanation:rule==='same_window'?'Both captures used the same export window.':rule==='different_window_allowed'?'Windows differ and could not be aligned; compared whole snapshots because allow_scope_difference was set. Rows outside the shorter window appear as only_before/only_after.':window?`Both sides keep only rows whose ${window.field} is ${window.from?`on or after ${window.from}`:''}${window.from&&window.to?' and ':''}${window.to?`on or before ${window.to}`:''}; undated rows are kept on both sides.${window.kind==='event'?' The later end of the newer window is kept, so events recorded since the previous capture appear as additions.':' Future-dated windows are cut to the shorter end.'}`:'Same start date; the newer window only extends the end, so additions are rows that entered the report since the previous capture.'},
      skipped_newer:sel.skipped_newer,column_handling,...rest};
    const next=q.next_offset;
    if(next!==null)results[domain].next_query={tool:'pcnx_changes',arguments:{domains:[domain],pins:{[domain]:{before:before.id,after:after.id}},...(v.allow_scope_difference?{allow_scope_difference:true}:{}),...(v.compare_all_columns?{compare_all_columns:true}:{}),limit,offset:next}};
  }
  return {read_only:true,live_refresh_performed:false,...(v.since?{since:v.since}:{}),domains:results,
    limitations:['Saved snapshots only; no export was queued. "after" is the newest ALL-sites capture that has a comparable earlier-day capture; newer captures that could not be compared are listed in skipped_newer.','Differences describe saved report rows, not admissions, discharges, housing exits or current enrollment. A missing row is not a discharge or deletion in PCNX; only_before means absent from the newer saved scope.','Recorded status is source text, not a clinical decision. Missing sources are unknown, not "no changes".']};
}
