import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {captureEmbeddedPdf,verifySavedPdf,pdfPython} from './document-pdf.mjs';
import {captureDetail} from './document-detail.mjs';
import {closeVerifiedPreview} from './document-batch.mjs';
import {readDocuments} from './document-store.mjs';
import {Store} from './store.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
const category='Clinical Documentation',cells=['Problem List/Treatment Plan','1','12/11/2025','10:00 AM','Fictional Counselor','Final'];
const entry={document_id:randomUUID()+':1',document_type:cells[0],category,source:{cells},metadata_fingerprint:hash(JSON.stringify([category,cells]))};

async function setup(browser,pdf,kind='data'){
 const p=await browser.newPage();p.setDefaultTimeout(1500);
 const html=`<a href="#" aria-label="Client Name">ALPHA EXAMPLE (123)</a><select aria-label="Header Episode"><option>All Episodes</option></select><main><button role="tab">Clinical Documentation</button><div role="tabpanel" aria-label="Clinical Documentation"><div role="row" id="row">${cells.map(c=>`<span role="cell">${c}</span>`).join('')}</div><p>1 of 1 rows</p><button aria-label="Go to first page" disabled></button><button aria-label="Go to next page" disabled></button></div><section><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button onclick="forbidden++">Open Record</button><button onclick="preview.innerHTML='';closes++">Close All</button><button id="print" disabled onclick="forbidden++">Print</button></section></main>`;
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');
 await p.evaluate(({pdf,kind})=>{
  window.forbidden=0;window.closes=0;
  const src=kind==='blob'?URL.createObjectURL(new Blob([Uint8Array.from(atob(pdf),c=>c.charCodeAt(0))],{type:'application/pdf'})):'data:application/pdf;base64,'+pdf;
  document.getElementById('row').onclick=()=>{document.getElementById('row').setAttribute('aria-selected','true');document.getElementById('preview').innerHTML='<div role="tabpanel" aria-label="Problem List/Treatment Plan"><iframe style="width:300px;height:300px"></iframe></div>';document.querySelector('iframe').src=src;document.getElementById('print').disabled=!!window.holdReady;};
 },{pdf:pdf.toString('base64'),kind});return p;
}

test('embedded signed-plan PDF capture, MCP saved reading, and cleanup preserve exact source binding',async t=>{
 const b=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>b.close());
 const gen=await b.newPage();await gen.setContent('<h1>Synthetic signed treatment plan</h1><p>Final - Electronically Signed</p><div style="break-before:page">Second page: synthetic housing goal</div>');const pdf=await gen.pdf();await gen.close();
 for(const kind of ['data','blob'])await t.test(kind,async()=>{
  const p=await setup(b,pdf,kind),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-pdf-')),id=randomUUID();
  try{
   if(kind==='blob')await p.evaluate(()=>{window.fetch=()=>{throw Error('Page fetch must not supply evidence bytes');};});
   const d=await captureDetail(p,identity,entry,()=>{},{timeout:2000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:id});
   assert.equal(d.source_extraction.method,'verified_embedded_pdf');assert.equal(d.preview_pdf.pages,2);assert.equal(d.preview_pdf.sha256,hash(pdf));assert.deepEqual(await readFile(d.preview_pdf.source_file),pdf);assert.match(d.lines.map(l=>l.text).join('\n'),/Second page/);assert.deepEqual([...new Set(d.lines.map(l=>l.page))],[1,2]);assert.equal(d.changed_clinical_records,false);assert.equal(d.coverage.full_document_completeness,false);
   await verifySavedPdf(dir,id,d.preview_pdf);
   const parent=entry.document_id.split(':')[0],raw={action:'document',identity,identity_verified:true,document:d,index_snapshot_id:parent,document_id:entry.document_id,parent_sha256:'a'.repeat(64),changed_clinical_records:false},file=path.join(dir,id+'.json'),bytes=JSON.stringify(raw);await writeFile(file,bytes);
   const job={id,state:'complete',filters:{report:'patient-documents',action:'document',index_snapshot_id:parent,document_id:entry.document_id},result:{source_file:file,sha256:hash(bytes),identity}},db=path.join(dir,'snapshot.sqlite');
   const original=new Store(db);original.save(job);original.close();
   const store=new Store(db);
   try{
   const out=await readDocuments(store,dir,{snapshot_id:id,expected_action:'document',limit:1});assert.equal(out.records,d.lines.length);assert.equal(out.source.document.preview_pdf.sha256,hash(pdf));assert.equal(out.next_offset,1);
   await closeVerifiedPreview(p,identity,entry,d);assert.equal(await p.evaluate(()=>closes),1);assert.equal(await p.evaluate(()=>forbidden),0);
   await writeFile(d.preview_pdf.source_file,Buffer.concat([pdf,Buffer.from('tamper')]));await assert.rejects(readDocuments(store,dir,{snapshot_id:id,expected_action:'document'}),e=>e.code==='SOURCE_CHANGED');
   }finally{store.close();}
  }finally{await p.close();}
 });
 await t.test('same iframe with unchanged src cannot substitute a display before readiness',async()=>{
  for(const [kind,restore] of [['data',false],['blob',true]]){
   const p=await setup(b,pdf,kind),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-early-change-')),id=randomUUID();
   try{
    await p.evaluate(()=>{window.holdReady=true;});
    const loaded=p.waitForEvent('framenavigated',{predicate:f=>f.parentFrame()===p.mainFrame()&&/^(data:application\/pdf|blob:)/.test(f.url()),timeout:5000});
    const capture=captureDetail(p,identity,entry,()=>{},{timeout:5000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:id});
    const rejected=assert.rejects(capture,{code:'DOCUMENT_SOURCE_CHANGED'});
    const frame=await loaded,src=frame.url(),element=await p.locator('iframe').elementHandle(),prompt='data:text/html,'+encodeURIComponent('<p>Different displayed document</p>');
    const change=async url=>{
     const ready=p.waitForEvent('framenavigated',{predicate:f=>f===frame&&f.url()===new URL(url).href,timeout:5000});
     await element.evaluate((e,url)=>{e.contentWindow.location=url;},url);await ready;
     assert.equal(await element.getAttribute('src'),src);
     assert.equal(await element.contentFrame(),frame);
    };
    await change(prompt);
    if(restore)await change(src);
    await p.locator('#print').evaluate(e=>e.disabled=false);
    await rejected;
    await assert.rejects(readFile(path.join(dir,`${id}.preview.pdf`)),{code:'ENOENT'});
    assert.equal(await p.evaluate(()=>closes),0);
   }finally{await p.close();}
  }
 });
 await t.test('a display change at final capture verification prevents writing the PDF',async()=>{
  const p=await setup(b,pdf),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-final-change-')),id=randomUUID();
  try{
   await p.locator('#row').click();
   const iframe=await p.locator('iframe').elementHandle(),src=await iframe.getAttribute('src');let checks=0,mutated=false;
   const verify=async()=>{
    if(++checks!==2)return;
    const frame=await iframe.contentFrame(),url='data:text/html,'+encodeURIComponent('<p>Different displayed document</p>');
    assert.equal(frame.url(),src);
    const changed=p.waitForEvent('framenavigated',{predicate:f=>f===frame&&f.url()===url,timeout:2000});
    await iframe.evaluate((e,url)=>{e.contentWindow.location=url;},url);await changed;
    assert.equal(await iframe.getAttribute('src'),src);
    mutated=true;
   };
   await assert.rejects(captureEmbeddedPdf({content:p.locator('#preview [role=tabpanel]'),verify,dir,id}),{code:'DOCUMENT_SOURCE_CHANGED'});
   assert.equal(checks,2);assert.equal(mutated,true);
   await assert.rejects(readFile(path.join(dir,`${id}.preview.pdf`)),{code:'ENOENT'});
  }finally{await p.close();}
 });
 await t.test('a conflicting Selected Client after native extraction blocks PDF and snapshot publication',async()=>{
  const p=await setup(b,pdf),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-pdf-identity-')),id=randomUUID();let checked=0,published=0;
  try{
   await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123</li></ul>'));
   const verifySource=async()=>{checked++;await p.evaluate(()=>document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 000999');};
   await assert.rejects(captureDetail(p,identity,entry,()=>{},{timeout:2000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:id,verifySource,publish:()=>{published++;}}),{code:'IDENTITY_MISMATCH'});
   assert.equal(checked,1);assert.equal(published,0);assert.deepEqual(await readdir(dir),[]);assert.equal(await p.evaluate(()=>closes),0);
  }finally{await p.close();await rm(dir,{recursive:true,force:true});}
 });
 await t.test('replacement frame and changed patient stop cleanup without Close All',async()=>{
  for(const mode of ['frame','identity','editable']){
   const p=await setup(b,pdf),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-change-')),id=randomUUID();try{
    const d=await captureDetail(p,identity,entry,()=>{},{timeout:2000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:id});
    await p.evaluate(mode=>{if(mode==='frame')document.querySelector('iframe').src='data:application/pdf;base64,AAAA';if(mode==='identity')document.querySelector('a').textContent='OTHER PERSON (999)';if(mode==='editable')document.querySelector('#preview [role=tabpanel]').insertAdjacentHTML('beforeend','<input value="draft">');},mode);
    await assert.rejects(closeVerifiedPreview(p,identity,entry,d));assert.equal(await p.evaluate(()=>closes),0);assert.equal(await p.evaluate(()=>forbidden),0);
   }finally{await p.close();}
  }
 });
 await t.test('arbitrary remote frames, HTML data, srcdoc, and malformed PDFs are never downloaded',async()=>{
  // Exercise byte and URL rejection without invoking the browser's malformed PDF renderer.
  const p=await b.newPage();await p.setContent('<div id="content"><iframe sandbox></iframe></div>');const content=p.locator('#content'),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-invalid-'));await p.route('**/*',r=>r.abort());await p.evaluate(()=>{window.captureRequests=0;window.fetch=()=>{window.captureRequests++;throw Error('Unexpected fetch');};});
  for(const src of ['https://untrusted.invalid/file.pdf','data:text/html;base64,PGgxPnByaXZhdGU8L2gxPg==','data:application/pdf;base64,AAAA']){
   await p.locator('iframe').evaluate((e,src)=>e.src=src,src);await assert.rejects(captureEmbeddedPdf({content,verify:async()=>{},dir,id:randomUUID()}));
  }
  // The capture itself never initiates HTTP; the single remote frame load is browser navigation.
  assert.equal(await p.evaluate(()=>captureRequests),0);await p.locator('iframe').evaluate(e=>e.srcdoc='<p>Unverified HTML</p>');await assert.rejects(captureEmbeddedPdf({content,verify:async()=>{},dir,id:randomUUID()}));await p.close();
 });
 await t.test('image-only PDF remains downloadable with explicit unavailable text',async()=>{
  const gen=await b.newPage();await gen.setContent('<canvas width="100" height="100"></canvas>');await gen.evaluate(()=>{const c=document.querySelector('canvas').getContext('2d');c.fillRect(0,0,90,90);});const bytes=await gen.pdf();await gen.close();const p=await setup(b,bytes),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-embedded-image-'));try{
   const d=await captureDetail(p,identity,entry,()=>{},{timeout:2000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:randomUUID()});assert.equal(d.lines.length,0);assert.equal(d.coverage.text_available,false);assert.equal(d.coverage.all_pdf_pages_have_text,false);assert.equal(d.preview_pdf.pages,1);assert.deepEqual(await readFile(d.preview_pdf.source_file),bytes);
  }finally{await p.close();}
 });
});

test('pdfPython: a relative or drive-relative PCNX_PYTHON is ignored with a warning and the next candidate is used', t => {
  const saved = process.env.PCNX_PYTHON;
  t.after(() => { if (saved === undefined) delete process.env.PCNX_PYTHON; else process.env.PCNX_PYTHON = saved; });
  const warn = t.mock.method(console, 'warn', () => {});
  delete process.env.PCNX_PYTHON;
  const fallback = pdfPython();
  for (const v of ['rel\\python.exe', 'C:python.exe', '\\python.exe', './python']) {
    process.env.PCNX_PYTHON = v;
    warn.mock.resetCalls();
    assert.equal(pdfPython(), fallback, JSON.stringify(v));
    assert.equal(warn.mock.callCount(), 1, JSON.stringify(v));
    assert.match(warn.mock.calls[0].arguments[0], /PCNX_PYTHON/);
  }
});

test('pdfPython: a fully qualified PCNX_PYTHON is used as given, and unset or empty keeps the default without a warning', t => {
  const saved = process.env.PCNX_PYTHON;
  t.after(() => { if (saved === undefined) delete process.env.PCNX_PYTHON; else process.env.PCNX_PYTHON = saved; });
  const warn = t.mock.method(console, 'warn', () => {});
  const abs = process.platform === 'win32' ? 'C:\\py\\python.exe' : '/py/python';
  process.env.PCNX_PYTHON = abs;
  assert.equal(pdfPython(), abs);
  delete process.env.PCNX_PYTHON;
  const fallback = pdfPython();
  process.env.PCNX_PYTHON = '';
  assert.equal(pdfPython(), fallback);
  assert.equal(warn.mock.callCount(), 0);
});
