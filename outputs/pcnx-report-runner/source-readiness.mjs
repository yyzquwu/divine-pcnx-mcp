import { validate, ReportError } from './report.mjs';
import { reportById } from './catalog.mjs';
import { attachmentDateIssue, attachmentDatePending, attachmentDateExhausted } from './catalog-evidence.mjs';
import { key } from './store.mjs';
import { patientReports } from './patient-data.mjs';
import {exportWindows} from './export-policy.mjs';
import {policyFor,policyAllows} from './freshness.mjs';

const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const fail = message => { throw new ReportError('INVALID_QUERY', message); };
const job = j => j ? Object.fromEntries(['id','state','code','message','created_at','started_at','finished_at'].filter(k=>j[k]!==undefined).map(k=>[k,j[k]])) : null;
const note = 'Readiness describes saved CSV sources with exactly matching export parameters. Export dates do not guarantee row-date coverage, clinical completeness, current enrollment, housing occupancy or eligibility. A validated empty export does not prove absence.';

export function sourceReadiness(store, v) {
  if (!obj(v) || Object.keys(v).some(k=>!['requests','max_age_minutes'].includes(k))) fail('Use requests and optional max_age_minutes.');
  if (!Array.isArray(v.requests) || v.requests.length<1 || v.requests.length>10) fail('Provide 1–10 report requests.');
  const max = v.max_age_minutes === undefined ? 60 : v.max_age_minutes;
  if (!Number.isInteger(max) || max<0 || max>1440) fail('max_age_minutes must be an integer from 0 to 1440.');
  const filters = v.requests.map(r=>{
    if (!obj(r) || Object.keys(r).some(k=>!['report','start_date','end_date','programs','date_basis'].includes(k))) fail('Each request must contain supported CSV report filters.');
    return validate({...r,programs:r.programs===undefined?['ALL']:r.programs,format:'csv'});
  });
  if (new Set(filters.map(f=>f.report)).size!==filters.length) fail('Each report may appear only once; snapshot_ids are keyed by report.');
  const now = Date.now(), checked_at = new Date(now).toISOString(), snapshot_ids = {};
  const queue_waiting_sign_in = !!store.first('waiting_sign_in');
  const queue_waiting_report_review=!!store.queueReview?.();
  const requests = filters.map((f,i)=>{
    const k = key(f), spec = reportById(f.report), reasons = [];
    const raw = store.stmt('SELECT d FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(k);
    const last = raw ? JSON.parse(raw.d) : null, pending = store.pending(f);
    let b, unvalidated_snapshot_id = null, unvalidated_reason = null, unvalidated_code;
    for (const row of store.stmt('SELECT id,d FROM batches WHERE k=? ORDER BY at DESC,rowid DESC').iterate(k)) {
      const candidate = JSON.parse(row.d);
      const issue=store.snapshotScopeIssue(candidate);
      const reason = issue ? (issue===attachmentDateIssue?'attachment_date_unresolved':issue===attachmentDatePending?'attachment_date_pending':issue===attachmentDateExhausted?'attachment_date_validation_exhausted':issue.code==='DATE_SCOPE_REVIEW_REQUIRED'?'date_scope_unresolved':'patient_scope_unresolved') :
        spec.history && !obj(candidate.quality) ? 'history_quality_unavailable' : null;
      if (reason) {
        if (!unvalidated_snapshot_id) { unvalidated_snapshot_id=row.id; unvalidated_reason=reason; unvalidated_code=issue?.code; }
        continue;
      }
      b = candidate; break;
    }
    const age = b ? (now-Date.parse(b.generated_at))/60000 : null;
    const invalid_time = b && (!Number.isFinite(age) || age < -1);
    const failed = last?.state==='failed' && (!b || last.id!==b.id && (!Number.isFinite(Date.parse(last.created_at||last.finished_at)) || Date.parse(last.created_at||last.finished_at)>=Date.parse(b.generated_at)));
    // 0.18.45: an older source still within this report's freshness policy is reusable unless max_age_minutes is 0.
    const policy=policyFor(f.report),by_policy=!!b&&max>0&&age>max&&policyAllows(policy,Date.parse(b.generated_at),now);
    const stale = !!b && (max===0 || invalid_time || age>max&&!by_policy || failed);
    if (!b) reasons.push(unvalidated_reason??'no_exact_snapshot');
    else if(unvalidated_reason)reasons.push('newer_snapshot_unvalidated');
    if (b && invalid_time) reasons.push('invalid_source_time');
    if (b && age>max) reasons.push(by_policy?'source_within_report_freshness_policy':'source_older_than_max_age');
    if (max===0) reasons.push('fresh_export_required');
    if (failed) reasons.push('last_exact_refresh_failed');
    let state = failed?'failed':!b?(unvalidated_snapshot_id?'unvalidated':'missing'):stale?'stale':b.records===0?'empty':'ready';
    let recommended_action = state==='ready'||state==='empty'?'reuse':
      state==='unvalidated'&&unvalidated_reason==='attachment_date_pending'?'wait':'refresh';
    if (pending) {
      const signin = pending.state==='waiting_sign_in'||queue_waiting_sign_in;
      state = signin?'waiting_sign_in':'pending'; recommended_action = signin?'connect':'wait';
      reasons.push(signin?'queue_requires_sign_in':'exact_refresh_pending');
    } else if (failed && last.code==='SIGN_IN_REQUIRED') { state='waiting_sign_in'; recommended_action='connect'; }
    if(queue_waiting_report_review){state='review_required';recommended_action='review';reasons.push('queue_requires_report_review');}
    const ready = recommended_action==='reuse';
    if (ready) {
      snapshot_ids[f.report]=b.id;
      if (b.records===0) reasons.push('validated_empty_source');
      else if (!by_policy) reasons.push('exact_source_within_max_age');
    }
    const source = b ? {
      snapshot_id:b.id, report:b.report, filters:b.filters, generated_at:b.generated_at, imported_at:b.imported_at,
      coverage_start:b.coverage_start, coverage_end:b.coverage_end, date_basis:b.date_basis, programs:b.programs,
      sha256:b.sha256, source_file:b.source_file, records:b.records, unique_clients:b.unique_clients, empty:b.empty,
      age_minutes:Number.isFinite(age)?Math.round(Math.max(0,age)*1000)/1000:null, stale, selection:'latest_validated_exact_parameters',
      date_scope:b.date_scope, quality:b.quality, warnings:b.warnings||[], interpretation:b.interpretation,
      ...(policy?{freshness_policy:{minutes:policy.minutes,same_day:policy.same_day},allowed_by:stale?null:by_policy?'report_policy':'requested_max_age'}:{})
    } : null;
    const {format,...refresh} = f;
    return {request:structuredClone(v.requests[i]),filters:f,state,ready,recommended_action,reasons,source,pending_job:job(pending),last_attempt:job(last),
      ...(unvalidated_snapshot_id?{unvalidated_snapshot_id,unvalidated_reason}:{}),
      ...(b&&unvalidated_code&&{newer_unvalidated_snapshot:{id:unvalidated_snapshot_id,code:unvalidated_code}}),refresh_request:{...refresh,max_age_minutes:0},
      refresh_windows:exportWindows(refresh).map(f=>({...f,max_age_minutes:0}))};
  });
  const patient_snapshot_ids=Object.fromEntries(Object.entries(patientReports).filter(([,r])=>snapshot_ids[r]).map(([d,r])=>[d,snapshot_ids[r]]));
  return {read_only:true,live_refresh_performed:false,checked_at,max_age_minutes:max,queue_waiting_sign_in,queue_waiting_report_review,ready:requests.every(r=>r.ready),snapshot_ids,patient_snapshot_ids,requests,limitations:note};
}
