// Dec 11 2026: a read-only document task that read a PDF preview of more than one page failed at cleanup with
// WORKER_REVIEW_REQUIRED ("The document task opened an unexpected form or popup"), and its worker window was kept for
// review, although the document had been captured and verified. The cleanup's edited-field check (editedTaskField in
// report.mjs, added in 0.19.0) compares every visible input's value with its default value. The PDF preview's own
// "Page" number box starts at 1 and the reader moves it with Next Page, so on the final page of a 2-page preview it
// shows 2 against a default of 1 and counts as a person's unsaved entry. 22 of 22 multi-page PDF reads on 0.19.0/0.19.1
// failed this way (Dec 8 to Dec 11); image and text previews, which have no Page box, were unaffected.
// Only the original verified multi-page toolbar can be exempted.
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
async function fixture(t,limit=1){
  const browser=await sharedBrowser({channel:'chrome',headless:true,chromiumSandbox:true}),dir=await mkdtemp(path.join(os.tmpdir(),'doc-pdf-page-')),ctx=await browser.newContext();
  const route=r=>r.fulfill({contentType:'text/html',body:home});
  await ctx.route('**/*',route);const page=await ctx.newPage();await page.goto(origin+'/#/home');await page.evaluate(()=>sessionStorage.setItem('auth','seed'));
  const owner=new Runner(dir,{chromium:{launch:async()=>browser}});Object.assign(owner,{ctx,page,browser,headless:true,auth:{cfg:{reuse_session:true},vault:{save:async()=>{}}}});owner.open=async()=>owner.status();
  const newContext=browser.newContext;browser.newContext=async options=>{const c=await newContext.call(browser,options);await c.route('**/*',route);return c;};
  const workers=new BrowserWorkers(owner,limit);t.after(async()=>{await workers.close();browser.newContext=newContext;await ctx.close();await releaseBrowser(browser);});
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

test('a page number alone cannot authorize release',async t=>{
  const f=await fixture(t),r=await f.workers.acquire('pdf-final-page'),task=await r.acquireTaskPage({readOnly:true});
  await openPreview(task.page,2);await readTo(task.page,2);
  assert.equal(await task.page.getByRole('spinbutton',{name:'Page',exact:true}).inputValue(),'2');
  await assert.rejects(task.release({ownedPdfPage:2}),{code:'WORKER_REVIEW_REQUIRED'});
  assert.equal(task.page.isClosed(),false);
  await f.workers.release('pdf-final-page',{preserve:true});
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

test('numeric claims never authorize changed or ambiguous fields',async t=>{
  const cases=[
    {name:'box on another page than named',total:3,at:2,owned:3},
    {name:'box maximum differs from the named page',total:2,at:2,owned:2,options:{maxAttr:5}},
    {name:'two Page boxes',total:2,at:2,owned:2,options:{pageBoxes:2}},
    {name:'named page is not a whole page number',total:2,at:2,owned:'2'},
  ];
  for(const c of cases)await t.test(c.name,async t=>{
    const f=await fixture(t,1);
    const id='pdf-'+c.name.replace(/\W+/g,'-'),r=await f.workers.acquire(id),task=await r.acquireTaskPage({readOnly:true});
    await openPreview(task.page,c.total,c.options);await readTo(task.page,c.at);
    await assert.rejects(task.release({ownedPdfPage:c.owned}),{code:'WORKER_REVIEW_REQUIRED'},c.name);
    assert.equal(task.page.isClosed(),false,c.name);
    assert.equal(await f.workers.release(id,{preserve:true}),false,c.name);
  });
});

test('serialized metadata never grants ownership',async()=>{
  const {ownedPdfPreviewPage}=await import('./document-viewer.mjs');
  for(const n of [1,2,100])assert.equal(ownedPdfPreviewPage({source_extraction:{method:'verified_paginated_pdf_preview',page_binding:'unique_data_page_number_text_layer',reported_page_count:n,captured_page_count:n,all_reported_pages_captured:true}}),undefined);
});

async function batchScene(t,single){
  const {Store}=await import('./store.mjs');
  const {createHash,randomUUID}=await import('node:crypto'),{writeFile}=await import('node:fs/promises');
  const hash=s=>createHash('sha256').update(s).digest('hex'),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
  const dir=await mkdtemp(path.join(os.tmpdir(),'doc-pdf-batch-')),store=new Store(path.join(dir,'test.sqlite')),id=randomUUID();t.after(()=>store.close());
  const cells=['Synthetic Discharge Form','1','10/01/2026','10 AM','Fictional Author','Final'],category='Discharge';
  const entries=[{document_id:id+':1',document_type:cells[0],category,source_record_id:null,metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}}];
  const file=path.join(dir,id+'.json'),b=JSON.stringify({action:'index',identity,identity_verified:true,entries});await writeFile(file,b);
  store.save({id,state:'complete',filters:{report:'patient-documents',action:'index',programs:['ALL']},result:{identity,source_file:file,sha256:hash(b)}});
  const html=`<div>AVPM | DIVI | Fictional provider</div><button>Logout</button><input aria-label="What can I help you find?" oninput="hit.hidden=!this.value"><div id="hit" role="row" hidden onclick="this.remove()">ALPHA EXAMPLE (000123)</div><header><a href="#" id="patient" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option selected>All Episodes</option><option>Episode # 1 Admit: 01/01/2026 Discharge: None Program: EXAMPLE</option></select><button role="tab">All Doc/Chart</button></header><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 123</li></ul><main><button role="tab">Patient Information</button><button role="tab">Admission/Intake</button><button role="tab">CalOMS</button><button role="tab">Financial Eligibility</button><button role="tab">Clinical Documentation</button><button role="tab">ROI</button><button role="tab">Historical Forms</button><button role="tab" aria-selected="true">Discharge</button><div id="grid" role="tabpanel" aria-label="Discharge"></div><section id="viewer"><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button disabled>Open Record</button><button onclick="preview.innerHTML=''">Close All</button><button id="printButton" disabled>Print</button></section></main><script>
  const entries=${JSON.stringify(entries)};let selected=-1;
  function render(){grid.innerHTML='<table>'+entries.map((e,i)=>'<tr class="p-selectable-row '+(selected===i?'p-highlight':'')+'" onclick="selectRow('+i+')">'+e.source.cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</table><span>'+entries.length+' of '+entries.length+' rows</span><button onclick="render()">Clear Filters</button><button aria-label="Go to first page" disabled>First</button><button aria-label="Go to next page" disabled>Next</button>';}
  function selectRow(i){selected=i;render();preview.innerHTML='<div role="tabpanel" aria-label="'+entries[i].document_type+' &#xE90B;"><div id="host"></div></div>';const root=document.getElementById('host').attachShadow({mode:'open'});
   root.innerHTML='<div role="toolbar">'+['Rotate Left','Rotate Right','Zoom In','Zoom Out','Previous Page','Next Page'].map(n=>'<span role="button" aria-label="'+n+'">'+n+'</span>').join('')+'<input id="page-number" type="number" aria-label="Page" min="1" max="2" value="1"><span>of 2</span></div><div role="document"><div class="pdfViewer"><div class="page" data-page-number="1" data-loaded="true"><div class="canvasWrapper"><canvas></canvas></div><div class="textLayer">First synthetic source page narrative.</div></div><div class="page" data-page-number="2" data-loaded="false"><div class="canvasWrapper"><canvas></canvas></div><div class="textLayer" id="last">Second synthetic source page narrative.</div></div></div></div>';
   if(${single}){
    const box=root.querySelector('input');box.max='1';box.defaultValue='';box.value='1';box.nextElementSibling.textContent='of 1';
    root.getElementById('last').parentElement.remove();
   }
   root.querySelector('[aria-label="Next Page"]').onclick=()=>{root.getElementById('page-number').value='2';root.getElementById('last').parentElement.setAttribute('data-loaded','true');};printButton.disabled=false;}
  render();</script>`;
  return {html,store,dir,id,doc:entries[0].document_id,randomUUID};
}

for(const action of ['document','documents'])for(const change of ['clean','disabled','late-save','reuse','earlier','keyboard','replace','detach','extra','selection','identity','episode','counter','text','typed','form','single','outside','panel']){
 test(action+' dispatch / '+change,async t=>{
  const {documents}=await import('./documents.mjs'),s=await batchScene(t,change==='single'),f=await fixture(t,1);
  if(change!=='disabled')f.owner.auth.cfg.verified_pdf_cleanup=true;
  const r=await f.workers.acquire(action);
  assert.equal(r.auth.cfg.verified_pdf_cleanup===true,change!=='disabled');
  assert.equal(r.auth.cfg.reuse_session,false);
  assert.equal(r.auth.cfg.auto_sign_in,false);
  const acquire=r.acquireTaskPage.bind(r);
  let p,reviews=0,mutated=false;
  const mutate=async()=>{
    await p.evaluate(change=>{
      const root=document.querySelector('#host').shadowRoot,box=root.querySelector('input');
      switch(change){
        case 'reuse':{
          const form=document.createElement('form');form.id='entry';root.append(form);
          box.setAttribute('form','entry');box.name='other';box.defaultValue='';box.value='';box.focus();break;
        }
        case 'keyboard':box.value='';box.focus();break;
        case 'earlier':root.querySelector('.textLayer').textContent='Different first page narrative.';break;
        case 'replace':box.replaceWith(box.cloneNode());break;
        case 'detach':box.remove();break;
        case 'extra':box.after(box.cloneNode());break;
        case 'selection':document.querySelector('.p-highlight').classList.remove('p-highlight');break;
        case 'identity':patient.textContent='OTHER EXAMPLE (456)';break;
        case 'episode':document.querySelector('select').selectedIndex=1;break;
        case 'counter':box.value='1';break;
        case 'text':root.querySelector('#last').textContent='Changed preview';break;
        case 'typed':document.body.append(document.createElement('textarea'));document.querySelector('textarea').value='synthetic edit';break;
        case 'late-save':case 'form':document.body.insertAdjacentHTML('beforeend','<button id="nxSubmitButton_test">Save</button>');break;
        case 'outside':preview.remove();document.body.append(box.cloneNode());break;
        case 'panel':{const old=preview.firstChild,copy=old.cloneNode();copy.replaceChildren(old.firstChild);old.replaceWith(copy);break;}
      }
    },change);
    if(change==='reuse'||change==='keyboard')await p.keyboard.type('2');
    mutated=true;
  };
  r.acquireTaskPage=async options=>{
    const task=await acquire(options);p=task.page;p.setDefaultTimeout(3500);
    await p.setContent(s.html);
    return {page:p,release:async args=>{
      const proof=args.ownedPdfPage;
      assert.equal(typeof proof,['single','disabled'].includes(change)?'undefined':'function');
      if(proof)args.ownedPdfPage=async page=>{reviews++;if(change==='late-save'&&reviews===2)await mutate();return proof(page);};
      if(['outside','detach','extra'].includes(change))await mutate();
      else if(!['clean','disabled','late-save','single'].includes(change))r.saveSession=mutate;
      return task.release(args);
    }};
  };
  const run=documents(r,{action,index_snapshot_id:s.id,...(action==='document'?{document_id:s.doc}:{document_ids:[s.doc]})},s.randomUUID(),s.dir,()=>{},s.store);
  if(change==='clean'){
    const data=await run;assert.equal(data.action,action);assert.equal(reviews,2);assert.ok(p.isClosed());
    assert.equal(await f.workers.release(action),true);
  }else{
    await assert.rejects(run,{code:'WORKER_REVIEW_REQUIRED'});
    assert.equal(p.isClosed(),false);
    if(!['disabled','single'].includes(change))assert.ok(mutated);
    if(['outside','detach','extra'].includes(change))assert.equal(reviews,1);
    if(change==='late-save'){assert.equal(reviews,2);assert.ok(await p.locator('#nxSubmitButton_test').isVisible());}
    if(change==='typed')assert.equal(await p.locator('textarea').inputValue(),'synthetic edit');
    if(change==='reuse'||change==='keyboard')assert.equal(await p.locator('#page-number').inputValue(),'2');
    if(change==='reuse')assert.equal(await p.locator('#page-number').evaluate(b=>b.form.id),'entry');
    if(['replace','identity','selection','episode','panel','counter','text','typed'].includes(change))assert.equal(reviews,2);
    assert.equal(await f.workers.release(action,{preserve:true}),false);
  }
 });
}
