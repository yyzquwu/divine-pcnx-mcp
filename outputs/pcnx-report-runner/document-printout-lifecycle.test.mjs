import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {origin} from './report.mjs';
import {openPrintoutViewer} from './document-printout.mjs';

test('printout waits only for its issuing page popup and leaves unrelated user work open',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),ctx=await browser.newContext(),task=await ctx.newPage(),user=await ctx.newPage();t.after(()=>browser.close());
 await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<button onclick="window.processClicked=true">Process</button><input id="draft" value="UNSAVED_SYNTHETIC">'}));
 await task.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});await user.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});
 const waiting=openPrintoutViewer(task,{timeout:20000});waiting.catch(()=>{});await task.waitForFunction(()=>window.processClicked===true);
 const otherPopup=user.waitForEvent('popup',{timeout:10000});otherPopup.catch(()=>{});await user.evaluate(()=>window.open('/unrelated-user-work','_blank'));const unrelated=await otherPopup;await unrelated.waitForLoadState('domcontentloaded',{timeout:10000});
 await task.evaluate(()=>window.open('/owned-printout','_blank'));const viewer=await waiting;await viewer.waitForLoadState('domcontentloaded',{timeout:10000});
 assert.equal(await viewer.opener(),task);assert.notEqual(viewer,unrelated);assert.match(viewer.url(),/\/owned-printout$/);await viewer.close();assert.equal(unrelated.isClosed(),false);assert.equal(await unrelated.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(await user.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(task.isClosed(),false);assert.equal(user.isClosed(),false);
});
