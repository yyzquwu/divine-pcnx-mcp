import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {captureIndex} from './document-index.mjs';
import {resolveDocument} from './document-detail.mjs';
import {Store} from './store.mjs';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes'};
async function fixture(change='',fast=false,refs=false,prime=false){
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage();
 const html=`<a id="patient" href="#" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select id="episode" aria-label="Header Episode"><option value="all" selected>All Episodes</option><option value="one">Episode # 1</option></select><main><div id="tabs"></div><div id="panel" role="tabpanel"></div></main><script>
 const cats=${JSON.stringify(cats)},change=${JSON.stringify(change)},fast=${fast};let cat=cats[0],page=0,timer;
 const row=(type)=>[type,'1','07/01/2026','10 AM','Clerk','Final'];
 const data=Object.fromEntries(cats.map(c=>[c,[row(c)]]));data[cats[0]]=[row('Repeated metadata'),row('Repeated metadata'),row('Last page')];data.CalOMS=[];data.ROI=[['Unknown','source','layout']];
 tabs.innerHTML=cats.map(c=>'<button role="tab" onclick="cat=this.textContent;page=0;load()">'+c+'</button>').join('');
 function load(){clearTimeout(timer);panel.setAttribute('aria-label',cat);panel.setAttribute('aria-busy','true');if(fast)timer=setTimeout(()=>render(),80);else if(cat==='Discharge'||page===2){render(true);timer=setTimeout(()=>render(),page===2?800:1000);}else timer=setTimeout(()=>render(),cat==='Clinical Documentation'?1800:page?800:0);}
 function render(placeholder=false){panel.setAttribute('aria-busy','false');if(change==='id-page'&&page)patient.textContent='OTHER PERSON (000124)';if(change==='name-page'&&page)patient.textContent='OTHER PERSON (000123)';if(change==='scope-page'&&page||change==='scope-category'&&cat==='Admission/Intake')episode.value='one';const rows=placeholder?[]:data[cat]||[];panel.setAttribute('aria-label',cat);panel.innerHTML='<table><tr><th>Header</th></tr>'+rows.slice(page,page+1).map(r=>'<tr data-source="fixture">'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'<tr hidden><td>Hidden row</td></tr></table><span>'+Math.min(page+1,rows.length)+' of '+rows.length+' rows</span><button onclick="page=0;load()">Clear Filters</button><button aria-label="Go to first page" '+(page===0?'disabled':'')+' onclick="page=0;load()">First</button><button aria-label="Go to next page" '+(page+1>=rows.length?'disabled':'')+' onclick="page++;load()">Next</button>';};render();</script>`;
 await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');
 if(prime)await p.evaluate(()=>{const load=window.load,render=window.render,mask=()=>{if(panel.querySelector('.p-datatable-loading-overlay'))return;const e=document.createElement('div');e.className='p-datatable-loading-overlay p-component-overlay';e.innerHTML='<i class="p-datatable-loading-icon pi pi-spin pi-spinner"></i>';panel.append(e);};window.render=placeholder=>{render(placeholder);panel.removeAttribute('aria-busy');if(placeholder)mask();};window.load=()=>{load();panel.removeAttribute('aria-busy');mask();};});
 if(refs)await p.evaluate(()=>{
  const attach=()=>{for(const r of document.querySelectorAll('#panel tr:not([hidden])')){if(!r.querySelector('td')||r.hasAttribute('data-record-id'))continue;r.setAttribute('data-record-id','render-'+document.querySelector('#panel>span').textContent);r.setAttribute('data-p-index','0');r.setAttribute('data-id','x'.repeat(140));r.setAttribute('data-key',JSON.stringify({token:'SERIALIZED_ALLOWED_SECRET'}));r.setAttribute('data-rk',JSON.stringify(['SERIALIZED_ALLOWED_SECRET']));r.setAttribute('source_record_id','FORGED_SOURCE_ID');r.setAttribute('data-secret','SECRET_SENTINEL');r.setAttribute('data-payload','SERIALIZED_SENTINEL');r.setAttribute('data-key-extra','ARBITRARY_SENTINEL');
   const cell=r.querySelector('td');for(let i=0;i<40;i++){const el=document.createElement('span');el.style='display:inline-block;width:1px;height:1px';el.setAttribute('data-key','node-'+i);el.setAttribute('data-secret','DESCENDANT_SECRET');cell.append(el);}const hidden=document.createElement('span');hidden.hidden=true;hidden.setAttribute('data-key','HIDDEN_REFERENCE');cell.append(hidden);const input=document.createElement('input');input.type='password';input.value='PASSWORD_SENTINEL';input.setAttribute('data-key','CONTROL_REFERENCE');cell.append(input);
  }};new MutationObserver(attach).observe(document.querySelector('#panel'),{childList:true,subtree:true});attach();
 });
 return {browser,p};
}
test('index waits for delayed categories and pages, accepts identical metadata on different pages, and preserves empty/incomplete grids',async t=>{
 const {browser,p}=await fixture(),start=Date.now();
 try{
  const d=await captureIndex(p,identity,'fixture',()=>{});
  assert.equal(d.entries.length,8);assert.deepEqual(d.entries.map(e=>e.document_id),Array.from({length:8},(_,i)=>`fixture:${i+1}`));
  assert.deepEqual(d.entries.slice(0,3).map(e=>e.document_type),['Repeated metadata','Repeated metadata','Last page']);
  assert.equal(d.entries[0].metadata_fingerprint,d.entries[1].metadata_fingerprint);assert.deepEqual(d.entries[0].source.attributes,{});
  assert.equal(d.sections[0].captured_pages,3);assert.equal(d.sections[0].count_verified,true);
  assert.equal(d.sections[2].source_total,0);assert.equal(d.sections[2].captured_rows,0);assert.equal(d.sections[2].view_exhausted,true);assert.equal(d.sections[2].count_verified,true);
  assert.equal(d.entries.find(e=>e.category==='Clinical Documentation').document_type,'Clinical Documentation');
  assert.equal(d.entries.find(e=>e.category==='Discharge').document_type,'Discharge');assert.equal(d.sections[5].source_total,1);
  assert.equal(d.sections[6].rejected_rows.length,1);assert.equal(d.sections[6].count_verified,false);assert.equal(d.coverage.all_visible_category_pages_captured,false);
  assert.ok(d.sections.every(s=>s.readiness_verified));assert.equal(d.entries.at(-1).historical,true);
  assert.ok(d.sections.every(s=>s.performance.duration_ms>=s.performance.wait_ms&&s.performance.waits>=1&&s.performance.polls>=s.performance.waits&&s.performance.loading_signals.length<=5));
  t.diagnostic(`Synthetic delayed index completed in ${Date.now()-start} ms.`);
 }finally{await browser.close();}
});

test('index caps whitelisted DOM references and does not use them to disambiguate duplicate documents',async()=>{
 const {browser,p}=await fixture('',true,true),id=randomUUID(),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-index-refs-')),store=new Store(path.join(dir,'test.sqlite'));
 try{
  const d=await captureIndex(p,identity,id,()=>{}),a=d.entries[0],b=d.entries[1],refs=a.source.dom_references;
  assert.equal(a.source_record_id,null);assert.equal(b.source_record_id,null);assert.equal(a.metadata_fingerprint,b.metadata_fingerprint);assert.notEqual(a.source.attributes['data-record-id'],b.source.attributes['data-record-id']);assert.equal(a.source.attributes['data-id'].length,128);assert.deepEqual(Object.keys(a.source.attributes),['data-id','data-record-id','data-p-index']);assert.equal(refs.verified_as_source_record_id,false);assert.equal(refs.descendants.length,32);assert.deepEqual(refs.truncated,{descendants:true,values:true});assert.equal(refs.descendants[0].attributes['data-key'],'node-0');assert.doesNotMatch(JSON.stringify(d),/FORGED_SOURCE_ID|SECRET_SENTINEL|SERIALIZED_SENTINEL|SERIALIZED_ALLOWED_SECRET|ARBITRARY_SENTINEL|DESCENDANT_SECRET|HIDDEN_REFERENCE|CONTROL_REFERENCE|PASSWORD_SENTINEL|data-source/);
  const file=path.join(dir,id+'.json'),data=JSON.stringify({action:'index',identity:{...identity,verified_in_chart_header:true},identity_verified:true,...d});await writeFile(file,data);store.save({id,state:'complete',filters:{report:'patient-documents',action:'index',programs:['ALL']},result:{source_file:file,sha256:createHash('sha256').update(data).digest('hex')}});await assert.rejects(resolveDocument(store,dir,id,a.document_id),e=>e.code==='DOCUMENT_AMBIGUOUS');
 }finally{store.close();await browser.close();}
});

test('observed PCNX loading overlays gate delayed and identical grids without aria-busy',async()=>{
 const {browser,p}=await fixture('',false,false,true);try{const d=await captureIndex(p,identity,'fixture',()=>{});assert.equal(d.entries.length,8);assert.deepEqual(d.entries.slice(0,3).map(e=>e.document_type),['Repeated metadata','Repeated metadata','Last page']);assert.ok(d.sections.every(s=>s.readiness_verified));assert.equal(d.entries.find(e=>e.category==='Clinical Documentation').document_type,'Clinical Documentation');assert.equal(d.sections[0].count_verified,true);assert.ok(d.sections.some(s=>s.performance.busy_observed_waits>0));assert.equal(await p.locator('#panel').getAttribute('aria-busy'),null);}finally{await browser.close();}
});
test('index rejects a changed patient header after an asynchronous page transition',async()=>{
 const {browser,p}=await fixture('id-page');
 try{await assert.rejects(captureIndex(p,identity,'fixture',()=>{}),e=>e.code==='IDENTITY_MISMATCH');}finally{await browser.close();}
});

test('index rejects same-ID name changes and episode scope changes during async pages or categories',async()=>{
 for(const change of ['name-page','scope-page','scope-category']){
  const {browser,p}=await fixture(change,true);
  try{await assert.rejects(captureIndex(p,identity,'fixture',()=>{}),e=>e.code===(change==='name-page'?'IDENTITY_MISMATCH':'SCOPE_MISMATCH'));}finally{await browser.close();}
 }
});

test('index rechecks name and scope after the final page reports that navigation is exhausted',async()=>{
 for(const change of ['name','scope']){
  const {browser,p}=await fixture('',true),get=p.getByRole.bind(p);let changed=false;
  p.getByRole=(role,opt)=>{
   const l=get(role,opt);if(role!=='tabpanel'||opt?.name!=='Historical Forms')return l;
   const find=l.getByRole.bind(l);l.getByRole=(r,o)=>{
    const control=find(r,o);if(o?.name!=='Go to next page')return control;
    const disabled=control.isDisabled.bind(control);control.isDisabled=async()=>{
     const exhausted=await disabled();if(exhausted){await p.evaluate(kind=>{if(kind==='name')document.querySelector('#patient').textContent='OTHER PERSON (000123)';else document.querySelector('#episode').value='one';},change);changed=true;}return exhausted;
    };return control;
   };return l;
  };
  try{await assert.rejects(captureIndex(p,identity,'fixture',()=>{}),e=>e.code===(change==='name'?'IDENTITY_MISMATCH':'SCOPE_MISMATCH'));assert.equal(changed,true);}finally{await browser.close();}
 }
});

test('index requires a verified name and one selected All Episodes control before capturing rows',async()=>{
 const {browser,p}=await fixture('',true);
 try{
  await assert.rejects(captureIndex(p,{patid:'123',episode_scope:'All Episodes'},'fixture',()=>{}),e=>e.code==='IDENTITY_MISMATCH');
  await p.getByRole('combobox',{name:'Header Episode',exact:true}).selectOption('one');
  await assert.rejects(captureIndex(p,identity,'fixture',()=>{}),e=>e.code==='SCOPE_MISMATCH');
  await p.getByRole('combobox',{name:'Header Episode',exact:true}).selectOption('all');
  await p.evaluate(()=>{const s=document.querySelector('#episode');s.after(s.cloneNode(true));});
  await assert.rejects(captureIndex(p,identity,'fixture',()=>{}),e=>e.code==='SCOPE_MISMATCH');
 }finally{await browser.close();}
});
