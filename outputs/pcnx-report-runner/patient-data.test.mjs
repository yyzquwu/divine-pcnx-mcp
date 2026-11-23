import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, key } from './store.mjs';
import { verifiedPatientScopeFixture } from './patient-scope.fixture.mjs';
import { patientData, patientOverview, patientIds, patientDomains } from './patient-data.mjs';
import { entries, quality, medCols, dxCols } from './history.mjs';

const filters = report => ({report,programs:['ALL'],start_date:'2026-09-01',end_date:'2026-09-30',format:'csv'});
const make = t => {const s=new Store(':memory:');t.after(()=>s.close());return s;};
function add(s,id,report,rr=[],extra={}) {
  const f={...filters(report),...extra.filters},b={id,report,filters:f,generated_at:new Date().toISOString(),coverage_start:f.start_date,coverage_end:f.end_date,date_basis:'saved source parameters',programs:f.programs,columns:Object.keys(rr[0]||{}),records:rr.length,unique_clients:rr.length?1:0,sha256:'a'.repeat(64),source_file:'synthetic.csv',empty:!rr.length,warnings:[],...extra,filters:f};
  const result=verifiedPatientScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(f),b.generated_at,JSON.stringify(b));
  rr.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r._patid||'00123',r.Program||'',r.Status||'',r['Level of Care Admitted']||'',null,JSON.stringify(r)));
  s.save({id,filters:f,state:'complete',result});
  return b;
}
const census=(extra={})=>({'Patient ID':'00123','Program':'Site A','Patient Status':'Active','Site Admission Date':'6/1/2026','Date of Discharge':'','Level of Care Admitted':'OP',...extra});
const hrow = (s,b,rr) => rr.forEach((r,i)=>entries(b.report,r,i).forEach(e=>s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(b.id,i,e.slot,e.patid,e.site,e.status,JSON.stringify(e))));

test('cited row lookup is snapshot-pinned, intersects exact patient/filters and preserves source order',t=>{
  const s=make(t),rr=[census(),census({_patid:'123'}),census({Program:'Site B'}),census()];add(s,'old','census',rr);add(s,'new','census',[census({Program:'New'})]);
  const args={patid:'00123',domain:'admissions',snapshot_id:'old',source_row_numbers:[4,2,3,99],limit:1},q=patientData(s,args);assert.equal(q.records,2);assert.deepEqual(q.source_row_numbers,[3]);assert.equal(q.patient_source_rows,3);assert.equal(q.next_offset,1);assert.deepEqual(patientData(s,{...args,offset:1}).source_row_numbers,[4]);assert.deepEqual(patientData(s,{...args,site:'Site B'}).rows,[rr[2]]);assert.equal(patientData(s,{...args,patid:'000123'}).records,0);
});

test('cited row selectors reject unpinned, empty, repeated, nonintegral or excessive inputs before reads',t=>{
  const s=make(t),m=t.mock.method(s,'batch',()=>{throw Error('Unexpected read');});for(const source_row_numbers of [[],[0],[-1],[1.5],['1'],[1,1],Array.from({length:51},(_,i)=>i+1),[Number.MAX_SAFE_INTEGER+1]])assert.throws(()=>patientData(s,{patid:'1',domain:'admissions',snapshot_id:'a',source_row_numbers}),e=>e.code==='INVALID_QUERY');assert.throws(()=>patientData(s,{patid:'1',domain:'admissions',source_row_numbers:[1]}),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});

test('admissions preserve overlapping site rows, source scope/hash/columns, and exact zero-prefixed identity',t=>{
  const s=make(t),rr=[census(),census({Program:'Site B','Level of Care Admitted':'IOP','Site Admission Date':'6/15/2026'}),census({_patid:'123','Patient ID':'123',Program:'Site C'})];
  const b=add(s,'admit','census',rr,{warnings:['Requested range differs from source admission dates.']});
  const q=patientData(s,{patid:'00123',domain:'admissions',limit:1});
  assert.equal(q.state,'available');assert.equal(q.records,2);assert.equal(q.unique_clients,1);assert.equal(q.patient_source_rows,2);assert.equal(q.next_offset,1);
  assert.deepEqual(q.rows,[rr[0]]);assert.deepEqual(q.source_row_numbers,[1]);assert.deepEqual(q.snapshot.columns,b.columns);assert.equal(q.snapshot.sha256,b.sha256);
  assert.equal(q.snapshot.coverage_start,'2026-09-01');assert.match(q.selection_note,/not a guarantee/);assert.match(q.interpretation,/no episode identifier/);assert.match(q.identity_policy,/leading zeros/);
  assert.deepEqual(patientData(s,{patid:'00123',domain:'admissions',limit:1,offset:1}).rows,[rr[1]]);
  assert.equal(patientData(s,{patid:'123',domain:'admissions'}).records,1);
  assert.equal(patientData(s,{patid:'000123',domain:'admissions'}).state,'empty');
  assert.equal(patientData(s,{patid:'00123',domain:'admissions',site:'site b',status:'ACTIVE'}).rows[0].Program,'Site B');
});

test('date filters require a named recorded field, preserve saved-date ambiguity, and exclude missing/invalid dates',t=>{
  const s=make(t);add(s,'dates','census',[census(),census({'Site Admission Date':'9/1/2026'}),census({'Site Admission Date':'2/30/2026'}),census({'Site Admission Date':''}),census({'Site Admission Date':'2026-09-30'})]);
  assert.equal(patientData(s,{patid:'00123',domain:'admissions'}).records,5);
  assert.equal(patientData(s,{patid:'00123',domain:'admissions',date_field:'admission_date',date_from:'2026-09-01',date_to:'2026-09-30'}).records,2);
  assert.equal(patientData(s,{patid:'00123',domain:'admissions',date_field:'discharge_date',date_to:'2026-09-30'}).records,0);
  for(const v of [{date_from:'2026-09-01'},{date_field:'admission_date',date_to:'2026-02-30'},{date_field:'admission_date',date_from:'2026-09-30',date_to:'2026-09-01'},{date_field:'eligibility_period'}])assert.throws(()=>patientData(s,{patid:'00123',domain:'admissions',...v}),e=>e.code==='INVALID_QUERY');
});

test('missing, validated empty, site-only, archived, stale and unreadable sources stay distinguishable',t=>{
  const s=make(t),v={patid:'00123',domain:'admissions'};
  const missing=patientData(s,v);assert.equal(missing.state,'missing');assert.equal(missing.records,null);assert.equal(missing.rows,null);
  add(s,'site','census',[census()],{filters:{programs:['Site A']}});
  assert.equal(patientData(s,v).state,'missing');
  const site=patientData(s,{...v,snapshot_id:'site'});assert.equal(site.state,'available');assert.equal(site.all_sites,false);
  add(s,'empty','census',[]);const empty=patientData(s,v);assert.equal(empty.state,'empty');assert.equal(empty.records,0);assert.deepEqual(empty.rows,[]);assert.equal(empty.snapshot_empty,true);assert.match(empty.no_match_note,/does not establish absence/);
  const b=add(s,'old','census',[census()],{generated_at:new Date(Date.now()-2*86400000).toISOString()});
  s.save({id:'failed',filters:{...b.filters,start_date:'2025-01-01'},state:'failed',code:'PCNX_TIMEOUT',message:'Synthetic failure'});
  const stale=patientData(s,v);assert.equal(stale.state,'available');assert.equal(stale.snapshot.stale,true);assert.equal(stale.snapshot.last_refresh.code,'PCNX_TIMEOUT');
  assert.equal(patientData(s,{...v,snapshot_id:'empty'}).records,0);
  assert.equal(patientData(s,{patid:'00123',domain:'authorizations',snapshot_id:'old'}).state,'missing');
  s.db.prepare('UPDATE rows SET d=? WHERE batch=?').run('invalid JSON','old');
  const broken=patientData(s,v);assert.equal(broken.state,'error');assert.equal(broken.records,null);assert.equal(broken.error.code,'SOURCE_READ_FAILED');assert.equal(broken.snapshot.id,'old');
});

test('coverage, financial audit, service money/voids, discharge and progress rows remain literal source records',t=>{
  const s=make(t),cases=[
    ['coverage','county-aid-code',{'Patid-Ep':'00123-02','Eligibility Period':'September 2026 - source text','271 Posted Date':'10/1/2026','Eligibilty Info':'Source coverage text','Share of Cost':'$100.00'},'posted_date'],
    ['financial-eligibility','financial-eligibility-change',{'Client':'Synthetic Patient (00123)','Episode Number':'02','Audit Value':'Delete','Date of Change':'9/1/2026','Coverage Expiration Date':''},'change_date'],
    ['services-closed','provider-services-closed',{'Client ID':'00123','Contracting Provider Program':'Site A','Date of Service':'9/1/2026','Status':'Closed','Amount Billed ($)':'1,234.50','Voided?':'Yes','Voided Amount ($)':'-1,234.50'},'service_date'],
    ['services-submitted','provider-services-submitted',{'Client ID':'00123','Contracting Provider Program':'Site B','Date of Service':'9/1/2026','Status':'Open','Amount Billed ($)':'$20.00','Adj Billed ($)':'($5.00)'},'service_date'],
    ['discharges','discharge-reason',{'PATID':'00123','Program':'Site A','Date of Discharge':'9/1/2026','Reason for Discharge':'Source reason','Form Status':'Final'},'discharge_date'],
    ['progress-notes','progress-note-status',{'PATID':'00123','Program':'Site A','Date of Service':'9/1/2026','Form Status':'Final','Note Type':'Source note type'},'service_date']
  ];
  for(const [domain,report,r,df] of cases){add(s,domain,report,[r]);const q=patientData(s,{patid:'00123',domain,date_field:df,date_from:'2026-01-01'});assert.deepEqual(q.rows,[r]);assert.equal(q.records,1);assert.equal(q.field_map[df] in r,true);}
  assert.equal(patientData(s,{patid:'00123',domain:'services-submitted',site:'SITE B'}).records,1);
  assert.equal(patientData(s,{patid:'00123',domain:'services-closed',site:'Site B'}).records,0);
  assert.throws(()=>patientData(s,{patid:'00123',domain:'coverage',site:'Site A'}),e=>e.code==='INVALID_QUERY');
  assert.throws(()=>patientData(s,{patid:'00123',domain:'coverage',date_field:'eligibility_period',date_from:'2026-01-01'}),e=>e.code==='INVALID_QUERY');
});

test('authorizations retain overlapping requests, explicit date basis and row-level service distinctions',t=>{
  const s=make(t),rr=[{'Member ID':'00123',Program:'Site A','Request Status':'Approved','Begin Date':'9/1/2026','End Date':'9/30/2026','Auth No.':'SYNTHETIC-A','Authorization Level Of Care':'OP'},{'Member ID':'00123',Program:'Site A','Request Status':'Pending','Begin Date':'9/15/2026','End Date':'10/15/2026','Auth No.':'SYNTHETIC-B','Authorization Level Of Care':'IOP'}];
  add(s,'auth','authorization-status',rr,{filters:{date_basis:'authorization-entry'},date_basis:'Data Entry Date'});
  const q=patientData(s,{patid:'00123',domain:'authorizations'});assert.equal(q.records,2);assert.deepEqual(q.rows,rr);assert.equal(q.snapshot.filters.date_basis,'authorization-entry');
  assert.equal(patientData(s,{patid:'00123',domain:'authorizations',date_field:'end_date',date_to:'2026-09-30'}).records,1);
});

test('history quality gates legacy sources while repeated slots, source forms and diagnosis dates stay intact',t=>{
  const s=make(t),med={...Object.fromEntries(medCols.map(k=>[k,''])),'Patient ID':'00123','Program':'Site A','Medication Name 1':'Synthetic drug','Medication 1 Status':'Active','Medication 1 Start Date':'6/1/2026','Medication Name 6':'Synthetic drug','Medication 6 Status':'Active','Medication 6 Start Date':'6/1/2026'};
  const legacy=add(s,'legacy','medication-history',[med]);
  const old=patientData(s,{patid:'00123',domain:'medications'});assert.equal(old.state,'unvalidated');assert.equal(old.records,null);assert.equal(old.snapshot.id,legacy.id);
  const emptyForm={...Object.fromEntries(medCols.map(k=>[k,''])),'Patient ID':'00123','Program':'Site A'},forms=[med,emptyForm];
  const b=add(s,'valid','medication-history',forms,{quality:quality('medication-history',forms)});hrow(s,b,forms);
  add(s,'new-legacy','medication-history',[med]);
  const q=patientData(s,{patid:'00123',domain:'medications',status:'active',date_field:'start_date',date_from:'2026-06-01',date_to:'2026-06-01',limit:1});
  assert.equal(q.snapshot.id,'valid');assert.equal(q.records,2);assert.equal(q.source_rows,1);assert.equal(q.patient_source_rows,2);assert.equal(q.snapshot.quality.forms_without_medication,1);assert.equal(q.rows[0].slot,1);assert.deepEqual(q.rows[0].source,med);assert.equal(q.next_offset,1);
  assert.equal(patientData(s,{patid:'00123',domain:'medications',offset:1}).rows[0].slot,6);
  const cited=patientData(s,{patid:'00123',domain:'medications',snapshot_id:'valid',source_row_numbers:[1]});assert.deepEqual(cited.rows.map(r=>r.slot),[1,6]);assert.deepEqual(cited.source_row_numbers,[1,1]);assert.equal(patientData(s,{patid:'00123',domain:'medications',snapshot_id:'valid',source_row_numbers:[2]}).records,0);
  assert.equal(patientData(s,{patid:'00123',domain:'medications',snapshot_id:'new-legacy'}).state,'unvalidated');
  const dx={...Object.fromEntries(dxCols.map(k=>[k,''])),'Client Name (PATID)':'Synthetic Patient (00123)','Record ID':'99','ICD-10 Code':'F00','Diagnosis Date':'6/1/2026','Diagnosis Entry Date':'9/1/2026','Diagnosing Practitioner':null};
  const d=add(s,'dx','diagnosis-history',[dx],{quality:quality('diagnosis-history',[dx]),filters:{date_basis:'diagnosis-entry'},omitted_fields:['Diagnosing Practitioner']});hrow(s,d,[dx]);
  assert.equal(patientData(s,{patid:'00123',domain:'diagnoses',date_field:'diagnosis_date',date_from:'2026-09-01'}).records,0);
  const dq=patientData(s,{patid:'00123',domain:'diagnoses',date_field:'entry_date',date_from:'2026-09-01'});assert.equal(dq.records,1);assert.equal(dq.rows[0].practitioner,null);assert.deepEqual(dq.snapshot.omitted_fields,['Diagnosing Practitioner']);
});

test('overview pages domains independently, preserves failures and never expands zero-prefixed identities',t=>{
  const s=make(t);add(s,'census','census',Array.from({length:5},(_,i)=>census({Program:'Site '+i})));
  add(s,'coverage','county-aid-code',[]);
  const q=patientOverview(s,{patid:'00123'});assert.deepEqual(Object.keys(q.domains),patientDomains);assert.equal(q.limit_per_domain,3);assert.equal(q.live_refresh_performed,false);
  assert.equal(q.domains.admissions.rows.length,3);assert.equal(q.domains.admissions.next_offset,3);assert.equal(q.domains.coverage.state,'empty');assert.equal(q.domains.authorizations.state,'missing');
  const narrow=patientOverview(s,{patid:'00123',domains:['admissions','coverage'],snapshot_ids:{admissions:'census'},limit:1});assert.equal(narrow.domains.admissions.rows.length,1);assert.equal(narrow.domains.admissions.source_selection,'explicit_snapshot');
  s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND seq=0').run('bad json','census');
  const broken=patientOverview(s,{patid:'00123',domains:['admissions','coverage']});assert.equal(broken.domains.admissions.state,'error');assert.equal(broken.domains.coverage.state,'empty');
});

test('input validation rejects coercion, unknown fields, unsafe pagination and unsupported source filters',t=>{
  const s=make(t);add(s,'census','census',[census()]);
  for(const v of [null,[],{}, {patid:123,domain:'admissions'},{patid:' 00123',domain:'admissions'},{patid:"00123' OR 1=1",domain:'admissions'},{patid:'00123',domain:'unknown'},{patid:'00123',domain:'admissions',limit:501},{patid:'00123',domain:'admissions',offset:Number.MAX_SAFE_INTEGER+1},{patid:'00123',domain:'admissions',sql:'select 1'}])assert.throws(()=>patientData(s,v),e=>e.code==='INVALID_QUERY');
  for(const v of [{patid:'00123',domains:['admissions','admissions']},{patid:'00123',snapshot_ids:{unknown:'x'}},{patid:'00123',limit:101},{patid:123}])assert.throws(()=>patientOverview(s,v),e=>e.code==='INVALID_QUERY');
  assert.throws(()=>patientData(s,{patid:'00123',domain:'admissions',date_field:'last_billed_date',date_from:'2026-01-01'}),e=>e.code==='UNAVAILABLE_FILTER');
});

test('ID discovery retains canonical and padded source IDs as separate unverified candidates',t=>{
  const s=make(t),rr=[census({_patid:'123','Patient ID':'123','Patient Name':'SYNTHETIC CANONICAL'}),census({'Patient Name':'SYNTHETIC PADDED'}),census({'Patient Name':'SYNTHETIC PADDED'}),census({_patid:'0123','Patient ID':'0123','Patient Name':'SYNTHETIC DIFFERENT NAME'}),census({_patid:'1230','Patient ID':'1230','Patient Name':'SYNTHETIC OTHER ID'})];
  const b=add(s,'ids','census',rr);
  const q=patientIds(s,{patid:'123',domains:['admissions']}),d=q.domains.admissions;
  assert.equal(q.requested_patid,'123');assert.equal(q.numeric_padding_key,'123');assert.match(q.identity_policy,/candidates only/);assert.match(q.identity_policy,/never merged/);
  assert.equal(d.state,'candidates');assert.equal(d.candidate_id_count,3);assert.equal(d.matching_source_rows,4);assert.deepEqual(d.candidates.map(c=>[c.patid,c.source_rows]),[['123',1],['0123',1],['00123',2]]);
  assert.equal(d.identity_verified,false);assert.equal(d.candidates.every(c=>c.identity_verified===false),true);assert.deepEqual(d.candidates[2].observed_names,[{'Patient Name':'SYNTHETIC PADDED'}]);
  assert.equal(d.source.snapshot_id,b.id);assert.equal(d.source.sha256,b.sha256);assert.equal(d.source.coverage_start,b.coverage_start);
  assert.deepEqual(patientIds(s,{patid:'000123',domains:['admissions']}).domains.admissions.candidates,d.candidates);
  assert.equal(patientData(s,{patid:'123',domain:'admissions'}).records,1);assert.equal(patientData(s,{patid:'00123',domain:'admissions'}).records,2);
});

test('ID discovery uses independent snapshots/domains, bounds observed names and supports exact archived selection',t=>{
  const s=make(t),old=add(s,'old-ids','census',[census({'Patient Name':'SYNTHETIC OLD'})]);
  add(s,'new-ids','census',Array.from({length:5},(_,i)=>census({_patid:'123','Patient ID':'123','Patient Name':'SYNTHETIC NAME '+i})));
  const auth=add(s,'auth-ids','authorization-status',[{'_patid':'000123','Member ID':'000123','First Name':'SYNTHETIC','Last Name':'AUTH'}]);
  const q=patientIds(s,{patid:'123',domains:['admissions','authorizations']}),a=q.domains.admissions.candidates[0];
  assert.equal(a.patid,'123');assert.equal(a.source_rows,5);assert.equal(a.observed_names.length,3);assert.equal(a.observed_names_truncated,true);
  assert.equal(q.domains.authorizations.candidates[0].patid,'000123');assert.deepEqual(q.domains.authorizations.candidates[0].observed_names,[{'First Name':'SYNTHETIC','Last Name':'AUTH'}]);assert.equal(q.domains.authorizations.source.snapshot_id,auth.id);
  const archived=patientIds(s,{patid:'123',domains:['admissions'],snapshot_ids:{admissions:old.id}}).domains.admissions;
  assert.equal(archived.source.selection,'explicit_snapshot');assert.equal(archived.candidates[0].patid,'00123');assert.deepEqual(archived.candidates[0].observed_names,[{'Patient Name':'SYNTHETIC OLD'}]);
});

test('ID discovery distinguishes missing, no matches, legacy history, stale data and unreadable names',t=>{
  const s=make(t),v={patid:'123',domains:['admissions']};
  let d=patientIds(s,v).domains.admissions;assert.equal(d.state,'missing');assert.equal(d.candidates,null);assert.equal(d.matching_source_rows,null);
  add(s,'id-empty','census',[]);d=patientIds(s,v).domains.admissions;assert.equal(d.state,'empty');assert.deepEqual(d.candidates,[]);assert.equal(d.matching_source_rows,0);assert.match(d.no_match_note,/does not establish absence/);
  const b=add(s,'id-stale','census',[census({'Patient Name':'SYNTHETIC SOURCE'})],{generated_at:new Date(Date.now()-2*86400000).toISOString()});
  s.save({id:'id-failure',filters:b.filters,state:'failed',code:'PCNX_TIMEOUT'});d=patientIds(s,v).domains.admissions;assert.equal(d.state,'candidates');assert.equal(d.source.stale,true);assert.equal(d.source.last_refresh.code,'PCNX_TIMEOUT');
  add(s,'legacy-ids','medication-history',[{'Patient ID':'00123','Patient Name':'SYNTHETIC SOURCE'}]);const h=patientIds(s,{patid:'123',domains:['medications']}).domains.medications;assert.equal(h.state,'unvalidated');assert.equal(h.candidates,null);assert.equal(h.source.selection,'latest_all_sites_unvalidated');
  s.db.prepare('UPDATE rows SET d=? WHERE batch=?').run('invalid JSON','id-stale');d=patientIds(s,v).domains.admissions;assert.equal(d.state,'error');assert.equal(d.candidates,null);assert.equal(d.source.snapshot_id,b.id);
  assert.equal(patientIds(s,{patid:'123',domains:['coverage'],snapshot_ids:{coverage:'id-stale'}}).domains.coverage.state,'missing');
});

test('ID discovery queries bounded padding variants through the batch/patid index and validates input',t=>{
  const s=make(t),long='123'.padStart(64,'0');add(s,'indexed-ids','census',[census({_patid:long,'Patient ID':long}),census({_patid:'0','Patient ID':'0'}),census({_patid:'000','Patient ID':'000'})]);
  const queries=[],stmt=s.stmt.bind(s);t.mock.method(s,'stmt',sql=>{if(sql.includes('patid IN ('))queries.push(sql);return stmt(sql);});
  assert.equal(patientIds(s,{patid:'123',domains:['admissions']}).domains.admissions.candidates[0].patid,long);
  const variants=Array.from({length:62},(_,i)=>'123'.padStart(i+3,'0')),plan=s.db.prepare('EXPLAIN QUERY PLAN '+queries[0]).all('indexed-ids',...variants).map(r=>r.detail).join(' ');
  assert.match(plan,/USING COVERING INDEX rows_lookup \(batch=\? AND patid=\?\)/);
  assert.deepEqual(patientIds(s,{patid:'000',domains:['admissions']}).domains.admissions.candidates.map(c=>c.patid),['0','000']);
  for(const v of [null,[],{patid:123},{patid:' 123'},{patid:'1'.repeat(65)},{patid:'123',domains:[]},{patid:'123',domains:['coverage','coverage']},{patid:'123',limit:5},{patid:'123',snapshot_ids:{unknown:'x'}}])assert.throws(()=>patientIds(s,v),e=>e.code==='INVALID_QUERY');
});

test('bulk ID discovery matches single-source candidates without joining padded inputs or names',t=>{
  const s=make(t);add(s,'bulk','census',[census({'Patient Name':'FIRST'}),census({_patid:'123','Patient ID':'123','Patient Name':'SECOND'}),census({_patid:'456','Patient ID':'456','Patient Name':'THIRD'})]);
  const patids=['123','00123','456','000999'],domains=['admissions','authorizations'],q=patientIds(s,{patids,domains});
  assert.deepEqual(q.patients.map(p=>p.requested_patid),patids);assert.equal(q.sources.admissions.snapshot_id,'bulk');assert.equal(q.sources.authorizations.state,'missing');
  for(const p of q.patients)for(const d of domains){const old=patientIds(s,{patid:p.requested_patid,domains:[d]}).domains[d],now=p.domains[d];for(const k of ['state','candidate_id_count','matching_source_rows','candidates','identity_verified'])assert.deepEqual(now[k],old[k]);assert.equal(Object.hasOwn(now,'source'),false);}
  assert.deepEqual(q.patients[0].padding_overlap_inputs,['00123']);assert.deepEqual(q.patients[1].padding_overlap_inputs,['123']);assert.equal(q.patients[3].domains.admissions.matching_source_rows,0);assert.equal(q.patients[0].domains.authorizations.matching_source_rows,null);
});

test('bulk name evidence remains bounded independently per exact source ID',t=>{
  const s=make(t);add(s,'names','census',[...Array.from({length:6},(_,i)=>census({'Patient Name':'NAME '+i})),...Array.from({length:5},(_,i)=>census({_patid:'456','Patient ID':'456','Patient Name':'OTHER '+i})),census({_patid:'789','Patient ID':'789','Patient Name':''})]);
  const q=patientIds(s,{patids:['123','456','789'],domains:['admissions']});
  for(const p of q.patients.slice(0,2)){const c=p.domains.admissions.candidates[0];assert.equal(c.observed_names.length,3);assert.equal(c.observed_names_truncated,true);assert.equal(c.identity_verified,false);}
  assert.deepEqual(q.patients[2].domains.admissions.candidates[0].observed_names,[]);
});

test('bulk ID validation runs before source access and handles the full numeric padding bounds',t=>{
  const s=make(t);let reads=0;const latest=s.latest.bind(s);t.mock.method(s,'latest',(...a)=>{reads++;return latest(...a);});
  for(const v of [{patids:[]},{patids:['1','1']},{patids:[' 1']},{patids:[1]},{patids:['1'],patid:'1'},{patids:Array.from({length:51},(_,i)=>String(i))},{patids:['1'],domains:[]},{patids:['1'],snapshot_ids:{bad:'x'}},{patids:['1'],limit:1}])assert.throws(()=>patientIds(s,v),e=>e.code==='INVALID_QUERY');assert.equal(reads,0);
  const long='1'.padStart(64,'0');add(s,'bounds','census',[census({_patid:long,'Patient ID':long}),census({_patid:'000','Patient ID':'000'})]);const ids=Array.from({length:50},(_,i)=>String(i)),q=patientIds(s,{patids:ids,domains:['admissions']});assert.equal(q.patients.length,50);assert.equal(q.patients[0].domains.admissions.candidates[0].patid,'000');assert.equal(q.patients[1].domains.admissions.candidates[0].patid,long);assert.equal(reads,1);
});

test('bulk candidate errors cannot become zero matches and successful domains retain provenance',t=>{
  const s=make(t);add(s,'broken','census',[census({_patid:'456','Patient ID':'456','Patient Name':'SYNTHETIC'})]);s.db.prepare('UPDATE rows SET d=? WHERE batch=?').run('invalid JSON','broken');add(s,'valid','discharge-reason',[{'_patid':'123',PATID:'123','Client Name':'SYNTHETIC'}]);
  const q=patientIds(s,{patids:['123','456'],domains:['admissions','discharges','medications']});assert.equal(q.sources.admissions.state,'error');assert.equal(q.snapshot_ids.admissions,undefined);for(const p of q.patients){assert.equal(p.domains.admissions.candidates,null);assert.equal(p.domains.admissions.matching_source_rows,null);assert.equal(p.domains.medications.state,'missing');}assert.equal(q.patients[0].domains.discharges.candidates[0].patid,'123');
});

test('bulk discovery pins one source per domain, preserves legacy history gates and performs no writes',t=>{
  const s=make(t),b=add(s,'old-bulk','census',[census()]);add(s,'legacy-bulk','medication-history',[{'_patid':'123','Patient ID':'123','Patient Name':'SYNTHETIC'}]);add(s,'new-bulk','census',[census({_patid:'456','Patient ID':'456'})]);const changes=s.db.prepare('SELECT total_changes() n').get().n;
  const q=patientIds(s,{patids:['123','456'],domains:['admissions','medications'],snapshot_ids:{admissions:b.id}});assert.equal(q.sources.admissions.selection,'explicit_snapshot');assert.equal(q.sources.medications.state,'unvalidated');assert.equal(q.patients[0].domains.admissions.candidate_id_count,1);assert.equal(q.patients[1].domains.admissions.candidate_id_count,0);assert.equal(q.patients[0].domains.medications.candidates,null);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,changes);
});
