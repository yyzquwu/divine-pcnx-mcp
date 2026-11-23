// 0.18.45 (workstream A): the owner-approved allow-list of harmless windows the connector may close by itself.
// Owner decision (Nov 11 2026): the connector may close a window it opened itself when that window shows a known
// harmless state, limited to a short named list. Everything else still stops and waits for a person.
// Scope: only a parallel worker's own isolated browser context, which BrowserWorkers creates for exactly one job and
// whose every page is recorded as it opens (provenance is tracked, never guessed). Nothing in the main session is ever
// classified or closed here. The close is the worker's designed teardown (BrowserContext.close through the worker's own
// Runner.close), one attempt only; nothing inside PCNX is clicked, answered, discarded or submitted. Results are fixed
// enums: no page text, URL, control name or patient data leaves this module.
import {origin,dateText,HOME_URL,DOCUMENT_CHART_URL,HOME_BLOCKERS,homeDomVerified,homeSurfaceBlocked,ownedSearchReceipt,taskChoiceClear} from './report.mjs';
import {reportById} from './catalog.mjs';
import {futureDateWarningShape} from './report-date-confirmation.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';
import {VIEWER_URL,reportViewerClear,reportViewerCurrent,wasReportViewer} from './report-viewer-proof.mjs';
import {catalogFormRetained} from './catalog-form-proof.mjs';

export {VIEWER_URL} from './report-viewer-proof.mjs';
// The named list. Each entry's identification rule is in pageKind below and in the release notes.
export const ALLOW_LIST=Object.freeze(['own_report_form','own_report_date_warning','own_report_viewer','blank_popup','own_chart_view']);
const ALLOWED=new Set([...ALLOW_LIST,'home_clean']);
const DOC_ACTIONS=new Set(['lookup','index','document','documents','profile','loc','chart','printout','discover']);

// Value-free in-page probe of a PCNX page: counts, ids of visible Process controls and booleans only.
function probe({href,blockers,search,chartUrl}){
  const visible=e=>{
    const s=getComputedStyle(e);
    if(s.visibility!=='visible')return false;
    if(s.display==='contents')return [...e.childNodes].some(n=>n.nodeType===1?visible(n):n.nodeType===3&&!!n.textContent.trim());
    const r=e.getBoundingClientRect();return r.width>0&&r.height>0;
  };
  const roots=[document];
  for(const root of roots)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
  const all=s=>roots.flatMap(root=>[...root.querySelectorAll(s)]);
  const q=s=>all(s).filter(visible);
  const buttons=q('button,[role~="button"],summary,input[type="button"],input[type="submit"],input[type="reset"],input[type="image"]');
  // Review fixes 3/11: positive identification. Counts and booleans only; no value or text leaves the page.
  const label=e=>(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
  const route=location.href===href,auth=q(blockers.auth+','+blockers.login+','+blockers.embedded).length>0||buttons.some(b=>label(b)==='Login with Enterprise Credentials');
  if(!route||auth)return {route,auth};
  const editable=all('input:not([type=hidden]):not([readonly]),textarea:not([readonly]),[contenteditable]:not([contenteditable="false"])').filter(e=>{
    if(search?.owns(e,'document'))return false;
    const type=(e.getAttribute('type')||'').toLowerCase();if(['button','submit','reset','image'].includes(type))return false;
    if(['checkbox','radio'].includes(type))return e.checked;
    return e.isContentEditable&&e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA'?!!e.textContent.trim():!!String(e.value??'').trim();
  }).length;
  const controls=q(blockers.forms),forms=controls.filter(e=>e.matches('form,[role="form"]')),submits=controls.filter(e=>!e.matches('form,[role="form"]'));
  return {
    route,auth,
    editable_values:editable,
    savers:buttons.some(b=>/^(save|submit|sign|finali[sz]e|process|discard)\b/i.test(label(b))),
    dialogs:all(blockers.dialogs).some(e=>e.matches('dialog[open]')||visible(e)),
    submits:submits.map(e=>e.id),
    forms:forms.length,
    foreign_form:forms.some(form=>!submits.some(e=>e.form===form||form.contains(e))),
    discard:buttons.some(b=>label(b)==='Discard'),
    chart_route:location.href===chartUrl
  };
}
async function blank(p){return p.evaluate(blockers=>{
  if(location.href!=='about:blank'||document.body?.innerText.trim())return false;
  const roots=[document],controls='input,textarea,select,button,iframe,[role="button"],[contenteditable],'+Object.values(blockers).join(',');
  for(const root of roots){
    if(root.querySelector(controls)||root!==document&&root.textContent.trim())return false;
    for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
  }
  return true;
},HOME_BLOCKERS);}
// 'requested' when both date boxes hold exactly the job's dates, 'blank' when each is empty or the requested date,
// 'other' for any other value or an ambiguous field (another request's dates are never this job's form).
async function formDates(p,spec,f){
  let all=true;
  for(const [name,value] of [[spec.start,f.start_date],[spec.end,f.end_date]]){
    if(!name||typeof value!=='string')return 'other';
    const box=p.getByRole('textbox',{name,exact:true,includeHidden:true});
    if(await box.count()!==1)return 'other';
    const v=await box.inputValue({timeout:500});
    if(v!==''&&v!==dateText(value))return 'other';
    if(v==='')all=false;
  }
  return all?'requested':'blank';
}
// One page of the worker's own context -> one fixed kind. Anything not positively identified is 'unknown'.
export async function pageKind(p,{anchor,task=false,job,error}){
  if(p.isClosed())return 'unknown';
  const f=job?.filters||{},spec=reportById(f.report),docs=f.report==='patient-documents'&&DOC_ACTIONS.has(f.action),printout=docs&&f.action==='printout';
  const url=p.url();
  if(wasReportViewer(p)||VIEWER_URL.test(url)){
    // A Process popup never falls through to the generic blank or chart allow-list.
    return !anchor&&(spec||printout)&&await reportViewerClear(p,f.report)?'own_report_viewer':'unknown';
  }
  const blankPopup=!anchor&&url==='about:blank';
  if(!blankPopup){let u;try{u=new URL(url);}catch{return 'unknown';}if(u.origin!==origin)return 'unknown';}
  if(blankPopup)return await opaqueShadowClear(p)&&await blank(p)?'blank_popup':'unknown';
  const s=await p.evaluate(probe,{href:url,chartUrl:DOCUMENT_CHART_URL,blockers:HOME_BLOCKERS,search:docs?await ownedSearchReceipt(p):null});
  if(!s.route||s.auth)return 'unknown';
  if(url===HOME_URL&&!await homeSurfaceBlocked(p)&&await homeDomVerified(p))return 'home_clean';
  if(!await opaqueShadowClear(p)||p.url()!==url)return 'unknown';
  // own_report_form / own_report_date_warning: the job's own catalog form on the worker's anchor page, pinned by
  // its exact Process id, with no other form and with dates that are blank or exactly the requested ones.
  if(anchor&&spec&&!s.foreign_form&&s.submits.length===1&&s.submits[0]===`nxSubmitButton_${spec.form_id}`){
    if(catalogFormRetained(p)||error?.review_reason?.startsWith('catalog_'))return 'unknown';
    const dates=await formDates(p,spec,f);
    if(dates==='other')return 'unknown';
    if(!s.dialogs)return 'own_report_form';
    if(error?.code==='REPORT_DATE_REVIEW_REQUIRED'&&dates==='requested'&&await futureDateWarningShape(p))return 'own_report_date_warning';
    return 'unknown';
  }
  // own_chart_view: a read-only PCNX chart/document page of a patient-documents job: not Home or a sign-in route, no
  // dialog, no Process control and no Discard (the same surface the task-page release already closes on success),
  // and not a popup.
  // Only a page the connector itself created (the worker page or its task page): a popup PCNX opened is never a chart view.
  // Review fix 3: only the job's own task page (created by the connector, not the anchor, no opener), positively identified:
  // no field holding a value and no save/submit/sign/finalize/process/discard control.
  if(docs&&task&&!anchor&&!s.dialogs&&!s.forms&&!s.submits.length&&!s.discard&&!s.editable_values&&!s.savers&&s.chart_route&&await taskChoiceClear(p)&&!await p.opener().catch(()=>true))return 'own_chart_view';
  return 'unknown';
}
const bounded=(promise,ms)=>{let timer;return Promise.race([promise.catch(()=>null),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),ms);})]).finally(()=>clearTimeout(timer));};
// Classifies every page of a held worker context. Returns {kinds, rule, harmless}; never throws.
export async function classifyWorker(r,{job,error,budgetMs=4000}={}){
  try{
    const ctx=r?.ctx,anchor=r?.page,owned=r?.ownedPages;
    if(!ctx||!anchor||anchor.isClosed()||typeof ctx.pages!=='function')return {harmless:false,reason:'no_window'};
    const pages=ctx.pages();
    if(!Array.isArray(pages)||!pages.includes(anchor)||!owned)return {harmless:false,reason:'provenance'};
    // A popup can be listed before its popup event: owned only through an owned opener (auth.mjs fenceClear rule).
    for(let depth=0;depth<8;depth++){let added=false;for(const q of pages){if(owned.has(q)||q.isClosed())continue;const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);if(parent&&owned.has(parent)){owned.add(q);added=true;}}if(!added)break;}
    if(pages.some(p=>!owned.has(p)))return {harmless:false,reason:'provenance'};
    const created=r.createdPages instanceof Set?r.createdPages:new Set();
    const kinds=await bounded(Promise.all(pages.map(p=>pageKind(p,{anchor:p===anchor,task:p!==anchor&&created.has(p),job,error}))),budgetMs);
    if(!kinds)return {harmless:false,reason:'timed_out'};
    const rules=[...new Set(kinds.filter(k=>k!=='home_clean'))].sort();
    if(kinds.some(k=>!ALLOWED.has(k)))return {harmless:false,reason:'not_on_list',kinds,pages};
    if(!rules.length)return {harmless:false,reason:'clean_home',kinds,pages};
    return {harmless:true,kinds,pages,rule:rules.join('+')};
  }catch{return {harmless:false,reason:'unreadable'};}
}
// One attempt: classify, confirm the inventory did not change, close the worker's own window through its designed
// teardown, then prove the window is gone and the main session is still at verified clean authenticated Home.
// {closed:false} leaves the window exactly as it was (the caller keeps today's hold).
export async function autoClose(r,{job,error,owner,budgetMs,beforeClose=()=>true}={}){
  const ctx=r?.ctx,anchor=r?.page,started=performance.now();
  const c=await classifyWorker(r,{job,error,budgetMs});
  if(!c.harmless)return {closed:false,reason:c.reason};
  try{
    const remaining=(budgetMs??4000)-(performance.now()-started);
    const final=remaining>0&&await classifyWorker(r,{job,error,budgetMs:remaining});
    const now=ctx.pages();
    if(!final?.harmless||performance.now()-started>=(budgetMs??4000)||final.pages.length!==c.pages.length||final.pages.some((p,i)=>p!==c.pages[i]||final.kinds[i]!==c.kinds[i])
      ||r.ctx!==ctx||r.page!==anchor||now.length!==c.pages.length||now.some(p=>!c.pages.includes(p)||p.isClosed())||!beforeClose()
      ||final.pages.some((p,i)=>final.kinds[i]==='own_report_viewer'&&!reportViewerCurrent(p)))return {closed:false,reason:'changed'};
  }catch{return {closed:false,reason:'changed'};}
  try{await r.close({context:ctx});}catch{return {closed:false,reason:'close_failed'};}
  const gone=r.ctx===null&&c.pages.every(p=>p.isClosed());
  let home=false;if(gone)try{home=await owner?.reportReviewResolved?.()===true;}catch{}
  return {closed:true,verified:gone&&home,rule:c.rule};
}
