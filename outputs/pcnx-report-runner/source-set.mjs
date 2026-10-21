import {createHash} from 'node:crypto';
import {sourceReadiness} from './source-readiness.mjs';
import {exportWindows} from './export-policy.mjs';
import {validate,ReportError} from './report.mjs';
import {key} from './store.mjs';

// One read-only preflight for a complete set. Durable revision selection and
// checkpoints live in Divine's existing workflow jobs, never in this transport.
export function sourceSet(store,v,archive) {
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['requests','max_age_minutes'].includes(k))||!Array.isArray(v.requests)||!v.requests.length||v.requests.length>100)throw new ReportError('INVALID_QUERY','Supply 1–100 exact report requests and optional max_age_minutes.');
  if(v.requests.some(r=>!r||typeof r!=='object'||Array.isArray(r)||r.format!==undefined&&r.format!=='csv'))throw new ReportError('INVALID_QUERY','Each source requirement must describe an exact CSV export.');
  const requests=v.requests.map(r=>validate({...r,format:'csv'})).flatMap(exportWindows);
  if(requests.length>128)throw new ReportError('INVALID_QUERY','A source set supports at most 128 bounded windows.');
  if(new Set(requests.map(key)).size!==requests.length)throw new ReportError('INVALID_QUERY','Duplicate exact windows are not a distinct source requirement.');
  // Validate the entire request before any source lookup.
  const windows=requests.map(f=>{
    const {format,...r}=f,q=sourceReadiness(store,{requests:[r],...(v.max_age_minutes===undefined?{}:{max_age_minutes:v.max_age_minutes})}).requests[0];
    const b=q.source,{source_file,...source}=b??{};
    return {...q,source:b?source:null,...(b?{database:archive?.receipt(b.snapshot_id)??{state:'unknown'}}:{database:null})};
  });
  const overlaps=[];
  for(let i=0;i<requests.length;i++)for(let j=i+1;j<requests.length;j++){
    const a=requests[i],b=requests[j];
    if(a.report===b.report&&a.date_basis===b.date_basis&&a.start_date<=b.end_date&&b.start_date<=a.end_date&&(a.programs.includes('ALL')||b.programs.includes('ALL')||a.programs.some(p=>b.programs.includes(p))))overlaps.push([i,j]);
  }
  const identity=windows.map(w=>[key(w.filters),w.source?.snapshot_id??null,w.source?.sha256??null]).sort((a,b)=>a[0].localeCompare(b[0]));
  return {read_only:true,live_refresh_performed:false,checked_at:new Date().toISOString(),ready:windows.every(w=>w.ready),queue_waiting_sign_in:!!store.first('waiting_sign_in'),queue_waiting_report_review:!!store.queueReview?.(),window_count:windows.length,source_fingerprint:createHash('sha256').update(JSON.stringify(identity)).digest('hex'),overlapping_windows:overlaps,windows,limitations:['Every required window retains a separate source, scope, status and archive acknowledgement. Missing windows are unknown, never zero activity.','Overlapping exports must use intended revisions; this endpoint does not combine or deduplicate clinical records.','Source capture completion is separate from PostgreSQL publication. No jobs are submitted by preflight.']};
}
