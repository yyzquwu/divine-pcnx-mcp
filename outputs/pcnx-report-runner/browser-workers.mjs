import {Runner,ReportError,origin,HOME_URL,homeSurfaceBlocked,homeDomVerified} from './report.mjs';
import {opaqueShadowClear} from './opaque-shadow.mjs';
import {captureSession,installSessionStorage} from './session.mjs';
import {reportById} from './catalog.mjs';
import {isWorkerDocumentAction} from './documents.mjs';
import {autoClose} from './harmless-close.mjs';
import {settleOpeningOverlay} from './auth.mjs';
import {lockedHome} from './idle-session.mjs';
import {reportCode,reportSurface} from './report-diagnostics.mjs';
import {originalViewerPages} from './report-viewer-proof.mjs';
// 0.18.45: a main-session surface found while preparing a wave is not this job's doing (hold-policy.mjs mainSurface).
const MAIN_SURFACE=new Set(['UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','REPORT_DATE_REVIEW_REQUIRED']);

export function workerCount(value=4){
  if(!/^[1-4]$/.test(String(value)))throw new ReportError('INVALID_CONFIG','PCNX_BROWSER_WORKERS must be an integer from 1 to 4.');
  return Number(value);
}
// Billing, discovery and eligibility inquiries retain exclusive browser ownership.
export const parallelRead=f=>f?.report==='patient-documents'
  ? isWorkerDocumentAction(f.action)
  : !!reportById(f?.report);

// An additive, read-only final DOM fence. Native Home/auth proofs remain mandatory.
async function teardownFence(pages){
 const start=performance.now();let timer;
 try{
  const proof=await Promise.race([Promise.all(pages.map(p=>homeDomVerified(p))),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);
  return performance.now()-start<3000&&proof?.every(ok=>ok===true)===true;
 }catch{return false;}finally{clearTimeout(timer);}
}

function workerAtHome(r,ctx,page){
  try{return !!ctx&&!!page&&r.ctx===ctx&&r.page===page&&ctx.pages().length===1&&ctx.pages()[0]===page&&!page.isClosed()&&page.url()===`${origin}/#/home`;}catch{return false;}
}

async function workerHomeForClose(r,ctx,page){
  try{return workerAtHome(r,ctx,page)&&await r.workerTeardownHome()&&await teardownFence([page])&&workerAtHome(r,ctx,page);}catch{return false;}
}

export class BrowserWorkers {
  constructor(owner,limit=4,{autoClose=true}={}){this.owner=owner;this.limit=workerCount(limit);this.active=new Map();this.held=new Map();this.preparing=null;
    // 0.18.45: retained windows are keyed uniquely (a resumed job can be retained twice); outs are held windows taken
    // out of the pool while the other workers continue. Reasons and outs are fixed enums, codes and times only.
    this.heldKeys=new Map();this.retained=new Map();this.reasons=new Map();this.outs=new Map();this.outLog=[];this.autoTried=new Set();this.seq=0;this.lock=Promise.resolve();
    this.autoCloseEnabled=autoClose!==false;this.autoClosed=0;this.autoCloseLast=null;}
  status(){return {limit:this.limit,active:this.active.size,review_required:this.held.size,isolation:'browser_context',available:Math.max(0,this.limit-this.held.size),
    out:[...this.outs].map(([key,m])=>({job_id:m.job_id,code:m.code,report:m.report,since:m.since,reason:this.reasons.get(key)??null})),
    auto_close:{enabled:this.autoCloseEnabled,closed:this.autoClosed,last:this.autoCloseLast}};}
  // Serializes review proofs: Connect's reviewResolved and the watch's resolveOuts never interleave.
  serial(fn){const run=this.lock.then(fn,fn);this.lock=run.catch(()=>{});return run;}
  keep(id,r,reason,original){
    let key=id;if(this.held.has(key))key=`${id}#${++this.seq}`;
    original??=r?.taskReviewOrigin;
    const {ctx,page}=original??r??{};
    let pages;
    try{
      const found=original?.pages??ctx?.pages();
      if(Array.isArray(found)&&new Set(found).size===found.length)pages=[...new Set([...found,...(page?[page]:[])])];
    }catch{/* An unreadable inventory cannot prove a lost or clean surface. */}
    this.retained.set(key,{r,ctx,page,pages,noInitialPage:original?.noInitialPage===true,missing:new Set(),gone:false,proving:null,closing:false});
    this.held.set(key,r);this.heldKeys.set(id,key);this.reasons.set(key,reason);this.workerReviewKeep?.(key,id);return key;
  }
  heldKey(id){const key=this.heldKeys.get(id);return key!==undefined&&this.held.has(key)?key:null;}
  heldReason(key){return this.reasons.get(key)??null;}
  forget(key,verified=false){this.workerReviewForget?.(key,verified);this.held.delete(key);this.retained.delete(key);this.outs.delete(key);this.reasons.delete(key);this.autoTried.delete(key);for(const [id,k] of this.heldKeys)if(k===key)this.heldKeys.delete(id);}
  heldSurface(key){
    const hold=this.retained.get(key);
    if(!hold)return null;
    const {r,ctx,page,pages,missing}=hold;
    const state={loss:missing.size||(hold.noInitialPage?1:0),gone:false,reviewable:false,pages:[]};
    if(hold.closing)return state;
    try{
      if(!ctx)return state;
      const browser=ctx.browser?.(),disconnected=browser?.isConnected?.()===false;
      if(!pages?.length&&disconnected)return {...state,loss:Math.max(1,state.loss),gone:this.held.get(key)===r};
      if(!pages)return state;
      for(const p of originalViewerPages(r,ctx))if(!pages.includes(p))pages.push(p);
      const live=disconnected?[]:ctx.pages().filter(p=>!p.isClosed());
      if(hold.noInitialPage&&!pages.length){
        const owned=this.held.get(key)===r&&r.ctx===ctx&&!r.page,absent=disconnected||browser?.contexts?.().includes(ctx)===false;
        return {...state,gone:!live.length&&absent&&(owned||!r.ctx&&!r.page),reviewable:owned&&!absent&&!live.length};
      }
      if(!pages.length)return state;
      if(!disconnected&&new Set(live).size!==live.length)return state;
      if(hold.gone)return {...state,gone:live.length===0&&this.held.get(key)===r&&
        (r.ctx===null&&r.page===null||r.ctx===ctx&&r.page===page)};
      for(const p of pages)if(!live.includes(p))missing.add(p);
      const confirmedLoss=disconnected||[...missing].every(p=>p.isClosed());
      const originalAnchor=r?.page===page||(hold.proving!==null&&r?.page===hold.proving)||
        (confirmedLoss&&missing.has(page)&&(r?.page==null||pages.includes(r.page)));
      const retained=this.held.get(key)===r;
      const owned=retained&&r?.ctx===ctx&&originalAnchor;
      const exact=live.every(p=>pages.includes(p)&&!missing.has(p));
      const allLost=confirmedLoss&&!live.length&&missing.size===pages.length;
      const emptyOwned=allLost&&owned&&browser?.contexts?.().includes(ctx)===true&&!disconnected;
      return {loss:missing.size,
        gone:retained&&allLost&&!emptyOwned&&(owned||r.ctx===null&&r.page===null),
        reviewable:owned&&confirmedLoss&&exact&&(live.length>0||emptyOwned),pages:live.filter(p=>pages.includes(p)&&!missing.has(p))};
    }catch{return state;}
  }
  presentHeldReview(guard){
    return this.serial(async()=>{
      for(const [key,hold] of this.retained){
        if(hold.r?.headless!==false)continue;
        for(const p of this.heldSurface(key).pages){
          guard();
          if(!this.heldSurface(key).pages.includes(p)||hold.r.ownedPages&&!hold.r.ownedPages.has(p))continue;
          try{await p.bringToFront();}catch{if(this.heldSurface(key).pages.includes(p))throw new ReportError('WORKER_REVIEW_WINDOW_REQUIRED','Focus the surviving worker window and return its original pages to clean authenticated Home.',409);}
        }
      }
    });
  }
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
  // Outs (sign-in outs included) taken within ms, whether or not the window is still out.
  recentOuts(ms,now=Date.now()){return this.outLog.filter(m=>now-Date.parse(m.since)<=ms).length;}
  capacity(){return Math.max(0,this.limit-this.held.size);}
  invalidateAuth(){const r=this.owner;if(r.ctx&&r.page)r.taskAuthInvalid={context:r.ctx,anchor:r.page};}
  async reviewBrowser(seed){
    if(!this.owner.headless)return seed.browser;
    if(this.browser?.isConnected())return this.browser;
    // A retained warning must stay in its original, operator-accessible surface.
    // The anchor can remain hidden; worker contexts use a separate visible browser.
    if(!this.launching)this.launching=this.owner.pw.chromium.launch({channel:'chrome',headless:false,chromiumSandbox:true}).then(b=>this.browser=b).finally(()=>{this.launching=null;});
    return this.launching;
  }
  async requireHome(r,{context=r.ctx,page=r.page,restoredPopups,canContinue=()=>true}={}){
    const review=()=>new ReportError('WORKER_REVIEW_REQUIRED','The worker startup surface requires review in its original window.',409);
    const owns=()=>context&&page&&r.ctx===context&&r.page===page&&!page.isClosed()&&context.pages().includes(page)&&page.url()===HOME_URL;
    const alone=()=>owns()&&context.pages().length===1;
    const inspect=async()=>{
      if(!owns())return review();
      const modal=await r.modalError(page);
      if(modal||await homeSurfaceBlocked(page,{allowLogin:true}))return modal??review();
      const pages=context.pages();
      if(await r.reportReviewResolved({allowedPages:pages})&&owns()){
        if(alone())return null;
        if(context.pages().every(p=>p===page||!p.isClosed()&&p.url()==='about:blank'))return Object.assign(review(),{worker_blank_startup_popup:true});
      }
      if(await page.locator('#app-login-niam-login-button:visible').count()===1&&await opaqueShadowClear(page)&&await page.evaluate(lockedHome,{idleLogin:true})&&alone()){
        return Object.assign(new ReportError('SIGN_IN_REQUIRED','A browser worker needs renewed authentication.',409),{worker_auth_failed:true});
      }
      return review();
    };
    let issue;
    try{
      issue=await inspect();
      if(issue&&!issue.worker_auth_failed&&restoredPopups&&owns()&&!await homeSurfaceBlocked(page,{allowLogin:true,allowDialogs:true})){
        const remaining=await settleOpeningOverlay(r,issue,{restoredPopups,canContinue});
        issue=!remaining||remaining.worker_blank_startup_popup?await inspect():remaining;
      }
    }catch{issue=review();}
    if(issue&&!issue.worker_auth_failed&&issue.code==='SIGN_IN_REQUIRED')issue=review();
    if(issue){
      if(!issue.worker_auth_failed)issue.worker_review_required=true;
      throw issue;
    }
  }
  async prepare(){
    // 0.18.45: retained windows that are out of the pool do not stop the others; only a pool with no worker left does.
    if(this.held.size>=this.limit)throw new ReportError('WORKER_REVIEW_REQUIRED','Review every retained worker window and return it to Home before continuing.',409);
    if(this.preparing)return this.preparing;
    // Only the first job of a wave may restore the main session. Other jobs wait for it.
    this.preparing=(async()=>{
      const r=this.owner;
      // A background handoff replaces the owner's browser; never while a retained window may live in it.
      try{if(!this.active.size){await r.open({interactive:false});if(!this.held.size)await r.background();}}
      catch(e){if(MAIN_SURFACE.has(e?.code))e.main_surface=true;throw e;}
      const held=await settleOpeningOverlay(r,await r.modalError());if(held){if(MAIN_SURFACE.has(held.code))held.main_surface=true;throw held;}
      if(!await r.isAuthenticated())throw new ReportError('SIGN_IN_REQUIRED','Parallel reads require a verified Divine session.',409);
      if(!await r.reportReviewResolved()||r.ctx.pages().some(p=>p!==r.page&&!p.isClosed()))throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','Return the dedicated PCNX window to clean Home before parallel reads.',409),{main_surface:true});
      const snapshot=await captureSession(r.ctx,r.page,{pages:[]});
      snapshot.session_storage=r.mergeTaskSeed({...r.auth?.session?.session_storage,...snapshot.session_storage},r.page,r.ctx);
      return {snapshot,browser:r.browser,context:r.ctx,page:r.page};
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
    let browser,context,page,began=false;
    try{
      const seed=await (ready||this.prepare()),owner=this.owner;
      if(owner.browser!==seed.browser||owner.ctx!==seed.context||owner.page!==seed.page)throw new ReportError('SIGN_IN_REQUIRED','The main session changed during worker preparation.',409);
      const r=new Runner(owner.dir,owner.pw,{bootstrapTaskSession:owner.bootstrapTaskSession});slot.runner=r;
      r.headless=false;r.preserveTaskReview=true;r.auth={cfg:{auto_sign_in:false,reuse_session:false,headless:false},session:seed.snapshot};
      browser=await this.reviewBrowser(seed);
      if(this.stopping)throw new ReportError('STOPPING','The worker pool is stopping.',503);
      this.workerReviewBegin?.(id);
      began=true;
      context=await browser.newContext({acceptDownloads:true,storageState:seed.snapshot.storage_state});
      if(r.ctx||r.page)throw new ReportError('WORKER_REVIEW_REQUIRED','The worker context changed during creation.',409);
      r.ctx=context;
      r.close=async({context=r.ctx}={})=>{if(r.ctx!==context)throw new ReportError('WORKER_REVIEW_REQUIRED','The worker context changed before teardown.',409);const page=r.page;await context?.close();if(r.ctx===context&&r.page===page){r.ctx=null;r.page=null;}};
      if(this.stopping)throw new ReportError('STOPPING','The worker pool is stopping.',503);
      r.ctx.setDefaultTimeout(25000);r.ctx.setDefaultNavigationTimeout(60000);
      // Provenance (0.18.45, review fix 3): owned means opened by the connector, as in auth.mjs routing: the anchor and task pages the
      // connector creates through this context's newPage, plus popups whose opener is already owned. A tab a person opens in the
      // visible worker window (Ctrl+T) is not owned, so the window is never auto-closed (harmless-close.mjs reason 'provenance').
      const owned=new Set(),created=new Set();r.ownedPages=owned;r.createdPages=created;r.ownerJob=id;
      const track=p=>{if(!p||owned.has(p))return;owned.add(p);p.on?.('popup',track);};
      if(typeof r.ctx.newPage==='function'){const newPage=r.ctx.newPage.bind(r.ctx);r.ctx.newPage=async(...a)=>{const p=await newPage(...a);created.add(p);track(p);return p;};}
      await installSessionStorage(r.ctx,seed.snapshot.session_storage);
      r.canConnect=async()=>false;r.canAutoSignIn=async()=>false;r.saveSession=async()=>false;r.background=async()=>{};
      // A worker never launches a browser, reads credentials or updates the owner's session cache.
      r.open=async()=>{if(!await r.isAuthenticated())throw new ReportError('SIGN_IN_REQUIRED','A browser worker needs renewed authentication.',409);return r.status();};
      if(r.ctx!==context||r.page||context.pages().length)throw new ReportError('WORKER_REVIEW_REQUIRED','The worker context changed before opening its startup page.',409);
      page=await context.newPage();
      if(r.ctx!==context||r.page)throw new ReportError('WORKER_REVIEW_REQUIRED','The worker window changed while opening its startup page.',409);
      r.page=page;await page.goto(`${origin}/#/home`,{waitUntil:'domcontentloaded'});
      // Propagation: prepare() verified the owner at authenticated clean Home; this routes a new worker context.
      const canContinue=()=>!this.stopping&&this.active.get(id)===slot&&r.ctx===context&&r.page===page&&!page.isClosed()&&context.pages().includes(page)&&
        owner.browser===seed.browser&&owner.ctx===seed.context&&owner.page===seed.page;
      const restored=await r.bootstrapTaskSession(page,()=>r.isAuthenticated(page),{propagate:true,canContinue});
      if(!restored.ready){
        await this.requireHome(r,{context,page});
        throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The authenticated worker did not finish safe startup. Review its original window.',409),{worker_review_required:true});
      }
      // An owned authentication transition may briefly remain after Home reports a restored session.
      await this.requireHome(r,{context,page,restoredPopups:restored.popups??[],canContinue});
      if(!canContinue())throw Object.assign(new ReportError('WORKER_REVIEW_REQUIRED','The worker session changed during startup. Review its original window.',409),{worker_review_required:true});
      // The task may change r.page; only the original worker Home can qualify for teardown.
      const original=Object.freeze({ctx:context,page});
      Object.defineProperty(slot,'original',{value:original});
      Object.defineProperty(r,'workerOrigin',{value:original});
      return r;
    }catch(e){
      const r=slot.runner;
      // No context handle returned, and no page was opened by this request. Keep the
      // durable checkpoint available to attended recovery instead of inventing a held window.
      if(began&&!context){
        this.workerReviewRelease?.(id,false);
        this.active.delete(id);
        throw new ReportError('WORKER_REVIEW_ACK_REQUIRED','Worker context creation could not be verified. Review this interrupted request on the control page.',409);
      }
      const original=()=>{
        let pages=null;try{pages=[...context.pages()];}catch{}
        if(page&&pages&&!pages.includes(page))pages.unshift(page);
        return {ctx:context,page:page??r.page,pages,noInitialPage:!!context&&!page&&!r.page&&pages?.length===0};
      };
      const safeEmpty=()=>{
        try{return context&&r.ctx===context&&!r.page&&browser.contexts().includes(context)&&context.pages().length===0;}catch{return false;}
      };
      if(began&&!e?.worker_review_required)try{
        if(page)try{await this.requireHome(r,{context,page});}catch(surface){
          if(!surface.worker_auth_failed)throw surface;
          e=surface;
        }
        if(page?!workerAtHome(r,context,page):!safeEmpty())throw new ReportError('WORKER_REVIEW_REQUIRED','The original startup window changed before cleanup.',409);
      }catch(surface){
        e=surface;
        e.worker_review_required=true;
      }
      if(began&&e?.worker_review_required){
        if(!e.worker_blank_startup_popup)r.requiresManualStartupReview=true;
        this.keep(id,r,'startup_surface',original());
        try{
          const ownedPopupCount=original().pages.filter(p=>p!==page&&!p.isClosed()&&r.ownedPages?.has(p)).length;
          e.report_failure={primary_stage:'report_setup',primary_code:reportCode(e.code),surface:await reportSurface(page,{ownedPopupCount})};
        }catch{/* Diagnostic collection cannot change the held worker's outcome. */}
      }
      else if(began)try{
        await context.close();
        if(r.ctx!==context||(r.page??undefined)!==page||context.pages().length||!page&&browser.contexts().includes(context))throw Error('Worker ownership changed during startup cleanup.');
        this.workerReviewRelease?.(id,true);
      }catch{this.keep(id,r,'cleanup_failed',original());e=new ReportError('WORKER_CLEANUP_FAILED','A worker session could not close and requires review.',409);}
      this.active.delete(id);throw e;
    }
  }
  retainActive(id,slot,reason,{finished=false}={}){
    const {runner:r,original:{ctx,page}}=slot,task=r.taskReviewOrigin;
    const existing=this.retained.get(slot.heldKey);
    const pages=new Set([page,...(existing?.pages??[]),...(task?.ctx===ctx?task.pages:[]),...originalViewerPages(r,ctx)]);
    try{for(const p of ctx.pages())pages.add(p);}catch{/* Keep the pages already recorded. */}
    // A finished document can leave the runner pointing at its now-retained task page.
    if(finished&&task?.taskPage&&task.ctx===ctx&&r.ctx===ctx&&r.page===task.taskPage&&!page.isClosed())r.page=page;
    if(existing)existing.pages=[...pages];
    else slot.heldKey=this.keep(id,r,reason,{ctx,page,pages:[...pages]});
  }
  activeHome({runner:r,original}){
    return !!original&&!r.taskReviewOrigin&&!originalViewerPages(r,original.ctx).size&&workerAtHome(r,original.ctx,original.page);
  }
  closeActive(slot){
    const {runner:r,original:{ctx,page}}=slot;
    return slot.closePromise??=(async()=>{
      await r.close({context:ctx});
      if(!page.isClosed()||ctx.pages().length||originalViewerPages(r,ctx).size||
        !(r.ctx===null&&r.page===null||r.ctx===ctx&&r.page===page))throw Error('Worker ownership changed during teardown.');
    })();
  }
  async release(id,{preserve=false,interrupted=false}={}){
    const slot=this.active.get(id);if(!slot)return;
    const {runner:r,original}=slot;
    const hold=reason=>{this.retainActive(id,slot,reason,{finished:true});return false;};
    try{
      if(!original)return false; // Acquisition still owns startup and its checkpoint.
      if(slot.heldKey||!interrupted&&preserve)return hold('preserved');
      const verified=slot.closePromise||(!r.busy||interrupted)&&this.activeHome(slot)&&await workerHomeForClose(r,original.ctx,original.page);
      if(!slot.closePromise&&(!verified||!this.activeHome(slot)))return hold('surface_unsafe');
      await this.closeActive(slot);
      this.workerReviewRelease?.(id,true);return true;
    }catch{return hold('close_failed');}
    finally{if(original&&this.active.get(id)===slot)this.active.delete(id);}
  }
  // 0.18.45 (owner's allow-list): one attempt per retained window. Never after a failed close; see harmless-close.mjs.
  async autoCloseHeld(key,{job,error}={}){
    const r=this.held.get(key);
    if(!r)return {closed:false,reason:'not_held'};
    if(!this.autoCloseEnabled)return {closed:false,reason:'disabled'};
    if(r.requiresManualStartupReview===true)return {closed:false,reason:'manual_startup_review'};
    const owns=()=>{
      const state=this.heldSurface(key);
      return r.requiresManualStartupReview!==true&&this.held.get(key)===r&&state?.reviewable===true&&!state.loss&&this.workerReviewOwns?.(key,r)!==false;
    };
    if(!owns())return {closed:false,reason:'changed'};
    if(this.autoTried.has(key))return {closed:false,reason:'already_tried'};
    this.autoTried.add(key);
    if(['cleanup_failed','close_failed'].includes(this.reasons.get(key)))return {closed:false,reason:'close_path_failed'};
    return this.serial(async()=>{
      if(!owns())return {closed:false,reason:'changed'};
      const hold=this.retained.get(key);
      const beforeClose=()=>{
        if(!owns())return false;
        if(hold)hold.closing=true;
        return true;
      };
      try{
        const res=await autoClose(r,{job,error,owner:this.owner,beforeClose});
        if(res.closed){
          if([...originalViewerPages(r,hold?.ctx)].some(p=>!hold?.pages?.includes(p)))return {closed:false,reason:'changed'};
          this.forget(key,res.verified===true);this.autoClosed++;
          this.autoCloseLast={at:new Date().toISOString(),rule:res.rule,code:error?.code??null,report:job?.filters?.report??null,home_verified:!!res.verified};
        }
        return res;
      }finally{if(hold)hold.closing=false;}
    });
  }
  // 0.18.45: an out-of-pool window that a person returned to clean Home rejoins the pool. Same per-page proof and
  // final fence as reviewResolved, applied to one retained window while the other workers keep running.
  async resolveOuts(){
    return this.serial(async()=>{let n=0;for(const key of [...this.outs.keys()])if(await this.resolveOne(key))n++;return n;});
  }
  captureHeld(id,loss=0){
    const r=this.held.get(id),hold=this.retained.get(id),ctx=r?.ctx,page=r?.page;
    if(!hold||!ctx||typeof r.workerTeardownHome!=='function'||this.workerReviewOwns?.(id,r)===false)return null;
    const state=this.heldSurface(id);
    return state.reviewable&&state.loss===loss&&state.pages.every(p=>!r.ownedPages||r.ownedPages.has(p))
      ?{id,r,ctx,page,pages:state.pages,hold,loss}:null;
  }
  sameHeld(x){
    try{
      const {id,r,ctx,page,pages,hold}=x;
      if(this.held.get(id)!==r||r.ctx!==ctx||r.page!==page||this.workerReviewOwns?.(id,r)===false)return false;
      const state=this.heldSurface(id);
      return this.retained.get(id)===hold&&state.reviewable&&state.loss===x.loss&&
        state.pages.length===pages.length&&state.pages.every(p=>pages.includes(p)&&(!r.ownedPages||r.ownedPages.has(p)));
    }catch{return false;}
  }
  async closeHeld(x,guard){
    const {id,r,ctx,page,hold,loss,pages}=x;
    hold.closing=true;
    try{
      await r.close({context:ctx});
      if(!pages.every(p=>p.isClosed())||ctx.pages().length||!pages.length&&ctx.browser?.()?.contexts?.().includes(ctx)||
        [...originalViewerPages(r,ctx)].some(p=>!hold.pages.includes(p)))return false;
      if(loss){
        // Acknowledgment owns this teardown. Keep its durable row until all
        // surviving contexts have closed and main Home still proves clean.
        if(this.held.get(id)===r&&(r.ctx===null&&r.page===null||r.ctx===ctx&&r.page===page))hold.gone=true;
      }
      if(!guard()||this.held.get(id)!==r||!(r.ctx===null&&r.page===null||r.ctx===ctx&&r.page===page))return false;
      if(!loss)this.forget(id,true);
      return true;
    }catch{return false;}finally{hold.closing=false;}
  }
  async resolveOne(key,{loss=0,guard=()=>true}={}){
    try{
      const x=this.captureHeld(key,loss),same=()=>guard()&&this.sameHeld(x);
      if(!x||!await this.proveHeld(x,same))return false;
      if(!await teardownFence(x.pages)||!same()||x.pages.some(p=>p.url()!==origin+'/#/home'))return false;
      return this.closeHeld(x,guard);
    }catch{return false;}
  }
  resolveLost(survivors,guard){
    return this.serial(async()=>{
      try{
        const captured=survivors.map(({key,loss})=>this.captureHeld(key,loss));
        const same=x=>guard()&&this.sameHeld(x);
        for(const x of captured)if(!x||!await this.proveHeld(x,same))return false;
        if(!await teardownFence(captured.flatMap(x=>x.pages))||!captured.every(same))return false;
        for(const {key,loss} of survivors)if(!await this.resolveOne(key,{loss,guard}))return false;
        return true;
      }catch{return false;}
    });
  }
  // The single retained-worker Home proof: every captured page, the inventory rechecked around each read.
  async proveHeld(x,same){for(const p of x.pages){
    if(!same(x))return false;
    x.hold.proving=p;
    x.r.page=p;let ok;
    try{ok=await x.r.workerTeardownHome({allowedPages:x.pages});}
    finally{if(x.r.ctx===x.ctx&&x.r.page===p)x.r.page=x.page;x.hold.proving=null;}
    if(!ok||!same(x))return false;
  }return true;}
  reviewResolved(){return this.serial(()=>this.reviewAll());}
  async reviewAll(){
    if(this.active.size)return false;
    const captured=[];
    try{for(const id of this.held.keys()){
      const x=this.captureHeld(id);
      if(!x)return false;
      captured.push(x);
    }}catch{return false;}
    const pending=new Map(captured.map(x=>[x.id,x.r]));
    const guard=()=>!this.active.size&&this.held.size===pending.size&&[...this.held].every(([id,r])=>pending.get(id)===r);
    const same=x=>guard()&&this.sameHeld(x);
    const prove=x=>this.proveHeld(x,same);
    for(const x of captured)if(!await prove(x))return false;
    for(const x of captured){
      // Recheck survivors after every asynchronous proof/close, with the closing target checked last.
      for(const y of captured)if(y!==x&&pending.has(y.id)&&!await prove(y))return false;
      if(!await prove(x))return false;
      const remaining=captured.filter(y=>pending.has(y.id));
      if(!await teardownFence(remaining.flatMap(y=>y.pages))||remaining.some(y=>!same(y)||y.pages.some(p=>p.url()!==origin+'/#/home')))return false;
      if(!await this.closeHeld(x,guard))return false;
      pending.delete(x.id);
    }
    return !this.active.size&&!this.held.size;
  }
  showReview(){return this.serial(async()=>{
    for(const [key,r] of this.held){
      const ctx=r.ctx;
      if(!ctx||r.headless!==false)continue;
      for(const p of ctx.pages()){
        if(this.held.get(key)!==r||r.ctx!==ctx)break;
        if(r.ownedPages?.has(p)&&!p.isClosed())await p.bringToFront();
      }
    }
  });}
  async cancel(onVerified=()=>{}){
    const wasStopping=this.stopping;
    try{
      const workers=[...this.active],active=([id,slot])=>this.active.get(id)===slot;
      const needsProof=entry=>active(entry)&&!entry[1].closePromise;
      const refuse=()=>{
        for(const [id,slot] of this.active){
          const original=slot.original;
          if(!original||slot.closePromise)continue;
          try{
            const {ctx,page}=original;
            if(ctx.browser?.()?.isConnected?.()===false||[page,...originalViewerPages(slot.runner,ctx)].some(p=>p.isClosed()||!ctx.pages().includes(p)))this.retainActive(id,slot,'original_lost');
          }catch{/* Release still owns an unreadable active slot. */}
        }
        throw new ReportError('WORKER_REVIEW_REQUIRED','A worker surface could not be verified before shutdown. Review its original window.',409);
      };
      if(workers.some(entry=>needsProof(entry)&&!this.activeHome(entry[1])))refuse();
      const proofs=await Promise.allSettled(workers.map(async entry=>needsProof(entry)&&await entry[1].runner.workerTeardownHome()));
      if(workers.some((entry,i)=>needsProof(entry)&&proofs[i].value!==true))refuse();
      const pending=workers.filter(needsProof);
      if(!await teardownFence(pending.map(([,slot])=>slot.original.page)))refuse();
      const closing=workers.filter(active);
      if(closing.length!==this.active.size||closing.some(([,slot])=>!slot.closePromise&&!this.activeHome(slot)))refuse();
      this.stopping=true;
      onVerified();
      const outcomes=await Promise.allSettled(closing.map(async ([,slot])=>{
        const closed=this.closeActive(slot);
        try{await closed;}catch(e){if(slot.closePromise===closed)slot.closePromise=null;throw e;}
      }));
      const failed=outcomes.find(outcome=>outcome.status==='rejected');
      if(failed)refuse();
      // The caller can reopen admission only after all cancellation closes settle.
      return ()=>{this.stopping=wasStopping;};
    }catch(e){this.stopping=wasStopping;throw e;}
  }
  async close(){this.stopping=true;for(const slot of this.active.values())await slot.runner?.close();for(const r of this.held.values())await r.close();if(this.browser&&this.browser!==this.owner.browser)await this.browser.close();this.browser=null;this.active.clear();this.held.clear();this.outs.clear();this.reasons.clear();this.heldKeys.clear();}
}
