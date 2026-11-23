import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fixture, sharedFixture, fileBytes, fixtureOwnership } from './billing-fixture.mjs';
import { exportBilling, billingFilters, verifyFile, within } from './billing-export.mjs';
import { acquireBillingPage } from './billing-session.mjs';
import { BillingLifetime, billingLifetime, lifetimeError } from './billing-lifetime.mjs';
import { Queue } from './queue.mjs';
import { Store } from './store.mjs';
import { createServer } from './server.mjs';
import { Vault } from './vault.mjs';
import { BILLING_EXPORTS } from './billing-expected.mjs';
import { origin, ReportError } from './report.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const req=(report='eob-summary')=>billingFilters({report,start_date:'2026-10-01',end_date:'2026-10-07'},'2026-10-24');
const catalog={report:'census',start_date:'2026-10-01',end_date:'2026-10-07',programs:['ALL'],format:'xlsx'};

async function server(t,f){
  const stateDir=await mkdtemp(path.join(os.tmpdir(),'r8-server-')),cs=http.createServer,secure=Vault.prototype.secure;
  http.createServer=handler=>Object.assign(new EventEmitter(),{handler,address:()=>({port:1}),listen(_p,_h,cb){queueMicrotask(cb);return this;},close(cb){queueMicrotask(cb);},closeAllConnections(){}});
  Vault.prototype.secure=async function(){await mkdir(this.dir,{recursive:true});};
  let app;
  try{app=await createServer({port:0,stateDir,browserWorkers:1,downloads:f.dir,runner:f.r,ownershipKernel:f.r.billingOwnership.kernel,workflowBridge:{close:async()=>{},status:()=>({enabled:false})},alertWebhook:'',autoRecoverPollMs:10,autoRecoverDelays:[1]});}
  finally{http.createServer=cs;Vault.prototype.secure=secure;}
  assert.equal(app.workers,null);
  f.r.close=async()=>{};
  t.after(async()=>{await app.close();await rm(stateDir,{recursive:true,force:true});});
  return app;
}
async function connect(app,body,url='/api/session/open'){
  let result;
  const res=Object.assign(new EventEmitter(),{destroyed:false,headersSent:false,setHeader(){},writeHead(status){this.status=status;this.headersSent=true;},end(text){result={status:this.status,data:JSON.parse(text)};}});
  const text=body?JSON.stringify(body):'';
  const request=Object.assign(new EventEmitter(),{method:url==='/api/status'?'GET':'POST',url,headers:{host:'127.0.0.1:1','x-pcnx-token':app.token,'content-type':'application/json','content-length':String(Buffer.byteLength(text))},async *[Symbol.asyncIterator](){if(text)yield Buffer.from(text);}});
  await app.server.handler(request,res);return result;
}

// 0.18.0: the isolated late-Process / Job-termination-refusal scenario was removed with the isolated live path (exportBilling now
// closes an owned page of the shared context). The export-level safeguards below run on the shared fixture.
test('r8 startup native prompt holds the queue without answering or processing',async t=>{
  let prompts=0;
  const f=await sharedFixture(t,{pageHook:async p=>{p.on('dialog',()=>prompts++);await p.addInitScript(()=>alert('Synthetic startup lock'));}});
  const store=new Store(':memory:'),q=new Queue(store,f.r,f.dir);t.after(()=>{q.closing=true;store.close();});
  const j=await q.wait(q.submit(req()).id);
  assert.equal(j.code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(prompts,1);assert.equal(q.paused,true);assert.ok(store.queueReview());assert.equal(f.processed.length,0);await f.clean();
});

test('r8 context establishment is bounded and late completion cannot survive teardown',async t=>{
  const f=await fixture(t),launch=f.r.pw.chromium.launch;let release,entered=false,enteredAt;
  f.r.pw.chromium.launch=async o=>{const b=await launch(o),nc=b.newContext.bind(b);b.newContext=()=>{entered=true;enteredAt=Date.now();return new Promise(r=>{release=()=>r();}).then(()=>nc({}));};return b;};
  const at=Date.now();await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:120000}),e=>e.review_required===true);
  assert.equal(entered,true);assert.ok(Date.now()-enteredAt>=30000&&Date.now()-enteredAt<40000);assert.equal(billingLifetime(f.r).unresolved(),false);release();await sleep(100);
  assert.equal(f.tasks.length,0);await f.clean();
});

test('r8 durable browser caps and sign-in caps survive reconstruction',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r8-limits-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const options=fixtureOwnership(),l=new BillingLifetime(dir,options),row=l.begin('one');
  assert.throws(()=>l.begin('two'),e=>e.code==='BILLING_SESSION_CLOSE_FAILED');await l.finish(row);
  for(let i=1;i<26;i++)await l.finish(l.begin('one'));
  assert.throws(()=>l.begin('one'),e=>e.code==='BILLING_BROWSER_LIMIT');
  for(let i=26;i<60;i++)await l.finish(l.begin('job-'+i));
  assert.throws(()=>new BillingLifetime(dir,options).begin('another'),e=>e.code==='BILLING_BROWSER_LIMIT');
  for(let i=0;i<3;i++)assert.equal(l.signin(),true);
  assert.equal(new BillingLifetime(dir,options).signin(),false);
  for(let i=3;i<60;i++){l.state.signinHold=0;l.save();assert.equal(l.signin(),true);}
  l.state.signinHold=0;l.save();assert.equal(new BillingLifetime(dir,options).signin(),false);
});

test('r8 restart closes a fixture orphan through the fake OS adapter; accepted billing never replays',async t=>{
  const f=await fixture(t),task=await acquireBillingPage(f.r,{job:'crashed'}),dir=f.r.billingStateDir;
  const l=new BillingLifetime(dir,f.r.billingOwnership),owner=l.state.owners[0];assert.equal(owner.containment,'windows-job-v1');
  assert.equal(await l.recover(),true);assert.equal(await l.dead(owner),true);
  if(!task.page.isClosed())await task.page.waitForEvent('close',{timeout:5000});
  assert.equal(task.page.isClosed(),true);assert.equal(l.unresolved(),false);
  assert.ok(l.state.events.some(e=>e.kind==='restart_orphan_found'));
  const store=new Store(':memory:');t.after(()=>store.close());
  store.save({id:'crashed',filters:req(),state:'running',attempts:1,process_started:true});
  const q=new Queue(store,f.r,f.dir);q.closing=true;
  assert.equal(store.job('crashed').code,'INTERRUPTED');assert.equal(store.job('crashed').process_outcome_unknown,true);assert.equal(q.paused,true);assert.ok(store.queueReview());
  assert.equal(new Queue(store,f.r,f.dir).paused,true);await f.clean();
});

for(const kind of ['locked','mfa','rejected','password','parent_mfa','parent_rejected'])test('r8 isolated autoSignIn '+kind+' leaves visible window untouched',async t=>{
  let clicks=0,inputs=0;
  const f=await fixture(t,{pageHook:async p=>{
    await p.exposeFunction('clicked',()=>clicks++);await p.exposeFunction('typed',()=>inputs++);
    p.on('domcontentloaded',()=>p.evaluate(kind=>{
      if(kind==='rejected'){history.replaceState(null,'','/');document.body.innerHTML='<input type="password" value="SYNTHETIC">';return;}
      const extra=kind==='mfa'?'<p>Approve sign-in request</p>':kind==='rejected'?'<p>Microsoft rejected the saved login</p>':kind==='password'?'<input type="password" value="SYNTHETIC">':'';
      document.body.innerHTML='<h1>Locked</h1>'+extra+'<button onclick="window.clicked();window.home()">Login with Enterprise Credentials</button>';
      document.addEventListener('input',()=>window.typed());
    },kind).catch(()=>{}));
  }});
  if(kind==='parent_mfa')f.r.authPending=true;
  if(kind==='parent_rejected')f.r.authMessage='Microsoft rejected the saved login.';
  if(kind==='locked'){const task=await acquireBillingPage(f.r,{bootstrapMs:30000});assert.equal(clicks,1);await task.release();}
  else await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:30000}),e=>e.code==='SIGN_IN_REQUIRED'&&e.review_required);
  assert.equal(inputs,0);assert.equal(clicks,kind==='locked'?1:0);assert.deepEqual(f.loads,['session']);await f.clean();
});

test('r8 missing file date header is retained unverified in quarantine and holds',async t=>{
  const f=await sharedFixture(t,{fileDates:'Report period omitted'}),store=new Store(':memory:'),q=new Queue(store,f.r,f.dir);t.after(()=>{q.closing=true;store.close();});
  const j=await q.wait(q.submit(req()).id);assert.equal(j.code,'REPORT_MISMATCH');assert.equal(j.process_started,true);assert.equal(q.paused,true);assert.equal(j.quarantine.verified,false);
  const files=await readdir(path.join(f.dir,'quarantine'));assert.equal(files.length,2);
  assert.equal((await readFile(path.join(f.dir,'quarantine',j.quarantine.name))).length,j.quarantine.bytes);await f.clean();
});

test('r8 correct list counts cannot certify two files for the same wrong check',async t=>{
  const f=await sharedFixture(t,{checks:['1001','1002'],fileCheck:'1001'});
  let e;await assert.rejects(exportBilling(f.r,req('check-eft'),'wrong-check'),x=>(e=x,x.code==='REPORT_MISMATCH'));
  // 0.18.15: check 2's unverified file is that check's needs_review outcome; the job still fails with review.
  assert.equal(e.partial.completed.length,1);assert.deepEqual(e.partial.outcomes.map(o=>[o.outcome,o.reason??null]),[['verified',null],['needs_review','report_mismatch']]);assert.equal(e.review_required,true);
  assert.deepEqual(f.processed.map(s=>s['Check/EFT Number']),['1001','1002']);
  assert.equal((await readdir(path.join(f.dir,'quarantine'))).length,2);await f.clean();
});

test('r8 file identity rejects absent, wrong and contradictory Check/EFT headers in every format',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r8-file-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const fmt of ['xls','xlsx','csv','pdf'])await t.test(fmt,async()=>{
    const file=path.join(dir,fmt),def=BILLING_EXPORTS['check-eft'],dates='Date Range: 10/01/2026 - 10/07/2026';
    await writeFile(file,fileBytes(fmt,def.label,dates,'1002'));
    assert.equal((await verifyFile(file,fmt,def,req('check-eft'),'1002')).check_identity_verified,true);
    for(const id of [null,'1001','1002\nCheck/EFT Number: 1001']){
      await writeFile(file,fileBytes(fmt,def.label,dates,id));await assert.rejects(verifyFile(file,fmt,def,req('check-eft'),'1002'),e=>e.code==='REPORT_MISMATCH');
    }
  });
});

// 0.18.0: "catalog-only recovery leaves billing disabled / BILLING_DISABLED" was removed with the gate; see billing-export.test.mjs
// "pcnx_connect billing_recovery" for the shared-session recovery.

test('r8 revoked action token stays revoked across navigation and new private popups',async t=>{
  const f=await fixture(t),task=await acquireBillingPage(f.r);
  await task.abort();await task.page.goto(origin+'/#/home');
  assert.equal(await task.page.evaluate(()=>globalThis.__pcnxBilling.valid()),false);
  await task.page.evaluate(()=>{document.body.innerHTML='<button onclick="window.late=1">Test</button>';document.querySelector('button').click();});
  assert.equal(await task.page.evaluate(()=>window.late||0),0);
  const popup=await task.context.newPage();await popup.goto(origin+'/#/home');
  assert.equal(await popup.evaluate(()=>globalThis.__pcnxBilling.valid()),false);
  await task.release();await f.clean();
});

test('r8 authenticated main page does not conceal an owned MFA popup',async t=>{
  let inputs=0;
  const f=await fixture(t,{pageHook:async p=>{
    await p.exposeFunction('typed',()=>inputs++);
    await p.context().route('https://login.microsoftonline.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>Approve sign-in request</p><input oninput="opener.typed()">'}));
    const go=p.goto.bind(p);p.goto=async(...args)=>{const res=await go(...args),popup=p.waitForEvent('popup');await p.evaluate(()=>window.open('https://login.microsoftonline.com/synthetic-mfa'));await(await popup).waitForLoadState('domcontentloaded');return res;};
  }});
  await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:30000}),e=>e.code==='SIGN_IN_REQUIRED'&&/verification/.test(e.message));
  assert.equal(inputs,0);assert.equal(f.processed.length,0);await f.clean();
});

test('r8 restart finds an orphan by launch marker before PID registration',async t=>{
  const f=await fixture(t),task=await acquireBillingPage(f.r,{job:'crash-before-pid'}),life=billingLifetime(f.r);
  life.state.owners[0].pids=[];life.state.owners[0].phase='launching';life.save();
  const recovered=new BillingLifetime(f.r.billingStateDir,f.r.billingOwnership);assert.equal(await recovered.recover(),true);
  if(!task.page.isClosed())await task.page.waitForEvent('close',{timeout:5000});
  assert.equal(task.page.isClosed(),true);assert.equal(recovered.unresolved(),false);await f.clean();
});

test('r8 a delayed launch is owned until settled and terminated, never abandoned by its read timeout',async t=>{
  const f=await fixture(t),launch=f.r.pw.chromium.launch;let started=false,created;
  f.r.pw.chromium.launch=async o=>{started=true;await sleep(120);created=await launch(o);return created;};
  await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:50}),e=>e.review_required===true);
  assert.equal(created.isConnected(),false);assert.equal(billingLifetime(f.r).unresolved(),false);await f.clean();
});

// Replaced by billing-r9.test.mjs: synthetic recycled-PID / foreign-process / exact-job cases.
// No regression may signal process.pid or invoke a real OS terminator.

test('r8 catalog automatic sign-in honors durable billing disable without probing or re-holding billing',async t=>{
  const f=await fixture(t,{noSeed:true}),app=await server(t,f);let calls=0;
  const life=billingLifetime(f.r);life.state.disabled=true;life.save();
  f.r.status=async()=>({state:'ready'});f.r.canConnect=async()=>true;f.r.modalError=async()=>null;
  f.r.connect=async()=>({state:'ready'});
  f.r.run=async()=>{if(++calls===1)throw new ReportError('SIGN_IN_REQUIRED','Synthetic idle lock',409);return{name:'synthetic.xlsx'};};
  const j=app.queue.submit(catalog),until=Date.now()+5000;
  while(app.store.job(j.id).state!=='complete'&&Date.now()<until)await sleep(20);
  assert.equal(app.store.job(j.id).state,'complete');assert.equal(life.state.disabled,true);assert.equal(app.queue.paused,false);assert.equal(f.tasks.length,0);await f.clean();
});

test('r8 quarantine storage failure retains the received file and its unverified metadata',async t=>{
  const f=await sharedFixture(t,{fileDates:'Range omitted'});await writeFile(path.join(f.dir,'quarantine'),'Synthetic obstruction');
  let error;await assert.rejects(exportBilling(f.r,req(),'retain-on-io-failure'),e=>(error=e,e.code==='REPORT_MISMATCH'));
  assert.equal(error.quarantine.verified,false);assert.equal(error.quarantine.storage_warning,true);assert.equal(error.quarantine.location,'downloads');
  assert.equal((await readFile(path.join(f.dir,error.quarantine.name))).length,error.quarantine.bytes);assert.equal(error.review_required,true);await f.clean();
});
