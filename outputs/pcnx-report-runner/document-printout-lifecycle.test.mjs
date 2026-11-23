import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {origin,provider} from './report.mjs';
import {openPrintoutViewer,printout} from './document-printout.mjs';
import {viewerOrigin} from './report-viewer-proof.mjs';

test('printout waits only for its issuing page popup and leaves unrelated user work open',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),ctx=await browser.newContext(),task=await ctx.newPage(),user=await ctx.newPage();t.after(()=>browser.close());
 await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<button onclick="window.processClicked=true">Process</button><input id="draft" value="UNSAVED_SYNTHETIC">'}));
 await task.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});await user.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});
 const waiting=openPrintoutViewer(task,{timeout:20000});waiting.catch(()=>{});await task.waitForFunction(()=>window.processClicked===true);
 const otherPopup=user.waitForEvent('popup',{timeout:10000});otherPopup.catch(()=>{});await user.evaluate(()=>window.open('/unrelated-user-work','_blank'));const unrelated=await otherPopup;await unrelated.waitForLoadState('domcontentloaded',{timeout:10000});
 await task.evaluate(()=>window.open('/owned-printout','_blank'));const viewer=await waiting;await viewer.waitForLoadState('domcontentloaded',{timeout:10000});
 assert.equal(await viewer.opener(),task);assert.notEqual(viewer,unrelated);assert.match(viewer.url(),/\/owned-printout$/);await viewer.close();assert.equal(unrelated.isClosed(),false);assert.equal(await unrelated.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(await user.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(task.isClosed(),false);assert.equal(user.isClosed(),false);
});

test('printout cleanup requires current proof and keeps received files when a late prompt appears',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-printout-viewer-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const ctx=await browser.newContext(),doc=await ctx.newPage();
 const v={form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-09'},identity={patid:'123',name:'ALPHA EXAMPLE'};
 await doc.setContent(`<p>PROGRESS NOTE PRINTOUT</p><p>Parameters Selected: Patient: EXAMPLE,ALPHA (123), Date Range: 7/8/2026 - 7/9/2026</p><p>Provider: ${provider}</p><p>Patient Name (PATID): EXAMPLE,ALPHA (123)</p><p>Date of Service: 07/08/2026</p>`);
 const pdf=await doc.pdf();await ctx.close();
 for(const kind of ['supported','sign-in','verification without Export','late verification','worker late verification'])await t.test(kind,async()=>{
  const ctx=await browser.newContext({acceptDownloads:true});
  try{
   const task=await ctx.newPage(),popupPath='/AvatarNX-ReportViewer/View.aspx?synthetic=1',signIn='https://login.example.invalid/synthetic',late=kind.includes('late');
   const popUrl=kind==='sign-in'?signIn:viewerOrigin+popupPath;
   const form=`<input aria-label="PATID search" value="EXAMPLE,ALPHA (123)"><button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div><input aria-label="Start Date date"><input aria-label="End Date date"><button onclick="window.opens=(window.opens||0)+1;window.open('${popUrl}')">Process</button>`;
   const controls=kind==='verification without Export'?'<h1>Verification required</h1><input aria-label="Enter your code">':
    `<button onclick="opts.hidden=false">Export</button><div id="opts" hidden><select id="FormatOptions"><option>Adobe Acrobat (PDF)</option></select><button onclick="location.href='/download';${late?'warning.hidden=false':''}">Ok</button></div><div hidden id="warning" role="alertdialog">Verification required</div>`;
   await ctx.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/download')return route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename="synthetic.pdf"'},body:pdf});
    return route.fulfill({contentType:'text/html',body:url.origin===origin?form:url.href===signIn?'<h1>Sign in</h1><input type="password">':url.pathname==='/controls'?controls:'<iframe id="Viewer" src="/controls"></iframe>'});
   });
   await task.goto(`${origin}/#/printout`);
   let viewer;
   task.on('popup',p=>{
    viewer=p;
    if(kind==='verification without Export'){
     const selector=p.waitForSelector.bind(p);
     p.waitForSelector=async(...args)=>{
      const holder=await selector(...args),content=holder.contentFrame.bind(holder);
      holder.contentFrame=async()=>{const frame=await content(),role=frame.getByRole.bind(frame);
       frame.getByRole=(...args)=>{const button=role(...args),wait=button.waitFor.bind(button);button.waitFor=opts=>wait({...opts,timeout:100});return button;};return frame;};
      return holder;
     };
    }
   });
   const runner={page:task,ctx,preserveTaskReview:kind.startsWith('worker')},remembered=[];
   const run=printout(runner,v,kind.replaceAll(' ','-'),dir,identity,()=>{},async (field,value)=>{
    assert.equal(await field.inputValue(),value);remembered.push(await field.getAttribute('aria-label'));
   });
   const supported=kind==='supported';
   if(supported)assert.equal((await run).document_identity_verified,true);
   else await assert.rejects(run,e=>e.code==='WORKER_REVIEW_REQUIRED'&&e.preserve_viewer===true&&e.worker_review_required===true);
   assert.deepEqual(remembered,['PATID search','Start Date date','End Date date']);
   assert.equal(await task.evaluate(()=>window.opens),1);
   assert.equal(viewer.isClosed(),supported);
   if(late){const id=kind.replaceAll(' ','-');assert.deepEqual(await readFile(path.join(dir,`${id}.pdf`)),pdf);assert.equal(JSON.parse(await readFile(path.join(dir,`${id}.printout-review.json`))).document_identity_verified,true);}
  }finally{await ctx.close();}
 });
});
