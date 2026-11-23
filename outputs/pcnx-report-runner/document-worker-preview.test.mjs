import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {Runner,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {readDocuments} from './document-store.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const categories=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
const imageUrl='https://lasapcwebnow.netsmartcloud.com/ContentAppsNX/';
const nativeViewer='chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html';
const prompt='data:text/html,'+encodeURIComponent('<form><button>Discard</button></form>');
const image='data:image/svg+xml;base64,'+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="blue"/></svg>').toString('base64');
const home=`<div>AVPM | DIVI | Synthetic only</div><button>Logout</button><input aria-label="What can I help you find?" oninput="candidate.hidden=!this.value"><table id="candidate" hidden><tr onclick="candidate.hidden=true;patient.hidden=false"><td>ALPHA EXAMPLE (000123)</td></tr></table>
<div id="patient" hidden><header><a href="#" id="identity" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option>All Episodes</option></select><button role="tab" onclick="chart.hidden=false;render()">All Doc/Chart</button></header><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123</li></ul></div>
<main id="chart" hidden><div>${categories.map((c,i)=>`<button role="tab" aria-selected="${i===0}">${c}</button>`).join('')}</div><div role="tabpanel" aria-label="Patient Information"><table id="grid"></table><p id="rowCount"></p><button aria-label="Go to first page" disabled>First</button><button aria-label="Go to next page" disabled>Next</button></div>
<section><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button onclick="forbidden++">Open Record</button><button onclick="closes++;preview.replaceChildren();printButton.disabled=true;render()">Close All</button><button id="printButton" disabled onclick="forbidden++">Print</button></section></main>
<script>window.closes=0;window.clicks=[];window.forbidden=0;
function render(){grid.innerHTML=fixture.entries.map((e,i)=>'<tr aria-selected="false" onclick="show('+i+',this)">'+e.source.cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('');rowCount.textContent=fixture.entries.length+' of '+fixture.entries.length+' rows';}
function show(i,row){clicks.push(i);row.setAttribute('aria-selected','true');const e=fixture.entries[i];const panel=document.createElement('div');panel.setAttribute('role','tabpanel');panel.setAttribute('aria-label',e.document_type);
if(i===fixture.entries.length-1&&fixture.src){const frame=document.createElement('iframe');frame.src=fixture.src;panel.append(frame);}else panel.textContent='Verified synthetic narrative '+i;
preview.replaceChildren(panel);printButton.disabled=true;setTimeout(()=>printButton.disabled=false,500);}
</script>`;

test('final document previews release only after verification, with immutable evidence on review',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,args:['--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});t.after(()=>browser.close());
 const generator=await browser.newPage();
 async function pdf(text){await generator.setContent(`<p>${text}</p>`);return 'data:application/pdf;base64,'+(await generator.pdf()).toString('base64');}
 const originalPdf=await pdf('Submitted synthetic narrative'),replacementPdf=await pdf('Different synthetic narrative');await generator.close();
 const originalBytes=Buffer.from(originalPdf.split(',')[1],'base64');
 const createContext=browser.newContext.bind(browser);
 browser.newContext=async options=>{
  const ctx=await createContext(options);
  await ctx.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.origin===origin&&url.pathname==='/')return route.fulfill({contentType:'text/html',body:home});
   if(url.href===imageUrl)return route.fulfill({contentType:'text/html',body:`<main><ul><li><img src="${image}"></li></ul><input id="current-page-display" title="Current Page" value="1"></main><script>history.replaceState(null,'','#loaded');</script>`});
   return route.abort();
  });
  return ctx;
 };
 for(const scenario of ['pdf','blob','navigate','blob-navigate','replace','reload','descendant','images','pixels','swap','patient','frame','otp','form','edit','partial','early-choice','serial-pdf','serial-images','serial-header-at-selection','serial-selected-at-selection','selected-in-image-batch','selected-in-native-preview','selected-at-cleanup','parent-changed-in-batch'])await t.test(scenario,async t=>{
  const serial=scenario.startsWith('serial-'),mode=scenario.replace(/^serial-/,'');
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-document-worker-')),store=new Store(path.join(dir,'worker.sqlite'));
  const ctx=await browser.newContext(),anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');
  const r=new Runner(dir);Object.assign(r,{browser,ctx,page:anchor,headless:false,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:false}}});
  r.open=async()=>r.status();r.background=async()=>{};
  const workers=new BrowserWorkers(r),queue=new Queue(store,r,dir,null,{workers:serial?null:workers});
  t.after(async()=>{queue.closing=true;await Promise.all(browser.contexts().map(c=>c.close()));store.close();await rm(dir,{recursive:true,force:true});});
  const index=randomUUID(),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
  const early=mode==='early-choice',blob=['blob','blob-navigate','descendant'].includes(mode);
  const selectionConflict=['header-at-selection','selected-at-selection'].includes(mode),batchConflict=['selected-in-image-batch','parent-changed-in-batch'].includes(mode),rejected=selectionConflict||mode==='selected-in-native-preview';
  const pdfMode=!early&&!selectionConflict&&!batchConflict&&!['images','pixels','partial','selected-at-cleanup'].includes(mode),batch=batchConflict||early||['images','pixels','partial'].includes(mode)||blob;
  const nativeCase=['pdf','blob','navigate','blob-navigate','replace','reload','descendant'].includes(mode);
  const entries=(early||batchConflict?['Synthetic first form','Synthetic second form','Synthetic last form']:batch?['Synthetic first form','Synthetic last form']:['Synthetic last form']).map((document_type,i)=>{
   const category=categories[0],cells=[document_type,'1','10/01/2026','10 AM','Fictional Author','Final'];
   return {document_id:`${index}:${i+1}`,document_type,category,metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}};
  });
  const source_file=path.join(dir,index+'.json'),data=JSON.stringify({action:'index',identity,identity_verified:true,entries});
  await writeFile(source_file,data);store.save({id:index,state:'complete',filters:validateDocuments({action:'index',patid:'123'}),result:{identity,source_file,sha256:hash(data)}});
  const acquire=workers.acquire.bind(workers);let observed,taskPage,jobId,changed=false,nativeObserved=false,mutationVerified=false;
  const watchTask=(runner,id)=>{
   jobId=id;const acquireTask=runner.acquireTaskPage.bind(runner);
   runner.acquireTaskPage=async(...args)=>{
    const task=await acquireTask(...args),p=task.page;taskPage=p;
    await p.evaluate(({entries,src,blob})=>{
     if(blob)src=URL.createObjectURL(new Blob([Uint8Array.from(atob(src.split(',')[1]),c=>c.charCodeAt(0))],{type:'application/pdf'}));
     window.fixture={entries,src};
    },{entries,src:pdfMode?originalPdf:['images','pixels'].includes(mode)?imageUrl:null,blob});
    const saved=()=>batch?store.jobs(['complete']).some(job=>job.parent_snapshot_id===id&&job.filters.document_id===entries.at(early?0:-1).document_id):existsSync(path.join(dir,id+'.json'));
    const getByRole=p.getByRole.bind(p);
    p.getByRole=(role,opts)=>{
     const locator=getByRole(role,opts);
     if(role==='button'&&opts?.name==='Console Widget Viewer Undock Widget'&&!changed&&!['images','partial'].includes(mode)&&!rejected&&!batchConflict&&saved()){
      const count=locator.count.bind(locator);
      locator.count=async(...args)=>{
       changed=true;
       if(nativeCase){
        const loc=p.locator('iframe'),element=await loc.elementHandle(),f=await element.contentFrame(),src=await element.getAttribute('src');
        assert.equal(f.url(),src);
        const renderer=f.childFrames()[0];assert.equal(renderer.url(),nativeViewer);
        assert.equal(await renderer.evaluate(async src=>{const info=await chrome.pdfViewerPrivate.getStreamInfo();return info.embedded&&info.originalUrl===src;},src),true);
        nativeObserved=true;
        if(mode==='navigate'||mode==='blob-navigate'){
         const navigated=p.waitForEvent('framenavigated',{predicate:frame=>frame===f&&frame.url()===prompt,timeout:3000});
         await element.evaluate((e,url)=>e.contentWindow.location=url,prompt);
         await navigated;
         assert.equal(await f.getByRole('button',{name:'Discard',exact:true}).isVisible(),true);
        }
        if(mode==='replace'){
         const navigated=p.waitForEvent('framenavigated',{predicate:frame=>frame!==f&&frame.parentFrame()===p.mainFrame()&&frame.url()===src,timeout:3000});
         await element.evaluate(e=>e.replaceWith(e.cloneNode()));
         const replacement=await navigated;
         assert.equal(await element.evaluate(e=>e.isConnected),false);
         assert.equal(await (await loc.elementHandle()).contentFrame(),replacement);
        }else assert.equal(await (await loc.elementHandle()).contentFrame(),f);
        if(mode==='reload'){
         const navigated=p.waitForEvent('framenavigated',{predicate:frame=>frame===f&&frame.url()===src,timeout:3000});
         await element.evaluate(e=>e.contentWindow.location=e.src);
         await navigated;
         assert.equal(await (await loc.elementHandle()).contentFrame(),f);
        }
        if(mode==='descendant'){
         await f.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<form><button>Discard</button></form>'));
         assert.equal(await f.getByRole('button',{name:'Discard',exact:true}).count(),1);
         assert.deepEqual(f.childFrames(),[renderer]);
        }
        assert.equal(await loc.getAttribute('src'),src);
        mutationVerified=true;
       }
       else if(mode==='pixels')await p.frames().find(f=>f.url()===imageUrl+'#loaded').locator('img').evaluate(async e=>{
        e.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="red"/></svg>');await e.decode();
       });
       else await p.evaluate(({mode,replacementPdf})=>{
        if(mode==='swap')document.querySelector('iframe').src=replacementPdf;
        if(mode==='patient'){
         document.getElementById('identity').textContent='OTHER EXAMPLE (000999)';
         document.querySelector('iframe').remove();
         document.querySelector('input').value='';
         location.hash='/chart';
        }
        const extra={frame:'<iframe srcdoc="<p>Unknown frame</p>"></iframe>',otp:'<input autocomplete="one-time-code">',form:'<form><button>Save draft</button></form>',edit:'<textarea>Synthetic unsaved draft</textarea>'}[mode];
        if(extra)document.body.insertAdjacentHTML('beforeend',extra);
        if(mode==='early-choice'){
         document.body.insertAdjacentHTML('beforeend','<select id="unowned"><option>Default</option><option>Edited</option></select>');
         document.getElementById('unowned').selectedIndex=1;
        }
        if(mode==='selected-at-cleanup')document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 000999';
       },{mode,replacementPdf});
       return count(...args);
      };
     }
     return locator;
    };
    if(mode==='partial')await p.evaluate(()=>{
     const showRow=window.show;
     window.show=(i,row)=>{showRow(i,row);if(i===1)preview.firstChild.insertAdjacentHTML('beforeend','<input autocomplete="one-time-code" value="Synthetic">');};
    });
    if(selectionConflict||mode==='selected-in-image-batch')await p.evaluate(({mode,image})=>{
     const showRow=window.show;
     window.show=(i,row)=>{
      showRow(i,row);
      if(mode==='header-at-selection')document.getElementById('identity').textContent+=' / OTHER EXAMPLE ( 000999 )';
      if(mode==='selected-at-selection')document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 000999';
      if(mode==='selected-in-image-batch'&&i===1){const img=document.createElement('img');img.src=image;preview.firstChild.replaceChildren(img);}
     };
    },{mode,image});
    return {...task,captureClear:async opts=>{
     const clear=await task.captureClear(opts);
     if(mode==='selected-in-native-preview'&&opts.allowedEmbed&&!mutationVerified){
      await p.evaluate(()=>{document.querySelector('[aria-label="Selected Client"] li').textContent+=' / OTHER EXAMPLE ID #: 000999';});mutationVerified=true;
     }
     if(batchConflict&&!mutationVerified&&await p.evaluate(()=>clicks.length===2&&!printButton.disabled)){
      if(mode==='selected-in-image-batch')await p.evaluate(()=>{document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 000999';});
      else await writeFile(source_file,data+' ');
      mutationVerified=true;
     }
     return clear;
    },release:async opts=>{observed=await p.evaluate(()=>({closes,clicks,forbidden,frames:document.querySelectorAll('iframe').length}));await task.release(opts);}};
   };
  };
  workers.acquire=async id=>{
   const worker=await acquire(id);watchTask(worker,id);
   return worker;
  };
  queue.documents=(filters,id,update,worker)=>{
   if(serial)watchTask(r,id);
   return documents(worker??r,filters,id,dir,update,store);
  };
  const filters=validateDocuments(batch?{action:'documents',index_snapshot_id:index,document_ids:entries.map(e=>e.document_id)}:{action:'document',index_snapshot_id:index,document_id:entries[0].document_id});
  const {id}=queue.submit(filters);await queue.pump();const result=await queue.wait(id,{timeoutMs:30000});
  while(queue.busy)await new Promise(resolve=>setTimeout(resolve,10));
  if(rejected||batchConflict){
   assert.equal(jobId,id);assert.equal(result.attempts,1);assert.equal(observed.forbidden,0);
   assert.deepEqual(observed.clicks,batchConflict?[0,1]:[0]);assert.equal(observed.closes,batchConflict?1:0);
   assert.equal((await readdir(dir)).some(file=>/\.preview\.(?:pdf|\d+\.png)$/.test(file)),false);
   if(rejected){
    assert.equal(result.state,'failed');assert.equal(existsSync(path.join(dir,id+'.json')),false);
    assert.doesNotMatch(await readFile(path.join(dir,id+'.failure.json'),'utf8'),/ALPHA EXAMPLE|OTHER EXAMPLE|synthetic narrative/i);
    await assert.rejects(readDocuments(store,dir,{snapshot_id:id,expected_action:'document'}),e=>e.code==='NO_SNAPSHOT');
    if(!selectionConflict)assert.equal(mutationVerified,true);
   }else{
    assert.equal(mutationVerified,true);assert.equal(result.state,'complete');assert.equal(result.result.review_required,true);
    const saved=await readDocuments(store,dir,{snapshot_id:id,expected_action:'documents'});
    assert.deepEqual(saved.rows.map(item=>item.state),['preview_captured','failed','not_attempted']);
    assert.equal(saved.rows[1].failure_code,mode==='parent-changed-in-batch'?'SOURCE_CHANGED':'IDENTITY_MISMATCH');
    assert.equal(existsSync(path.join(dir,saved.rows[1].snapshot_id+'.json')),false);
    await assert.rejects(readDocuments(store,dir,{snapshot_id:saved.rows[1].snapshot_id}),e=>e.code==='NO_SNAPSHOT');
    assert.ok((await readDocuments(store,dir,{snapshot_id:saved.rows[0].snapshot_id})).records>0);
   }
   return;
  }
  assert.equal(jobId,id);assert.equal(result.state,'complete',JSON.stringify({code:result.code,message:result.message}));assert.equal(result.attempts,1);
  assert.equal(observed.forbidden,0);assert.deepEqual(observed.clicks,batch&&!early?[0,1]:[0]);
  if(nativeCase){assert.equal(nativeObserved,true);assert.equal(mutationVerified,true);}
  const saved=await readDocuments(store,dir,{snapshot_id:id,expected_action:filters.action});
  if(pdfMode){
   const d=batch?await readDocuments(store,dir,{snapshot_id:saved.rows.at(-1).snapshot_id,expected_action:'document'}):saved;
   assert.equal(d.source.document.preview_pdf.sha256,hash(originalBytes));
   assert.deepEqual(await readFile(d.source.document.preview_pdf.source_file),originalBytes);
  }
  if(['pdf','blob','images'].includes(mode)){
   assert.equal(result.result.review_required,undefined);assert.equal(observed.closes,batch?2:1);assert.equal(observed.frames,0);assert.equal(taskPage.isClosed(),true);assert.equal(store.workerHolds().length,0);
   if(batch){assert.equal(result.result.batch_status,'complete');assert.deepEqual(saved.rows.map(item=>item.cleanup_state),['closed','closed']);}
   if(mode==='images')assert.equal((await readDocuments(store,dir,{snapshot_id:saved.rows.at(-1).snapshot_id,expected_action:'document'})).record_unit,'rendered preview images');
  }else{
   assert.equal(result.result.review_required,true);assert.equal(observed.closes,batch&&!early?1:0);assert.equal(taskPage.isClosed(),false);assert.equal(store.workerHolds().length,1);assert.ok(workers.heldKey(id));
   if(early){
    assert.equal(result.result.batch_status,'partial');assert.equal(changed,true);
    assert.deepEqual(saved.rows.map(item=>item.state),['preview_captured','not_attempted','not_attempted']);
    assert.deepEqual(saved.rows.map(item=>item.cleanup_state),['failed','not_attempted','not_attempted']);
    assert.equal(saved.rows[0].cleanup_failure_code,'DOCUMENT_CLEANUP_UNVERIFIED');
    assert.ok((await readDocuments(store,dir,{snapshot_id:saved.rows[0].snapshot_id,expected_action:'document'})).records>0);
   }else if(batch){
    assert.equal(result.result.batch_status,'partial');
    assert.deepEqual(saved.rows.map(item=>item.state),['preview_captured',mode==='partial'?'failed':'preview_captured']);
    assert.equal(saved.rows.at(-1).cleanup_state,mode==='partial'?'not_attempted':'failed');
    if(pdfMode)assert.equal(saved.rows.at(-1).cleanup_failure_code,'DOCUMENT_SOURCE_CHANGED');
    if(mode==='pixels'){
     assert.equal(saved.rows.at(-1).cleanup_failure_code,'DOCUMENT_SOURCE_CHANGED');
     assert.equal((await readDocuments(store,dir,{snapshot_id:saved.rows.at(-1).snapshot_id,expected_action:'document'})).record_unit,'rendered preview images');
    }
   }
   else assert.equal(changed,true);
  }
 });
});
