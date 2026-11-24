import { key } from './store.mjs';
import { ReportError } from './report.mjs';
import { patientDomainDefinitions } from './catalog-plans-drafts.mjs';
import { catalogScopeIssue } from './catalog-evidence.mjs';

export const patientDefinitions = {
  admissions: { report:'census',fields:{program:'Program',status:'Patient Status',level_of_care:'Level of Care Admitted',admission_date:'Site Admission Date',discharge_date:'Date of Discharge',last_billed_date:'Last Billed Date of Service'},dates:['admission_date','discharge_date','last_billed_date'],note:'Admission/site rows are retained separately, including overlapping dates. This source has no episode identifier; dates do not create one. Active status does not confirm current enrollment or housing occupancy.' },
  authorizations: { report:'authorization-status',fields:{program:'Program',status:'Request Status',level_of_care:'Authorization Level Of Care',authorization_number:'Auth No.',begin_date:'Begin Date',end_date:'End Date',request_date:'Request Date / Time',funding_source:'Funding Source',care_manager:'Care Manager',request_submitted_by:'Request Submitted By'},dates:['begin_date','end_date','request_date'],note:'Authorization requests, replacements and overlaps remain separate. Status and dates do not prove service delivery, coverage or a payable claim.' },
  coverage: { report:'county-aid-code',fields:{patient_episode:'Patid-Ep',status:['Eligibilty Info','Eligibility Info'],eligibility_period:'Eligibility Period',posted_date:'271 Posted Date',admission_date:'Admit Date'},dates:['posted_date','admission_date'],note:'Posted 271 responses only. Eligibility Period and coverage details remain source text. Missing responses do not mean ineligible; no clinical or billing eligibility is inferred.' },
  'financial-eligibility': { report:'financial-eligibility-change',fields:{episode:'Episode Number',status:'Audit Value',change_date:'Date of Change',plan_start:'Plan Level Start Date',plan_end:'Plan Level End Date',coverage_start:'Coverage Effective Date',coverage_end:'Coverage Expiration Date'},dates:['change_date','plan_start','plan_end','coverage_start','coverage_end'],note:'Financial eligibility Add/Edit/Delete/Review audit rows retain previous and changed values. They are not a current coverage decision, account ledger or patient balance.' },
  'services-closed': { report:'provider-services-closed',fields:{program:'Contracting Provider Program',status:'Status',authorization_number:'Auth Number',service_date:'Date of Service',billed_date:'Date Billed',check_date:'Check Date',voided_date:'Date Voided'},dates:['service_date','billed_date','check_date','voided_date'],note:'CLOSED-filter service/billing detail. Monetary fields remain source text; voids and adjustments are retained without deriving balances or payment totals. Reconcile separately with SUBMITTED-filter detail.' },
  'services-submitted': { report:'provider-services-submitted',fields:{program:'Contracting Provider Program',status:'Status',authorization_number:'Auth Number',service_date:'Date of Service',billed_date:'Date Billed',check_date:'Check Date',voided_date:'Date Voided'},dates:['service_date','billed_date','check_date','voided_date'],note:'SUBMITTED-filter service/billing detail; PCNX exports may label this batch status Open. Monetary fields remain source text; no balance or cross-status deduplication is inferred.' },
  discharges: { report:'discharge-reason',fields:{program:'Program',status:'Form Status',discharge_date:'Date of Discharge',reason:'Reason for Discharge'},dates:['discharge_date'],note:'Discharge reason form rows exclude RBH discharge forms. A site/program discharge does not establish full-program or housing discharge; this source has no episode identifier.' },
  medications: { report:'medication-history',history:true,fields:{program:'site',status:'status',review_date:'review_date',start_date:'start_date',end_date:'end_date'},dates:['review_date','start_date','end_date'],note:'Recorded medication slots retain repeated forms, source rows and shared symptoms. Blank fields are unknown. Forms without populated medication slots are counted in patient_source_rows but produce no medication entries.' },
  diagnoses: { report:'diagnosis-history',history:true,fields:{status:'status',record_id:'record_id',diagnosis_date:'diagnosis_date',entry_date:'entry_date',submission_date:'submission_date',resolved_date:'resolved_date'},dates:['diagnosis_date','entry_date','submission_date','resolved_date'],note:'Agency-level diagnosis form history retains record IDs and source rows. This is not a site-level or active-during-period diagnosis register.' },
  'progress-notes': { report:'progress-note-status',fields:{program:'Program',status:'Form Status',service_date:'Date of Service',note_type:'Note Type',service_type:'Service Type'},dates:['service_date'],note:'Progress note status rows describe documented services and form status. They do not provide full note text or establish billing/payment status.' }
};
Object.assign(patientDefinitions, patientDomainDefinitions); // 0.18.45: plan-reviews, draft-documents (catalog-plans-drafts.mjs)
export const patientDomains = Object.keys(patientDefinitions);
export const patientReports = Object.fromEntries(patientDomains.map(d=>[d,patientDefinitions[d].report]));
export const identityPolicy = 'Exact numeric-string PATID; leading zeros are significant and are never removed or added. A canonical UI ID may miss saved report IDs with leading zeros. No aliases are merged.';
export const selectionNote = 'Uses one saved snapshot per domain, selected by insertion order, not by clinical date. Default selection requires ALL sites and validated history quality. Requested export dates are source parameters, not a guarantee that row dates fall within that range; domains may use different ranges and date bases.';

// Resolve immutable source metadata and current freshness without reading patient rows.
export function patientSource(store,domain,snapshotId,exact=false) {
  const d=patientDefinitions[domain],base={domain,report:d.report,identity_policy:identityPolicy,selection_note:selectionNote,interpretation:d.note,supported_date_fields:d.dates};
  const unavailable=(state,code,message,snapshot=null)=>({...base,state,snapshot,error:{code,message}});
  let b;
  try {
    b=snapshotId?store.batch(snapshotId):store.latest(d.report,!!d.history);
    if(!b&&d.history&&!snapshotId)b=store.latest(d.report);
    if(!b||b.report!==d.report)return unavailable('missing','NO_SNAPSHOT','No matching saved source. Refresh the report for ALL sites or choose a matching snapshot_id.');
    const snapshot=store.fresh(b);
    if(snapshot.patient_scope_status==='unresolved'||snapshot.date_scope_status==='unresolved'){
      const {code,message}=catalogScopeIssue(b.report);
      return unavailable('unvalidated',code,message,snapshot);
    }
    if(d.history&&!b.quality)return unavailable('unvalidated','HISTORY_NOT_VALIDATED','This legacy history snapshot lacks validated history quality. Refresh it before using patient history entries.',snapshot);
    const fm=Object.fromEntries(Object.entries(d.fields).map(([k,n])=>[k,d.history?n:[n].flat().find(c=>b.columns?.includes(c))??null]));
    const q={...base,state:'available',batch:b,snapshot,source_selection:snapshotId?'explicit_snapshot':'latest_validated_all_sites',all_sites:b.filters.programs.length===1&&b.filters.programs[0]==='ALL',snapshot_empty:b.empty===true,field_map:fm,field_map_kind:d.history?'normalized_history_entry':'source_column',record_unit:d.history?(domain==='medications'?'recorded medication slot':'source diagnosis row'):'source report row'};
    if(exact)try {
      const r=store.stmt('SELECT d FROM jobs WHERE k=? ORDER BY rowid DESC LIMIT 1').get(key(b.filters)),last=r?JSON.parse(r.d):null,age=(Date.now()-Date.parse(b.generated_at))/60000;
      const failed=last&&['failed','waiting_sign_in'].includes(last.state)&&last.id!==b.id&&(!Number.isFinite(Date.parse(last.created_at||last.finished_at))||Date.parse(last.created_at||last.finished_at)>=Date.parse(b.generated_at));
      q.snapshot={...snapshot,stale:!Number.isFinite(age)||age< -1||age>1440||!!failed,last_refresh:last?Object.fromEntries(['id','state','code','message'].filter(k=>last[k]!==undefined).map(k=>[k,last[k]])):null,freshness_scope:'exact_export_parameters',freshness_max_age_minutes:1440,report_scope_last_refresh:snapshot.last_refresh};
    }catch {q.state='error';q.error={code:'SOURCE_READ_FAILED',message:'Saved source freshness could not be read. No absence conclusion can be drawn.'};}
    return q;
  }catch(e) {if(e instanceof ReportError)throw e;return unavailable('error','SOURCE_READ_FAILED','Saved source could not be read. No absence or clinical conclusion can be drawn.',b||null);}
}

export function validatePatients(patids,domains,ids={}) {
  const fail=message=>{throw new ReportError('INVALID_QUERY',message);};
  if(!Array.isArray(patids)||!patids.length||patids.length>50||patids.some(id=>typeof id!=='string'||!/^\d{1,64}$/.test(id))||new Set(patids).size!==patids.length)fail('Choose 1–50 distinct exact numeric-string PATIDs; preserve leading zeros.');
  if(!Array.isArray(domains)||!domains.length||domains.some(d=>!patientDomains.includes(d))||new Set(domains).size!==domains.length)fail('Choose distinct supported patient domains.');
  if(!ids||typeof ids!=='object'||Array.isArray(ids)||Object.entries(ids).some(([d,id])=>!domains.includes(d)||typeof id!=='string'||!id.trim()||id.length>250))fail('snapshot_ids must map selected domains to saved snapshot IDs.');
}

export function patientSources(store,{patids,domains,snapshot_ids}) {
  const ids=snapshot_ids??{};
  validatePatients(patids,domains,ids);
  const sources={},pinned={};
  for(const domain of domains) {
    const q=patientSource(store,domain,ids[domain],true);
    sources[domain]=sourceMetadata(q);
    if(q.state==='available')pinned[domain]=q.snapshot.id;
  }
  return {identity_policy:identityPolicy,selection_note:selectionNote,sources,snapshot_ids:pinned};
}

export const sourceMetadata=q=>Object.fromEntries(['state','report','snapshot','source_selection','all_sites','snapshot_empty','field_map','field_map_kind','record_unit','supported_date_fields','interpretation',...(q.error?['error']:[])].map(k=>[k,q[k]]));
