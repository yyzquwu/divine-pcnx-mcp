import {Runner,ReportError,origin,launchRunnerBrowser,newRunnerContext} from './report.mjs';
import {captureSession,installSessionStorage} from './session.mjs';
import {reportById} from './catalog.mjs';
import {autoClose} from './harmless-close.mjs';
import {settleOpeningOverlay} from './auth.mjs';
import {reportCode,reportSurface} from './report-diagnostics.mjs';
import {switchEvidenceOn,recordSwitchEvidence,homeClassifyFacts,carefulCancelFacts} from './switch-evidence.mjs';
// Only inherit the opt-in. Worker windows must never sign in or reuse the owner's vault.
function workerConfig(owner,cfg={auto_sign_in:false,reuse_session:false,headless:false}){
  if(owner.auth?.cfg?.verified_pdf_cleanup===true)cfg.verified_pdf_cleanup=true;
  else delete cfg.verified_pdf_cleanup;
  return cfg;
}
// 0.18.45: a main-session surface found while preparing a wave is not this job's doing (hold-policy.mjs mainSurface).
const MAIN_SURFACE=new Set(['UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','REPORT_DATE_REVIEW_REQUIRED']);
// Careful rules (Dec 3 2026), each behind its own switch and OFF by default: off, the pool does exactly what it did before
// for every input. Nobody has seen what these windows hold on real PCNX pages, and each rule can keep a window open that
// today closes by itself; reports/fix-worker-pool.md says what evidence would justify turning one on.
// DEFECT-WORKERS-04: the shutdown abort (cancel) closes only workers proved at single-page clean Home within proofMs.
export const CAREFUL_CANCEL={enabled:false,proofMs:3000};
// DEFECT-WORKERS-06: review and out-resolution keep a retained window that holds a page the connector did not open.
export const KEEP_PERSON_TABS={enabled:false};
// The harmless-close.mjs provenance rule (classifyWorker), applied to a captured page inventory: a page is the connector's
// when it is in r.ownedPages, or its opener is (followed up to 8 levels and recorded, as auto-close does). No ownership
// record means not provable. Must stay identical to harmless-close.mjs; prop-workers-pool.test.mjs compares the two.
export async function connectorOwnsAll(r,pages){
  try{
    const owned=r?.ownedPages;
    if(!Array.isArray(pages)||!owned)return false;
    for(let depth=0;depth<8;depth++){let added=false;for(const q of pages){if(owned.has(q)||q.isClosed())continue;const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);if(parent&&owned.has(parent)){owned.add(q);added=true;}}if(!added)break;}
    return !pages.some(p=>!owned.has(p));
  }catch{return false;}
}

// Dec 5 2026 (switch evidence, DEFECT-WORKERS-04): what CAREFUL_CANCEL would decide for a window the shutdown abort is about to
// close. Synchronous and never throws: the inventory (pages, the anchor alone, its URL) is in hand; only when it would not
// already keep the window, one read-only fence read is issued and recorded when it settles (it may lose to the close: 'closed').
// The full careful proof (proveHeld) is not run; the fence read covers its page checks except the authenticated-session read.
function cancelEvidence(r){
  try{
    const ctx=r?.ctx,page=r?.page;if(!ctx||typeof ctx.pages!=='function')return;
    const pages=ctx.pages(),n=Array.isArray(pages)?pages.length:0;
    const onePage=n===1&&!!page&&pages[0]===page&&!page.isClosed();
    let urlHome=false;try{urlHome=!!page&&!page.isClosed()&&page.url()===origin+'/#/home';}catch{}
    if(!onePage||!urlHome){recordSwitchEvidence('careful_cancel',carefulCancelFacts({pages:n,onePage,urlHome,read:'skipped'}));return;}
    const started=performance.now();let read;
    try{read=Promise.resolve(page.evaluate(FENCE_READ,{href:origin+'/#/home'}));}catch(e){read=Promise.reject(e);}
    read.then(fence=>{const ok=!!fence&&typeof fence==='object',inTime=performance.now()-started<CAREFUL_CANCEL.proofMs;return carefulCancelFacts({pages:n,onePage,urlHome,fence:ok?fence:null,read:ok?(inTime?'ok':'late'):'unreadable',inTime});},
      ()=>{let closed=false;try{closed=page.isClosed();}catch{}return carefulCancelFacts({pages:n,onePage,urlHome,read:closed?'closed':'unreadable'});})
      .then(facts=>recordSwitchEvidence('careful_cancel',facts),()=>{});
  }catch{/* evidence never reaches the shutdown */}
}

// Dec 5 2026 (switch evidence, DEFECT-WORKERS-06): what KEEP_PERSON_TABS would decide for a retained window being examined.
// connectorOwnsAll's provenance rule on a COPY of the ownership record (connectorOwnsAll itself adds proven popups to
// r.ownedPages, which would change later classifications), run in the background and never awaited. No page is read: the
// only calls are Page.opener(), which Playwright answers from its own records. Never throws.
export async function personTabFacts(r,pages,site){
    let facts;
    try{
      const list=Array.isArray(pages)?[...pages]:[],owned=r?.ownedPages;
      if(!(owned instanceof Set))facts={site,pages:list.length,person_pages:list.length,provable:false,would_keep:true};
      else{
        const mine=new Set(owned);
        for(let depth=0;depth<8;depth++){let added=false;for(const q of list){if(mine.has(q)||q.isClosed())continue;const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);if(parent&&mine.has(parent)){mine.add(q);added=true;}}if(!added)break;}
        const person=list.filter(p=>!mine.has(p)).length;
        facts={site,pages:list.length,person_pages:person,provable:true,would_keep:person>0};
      }
    }catch{facts={site,provable:false,would_keep:true};}
    return facts;
}
function personTabEvidence(r,pages,site){
  try{personTabFacts(r,pages,site).then(facts=>recordSwitchEvidence('keep_person_tabs',facts),()=>{});}catch{/* evidence never reaches the review */}
}

export function workerCount(value=4){
  if(!/^[1-4]$/.test(String(value)))throw new ReportError('INVALID_CONFIG','PCNX_BROWSER_WORKERS must be an integer from 1 to 4.');
  return Number(value);
}
// Billing, discovery and eligibility inquiries retain exclusive browser ownership.
// Dec 8 2026 (own page): a Sage lookup (Admission Client Search) is a pool read only when the caller says warm windows are on
// ({warm:true}: Queue.pump passes the pool's switch); it then runs on its pool window's own page like a patient lookup.
// Without that option (every caller before this change) the answer is exactly as before: Sage lookups stay exclusive.
export const parallelRead=(f,o)=>f?.report==='patient-documents'&&(f.action!=='sage_lookup'||o?.warm===true)||!!reportById(f?.report);

// The final fence's in-page read (unchanged; named Dec 5 2026 so the shutdown-abort evidence below makes the same read).
const FENCE_READ=({href})=>{
   const visible=e=>{
    if(!e.isConnected)return false;const s=getComputedStyle(e);
    if(s.display==='contents')return [...e.childNodes].some(n=>{if(n.nodeType===1)return visible(n);if(n.nodeType!==3)return false;const range=document.createRange();range.selectNode(n);const r=range.getBoundingClientRect();return r.width>0&&r.height>0;});
    if(s.visibility!=='visible'||!e.checkVisibility())return false;
    const r=e.getBoundingClientRect();return r.width>0&&r.height>0;
   };
   const name=e=>(e.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
   const buttons=[...document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')].filter(visible);
   const controls='[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show,[id^="nxSubmitButton_"],input[type="password"],input[autocomplete="one-time-code"]';
   return {home:location.href===href,logout:buttons.some(e=>!e.closest('[aria-hidden="true"],[inert]')&&name(e)==='Logout'),divine:/AVPM\s*\|\s*DIVI\s*\|/.test(document.body?.innerText||''),clear:!document.querySelector('dialog[open]')&&![...document.querySelectorAll(controls)].some(visible)&&!buttons.some(e=>['Discard','Login with Enterprise Credentials'].includes(name(e)))};
  };
// An additive, read-only final DOM fence. Native Home/auth proofs remain mandatory.
async function teardownFence(pages){
 const start=performance.now();let timer;
 try{
  const proof=await Promise.race([Promise.all(pages.map(p=>p.evaluate(FENCE_READ,{href:origin+'/#/home'}))),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);
  return performance.now()-start<3000&&Array.isArray(proof)&&proof.length===pages.length&&proof.every(x=>x&&Object.keys(x).length===4&&['home','logout','divine','clear'].every(k=>x[k]===true));
 }catch{return false;}finally{clearTimeout(timer);}
}

// DEFECT-WORKERS-01 (Dec 3 2026): a retained window whose context lists no open page may leave through the closed-window
// path when its anchor page is closed (as before) or was never created (newPage failed and the cleanup close failed, kept
// as cleanup_failed with page null). Before, only a closed page object qualified, so that window stayed held until restart.
// A window with any open page, or whose anchor page is still open, is never released by this rule.
const anchorGone=page=>page==null||page.isClosed();

// Dec 8 2026, warm windows: a worker window whose job finished at proved clean signed-in Home is kept ("parked") and handed to
// the next job, which starts on it with no new context and no sign-in routing. Before, every job opened a new context, loaded
// PCNX, routed sign-in (propagation), ran, proved Home and closed the context. The switch is the constructor option warm
// (object or false); off (the constructor default) the pool does exactly what it did before for every input. server.mjs turns
// it on from config.json (warmPolicy below; on when the key is absent). Nobody has seen a parked window on real PCNX pages:
// the decisions that rest on what a page shows are the existing proofs (Runner.shutdownSurface at release, requireHome at
// reuse) plus one pure verdict (warmLockedClose) whose value-free facts are logged as event warm_window_discard.
export const WARM_DEFAULTS=Object.freeze({warm_workers:true,warm_worker_idle_seconds:240,warm_worker_max_jobs:40,warm_worker_max_age_minutes:45});
const warmInt=(v,lo,hi,dflt)=>Number.isInteger(v)&&v>=lo&&v<=hi?v:dflt;
// config.json keys (all optional; an absent or invalid value means the default, never an error), as hold-policy.mjs holdPolicy:
// warm_workers boolean (true), warm_worker_idle_seconds 30..540 (240), warm_worker_max_jobs 1..200 (40),
// warm_worker_max_age_minutes 1..240 (45).
export function warmPolicy(cfg={}){
  const read=k=>{try{return cfg?.[k];}catch{return undefined;}};
  const on=read('warm_workers');
  return {
    warm_workers:typeof on==='boolean'?on:WARM_DEFAULTS.warm_workers,
    warm_worker_idle_seconds:warmInt(read('warm_worker_idle_seconds'),30,540,WARM_DEFAULTS.warm_worker_idle_seconds),
    warm_worker_max_jobs:warmInt(read('warm_worker_max_jobs'),1,200,WARM_DEFAULTS.warm_worker_max_jobs),
    warm_worker_max_age_minutes:warmInt(read('warm_worker_max_age_minutes'),1,240,WARM_DEFAULTS.warm_worker_max_age_minutes)
  };
}
// Why a parked window left the parked list without being reused (status().warm.discarded).
export const WARM_DISCARD_REASONS=Object.freeze(['idle','unusable','limit','invalidated','stopping']);
// Pure. Value-free facts about a parked window that is not at clean Home -> true only when closing it cannot lose anything a
// person did: the read succeeded, the context holds exactly one page and it is the window's own, on the PCNX origin, with no
// dialog, no visible Process control, no visible Discard, no visible field holding typed text, and PCNX's own lock or sign-in
// control (#app-login-niam-unlock-button / #app-login-niam-login-button, the controls liveAuthenticated and lockedHome read)
// visible. Anything missing, unread or of the wrong type is false (keep). Never throws.
export function warmLockedClose(f){
  try{
    return !!f&&typeof f==='object'&&f.read==='ok'&&f.pages===1&&f.own_page===true&&f.origin_pcnx===true&&f.dialogs===0&&f.submits===0&&
      f.discard===false&&f.typed===0&&f.lock_control===true;
  }catch{return false;}
}
// The one in-page read behind warmLockedClose. Counts and booleans only: no text, value, label or address leaves the page.
const WARM_FACTS_READ=({origin:pcnx})=>{
  const visible=e=>{if(!e||!e.isConnected||!e.getClientRects().length)return false;const s=getComputedStyle(e);if(s.visibility==='hidden'||s.display==='none')return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
  const name=e=>(e.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.innerText||e.value||'').replace(/\s+/g,' ').trim();
  // DIALOG_SELECTOR (report.mjs): every selector visible, except dialog[open], which counts whether visible or not.
  const dialogs=document.querySelectorAll('dialog[open]').length+[...document.querySelectorAll('[role="dialog"],[role="alertdialog"],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show')].filter(visible).length;
  const submits=[...document.querySelectorAll('[id^="nxSubmitButton_"]')].filter(visible).length;
  const discard=[...document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')].some(e=>visible(e)&&name(e)==='Discard');
  const lock=['app-login-niam-unlock-button','app-login-niam-login-button'].some(id=>visible(document.getElementById(id)));
  const typed=[...document.querySelectorAll('input,textarea,[contenteditable]')].filter(e=>{
    if(!visible(e)||e.disabled||e.readOnly)return false;
    if(e.tagName==='TEXTAREA')return !!e.value;
    if(e.tagName==='INPUT')return !['button','submit','reset','image','checkbox','radio','hidden','file','range','color'].includes(e.type)&&!!e.value;
    return e.isContentEditable&&!!(e.textContent||'').trim();
  }).length;
  return {origin_pcnx:location.origin===pcnx,dialogs,submits,discard,lock_control:lock,typed};
};
const WARM_READ_MS=3000;
// Reads the facts: the page inventory from Playwright's own records, then (only for a single own page) the one in-page read
// within WARM_READ_MS. Never throws; an unreadable page is read:'unreadable' (keep).
async function warmFacts(r){
  let pages=0,own=false;
  try{const list=r.ctx.pages().filter(p=>!p.isClosed());pages=list.length;own=pages===1&&list[0]===r.page;}
  catch{return {read:'unreadable',pages,own_page:false};}
  if(!own)return {read:'skipped',pages,own_page:false};
  let timer;
  try{
    const raw=await Promise.race([Promise.resolve().then(()=>r.page.evaluate(WARM_FACTS_READ,{warm_facts:true,origin})),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),WARM_READ_MS);})]);
    const n=v=>Number.isSafeInteger(v)&&v>=0?Math.min(v,999):null,b=v=>typeof v==='boolean'?v:null;
    const f={origin_pcnx:b(raw?.origin_pcnx),dialogs:n(raw?.dialogs),submits:n(raw?.submits),discard:b(raw?.discard),lock_control:b(raw?.lock_control),typed:n(raw?.typed)};
    if(!raw||typeof raw!=='object'||Object.values(f).some(v=>v===null))return {read:'unreadable',pages,own_page:true};
    return {read:'ok',pages,own_page:true,...f};
  }catch{return {read:'unreadable',pages,own_page:true};}
  finally{clearTimeout(timer);}
}
// The window's context or browser is already gone: nothing open is left in it to lose.
function warmGone(r){
  try{
    const ctx=r?.ctx;if(!ctx||!r.page)return true;
    const b=typeof ctx.browser==='function'?ctx.browser():null;
    if(b&&typeof b.isConnected==='function'&&!b.isConnected())return true;
    return r.page.isClosed()&&!ctx.pages().some(p=>!p.isClosed());
  }catch{return false;}
}
// The value-free diagnostic line written for every parked window that leaves without being reused (stderr, as the other
// connector events). Tests may switch it off to keep their output short.
export const WARM_LOG={enabled:true};
function warmLog(reason,outcome,surface,facts){
  if(WARM_LOG.enabled)try{console.error(JSON.stringify({event:'warm_window_discard',reason,outcome,surface:typeof surface?.reason==='string'?surface.reason:null,...(facts?{facts}:{})}));}catch{/* a log line never reaches the pool */}
}

export class BrowserWorkers {
  #authRevision=0;
  constructor(owner,limit=4,{autoClose=true,warm=false}={}){this.owner=owner;this.limit=workerCount(limit);this.active=new Map();this.held=new Map();this.preparing=null;
    // 0.18.45: retained windows are keyed uniquely (a resumed job can be retained twice); outs are held windows taken
    // out of the pool while the other workers continue. Reasons and outs are fixed enums, codes and times only.
    this.heldKeys=new Map();this.reasons=new Map();this.outs=new Map();this.outLog=[];this.autoTried=new Set();this.seq=0;this.lock=Promise.resolve();
    this.autoCloseEnabled=autoClose!==false;this.autoClosed=0;this.autoCloseLast=null;
    // Dec 8 2026 (warm windows): parked windows ({r, at}, oldest first), the single idle timer, settles in flight, counters.
    this.parked=[];this.warmTimer=null;this.warmPending=new Set();this.warmSettling=new Set();this.warm=null;this.warmOnOut=null;
    this.warmStats={opened:0,reused:0,discarded:Object.fromEntries(WARM_DISCARD_REASONS.map(k=>[k,0])),retained:0,released_later:0,last_reuse_at:null};
    this.setWarm(warm);}
  status(){return {limit:this.limit,active:this.active.size,review_required:this.held.size,isolation:'browser_context',available:Math.max(0,this.limit-this.held.size),
    out:[...this.outs].map(([key,m])=>({job_id:m.job_id,code:m.code,report:m.report,since:m.since,reason:this.reasons.get(key)??null})),
    auto_close:{enabled:this.autoCloseEnabled,closed:this.autoClosed,last:this.autoCloseLast},
    warm:{enabled:!!this.warm,parked:this.parked.length,opened:this.warmStats.opened,reused:this.warmStats.reused,discarded:{...this.warmStats.discarded},retained:this.warmStats.retained,released_later:this.warmStats.released_later,last_reuse_at:this.warmStats.last_reuse_at}};}
  // Warm windows on (an options object: idleSeconds 30..540, maxJobs 1..200, maxAgeMinutes 1..240, each defaulting as
  // WARM_DEFAULTS when invalid; now, setTimeout and clearTimeout for tests; onOut, called once for each parked window handed to
  // the retained-window path) or off (anything else; every parked window is then discarded as 'invalidated').
  setWarm(o){
    if(!o||typeof o!=='object'){this.warm=null;if(this.parked.length)this.warmDiscardAll('invalidated');else this.warmSchedule();return false;}
    this.warm={idleMs:warmInt(o.idleSeconds,30,540,WARM_DEFAULTS.warm_worker_idle_seconds)*1000,maxJobs:warmInt(o.maxJobs,1,200,WARM_DEFAULTS.warm_worker_max_jobs),
      maxAgeMs:warmInt(o.maxAgeMinutes,1,240,WARM_DEFAULTS.warm_worker_max_age_minutes)*60000,now:typeof o.now==='function'?o.now:()=>Date.now(),
      setTimeout:typeof o.setTimeout==='function'?o.setTimeout:setTimeout,clearTimeout:typeof o.clearTimeout==='function'?o.clearTimeout:clearTimeout};
    this.warmOnOut=typeof o.onOut==='function'?o.onOut:null;
    this.warmSchedule();return true;
  }
  warmNow(){try{const t=this.warm?this.warm.now():Date.now();return Number.isFinite(t)?t:Date.now();}catch{return Date.now();}}
  // The single idle timer: armed for the oldest parked window's deadline, unref'd, cleared whenever nothing is parked.
  warmSchedule(){
    if(this.warmTimer){const t=this.warmTimer;this.warmTimer=null;try{t.clear(t.handle);}catch{}}
    const w=this.warm;if(!w||!this.parked.length)return;
    const due=Math.min(...this.parked.map(e=>e.at))+w.idleMs;
    try{const handle=w.setTimeout(()=>this.warmIdle(handle),Math.max(0,due-this.warmNow()));handle?.unref?.();this.warmTimer={handle,clear:w.clearTimeout};}catch{this.warmTimer=null;}
  }
  // Idle: every window parked for warm_worker_idle_seconds leaves the parked list here, synchronously, before any await, so
  // an acquire can never also take it (and a window an acquire has taken is no longer in the list).
  warmIdle(handle){
    if(this.warmTimer&&this.warmTimer.handle!==handle)return;
    this.warmTimer=null;const w=this.warm;if(!w)return;
    const now=this.warmNow(),expired=this.parked.filter(e=>now-e.at>=w.idleMs);
    this.parked=this.parked.filter(e=>!expired.includes(e));this.warmSchedule();
    for(const e of expired)this.warmDiscard(e,'idle');
  }
  warmTakeAll(){const all=this.parked;this.parked=[];this.warmSchedule();return all;}
  warmDiscardAll(reason){return Promise.all(this.warmTakeAll().map(e=>this.warmDiscard(e,reason)));}
  // Settles a window already taken out of the parked list. Tracked (warmDrain) and never rejects.
  warmDiscard(e,reason){
    const p=this.warmSettle(e.r,reason).catch(()=>'retained');
    this.warmPending.add(p);p.then(()=>this.warmPending.delete(p));
    return p;
  }
  async warmDrain(){while(this.warmPending.size)await Promise.allSettled([...this.warmPending]);}
  // The discard rule. Context or browser gone: forget it. Today's safe shutdown surface: today's close. PCNX's own lock or
  // sign-in screen and nothing else (warmLockedClose over one in-page read): close. Anything else, an unreadable page, or a
  // close that throws: never closed; it goes to the existing retained-window path as a local out (warm_surface).
  async warmSettle(r,reason){
    this.warmStats.discarded[reason]=(this.warmStats.discarded[reason]??0)+1;
    this.warmSettling.add(r);
    let outcome='retained',facts=null,surface=null;
    try{
      if(warmGone(r)){try{await r.ctx?.close();}catch{/* already gone */}outcome='forgotten';}
      else{
        surface=await Promise.resolve().then(()=>r.shutdownSurface()).catch(()=>({safe:false,reason:'surface_unknown'}));
        if(surface?.safe===true){try{await r.close();outcome='closed';}catch{outcome='retained';}}
        else{
          const ctx=r.ctx,page=r.page;
          facts=await warmFacts(r);
          let same=false;try{const list=ctx.pages().filter(p=>!p.isClosed());same=r.ctx===ctx&&r.page===page&&list.length===1&&list[0]===page;}catch{same=false;}
          if(same&&warmLockedClose(facts)){try{await r.close();outcome='closed';}catch{outcome='retained';}}
        }
      }
    }catch{outcome='retained';}
    finally{this.warmSettling.delete(r);}
    if(outcome==='forgotten'){r.ctx=null;r.page=null;}
    // close() closes every window it can reach (parked, settling, held); a window settled after it began is not kept.
    if(outcome==='retained'&&!this.torn)this.warmRetain(r);
    warmLog(reason,outcome,surface,facts);
    return outcome;
  }
  // Follow-up 1 (Dec 8 2026): a parked window that went to the retained path (warm:true) may leave by itself later, in the
  // watch's resolveOuts pass, when the Home proof did not release it: its context or browser is gone (forgotten), or it
  // holds exactly its own one page and warmLockedClose says PCNX's own lock or sign-in screen and nothing else (closed
  // through the window's own close, the inventory re-checked immediately before). Never for any other out. Runs inside
  // serial (called only from resolveOuts). KEEP_PERSON_TABS applies exactly as in resolveOne. True when it left.
  async warmReleaseLater(key){
    const r=this.held.get(key);
    if(!r||this.outs.get(key)?.warm!==true||this.reasons.get(key)!=='warm_surface')return false;
    let outcome=null,facts=null;
    try{
      if(warmGone(r)){
        try{await r.ctx?.close();}catch{/* already gone */}
        if(this.held.get(key)!==r)return false;
        r.ctx=null;r.page=null;outcome='forgotten';
      }else{
        const ctx=r.ctx,page=r.page;
        let pages;try{pages=[...ctx.pages()];}catch{return false;}
        if(KEEP_PERSON_TABS.enabled&&!await connectorOwnsAll(r,pages))return false;
        facts=await warmFacts(r);
        const same=()=>{try{const list=ctx.pages().filter(p=>!p.isClosed());return this.held.get(key)===r&&r.ctx===ctx&&r.page===page&&!page.isClosed()&&list.length===1&&list[0]===page;}catch{return false;}};
        if(!warmLockedClose(facts)||!same())return false;
        try{await r.close({context:ctx});}catch{return false;}
        if(this.held.get(key)!==r)return false;
        outcome='closed';
      }
    }catch{return false;}
    this.forget(key);this.warmStats.released_later++;
    warmLog('released_later',outcome,null,facts);
    return true;
  }
  // The existing retained-window path, as a local out: the other workers continue, it shows in status().out with reason
  // warm_surface, and resolveOuts / reviewResolved / showReview / close treat it like every other retained window.
  warmRetain(r){
    const since=new Date().toISOString(),key=this.keep(`warm:${r?.ownerJob??'window'}`,r,'warm_surface');
    this.markOut(key,{job_id:r?.ownerJob??null,code:'WORKER_REVIEW_REQUIRED',report:null,since,auth:false,warm:true});
    this.warmStats.retained++;
    try{this.warmOnOut?.({key,since});}catch{/* an alert never reaches the pool */}
    return key;
  }
  // Release-time parking, after today's own proof for closing passed ({safe:true,reason:'home'}). False: close as today.
  async warmPark(id,slot,r){
    try{
      const w=this.warm,m=r?.warm;
      if(!w||!m||this.stopping||this.torn||r.taskAuthInvalid||!this.#seedCurrent(m.seed))return false;
      if(m.jobs>=w.maxJobs||this.warmNow()-m.createdAt>=w.maxAgeMs){this.warmStats.discarded.limit++;return false;}
      if(await r.isAuthenticated()!==true)return false;
      if(this.warm!==w||this.stopping||this.torn||this.active.get(id)!==slot||r.taskAuthInvalid||!this.#seedCurrent(m.seed))return false;
      this.active.delete(id);this.parked.push({r,at:this.warmNow()});this.warmSchedule();
      return true;
    }catch{return false;}
  }
  // Acquire-time reuse: the most recently parked window first; an unusable one is settled and the next one tried. Reads only:
  // nothing is clicked, typed, navigated or reloaded. The caller commits the lease after the asynchronous proof.
  async warmCandidate(seed){
    while(this.#seedCurrent(seed)){
      const e=this.parked.pop();this.warmSchedule();
      if(!e)return null;
      let verdict;try{verdict=await this.warmUsable(e.r);}catch{verdict='unusable';}
      if(!this.#seedCurrent(seed))verdict='invalidated';
      if(this.stopping||this.torn)verdict='stopping';
      if(verdict==='ok')return e;
      await this.warmDiscard(e,verdict);
    }
    return null;
  }
  #warmLease(id,slot,r,seed){
    slot.runner=r;r.ownerJob=id;r.warm.jobs++;r.warmReused=true;
    delete r.taskAuthDiagnostics;delete r.authMessage;
    // Use this acquire's snapshot and refresh the opt-in without changing the window's own task seed.
    r.auth={cfg:workerConfig(this.owner,r.auth?.cfg),session:seed.snapshot};
    for(const set of [r.ownedPages,r.createdPages])if(set instanceof Set)for(const p of [...set])if(p!==r.page&&p.isClosed())set.delete(p);
    this.warmStats.reused++;this.warmStats.last_reuse_at=new Date(this.warmNow()).toISOString();
    return r;
  }
  async warmUsable(r){
    const w=this.warm,m=r?.warm;
    if(!w||!m)return 'unusable';
    if(!this.#seedCurrent(m.seed))return 'invalidated';
    if(m.jobs>=w.maxJobs||this.warmNow()-m.createdAt>=w.maxAgeMs)return 'limit';
    if(r.busy||r.taskAuthInvalid)return 'unusable';
    const ctx=r.ctx,page=r.page;
    const one=()=>{try{const list=ctx.pages().filter(p=>!p.isClosed());return r.ctx===ctx&&r.page===page&&!!page&&!page.isClosed()&&list.length===1&&list[0]===page;}catch{return false;}};
    if(!ctx||!one())return 'unusable';
    // The same proof a fresh window passes before it gets a job (no transition: any surface or sign-in need throws).
    await this.requireHome(r);
    return !r.taskAuthInvalid&&one()?'ok':'unusable';
  }
  // Runner.background()'s own first test: it replaces (closes) the owner's browser only when the owner is visible now and not
  // configured to stay visible. Parked windows in that browser would die with it, so they are settled first. Called only
  // when something is parked: with nothing parked, the handoff runs exactly as before.
  async warmBeforeHandoff(r){
    let hands=false;try{hands=r.headless===false&&!!r.browser&&r.auth?.cfg?.headless!==false;}catch{hands=false;}
    if(!hands)return;
    const inside=this.parked.filter(e=>{try{return e.r.ctx?.browser?.()===r.browser;}catch{return true;}});
    if(!inside.length)return;
    this.parked=this.parked.filter(e=>!inside.includes(e));this.warmSchedule();
    await Promise.all(inside.map(e=>this.warmDiscard(e,'invalidated')));
  }
  // Serializes review proofs: Connect's reviewResolved and the watch's resolveOuts never interleave.
  serial(fn){const run=this.lock.then(fn,fn);this.lock=run.catch(()=>{});return run;}
  keep(id,r,reason){let key=id;if(this.held.has(key))key=`${id}#${++this.seq}`;this.held.set(key,r);this.heldKeys.set(id,key);this.reasons.set(key,reason);return key;}
  heldKey(id){const key=this.heldKeys.get(id);return key!==undefined&&this.held.has(key)?key:null;}
  heldReason(key){return this.reasons.get(key)??null;}
  forget(key){this.held.delete(key);this.outs.delete(key);this.reasons.delete(key);this.autoTried.delete(key);for(const [id,k] of this.heldKeys)if(k===key)this.heldKeys.delete(id);}
  // Review fix 7: every out is also logged (same object), so the cluster rule counts windows that already returned to the pool.
  markOut(key,meta){if(!this.held.has(key))return;const m={...meta};this.outs.set(key,m);this.outLog.push(m);const cut=Date.now()-864e5;this.outLog=this.outLog.filter(x=>Date.parse(x.since)>=cut);}
  // True when every retained window is a local out (none belongs to a global review hold).
  outsLocal(){return this.held.size>0&&[...this.held.keys()].every(k=>this.outs.has(k));}
  // o-worker-hold: true when every retained window is a local out (no global review hold) AND lives in a browser other than
  // the main window's current browser, so nothing done to the main page, context or browser (a reconnect, its background
  // handoff, a close) can reach it. Read-only; any missing or unreadable fact is false (fail closed: lock repair keeps
  // refusing, as before). A worker opened while the main window was visible shares the main browser.
  // 0.18.49: that shared-browser case is also safe when the main window is visible and configured to stay visible (loaded
  // config headless:false, the production setting): Runner.background() then returns at once, so a reconnect on the open
  // main page never hands off to another browser and never closes this one (Nov 13 2026: the kept census window shared the
  // main browser, so the separate-browser rule alone left the Locked main page unrepaired). Without a loaded config, or
  // with a main window that may hand off, a retained window in the main browser still refuses.
  heldApart(){
    try{
      if(!this.held.size||!this.outsLocal())return false;
      const main=this.owner?.browser;
      const stays=this.owner?.headless===false&&this.owner?.auth?.cfg?.headless===false;
      for(const r of this.held.values()){const b=typeof r?.ctx?.browser==='function'?r.ctx.browser():null;if(!b||(b===main&&!stays))return false;}
      return true;
    }catch{return false;}
  }
  recentOuts(ms,now=Date.now(),{retainedOnly=false}={}){
    const outs=retainedOnly?[...this.outs.values()]:this.outLog;
    // Dec 8 2026: a parked window handed to the retained path (warm:true) never counts toward the cluster rule.
    return outs.filter(m=>!m.warm&&now-Date.parse(m.since)<=ms).length;
  }
  capacity(){return Math.max(0,this.limit-this.held.size);}
  #seedCurrent(seed){
    const r=this.owner,mark=r.taskAuthInvalid;
    return !!seed.context&&!!seed.page&&seed.revision===this.#authRevision&&r.browser===seed.browser&&r.ctx===seed.context&&r.page===seed.page&&
      !(mark?.context===seed.context&&mark?.anchor===seed.page);
  }
  #requireCurrentSeed(seed){
    if(!this.#seedCurrent(seed))throw new ReportError('SIGN_IN_REQUIRED','The main session changed during worker preparation.',409);
  }
  invalidateAuth(){const r=this.owner;this.#authRevision++;if(r.ctx&&r.page)r.taskAuthInvalid={context:r.ctx,anchor:r.page};
    // Dec 8 2026: parked windows leave the parked list now (synchronously) and are settled by the discard rule.
    if(this.parked.length)this.warmDiscardAll('invalidated');}
  async reviewBrowser(seed){
    if(!this.owner.headless)return seed.browser;
    if(this.browser?.isConnected())return this.browser;
    // A retained warning must stay in its original, operator-accessible surface.
    // The anchor can remain hidden; worker contexts use a separate visible browser.
    if(!this.launching)this.launching=launchRunnerBrowser(this.owner,this.owner.pw,{channel:'chrome',headless:false,chromiumSandbox:true}).then(b=>this.browser=b).finally(()=>{this.launching=null;});
    return this.launching;
  }
  async requireHome(r,transition){
    const modal=await r.modalError();
    const extra=()=>r.ctx.pages().some(p=>p!==r.page&&!p.isClosed());
    if(!modal&&!extra()&&!await r.isAuthenticated())throw new ReportError('SIGN_IN_REQUIRED','A browser worker needs renewed authentication.',409);
    if(!modal&&await r.reportReviewResolved()&&!extra())return;
    const issue=modal??new ReportError('WORKER_REVIEW_REQUIRED','The authenticated worker has an unexpected form, dialog or page. Review its original window.',409);
    const held=transition?await settleOpeningOverlay(r,issue,transition):issue;
    if(!held)return;
    if(held.code!=='SIGN_IN_REQUIRED'||extra())held.worker_review_required=true;
    throw held;
  }
  async prepare(){
    // 0.18.45: retained windows that are out of the pool do not stop the others; only a pool with no worker left does.
    if(this.held.size>=this.limit)throw new ReportError('WORKER_REVIEW_REQUIRED','Review every retained worker window and return it to Home before continuing.',409);
    if(this.preparing)return this.preparing;
    // Only the first job of a wave may restore the main session. Other jobs wait for it.
    this.preparing=(async()=>{
      const r=this.owner,revision=this.#authRevision;
      // A background handoff replaces the owner's browser; never while a retained window may live in it.
      // Dec 8 2026: parked windows that live in a browser the handoff would close are settled first (warmBeforeHandoff).
      try{if(!this.active.size){await r.open({interactive:false});if(!this.held.size&&this.parked.length)await this.warmBeforeHandoff(r);if(!this.held.size)await r.background();}}
      catch(e){if(MAIN_SURFACE.has(e?.code))e.main_surface=true;throw e;}
      const seed={revision,browser:r.browser,context:r.ctx,page:r.page};
      const held=await settleOpeningOverlay(r,await r.modalError());if(held){if(MAIN_SURFACE.has(held.code))held.main_surface=true;throw held;}
      this.#requireCurrentSeed(seed);
      if(!await r.isAuthenticated())throw new ReportError('SIGN_IN_REQUIRED','Parallel reads require a verified Divine session.',409);
      const home=await r.reportReviewResolved();
      this.#requireCurrentSeed(seed);
      if(!home||seed.context.pages().some(p=>p!==seed.page&&!p.isClosed()))throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','Return the dedicated PCNX window to clean Home before parallel reads.',409),{main_surface:true});
      const snapshot=await captureSession(seed.context,seed.page,{pages:[]});
      this.#requireCurrentSeed(seed);
      snapshot.session_storage=r.mergeTaskSeed({...r.auth?.session?.session_storage,...snapshot.session_storage},seed.page,seed.context);
      return {...seed,snapshot};
    })();
    try{return await this.preparing;}finally{this.preparing=null;}
  }
  async acquire(id){
    if(this.stopping)throw new ReportError('STOPPING','The worker pool is stopping.',503);
    if(this.active.has(id)||this.active.size>=this.capacity())throw new ReportError('BUSY','All browser workers are occupied.',409);
    // Reserve before the first await; queue and browser limits cannot oversubscribe.
    const slot={runner:null};const first=this.active.size===0;
    // prepare needs to see an empty pool for the first session restore.
    const ready=first?this.prepare():null;this.active.set(id,slot);
    let seed;
    try{
      seed=await (ready||this.prepare());
      const owner=this.owner;
      this.#requireCurrentSeed(seed);
      // Dec 8 2026 (warm windows): a parked window proved usable serves this job: no new context, no Home load, no routing.
      if(this.parked.length){
        const e=await this.warmCandidate(seed);
        if(e){
          if(this.stopping||this.torn)await this.warmDiscard(e,'stopping');
          else if(!this.#seedCurrent(seed))await this.warmDiscard(e,'invalidated');
          else if(this.active.get(id)===slot)return this.#warmLease(id,slot,e.r,seed);
          else{
            // The slot disappeared, not the lease. Restore the window's original idle deadline.
            const i=this.parked.findIndex(x=>x.at>e.at);this.parked.splice(i<0?this.parked.length:i,0,e);this.warmSchedule();
          }
        }
        this.#requireCurrentSeed(seed);
        // Follow-up 1: this job's slot was released while a parked window was being proved; nothing is opened for it.
        if(this.active.get(id)!==slot&&!this.stopping)throw Object.assign(new ReportError('BUSY','All browser workers are occupied.',409),{worker_capacity:true});
        // Capacity: parked + active + held never exceeds the limit; the oldest parked windows make room for a fresh one.
        while(this.parked.length&&this.parked.length+this.active.size+this.held.size>this.limit){const e=this.parked.shift();this.warmSchedule();await this.warmDiscard(e,'limit');}
        // A parked window that could not be closed went to the retained path and took this job's room: no window is opened
        // beyond the limit. The queue puts the job back in line (queue.mjs, worker_capacity); nothing was opened for it.
        if(this.active.size+this.held.size>this.limit)throw Object.assign(new ReportError('BUSY','All browser workers are occupied.',409),{worker_capacity:true});
      }
      const r=new Runner(owner.dir,owner.pw,{bootstrapTaskSession:owner.bootstrapTaskSession});slot.runner=r;
      r.headless=false;r.preserveTaskReview=true;r.auth={cfg:workerConfig(owner),session:seed.snapshot};
      // Dec 8 2026 (own page): the window asks the pool whether warm windows are on now (Runner.ownPageAllowed; read only).
      r.warmOn=()=>!!this.warm;
      this.#requireCurrentSeed(seed);
      const browser=await this.reviewBrowser(seed);
      if(!this.stopping)this.#requireCurrentSeed(seed);
      if(this.stopping)throw new ReportError('STOPPING','The worker pool is stopping.',503);
      r.ctx=await newRunnerContext(owner,browser,{acceptDownloads:true,storageState:seed.snapshot.storage_state});
      // Dec 8 2026 (warm windows, only when on): the window's birth time, jobs served and the owner identity it was seeded from.
      if(this.warm){const {snapshot,...identity}=seed;this.warmStats.opened++;r.warm={createdAt:this.warmNow(),jobs:1,seed:identity};r.warmReused=false;}
      // DEFECT-WORKERS-03 (Dec 3 2026): the worker's own close is installed as soon as its context exists. Before, a pool
      // close() racing this acquire (during installSessionStorage) reached the inherited Runner.close, which only forgot the
      // context (a worker runner has no browser to close), so the new, still empty context stayed open.
      r.close=async({context=r.ctx}={})=>{if(r.ctx!==context)throw new ReportError('WORKER_REVIEW_REQUIRED','The worker context changed before teardown.',409);const page=r.page;await context?.close();if(r.ctx===context&&r.page===page){r.ctx=null;r.page=null;}};
      if(this.stopping)throw new ReportError('STOPPING','The worker pool is stopping.',503);
      this.#requireCurrentSeed(seed);
      r.ctx.setDefaultTimeout(25000);r.ctx.setDefaultNavigationTimeout(60000);
      // Provenance (0.18.45, review fix 3): owned means opened by the connector, as in auth.mjs routing: the anchor and task pages the
      // connector creates through this context's newPage, plus popups whose opener is already owned. A tab a person opens in the
      // visible worker window (Ctrl+T) is not owned, so the window is never auto-closed (harmless-close.mjs reason 'provenance').
      const owned=new Set(),created=new Set();r.ownedPages=owned;r.createdPages=created;r.ownerJob=id;
      const track=p=>{if(!p||owned.has(p))return;owned.add(p);p.on?.('popup',track);};
      if(typeof r.ctx.newPage==='function'){const newPage=r.ctx.newPage.bind(r.ctx);r.ctx.newPage=async(...a)=>{const p=await newPage(...a);created.add(p);track(p);return p;};}
      await installSessionStorage(r.ctx,seed.snapshot.session_storage);
      this.#requireCurrentSeed(seed);
      r.canConnect=async()=>false;r.canAutoSignIn=async()=>false;r.saveSession=async()=>false;r.background=async()=>{};
      // A worker never launches a browser, reads credentials or updates the owner's session cache.
      r.open=async()=>{if(!await r.isAuthenticated())throw new ReportError('SIGN_IN_REQUIRED','A browser worker needs renewed authentication.',409);return r.status();};
      r.page=await r.ctx.newPage();this.#requireCurrentSeed(seed);
      await r.page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      this.#requireCurrentSeed(seed);
      // Propagation: prepare() verified the owner at authenticated clean Home; this routes a new worker context.
      const restored=await r.bootstrapTaskSession(r.page,()=>r.isAuthenticated(),{propagate:true});
      this.#requireCurrentSeed(seed);
      // An owned authentication transition may briefly remain after Home reports a restored session.
      const ctx=r.ctx,page=r.page;
      const canContinue=()=>!this.stopping&&this.active.get(id)===slot&&r.ctx===ctx&&r.page===page&&!page.isClosed()&&
        this.#seedCurrent(seed);
      const observe=restored.ready||restored.reason==='timeout';
      await this.requireHome(r,observe?{restoredPopups:restored.popups??[],canContinue}:undefined);
      this.#requireCurrentSeed(seed);
      if(!observe)throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The authenticated worker did not finish safe startup. Review its original window.',409),{worker_review_required:true});
      if(!canContinue())throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The worker session changed during startup. Review its original window.',409),{worker_review_required:true});
      return r;
    }catch(e){
      const r=slot.runner;
      if(r?.page&&!e.worker_review_required)try{await this.requireHome(r);}catch(surface){if(surface.worker_review_required)e=surface;}
      if(r&&e.code==='SIGN_IN_REQUIRED'&&this.#seedCurrent(seed))e.worker_auth_failed=true;
      if(e.worker_review_required){
        this.keep(id,r,'startup_surface');
        try{
          const ownedPopupCount=r?.ctx?.pages().filter(p=>p!==r.page&&!p.isClosed()&&r.ownedPages?.has(p)).length;
          e.report_failure={primary_stage:'report_setup',primary_code:reportCode(e.code),surface:await reportSurface(r?.page,{ownedPopupCount})};
        }catch{/* Diagnostic collection cannot change the held worker's outcome. */}
      }
      else try{await slot.runner?.ctx?.close();}catch{this.keep(id,slot.runner,'cleanup_failed');e=new ReportError('WORKER_CLEANUP_FAILED','A worker session could not close and requires review.',409);}
      this.active.delete(id);throw e;
    }
  }
  // completed (Dec 8 2026): Queue.execute says the job completed; only such a window may be parked (warm windows).
  async release(id,{preserve=false,interrupted=false,completed=false}={}){
    const slot=this.active.get(id);if(!slot)return;
    const r=slot.runner;
    try{
      if(!interrupted&&preserve){this.keep(id,r,'preserved');return false;}
      // 0.18.45: the shutdown-surface reason is kept (a fixed enum) so a retained window says why it was retained.
      const surface=interrupted?{safe:true}:await r.shutdownSurface();
      if(!surface.safe){this.keep(id,r,surface.reason||'surface_unsafe');return false;}
      // Dec 8 2026 (warm windows; never when off): parked instead of closed, only on today's own condition for closing.
      if(this.warm&&!interrupted&&completed===true&&surface.reason==='home'&&await this.warmPark(id,slot,r))return true;
      await r.close();return true;
    }catch{this.keep(id,r,'close_failed');return false;}
    finally{this.active.delete(id);}
  }
  // 0.18.45 (owner's allow-list): one attempt per retained window. Never after a failed close; see harmless-close.mjs.
  async autoCloseHeld(key,{job,error}={}){
    const r=this.held.get(key);
    if(!r)return {closed:false,reason:'not_held'};
    if(!this.autoCloseEnabled)return {closed:false,reason:'disabled'};
    if(this.autoTried.has(key))return {closed:false,reason:'already_tried'};
    this.autoTried.add(key);
    if(['cleanup_failed','close_failed'].includes(this.reasons.get(key)))return {closed:false,reason:'close_path_failed'};
    return this.serial(async()=>{
      if(this.held.get(key)!==r)return {closed:false,reason:'changed'};
      // Dec 5 2026 (switch evidence, DEFECT-WORKERS-07): with switch_evidence on, the classifier's existing observer counts
      // what each Home page holds and what the stricter clean Home would say (one count read per Home page). Verdict unchanged.
      const observe=switchEvidenceOn()?o=>recordSwitchEvidence('home_classify',homeClassifyFacts(o)):undefined;
      const res=await autoClose(r,observe?{job,error,owner:this.owner,observe}:{job,error,owner:this.owner});
      if(res.closed){
        this.forget(key);this.autoClosed++;
        this.autoCloseLast={at:new Date().toISOString(),rule:res.rule,code:error?.code??null,report:job?.filters?.report??null,home_verified:!!res.verified};
      }
      return res;
    });
  }
  // 0.18.45: an out-of-pool window that a person returned to clean Home rejoins the pool. Same per-page proof and
  // final fence as reviewResolved, applied to one retained window while the other workers keep running.
  async resolveOuts(){
    // Follow-up 1: a warm out the Home proof did not release gets the warm discard rule again (warmReleaseLater).
    return this.serial(async()=>{let n=0;for(const key of [...this.outs.keys()])if(await this.resolveOne(key)||this.outs.get(key)?.warm===true&&await this.warmReleaseLater(key))n++;return n;});
  }
  async resolveClosed(){
    return this.serial(async()=>{
      let count=0;
      if(!this.active.size)for(const key of [...this.held.keys()])if(await this.resolveOne(key,{closedOnly:true}))count++;
      return count;
    });
  }
  async resolveOne(key,{closedOnly=false}={}){
    const r=this.held.get(key);
    if(!r?.ctx||typeof r.ctx.pages!=='function'||typeof r.workerTeardownHome!=='function')return false;
    let pages;
    try{pages=[...r.ctx.pages()];if(closedOnly&&pages.length||new Set(pages).size!==pages.length||pages.some(p=>p.isClosed())||!pages.length&&!anchorGone(r.page))return false;}catch{return false;}
    const ctx=r.ctx,page=r.page,x={id:key,r,ctx,page,pages};
    if(KEEP_PERSON_TABS.enabled&&!await connectorOwnsAll(r,pages))return false;
    if(!KEEP_PERSON_TABS.enabled&&switchEvidenceOn())personTabEvidence(r,pages,closedOnly?'resolve_closed':'resolve_out');
    const same=()=>{try{return this.held.get(key)===r&&r.ctx===ctx&&r.page===page&&ctx.pages().length===pages.length&&ctx.pages().every(p=>pages.includes(p)&&!p.isClosed())&&(pages.length>0||anchorGone(page));}catch{return false;}};
    try{if(!await this.proveHeld(x,same)||!same())return false;}catch{return false;}
    if(pages.length&&(!await teardownFence(pages)||!same()||pages.some(p=>p.url()!==origin+'/#/home')))return false;
    try{await r.close({context:ctx});}catch{return false;}
    if(this.held.get(key)!==r||!(r.ctx===null&&r.page===null||r.ctx===ctx&&r.page===page))return false;
    this.forget(key);return true;
  }
  // The single retained-worker Home proof: every captured page, the inventory rechecked around each read.
  async proveHeld(x,same){for(const p of x.pages){
    if(!same(x))return false;
    x.r.page=p;let ok;
    try{ok=await x.r.workerTeardownHome({allowedPages:x.pages});}
    finally{if(x.r.ctx===x.ctx&&x.r.page===p)x.r.page=x.page;}
    if(!ok||!same(x))return false;
  }return true;}
  reviewResolved(){return this.serial(()=>this.reviewAll());}
  async reviewAll(){
    if(this.active.size)return false;
    const captured=[];
    try{for(const [id,r] of this.held){
      if(!r?.ctx||typeof r.ctx.pages!=='function')return false;
      const found=r.ctx.pages();if(!Array.isArray(found)||new Set(found).size!==found.length||found.some(p=>p.isClosed())||!found.length&&!anchorGone(r.page))return false;
      captured.push({id,r,ctx:r.ctx,page:r.page,pages:[...found]});
    }}catch{return false;}
    if(KEEP_PERSON_TABS.enabled)for(const x of captured)if(!await connectorOwnsAll(x.r,x.pages))return false;
    if(!KEEP_PERSON_TABS.enabled&&switchEvidenceOn())for(const x of captured)personTabEvidence(x.r,x.pages,'review');
    const pending=new Map(captured.map(x=>[x.id,x.r]));
    const same=x=>{try{return !this.active.size&&this.held.size===pending.size&&[...this.held].every(([id,r])=>pending.get(id)===r)&&this.held.get(x.id)===x.r&&x.r.ctx===x.ctx&&x.r.page===x.page&&x.ctx.pages().length===x.pages.length&&x.ctx.pages().every(p=>x.pages.includes(p)&&!p.isClosed())&&(x.pages.length>0||anchorGone(x.page));}catch{return false;}};
    const prove=x=>this.proveHeld(x,same);
    for(const x of captured)if(!await prove(x))return false;
    for(const x of captured){
      // Recheck survivors after every asynchronous proof/close, with the closing target checked last.
      for(const y of captured)if(y!==x&&pending.has(y.id)&&!await prove(y))return false;
      if(!await prove(x))return false;
      const remaining=captured.filter(y=>pending.has(y.id));
      if(!await teardownFence(remaining.flatMap(y=>y.pages))||remaining.some(y=>!same(y)||y.pages.some(p=>p.url()!==origin+'/#/home')))return false;
      try{await x.r.close({context:x.ctx});}catch{return false;}
      if(this.active.size||this.held.size!==pending.size||[...this.held].some(([id,r])=>pending.get(id)!==r)||!(x.r.ctx===null&&x.r.page===null||x.r.ctx===x.ctx&&x.r.page===x.page))return false;
      this.forget(x.id);pending.delete(x.id);
    }
    return !this.active.size&&!this.held.size;
  }
  async showReview(){for(const r of this.held.values())for(const p of r.ctx?.pages()||[])if(!p.isClosed())await p.bringToFront();}
  async cancel(){
    this.stopping=true;
    // Dec 8 2026 (warm windows): parked windows are settled by the discard rule alongside today's closes, within a bound
    // (a page still being read then finishes on its own; close() reaches it). Nothing parked: exactly as before.
    const parked=this.parked.length?this.warmStop():null;
    try{
    // Dec 5 2026 (switch evidence): with switch_evidence on, each window is first noted (inventory in hand, plus one fence read
    // that is never awaited), then closed exactly as before.
    if(!CAREFUL_CANCEL.enabled){for(const slot of this.active.values()){if(switchEvidenceOn())cancelEvidence(slot.runner);await slot.runner?.ctx?.close();}return;}
    // DEFECT-WORKERS-04 (switch CAREFUL_CANCEL, off by default): close only the workers proved, within the budget, to be
    // one page at clean authenticated Home; every other window stays open. All proofs run at once, so a page that never
    // answers costs at most CAREFUL_CANCEL.proofMs and the abort stays bounded.
    const slots=[...this.active.values()];
    const proved=await Promise.all(slots.map(slot=>this.cancelProof(slot.runner)));
    for(const [i,slot] of slots.entries())if(proved[i]&&slot.runner?.ctx===proved[i])await proved[i].close();
    }finally{if(parked)await parked;}
  }
  async warmStop(){let timer;try{await Promise.race([this.warmDiscardAll('stopping'),new Promise(resolve=>{timer=setTimeout(resolve,WARM_READ_MS+1000);timer.unref?.();})]);}catch{/* never reaches the abort */}finally{clearTimeout(timer);}}
  // Resolves to the worker's context when its only page is proved at clean authenticated Home (the single retained-window
  // Home proof, proveHeld, then the final DOM fence) within CAREFUL_CANCEL.proofMs; otherwise null. Never throws or clicks.
  async cancelProof(r){
    const ctx=r?.ctx,page=r?.page;let timer;
    try{
      if(!ctx||!page||page.isClosed())return null;
      const pages=ctx.pages();
      if(!Array.isArray(pages)||pages.length!==1||pages[0]!==page)return null;
      const unchanged=()=>{try{return r.ctx===ctx&&r.page===page&&!page.isClosed()&&ctx.pages().length===1&&ctx.pages()[0]===page;}catch{return false;}};
      const proof=(async()=>await this.proveHeld({r,ctx,page,pages},unchanged)&&unchanged()&&await teardownFence(pages)&&unchanged()&&page.url()===origin+'/#/home')();
      const ok=await Promise.race([proof.catch(()=>false),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),CAREFUL_CANCEL.proofMs);})]);
      return ok===true?ctx:null;
    }catch{return null;}finally{clearTimeout(timer);}
  }
  // DEFECT-WORKERS-02 (Dec 3 2026): a window whose close fails no longer stops teardown. Every window gets the same close
  // as before, in the same order, then the separate review browser, then the bookkeeping is cleared; the first failure
  // is then thrown unchanged, so a caller sees the same rejection it saw when the loop stopped at that window.
  async close(){
    this.stopping=true;this.torn=true;let failed=null;
    const attempt=async fn=>{try{await fn();}catch(e){failed??={e};}};
    for(const slot of this.active.values())await attempt(()=>slot.runner?.close());
    for(const r of this.held.values())await attempt(()=>r.close());
    // Dec 8 2026 (warm windows): parked windows, and any still being settled, get the same close as the windows above.
    for(const e of this.warmTakeAll()){this.warmStats.discarded.stopping++;await attempt(()=>e.r.close());}
    for(const r of [...this.warmSettling])await attempt(()=>r.close());
    if(this.browser&&this.browser!==this.owner.browser)await attempt(()=>this.browser.close());
    this.browser=null;this.active.clear();this.held.clear();this.outs.clear();this.reasons.clear();this.heldKeys.clear();
    if(failed)throw failed.e;
  }
}
