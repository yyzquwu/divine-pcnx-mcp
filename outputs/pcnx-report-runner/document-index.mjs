import {createHash} from 'node:crypto';
import {guard,chartHeaderPatient,selectedChartPatient,sameChartPatient} from './documents.mjs';
import {ReportError} from './report.mjs';

const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
const iso=s=>{const m=s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);return m?`${m[3]}-${m[1]}-${m[2]}`:null;};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Capture patient identity, episode scope and grid in one browser round trip.
const readState=es=>{
 const panels=es.filter(e=>e.matches('[role="tabpanel"]')),p=panels[0],context={headers:es.filter(e=>e.matches('a,[role="link"]')).map(e=>e.innerText),clients:es.filter(e=>e.matches('ul,ol,menu,[role="list"]')).map(e=>e.innerText.trim()),episodes:es.filter(e=>e.matches('select,[role="combobox"]')).map(e=>[...e.querySelectorAll('option')].map(o=>({label:o.textContent.trim(),value:o.value,selected:o.selected}))),panel_count:panels.length};
 if(!p)return context;
 const visible=e=>!!e.getClientRects().length&&!e.closest('[aria-hidden="true"],[hidden]');
 const allowed=['id','data-key','data-rk','data-id','data-record-id','data-row-key','data-item-id','aria-rowindex','data-p-index'],selector=allowed.map(k=>`[${k}]`).join(',');
 const raw=[...p.querySelectorAll('tr:not([role]),[role="row"]')].filter(visible).map(r=>{
  const limits={descendants:32,value_chars:128},truncated={descendants:false,values:false},attrs=e=>Object.fromEntries(allowed.flatMap(k=>{const v=e.getAttribute(k);if(v===null||/^\s*(?:\{|\[)/.test(v))return [];if(v.length>limits.value_chars)truncated.values=true;return [[k,v.slice(0,limits.value_chars)]];}));
  const attributes=attrs(r),nodes=[...r.querySelectorAll(selector)].map((e,index)=>({e,index})).filter(({e})=>visible(e)&&!e.closest('input,textarea,select,[contenteditable="true"]'));truncated.descendants=nodes.length>limits.descendants;
  return {cells:[...r.querySelectorAll('td:not([role]),[role="cell"]')].filter(visible).map(c=>c.textContent.trim()),attributes,dom_references:{verified_as_source_record_id:false,limits,truncated,descendants:nodes.slice(0,limits.descendants).map(({e,index})=>({tag:e.tagName.toLowerCase(),index,attributes:attrs(e)}))}};
 }).filter(r=>r.cells.length);
 const range=p.innerText.match(/(\d+)\s+of\s+(\d+)\s+rows/),busy=p.getAttribute('aria-busy')==='true'||[...p.querySelectorAll('[aria-busy="true"],[role="progressbar"],.p-datatable-loading-overlay,.p-datatable-loading-icon')].some(visible);
 const loading_signals=[...p.querySelectorAll('[aria-busy="true"],[role="progressbar"],[class*="loading" i],[class*="spinner" i]')].filter(visible).slice(0,5).map(e=>JSON.stringify({tag:e.tagName.toLowerCase(),role:e.getAttribute('role'),class_name:(e.getAttribute('class')||'').slice(0,120),aria_busy:e.getAttribute('aria-busy')}));
 return {...context,raw,total:range?Number(range[2]):null,busy,loading_signals,sig:JSON.stringify([raw,range?.[0]])};
};
async function waitPage(read,before,changed=false){
 const start=Date.now(),signals=new Set();let prev,since=start,sawBusy=false,polls=0;
 for(;;){
  const s=await read(),now=Date.now();polls++;for(const x of s.loading_signals??[])if(signals.size<5)signals.add(x);
  if(s.busy){sawBusy=true;since=now;}else if(s.sig!==prev?.sig)since=now;
  // Changed grids can show placeholders. Keep the original settling bounds unless busy finished.
  const progressed=!changed||s.sig!==before?.sig||sawBusy,settled=sawBusy||now-start>=(changed?1250:1500);
  const diagnostics={duration_ms:now-start,polls,busy_observed:sawBusy,loading_signals:[...signals].map(JSON.parse)};
  if(!s.busy&&now-since>=250&&progressed&&settled)return {...s,ready:true,diagnostics};
  if(now-start>=10000)return {...s,ready:false,diagnostics};
  prev=s;await sleep(100);
 }
}
export async function captureIndex(p,identity,id,update){
 const context=p.getByRole('link',{name:'Client Name',exact:true}).or(p.getByRole('list',{name:'Selected Client',exact:true})).or(p.getByRole('combobox',{name:'Header Episode',exact:true})).filter({visible:true});
 let selectedSeen=false,episodeValue;
 const check=async panel=>{
  guard(p);const s=await (panel?context.or(panel):context).evaluateAll(readState);guard(p);
  const client=s.clients[0],all=s.episodes[0]?.filter(o=>o.label==='All Episodes'),chosen=s.episodes[0]?.filter(o=>o.selected);
  if(s.headers.length!==1||!sameChartPatient(chartHeaderPatient(s.headers[0]),identity)||s.clients.length>1||(client||selectedSeen)&&!sameChartPatient(selectedChartPatient(client||''),identity))throw new ReportError('IDENTITY_MISMATCH','The chart header or Selected Client changed during document indexing.',409);
  if(identity.episode_scope!=='All Episodes'||s.episodes.length!==1||all.length!==1||chosen.length!==1||chosen[0]!==all[0]||episodeValue!==undefined&&chosen[0].value!==episodeValue)throw new ReportError('SCOPE_MISMATCH','All Episodes was not retained during document indexing.',409);
  selectedSeen||=!!client;episodeValue??=chosen[0].value;
  if(panel&&s.panel_count!==1)throw new ReportError('DOCUMENT_INDEX_LAYOUT_REVIEW','One visible document category grid is required.',422);
  return s;
 };
 const entries=[],sections=[];let prior;
 for(const category of cats){
  const started=Date.now(),waits=[],loading=new Set();
  await check();update(`Reading All Doc/Chart: ${category}`);
  await p.getByRole('main').getByRole('tab',{name:category,exact:true}).click();
  const panel=p.getByRole('tabpanel',{name:category,exact:true});await panel.waitFor({state:'visible'});
  const read=()=>check(panel);prior||=await read();
  if(await panel.getByRole('button',{name:'Clear Filters',exact:true}).isVisible())await panel.getByRole('button',{name:'Clear Filters',exact:true}).click();
  const wait=async(before,changed=false)=>{const r=await waitPage(read,before,changed);waits.push(r.diagnostics);for(const x of r.diagnostics.loading_signals)if(loading.size<5)loading.add(JSON.stringify(x));return r;};
  let current=await wait(prior);
  const first=panel.getByRole('button',{name:'Go to first page',exact:true});if(current.ready&&await first.isEnabled()){await first.click();current=await wait(current,true);}
  let total=null,count=0,pages=0,exhausted=false,last='';const rejected_rows=[];
  for(;pages<100;){
   guard(p);if(!current.ready)break;
   const {raw,sig}=current;total=current.total;
   if(pages&&sig===last)break;last=sig;pages++;
   for(const r of raw){if(r.cells.length!==6){if(total!==0)rejected_rows.push(r);continue;}const [type,episode,date,time,author,status]=r.cells;entries.push({document_id:`${id}:${entries.length+1}`,source_record_id:null,metadata_fingerprint:createHash('sha256').update(JSON.stringify([category,r.cells])).digest('hex'),category,historical:category==='Historical Forms',document_type:type,document_date:iso(date),service_date:null,date_basis:'All Doc/Chart Date column; meaning varies by form',time,episode:episode==='--'?null:episode,site:null,author,status:status==='--'?null:status,source:r});count++;}
   const next=panel.getByRole('button',{name:'Go to next page',exact:true});if(await next.isDisabled()){await check();exhausted=true;break;}
   await next.click();current=await wait(current,true);
  }
  prior=current;sections.push({category,source_total:total,captured_rows:count,captured_pages:pages,view_exhausted:exhausted,count_verified:total!==null&&count===total,readiness_verified:current.ready,rejected_rows,performance:{duration_ms:Date.now()-started,wait_ms:waits.reduce((n,w)=>n+w.duration_ms,0),polls:waits.reduce((n,w)=>n+w.polls,0),waits:waits.length,busy_observed_waits:waits.filter(w=>w.busy_observed).length,loading_signals:[...loading].map(JSON.parse)}});
 }
 await check();
 return {entries,sections,coverage:{episode_scope:identity.episode_scope,categories:cats,all_visible_category_pages_captured:sections.every(s=>s.view_exhausted&&s.count_verified),longitudinal_completeness:false,limitations:['This is the authenticated Divine All Doc/Chart view, not proof of every EHR document.','The Date column is preserved without assuming it is the service date. Site and stable source record ID are absent in this grid.','Document IDs are snapshot references; fingerprints identify matching metadata, not necessarily unique clinical records.','Whitelisted DOM references are unverified rendering evidence, not stable source record identifiers; duplicate metadata remains ambiguous.']}};
}
