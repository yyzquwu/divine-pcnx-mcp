import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Runner,ReportError,origin,HOME_BLOCKERS,rememberOwnedSearch} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {ALLOW_LIST,classifyWorker,pageKind} from './harmless-close.mjs';
import {createServer} from './server.mjs';
import {viewerOrigin,watchReportViewer} from './report-viewer-proof.mjs';

// 0.18.45 workstream A: the owner's named allow-list of harmless windows a worker may close by itself. Synthetic pages only.
const home='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const census={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const docs={report:'patient-documents',action:'index',patid:'00123',format:'json',programs:['ALL']};
const form=(id='USER_Report133',start='10/01/2026',end='10/20/2026',extra='')=>`<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><button>Discard</button><input aria-label="Start Date date" value="${start}"><input aria-label="End Date date" value="${end}"><button id="nxSubmitButton_${id}">Process</button>${extra}`;
const warning='<div role="dialog"><p>Future date entered.</p><button>OK</button><button>Cancel</button></div>';
const tick=()=>new Promise(r=>setTimeout(r,10));
// Review fix 3: a chart view is the job's own task page (created through the connector's newPage), never the anchor.
const taskChart=(html='')=>async r=>{const p=await r.ctx.newPage();await p.goto(origin+'/#/docking/view/chart');if(html)await p.evaluate(h=>document.body.insertAdjacentHTML('beforeend',h),html);return p;};
async function until(fn){const end=Date.now()+10000;while(Date.now()<end&&!await fn())await tick();assert.ok(await fn());}
async function fixture(t,limit=4){
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-autoclose-')),ctx=await browser.newContext();
  const route=r=>{const u=new URL(r.request().url());return r.fulfill({contentType:'text/html',body:u.origin!==viewerOrigin?home:u.pathname.endsWith('View.aspx')?'<iframe id="Viewer" src="/controls"></iframe>':'<button>Export</button>'});};
  await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false}}});owner.open=async()=>owner.status();
  const newContext=browser.newContext.bind(browser);browser.newContext=async options=>{const c=await newContext(options);await c.route('**/*',route);return c;};
  const workers=new BrowserWorkers(owner,limit);t.after(async()=>{await workers.close();await browser.close();});
  const retain=async(id,setup)=>{const r=await workers.acquire(id);await setup(r);assert.equal(await workers.release(id,{preserve:true}),false);return {r,key:workers.heldKey(id)};};
  return {workers,owner,browser,page,retain};
}
test('the allow-list is exactly the five named entries',()=>{
  assert.deepEqual([...ALLOW_LIST],['own_report_form','own_report_date_warning','own_report_viewer','blank_popup','own_chart_view']);
});
test('own_report_form: this job\'s catalog form, pinned by its Process id with blank or requested dates, closes and Home is proven',async t=>{
  const f=await fixture(t);
  for(const [start,end] of [['10/01/2026','10/20/2026'],['','']]){
    const id=`form-${start||'blank'}`,{r,key}=await f.retain(id,r=>r.page.setContent(form('USER_Report133',start,end)));
    const res=await f.workers.autoCloseHeld(key,{job:{id,filters:census},error:new ReportError('PCNX_TIMEOUT','synthetic')});
    assert.deepEqual(res,{closed:true,verified:true,rule:'own_report_form'});assert.equal(r.ctx,null);assert.equal(f.workers.held.size,0);
  }
  assert.deepEqual(f.browser.contexts(),[f.owner.ctx]);assert.equal(f.page.isClosed(),false);
  const s=f.workers.status();assert.equal(s.auto_close.closed,2);assert.equal(s.auto_close.last.rule,'own_report_form');assert.equal(s.auto_close.last.home_verified,true);
  assert.deepEqual(Object.keys(s.auto_close.last).sort(),['at','code','home_verified','report','rule']);
});
test('a matching catalog form from an unsafe startup requires manual review',async t=>{
  const f=await fixture(t);
  const {r,key}=await f.retain('unsafe-startup',async r=>{
    await r.page.setContent(form());
    r.requiresManualStartupReview=true;
  });
  const job={id:'unsafe-startup',filters:census};
  assert.equal((await classifyWorker(r,{job})).harmless,true);
  assert.deepEqual(await f.workers.autoCloseHeld(key,{job}),{closed:false,reason:'manual_startup_review'});
  assert.equal(r.page.isClosed(),false);
  assert.equal(f.workers.held.get(key),r);
});
for(const [name,html,filters] of [
  ['another report\'s form',form('USER_Report124'),census],
  ['other dates in the form',form('USER_Report133','09/01/2026','09/30/2026'),census],
  ['a second Process control',form('USER_Report133','10/01/2026','10/20/2026','<button id="nxSubmitButton_USER_Report124">Process</button>'),census],
  ['an unknown dialog over the form',form('USER_Report133','10/01/2026','10/20/2026','<div role="dialog">Start Date missing</div>'),census],
  ['a password prompt',form('USER_Report133','10/01/2026','10/20/2026','<input type="password" aria-label="Password">'),census],
  ['a catalog form on a document job',form(),docs]
])test(`a mismatch is never closed: ${name}`,async t=>{
  const f=await fixture(t),{r,key}=await f.retain('mismatch',r=>r.page.setContent(html));
  const res=await f.workers.autoCloseHeld(key,{job:{id:'mismatch',filters},error:new ReportError('PCNX_TIMEOUT','synthetic')});
  assert.equal(res.closed,false);assert.equal(r.page.isClosed(),false);assert.equal(f.workers.held.size,1);assert.equal(f.workers.status().auto_close.closed,0);
});
test('own_report_date_warning: only the exact future-date warning over this job\'s own form with the requested dates',async t=>{
  const f=await fixture(t),date=new ReportError('REPORT_DATE_REVIEW_REQUIRED','synthetic');
  const ok=await f.retain('warn',r=>r.page.setContent(form('USER_Report133','10/01/2026','10/20/2026',warning)));
  assert.deepEqual(await f.workers.autoCloseHeld(ok.key,{job:{id:'warn',filters:census},error:date}),{closed:true,verified:true,rule:'own_report_date_warning'});
  for(const [id,html,error] of [['blank-dates',form('USER_Report133','','',warning),date],['other-error',form('USER_Report133','10/01/2026','10/20/2026',warning),new ReportError('PCNX_TIMEOUT','x')],['other-text',form('USER_Report133','10/01/2026','10/20/2026','<div role="dialog"><p>Future date entered. Continue?</p><button>OK</button><button>Cancel</button></div>'),date]]){
    const {r,key}=await f.retain(id,r=>r.page.setContent(html));
    assert.equal((await f.workers.autoCloseHeld(key,{job:{id,filters:census},error})).closed,false,id);assert.equal(r.page.isClosed(),false);
  }
});
test('own_report_viewer: requires the Process popup, registered frame, and current clear viewer proof',async t=>{
  const f=await fixture(t);
  async function register(r){
    await r.page.setContent(form());const guard=watchReportViewer(r,r.page,'census',HOME_BLOCKERS),pending=r.page.waitForEvent('popup');
    const process=await r.page.getByRole('button',{name:'Process',exact:true}).elementHandle();
    await process.evaluate((e,url)=>{e.onclick=()=>window.open(url);},viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic=1');
    assert.equal(await guard.process(process),true);await process.dispose();
    const viewer=await pending;assert.ok(await guard.waitForControls(viewer,10000));
    assert.equal(await guard.finish({preserve:true}),true);return viewer;
  }
  const {r,key}=await f.retain('viewer',register);
  assert.equal(r.ctx.pages().length,2);
  assert.deepEqual(await f.workers.autoCloseHeld(key,{job:{id:'viewer',filters:census},error:new ReportError('PCNX_TIMEOUT','x')}),{closed:true,verified:true,rule:'own_report_form+own_report_viewer'});
  const bad=await f.retain('viewer-dialog',async r=>{const viewer=await register(r);await viewer.frameLocator('#Viewer').locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<div role="dialog">Report warning</div>'));});
  assert.equal((await f.workers.autoCloseHeld(bad.key,{job:{id:'viewer-dialog',filters:census}})).closed,false);
  const unregistered=await f.retain('unregistered-viewer',async r=>{const v=await r.ctx.newPage();await v.goto(viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic=2');});
  assert.equal((await f.workers.autoCloseHeld(unregistered.key,{job:{id:'unregistered-viewer',filters:census}})).closed,false);
  const other=await f.retain('other-origin',async r=>{const v=await r.ctx.newPage();await v.goto('https://example.invalid/synthetic');});
  assert.equal((await f.workers.autoCloseHeld(other.key,{job:{id:'other-origin',filters:census}})).closed,false);
  for(const [id,change] of [
    ['opaque',p=>p.frameLocator('#Viewer').locator('body').evaluate(body=>{const host=document.createElement('div');body.append(host);host.attachShadow({mode:'closed'}).innerHTML='<input type="password">';})],
    ['changed-frame',async p=>{const frame=p.frames()[1];await frame.goto(`${viewerOrigin}/controls-replaced`);assert.match(frame.url(),/controls-replaced$/);}],
    ['native',async p=>{
      const prompt=p.waitForEvent('dialog');
      await p.frameLocator('#Viewer').locator('body').evaluate(()=>setTimeout(()=>alert('Synthetic review'),0));
      const dialog=await prompt;
      return ()=>dialog.dismiss(); // Fixture teardown after assertions. The connector never answers it.
    }]
  ]){
    let viewer,cleanup;
    const {r,key}=await f.retain(id,async r=>{viewer=await register(r);cleanup=await change(viewer);});
    try{
      assert.equal((await f.workers.autoCloseHeld(key,{job:{id,filters:census}})).closed,false,id);
      assert.equal(viewer.isClosed(),false,id);
    }finally{await cleanup?.();await r.ctx.close();f.workers.forget(key);}
  }
});
test('own_chart_view: a read-only chart page of a document job only',async t=>{
  const f=await fixture(t);
  const chart=taskChart();
  const ok=await f.retain('chart',chart);
  assert.deepEqual(await f.workers.autoCloseHeld(ok.key,{job:{id:'chart',filters:docs}}),{closed:true,verified:true,rule:'own_chart_view'});
  const report=await f.retain('chart-census',chart);
  assert.equal((await f.workers.autoCloseHeld(report.key,{job:{id:'chart-census',filters:census}})).closed,false);
  const signedOut=await f.retain('chart-login',taskChart('<button>Login with Enterprise Credentials</button>'));
  assert.equal((await f.workers.autoCloseHeld(signedOut.key,{job:{id:'chart-login',filters:docs}})).closed,false);
  const foreign=await f.retain('foreign-route',async r=>{const p=await chart(r);await p.evaluate(()=>{location.hash='/other';});});
  assert.equal((await f.workers.autoCloseHeld(foreign.key,{job:{id:'foreign-route',filters:docs}})).closed,false);
  const formOpen=await f.retain('chart-form',async r=>{const p=await taskChart('<button>Discard</button>')(r);await p.evaluate(()=>{location.hash='/form/printout';});});
  assert.equal((await f.workers.autoCloseHeld(formOpen.key,{job:{id:'chart-form',filters:docs}})).closed,false);
});
test('provenance, one attempt, failed close paths and a clean window are never auto-closed',async t=>{
  const f=await fixture(t);
  const lost=await f.retain('provenance',async r=>{const v=await r.ctx.newPage();r.ownedPages.delete(v);});
  assert.deepEqual(await classifyWorker(lost.r,{job:{filters:docs}}),{harmless:false,reason:'provenance'});
  assert.equal((await f.workers.autoCloseHeld(lost.key,{job:{id:'provenance',filters:docs}})).closed,false);
  assert.equal((await f.workers.autoCloseHeld(lost.key,{job:{id:'provenance',filters:docs}})).reason,'already_tried');
  const clean=await f.retain('clean',()=>{});
  assert.equal((await f.workers.autoCloseHeld(clean.key,{job:{id:'clean',filters:docs}})).reason,'clean_home');assert.equal(clean.r.page.isClosed(),false);
  f.workers.reasons.set(clean.key,'close_failed');f.workers.autoTried.delete(clean.key);
  assert.equal((await f.workers.autoCloseHeld(clean.key,{job:{id:'clean',filters:docs}})).reason,'close_path_failed');
  f.workers.autoCloseEnabled=false;const off=await f.retain('off',taskChart());
  assert.equal((await f.workers.autoCloseHeld(off.key,{job:{id:'off',filters:docs}})).reason,'disabled');assert.equal(off.r.page.isClosed(),false);
});
test('a failed main Home proof after the close is reported unverified',async t=>{
  const f=await fixture(t),{key}=await f.retain('unverified',taskChart());
  await f.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Main window dialog</div>'));
  assert.deepEqual(await f.workers.autoCloseHeld(key,{job:{id:'unverified',filters:docs}}),{closed:true,verified:false,rule:'own_chart_view'});
});
test('end to end: a document job\'s own chart page is closed, the queue never pauses, one alert line and a status count',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-autoclose-e2e-')),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  const nc=browser.newContext.bind(browser);browser.newContext=async o=>{const c=await nc(o);await c.route('**/*',route);return c;};
  const ctx=await browser.newContext(),page=await ctx.newPage();await page.goto(origin+'/#/home');
  const r=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(r,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:true}}});r.open=async()=>r.status();
  const app=await createServer({port:0,stateDir:dir,downloads:dir,runner:r,browserWorkers:4,alertWebhook:''});
  t.after(async()=>{try{await app.close();}finally{await browser.close();}});
  app.queue.documents=async(v,id,u,w)=>{await taskChart()(w);return {verified:true};};
  const j=app.queue.submit(docs),done=await app.queue.wait(j.id);await until(()=>!app.queue.busy);
  assert.equal(done.state,'complete');assert.equal(done.result.verified,true);assert.equal(app.queue.paused,false);assert.equal(app.workers.held.size,0);
  assert.equal(done.worker_hold.scope,'auto_closed');assert.equal(done.worker_hold.rule,'own_chart_view');assert.equal(done.cleanup_warning,undefined);
  const lines=(await readFile(path.join(dir,'private','alerts.jsonl'),'utf8')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
  assert.equal(lines.length,1);assert.deepEqual(Object.keys(lines[0]).sort(),['at','code','event','kind','report','since']);
  assert.equal(lines[0].event,'pcnx_window_auto_closed');assert.equal(lines[0].kind,'own_chart_view');assert.equal(lines[0].report,'patient-documents');assert.ok(!JSON.stringify(lines[0]).includes('00123'));
  const status=await (await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();
  assert.equal(status.browser_workers.auto_close.closed,1);assert.equal(status.hold_policy.auto_closed,1);assert.equal(status.hold,null);
});

// ---- Review fixes 3 and 11 (Nov 11 2026 safety review of workstream A) ----
test('review fix 3: a tab a person opened in the worker window (not created by the connector) blocks the auto-close',async t=>{
  const f=await fixture(t);
  // Ctrl+T: a page created by the browser, outside the connector's newPage path and with no owned opener.
  const human=await f.retain('human-tab',async r=>{const p=await Object.getPrototypeOf(r.ctx).newPage.call(r.ctx);await p.goto(origin+'/#/docking/view/chart');});
  assert.deepEqual(await classifyWorker(human.r,{job:{filters:docs}}),{harmless:false,reason:'provenance'});
  assert.equal((await f.workers.autoCloseHeld(human.key,{job:{id:'human-tab',filters:docs}})).closed,false);assert.equal(human.r.ctx.pages().length,2);
  // A popup opened by an owned page is owned through its opener, even before its popup event is handled.
  const popup=await f.retain('owned-popup',async r=>{await r.page.evaluate(()=>{window.open('about:blank');});await until(()=>r.ctx.pages().length===2);});
  const pc=await classifyWorker(popup.r,{job:{filters:docs}});assert.equal(pc.harmless,true);assert.equal(pc.rule,'blank_popup');
});
test('review fix 3: own_chart_view needs positive identification: no field holding a value and no save-type control',async t=>{
  const f=await fixture(t);
  for(const [id,html] of [['typed-note','<input aria-label="Note text" value="typed by a person">'],['textarea','<textarea>draft words</textarea>'],['editable','<div contenteditable="true">unsaved text</div>'],['checked','<input type="checkbox" aria-label="Agree" checked>'],['save','<button>Save</button>'],['sign','<button>Sign and Submit</button>'],['finalize','<button aria-label="Finalize note">F</button>']]){
    const {r,key}=await f.retain(id,taskChart(html));
    assert.equal((await f.workers.autoCloseHeld(key,{job:{id,filters:docs}})).closed,false,id);assert.equal(r.ctx.pages().length,2,id);
    await r.ctx.close();f.workers.forget(key); // free the slot for the next case
  }
  // Only the original global query typed by this document job qualifies.
  const ok=await f.retain('search-only',taskChart('<input aria-label="Read only" value="x" readonly><input type="hidden" value="y">'));
  const chart=ok.r.ctx.pages()[1],input=await chart.getByRole('textbox',{name:'What can I help you find?'}).elementHandle();
  await input.fill('00123');
  assert.equal(await pageKind(chart,{anchor:false,task:true,job:{filters:docs}}),'unknown');
  await rememberOwnedSearch(chart,input,'00123','document');
  await input.fill('replacement');await input.fill('00123');
  assert.equal(await pageKind(chart,{anchor:false,task:true,job:{filters:docs}}),'unknown');
  await rememberOwnedSearch(chart,input,'00123','document');
  await input.dispose();
  assert.equal((await f.workers.autoCloseHeld(ok.key,{job:{id:'search-only',filters:docs}})).rule,'own_chart_view');
});
test('review fix 3: a chart view on the anchor, or on a page with an opener, is never own_chart_view',async t=>{
  const f=await fixture(t);
  const anchor=await f.retain('anchor-chart',r=>r.page.evaluate(()=>{location.hash='/docking/view/chart';}));
  assert.equal((await f.workers.autoCloseHeld(anchor.key,{job:{id:'anchor-chart',filters:docs}})).closed,false);
  // The opener check, isolated: even a page marked as a task page is not a chart view when something opened it.
  const r=await f.workers.acquire('opener');
  const pop=r.ctx.waitForEvent('page');await r.page.evaluate(()=>{window.open('/#/docking/view/chart');});const p=await pop;await p.waitForLoadState('domcontentloaded');
  assert.equal(await pageKind(p,{anchor:false,task:true,job:{filters:docs}}),'unknown');
  const own=await taskChart()(r);assert.equal(await pageKind(own,{anchor:false,task:true,job:{filters:docs}}),'own_chart_view');
});
test('review fix 11: home_clean needs Logout and the Divine banner, not only the #/home hash',async t=>{
  const f=await fixture(t);
  const {key}=await f.retain('bare-home',async r=>{await r.page.setContent('<p>Some other page</p>');await r.page.evaluate(()=>{location.hash='/home';});await taskChart()(r);});
  assert.deepEqual(await f.workers.autoCloseHeld(key,{job:{id:'bare-home',filters:docs}}),{closed:false,reason:'not_on_list'});
});test('review fix 5: Connect and the status hold block report worker windows still out of the pool',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-autoclose-out-')),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  const nc=browser.newContext.bind(browser);browser.newContext=async o=>{const c=await nc(o);await c.route('**/*',route);return c;};
  const ctx=await browser.newContext(),page=await ctx.newPage();await page.goto(origin+'/#/home');
  const r=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(r,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:true}}});r.open=async()=>r.status();r.connect=async()=>r.status();
  const app=await createServer({port:0,stateDir:dir,downloads:dir,runner:r,browserWorkers:4,alertWebhook:''});
  t.after(async()=>{
    try{await app.close({forceWorkerReview:true});}
    catch(e){if(e.code!=='SHUTDOWN_INCOMPLETE')throw e;t.diagnostic('Fixture teardown is retrying after a bounded browser-close timeout.');}
    finally{
      try{await browser.close();if(app.server.listening)await app.close({forceWorkerReview:true});}
      finally{if(app.server.listening){app.server.closeAllConnections();app.server.close();}}
    }
    assert.equal(app.server.listening,false);
  });
  // A chart page with text a person typed is not harmless: the window goes out of the pool, the queue keeps running.
  app.queue.documents=async(v,id,u,w)=>{await taskChart('<textarea>typed</textarea>')(w);return {verified:true};};
  const j=app.queue.submit(docs);await app.queue.wait(j.id);await until(()=>!app.queue.busy);
  assert.equal(app.workers.outs.size,1);assert.equal(app.queue.paused,false);
  const headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'};
  const c=await fetch(app.base+'/api/session/open',{method:'POST',headers,body:'{"interactive":false}'});const body=await c.json();
  assert.equal(c.status,200,JSON.stringify(body));assert.equal(body.worker_windows_out,1);
  app.queue.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED'});
  const st=await (await fetch(app.base+'/api/status',{headers})).json();assert.equal(st.hold.worker_windows_out,1);
});
