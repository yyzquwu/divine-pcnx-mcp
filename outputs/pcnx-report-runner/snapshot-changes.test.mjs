import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Store,key} from './store.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {patientData} from './patient-data.mjs';
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
const row=(patid='00123',status='Active',extra={})=>({patid,Program:'Site A',Status:status,...extra});
function seed(s,id,rows=[],extra={}) {
 const filters={report:'census',start_date:'2026-01-01',end_date:'2026-10-15',programs:['ALL'],format:'csv',...extra.filters},b={id,report:filters.report,filters,generated_at:new Date().toISOString(),records:rows.length,columns:['patid','Program','Status'],sha256:'a'.repeat(64),empty:!rows.length,...extra,filters};
 const result=verifiedCatalogScopeFixture(b);s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,b.report,key(filters),b.generated_at,JSON.stringify(b));s.save({id,filters,state:'complete',result});rows.forEach((r,i)=>s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,r.patid,'','','',null,JSON.stringify(r)));return b;
}
const read=(s,v={})=>snapshotChanges(s,{domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',...v});

test('snapshot comparison ignores row and property order while preserving duplicates, exact IDs and changes',t=>{
 const s=make(t);seed(s,'a',[row(),row(),row('123'),row('456'),row('789','Before')]);seed(s,'b',[{Status:'Active',Program:'Site A',patid:'123'},row(),row('777'),row('789','After')]);
 const q=read(s);assert.deepEqual(q.patients.map(p=>[p.patid,p.change,p.added_content_rows,p.removed_content_rows]),[['00123','changed_in_both',0,1],['456','only_before',0,1],['777','only_after',1,0],['789','changed_in_both',1,1]]);assert.equal(q.totals.unchanged_patients,1);assert.equal(q.totals.before_rows,5);assert.equal(q.totals.after_rows,4);assert.match(q.limitations.join(' '),/never establishes an exit/);assert.equal(q.read_only,true);
});

test('selected-field comparison ignores only explicitly unselected differences and preserves blank versus null',t=>{
 const s=make(t);seed(s,'a',[row('1','Active',{Name:'Old'}),row('2','')],{columns:['patid','Program','Status','Name']});seed(s,'b',[row('1','Active',{Name:'New'}),row('2',null)],{columns:['patid','Program','Status','Name']});
 assert.equal(read(s).totals.changed_patients,2);const q=read(s,{fields:['Status']});assert.equal(q.totals.changed_patients,1);assert.equal(q.patients[0].patid,'2');assert.deepEqual(q.comparison.fields,['Status']);assert.throws(()=>read(s,{fields:['Missing']}),e=>e.code==='UNAVAILABLE_FIELD');
});

test('scope and schema differences require explicit review and remain visible when accepted',t=>{
 const s=make(t);seed(s,'a',[row()]);seed(s,'b',[row()],{filters:{end_date:'2026-10-14',programs:['Site A']},columns:['Status','Program','patid','Extra']});assert.throws(()=>read(s),e=>e.code==='COMPARISON_SCOPE_MISMATCH');
 const q=read(s,{allow_scope_difference:true,fields:['Status']});assert.equal(q.comparison.same_export_scope,false);assert.equal(q.comparison.same_schema,false);assert.ok(q.review_flags.includes('different_export_scope'));assert.ok(q.review_flags.includes('different_source_schema'));assert.equal(q.sources.after.filters.end_date,'2026-10-14');assert.equal(q.totals.changed_patients,0);
});

test('changed-patient pagination remains pinned across later imports and ID filters do not strip padding',t=>{
 const s=make(t);seed(s,'a',[row('001'),row('1'),row('2')]);seed(s,'b',[row('001','Changed'),row('1','Changed'),row('2','Changed')]);const q=read(s,{limit:1});seed(s,'later',[row()]);const n=snapshotChanges(s,q.next_query.arguments);assert.equal(n.patients[0].patid,'1');assert.equal(n.sources.after.snapshot_id,'b');assert.equal(read(s,{patids:['001']}).totals.changed_patients,1);assert.equal(read(s,{patids:['0001']}).totals.changed_patients,0);assert.deepEqual(read(s,{offset:99}).patients,[]);
});

test('validated empty snapshots, identical snapshots and duplicate examples retain exact counts',t=>{
 const s=make(t);seed(s,'a',[]);seed(s,'b',[]);assert.equal(read(s).totals.changed_patients,0);assert.equal(read(s).next_offset,null);seed(s,'dup',Array.from({length:8},()=>row()));const q=read(s,{after_snapshot_id:'dup'});assert.equal(q.patients[0].added_content_rows,8);assert.deepEqual(q.patients[0].after_content_examples,[1,2,3]);assert.equal(q.patients[0].examples_truncated,true);assert.equal(read(s,{before_snapshot_id:'dup',after_snapshot_id:'dup'}).totals.unchanged_patients,1);
});

test('corrupt rows and mismatched totals fail closed without leaking partial changes or leaving busy statements',t=>{
 const s=make(t);seed(s,'a',[row('1'),row('2')]);seed(s,'b',[row('1','Changed'),row('2')]);s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run('bad JSON','b','2');assert.throws(()=>read(s),e=>e.code==='SOURCE_READ_FAILED');s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run(JSON.stringify(row('2')),'b','2');assert.equal(read(s).totals.changed_patients,1);s.db.prepare('DELETE FROM rows WHERE batch=? AND patid=?').run('b','2');assert.throws(()=>read(s),e=>e.code==='SOURCE_READ_FAILED');
});

test('validation rejects unsupported selectors, missing sources, wrong domains and unvalidated history',t=>{
 const s=make(t);let reads=0;t.mock.method(s,'batch',()=>{reads++;return null;});for(const v of [null,{},[],{domain:'unknown',before_snapshot_id:'a',after_snapshot_id:'b'},{domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',patids:['1','1']},{domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',fields:[]},{domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',allow_scope_difference:'yes'},{domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',limit:501}])assert.throws(()=>snapshotChanges(s,v),e=>e.code==='INVALID_QUERY');assert.equal(reads,0);assert.throws(()=>read(s),e=>e.code==='NO_SNAPSHOT');
 const u=new Store(':memory:');t.after(()=>u.close());seed(u,'a',[],{filters:{report:'medication-history'}});seed(u,'b',[],{filters:{report:'medication-history'}});assert.throws(()=>read(u,{domain:'medications'}),e=>e.code==='SOURCE_UNVALIDATED');assert.throws(()=>read(u),e=>e.code==='NO_SNAPSHOT');
});

test('source age, direction and read-only evidence survive comparisons',t=>{
 const s=make(t);seed(s,'a',[row()],{generated_at:'2026-10-14T00:00:00Z'});seed(s,'b',[row('00123','Changed')],{generated_at:'2026-10-01T00:00:00Z'});const writes=s.db.prepare('SELECT total_changes() n').get().n,q=read(s);assert.ok(q.review_flags.includes('after_snapshot_older_than_before'));assert.ok(q.review_flags.includes('stale_after_source'));assert.equal(q.sources.before.sha256,'a'.repeat(64));assert.equal(s.db.prepare('SELECT total_changes() n').get().n,writes);
});
test('comparison evidence queries retrieve exact cited rows without crossing patient or snapshot',t=>{
 const s=make(t);seed(s,'a',[row('1','Before'),row('2')]);seed(s,'b',[row('2'),row('1','After')]);const p=read(s).patients[0],before=patientData(s,p.example_queries.before.arguments),after=patientData(s,p.example_queries.after.arguments);assert.equal(before.rows[0].Status,'Before');assert.equal(after.rows[0].Status,'After');assert.deepEqual(before.source_row_numbers,[1]);assert.deepEqual(after.source_row_numbers,[2]);
});

test('pages reuse a complete comparison while request acknowledgement, age and refresh failure stay current',t=>{
 const s=make(t),at=Date.now();t.mock.method(Date,'now',()=>at);seed(s,'a',[row('001'),row('1')],{generated_at:new Date(at-86400000+1000).toISOString()});seed(s,'b',[row('001','Changed'),row('1','Changed')],{filters:{end_date:'2026-10-14'}});
 let scans=0;const prepare=s.db.prepare.bind(s.db);t.mock.method(s.db,'prepare',sql=>{if(sql==='SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY patid')scans++;return prepare(sql);});
 const first=read(s,{allow_scope_difference:true,limit:1});assert.equal(scans,2);first.totals.changed_patients=999;first.patients[0].after_content_examples.push(999);
 s.save({id:'failed-refresh',filters:s.batch('b').filters,state:'failed',message:'Synthetic failed refresh'});
 const next=snapshotChanges(s,first.next_query.arguments);assert.equal(scans,2);assert.equal(next.totals.changed_patients,2);assert.equal(next.patients[0].patid,'1');assert.equal(next.sources.after.last_refresh.state,'failed');assert.ok(next.review_flags.includes('stale_after_source'));
 assert.throws(()=>snapshotChanges(s,{...first.next_query.arguments,allow_scope_difference:false}),e=>e.code==='COMPARISON_SCOPE_MISMATCH');assert.equal(scans,2);
 t.mock.method(Date,'now',()=>at+2000);assert.equal(read(s,{allow_scope_difference:true}).sources.before.stale,true);assert.equal(scans,2);
 assert.deepEqual(read(s,{allow_scope_difference:true,limit:1}).patients[0].after_content_examples,[1]);
});

test('cache binds source direction, field selection and exact patient restrictions and notices raw revisions',t=>{
 const s=make(t);seed(s,'a',[row('001','Before'),row('1','Before')]);seed(s,'b',[row('001','After'),row('1','After')]);
 let scans=0;const prepare=s.db.prepare.bind(s.db);t.mock.method(s.db,'prepare',sql=>{if(sql==='SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY patid')scans++;return prepare(sql);});
 assert.equal(read(s,{fields:['Status','patid'],patids:['1','001']}).totals.changed_patients,2);assert.equal(scans,2);
 assert.equal(read(s,{fields:['patid','Status'],patids:['001','1']}).totals.changed_patients,2);assert.equal(scans,2);
 assert.equal(read(s,{patids:['001']}).patients[0].patid,'001');assert.equal(scans,4);
 assert.equal(read(s,{patids:['1']}).patients[0].patid,'1');assert.equal(scans,6);
 assert.equal(read(s,{before_snapshot_id:'b',after_snapshot_id:'a'}).patients[0].before_rows,1);assert.equal(scans,8);
 s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run(JSON.stringify(row('001','Before')),'b','001');assert.equal(read(s).totals.changed_patients,1);assert.equal(scans,10);
 const b=s.batch('b');b.sha256='b'.repeat(64);s.db.prepare('UPDATE batches SET d=? WHERE id=?').run(JSON.stringify(b),'b');
 assert.throws(()=>read(s),e=>e.code==='ATTACHMENT_DATE_REVIEW_REQUIRED');
 const revised=s.job('b');revised.result.sha256=b.sha256;s.save(revised);
 assert.equal(read(s).sources.after.sha256,b.sha256);assert.equal(scans,12);
});

test('patient-restricted comparisons validate corrupt tail rows and complete source counts before retaining results',t=>{
 const s=make(t);seed(s,'a',[row('001'),row('9')]);seed(s,'b',[row('001','Changed'),row('9')]);
 s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run('broken','b','9');
 assert.throws(()=>read(s,{limit:1,patids:['001']}),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.size,0);
 s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run(JSON.stringify(row('9')),'b','9');assert.equal(read(s,{limit:1,patids:['001']}).totals.changed_patients,1);
 s.db.prepare('DELETE FROM rows WHERE batch=? AND patid=?').run('b','9');assert.throws(()=>read(s,{limit:1,patids:['001']}),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.size,0);
});

test('selected-field cache distinguishes missing from null and empty properties',t=>{
 const s=make(t);seed(s,'a',[row('1'),row('2'),row('3','')]);seed(s,'b',[row('1'),row('2',null),row('3',null)]);
 const r={patid:'1',Program:'Site A'};s.db.prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run(JSON.stringify(r),'a','1');
 assert.equal(read(s,{fields:['Status']}).totals.changed_patients,3);assert.equal(read(s,{fields:['Program']}).totals.changed_patients,0);assert.equal(read(s,{fields:['Status']}).totals.changed_patients,3);
});

test('a source mutation detected during a complete scan fails closed and never publishes mixed revisions',t=>{
 const s=make(t);seed(s,'a',[row('1'),row('2')]);seed(s,'b',[row('1','Changed'),row('2')]);
 let changed=false;const prepare=s.db.prepare.bind(s.db);
 t.mock.method(s.db,'prepare',sql=>{
  const stmt=prepare(sql);if(sql!=='SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY patid')return stmt;
  return {iterate:function*(...args){for(const r of stmt.iterate(...args)){yield r;if(!changed){changed=true;prepare('UPDATE rows SET d=? WHERE batch=? AND patid=?').run(JSON.stringify(row('2','Late revision')),'b','2');}}}};
 });
 assert.throws(()=>read(s,{limit:1}),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.size,0);
 assert.equal(read(s).totals.changed_patients,2);
});

test('a source revision during metadata selection cannot publish rows under an old fingerprint',t=>{
 const s=make(t);seed(s,'a',[row('1')]);seed(s,'b',[row('1','Changed')]);
 let changed=false;const batch=s.batch.bind(s);t.mock.method(s,'batch',id=>{const b=batch(id);if(!changed){changed=true;s.db.prepare('UPDATE batches SET d=? WHERE id=?').run(JSON.stringify({...b,sha256:'c'.repeat(64)}),id);const j=s.job(id);j.result.sha256='c'.repeat(64);s.save(j);}return b;});
 assert.throws(()=>read(s),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.size,0);assert.equal(read(s).sources.before.sha256,'c'.repeat(64));
});
