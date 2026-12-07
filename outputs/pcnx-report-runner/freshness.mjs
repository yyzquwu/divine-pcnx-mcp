import {reportById,reports} from './catalog.mjs';

// 0.18.45: per-report freshness policy for saved catalog CSV exports (owner-approved Nov 11 2026).
// A completed, validated snapshot of exactly the same report, window, programs and date basis is reused when
// its age is within the caller's max_age_minutes (unchanged behaviour) OR within this report's policy, even
// when the caller asked for less. An explicit max_age_minutes 0 still forces a fresh export; mode live does too only when
// config.json live_reuse is "off" (below; since Dec 5 2026 the default is "policy").
// Billing exports and patient-specific jobs are not catalog reports and never reach this module's reuse path.
// A policy of 0 minutes for a report restores the pre-0.18.45 behaviour for it.
export const PACIFIC='America/Los_Angeles';
export const DEFAULT_POLICY=Object.freeze({
  census:Object.freeze({minutes:360,same_day:true}),
  'authorization-status':Object.freeze({minutes:360,same_day:true}),
  'discharge-reason':Object.freeze({minutes:360,same_day:false}),
  'progress-note-status':Object.freeze({minutes:180,same_day:false}),
  'provider-services-closed':Object.freeze({minutes:180,same_day:false}),
  'provider-services-submitted':Object.freeze({minutes:180,same_day:false}),
});
// Every other catalog report (county-aid-code, financial-eligibility-change, medication-history,
// diagnosis-history and any report added to catalog.mjs later).
export const DEFAULT_OTHER=Object.freeze({minutes:720,same_day:true});
const MAX_MINUTES=1440,ID=/^[a-z0-9][a-z0-9-]{0,63}$/;

let active={enabled:true,other:{...DEFAULT_OTHER,source:'default'},reports:{},errors:[]};

const entry=(v,base,where,errors)=>{
  if(Number.isInteger(v)&&v>=0&&v<=MAX_MINUTES)return {minutes:v,same_day:base.same_day,source:'config'};
  if(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>['minutes','same_day'].includes(k))){
    const minutes=v.minutes===undefined?base.minutes:v.minutes,same_day=v.same_day===undefined?base.same_day:v.same_day;
    if(Number.isInteger(minutes)&&minutes>=0&&minutes<=MAX_MINUTES&&typeof same_day==='boolean')return {minutes,same_day,source:'config'};
  }
  errors.push(`${where}: use an integer 0-${MAX_MINUTES} or {"minutes":0-${MAX_MINUTES},"same_day":true|false}; the default was kept.`);
  return null;
};
// config.json key freshness_policy (all optional):
//   {"enabled": true, "default": {"minutes":720,"same_day":true}, "reports": {"census": 360, "progress-note-status": {"minutes":120}}}
// Invalid entries never stop the service: each is ignored, the default is kept, and status lists the error.
export function configureFreshness(cfg={}) {
  const errors=[],v=cfg?.freshness_policy;
  const next={enabled:true,other:{...DEFAULT_OTHER,source:'default'},reports:{},errors};
  if(v!==undefined){
    if(!v||typeof v!=='object'||Array.isArray(v))errors.push('freshness_policy must be an object; defaults are in use.');
    else {
      for(const k of Object.keys(v))if(!['enabled','default','reports'].includes(k))errors.push(`freshness_policy.${k} is not a supported key and was ignored.`);
      if(v.enabled!==undefined){if(typeof v.enabled==='boolean')next.enabled=v.enabled;else errors.push('freshness_policy.enabled must be true or false; true was kept.');}
      if(v.default!==undefined){const e=entry(v.default,DEFAULT_OTHER,'freshness_policy.default',errors);if(e)next.other=e;}
      if(v.reports!==undefined){
        if(!v.reports||typeof v.reports!=='object'||Array.isArray(v.reports))errors.push('freshness_policy.reports must be an object keyed by report id.');
        else for(const [id,x] of Object.entries(v.reports)){
          if(!ID.test(id)){errors.push(`freshness_policy.reports key "${String(id).slice(0,64)}" is not a report id and was ignored.`);continue;}
          const e=entry(x,DEFAULT_POLICY[id]??next.other,`freshness_policy.reports.${id}`,errors);if(e)next.reports[id]=e;
        }
      }
    }
  }
  active=next;
  return freshnessConfig();
}
export function policyFor(report) {
  if(!reportById(report))return null;
  if(!active.enabled)return {report,minutes:0,same_day:false,source:'disabled'};
  const p=active.reports[report]??(DEFAULT_POLICY[report]?{...DEFAULT_POLICY[report],source:'default'}:active.other);
  return {report,minutes:p.minutes,same_day:p.same_day,source:p.source};
}
export const freshnessConfig=()=>({enabled:active.enabled,policies:reports.map(r=>policyFor(r.id)),errors:[...active.errors]});

const dayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:PACIFIC,year:'numeric',month:'2-digit',day:'2-digit'});
export const pacificDay=ms=>dayFormat.format(new Date(ms));
// UTC bounds [start,end) of one Pacific calendar day, robust across daylight-saving changes.
// Pacific midnight is 07:00 or 08:00 UTC (daylight-saving changes happen at 02:00 local).
const midnight=d=>[7,8].map(h=>Date.parse(`${d}T0${h}:00:00Z`)).find(t=>pacificDay(t)===d&&pacificDay(t-1)!==d);
export function pacificDayBounds(day) {
  const next=new Date(Date.parse(`${day}T12:00:00Z`)+86400000).toISOString().slice(0,10);
  return [midnight(day),midnight(next)];
}
const ageOf=(ms,now)=>(now-ms)/60000;
// True when this policy alone allows reusing a capture generated at ms.
export function policyAllows(policy,ms,now=Date.now()) {
  if(!policy||!(policy.minutes>0)||!Number.isFinite(ms))return false;
  const age=ageOf(ms,now);
  return age>=-1&&age<=policy.minutes&&(!policy.same_day||pacificDay(ms)===pacificDay(now));
}
const describe=p=>`${p.minutes} min${p.same_day?', same Pacific day':''}`;

// The saved snapshot a request may reuse instead of exporting, or null (export needed).
// maxAge is the caller's max_age_minutes. 0 (or less) means the caller explicitly asked for fresh data.
// store.cached keeps every existing guard: exact canonical key, validated import, history quality, and no
// reuse after a later failed or sign-in-waiting attempt for the same key.
// policyOnly (live_reuse "policy", below): only the report-policy rule applies; maxAge is then 0 (a live request asks for none).
export function savedSnapshot(store,filters,maxAge,{now=Date.now(),policyOnly=false}={}) {
  if(!(maxAge>0)&&!policyOnly||!filters||typeof filters!=='object')return null;
  const policy=filters.format==='csv'?policyFor(filters.report):null;
  let job=policyOnly?null:store.cached(filters,maxAge),allowed_by=job?'requested_max_age':null;
  if(!job&&policy&&policy.minutes>maxAge){
    const j=store.cached(filters,policy.minutes),b=j&&store.batch?.(j.id);
    if(b&&policyAllows(policy,Date.parse(b.generated_at),now)){job=j;allowed_by='report_policy';}
  }
  if(!job)return null;
  const b=store.batch?.(job.id),captured_at=b?.generated_at??null,ms=Date.parse(captured_at),age=Number.isFinite(ms)?Math.round(Math.max(0,ageOf(ms,now))*10)/10:null;
  const why=allowed_by==='report_policy'?`allowed by the ${filters.report} freshness policy (${describe(policy)})`:`within the requested max_age_minutes (${maxAge})`;
  return {job,reuse:{reused:true,allowed_by,snapshot_id:job.id,captured_at,age_minutes:age,requested_max_age_minutes:maxAge,
    policy:policy?{minutes:policy.minutes,same_day:policy.same_day,source:policy.source}:null,
    message:`Reused the saved export captured ${captured_at} (${age} minutes old) instead of exporting again: ${why}.${policyOnly?` This live request was answered from saved data because ${liveReuseFromDefault?'live_reuse is "policy" (the default; config.json has no live_reuse)':'config.json live_reuse is "policy"'}. For fresh data use max_age_minutes 0 (mode auto or refresh).`:liveReuse==='policy'?' For fresh data use max_age_minutes 0.':' For fresh data use mode live, or max_age_minutes 0.'}`}};
}

// config.json live_reuse (Dec 5 2026, owner decision): a missing key means "policy"; "off" means off; "policy" means policy;
// any other value means off (fail safe). With "policy" a live request (POST /api/data/live, MCP pcnx_report mode live) is
// answered like auto within the report's own freshness policy: the existing savedSnapshot rule and store.cached guards,
// nothing else, and the answer is flagged as a reuse. Explicit max_age_minutes 0 (auto or refresh) still forces an export.
let liveReuse='policy',liveReuseFromDefault=true;
export function configureLiveReuse(cfg={}){
  const v=cfg&&typeof cfg==='object'?cfg.live_reuse:undefined;
  liveReuseFromDefault=v===undefined;
  liveReuse=v===undefined||v==='policy'?'policy':'off';
  return liveReuse;
}
export const liveReuseMode=()=>liveReuse;
// The saved snapshot a live request may reuse, or null (export). As auto does (cached-fetch.mjs), never while an identical job is pending.
export function liveSnapshot(store,filters,{now=Date.now(),mode=liveReuse}={}) {
  if(mode!=='policy'||!filters||typeof filters!=='object'||store.pending(filters))return null;
  return savedSnapshot(store,filters,0,{now,policyOnly:true});
}

// Latest completed ALL-programs capture per catalog report (indexed batches lookup; no rows are read).
export function freshnessGlance(store,now=Date.now()) {
  const today=pacificDay(now),st=store.stmt("SELECT d FROM batches WHERE report=? AND json_extract(d,'$.filters.programs')='[\"ALL\"]' ORDER BY rowid DESC LIMIT 1");
  return {checked_at:new Date(now).toISOString(),pacific_day:today,reports:reports.map(r=>{
    const row=st.get(r.id),b=row?JSON.parse(row.d):null,ms=Date.parse(b?.generated_at),p=policyFor(r.id);
    return {report:r.id,policy:{minutes:p.minutes,same_day:p.same_day},latest_capture_at:b?.generated_at??null,
      age_minutes:Number.isFinite(ms)?Math.round(Math.max(0,ageOf(ms,now))):null,captured_today:Number.isFinite(ms)?pacificDay(ms)===today:false,
      within_policy:Number.isFinite(ms)?policyAllows(p,ms,now):false,snapshot_id:b?.id??null,
      window:b?{start_date:b.filters?.start_date,end_date:b.filters?.end_date,date_basis:b.filters?.date_basis??null}:null};
  }),note:'Latest validated all-programs capture per report, any window. Reuse still requires the exact same window, programs and date basis.'};
}
