import {guard,canon,nameKey} from './documents.mjs';
import {ReportError} from './report.mjs';

const clean=v=>typeof v==='string'?v.trim():'';
const absent=v=>!v||/^(?:-+|None|Unknown|N\/A)$/i.test(v);
const iso=s=>{
 const m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);if(!m)return null;
 const d=`${m[3]}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;
 return Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d?d:null;
};
export function parseEpisode(option,index=0){
 const o=typeof option==='string'?{label:option}:option||{},label=clean(o.label),m=label.match(/^Episode\s*#\s*(\d+)\s+Admit\s*:\s*(.*?)\s+Discharge\s*:\s*(.*?)\s+Program\s*:\s*(.*?)\s*$/),issues=[];
 const admit=m?clean(m[2]):'',discharge=m?clean(m[3]):'',provider=m?clean(m[4]):'';
 if(!m)issues.push('unrecognized_episode_label');
 if(m&&!absent(admit)&&!iso(admit))issues.push('unreadable_admission_date');
 if(m&&!absent(discharge)&&!iso(discharge))issues.push('unreadable_discharge_date');
 if(iso(admit)&&iso(discharge)&&iso(admit)>iso(discharge))issues.push('discharge_before_admission');
 return {episode_id:m?canon(m[1]):null,source_episode_id:m?.[1]||null,admission_date:iso(admit),discharge_date:iso(discharge),discharge_state:discharge==='None'?'none_recorded':iso(discharge)?'date_recorded':'unknown',provider:absent(provider)?null:provider,program:null,parsed:!!m&&issues.length===0,issues,source:{control:'Header Episode',option_index:index,label,value:o.value??null,selected:o.selected===true,provider_source_label:m?'Program':null,admission_text:admit||null,discharge_text:discharge||null}};
}
function demographic(cells,label){
 const prefix=`${label}:`,values=cells.filter(s=>s.startsWith(prefix)).map(s=>s.slice(prefix.length).trim()),unique=[...new Set(values)];
 return {value:unique.length===1&&!absent(unique[0])?unique[0]:null,state:unique.length>1?'ambiguous':unique.length&&!absent(unique[0])?'recorded':'unknown',source_label:label,source_values:values};
}
const demographicLabels={dob:'date_of_birth','date of birth':'date_of_birth','birth date':'date_of_birth',age:'age',gender:'gender',sex:'sex'};
// Dec 3 2026 (DEFECT-DOCS-07): own keys only, so a header attribute such as __proto__ or constructor is just an unknown label.
const demographicKey=label=>Object.hasOwn(demographicLabels,label)?demographicLabels[label]:undefined;
const labeledValue=/^(DOB|Date of Birth|Birth Date|Age|Gender|Sex)\s*:\s*(.*)$/i;
function labeledDemographics(cells,semantics){
 const fields=Object.fromEntries([...new Set(Object.values(demographicLabels))].map(k=>[k,[]]));
 const add=(label,value,source)=>{const key=demographicKey(label.toLowerCase().replace(/:$/,'').trim());if(key){const m=clean(value).match(labeledValue);fields[key].push({label,value:m&&demographicKey(m[1].toLowerCase())===key?clean(m[2]):clean(value),source});}};
 for(const [i,text] of cells.entries()){const m=text.match(labeledValue);if(m)add(m[1],m[2],{cell:i,kind:'labeled_cell_text'});}
 for(const [i,cell] of (semantics?.cells||[]).entries())for(const [j,node] of [cell,...(cell.descendants||[])].entries())for(const [attr,text] of Object.entries(node.attributes||{})){
  const label=clean(text).replace(/:$/,'').trim(),m=clean(text).match(labeledValue);
  if(demographicKey(label.toLowerCase()))add(label,node.text,{cell:i,descendant:j?j-1:null,attribute:attr});else if(m)add(m[1],m[2],{cell:i,descendant:j?j-1:null,attribute:attr});
 }
 return Object.fromEntries(Object.entries(fields).map(([key,source_values])=>{
  const values=source_values.map(s=>absent(s.value)?null:key==='date_of_birth'?iso(s.value):key==='age'?/^\d{1,3}$/.test(s.value)?Number(s.value):null:s.value),unique=[...new Set(values)],unreadable=source_values.some((s,i)=>!absent(s.value)&&values[i]===null);
  return [key,{value:unique.length===1&&!unreadable?unique[0]:null,state:unique.length>1?'ambiguous':unreadable?'unreadable':unique.length&&unique[0]!==null?'recorded':'unknown',source_values}];
 }));
}
// Dec 3 2026 (DEFECT-DOCS-04): false exactly for the header_semantics shapes that made labeledDemographics throw (cells truthy
// but not an array; a null cell; descendants truthy but neither an array nor a string; a null descendant). readHeaderSemantics
// never returns these; parseProfile then ignores the semantics and returns needs_review ('unreadable_header_semantics').
export function headerSemanticsReadable(s){
 const cells=s?.cells;if(!cells)return true;if(!Array.isArray(cells))return false;
 for(const cell of cells){if(cell==null)return false;const d=cell.descendants;if(!d||typeof d==='string')continue;if(!Array.isArray(d))return false;for(const n of d)if(n==null)return false;}
 return true;
}
export function readHeaderSemantics(a){
 const limits={cells:40,descendants:120,text:500,attribute:200},truncated={cells:false,descendants:false,text:false,attributes:false},blocked='input,textarea,select,button,[contenteditable="true"],[role="textbox"],[role="searchbox"],[role="combobox"]';
 const parent=e=>e.parentElement||e.getRootNode()?.host,closest=(e,s)=>{for(;e;e=parent(e))if(e.matches(s))return e;return null;},visible=e=>!!e.getClientRects().length&&!closest(e,'[hidden],[aria-hidden="true"]');
 let scope=closest(a,'table,[role="table"]'),kind='nearest_table';
 if(!scope){scope=a;let n=0;while(n<3&&parent(scope)&&!parent(scope).matches('body,html,main,[role="main"]')){scope=parent(scope);n++;}kind=`ancestor_${n}`;}
 const clip=(s,n,key)=>{if(s.length>n)truncated[key]=true;return s.slice(0,n);};
 const text=e=>{const walker=document.createTreeWalker(e,NodeFilter.SHOW_TEXT),parts=[];let n,size=0;while((n=walker.nextNode()))if(visible(n.parentElement)&&!closest(n.parentElement,blocked)){const t=n.textContent.replace(/\s+/g,' ').trim();if(t){parts.push(t);size+=t.length+1;if(size>limits.text){truncated.text=true;break;}}}return clip(parts.join(' '),limits.text,'text');};
 const attrs=e=>Object.fromEntries(['title','aria-label','data-field'].filter(k=>e.hasAttribute(k)).map(k=>[k,clip(e.getAttribute(k),limits.attribute,'attributes')]));
 let demographic_table_search;
 if(kind!=='nearest_table'){
  const roots=[document],elements=[];let searchTruncated=false;
  search:for(const root of roots)for(const e of root.querySelectorAll('*')){if(elements.length>=5000){searchTruncated=true;break search;}elements.push(e);if(e.shadowRoot){if(roots.length>=100){searchTruncated=true;break search;}roots.push(e.shadowRoot);}}
  const tables=elements.filter(e=>e.matches('table,[role="table"]')),patient=s=>{const m=s.trim().match(/^(.+?)\s*\((\d{1,12})\)\s*$/);return m?m[1].trim().replace(/\s+/g,' ').toUpperCase()+'|'+m[2].replace(/^0+(?=\d)/,''):null;},expected=patient(a.innerText||a.textContent||'');
  const shapes=[],candidates=!searchTruncated&&tables.length<=100&&expected?tables.filter((t,index)=>{
   const shape={table_index:index,visible:visible(t),within_tabpanel:!!closest(t,'[role="tabpanel"]'),nested_table:!!t.querySelector('table,[role="table"]'),nested_body:!!t.querySelector('main,[role="main"],[role="tabpanel"]'),in_shadow_root:!!t.getRootNode()?.host};shapes.push(shape);
   const reject=reason=>{shape.rejected_reason=reason;return false;};
   if(!shape.visible||shape.nested_table||shape.nested_body)return reject('scope_boundary');
   const cells=[...t.querySelectorAll('td,th,[role="cell"],[role="columnheader"]')].filter(e=>visible(e)&&!closest(e,blocked));shape.visible_cells=cells.length;if(cells.length<3||cells.length>20)return reject('cell_count');
   const values=cells.map(e=>(e.innerText||'').replace(/\s+/g,' ').trim()),ids=values.map(patient).filter(Boolean);
   Object.assign(shape,{identity_cells:ids.length,first_cell_identity_present:!!patient(values[0]),first_cell_identity_matches:patient(values[0])===expected,phone_label_present:values.some(s=>s.startsWith('Phone Number:')),preference_label_present:values.some(s=>s.startsWith('Communication Pref.:'))});
   if(shape.within_tabpanel)return reject('scope_boundary');
   if(ids.length!==1||ids[0]!==expected||!shape.first_cell_identity_matches)return reject('identity_anchor');
   if(!shape.phone_label_present||!shape.preference_label_present)return reject('contact_labels');
   return true;
  }):[];
  const role=e=>/^[a-z-]{1,30}$/.test(e.getAttribute('role')||'')?e.getAttribute('role'):null,contacts=[];
  for(const e of elements){if(contacts.length>=12)break;if(!e.matches('td,th,[role="cell"],[role="gridcell"],label,span,div,p')||!visible(e)||closest(e,blocked)||(e.textContent||'').length>500)continue;const s=(e.innerText||e.textContent||'').replace(/\s+/g,' ').trim(),label=['Phone Number:','Communication Pref.:'].find(v=>s.startsWith(v));if(!label)continue;
   const chain=[];for(let n=e;n&&chain.length<6;n=parent(n)){chain.push({tag:n.tagName.toLowerCase(),role:role(n),display:getComputedStyle(n).display,shadow_host:!!n.shadowRoot,in_shadow_root:!!n.getRootNode()?.host});if(n.matches('body,html,main,[role="main"]'))break;}
   contacts.push({label,tag:e.tagName.toLowerCase(),role:role(e),native_table:!!closest(e,'table'),role_table:!!closest(e,'[role="table"]'),role_grid:!!closest(e,'[role="grid"]'),ancestor_chain:chain});
  }
  demographic_table_search={status:searchTruncated?'element_or_shadow_limit_exceeded':tables.length>100?'table_limit_exceeded':!expected?'identity_anchor_unreadable':candidates.length===1?'verified':candidates.length>1?'ambiguous':'not_found',candidate_count:candidates.length,tables_observed:tables.length,table_limit:100,table_shapes:shapes,shadow_roots_observed:roots.length-1,iframe_elements_observed:elements.filter(e=>e.tagName==='IFRAME').length,scanned_elements:elements.length,element_limit:5000,shadow_root_limit:99,search_truncated:searchTruncated,contact_label_shapes:contacts};
  if(candidates.length===1){scope=candidates[0];kind='verified_patient_demographic_table';}
 }
 if(scope.matches('body,html,main,[role="main"]')||scope.querySelector('main,[role="main"],[role="tabpanel"]'))return {available:false,scope:kind,reason:'header_scope_includes_clinical_body',limits,truncated,demographic_table_search,cells:[]};
 let cells=[...scope.querySelectorAll('td:not([role]),th:not([role]),[role="cell"],[role="columnheader"]')].filter(e=>visible(e)&&!closest(e,blocked));
 if(!cells.length)cells=[scope];if(cells.length>80)return {available:false,scope:kind,reason:'header_scope_too_broad',limits,truncated,cells:[]};
 truncated.cells=cells.length>limits.cells;let remaining=limits.descendants;
 return {available:true,scope:kind,limits,truncated,demographic_table_search,cells:cells.slice(0,limits.cells).map(e=>{
  const nodes=[...e.querySelectorAll('[title],[aria-label],[data-field]')].filter(n=>visible(n)&&!closest(n,blocked)),selected=nodes.slice(0,remaining);if(selected.length<nodes.length)truncated.descendants=true;remaining-=selected.length;
  return {tag:e.tagName.toLowerCase(),text:text(e),attributes:attrs(e),descendants:selected.map(n=>({tag:n.tagName.toLowerCase(),text:text(n),attributes:attrs(n)}))};
 })};
}
export function parseProfile(raw,identity){
 const header=clean(raw?.header),selected=clean(raw?.selected_client),options=Array.isArray(raw?.episode_options)?raw.episode_options.map(o=>typeof o==='string'?{label:o}:o):[],cells=Array.isArray(raw?.header_cells)?raw.header_cells.map(clean).filter(Boolean):[];
 const h=header.match(/^(.+?)\s*\((\d{1,12})\)/),ids=[...header.matchAll(/\((\d+)\)/g)],s=selected.match(/^([\s\S]*?)\s+ID#:\s*(\d{1,12})(?!\d)/),selectedIds=[...selected.matchAll(/ID#:\s*(\d+)/g)],issues=[];
 const expected=clean(identity?.patid),name=clean(identity?.name),headerVerified=!!h&&ids.length===1&&/^\d{1,12}$/.test(expected)&&canon(h[2])===canon(expected)&&!!name&&nameKey(h[1])===nameKey(name);
 const selectedVerified=selected?!!s&&selectedIds.length===1&&canon(s[2])===canon(expected)&&nameKey(s[1])===nameKey(name):null;
 const chosen=options.filter(o=>o?.selected===true),all=options.filter(o=>clean(o?.label)==='All Episodes'),scopeVerified=all.length===1&&chosen.length===1&&clean(chosen[0].label)==='All Episodes';
 if(!headerVerified)issues.push('patient_header_mismatch');if(selectedVerified===false)issues.push('selected_client_mismatch');if(!scopeVerified)issues.push('all_episodes_not_verified');
 const episodes=options.map((o,i)=>({o,i})).filter(({o})=>clean(o?.label)!=='All Episodes').map(({o,i})=>parseEpisode(o,i)),seen=new Map();
 for(const e of episodes)if(e.episode_id)seen.set(e.episode_id,(seen.get(e.episode_id)||0)+1);
 const duplicates=[...seen].filter(([,n])=>n>1).map(([id])=>id),providers=[...new Set(episodes.map(e=>e.provider).filter(Boolean))];
 if(duplicates.length)issues.push('duplicate_episode_ids');if(episodes.some(e=>!e.parsed))issues.push('episode_label_review');if(!episodes.length)issues.push('no_episode_options');
 const semanticsReadable=headerSemanticsReadable(raw?.header_semantics);
 const demographics={phone_number:demographic(cells,'Phone Number'),communication_preference:demographic(cells,'Communication Pref.'),...labeledDemographics(cells,semanticsReadable?raw?.header_semantics:null)};
 if(Object.values(demographics).some(d=>d.state==='ambiguous'))issues.push('conflicting_labeled_demographics');
 if(Object.values(demographics).some(d=>d.state==='unreadable'))issues.push('unreadable_labeled_demographics');if(!semanticsReadable)issues.push('unreadable_header_semantics');
 return {identity:{patid:headerVerified?canon(h[2]):null,source_patid:h?.[2]||null,name:headerVerified?clean(h[1]):null,header_verified:headerVerified,selected_client_verified:selectedVerified},identity_verified:headerVerified&&selectedVerified!==false,episode_scope:scopeVerified?'All Episodes':null,scope_verified:scopeVerified,state:issues.length?'needs_review':'verified_visible_profile',issues,demographics,episode_summary:{records:episodes.length,parsed_records:episodes.filter(e=>e.parsed).length,providers,multiple_providers:providers.length>1,duplicate_episode_ids:duplicates,discharge_none_recorded:episodes.filter(e=>e.discharge_state==='none_recorded').length,current_episode:null},episodes,source:{header,selected_client:selected||null,header_cells:cells,episode_control:'Header Episode',option_count:options.length,all_episodes_option_present:all.length>0,selected_options:chosen.map(o=>({label:clean(o.label),value:o.value??null}))},coverage:{longitudinal_completeness:false,scope:'Visible patient header and every captured Header Episode option.',limitations:['Header Episode Program labels identify the recorded provider text; they do not identify service-site programs or level of care.','Discharge: None is a source label, not proof of current enrollment, housing occupancy, coverage, or an active authorization.','Unlabeled header values are retained as source text and are not inferred to be date of birth, age, sex, or diagnosis.','Financial status, insurance coverage, clinical documents, and uncaptured episodes require their own evidence.']}};
}
export function pageEpisodes(profile,{limit=50,offset=0}={}){
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0)throw new ReportError('INVALID_QUERY','Episode limit must be 1–100 and offset nonnegative.');
 const {episodes,...overview}=profile;
 return {...overview,record_unit:'header episode options',records:episodes.length,limit,offset,next_offset:offset+limit<episodes.length?offset+limit:null,rows:episodes.slice(offset,offset+limit)};
}
export async function captureProfile(p,identity){
 guard(p);
 const header=p.getByRole('link',{name:'Client Name',exact:true}),selected=p.getByRole('list',{name:'Selected Client',exact:true}),ep=p.getByRole('combobox',{name:'Header Episode',exact:true});
 if(await header.count()!==1||await ep.count()!==1||await selected.count()>1)throw new ReportError('PROFILE_LAYOUT_REVIEW','Patient profile controls are missing or ambiguous.',422);
 const readOptions=()=>ep.locator('option').evaluateAll(os=>os.map(o=>({label:o.textContent.trim(),value:o.value,selected:o.selected})));
 const h=await header.innerText(),opts=await readOptions(),text=await selected.count()?await selected.innerText():null;
 const semantics=await header.evaluate(readHeaderSemantics),cells=semantics.cells.map(c=>c.text),profile=parseProfile({header:h,selected_client:text,episode_options:opts,header_cells:cells,header_semantics:semantics},identity);
 profile.source.header_semantics=semantics;
 guard(p);
 if(await header.innerText()!==h||JSON.stringify(await readOptions())!==JSON.stringify(opts)||(await selected.count()?await selected.innerText():null)!==text)throw new ReportError('PROFILE_CHANGED','Patient profile changed during capture; no profile was accepted.',409);
 if(!profile.identity_verified)throw new ReportError('IDENTITY_MISMATCH','Profile header or Selected Client did not match the verified patient.',409);
 if(!profile.scope_verified)throw new ReportError('SCOPE_MISMATCH','All Episodes must remain selected during profile capture.',409);
 return profile;
}
