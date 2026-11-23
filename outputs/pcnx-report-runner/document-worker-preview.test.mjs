import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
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

test('parallel final document previews release only after verification, with immutable evidence on review',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
 const generator=await browser.newPage();
 async function pdf(text){await generator.setContent(`<p>${text}</p>`);return 'data:application/pdf;base64,'+(await generator.pdf()).toString('base64');}
 const originalPdf=await pdf('Submitted synthetic narrative'),replacementPdf=await pdf('Different synthetic narrative');await generator.close();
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
 for(const mode of ['pdf','images','pixels','swap','patient','frame','otp','form','edit','partial'])await t.test(mode,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-document-worker-')),store=new Store(path.join(dir,'worker.sqlite'));
  const ctx=await browser.newContext(),anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');
  const r=new Runner(dir);Object.assign(r,{browser,ctx,page:anchor,headless:false,auth:{cfg:{reuse_session:false,auto_sign_in:false,headless:false}}});
  r.open=async()=>r.status();r.background=async()=>{};
  const workers=new BrowserWorkers(r),queue=new Queue(store,r,dir,null,{workers});
  t.after(async()=>{queue.closing=true;await Promise.all(browser.contexts().map(c=>c.close()));store.close();await rm(dir,{recursive:true,force:true});});
  queue.documents=(filters,id,update,worker)=>documents(worker,filters,id,dir,update,store);
  const index=randomUUID(),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true},batch=['images','pixels','partial'].includes(mode);
  const entries=(batch?['Synthetic first form','Synthetic last form']:['Synthetic last form']).map((document_type,i)=>{
   const category=categories[0],cells=[document_type,'1','10/01/2026','10 AM','Fictional Author','Final'];
   return {document_id:`${index}:${i+1}`,document_type,category,metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}};
  });
  const source_file=path.join(dir,index+'.json'),data=JSON.stringify({action:'index',identity,identity_verified:true,entries});
  await writeFile(source_file,data);store.save({id:index,state:'complete',filters:validateDocuments({action:'index',patid:'123'}),result:{identity,source_file,sha256:hash(data)}});
  const acquire=workers.acquire.bind(workers);let observed,taskPage,jobId,changed=false;
  workers.acquire=async id=>{
   jobId=id;const worker=await acquire(id),acquireTask=worker.acquireTaskPage.bind(worker);
   worker.acquireTaskPage=async()=>{
    const task=await acquireTask(),p=task.page;taskPage=p;
    await p.evaluate(cfg=>window.fixture=cfg,{entries,src:batch?mode==='partial'?null:imageUrl:originalPdf});
    const saved=()=>mode==='pixels'?store.jobs(['complete']).some(job=>job.parent_snapshot_id===id&&job.filters.document_id===entries.at(-1).document_id):existsSync(path.join(dir,id+'.json'));
    const getByRole=p.getByRole.bind(p);
    p.getByRole=(role,opts)=>{
     const locator=getByRole(role,opts);
     if(role==='link'&&opts?.name==='Client Name'&&!changed&&!['pdf','images','partial'].includes(mode)&&saved()){
      const innerText=locator.innerText.bind(locator);
      locator.innerText=async(...args)=>{
       changed=true;
       if(mode==='pixels')await p.frames().find(f=>f.url()===imageUrl+'#loaded').locator('img').evaluate(async e=>{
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
       },{mode,replacementPdf});
       return innerText(...args);
      };
     }
     return locator;
    };
    if(mode==='partial')await p.evaluate(()=>{
     const showRow=window.show;
     window.show=(i,row)=>{showRow(i,row);if(i===1)preview.firstChild.insertAdjacentHTML('beforeend','<input autocomplete="one-time-code" value="Synthetic">');};
    });
    return {page:p,release:async opts=>{observed=await p.evaluate(()=>({closes,clicks,forbidden,frames:document.querySelectorAll('iframe').length}));await task.release(opts);}};
   };
   return worker;
  };
  const filters=validateDocuments(batch?{action:'documents',index_snapshot_id:index,document_ids:entries.map(e=>e.document_id)}:{action:'document',index_snapshot_id:index,document_id:entries[0].document_id});
  const {id}=queue.submit(filters);await queue.pump();const result=await queue.wait(id,{timeoutMs:30000});
  while(queue.busy)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(jobId,id);assert.equal(result.state,'complete',JSON.stringify({code:result.code,message:result.message}));assert.equal(result.attempts,1);
  assert.equal(observed.forbidden,0);assert.deepEqual(observed.clicks,batch?[0,1]:[0]);
  const saved=await readDocuments(store,dir,{snapshot_id:id,expected_action:filters.action});
  if(mode==='pdf'||mode==='images'){
   assert.equal(result.result.review_required,undefined);assert.equal(observed.closes,batch?2:1);assert.equal(observed.frames,0);assert.equal(taskPage.isClosed(),true);assert.equal(store.workerHolds().length,0);
   if(batch){assert.equal(result.result.batch_status,'complete');assert.deepEqual(saved.rows.map(item=>item.cleanup_state),['closed','closed']);assert.equal((await readDocuments(store,dir,{snapshot_id:saved.rows.at(-1).snapshot_id,expected_action:'document'})).record_unit,'rendered preview images');}
   else assert.equal(saved.source.document.preview_pdf.sha256,hash(Buffer.from(originalPdf.split(',')[1],'base64')));
  }else{
   assert.equal(result.result.review_required,true);assert.equal(observed.closes,batch?1:0);assert.equal(taskPage.isClosed(),false);assert.equal(store.workerHolds().length,1);assert.ok(workers.heldKey(id));
   if(batch){
    assert.equal(result.result.batch_status,'partial');
    assert.deepEqual(saved.rows.map(item=>item.state),['preview_captured',mode==='pixels'?'preview_captured':'failed']);
    assert.equal(saved.rows.at(-1).cleanup_state,mode==='pixels'?'failed':'not_attempted');
    if(mode==='pixels'){
     assert.equal(saved.rows.at(-1).cleanup_failure_code,'DOCUMENT_SOURCE_CHANGED');
     assert.equal((await readDocuments(store,dir,{snapshot_id:saved.rows.at(-1).snapshot_id,expected_action:'document'})).record_unit,'rendered preview images');
    }
   }
   else{assert.equal(changed,true);assert.equal(saved.source.document.preview_pdf.sha256,hash(Buffer.from(originalPdf.split(',')[1],'base64')));}
  }
 });
});
