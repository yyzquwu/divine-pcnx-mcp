import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink,readFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {browserLease} from './browser-fixture.mjs';
import {captureWebnow,verifyWebnow,webnowUrl} from './document-webnow.mjs';
import {captureEmbeddedPdf} from './document-pdf.mjs';
import {captureDetail} from './document-detail.mjs';
import {closeVerifiedPreview} from './document-batch.mjs';
import {readDocuments} from './document-store.mjs';

test('full ContentApps selection, saved paging across release junctions and owned cleanup',async t=>{
 const b=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>b.close());
 const p=await b.newPage(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-webnow-full-')),id=randomUUID(),parent=randomUUID(),alias=dir+'-alias';
 await symlink(dir,alias,process.platform==='win32'?'junction':'dir');
 const hash=s=>createHash('sha256').update(s).digest('hex'),identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true},category='Clinical Documentation',cells=['Problem List/Treatment Plan','1','12/11/2025','10 AM','Synthetic Author','Final'],entry={document_id:parent+':1',category,document_type:cells[0],metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}};
 const src='https://lasapcwebnow.netsmartcloud.com/ContentAppsNX/#loading';
 const html=`<a href="#" aria-label="Client Name">ALPHA EXAMPLE (123)</a><select aria-label="Header Episode"><option>All Episodes</option></select><main><button role="tab">Clinical Documentation</button><div role="tabpanel" aria-label="Clinical Documentation"><div role="row" id="row">${cells.map(c=>`<span role="cell">${c}</span>`).join('')}</div><p>1 of 1 rows</p><button aria-label="Go to first page" disabled></button><button aria-label="Go to next page" disabled></button></div><section><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button onclick="forbidden++">Open Record</button><button onclick="preview.innerHTML='';closes++">Close All</button><button id="print" disabled onclick="forbidden++">Print</button></section></main><script>window.forbidden=0;window.closes=0;row.onclick=()=>{row.setAttribute('aria-selected','true');preview.innerHTML='<div role="tabpanel" aria-label="Problem List/Treatment Plan"><iframe style="width:400px;height:400px" src="${src}"></iframe></div>';document.getElementById('print').disabled=false;};</script>`;
 await p.route('https://lasapcpcnx.netsmartcloud.com/**',r=>r.fulfill({contentType:'text/html',body:html}));
 const images=['red','green','blue'].map(color=>'data:image/svg+xml;base64,'+Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="${color}"/></svg>`).toString('base64'));
 await p.route('https://lasapcwebnow.netsmartcloud.com/**',r=>r.fulfill({contentType:'text/html',body:`<div role="main"><ul>${images.map(src=>`<li><img data-src="${src}"></li>`).join('')}</ul><input id="current-page-display" title="Current Page" type="text" value="1"><button onclick="window.forbidden++">Save</button></div><script>window.forbidden=0;setTimeout(()=>{location.hash='loaded';document.querySelectorAll('img').forEach(e=>e.src=e.dataset.src)},150)</script>`}));
 await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');
 const d=await captureDetail(p,identity,entry,()=>{},{timeout:3000,settleMs:20,initialMs:20,pollMs:10,image_dir:dir,image_id:id});assert.equal(d.rendered_images.length,3);assert.equal(d.source_extraction.viewer_kind,'netsmart_contentapps');
 const raw={action:'document',identity,identity_verified:true,document:d,index_snapshot_id:parent,document_id:entry.document_id,parent_sha256:'a'.repeat(64)},file=path.join(dir,id+'.json'),bytes=JSON.stringify(raw);await writeFile(file,bytes);
 const job={id,state:'complete',filters:{report:'patient-documents',action:'document',index_snapshot_id:parent,document_id:entry.document_id},result:{source_file:file,sha256:hash(bytes),identity}},store={job:key=>key===id?job:null};
 const out=await readDocuments(store,alias,{snapshot_id:id,expected_action:'document',limit:2});assert.equal(out.records,3);assert.equal(out.next_offset,2);assert.equal(out.source.document.text_available,false);
 assert.equal((await readDocuments(store,alias,{snapshot_id:id,expected_action:'document',offset:2,limit:2})).next_offset,null);
 assert.equal(await p.frames().find(f=>webnowUrl(f.url())).evaluate(()=>forbidden),0);await closeVerifiedPreview(p,identity,entry,d);assert.equal(await p.evaluate(()=>closes),1);assert.equal(await p.evaluate(()=>forbidden),0);
 const img=d.rendered_images[0];await writeFile(img.source_file,Buffer.concat([await readFile(img.source_file),Buffer.from('tamper')]));await assert.rejects(readDocuments(store,alias,{snapshot_id:id,expected_action:'document'}),e=>e.code==='SOURCE_CHANGED');
});

test('Netsmart URL matching is exact and accepts normalized host casing only',()=>{
 assert.equal(webnowUrl('https://LASAPCWebNow.netsmartcloud.com/ContentAppsNX/#synthetic'),true);
 for(const u of ['https://evil.invalid/ContentAppsNX','https://lasapcwebnow.netsmartcloud.com.evil.invalid/ContentAppsNX','https://lasapcwebnow.netsmartcloud.com/Other','http://lasapcwebnow.netsmartcloud.com/ContentAppsNX','https://user:pass@lasapcwebnow.netsmartcloud.com/ContentAppsNX'])assert.equal(webnowUrl(u),false);
});

test('ContentAppsNX captures source pixels, preserves read-only actions and detects changed sources',async t=>{
 const b=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>b.close());
 const fixture=async(extra='')=>{
  const p=await b.newPage();
  const images=['red','green','blue'].map(color=>'data:image/svg+xml;base64,'+Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="${color}"/></svg>`).toString('base64'));
  const body=`<div role="main"><ul>${images.map(src=>`<li><img src="${src}"></li>`).join('')}</ul><input id="current-page-display" aria-label="Current Page" type="text" value="1"><button id="btnSave" onclick="window.forbidden++">Save</button>${extra}</div><script>window.forbidden=0</script>`;
  await p.route('https://lasapcwebnow.netsmartcloud.com/**',r=>r.fulfill({contentType:'text/html',body}));
  await p.setContent('<div id="preview"><iframe src="https://lasapcwebnow.netsmartcloud.com/ContentAppsNX/#synthetic" style="width:400px;height:400px"></iframe></div>');return p;
 };
 await t.test('all images are returned and saved with zero viewer edits',async()=>{
  const p=await fixture(),content=p.locator('#preview'),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-webnow-'));let calls=0;const verify=async()=>{calls++;};
  try{const d=await captureEmbeddedPdf({content,verify,dir,id:randomUUID()});assert.equal(d.rendered_images.length,3);assert.equal(d.source_extraction.viewer_kind,'netsmart_contentapps');assert.equal(d.coverage.text_available,false);assert.equal(d.preview_pdf,undefined);assert(calls>3);await verifyWebnow(content,verify,d);const f=p.frames().find(f=>webnowUrl(f.url()));assert.equal(await f.evaluate(()=>forbidden),0);
   await f.locator('img').last().evaluate(e=>e.src='data:image/png;base64,broken');await assert.rejects(verifyWebnow(content,verify,d));
  }finally{await p.close();}
 });
 await t.test('unknown writable controls are rejected without clicks',async()=>{
  for(const extra of ['<input value="clinical">','<textarea>clinical</textarea>','<div contenteditable="true">clinical</div>']){
   const p=await fixture(extra),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-webnow-'));try{await assert.rejects(captureWebnow(p.locator('#preview'),async()=>{},dir,randomUUID()),e=>e.code==='EDITABLE_DOCUMENT');assert.equal(await p.frames().find(f=>webnowUrl(f.url())).evaluate(()=>forbidden),0);}finally{await p.close();}
  }
 });
 await t.test('changed outer source and lost patient context fail capture',async()=>{
  const p=await fixture(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-webnow-'));let n=0;
  try{await assert.rejects(captureWebnow(p.locator('#preview'),async()=>{if(++n>3)throw Object.assign(Error('Context changed'),{code:'IDENTITY_MISMATCH'});},dir,randomUUID()),e=>e.code==='IDENTITY_MISMATCH');}finally{await p.close();}
 });
});
