import { patientSource, validatePatients, sourceMetadata, identityPolicy, selectionNote } from './source-context.mjs';
import { ReportError } from './report.mjs';

const defaults = ['admissions','authorizations','discharges','progress-notes'];
const obj = v => v && typeof v === 'object' && !Array.isArray(v);
const fail = message => { throw new ReportError('INVALID_QUERY',message); };
const empty = () => ({records:null,unique_clients:null,source_rows:null,patient_source_rows:null,rows:null,source_row_numbers:null,next_offset:null});

// Pin each source once; return shared provenance and bounded, exact-ID evidence cells.
export function patientCohort(store,v) {
  if (!obj(v) || Object.keys(v).some(k=>!['patids','domains','snapshot_ids','rows_per_domain'].includes(k))) fail('Use supported cohort selectors.');
  const {patids}=v, domains=v.domains??defaults, limit=v.rows_per_domain??2, ids=v.snapshot_ids??{};
  validatePatients(patids,domains,ids);
  if (!Number.isSafeInteger(limit) || limit<0 || limit>10 || patids.length*domains.length*limit>1000) fail('Use 0–10 rows per patient/domain and at most 1,000 requested preview rows; zero returns counts only.');
  const patients=patids.map(patid=>({patid,identity_verified:false,domains:{}})), sources={}, pinned={}, marks=patids.map(()=>'?').join(',');
  const identity=identityPolicy, selection=selectionNote;
  for (const domain of domains) {
    const q=patientSource(store,domain,ids[domain],true),available=q.state==='available',src=sources[domain]=sourceMetadata(q);
    if (available) pinned[domain]=q.snapshot.id;
    let counts=new Map(), raw=new Map(), rows=new Map();
    if (available) try {
      const history=q.field_map_kind==='normalized_history_entry', table=history?'history_entries':'rows', where=`batch=? AND patid IN (${marks})`, args=[q.snapshot.id,...patids];
      counts=new Map(store.stmt(`SELECT patid,COUNT(*) records,COUNT(DISTINCT seq) source_rows FROM ${table} WHERE ${where} GROUP BY patid`).all(...args).map(r=>[r.patid,r]));
      raw=history?new Map(store.stmt(`SELECT patid,COUNT(*) n FROM rows WHERE ${where} GROUP BY patid`).all(...args).map(r=>[r.patid,r.n])):new Map([...counts].map(([id,r])=>[id,r.records]));
      const rr=limit?store.stmt(`SELECT patid,seq,d FROM (SELECT patid,seq,d,ROW_NUMBER() OVER (PARTITION BY patid ORDER BY seq${history?',slot':''}) rn FROM ${table} WHERE ${where}) WHERE rn<=? ORDER BY patid,rn`).all(...args,limit):[];
      for (const r of rr) { if (!rows.has(r.patid)) rows.set(r.patid,[]); rows.get(r.patid).push({seq:r.seq,row:JSON.parse(r.d)}); }
    } catch {
      src.state='error'; src.error={code:'SOURCE_READ_FAILED',message:'Saved cohort source could not be read. No absence conclusion can be drawn.'}; delete pinned[domain];
    }
    for (const p of patients) {
      if (src.state!=='available') { p.domains[domain]={state:src.state,...empty(),review_flags:[src.state]}; continue; }
      const c=counts.get(p.patid), rr=rows.get(p.patid)??[], n=c?.records??0, next=n>rr.length?rr.length:null;
      p.domains[domain]={state:n?'available':'empty',snapshot_id:q.snapshot.id,records:n,unique_clients:n?1:0,source_rows:c?.source_rows??0,patient_source_rows:raw.get(p.patid)??0,rows:rr.map(r=>r.row),source_row_numbers:rr.map(r=>r.seq+1),next_offset:next,
        review_flags:[...(q.snapshot.stale?['stale_source']:[]),...(!q.all_sites?['site_limited_source']:[]),...(q.snapshot_empty?['empty_snapshot']:[]),...(!n?['no_exact_id_rows']:[]),...(next!==null?['more_rows']:[])],
        ...(next!==null?{next_query:{tool:'pcnx_patient_data',arguments:{patid:p.patid,domain,snapshot_id:q.snapshot.id,offset:next,limit:limit||2}}}:{})};
    }
  }
  return {read_only:true,live_refresh_performed:false,patient_count:patids.length,rows_per_domain:limit,...(limit===0?{preview_mode:'counts_only',preview_note:'No patient row examples are included. Nonempty cells retain an offset-zero query into the pinned source; counts are saved-source rows or normalized entries, not clinical conclusions.'}:{}),domains,identity_policy:identity,selection_note:selection,snapshot_ids:pinned,sources,patients,
    review_counts:Object.fromEntries(domains.map(d=>[d,{available:patients.filter(p=>p.domains[d].state==='available').length,empty:patients.filter(p=>p.domains[d].state==='empty').length,unavailable:patients.filter(p=>!['available','empty'].includes(p.domains[d].state)).length,more_rows:patients.filter(p=>p.domains[d].next_offset!==null).length}])),
    limitations:['Saved evidence only; no enrollment, housing occupancy, discharge, coverage or billing decision is inferred.','Source dates, scope, hashes, warnings and failed/pending refreshes are shared in sources; retain them with every patient result. Staleness uses exact export parameters and a 24-hour age threshold; use pcnx_source_readiness for a stricter freshness requirement. report_scope_last_refresh is separate context and may concern different export dates.','Empty means no exact ID rows in the selected saved source, not absence of a patient or care. Use pcnx_patient_ids to inspect padding candidates; verify identity before combining evidence.','Preview rows retain source order, not newest service order. Read all pages before determining latest activity.','For service/CalOMS review, explicitly include services-closed, services-submitted and progress-notes. The default domains do not include billing.']};
}
