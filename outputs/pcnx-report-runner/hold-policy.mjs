// 0.18.45 (workstream A): stall resilience. Three rules, each fail-closed:
// 1. Waiting, not failing: a request that meets a surface it did not open (a dialog, form or extra page already on the
//    main PCNX window) goes back to the queue under a review hold instead of failing; nothing is clicked or dismissed.
//    Every wait is bounded (hold_wait_max_hours) so no request waits forever.
// 2. One worker window that needs a person takes only that worker out of the pool. The global pause remains for
//    authentication, for any surface in the main session, and when a second worker is taken out within
//    worker_hold_window_minutes (a cluster means a systemic cause, not one odd window).
// 3. The owner's allow-list (harmless-close.mjs): a worker window that shows only a known harmless state it opened
//    itself is closed through the worker's designed teardown, then clean Home is proven.
// Alerts carry event, kind, code, since and report only (alertHold), never patient data.
import {alertHold} from './queue.mjs';
import {randomUUID} from 'node:crypto';
import {ReportError} from './report.mjs';
import {catalogEvidenceMessage} from './catalog-evidence.mjs';
import {originalViewerPages,settleOriginalViewerPages} from './report-viewer-proof.mjs';

export const lostWorkerReviewMessage='At least one original PCNX worker page is unavailable. Open PCNX for review, review the affected work, and return the dedicated window and any surviving worker pages to clean authenticated Home. Then acknowledge the lost worker review.';
export const serialReviewMessage='Review the original document task and return the dedicated session to authenticated Home, then use attended Connect.';
export const lostReviewMessage=lost=>lost.every(r=>r.kind==='catalog')?
  catalogEvidenceMessage+' Open PCNX for review and acknowledge once clean authenticated Home is verified.':
  lost.some(r=>['serial','legacy_serial','catalog'].includes(r.kind))?
    'An original PCNX task or its saved evidence requires review. Open PCNX for review, return the dedicated window and any surviving original pages to clean authenticated Home, then acknowledge the review.':
    lostWorkerReviewMessage;
export const workerJournalError=()=>new ReportError('WORKER_HOLD_JOURNAL_UNAVAILABLE','The worker review journal is unavailable. Keep the service and its browser open for review.',503);
export const lostWorkerReviewError=lost=>new ReportError('WORKER_REVIEW_ACK_REQUIRED',lost?lostReviewMessage(lost):lostWorkerReviewMessage,409);

// One checkpoint per opened worker context. A service instance can prove ownership of its
// own live surfaces only. Checkpoints from an earlier process always need lost-surface review.
export function workerReviewJournal(queue,catalogEvidence){
  const {store,workers,runner}=queue,pending=new Map(),held=new Map();
  const enabled=typeof store.workerHolds==='function';
  let restored,serial=null;
  try{
    restored=enabled?store.workerHolds():[];
    const meta=enabled?store.queueHold():null;
    // Earlier versions used only the queue hold for a serial document task.
    // Its attempt is unknown. Preserve the review without binding a newer job.
    if(meta?.code==='WORKER_REVIEW_REQUIRED'&&meta.report==='patient-documents'&&meta.job_id&&
      !restored.some(r=>r.job_id===meta.job_id)){
      store.beginWorkerHold(randomUUID(),meta.job_id,meta.hold_since??new Date().toISOString(),'held',{kind:'legacy_serial'});
      restored=store.workerHolds();
    }
  }catch{throw workerJournalError();}
  // First give a finalized catalog capture a chance to complete its exact
  // attempt. The independent worker checkpoint still requires review.
  if(restored.length)store.interruptWorkerJobs(restored.filter(r=>r.kind==='catalog'||!catalogEvidence?.has(r.job_id)),{legacy:true});
  let fault=false,lostNotified=false;
  const pause=()=>{queue.paused=true;queue.pauseReason='report_review';queue.holdAutoRelease=false;};
  const fail=()=>{
    if(!fault)alertHold(queue.alerts,{event:'pcnx_hold_started',kind:'worker_journal',code:'WORKER_HOLD_JOURNAL_UNAVAILABLE',since:new Date().toISOString()});
    fault=true;pause();
  };
  const write=fn=>{try{fn();return true;}catch{fail();return false;}};
  const begin=(jobId,phase,kind=null)=>{
    const row={id:randomUUID(),job_id:jobId,hold_since:new Date().toISOString()};
    store.beginWorkerHold(row.id,row.job_id,row.hold_since,phase,{bindAttempt:true,kind});return row;
  };
  const serialSurface=()=>{
    if(!serial?.original)return null;
    const {original,browser,missing}=serial,{ctx}=original;
    try{
      // The viewer watcher may register a closed, omitted, or late page after release.
      // Require explicit presentation even when every retained viewer is still open.
      const viewers=originalViewerPages(runner,ctx);
      const added=[...(original.pages??[]),...viewers].filter(p=>p&&!serial.pages.includes(p));
      if(added.length){serial.pages=[...new Set([...serial.pages,...added])];serial.revision++;}
      if(viewers.size&&!serial.requiresPresentation){serial.requiresPresentation=true;serial.revision++;}
      const disconnected=browser?.isConnected()===false;
      const live=disconnected?[]:ctx.pages().filter(p=>!p.isClosed());
      const absent=serial.pages.filter(p=>!live.includes(p)&&(disconnected||!(serial.recovering&&serial.releasing===p&&p.isClosed())));
      if(absent.length!==serial.absent.length||absent.some(p=>!serial.absent.includes(p)))serial.revision++;
      serial.absent=absent;
      for(const p of absent)missing.add(p);
      const exact=new Set(live).size===live.length&&live.every(p=>serial.pages.includes(p));
      const confirmed=absent.every(p=>p.isClosed());
      const gone=confirmed&&!live.length&&serial.pages.every(p=>p.isClosed());
      const owned=runner.browser===browser&&runner.ctx===ctx&&ctx.browser()===browser&&browser.contexts().includes(ctx)&&
        (serial.pages.includes(runner.page)||runner.page==null&&missing.has(original.page))&&
        (runner.taskReviewOrigin===original||serial.recovering&&runner.taskReviewOrigin===null);
      if(!serial.pages.length||!exact||!confirmed||!gone&&!owned)serial.unverified=true;
      return {checkpoint:serial,loss:missing.size+Number(serial.unverified),gone,reviewable:!!(owned&&confirmed&&exact&&live.length),pages:live};
    }catch{
      serial.unverified=true;
      return {checkpoint:serial,loss:missing.size+1,gone:false,reviewable:false,pages:[]};
    }
  };
  const serialSurvivor=()=>{
    const surface=serialSurface();
    return surface&&!surface.gone?surface.checkpoint:null;
  };
  const liveSerial=()=>{
    const surface=serialSurface();
    return surface?.reviewable&&!surface.loss&&!surface.checkpoint.requiresPresentation?surface.checkpoint:null;
  };
  const inspect=()=>{
    let lost=[];
    if(enabled&&!fault){
      try{
        const surfaceSerial=serialSurface();
        const rows=store.workerHolds(),known=new Map([...pending.values(),...held.values(),...(serial?[serial.row]:[])].map(row=>[row.id,row]));
        for(const row of rows){
          const live=known.get(row.id);
          const retained=live&&Object.hasOwn(live,'key');
          const surface=retained&&workers.heldSurface?.(live.key);
          const serialReview=row.id===serial?.row.id?surfaceSerial:null;
          if(!live||serialReview?.loss||serialReview?.checkpoint.requiresPresentation||retained&&(!workers.held.has(live.key)||surface?.loss))
            lost.push({...row,loss:serialReview?.loss||surface?.loss||0,revision:serialReview?.checkpoint.revision??0});
          known.delete(row.id);
        }
        if(known.size)fail();
      }catch{fail();}
    }
    if(lost.length){
      pause();
      if(!lostNotified)alertHold(queue.alerts,{event:'pcnx_hold_started',kind:'worker_review',code:'WORKER_REVIEW_ACK_REQUIRED',since:lost[0].hold_since,count:lost.length});
      lostNotified=true;
    }else if(!fault)lostNotified=false;
    return {lost,fault};
  };
  if(enabled&&workers){
    workers.workerReviewBegin=jobId=>{
      if(fault)throw workerJournalError();
      if(!write(()=>pending.set(jobId,begin(jobId,'pending'))))throw workerJournalError();
    };
    workers.workerReviewRelease=(jobId,closed)=>{
      const row=pending.get(jobId);
      if(!row)return;
      if(closed)write(()=>store.settleWorkerHolds([row]));
      pending.delete(jobId);
      if(!closed)pause();
    };
    workers.workerReviewKeep=(key,jobId)=>{
      write(()=>{
        let row=pending.get(jobId);
        if(row){store.retainWorkerHold(row.id);pending.delete(jobId);}
        else row=begin(jobId,'held');
        held.set(key,{...row,key});
      });
    };
    workers.workerReviewOwns=(key,r)=>!fault&&held.has(key)&&workers.held.get(key)===r;
    workers.workerReviewForget=(key,verified)=>{
      const row=held.get(key);
      if(!row)return;
      if(verified)write(()=>store.settleWorkerHolds([row]));
      held.delete(key);
      if(!verified)pause();
    };
  }
  const liveHeldKeys=()=>!workers?[]:[...workers.held.keys()].filter(key=>!workers.heldSurface?.(key)?.gone);
  const liveLost=(lost)=>{
    const ids=new Map(lost.map(r=>[r.id,r.loss]));
    return [...held.values()].filter(row=>ids.has(row.id)&&!workers.heldSurface?.(row.key)?.gone)
      .map(row=>({key:row.key,loss:ids.get(row.id)}));
  };
  return {
    inspect,liveHeldKeys,liveLost,liveSerial,serialSurface,serialSurvivor,
    beginSerial(jobId){
      if(!enabled)return null;
      if(serial||fault||!write(()=>{serial={row:begin(jobId,'pending','serial')};}))throw workerJournalError();
      return serial;
    },
    finishSerial(checkpoint,original){
      if(!checkpoint||checkpoint!==serial)return false;
      if(original?.serial){
        serial.original=original;
        serial.browser=original.ctx?.browser?.()??runner.browser;
        serial.pages=[...new Set([original.page,original.taskPage,...(original.pages??[])])].filter(Boolean);
        serial.missing=new Set();
        serial.absent=[];serial.revision=0;
        serial.unverified=false;
        serialSurface();
        if(write(()=>store.retainWorkerHold(serial.row.id))&&queue.pauseReason!=='report_review')
          alertHold(queue.alerts,{event:'pcnx_hold_started',code:'WORKER_REVIEW_REQUIRED',since:serial.row.hold_since,report:'patient-documents'});
        pause();
        return true;
      }
      if(write(()=>store.settleWorkerHolds([serial.row])))serial=null;
      return false;
    },
    settleSerial(checkpoint){
      if(!checkpoint||checkpoint!==serial||fault)throw workerJournalError();
      if(liveSerial()!==checkpoint)throw new ReportError('WORKER_REVIEW_CHANGED','The worker review changed. Check connection for the current review.',409);
      if(!write(()=>store.settleWorkerHolds([checkpoint.row])))throw workerJournalError();
      settleOriginalViewerPages(runner,checkpoint.original.ctx);
      serial=null;
    },
    reviewCatalog(j){
      if(!write(()=>{
        if(enabled)store.beginWorkerHold(randomUUID(),j.id,new Date().toISOString(),'held',{bindAttempt:true,kind:'catalog',failedJob:j});
        else store.save(j);
      }))throw workerJournalError();
      inspect();
    },
    requireAvailable(){const s=inspect();if(s.fault)throw workerJournalError();if(s.lost.length)throw lostWorkerReviewError(s.lost);},
    acknowledge(lost,canAcknowledgeSerial){
      const current=inspect();
      if(current.fault)throw workerJournalError();
      if(lost.length!==current.lost.length||lost.some(r=>!current.lost.some(c=>c.id===r.id&&c.loss===r.loss&&c.revision===r.revision)))
        throw new ReportError('WORKER_REVIEW_CHANGED','The worker review changed. Check connection for the current review.',409);
      const serialReview=serial&&lost.some(r=>r.id===serial.row.id)&&serialSurface();
      if(serialReview&&!serialReview.gone&&(!serialReview.reviewable||!canAcknowledgeSerial?.()))
        throw new ReportError('WORKER_REVIEW_REQUIRED','Return every surviving original serial page to clean authenticated Home.',409);
      if(liveLost(lost).length)throw new ReportError('WORKER_REVIEW_REQUIRED','Return every surviving worker page to clean authenticated Home.',409);
      if(!write(()=>store.settleWorkerHolds(lost,{interrupt:true})))throw workerJournalError();
      // Remove local bookkeeping for an original that is already conclusively gone.
      const ids=new Set(lost.map(r=>r.id));
      for(const [key,row] of held)if(ids.has(row.id)){held.delete(key);workers.forget(key);}
      if(serial&&ids.has(serial.row.id)){
        if(runner.taskReviewOrigin===serial.original){runner.taskReviewOrigin=null;serial.original?.stopWatching?.();}
        settleOriginalViewerPages(runner,serial.original?.ctx);
        serial=null;
      }
    }
  };
}

export const HOLD_DEFAULTS=Object.freeze({hold_wait_max_hours:12,worker_hold_window_minutes:30,auto_close_harmless_windows:true,isolate_worker_holds:true});
const int=(v,lo,hi,dflt)=>Number.isInteger(v)&&v>=lo&&v<=hi?v:dflt;
// config.json keys (all optional; an absent or invalid value means the default):
// hold_wait_max_hours 1..72 (12), worker_hold_window_minutes 5..240 (30), auto_close_harmless_windows boolean (true),
// isolate_worker_holds boolean (true; false restores the 0.18.44 global review hold for every retained worker window).
export function holdPolicy(cfg={}){
  return {
    hold_wait_max_hours:int(cfg?.hold_wait_max_hours,1,72,HOLD_DEFAULTS.hold_wait_max_hours),
    worker_hold_window_minutes:int(cfg?.worker_hold_window_minutes,5,240,HOLD_DEFAULTS.worker_hold_window_minutes),
    auto_close_harmless_windows:typeof cfg?.auto_close_harmless_windows==='boolean'?cfg.auto_close_harmless_windows:HOLD_DEFAULTS.auto_close_harmless_windows,
    isolate_worker_holds:typeof cfg?.isolate_worker_holds==='boolean'?cfg.isolate_worker_holds:HOLD_DEFAULTS.isolate_worker_holds
  };
}
// Codes a job can meet at its very start because of a surface already on the main window.
export const MAIN_SURFACE_CODES=new Set(['UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','REPORT_DATE_REVIEW_REQUIRED']);
// Marks an error raised before this job opened or changed anything, by a main-session surface. Returns the error.
export const mainSurface=e=>{if(e&&typeof e==='object'&&MAIN_SURFACE_CODES.has(e.code))e.main_surface=true;return e;};
export const MAX_SURFACE_REQUEUES=3;

// Bounded waiting. A job that is waiting for sign-in, queued behind a hold, or deferred behind a retained worker
// window, and has waited longer than the bound, ends HOLD_WAIT_EXPIRED. A queued job's wait counts from the later of its
// creation and the current hold's start, so an old job never expires moments after a new hold begins.
export function expireWaiting(queue,{now=Date.now(),workerHoldSince=null}={}){
  const policy=queue.policy??holdPolicy(),bound=policy.hold_wait_max_hours*3600000,expired=[];
  const hold=Date.parse(queue.store.queueHold?.()?.hold_since??workerHoldSince??queue.store.first?.(['waiting_sign_in'])?.hold_since??'');
  for(const j of queue.store.jobs(['queued','waiting_sign_in'])){
    const blocked=j.state==='waiting_sign_in'||queue.paused||!!j.deferred_since;
    const created=Date.parse(j.created_at);
    const since=j.state==='waiting_sign_in'?Date.parse(j.hold_since||j.created_at):j.deferred_since?Date.parse(j.deferred_since):queue.paused&&Number.isFinite(hold)?Math.max(created,hold):created;
    if(!blocked||!Number.isFinite(since)||now-since<bound)continue;
    const hours=policy.hold_wait_max_hours,started=!!(j.started_at||j.attempts>0);
    queue.store.save({...j,state:'failed',code:'HOLD_WAIT_EXPIRED',message:`This request waited more than ${hours} hour${hours===1?'':'s'} for PCNX sign-in or browser review and was stopped without finishing. ${started?'It had started before the wait; PCNX was only read, never changed, and no result was saved.':'Nothing was opened for it in PCNX.'} Submit it again when PCNX is ready.`,finished_at:new Date(now).toISOString()});
    queue.notify(j.id);expired.push(j.id);
  }
  if(expired.length){
    queue.holdStats.expired+=expired.length;queue.holdStats.last_expired_at=new Date(now).toISOString();
    alertHold(queue.alerts,{event:'pcnx_wait_expired',code:'HOLD_WAIT_EXPIRED',since:new Date(now).toISOString(),report:null,count:expired.length}); // a count only
  }
  return expired;
}

// Review fix 5: exclusive work (billing, discovery, eligibility, Admission Client Search) deferred behind an out-of-pool
// window for longer than worker_hold_window_minutes escalates to the global review hold instead of waiting silently.
export function escalateStarved(queue,{now=Date.now()}={}){
  const w=queue.workers,policy=queue.policy??holdPolicy();
  if(!w?.outsLocal?.()||queue.workerHoldGlobal||queue.closing)return false;
  const limit=policy.worker_hold_window_minutes*60000;
  const j=queue.store.jobs(['queued']).find(x=>x.deferred_since&&now-Date.parse(x.deferred_since)>limit);
  if(!j)return false;
  queue.workerHoldGlobal=true;
  j.worker_hold={scope:'global',reason:'exclusive_starved',since:new Date(now).toISOString()};
  j.message='Waiting: exclusive PCNX work waited longer than the worker hold window behind a retained worker window, so the queue is held for review. Return every retained worker window to Home, then use Connect PCNX.';
  queue.store.save(j);
  queue.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});
  return true;
}

// Called by Queue.execute's finally when this job's worker window was retained. Decides: closed as harmless,
// out of the pool (local), or today's global review hold.
export async function settleWorkerHold(queue,j,key,error){
  const w=queue.workers,policy=queue.policy??holdPolicy(),since=new Date().toISOString(),report=j.filters?.report??null;
  if(queue.workerReview?.inspect().fault)return;
  const auth=error?.code==='SIGN_IN_REQUIRED'||!!error?.worker_auth_failed;
  const code=MAIN_SURFACE_CODES.has(error?.code)||error?.code==='WORKER_CLEANUP_FAILED'?error.code:'WORKER_REVIEW_REQUIRED';
  const capable=typeof w?.markOut==='function';
  const global=reason=>{
    j.cleanup_warning??='A parallel worker window requires review before more work can start.';
    j.worker_hold={scope:'global',reason,since};queue.store.save(j);
    queue.workerHoldGlobal=true;
    if(!queue.startHold('report_review',{code,job:j}))j.message='The report requires review. Its queue hold could not be saved; keep this service open until the owned window is reviewed.';
    queue.store.save(j);
  };
  if(!capable||!policy.isolate_worker_holds)return global('isolation_disabled');
  // A captured preview can lose its identity or binding even when the remaining chart looks harmless.
  const documentCleanupNeedsReview=report==='patient-documents'&&['document','documents'].includes(j.filters.action)&&j.result?.review_required===true;
  // 3. The owner's allow-list: one attempt, never after an authentication failure or a failed close.
  if(policy.auto_close_harmless_windows&&!auth&&!documentCleanupNeedsReview&&typeof w.autoCloseHeld==='function'){
    const r=await w.autoCloseHeld(key,{job:j,error});
    // Review fix 4: a close that failed or met a changed window is a failed worker close: today's global hold.
    if(['close_failed','changed'].includes(r.reason))return global('auto_close_'+r.reason);
    if(r.closed){
      queue.holdStats.auto_closed++;
      alertHold(queue.alerts,{event:'pcnx_window_auto_closed',kind:r.rule,code,since,report});
      j.worker_hold={scope:'auto_closed',rule:r.rule,since,home_verified:!!r.verified};
      if(j.cleanup_warning==='A parallel worker window requires review before more work can start.')delete j.cleanup_warning;
      queue.store.save(j);
      if(!r.verified){j.worker_hold.scope='auto_closed_unverified';queue.workerHoldGlobal=true;queue.startHold('report_review',{code:'WORKER_AUTO_CLOSE_UNVERIFIED',job:j});queue.store.save(j);}
      return;
    }
  }
  // 2. Out of the pool, unless the fallback rules require today's global hold.
  const recent=w.recentOuts(policy.worker_hold_window_minutes*60000);
  if(w.held.size>=w.limit)return global('no_worker_left');
  if(!auth&&recent>=1)return global('second_worker_within_window');
  w.markOut(key,{job_id:j.id,code:auth?'SIGN_IN_REQUIRED':code,report,since,auth});
  j.worker_hold={scope:'worker',reason:w.heldReason?.(key)??null,since};
  j.cleanup_warning??='This request\'s own worker window was kept for review. The other workers continue; return that window to Home when convenient.';
  queue.store.save(j);
  alertHold(queue.alerts,{event:'pcnx_hold_started',kind:'worker',code:auth?'SIGN_IN_REQUIRED':code,since,report});
}

// Periodic, read-only watch (default every 15 s):
// - expires over-long waits;
// - returns an out-of-pool worker to the pool once a person has put its window back at clean Home (same proof as review);
// - releases a main-surface hold once the main PCNX window has been verified at clean authenticated Home on two
//   consecutive checks, the same evidence Connect PCNX requires, so a person who fixed the window need not click again.
export function startHoldWatch({queue,runner,workers,resume,reconnect=null,isConnecting=()=>false,pollMs=15000,now=()=>Date.now()}){
  const state=queue.holdStats;let running=false,streak=0;
  // Review fix 1 (lasting rule, after workstream H): a self-releasing review hold never resumes the queue while any job is in
  // waiting_sign_in, while a sign-in prompt only a person can finish is pending (H: reconnect.personNeeded), or before a verified
  // clean authenticated Home (two checks below plus status ready). Sign-in pauses keep their own release (latchReleased in server.mjs).
  // reconnect.stopped is always false after H; it is kept only so an older AutoReconnect still blocks.
  const signInClear=()=>!reconnect?.stopped&&!reconnect?.personNeeded&&!queue.store.count(['waiting_sign_in']);
  const tick=async()=>{
    if(running||queue.closing)return;running=true;
    try{
      const workerReview=queue.workerReview?.inspect();
      if(workerReview?.fault)return;
      expireWaiting(queue,{now:now(),workerHoldSince:workerReview?.lost[0]?.hold_since});
      escalateStarved(queue,{now:now()});
      if(workers?.outs?.size&&!isConnecting()){const n=await workers.resolveOuts?.();if(n){state.returned_to_pool+=n;setImmediate(()=>queue.pump());}}
      if(workerReview?.fault||workerReview?.lost.length)return;
      const hold=queue.store.queueHold?.();
      if(queue.holdAutoRelease&&queue.paused&&queue.pauseReason==='report_review'&&hold&&signInClear()&&!isConnecting()&&!queue.busy&&!(queue.workerHoldGlobal&&workers?.held?.size)){
        const ok=await runner.reportReviewResolved?.().catch(()=>false)&&(await runner.status?.().catch(()=>({})))?.state==='ready';
        streak=ok?streak+1:0;
        if(streak>=2){
          streak=0;
          const done=await queue.exclusive(async()=>{
            if(!queue.holdAutoRelease||!queue.paused||queue.pauseReason!=='report_review'||!signInClear()||isConnecting()||!await runner.reportReviewResolved?.())return false;
            await resume();return true;
          });
          // Review fix 10: not "hold" in the event name (internal-db Watch-Health.ps1 counts /hold|sign.?in/ as a new hold).
          if(done?.value){state.auto_released++;state.last_auto_release_at=new Date(now()).toISOString();alertHold(queue.alerts,{event:'pcnx_review_cleared',kind:'main_clean_home',code:hold.code??null,since:hold.hold_since??null,report:hold.report??null});}
        }
      }else streak=0;
    }catch{/* The hold, windows and jobs stay as they are; the next tick re-evaluates. */}
    finally{running=false;}
  };
  const timer=setInterval(tick,pollMs);timer.unref?.();
  return {state,tick,stop(){clearInterval(timer);}};
}
