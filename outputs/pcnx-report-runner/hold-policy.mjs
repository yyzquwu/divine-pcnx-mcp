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
import {origin} from './report.mjs';
import {reportSurface} from './report-diagnostics.mjs';
import {switchEvidenceOn,recordSwitchEvidence,signinClusterFacts} from './switch-evidence.mjs';

export const HOLD_DEFAULTS=Object.freeze({hold_wait_max_hours:12,worker_hold_window_minutes:30,auto_close_harmless_windows:true,isolate_worker_holds:true});
const int=(v,lo,hi,dflt)=>Number.isInteger(v)&&v>=lo&&v<=hi?v:dflt;
// How many Sage lookups (Admission Client Search) may run at once as pool reads (Queue.pump). Two read-only Admission
// (Outpatient) forms open at once in one PCNX session have never been observed, so the default is one at a time.
export const SAGE_LOOKUP_PARALLEL_DEFAULT=1;
// config.json keys (all optional; an absent or invalid value means the default):
// hold_wait_max_hours 1..72 (12), worker_hold_window_minutes 5..240 (30), auto_close_harmless_windows boolean (true),
// isolate_worker_holds boolean (true; false restores the 0.18.44 global review hold for every retained worker window),
// sage_lookup_parallel integer 1..8 (1; see SAGE_LOOKUP_PARALLEL_DEFAULT).
export function holdPolicy(cfg={}){
  const policy={
    hold_wait_max_hours:int(cfg?.hold_wait_max_hours,1,72,HOLD_DEFAULTS.hold_wait_max_hours),
    worker_hold_window_minutes:int(cfg?.worker_hold_window_minutes,5,240,HOLD_DEFAULTS.worker_hold_window_minutes),
    auto_close_harmless_windows:typeof cfg?.auto_close_harmless_windows==='boolean'?cfg.auto_close_harmless_windows:HOLD_DEFAULTS.auto_close_harmless_windows,
    isolate_worker_holds:typeof cfg?.isolate_worker_holds==='boolean'?cfg.isolate_worker_holds:HOLD_DEFAULTS.isolate_worker_holds
  };
  // Dec 8 2026 (own page, follow-up 1): config.json sage_lookup_parallel, integer 1..8 (1). Non-enumerable, so the policy's
  // shape, its comparisons and the status block built by spreading it are exactly as before; read it with sageLookupLimit.
  let sage;try{sage=cfg?.sage_lookup_parallel;}catch{sage=undefined;}
  Object.defineProperty(policy,'sage_lookup_parallel',{value:int(sage,1,8,SAGE_LOOKUP_PARALLEL_DEFAULT),enumerable:false});
  return policy;
}
// The limit a queue applies: its policy's value when valid, otherwise the default (a hand-made policy object has none).
export function sageLookupLimit(policy){let v;try{v=policy?.sage_lookup_parallel;}catch{v=undefined;}return int(v,1,8,SAGE_LOOKUP_PARALLEL_DEFAULT);}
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

// Dec 5 2026 stall (reports/analysis-stall-2026-12-05.md), built and OFF. The PCNX session expired while the connector was
// idle. The first two catalog jobs met, in their new worker windows at startup, PCNX's sign-in state (one dialog, one popup,
// no Logout, no form), each window was kept for review, the second one inside worker_hold_window_minutes started the global
// review hold (rule 2 above), and under a review hold the connector never signs itself in: nothing ran for 13 hours.
// The rule below, when switched on, reads such a cluster as what it is, an expired session: instead of the global review hold
// it takes this window out of the pool as a sign-in out (both windows stay open, nothing is closed or clicked), marks the
// main session as needing re-verification (as a worker's own SIGN_IN_REQUIRED already does) and starts the ordinary sign-in
// pause, whose existing unattended sign-in (server.mjs tickRecover) then resumes the queue. It applies only when this window
// AND every other window taken out within the window pass signinStartupWindow below. Nobody has seen these windows on real
// PCNX pages, so it stays OFF; while off, nothing differs from before for any input. The facts it would rest on are recorded
// as switch evidence (kind signin_cluster) every time the cluster rule fires.
export const SIGNIN_CLUSTER={enabled:false};
// config.json signin_cluster_recovery (boolean, default off): exactly true turns the rule on; absent, false or any other value
// leaves it off. Every call sets the switch afresh (a later service or test never inherits an earlier setting). Returns it.
export function configureSigninCluster(cfg){
  let on=false;try{on=cfg?.signin_cluster_recovery===true;}catch{on=false;}
  SIGNIN_CLUSTER.enabled=on;return on;
}
export const SIGNIN_POPUP_ORIGINS=Object.freeze(['https://auth.netsmartcloud.com','https://login.microsoftonline.com']);
// Pure: one extra page of a worker window, classified from its URL string alone (no page read).
export function popupClass(url){
  try{if(url===''||url==='about:blank')return 'blank';const o=new URL(url).origin;return SIGNIN_POPUP_ORIGINS.includes(o)?'signin':o===origin?'pcnx':'other';}
  catch{return 'other';}
}
// Pure. One retained worker window -> true only when it shows an unfinished sign-in at worker startup and nothing else:
// code WORKER_REVIEW_REQUIRED, failed at report_setup (worker startup: no report form was ever opened), the anchor at PCNX
// #/home fully read, no Logout, no Discard, no Form Return dialog, no Process control, at most one dialog and at most one own
// popup, and positive sign-in evidence: PCNX's Enterprise button or system chooser on the page, or its one extra page on a
// sign-in origin or blank. failure: the job's saved report_failure; popups: {signin,blank,pcnx,other} counts of the window's
// extra pages now, or undefined when unknown (a replay of saved job records: the popup check is then skipped and the verdict
// is an upper bound); null means the inventory could not be read (false).
export function signinStartupWindow({code,failure,popups}={}){
  try{
    const s=failure?.surface;
    if(code!=='WORKER_REVIEW_REQUIRED'||failure?.primary_stage!=='report_setup'||!s||typeof s!=='object'||popups===null)return false;
    if(s.read_state!=='complete'||s.page_closed!==false||s.origin_class!=='pcnx'||s.route_class!=='home'||s.read_failures!==0)return false;
    if(s.logout_visible!==false||s.discard_visible!==false||s.form_return_visible!==false||s.report_control_count!==0)return false;
    if(!Number.isInteger(s.modal_count)||s.modal_count>1||!Number.isInteger(s.owned_popup_count)||s.owned_popup_count>1||s.owned_popup_count_capped===true)return false;
    const signinPage=s.enterprise_login_visible===true||s.system_chooser_visible===true;
    if(popups===undefined)return signinPage||s.owned_popup_count===1;
    const n=k=>Number.isInteger(popups?.[k])&&popups[k]>=0?popups[k]:NaN,extra=n('signin')+n('blank')+n('pcnx')+n('other');
    if(!Number.isInteger(extra)||n('pcnx')||n('other')||extra!==s.owned_popup_count)return false;
    return signinPage||n('signin')+n('blank')===1;
  }catch{return false;}
}
// The facts in hand for one retained window: its job record and its current page inventory (URL strings only, no page read).
function windowFacts(w,key,record){
  let popups=null;
  try{const r=w.held.get(key),pages=r?.ctx?.pages?.();if(Array.isArray(pages)){popups={signin:0,blank:0,pcnx:0,other:0};for(const p of pages)if(p!==r.page&&!p.isClosed())popups[popupClass(p.url())]++;}}catch{popups=null;}
  return {code:record?.code,failure:record?.report_failure,popups};
}
// Called only where the cluster rule fires (second_worker_within_window). Returns the verdict; records evidence (never awaited).
function signinCluster(queue,w,j,key,limitMs){
  const mine=windowFacts(w,key,j),others=[];
  // Dec 8 2026: a parked worker window handed to the retained path (warm:true, browser-workers.mjs) is not part of a cluster.
  try{const now=Date.now();for(const [k,m] of w.outs)if(k!==key&&!m.warm&&now-Date.parse(m.since)<=limitMs)others.push(windowFacts(w,k,queue.store.job?.(m.job_id)));}catch{others.push({});}
  const ok=signinStartupWindow(mine),othersOk=others.filter(x=>signinStartupWindow(x)).length;
  const would=ok&&others.length>0&&othersOk===others.length;
  if(switchEvidenceOn()){
    const facts={mine,outs:others.length,outs_ok:othersOk,this_ok:ok,would_sign_in:would,applied:would&&SIGNIN_CLUSTER.enabled===true};
    // The main window's state is not in hand here: one read-only read (reportSurface), never awaited; recorded when it settles.
    try{
      const page=w.owner?.page??queue.runner?.page;
      if(!page)recordSwitchEvidence('signin_cluster',signinClusterFacts({...facts,main:null,mainRead:'none'}));
      else Promise.resolve().then(()=>reportSurface(page)).then(m=>recordSwitchEvidence('signin_cluster',signinClusterFacts({...facts,main:m,mainRead:m?.read_state==='complete'?'ok':m?.read_state==='page_closed'?'closed':'unreadable'})),()=>recordSwitchEvidence('signin_cluster',signinClusterFacts({...facts,main:null,mainRead:'unreadable'})));
    }catch{/* evidence never reaches the operation */}
  }
  return would;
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
  if(!auth&&recent>=1){
    const signin=(SIGNIN_CLUSTER.enabled===true||switchEvidenceOn())&&signinCluster(queue,w,j,key,policy.worker_hold_window_minutes*60000);
    if(!(SIGNIN_CLUSTER.enabled===true&&signin))return global('second_worker_within_window');
    // SIGNIN_CLUSTER on (off by default; see above): this window is a sign-in out and the queue waits for sign-in.
    w.markOut(key,{job_id:j.id,code:'SIGN_IN_REQUIRED',report,since,auth:true});
    j.worker_hold={scope:'worker',reason:w.heldReason?.(key)??null,since,cluster:'sign_in'};
    j.cleanup_warning??='This request\'s own worker window was kept for review. The other workers continue; return that window to Home when convenient.';
    queue.store.save(j);
    w.invalidateAuth?.();
    queue.startHold('sign_in',{code:'SIGN_IN_REQUIRED',job:j,since});
    alertHold(queue.alerts,{event:'pcnx_hold_started',kind:'worker',code:'SIGN_IN_REQUIRED',since,report});
    return;
  }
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
