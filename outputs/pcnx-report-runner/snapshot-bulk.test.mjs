import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from './store.mjs';
import {patientSnapshots} from './document-store.mjs';
const make=t=>{const s=new Store(':memory:');t.after(()=>s.close());return s;};
const seed=(s,patid,action,extra={})=>{const j={id:randomUUID(),state:'complete',filters:{report:'patient-documents',action,patid,programs:['ALL']},result:{identity:{patid,name:'SYNTHETIC EXAMPLE'},generated_at:'2026-10-15T00:00:00Z',source_file:'fictional.json',sha256:'a'.repeat(64),records:7,coverage:{incomplete:true}},...extra};s.save(j);return j;};
test('bulk snapshots match independent single-patient/action inventories and retain bounded metadata',t=>{
 const s=make(t);for(const id of ['1','2'])for(const a of ['index','profile','chart'])for(let i=0;i<5;i++)seed(s,id,a);seed(s,'1','index',{state:'failed'});seed(s,'1','loc',{state:'queued'});
 const q=patientSnapshots(s,{patids:['0001','2','999'],actions:['index','chart','loc'],snapshots_per_action:2});assert.equal(q.patient_count,3);assert.equal(q.source_hashes_checked,false);
 for(const p of q.patients)for(const [a,v] of Object.entries(p.actions)){const one=patientSnapshots(s,{patid:p.patid,action:a,limit:2});assert.equal(v.records,one.records);assert.deepEqual(v.snapshots,one.snapshots);assert.equal(v.next_offset,one.next_offset);if(v.next_query)assert.deepEqual(patientSnapshots(s,v.next_query.arguments).snapshots,patientSnapshots(s,{patid:p.patid,action:a,offset:2,limit:2}).snapshots);}
 assert.equal(q.patients[2].actions.index.state,'empty');assert.match(q.patients[2].actions.index.no_match_note,/does not mean/);assert.equal(q.patients[0].actions.loc.records,0);
});
test('padding-equivalent inputs remain separate and latest insertion is not claimed as clinical date',t=>{
 const s=make(t);seed(s,'1','index');const last=seed(s,'1','index',{result:{identity:{patid:'1',name:'SYNTHETIC EXAMPLE'},generated_at:'2020-01-01',records:0}}),q=patientSnapshots(s,{patids:['1','001'],actions:['index']});assert.deepEqual(q.patients.map(p=>p.requested_patid),['1','001']);assert.deepEqual(q.patients[0].padding_overlap_inputs,['001']);assert.equal(q.patients[1].actions.index.snapshots[0].snapshot_id,last.id);assert.match(q.selection_note,/not newest clinical/);
});
test('all supported actions retain record units, parent references and default action bounds',t=>{
 const s=make(t);const j=seed(s,'1','document');j.filters.index_snapshot_id=randomUUID();j.filters.document_id=j.filters.index_snapshot_id+':2';j.result.pages=3;delete j.result.records;s.save(j);const q=patientSnapshots(s,{patids:['1'],actions:['document','printout','documents','discover']});assert.equal(q.patients[0].actions.document.snapshots[0].records,3);assert.equal(q.patients[0].actions.document.snapshots[0].document_id,j.filters.document_id);assert.deepEqual(patientSnapshots(s,{patids:['1']}).actions,['chart','index','profile','loc']);
});
test('bulk validation precedes database access and rejects mixed single/bulk selectors',t=>{
 const s=make(t),m=t.mock.method(s,'stmt',()=>{throw Error('Read before validation');});for(const v of [{patids:[]},{patids:['1','1']},{patids:[1]},{patids:['1234567890123']},{patids:Array.from({length:51},(_,i)=>String(i))},{patids:['1'],patid:'1'},{patids:['1'],limit:1},{patids:['1'],actions:[]},{patids:['1'],actions:['index','index']},{patids:['1'],actions:['wrong']},{patids:['1'],snapshots_per_action:0},{patids:['1'],snapshots_per_action:1.5},{patids:Array.from({length:50},(_,i)=>String(i)),actions:['chart','index','profile'],snapshots_per_action:3}])assert.throws(()=>patientSnapshots(s,v),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});
test('bulk lookup uses the indexed bounded patient inventory, makes one query and performs no writes',t=>{
 const s=make(t);seed(s,'1','index');for(let i=0;i<30;i++)seed(s,String(100+i),'index');let calls=0,plan;const orig=s.stmt.bind(s);t.mock.method(s,'stmt',sql=>{calls++;plan=s.db.prepare('EXPLAIN QUERY PLAN '+sql).all('1','index',1).map(r=>r.detail).join(' ');return orig(sql);});const n=s.db.prepare('SELECT total_changes() n').get().n;patientSnapshots(s,{patids:['1'],actions:['index']});assert.equal(calls,1);assert.match(plan,/jobs_patient_documents/);assert.doesNotMatch(plan,/SCAN jobs\b/);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,n);
});
test('source errors never become empty inventories',t=>{const s=make(t);t.mock.method(s,'stmt',()=>{throw Error('Synthetic source failure');});assert.throws(()=>patientSnapshots(s,{patids:['1']}),e=>e.code==='SOURCE_READ_FAILED'&&!e.message.includes('Synthetic'));});
