import {patientSource} from './source-context.mjs';
import {savedDate} from './patient-data.mjs';
import {ReportError} from './report.mjs';
import {rules as ruleTexts,daysRule,addDays,addBusinessDays,businessDaysBetween,authorizationGroup,submissionWindow,problemListGroup,planIntervals,isProgressNote,isCrisis,isReviewService} from './worklist-rules.mjs';

// pcnx_worklist: agency-wide ready-made lists computed from saved snapshots only (no export, no browser, no writes).
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v),fail=(m,c='INVALID_QUERY')=>{throw new ReportError(c,m);};
const ymd=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&savedDate(v)===v;
const daysBetween=(a,b)=>Math.round((Date.parse(a)-Date.parse(b))/864e5);
const has=x=>x!=null&&String(x).trim()!=='';
const same=(a,b)=>String(a??'').trim().toLowerCase()===String(b??'').trim().toLowerCase();
const allSites=b=>Array.isArray(b?.filters?.programs)&&b.filters.programs.length===1&&b.filters.programs[0]==='ALL';
export const worklists=['authorizations-ending','no-recent-service','plans-due','drafts-aging'];
const defaultDays={'authorizations-ending':30,'no-recent-service':30,'plans-due':14,'drafts-aging':7};
// L (Nov 12 2026): rules (worklist-rules.mjs). drafts-aging uses the SAPC progress-note rules by default unless days is
// supplied (then the plain day count applies, as before); the other lists use them only with rules: true.
export const ruleLists=['authorizations-ending','plans-due','drafts-aging'];
const ruleRef=(id,extra={})=>({rule:id,source:ruleTexts[id].source,...extra});
const rulesApplied=ids=>Object.fromEntries([...new Set(ids)].map(id=>[id,ruleTexts[id]]));
export const cautions=['Saved data only: no export was queued and PCNX was not opened. Lists are as current as the snapshots named in sources.','Missing or uncaptured data is unknown, not absent: a patient missing from a source is not proof of no service, no plan or no authorization.','Recorded status and dates are source text, not a clinical, billing or discharge decision. Review the source rows before acting.'];

// Tolerant column lookup: exact name first, then case/space/punctuation-insensitive aliases.
const squash=s=>String(s).toLowerCase().replace(/[^a-z0-9]/g,'');
export function columnMap(columns,spec) {
  const map={},missing=[];
  for(const [k,aliases] of Object.entries(spec)){const c=aliases.map(a=>columns.find(x=>x===a)??columns.find(x=>squash(x)===squash(a))).find(Boolean)??null;map[k]=c;if(!c)missing.push(k);}
  return {map,missing};
}
export const problemListColumns={patid:['PATID','Patient ID'],program:['Program'],created:['Date Created','Created Date'],plan_type:['Problem List Type'],next_review:['Next Review Date','Next Review'],next_update:['Next Update Date','Next Update'],counselor:['Primary Counselor','Counselor']};
export const draftColumns={patient:['Patient Name (ID)','Patient Name (PATID)','Client Name (PATID)','Patient Name','PATID'],episode:['Episode','Episode Number'],form:['Form','Form Name'],program:['Program'],status:['Form Status','Document Routing Status','Status'],note_date:['Note Date','Date of Service'],discharge_date:['Discharge Date'],data_entry_date:['Data Entry Date'],note_type:['Note Type'],provider:['Provider Name'],entry_by:['Data Entry By']};

function* reportBatches(store,report,pins) {
  for(const r of store.stmt('SELECT d FROM batches WHERE report=? ORDER BY rowid DESC').iterate(report)){
    let b;
    try{b=JSON.parse(r.d);}catch{continue;}
    if(obj(b?.filters)&&Array.isArray(b.columns)&&(!pins||pins.has(b.id)))yield b;
  }
}
const sourceMeta=(store,b,role,extra={})=>{const f=store.fresh(b);return {role,report:b.report,snapshot_id:b.id,generated_at:b.generated_at,start_date:b.filters.start_date??null,end_date:b.filters.end_date??null,date_basis:b.filters.date_basis??null,programs:b.filters.programs,all_sites:allSites(b),records:b.records,sha256:b.sha256??null,stale:f.stale,age_minutes:f.age_minutes,last_refresh:f.last_refresh,...extra};};
function contextSource(store,domain,v) {
  const report={admissions:'census',authorizations:'authorization-status'}[domain],pin=v.pins?firstBatch(store,report,new Set(v.pins)):null;
  if(v.pins&&!pin)return {state:'missing',error:{code:'NO_SNAPSHOT',message:`No pinned ${report} snapshot.`}};
  return patientSource(store,domain,pin?.id,true);
}
// Newest snapshots whose export windows together cover [from,to]; ALL sites only. Returns uncovered gaps too.
export function coverWindow(list,from,to,max=8) {
  let gaps=[[from,to]];const chosen=[];
  for(const b of list){
    if(!gaps.length||chosen.length>=max)break;const s=b.filters.start_date,e=b.filters.end_date;if(!allSites(b)||!ymd(s)||!ymd(e))continue;
    const next=gaps.flatMap(([a,z])=>e<a||s>z?[[a,z]]:[...(a<s?[[a,addDays(s,-1)]]:[]),...(z>e?[[addDays(e,1),z]]:[])]);
    if(JSON.stringify(next)!==JSON.stringify(gaps)){chosen.push(b);gaps=next;}
  }
  return {chosen,gaps};
}
function firstBatch(store,report,pins) {
  for(const b of reportBatches(store,report,pins))return b;
  return null;
}
function latestOf(store,report,pins) {
  let first=null;
  for(const b of reportBatches(store,report,pins)){if(allSites(b))return b;first??=b;}
  return first;
}
const notCaptured=report=>({state:'source_not_captured',error:{code:'NO_SNAPSHOT',message:`No saved ${report} snapshot yet. This list cannot be built until that report has been exported; missing data is unknown.`}});

function authorizationsEnding(store,v,as_of,days,useRules=false) {
  const to=addDays(as_of,days),statuses=v.statuses??['Approved'],q=contextSource(store,'authorizations',v);
  // Rules: non-residential reverification window opens 30 days before the end date; residential/RBH 7 days; other levels of care use days.
  const limit=loc=>{const g=useRules?authorizationGroup(loc):null;return g==='non_residential'?addDays(as_of,30):g?addDays(as_of,7):to;};
  if(q.state!=='available')return {state:q.state==='missing'?'source_not_captured':q.state,sources:[],error:q.error};
  const fm=q.field_map,b=q.batch,src=[sourceMeta(store,b,'authorizations',{stale:q.snapshot.stale,last_refresh:q.snapshot.last_refresh})],need=['program','level_of_care','status','begin_date','end_date'];
  if(b.records>0&&need.some(k=>!fm[k]))return {state:'unavailable',sources:src,error:{code:'AUTHORIZATION_FIELDS_UNAVAILABLE',message:'Program, LOC, status or date columns are unavailable.'}};
  return store.calculation(JSON.stringify(['worklist-auth-v2',b.id,b.sha256,b.records,as_of,days,statuses,v.site??null,useRules]),()=>{
    const keys=['program','level_of_care','status','authorization_number','begin_date','end_date','request_date'],paths=keys.map(k=>fm[k]?'$.'+JSON.stringify(fm[k]):null),byPatient=new Map(),statusCounts={};
    for(const r of store.stmt(`SELECT patid,seq,${keys.map((_,i)=>'json_extract(d,?) v'+i).join(',')} FROM rows WHERE batch=? ORDER BY patid,seq`).iterate(...paths,b.id)){
      const x={patid:r.patid,row:r.seq+1,program:r.v0,loc:r.v1,status:r.v2,number:has(r.v3)?String(r.v3):null,begin:savedDate(r.v4),end:savedDate(r.v5),request:savedDate(r.v6)};
      statusCounts[x.status??'']=(statusCounts[x.status??'']??0)+1;if(!byPatient.has(x.patid))byPatient.set(x.patid,[]);byPatient.get(x.patid).push(x);
    }
    const later=(o,c)=>o.end?o.end>c.end:o.begin?o.begin>(c.begin??''):!!(o.request&&c.request&&o.request>c.request);
    const groups=new Map();let replaced=0,candidates=0;
    for(const rows of byPatient.values())for(const c of rows){
      if(!statuses.includes(c.status)||!c.end||c.end<as_of||c.end>limit(c.loc)||v.site&&!same(c.program,v.site))continue;candidates++;
      const successors=rows.filter(o=>o!==c&&(has(c.program)&&same(o.program,c.program)||has(c.loc)&&same(o.loc,c.loc))&&later(o,c));
      if(successors.some(o=>statuses.includes(o.status))){replaced++;continue;}
      const k=JSON.stringify([c.patid,c.program,c.loc,c.end]);
      if(!groups.has(k))groups.set(k,{patid:c.patid,program:c.program,level_of_care:c.loc,end_date:c.end,days_until_end:daysBetween(c.end,as_of),recorded_statuses:[],begin_dates:[],authorization_numbers:[],source_row_numbers:[],source_rows:0,later_requests_other_status:[],identity_verified:false});
      const g=groups.get(k);g.source_rows++;for(const [f,x] of [['recorded_statuses',c.status],['begin_dates',c.begin],['authorization_numbers',c.number]])if(x!=null&&!g[f].includes(x))g[f].push(x);
      if(g.source_row_numbers.length<5)g.source_row_numbers.push(c.row);
      for(const o of successors)if(g.later_requests_other_status.length<3&&!g.later_requests_other_status.some(l=>l.source_row_number===o.row))g.later_requests_other_status.push({recorded_status:o.status,program:o.program,level_of_care:o.loc,begin_date:o.begin,end_date:o.end,source_row_number:o.row});
    }
    const items=[...groups.values()].sort((a,b)=>a.end_date.localeCompare(b.end_date)||a.patid.localeCompare(b.patid)||String(a.program).localeCompare(String(b.program)));
    const used=[];
    for(const g of items){
      g.review_flags=[...(g.later_requests_other_status.length?['later_request_with_other_status']:[]),...(g.authorization_numbers.length>1?['multiple_authorization_numbers']:[]),...(!g.authorization_numbers.length?['missing_authorization_number']:[])];
      // L: every item names the SAPC submission window for its level of care (Table 15), or says none applies; listed_by names what placed it here.
      const w=submissionWindow(authorizationGroup(g.level_of_care),g.end_date,as_of);
      g.sapc_submission_window=w?{rule:w.rule,source:w.source,level_of_care_group:w.level_of_care_group,window_opens:w.window_opens,latest_on_time:w.latest_on_time,window_status:w.window_status}:{rule:null,reason:'Level of care not named in the Table 15 rows used (non-residential reverification; residential and RBH reauthorization).'};
      if(w)used.push(w.rule);
      g.listed_by=useRules&&w?ruleRef(w.rule,{window_opens:w.window_opens}):daysRule(`End date on or before ${to} (as_of + ${days} days)`);
      if(w?.window_status==='past_latest_on_time_date')g.review_flags.push('past_sapc_latest_on_time_date');
    }
    return {state:items.length?'available':'empty',sources:src,window:{from:as_of,to,...(useRules?{rules_to:{non_residential:addDays(as_of,30),residential_and_rbh:addDays(as_of,7),other_levels_of_care:to}}:{})},rules:useRules,rules_applied:rulesApplied(used),status_filter:statuses,replacement_rule:'An authorization is left off when the same patient has a later authorization (later end date, or later begin/request date when undated) with one of status_filter at the same program or the same level of care. Later requests with other statuses are listed, not counted as replacements.',counts:{candidate_rows:candidates,replaced_rows:replaced,recorded_status_counts:statusCounts},items};
  });
}

function noRecentService(store,v,as_of,days) {
  const from=addDays(as_of,-days),q=contextSource(store,'admissions',v);
  if(q.state!=='available')return {state:q.state==='missing'?'source_not_captured':q.state,sources:[],error:q.error};
  const fm=q.field_map,census=q.batch,pins=v.pins?new Set(v.pins):null;
  if(census.records>0&&(!fm.program||!fm.status))return {state:'unavailable',sources:[sourceMeta(store,census,'active_patients')],error:{code:'CENSUS_FIELDS_UNAVAILABLE',message:'Census Program or Patient Status column is unavailable.'}};
  const evidence=[['progress-note-status','progress_notes','Program','Date of Service',null],['provider-services-closed','services_closed','Contracting Provider Program','Date of Service','Date Voided'],['provider-services-submitted','services_submitted','Contracting Provider Program','Date of Service','Date Voided']].map(([report,role,program,date,voided])=>({report,role,program,date,voided,...coverWindow(reportBatches(store,report,pins),from,as_of)}));
  const key=JSON.stringify(['worklist-service-v1',census.id,census.sha256,as_of,days,v.site??null,evidence.map(e=>e.chosen.map(b=>[b.id,b.sha256,b.records]))]);
  return store.calculation(key,()=>{
    const items=new Map(),cp=['program','status','discharge_date','last_billed_date'].map(k=>fm[k]?'$.'+JSON.stringify(fm[k]):null);
    for(const r of store.stmt('SELECT patid,seq,json_extract(d,?) p,json_extract(d,?) s,json_extract(d,?) dc,json_extract(d,?) lb FROM rows WHERE batch=? ORDER BY seq').iterate(...cp,census.id)){
      if(r.s!=='Active'||v.site&&!same(r.p,v.site))continue;const k=JSON.stringify([r.patid,r.p]),lb=savedDate(r.lb);
      if(!items.has(k))items.set(k,{patid:r.patid,program:r.p,census_source_row_numbers:[],latest_progress_note:null,latest_service_closed:null,latest_service_submitted:null,census_last_billed_date:null,latest_other_program_evidence:null,identity_verified:false,review_flags:[]});
      const it=items.get(k);if(it.census_source_row_numbers.length<3)it.census_source_row_numbers.push(r.seq+1);if(lb&&lb<=as_of&&(!it.census_last_billed_date||lb>it.census_last_billed_date))it.census_last_billed_date=lb;if(has(r.dc)&&!it.review_flags.includes('active_row_has_discharge_date'))it.review_flags.push('active_row_has_discharge_date');
    }
    const patids=new Map();for(const it of items.values()){if(!patids.has(it.patid))patids.set(it.patid,[]);patids.get(it.patid).push(it);}
    const sources=[sourceMeta(store,census,'active_patients',{stale:q.snapshot.stale,last_refresh:q.snapshot.last_refresh,rule:'Rows with recorded Patient Status exactly "Active"; one item per patient and program.'})],coverage={};
    for(const e of evidence){
      const field={progress_notes:'latest_progress_note',services_closed:'latest_service_closed',services_submitted:'latest_service_submitted'}[e.role];
      coverage[e.role]={report:e.report,lookback:{from,to:as_of},uncovered:e.gaps.map(([a,z])=>({from:a,to:z})),snapshot_ids:e.chosen.map(b=>b.id)};
      for(const b of e.chosen){
        sources.push(sourceMeta(store,b,e.role));
        for(const r of store.stmt('SELECT patid,json_extract(d,?) p,json_extract(d,?) dt,json_extract(d,?) vd FROM rows WHERE batch=?').iterate('$.'+JSON.stringify(e.program),'$.'+JSON.stringify(e.date),e.voided?'$.'+JSON.stringify(e.voided):null,b.id)){
          const list=patids.get(r.patid);if(!list||has(r.vd))continue;const d=savedDate(r.dt);if(!d||d>as_of||d<from)continue;
          for(const it of list){if(same(it.program,r.p)){if(!it[field]||d>it[field])it[field]=d;}else if(!it.latest_other_program_evidence||d>it.latest_other_program_evidence)it.latest_other_program_evidence=d;}
        }
      }
    }
    const partial=evidence.some(e=>e.gaps.length),out=[];
    for(const it of items.values()){
      const recent=[it.latest_progress_note,it.latest_service_closed,it.latest_service_submitted,it.census_last_billed_date].filter(d=>d&&d>=from);
      if(recent.length)continue;
      const latest=[it.latest_progress_note,it.latest_service_closed,it.latest_service_submitted,it.census_last_billed_date].filter(Boolean).sort().at(-1)??null;
      it.latest_same_program_evidence=latest;it.days_since_latest=latest?daysBetween(as_of,latest):null;
      if(partial)it.review_flags.push('lookback_not_fully_covered');if(it.latest_other_program_evidence)it.review_flags.push('recent_evidence_at_other_program');
      out.push(it);
    }
    out.sort((a,b)=>String(a.program).localeCompare(String(b.program))||a.patid.localeCompare(b.patid));
    return {state:out.length?(partial?'partial':'available'):(partial?'partial':'empty'),sources,window:{from,to:as_of},coverage,rule:`Listed when no progress note, closed or submitted service, or census Last Billed Date of Service at the same program is dated from ${from} through ${as_of}. Evidence comes only from the saved snapshots named in sources; uncovered days are listed in coverage.`,counts:{active_patient_programs:items.size,listed:out.length},items:out};
  });
}

// L: rules context for plans-due. Level of care per patient and program from the census (Active rows preferred) and the latest
// Final progress note with a Problem List development/review service type, from progress-note-status snapshots covering 60 days.
const reviewLookback=60;
function planRulesContext(store,v,as_of,pins) {
  const cq=contextSource(store,'admissions',v),census=cq.state==='available'&&cq.field_map.program&&cq.field_map.level_of_care?cq:null;
  const pns=coverWindow(reportBatches(store,'progress-note-status',pins),addDays(as_of,-reviewLookback),as_of);
  return {census,pns,key:[census?[census.batch.id,census.batch.sha256]:null,pns.chosen.map(b=>[b.id,b.sha256,b.records])]};
}
function planRulesData(store,ctx,as_of) {
  const groups=new Map(),reviews=new Map(),from=addDays(as_of,-reviewLookback);
  if(ctx.census){const fm=ctx.census.field_map,pp=['program','status','level_of_care'].map(k=>fm[k]?'$.'+JSON.stringify(fm[k]):null);
    for(const r of store.stmt('SELECT patid,json_extract(d,?) p,json_extract(d,?) s,json_extract(d,?) l FROM rows WHERE batch=?').iterate(...pp,ctx.census.batch.id)){
      const k=JSON.stringify([r.patid,String(r.p??'').trim().toLowerCase()]);if(!groups.has(k))groups.set(k,{active:new Set(),any:new Set()});const g=groups.get(k),x=problemListGroup(r.l)??'unclassified';g.any.add(x);if(r.s==='Active')g.active.add(x);
    }}
  for(const b of ctx.pns.chosen){const c=k=>b.columns.includes(k)?'$.'+JSON.stringify(k):null;
    for(const r of store.stmt('SELECT patid,json_extract(d,?) p,json_extract(d,?) dt,json_extract(d,?) st,json_extract(d,?) fs FROM rows WHERE batch=?').iterate(c('Program'),c('Date of Service'),c('Service Type'),c('Form Status'),b.id)){
      const d=savedDate(r.dt);if(!d||d<from||d>as_of||!isReviewService(r.st)||!same(r.fs,'Final'))continue;const k=JSON.stringify([r.patid,String(r.p??'').trim().toLowerCase()]);if(!reviews.has(k)||d>reviews.get(k))reviews.set(k,d);
    }}
  const groupOf=(patid,program)=>{const g=groups.get(JSON.stringify([patid,String(program??'').trim().toLowerCase()]));if(!g)return {group:null,flag:'level_of_care_not_in_census'};const all=g.active.size?g.active:g.any,s=all.size>1?new Set([...all].filter(x=>x!=='unclassified')):all;if(s.size>1)return {group:null,flag:'level_of_care_ambiguous'};const x=[...s][0];return x==='unclassified'?{group:null,flag:'level_of_care_not_in_table_18'}:{group:x,flag:null};};
  return {groupOf,reviewOf:(patid,program)=>reviews.get(JSON.stringify([patid,String(program??'').trim().toLowerCase()]))??null,uncovered:ctx.pns.gaps.map(([a,z])=>({from:a,to:z}))};
}

// The report can list several plans per patient; the guide says the most recent Date Created is the current one.
// DEFECT-SURFACE-04 (Dec 3 2026): when several plans share the newest Date Created, the answer no longer depends on row
// order. For each kind (review, update) the due date is the earliest among the tied plans (a due date is never hidden),
// and the item's plan fields (plan type, counselor, snapshot, source row) come from the tied plan that carries that date;
// among several carrying it, the one with the earliest other date, then the smallest Problem List Type, then the smallest
// Primary Counselor (code-unit order; missing values last), then the first in report order (only plans equal in all of
// these remain, so only the row pointer can follow row order). same_day_plans_differ is set when the tied plans do not
// all have the same Next Review and Next Update dates. One newest plan, or tied plans that agree on all of these, give
// exactly the item of the first newest plan in report order, as before.
const cmpDate=(a,b)=>a===b?0:a==null?1:b==null?-1:a<b?-1:1;
const cmpText=(a,b)=>a==null&&b==null?0:a==null?1:b==null?-1:String(a)<String(b)?-1:String(a)>String(b)?1:0;
export function currentPlans(rows) {
  const newest=rows.reduce((m,x)=>(x.created??'')>m?(x.created??''):m,''),tied=rows.filter(x=>(x.created??'')===newest);
  const pick=(kind,other)=>[...tied].sort((a,b)=>cmpDate(a[kind],b[kind])||cmpDate(a[other],b[other])||cmpText(a.plan_type,b.plan_type)||cmpText(a.counselor,b.counselor))[0];
  return {tied,differ:tied.some(x=>x.next_review!==tied[0].next_review||x.next_update!==tied[0].next_update),review:pick('next_review','next_update'),update:pick('next_update','next_review')};
}
// Pure: the plans-due items of one patient and program. rows: that group's plans in report order, as plansDue builds them
// ({patid, program, created, plan_type, next_review, next_update, recorded_next_review, recorded_next_update, counselor,
// snapshot_id, source_row_number}); to: the horizon; rd: planRulesData's {groupOf, reviewOf, uncovered} or null; rules:
// whether the rule fields are added. Returns {items, used, undated, ruleListed}.
export function planDueItems(rows,{as_of,to,rd=null,rules=false}) {
  const items=[],used=[],cur=currentPlans(rows),first=cur.review;let undated=0,ruleListed=0;
  const lg=rd?rd.groupOf(first.patid,first.program):null,iv=lg?.group?planIntervals[lg.group]:null,lastReview=rd?rd.reviewOf(first.patid,first.program):null;
  for(const kind of ['review','update']){
    const newest=cur[kind],recordedDate=newest['next_'+kind];
    // L rules: the latest date the SAPC interval allows, measured from Date Created (update) or from the later of Date Created and the latest Final review note (review).
    const base=kind==='update'?newest.created:[newest.created,lastReview].filter(Boolean).sort().at(-1)??null,ruleDate=iv&&base?addDays(base,iv[kind]):null;
    const date=[recordedDate,ruleDate].filter(Boolean).sort()[0]??null,byRule=!!ruleDate&&ruleDate===date&&ruleDate!==recordedDate;
    if(!date){if(cur.tied.some(x=>has(x['recorded_next_'+kind])))undated++;continue;}if(date>to)continue;
    if(items.some(i=>i.kind===kind&&i.due_date===date))continue;
    const id=kind==='update'?'sapc-problem-list-update-interval':'sapc-problem-list-review-interval';if(byRule){used.push(id);ruleListed++;}
    items.push({patid:newest.patid,program:newest.program,kind,due_date:date,days_until_due:daysBetween(date,as_of),past_due:date<as_of,plan_created:newest.created,plan_type:newest.plan_type,primary_counselor:newest.counselor,snapshot_id:newest.snapshot_id,source_row_number:newest.source_row_number,other_plans_in_source:rows.length-1,identity_verified:false,
      ...(rules?{recorded_due_date:recordedDate,rule_due_date:ruleDate,level_of_care_group:lg.group,...(kind==='review'?{latest_review_note:lastReview}:{}),listed_by:byRule?ruleRef(id,{interval_days:iv[kind],measured_from:base,measured_from_field:kind==='update'||base!==lastReview?'Date Created':'latest Final Problem List development/review progress note'}):{rule:'recorded_next_date',text:`Next ${kind==='review'?'Review':'Update'} Date recorded on the plan`,source:'Problem List Reminder Report'}}:{}),
      review_flags:[...(!newest.created?['missing_date_created']:[]),...(cur.differ?['same_day_plans_differ']:[]),...(rules&&lg.flag?[lg.flag]:[]),...(rules&&ruleDate&&recordedDate&&recordedDate>ruleDate?['recorded_date_later_than_sapc_interval']:[]),...(byRule&&kind==='update'?['date_created_used_as_signing_date']:[]),...(byRule&&kind==='review'&&rd.uncovered.length?['review_notes_not_fully_covered']:[])]});
  }
  return {items,used,undated,ruleListed};
}

function plansDue(store,v,as_of,days,useRules=false) {
  const to=addDays(as_of,days),pins=v.pins?new Set(v.pins):null,all=new Map(),site=new Map();
  // Keep the newest two distinct bases for each scope; ALL sites take priority over site captures.
  for(const b of reportBatches(store,'problem-list-reminder',pins)){
    const captures=allSites(b)?all:site,basis=b.filters.date_basis??'';
    if(captures.size<2&&!captures.has(basis))captures.set(basis,b);
    if(all.size===2)break;
  }
  for(const [basis,b] of site)if(all.size<2&&!all.has(basis))all.set(basis,b);
  const chosen=[...all.values()];
  if(!chosen.length)return notCaptured('problem-list-reminder');
  const ctx=useRules?planRulesContext(store,v,as_of,pins):null;
  return store.calculation(JSON.stringify(['worklist-plans-v2',chosen.map(b=>[b.id,b.sha256,b.records]),as_of,days,v.site??null,ctx?.key??null]),()=>{
    const sources=[],maps={},plans=new Map();
    for(const b of chosen){
      const {map,missing}=columnMap(b.columns,problemListColumns);maps[b.id]={columns:map,missing};
      sources.push(sourceMeta(store,b,'treatment_plans',{window_reaches_due_horizon:ymd(b.filters.end_date)?b.filters.end_date>=to:null}));
      if(!map.next_review&&!map.next_update)continue;
      const p=k=>map[k]?'$.'+JSON.stringify(map[k]):null,ks=['program','created','plan_type','next_review','next_update','counselor','patid'];
      for(const r of store.stmt(`SELECT patid,seq,${ks.map((_,i)=>'json_extract(d,?) v'+i).join(',')} FROM rows WHERE batch=? ORDER BY seq`).iterate(...ks.map(p),b.id)){
        const patid=/^\d+$/.test(r.patid??'')?r.patid:String(r.v6??'').trim();if(v.site&&!same(r.v0,v.site))continue;
        const k=JSON.stringify([patid,r.v0]),x={patid,program:r.v0,created:savedDate(r.v1),plan_type:r.v2,next_review:savedDate(r.v3),next_update:savedDate(r.v4),recorded_next_review:r.v3,recorded_next_update:r.v4,counselor:r.v5,snapshot_id:b.id,source_row_number:r.seq+1};
        if(!plans.has(k))plans.set(k,[]);plans.get(k).push(x);
      }
    }
    const items=[],used=[],rd=ctx?planRulesData(store,ctx,as_of):null;let undated=0,ruleListed=0;
    if(ctx){if(ctx.census)sources.push(sourceMeta(store,ctx.census.batch,'level_of_care',{rule:'Census Level of Care Admitted for the same patient and program; Active rows preferred.'}));for(const b of ctx.pns.chosen)sources.push(sourceMeta(store,b,'problem_list_review_notes'));}
    for(const rows of plans.values()){const r=planDueItems(rows,{as_of,to,rd,rules:!!ctx});items.push(...r.items);used.push(...r.used);undated+=r.undated;ruleListed+=r.ruleListed;}
    items.sort((a,b)=>a.due_date.localeCompare(b.due_date)||a.patid.localeCompare(b.patid)||a.kind.localeCompare(b.kind));
    const recordedRule='For each patient and program, the plan with the latest Date Created; listed when its Next Review Date or Next Update Date is on or before the horizon, including past-due dates. When several plans share the latest Date Created, each date is the earliest among them (flag same_day_plans_differ when they differ). The report itself omits plans created before a CalOMS discharge and dates outside its export window.';
    return {state:items.length?'available':'empty',sources,column_map:maps,window:{due_on_or_before:to},rules:!!ctx,rule:ctx?`${recordedRule} With rules, the due date is the earlier of the recorded date and the SAPC Table 18 interval for the census level of care (OP/IOP/RS: review 30, update 90 days; residential: 15 and 30): update measured from Date Created (used as the signing date), review from the later of Date Created and the latest Final progress note with a Problem List development/review service type in the last ${reviewLookback} days. Patients whose level of care is unknown keep the recorded date only.`:recordedRule,...(ctx?{rules_applied:rulesApplied(used),...(rd.uncovered.length?{review_note_coverage:{uncovered:rd.uncovered}}:{}),...(!ctx.census?{level_of_care_source:'unavailable: no saved ALL-sites census with Program and Level of Care Admitted; recorded dates only'}:{})}:{}),counts:{patient_programs:plans.size,listed:items.length,unreadable_due_dates:undated,...(ctx?{listed_by_sapc_interval:ruleListed}:{})},items};
  });
}

function draftsAging(store,v,as_of,days,useRules=false) {
  const pins=v.pins?new Set(v.pins):null,b=latestOf(store,'documents-in-draft',pins);
  if(!b)return notCaptured('documents-in-draft');
  return store.calculation(JSON.stringify(['worklist-drafts-v2',b.id,b.sha256,b.records,as_of,days,v.site??null,useRules]),()=>{
    const {map,missing}=columnMap(b.columns,draftColumns),ks=Object.keys(draftColumns),p=k=>map[k]?'$.'+JSON.stringify(map[k]):null,items=[],used=[],byRule={};let undated=0,rows=0;
    for(const r of store.stmt(`SELECT patid,seq,${ks.map((_,i)=>'json_extract(d,?) v'+i).join(',')} FROM rows WHERE batch=? ORDER BY seq`).iterate(...ks.map(p),b.id)){
      const x=Object.fromEntries(ks.map((k,i)=>[k,r['v'+i]]));if(v.site&&!same(x.program,v.site))continue;rows++;
      const patid=/^\d+$/.test(r.patid??'')?r.patid:(String(x.patient??'').match(/\((\d+)\)\s*$/)?.[1]??null);
      let field='note_date',date=savedDate(x.note_date);
      if(!date){field='discharge_date';date=savedDate(x.discharge_date);}
      if(!date){field='data_entry_date';date=savedDate(x.data_entry_date);}
      if(!date){undated++;continue;}const age=daysBetween(as_of,date);
      // L: progress notes dated by their service (Note Date) follow the SAPC completion rule; everything else keeps the day count.
      const note=useRules&&field==='note_date'&&isProgressNote(x.form),crisis=note&&isCrisis(x.note_type),deadline=note?(crisis?addDays(date,1):addBusinessDays(date,3)):null;
      if(note?as_of<=deadline:age<=days)continue;
      const listed_by=note?ruleRef(crisis?'sapc-crisis-note-1-calendar-day':'sapc-progress-note-3-business-days',{completion_due:deadline,...(crisis?{calendar_days_past_due:daysBetween(as_of,deadline)}:{business_days_past_due:businessDaysBetween(deadline,as_of)})}):daysRule(`Document date more than ${days} calendar days before as_of`);
      if(note)used.push(listed_by.rule);byRule[listed_by.rule]=(byRule[listed_by.rule]??0)+1;
      items.push({patid,program:x.program,form:x.form,episode:x.episode,form_status:x.status,note_type:x.note_type,provider_name:x.provider,document_date:date,document_date_field:map[field],age_days:age,source_row_number:r.seq+1,identity_verified:false,...(useRules?{listed_by}:{}),review_flags:[...(!patid?['patient_id_unreadable']:[]),...(field!=='note_date'?['dated_by_'+field]:[]),...(note&&/routed/i.test(String(x.status??''))?['routed_note_completion_needs_review']:[])]});
    }
    items.sort((a,b)=>b.age_days-a.age_days||String(a.patid).localeCompare(String(b.patid)));
    const dayText=`Documents in Draft, Draft Ready to Submit, Routed for Approval or Routed and Rejected whose document date (Note Date, else Discharge Date, else Data Entry Date) is more than ${days} days before as_of. The report has no draft-created date, so age is measured from the document date.`;
    return {state:items.length?'available':'empty',sources:[sourceMeta(store,b,'documents_in_draft')],column_map:{[b.id]:{columns:map,missing}},rules:useRules,rule:useRules?`Progress notes (Form text contains "progress note", dated by Note Date) are listed once past the SAPC completion deadline: 3 business days after the service date (Monday-Friday; no holiday list), or 1 calendar day when Note Type is Crisis; the service date is day 0. ${dayText.replace('Documents in','Every other document in')}`:dayText,...(useRules?{rules_applied:rulesApplied(used),business_days:'Monday-Friday; the code base has no holiday list, so holidays count as business days.'}:{}),counts:{source_rows_in_scope:rows,listed:items.length,undated_rows:undated,...(useRules?{listed_by_rule:byRule}:{})},items};
  });
}

export function worklist(store,v) {
  if(!obj(v)||Object.keys(v).some(k=>!['list','as_of','days','site','statuses','pins','limit','offset','rules'].includes(k)))fail('Use supported worklist selectors.');
  if(!worklists.includes(v.list))fail(`list must be one of: ${worklists.join(', ')}.`);
  if(v.rules!==undefined&&(typeof v.rules!=='boolean'||v.rules&&!ruleLists.includes(v.list)))fail(`rules is boolean and applies to ${ruleLists.join(', ')}.`);
  const useRules=v.rules??(v.list==='drafts-aging'&&v.days===undefined);
  if(!ymd(v.as_of))fail('Supply a valid YYYY-MM-DD as_of date.');
  const days=v.days??defaultDays[v.list],limit=v.limit??100,offset=v.offset??0;
  if(!Number.isSafeInteger(days)||days<0||days>365||!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)fail('Use days 0–365, limit 1–500 and a nonnegative safe offset.');
  if(v.site!==undefined&&(typeof v.site!=='string'||!v.site.trim()||v.site.length>250))fail('site must be an exact program name.');
  if(v.statuses!==undefined&&(v.list!=='authorizations-ending'||!Array.isArray(v.statuses)||!v.statuses.length||v.statuses.length>20||v.statuses.some(s=>typeof s!=='string'||!s.trim()||s.length>250)||new Set(v.statuses).size!==v.statuses.length))fail('statuses applies to authorizations-ending only: 1–20 distinct exact recorded labels.');
  if(v.pins!==undefined&&(!Array.isArray(v.pins)||!v.pins.length||v.pins.length>30||v.pins.some(id=>typeof id!=='string'||!id.trim()||id.length>250)))fail('pins lists the snapshot IDs from a previous worklist page.');
  if(addDays(v.as_of,days)>'9999-12-31'||addDays(v.as_of,-days)<'0001-01-01')fail('The list window must stay within years 1–9999.');
  const revision=store.dataStamp(),fn={'authorizations-ending':authorizationsEnding,'no-recent-service':noRecentService,'plans-due':plansDue,'drafts-aging':draftsAging}[v.list];
  let r;
  try{r=fn(store,v,v.as_of,days,useRules);}catch(e){if(e instanceof ReportError)throw e;return {read_only:true,live_refresh_performed:false,list:v.list,as_of:v.as_of,days,state:'error',error:{code:'SOURCE_READ_FAILED',message:'Saved sources could not be read. No list or absence conclusion can be drawn.'},cautions};}
  // Calculations are cached; freshness is read again on every request.
  r={...r,sources:(r.sources??[]).map(s=>{const b=store.batch(s.snapshot_id),f=b?store.fresh(b):null;return f?{...s,stale:f.stale,age_minutes:f.age_minutes,last_refresh:f.last_refresh}:s;})};
  store.sourceUnchanged(revision);
  const {items,...rest}=r,all=items??[],page=structuredClone(all.slice(offset,offset+limit)),next=offset+page.length<all.length?offset+page.length:null,ids=(r.sources??[]).map(s=>s.snapshot_id);
  return {read_only:true,live_refresh_performed:false,list:v.list,as_of:v.as_of,days,...(v.site?{site:v.site}:{}),...structuredClone(rest),item_count:items?all.length:null,items:items?page:null,limit,offset,next_offset:items?next:null,...(next!==null&&items?{next_query:{tool:'pcnx_worklist',arguments:{...v,pins:ids,limit,offset:next}}}:{}),cautions};
}
