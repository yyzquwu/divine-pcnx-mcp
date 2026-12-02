import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {Runner,ReportError,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {holdPolicy,expireWaiting,startHoldWatch,settleWorkerHold,MAX_SURFACE_REQUEUES,HOLD_DEFAULTS} from './hold-policy.mjs';

// 0.18.45 workstream A: a request that meets a surface it did not open waits instead of failing, and waits are bounded.
const census={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const tick=()=>new Promise(r=>setImmediate(r));
async function until(fn){for(let i=0;i<500&&!fn();i++)await tick();assert.ok(fn());}
const surface=()=>Object.assign(new ReportError('UNEXPECTED_OPEN_FORM','A PCNX dialog is open on the dedicated page. It was preserved for review; nothing was dismissed.',409),{main_surface:true});
async function fixture(t,{policy={}}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-wait-')),file=path.join(dir,'alerts.jsonl'),s=new Store(':memory:');
  const runner={home:false,runs:0,status:async()=>({state:'ready'}),close:async()=>{},reportReviewResolved:async()=>runner.home};
  const q=new Queue(s,runner,'unused',async()=>({}),{alerts:{file},policy:holdPolicy(policy)});
  t.after(async()=>{q.closing=true;while(q.busy)await tick();s.close();});
  const alerts=async()=>(await readFile(file,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
  return {q,s,runner,alerts};
}
test('policy defaults and bounds',()=>{
  assert.deepEqual(holdPolicy(),{...HOLD_DEFAULTS});assert.deepEqual(HOLD_DEFAULTS,{hold_wait_max_hours:12,worker_hold_window_minutes:30,auto_close_harmless_windows:true,isolate_worker_holds:true});
  assert.deepEqual(holdPolicy({hold_wait_max_hours:72,worker_hold_window_minutes:5,auto_close_harmless_windows:false,isolate_worker_holds:false}),{hold_wait_max_hours:72,worker_hold_window_minutes:5,auto_close_harmless_windows:false,isolate_worker_holds:false});
  for(const bad of [{hold_wait_max_hours:0},{hold_wait_max_hours:73},{hold_wait_max_hours:'12'},{hold_wait_max_hours:1.5},{worker_hold_window_minutes:4},{worker_hold_window_minutes:241},{auto_close_harmless_windows:'false'},{isolate_worker_holds:0}])
    assert.deepEqual(holdPolicy(bad),{...HOLD_DEFAULTS},JSON.stringify(bad));
});
test('a dialog already on the main window: jobs wait under one review hold instead of failing one by one',async t=>{
  const {q,s,runner,alerts}=await fixture(t);
  runner.run=async()=>{runner.runs++;if(!runner.home)throw surface();return {synthetic:true};};
  const jobs=Array.from({length:5},(_,i)=>q.submit({...census,start_date:`2026-10-0${i+1}`}));
  await until(()=>q.paused&&!q.busy);
  assert.equal(runner.runs,1);for(const j of jobs)assert.equal(s.job(j.id).state,'queued');
  const first=s.job(jobs[0].id);assert.equal(first.surface_requeues,1);assert.equal(first.code,undefined);assert.equal(first.failed_step,undefined);assert.match(first.message,/did not open/);
  assert.equal(q.pauseReason,'report_review');assert.equal(q.holdAutoRelease,true);assert.equal(s.queueHold().code,'UNEXPECTED_OPEN_FORM');
  assert.equal((await alerts()).length,1);
  // The watch releases the hold only after two consecutive verified clean-Home checks, and never while one fails.
  const watch=startHoldWatch({queue:q,runner,workers:null,resume:async()=>q.resume({reviewed:true}),pollMs:3600000});t.after(()=>watch.stop());
  await watch.tick();runner.home=true;await watch.tick();runner.home=false;await watch.tick();runner.home=true;await watch.tick();assert.equal(q.paused,true);
  await watch.tick();assert.equal(q.paused,false);assert.equal(watch.state.auto_released,1);
  for(const j of jobs)assert.equal((await q.wait(j.id)).state,'complete');
  const lines=await alerts();assert.deepEqual(lines.map(l=>l.event),['pcnx_hold_started','pcnx_review_cleared']);assert.equal(lines[1].kind,'main_clean_home');
});
test('waiting on a main-window surface is bounded: after the requeue limit the job fails with its own code',async t=>{
  const {q,s,runner}=await fixture(t);runner.run=async()=>{runner.runs++;throw surface();};
  const j=q.submit(census);
  for(let i=0;i<MAX_SURFACE_REQUEUES;i++){await until(()=>q.paused&&!q.busy);assert.equal(s.job(j.id).state,'queued');q.resume({reviewed:true});}
  const done=await q.wait(j.id);assert.equal(done.state,'failed');assert.equal(done.code,'UNEXPECTED_OPEN_FORM');assert.equal(runner.runs,MAX_SURFACE_REQUEUES+1);
  // The next request still waits under the hold rather than failing.
  const next=q.submit({...census,start_date:'2026-10-05'});await until(()=>q.paused&&!q.busy);assert.equal(s.job(next.id).state,'queued');assert.equal(q.holdAutoRelease,true);
});
test('a review hold this connector cannot explain never auto-releases, and a later one cancels an auto-release',async t=>{
  const {q,s,runner}=await fixture(t);runner.home=true;
  runner.run=async()=>{runner.runs++;throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review the owned report date warning.',409);};
  const a=await q.wait(q.submit(census).id);assert.equal(a.state,'failed');assert.equal(q.holdAutoRelease,false);
  const watch=startHoldWatch({queue:q,runner,workers:null,resume:async()=>q.resume({reviewed:true}),pollMs:3600000});t.after(()=>watch.stop());
  for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true);
  q.resume({reviewed:true});q.startHold('report_review',{code:'UNEXPECTED_OPEN_FORM',job:a,autoRelease:true});assert.equal(q.holdAutoRelease,true);
  q.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:a});assert.equal(q.holdAutoRelease,false);
  for(let i=0;i<4;i++)await watch.tick();assert.equal(q.paused,true);assert.equal(s.queueHold().code,'UNEXPECTED_OPEN_FORM');
});
test('a worker cluster releases after every retained page closes and the main Home is verified',async t=>{
  const {q,s,runner}=await fixture(t,{policy:{auto_close_harmless_windows:false}});
  let opened=0;runner.page={isClosed:()=>true};
  runner.restoreClosedReviewHome=async current=>{assert.ok(current());opened++;runner.page={isClosed:()=>false};};
  const workers=q.workers=new BrowserWorkers(runner,4);
  const add=id=>{
    let closed=false;const page={isClosed:()=>closed},ctx={pages:()=>closed?[]:[page]};
    workers.keep(id,{page,ctx,workerTeardownHome:async()=>false,close:async()=>assert.ok(closed)},'startup_surface');
    return ()=>{closed=true;};
  };
  const first=add('first'),second=add('second');
  const j=id=>({id,filters:census,state:'failed',attempts:1,code:'WORKER_REVIEW_REQUIRED'});
  const error=new ReportError('WORKER_REVIEW_REQUIRED','Synthetic worker hold.',409);
  await settleWorkerHold(q,j('first'),'first',error);
  await settleWorkerHold(q,j('second'),'second',error);
  assert.equal(s.queueHold().job_id,'second');
  const watch=startHoldWatch({queue:q,runner,workers,resume:async()=>q.resume({reviewed:true}),pollMs:3600000});
  t.after(()=>watch.stop());
  runner.home=true;first();await watch.tick();await watch.tick();
  assert.equal(q.paused,true);assert.ok(workers.held.has('second'));
  assert.equal(opened,0);
  second();runner.home=false;await watch.tick();assert.equal(q.paused,true);
  assert.equal(opened,1);
  runner.home=true;await watch.tick();assert.equal(q.paused,true);await watch.tick();
  assert.equal(workers.held.size,0);assert.equal(q.paused,false);assert.equal(watch.state.auto_released,1);
  assert.equal(s.job('second').state,'failed');assert.equal(s.job('second').attempts,1);
});
test('sign-in waits keep their state names and expire after the bound; unblocked work never expires',async t=>{
  const {q,s,runner}=await fixture(t,{policy:{hold_wait_max_hours:2}});
  runner.run=async()=>{throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);};
  const waiting=await q.wait(q.submit(census).id);assert.equal(waiting.state,'waiting_sign_in');assert.equal(q.pauseReason,'sign_in');
  const queued=q.submit({...census,start_date:'2026-10-02'});assert.equal(queued.state,'queued');
  const now=Date.parse(waiting.hold_since);
  assert.deepEqual(expireWaiting(q,{now:now+2*3600000-1000}),[]);
  const expired=expireWaiting(q,{now:now+2*3600000+60000});assert.deepEqual(expired.sort(),[waiting.id,queued.id].sort());
  for(const id of expired){const j=s.job(id);assert.equal(j.state,'failed');assert.equal(j.code,'HOLD_WAIT_EXPIRED');assert.match(j.message,/2 hours/);assert.match(j.message,id===waiting.id?/had started before the wait/:/Nothing was opened/);}
  assert.equal(q.holdStats.expired,2);
  // Not paused, not waiting and not deferred: never expired, however old.
  let release;q.resume();runner.run=()=>new Promise(r=>{release=r;});const busy=q.submit({...census,start_date:'2026-10-03'});await until(()=>q.active.size===1&&!!release);
  const old=q.submit({...census,start_date:'2026-10-04'});assert.deepEqual(expireWaiting(q,{now:Date.now()+100*3600000}),[]);assert.equal(s.job(old.id).state,'queued');
  runner.run=async()=>({});release({});await q.wait(busy.id);await q.wait(old.id);
});
test('a real main-window dialog is tagged as a main surface before an export opens anything; a worker\'s own page is not',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  const ctx=await browser.newContext();await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?"><div role="dialog">Synthetic main dialog</div>'}));
  const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-wait-real-')),r=new Runner(dir,{});Object.assign(r,{ctx,page,browser,headless:false,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:false}}});
  let opened=0;const open=r.open.bind(r);r.open=async o=>{opened++;return open(o);};
  await assert.rejects(r.run(census,'main',()=>{}),e=>e.code==='UNEXPECTED_OPEN_FORM'&&e.main_surface===true);assert.equal(opened,1);
  assert.equal(await page.locator('[role="dialog"]').count(),1);
  r.preserveTaskReview=true;await assert.rejects(r.run(census,'worker',()=>{}),e=>e.code==='UNEXPECTED_OPEN_FORM'&&e.main_surface===undefined);
});
