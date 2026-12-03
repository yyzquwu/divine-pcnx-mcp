import {createHash} from 'node:crypto';
import {patientReports,savedDate} from './patient-data.mjs';
import {key} from './store.mjs';
import {ReportError} from './report.mjs';

const obj=v=>v&&typeof v==='object'&&!Array.isArray(v),fail=(m,c='INVALID_QUERY')=>{throw new ReportError(c,m);};
const note='Snapshot differences describe saved report rows, not admissions, discharges, housing exits, current enrollment or an instruction to update monday.com. Changed rows are unpaired content differences; no clinical record ID is invented.';
const version='duplicate-content-v2';
// window (internal, from saved-changes.mjs only): {field,from,to} drops rows whose readable recorded date in that
// exact source column falls outside the inclusive range, on both sides. Rows with missing/unreadable dates are kept.
export function snapshotChanges(store,v,window=null) {
  if(!obj(v)||Object.keys(v).some(k=>!['domain','before_snapshot_id','after_snapshot_id','fields','patids','allow_scope_difference','limit','offset'].includes(k)))fail('Use supported snapshot comparison selectors.');
  if(!Object.hasOwn(patientReports,v.domain))fail('Choose a supported saved patient domain.');
  for(const k of ['before_snapshot_id','after_snapshot_id'])if(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250)fail('Supply both exact saved snapshot IDs.');
  const limit=v.limit??100,offset=v.offset??0,fields=v.fields,patids=v.patids;
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)fail('Use limit 1–500 and a nonnegative safe offset.');
  if(v.allow_scope_difference!==undefined&&typeof v.allow_scope_difference!=='boolean')fail('allow_scope_difference must be boolean.');
  if(fields!==undefined&&(!Array.isArray(fields)||!fields.length||fields.length>64||fields.some(f=>typeof f!=='string'||!f.trim()||f.length>250)||new Set(fields).size!==fields.length))fail('fields must contain 1–64 distinct exact source column names.');
  if(patids!==undefined&&(!Array.isArray(patids)||!patids.length||patids.length>50||patids.some(id=>typeof id!=='string'||!/^\d{1,64}$/.test(id))||new Set(patids).size!==patids.length))fail('patids must contain 1–50 distinct exact numeric-string IDs.');
  const revision=store.dataStamp(),a=store.batch(v.before_snapshot_id),b=store.batch(v.after_snapshot_id),report=patientReports[v.domain];
  for(const s of [a,b]){if(!s||s.report!==report)fail('Both snapshots must exist and belong to the selected domain.','NO_SNAPSHOT');if(!Array.isArray(s.columns)||s.columns.some(c=>typeof c!=='string')||new Set(s.columns).size!==s.columns.length||!obj(s.filters)||!Array.isArray(s.filters.programs)||!s.filters.programs.length||!Number.isSafeInteger(s.records)||s.records<0)fail('Saved source metadata is incomplete.','SOURCE_UNVALIDATED');if(['medications','diagnoses'].includes(v.domain)&&!obj(s.quality))fail('History snapshots must have validated import quality.','SOURCE_UNVALIDATED');}
  if(fields?.some(f=>!a.columns.includes(f)||!b.columns.includes(f)))fail('Every selected field must exist in both snapshots.','UNAVAILABLE_FIELD');
  const sameScope=key(a.filters)===key(b.filters),sameSchema=JSON.stringify([...a.columns].sort())===JSON.stringify([...b.columns].sort());
  if(!v.allow_scope_difference&&(!sameScope||!sameSchema))fail('Snapshot scope or schema differs. Review both sources, then explicitly allow_scope_difference or choose matching snapshots.','COMPARISON_SCOPE_MISMATCH');
  const source=s=>{const f=store.fresh(s);return {snapshot_id:s.id,report:s.report,generated_at:s.generated_at,filters:s.filters,columns:s.columns,sha256:s.sha256,records:s.records,unique_clients:s.unique_clients,date_basis:s.date_basis,coverage_start:s.coverage_start,coverage_end:s.coverage_end,stale:f.stale,last_refresh:f.last_refresh,warnings:s.warnings??[],quality:s.quality};};
  const selected=fields?[...fields].sort():null,ids=patids?new Set(patids):null;
  if(window&&(['medications','diagnoses'].includes(v.domain)||typeof window.field!=='string'||!a.columns.includes(window.field)||!b.columns.includes(window.field)))fail('The comparison window date field is unavailable in both snapshots.','UNAVAILABLE_FIELD');
  const cacheKey=JSON.stringify(['snapshot-comparison',version,v.domain,[a,b].map(s=>[s.id,s.sha256,s.records,s.columns,s.filters,s.quality]),selected,patids?[...patids].sort():null,...(window?[[window.field,window.from??null,window.to??null]]:[])]);
  // The synchronous Store calculation runs to completion before another request
  // can enter it; queued same-process callers naturally reuse the one result.
  // Scope acknowledgement and operational freshness above remain per-request.
  // Dec 3 2026: the comparison first runs on rows read in stored order (a forward table walk; reading ORDER BY patid
  // through the index fetched table rows in random order), grouped by patient in a Map. Each distinct stored row text
  // is parsed and canonicalised once (consecutive captures share most rows), and the canonical string itself is the
  // content key instead of its SHA-256. Patient IDs are validated ASCII digits before use, so sorting them in JS
  // gives SQLite's BINARY order, and per-patient results do not depend on row order (counts, and the three smallest
  // source row numbers). Any failure on that path re-runs the original streaming comparison below, so refusals,
  // their codes and messages are exactly the original ones.
  const calculated=store.calculation(cacheKey,()=>{try{return compare(true);}catch{return compare(false);}});
  function compare(fast) {
  const outside={},memo=new Map();
  function* collect(s,side) {
    let n=0;const byId=new Map();outside[side]=0;
    for(const r of store.db.prepare('SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY seq').iterate(s.id)) {
      n++;
      if(!/^\d{1,64}$/.test(r.patid))fail('Saved source contains an invalid patient identifier.','SOURCE_READ_FAILED');
      let m=memo.get(r.d);
      if(m===undefined){const row=JSON.parse(r.d);if(!obj(row))fail('Saved source contains an invalid report row.','SOURCE_READ_FAILED');m={row,key:null,date:undefined};memo.set(r.d,m);}
      if(ids&&!ids.has(r.patid))continue;
      if(window){if(m.date===undefined)m.date=savedDate(m.row[window.field]);const d=m.date;if(d&&(window.from&&d<window.from||window.to&&d>window.to)){outside[side]++;continue;}}
      let p=byId.get(r.patid);if(!p){p={patid:r.patid,rows:0,content:new Map()};byId.set(r.patid,p);}
      const row=m.row,h=m.key??=JSON.stringify((selected??Object.keys(row).sort()).map(k=>[k,Object.hasOwn(row,k),row[k]]));p.rows++;
      let c=p.content.get(h);if(!c)p.content.set(h,c={n:0,refs:[]});c.n++;c.refs.push(r.seq+1);c.refs.sort((a,b)=>a-b);c.refs.length=Math.min(3,c.refs.length);
    }
    if(n!==s.records)fail('Saved row counts do not match snapshot metadata.','SOURCE_READ_FAILED');
    for(const id of [...byId.keys()].sort())yield byId.get(id);
  }
  function* scanSorted(s,side) {
    let p,n=0;const sql='SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY patid';outside[side]=0;
    // Two sources stream concurrently; each needs its own prepared statement.
    for(const r of store.db.prepare(sql).iterate(s.id)) {
      n++;
      if(!/^\d{1,64}$/.test(r.patid))fail('Saved source contains an invalid patient identifier.','SOURCE_READ_FAILED');
      const row=JSON.parse(r.d);if(!obj(row))fail('Saved source contains an invalid report row.','SOURCE_READ_FAILED');
      if(ids&&!ids.has(r.patid))continue;
      if(window){const d=savedDate(row[window.field]);if(d&&(window.from&&d<window.from||window.to&&d>window.to)){outside[side]++;continue;}}
      if(!p||p.patid!==r.patid){if(p)yield p;p={patid:r.patid,rows:0,content:new Map()};}
      const raw=JSON.stringify((selected??Object.keys(row).sort()).map(k=>[k,Object.hasOwn(row,k),row[k]])),h=createHash('sha256').update(raw).digest('hex');p.rows++;
      if(!p.content.has(h))p.content.set(h,{n:0,refs:[]});const c=p.content.get(h);c.n++;c.refs.push(r.seq+1);c.refs.sort((a,b)=>a-b);c.refs.length=Math.min(3,c.refs.length);
    }
    if(n!==s.records)fail('Saved row counts do not match snapshot metadata.','SOURCE_READ_FAILED');
    if(p)yield p;
  }
  const result=[],totals={before_rows:0,after_rows:0,before_patients:0,after_patients:0,unchanged_patients:0,changed_patients:0,only_before:0,only_after:0,changed_in_both:0,added_content_rows:0,removed_content_rows:0};
  const scan=fast?collect:scanSorted,ia=scan(a,'before'),ib=scan(b,'after');
  try {
    let x=ia.next().value,y=ib.next().value;
    while(x||y){const id=!y||x&&x.patid<y.patid?x.patid:y.patid,left=x?.patid===id?x:null,right=y?.patid===id?y:null;let added=0,removed=0,before=[],after=[];
      if(left){totals.before_rows+=left.rows;totals.before_patients++;}if(right){totals.after_rows+=right.rows;totals.after_patients++;}
      for(const h of new Set([...(left?.content.keys()??[]),...(right?.content.keys()??[])])){const l=left?.content.get(h),r=right?.content.get(h),n=(r?.n??0)-(l?.n??0);if(n>0){added+=n;after.push(...r.refs.slice(0,n));}if(n<0){removed-=n;before.push(...l.refs.slice(0,-n));}before.sort((a,b)=>a-b);after.sort((a,b)=>a-b);before.length=Math.min(3,before.length);after.length=Math.min(3,after.length);}
      if(added||removed){const change=left?right?'changed_in_both':'only_before':'only_after';totals[change]++;totals.added_content_rows+=added;totals.removed_content_rows+=removed;result.push({patid:id,change,before_rows:left?.rows??0,after_rows:right?.rows??0,added_content_rows:added,removed_content_rows:removed,before_content_examples:before,after_content_examples:after,examples_truncated:removed>before.length||added>after.length,identity_verified:false});totals.changed_patients++;}else totals.unchanged_patients++;
      if(left)x=ia.next().value;if(right)y=ib.next().value;
    }
    if(!patids&&(totals.before_rows+(outside.before??0)!==a.records||totals.after_rows+(outside.after??0)!==b.records))fail('Saved row counts do not match snapshot metadata.','SOURCE_READ_FAILED');
  } catch(e){if(e instanceof ReportError)throw e;fail('Saved comparison could not be completed. No partial change list or absence conclusion was accepted.','SOURCE_READ_FAILED');}finally{ia.return();ib.return();}
  return {totals,patients:result,...(window?{outside:{...outside}}:{})};
  }
  // A caller may modify its response; never expose retained mutable objects.
  const sources={before:source(a),after:source(b)},totals={...calculated.totals},result=structuredClone(calculated.patients.slice(offset,offset+limit));
  if(!['medications','diagnoses'].includes(v.domain))for(const p of result)p.example_queries=Object.fromEntries([['before',a,p.before_content_examples],['after',b,p.after_content_examples]].filter(([,s,refs])=>refs.length).map(([side,s,refs])=>[side,{tool:'pcnx_patient_data',arguments:{domain:v.domain,patid:p.patid,snapshot_id:s.id,source_row_numbers:refs}}]));
  const next=offset+result.length<totals.changed_patients?offset+result.length:null;
  store.sourceUnchanged(revision);
  return {read_only:true,live_refresh_performed:false,domain:v.domain,record_unit:'source report row',sources,comparison:{kind:fields?'selected_fields':'complete_rows',fields:fields??null,patids:patids??null,same_export_scope:sameScope,same_schema:sameSchema,scope_difference_acknowledged:v.allow_scope_difference===true,ignores_row_order:true,preserves_duplicate_counts:true,...(window?{window:{field:window.field,from:window.from??null,to:window.to??null,before_rows_outside:calculated.outside.before,after_rows_outside:calculated.outside.after,undated_rows_kept:true}}:{})},review_flags:[...(!sameScope?['different_export_scope']:[]),...(!sameSchema?['different_source_schema']:[]),...(sources.after.stale?['stale_after_source']:[]),...([a,b].some(s=>!Number.isFinite(Date.parse(s.generated_at)))?['invalid_source_time']:[]),...(Date.parse(a.generated_at)>Date.parse(b.generated_at)?['after_snapshot_older_than_before']:[])],totals,patients:result,limit,offset,next_offset:next,...(next!==null?{next_query:{tool:'pcnx_snapshot_changes',arguments:{...v,limit,offset:next}}}:{}),limitations:[note,'Selected-field comparisons omit changes in unselected columns. Source columns and export parameters accompany both sides.','Only-before/only-after means occurrence in these saved source scopes. A missing row never establishes an exit, discharge, deletion in PCNX or absence of care.','Content examples identify representative source row numbers; identical duplicate rows cannot be individually paired. Medication and diagnosis comparisons retain original report-form rows, not normalized slots.']};
}
