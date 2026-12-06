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
export function expireWaiting(queue,{now=Date.now()}={}){
  const policy=queue.policy??holdPolicy(),bound=policy.hold_wait_max_hours*3600000,expired=[];
  const hold=Date.parse(queue.store.queueHold?.()?.hold_since??queue.store.first?.(['waiting_sign_in'])?.hold_since??'');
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

// DEFECT-QUEUE-01 (fixed Dec 3 2026): the escalation clock below counts only time spent behind retained worker windows.
// The deferral stamp (deferred_since) is kept exactly as before: saved with the job, set once, cleared when the job
// starts, and still the start of the hold_wait_max_hours bound. noteOuts records, in memory only, each stretch in which
// the queue saw no retained window (a "break": from the first observation that saw none to the next one that saw one
// again). Queue.pump and escalateStarved observe, so every change of the retained windows the queue makes is followed
// by an observation. A break is taken off the job's wait; nothing else reads it.
// Direction: breaks only subtract, so escalation happens at the same tick as before or not at that tick; with no break
// since the stamp it is the same tick. A missed observation or a dropped break counts that time as behind windows,
// as before. After a restart the time before the first observation counts from the stamp, as before.
export const OUT_BREAKS_KEEP_MS=73*3600000,OUT_BREAKS_MAX=1000;
export function noteOuts(queue,now=Date.now()){
  try{
    const w=queue.workers;if(!w||!Number.isFinite(now))return;
    const out=!!w.outsLocal?.(),b=queue.outBreaks??=[],last=b[b.length-1];
    if(!out){if(last?.open){last.start=Math.min(last.start,now);last.end=Math.max(last.end,now);}else b.push({start:now,end:now,open:true});}
    else if(last?.open){last.end=Math.max(last.end,now);last.open=false;}
    while(b.length>OUT_BREAKS_MAX||b.length&&!b[0].open&&b[0].end<now-OUT_BREAKS_KEEP_MS)b.shift();
  }catch{/* a missed observation: that time counts as behind windows, as before */}
}
// Pure: milliseconds from the stamp to now outside every break (breaks may overlap). Equals now-stamp with no break and
// never exceeds it; NaN for an unreadable stamp (the old comparison is then false too).
export function behindWindowsMs(since,breaks,now){
  const s=Date.parse(since);if(!Number.isFinite(s))return NaN;
  if(!(now>s))return now-s;
  const parts=(breaks??[]).map(b=>[Math.max(b.start,s),Math.min(b.end,now)]).filter(([a,z])=>z>a).sort((x,y)=>x[0]-y[0]);
  let off=0,cur=-Infinity;
  for(const [a,z] of parts){const from=Math.max(a,cur);if(z>from)off+=z-from;cur=Math.max(cur,z);}
  return now-s-off;
}
// Pure decision (queued jobs, break list, time and window in; a job or null out; no clock, store or browser): the job the
// pre-fix rule names (the first queued job whose stamp is older than the window), returned only when one of the jobs that
// rule accepts has also been behind retained windows for longer than the window. So the named job, when there is one, is
// the same as before the fix.
export function starvedJob(queued,breaks,now,limit){
  const late=(queued??[]).filter(x=>x?.deferred_since&&now-Date.parse(x.deferred_since)>limit);
  return late.length&&late.some(x=>behindWindowsMs(x.deferred_since,breaks,now)>limit)?late[0]:null;
}

// Review fix 5: exclusive work (billing, discovery, eligibility, Admission Client Search) that has spent longer than
// worker_hold_window_minutes in all behind out-of-pool windows escalates to the global review hold instead of waiting
// silently (DEFECT-QUEUE-01 above: time with no retained window does not count).
export function escalateStarved(queue,{now=Date.now()}={}){
  noteOuts(queue,now);
  const w=queue.workers,policy=queue.policy??holdPolicy();
  if(!w?.outsLocal?.()||queue.workerHoldGlobal||queue.closing)return false;
  const limit=policy.worker_hold_window_minutes*60000;
  const j=starvedJob(queue.store.jobs(['queued']),queue.outBreaks,now,limit);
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
  const auth=error?.code==='SIGN_IN_REQUIRED'||!!error?.worker_auth_failed;
  const code=MAIN_SURFACE_CODES.has(error?.code)||error?.code==='WORKER_CLEANUP_FAILED'?error.code:'WORKER_REVIEW_REQUIRED';
  const capable=typeof w?.markOut==='function';
  const global=reason=>{
    j.cleanup_warning??='A parallel worker window requires review before more work can start.';
    j.worker_hold={scope:'global',reason,since};queue.store.save(j);
    queue.workerHoldGlobal=true;
    const autoRelease=code==='WORKER_REVIEW_REQUIRED'&&['second_worker_within_window','no_worker_left'].includes(reason)&&queue.pauseReason!=='report_review';
    if(!queue.startHold('report_review',{code,job:j,autoRelease}))j.message='The report requires review. Its queue hold could not be saved; keep this service open until the owned window is reviewed.';
    queue.store.save(j);
  };
  if(!capable||!policy.isolate_worker_holds)return global('isolation_disabled');
  // 3. The owner's allow-list: one attempt, never after an authentication failure or a failed close.
  if(policy.auto_close_harmless_windows&&!auth&&typeof w.autoCloseHeld==='function'){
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
  const recent=w.recentOuts(policy.worker_hold_window_minutes*60000,Date.now(),{retainedOnly:true});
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
  const state=queue.holdStats;let running=false,streak=0,observed=null,restoreAttempt=null;
  // Review fix 1 (lasting rule, after workstream H): a self-releasing review hold never resumes the queue while any job is in
  // waiting_sign_in, while a sign-in prompt only a person can finish is pending (H: reconnect.personNeeded), or before a verified
  // clean authenticated Home (two checks below plus status ready). Sign-in pauses keep their own release (latchReleased in server.mjs).
  // reconnect.stopped is always false after H; it is kept only so an older AutoReconnect still blocks.
  const signInClear=()=>!reconnect?.stopped&&!reconnect?.personNeeded&&!queue.store.count(['waiting_sign_in']);
  const tick=async()=>{
    if(running||queue.closing)return;running=true;
    try{
      expireWaiting(queue,{now:now()});
      escalateStarved(queue,{now:now()});
      if(workers?.outs?.size&&!isConnecting()){const n=await workers.resolveOuts?.();if(n){state.returned_to_pool+=n;setImmediate(()=>queue.pump());}}
      const hold=queue.store.queueHold?.();
      const token=JSON.stringify(hold);
      if(token!==observed){streak=0;observed=token;}
      const eligible=()=>queue.holdAutoRelease&&queue.paused&&queue.pauseReason==='report_review'&&signInClear()&&!isConnecting()&&!queue.closing;
      const same=()=>JSON.stringify(queue.store.queueHold?.())===token;
      if(hold&&eligible()&&!queue.busy&&queue.workerHoldGlobal&&workers?.held?.size){
        await queue.exclusive(async()=>{
          if(eligible()&&same())state.returned_to_pool+=await workers.resolveClosed();
        });
      }
      const closedWorkerReview=()=>eligible()&&same()&&queue.workerHoldGlobal&&workers?.held?.size===0;
      if(hold&&closedWorkerReview()&&!queue.busy&&(!runner.page||runner.page.isClosed())&&runner.restoreClosedReviewHome&&
        restoreAttempt!==token&&!reconnect?.check?.('session_reuse_cold')){
        await queue.exclusive(async()=>{
          if(!closedWorkerReview())return;
          restoreAttempt=token;
          await runner.restoreClosedReviewHome(closedWorkerReview);
        });
      }
      if(hold&&eligible()&&same()&&!queue.busy&&!(queue.workerHoldGlobal&&workers?.held?.size)){
        const ok=await runner.reportReviewResolved?.().catch(()=>false)&&(await runner.status?.().catch(()=>({})))?.state==='ready';
        streak=ok?streak+1:0;
        if(streak>=2){
          streak=0;
          const done=await queue.exclusive(async()=>{
            if(!eligible()||!same()||!await runner.reportReviewResolved?.()||!eligible()||!same())return false;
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
