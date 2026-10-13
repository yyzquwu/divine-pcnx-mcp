import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
import {captureDetail,readPreview} from './document-detail.mjs';
import {capturePagedPreview,verifyCapturedPdfPreview} from './document-viewer.mjs';

const cells=['Fictional Plan','1','10/01/2026','10 AM','Fictional Author','Final'],category='Clinical Documentation';
const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
const entry={document_id:'fixture:1',category,document_type:cells[0],source:{cells},metadata_fingerprint:createHash('sha256').update(JSON.stringify([category,cells])).digest('hex')};
const options={timeout:1000,settleMs:10,initialMs:10,pollMs:10,maxPages:2};

async function fixture(browser,body,{shadow=false}={}){
  const p=await browser.newPage();p.setDefaultTimeout(1000);
  const html=`<a href="#" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option>All Episodes</option></select><main><button role="tab">Clinical Documentation</button><div role="tabpanel" aria-label="Clinical Documentation"><div role="row" onclick="this.setAttribute('aria-selected','true');show()">${cells.map(c=>`<span role="cell">${c}</span>`).join('')}</div><p>1 of 1 rows</p><button aria-label="Go to first page" disabled>First</button><button aria-label="Go to next page" disabled>Next</button></div><section><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button>Open Record</button><button>Close All</button><button id="print" disabled>Print</button></section></main><script>const body=${JSON.stringify(body).replaceAll('<','\\u003c')};function show(){preview.innerHTML='<div role="tabpanel" aria-label="Fictional Plan"><div id="source"></div></div>';const target=${shadow?"document.getElementById('source').attachShadow({mode:'open'})":"document.getElementById('source')"};target.innerHTML=body;document.getElementById('print').disabled=false;}</script>`;
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home',{waitUntil:'domcontentloaded',timeout:10000});return p;
}

async function pagedFixture(browser,config={}){
  const names=['Rotate Left','Rotate Right','Zoom In','Zoom Out','Previous Page','Next Page'];
  const page=(n,text)=>`<div class="page" data-page-number="${n}" data-loaded="true"><div class="canvasWrapper"><canvas></canvas></div><div class="textLayer" style="min-height:20px">${text}</div></div>`;
  const body='<div role="toolbar">'+names.map(n=>`<span role="button" aria-label="${n}">${n}</span>`).join('')+'<input id="page-number" type="number" aria-label="Page" min="1" max="2" value="1"><span id="page-total">of 2</span>'+(config.extraEditable?'<input aria-label="Clinical field" value="draft">':'')+'</div><div id="page-document" role="document" style="min-height:20px">'+(config.unbound?'First source page narrative.':'<div class="pdfViewer">'+page(1,'First source page narrative.')+page(config.duplicatePage?1:2,config.noChange?'First source page narrative.':'Second source page narrative.')+'</div>')+'</div>';
  const p=await fixture(browser,body);await p.evaluate(config=>{
    const original=window.show;window.pageClicks=0;window.otherClicks=0;
    window.show=()=>{original();const field=document.getElementById('page-number'),doc=document.getElementById('page-document'),total=document.getElementById('page-total');
      if(config.badInitialTotal)total.textContent='of 3';
      for(const button of document.querySelectorAll('#source [role="button"]'))button.onclick=()=>{
        if(button.getAttribute('aria-label')!=='Next Page'){otherClicks++;return;}
        pageClicks++;field.value=config.wrongCounter?'3':'2';
        if(config.totalChange){field.max='3';total.textContent='of 3';}
        if(config.identityChange)document.querySelector('a').textContent='OTHER PERSON (000124)';
        if(config.scopeChange)document.querySelector('option').textContent='Episode 2';
        if(config.missingDocument)doc.removeAttribute('role');
        const second=doc.querySelector('[data-page-number="2"]');
        if(config.empty)second.querySelector('.textLayer').textContent='';
        if(config.notLoaded)second.setAttribute('data-loaded','false');
        if(config.missingTextLayer)second.querySelector('.textLayer').className='other';
        if(config.markerChanges)second.setAttribute('data-page-number','1');
      };
    };
  },config);return p;
}

test('native PDF viewer control diagnostics remain bounded and do not exempt editable controls',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  await t.test('reports page range and known toolbar ancestry through a shadow boundary',async()=>{
    const p=await fixture(browser,'<div class="k-pdf-viewer"><div role="toolbar" class="k-toolbar private-patient-class"><button aria-label="Previous Page" disabled>Back</button><input type="number" role="spinbutton" aria-label="Page" min="1" max="3" value="2"><span>of 3</span><button aria-label="Next Page">Next</button></div><div role="document">Fictional source narrative.</div></div>',{shadow:true});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{
      assert.equal(e.code,'EDITABLE_DOCUMENT');const x=e.document_diagnostics.preview.source_extraction;assert.equal(x.native_controls_total,3);assert.equal(x.native_controls_truncated,false);const page=x.native_controls.find(c=>c.name_class==='page');assert.equal(page.tag,'INPUT');assert.equal(page.type,'number');assert.equal(page.role,'spinbutton');assert.equal(page.disabled,false);assert.equal(page.read_only,false);assert.equal(page.is_content_editable,false);assert.equal(page.nearest_toolbar_depth,1);assert.equal(page.nearest_document_depth,null);assert.equal(page.page_numbers.value.value,2);assert.equal(page.page_numbers.max.value,3);assert.deepEqual(page.adjacent_page_totals,[3]);assert.ok(page.ancestry.some(a=>a.known_viewer_classes.includes('k-pdf-viewer')));assert.equal(x.native_controls[0].disabled,true);assert.equal(JSON.stringify(x).includes('private-patient-class'),false);return true;
    });}finally{await p.close();}
  });
  await t.test('does not expose arbitrary names, values, classes, or nonnumeric page data',async()=>{
    const secret='private-fixture-value',p=await fixture(browser,`<div role="toolbar" class="${secret}"><input aria-label="${secret}" value="${secret}"><input aria-label="Page" value="${secret}" min="${secret}"></div><p>Fictional source narrative.</p>`);
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,'EDITABLE_DOCUMENT');const x=e.document_diagnostics.preview.source_extraction;assert.equal(x.native_controls[0].name_class,'other');assert.equal(x.native_controls[0].page_numbers,undefined);assert.deepEqual(x.native_controls[1].page_numbers.value,{present:true,valid_unsigned_integer:false,value:null});assert.equal(JSON.stringify(x).includes(secret),false);return true;});}finally{await p.close();}
  });
  await t.test('caps returned control shapes while retaining total count and editable rejection',async()=>{
    const p=await fixture(browser,'<p>Fictional source narrative.</p>'+Array.from({length:30},()=>'<input type="text" aria-label="Fictional field">').join(''));
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,'EDITABLE_DOCUMENT');const x=e.document_diagnostics.preview.source_extraction;assert.equal(x.native_controls_total,30);assert.equal(x.native_controls.length,24);assert.equal(x.native_controls_truncated,true);assert.ok(x.native_controls.every(c=>c.ancestry.length<=8));return true;});}finally{await p.close();}
  });
  await t.test('captures every verified PDF page with page-linked lines and compact evidence',async()=>{
    const p=await pagedFixture(browser),updates=[];
    try{const d=await captureDetail(p,identity,entry,x=>updates.push(x),options);assert.deepEqual(d.lines,[{line:1,page:1,text:'First source page narrative.'},{line:2,page:2,text:'Second source page narrative.'}]);assert.equal(d.source_extraction.method,'verified_paginated_pdf_preview');assert.equal(d.source_extraction.captured_page_count,2);assert.equal(d.coverage.all_reported_preview_pages_captured,true);assert.equal(d.coverage.full_document_completeness,false);assert.equal(d.coverage.original_document_verified,false);assert.equal(d.coverage.pdf_cleanup_verified,false);assert.equal(d.source_extraction.page_metadata.length,2);assert.equal(JSON.stringify(d.source_extraction).includes('source page narrative'),false);assert.equal(await p.evaluate(()=>pageClicks),1);assert.equal(await p.evaluate(()=>otherClicks),0);assert.deepEqual(updates.filter(x=>x.startsWith('Reading PDF preview page ')),['Reading PDF preview page 1 of 2','Reading PDF preview page 2 of 2']);}finally{await p.close();}
  });
  await t.test('accepts identical adjacent text only when each retained page has distinct verified binding',async()=>{
    const p=await pagedFixture(browser,{noChange:true});
    try{const d=await captureDetail(p,identity,entry,()=>{},options);assert.deepEqual(d.lines.map(l=>l.page),[1,2]);assert.equal(d.lines[0].text,d.lines[1].text);assert.equal(d.source_extraction.page_binding,'unique_data_page_number_text_layer');assert.equal(d.source_extraction.page_metadata[0].sha256,d.source_extraction.page_metadata[1].sha256);assert.equal(await p.evaluate(()=>pageClicks),1);}finally{await p.close();}
  });
  await t.test('cleanup gate verifies saved terminal-page hash and rejects changed content, counter, and layer identity',async()=>{
    const p=await pagedFixture(browser);
    try{
      const d=await captureDetail(p,identity,entry,()=>{},options),content=p.getByRole('tabpanel',{name:'Fictional Plan',exact:true}),inspect=locator=>locator.evaluate(readPreview),args={content,source:d.source_extraction,inspect};
      const result=await verifyCapturedPdfPreview(args);assert.equal(result.verified,true);assert.equal(result.page,2);assert.equal(result.sha256,d.source_extraction.page_metadata[1].sha256);
      const malformed=structuredClone(d.source_extraction);malformed.page_metadata[0].page=2;await assert.rejects(verifyCapturedPdfPreview({...args,source:malformed}),e=>e.code==='DOCUMENT_PAGE_UNVERIFIED');
      await p.locator('#page-number').fill('1');await assert.rejects(verifyCapturedPdfPreview(args),e=>e.code==='DOCUMENT_PAGE_UNVERIFIED');await p.locator('#page-number').fill('2');
      await p.locator('.page[data-page-number="2"] .textLayer').evaluate(e=>e.textContent='Changed source narrative.');await assert.rejects(verifyCapturedPdfPreview(args),e=>e.code==='DOCUMENT_PAGE_UNVERIFIED');await p.locator('.page[data-page-number="2"] .textLayer').evaluate(e=>e.textContent='Second source page narrative.');
      await assert.rejects(verifyCapturedPdfPreview({...args,inspect:async locator=>{const data=await inspect(locator);if(data.extraction.native_controls_total===0)await p.locator('.page[data-page-number="2"] .textLayer').evaluate(e=>e.replaceWith(e.cloneNode(true)));return data;}}),e=>e.code==='DOCUMENT_PAGE_UNVERIFIED');
    }finally{await p.close();}
  });
  for(const [label,config,code]of [
    ['patient changes',{identityChange:true},'IDENTITY_MISMATCH'],
    ['episode scope changes',{scopeChange:true},'SCOPE_MISMATCH'],
    ['page counter skips',{wrongCounter:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['page total changes',{totalChange:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['initial totals disagree',{badInitialTotal:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['empty second page',{empty:true},'DOCUMENT_TEXT_UNAVAILABLE'],
    ['missing document region',{missingDocument:true},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['whole-region text has no page binding',{unbound:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['duplicate page markers',{duplicatePage:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['page marker changes',{markerChanges:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['loaded page lacks text layer',{missingTextLayer:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['page is not loaded',{notLoaded:true},'DOCUMENT_PAGE_UNVERIFIED'],
    ['non-page editable field',{extraEditable:true},'EDITABLE_DOCUMENT']
  ])await t.test(`rejects paginated preview when ${label}`,async()=>{
    const p=await pagedFixture(browser,config);
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,code);if(config.empty){const d=e.document_diagnostics.page_capture;assert.equal(d,e.document_page_diagnostics);assert.equal(d.expected_page,2);assert.equal(d.current_page,2);assert.equal(d.reported_total,2);assert.equal(d.accepted_page_count,1);assert.equal(d.reason,'missing_text');assert.ok(d.recent_samples.length<=6);assert.ok(d.document_shape.elements_scanned>0);assert.equal(JSON.stringify(d).includes('source page narrative'),false);}return true;});assert.equal(await p.evaluate(()=>otherClicks),0);assert.ok(await p.evaluate(()=>pageClicks)<=1);}finally{await p.close();}
  });
});

for(const changesAt of [2,3])test(`rejects PDF readiness lost at verification ${changesAt}`,async()=>{
  const number=value=>({present:true,valid_unsigned_integer:true,value});
  const initial={busy:false,readonly_controls:0,extraction:{native_controls_total:7,native_controls:[{tag:'INPUT',type:'number',name_class:'page',page_numbers:{value:number(1),min:number(1),max:number(1)},adjacent_page_totals:[1]},...['rotate','rotate','zoom','zoom','previous_page','next_page'].map(name_class=>({tag:'SPAN',role:'button',name_class}))]}};
  const handle={dispose:async()=>{}},control={count:async()=>1,isEnabled:async()=>true},layer={count:async()=>1,isVisible:async()=>true,elementHandle:async()=>handle,evaluate:async()=>true},page={...layer,getAttribute:async()=> 'true',locator:selector=>selector==='.textLayer'?layer:control},pdf={count:async()=>1,locator:selector=>selector==='.page'?{evaluateAll:async()=>[{page:'1',nested:false}]}:page},doc={count:async()=>1,isVisible:async()=>true,locator:()=>pdf},content={getByRole:role=>role==='document'?doc:control};
  let checks=0,ready=true;
  await assert.rejects(capturePagedPreview({content,initial,verify:async()=>{if(++checks===changesAt)ready=false;},isReady:async()=>ready,inspect:async target=>target===content?initial:{text:'Verified source narrative.',body_text:'Verified source narrative.',extraction:{}},substantive:()=>true,options:{settleMs:0,pollMs:1,timeout:100}}),e=>e.code==='DOCUMENT_PAGE_UNVERIFIED');
  assert.equal(checks,changesAt);
});
