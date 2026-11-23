import test from 'node:test';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {verifiedPatientScopeFixture} from './patient-scope.fixture.mjs';
import {savedChanges,fairWindow,pacificDay} from './saved-changes.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';

// Invented data only.
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
function seed(s,id,report,rows,{start='2026-01-01',end='2026-11-10',at='2026-11-10T18:00:00Z',programs=['ALL'],basis,columns}={}) {
  const filters={report,start_date:start,end_date:end,programs,format:'csv',...(basis?{date_basis:basis}:{})},b={id,report,filters,generated_at:at,records:rows.length,columns:columns??Object.keys(rows[0]??{patid:1}),sha256:'b'.repeat(64),empty:!rows.length};
  const result=verifiedPatientScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),at,JSON.stringify(b));s.save({id,filters,state:'complete',result});
  rows.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r.patid,'','','',null,JSON.stringify(r)));return b;
}
const census=(patid,status='Active')=>({patid,Program:'Site A','Patient Status':status});
const note=(patid,date)=>({patid,Program:'Site A','Date of Service':date,'Form Status':'Final'});

test('picks the newest capture and the newest earlier-Pacific-day capture with the same start, and reports both',t=>{
  const s=make(t);
  seed(s,'c1','census',[census('11'),census('22')],{end:'2026-11-08',at:'2026-11-08T18:00:00Z'});
  seed(s,'c2','census',[census('11'),census('22','Discharged')],{end:'2026-11-09',at:'2026-11-09T18:00:00Z'});
  // Same Pacific day as the newest (Nov 10 Pacific): never used as "before".
  seed(s,'c3','census',[census('11')],{end:'2026-11-10',at:'2026-11-10T17:00:00Z'});
  seed(s,'c4','census',[census('11'),census('22','Discharged'),census('33')],{end:'2026-11-10',at:'2026-11-10T22:00:00Z'});
  const q=savedChanges(s,{domains:['admissions']}),d=q.domains.admissions;
  assert.equal(d.state,'compared');assert.equal(d.window_handling.after.snapshot_id,'c4');assert.equal(d.window_handling.before.snapshot_id,'c2');
  assert.equal(d.rule,'same_start_later_end');assert.equal(d.window_handling.before.generated_at,'2026-11-09T18:00:00Z');assert.equal(d.window_handling.capture_gap_hours,28);
  assert.deepEqual(d.patients.map(p=>[p.patid,p.change]),[['33','only_after']]);assert.equal(q.read_only,true);assert.equal(q.live_refresh_performed,false);
  const since=savedChanges(s,{domains:['admissions'],since:'2026-11-08'}).domains.admissions;assert.equal(since.window_handling.before.snapshot_id,'c1');
  assert.deepEqual(since.patients.map(p=>[p.patid,p.change]),[['22','changed_in_both'],['33','only_after']]);
});

test('rolling windows are aligned on the row date: rows that only aged out are not reported as removed',t=>{
  const s=make(t);
  seed(s,'n1','progress-note-status',[note('1','10/10/2026'),note('2','11/1/2026')],{start:'2026-10-10',end:'2026-11-09',at:'2026-11-09T18:00:00Z'});
  seed(s,'n2','progress-note-status',[note('2','11/1/2026'),note('3','11/10/2026')],{start:'2026-10-11',end:'2026-11-10',at:'2026-11-10T18:00:00Z'});
  const d=savedChanges(s,{domains:['progress-notes']}).domains['progress-notes'];
  assert.equal(d.rule,'aligned_window');assert.equal(d.window_handling.aligned_on,'Date of Service');assert.equal(d.window_handling.from,'2026-10-11');assert.equal(d.window_handling.to,'2026-11-10');
  assert.deepEqual(d.patients.map(p=>[p.patid,p.change]),[['3','only_after']]);assert.equal(d.comparison.window.before_rows_outside,1);assert.equal(d.comparison.window.after_rows_outside,0);
  // Unaligned whole-snapshot comparison would have reported patient 1 as only_before.
  assert.ok(snapshotChanges(s,{domain:'progress-notes',before_snapshot_id:'n1',after_snapshot_id:'n2',allow_scope_difference:true}).patients.some(p=>p.patid==='1'));
});

test('future-dated authorization windows are cut to the shorter end; entry-dated windows keep new entries',t=>{
  const a={report:'authorization-status'},b=(id,start,end,basis)=>({id,filters:{...a,start_date:start,end_date:end,programs:['ALL'],date_basis:basis}});
  assert.deepEqual(fairWindow('authorizations',b('x','2026-10-20','2026-11-19','authorization-end'),b('y','2026-10-21','2026-11-20','authorization-end')).window,{field:'End Date',from:'2026-10-21',to:'2026-11-19',kind:'scheduled'});
  assert.deepEqual(fairWindow('authorizations',b('x','2020-01-01','2026-11-09','authorization-entry'),b('y','2020-01-01','2026-11-10','authorization-entry')).window,{field:'Request Date / Time',from:'2020-01-01',to:'2026-11-10',kind:'event'});
  assert.equal(fairWindow('admissions',{filters:{start_date:'2025-01-01',end_date:'2026-11-09'}},{filters:{start_date:'2026-11-01',end_date:'2026-11-10'}}),null);
});

test('census captures with a different start are refused unless allow_scope_difference; newer narrow captures are skipped and listed',t=>{
  const s=make(t);
  seed(s,'wide1','census',[census('11')],{start:'2025-01-01',end:'2026-11-09',at:'2026-11-09T18:00:00Z'});
  seed(s,'wide2','census',[census('11'),census('44')],{start:'2025-01-01',end:'2026-11-10',at:'2026-11-10T18:00:00Z'});
  seed(s,'narrow','census',[census('44')],{start:'2026-11-09',end:'2026-11-10',at:'2026-11-10T20:00:00Z'});
  const d=savedChanges(s,{domains:['admissions']}).domains.admissions;
  assert.equal(d.window_handling.after.snapshot_id,'wide2');assert.deepEqual(d.skipped_newer.map(x=>[x.snapshot_id,x.reason]),[['narrow','no_earlier_capture_with_a_comparable_window']]);
  const only=savedChanges(s,{domains:['admissions'],start_date:'2026-11-09'}).domains.admissions;assert.equal(only.state,'no_previous_capture');assert.equal(only.error.code,'NO_SNAPSHOT');
  seed(s,'narrowOld','census',[census('11')],{start:'2026-11-08',end:'2026-11-09',at:'2026-11-09T19:00:00Z'});
  const s2=make(t);seed(s2,'w','census',[census('11')],{start:'2025-01-01',end:'2026-11-09',at:'2026-11-09T18:00:00Z'});seed(s2,'n','census',[census('11')],{start:'2026-11-09',end:'2026-11-10',at:'2026-11-10T18:00:00Z'});
  const refused=savedChanges(s2,{domains:['admissions']}).domains.admissions;assert.equal(refused.state,'not_comparable');assert.equal(refused.error.code,'COMPARISON_SCOPE_MISMATCH');assert.equal(refused.candidate.before.snapshot_id,'w');
  const allowed=savedChanges(s2,{domains:['admissions'],allow_scope_difference:true}).domains.admissions;assert.equal(allowed.rule,'different_window_allowed');assert.ok(allowed.review_flags.includes('different_export_scope'));
});

test('different sites, date basis or schema never pair automatically; site-only snapshots are not "after"',t=>{
  const s=make(t);
  seed(s,'a1','authorization-status',[{patid:'1','Request Date / Time':'11/1/2026',Program:'Site A'}],{basis:'authorization-entry',at:'2026-11-09T18:00:00Z'});
  seed(s,'a2','authorization-status',[{patid:'1','End Date':'11/1/2026',Program:'Site A'}],{basis:'authorization-end',at:'2026-11-10T18:00:00Z'});
  seed(s,'site','authorization-status',[{patid:'1','Request Date / Time':'11/1/2026',Program:'Site A'}],{basis:'authorization-entry',programs:['Site A'],at:'2026-11-10T19:00:00Z'});
  const d=savedChanges(s,{domains:['authorizations']}).domains.authorizations;assert.equal(d.state,'no_previous_capture');assert.deepEqual(d.skipped_newer.map(x=>x.snapshot_id),['a2','a1']);
  seed(s,'a3','authorization-status',[{patid:'1','Request Date / Time':'11/1/2026',Program:'Site A',Extra:'x'}],{basis:'authorization-entry',at:'2026-11-10T20:00:00Z'});
  const x=savedChanges(s,{domains:['authorizations']}).domains.authorizations;assert.equal(x.state,'not_comparable');assert.match(x.error.message,/different source columns/);
});

test('pagination pins both snapshots across a later import; missing sources stay unknown per domain',t=>{
  const s=make(t);
  seed(s,'d1','discharge-reason',[{patid:'1','Date of Discharge':'11/1/2026'}],{at:'2026-11-09T18:00:00Z'});
  seed(s,'d2','discharge-reason',[{patid:'1','Date of Discharge':'11/1/2026'},{patid:'2','Date of Discharge':'11/9/2026'},{patid:'3','Date of Discharge':'11/10/2026'}],{at:'2026-11-10T18:00:00Z'});
  const q=savedChanges(s,{domains:['discharges','services-closed'],limit:1}),d=q.domains.discharges;
  assert.equal(q.domains['services-closed'].state,'missing');assert.match(q.domains['services-closed'].error.message,/unknown/);
  assert.deepEqual(d.next_query.arguments.pins,{discharges:{before:'d1',after:'d2'}});
  seed(s,'d3','discharge-reason',[],{at:'2026-11-11T18:00:00Z'});
  const n=savedChanges(s,d.next_query.arguments).domains.discharges;assert.equal(n.window_handling.after.snapshot_id,'d2');assert.deepEqual(n.patients.map(p=>p.patid),['3']);assert.equal(n.next_offset,null);
});

test('validation fails before any source read and nothing is written',t=>{
  const s=make(t),m=t.mock.method(s,'stmt');
  for(const v of [null,{domains:['medications']},{domains:[]},{domains:['admissions','admissions']},{since:'2026-02-30'},{limit:501},{offset:-1},{allow_scope_difference:'yes'},{pins:{admissions:{before:'a'}}},{sql:'x'}])assert.throws(()=>savedChanges(s,v),e=>e.code==='INVALID_QUERY');
  assert.equal(m.mock.callCount(),0);m.mock.restore();
  seed(s,'c1','census',[census('1')],{end:'2026-11-09',at:'2026-11-09T18:00:00Z'});seed(s,'c2','census',[census('1')],{at:'2026-11-10T18:00:00Z'});
  const before=s.db.prepare('SELECT total_changes() n').get().n;savedChanges(s,{});assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);
  assert.equal(pacificDay('2026-11-11T07:30:00Z'),'2026-11-10');
});
