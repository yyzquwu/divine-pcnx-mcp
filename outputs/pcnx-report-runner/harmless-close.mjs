// 0.18.45 (workstream A): the owner-approved allow-list of harmless windows the connector may close by itself.
// Owner decision (Nov 11 2026): the connector may close a window it opened itself when that window shows a known
// harmless state, limited to a short named list. Everything else still stops and waits for a person.
// Scope: only a parallel worker's own isolated browser context, which BrowserWorkers creates for exactly one job and
// whose every page is recorded as it opens (provenance is tracked, never guessed). Nothing in the main session is ever
// classified or closed here. The close is the worker's designed teardown (BrowserContext.close through the worker's own
// Runner.close), one attempt only; nothing inside PCNX is clicked, answered, discarded or submitted. Results are fixed
// enums: no page text, URL, control name or patient data leaves this module.
import {origin,dateText,HOME_BLOCKER_FORMS,HOME_BLOCKER_SWITCHES,homeFormsInPage,homeFormCounts,homeBlocking} from './report.mjs';
import {reportById} from './catalog.mjs';
import {futureDateWarningShape} from './report-date-confirmation.mjs';

export const VIEWER_URL=/^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx(?:\?|$)/;
// The named list. Each entry's identification rule is in pageKind below and in the release notes.
export const ALLOW_LIST=Object.freeze(['own_report_form','own_report_date_warning','own_report_viewer','blank_popup','own_chart_view']);
const ALLOWED=new Set([...ALLOW_LIST,'home_clean']);
const DOC_ACTIONS=new Set(['lookup','index','document','documents','profile','loc','chart','printout','discover']);

// Value-free in-page probe of a PCNX page: counts, ids of visible Process controls and booleans only.
function probe(){
  const visible=e=>!!e&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
  const q=s=>[...document.querySelectorAll(s)].filter(visible);
  const name=e=>(e.innerText||e.value||e.getAttribute('aria-label')||'').replace(/\s+/g,' ').trim();
  const buttons=q('button,[role="button"],input[type="button"],input[type="submit"]');
  // Review fixes 3/11: positive identification. Counts and booleans only; no value or text leaves the page.
  const label=e=>(e.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
  const editable=[...document.querySelectorAll('input:not([type=hidden]):not([readonly]),textarea:not([readonly]),[contenteditable]:not([contenteditable="false"])')].filter(e=>{
    if(e.getAttribute('aria-label')==='What can I help you find?')return false;
    const type=(e.getAttribute('type')||'').toLowerCase();if(['button','submit','reset','image'].includes(type))return false;
    if(['checkbox','radio'].includes(type))return e.checked;
    return e.isContentEditable&&e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA'?!!e.textContent.trim():!!String(e.value??'').trim();
  }).length;
  return {
    editable_values:editable,
    savers:buttons.some(b=>/^(save|submit|sign|finali[sz]e|process|discard)\b/i.test(label(b))),
    logout:buttons.some(b=>!b.closest('[aria-hidden="true"],[inert]')&&label(b)==='Logout'),
    divine:/AVPM\s*\|\s*DIVI\s*\|/.test(document.body?.innerText||''),
    dialogs:q('[role="dialog"],[role="alertdialog"],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').length+document.querySelectorAll('dialog[open]').length,
    submits:q('[id^="nxSubmitButton_"]').map(e=>e.id),
    discard:buttons.some(b=>name(b)==='Discard'),
    secret:q('input[type="password"],input[autocomplete="one-time-code"]').length,
    login:buttons.some(b=>name(b)==='Login with Enterprise Credentials')||q('#app-login-niam-unlock-button,#app-login-niam-login-button').length>0,
    hash:location.hash
  };
}
async function blank(p){return p.evaluate(()=>!document.body||!document.body.innerText.trim()&&!document.querySelector('input,textarea,select,button,iframe,[role="dialog"],[role="alertdialog"],dialog[open]'));}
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
// Dec 3 2026 (DEFECT-WORKERS-07): the stricter clean Home. The forms and their switches (all off) are defined once in report.mjs
// and shared with the retained-window Home proof; re-exported here for callers of this module.
export {HOME_BLOCKER_FORMS,HOME_BLOCKER_SWITCHES,homeFormCounts,homeBlocking};
// Pure: today's clean-Home evidence from the value-free probe result (no sign-in control, #/home, no dialog, no Process control,
// no Discard, Logout and the Divine banner).
export function homeEvidence(s){return !(s.secret||s.login)&&!!(s.hash==='#/home'&&!s.dialogs&&!s.submits.length&&!s.discard&&s.logout&&s.divine);}
// Pure: the clean-Home decision. s is the probe result, forms the homeFormsInPage read (undefined or null when it was not read or
// could not be read), switches the forms switched on. Returns {home_clean, home_evidence, seen, blocking}: home_evidence is today's
// verdict, seen the whole count per form (or null), blocking the switched-on forms seen. Names and counts only, never text. With
// every switch off, home_clean === home_evidence for every input.
export function homeClean(s,forms,switches=HOME_BLOCKER_SWITCHES){
  const evidence=homeEvidence(s),seen=homeFormCounts(forms),blocking=evidence?homeBlocking(seen,switches):[];
  return {home_clean:evidence&&!blocking.length,home_evidence:evidence,seen,blocking};
}
// One page of the worker's own context -> one fixed kind. Anything not positively identified is 'unknown'.
// switches: the Home-content forms switched on (default HOME_BLOCKER_SWITCHES, all off). observe: optional; called once for each
// page with today's Home evidence with {home_clean, seen, blocking} (counts and form names only) so a caller can count what real
// Home pages hold. The in-page count is read only when a form is switched on or an observer is given; otherwise the page reads are
// exactly today's. With no form switched on the observer's read is not awaited: the observer is called later, when it settles.
export async function pageKind(p,{anchor,task=false,job,error,switches=HOME_BLOCKER_SWITCHES,observe}){
  if(p.isClosed())return 'unknown';
  const f=job?.filters||{},spec=reportById(f.report),docs=f.report==='patient-documents'&&DOC_ACTIONS.has(f.action),printout=docs&&f.action==='printout';
  const url=p.url();
  // blank_popup: a page this job's context opened that never left about:blank and shows nothing.
  if(!anchor&&url==='about:blank')return await blank(p)?'blank_popup':'unknown';
  // own_report_viewer: the exact PCNX report viewer (catalog export or document printout), no dialog over it.
  if(!anchor&&VIEWER_URL.test(url))return (spec||printout)&&await p.evaluate(probe).then(s=>!s.dialogs&&!s.secret&&!s.login)?'own_report_viewer':'unknown';
  let u;try{u=new URL(url);}catch{return 'unknown';}
  if(u.origin!==origin)return 'unknown';
  const s=await p.evaluate(probe);
  if(s.secret||s.login)return 'unknown';
  // Review fix 11: the same evidence as teardownFence (Logout and the Divine banner), not the URL hash alone.
  // Dec 3 2026 (DEFECT-WORKERS-07): plus no switched-on Home-content form (none by default).
  if(homeEvidence(s)){
    // Dec 5 2026 (switch evidence): with no form switched on the verdict is today's, decided without any count read; an
    // observer gets the counts from a read that is issued here and NEVER awaited (it is called when the read settles, with
    // seen null when the read fails or loses to a close), so observing cannot delay or change the classification.
    if(!HOME_BLOCKER_FORMS.some(f=>switches?.[f]===true)){
      const h=homeClean(s,undefined,switches);
      if(typeof observe==='function'){
        let pending;try{pending=Promise.resolve(p.evaluate(homeFormsInPage));}catch(e){pending=Promise.reject(e);}
        pending.then(raw=>raw,()=>null).then(raw=>{const c=homeClean(s,raw,switches);try{observe({home_clean:h.home_clean,seen:c.seen&&{...c.seen},blocking:[...c.blocking]});}catch{/* Observation never changes the verdict. */}},()=>{});
      }
      return h.home_clean?'home_clean':'unknown';
    }
    // A form switched on: the verdict needs the count, so it is read and awaited (and an observer is told at once).
    const h=homeClean(s,await Promise.resolve().then(()=>p.evaluate(homeFormsInPage)).catch(()=>null),switches);
    if(typeof observe==='function')try{observe({home_clean:h.home_clean,seen:h.seen&&{...h.seen},blocking:[...h.blocking]});}catch{/* Observation never changes the verdict. */}
    return h.home_clean?'home_clean':'unknown';
  }
  // own_report_form / own_report_date_warning: the job's own catalog form on the worker's anchor page, pinned by
  // its exact Process id, with no other form and with dates that are blank or exactly the requested ones.
  if(anchor&&spec&&s.submits.length===1&&s.submits[0]===`nxSubmitButton_${spec.form_id}`){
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
  if(docs&&task&&!anchor&&!s.dialogs&&!s.submits.length&&!s.discard&&!s.editable_values&&!s.savers&&!/^#\/(?:home|login)(?:[/?]|$)/.test(s.hash)&&!await p.opener().catch(()=>true))return 'own_chart_view';
  return 'unknown';
}
const bounded=(promise,ms)=>{let timer;return Promise.race([promise.catch(()=>null),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),ms);})]).finally(()=>clearTimeout(timer));};
// Classifies every page of a held worker context. Returns {kinds, rule, harmless}; never throws.
export async function classifyWorker(r,{job,error,budgetMs=4000,switches,observe}={}){
  try{
    const ctx=r?.ctx,anchor=r?.page,owned=r?.ownedPages;
    if(!ctx||!anchor||anchor.isClosed()||typeof ctx.pages!=='function')return {harmless:false,reason:'no_window'};
    const pages=ctx.pages();
    if(!Array.isArray(pages)||!pages.includes(anchor)||!owned)return {harmless:false,reason:'provenance'};
    // A popup can be listed before its popup event: owned only through an owned opener (auth.mjs fenceClear rule).
    for(let depth=0;depth<8;depth++){let added=false;for(const q of pages){if(owned.has(q)||q.isClosed())continue;const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);if(parent&&owned.has(parent)){owned.add(q);added=true;}}if(!added)break;}
    if(pages.some(p=>!owned.has(p)))return {harmless:false,reason:'provenance'};
    const created=r.createdPages instanceof Set?r.createdPages:new Set();
    const kinds=await bounded(Promise.all(pages.map(p=>pageKind(p,{anchor:p===anchor,task:p!==anchor&&created.has(p),job,error,switches,observe}))),budgetMs);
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
export async function autoClose(r,{job,error,owner,budgetMs,switches,observe}={}){
  const ctx=r?.ctx,anchor=r?.page;
  const c=await classifyWorker(r,{job,error,budgetMs,switches,observe});
  if(!c.harmless)return {closed:false,reason:c.reason};
  try{
    const now=ctx.pages();
    if(r.ctx!==ctx||r.page!==anchor||now.length!==c.pages.length||now.some(p=>!c.pages.includes(p)||p.isClosed()))return {closed:false,reason:'changed'};
  }catch{return {closed:false,reason:'changed'};}
  try{await r.close({context:ctx});}catch{return {closed:false,reason:'close_failed'};}
  const gone=r.ctx===null&&c.pages.every(p=>p.isClosed());
  let home=false;if(gone)try{home=await owner?.reportReviewResolved?.()===true;}catch{}
  return {closed:true,verified:gone&&home,rule:c.rule};
}
