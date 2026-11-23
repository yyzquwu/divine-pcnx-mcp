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
for(const backlog of [false,true])test('a full pool latches the waiting exclusive before later priority arrivals, existing backlog '+backlog,async()=>{
  const s=new Store(':memory:'),status=async()=>({state:'ready'}),order=[];
  const workers={limit:2,acquire:async()=>({status}),release:async()=>true};
  const q=new Queue(s,{status},'unused',null,{workers});q.paused=true;
  const gates=new Map();
  for(const query of ['A','B'])gates.set(query,Promise.withResolvers());
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const until=async f=>{for(let i=0;i<100&&!f();i++)await tick();assert.ok(f());};
  q.documents=async v=>{order.push(v.query);await gates.get(v.query)?.promise;return {};};
  q.billing=async(r,v)=>{order.push(v.report);return {};};
  try{
    q.submit({...f,query:'A'});const b=q.submit({...f,query:'B'});
    q.paused=false;void q.pump();await until(()=>order.length===2);
    if(backlog)q.submit({...f,query:'already queued'});
    const first=q.submit({report:'check-eft',format:'pdf'},0,{priority:'operational'});
    const fresh=q.submit({...f,query:'interactive'}),aged=q.submit({...f,query:'aged'},0,{priority:'backfill'});
    s.save({...aged,created_at:new Date(Date.now()-300001).toISOString()});
    const next=q.submit({report:'eob-summary',format:'pdf'});
    gates.get('B').resolve();await until(()=>!q.active.has(b.id));
    await Promise.all([q.pump(),q.pump(),q.pump()]);
    if(backlog)await until(()=>order.includes('already queued'));
    const prefix=backlog?['A','B','already queued']:['A','B'];
    assert.deepEqual(order,prefix);
    for(const j of [first,fresh,aged,next])assert.equal(s.job(j.id).state,'queued');
    gates.get('A').resolve();await until(()=>!q.busy&&s.job(next.id).state==='complete');
    assert.deepEqual(order,[...prefix,'check-eft','aged','interactive','eob-summary']);
  }finally{
    q.closing=true;for(const g of gates.values())g.resolve();while(q.busy)await tick();s.close();
  }
});
