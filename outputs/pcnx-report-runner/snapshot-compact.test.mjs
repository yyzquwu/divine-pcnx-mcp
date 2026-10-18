import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from './store.mjs';
import {patientSnapshots} from './document-store.mjs';
const fixture=t=>{t.mock.method(Date,'now',()=>Date.parse('2026-10-15T12:00:00Z'));const s=new Store(':memory:');t.after(()=>s.close());return s;};
const seed=(s,id,coverage,action='index')=>s.save({id:randomUUID(),state:'complete',filters:{report:'patient-documents',action,patid:id,programs:['ALL']},result:{identity:{patid:id,name:'SYNTHETIC EXAMPLE'},generated_at:'2026-10-15T11:00:00Z',coverage,records:1}});
function expand(q){const r=structuredClone(q),rows=r.patients?r.patients.flatMap(p=>Object.values(p.actions).flatMap(a=>{if(a.next_query)delete a.next_query.arguments.compact;return a.snapshots;})):r.snapshots;for(const s of rows)if(s.coverage_ref!==undefined){assert.ok(Object.hasOwn(r.coverage_profiles,s.coverage_ref));s.coverage=r.coverage_profiles[s.coverage_ref];delete s.coverage_ref;}for(const k of ['coverage_encoding','coverage_profiles','coverage_reference_note'])delete r[k];return r;}
test('compact bulk coverage expands exactly, preserves different scopes and reduces repeated output',t=>{
 const s=fixture(t),same={all_visible_category_pages_captured:true,longitudinal_completeness:false,scope:'All Episodes',limitations:Array(12).fill('Synthetic coverage limitation retained exactly.')},different={...same,all_visible_category_pages_captured:false,scope:'Selected episode'};
 for(let i=1;i<=20;i++){seed(s,String(i),same);seed(s,String(i),i%2?same:different,'loc');}
 const args={patids:Array.from({length:20},(_,i)=>String(i+1)),actions:['index','loc']},a=patientSnapshots(s,args),b=patientSnapshots(s,{...args,compact:true});assert.deepEqual(expand(b),a);assert.equal(Object.keys(b.coverage_profiles).length,2);assert.ok(Buffer.byteLength(JSON.stringify(b))<Buffer.byteLength(JSON.stringify(a))*0.7);assert.equal(a.coverage_profiles,undefined);assert.equal(a.patients[0].actions.index.snapshots[0].coverage_ref,undefined);assert.equal(b.source_hashes_checked,false);
});
test('single paging, undefined/null coverage and preflight retain their original evidence',t=>{
 const s=fixture(t);for(const value of [undefined,null,{scope:'All Episodes'},{scope:'Episode 2'},{scope:'All Episodes'}])seed(s,'123',value);
 for(const args of [{patid:'123',limit:100},{patid:'123',offset:1,limit:2,max_age_minutes:60},{patids:['123','999'],actions:['index'],snapshots_per_action:3,max_age_minutes:0}]){const a=patientSnapshots(s,args),b=patientSnapshots(s,{...args,compact:true});assert.deepEqual(expand(b),a);assert.deepEqual(patientSnapshots(s,{...args,compact:false}),a);}
 const q=patientSnapshots(s,{patid:'123',limit:100,compact:true});assert.equal(q.snapshots.at(-1).coverage_ref,undefined);assert.equal(q.coverage_profiles[q.snapshots.at(-2).coverage_ref],null);
});
test('bulk continuation retains compact mode and age while references remain response-local',t=>{
 const s=fixture(t);seed(s,'123',{scope:'first'});seed(s,'123',{scope:'second'});const b=patientSnapshots(s,{patids:['123'],actions:['index'],compact:true,max_age_minutes:60}),next=b.patients[0].actions.index.next_query;assert.equal(next.arguments.compact,true);assert.equal(next.arguments.max_age_minutes,60);const q=patientSnapshots(s,next.arguments);assert.equal(q.coverage_profiles[q.snapshots[0].coverage_ref].scope,'first');assert.equal(b.coverage_profiles[b.patients[0].actions.index.snapshots[0].coverage_ref].scope,'second');assert.equal(q.preflight.actions.index.selected_snapshot_id,b.patients[0].actions.index.preflight.selected_snapshot_id);
});
test('compact mode validates before access and does not add queries, writes or source reads',t=>{
 const s=fixture(t);seed(s,'123',{scope:'All Episodes'});const orig=s.stmt.bind(s);let calls=0;t.mock.method(s,'stmt',sql=>{calls++;return orig(sql);});const before=s.db.prepare('SELECT total_changes() n').get().n;patientSnapshots(s,{patids:['123'],actions:['index'],compact:true});assert.equal(calls,1);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,before);for(const compact of [null,0,1,'true',[],{}])assert.throws(()=>patientSnapshots(s,{patids:['123'],compact}),e=>e.code==='INVALID_QUERY');assert.equal(calls,1);
});
