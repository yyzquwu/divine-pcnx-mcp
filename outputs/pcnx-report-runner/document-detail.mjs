import {mkdir,open,readFile,stat,unlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';
import {canon,nameKey,savedChartIdentityMatches,verifyChartContext} from './documents.mjs';
import {capturePagedPreview,verifyCapturedPdfPreview} from './document-viewer.mjs';
import {captureImages,imageSignature,verifyLiveImages} from './document-images.mjs';
import {captureEmbeddedPdf,verifyEmbeddedPdf} from './document-pdf.mjs';
import {verifyWebnow} from './document-webnow.mjs';
import {documentFile} from './document-store.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const fail = (code,message,status=409) => {throw new ReportError(code,message,status);};
const fingerprint = (category,cells) => hash(JSON.stringify([category,cells]));
const cats = ['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const previewProofs=new WeakMap();
export async function verifyCapturedPreview(captured,p,identity,entry){
 const proof=previewProofs.get(captured);
 if(!proof||proof.page!==p||!savedChartIdentityMatches(captured.identity,identity)||captured.document.document_id!==entry.document_id||captured.document.metadata_fingerprint!==entry.metadata_fingerprint)fail('DOCUMENT_CLEANUP_UNVERIFIED','The exact captured preview is no longer owned by this request.');
 await proof.verify();
}
export async function disposeCapturedPreview(captured){
 const proof=previewProofs.get(captured);previewProofs.delete(captured);if(proof)await Promise.allSettled(proof.handles.map(handle=>handle.dispose()));
}
export async function writeDocumentEvidence(file,bytes){
 const out=await open(file,'wx');
 try{await out.writeFile(bytes);await out.close();}
 catch(e){await out.close().catch(()=>{});await unlink(file).catch(()=>{});throw e;}
}
const contentState=(text,title)=>{
  const clean=s=>s.replace(/[\uE000-\uF8FF]/g,'').replace(/\s+/g,' ').trim().toLowerCase();
  const lines=text.split(/\r?\n/).map(clean).filter(Boolean);
  if(!lines.length)return 'empty';
  const body=lines.filter(s=>s!==clean(title));
  if(!body.length)return 'title_only';
  return body.every(s=>/^(?:loading(?: (?:document|preview|data))?|please wait|no (?:data|records|results|document|preview)(?: (?:available|found|to display))?|nothing to display|preview unavailable)[.!\u2026]*$/.test(s))?'placeholder':'substantive';
};

// Snapshot ordinals are references only: verify private evidence and reject ambiguous source metadata.
export async function resolveDocument(store,dir,indexSnapshotId,documentId) {
  const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v),patid=v=>typeof v==='string'&&/^\d{1,12}$/.test(v);
  if(typeof indexSnapshotId!=='string'||!uuid.test(indexSnapshotId)||typeof documentId!=='string'||!documentId.startsWith(indexSnapshotId+':')||!/^\d{1,8}$/.test(documentId.slice(indexSnapshotId.length+1))) fail('INVALID_QUERY','Supply an index snapshot and its document reference.',400);
  const j=store.job(indexSnapshotId),file=path.resolve(dir,indexSnapshotId+'.json');
  if(!j||j.state!=='complete'||j.filters?.report!=='patient-documents'||j.filters.action!=='index'||typeof j.result?.source_file!=='string') fail('NO_SNAPSHOT','No completed document index matched.',404);
  let b;try{const saved=await documentFile(dir,indexSnapshotId,j.result.source_file);if((await stat(saved)).size>16*1024*1024)fail('SOURCE_TOO_LARGE','Document index exceeds the supported evidence size.',422);b=await readFile(saved);}catch(e){if(e instanceof ReportError)throw e;fail('SOURCE_UNAVAILABLE','The saved document index could not be read.',404);}
  if(b.length>16*1024*1024)fail('SOURCE_TOO_LARGE','Document index exceeds the supported evidence size.',422);
  if(hash(b)!==j.result.sha256) fail('SOURCE_CHANGED','Document index evidence failed its hash check.');
  let d;try{d=JSON.parse(b);}catch{fail('SOURCE_CHANGED','Document index is not valid saved JSON.');}
  if(!obj(d)||d.action!=='index'||j.result.action!==undefined&&j.result.action!=='index'||d.identity_verified!==true||!obj(d.identity)||d.identity.verified_in_chart_header!==true||typeof d.identity.name!=='string'||!d.identity.name.trim()||!patid(d.identity.patid)||d.identity.episode_scope!=='All Episodes'||!Array.isArray(d.entries)) fail('SNAPSHOT_TYPE_MISMATCH','A verified All Episodes document index is required.',422);
  if(j.filters.patid!==undefined&&(!patid(j.filters.patid)||canon(j.filters.patid)!==canon(d.identity.patid)))fail('IDENTITY_MISMATCH','The parent index identity differs from its requested patient.');
  if(j.filters.expected_name!==undefined&&(typeof j.filters.expected_name!=='string'||!j.filters.expected_name.trim()||nameKey(j.filters.expected_name)!==nameKey(d.identity.name)))fail('IDENTITY_MISMATCH','The parent index identity differs from its requested name.');
  if(!savedChartIdentityMatches(d.identity,d.identity)||j.result.identity_verified!==undefined&&j.result.identity_verified!==true||j.result.identity!=null&&!savedChartIdentityMatches(j.result.identity,d.identity))fail('IDENTITY_MISMATCH','The parent index contains contradictory patient or episode evidence.');
  const ids=new Set(),groups=new Map();let entry;
  for(const e of d.entries){
    const cells=e?.source?.cells;
    if(!obj(e)||typeof e.document_id!=='string'||!e.document_id.startsWith(indexSnapshotId+':')||!/^\d{1,8}$/.test(e.document_id.slice(indexSnapshotId.length+1))||ids.has(e.document_id)||!cats.includes(e.category)||!Array.isArray(cells)||cells.length!==6||cells.some(s=>typeof s!=='string')||!cells[0]||e.document_type!==cells[0]||e.metadata_fingerprint!==fingerprint(e.category,cells))fail('SOURCE_CHANGED','Document references or metadata do not match the saved source rows.');
    ids.add(e.document_id);groups.set(e.metadata_fingerprint,(groups.get(e.metadata_fingerprint)||0)+1);if(e.document_id===documentId)entry=e;
  }
  if(!entry) fail('DOCUMENT_NOT_FOUND','The document reference does not identify one index row.',404);
  if(groups.get(entry.metadata_fingerprint)!==1) fail('DOCUMENT_AMBIGUOUS','Multiple source rows share this document metadata. A stable source identifier or verified printout is required.');
  return {identity:d.identity,entry,source:{snapshot_id:indexSnapshotId,source_file:file,sha256:j.result.sha256,generated_at:d.generated_at}};
}

export async function verifyDocumentSource(store,dir,source,identity,entry){
 const live=await resolveDocument(store,dir,source.snapshot_id,entry.document_id);
 if(live.source.sha256!==source.sha256||live.source.source_file!==source.source_file||JSON.stringify(live.entry)!==JSON.stringify(entry))fail('SOURCE_CHANGED','The original document index changed before preview acceptance.');
 if(!savedChartIdentityMatches(live.identity,identity))fail('IDENTITY_MISMATCH','The original document index no longer matches the chart patient or episode.');
}

const rowSelector='tr:not([role]),[role="row"]';
const grid = panel => panel.evaluate((p,selector)=>{
  const visible=e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse'].includes(getComputedStyle(e).visibility);
  // Preserve raw DOM indices: CSS :visible and accessible visibility do not select
  // the same rows when a laid-out row has an aria-hidden ancestor.
  const all=[...p.querySelectorAll(selector)].map((r,index)=>({r,index})).filter(({r})=>visible(r));
  const rows=all.map(({r,index})=>({index,cells:[...r.querySelectorAll('td:not([role]),[role="cell"]')].filter(visible).map(c=>c.textContent.trim())})).filter(r=>r.cells.length);
  const m=p.innerText.match(/(\d+)\s+of\s+(\d+)\s+rows/),prime_busy=[...p.querySelectorAll('.p-datatable-loading-overlay,.p-datatable-loading-icon')].some(visible),busy=prime_busy||p.getAttribute('aria-busy')==='true'||[...p.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible);
  return {rows,selected:all.filter(({r})=>r.getAttribute('aria-selected')==='true').map(({index})=>index),aria:all.filter(({r})=>r.hasAttribute('aria-selected')).map(({r,index})=>({index,value:r.getAttribute('aria-selected')})),highlighted:all.filter(({r})=>r.matches('.p-selectable-row.p-highlight')).map(({index})=>index),total:m?+m[2]:null,busy,prime_busy,sig:JSON.stringify([rows,m?.[0]])};
},rowSelector);

const previewShape=root=>{
  const state={elements_scanned:0,open_shadow_roots:0,iframe_count:0,assigned_slot_count:0,native_text_length:root.textContent?.length||0,native_inner_text_length:root.innerText?.length||0,shadow_text_length:0,aria_label_count:0,aria_label_characters:0,limit_reached:false,shadow_hosts:[],frames:[]},seen=new WeakSet();
  const visible=e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse'].includes(getComputedStyle(e).visibility);
  const walk=(node,depth=0)=>{
    if(seen.has(node))return;seen.add(node);
    if(depth>32||state.elements_scanned>=4000){state.limit_reached=true;return;}
    if(node.nodeType===1){
      state.elements_scanned++;const label=node.getAttribute('aria-label');if(label){state.aria_label_count++;state.aria_label_characters+=label.length;}
      if(node.shadowRoot){
        if(state.open_shadow_roots>=50){state.limit_reached=true;return;}
        state.open_shadow_roots++;const length=node.shadowRoot.textContent?.length||0;state.shadow_text_length+=length;
        if(state.shadow_hosts.length<8)state.shadow_hosts.push({tag:node.tagName.includes('-')?'CUSTOM_ELEMENT':['DIV','SPAN','SECTION'].includes(node.tagName)?node.tagName:'OTHER',depth,visible:visible(node),light_children:node.children.length,shadow_children:node.shadowRoot.children.length,shadow_text_length:length});
        walk(node.shadowRoot,depth+1);
      }
      if(node.tagName==='SLOT'&&node.assignedNodes().length){state.assigned_slot_count++;for(const child of node.assignedNodes({flatten:true}))walk(child,depth+1);}
      if(node.tagName==='IFRAME'){
        state.iframe_count++;if(state.frames.length>=8){state.limit_reached=true;return;}
        let doc=null,origin='inaccessible';try{doc=node.contentDocument;if(doc)origin=/^about:(?:blank|srcdoc)$/.test(doc.URL)?'inherited':doc.location.origin===root.ownerDocument.location.origin?'same_origin':'other_accessible';else{const url=new URL(node.getAttribute('src')||'about:blank',root.ownerDocument.URL);origin=url.origin===root.ownerDocument.location.origin?'same_origin_unavailable':'cross_origin_or_opaque';}}catch{}
        state.frames.push({document_accessible:!!doc,origin_kind:origin,ready_state:doc?.readyState||null,visible:visible(node),body_present:!!doc?.body,body_text_length:doc?.body?.textContent?.length??null});
        if(doc?.documentElement)walk(doc.documentElement,depth+1);
      }
    }
    for(const child of node.childNodes)walk(child,depth+1);
  };
  walk(root);return state;
};

// Read only the composed subtree of the verified form panel. Shadow stylesheet
// text is not rendered content, and light children replaced by a shadow root must
// not be appended a second time. Frames remain unsupported source boundaries.
export const readPreview=root=>{
  const meta={scope:'verified_form_tabpanel',method:'native_inner_text',elements_scanned:0,nodes_scanned:0,open_shadow_roots:0,assigned_slots:0,skipped_hidden_elements:0,excluded_noncontent_elements:0,action_elements_excluded_from_body:0,iframe_count:0,limit_exceeded:null,native_controls_total:0,native_controls_truncated:false,native_controls:[]};
  const seen=new WeakSet(),textByNode=new WeakMap(),items=[],itemStack=[],body=[];
  let busy=false,editable=false,readonly=0,chars=0;
  const exceeded=kind=>{meta.limit_exceeded??=kind;return '';};
  const controlShape=node=>{
    meta.native_controls_total++;if(meta.native_controls.length>=24){meta.native_controls_truncated=true;return;}
    const knownClasses=new Set(['pdfViewer','pdfViewerContainer','pdf-viewer','pdf-toolbar','pdf-page','textLayer','page','viewer','ng2-pdf-viewer-container','k-pdf-viewer','k-pdf-viewer-canvas','k-pdf-viewer-toolbar','k-toolbar','k-numerictextbox','p-toolbar','e-pdfviewer','e-pv-toolbar','page-number']);
    const roles=['button','spinbutton','textbox','combobox','checkbox','radio','slider','link','document','toolbar','navigation','tabpanel'];
    const role=e=>{const r=e.getAttribute('role');return r===null?null:roles.includes(r)?r:'other';};
    const tag=e=>['INPUT','SELECT','TEXTAREA','BUTTON','A','DIV','SPAN','SECTION','NAV'].includes(e.tagName)?e.tagName:e.tagName.includes('-')?'CUSTOM_ELEMENT':'OTHER';
    const rootOfNode=node.getRootNode(),ids=node.getAttribute('aria-labelledby');
    const name=(node.getAttribute('aria-label')||(ids?ids.split(/\s+/).slice(0,8).map(id=>rootOfNode.getElementById?.(id)?.textContent||'').join(' '):'')||[...(node.labels||[])].slice(0,4).map(e=>e.textContent).join(' ')||node.getAttribute('title')||(['BUTTON','A'].includes(node.tagName)?node.textContent:'')).replace(/\s+/g,' ').trim().toLowerCase();
    const nameClass=/^(?:(?:current )?page(?: number)?|page \d{1,5} (?:of|\/) \d{1,5})$/.test(name)?'page':/^(?:previous|prev|next|first|last) page$/.test(name)?name.replace('prev ','previous ').replace(' ','_'):/^rotate (?:clockwise|counterclockwise|counter-clockwise|left|right)$/.test(name)?'rotate':/^zoom (?:in|out)$/.test(name)?'zoom':name?'other':'none';
    const integer=value=>{const s=value==null?'':String(value).trim(),valid=/^\d{1,5}$/.test(s);return {present:!!s,valid_unsigned_integer:valid,value:valid?Number(s):null};};
    const ancestry=[];let documentDepth=null,toolbarDepth=null;
    for(let e=node,depth=0;e&&depth<12;e=e.parentElement||e.getRootNode().host,depth++){
      const r=role(e),classes=[...e.classList].filter(c=>knownClasses.has(c));if(r==='document'&&documentDepth===null)documentDepth=depth;if(r==='toolbar'&&toolbarDepth===null)toolbarDepth=depth;
      if(depth<8)ancestry.push({depth,tag:tag(e),role:r,known_viewer_classes:classes.slice(0,8),known_viewer_tag:['KENDO-PDFVIEWER','KENDO-TOOLBAR','PDF-VIEWER','NG2-PDF-VIEWER','EJS-PDFVIEWER'].includes(e.tagName)?e.tagName:null});if(e===root)break;
    }
    const type=typeof node.type==='string'?node.type:node.getAttribute('type'),types=['text','number','button','submit','reset','checkbox','radio','range','date','hidden','search','email','tel','url','file','password','time','datetime-local','month','week','color','image'];
    const out={tag:tag(node),type:type===null?null:types.includes(type.toLowerCase())?type.toLowerCase():'other',role:role(node),disabled:!!node.disabled,aria_disabled:node.getAttribute('aria-disabled')==='true',read_only:!!node.readOnly,is_content_editable:!!node.isContentEditable,name_class:nameClass,nearest_document_depth:documentDepth,nearest_toolbar_depth:toolbarDepth,ancestry};
    if(nameClass==='page'){
      out.page_numbers={value:integer(node.value),min:integer(node.getAttribute('min')),max:integer(node.getAttribute('max')),aria_now:integer(node.getAttribute('aria-valuenow')),aria_min:integer(node.getAttribute('aria-valuemin')),aria_max:integer(node.getAttribute('aria-valuemax'))};
      out.adjacent_page_totals=[...(node.parentElement?.childNodes||[])].slice(0,16).map(e=>(e.textContent||'').trim()).filter(s=>s.length<=32).map(s=>s.match(/^(?:of|\/)\s*(\d{1,5})$/i)?.[1]).filter(Boolean).slice(0,3).map(Number);
    }
    meta.native_controls.push(out);
  };
  for(let e=root,n=0;e&&n<64;e=e.parentElement||e.getRootNode().host,n++)if(e.getAttribute('aria-busy')==='true')busy=true;
  const walk=(node,depth=0,action=false,inheritedBusy=false)=>{
    if(meta.limit_exceeded||seen.has(node))return '';seen.add(node);
    if(depth>48)return exceeded('depth');if(++meta.nodes_scanned>12000)return exceeded('nodes');
    if(node.nodeType===3){
      const parent=node.assignedSlot||node.parentElement||node.getRootNode().host,style=parent?getComputedStyle(parent):null;
      if(style&&['hidden','collapse'].includes(style.visibility))return '';
      let text=node.nodeValue||'';const white=style?.whiteSpace||'normal';
      if(['normal','nowrap','pre-line'].includes(white))text=white==='pre-line'?text.replace(/[\t\f ]+/g,' '):text.replace(/[\t\r\n\f ]+/g,' ');
      chars+=text.length;if(chars>200000)return exceeded('rendered_text');if(!action)body.push(text);return text;
    }
    if(node.nodeType!==1&&node.nodeType!==11)return '';
    let style=null,item=null;
    if(node.nodeType===1){
      if(++meta.elements_scanned>4000)return exceeded('elements');
      if(['SCRIPT','STYLE','TEMPLATE','NOSCRIPT','LINK','META'].includes(node.tagName)){meta.excluded_noncontent_elements++;return '';}
      style=getComputedStyle(node);
      if(node.hidden||node.getAttribute('aria-hidden')==='true'||style.display==='none'||style.contentVisibility==='hidden'||(!node.getClientRects().length&&style.display!=='contents')){meta.skipped_hidden_elements++;return '';}
      // visibility can be overridden by descendants; suppress this element's own
      // text/control state but still visit children that become visible again.
      const ownVisible=!['hidden','collapse'].includes(style.visibility);if(!ownVisible)meta.skipped_hidden_elements++;
      if(node.tagName==='IFRAME'||node.tagName==='FRAME'){if(ownVisible)meta.iframe_count++;return '';}
      inheritedBusy=inheritedBusy||node.getAttribute('aria-busy')==='true';
      if(node.matches('button,[role="button"],a[href],[role="link"],nav,[role="navigation"]')){action=true;meta.action_elements_excluded_from_body++;}
      if(ownVisible){
        if(node.matches('input,select,textarea,button,a[href],[role="button"],[role="spinbutton"],[role="textbox"],[role="combobox"],[contenteditable]')||(node===root&&node.isContentEditable))controlShape(node);
        if(inheritedBusy||node.getAttribute('role')==='progressbar'||node.tagName==='PROGRESS')busy=true;
        if(node.isContentEditable)editable=true;
        if(node.matches('input,select,textarea')){if(node.disabled||node.readOnly)readonly++;else editable=true;}
      }
      if(node.tagName==='BR'){if(ownVisible&&!action)body.push('\n');return ownVisible?'\n':'';}
      if(node.tagName==='LI'){if(itemStack.length)itemStack.at(-1).nested=true;item={node,nested:false};items.push(item);itemStack.push(item);}
    }
    let children=node.childNodes;
    if(node.shadowRoot){if(++meta.open_shadow_roots>50)return exceeded('shadow_roots');children=node.shadowRoot.childNodes;}
    else if(node.nodeType===1&&node.tagName==='SLOT'&&node.assignedNodes().length){meta.assigned_slots++;children=node.assignedNodes({flatten:true});}
    const block=style&&/^(?:block|flow-root|list-item|flex|grid|table|table-row|table-row-group|table-header-group|table-footer-group)$/.test(style.display);
    if(block&&!action)body.push('\n');
    let text='';for(const child of children){text+=walk(child,depth+1,action,inheritedBusy);if(meta.limit_exceeded)break;}
    textByNode.set(node,text);if(item)itemStack.pop();
    if(style?.display==='table-cell'){if(!action)body.push('\t');return text+'\t';}
    if(block&&!action)body.push('\n');return block?'\n'+text+'\n':text;
  };
  let text=walk(root);
  const composed=meta.open_shadow_roots>0||meta.assigned_slots>0||meta.skipped_hidden_elements>0;
  if(composed){meta.method='rendered_composed_dom';text=text.replace(/[\t ]*\n[\t ]*/g,'\n').replace(/\n{3,}/g,'\n\n').trim();}
  else if(!meta.limit_exceeded)text=root.innerText;
  const fields=items.filter(i=>!i.nested).map(i=>(composed?textByNode.get(i.node)||'':i.node.innerText).trim()).filter(s=>/^[^:\n]{1,100}:\s*\S/.test(s)).map(s=>({label:s.slice(0,s.indexOf(':')).trim(),value:s.slice(s.indexOf(':')+1).trim()}));
  return {busy,editable,readonly_controls:readonly,text,body_text:body.join('').replace(/[\t ]*\n[\t ]*/g,'\n').replace(/\n{3,}/g,'\n\n').trim(),fields,extraction:meta};
};

async function diagnostics(panel,viewer,index,phase,clicked,sourceMatches,title) {
  // Never include cell text, row IDs, titles, arbitrary data attributes or preview
  // content. Classes are restricted to known framework/selection tokens.
  const state=await panel.evaluate((p,{selector,index})=>{
    const known=new Set(['p-selectable-row','p-highlight','p-datatable-row','p-row-odd','p-row-even','p-disabled','p-focus','ui-state-highlight','ui-state-active','ui-state-disabled','ui-widget-content','ng-star-inserted','selected','active','disabled']);
    const attr=(e,k,values)=>{const v=e.getAttribute(k);return v===null?null:values.includes(v)?v:'other';};
    const all=[...p.querySelectorAll(selector)],describe=(e,i)=>{
      const classes=[...e.classList],tag=e.tagName;
      return {index:i,tag:['TR','TD','DIV','SPAN','TABLE','TBODY','THEAD'].includes(tag)?tag:'other',role:attr(e,'role',['row','cell','gridcell','columnheader','rowheader']),aria_selected:attr(e,'aria-selected',['true','false']),aria_hidden:attr(e,'aria-hidden',['true','false']),aria_disabled:attr(e,'aria-disabled',['true','false']),tabindex:attr(e,'tabindex',['-1','0','1']),hidden:e.hidden,hidden_ancestor:!!e.closest('[hidden],[aria-hidden="true"]'),has_layout:!!e.getClientRects().length,css_visibility:getComputedStyle(e).visibility,cell_count:e.querySelectorAll('td:not([role]),[role="cell"]').length,classes:classes.filter(c=>known.has(c)).slice(0,12),class_count:classes.length,unlisted_class_count:classes.filter(c=>!known.has(c)).length};
    };
    const indices=[...new Set([index,...all.map((_,i)=>i)])].filter(i=>i>=0&&i<all.length).slice(0,25);
    return {row_count:all.length,aria_selected_count:all.filter(r=>r.getAttribute('aria-selected')==='true').length,rows_returned:indices.length,rows_truncated:all.length>indices.length,clicked_row:all[index]?describe(all[index],index):null,rows:indices.map(i=>describe(all[i],i)),controls:['Open','Open Record','New Record'].map(name=>{const buttons=[...p.querySelectorAll('button')].filter(b=>(b.getAttribute('aria-label')||b.textContent).trim()===name);return {name,count:buttons.length,states:buttons.slice(0,3).map(b=>({disabled:b.disabled,aria_disabled:b.getAttribute('aria-disabled')==='true'}))};})};
  },{selector:rowSelector,index},{timeout:1000}).catch(()=>({unavailable:true}));
  const controls=await viewer.evaluate((v,title)=>({tabpanel_count:v.querySelectorAll('[role="tabpanel"]').length,tabpanel_name_shapes:[...v.querySelectorAll('[role="tabpanel"]')].slice(0,5).map(e=>{
    const label=e.getAttribute('aria-label'),ids=e.getAttribute('aria-labelledby'),name=(label??(ids?ids.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' '):'')).replace(/\s+/g,' ').trim();
    const prefix=name.startsWith(title),suffix=prefix?Array.from(name.slice(title.length)):[];
    return {name_source:label!==null?'aria-label':ids?'aria-labelledby':'none',derived_name_length:name.length,expected_title_prefix:prefix,expected_pattern_matches:prefix&&suffix.every(c=>/\s|[\uE000-\uF8FF]/.test(c)),suffix_characters:prefix?suffix.length:null,suffix_whitespace:prefix?suffix.filter(c=>/\s/.test(c)).length:null,suffix_pua_codes:prefix?suffix.filter(c=>/[\uE000-\uF8FF]/.test(c)).slice(0,8).map(c=>c.charCodeAt(0)):null,suffix_other_characters:prefix?suffix.filter(c=>!/[\s\uE000-\uF8FF]/.test(c)).length:null};
  }),progressbar_count:v.querySelectorAll('[role="progressbar"],progress').length,visible_progressbar_count:[...v.querySelectorAll('[role="progressbar"],progress')].filter(e=>!!e.getClientRects().length&&!e.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse'].includes(getComputedStyle(e).visibility)).length,controls:['Open Record','Close All','Print'].map(name=>{
    const matches=[...v.querySelectorAll('button')].filter(b=>(b.getAttribute('aria-label')||b.textContent).trim()===name);
    return {name,count:matches.length,states:matches.slice(0,3).map(b=>({disabled:b.disabled,aria_disabled:b.getAttribute('aria-disabled')==='true',visible:!!b.getClientRects().length&&!b.closest('[hidden],[aria-hidden="true"]')}))};
  })}),title,{timeout:1000}).catch(()=>({unavailable:true}));
  const escaped=title.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),content=viewer.getByRole('tabpanel',{name:new RegExp(`^${escaped}(?:\\s*[\\uE000-\\uF8FF]*)?$`)});
  const shape=await content.count()===1?await content.evaluate(previewShape,undefined,{timeout:1000}).catch(()=>({unavailable:true})):null;
  return {phase,click_completed:clicked,expected_row_index:index,preclick_source_matches:sourceMatches,grid:state,viewer:controls,content_dom_shape:shape};
}

async function settled(panel,before,opt) {
  const start=Date.now();let last,since=start,sawBusy=false,sawPrime=false;
  for(;;){
    const s=await grid(panel),now=Date.now();
    if(s.prime_busy)sawPrime=true;
    if(s.busy){sawBusy=true;since=now;}else if(s.sig!==last)since=now;
    if(!s.busy&&now-since>=opt.settleMs&&(before===undefined||s.sig!==before||sawBusy)&&(sawPrime||now-start>=opt.initialMs)) return s;
    if(now-start>=opt.timeout) fail('DOCUMENT_SOURCE_UNREADY','Document grid did not settle after navigation.');
    last=s.sig;await pause(opt.pollMs);
  }
}

export async function captureDetail(p,identity,entry,update=()=>{},options={}) {
  const opt={timeout:15000,settleMs:300,initialMs:1250,pollMs:100,maxPages:100,...options};
  if(!cats.includes(entry.category)||!Array.isArray(entry.source?.cells)||entry.source.cells.length!==6||entry.metadata_fingerprint!==fingerprint(entry.category,entry.source.cells)) fail('SOURCE_CHANGED','Verified source metadata is required.');
  if(!savedChartIdentityMatches(identity,identity))fail('IDENTITY_MISMATCH','The pinned chart contains contradictory patient evidence.');
  const initial=await verifyChartContext(p,identity,{requiredSelection:opt.requiredSelection});
  let selectedSeen=initial.selected;
  const check=async()=>{const state=await verifyChartContext(p,identity,{requiredSelection:selectedSeen,episodeValue:initial.episodeValue});selectedSeen||=state.selected;};
  const anchor=p.getByRole('button',{name:'Console Widget Viewer Undock Widget',exact:true});
  if(await anchor.count()!==1) fail('DOCUMENT_PREVIEW_UNSUPPORTED','One verified Console Widget Viewer is required.',422);
  // The nearest observed widget containing these three controls excludes the category grid.
  const viewer=anchor.locator('xpath=ancestor::*[.//button[normalize-space(.)="Open Record"] and .//button[normalize-space(.)="Close All"] and .//button[normalize-space(.)="Print"]][1]');
  const previews=viewer.getByRole('tabpanel',{includeHidden:true});
  if(await viewer.count()!==1||await previews.count()) fail('UNEXPECTED_PREVIEW','An existing or unsupported document preview is open. Nothing was closed.');
  update('Locating the exact saved document metadata');
  await p.getByRole('main').getByRole('tab',{name:entry.category,exact:true}).click();
  const panel=p.getByRole('tabpanel',{name:entry.category,exact:true});await panel.waitFor({state:'visible'});
  const clear=panel.getByRole('button',{name:'Clear Filters',exact:true});if(await clear.isVisible())await clear.click();
  let current=await settled(panel,undefined,opt);
  const first=panel.getByRole('button',{name:'Go to first page',exact:true});
  if(await first.isEnabled()){await first.click();current=await settled(panel,current.sig,opt);}
  let found,seen=0,total=current.total,exhausted=false;const signatures=new Set();
  for(let page=0;page<opt.maxPages;page++){
    await check();
    if(current.total===null||current.total!==total||signatures.has(current.sig)||current.rows.some(r=>r.cells.length!==6)) fail('DOCUMENT_SOURCE_CHANGED','Document grid totals, rows or pagination could not be verified.');
    signatures.add(current.sig);seen+=current.rows.length;
    for(const row of current.rows)if(fingerprint(entry.category,row.cells)===entry.metadata_fingerprint){if(found)fail('DOCUMENT_AMBIGUOUS','Multiple live rows share the selected document metadata.');found={page,sig:current.sig,index:row.index};}
    const next=panel.getByRole('button',{name:'Go to next page',exact:true});
    if(await next.isDisabled()){exhausted=true;break;}
    await next.click();current=await settled(panel,current.sig,opt);
  }
  if(!exhausted||seen!==total) fail('DOCUMENT_SOURCE_INCOMPLETE','All category pages must be verified before selecting a document.');
  if(!found) fail('DOCUMENT_NOT_FOUND','The saved document metadata is no longer present in the live category.',404);
  if(await first.isEnabled()){await first.click();current=await settled(panel,current.sig,opt);}
  for(let page=0;page<found.page;page++){await panel.getByRole('button',{name:'Go to next page',exact:true}).click();current=await settled(panel,current.sig,opt);}
  await check();
  if(current.sig!==found.sig) fail('DOCUMENT_SOURCE_CHANGED','Document rows changed before selection.');
  if(await previews.count()) fail('UNEXPECTED_PREVIEW','A document preview appeared before source selection.');
  const row=panel.locator(rowSelector).nth(found.index);let phase='before_click',clicked=false,sourceMatches=false,selectionMode=null;
  const previewState={content_count:null,content_visible:null,print_enabled:null,progressbar_count:null,ready:false,reason:'selection_not_verified',data_length:null,data_busy:null,data_editable:null,readonly_control_count:null,content_state:null};
  try {
  const clickedCells=await row.evaluate(r=>[...r.querySelectorAll('td:not([role]),[role="cell"]')].filter(c=>!!c.getClientRects().length&&!c.closest('[hidden],[aria-hidden="true"]')&&!['hidden','collapse'].includes(getComputedStyle(c).visibility)).map(c=>c.textContent.trim()));
  sourceMatches=fingerprint(entry.category,clickedCells)===entry.metadata_fingerprint;
  if(!sourceMatches)fail('DOCUMENT_SOURCE_CHANGED','The click target does not match the verified source row.');
  const before=await grid(panel);
  if(before.busy||before.sig!==found.sig||before.total!==total)fail('DOCUMENT_SOURCE_CHANGED','Document rows changed before the click.');
  if(before.selected.includes(found.index)||before.highlighted.includes(found.index))fail('DOCUMENT_SELECTION_UNVERIFIED','The source row was already selected; a fresh selection transition could not be verified.',422);
  await opt.acceptCapture?.();
  await check();
  const frameNavigations=new Map(),noteFrame=frame=>{
    if(frame.parentFrame()!==p.mainFrame())return;
    const urls=frameNavigations.get(frame)??[];
    if(urls.length<4)urls.push(frame.url());
    frameNavigations.set(frame,urls);
  };
  p.on('framenavigated',noteFrame);
  let allowedEmbed,allowedControl,previewElement,retainPreview=false;
  const staged=new Map(),written=[];
  const stage=(file,bytes)=>staged.set(file,bytes);
  try{
  await row.click();clicked=true;phase='awaiting_selection';
  const selected=async(required=true)=>{
    await check();
    if(await panel.count()!==1||!await panel.isVisible())fail('DOCUMENT_SOURCE_CHANGED','The selected source category changed.');
    const s=await grid(panel),r=s.rows.find(r=>r.index===found.index);
    if(s.busy||s.total!==total||s.sig!==found.sig||!r||fingerprint(entry.category,r.cells)!==entry.metadata_fingerprint) fail('DOCUMENT_SOURCE_CHANGED','The selected source row changed.');
    const highlightsMatch=s.highlighted.length===0||(s.highlighted.length===1&&s.highlighted[0]===found.index);
    const ariaValid=s.aria.every(r=>r.value==='true'||r.value==='false');
    let mode=null;
    if(ariaValid&&highlightsMatch&&s.selected.length===1&&s.selected[0]===found.index)mode='aria-selected';
    // PCNX can retain one prior row highlight after closing its preview. Require
    // a fresh transition to this different row; never override ARIA or ambiguity.
    else if(!before.aria.length&&before.highlighted.length<=1&&!before.highlighted.includes(found.index)&&!s.aria.length&&s.highlighted.length===1&&s.highlighted[0]===found.index)mode='pcnx-highlight';
    const verified=mode!==null;
    if(verified&&selectionMode&&selectionMode!==mode)fail('DOCUMENT_SELECTION_UNVERIFIED','The source selection mode changed during preview verification.',422);
    if(verified)selectionMode=mode;
    if(required&&!verified)fail('DOCUMENT_SELECTION_UNVERIFIED','The UI did not explicitly confirm one selected source row.',422);
    return verified;
  };
  const title=entry.document_type.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),content=viewer.getByRole('tabpanel',{name:new RegExp(`^${title}(?:\\s*[\\uE000-\\uF8FF]*)?$`)});
  const start=Date.now();let last,since=start,data,selectionSeen=false,paged=null,images=null,embedded=null,imageLast=null,imageSince=start;
  const verifySurface=()=>opt.acceptCapture?.({allowedEmbed,allowedControl});
  const print=viewer.getByRole('button',{name:'Print',exact:true});
  const ready=async()=>await anchor.count()===1&&await viewer.count()===1&&await previews.count()===1&&await content.count()===1&&await content.isVisible()&&await print.count()===1&&await print.isEnabled()&&await viewer.getByRole('progressbar').count()===0;
  const pinPreview=async()=>{previewElement??=await content.elementHandle({timeout:1000});};
  const verifyPreview=async()=>{
    await selected();
    if(!await ready()||!previewElement||!await content.evaluate((e,expected)=>e===expected&&e.isConnected,previewElement,{timeout:1000}).catch(()=>false))fail('DOCUMENT_SOURCE_CHANGED','The exact selected preview changed or stopped being ready.');
    await check();
  };
  const verifyVisual=async(isEmbedded=false,checkSurface=true)=>{
    if(checkSurface)await verifySurface();
    await verifyPreview();const x=await previewElement.evaluate(readPreview);
    if(x.busy||x.editable||x.readonly_controls||x.extraction.limit_exceeded||x.extraction.iframe_count!==(isEmbedded?1:0)||isEmbedded&&x.extraction.native_controls_total||!['empty','title_only'].includes(contentState(x.body_text,entry.document_type)))fail('DOCUMENT_SOURCE_CHANGED','The visual preview changed its read-only content state.');
    if(isEmbedded&&!await content.locator('iframe,frame').evaluate((e,expected)=>e===expected&&e.isConnected,allowedEmbed,{timeout:1000}).catch(()=>false))fail('DOCUMENT_SOURCE_CHANGED','The original embedded preview frame was replaced.');
  };
  const captureVisual=async()=>{await pinPreview();return captureImages(content,()=>verifyVisual(),opt.image_dir,opt.image_id,stage);};
  update('Reading the source document preview without opening an editable record');
  for(;;){
    if(!await selected(false)){
      if(selectionSeen||Date.now()-start>=opt.timeout)fail('DOCUMENT_SELECTION_UNVERIFIED','The UI did not explicitly confirm one selected source row.',422);
      await pause(opt.pollMs);continue;
    }
    selectionSeen=true;phase='awaiting_preview';
    previewState.content_count=await content.count();previewState.content_visible=previewState.content_count===1&&await content.isVisible();previewState.print_enabled=await viewer.getByRole('button',{name:'Print',exact:true}).isEnabled();previewState.progressbar_count=await viewer.getByRole('progressbar').count();
    const readyNow=previewState.content_count===1&&previewState.content_visible&&previewState.print_enabled&&previewState.progressbar_count===0;
    if(readyNow&&await previews.count()!==1)fail('DOCUMENT_SOURCE_CHANGED','More than one preview appeared for the selected source.');
    previewState.ready=readyNow;previewState.reason=previewState.content_count!==1?'matching_content_count':!previewState.content_visible?'content_hidden':!previewState.print_enabled?'print_disabled':previewState.progressbar_count?'progressbar_present':'reading_content';
    if(readyNow){
      data=await content.evaluate(readPreview);
      Object.assign(previewState,{data_length:data.text.length,data_body_length:data.body_text.length,data_busy:data.busy,data_editable:data.editable,readonly_control_count:data.readonly_controls,content_state:contentState(data.body_text,entry.document_type),source_extraction:data.extraction});
      if(data.extraction.limit_exceeded)fail(data.extraction.limit_exceeded==='rendered_text'?'DOCUMENT_TOO_LARGE':'DOCUMENT_PREVIEW_STRUCTURE_UNSUPPORTED','The preview exceeded a bounded rendered-content traversal limit; no partial text was accepted.',422);
      if(data.extraction.iframe_count){
        await pinPreview();
        const frames=content.locator('iframe,frame');
        if(await frames.count()===1)allowedEmbed=await frames.elementHandle();
        try{embedded=await captureEmbeddedPdf({content,verify:()=>verifyVisual(true),dir:opt.image_dir,id:opt.image_id,frameNavigations,stage});}
        catch(e){e.preserve_viewer=true;throw e;}
        if(embedded.rendered_images)images=embedded.rendered_images;break;
      }
      if(data.editable){
        await pinPreview();
        const counter=content.getByRole('spinbutton',{name:'Page',exact:true});
        if(await counter.count()===1)allowedControl=await counter.elementHandle();
        paged=await capturePagedPreview({content,verify:async()=>{await verifySurface();await verifyPreview();},isReady:ready,inspect:locator=>locator.evaluate(readPreview),substantive:text=>contentState(text,entry.document_type)==='substantive',initial:data,update,options:opt});
        if(paged)break;
        await opt.acceptCapture?.();
        fail('EDITABLE_DOCUMENT','The selected panel contains editable fields; it was not accepted as a read-only preview.',422);
      }
      await verifySurface();
      if(data.readonly_controls)fail('DOCUMENT_VALUE_UNSUPPORTED','The preview contains visible read-only form controls whose values are not captured by this text reader.',422);
      if(data.text.length>200000) fail('DOCUMENT_TOO_LARGE','The preview exceeds the supported content size.',422);
      const sig=hash(data.text);
      const substantive=previewState.content_state==='substantive';
      if(!data.busy&&substantive){await pinPreview();await verifyPreview();}
      previewState.reason=data.busy?'content_busy':!substantive?'content_'+previewState.content_state:'text_settling';
      if(data.busy||!substantive||sig!==last)since=Date.now();
      if(!data.busy&&substantive&&Date.now()-since>=opt.settleMs){previewState.reason='ready';break;}
      if(!data.busy&&!substantive&&['empty','title_only'].includes(previewState.content_state)&&opt.image_dir&&opt.image_id){
        const sig=await imageSignature(content);if(sig!==imageLast){imageLast=sig;imageSince=Date.now();}
        if(sig&&Date.now()-start>=opt.initialMs&&Date.now()-imageSince>=opt.settleMs){images=await captureVisual();previewState.reason='stable_images_ready';break;}
      }else{imageLast=null;imageSince=Date.now();}
      last=sig;
    }else since=Date.now();
    if(Date.now()-start>=opt.timeout){
      if(readyNow&&!data.busy&&previewState.content_state==='placeholder')fail('DOCUMENT_PREVIEW_PLACEHOLDER','The preview remained a loading or unavailable-content placeholder.',422);
      if(readyNow&&!data.busy&&['empty','title_only'].includes(previewState.content_state)){
        if(await content.locator('img').count()){
          images=await captureVisual();break;
        }
        fail('DOCUMENT_PREVIEW_EMPTY','The preview contained no substantive body text.',422);
      }
      fail('DOCUMENT_PREVIEW_UNSUPPORTED','No fresh, ready, form-specific read-only preview was verified. Use a supported patient-specific printout.',422);
    }
    await pause(opt.pollMs);
  }
  phase='final_verification';
  const verify=async(capture=false)=>{
    if(capture)await verifySurface();
    await verifyPreview();
    if(embedded?.preview_pdf)await verifyEmbeddedPdf(content,()=>verifyVisual(true,capture),embedded.preview_pdf,capture?allowedEmbed:undefined);
    else if(embedded)await verifyWebnow(content,()=>verifyVisual(true,capture),embedded);
    else if(images)await verifyLiveImages(content,()=>verifyVisual(false,capture),images);
    else if(paged){
      if(!(await verifyCapturedPdfPreview({content,source:paged.source_extraction,inspect:locator=>locator.evaluate(readPreview)}))?.verified)fail('DOCUMENT_SOURCE_CHANGED','The final PDF page changed before acceptance.');
    }else{
      const final=await previewElement.evaluate(readPreview);
      if(final.busy||final.editable||final.readonly_controls||final.extraction.iframe_count||final.extraction.limit_exceeded||final.text!==data.text||final.body_text!==data.body_text||JSON.stringify(final.fields)!==JSON.stringify(data.fields))fail('DOCUMENT_SOURCE_CHANGED','The selected preview text changed before acceptance.');
    }
    await verifyPreview();
  };
  await opt.verifySource?.();await verify(true);
  for(const [file,bytes] of staged){
    await mkdir(path.dirname(file),{recursive:true});await writeDocumentEvidence(file,bytes);written.push(file);
  }
  if(written.length){await opt.verifySource?.();await verify(true);}
  const lines=embedded?.lines||(images?[]:paged?.lines||data.text.split(/\r?\n/).map(text=>text.trim()).filter(Boolean).map((text,i)=>({line:i+1,text})));
  if(images){data.extraction={...data.extraction,method:'verified_rendered_image_preview',image_count:images.length,text_state:'unavailable_image_only',readiness_basis:previewState.reason==='stable_images_ready'?'stable_loaded_images':'timeout_checked_images',preview_wait_ms:Date.now()-start};data.fields=[];}
  const captured={identity,document:{document_id:entry.document_id,document_type:entry.document_type,category:entry.category,metadata_fingerprint:entry.metadata_fingerprint,source_record_id:null,source_metadata:entry.source.cells},source_selection_verified:true,selection_evidence:{mode:selectionMode,transition_verified:true,matching_visible_rows:1,preclick_source_verified:true},preview_identity_context_verified:true,source_extraction:embedded?.source_extraction||paged?.source_extraction||data.extraction,lines,...(embedded?.preview_pdf?{preview_pdf:embedded.preview_pdf}:{}),...(images?{rendered_images:images}:{}),fields:embedded?.fields||paged?.fields||data.fields,text_sha256:embedded?.text_sha256||paged?.text_sha256||hash(data.text),generated_at:new Date().toISOString(),changed_clinical_records:false,coverage:{episode_scope:identity.episode_scope,category_pages_verified:signatures.size,category_rows_verified:seen,preview_only:true,full_document_completeness:false,longitudinal_completeness:false,...paged?.coverage,...embedded?.coverage,...(images?{text_available:false,image_preview:true}:{}),limitations:['Content is the displayed Console Widget Viewer preview, not a complete chart or independently verified original document.','Patient identity is verified in the chart header and selection context; the preview may not print a patient ID.','Source selection uses a unique metadata tuple; the UI has not exposed a stable source record ID.',...(embedded?.coverage.limitations||[]),...(images?['Rendered PNG images require visual reading; no OCR text or complete-document claim is provided.']:[])]}};
  await opt.publish?.(captured);
  previewProofs.set(captured,{page:p,handles:[previewElement,allowedEmbed].filter(Boolean),verify});retainPreview=true;
  return captured;
  }catch(e){await Promise.allSettled(written.map(file=>unlink(file)));throw e;}
  finally{p.off('framenavigated',noteFrame);await Promise.allSettled([allowedControl?.dispose(),!retainPreview&&allowedEmbed?.dispose(),!retainPreview&&previewElement?.dispose()]);}
  }catch(e){if(clicked&&(phase==='final_verification'||['IDENTITY_MISMATCH','SCOPE_MISMATCH','DOCUMENT_SOURCE_CHANGED'].includes(e.code)))e.preserve_viewer=true;e.document_diagnostics={...await diagnostics(panel,viewer,found.index,phase,clicked,sourceMatches,entry.document_type),selection_mode:selectionMode,preview:previewState,...(e.document_pdf_diagnostics?{pdf_capture:e.document_pdf_diagnostics}:{}),...(e.document_page_diagnostics?{page_capture:e.document_page_diagnostics}:{})};throw e;}
}
