import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {watchDownload} from './download.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {createServer} from './server.mjs';
import {captureSession} from './session.mjs';

const home='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?" oninput="candidate.hidden=!this.value;candidate.textContent=(this.value===\'123\'?\'ALPHA EXAMPLE (000123)\':\'BETA EXAMPLE (000456)\')"><table hidden id="candidate" role="row"></table>';
async function fixture(t,limit=2){
  const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true}),dir=await mkdtemp(path.join(os.tmpdir(),'parallel-pcnx-')),ctx=await browser.newContext();
  const route=async r=>{const url=new URL(r.request().url());await r.fulfill(url.pathname==='/download'?{status:200,contentType:'application/pdf',headers:{'content-disposition':'attachment; filename="form.pdf"'},body:Buffer.from('%PDF-1.4\n'+url.searchParams.get('worker'))}:{contentType:'text/html',body:home});};
  await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');await page.evaluate(()=>{sessionStorage.setItem('auth','seed');localStorage.setItem('patient','NONE');});
  let opens=0,saves=0;const launches=[],owner=new Runner(dir,{chromium:{launch:async options=>{launches.push(options);return browser;}}});Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:true},vault:{save:async()=>{saves++;}}}});owner.open=async()=>{opens++;return owner.status();};
  const newContext=browser.newContext.bind(browser);browser.newContext=async options=>{const c=await newContext(options);await c.route('**/*',route);return c;};
  const workers=new BrowserWorkers(owner,limit);t.after(async()=>{await workers.close();await releaseBrowser(browser);});
  return {workers,owner,browser,dir,page,launches,counts:()=>({opens,saves})};
}
test('simultaneous contexts isolate cookies, storage, patient searches and file identities',async t=>{
  const f=await fixture(t),ids=[randomUUID(),randomUUID()],r=await Promise.all(ids.map(id=>f.workers.acquire(id)));
  assert.notEqual(r[0].ctx,r[1].ctx);assert.notEqual(r[0].ctx,f.owner.ctx);assert.equal(f.counts().opens,1);
  await r[0].page.evaluate(()=>{localStorage.setItem('patient','ALPHA');sessionStorage.setItem('auth','worker-A');document.cookie='patient=A';});
  assert.equal(await r[1].page.evaluate(()=>localStorage.getItem('patient')),'NONE');assert.equal(await r[1].page.evaluate(()=>sessionStorage.getItem('auth')),'seed');assert.equal(await r[1].page.evaluate(()=>document.cookie),'');
  const result=await Promise.all(r.map((runner,i)=>documents(runner,validateDocuments({action:'lookup',query:i?'456':'123'}),ids[i],f.dir,()=>{})));
  assert.deepEqual(result.map(x=>x.candidates[0].patid),['123','456']);assert.notEqual(result[0].source_file,result[1].source_file);
  for(let i=0;i<2;i++){const saved=JSON.parse(await readFile(result[i].source_file,'utf8'));assert.equal(saved.candidates[0].patid,i?'456':'123');}
  assert.equal(await f.page.evaluate(()=>localStorage.getItem('patient')),'NONE');assert.equal(await f.page.evaluate(()=>sessionStorage.getItem('auth')),'seed');assert.equal(f.owner.page,f.page);assert.equal(f.counts().saves,0);
  assert.deepEqual(await Promise.all(ids.map(id=>f.workers.release(id))),[true,true]);assert.deepEqual(f.browser.contexts(),[f.owner.ctx]);assert.equal(f.browser.isConnected(),true);
});
test('ambiguous chart lookup retains its own task if close cannot be verified',async t=>{
  const f=await fixture(t),id=randomUUID(),r=await f.workers.acquire(id),anchor=r.page;
  const acquire=r.acquireTaskPage.bind(r);let task;
  r.acquireTaskPage=async options=>{
    task=await acquire(options);
    task.page.close=async()=>{throw Error('synthetic close failure');};
    return task;
  };
  const request=validateDocuments({action:'chart',patid:'123',expected_name:'OTHER EXAMPLE'});
  await assert.rejects(documents(r,request,id,f.dir,()=>{}),e=>e.code==='WORKER_CLEANUP_FAILED'&&e.report_failure.surface.route_class==='home');
  assert.equal(r.page,anchor);assert.equal(task.page.isClosed(),false);
  assert.equal(await f.workers.release(id,{preserve:true}),false);
  assert.equal(f.page.isClosed(),false);
});
test('read-only chart cleanup preserves a task with an unexpected edited field',async t=>{
  const f=await fixture(t),id=randomUUID(),r=await f.workers.acquire(id);
  const task=await r.acquireTaskPage({readOnly:true});
  await task.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<textarea>unsaved synthetic entry</textarea>'));
  await assert.rejects(task.release(),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(await task.page.locator('textarea').inputValue(),'unsaved synthetic entry');
  assert.equal(f.page.isClosed(),false);
});
test('document failure diagnostics contain surface shape without patient identity or raw errors',async t=>{
  const f=await fixture(t),id=randomUUID(),r=await f.workers.acquire(id);
  const acquire=r.acquireTaskPage.bind(r);
  r.acquireTaskPage=async options=>{
    const task=await acquire(options),get=task.page.getByRole.bind(task.page);
    task.page.getByRole=(role,opts)=>{
      const loc=get(role,opts);
      if(role==='textbox')loc.inputValue=async()=>{throw Error('ALPHA EXAMPLE (000123) synthetic error');};
      return loc;
    };
    return task;
  };
  await assert.rejects(documents(r,validateDocuments({action:'chart',patid:'123'}),id,f.dir,()=>{}));
  const raw=await readFile(path.join(f.dir,id+'.failure.json'),'utf8');
  assert.equal(JSON.parse(raw).surface.route_class,'home');
  assert.doesNotMatch(raw,/ALPHA EXAMPLE|000123|synthetic error|source_text|"url"|"controls"/);
  assert.equal(await f.workers.release(id),true);
});
test('closed review Home uses the same empty context and leaves a surviving tab alone',async t=>{
  const f=await fixture(t),r=f.owner,context=r.ctx;
  r.auth.session=await captureSession(context,f.page,{pages:[]});
  const foreign=await context.newPage();
  await foreign.setContent('<textarea>unsaved synthetic entry</textarea>');
  await f.page.close();
  await r.restoreClosedReviewHome(()=>true);
  assert.deepEqual(context.pages(),[foreign]);assert.equal(r.page,f.page);
  assert.equal(await foreign.locator('textarea').inputValue(),'unsaved synthetic entry');
  await foreign.close();
  await r.restoreClosedReviewHome(()=>true);
  assert.equal(r.ctx,context);assert.notEqual(r.page,f.page);
  assert.equal(await r.reportReviewResolved(),true);
});
test('four browser contexts isolate patient storage and simultaneous downloads with identical filenames',async t=>{
  const f=await fixture(t,4),ids=Array.from({length:4},()=>randomUUID()),r=await Promise.all(ids.map(id=>f.workers.acquire(id)));
  assert.equal(new Set(r.map(x=>x.ctx)).size,4);assert.equal(f.browser.contexts().length,5);assert.equal(f.counts().opens,1);
  assert.equal(f.launches.length,1);assert.equal(f.launches[0].headless,false);
  await assert.rejects(f.workers.acquire('fifth'),e=>e.code==='BUSY');
  await Promise.all(r.map((x,i)=>x.page.evaluate(i=>{localStorage.setItem('patient',String(i));sessionStorage.setItem('patient',String(i));document.cookie='patient='+i;},i)));
  for(let i=0;i<4;i++)assert.deepEqual(await r[i].page.evaluate(()=>[localStorage.getItem('patient'),sessionStorage.getItem('patient'),document.cookie]),[String(i),String(i),'patient='+i]);
  const watch=r.map(x=>watchDownload(x.ctx,10000));
  await Promise.all(r.map((x,i)=>x.page.evaluate(i=>{const a=document.createElement('a');a.href='/download?worker='+i;document.body.append(a);a.click();},i)));
  const files=await Promise.all(watch.map(x=>x.promise));assert.ok(files.every(x=>x.suggestedFilename()==='form.pdf'));
  await Promise.all(files.map((d,i)=>d.saveAs(path.join(f.dir,ids[i]+'.pdf'))));for(let i=0;i<4;i++)assert.equal(await readFile(path.join(f.dir,ids[i]+'.pdf'),'utf8'),'%PDF-1.4\n'+i);
  assert.equal(await f.page.evaluate(()=>localStorage.getItem('patient')),'NONE');assert.deepEqual(await Promise.all(ids.map(id=>f.workers.release(id))),[true,true,true,true]);assert.deepEqual(f.browser.contexts(),[f.owner.ctx]);
});
test('two downloads with the same filename cannot be delivered to the other worker',async t=>{
  const f=await fixture(t),ids=[randomUUID(),randomUUID()],r=await Promise.all(ids.map(id=>f.workers.acquire(id))),watch=r.map(x=>watchDownload(x.ctx,10000));
  await Promise.all(r.map((x,i)=>x.page.evaluate(i=>{const a=document.createElement('a');a.href='/download?worker='+i;document.body.append(a);a.click();},i)));
  const files=await Promise.all(watch.map(x=>x.promise));assert.equal(files[0].suggestedFilename(),files[1].suggestedFilename());
  await Promise.all(files.map((d,i)=>d.saveAs(path.join(f.dir,ids[i]+'.pdf'))));
  assert.match(await readFile(path.join(f.dir,ids[0]+'.pdf'),'utf8'),/\n0$/);assert.match(await readFile(path.join(f.dir,ids[1]+'.pdf'),'utf8'),/\n1$/);
  await Promise.all(ids.map(id=>f.workers.release(id)));
});
test('a report warning preserves only its own context and requires every held window at Home',async t=>{
  const f=await fixture(t),ids=['warning','sibling'],r=await Promise.all(ids.map(id=>f.workers.acquire(id)));
  await r[0].page.evaluate(()=>{document.body.insertAdjacentHTML('beforeend','<div role="dialog">Start Date missing</div>');});
  assert.equal(await f.workers.release(ids[0],{preserve:true}),false);assert.equal(await f.workers.release(ids[1]),true);assert.equal(r[0].page.isClosed(),false);assert.equal(f.page.isClosed(),false);
  assert.equal(await f.workers.reviewResolved(),false);
  // 0.18.45: one retained window takes one worker out of the pool; the others keep starting while it stays open.
  const third=await f.workers.acquire('third');assert.equal(f.workers.capacity(),f.workers.limit-1);assert.equal(r[0].page.isClosed(),false);assert.equal(await f.workers.release('third'),true);assert.equal(third.ctx,null);
  f.workers.limit=1;await assert.rejects(f.workers.acquire('fourth'),e=>['WORKER_REVIEW_REQUIRED','BUSY'].includes(e.code));f.workers.limit=4;
  await r[0].page.evaluate(()=>document.querySelector('[role="dialog"]').remove());assert.equal(await f.workers.reviewResolved(),true);assert.equal(f.workers.held.size,0);assert.deepEqual(f.browser.contexts(),[f.owner.ctx]);
});
test('failed worker bootstrap never reads credentials, writes the vault or closes the owner',async t=>{
  const f=await fixture(t);f.owner.bootstrapTaskSession=async page=>{await page.setContent('<p>Sign in</p>');return {ready:false,popups:[],diagnostics:{reason:'mfa_required'}};};
  await assert.rejects(f.workers.acquire('failed'),e=>e.code==='SIGN_IN_REQUIRED');assert.deepEqual(f.browser.contexts(),[f.owner.ctx]);assert.equal(f.page.isClosed(),false);assert.equal(f.counts().saves,0);assert.equal(f.workers.active.size,0);
});
const workerHome=home.replace('<input aria-label','<input id="homeviewSearchText" type="text" placeholder="What can I help you find?" aria-label');
test('worker startup keeps the sign-in classification when a spinner times out without a popup',async t=>{
  const f=await fixture(t),id='starting-worker';
  f.owner.bootstrapTaskSession=async page=>{
    await page.setContent(workerHome+'<div role="dialog">Logging you in...</div>');
    const worker=f.workers.active.get(id).runner;
    worker.openingOverlayPollMs=10;
    worker.openingOverlayWaitMs=100;
    return {ready:true,popups:[]};
  };
  await assert.rejects(f.workers.acquire(id),{code:'SIGN_IN_REQUIRED',worker_auth_failed:true});
  assert.equal(f.workers.held.size,0);assert.equal(f.workers.active.size,0);assert.equal(f.page.isClosed(),false);
});
for(const mode of ['worker ready','worker timeout','chart task timeout'])test(`owned startup waits for a recognized Home overlay and its auth popup (${mode})`,async t=>{
  const f=await fixture(t),id='starting-worker';
  const task=mode==='chart task timeout',ready=mode==='worker ready';
  const worker=task?await f.workers.acquire(id):null,anchor=worker?.page;
  let popup,reads=0;
  (worker||f.owner).bootstrapTaskSession=async page=>{
    await page.setContent(workerHome+'<div role="dialog">Logging you in...</div>');
    const opened=page.waitForEvent('popup');
    await page.evaluate(()=>{window.open('https://auth.netsmartcloud.com/fixture','_blank');});
    popup=await opened;
    await popup.setContent('<p>Signing you in</p>');
    const worker=f.workers.active.get(id).runner;
    worker.openingOverlayPollMs=20;
    worker.openingOverlayWaitMs=2000;
    const read=page.evaluate.bind(page);
    page.evaluate=async(fn,arg)=>{
      const result=await read(fn,arg);
      if(arg?.probe==='opening_overlay'&&++reads===2){
        await popup.evaluate(()=>window.close());
        await page.locator('[role="dialog"]').evaluate(el=>el.remove());
      }
      return result;
    };
    return {ready,reason:ready?'authenticated':'timeout',popups:[popup]};
  };
  const r=worker||await f.workers.acquire(id);
  if(task){
    const owned=await r.acquireTaskPage({readOnly:true});
    await owned.release();
    assert.equal(owned.page.isClosed(),true);
    assert.equal(r.page,anchor);
  }
  assert.equal(popup.isClosed(),true);
  assert.ok(reads>=4,'recognized transition and two clean Home reads');
  assert.equal(f.workers.held.size,0);assert.equal(await r.reportReviewResolved(),true);assert.equal(f.counts().saves,0);
  assert.equal(await f.workers.release(id),true);
});
for(const variant of ['unknown form','verification prompt','untracked popup'])test('worker startup preserves '+variant,async t=>{
  const f=await fixture(t),id='starting-worker';
  let popup;
  f.owner.bootstrapTaskSession=async page=>{
    if(variant==='unknown form')await page.setContent(workerHome+'<div role="dialog"><input aria-label="Edited field" value="fixture"></div>');
    else{
      await page.setContent(workerHome);
      const opened=page.waitForEvent('popup');
      await page.evaluate(()=>{window.open('https://auth.netsmartcloud.com/fixture','_blank');});
      popup=await opened;
      await popup.setContent(variant==='verification prompt'?'<p>Verify your identity</p>':'<p>Signing you in</p>');
    }
    return {ready:true,popups:popup&&variant==='verification prompt'?[popup]:[]};
  };
  await assert.rejects(f.workers.acquire(id),e=>e.worker_review_required===true&&e.report_failure.surface.route_class==='home'&&e.report_failure.surface.owned_popup_count===(popup?1:0));
  const retained=f.workers.held.get(id);
  assert.equal(f.workers.active.size,0);assert.equal(f.workers.heldReason(id),'startup_surface');
  assert.equal(retained.page.isClosed(),false);assert.equal(f.page.isClosed(),false);
  if(popup)assert.equal(popup.isClosed(),false);
  else assert.equal(await retained.page.getByRole('textbox',{name:'Edited field'}).inputValue(),'fixture');
});
test('a failed context close remains held and cannot release the queue',async t=>{
  const f=await fixture(t),r=await f.workers.acquire('retained'),close=r.ctx.close.bind(r.ctx);r.ctx.close=async()=>{throw Error('synthetic close failure');};
  assert.equal(await f.workers.release('retained'),false);assert.equal(f.workers.held.size,1);assert.equal(await f.workers.reviewResolved(),false);assert.equal(f.workers.held.size,1);r.ctx.close=close;assert.equal(await f.workers.reviewResolved(),true);
});
test('parallel server resumes the same two jobs after the primary login spinner clears',async t=>{
  const f=await fixture(t),dir=await mkdtemp(path.join(os.tmpdir(),'parallel-server-'));
  await f.page.setContent(home+'<div role="dialog">Logging you in...</div>');
  f.owner.open=Runner.prototype.open.bind(f.owner);
  let connects=0;f.owner.connect=async()=>{connects++;throw Error('Must observe Home without reconnecting');};
  const app=await createServer({port:0,stateDir:dir,downloads:f.dir,runner:f.owner,browserWorkers:2,alertWebhook:'',autoRecoverDelays:[60000],autoRecoverPollMs:10});t.after(()=>app.close());
  const ids=['123','456'].map(query=>app.queue.submit(validateDocuments({action:'lookup',query})).id);
  const pauseBy=Date.now()+15000;while(Date.now()<pauseBy&&!app.queue.paused)await new Promise(r=>setTimeout(r,20));
  assert.equal(app.queue.paused,true);assert.ok(ids.some(id=>app.store.job(id).state==='waiting_sign_in'));assert.ok(ids.every(id=>['queued','waiting_sign_in'].includes(app.store.job(id).state)));assert.equal(f.owner.taskAuthInvalid,undefined);
  await f.page.setContent(home);
  const until=Date.now()+15000;while(Date.now()<until&&(app.queue.busy||ids.some(id=>app.store.job(id).state!=='complete')))await new Promise(r=>setTimeout(r,20));
  assert.deepEqual(ids.map(id=>app.store.job(id).state),['complete','complete']);assert.equal(connects,0);assert.equal(app.queue.paused,false);
  const status=await (await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();assert.equal(status.browser_workers.limit,2);assert.deepEqual(status.current_jobs,[]);
});
