import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from './store.mjs';
import {patientSnapshots} from './document-store.mjs';
const now=Date.parse('2026-10-15T12:00:00.000Z');
const fixture=t=>{t.mock.method(Date,'now',()=>now);const s=new Store(':memory:');t.after(()=>s.close());return s;};
const put=(s,{id='123',action='profile',state='complete',at='2026-10-15T11:30:00.000Z',filters={},result={}}={})=>{const j={id:randomUUID(),state,created_at:at,finished_at:state==='complete'||state==='failed'?at:undefined,filters:{report:'patient-documents',action,patid:id,programs:['ALL'],...filters},...(state==='complete'?{result:{identity:{patid:id?.replace(/^0+(?=\d)/,''),name:'SYNTHETIC EXAMPLE'},generated_at:at,records:1,...result}}:{code:state==='failed'?'SYNTHETIC_FAILURE':undefined})};s.save(j);return j;};
const query=(s,v={})=>patientSnapshots(s,{patids:['123'],actions:['profile'],max_age_minutes:60,...v}).patients[0].actions.profile;
test('preflight retains an older saved capture alongside a later failed request',t=>{
 const s=fixture(t),old=put(s),failed=put(s,{state:'failed',at:'2026-10-15T11:50:00Z'}),r=query(s);assert.equal(r.state,'available');assert.equal(r.snapshots[0].snapshot_id,old.id);assert.equal(r.preflight.latest_direct_id_attempt.id,failed.id);assert.equal(r.preflight.latest_direct_id_attempt.state,'failed');assert.equal(r.preflight.latest_attempt_is_newer_than_selected,true);assert.equal(r.preflight.latest_attempt_has_same_recorded_request,true);assert.equal(r.preflight.source_time_state,'within_requested_age');assert.equal(r.preflight.source_age_minutes,30);assert.equal(r.preflight.source_hash_checked,false);assert.equal(r.preflight.readiness_verified,false);
});
test('pending attempts survive a later failure and retain different episode requests',t=>{
 const s=fixture(t),old=put(s,{action:'loc',filters:{episode:'first'}}),pending=put(s,{action:'loc',state:'waiting_sign_in',filters:{episode:'second'}});put(s,{action:'loc',state:'queued',filters:{episode:'third'}});const failed=put(s,{action:'loc',state:'failed',filters:{episode:'fourth'}}),q=patientSnapshots(s,{patids:['123'],actions:['loc'],max_age_minutes:60}).patients[0].actions.loc.preflight;
 assert.equal(q.selected_snapshot_id,old.id);assert.equal(q.latest_direct_id_attempt.id,failed.id);assert.equal(q.latest_attempt_has_same_recorded_request,false);assert.equal(q.latest_direct_id_attempt.request.episode,'fourth');assert.equal(q.pending_direct_id_attempt_count,2);assert.equal(q.latest_pending_direct_id_attempt.state,'queued');assert.equal(q.latest_pending_direct_id_attempt.request.episode,'third');assert.notEqual(q.latest_pending_direct_id_attempt.id,pending.id);
});
test('source age separates stale, invalid, future, missing and explicitly fresh capture requests',t=>{
 const s=fixture(t);for(const [id,at,state] of [['1','2026-10-15T10:00:00Z','older_than_requested_age'],['2','not a date','unknown_source_time'],['3','2026-10-16T12:00:00Z','future_source_time'],['4','2026-02-30T00:00:00Z','unknown_source_time'],['5','2026-10-15','unknown_source_time']]){put(s,{id,at});assert.equal(query(s,{patids:[id]}).preflight.source_time_state,state);}
 assert.equal(query(s,{patids:['99']}).preflight.source_time_state,'missing');assert.equal(query(s,{patids:['3']}).preflight.source_age_minutes,null);put(s,{id:'6'});assert.equal(query(s,{patids:['6'],max_age_minutes:0}).preflight.source_time_state,'fresh_capture_requested');const j=put(s,{id:'7',result:{generated_at:null}});assert.equal(query(s,{patids:['7']}).preflight.source_time_basis,'job_finished_at');assert.equal(query(s,{patids:['7']}).preflight.source_generated_at,j.finished_at);
});
test('padding remains chart-local, malformed selectors and name-only attempts are excluded',t=>{
 const s=fixture(t);put(s,{id:'00123'});const failed=put(s,{id:'000123',state:'failed'});for(const id of ['',null,123,'123x','0000000000123'])put(s,{id,state:'failed'});put(s,{id:undefined,state:'failed',filters:{patid:undefined,query:'SYNTHETIC EXAMPLE'}});const q=patientSnapshots(s,{patids:['123','00123'],actions:['profile'],max_age_minutes:60});assert.equal(q.patients[0].actions.profile.preflight.latest_direct_id_attempt.id,failed.id);assert.deepEqual(q.patients[0].padding_overlap_inputs,['00123']);assert.deepEqual(q.patients[0].actions.profile.preflight,q.patients[1].actions.profile.preflight);
 put(s,{id:'0'});const zero=put(s,{id:'000',state:'failed'});put(s,{id:'',state:'failed'});assert.equal(query(s,{patids:['0']}).preflight.latest_direct_id_attempt.id,zero.id);
});
test('name-selected completion can be newer than the last direct-ID failure',t=>{
 const s=fixture(t),failed=put(s,{state:'failed'}),saved=put(s,{filters:{patid:undefined,query:'SYNTHETIC EXAMPLE'}}),q=query(s).preflight;assert.equal(q.selected_snapshot_id,saved.id);assert.equal(q.latest_direct_id_attempt.id,failed.id);assert.equal(q.latest_attempt_is_newer_than_selected,false);assert.equal(q.latest_attempt_has_same_recorded_request,false);
});
test('single paging preflight pins the latest capture independently of offset and bulk continuation retains age',t=>{
 const s=fixture(t),first=put(s),last=put(s),q=patientSnapshots(s,{patid:'123',action:'profile',offset:1,limit:1,max_age_minutes:60});assert.equal(q.snapshots[0].snapshot_id,first.id);assert.equal(q.preflight.actions.profile.selected_snapshot_id,last.id);const bulk=query(s);assert.equal(bulk.next_query.arguments.max_age_minutes,60);assert.equal(patientSnapshots(s,bulk.next_query.arguments).preflight.actions.profile.selected_snapshot_id,last.id);assert.equal(patientSnapshots(s,{patid:'123'}).preflight,undefined);
});
test('opt-in preflight uses two bounded indexed queries with no data writes; errors are not absence',t=>{
 const s=fixture(t);put(s);const orig=s.stmt.bind(s);let calls=0;const plans=[];t.mock.method(s,'stmt',sql=>{calls++;const args=calls===1?['123','profile',1]:['123','profile'];plans.push(s.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail).join(' '));return orig(sql);});const n=s.db.prepare('SELECT total_changes() n').get().n;query(s);assert.equal(calls,2);assert.match(plans[1],/jobs_patient_document_requests/);assert.doesNotMatch(plans[1],/SCAN jobs\b/);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,n);
 t.mock.method(s,'stmt',sql=>{if(sql.includes('WITH found'))throw Error('PRIVATE_FAILURE');return orig(sql);});assert.throws(()=>query(s),e=>e.code==='SOURCE_READ_FAILED'&&!e.message.includes('PRIVATE_FAILURE'));
});
test('age validation precedes every single or bulk query',t=>{
 const s=fixture(t),m=t.mock.method(s,'stmt',()=>{throw Error('Unexpected query');});for(const max_age_minutes of [null,-1,1441,0.5,'60',Infinity])for(const v of [{patid:'123'},{patids:['123']}])assert.throws(()=>patientSnapshots(s,{...v,max_age_minutes}),e=>e.code==='INVALID_QUERY');assert.equal(m.mock.callCount(),0);
});
test('a completed needs-selection search is an attempt, never a saved patient capture',t=>{
 const s=fixture(t),j=put(s,{result:{identity:undefined,identity_verified:false,action:'lookup',state:'needs_selection',candidates:[{name:'SYNTHETIC CANDIDATE'}]}}),r=query(s);assert.equal(r.state,'empty');assert.equal(r.records,0);assert.equal(r.preflight.selected_snapshot_id,null);assert.equal(r.preflight.source_time_state,'missing');assert.equal(r.preflight.latest_direct_id_attempt.id,j.id);assert.equal(r.preflight.latest_direct_id_attempt.state,'complete');assert.equal(r.preflight.latest_direct_id_attempt.result_state,'needs_selection');assert.equal(r.preflight.readiness_verified,false);assert.ok(!JSON.stringify(r.preflight).includes('SYNTHETIC CANDIDATE'));
});
