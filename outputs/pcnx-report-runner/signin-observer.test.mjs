import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from './server.mjs';
import {Runner,ReportError,origin} from './report.mjs';
import {chromium} from 'playwright';

const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const until=async fn=>{const end=Date.now()+4000;while(Date.now()<end){if(await fn())return true;await new Promise(r=>setTimeout(r,10));}return false;};
const status=app=>fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}}).then(r=>r.json());
function runner(){
  const r={home:false,ready:false,runs:0,connects:0,finishes:0,authPending:false,authMessage:'',
    status:async()=>({state:r.ready?'ready':'sign_in_required'}),close:async()=>{},canConnect:async()=>true,
    reportReviewResolved:async()=>r.home&&r.ready,
    finishVerification:async()=>{r.finishes++;r.authPending=false;return r.status();},
    connect:async()=>{r.connects++;return r.status();},
    run:async()=>{r.runs++;if(!r.ready)throw new ReportError('SIGN_IN_REQUIRED','synthetic lock',409);return {synthetic:true};}};
  return r;
}
async function serve(t,r,opts={}){
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-observer-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner:r,alertWebhook:'',autoRecoverDelays:[10],autoRecoverPollMs:5,...opts});
  const close=app.close;let closing;app.close=()=>closing??=close();
  app.fixture={stateDir,downloads};
  t.after(async()=>{await app.restarted?.close();await app.close();await rm(stateDir,{recursive:true,force:true});});return app;
}
// 0.18.45 (H): recovery never stops; these states only make it wait (auto_recovery.waiting). 'retrying' replaces the old
// attempts_exhausted end state: the hold keeps retrying, and clean Home still resumes it without a Connect.
for(const reason of ['verification_required','credential_outcome_unknown','saved_login_rejected','no_saved_login','retrying']){
  test(`clean authenticated Home resumes the original job after ${reason}, without another Connect`,async t=>{
    const r=runner();
    if(reason==='verification_required')r.authPending=true;
    if(reason==='credential_outcome_unknown')r.passwordSubmission={at:1};
    if(reason==='saved_login_rejected')r.authMessage='Microsoft rejected the saved login.';
    if(reason==='no_saved_login')r.canConnect=async()=>false;
    const app=await serve(t,r),id=app.queue.submit(filters).id;
    if(reason==='retrying')assert.ok(await until(()=>r.connects>=2));
    else assert.ok(await until(async()=>(await status(app)).hold?.auto_recovery?.waiting===reason));
    assert.equal((await status(app)).hold.auto_recovery.stopped,null);
    const connects=r.connects;r.home=r.ready=true;
    assert.ok(await until(()=>app.store.job(id)?.state==='complete'),'completed verification should resume the same job');
    assert.ok(r.connects<=connects+(reason==='retrying'?1:0));assert.equal(r.finishes,1);assert.equal(app.store.jobs().length,1);assert.equal(app.queue.paused,false);
  });
}
test('observing Home does not wait for the next saved-login retry',async t=>{
  const r=runner(),app=await serve(t,r,{autoRecoverDelays:[60000]}),id=app.queue.submit(filters).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  r.home=r.ready=true;
  assert.ok(await until(()=>app.store.job(id)?.state==='complete'));assert.equal(r.connects,0);
});
test('a ready label away from clean Home cannot release a waiting hold',async t=>{
  const r=runner();r.authPending=true;
  const app=await serve(t,r),id=app.queue.submit(filters).id;
  assert.ok(await until(async()=>(await status(app)).hold?.auto_recovery?.waiting==='verification_required'));
  r.ready=true;await new Promise(r=>setTimeout(r,70));
  assert.equal(app.store.job(id).state,'waiting_sign_in');assert.equal(r.finishes,0);assert.equal(r.connects,0);
});
test('a held job restored after service restart is observed without a new Connect',async t=>{
  const r=runner();r.authPending=true;
  const app=await serve(t,r),id=app.queue.submit(filters).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  await app.close();
  const next=runner();next.home=next.ready=true;
  const restarted=app.restarted=await createServer({port:0,...app.fixture,runner:next,alertWebhook:'',autoRecoverDelays:[60000],autoRecoverPollMs:5});
  assert.ok(await until(()=>restarted.store.job(id)?.state==='complete'));
  assert.equal(next.connects,0);assert.equal(next.finishes,1);assert.equal(restarted.store.jobs().length,1);
});
for(const action of ['shutdown','review','busy']){
  test(`a ${action} during the awaited Home check prevents resume or browser work`,async t=>{
    const r=runner(),app=await serve(t,r,{autoRecoverDelays:[60000]}),id=app.queue.submit(filters).id;
    assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
    let enter,release;const entered=new Promise(res=>{enter=res;}),gate=new Promise(res=>{release=res;});
    r.reportReviewResolved=async()=>{enter();return gate;};
    await entered;r.home=r.ready=true;
    let closing;
    if(action==='shutdown')closing=app.close();
    if(action==='review')app.queue.startHold('report_review',{code:'REPORT_DATE_REVIEW_REQUIRED',job:app.store.job(id)});
    if(action==='busy')app.queue.busy=true;
    release(true);
    if(closing)await closing;else {await new Promise(res=>setTimeout(res,50));assert.equal(app.store.job(id).state,'waiting_sign_in');}
    assert.equal(r.finishes,0);assert.equal(r.connects,0);app.queue.busy=false;
  });
}
test('Home must still be clean after the session checkpoint/handoff',async t=>{
  const r=runner();r.authPending=true;
  const app=await serve(t,r),id=app.queue.submit(filters).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  r.finishVerification=async()=>{r.finishes++;r.home=false;return r.status();};r.home=r.ready=true;
  assert.ok(await until(()=>r.finishes===1));await new Promise(res=>setTimeout(res,40));
  assert.equal(app.store.job(id).state,'waiting_sign_in');assert.equal(r.connects,0);
});
test('a report/billing review hold cannot be released by clean Home observation',async t=>{
  const r=runner(),app=await serve(t,r,{autoRecoverDelays:[60000]}),id=app.queue.submit(filters).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  const failed=app.store.save({id:'synthetic-billing',filters:{report:'eob-summary'},state:'failed',code:'INTERRUPTED'});
  app.queue.startHold('report_review',{code:'INTERRUPTED',job:failed});r.home=r.ready=true;
  await new Promise(res=>setTimeout(res,70));
  assert.equal(app.store.job(id).state,'waiting_sign_in');assert.equal(app.store.job(failed.id).state,'failed');
  assert.equal(r.finishes,0);assert.equal(r.connects,0);assert.equal((await status(app)).hold.auto_recovery,undefined);
});
test('the interactive verification watcher also refuses ready away from clean Home',async t=>{
  const r=runner();r.authPending=true;
  const app=await serve(t,r,{autoRecoverPollMs:60000}),id=app.queue.submit(filters).id;
  assert.ok(await until(()=>app.store.job(id)?.state==='waiting_sign_in'));
  r.connect=async()=>({state:'sign_in_required',session_surface:{browser_visible:true}});
  const res=await fetch(app.base+'/api/session/open',{method:'POST',headers:{'X-PCNX-Token':app.token}});assert.equal(res.status,200);
  r.ready=true;
  assert.ok(await until(()=>r.finishes===1));
  assert.equal(app.store.job(id).state,'waiting_sign_in');assert.equal(app.queue.paused,true);
});
test('real browser Home verification rejects forms, CSS/native dialogs, wrong provider and foreign origins',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  const ctx=await browser.newContext();await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
  const p=await ctx.newPage(),r=new Runner('unused');Object.assign(r,{page:p,ctx,headless:true});
  const home='<div>AVPM | DIVI | Synthetic</div><button>Logout</button>';
  for(const extra of ['<div class="p-dialog">Review</div>','<dialog open>Review</dialog>','<div role="alertdialog">Review</div>','<button id="nxSubmitButton_foreign">Process</button>','<button>Discard</button>']){
    await p.goto(origin+'/#/home');await p.setContent(home+extra);
    assert.equal(await r.reportReviewResolved(),false,extra);
  }
  await p.setContent('<div>AVPM | OTHER | Synthetic</div><button>Logout</button>');assert.equal(await r.reportReviewResolved(),false);
  await p.goto('https://untrusted.example/#/home');await p.setContent(home);assert.equal(await r.reportReviewResolved(),false);
  await p.goto(origin+'/#/home');await p.setContent(home);assert.equal(await r.reportReviewResolved(),true);
});
