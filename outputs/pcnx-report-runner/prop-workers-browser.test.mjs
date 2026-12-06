// Real-Chrome reproductions of the worker-area open defects whose evidence lives in the DOM or in Playwright's page
// ownership: DEFECT-WORKERS-04 (cancel), -06 (a person's tab), -07 (typed text / a frame on Home). The REAL
// BrowserWorkers, Runner, harmless-close and teardown proofs run against synthetic routed pages (the same fixture as
// worker-autoclose.test.mjs), in ONE headless browser for the whole file. These pin the current behaviour; the
// properties that a fix must satisfy are the todo tests in prop-workers-pool / prop-workers-close.
import './test-routing-exemption.mjs';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Runner,ReportError,origin} from './report.mjs';
import {BrowserWorkers,CAREFUL_CANCEL,KEEP_PERSON_TABS} from './browser-workers.mjs';
import {pageKind} from './harmless-close.mjs';

const home='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?">';
const docs={report:'patient-documents',action:'index',patid:'000999',format:'json',programs:['ALL']};
let browser,dir;
before(async()=>{browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-propworkers-'));});
after(async()=>{await browser?.close();if(dir)await rm(dir,{recursive:true,force:true});});

async function fixture(t){
  const ctx=await browser.newContext(),route=r=>r.fulfill({contentType:'text/html',body:home});
  await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:false}}});owner.open=async()=>owner.status();
  const made=[];
  const newContext=browser.newContext.bind(browser);
  const workers=new BrowserWorkers(owner,4);
  // Route worker contexts too (only those this test creates).
  browser.newContext=async options=>{const c=await newContext(options);made.push(c);await c.route('**/*',route);return c;};
  t.after(async()=>{browser.newContext=newContext;try{await workers.close();}catch{}for(const c of made)await c.close().catch(()=>{});await ctx.close().catch(()=>{});});
  const retain=async(id,html)=>{const r=await workers.acquire(id);if(html)await r.page.setContent(html);assert.equal(await workers.release(id,{preserve:true}),false);return {r,key:workers.heldKey(id)};};
  return {workers,owner,retain};
}

test('DEFECT-WORKERS-07 pin (real browser) | Home with text typed into an editable region is clean Home to the classifier, and with a blank popup the window is auto-closed, discarding the text',async t=>{
  const f=await fixture(t);
  const {r,key}=await f.retain('typed',home+'<div contenteditable="true" aria-label="Note">unsaved synthetic text</div>');
  assert.equal(await pageKind(r.page,{anchor:true,job:{filters:docs}}),'home_clean');
  await r.ctx.newPage();
  const res=await f.workers.autoCloseHeld(key,{job:{id:'typed',filters:docs},error:new ReportError('PCNX_TIMEOUT','synthetic')});
  assert.deepEqual(res,{closed:true,verified:true,rule:'blank_popup'});assert.equal(r.ctx,null);assert.equal(f.workers.held.size,0);
});
test('DEFECT-WORKERS-07 pin (real browser) | a retained window at Home holding an embedded frame with a filled field, or a filled textarea, passes the Home proof and is closed when its out is resolved',async t=>{
  const f=await fixture(t);
  for(const [id,extra] of [['frame','<iframe srcdoc="<input value=&quot;typed synthetic&quot;>"></iframe>'],['textarea','<textarea aria-label="Note">typed synthetic</textarea>']]){
    const {r,key}=await f.retain(id,home+extra);const page=r.page;
    f.workers.markOut(key,{job_id:id,code:'WORKER_REVIEW_REQUIRED',report:'patient-documents',since:new Date().toISOString()});
    assert.equal(await f.workers.resolveOuts(),1,id);assert.equal(page.isClosed(),true,id);assert.equal(f.workers.held.has(key),false,id);
  }
});
// Dec 3 2026: the stricter clean Home is built behind HOME_BLOCKER_SWITCHES, all off (the two pins above stay true by default).
// Switched on, in real Chrome: the in-page count and both paths on the recorded pages, and the fixture Home page still clean.
test('DEFECT-WORKERS-07 switched on (real browser) | TESTED | with its form switched on, typed text, a Save-type button or a frame keeps the window in both paths; the fixture Home page is still clean Home',async t=>{
  const {HOME_BLOCKER_FORMS,HOME_BLOCKER_SWITCHES}=await import('./harmless-close.mjs'),{homeFormsInPage}=await import('./report.mjs');
  const f=await fixture(t),saved={...HOME_BLOCKER_SWITCHES};
  const set=on=>{for(const k of HOME_BLOCKER_FORMS)HOME_BLOCKER_SWITCHES[k]=on.includes(k);};
  t.after(()=>Object.assign(HOME_BLOCKER_SWITCHES,saved));
  const cases=[
    ['typed_text','editable','<div contenteditable="true" aria-label="Note">unsaved synthetic text</div>',{typed_text:1,save_control:0,frame:0}],
    ['typed_text','textarea','<textarea aria-label="Note">typed synthetic</textarea>',{typed_text:1,save_control:0,frame:0}],
    ['frame','frame','<iframe srcdoc="<input value=&quot;typed synthetic&quot;>"></iframe>',{typed_text:0,save_control:0,frame:1}],
    ['save_control','save','<button>Save</button>',{typed_text:0,save_control:1,frame:0}]];
  // Narrow recognition: empty, hidden, read-only or zero-size content is not counted.
  const quiet='<textarea aria-label="Empty"></textarea><div contenteditable="true"> </div><input readonly value="synthetic"><input type="checkbox" checked><iframe style="display:none"></iframe><iframe width="0" height="0" style="border:0"></iframe><button style="display:none">Save</button>';
  try{
    for(const [form,id,extra,counts] of cases){
      set([form]);
      const {r,key}=await f.retain(id,home+extra);const page=r.page;
      assert.deepEqual(await page.evaluate(homeFormsInPage),counts,id);
      assert.equal(await pageKind(page,{anchor:true,job:{filters:docs}}),'unknown',id);
      if(id==='editable'){
        await r.ctx.newPage();
        assert.deepEqual(await f.workers.autoCloseHeld(key,{job:{id,filters:docs},error:new ReportError('PCNX_TIMEOUT','synthetic')}),{closed:false,reason:'not_on_list'});
        for(const p of r.ctx.pages())if(p!==page)await p.close();
      }
      f.workers.markOut(key,{job_id:id,code:'WORKER_REVIEW_REQUIRED',report:'patient-documents',since:new Date().toISOString()});
      assert.equal(await f.workers.resolveOuts(),0,id);assert.equal(page.isClosed(),false,id);assert.equal(f.workers.held.has(key),true,id);
      // Off again (the default), the same window is returned as today.
      set([]);
      assert.equal(await f.workers.resolveOuts(),1,id);assert.equal(page.isClosed(),true,id);
    }
    set([...HOME_BLOCKER_FORMS]);
    for(const [id,html] of [['plain',home],['quiet',home+quiet]]){
      const {r,key}=await f.retain(id,html);const page=r.page;
      assert.deepEqual(await page.evaluate(homeFormsInPage),{typed_text:0,save_control:0,frame:0},id);
      assert.equal(await pageKind(page,{anchor:true,job:{filters:docs}}),'home_clean',id);
      f.workers.markOut(key,{job_id:id,code:'WORKER_REVIEW_REQUIRED',report:'patient-documents',since:new Date().toISOString()});
      assert.equal(await f.workers.resolveOuts(),1,id);assert.equal(page.isClosed(),true,id);
    }
  }finally{Object.assign(HOME_BLOCKER_SWITCHES,saved);}
});
test('DEFECT-WORKERS-06 pin (real browser) | a tab a person opened in a retained window (not created by the connector) is closed with it once both are at clean Home',async t=>{
  const f=await fixture(t);
  const {r,key}=await f.retain('tab',null);
  const tab=await Object.getPrototypeOf(r.ctx).newPage.call(r.ctx);await tab.goto(origin+'/#/home');
  assert.equal(r.ownedPages.has(tab),false,'the person\'s tab must not be owned');
  f.workers.markOut(key,{job_id:'tab',code:'WORKER_REVIEW_REQUIRED',report:'patient-documents',since:new Date().toISOString()});
  assert.equal(await f.workers.resolveOuts(),1);assert.equal(tab.isClosed(),true);assert.equal(f.workers.held.has(key),false);
});
test('DEFECT-WORKERS-04 pin (real browser) | cancel() closes an active worker window that shows a dialog, without any Home proof',async t=>{
  const f=await fixture(t);
  const r=await f.workers.acquire('busy');await r.page.setContent(home+'<div role="dialog"><p>Synthetic unsaved dialog</p><button>OK</button></div>');
  const page=r.page;await f.workers.cancel();
  assert.equal(page.isClosed(),true);
});
// DEFECT-WORKERS-06 is built behind KEEP_PERSON_TABS, off by default (the pin above is the default behaviour).
test('DEFECT-WORKERS-06 with KEEP_PERSON_TABS on (real browser) | a retained window holding a tab a person opened stays retained at clean Home, and returns to the pool once the person closes the tab',async t=>{
  const was={...KEEP_PERSON_TABS};KEEP_PERSON_TABS.enabled=true;t.after(()=>Object.assign(KEEP_PERSON_TABS,was));
  const f=await fixture(t);
  const {r,key}=await f.retain('tab',null);const anchor=r.page;
  const tab=await Object.getPrototypeOf(r.ctx).newPage.call(r.ctx);await tab.goto(origin+'/#/home');
  assert.equal(r.ownedPages.has(tab),false,'the person\'s tab must not be owned');
  f.workers.markOut(key,{job_id:'tab',code:'WORKER_REVIEW_REQUIRED',report:'patient-documents',since:new Date().toISOString()});
  assert.equal(await f.workers.resolveOuts(),0);assert.equal(tab.isClosed(),false);assert.equal(anchor.isClosed(),false);assert.equal(f.workers.held.has(key),true);
  await tab.close();
  assert.equal(await f.workers.resolveOuts(),1);assert.equal(anchor.isClosed(),true);assert.equal(f.workers.held.has(key),false);
});
// DEFECT-WORKERS-04 is built behind CAREFUL_CANCEL, off by default (the pin above is the default behaviour).
test('DEFECT-WORKERS-04 with CAREFUL_CANCEL on (real browser) | cancel() keeps a worker window that shows a dialog and closes one proved at clean Home, within the proof budget',async t=>{
  const was={...CAREFUL_CANCEL};CAREFUL_CANCEL.enabled=true;t.after(()=>Object.assign(CAREFUL_CANCEL,was));
  const f=await fixture(t);
  const busy=await f.workers.acquire('busy');await busy.page.setContent(home+'<div role="dialog"><p>Synthetic unsaved dialog</p><button>OK</button></div>');
  const clean=await f.workers.acquire('clean');
  const kept=busy.page,closed=clean.page;
  const t0=performance.now();await f.workers.cancel();const ms=performance.now()-t0;
  assert.equal(kept.isClosed(),false,'the dialog window was closed');
  assert.equal(closed.isClosed(),true,'the clean Home window was kept');
  assert.ok(ms<CAREFUL_CANCEL.proofMs+2000,`cancel took ${Math.round(ms)} ms`);
});
