// Dec 11 2026: a read-only document task that read a PDF preview of more than one page failed at cleanup with
// WORKER_REVIEW_REQUIRED ("The document task opened an unexpected form or popup"), and its worker window was kept for
// review, although the document had been captured and verified. The cleanup's edited-field check (editedTaskField in
// report.mjs, added in 0.19.0) compares every visible input's value with its default value. The PDF preview's own
// "Page" number box starts at 1 and the reader moves it with Next Page, so on the final page of a 2-page preview it
// shows 2 against a default of 1 and counts as a person's unsaved entry. 22 of 22 multi-page PDF reads on 0.19.0/0.19.1
// failed this way (Dec 8 to Dec 11); image and text previews, which have no Page box, were unaffected.
// The fix: the document task tells the cleanup which page it left the verified preview on (ownedPdfPage). Only that one
// Page box, at exactly that page and with that page as its maximum, is not counted. Everything else is checked as before.
// All page content here is synthetic.
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';

const home='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?">';
async function fixture(t,limit=2){
  const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true}),dir=await mkdtemp(path.join(os.tmpdir(),'doc-pdf-page-')),ctx=await browser.newContext();
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');await page.evaluate(()=>sessionStorage.setItem('auth','seed'));
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:true},vault:{save:async()=>{}}}});owner.open=async()=>owner.status();
  const newContext=browser.newContext.bind(browser);browser.newContext=async options=>{const c=await newContext(options);await c.route('**/*',route);return c;};
  const workers=new BrowserWorkers(owner,limit);t.after(async()=>{await workers.close();await releaseBrowser(browser);});
  return {workers,owner};
}
// The toolbar shape the PDF reader verifies on real pages (document-viewer.mjs shape()): six span buttons and one number
// box named Page with min 1 and max = page count, next to "of N". Next Page moves the box the way the viewer's script does
// (it sets the value property; the value attribute, so the default value, stays 1).
function viewer(total,{maxAttr=total,pageBoxes=1}={}){
  const buttons=['Rotate Left','Rotate Right','Zoom In','Zoom Out','Previous Page','Next Page'].map(n=>`<span role="button" tabindex="0" aria-label="${n}">${n}</span>`).join('');
  const box=i=>`<input class="page-box" data-i="${i}" type="number" aria-label="Page" min="1" max="${maxAttr}" value="1">`;
  return `<div role="tabpanel" aria-label="Synthetic Discharge Form"><div role="toolbar">${buttons}${Array.from({length:pageBoxes},(_,i)=>box(i)).join('')}<span>of ${total}</span></div><div role="document"><div class="pdfViewer">${Array.from({length:total},(_,i)=>`<div class="page" data-page-number="${i+1}" data-loaded="true"><div class="textLayer">Synthetic page ${i+1}</div></div>`).join('')}</div></div></div>`;
}
async function openPreview(page,total,options){
  await page.evaluate(html=>{
    document.body.insertAdjacentHTML('beforeend',html);
    document.querySelector('[aria-label="Next Page"]').addEventListener('click',()=>{for(const b of document.querySelectorAll('.page-box'))b.value=String(Math.min(Number(b.max)||99,Number(b.value)+1));});
  },viewer(total,options));
}
async function readTo(page,last){for(let n=1;n<last;n++)await page.getByRole('button',{name:'Next Page',exact:true}).click();}

test('a verified multi-page PDF preview left on its final page does not keep the window when the task names that page',async t=>{
  const f=await fixture(t),r=await f.workers.acquire('pdf-final-page'),task=await r.acquireTaskPage({readOnly:true});
  await openPreview(task.page,2);await readTo(task.page,2);
  assert.equal(await task.page.getByRole('spinbutton',{name:'Page',exact:true}).inputValue(),'2');
  await task.release({ownedPdfPage:2});
  assert.equal(task.page.isClosed(),true);
  assert.equal(await f.workers.release('pdf-final-page'),true);
});

test('the same final page with no page named by the task is still an edited field: the window is kept untouched',async t=>{
  const f=await fixture(t),r=await f.workers.acquire('pdf-unnamed'),task=await r.acquireTaskPage({readOnly:true});
  await openPreview(task.page,2);await readTo(task.page,2);
  await assert.rejects(task.release(),e=>e.code==='WORKER_REVIEW_REQUIRED'&&e.worker_review_required===true);
  assert.equal(task.page.isClosed(),false);
  assert.equal(await task.page.getByRole('spinbutton',{name:'Page',exact:true}).inputValue(),'2');
  assert.equal(await f.workers.release('pdf-unnamed',{preserve:true}),false);
});

test('a person\'s typed entry next to the named PDF page still keeps the window, and the entry is left as it was',async t=>{
  const f=await fixture(t),r=await f.workers.acquire('pdf-plus-typed'),task=await r.acquireTaskPage({readOnly:true});
  await openPreview(task.page,3);await readTo(task.page,3);
  await task.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<textarea aria-label="Synthetic note"></textarea>'));
  await task.page.getByRole('textbox',{name:'Synthetic note',exact:true}).fill('unsaved synthetic entry');
  await assert.rejects(task.release({ownedPdfPage:3}),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(task.page.isClosed(),false);
  assert.equal(await task.page.getByRole('textbox',{name:'Synthetic note',exact:true}).inputValue(),'unsaved synthetic entry');
  assert.equal(await f.workers.release('pdf-plus-typed',{preserve:true}),false);
});

test('the Page box is exempt only at exactly the named page, with that page as its maximum, and only when it is the one Page box',async t=>{
  const cases=[
    {name:'box on another page than named',total:3,at:2,owned:3},
    {name:'box maximum differs from the named page',total:2,at:2,owned:2,options:{maxAttr:5}},
    {name:'two Page boxes',total:2,at:2,owned:2,options:{pageBoxes:2}},
    {name:'named page is not a whole page number',total:2,at:2,owned:'2'},
  ];
  const f=await fixture(t,4);
  for(const c of cases){
    const id='pdf-'+c.name.replace(/\W+/g,'-'),r=await f.workers.acquire(id),task=await r.acquireTaskPage({readOnly:true});
    await openPreview(task.page,c.total,c.options);await readTo(task.page,c.at);
    await assert.rejects(task.release({ownedPdfPage:c.owned}),{code:'WORKER_REVIEW_REQUIRED'},c.name);
    assert.equal(task.page.isClosed(),false,c.name);
    assert.equal(await f.workers.release(id,{preserve:true}),false,c.name);
  }
});

test('ownedPdfPreviewPage names a page only for a fully captured, verified paginated PDF preview',async()=>{
  const {ownedPdfPreviewPage}=await import('./document-viewer.mjs');
  const pdf=(n,extra={})=>({source_extraction:{method:'verified_paginated_pdf_preview',page_binding:'unique_data_page_number_text_layer',reported_page_count:n,captured_page_count:n,all_reported_pages_captured:true,...extra}});
  assert.equal(ownedPdfPreviewPage(pdf(2)),2);
  assert.equal(ownedPdfPreviewPage(pdf(1)),1);
  assert.equal(ownedPdfPreviewPage(pdf(100)),100);
  for(const bad of [null,undefined,{},{source_extraction:{method:'verified_rendered_image_preview'}},pdf(2,{captured_page_count:1}),pdf(2,{all_reported_pages_captured:false}),pdf(0),pdf(101),pdf(2.5),pdf('2'),pdf(2,{page_binding:'other'})])
    assert.equal(ownedPdfPreviewPage(bad),undefined,JSON.stringify(bad));
});

// End to end on one worker task page: the real batch reader (captureDocumentBatch + captureDetail + capturePagedPreview)
// reads a synthetic 2-page PDF preview as the batch's final item and leaves it open, as on Dec 11; then the real release
// review runs on that page. Without a named page the window is kept (the Dec 11 failure); with the page the reader's own
// capture names (ownedPdfPreviewPage, as documents.mjs passes it), the task page closes normally.
async function batchScene(t){
  const {Store}=await import('./store.mjs'),{resolveBatch,captureDocumentBatch}=await import('./document-batch.mjs'),{captureDetail}=await import('./document-detail.mjs');
  const {createHash,randomUUID}=await import('node:crypto'),{writeFile}=await import('node:fs/promises');
  const hash=s=>createHash('sha256').update(s).digest('hex'),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
  const dir=await mkdtemp(path.join(os.tmpdir(),'doc-pdf-batch-')),store=new Store(path.join(dir,'test.sqlite')),id=randomUUID();t.after(()=>store.close());
  const cells=['Synthetic Discharge Form','1','10/01/2026','10 AM','Fictional Author','Final'],category='Discharge';
  const entries=[{document_id:id+':1',document_type:cells[0],category,source_record_id:null,metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}}];
  const file=path.join(dir,id+'.json'),b=JSON.stringify({action:'index',identity,identity_verified:true,entries});await writeFile(file,b);
  store.save({id,state:'complete',filters:{report:'patient-documents',action:'index',programs:['ALL']},result:{identity,source_file:file,sha256:hash(b)}});
  const html=`<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><a href="#" id="patient" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option selected>All Episodes</option><option>Episode 2</option></select><main><button role="tab" aria-selected="true">Discharge</button><div id="grid" role="tabpanel" aria-label="Discharge"></div><section id="viewer"><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button disabled>Open Record</button><button onclick="preview.innerHTML=''">Close All</button><button id="printButton" disabled>Print</button></section></main><script>
  const entries=${JSON.stringify(entries)};let selected=-1;
  function render(){grid.innerHTML='<table>'+entries.map((e,i)=>'<tr class="p-selectable-row '+(selected===i?'p-highlight':'')+'" onclick="selectRow('+i+')">'+e.source.cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</table><span>'+entries.length+' of '+entries.length+' rows</span><button onclick="render()">Clear Filters</button><button aria-label="Go to first page" disabled>First</button><button aria-label="Go to next page" disabled>Next</button>';}
  function selectRow(i){selected=i;render();preview.innerHTML='<div role="tabpanel" aria-label="'+entries[i].document_type+' &#xE90B;"><div id="host"></div></div>';const root=document.getElementById('host').attachShadow({mode:'open'});
   root.innerHTML='<div role="toolbar">'+['Rotate Left','Rotate Right','Zoom In','Zoom Out','Previous Page','Next Page'].map(n=>'<span role="button" aria-label="'+n+'">'+n+'</span>').join('')+'<input id="page-number" type="number" aria-label="Page" min="1" max="2" value="1"><span>of 2</span></div><div role="document"><div class="pdfViewer"><div class="page" data-page-number="1" data-loaded="true"><div class="canvasWrapper"><canvas></canvas></div><div class="textLayer">First synthetic source page narrative.</div></div><div class="page" data-page-number="2" data-loaded="false"><div class="canvasWrapper"><canvas></canvas></div><div class="textLayer" id="last">Second synthetic source page narrative.</div></div></div></div>';
   root.querySelector('[aria-label="Next Page"]').onclick=()=>{root.getElementById('page-number').value='2';root.getElementById('last').parentElement.setAttribute('data-loaded','true');};printButton.disabled=false;}
  render();</script>`;
  const resolved=await resolveBatch(store,dir,{index_snapshot_id:id,document_ids:[entries[0].document_id]});
  return {html,identity,store,dir,resolved,captureDocumentBatch,captureDetail,randomUUID};
}
for(const named of [false,true])test(`end to end: a 2-page PDF read as the final batch item ${named?'releases normally when the reader names its page':'keeps the window when no page is named (the Dec 11 failure)'}`,async t=>{
  const s=await batchScene(t),{ownedPdfPreviewPage}=await import('./document-viewer.mjs');
  const f=await fixture(t),r=await f.workers.acquire('batch'),task=await r.acquireTaskPage({readOnly:true});
  await task.page.setContent(s.html);assert.equal(task.page.url(),origin+'/#/home');task.page.setDefaultTimeout(3000);
  let last=null;const capture=async(...a)=>last=await s.captureDetail(...a.slice(0,4),{...a[4],timeout:3000,initialMs:20,settleMs:20,pollMs:10});
  const data=await s.captureDocumentBatch(s.store,s.dir,s.randomUUID(),task.page,s.identity,s.resolved,()=>{},capture);
  assert.equal(data.batch_status,'complete',JSON.stringify(data.stop_error));assert.equal(data.items[0].final_preview_verified,true);
  assert.equal(last.source_extraction.method,'verified_paginated_pdf_preview');assert.equal(await task.page.getByRole('spinbutton',{name:'Page',exact:true}).inputValue(),'2');
  const page=named?ownedPdfPreviewPage(last):undefined;assert.equal(page,named?2:undefined);
  if(named){await task.release({ownedPdfPage:page});assert.equal(task.page.isClosed(),true);assert.equal(await f.workers.release('batch'),true);}
  else{await assert.rejects(task.release({}),{code:'WORKER_REVIEW_REQUIRED',message:'The document task opened an unexpected form or popup. Review its original window before continuing.'});assert.equal(task.page.isClosed(),false);assert.equal(await f.workers.release('batch',{preserve:true}),false);}
});
