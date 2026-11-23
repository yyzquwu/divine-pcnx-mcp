import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, key } from './store.mjs';
import { verifiedPatientScopeFixture } from './patient-scope.fixture.mjs';
import { patientData, patientDomains } from './patient-data.mjs';
import { patientCohort } from './patient-cohort.mjs';
import { sourceReadiness } from './source-readiness.mjs';
import { entries, quality, medCols, dxCols } from './history.mjs';

const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
const census=(id='00123',extra={})=>({'Patient ID':id,Program:'Site A','Patient Status':'Active','Site Admission Date':'6/1/2026','Date of Discharge':'',...extra});
const med=(id='00123',extra={})=>({...Object.fromEntries(medCols.map(k=>[k,''])),'Patient ID':id,Program:'Site A',...extra});
const dx=(id='00123',extra={})=>({...Object.fromEntries(dxCols.map(k=>[k,''])),'Client Name (PATID)':`Synthetic (${id})`,'Record ID':'10','ICD-10 Code':'F00','Diagnosis Date':'6/1/2026','Diagnosing Practitioner':null,...extra});
const pid=r=>r['Patient ID']??r['Member ID']??r['Client ID']??r.PATID??r['Patid-Ep']?.split('-')[0]??(r.Client??r['Client Name (PATID)']??r['Patient Name (ID)'])?.match(/\((\d+)\)$/)?.[1];
function add(s,id,report,rr=[],extra={}) {
  const f={report,start_date:'2026-09-01',end_date:'2026-09-30',programs:['ALL'],format:'csv',...extra.filters};
  const b={id,report,generated_at:new Date().toISOString(),coverage_start:f.start_date,coverage_end:f.end_date,date_basis:'saved source parameters',programs:f.programs,columns:Object.keys(rr[0]||{}),records:rr.length,unique_clients:new Set(rr.map(pid)).size,sha256:'a'.repeat(64),source_file:'synthetic.csv',empty:!rr.length,warnings:[],...extra,filters:f};
  const result=verifiedPatientScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(f),b.generated_at,JSON.stringify(b));
  rr.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,pid(r),r.Program||'',r.Status||'',r['Level of Care Admitted']||'',null,JSON.stringify(r)));
  if(b.quality)rr.forEach((r,i)=>entries(report,r,i).forEach(e=>s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(id,i,e.slot,e.patid,e.site,e.status,JSON.stringify(e))));
  s.save({id,filters:f,state:'complete',result});return b;
}
const cellKeys=['state','records','unique_clients','source_rows','patient_source_rows','rows','source_row_numbers','next_offset'];
const pick=(v,kk=cellKeys)=>Object.fromEntries(kk.map(k=>[k,v[k]]));
const missing=c=>{for(const k of cellKeys.filter(k=>k!=='state'))assert.equal(c[k],null,k);};

test('cohort preserves exact identities, request order, source order and pinned next-page queries',t=>{
  const s=make(t),rr=[census('00123',{'Site Admission Date':'9/30/2026'}),census('123'),census('00123',{'Site Admission Date':'6/1/2026'}),census('0123'),census('00123',{'Site Admission Date':'9/1/2026'})];
  add(s,'cohort','census',rr);
  const q=patientCohort(s,{patids:['123','00123','0123','000123'],domains:['admissions'],rows_per_domain:1});
  assert.deepEqual(q.patients.map(p=>p.patid),['123','00123','0123','000123']);
  assert.deepEqual(q.patients.map(p=>p.domains.admissions.records),[1,3,1,0]);
  assert.equal(q.patients.every(p=>p.identity_verified===false),true);assert.match(q.identity_policy,/leading zeros/);
  const c=q.patients[1].domains.admissions;assert.deepEqual(c.rows,[rr[0]]);assert.deepEqual(c.source_row_numbers,[1]);assert.deepEqual(c.review_flags,['more_rows']);
  assert.deepEqual(c.next_query,{tool:'pcnx_patient_data',arguments:{patid:'00123',domain:'admissions',snapshot_id:'cohort',offset:1,limit:1}});
  add(s,'later','census',[census('00123',{Program:'New snapshot'})]);
  const page=patientData(s,c.next_query.arguments);assert.deepEqual(page.rows,[rr[2]]);assert.equal(page.snapshot.id,'cohort');assert.deepEqual(page.source_row_numbers,[3]);
  assert.deepEqual(q.patients[3].domains.admissions.rows,[]);assert.deepEqual(q.patients[3].domains.admissions.review_flags,['no_exact_id_rows']);
  assert.deepEqual(q.review_counts.admissions,{available:3,empty:1,unavailable:0,more_rows:1});
});

test('all ten cohort domains equal patientData against the same pinned source and preview limit',t=>{
  const s=make(t),mm=[med('00123',{'Medication Name 1':'Synthetic A','Medication Name 6':'Synthetic B'}),med('00123'),med('123',{'Medication Name 2':'Synthetic C'})],dd=[dx(),dx('123',{'Record ID':'11'})];
  const cases=[
    ['admissions','census',[census(),census('123'),census('00123',{Program:'Site B'})]],
    ['authorizations','authorization-status',[{'Member ID':'00123',Program:'Site A','Request Status':'Approved','Begin Date':'9/1/2026','End Date':'9/30/2026','Auth No.':'Synthetic A'},{'Member ID':'123','Request Status':'Pending'}]],
    ['coverage','county-aid-code',[{'Patid-Ep':'00123-02','Eligibility Period':'Source text','271 Posted Date':'10/1/2026','Share of Cost':'$100.00'}]],
    ['financial-eligibility','financial-eligibility-change',[{Client:'Synthetic (00123)','Episode Number':'02','Audit Value':'Delete','Date of Change':'9/1/2026'}]],
    ['services-closed','provider-services-closed',[{'Client ID':'00123','Contracting Provider Program':'Site A',Status:'Closed','Date of Service':'9/1/2026','Amount Billed ($)':'1,234.50','Voided?':'Yes','Voided Amount ($)':'-1,234.50'}]],
    ['services-submitted','provider-services-submitted',[{'Client ID':'00123','Contracting Provider Program':'Site B',Status:'Open','Date of Service':'9/1/2026','Amount Billed ($)':'$20.00','Adj Billed ($)':'($5.00)'}]],
    ['discharges','discharge-reason',[{PATID:'00123',Program:'Site A','Date of Discharge':'9/1/2026','Form Status':'Final','Reason for Discharge':'Source reason'}]],
    ['medications','medication-history',mm,{quality:quality('medication-history',mm)}],
    ['diagnoses','diagnosis-history',dd,{quality:quality('diagnosis-history',dd),omitted_fields:['Diagnosing Practitioner']}],
    ['progress-notes','progress-note-status',[{PATID:'00123',Program:'Site A','Date of Service':'9/1/2026','Form Status':'Final','Note Type':'Source type'}]],
    // 0.18.45 domains.
    ['plan-reviews','problem-list-reminder',[{Program:'Site A',PATID:'00123','Date Created':'8/1/2026','Problem List Type':'New Plan','Next Review Date':'11/20/2026','Next Update Date':'2/1/2027'},{Program:'Site A',PATID:'123','Problem List Type':'Update'}]],
    ['draft-documents','documents-in-draft',[{'Patient Name (ID)':'Synthetic (00123)',Form:'Progress Note',Program:'Site A','Form Status':'Draft','Note Date':'10/2/2026'}]]
  ];
  for(const [d,r,rr,extra] of cases)add(s,d,r,rr,extra);
  const q=patientCohort(s,{patids:['00123','123','999'],domains:patientDomains,rows_per_domain:1});
  assert.deepEqual(Object.keys(q.sources),patientDomains);
  for(const p of q.patients)for(const domain of patientDomains){
    const a=p.domains[domain],b=patientData(s,{patid:p.patid,domain,snapshot_id:q.snapshot_ids[domain],limit:1});
    assert.deepEqual(pick(a),pick(b),`${p.patid}/${domain}`);assert.equal(a.snapshot_id,b.snapshot.id);
    assert.deepEqual(pick(q.sources[domain],['report','field_map','field_map_kind','record_unit','supported_date_fields','interpretation']),pick(b,['report','field_map','field_map_kind','record_unit','supported_date_fields','interpretation']));
    assert.equal(q.sources[domain].snapshot.sha256,b.snapshot.sha256);
  }
  const m=q.patients[0].domains.medications;assert.equal(m.records,2);assert.equal(m.source_rows,1);assert.equal(m.patient_source_rows,2);assert.equal(m.rows[0].slot,1);
  assert.equal(patientData(s,m.next_query.arguments).rows[0].slot,6);assert.equal(q.sources.medications.snapshot.quality.forms_without_medication,1);
  assert.equal(q.patients[0].domains.diagnoses.rows[0].practitioner,null);assert.deepEqual(q.sources.diagnoses.snapshot.omitted_fields,['Diagnosing Practitioner']);
  const summary=patientCohort(s,{patids:['00123','123','999'],domains:patientDomains,rows_per_domain:0});assert.deepEqual(summary.sources,q.sources);
  for(const p of summary.patients)for(const domain of patientDomains){const a=p.domains[domain],b=q.patients.find(x=>x.patid===p.patid).domains[domain];assert.deepEqual(pick(a,['state','records','source_rows','patient_source_rows','unique_clients']),pick(b,['state','records','source_rows','patient_source_rows','unique_clients']));assert.deepEqual(a.rows,[]);assert.deepEqual(a.source_row_numbers,[]);assert.equal(a.next_offset,a.records?0:null);if(a.records)assert.deepEqual(patientData(s,a.next_query.arguments).rows,patientData(s,{patid:p.patid,domain,snapshot_id:a.snapshot_id,limit:2}).rows);}
});

test('counts-only triage retains exact IDs and pins first-page queries after a newer import',t=>{
 const s=make(t),rr=[census('00123'),census('00123',{Program:'Site B'}),census('123')];add(s,'original','census',rr,{generated_at:'2020-01-01T00:00:00.000Z'});
 const q=patientCohort(s,{patids:['00123','123','000123'],domains:['admissions'],rows_per_domain:0}),c=q.patients[0].domains.admissions;assert.equal(q.preview_mode,'counts_only');assert.equal(q.rows_per_domain,0);assert.deepEqual(q.patients.map(p=>p.domains.admissions.records),[2,1,0]);assert.deepEqual(c.rows,[]);assert.deepEqual(c.source_row_numbers,[]);assert.deepEqual(c.review_flags,['stale_source','more_rows']);assert.deepEqual(c.next_query,{tool:'pcnx_patient_data',arguments:{patid:'00123',domain:'admissions',snapshot_id:'original',offset:0,limit:2}});assert.equal(q.patients[2].domains.admissions.next_query,undefined);
 add(s,'newer','census',[census('00123',{Program:'Newer source'})]);assert.deepEqual(patientData(s,c.next_query.arguments).rows,rr.slice(0,2));assert.deepEqual(q.review_counts.admissions,{available:2,empty:1,unavailable:0,more_rows:2});
});

test('counts-only history keeps empty medication slots and unavailable sources distinct',t=>{
 const s=make(t),mm=[med('00123'),med('123',{'Medication Name 1':'Synthetic A','Medication Name 3':'Synthetic B'})];add(s,'meds','medication-history',mm,{quality:quality('medication-history',mm)});
 const q=patientCohort(s,{patids:['00123','123'],domains:['medications','coverage'],rows_per_domain:0}),empty=q.patients[0].domains.medications,filled=q.patients[1].domains.medications;assert.equal(empty.records,0);assert.equal(empty.patient_source_rows,1);assert.equal(empty.source_rows,0);assert.equal(empty.next_offset,null);assert.equal(filled.records,2);assert.equal(filled.patient_source_rows,1);assert.equal(filled.source_rows,1);assert.deepEqual(patientData(s,filled.next_query.arguments).rows.map(r=>r.slot),[1,3]);for(const p of q.patients)missing(p.domains.coverage);
});

test('counts-only skips cohort row ranking without writing data and preserves count failures',t=>{
 const s=make(t);add(s,'census','census',[census()]);const orig=s.stmt.bind(s),sql=[];t.mock.method(s,'stmt',q=>{sql.push(q);return orig(q);});const before=s.db.prepare('SELECT total_changes() n').get().n;const q=patientCohort(s,{patids:['00123'],domains:['admissions'],rows_per_domain:0});assert.equal(q.patients[0].domains.admissions.records,1);assert.ok(!sql.some(q=>q.includes('ROW_NUMBER')));assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);
 t.mock.method(s,'stmt',q=>{if(q.startsWith('SELECT patid,COUNT'))throw Error('Synthetic count failure');return orig(q);});const bad=patientCohort(s,{patids:['00123'],domains:['admissions'],rows_per_domain:0});assert.equal(bad.sources.admissions.state,'error');missing(bad.patients[0].domains.admissions);assert.equal(bad.snapshot_ids.admissions,undefined);
});

test('missing, empty, no-match and history forms without entries remain distinguishable',t=>{
  const s=make(t);add(s,'empty','census',[]);add(s,'other','county-aid-code',[{'Patid-Ep':'123-01'}]);
  const mm=[med()];add(s,'blank-form','medication-history',mm,{quality:quality('medication-history',mm)});
  const q=patientCohort(s,{patids:['00123'],domains:['admissions','authorizations','coverage','medications']}),d=q.patients[0].domains;
  assert.equal(q.sources.authorizations.state,'missing');assert.equal(d.authorizations.state,'missing');missing(d.authorizations);
  for(const k of ['admissions','coverage','medications']){assert.equal(d[k].state,'empty');assert.equal(d[k].records,0);assert.deepEqual(d[k].rows,[]);}
  assert.deepEqual(d.admissions.review_flags,['empty_snapshot','no_exact_id_rows']);assert.deepEqual(d.coverage.review_flags,['no_exact_id_rows']);
  assert.equal(d.medications.patient_source_rows,1);assert.equal(d.medications.source_rows,0);assert.equal(q.sources.medications.snapshot_empty,false);
  assert.equal(q.review_counts.authorizations.unavailable,1);assert.equal(q.review_counts.admissions.empty,1);
});

test('default all-site selection ignores later site-only snapshots; explicit site and archived selection stay visible',t=>{
  const s=make(t),b=add(s,'all','census',[census()],{warnings:['Synthetic source warning']});add(s,'site','census',[census('00123',{Program:'Site B'})],{filters:{programs:['Site B']}});
  const q=patientCohort(s,{patids:['00123']});assert.deepEqual(q.domains,['admissions','authorizations','discharges','progress-notes']);assert.equal(q.rows_per_domain,2);
  assert.equal(q.snapshot_ids.admissions,b.id);assert.equal(q.sources.admissions.all_sites,true);assert.deepEqual(q.sources.admissions.snapshot.warnings,b.warnings);assert.equal(q.sources.admissions.source_selection,'latest_validated_all_sites');
  const site=patientCohort(s,{patids:['00123'],domains:['admissions'],snapshot_ids:{admissions:'site'}});assert.equal(site.sources.admissions.source_selection,'explicit_snapshot');assert.equal(site.sources.admissions.all_sites,false);assert.deepEqual(site.patients[0].domains.admissions.review_flags,['site_limited_source']);
  const wrong=patientCohort(s,{patids:['00123'],domains:['coverage'],snapshot_ids:{coverage:'all'}});assert.equal(wrong.sources.coverage.state,'missing');missing(wrong.patients[0].domains.coverage);assert.deepEqual(wrong.snapshot_ids,{});
  const absent=patientCohort(s,{patids:['00123'],domains:['admissions'],snapshot_ids:{admissions:'not-saved'}});assert.equal(absent.sources.admissions.state,'missing');
});

test('validated history wins over later legacy data; explicit legacy stays unavailable for every patient',t=>{
  const s=make(t),mm=[med('00123',{'Medication Name 1':'Synthetic'})];add(s,'valid','medication-history',mm,{quality:quality('medication-history',mm)});add(s,'legacy','medication-history',mm);
  assert.equal(patientCohort(s,{patids:['00123'],domains:['medications']}).snapshot_ids.medications,'valid');
  const q=patientCohort(s,{patids:['00123','123'],domains:['medications'],snapshot_ids:{medications:'legacy'}});assert.equal(q.sources.medications.state,'unvalidated');assert.equal(q.sources.medications.snapshot.id,'legacy');assert.deepEqual(q.snapshot_ids,{});
  for(const p of q.patients){assert.equal(p.domains.medications.state,'unvalidated');missing(p.domains.medications);}
});

test('freshness matches exact export parameters and readiness without contamination from another date range',t=>{
  const s=make(t),b=add(s,'fresh','census',[census()],{generated_at:new Date(Date.now()-5*60000).toISOString()}),{format,...request}=b.filters;
  s.save({id:'unrelated-failure',filters:{...b.filters,start_date:'2025-01-01'},state:'failed',code:'PCNX_TIMEOUT',message:'Synthetic other-scope timeout'});
  const ready=sourceReadiness(s,{requests:[request],max_age_minutes:60});assert.equal(ready.ready,true);assert.deepEqual(ready.patient_snapshot_ids,{admissions:'fresh'});
  let q=patientCohort(s,{patids:['00123','123'],domains:['admissions'],snapshot_ids:ready.patient_snapshot_ids}),a=q.sources.admissions.snapshot;
  assert.equal(a.stale,false);assert.equal(a.last_refresh.id,'fresh');assert.equal(a.last_refresh.state,'complete');assert.equal(a.report_scope_last_refresh.id,'unrelated-failure');assert.equal(a.report_scope_last_refresh.code,'PCNX_TIMEOUT');assert.equal(a.freshness_scope,'exact_export_parameters');assert.equal(a.freshness_max_age_minutes,1440);
  assert.deepEqual(q.patients.map(p=>p.domains.admissions.review_flags),[[],['no_exact_id_rows']]);
  s.save({id:'exact-failure',filters:b.filters,state:'failed',code:'IMPORT_INVALID',message:'Synthetic exact-scope failure'});
  q=patientCohort(s,{patids:['00123','123'],domains:['admissions']});assert.equal(q.sources.admissions.snapshot.stale,true);assert.equal(q.sources.admissions.snapshot.last_refresh.id,'exact-failure');assert.equal(q.sources.admissions.snapshot.last_refresh.code,'IMPORT_INVALID');assert.deepEqual(q.patients.map(p=>p.domains.admissions.review_flags),[['stale_source'],['stale_source','no_exact_id_rows']]);
  assert.equal(sourceReadiness(s,{requests:[request],max_age_minutes:60}).requests[0].state,'failed');
});

test('exact pending refreshes stay exposed and age staleness is retained independently of refresh status',t=>{
  const s=make(t),b=add(s,'fresh','census',[census()]),{format,...request}=b.filters;
  s.save({id:'pending',filters:b.filters,state:'queued'});let q=patientCohort(s,{patids:['00123'],domains:['admissions']});assert.equal(q.sources.admissions.snapshot.last_refresh.state,'queued');assert.equal(q.sources.admissions.snapshot.last_refresh.id,'pending');assert.equal(sourceReadiness(s,{requests:[request]}).requests[0].state,'pending');
  s.save({id:'pending',filters:b.filters,state:'waiting_sign_in',code:'LOGIN_REQUIRED'});q=patientCohort(s,{patids:['00123'],domains:['admissions']});assert.equal(q.sources.admissions.snapshot.last_refresh.state,'waiting_sign_in');assert.equal(q.sources.admissions.snapshot.last_refresh.code,'LOGIN_REQUIRED');assert.equal(q.sources.admissions.snapshot.stale,true);assert.equal(q.read_only,true);assert.equal(q.live_refresh_performed,false);
  add(s,'old','census',[census()],{generated_at:new Date(Date.now()-2*86400000).toISOString()});q=patientCohort(s,{patids:['00123','123'],domains:['admissions']});assert.equal(q.sources.admissions.snapshot.last_refresh.state,'complete');assert.equal(q.sources.admissions.snapshot.stale,true);assert.deepEqual(q.patients.map(p=>p.domains.admissions.review_flags),[['stale_source'],['stale_source','no_exact_id_rows']]);
});

test('a read failure for any selected patient invalidates every cell in that source only',t=>{
  const s=make(t);add(s,'bad','census',[census(),census('123')]);add(s,'coverage','county-aid-code',[{'Patid-Ep':'00123-01'}]);
  s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run('invalid JSON','bad','123');
  const q=patientCohort(s,{patids:['00123','123','999'],domains:['admissions','coverage']});assert.equal(q.sources.admissions.state,'error');assert.equal(q.sources.admissions.error.code,'SOURCE_READ_FAILED');assert.equal(q.sources.admissions.snapshot.id,'bad');assert.equal('admissions' in q.snapshot_ids,false);
  for(const p of q.patients){assert.equal(p.domains.admissions.state,'error');missing(p.domains.admissions);assert.deepEqual(p.domains.admissions.review_flags,['error']);}
  assert.equal(q.patients[0].domains.coverage.records,1);assert.deepEqual(q.review_counts.admissions,{available:0,empty:0,unavailable:3,more_rows:0});
  assert.equal(patientCohort(s,{patids:['123','00123'],domains:['admissions']}).sources.admissions.state,'error');
});

test('cohort validates exact IDs, selected domains, snapshot maps and bounded previews before source reads',t=>{
  const s=make(t),ids=Array.from({length:50},(_,i)=>String(i)),base={patids:['00123']};
  const invalid=[null,[],{}, {...base,sql:'SELECT 1'},{patids:[]},{patids:[123]},{patids:[' 123']},{patids:['123 ']},{patids:['1e3']},{patids:['1'.repeat(65)]},{patids:["123' OR 1=1"]},{patids:['123','123']},{patids:[...ids,'50']},
    {...base,domains:[]},{...base,domains:['bad']},{...base,domains:['admissions','admissions']},{...base,snapshot_ids:[]},{...base,snapshot_ids:{coverage:'x'}},{...base,snapshot_ids:{admissions:''}},{...base,snapshot_ids:{admissions:' '.repeat(2)}},{...base,snapshot_ids:{admissions:1}},{...base,snapshot_ids:{admissions:'x'.repeat(251)}},
    ...[-1,1.5,11,'2',Number.MAX_SAFE_INTEGER+1].map(rows_per_domain=>({...base,rows_per_domain})),{patids:ids,domains:patientDomains.slice(0,10),rows_per_domain:3}];
  const spy=t.mock.method(s,'latest',()=>{throw new Error('Validation must precede reads');});
  for(const v of invalid)assert.throws(()=>patientCohort(s,v),e=>e.code==='INVALID_QUERY',JSON.stringify(v));assert.equal(spy.mock.callCount(),0);spy.mock.restore();
  // 0.18.45: 12 domains; the 1,000-preview-row bound applies to the 10 a single tool call may name.
  assert.equal(patientCohort(s,{patids:ids,domains:patientDomains.slice(0,10),rows_per_domain:2}).patient_count,50);
  assert.throws(()=>patientCohort(s,{patids:ids,domains:patientDomains,rows_per_domain:2}),e=>e.code==='INVALID_QUERY');
  assert.equal(patientCohort(s,{patids:['1'.repeat(64),'0','00'],domains:['admissions'],rows_per_domain:10}).patient_count,3);
});

test('cohort pins once per selected domain, makes bounded indexed reads and never writes saved state',t=>{
  const s=make(t),patids=Array.from({length:50},(_,i)=>String(i));add(s,'census','census',patids.map(id=>census(id)));const mm=patids.map(id=>med(id,{'Medication Name 1':'Synthetic'}));add(s,'medications','medication-history',mm,{quality:quality('medication-history',mm)});
  const latest=t.mock.method(s,'latest'),fresh=t.mock.method(s,'fresh'),save=t.mock.method(s,'save',()=>{throw new Error('Unexpected write');}),sql=[],stmt=s.stmt.bind(s);
  t.mock.method(s,'stmt',q=>{sql.push(q);return stmt(q);});const before=s.db.prepare('SELECT total_changes() n').get().n;
  const q=patientCohort(s,{patids,domains:['admissions','medications']});assert.equal(q.patient_count,50);assert.equal(latest.mock.callCount(),2);assert.equal(fresh.mock.callCount(),2);assert.equal(save.mock.callCount(),0);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);
  const reads=sql.length;sql.length=0;patientCohort(s,{patids:['0'],domains:['admissions','medications']});assert.equal(sql.length,reads);assert.equal(sql.every(q=>q.startsWith('SELECT')),true);
  for(const table of ['rows','history_entries']){const query=sql.find(q=>q.includes(`FROM ${table} WHERE batch=? AND patid IN (`)&&q.includes('GROUP BY patid'));assert.ok(query);const plan=s.db.prepare('EXPLAIN QUERY PLAN '+query).all(table==='rows'?'census':'medications','0').map(r=>r.detail).join(' ');assert.match(plan,new RegExp(`USING INDEX ${table==='rows'?'rows_lookup':'history_lookup'} \\(batch=\\? AND patid=\\?\\)`));}
});
