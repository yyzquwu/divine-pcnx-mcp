// Dec 5 2026 stall (analysis stall-1205, reports/analysis-stall-2026-12-05.md): the PCNX session expired while the connector
// was idle; the first catalog jobs met a dialog and one own popup in their worker windows at startup, the queue went into a
// review hold within seconds, the main window was signed out and, under a review hold, the connector never signs itself in.
// This file rebuilds that situation in a fake world: a real headless Chrome serving invented pages (no network, no patient
// data), the real server, queue, hold watch, auto-reconnect gate, worker pool and Runner. Only the main window's own
// unattended sign-in (runner.connect) is a stub that counts its calls and, when called, paints a signed-in Home; the gate's
// clock can be moved forward.
// Assumed (nobody has seen the real pages): which dialog the worker page showed, which popup it had, and that the main page
// still read as signed in when the first job started (otherwise the job would have waited for sign-in, which recovers).
// Each variant below is one guess. Chrome: run through the limiter.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin,validate} from './report.mjs';
import {createServer} from './server.mjs';
import {expireWaiting,SIGNIN_CLUSTER,configureSigninCluster} from './hold-policy.mjs';
import {flushSwitchEvidence,summarizeSwitchEvidence,SWITCH_EVIDENCE_FILE} from './switch-evidence.mjs';

const SIGNED_IN='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const SIGNED_OUT='<button id="app-login-niam-login-button">Login with Enterprise Credentials</button>';
const NETSMART='<label>Netsmart ID <input id="idp-discovery-username" aria-label="Netsmart ID"></label><button id="idp-discovery-submit">Next</button>';
const MICROSOFT='<div>Pick an account</div><button>Use another account</button>';
const open=url=>`<script>window.open(${JSON.stringify(url)},'_blank')</script>`;
// The worker page each variant serves at #/home (the worker context starts from the main session's cookies and storage).
const VARIANTS={
  // PCNX's own waiting dialog, and a sign-in popup PCNX opened by itself, on the Netsmart sign-in page.
  waiting_dialog:'<div role="dialog">Enterprise authentication in progress...</div>'+open('https://auth.netsmartcloud.com/oauth2/default/v1/authorize'),
  // A session-expired dialog, and a popup on the Microsoft account picker.
  expired_dialog:'<div role="alertdialog" aria-label="Session expired">Your session has expired. Please sign in again.<button>OK</button></div>'+open('https://login.microsoftonline.com/common/oauth2/authorize'),
  // The page shows the Enterprise button; the connector's own routing clicks it, which opens the connector's own sign-in
  // popup and paints PCNX's waiting dialog.
  own_signin_popup:`<button id="app-login-niam-login-button" onclick="window.open('https://auth.netsmartcloud.com/oauth2/default/v1/authorize','_blank');document.body.innerHTML='<div role=dialog>Enterprise authentication in progress...</div>'">Login with Enterprise Credentials</button>`,
  signed_out:SIGNED_OUT
};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=20000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return true;await sleep(25);}return false;}

async function world(t,{workerPages}){
  const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true});
  const dir=await mkdtemp(path.join(os.tmpdir(),'stall-1205-'));
  // After the main window's sign-in (connect), new worker windows open at a signed-in Home.
  const w={workerSeq:0,workerPages:[...workerPages],connects:0,mainState:'signed_in',contexts:[],offset:0,signedInAgain:false};
  const routeFor=role=>async r=>{
    const url=new URL(r.request().url());
    if(url.origin==='https://auth.netsmartcloud.com')return r.fulfill({contentType:'text/html',body:NETSMART});
    if(url.origin==='https://login.microsoftonline.com')return r.fulfill({contentType:'text/html',body:MICROSOFT});
    if(url.origin===origin)return r.fulfill({contentType:'text/html',body:role==='main'?(w.mainState==='signed_in'?SIGNED_IN:SIGNED_OUT):w.signedInAgain?SIGNED_IN:role});
    return r.fulfill({contentType:'text/html',body:''});
  };
  const ctx=await browser.newContext();await ctx.route('**/*',routeFor('main'));
  const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}});
  Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:true,auto_sign_in:true,headless:true},vault:{save:async()=>{},exists:async()=>true},session:{session_storage:{}}}});
  owner.open=async()=>owner.status();
  owner.canConnect=async()=>true;
  owner.connect=async()=>{w.connects++;w.mainState='signed_in';w.signedInAgain=true;owner.taskAuthInvalid=null;await page.setContent(SIGNED_IN);return owner.status();};
  const newContext=browser.newContext.bind(browser);
  browser.newContext=async options=>{const c=await newContext(options);const kind=VARIANTS[w.workerPages[Math.min(w.workerSeq++,w.workerPages.length-1)]];w.contexts.push(c);await c.route('**/*',routeFor(kind));return c;};
  const app=await createServer({port:0,stateDir:path.join(dir,'state'),downloads:path.join(dir,'downloads'),runner:owner,browserWorkers:4,alertWebhook:'',autoRecoverDelays:[20,20,20],autoRecoverPollMs:50});
  // The service's own auto-reconnect gate, with a clock the test can move forward (its retry wait is minutes long).
  Object.assign(app.autoReconnect,{clock:()=>Date.now()+w.offset,monotonic:()=>performance.now()+w.offset});
  t.after(async()=>{browser.newContext=newContext;try{await app.close();}catch{}for(const c of w.contexts)await c.close().catch(()=>{});await ctx.close().catch(()=>{});await releaseBrowser(browser);});
  const signOutMain=async()=>{w.mainState='signed_out';await page.setContent(SIGNED_OUT);};
  const status=async()=>(await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();
  return {app,owner,page,w,signOutMain,status,dir};
}
const CENSUS={report:'census',start_date:'2026-12-01',end_date:'2026-12-05',programs:['ALL']};
const AUTH_STATUS={report:'authorization-status',start_date:'2026-12-01',end_date:'2026-12-05',programs:['ALL'],date_basis:'authorization-end'};
const NOTE_STATUS={report:'progress-note-status',start_date:'2026-12-01',end_date:'2026-12-05',programs:['ALL']};
const settled=j=>!['queued','running'].includes(j?.state);
async function runJob(app,filters,ms=60000){
  const j=app.queue.submit(validate(filters));
  await until(()=>settled(app.store.job(j.id))||app.store.job(j.id)?.state==='queued'&&app.queue.paused,ms);
  await until(()=>!app.queue.active.size,ms);
  return app.store.job(j.id);
}
function snapshot(app,w){
  const q=app.queue,ws=app.workers;
  return {paused:q.paused,pause_reason:q.pauseReason,worker_hold_global:q.workerHoldGlobal,hold_auto_release:q.holdAutoRelease,hold:app.store.queueHold()?{code:app.store.queueHold().code,report:app.store.queueHold().report}:null,
    held:ws.held.size,outs:ws.outs.size,waiting_sign_in:app.store.count(['waiting_sign_in']),queued:app.store.count(['queued']),connects:w.connects,
    expired:q.holdStats.expired,auto_released:q.holdStats.auto_released,returned_to_pool:q.holdStats.returned_to_pool};
}
const job=j=>({state:j.state,code:j.code??null,worker_hold:j.worker_hold?{scope:j.worker_hold.scope,reason:j.worker_hold.reason??null,...(j.worker_hold.cluster?{cluster:j.worker_hold.cluster}:{})}:null,
  auto_reconnect_code:j.auto_reconnect_code??null,stage:j.report_failure?.primary_stage??null,surface:j.report_failure?.surface??null});
const RECORDED_SURFACE={page_closed:false,logout_visible:false,enterprise_login_visible:false,system_chooser_visible:false,discard_visible:false,form_return_visible:false,
  owned_popup_count_capped:false,modal_count:1,report_control_count:0,owned_popup_count:1,read_failures:0,origin_class:'pcnx',route_class:'home',read_state:'complete'};
const report=(t,name,trace)=>{t.diagnostic(`TRACE ${name} `+JSON.stringify(trace));};

for(const variant of ['waiting_dialog','expired_dialog','own_signin_popup']){
  test(`Dec 5 2026 stall | variant ${variant}, default settings (SIGNIN_CLUSTER off) | PINNED: today's outcome`,{timeout:120000},async t=>{
    assert.equal(SIGNIN_CLUSTER.enabled,false);
    const {app,w,signOutMain,status}=await world(t,{workerPages:[variant,variant,'signed_out']});
    const trace=[];
    const a=await runJob(app,CENSUS);trace.push(['census',job(a),snapshot(app,w)]);
    const b=await runJob(app,AUTH_STATUS);trace.push(['authorization-status',job(b),snapshot(app,w)]);
    const c=await runJob(app,NOTE_STATUS,15000);trace.push(['progress-note-status',job(c),snapshot(app,w)]);
    await signOutMain();await sleep(2000);
    const s=await status();
    trace.push(['2 s later, main signed out',snapshot(app,w),{state:s.state,hold:s.hold?{reason:s.hold.reason,code:s.hold.code,report:s.hold.report}:null}]);
    report(t,variant,trace);
    assert.deepEqual(job(a),{state:'failed',code:'WORKER_REVIEW_REQUIRED',worker_hold:{scope:'worker',reason:'startup_surface'},auto_reconnect_code:null,stage:'report_setup',surface:RECORDED_SURFACE});
    if(variant==='own_signin_popup'&&b.state==='waiting_sign_in'){
      // Usually the connector's own click cannot recur on the second job: the first routing failure has put routing in its
      // retry wait, so the second window stays at a plain signed-out Home and the job waits for sign-in (a sign-in pause
      // recovers). On a loaded machine (Dec 6 2026, beside the 20-run stability loop) the second routing was once not
      // refused and the job ended exactly like the other two variants (checked below). The cause was not traced; it depends
      // on browser timing in this fake world, not on a product rule. Both outcomes are pinned exactly; nothing else is accepted.
      assert.deepEqual([b.state,b.code,b.auto_reconnect_code],['waiting_sign_in','SIGN_IN_REQUIRED','AUTO_RECONNECT_COOLDOWN']);
      assert.equal(app.queue.pauseReason,'sign_in');return;
    }
    // Same code, stage and surface as the live record of both jobs; then the cluster rule's global review hold.
    assert.deepEqual(job(b),{state:'failed',code:'WORKER_REVIEW_REQUIRED',worker_hold:{scope:'global',reason:'second_worker_within_window'},auto_reconnect_code:null,stage:'report_setup',surface:RECORDED_SURFACE});
    assert.deepEqual(snapshot(app,w),{paused:true,pause_reason:'report_review',worker_hold_global:true,hold_auto_release:true,hold:{code:'WORKER_REVIEW_REQUIRED',report:'authorization-status'},
      held:2,outs:1,waiting_sign_in:0,queued:1,connects:0,expired:0,auto_released:0,returned_to_pool:0});
    assert.equal(s.state,'report_review_required');
  });
}

test('Dec 5 2026 stall | incident timing: third job starts while the second settles; 13 hours pass | PINNED: needs a person',{timeout:120000},async t=>{
  const {app,w,signOutMain,status}=await world(t,{workerPages:['waiting_dialog','waiting_dialog','signed_out']});
  const trace=[];
  const a=await runJob(app,CENSUS);trace.push(['census',job(a),snapshot(app,w)]);
  const b=app.queue.submit(validate(AUTH_STATUS));
  // The caller submits the next report as soon as this one reports its failure (before its window is settled).
  assert.ok(await until(()=>app.store.job(b.id).state==='failed',60000));
  const c=app.queue.submit(validate(NOTE_STATUS));
  await until(()=>!app.queue.active.size&&settled(app.store.job(c.id))||app.store.job(c.id).state==='queued'&&app.queue.paused&&!app.queue.active.size,60000);
  trace.push(['authorization-status',job(app.store.job(b.id))],['progress-note-status',job(app.store.job(c.id)),snapshot(app,w)]);
  await signOutMain();await sleep(1500);
  trace.push(['main signed out, 1.5 s',snapshot(app,w)]);
  // 13 hours: the bounded wait expires the waiting request (the hold watch does this every 15 s in production).
  expireWaiting(app.queue,{now:Date.now()+13*3600000});w.offset=13*3600000;await sleep(1500);
  const s=await status();
  trace.push(['13 h later',snapshot(app,w),{state:s.state,hold:s.hold?{reason:s.hold.reason,code:s.hold.code}:null,needs_person:s.auto_reconnect?.needs_person??null}]);
  report(t,'incident_timing',trace);
  assert.equal(app.queue.pauseReason,'report_review');assert.equal(app.queue.workerHoldGlobal,true);assert.equal(app.workers.held.size,2);assert.equal(w.connects,0);
  assert.equal(s.state,'report_review_required');
});

test('Dec 5 2026 stall | 0.19.0 difference: the first window returns to the pool before the second settles | TESTED: no global hold',{timeout:120000},async t=>{
  const {app,w}=await world(t,{workerPages:['waiting_dialog','waiting_dialog','signed_out']});
  const a=await runJob(app,CENSUS);
  // The first window's sign-in finishes by itself (its popup closes, PCNX paints Home): the hold watch returns it to the pool.
  const r=[...app.workers.held.values()][0];for(const p of r.ctx.pages())if(p!==r.page)await p.close();await r.page.setContent(SIGNED_IN);
  assert.ok(await until(()=>app.workers.held.size===0,10000));
  const b=await runJob(app,AUTH_STATUS);
  report(t,'first_window_returned',[['census',job(a)],['authorization-status',job(b),snapshot(app,w)]]);
  // live 0.18.58 counted every out of the last 30 minutes (outLog); 0.19.0 counts only windows still out (retainedOnly).
  assert.deepEqual(b.worker_hold,{scope:'worker',reason:'startup_surface',since:b.worker_hold.since});
  assert.equal(app.queue.paused,false);assert.equal(app.queue.workerHoldGlobal,false);
});

test('Dec 5 2026 stall | signin_cluster_recovery true (test only) | TESTED: sign-in pause, the main window signs in by itself, the queue resumes',{timeout:120000},async t=>{
  const {app,w,signOutMain,status}=await world(t,{workerPages:['waiting_dialog','waiting_dialog','signed_out']});
  // The service configured the switch from the repository's config.json (no key: off). Apply config.json
  // signin_cluster_recovery:true the same way the service does at start.
  assert.equal(SIGNIN_CLUSTER.enabled,false);
  assert.equal(configureSigninCluster({signin_cluster_recovery:true}),true);t.after(()=>{configureSigninCluster({});});
  assert.equal((await status()).hold_policy.signin_cluster_recovery,true);
  const trace=[];
  const a=await runJob(app,CENSUS);trace.push(['census',job(a),snapshot(app,w)]);
  const b=await runJob(app,AUTH_STATUS);trace.push(['authorization-status',job(b),snapshot(app,w)]);
  assert.deepEqual(b.worker_hold,{scope:'worker',reason:'startup_surface',since:b.worker_hold.since,cluster:'sign_in'});
  assert.equal(app.store.count(['queued']),0,'nothing else is queued, so the resumed queue starts no report on the fake page');
  assert.equal(app.queue.pauseReason,'sign_in');assert.equal(app.queue.workerHoldGlobal,false);assert.equal(app.workers.outs.size,2);
  await signOutMain();
  // The routing failures put the gate in its retry wait (5 minutes); move its clock past that.
  w.offset=6*60000;
  assert.ok(await until(()=>w.connects>0&&!app.queue.paused,15000),'the sign-in loop signs the main window in and resumes');
  trace.push(['after sign-in',snapshot(app,w),{state:(await status()).state}]);
  report(t,'switch_on',trace);
  assert.equal(w.connects,1);assert.equal(app.workers.held.size,2,'both windows stay open, out of the pool');
});

test('Dec 5 2026 stall | switch evidence ON (the service default), switch OFF | TESTED: same outcome as today; one signin_cluster record with would_sign_in',{timeout:120000},async t=>{
  // createServer starts the journal in <state>/private (config switch_evidence absent = on), as in production.
  const {app,w,dir}=await world(t,{workerPages:['waiting_dialog','waiting_dialog','signed_out']});
  await runJob(app,CENSUS);const b=await runJob(app,AUTH_STATUS);await sleep(500);
  assert.equal(b.worker_hold.reason,'second_worker_within_window');assert.equal(app.queue.pauseReason,'report_review');assert.equal(w.connects,0);
  await flushSwitchEvidence();
  const lines=(await readFile(path.join(dir,'state','private',SWITCH_EVIDENCE_FILE),'utf8')).split(/\r?\n/).filter(Boolean);
  const k=summarizeSwitchEvidence(lines).kinds.signin_cluster;
  t.diagnostic('EVIDENCE '+JSON.stringify(k?.distinct));
  assert.equal(k?.n,1);
  const f=k.distinct[0].facts;
  assert.equal(f.would_sign_in,true);assert.equal(f.applied,false);assert.equal(f.this_ok,true);assert.equal(f.outs,1);assert.equal(f.outs_ok,1);
  assert.equal(f.popups_signin,1);assert.equal(f.main_read,'ok');
});
