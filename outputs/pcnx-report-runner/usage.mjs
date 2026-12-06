import {ReportError} from './report.mjs';
import {reportById} from './catalog.mjs';
import {UNKNOWN} from './caller.mjs';
import {pacificDay,pacificDayBounds,freshnessGlance,freshnessConfig,liveReuseMode} from './freshness.mjs';

// 0.18.45: usage attribution from saved job metadata only. Nothing here reads the rows or history tables,
// patient identifiers, names or row contents: only report ids, actions, states, codes, timings, export
// windows (dates, program names, date basis) and caller labels.
//
// Reuse never creates a job, so each reuse (and each join of an identical pending job) is one small
// durable row in usage_events. Writes are best-effort: a failed write never fails or changes the request.
const DDL=`CREATE TABLE IF NOT EXISTS usage_events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, report TEXT NOT NULL, requested_by TEXT NOT NULL, job_id TEXT, d TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS usage_events_at ON usage_events(at);
  CREATE INDEX IF NOT EXISTS usage_events_job ON usage_events(job_id) WHERE job_id IS NOT NULL;`;
const KEEP_DAYS=400,ready=new WeakSet();
export function ensureUsage(store) {
  if(ready.has(store))return true;
  try{store.db.exec(DDL);store.db.prepare('DELETE FROM usage_events WHERE at<?').run(new Date(Date.now()-KEEP_DAYS*86400000).toISOString());ready.add(store);return true;}
  catch{return false;}
}
const hasTable=store=>ready.has(store)||!!store.stmt?.("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'").get();
// Same rule as Store.save: one known metadata write keeps immutable calculation caches.
function keepStamp(store,before) {
  if(!before||before!==store.cacheStamp)return;
  const after=store.dataStamp(),[dv,n]=before.split(':'),[dv2,n2]=after.split(':');
  if(dv===dv2&&Number(n2)===Number(n)+1)store.cacheStamp=after;
}
const windowOf=f=>({start_date:f?.start_date??null,end_date:f?.end_date??null,programs:Array.isArray(f?.programs)?[...f.programs].sort():null,date_basis:f?.date_basis??null});
export function recordUsage(store,{kind,filters,requested_by,job_id=null,detail={}}) {
  try{
    if(!store?.db||!ensureUsage(store))return false;
    const before=store.calculations?.size?store.dataStamp():null;
    store.stmt('INSERT INTO usage_events(at,kind,report,requested_by,job_id,d) VALUES (?,?,?,?,?,?)').run(new Date().toISOString(),kind,String(filters?.report??''),requested_by||UNKNOWN,job_id,JSON.stringify({window:windowOf(filters),...detail}));
    keepStamp(store,before);return true;
  }catch{return false;}
}
export const noteReuse=(store,filters,reuse,by)=>recordUsage(store,{kind:'reused',filters,requested_by:by,job_id:reuse?.snapshot_id??null,detail:{allowed_by:reuse?.allowed_by??null,age_minutes:reuse?.age_minutes??null,requested_max_age_minutes:reuse?.requested_max_age_minutes??null,policy_minutes:reuse?.policy?.minutes??null}});
export const noteJoin=(store,job,by)=>recordUsage(store,{kind:'joined',filters:job?.filters,requested_by:by,job_id:job?.id??null,detail:{state:job?.state??null}});
// Callers that joined a job after it was created (the creator is the job's own requested_by).
export function joinedBy(store,id) {
  try{if(!store?.stmt||!hasTable(store))return [];return store.stmt("SELECT requested_by, COUNT(*) n FROM usage_events WHERE job_id=? AND kind='joined' GROUP BY requested_by ORDER BY MIN(id)").all(id).map(r=>({requested_by:r.requested_by,joins:r.n}));}
  catch{return [];}
}
export function withCallers(store,j) {
  if(!j||typeof j!=='object')return j;
  const joined=joinedBy(store,j.id);
  return {...j,requested_by:j.requested_by??UNKNOWN,...(joined.length?{joined_by:joined}:{})};
}

// Added to /api/status: who asked for each active job, the latest capture per report, and (Dec 5 2026) the live_reuse mode
// ("policy" or "off"; freshness.mjs), so a caller can see what mode live means on this install.
export const statusExtras=(store,activeIds)=>({active_job_callers:Object.fromEntries(activeIds.map(id=>[id,store.job(id)?.requested_by??UNKNOWN])),freshness:{...freshnessGlance(store),policy_errors:freshnessConfig().errors,live_reuse:liveReuseMode()}});

const fail=m=>{throw new ReportError('INVALID_QUERY',m);};
const DAY=/^\d{4}-\d{2}-\d{2}$/;
const validDay=d=>typeof d==='string'&&DAY.test(d)&&new Date(`${d}T12:00:00Z`).toISOString().startsWith(d);
const pct=(xs,p)=>{if(!xs.length)return null;const s=[...xs].sort((a,b)=>a-b);return s[Math.min(s.length-1,Math.max(0,Math.ceil(p*s.length)-1))];};
const r1=x=>x===null?null:Math.round(x*10)/10;
const kindOf=f=>{const r=typeof f?.report==='string'?f.report:'unknown';return typeof f?.action==='string'?`${r}:${f.action}`:r;};
// Pacific day of an instant, formatted once per UTC hour (Dec 3 2026: Intl formatting per job was most of the report's
// cost). Since 1883 every America/Los_Angeles offset (PST, PDT, PWT, PPT) is a whole number of hours and every change
// happens on a UTC hour, so all instants of one UTC hour share one Pacific day; checked against pacificDay for every
// hour from 1900 to 2200. Instants outside that range (or not finite) use pacificDay directly.
const HOUR=3600000,CACHE_LO=Date.UTC(1900,0,1),CACHE_HI=Date.UTC(2200,0,1);
const dayCache=()=>{const days=new Map();return ms=>{
  if(!(ms>=CACHE_LO&&ms<CACHE_HI))return pacificDay(ms);
  const h=Math.floor(ms/HOUR);let d=days.get(h);if(d===undefined){d=pacificDay(h*HOUR);days.set(h,d);}return d;};};

export function usageReport(store,v={},now=Date.now()) {
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['from','to','long_running_minutes','top_windows','include_freshness'].includes(k)))fail('Use from, to (YYYY-MM-DD Pacific days), long_running_minutes, top_windows and include_freshness.');
  const today=pacificDay(now),from=v.from??v.to??today,to=v.to??today;
  if(!validDay(from)||!validDay(to))fail('from and to must be valid YYYY-MM-DD dates.');
  if(from>to)fail('from must not be after to.');
  const span=(Date.parse(`${to}T12:00:00Z`)-Date.parse(`${from}T12:00:00Z`))/86400000+1;
  if(span>92)fail('Choose at most 92 days.');
  const long=v.long_running_minutes??10,top=v.top_windows??10;
  if(!Number.isInteger(long)||long<1||long>600)fail('long_running_minutes must be an integer 1-600.');
  if(!Number.isInteger(top)||top<1||top>50)fail('top_windows must be an integer 1-50.');
  if(v.include_freshness!==undefined&&typeof v.include_freshness!=='boolean')fail('include_freshness must be true or false.');
  const [lo]=pacificDayBounds(from),[,hi]=pacificDayBounds(to),loIso=new Date(lo).toISOString(),hiIso=new Date(hi).toISOString();
  const dayOf=dayCache(),groups=new Map(),windows=new Map(),total={jobs:0,completed:0,failed:0,pending:0,reused:0,reused_by_policy:0,joined:0,browser_seconds:0,long_running:0};
  const group=(day,by,kind)=>{const k=`${day}\u0000${by}\u0000${kind}`;let g=groups.get(k);if(!g)groups.set(k,g={day,requested_by:by,kind,jobs:0,completed:0,failed:0,failed_by_code:{},pending:0,reused:0,reused_by_policy:0,joined:0,browser_seconds:0,waits:[],long_running:0});return g;};
  // jobs.d holds job metadata only (filters, state, code, timings, result references); rows/history are never touched.
  for(const r of store.stmt("SELECT d FROM jobs WHERE json_extract(d,'$.created_at')>=? AND json_extract(d,'$.created_at')<? ORDER BY rowid").iterate(loIso,hiIso)){
    let j;try{j=JSON.parse(r.d);}catch{continue;}
    const c=Date.parse(j.created_at);if(!Number.isFinite(c))continue;
    const day=dayOf(c),by=typeof j.requested_by==='string'&&j.requested_by?j.requested_by:UNKNOWN,kind=kindOf(j.filters),g=group(day,by,kind);
    g.jobs++;total.jobs++;
    if(j.state==='complete'){g.completed++;total.completed++;}
    else if(j.state==='failed'){g.failed++;total.failed++;const code=typeof j.code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(j.code)?j.code:'UNSPECIFIED';g.failed_by_code[code]=(g.failed_by_code[code]??0)+1;}
    else {g.pending++;total.pending++;}
    const s=Date.parse(j.started_at),f=Date.parse(j.finished_at);
    if(Number.isFinite(s)&&s>=c)g.waits.push((s-c)/1000);
    if(Number.isFinite(s)&&Number.isFinite(f)&&f>=s){const secs=(f-s)/1000;g.browser_seconds+=secs;total.browser_seconds+=secs;if(secs>long*60){g.long_running++;total.long_running++;}}
    if(reportById(j.filters?.report)&&['complete','failed','running','queued','waiting_sign_in'].includes(j.state)){
      const w=windowOf(j.filters),wk=JSON.stringify([j.filters.report,j.filters.format??null,w]);
      let x=windows.get(wk);if(!x)windows.set(wk,x={report:j.filters.report,format:j.filters.format??null,...w,exports:0,per_day:new Map(),callers:new Set()});
      x.exports++;x.per_day.set(day,(x.per_day.get(day)??0)+1);x.callers.add(by);
    }
  }
  let events=0;
  if(hasTable(store))for(const e of store.stmt('SELECT at,kind,report,requested_by,d FROM usage_events WHERE at>=? AND at<? ORDER BY id').iterate(loIso,hiIso)){
    const t=Date.parse(e.at);if(!Number.isFinite(t))continue;events++;
    const g=group(dayOf(t),e.requested_by||UNKNOWN,e.report||'unknown');
    if(e.kind==='reused'){g.reused++;total.reused++;let d={};try{d=JSON.parse(e.d);}catch{}if(d.allowed_by==='report_policy'){g.reused_by_policy++;total.reused_by_policy++;}}
    else if(e.kind==='joined'){g.joined++;total.joined++;}
  }
  const rows=[...groups.values()].map(({waits,browser_seconds,...g})=>({...g,browser_seconds:Math.round(browser_seconds),queue_wait_seconds:{median:r1(pct(waits,0.5)),p90:r1(pct(waits,0.9)),samples:waits.length}}))
    .sort((a,b)=>a.day.localeCompare(b.day)||a.requested_by.localeCompare(b.requested_by)||a.kind.localeCompare(b.kind));
  const repeated=[...windows.values()].map(({per_day,callers,...x})=>({...x,days:per_day.size,repeated_exports:[...per_day.values()].reduce((s,n)=>s+n-1,0),max_per_day:Math.max(...per_day.values()),callers:[...callers].sort()}))
    .filter(x=>x.repeated_exports>0).sort((a,b)=>b.repeated_exports-a.repeated_exports||b.exports-a.exports||a.report.localeCompare(b.report)).slice(0,top);
  total.browser_seconds=Math.round(total.browser_seconds);
  return {read_only:true,live_refresh_performed:false,from,to,timezone:'America/Los_Angeles',long_running_minutes:long,totals:{...total,repeated_exports:repeated.reduce((s,x)=>s+x.repeated_exports,0)},
    by_day_caller_kind:rows,most_repeated_windows:repeated,usage_events_read:events,
    ...(v.include_freshness===false?{}:{freshness:freshnessGlance(store,now),freshness_policy:freshnessConfig()}),
    notes:['Computed from saved job metadata and reuse/join events only; no rows or patient fields are read.','Jobs created before caller tagging, or by callers that send no label, are "unknown".','browser_seconds is finished minus first start per job (includes retries and sign-in waits inside a run); queue wait is first start minus creation.','reused counts saved snapshots served instead of a new export (recorded from this release on); joined counts identical requests that shared an already pending job.','most_repeated_windows counts catalog export jobs with the identical report, format, window, programs and date basis created more than once on the same Pacific day.']};
}
