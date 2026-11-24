import {ReportError} from './report.mjs';
import {isBlankProgramBatch} from './program-scope.mjs';

// Workstream L (Nov 12 2026): counts-only comparison of an Authorization Request Status capture made with the Program
// control left blank (programs ['BLANK']) against an ALL-programs capture of the same window and date basis.
// Saved data only; never queues an export. Returns counts and recorded labels (status, level of care) only: no patient
// IDs, names, authorization numbers or row contents.
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v),fail=(m,c='INVALID_QUERY')=>{throw new ReportError(c,m);};
const report='authorization-status',authColumn='Auth No.',programColumn='Program',statusColumn='Request Status',locColumn='Authorization Level Of Care';
const allSites=b=>Array.isArray(b?.filters?.programs)&&b.filters.programs.length===1&&b.filters.programs[0]==='ALL';
const sameWindow=(a,b)=>a.filters.start_date===b.filters.start_date&&a.filters.end_date===b.filters.end_date&&(a.filters.date_basis??null)===(b.filters.date_basis??null);
const meta=b=>({snapshot_id:b.id,generated_at:b.generated_at,programs:b.filters.programs,start_date:b.filters.start_date,end_date:b.filters.end_date,date_basis:b.filters.date_basis??null,records:b.records});
const has=x=>x!=null&&String(x).trim()!=='';
const bump=(m,k)=>{k=String(k??'').trim();m[k]=(m[k]??0)+1;};

function batches(store) {
  const out=[];
  for(const r of store.stmt('SELECT d FROM batches WHERE report=? ORDER BY rowid DESC').iterate(report)){try{const b=JSON.parse(r.d);if(obj(b?.filters)&&Array.isArray(b.columns)&&store.snapshotEligible(b))out.push(b);}catch{}}
  return out;
}

function side(store,b) {
  const rows=[],numbers=new Map();let empty_program_rows=0,without_number=0;
  const path=c=>b.columns.includes(c)?'$.'+JSON.stringify(c):null;
  for(const r of store.stmt('SELECT patid,json_extract(d,?) n,json_extract(d,?) p,json_extract(d,?) s,json_extract(d,?) l,d FROM rows WHERE batch=? ORDER BY seq').iterate(path(authColumn),path(programColumn),path(statusColumn),path(locColumn),b.id)){
    const x={number:has(r.n)?String(r.n).trim():null,emptyProgram:!has(r.p),status:r.s,loc:r.l,content:r.d,patid:r.patid};rows.push(x);
    if(x.emptyProgram)empty_program_rows++;
    if(!x.number)without_number++;else{if(!numbers.has(x.number))numbers.set(x.number,[]);numbers.get(x.number).push(x);}
  }
  return {rows,numbers,counts:{rows:rows.length,distinct_patients:new Set(rows.map(r=>r.patid)).size,distinct_authorization_numbers:numbers.size,rows_without_authorization_number:without_number,empty_program_rows}};
}

export function authorizationScope(store,v={}) {
  if(!obj(v)||Object.keys(v).some(k=>!['blank_snapshot_id','all_snapshot_id'].includes(k)))fail('Use blank_snapshot_id and all_snapshot_id only (both optional).');
  for(const k of ['blank_snapshot_id','all_snapshot_id'])if(v[k]!==undefined&&(typeof v[k]!=='string'||!v[k].trim()||v[k].length>250))fail(`Invalid ${k}.`);
  const list=batches(store);
  const blank=v.blank_snapshot_id?list.find(b=>b.id===v.blank_snapshot_id):list.find(isBlankProgramBatch);
  if(!blank||!isBlankProgramBatch(blank))return {read_only:true,live_refresh_performed:false,state:'source_not_captured',error:{code:'NO_SNAPSHOT',message:'No saved Authorization Request Status capture with programs ["BLANK"]. Export one first (same window and date basis as an ALL capture).'}};
  const all=v.all_snapshot_id?list.find(b=>b.id===v.all_snapshot_id):list.find(b=>allSites(b)&&sameWindow(b,blank));
  if(!all||!allSites(all))return {read_only:true,live_refresh_performed:false,state:'source_not_captured',blank:meta(blank),error:{code:'NO_SNAPSHOT',message:'No saved ALL-programs capture with the same start date, end date and date basis as the blank-program capture.'}};
  if(!sameWindow(all,blank))return {read_only:true,live_refresh_performed:false,state:'not_comparable',blank:meta(blank),all:meta(all),error:{code:'COMPARISON_SCOPE_MISMATCH',message:'The two captures must use the same start date, end date and date basis.'}};
  const revision=store.dataStamp();
  const b=side(store,blank),a=side(store,all);
  if(b.counts.rows!==blank.records||a.counts.rows!==all.records)fail('Saved row counts do not match snapshot metadata.','SOURCE_READ_FAILED');
  // Authorization numbers present only in the blank-program capture, and rows without a number matched by whole-row content.
  const onlyNumbers=[...b.numbers.keys()].filter(n=>!a.numbers.has(n)),onlyAllNumbers=[...a.numbers.keys()].filter(n=>!b.numbers.has(n));
  const onlyRows=onlyNumbers.flatMap(n=>b.numbers.get(n)),byStatus={},byLoc={};
  for(const r of onlyRows){bump(byStatus,r.status);bump(byLoc,r.loc);}
  const unnumbered=s=>{const m=new Map();for(const r of s.rows)if(!r.number)m.set(r.content,(m.get(r.content)??0)+1);return m;};
  const ua=unnumbered(a);let unnumberedOnlyBlank=0,unnumberedOnlyBlankEmptyProgram=0;
  for(const r of b.rows)if(!r.number){const left=ua.get(r.content)??0;if(left>0)ua.set(r.content,left-1);else{unnumberedOnlyBlank++;if(r.emptyProgram)unnumberedOnlyBlankEmptyProgram++;}}
  store.sourceUnchanged(revision);
  const capture_gap_minutes=Math.round(Math.abs(Date.parse(blank.generated_at)-Date.parse(all.generated_at))/6e4);
  return {read_only:true,live_refresh_performed:false,state:'compared',blank:{...meta(blank),...b.counts},all:{...meta(all),...a.counts},
    only_in_blank:{authorization_numbers:onlyNumbers.length,rows:onlyRows.length,authorization_numbers_with_empty_program:onlyNumbers.filter(n=>b.numbers.get(n).some(r=>r.emptyProgram)).length,rows_with_empty_program:onlyRows.filter(r=>r.emptyProgram).length,rows_by_request_status:byStatus,rows_by_level_of_care:byLoc,rows_without_authorization_number:unnumberedOnlyBlank,rows_without_authorization_number_with_empty_program:unnumberedOnlyBlankEmptyProgram},
    only_in_all:{authorization_numbers:onlyAllNumbers.length,rows:onlyAllNumbers.reduce((n,k)=>n+a.numbers.get(k).length,0)},
    capture_gap_minutes,
    how_to_read:['only_in_blank.authorization_numbers > 0: the blank-program form returns authorizations the ALL capture misses; rows_with_empty_program and the status/level-of-care counts show which kind.','only_in_blank all zero and only_in_all zero: no difference for this window; the ALL request is not dropping authorizations here.','only_in_all > 0: the captures differ the other way (an authorization changed between the two exports, or the blank form is narrower); keep the ALL default and look at capture_gap_minutes before concluding anything.','Counts only. A missing row never proves an authorization does not exist in PCNX.'],
    ...(capture_gap_minutes>180?{review_flags:['captures_more_than_3_hours_apart']}:{})};
}
