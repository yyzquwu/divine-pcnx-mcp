import test from 'node:test';
import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import assert from 'node:assert/strict';
import { Store,key } from './store.mjs';
import { patientActivity } from './patient-activity.mjs';

const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
function seed(s,id,report,rows=[],extra={}) {
  const filters={report,start_date:'2026-01-01',end_date:'2026-10-14',programs:['ALL'],format:'csv',...extra.filters},b={id,report,filters,generated_at:new Date().toISOString(),records:rows.length,columns:Object.keys(rows[0]??{}),sha256:'a'.repeat(64),empty:!rows.length,...extra,filters};
  const result=verifiedCatalogScopeFixture(b);
  s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),b.generated_at,JSON.stringify(b));s.save({id,filters,result,state:'complete'});
  rows.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r.patid??'00123','',r.Status??'',null,null,JSON.stringify(r)));return b;
}
const row=(date,extra={})=>({'Contracting Provider Program':'Synthetic Site A',Status:'Closed','Date of Service':date,'Date Voided':'',...extra});
const read=(s,v={})=>patientActivity(s,{patids:['00123'],as_of:'2026-10-14',domains:['services-closed'],...v});

test('latest activity scans every row, retains exact IDs, and reports unreadable, missing, future and voided dates',t=>{
  const s=make(t);seed(s,'closed','provider-services-closed',[row('9/1/2026'),row('10/13/2026',{'Date Voided':'10/14/2026'}),row('10/15/2026'),row('2/30/2026'),row(''),row('2026-10-12'),row('10/14/2026',{patid:'123'})]);
  const q=read(s,{patids:['00123','123','000123']}),r=q.results['services-closed'],g=r.groups[0];
  assert.equal(r.source_rows,7);assert.deepEqual(r.patients.map(x=>x.source_rows),[6,1,0]);assert.equal(g.latest_date,'2026-10-13');assert.equal(g.days_since_latest,1);assert.equal(g.missing_dates,1);assert.equal(g.unreadable_dates,1);assert.equal(g.after_as_of_rows,1);assert.equal(g.voided_date_populated_rows,1);assert.equal(g.latest_source_rows[0].source_row_number,2);assert.equal(g.latest_source_rows[0].voided_date,'10/14/2026');assert.equal(q.live_refresh_performed,false);assert.equal(q.sources['services-closed'].snapshot.sha256,'a'.repeat(64));assert.match(q.limitations.join(' '),/no Active\/Inactive/i);
});

test('program, status and source domains remain independent; ties retain counts and bounded references',t=>{
  const s=make(t),rr=[...Array.from({length:5},()=>row('10/10/2026')),row('10/11/2026',{Status:'Open'}),row('10/12/2026',{'Contracting Provider Program':'Synthetic Site B'})];
  seed(s,'closed','provider-services-closed',rr);seed(s,'submitted','provider-services-submitted',[row('10/14/2026',{Status:'Open'})]);seed(s,'notes','progress-note-status',[{Program:'Synthetic Site A','Form Status':'Draft','Date of Service':'10/14/2026'}]);
  const q=read(s,{domains:['services-closed','services-submitted','progress-notes']}),c=q.results['services-closed'];assert.equal(c.group_count,3);const g=c.groups.find(g=>g.program==='Synthetic Site A'&&g.status==='Closed');assert.equal(g.latest_tie_count,5);assert.equal(g.latest_references_truncated,true);assert.deepEqual(g.latest_source_rows.map(r=>r.source_row_number),[1,2,3]);assert.equal(q.results['services-submitted'].groups[0].latest_date,'2026-10-14');assert.equal(q.results['progress-notes'].groups[0].status,'Draft');
});

test('group paging pins source snapshots and remains stable when a newer export appears',t=>{
  const s=make(t);seed(s,'old','provider-services-closed',[row('10/1/2026'),row('10/2/2026',{'Contracting Provider Program':'Synthetic Site B'}),row('10/3/2026',{patid:'123'})]);
  const q=read(s,{patids:['00123','123'],limit:1}),next=q.results['services-closed'].next_query;assert.equal(next.tool,'pcnx_patient_activity');assert.equal(next.arguments.snapshot_ids['services-closed'],'old');seed(s,'new','provider-services-closed',[row('10/14/2026')]);
  const n=patientActivity(s,next.arguments);assert.equal(n.results['services-closed'].group_count,3);assert.equal(n.results['services-closed'].groups[0].program,'Synthetic Site B');assert.equal(n.results['services-closed'].next_offset,2);assert.equal(read(s,{offset:99}).results['services-closed'].groups.length,0);
});

test('missing, validated empty, exact-ID miss and unavailable date schema retain distinct meanings',t=>{
  const s=make(t);assert.equal(read(s).results['services-closed'].source_rows,null);seed(s,'empty','provider-services-closed');assert.deepEqual(read(s).results['services-closed'].groups,[]);assert.equal(read(s).results['services-closed'].source_rows,0);
  seed(s,'unreadable','provider-services-closed',[{'Contracting Provider Program':'Synthetic Site A',Status:'Closed'}]);assert.equal(read(s).results['services-closed'].state,'unavailable');assert.equal(read(s).results['services-closed'].source_rows,null);
  seed(s,'good','provider-services-closed',[row('not a date')]);const g=read(s).results['services-closed'].groups[0];assert.equal(g.latest_date,null);assert.equal(g.days_since_latest,null);assert.equal(g.unreadable_dates,1);assert.equal(read(s,{patids:['999']}).results['services-closed'].state,'empty');
});

test('default sources ignore newer site-only exports while explicit site scope remains visible',t=>{
  const s=make(t);seed(s,'all','provider-services-closed',[row('10/1/2026')]);seed(s,'site','provider-services-closed',[row('10/14/2026')],{filters:{programs:['Synthetic Site A']}});
  assert.equal(read(s).snapshot_ids['services-closed'],'all');const q=read(s,{snapshot_ids:{'services-closed':'site'}});assert.equal(q.sources['services-closed'].all_sites,false);assert.equal(q.results['services-closed'].groups[0].latest_date,'2026-10-14');
});

test('validation rejects coercion, invalid dates, unsupported domains and unbounded paging before reads',t=>{
  const s=make(t),base={patids:['00123'],as_of:'2026-10-14'};const m=t.mock.method(s,'latest',()=>{throw Error('Read before validation');});
  for(const v of [null,{}, {...base,as_of:'2026-02-30'},{...base,as_of:'10/14/2026'},{...base,patids:[123]},{...base,patids:['00123','00123']},{...base,domains:['admissions']},{...base,domains:[]},{...base,domains:['progress-notes','progress-notes']},{...base,offset:-1},{...base,offset:1.5},{...base,limit:501},{...base,sql:'SELECT 1'}])assert.throws(()=>patientActivity(s,v),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});

test('summary evidence is read-only and corrupt rows preserve an explicit source failure',t=>{
  const s=make(t);seed(s,'closed','provider-services-closed',[row('10/1/2026'),row('10/2/2026',{patid:'123'})]);const n=s.db.prepare('SELECT total_changes() n').get().n;read(s);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,n);
  s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run('invalid JSON','closed','123');const q=read(s,{patids:['00123','123']});assert.equal(q.results['services-closed'].state,'error');assert.equal(q.results['services-closed'].groups,null);
});
