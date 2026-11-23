import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,writeFile,truncate,unlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {chromium} from 'playwright';
import {resolveDocument,captureDetail} from './document-detail.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const category='Clinical Documentation',cells=['Fictional Assessment','1','10/01/2026','10 AM','Fictional Author','Final'];
const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true};
const entry={document_id:'fixture:1',category,document_type:cells[0],metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}};
const options={timeout:400,settleMs:20,initialMs:20,pollMs:10,maxPages:5};

const tempDirs=[];
after(()=>Promise.all(tempDirs.map(d=>rm(d,{recursive:true,force:true}))));

async function saved() {
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),id=randomUUID(),source_file=path.join(dir,id+'.json');tempDirs.push(dir);
  const data={action:'index',identity,identity_verified:true,generated_at:'2026-10-10T00:00:00Z',entries:[{...entry,document_id:id+':1'}]};
  const job={id,state:'complete',filters:{report:'patient-documents',action:'index'},result:{source_file}};
  const save=async()=>{const b=JSON.stringify(data);await writeFile(source_file,b);job.result.sha256=hash(b);};await save();
  return {dir,id,data,job,save,store:{job:k=>k===id?job:null}};
}

test('document resolution verifies saved index identity, type, path, hash and metadata',async()=>{
  const f=await saved(),out=await resolveDocument(f.store,f.dir,f.id,f.id+':1');
  assert.equal(out.identity.patid,'123');assert.equal(out.entry.document_id,f.id+':1');assert.equal(out.source.sha256,f.job.result.sha256);
  await assert.rejects(resolveDocument(f.store,f.dir,f.id,'other:1'),e=>e.code==='INVALID_QUERY');
  await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':2'),e=>e.code==='DOCUMENT_NOT_FOUND');
  f.job.filters.action='printout';await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='NO_SNAPSHOT');f.job.filters.action='index';
  f.data.action='lookup';await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');f.data.action='index';
  f.data.identity_verified=false;await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');f.data.identity_verified=true;
  f.data.entries[0].metadata_fingerprint='a'.repeat(64);await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SOURCE_CHANGED');
  f.data.entries[0].metadata_fingerprint=entry.metadata_fingerprint;await f.save();await writeFile(f.job.result.source_file,JSON.stringify(f.data)+' ');await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SOURCE_CHANGED');
});

test('snapshot ordinal never resolves duplicate source metadata',async()=>{
  const f=await saved();f.data.entries.push({...f.data.entries[0],document_id:f.id+':2'});await f.save();
  await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='DOCUMENT_AMBIGUOUS');
});

test('document resolution requires requested and recorded identities to agree with verified source identity',async()=>{
  for(const change of [
    f=>{f.job.filters.patid='999';},f=>{f.job.filters.patid=123;},
    f=>{f.job.filters.expected_name='OTHER EXAMPLE';},f=>{f.job.filters.expected_name=' ';},f=>{f.job.filters.expected_name=123;},
    f=>{f.job.result.identity={...identity,patid:'999'};},f=>{f.job.result.identity={...identity,name:'OTHER EXAMPLE'};},
    f=>{f.job.result.identity={...identity,patid:123};},f=>{f.job.result.identity={patid:'123'};},f=>{f.job.result.identity=[];}
  ]){
    const f=await saved();change(f);await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='IDENTITY_MISMATCH');
  }
  const f=await saved();f.job.filters.patid='000123';f.job.filters.expected_name='Example, Alpha';f.job.result.identity={...identity,patid:'00123',name:'Example, Alpha'};await f.save();
  assert.equal((await resolveDocument(f.store,f.dir,f.id,f.id+':1')).identity.patid,'123');
});

test('document resolution rejects untyped verification flags and malformed saved metadata',async()=>{
  for(const change of [
    f=>{f.data.identity_verified='false';},f=>{f.data.identity={...identity,verified_in_chart_header:'false'};},
    f=>{f.data.identity={...identity,patid:123};},f=>{f.data.identity={...identity,patid:'1'.repeat(13)};},
    f=>{f.data.identity={...identity,name:' '};},f=>{f.data.identity=null;},f=>{f.job.result.action='profile';}
  ]){
    const f=await saved();change(f);await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
  }
  for(const change of [
    f=>{f.data.entries.push(null);},f=>{f.data.entries.push({document_id:f.id+':2'});},
    f=>{f.data.entries.push({...f.data.entries[0]});},f=>{f.data.entries[0].source=null;},
    f=>{f.data.entries[0].document_id='other:1';}
  ]){
    const f=await saved();change(f);await f.save();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':1'),e=>e.code==='SOURCE_CHANGED');
  }
  const f=await saved();await assert.rejects(resolveDocument(f.store,f.dir,f.id,f.id+':123456789'),e=>e.code==='INVALID_QUERY');
});

test('document resolution returns controlled read and JSON errors with hash verification first',async()=>{
  const f=await saved(),read=()=>resolveDocument(f.store,f.dir,f.id,f.id+':1');
  for(const [bytes,code]of [['null','SNAPSHOT_TYPE_MISMATCH'],['[]','SNAPSHOT_TYPE_MISMATCH'],['{','SOURCE_CHANGED']]){
    await writeFile(f.job.result.source_file,bytes);f.job.result.sha256=hash(bytes);await assert.rejects(read(),e=>e.code===code);
  }
  await writeFile(f.job.result.source_file,'null');await assert.rejects(read(),e=>e.code==='SOURCE_CHANGED');
  await truncate(f.job.result.source_file,16*1024*1024+1);await assert.rejects(read(),e=>e.code==='SOURCE_TOO_LARGE');
  await unlink(f.job.result.source_file);await assert.rejects(read(),e=>e.code==='SOURCE_UNAVAILABLE');
});

async function fixture(browser,config={}) {
  const p=await browser.newPage(),rows=config.rows||[['Other Form','1','09/01/2026','9 AM','Fictional Author','Final'],cells,['Last Form','1','10/02/2026','11 AM','Fictional Author','Final']];p.setDefaultTimeout(1000);
  const html=`<!doctype html><a href="#" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option>All Episodes</option></select>
  <main><button role="tab">Clinical Documentation</button><div id="grid" role="tabpanel" aria-label="Clinical Documentation"></div>
  <section id="viewer"><button aria-label="Console Widget Viewer Undock Widget">Undock</button><div id="preview"></div><button onclick="bad()">Open Record</button><button onclick="bad()">Close All</button><button id="print" disabled onclick="bad()">Print</button></section></main>
  <script>const rows=${JSON.stringify(rows)},cfg=${JSON.stringify(config).replaceAll('<','\\u003c')};let page=0,selected=cfg.preselected?0:-1,returns=0;window.forbidden=0;window.rowClicks=0;function bad(){forbidden++;}
  function show(){const type=cfg.wrongType?'Wrong Form':'Fictional Assessment',body=cfg.previewBody??'<ul><li>Program: Fictional Program</li><li>Assessment: Fictional read-only content</li></ul>',put=body=>{preview.innerHTML='<div role="tabpanel" aria-label="'+type+' &#xE90B;" '+(cfg.busy?'aria-busy="true"':'')+'>'+(cfg.shadowBody?'<div id="shadowhost"></div>':cfg.frameBody?'<iframe id="bodyframe"></iframe>':body)+(cfg.editable?'<input value="draft">':'')+'</div>'+(cfg.progress?'<div role="progressbar">Loading</div>':'');if(cfg.shadowBody)document.getElementById('shadowhost').attachShadow({mode:'open'}).innerHTML=body;if(cfg.frameBody)document.getElementById('bodyframe').srcdoc=body;};put(body);if(cfg.bodyDelay)setTimeout(()=>put(cfg.lateBody),cfg.bodyDelay);document.getElementById('print').disabled=false;}
  function select(i){rowClicks++;const apply=()=>{selected=i;render();if(cfg.identityChanged)document.querySelector('a').textContent='OTHER PERSON (000124)';if(cfg.scopeChanged)document.querySelector('option').textContent='Episode 2';if(!cfg.noPreview)show();if(cfg.selectionAfterMs)setTimeout(()=>{selected=-1;render();},cfg.selectionAfterMs);if(cfg.identityAfterMs)setTimeout(()=>{document.querySelector('a').textContent='OTHER PERSON (000124)';},cfg.identityAfterMs);};if(cfg.selectionDelay)setTimeout(apply,cfg.selectionDelay);else apply();}
  function firstPage(){page=0;returns++;if(cfg.changeOnReturn)rows[1][2]='10/03/2026';render();}
  function render(){const rr=rows.slice(page,page+1),hidden=cfg.ariaHiddenRow?'<div aria-hidden="true"><div role="row" onclick="bad()">'+rows[0].map(c=>'<span role="cell">'+c+'</span>').join('')+'</div></div>':cfg.visibilityHiddenRow?'<div role="row" style="visibility:hidden" onclick="bad()">'+rows[0].map(c=>'<span role="cell">'+c+'</span>').join('')+'</div>':'';
    const header='<div role="row" '+(selected>=0&&cfg.contradictoryAria?'aria-selected="true" ':'')+(selected>=0&&cfg.multipleHighlight?'class="p-selectable-row p-highlight"':'')+'><span role="columnheader">Form</span></div>';
    grid.innerHTML=header+hidden+rr.map((r,i)=>{const hit=selected===page+i,highlight=hit&&!cfg.unselected&&!cfg.ariaOnly,aria=hit?(cfg.falseAria?'aria-selected="false"':!cfg.unselected&&!cfg.highlightOnly?'aria-selected="true"':''):'';return '<div role="row" class="p-selectable-row '+(highlight?'p-highlight ':'')+'private-patient-label" '+aria+' onclick="select('+ (page+i)+')">'+r.map(c=>'<span role="cell">'+c+'</span>').join('')+'</div>';}).join('')+'<p>'+Math.min(page+1,rows.length)+' of '+rows.length+' rows</p><button onclick="page=0;render()">Clear Filters</button><button aria-label="Go to first page" '+(page===0?'disabled':'')+' onclick="firstPage()">First</button><button aria-label="Go to next page" '+(page+1>=rows.length?'disabled':'')+' onclick="page++;render()">Next</button>';}
  render();if(cfg.stale)show();</script>`;
  const errors=[];p.on('pageerror',e=>errors.push(e.message));await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home',{waitUntil:'domcontentloaded',timeout:10000});assert.deepEqual(errors,[]);return p;
}

test('read-only detail selection and preview safeguards in an isolated browser',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  await t.test('finds a unique source on another page and returns only ready preview text',async()=>{
    const p=await fixture(browser);
    try{const d=await captureDetail(p,identity,entry,()=>{},options);assert.equal(d.source_selection_verified,true);assert.equal(d.selection_evidence.mode,'aria-selected');assert.equal(d.selection_evidence.transition_verified,true);assert.equal(d.coverage.category_pages_verified,3);assert.equal(d.coverage.category_rows_verified,3);assert.equal(d.coverage.full_document_completeness,false);assert.equal(d.lines[0].line,1);assert(d.lines.some(l=>l.text.includes('Fictional read-only content')));assert(d.fields.some(f=>f.label==='Program'&&f.value==='Fictional Program'));assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [label,config] of [['a laid-out aria-hidden row',{ariaHiddenRow:true}],['a CSS-hidden row',{visibilityHiddenRow:true}],['asynchronous row selection',{selectionDelay:80}]])await t.test(`handles ${label} without changing the selected source`,async()=>{
    const p=await fixture(browser,{rows:[cells],...config});
    try{const d=await captureDetail(p,identity,entry,()=>{},options);assert.equal(d.source_selection_verified,true);assert.equal(d.coverage.category_rows_verified,1);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [label,config,mode]of [['the observed PCNX highlight-only mode',{highlightOnly:true},'pcnx-highlight'],['asynchronous highlight-only selection',{highlightOnly:true,selectionDelay:80},'pcnx-highlight'],['ARIA selection without a highlight class',{ariaOnly:true},'aria-selected']])await t.test(`accepts ${label} after a verified transition`,async()=>{
    const p=await fixture(browser,{rows:[cells],...config});
    try{const d=await captureDetail(p,identity,entry,()=>{},options);assert.deepEqual(d.selection_evidence,{mode,transition_verified:true,matching_visible_rows:1,preclick_source_verified:true});assert.equal(await p.evaluate(()=>rowClicks),1);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('rejects a preexisting highlighted target without clicking it',async()=>{
    const p=await fixture(browser,{rows:[cells],highlightOnly:true,preselected:true});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,'DOCUMENT_SELECTION_UNVERIFIED');assert.equal(e.document_diagnostics.phase,'before_click');assert.equal(e.document_diagnostics.click_completed,false);return true;});assert.equal(await p.evaluate(()=>rowClicks),0);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('waits for a transient placeholder and preserves the eventual source text',async()=>{
    const body='No problems reported.\nA concise source narrative.',p=await fixture(browser,{rows:[cells],previewBody:'Loading...',bodyDelay:80,lateBody:'<div style="white-space:pre-line">'+body+'</div>'});
    try{const d=await captureDetail(p,identity,entry,()=>{},options);assert.deepEqual(d.lines.map(r=>r.text),body.split('\n'));assert.equal(d.text_sha256,hash(body));assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [mode,code] of [['selected client','IDENTITY_MISMATCH'],['episode value','SCOPE_MISMATCH'],['source row','DOCUMENT_SOURCE_CHANGED'],['replacement panel','DOCUMENT_SOURCE_CHANGED'],['extra panel','DOCUMENT_SOURCE_CHANGED']])await t.test(`refuses ${mode} changed at the text publication boundary`,async()=>{
    const p=await fixture(browser,{rows:[cells]});let checked=0,published=0;
    try{
      await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123</li></ul>'));
      const verifySource=async()=>{checked++;await p.evaluate(mode=>{
        const panel=document.getElementById('preview').firstElementChild;
        if(mode==='selected client')document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 999';
        if(mode==='episode value')document.querySelector('option').value='changed-episode';
        if(mode==='source row')document.querySelector('[aria-selected="true"] [role="cell"]').textContent='Different form';
        if(mode==='replacement panel')panel.replaceWith(panel.cloneNode(true));
        if(mode==='extra panel')panel.after(Object.assign(document.createElement('div'),{role:'tabpanel',ariaLabel:'Unrelated',hidden:true}));
      },mode);};
      await assert.rejects(captureDetail(p,identity,entry,()=>{},{...options,verifySource,publish:()=>{published++;}}),{code});
      assert.equal(checked,1);assert.equal(published,0);assert.equal(await p.evaluate(()=>rowClicks),1);assert.equal(await p.evaluate(()=>forbidden),0);
    }finally{await p.close();}
  });
  await t.test('an image staged before a final Selected Client change leaves no files to read',async()=>{
    const image='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100"><rect width="80" height="100" fill="blue"/></svg>');
    const p=await fixture(browser,{rows:[cells],previewBody:`<img width="80" height="100" src="${image}">`}),dir=await mkdtemp(path.join(tmpdir(),'pcnx-image-identity-'));tempDirs.push(dir);let checked=0,published=0;
    try{
      await p.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123</li></ul>'));
      const verifySource=async()=>{if(++checked===2)await p.evaluate(()=>document.querySelector('[aria-label="Selected Client"] li').textContent='OTHER EXAMPLE ID#: 999');};
      await assert.rejects(captureDetail(p,identity,entry,()=>{},{...options,image_dir:dir,image_id:randomUUID(),verifySource,publish:()=>{published++;}}),{code:'IDENTITY_MISMATCH'});
      assert.equal(checked,2);assert.equal(published,0);assert.deepEqual(await readdir(dir),[]);assert.equal(await p.evaluate(()=>forbidden),0);
    }finally{await p.close();}
  });
  for(const [label,config,code,state]of [
    ['empty body',{previewBody:'<div style="height:10px"></div>'},'DOCUMENT_PREVIEW_EMPTY','empty'],
    ['form title only',{previewBody:'Fictional Assessment'},'DOCUMENT_PREVIEW_EMPTY','title_only'],
    ['loading placeholder',{previewBody:'Loading...'},'DOCUMENT_PREVIEW_PLACEHOLDER','placeholder'],
    ['title and unavailable placeholder',{previewBody:'<h1>Fictional Assessment</h1><p>No data available.</p>'},'DOCUMENT_PREVIEW_PLACEHOLDER','placeholder'],
    ['visible readonly input',{previewBody:'<label>Result <input readonly value="Synthetic value"></label>'},'DOCUMENT_VALUE_UNSUPPORTED','substantive'],
    ['visible disabled select',{previewBody:'<label>Result <select disabled><option>Synthetic value</option></select></label>'},'DOCUMENT_VALUE_UNSUPPORTED','substantive']
  ])await t.test(`rejects ${label} with an exact evidence disposition`,async()=>{
    const p=await fixture(browser,{rows:[cells],...config});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{
      assert.equal(e.code,code);const d=e.document_diagnostics;assert.equal(d.preview.content_count,1);assert.equal(d.preview.content_visible,true);assert.equal(d.preview.print_enabled,true);assert.equal(d.preview.data_busy,false);assert.equal(d.preview.content_state,state);assert.equal(d.preview.readonly_control_count,code==='DOCUMENT_VALUE_UNSUPPORTED'?1:0);assert.equal(d.viewer.tabpanel_name_shapes[0].expected_pattern_matches,true);assert.deepEqual(d.viewer.tabpanel_name_shapes[0].suffix_pua_codes,[0xE90B]);assert.equal(JSON.stringify(d).includes('Synthetic value'),false);return true;
    });assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [label,config,reason,count]of [['a wrong accessible panel name',{wrongType:true},'matching_content_count',0],['a visible progress indicator',{progress:true},'progressbar_present',1]])await t.test(`explains readiness blocked by ${label}`,async()=>{
    const p=await fixture(browser,{rows:[cells],...config});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,'DOCUMENT_PREVIEW_UNSUPPORTED');const d=e.document_diagnostics;assert.equal(d.preview.reason,reason);assert.equal(d.preview.content_count,count);assert.equal(d.preview.data_length,null);assert.equal(d.viewer.visible_progressbar_count,config.progress?1:0);assert.equal(d.viewer.tabpanel_name_shapes[0].expected_pattern_matches,!config.wrongType);return true;});assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('reads scoped rendered shadow text without stylesheet, script, hidden or duplicate content',async()=>{
    const body='<style>.test{--ignored:'+('x'.repeat(1024*1024))+'}</style><script type="application/json">"excluded-script"</script><div aria-hidden="true">excluded-hidden-aria</div><div style="display:none">excluded-hidden-css</div><ul><li>Program: <span><span>Fictional Program</span></span></li><li>Assessment: Fictional read-only content</li></ul>',p=await fixture(browser,{rows:[cells],shadowBody:true,previewBody:body});
    try{await p.evaluate(()=>{const e=document.createElement('div');e.textContent='excluded-outside-panel';document.getElementById('viewer').append(e);});const d=await captureDetail(p,identity,entry,()=>{},options),text=d.lines.map(r=>r.text).join('\n');assert.equal(text,'Program: Fictional Program\nAssessment: Fictional read-only content');assert.deepEqual(d.fields,[{label:'Program',value:'Fictional Program'},{label:'Assessment',value:'Fictional read-only content'}]);assert.equal(d.source_extraction.method,'rendered_composed_dom');assert.equal(d.source_extraction.open_shadow_roots,1);assert.equal(d.source_extraction.excluded_noncontent_elements,2);assert.equal(d.source_extraction.skipped_hidden_elements,2);assert.equal(d.source_extraction.limit_exceeded,null);assert.ok(text.length<200);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('includes visible override text below a visibility-hidden shadow container',async()=>{
    const p=await fixture(browser,{rows:[cells],shadowBody:true,previewBody:'<p>Assessment: Fictional content</p><div style="visibility:hidden">excluded-hidden-parent<span style="visibility:visible">Visible source continuation</span></div>'});
    try{const d=await captureDetail(p,identity,entry,()=>{},options),text=d.lines.map(r=>r.text).join('\n');assert.ok(text.includes('Visible source continuation'));assert.equal(text.includes('excluded-hidden-parent'),false);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const shadowBody of [false,true])await t.test(`rejects navigation-only ${shadowBody?'shadow':'light'} content`,async()=>{
    const p=await fixture(browser,{rows:[cells],shadowBody,previewBody:'<button>Launch Report</button><nav><a href="#">Next document</a></nav>'});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,'DOCUMENT_PREVIEW_EMPTY');assert.equal(e.document_diagnostics.preview.data_body_length,0);return true;});assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('retains narrative with action controls while omitting content-visibility hidden text',async()=>{
    const p=await fixture(browser,{rows:[cells],shadowBody:true,previewBody:'<p>Assessment: Fictional content</p><button>Launch Report</button><div style="content-visibility:hidden">excluded-content-visibility</div>'});
    try{const d=await captureDetail(p,identity,entry,()=>{},options),text=d.lines.map(r=>r.text).join('\n');assert.ok(text.includes('Assessment: Fictional content'));assert.ok(text.includes('Launch Report'));assert.equal(text.includes('excluded-content-visibility'),false);assert.equal(d.source_extraction.action_elements_excluded_from_body,1);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [label,config,code]of [
    ['an inherited-origin preview frame',{frameBody:true},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['editable shadow content',{shadowBody:true,previewBody:'<p>Assessment: Fictional content</p><input value="draft">'},'EDITABLE_DOCUMENT'],
    ['empty-attribute editable shadow content',{shadowBody:true,previewBody:'<div contenteditable=""><span>Assessment: Fictional content</span></div>'},'EDITABLE_DOCUMENT'],
    ['plaintext-only editable shadow content',{shadowBody:true,previewBody:'<div contenteditable="plaintext-only"><span>Assessment: Fictional content</span></div>'},'EDITABLE_DOCUMENT'],
    ['visible editable override inside hidden shadow container',{shadowBody:true,previewBody:'<p>Assessment: Fictional content</p><div style="visibility:hidden"><input style="visibility:visible" value="draft"></div>'},'EDITABLE_DOCUMENT'],
    ['readonly shadow control',{shadowBody:true,previewBody:'<label>Result <input readonly value="Synthetic value"></label>'},'DOCUMENT_VALUE_UNSUPPORTED'],
    ['busy shadow content',{shadowBody:true,previewBody:'<div aria-busy="true"><p>Assessment: Fictional content</p></div>'},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['busy ancestor with visible override',{shadowBody:true,previewBody:'<div style="visibility:hidden" aria-busy="true"><p style="visibility:visible">Assessment: Fictional content</p></div>'},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['excessive shadow element count',{shadowBody:true,previewBody:'<div>'+('<span>x</span>'.repeat(4100))+'</div>'},'DOCUMENT_PREVIEW_STRUCTURE_UNSUPPORTED']
  ])await t.test(`rejects ${label} without accepting partial text`,async()=>{
    const p=await fixture(browser,{rows:[cells],...config});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{assert.equal(e.code,code);const d=e.document_diagnostics;if(config.frameBody){assert.equal(d.preview.source_extraction.iframe_count,1);assert.equal(d.content_dom_shape.frames[0].origin_kind,'inherited');}if(config.shadowBody)assert.equal(d.preview.source_extraction.open_shadow_roots,1);if(code==='DOCUMENT_PREVIEW_STRUCTURE_UNSUPPORTED')assert.equal(d.preview.source_extraction.limit_exceeded,'elements');return true;});assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  for(const [label,config,code]of [['identity',{identityAfterMs:50},'IDENTITY_MISMATCH'],['selection',{selectionAfterMs:50},'DOCUMENT_SELECTION_UNVERIFIED']])await t.test(`rejects a ${label} change while shadow text settles`,async()=>{
    const p=await fixture(browser,{rows:[cells],shadowBody:true,...config});
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},{...options,settleMs:100}),e=>e.code===code);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
  await t.test('failed selection carries bounded diagnostics with no patient or document text',async()=>{
    const p=await fixture(browser,{rows:[cells],unselected:true,noPreview:true});
    try{
      await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>{
        assert.equal(e.code,'DOCUMENT_SELECTION_UNVERIFIED');const d=e.document_diagnostics;
        assert.equal(d.phase,'awaiting_selection');assert.equal(d.click_completed,true);assert.equal(d.preclick_source_matches,true);assert.equal(d.grid.clicked_row.cell_count,6);assert.equal(d.grid.clicked_row.tag,'DIV');assert.equal(d.grid.clicked_row.aria_selected,null);assert.deepEqual(d.grid.clicked_row.classes,['p-selectable-row']);assert.equal(d.grid.clicked_row.unlisted_class_count,1);assert.equal(d.viewer.tabpanel_count,0);assert.equal(d.viewer.controls.find(c=>c.name==='Print').states[0].disabled,true);
        const text=JSON.stringify(d);for(const secret of [...cells.filter(c=>c.length>3),identity.name,identity.patid,'private-patient-label','Fictional read-only content'])assert.equal(text.includes(secret),false);assert.ok(text.length<12000);return true;
      });assert.equal(await p.evaluate(()=>forbidden),0);
    }finally{await p.close();}
  });
  for(const [label,config,code] of [
    ['duplicate tuple across pages',{rows:[cells,[...cells]]},'DOCUMENT_AMBIGUOUS'],
    ['existing preview',{stale:true},'UNEXPECTED_PREVIEW'],
    ['old or wrong form title',{wrongType:true},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['no preview after selection',{noPreview:true},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['loading preview',{busy:true},'DOCUMENT_PREVIEW_UNSUPPORTED'],
    ['editable record',{editable:true},'EDITABLE_DOCUMENT'],
    ['patient changes after source selection',{identityChanged:true},'IDENTITY_MISMATCH'],
    ['episode changes after source selection',{scopeChanged:true},'SCOPE_MISMATCH'],
    ['selection without explicit row confirmation',{unselected:true},'DOCUMENT_SELECTION_UNVERIFIED'],
    ['highlight with explicit aria-selected false',{highlightOnly:true,falseAria:true},'DOCUMENT_SELECTION_UNVERIFIED'],
    ['highlight conflicting with another ARIA-selected row',{highlightOnly:true,contradictoryAria:true},'DOCUMENT_SELECTION_UNVERIFIED'],
    ['multiple highlighted rows',{highlightOnly:true,multipleHighlight:true},'DOCUMENT_SELECTION_UNVERIFIED'],
    ['ARIA selection conflicting with a second highlighted row',{multipleHighlight:true},'DOCUMENT_SELECTION_UNVERIFIED'],
    ['source changes while returning to matching page',{changeOnReturn:true},'DOCUMENT_SOURCE_CHANGED']
  ])await t.test(`rejects ${label}`,async()=>{
    const p=await fixture(browser,config);
    try{await assert.rejects(captureDetail(p,identity,entry,()=>{},options),e=>e.code===code);assert.equal(await p.evaluate(()=>forbidden),0);}finally{await p.close();}
  });
});
