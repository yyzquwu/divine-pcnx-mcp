import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';

const f={report:'patient-documents',action:'lookup',programs:['ALL']};
test('interactive and due work pass new backfill without concurrent browser ownership; aged work is fair',async()=>{
  const store=new Store(':memory:'),order=[];let active=0,max=0;
  const q=new Queue(store,{status:async()=>({state:'ready'})},'unused');q.paused=true;
  q.documents=async v=>{active++;max=Math.max(max,active);order.push(v.query);await new Promise(r=>setTimeout(r,5));active--;return {};};
  try{
    const a=q.submit({...f,query:'backfill'},0,{priority:'backfill'}),b=q.submit({...f,query:'due'},0,{priority:'operational'}),c=q.submit({...f,query:'interactive'});
    q.paused=false;await q.pump();await q.wait(a.id);await q.wait(b.id);await q.wait(c.id);assert.deepEqual(order,['interactive','due','backfill']);assert.equal(max,1);
    q.paused=true;const d=q.submit({...f,query:'aged'},0,{priority:'backfill'});store.save({...d,created_at:new Date(Date.now()-300001).toISOString()});const e=q.submit({...f,query:'new'});q.paused=false;await q.pump();await q.wait(d.id);await q.wait(e.id);assert.deepEqual(order.slice(-2),['aged','new']);
  }finally{q.closing=true;store.close();}
});
test('coalescing promotes queued priority and rejects unknown priorities without new work',()=>{
  const s=new Store(':memory:'),q=new Queue(s,{},'unused');q.paused=true;
  try{const a=q.submit({...f,query:'same'},0,{priority:'backfill'}),b=q.submit({...f,query:'same'});assert.equal(a.id,b.id);assert.equal(s.job(a.id).priority,'interactive');assert.equal(s.jobs().length,1);assert.throws(()=>q.submit(f,0,{priority:'urgent'}),e=>e.code==='INVALID_REQUEST');}finally{q.closing=true;s.close();}
});
