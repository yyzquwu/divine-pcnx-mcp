import test from 'node:test';
import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {worklist,columnMap,coverWindow,problemListColumns,draftColumns} from './worklists.mjs';

// Invented data only.
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
let n=0;
function seed(s,id,report,rows,{start='2026-01-01',end='2026-11-10',programs=['ALL'],basis,columns,at}={}) {
  const filters={report,start_date:start,end_date:end,programs,format:'csv',...(basis?{date_basis:basis}:{})},generated_at=at??new Date(Date.now()-(1000-++n)*1000).toISOString(),b={id,report,filters,generated_at,records:rows.length,columns:columns??[...new Set(rows.flatMap(Object.keys))].filter(k=>k!=='patid'),sha256:'c'.repeat(64),empty:!rows.length};
  const result=verifiedCatalogScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),generated_at,JSON.stringify(b));s.save({id,filters,result,state:'complete'});
  rows.forEach((r,i)=>{const {patid,...d}=r;s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,patid??'','','','',null,JSON.stringify(d));});return b;
}
const auth=(patid,end,x={})=>({patid,Program:'Site A','Request Status':'Approved','Authorization Level Of Care':'Outpatient','Auth No.':'N'+patid,'Begin Date':'10/1/2026','End Date':end,'Request Date / Time':'10/1/2026',...x});
const read=(s,v)=>worklist(s,{as_of:'2026-11-10',...v});

test('authorizations-ending lists only authorizations with no later same-program or same-LOC replacement',t=>{
  const s=make(t);
  seed(s,'a','authorization-status',[
    auth('1','11/20/2026'),                                         // ending, nothing later -> listed
    auth('2','11/20/2026'),auth('2','2/20/2027',{'Begin Date':'11/21/2026','Auth No.':'R2'}), // replaced at same program
    auth('3','11/20/2026'),auth('3','2/20/2027',{Program:'Site B'}),  // replaced at same LOC, other site
    auth('4','11/20/2026'),auth('4','2/20/2027',{'Request Status':'Denied\nDuplicate Submission'}), // later denied -> listed with context
    auth('5','12/30/2026'),                                         // outside 30-day window
    auth('6','11/5/2026'),                                          // already ended before as_of
    auth('7','11/20/2026',{'Request Status':'Pending\nAssigned'}),  // not an Approved candidate by default
    auth('8','11/12/2026'),auth('8','11/12/2026'),                  // duplicate rows collapse into one item
  ]);
  const q=read(s,{list:'authorizations-ending'});
  assert.deepEqual(q.items.map(i=>i.patid),['8','1','4']);assert.equal(q.items[0].source_rows,2);assert.equal(q.items[0].days_until_end,2);
  assert.deepEqual(q.items[2].review_flags,['later_request_with_other_status']);assert.equal(q.items[2].later_requests_other_status[0].end_date,'2027-02-20');
  assert.equal(q.counts.replaced_rows,2);assert.equal(q.sources[0].snapshot_id,'a');assert.equal(q.read_only,true);assert.match(q.cautions.join(' '),/unknown, not absent/);
  assert.deepEqual(read(s,{list:'authorizations-ending',statuses:['Approved','Denied\nDuplicate Submission']}).items.map(i=>i.patid),['8','1']);
  assert.deepEqual(read(s,{list:'authorizations-ending',site:'site b'}).items,[]);
  assert.equal(read(s,{list:'authorizations-ending',days:60}).items.length,4);
});

test('no-recent-service lists active census patients with no note, billed service or last-billed date in the window',t=>{
  const s=make(t);
  seed(s,'c','census',[
    {patid:'1',Program:'Site A','Patient Status':'Active','Date of Discharge':'','Last Billed Date of Service':''},
    {patid:'2',Program:'Site A','Patient Status':'Active','Date of Discharge':'','Last Billed Date of Service':''},
    {patid:'3',Program:'Site A','Patient Status':'Active','Date of Discharge':'','Last Billed Date of Service':'11/1/2026'},
    {patid:'4',Program:'Site A','Patient Status':'Discharged','Date of Discharge':'10/1/2026','Last Billed Date of Service':''},
    {patid:'5',Program:'Site A','Patient Status':'Active','Date of Discharge':'','Last Billed Date of Service':''},
    {patid:'6',Program:'Site B','Patient Status':'Active','Date of Discharge':'','Last Billed Date of Service':''},
  ]);
  seed(s,'n1','progress-note-status',[{patid:'2',Program:'Site A','Date of Service':'11/3/2026'},{patid:'6',Program:'Site A','Date of Service':'11/3/2026'}],{start:'2026-10-11',end:'2026-11-10'});
  seed(s,'sc','provider-services-closed',[{patid:'5','Contracting Provider Program':'Site A','Date of Service':'11/2/2026','Date Voided':'11/4/2026'}],{start:'2026-10-11',end:'2026-11-10'});
  seed(s,'ss','provider-services-submitted',[],{start:'2026-10-11',end:'2026-11-10'});
  const q=read(s,{list:'no-recent-service'});
  assert.equal(q.state,'available');assert.deepEqual(q.items.map(i=>[i.patid,i.program]),[['1','Site A'],['5','Site A'],['6','Site B']]);
  assert.deepEqual(q.items[2].review_flags,['recent_evidence_at_other_program']);assert.equal(q.window.from,'2026-10-11');
  assert.deepEqual(q.coverage.progress_notes.uncovered,[]);assert.deepEqual(q.sources.map(x=>x.snapshot_id),['c','n1','sc','ss']);
  assert.deepEqual(read(s,{list:'no-recent-service',site:'Site B'}).items.map(i=>i.patid),['6']);
  // A lookback longer than the saved windows is marked partial, never silently complete.
  const p=read(s,{list:'no-recent-service',days:60});assert.equal(p.state,'partial');assert.deepEqual(p.coverage.services_closed.uncovered,[{from:'2026-09-11',to:'2026-10-10'}]);assert.ok(p.items.every(i=>i.review_flags.includes('lookback_not_fully_covered')));
});

test('coverWindow combines the newest windows and reports gaps',()=>{
  const b=(id,start,end,programs=['ALL'])=>({id,filters:{start_date:start,end_date:end,programs}});
  const r=coverWindow([b('new','2026-11-01','2026-11-10'),b('dup','2026-11-02','2026-11-09'),b('site','2026-10-01','2026-10-31',['Site A']),b('old','2026-10-05','2026-10-31')],'2026-10-01','2026-11-10');
  assert.deepEqual(r.chosen.map(x=>x.id),['new','old']);assert.deepEqual(r.gaps,[['2026-10-01','2026-10-04']]);
});

test('plans-due and drafts-aging say "source not captured" until the new reports are exported',t=>{
  const s=make(t);
  for(const list of ['plans-due','drafts-aging']){const q=read(s,{list});assert.equal(q.state,'source_not_captured');assert.equal(q.items,null);assert.equal(q.error.code,'NO_SNAPSHOT');assert.match(q.error.message,/unknown/);}
});

test('plans-due uses the newest plan per patient and program and includes past-due dates; columns are found tolerantly',t=>{
  const s=make(t);
  // Header spellings differ from the guide on purpose to prove tolerant lookup.
  const plan=(patid,program,created,review,update)=>({patid,Program:program,PATID:patid,'date created':created,'Problem List Type':'Update','NEXT REVIEW DATE':review,'Next Update Date':update,'Primary Counselor':'Staff'});
  seed(s,'p','problem-list-reminder',[plan('1','Site A','9/1/2026','11/5/2026','3/1/2027'),plan('1','Site A','6/1/2026','7/1/2026','8/1/2026'),plan('2','Site A','10/1/2026','11/20/2026',''),plan('3','Site B','10/1/2026','1/20/2027','bad')],{start:'2026-01-01',end:'2026-12-31'});
  const q=read(s,{list:'plans-due'});
  assert.deepEqual(q.items.map(i=>[i.patid,i.kind,i.due_date,i.past_due]),[['1','review','2026-11-05',true],['2','review','2026-11-20',false]]);
  assert.equal(q.items[0].other_plans_in_source,1);assert.equal(q.counts.unreadable_due_dates,1);assert.equal(q.column_map.p.columns.created,'date created');assert.equal(q.column_map.p.columns.next_review,'NEXT REVIEW DATE');
  assert.equal(q.sources[0].window_reaches_due_horizon,true);
});

test('drafts-aging measures age from the document date and reads the ID from "Name (ID)"',t=>{
  const s=make(t);
  seed(s,'d','documents-in-draft',[
    {patid:'',  'Patient Name (ID)':'Test,Alpha (101)',Episode:'1',Form:'Progress Note',Program:'Site A','Form Status':'Draft','Note Date':'10/1/2026','Note Type':'Individual','Provider Name':'Staff One'},
    {patid:'',  'Patient Name (ID)':'Test,Beta (102)',Episode:'1',Form:'Progress Note',Program:'Site A','Form Status':'Routed for Approval','Note Date':'11/8/2026'},
    {patid:'103','Patient Name (ID)':'Test,Gamma (103)',Episode:'2',Form:'Recovery Bridge Housing Discharges',Program:'Site B','Form Status':'Draft','Discharge Date':'10/20/2026'},
    {patid:'',  'Patient Name (ID)':'unreadable',Episode:'1',Form:'Patient Medications',Program:'Site A','Form Status':'Draft','Data Entry Date':'9/1/2026'},
    {patid:'',  'Patient Name (ID)':'Test,Delta (104)',Episode:'1',Form:'Drug Testing',Program:'Site A','Form Status':'Draft'},
  ],{programs:['Site A','Site B']});
  const q=read(s,{list:'drafts-aging'});
  assert.deepEqual(q.items.map(i=>[i.patid,i.age_days,i.document_date_field]),[[null,70,'Data Entry Date'],['101',40,'Note Date'],['103',21,'Discharge Date']]);
  assert.deepEqual(q.items[0].review_flags,['patient_id_unreadable','dated_by_data_entry_date']);assert.equal(q.counts.undated_rows,1);assert.equal(q.sources[0].all_sites,false);
  assert.ok(q.column_map.d.missing.includes('entry_by'));
  assert.deepEqual(read(s,{list:'drafts-aging',site:'Site B'}).items.map(i=>i.patid),['103']);
});

test('paging pins the snapshots it used; validation fails before reads; nothing is written',t=>{
  const s=make(t);seed(s,'a','authorization-status',Array.from({length:5},(_,i)=>auth(String(i+1),'11/20/2026')));
  const q=read(s,{list:'authorizations-ending',limit:2});assert.deepEqual(q.next_query.arguments.pins,['a']);
  seed(s,'b','authorization-status',[auth('9','11/20/2026')]);
  const before=s.db.prepare('SELECT total_changes() n').get().n,n2=worklist(s,q.next_query.arguments);assert.deepEqual(n2.items.map(i=>i.patid),['3','4']);assert.equal(n2.sources[0].snapshot_id,'a');
  assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);assert.equal(read(s,{list:'authorizations-ending'}).sources[0].snapshot_id,'b');
  const m=t.mock.method(s,'stmt');
  for(const v of [null,{list:'x'},{list:'plans-due',as_of:'2026-02-30'},{list:'plans-due',days:366},{list:'plans-due',statuses:['Approved']},{list:'plans-due',limit:0},{list:'plans-due',pins:[]},{list:'plans-due',site:''},{list:'plans-due',sql:'1'}])assert.throws(()=>worklist(s,{as_of:'2026-11-10',...v}),e=>e.code==='INVALID_QUERY');
  assert.equal(m.mock.callCount(),0);
});

test('column alias lookup is exact first, then insensitive to case, spaces and punctuation',()=>{
  assert.deepEqual(columnMap(['patient name (id)','FORM STATUS','Note_Date'],draftColumns).map.patient,'patient name (id)');
  assert.equal(columnMap(['Next Review'],problemListColumns).map.next_review,'Next Review');
});
