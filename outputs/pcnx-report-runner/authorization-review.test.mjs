import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {authorizationReview} from './authorization-review.mjs';
import {patientData} from './patient-data.mjs';
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
const row=(end='10/20/2026',x={})=>({Program:'Site A','Request Status':'Approved','Authorization Level Of Care':'Outpatient','Auth No.':'A1','Begin Date':'10/1/2026','End Date':end,'Request Date / Time':'10/1/2026',...x});
function seed(s,id,rows=[],extra={}){const filters={report:'authorization-status',start_date:'2026-01-01',end_date:'2026-10-14',programs:['ALL'],format:'csv',...extra.filters},b={id,report:filters.report,filters,generated_at:new Date().toISOString(),records:rows.length,columns:Object.keys(rows[0]??{}),sha256:'a'.repeat(64),empty:!rows.length,...extra,filters};const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,b.report,key(filters),b.generated_at,JSON.stringify(b));s.save({id,filters,state:'complete',result});rows.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r.patid??'00123',r.Program??'',r['Request Status']??'',null,null,JSON.stringify(r)));}
const read=(s,v={})=>authorizationReview(s,{patids:['00123'],as_of:'2026-10-14',...v});
test('full-row date review preserves duplicates, exact IDs, overlap and bounded source references',t=>{
 const s=make(t);seed(s,'a',[...Array.from({length:5},()=>row()),row('10/20/2026',{'Auth No.':'A2'}),row('10/14/2026'),row('10/13/2026'),row('10/20/2026',{patid:'123'})]);
 const q=read(s,{patids:['00123','123','000123']}),g=q.groups[0];assert.deepEqual(q.patients.map(p=>p.source_rows),[8,1,0]);assert.equal(g.source_rows,8);assert.equal(g.latest_end_tie_count,6);assert.equal(g.latest_end_source_rows.length,3);assert.equal(g.intervals_covering_as_of,7);assert.equal(g.covering_date_distinct_authorization_numbers,2);assert.equal(g.ended_before_as_of,1);assert.equal(g.ends_on_as_of,1);assert.equal(g.ends_within_window,7);assert.ok(g.examples_truncated);assert.ok(g.review_flags.includes('multiple_numbers_cover_date'));assert.equal(q.source.snapshot.sha256,'a'.repeat(64));assert.equal(q.live_refresh_performed,false);
});
test('program, LOC and exact recorded statuses remain independent without approval interpretation',t=>{
 const s=make(t);seed(s,'a',[row(),row(undefined,{Program:'Site B'}),row(undefined,{'Authorization Level Of Care':'RBH'}),row(undefined,{'Request Status':'Denied'}),row(undefined,{'Request Status':'approved'})]);assert.equal(read(s).group_count,5);const q=read(s,{statuses:['Approved']});assert.equal(q.source_rows,5);assert.equal(q.matched_rows,3);assert.equal(read(s,{statuses:['APPROVED']}).patients[0].review_flags[0],'no_selected_status_rows');
});
test('missing, unreadable, reversed, future and boundary dates require review',t=>{
 const s=make(t);seed(s,'a',[row('',{'Begin Date':null,'Auth No.':''}),row('2/30/2026',{'Begin Date':'bad'}),row('10/15/2026',{'Begin Date':'10/20/2026'}),row('11/13/2026'),row('11/14/2026'),row('10/14/2026',{Program:'','Authorization Level Of Care':'','Request Status':''})]);
 const q=read(s),g=q.groups.find(g=>g.program==='Site A');assert.equal(q.window_end,'2026-11-13');assert.equal(g.missing_begin_dates,1);assert.equal(g.missing_end_dates,1);assert.equal(g.unreadable_begin_dates,1);assert.equal(g.unreadable_end_dates,1);assert.equal(g.reversed_intervals,1);assert.equal(g.begins_after_as_of,1);assert.equal(g.ends_within_window,2);assert.equal(g.intervals_covering_as_of,2);assert.equal(g.missing_authorization_number_rows,1);assert.ok(q.groups.find(g=>g.program==='').review_flags.includes('missing_program'));
});
test('pinned paging survives a newer snapshot and site scopes remain explicit',t=>{
 const s=make(t);seed(s,'old',[row(),row(undefined,{Program:'Site B'})]);const q=read(s,{limit:1});seed(s,'new',[row('12/1/2026')]);const n=authorizationReview(s,q.next_query.arguments);assert.equal(n.source.snapshot.id,'old');assert.equal(n.groups[0].program,'Site B');assert.equal(n.next_offset,null);seed(s,'site',[row('12/2/2026')],{filters:{programs:['Site A']}});assert.equal(read(s).source.snapshot.id,'new');assert.equal(read(s,{snapshot_id:'site'}).source.all_sites,false);assert.deepEqual(read(s,{offset:999}).groups,[]);
});
test('missing source, empty export, missing schema and no exact ID match stay distinct',t=>{
 const s=make(t);assert.equal(read(s).source_rows,null);seed(s,'empty');assert.equal(read(s).source_rows,0);seed(s,'bad',[{Program:'Site A'}]);assert.equal(read(s).error.code,'AUTHORIZATION_FIELDS_UNAVAILABLE');seed(s,'a',[row()]);const q=read(s,{patids:['999']});assert.equal(q.source_rows,0);assert.equal(q.patients[0].review_flags[0],'no_exact_id_rows');
});
test('invalid bounds, selectors, dates and status coercion fail before source access',t=>{
 const s=make(t),m=t.mock.method(s,'latest',()=>{throw Error('Unexpected read');});for(const v of [{patids:[123]},{patids:['1','1']},{as_of:'2026-02-30'},{as_of:'9999-12-31'}, {days_ahead:366},{days_ahead:-1},{days_ahead:'30'},{statuses:[]},{statuses:['Approved','Approved']},{statuses:[1]},{limit:501},{offset:-1},{sql:'SELECT 1'}])assert.throws(()=>read(s,v),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});
test('read-only summaries return unknown rather than partial evidence for corrupt rows',t=>{
 const s=make(t);seed(s,'a',[row(),row(undefined,{patid:'123'})]);const n=s.db.prepare('SELECT total_changes() n').get().n;read(s);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,n);s.db.prepare('UPDATE rows SET d=? WHERE patid=?').run('bad JSON','123');const q=read(s,{patids:['00123','123']});assert.equal(q.state,'error');assert.equal(q.groups,null);assert.equal(q.source_rows,null);assert.equal(q.error.code,'SOURCE_READ_FAILED');
});
test('authorization example queries retrieve the cited original rows and omit nonexistent date examples',t=>{
 const s=make(t);seed(s,'a',[row(),row(undefined,{'Auth No.':'A2'}),row('',{Program:'Other','Begin Date':''})]);const q=read(s),g=q.groups.find(g=>g.program==='Site A'),cited=patientData(s,g.example_query.arguments);assert.deepEqual(cited.source_row_numbers,[1,2]);assert.equal(cited.rows[1]['Auth No.'],'A2');assert.equal(q.groups.find(g=>g.program==='Other').example_query,undefined);
});
