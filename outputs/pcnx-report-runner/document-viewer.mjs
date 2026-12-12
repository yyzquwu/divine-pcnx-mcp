import {createHash} from 'node:crypto';
import {ReportError} from './report.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=(code,message)=>{throw new ReportError(code,message,422);};
const names=['Rotate Left','Rotate Right','Zoom In','Zoom Out','Previous Page','Next Page'];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function shape(data){
  const x=data.extraction,c=x?.native_controls||[],page=c.filter(c=>c.tag==='INPUT'&&c.type==='number'&&c.name_class==='page');
  const buttons=c.filter(c=>c.tag==='SPAN'&&c.role==='button'&&!c.is_content_editable),kinds=buttons.map(c=>c.name_class).sort();
  if(x?.native_controls_truncated||x?.native_controls_total!==7||page.length!==1||buttons.length!==6||JSON.stringify(kinds)!==JSON.stringify(['next_page','previous_page','rotate','rotate','zoom','zoom'])||page[0].is_content_editable||page[0].read_only||page[0].disabled||page[0].aria_disabled||data.readonly_controls||x.iframe_count||x.limit_exceeded)return null;
  const p=page[0],n=p.page_numbers,valid=v=>v?.valid_unsigned_integer===true;
  if(!valid(n?.value)||!valid(n.min)||!valid(n.max)||n.min.value!==1||n.max.value<1||n.value.value<1||n.value.value>n.max.value||p.adjacent_page_totals.length!==1||p.adjacent_page_totals[0]!==n.max.value)fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview page counter or total could not be verified.');
  for(const [key,value]of [['aria_now',n.value.value],['aria_min',1],['aria_max',n.max.value]])if(n[key]?.present&&(!valid(n[key])||n[key].value!==value))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview page counters disagree.');
  return {page:n.value.value,total:n.max.value};
}

async function pageBinding(doc,expected,total){
  const pdf=doc.locator('.pdfViewer');
  if(await pdf.count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','One verified PDF page collection is required; whole-region text is not page evidence.');
  const markers=await pdf.locator('.page').evaluateAll(nodes=>nodes.map(n=>({page:n.getAttribute('data-page-number'),nested:!!n.parentElement?.closest('.page')})));
  if(markers.length!==total||markers.some(m=>m.nested||!/^\d+$/.test(m.page))||new Set(markers.map(m=>Number(m.page))).size!==total||markers.some(m=>Number(m.page)<1||Number(m.page)>total))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF page collection does not uniquely match the reported page range.');
  const page=pdf.locator(`.page[data-page-number="${expected}"]`),layer=page.locator('.textLayer');
  if(await page.count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','The exact PDF source page could not be bound.');
  const loaded=await page.getAttribute('data-loaded')==='true';
  if(!loaded||!await page.isVisible())return {ready:false,page,layer,reason:'page_not_loaded'};
  if(await layer.count()!==1||await page.locator('.canvasWrapper').count()!==1||await page.locator('canvas').count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','The loaded PDF page does not expose one canvas and text layer.');
  if(!await layer.isVisible())return {ready:false,page,layer,reason:'text_layer_hidden'};
  return {ready:true,page,layer};
}

async function sameBinding(binding,handles){
  return binding.ready&&await binding.page.evaluate((node,original)=>node===original&&node.isConnected,handles.page)&&await binding.layer.evaluate((node,original)=>node===original&&node.isConnected,handles.layer);
}

// Only a live capture can supply this capability. No DOM references or callbacks enter a snapshot.
const owners=new WeakMap();
export function ownedPdfPreviewPage(captured){
  return owners.get(captured?.source_extraction);
}

// Read-only cleanup gate. Caller must separately recheck patient, source
// selection, exact panel title and viewer readiness before and after this call.
export async function verifyCapturedPdfPreview({content,source,inspect}){
  const total=source?.reported_page_count,pages=Array.isArray(source?.page_metadata)?source.page_metadata:[],last=pages.at(-1);
  if(source?.method!=='verified_paginated_pdf_preview'||source.page_binding!=='unique_data_page_number_text_layer'||!Number.isInteger(total)||total<1||total>100||source.captured_page_count!==total||source.all_reported_pages_captured!==true||pages.length!==total||pages.some((p,i)=>p?.page!==i+1||p.binding!=='unique_data_page_number_text_layer'||p.data_loaded!==true||!/^[a-f0-9]{64}$/.test(p.sha256||'')||!Number.isInteger(p.line_count)||p.line_count<1||p.line_count>200000||!Number.isInteger(p.bytes)||p.bytes<1||p.bytes>200000)||pages.reduce((n,p)=>n+p.bytes,0)>200000||source.rendered_text_bytes!==pages.reduce((n,p)=>n+p.bytes,0))fail('DOCUMENT_PAGE_UNVERIFIED','The saved PDF preview lacks verified terminal-page evidence.');
  const state=await inspect(content),counter=shape(state),doc=content.getByRole('document');
  if(state.busy||!counter||counter.page!==total||counter.total!==total||await doc.count()!==1||!await doc.isVisible()||await content.getByRole('spinbutton',{name:'Page',exact:true}).count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','The current PDF preview no longer matches the captured final page.');
  for(const name of names)if(await content.getByRole('button',{name,exact:true}).count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview toolbar changed before cleanup.');
  const binding=await pageBinding(doc,total,total);let handles;
  try{
    if(!binding.ready)fail('DOCUMENT_PAGE_UNVERIFIED','The final PDF page is not loaded for cleanup verification.');
    handles={page:await binding.page.elementHandle(),layer:await binding.layer.elementHandle()};
    if(!handles.page||!handles.layer||!await sameBinding(binding,handles))fail('DOCUMENT_PAGE_UNVERIFIED','The final PDF page binding changed before cleanup verification.');
    const data=await inspect(handles.layer),finalState=await inspect(content),finalCounter=shape(finalState);
    if(data.busy||data.editable||data.readonly_controls||data.extraction.native_controls_total||data.extraction.iframe_count||data.extraction.limit_exceeded||hash(data.text.trim())!==last.sha256||finalState.busy||!finalCounter||finalCounter.page!==total||finalCounter.total!==total||!await sameBinding(await pageBinding(doc,total,total),handles))fail('DOCUMENT_PAGE_UNVERIFIED','The final PDF page content or binding changed before cleanup.');
    return {verified:true,page:total,total,sha256:last.sha256,binding:'unique_data_page_number_text_layer'};
  }finally{if(handles){await handles.page?.dispose().catch(()=>{});await handles.layer?.dispose().catch(()=>{});}}
}

// This is deliberately specific to the observed PCNX PDF toolbar. A generic
// writable spinbutton is not evidence that a clinical form is read-only.
export async function capturePagedPreview({viewer,content,verify,isReady,inspect,substantive,initial,update=()=>{},options={}}){
  const diagnostic={phase:'validating_toolbar',expected_page:null,current_page:null,reported_total:null,accepted_page_count:0,next_page_clicks:0,reason:null,text_length:null,text_sha256:null,previous_page_sha256:null,recent_samples:[]};let doc,handles;
  try{
  const first=shape(initial);if(!first)return null;
  diagnostic.current_page=first.page;diagnostic.reported_total=first.total;
  const opt={timeout:15000,settleMs:300,pollMs:100,maxPages:100,maxBytes:200000,...options};
  if(first.page!==1)fail('DOCUMENT_PAGE_UNVERIFIED','A PDF preview must start on verified page one; no page selector was edited.');
  if(first.total>Math.min(opt.maxPages,100))fail('DOCUMENT_TOO_LARGE','The PDF preview exceeds the bounded page count.');
  doc=content.getByRole('document');const next=content.getByRole('button',{name:'Next Page',exact:true}),lines=[],pages=[],bodyHash=createHash('sha256');let bytes=0,previous=null;
  // Pin the original toolbar before any Next Page click, including inside an open shadow root.
  const targets=[];
  if(viewer&&first.total>1){
    const toolbar=content.getByRole('toolbar'),box=toolbar.getByRole('spinbutton',{name:'Page',exact:true});
    targets.push(viewer,content,doc,toolbar,box,...names.map(name=>toolbar.getByRole('button',{name,exact:true})));
  }
  const originals=targets.length?await Promise.all(targets.map(async l=>{
    const nodes=await l.elementHandles();
    return nodes.length===1?nodes[0]:null;
  })):null;
  // Keep provenance in the browser for the lifetime of this preview only.
  const unchanged=await originals?.[4]?.evaluateHandle(box=>{
    const {form,name,defaultValue,parentNode}=box,attr=box.getAttribute('form');
    let dirty=false;
    const mark=()=>{dirty=true;};
    for(const event of ['beforeinput','input','change'])box.addEventListener(event,mark,true);
    new MutationObserver(mark).observe(box,{attributes:true,attributeFilter:['form','name','value','type']});
    return ()=>!dirty&&box.isConnected&&box.parentNode===parentNode&&box.form===form&&
      box.getAttribute('form')===attr&&box.name===name&&box.defaultValue===defaultValue;
  });
  let terminal;
  for(let expected=1;expected<=first.total;expected++){
    update(`Reading PDF preview page ${expected} of ${first.total}`);
    Object.assign(diagnostic,{phase:'awaiting_page',expected_page:expected,previous_page_sha256:previous,text_length:null,text_sha256:null,reason:'unready',poll_count:0});
    const started=Date.now();let last=null,since=started,accepted=null,reason='unready';
    while(Date.now()-started<opt.timeout){
      diagnostic.poll_count++;diagnostic.elapsed_ms=Date.now()-started;
      await verify();
      diagnostic.ready=await isReady();
      if(diagnostic.ready){
        if(await doc.count()!==1||!await doc.isVisible())fail('DOCUMENT_PREVIEW_UNSUPPORTED','One visible document region is required for a PDF preview.');
        if(await content.getByRole('spinbutton',{name:'Page',exact:true}).count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','One exact Page number control is required for the PDF preview.');
        for(const name of names)if(await content.getByRole('button',{name,exact:true}).count()!==1)fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview toolbar changed.');
        const state=await inspect(content),counter=shape(state);
        Object.assign(diagnostic,{current_page:counter?.page??null,current_total:counter?.total??null,content_busy:state.busy,reason:'counter_validation'});
        if(!counter)fail('EDITABLE_DOCUMENT','The PDF preview contains controls outside the verified page toolbar.');
        if(counter.total!==first.total||counter.page>expected||counter.page<Math.max(1,expected-1))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview page counter changed unexpectedly.');
        if(counter.page===expected&&!state.busy){
          const binding=await pageBinding(doc,expected,first.total);
          diagnostic.page_binding={page:expected,loaded:binding.ready,method:'unique_data_page_number_text_layer'};
          if(!binding.ready){diagnostic.reason=reason=binding.reason;since=Date.now();last=null;await pause(opt.pollMs);continue;}
          if(!handles)handles={page:await binding.page.elementHandle(),layer:await binding.layer.elementHandle()};
          if(!handles.page||!handles.layer||!await sameBinding(binding,handles))fail('DOCUMENT_PAGE_UNVERIFIED','The bound PDF page or text layer changed during capture.');
          const data=await inspect(handles.layer),text=data.text.trim();
          if(data.editable||data.readonly_controls||data.extraction.native_controls_total||data.extraction.iframe_count||data.extraction.limit_exceeded)fail('DOCUMENT_PREVIEW_UNSUPPORTED','The PDF document region contains unsupported controls or an unverified boundary.');
          if(!await sameBinding(await pageBinding(doc,expected,first.total),handles))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF source page changed while its text was read.');
          const sig=hash(text);reason=!text||!substantive(data.body_text)?'missing_text':data.busy?'busy':'settling';
          Object.assign(diagnostic,{reason,text_length:text.length,text_sha256:sig,document_busy:data.busy,document_extraction:{elements_scanned:data.extraction.elements_scanned,nodes_scanned:data.extraction.nodes_scanned,open_shadow_roots:data.extraction.open_shadow_roots,iframe_count:data.extraction.iframe_count,limit_exceeded:data.extraction.limit_exceeded}});
          const sample={page:counter.page,total:counter.total,text_length:text.length,sha256:sig,reason};
          if(JSON.stringify(sample)!==JSON.stringify(diagnostic.recent_samples.at(-1))){diagnostic.recent_samples.push(sample);if(diagnostic.recent_samples.length>6)diagnostic.recent_samples.shift();}
          if(reason==='settling'){
            if(sig!==last)since=Date.now();
            if(Date.now()-since>=opt.settleMs){accepted={text,sha256:sig};break;}
          }else since=Date.now();
          last=sig;
        }else{reason='page_counter';since=Date.now();last=null;}
      }else{reason='unready';since=Date.now();last=null;}
      diagnostic.reason=reason;
      await pause(opt.pollMs);
    }
    if(!accepted)fail(reason==='missing_text'?'DOCUMENT_TEXT_UNAVAILABLE':'DOCUMENT_PAGE_UNVERIFIED','The PDF preview did not expose stable text bound to the exact expected page; no partial document was accepted.');
    diagnostic.phase='final_page_verification';await verify();
    if(!await isReady())fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview stopped being ready before its text was accepted.');
    const finalState=await inspect(content),after=shape(finalState);
    if(finalState.busy||!after||after.page!==expected||after.total!==first.total)fail('DOCUMENT_PAGE_UNVERIFIED','The PDF page counter or readiness changed before its text was accepted.');
    if(!await sameBinding(await pageBinding(doc,expected,first.total),handles))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF page binding changed before its text was accepted.');
    const final=await inspect(handles.layer);if(final.busy||final.editable||final.readonly_controls||final.extraction.native_controls_total||final.extraction.iframe_count||final.extraction.limit_exceeded||hash(final.text.trim())!==accepted.sha256||!await sameBinding(await pageBinding(doc,expected,first.total),handles))fail('DOCUMENT_PAGE_UNVERIFIED','The PDF page text or binding changed before it was accepted.');
    const size=Buffer.byteLength(accepted.text,'utf8');bytes+=size;if(bytes>Math.min(opt.maxBytes,200000))fail('DOCUMENT_TOO_LARGE','The PDF preview exceeds the bounded rendered-text byte count.');
    const pageLines=accepted.text.split(/\r?\n/).map(text=>text.trim()).filter(Boolean);for(const text of pageLines)lines.push({line:lines.length+1,page:expected,text});
    pages.push({page:expected,sha256:accepted.sha256,line_count:pageLines.length,bytes:size,binding:'unique_data_page_number_text_layer',data_loaded:true});bodyHash.update(`Page ${expected}\n${accepted.text}\n`);previous=accepted.sha256;
    if(originals&&expected===first.total)terminal=handles;
    else{await handles.page.dispose();await handles.layer.dispose();}
    handles=null;
    diagnostic.accepted_page_count=pages.length;
    if(expected<first.total){diagnostic.phase='next_page';await verify();if(!await isReady()||!await next.isEnabled())fail('DOCUMENT_PAGE_UNVERIFIED','The next PDF page is unavailable before the reported final page.');await next.click();diagnostic.next_page_clicks++;}
  }
  diagnostic.phase='final_capture_verification';await verify();
  if(!await isReady())fail('DOCUMENT_PAGE_UNVERIFIED','The PDF preview stopped being ready before capture completed.');
  const result={lines,fields:[],text_sha256:bodyHash.digest('hex'),source_extraction:{scope:'verified_form_tabpanel_document_page_text_layer',method:'verified_paginated_pdf_preview',page_binding:'unique_data_page_number_text_layer',reported_page_count:first.total,captured_page_count:pages.length,all_reported_pages_captured:true,page_metadata:pages,rendered_text_bytes:bytes,text_hash_basis:'UTF-8 page text in order with Page N headers and trailing LF',next_page_clicks:Math.max(0,pages.length-1),original_document_verified:false},coverage:{preview_only:true,full_document_completeness:false,longitudinal_completeness:false,paginated_preview:true,reported_page_count:first.total,captured_page_count:pages.length,all_reported_preview_pages_captured:true,original_document_verified:false,pdf_cleanup_verified:false}};
  if(originals)owners.set(result.source_extraction,async page=>{
    const changed=()=>fail('DOCUMENT_PAGE_UNVERIFIED','The PDF cleanup binding changed.');
    if(page!==content.page()||originals.some(x=>!x)||!await isReady())changed();
    await verify();
    await verifyCapturedPdfPreview({content,source:result.source_extraction,inspect});
    // A verified final page alone cannot explain earlier text that has changed.
    for(const saved of pages.slice(0,-1)){
      const b=await pageBinding(doc,saved.page,first.total);
      if(!b.ready)changed();
      const current=await inspect(b.layer);
      if(current.busy||current.editable||current.readonly_controls||current.extraction.limit_exceeded||
         current.extraction.native_controls_total||current.extraction.iframe_count||hash(current.text.trim())!==saved.sha256)changed();
    }
    await verify();
    if(!await isReady()||!await sameBinding(await pageBinding(doc,first.total,first.total),terminal))changed();
    for(const [i,target] of targets.entries())
      if(!await target.evaluateAll((nodes,original)=>nodes.length===1&&nodes[0]===original&&original.isConnected,originals[i]))changed();
    return {box:originals[4],toolbar:originals[3],nodes:originals,terminal,total:first.total,unchanged};
  });
  return result;
  }catch(e){
    if(doc)try{if(await doc.count()===1)diagnostic.document_shape=await doc.evaluate(root=>{
      const attrs=['data-page-number','data-page-index','data-page','aria-pageindex','aria-posinset'],classes=['page','textLayer','canvasWrapper','pdfViewer'];
      const shape=node=>({known_page_classes:classes.filter(c=>node.classList.contains(c)),numeric_page_attributes:attrs.flatMap(attribute=>{const raw=node.getAttribute(attribute);return raw!==null&&/^\d{1,3}$/.test(raw)?[{attribute,page:Number(raw)}]:[];}),data_loaded:['true','false'].includes(node.getAttribute('data-loaded'))?node.getAttribute('data-loaded')==='true':null});
      const out={child_elements:root.children.length,native_text_length:root.textContent?.length||0,native_inner_text_length:root.innerText?.length||0,elements_scanned:0,canvas_count:0,svg_count:0,open_shadow_roots:0,known_page_class_counts:Object.fromEntries(classes.map(c=>[c,0])),page_markers:[],page_markers_truncated:false,loaded_true_count:0,loaded_false_count:0,ancestors:[],limit_reached:false};
      for(let p=root,depth=0;p&&depth<8;p=p.parentElement||p.getRootNode().host,depth++){out.ancestors.push({depth,...shape(p)});if(p.getAttribute('role')==='tabpanel')break;}
      const walk=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);let node=root;
      while(node&&out.elements_scanned<2000){out.elements_scanned++;if(node.tagName==='CANVAS')out.canvas_count++;if(node.tagName?.toUpperCase()==='SVG')out.svg_count++;if(node.shadowRoot)out.open_shadow_roots++;const s=shape(node);for(const key of s.known_page_classes)out.known_page_class_counts[key]++;if(s.data_loaded===true)out.loaded_true_count++;if(s.data_loaded===false)out.loaded_false_count++;for(const marker of s.numeric_page_attributes){if(out.page_markers.length<24)out.page_markers.push({...marker,data_loaded:s.data_loaded});else out.page_markers_truncated=true;}node=walk.nextNode();}
      out.limit_reached=!!node;return out;
    });}catch{diagnostic.document_shape_unavailable=true;}
    e.document_page_diagnostics=diagnostic;throw e;
  }finally{if(handles){await handles.page?.dispose().catch(()=>{});await handles.layer?.dispose().catch(()=>{});}}
}
