import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';

const filters={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL']};
function fixture(t,runner){
 const store=new Store(':memory:'),queue=new Queue(store,runner,'unused');t.after(()=>{queue.closing=true;store.close();});return queue;
}

test('saved-session restoration can run without saved-password auto sign-in',async t=>{
 let called=0,legacy=0;const q=fixture(t,{status:async()=>({state:'closed'}),canConnect:async()=>true,canAutoSignIn:async()=>{legacy++;return false;}});
 q.documents=async()=>{called++;return {synthetic:true};};const j=q.submit(filters),done=await q.wait(j.id);
 assert.equal(done.state,'complete');assert.equal(called,1);assert.equal(legacy,0);
});

test('a failed session restore pauses once and resumes the same job only after explicit connection',async t=>{
 let called=0,signed=false;const q=fixture(t,{status:async()=>({state:signed?'ready':'closed'}),canConnect:async()=>true});
 q.documents=async()=>{called++;if(!signed)throw new ReportError('SIGN_IN_REQUIRED','Synthetic verification required',409);return {synthetic:true};};
 const first=q.submit(filters),waiting=await q.wait(first.id);assert.equal(waiting.state,'waiting_sign_in');assert.equal(waiting.attempts,1);assert.equal(q.paused,true);
 const next=q.submit({...filters,query:'SECOND SYNTHETIC'});await q.pump();assert.equal(called,1);assert.equal(q.store.job(next.id).state,'queued');
 signed=true;q.resume();assert.equal((await q.wait(first.id)).state,'complete');assert.equal((await q.wait(next.id)).state,'complete');assert.equal(called,3);
});

test('explicit session capability denial never falls back to password login',async t=>{
 let calls=0;const q=fixture(t,{status:async()=>({state:'closed'}),canConnect:async()=>false,canAutoSignIn:async()=>{calls++;return true;}});
 q.documents=async()=>{calls++;};assert.equal((await q.wait(q.submit(filters).id)).state,'waiting_sign_in');assert.equal(calls,0);
});

test('legacy runners retain the existing canAutoSignIn queue contract',async t=>{
 const q=fixture(t,{status:async()=>({state:'closed'}),canAutoSignIn:async()=>true});q.documents=async()=>({synthetic:true});assert.equal((await q.wait(q.submit(filters).id)).state,'complete');
});

test('restart preserves authentication pause without attempting repeated restoration',async t=>{
 const store=new Store(':memory:');let calls=0;store.save({id:'synthetic-waiting',state:'waiting_sign_in',filters,attempts:1});
 const q=new Queue(store,{status:async()=>{calls++;return {state:'closed'};},canConnect:async()=>true},'unused');t.after(()=>{q.closing=true;store.close();});
 const next=q.submit({...filters,query:'SECOND SYNTHETIC'});await q.pump();assert.equal(q.paused,true);assert.equal(calls,0);assert.equal(store.job(next.id).state,'queued');
});
