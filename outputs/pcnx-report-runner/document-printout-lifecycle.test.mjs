import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdtemp,readFile,access,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {origin,provider} from './report.mjs';
import {openPrintoutViewer,printout} from './document-printout.mjs';
import {originalViewerPages,viewerOrigin} from './report-viewer-proof.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {workerReviewJournal} from './hold-policy.mjs';
import {Store} from './store.mjs';

const launch=()=>chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,
 args:['--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});

test('printout refuses a foreign popup and leaves unrelated user work open',async t=>{
 const browser=await launch(),ctx=await browser.newContext(),task=await ctx.newPage(),user=await ctx.newPage();t.after(async()=>{await ctx.close();await browser.close();});
 await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<button onclick="window.processClicked=true">Process</button><input id="draft" value="UNSAVED_SYNTHETIC">'}));
 await task.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});await user.goto(origin+'/#/home',{waitUntil:'domcontentloaded',timeout:10000});
 const waiting=openPrintoutViewer(task,{timeout:20000});waiting.catch(()=>{});await task.waitForFunction(()=>window.processClicked===true);
 const otherPopup=user.waitForEvent('popup',{timeout:10000});otherPopup.catch(()=>{});await user.evaluate(()=>window.open('/unrelated-user-work','_blank'));const unrelated=await otherPopup;await unrelated.waitForLoadState('domcontentloaded',{timeout:10000});
 await assert.rejects(waiting,/requires review/);
 assert.equal(await unrelated.opener(),user);assert.equal(unrelated.isClosed(),false);assert.equal(await unrelated.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(await user.locator('#draft').inputValue(),'UNSAVED_SYNTHETIC');assert.equal(task.isClosed(),false);assert.equal(user.isClosed(),false);
});

test('Process ownership requires a synchronous call from the pinned native click handler',async t=>{
 const browser=await launch();t.after(()=>browser.close());
 const viewerUrl=viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic=causality';
 for(const mode of ['immediate','blank then navigate','old microtask','old timer','current timer','native listener','replaced Process','target reuse','other frame'])
  await t.test(mode,async()=>{
   const ctx=await browser.newContext();
   try{
    const task=await ctx.newPage();
    const handler={
     immediate:'window.open(viewerUrl)',
     'blank then navigate':"window.open('about:blank').location.href=viewerUrl",
     'old microtask':'releaseOld()',
     'old timer':'oldReady=true',
     'current timer':'setTimeout(()=>window.open(viewerUrl),0)',
     'native listener':null,
     'replaced Process':'window.open(viewerUrl)',
     'target reuse':"window.open(viewerUrl,'_self')",
     'other frame':"document.querySelector('iframe').contentWindow.open(viewerUrl)"
    }[mode];
    const form=`<button id="process">Process</button>${mode==='other frame'?'<iframe srcdoc="<p>Synthetic child</p>"></iframe>':''}<script>
      const viewerUrl=${JSON.stringify(viewerUrl)};
      window.actions=0;window.opens=0;
      function openOld(){window.opens++;window.open(viewerUrl);}
      let releaseOld,oldReady=false;
      ${mode==='old microtask'?'new Promise(resolve=>{releaseOld=resolve;}).then(openOld);':''}
      ${mode==='old timer'?'const timer=setInterval(()=>{if(oldReady){clearInterval(timer);openOld();}},50);':''}
      const process=document.getElementById('process');
      ${handler===null?'process.addEventListener("click",()=>{window.actions++;window.open(viewerUrl);});':`process.onclick=()=>{window.actions++;${handler};};`}
      window.originalHandler=process.onclick;window.originalOpen=window.open;
      ${mode==='replaced Process'? `process.onmousedown=()=>{
        const replacement=process.cloneNode(true);
        replacement.onclick=()=>{window.actions++;window.open(viewerUrl);};
        process.replaceWith(replacement);
      };`:''}
    </script>`;
    await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',
     body:new URL(route.request().url()).origin===origin?form:'<input id="draft" value="SYNTHETIC">'}));
    await task.goto(origin+'/#/printout');
    const accepted=mode==='immediate'||mode==='blank then navigate';
    const untouched=mode==='native listener'||mode==='replaced Process';
    const popup=untouched||mode==='target reuse'?null:task.waitForEvent('popup',{timeout:6000});
    popup?.catch(()=>{});
    const result=openPrintoutViewer(task,{timeout:6000});
    if(accepted)assert.equal(await result,await popup);
    else await assert.rejects(result,{code:'WORKER_REVIEW_REQUIRED',worker_review_required:true});
    assert.equal(await task.evaluate(()=>window.actions),untouched?0:1);
    assert.equal(await task.evaluate(()=>process.onclick===window.originalHandler&&window.open===window.originalOpen),true);
    if(popup){
     const viewer=await popup;
     assert.equal(viewer.isClosed(),false);
     assert.equal(await viewer.locator('#draft').inputValue(),'SYNTHETIC');
    }else assert.deepEqual(ctx.pages(),[task]);
    assert.equal(task.isClosed(),false);
    assert.equal(task.url(),origin+'/#/printout');
   }finally{await ctx.close();}
  });
});

test('printout requires verified receipt before saving and retains verified files on later review',async t=>{
 const browser=await launch();t.after(()=>browser.close());
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-printout-viewer-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const ctx=await browser.newContext(),doc=await ctx.newPage();
 const v={form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-09'},identity={patid:'123',name:'ALPHA EXAMPLE'};
 await doc.setContent(`<p>PROGRESS NOTE PRINTOUT</p><p>Parameters Selected: Patient: EXAMPLE,ALPHA (123), Date Range: 7/8/2026 - 7/9/2026</p><p>Provider: ${provider}</p><p>Patient Name (PATID): EXAMPLE,ALPHA (123)</p><p>Date of Service: 07/08/2026</p>`);
 const pdf=await doc.pdf();
 await doc.evaluate(()=>{for(const p of document.querySelectorAll('p'))p.textContent=p.textContent.replaceAll('(123)','(456)');});
 const wrongPdf=await doc.pdf();await ctx.close();
 for(const kind of ['supported','earlier popup','sign-in','verification without Export','warning before receipt','lost popup','foreign attachment','warning after receipt','wrong identity after receipt'])await t.test(kind,async()=>{
  const ctx=await browser.newContext({acceptDownloads:true});
  try{
   const task=await ctx.newPage(),popupPath='/AvatarNX-ReportViewer/View.aspx?synthetic=1',signIn='https://login.example.invalid/synthetic';
   const lostPopup=kind==='lost popup',late=kind.endsWith('after receipt'),correct=kind!=='wrong identity after receipt';
   const popUrl=kind==='sign-in'?signIn:viewerOrigin+popupPath;
   const form=`<input aria-label="PATID search" value="EXAMPLE,ALPHA (123)"><button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div><input aria-label="Start Date date"><input aria-label="End Date date"><button onclick="window.opens=(window.opens||0)+1;window.open('${popUrl}')">Process</button>`;
   const downloadUrl=(kind==='foreign attachment'?'https://other.example.invalid':'')+'/download';
   const controls=kind==='verification without Export'?'<h1>Verification required</h1><input aria-label="Enter your code">':
    `<button onclick="opts.hidden=false">Export</button><div id="opts" hidden><select id="FormatOptions"><option>Adobe Acrobat (PDF)</option></select><button onclick="location.href='${downloadUrl}';${kind==='warning before receipt'?'warning.hidden=false':''}">Ok</button></div><div hidden id="warning" role="alertdialog">Verification required</div>`;
   await ctx.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(lostPopup&&url.pathname==='/download')return viewer.close();
    if(url.pathname==='/download')return route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename="synthetic.pdf"'},body:correct?pdf:wrongPdf});
    return route.fulfill({contentType:'text/html',body:url.origin===origin?form:url.href===signIn?'<h1>Sign in</h1><input type="password">':url.pathname==='/controls'?controls:'<iframe id="Viewer" src="/controls"></iframe>'});
   });
   await task.goto(`${origin}/#/printout`);
   if(kind==='earlier popup'){
    const wait=task.waitForEvent.bind(task);
    task.waitForEvent=(event,...args)=>{
     const pending=wait(event,...args);
     if(event==='popup')void task.evaluate(url=>{
      const button=[...document.querySelectorAll('button')].find(e=>e.textContent==='Process');
      button.disabled=true;window.open(url);setTimeout(()=>{button.disabled=false;},400);
     },viewerOrigin+popupPath).catch(()=>{});
     return pending;
    };
   }
   const anchor=lostPopup?await ctx.newPage():null;
   if(anchor){
    await anchor.goto(`${origin}/#/home`);
    await anchor.setContent('<p>AVPM | DIVI | Synthetic</p><button>Logout</button><input aria-label="What can I help you find?">');
   }
   let viewer;
   task.on('popup',p=>{
    viewer=p;
    if(late)p.on('download',dl=>{
     const save=dl.saveAs.bind(dl);
     dl.saveAs=async file=>{await p.frameLocator('#Viewer').locator('#warning').evaluate(e=>{e.hidden=false;});await save(file);};
    });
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
   const runner={page:task,ctx,preserveTaskReview:true},remembered=[],id=kind.replaceAll(' ','-');
   let store,workers,journal;
   if(anchor){
    store=new Store(':memory:');workers=new BrowserWorkers({},1);journal=workerReviewJournal({store,workers});
    workers.workerReviewBegin(id);
    runner.taskReviewOrigin={ctx,page:anchor,taskPage:task,pages:[anchor,task]};
    workers.active.set(id,{runner,original:{ctx,page:anchor}});
   }
   const run=printout(runner,v,id,dir,identity,()=>{},async (field,value)=>{
    assert.equal(await field.inputValue(),value);remembered.push(await field.getAttribute('aria-label'));
   });
   const supported=kind==='supported';
   if(supported)assert.equal((await run).document_identity_verified,true);
   else await assert.rejects(run,e=>e.code==='WORKER_REVIEW_REQUIRED'&&e.preserve_viewer===true&&e.worker_review_required===true&&
     (late?/retained privately/.test(e.message):/before a download can be accepted/.test(e.message))&&
     (late&&correct?e.verifiedPrintout?.document_identity_verified===true&&e.verifiedPrintout.document_dates_verified===true:e.verifiedPrintout===undefined));
   assert.deepEqual(remembered,['PATID search','Start Date date','End Date date']);
   assert.equal(await task.evaluate(()=>window.opens??0),kind==='earlier popup'?0:1);
   assert.equal(viewer.isClosed(),supported||lostPopup);
   assert.deepEqual([...originalViewerPages(runner,ctx)],supported?[]:[viewer]);
   if(lostPopup){
    assert.equal(await workers.release(id,{preserve:true}),false);
    assert.deepEqual(workers.heldSurface(id),{loss:1,gone:false,reviewable:true,pages:[task,anchor]});
    assert.equal(store.workerHolds()[0].phase,'held');
    assert.throws(()=>journal.requireAvailable(),{code:'WORKER_REVIEW_ACK_REQUIRED'});
    store.close();
   }
   if(late){
    assert.deepEqual(await readFile(path.join(dir,`${id}.pdf`)),correct?pdf:wrongPdf);
    assert.equal(JSON.parse(await readFile(path.join(dir,`${id}.printout-review.json`))).document_identity_verified,correct);
   }else if(!supported){
    await assert.rejects(access(path.join(dir,`${id}.pdf`)),{code:'ENOENT'});
    await assert.rejects(access(path.join(dir,`${id}.printout-review.json`)),{code:'ENOENT'});
   }
  }finally{await ctx.close();}
 });
});
