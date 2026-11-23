import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, sharedFixture } from './billing-fixture.mjs';
import { acquireBillingPage, readBillingSurface, verifyBillingRouting } from './billing-session.mjs';
import { exportBilling, billingFilters } from './billing-export.mjs';
import { Queue } from './queue.mjs';
import { Store } from './store.mjs';

const req = () => billingFilters({ report:'eob-summary',start_date:'2026-07-01',end_date:'2026-10-22' },'2026-10-23');

test('billing isolated authentication failure closes its context and never reads credentials or uses the anchor', async t => {
  const f=await fixture(t,{pageHook:async p=>p.on('domcontentloaded',()=>p.evaluate(()=>document.body.innerHTML='<input type="password">').catch(()=>{}))});
  await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:30000}),e=>e.code==='SIGN_IN_REQUIRED');
  assert.deepEqual(f.loads,['session']);assert.equal(f.tasks.length,1);await f.clean();
});

// 0.18.0: exportBilling runs on the shared session (billing-export.test.mjs). The isolated-only live-path tests (malformed snapshot
// or failed launch, pre-Process sign-in as a terminal review hold, server hold disabling automatic recovery) were removed with that
// behavior; the two safeguards below are kept on the shared fixture.
test('billing native alert during Process closes the owned page without accepting or dismissing the alert',async t=>{
  let prompts=0;const f=await sharedFixture(t,{runHook:"alert('Synthetic server timeout')",pageHook:async p=>p.on('dialog',()=>prompts++)});
  let err;await assert.rejects(exportBilling(f.r,req(),'native'),e=>(err=e,e.code==='REPORT_DATE_REVIEW_REQUIRED'));
  assert.equal(prompts,1);assert.notEqual(err.process_started,true);assert.equal(err.process_outcome_unknown,true);await f.clean();
});

test('the next owned Home after an unanswered export detects a synthetic server lock; nothing is typed',async t=>{
  const f=await sharedFixture(t,{perPass:n=>n>1?{homeExtra:'<div role="dialog">Previous server form remains locked</div>'}:{}});
  assert.equal((await exportBilling(f.r,req(),'first')).file_count,1);
  await assert.rejects(exportBilling(f.r,req(),'second'),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&e.review_required);
  assert.equal(f.processed.length,1);assert.equal(f.tasks.length,2);assert.equal(f.closed[1].typed,0);await f.clean();
});

test('older persisted billing waiting_sign_in rows cannot trigger shared automatic recovery or Process replay',()=>{
  const store=new Store(':memory:');
  try{
    store.save({id:'old-billing',state:'waiting_sign_in',filters:req(),attempts:1,process_started:true});
    const q=new Queue(store,{},'unused');q.closing=true;
    assert.equal(store.job('old-billing').state,'failed');assert.equal(q.pauseReason,'report_review');
    q.resume({reviewed:true});assert.equal(store.job('old-billing').state,'failed');assert.equal(store.job('old-billing').attempts,1);
  }finally{store.close();}
});

// Pure controls for the narrow navigation read. No interaction method is exposed by the page double.
const surfaceRead=ops=>{
  let clock=0,calls=0,closed=false;const budgets=[],pauses=[];
  const page={isClosed:()=>closed,evaluate:(fn,args)=>{calls++;assert.equal(fn.name,'authSurface');assert.equal(Object.hasOwn(args,'action'),false);return ops.shift()();}};
  const options={deadline:20000,until:15000,now:()=>clock,check:()=>{},progress:()=>false,read:async(p,ms)=>{budgets.push(ms);return p;},pause:async ms=>{pauses.push(ms);await Promise.resolve();clock+=ms;}};
  return {page,options,budgets,pauses,run:()=>readBillingSurface(page,options),clock:n=>{clock=n;},close:()=>{closed=true;},calls:()=>calls};
};
test('billing surface navigation retry uses a single diminishing step budget without actions',async()=>{
  const expected={review:false,waiting:false,reason:null},f=surfaceRead([()=>{f.clock(100);throw Error('Execution context was destroyed');},()=>{f.clock(200);throw Error('Cannot find context');},()=>expected]);
  assert.equal(await f.run(),expected);assert.equal(f.calls(),3);assert.deepEqual(f.pauses,[50,50]);assert.deepEqual(f.budgets,[10000,9900,9850,9800,9750]);
});
test('billing surface unrelated read error keeps original identity and is never retried',async()=>{
  const error=Error('Synthetic unrelated read failure'),f=surfaceRead([()=>{throw error;}]);await assert.rejects(f.run(),e=>e===error);assert.equal(f.calls(),1);assert.deepEqual(f.pauses,[]);
});
for(const reason of ['home_review','verification'])test('billing surface fresh '+reason+' result is retained after navigation',async()=>{
  const expected={review:reason==='home_review',waiting:false,reason},f=surfaceRead([()=>{throw Error('Execution context was destroyed');},()=>expected]);assert.equal(await f.run(),expected);assert.equal(f.calls(),2);
});
test('billing surface navigation retry refuses a closed primary page',async()=>{
  const f=surfaceRead([()=>{f.close();throw Error('Execution context was destroyed');}]);await assert.rejects(f.run(),e=>e.authReason==='task_closed');assert.equal(f.calls(),1);assert.deepEqual(f.pauses,[]);
});
for(const label of ['credential latch','ownership or lifetime revocation'])test('billing surface retry rechecks '+label,async()=>{
  let failed=false;const error=Error(label),f=surfaceRead([()=>{failed=true;throw Error('Execution context was destroyed');}]);f.options.check=()=>{if(failed)throw error;};await assert.rejects(f.run(),e=>e===error);assert.equal(f.calls(),1);assert.deepEqual(f.pauses,[]);
});
test('billing surface successful read cannot outlive a concurrent revocation',async()=>{
  let failed=false;const error=Error('Synthetic revoked'),f=surfaceRead([()=>{failed=true;return {review:false,waiting:false};}]);f.options.check=()=>{if(failed)throw error;};await assert.rejects(f.run(),e=>e===error);assert.equal(f.calls(),1);
});
test('billing surface navigation retries never reset the original step deadline',async()=>{
  const f=surfaceRead([()=>{f.clock(10000);throw Error('Execution context was destroyed');}]);await assert.rejects(f.run(),e=>e.authReason==='step_timeout');assert.equal(f.calls(),1);assert.deepEqual(f.pauses,[]);
});
test('billing surface AUTH and job bounds win before another read or stale success',async()=>{
  for(const [deadline,until,reason]of [[20,30,'job_timeout'],[30,20,'timeout'],[20,20,'job_timeout']]){
    const f=surfaceRead([()=>{f.clock(20);return {review:false,waiting:false};}]);Object.assign(f.options,{deadline,until});await assert.rejects(f.run(),e=>e.authReason===reason);assert.equal(f.calls(),1);assert.equal(f.budgets[0],20);
  }
});

// Execute the same verification boundary used by acquireBillingPage; no UI actions exist in these doubles.
for(const reason of ['credentials','verification'])test('billing terminal '+reason+' survives a local-login Home veto without a Home read',async()=>{
 let clears=0,homes=0;const auth={authRoutingReady:false,authPending:reason==='verification',authReason:reason,authMessage:'Isolated sign-in stopped: '+reason};
 await assert.rejects(verifyBillingRouting(auth,{clear:async()=>{clears++;return false;},home:async()=>{homes++;return true;}}),e=>e.code==='SIGN_IN_REQUIRED'&&e.authReason===reason);
 assert.equal(clears,0);assert.equal(homes,0);
});
test('billing pending or rejected routing cannot query Home even when a stale ready flag is true',async()=>{
 for(const auth of [{authRoutingReady:true,authPending:true,authReason:'verification'},{authRoutingReady:true,authMessage:'rejected the saved login',authReason:'rejected'}]){let calls=0;const forbidden=async()=>{calls++;return true;};await assert.rejects(verifyBillingRouting(auth,{clear:forbidden,home:forbidden}),e=>e.code==='SIGN_IN_REQUIRED'&&e.authReason===auth.authReason);assert.equal(calls,0);}
});
test('billing successful routing with local-login or review veto never calls the Home authenticator',async()=>{
 const calls=[];await assert.rejects(verifyBillingRouting({authRoutingReady:true,authReason:'authenticated'},{clear:async()=>{calls.push('clear');return false;},home:async()=>{calls.push('home');return true;}}),e=>e.code==='BILLING_HOME_REVIEW_REQUIRED'&&e.authReason==='home_review');assert.deepEqual(calls,['clear']);
});
test('billing fresh clear rejection preserves its error identity and prevents Home verification',async()=>{
 const err=Error('SYNTHETIC_CLEAR_REVOKED');let homes=0;await assert.rejects(verifyBillingRouting({authRoutingReady:true},{clear:async()=>{throw err;},home:async()=>{homes++;return true;}}),e=>e===err);assert.equal(homes,0);
});
test('billing successful routing awaits fresh clear before the Home predicate',async()=>{
 const calls=[];await verifyBillingRouting({authRoutingReady:true},{clear:async()=>{calls.push('clear-start');await Promise.resolve();calls.push('clear-end');return true;},home:async()=>{calls.push('home');return true;}});assert.deepEqual(calls,['clear-start','clear-end','home']);
});
