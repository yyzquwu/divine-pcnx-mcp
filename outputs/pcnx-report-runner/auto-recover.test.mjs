import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createTestServer as createServer} from './test-vault.mjs';
import {ReportError} from './report.mjs';

const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const fast={autoRecoverDelays:[20,20,20],autoRecoverPollMs:10};
const until=async(fn,ms=3000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,10));}return false;};
const status=app=>fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}}).then(r=>r.json());

// Synthetic runner: the first export finds PCNX locked; connect() plays the saved-login sign-in.
function lockedRunner({connect=async()=>({state:'ready'}),canConnect=true,authPending=false}={}){
  const r={runs:0,connects:0,authPending,authMessage:'',signedIn:false,
    status:async()=>({state:r.signedIn?'ready':'sign_in_required'}),close:async()=>{},canConnect:async()=>canConnect,
    run:async()=>{r.runs++;if(!r.signedIn)throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);return {synthetic:true};},
    connect:async o=>{r.connects++;assert.deepEqual(o,{interactive:false});const s=await connect(r);if(s.state==='ready')r.signedIn=true;return s;}};
  return r;
}

async function serve(runner,opts=fast){
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-recover-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:'',...opts});
  return {app,done:async()=>{await app.close();await rm(stateDir,{recursive:true,force:true});}};
}

test('a sign-in hold recovers on its own with the saved login and the waiting export completes',async()=>{
  const runner=lockedRunner(),{app,done}=await serve(runner);
  try{
    const id=app.queue.submit(filters).id;
    assert.ok(await until(()=>app.store.first(['waiting_sign_in'])));
    assert.ok(await until(()=>app.store.job(id)?.state==='complete'),'held export should resume and complete');
    assert.equal(runner.connects,1);assert.equal(app.queue.paused,false);assert.equal((await status(app)).hold,null);
  }finally{await done();}
});

test('pending Microsoft verification is never auto-answered or retried; recovery waits and keeps watching',async()=>{
  const runner=lockedRunner({authPending:true}),{app,done}=await serve(runner);
  try{
    app.queue.submit(filters);
    assert.ok(await until(async()=>(await status(app)).hold?.auto_recovery?.waiting==='verification_required'));
    await new Promise(r=>setTimeout(r,150));
    const hold=(await status(app)).hold;
    assert.match(hold.next_step,/verification prompt/i);
    assert.equal(runner.connects,0);assert.equal(app.queue.paused,true);assert.equal(hold.auto_recovery.stopped,null,'never stopped');assert.equal(hold.auto_recovery.next_at,null);
  }finally{await done();}
});

test('a rejected saved login is never retried (no password retry); recovery waits without stopping',async()=>{
  const runner=lockedRunner({connect:async r=>{r.authMessage='Microsoft rejected the saved login. Update it using Configure-Login.ps1; no automatic retry was made.';return {state:'sign_in_required'};}});
  const {app,done}=await serve(runner);
  try{
    app.queue.submit(filters);
    assert.ok(await until(async()=>(await status(app)).hold?.auto_recovery?.waiting==='saved_login_rejected'));
    await new Promise(r=>setTimeout(r,150));assert.equal(runner.connects,1);assert.equal((await status(app)).hold.auto_recovery.stopped,null);
  }finally{await done();}
});

test('attempts are never exhausted: recovery keeps retrying past the per-hold delay list and the hold stays visible',async()=>{
  const runner=lockedRunner({connect:async()=>({state:'sign_in_required'})}),{app,done}=await serve(runner,{autoRecoverDelays:[10,10],autoRecoverPollMs:5,autoRecoverHourly:100});
  try{
    app.queue.submit(filters);
    assert.ok(await until(()=>runner.connects>=5),'more attempts than autoRecoverDelays has entries');
    const hold=(await status(app)).hold;assert.equal(hold.reason,'sign_in');assert.equal(hold.auto_recovery.stopped,null);assert.ok(hold.auto_recovery.attempts>=5);assert.ok(hold.auto_recovery.next_at);
  }finally{await done();}
});

test('the hourly cap limits attempts within a hold',async()=>{
  const runner=lockedRunner({connect:async()=>({state:'sign_in_required'})}),{app,done}=await serve(runner,{autoRecoverDelays:[5,5,5,5],autoRecoverPollMs:5,autoRecoverHourly:2});
  try{
    app.queue.submit(filters);
    assert.ok(await until(()=>runner.connects===2));
    await new Promise(r=>setTimeout(r,150));assert.equal(runner.connects,2);
    assert.ok((await status(app)).hold.auto_recovery.next_at,'waits for the hourly window instead of stopping');
  }finally{await done();}
});

test('the hourly cap also spans separate holds',async()=>{
  const runner=lockedRunner(),{app,done}=await serve(runner,{...fast,autoRecoverHourly:1});
  try{
    const first=app.queue.submit(filters).id;
    assert.ok(await until(()=>app.store.job(first)?.state==='complete'));assert.equal(runner.connects,1);
    runner.signedIn=false;// PCNX locks again: a second, separate hold
    app.queue.submit({...filters,start_date:'2026-09-01'});
    assert.ok(await until(()=>app.store.first(['waiting_sign_in'])));
    await new Promise(r=>setTimeout(r,200));
    assert.equal(runner.connects,1);assert.ok((await status(app)).hold.auto_recovery.next_at);
  }finally{await done();}
});

// The eligibility check awaits the vault; the connect slot must already be claimed, and nothing may run after shutdown starts.
// The queue's own pre-export check (queue.mjs) passes at once; only the recovery's check, made while the sign-in hold
// exists and the queue is idle, is deferred. So contention below is with recovery alone, not with the queue.
function deferredRunner(){
  const r=lockedRunner();let release;r.gate=new Promise(res=>{release=res;});r.release=()=>release(true);r.checks=0;r.recoveryChecks=0;
  r.canConnect=async()=>{r.checks++;if(r.checks===1)return true;r.recoveryChecks++;return r.gate;};return r;
}

test('Connect PCNX is refused while recovery is checking eligibility, and only one connect runs',async()=>{
  const runner=deferredRunner(),{app,done}=await serve(runner);
  try{
    app.queue.submit(filters);
    assert.ok(await until(()=>runner.recoveryChecks===1));
    assert.ok(app.store.first(['waiting_sign_in']));assert.equal(app.queue.busy,false,'only recovery holds the slot');
    const manual=await fetch(app.base+'/api/session/open',{method:'POST',headers:{'X-PCNX-Token':app.token}});
    assert.equal(manual.status,409);assert.equal((await manual.json()).code,'BUSY');
    runner.release();
    assert.ok(await until(()=>app.store.first(['complete'])));assert.equal(runner.connects,1);
  }finally{runner.release();await done();}
});

test('shutdown during the eligibility check prevents any browser work',async()=>{
  const runner=deferredRunner(),{app,done}=await serve(runner);
  let closed=false;
  try{
    app.queue.submit(filters);
    assert.ok(await until(()=>runner.recoveryChecks===1));
    assert.ok(app.store.first(['waiting_sign_in']));assert.equal(app.queue.busy,false,'only recovery holds the slot');
    const closing=app.close().then(()=>{closed=true;});
    await new Promise(r=>setTimeout(r,50));assert.equal(closed,false,'close waits for the claimed slot');
    runner.release();await closing;
    assert.equal(runner.connects,0);
  }finally{runner.release();app.close=async()=>{};await done();}
});

test('no saved login means no automatic attempt; recovery waits and re-checks',async()=>{
  const runner=lockedRunner({canConnect:false}),{app,done}=await serve(runner);
  try{
    app.queue.submit(filters);
    assert.ok(await until(async()=>(await status(app)).hold?.auto_recovery?.waiting==='no_saved_login'));
    assert.equal(runner.connects,0);
    runner.canConnect=async()=>true;// a saved session appears later: recovery proceeds by itself
    assert.ok(await until(()=>app.store.first(['complete'])));assert.equal(runner.connects,1);
  }finally{await done();}
});

test('a report-date hold is never auto-recovered',async()=>{
  let runs=0;
  const runner={status:async()=>({state:'ready'}),close:async()=>{},canConnect:async()=>true,reportReviewResolved:async()=>false,connects:0,
    connect:async()=>{runner.connects++;return {state:'ready'};},
    run:async()=>{runs++;throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review the owned report date warning.',409);}};
  const {app,done}=await serve(runner);
  try{
    await app.queue.wait(app.queue.submit(filters).id);assert.equal(app.queue.pauseReason,'report_review');
    await new Promise(r=>setTimeout(r,150));
    assert.equal(runner.connects,0);assert.equal((await status(app)).hold.auto_recovery,undefined);
  }finally{await done();}
});
