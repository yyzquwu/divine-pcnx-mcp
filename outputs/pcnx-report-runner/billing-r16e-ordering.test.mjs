import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import dgram from 'node:dgram';
import {Queue} from './queue.mjs';
import {verifyBillingWebRTC,startupDeadlineMiss,STARTUP_VERIFY_MS} from './billing-webrtc.mjs';

// Exhaustive reachable orderings: setup is serial and stops at the first missed
// step; the two dispatched realms are concurrent, so enumerate their full product.
// Unreachable suffixes cannot dispatch after expiry. Every setup await is covered.
const outcomes=['true','false','error','never'],times=['before','deadline-before-close','during-close','after-close'];
const choices=outcomes.flatMap(outcome=>times.map(timing=>({outcome,timing})));
const cleanup=['clean','close-error','close-never','udp-error','udp-bytes','udp-close-error','udp-close-late-error','udp-close-never'];
const steps=['context','page','content','element','frame'];
const scenarios=[...steps.flatMap(step=>choices.map(a=>({step,a}))),...choices.flatMap(a=>choices.map(b=>({step:'realms',a,b})))];
const results=new Map();

async function run(s,mode){
  const original={setTimeout,clearTimeout,create:dgram.createSocket};
  let now=0,id=0,done=false,error,closing=false,closed=false,created=false,udpClosed=false,dispatches=0;
  const timers=new Map(),hooks={deadline:[],during:[],after:[]},observed=[];
  globalThis.setTimeout=(fn,ms=0)=>{const key=++id;timers.set(key,{at:now+ms,fn,ms});return key;};
  globalThis.clearTimeout=key=>timers.delete(key);
  const fire=key=>{for(const fn of hooks[key].splice(0))fn();};
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const complete=(name,c,value)=>new Promise((resolve,reject)=>{
    const finish=()=>{observed.push({name,...c,now,closing,closed});c.outcome==='error'?reject(Object.assign(Error('SYNTHETIC'),{name:'TimeoutError',code:'EGRESS_DENIED',startupDeadlineMiss:true})):resolve(c.outcome==='true'?value:false);};
    if(c.outcome==='never')return;
    if(c.timing==='before')setTimeout(finish,1);
    else hooks[c.timing==='deadline-before-close'?'deadline':c.timing==='during-close'?'during':'after'].push(finish);
  });
  const ready={outcome:'true',timing:'before'};
  const op=(name,value)=>complete(name,s.step===name?s.a:ready,value);
  const udp=new EventEmitter();udp.bind=(_p,_h,cb)=>cb();udp.address=()=>({port:12345});
  udp.close=cb=>{udpClosed=true;if(mode==='udp-close-never')return;if(mode==='udp-bytes')udp.emit('message',Buffer.alloc(1));if(mode==='udp-error'||mode==='udp-close-late-error')udp.emit('error',Error('SYNTHETIC'));if(mode==='udp-close-error')throw Error('SYNTHETIC');cb();};
  dgram.createSocket=()=>udp;
  const realm=name=>{dispatches++;return complete(name,s.step==='realms'?(name==='normal'?s.a:s.b):ready,true);};
  const ctx={close:async()=>{
    closing=true;fire('during');
    if(mode==='close-never')return new Promise(()=>{});
    await wait(20);closed=true;fire('after');
    if(mode==='close-error')throw Error('SYNTHETIC');
  },newPage:()=>op('page',{setContent:()=>op('content',undefined),locator:()=>({elementHandle:()=>op('element',{contentFrame:()=>op('frame',{evaluate:()=>realm('opaque')})})}),evaluate:()=>realm('normal')})};
  const browser={newContext:async()=>{const value=await op('context',ctx);created=!!value;return value;}};
  try{
    verifyBillingWebRTC(browser).then(()=>{done=true;},e=>{error=e;done=true;});
    // Drain microtasks between each timer, including the deadline/close boundary.
    for(let n=0;n<100&&!done;n++){
      for(let i=0;i<40;i++)await Promise.resolve();
      if(done)break;
      const next=[...timers].sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];
      assert.ok(next,'verifier must terminate even for never-settling operations');
      now=next[1].at;timers.delete(next[0]);next[1].fn();
      if(next[1].ms===STARTUP_VERIFY_MS)fire('deadline');
    }
    assert.equal(done,true);assert.equal(udpClosed,true);
    const timely=s.step==='realms'?[s.a,s.b].every(c=>c.outcome==='true'&&c.timing==='before'):s.a.outcome==='true'&&s.a.timing==='before';
    const retry=false;
    const success=timely&&mode==='clean';
    assert.equal(!error,success,JSON.stringify({s,mode,observed}));
    assert.equal(startupDeadlineMiss(error),retry,JSON.stringify({s,mode,observed}));
    if(retry){assert.equal(dispatches,0);assert.equal(closed,true);}
    if(s.step!=='realms'&&s.a.timing!=='before')assert.equal(dispatches,0);
    if(created&&mode!=='close-never')assert.equal(closed,true);
    if(error){
      assert.equal(error.code,'EGRESS_DENIED');assert.equal(error.egressFailure,'policy_unverified');
      // Exercise the production Queue terminal hold path for every rejecting
      // ordering. The native regressions separately verify Windows Job teardown.
      const job={id:'synthetic',state:'queued',filters:{report:'billing-auth-probe',format:'json'},attempts:0,created_at:new Date().toISOString()};let hold=false;
      const store={jobs:states=>states.includes(job.state)?[job]:[],count:states=>states.includes(job.state)?1:0,save:j=>Object.assign(job,j),queueReview:value=>value===undefined?hold:(hold=value)};
      const q=new Queue(store,{},'.');q.billing=async()=>{throw error;};await q.pump();
      assert.equal(job.state,'failed');assert.equal(q.paused,true);assert.equal(hold,true);assert.equal(job.attempts,1);q.closing=true;
    }
    results.set(JSON.stringify([s,mode]),{success:!error,retry:startupDeadlineMiss(error),held:!!error});
  }finally{globalThis.setTimeout=original.setTimeout;globalThis.clearTimeout=original.clearTimeout;dgram.createSocket=original.create;}
}

for(const s of scenarios)for(const c of cleanup)test('r16e ordering '+JSON.stringify(s)+' '+c,()=>run(s,c));
test('r16e ordering enumeration is complete',()=>{
  assert.equal(choices.length,16);assert.equal(scenarios.length,336);assert.equal(scenarios.length*cleanup.length,2688);
  assert.equal(new Set(scenarios.map(s=>JSON.stringify(s))).size,336);
});
test('r16e exhaustive Cartesian creation/setup/two-realm outcomes and cleanup',()=>{
  let checked=0;
  const timely=c=>c.outcome==='true'&&c.timing==='before';
  for(const context of choices)for(const setup of choices)for(const normal of choices)for(const opaque of choices)for(const mode of cleanup){
    // Serial suffixes are unreachable after the first non-timely setup result.
    // Check every Cartesian tuple against an executed representative, rather
    // than silently dropping the 16^4 combinations with unreachable suffixes.
    const first=!timely(context)?{step:'context',a:context}:!timely(setup)?{step:'content',a:setup}:{step:'realms',a:normal,b:opaque};
    const actual=results.get(JSON.stringify([first,mode]));assert.ok(actual);
    const success=[context,setup,normal,opaque].every(timely)&&mode==='clean';
    const pending=!timely(context)?context:!timely(setup)?setup:null;
    const retry=false;
    assert.deepEqual(actual,{success,retry,held:!success});checked++;
  }
  assert.equal(checked,524288);
});
