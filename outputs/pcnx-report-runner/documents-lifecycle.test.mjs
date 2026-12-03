import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin} from './report.mjs';
import {documents,validateDocuments} from './documents.mjs';

async function fixture(t){
 const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true}),ctx=await browser.newContext(),anchor=await ctx.newPage(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-doc-life-'));
 t.after(()=>releaseBrowser(browser));
 const html='<div>AVPM | DIVI | Fictional provider</div><button id="logout">Logout</button><input aria-label="What can I help you find?" oninput="candidate.hidden=!this.value;if(this.value&&window.changeSearch)this.value=\'changed\'"><table id="candidate" hidden><tr><td>ALPHA EXAMPLE (000123)</td></tr></table>';
 await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await anchor.goto(origin+'/#/home');await anchor.evaluate(()=>sessionStorage.setItem('fixture_auth','synthetic-session'));
 const r=new Runner(dir);Object.assign(r,{browser,ctx,page:anchor,headless:true,auth:{cfg:{reuse_session:true,headless:true},vault:{save:async(kind,value)=>{saves.push({kind,value});if(cacheFault)throw Error('cache unavailable');}}},canAutoSignIn:async()=>false});
 let opens=0,releases=0,cacheFault=false;const saves=[],tasks=[],markers=[],acquire=r.acquireTaskPage.bind(r);
 r.open=async()=>{opens++;return {state:'ready'};};r.close=async()=>{throw Error('Document workflow must not close its authenticated browser.');};
 r.acquireTaskPage=async()=>{const task=await acquire();tasks.push(task.page);markers.push(await task.page.evaluate(()=>sessionStorage.getItem('fixture_auth')));return {page:task.page,release:async()=>{releases++;await task.release();}};};
 const run=(v={action:'lookup',query:'123'})=>documents(r,validateDocuments(v),randomUUID(),dir,()=>{});
 return {browser,ctx,anchor,r,dir,saves,tasks,markers,run,counts:()=>({opens,releases}),failCache:()=>{cacheFault=true;}};
}

test('lookup and needs-selection returns checkpoint authentication without rewriting unchanged state',async t=>{
 const f=await fixture(t),first=await f.run(),second=await f.run({action:'index',query:'OTHER PERSON'});
 assert.equal(first.candidates.length,1);assert.equal(second.state,'needs_selection');assert.equal(second.identity_verified,false);assert.equal(JSON.parse(await readFile(second.source_file,'utf8')).state,'needs_selection');
 assert.deepEqual(f.counts(),{opens:2,releases:2});assert.equal(f.tasks.length,2);assert.notEqual(f.tasks[0],f.tasks[1]);assert.ok(f.tasks.every(p=>p.isClosed()));assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.r.page,f.anchor);assert.equal(f.r.ctx,f.ctx);assert.equal(f.r.browser,f.browser);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);assert.equal(await f.anchor.locator('input').inputValue(),'');assert.equal(await f.anchor.evaluate(()=>sessionStorage.getItem('fixture_auth')),'synthetic-session');assert.deepEqual(f.markers,['synthetic-session','synthetic-session']);assert.equal(f.saves.filter(s=>s.kind==='session').length,1);assert.equal(f.r.authStats.session_unchanged,1);assert.deepEqual(f.saves.at(-1).value,f.r.auth.session);
});

test('failed owned reads release only their own page and still checkpoint valid authentication',async t=>{
 const f=await fixture(t),acquire=f.r.acquireTaskPage;f.r.acquireTaskPage=async()=>{const task=await acquire();await task.page.evaluate(()=>window.changeSearch=true);return task;};
 await assert.rejects(f.run(),e=>e.code==='SEARCH_CHANGED');assert.deepEqual(f.counts(),{opens:1,releases:1});assert.equal(f.tasks[0].isClosed(),true);assert.equal(f.anchor.isClosed(),false);assert.equal(f.r.page,f.anchor);assert.equal(f.r.busy,false);assert.equal(f.saves.filter(s=>s.kind==='session').length,1);
});

test('verified token rotation seeds the next task while a later anchor refresh takes precedence',async t=>{
 const f=await fixture(t),acquire=f.r.acquireTaskPage;let first=true;
 f.r.acquireTaskPage=async()=>{const task=await acquire();if(first){first=false;await task.page.evaluate(()=>sessionStorage.setItem('fixture_auth','verified-rotation'));}return task;};
 await f.run();await f.run();assert.deepEqual(f.markers,['synthetic-session','verified-rotation']);assert.equal(await f.anchor.evaluate(()=>sessionStorage.getItem('fixture_auth')),'synthetic-session');
 await f.anchor.evaluate(()=>sessionStorage.setItem('fixture_auth','newer-anchor-token'));await f.run();assert.equal(f.markers.at(-1),'newer-anchor-token');assert.ok(f.tasks.every(p=>p.isClosed()));assert.equal(f.r.page,f.anchor);assert.equal(f.saves.filter(s=>s.kind==='session').length,2);assert.equal(f.r.authStats.session_unchanged,1);assert.deepEqual(f.saves.at(-1).value.session_storage[origin],[['fixture_auth','newer-anchor-token']]);
});

test('cache failures cannot invalidate a completed document result or close the authenticated context',async t=>{
 const f=await fixture(t);f.failCache();const result=await f.run();assert.equal(result.candidates.length,1);assert.ok(await readFile(result.source_file));assert.equal(f.r.page,f.anchor);assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);assert.deepEqual(f.counts(),{opens:1,releases:1});
});

test('a recognized stale report cannot block a fresh document page or change its preserved filters',async t=>{
 const f=await fixture(t);await f.anchor.goto(origin+'/#/form/report');await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_USER_Report133">Process</button><input id="draft" value="PRESERVED_REPORT_FILTER">'));
 const result=await f.run();assert.equal(result.candidates.length,1);assert.equal(f.anchor.url(),origin+'/#/form/report');assert.equal(await f.anchor.locator('#draft').inputValue(),'PRESERVED_REPORT_FILTER');assert.deepEqual(f.counts(),{opens:1,releases:1});assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.r.page,f.anchor);
 await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button id="nxSubmitButton_USER_Report170">Other report</button>'));
 await assert.rejects(f.run(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(f.counts(),{opens:1,releases:1});assert.equal(await f.anchor.locator('#draft').inputValue(),'PRESERVED_REPORT_FILTER');
});

test('a sign-in redirect on the owned page cannot overwrite the previously saved session',async t=>{
 const f=await fixture(t);await f.run();const before=f.saves.length,acquire=f.r.acquireTaskPage;
 f.r.acquireTaskPage=async()=>{const task=await acquire();await task.page.evaluate(()=>sessionStorage.setItem('fixture_auth','unverified-rotation'));await task.page.goto('https://login.microsoftonline.com/fictional');return task;};
 await assert.rejects(f.run(),e=>e.code==='UNVERIFIED_ORIGIN');assert.equal(f.saves.length,before);assert.equal(f.r.page,f.anchor);assert.deepEqual(f.ctx.pages(),[f.anchor]);assert.equal(f.browser.isConnected(),true);assert.equal(f.r.busy,false);
 f.r.acquireTaskPage=acquire;assert.equal((await f.r.status()).state,'sign_in_required');await assert.rejects(f.run(),e=>e.code==='SIGN_IN_REQUIRED');assert.equal(f.saves.length,before);assert.equal((await Runner.prototype.open.call(f.r,{interactive:true})).state,'ready');await f.run();assert.equal(f.markers.at(-1),'synthetic-session');
});

test('pre-existing forms and failed sign-in preflight never acquire, save, discard or close user work',async t=>{
 const f=await fixture(t);await f.anchor.goto(origin+'/#/form/unowned');await f.anchor.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<button>Discard</button><input id="draft" value="UNSAVED_SYNTHETIC">'));
 await assert.rejects(f.run(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(f.counts(),{opens:0,releases:0});assert.equal(await f.anchor.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(f.saves.length,0);assert.equal(f.tasks.length,0);assert.equal(f.anchor.isClosed(),false);
 await f.anchor.goto(origin+'/#/home');await f.anchor.reload();f.r.status=async()=>({state:'sign_in_required'});await assert.rejects(f.run(),e=>e.code==='SIGN_IN_REQUIRED');assert.deepEqual(f.counts(),{opens:1,releases:0});assert.equal(f.tasks.length,0);assert.equal(f.saves.length,0);assert.equal(f.r.page,f.anchor);assert.equal(f.browser.isConnected(),true);
});
