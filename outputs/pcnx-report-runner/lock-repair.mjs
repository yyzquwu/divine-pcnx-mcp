// 0.18.45 (workstream A): repair an idle lock without waiting for the next job.
// While keep-alive is on and the queue is idle with no hold, the main page can still lock (Nov 11 23:59Z). Nothing then
// recovered it: auto-recovery runs only under a sign-in hold, and keep-alive only skips. This watch starts a
// non-interactive reconnect through the existing auto-reconnect gate (retry schedule, budget, minimum gap).
// 0.18.45 (workstream H): automatic reconnect is always on. A failed or uncertain attempt is retried on the gate's
// backoff schedule (no longer one attempt per lock episode), and a page that a failed attempt left signed out without the
// Locked screen (Enterprise login, system chooser) is retried too. A verified clean authenticated Home ends the failure
// streak, including a sign-in a person finished by hand. The attempt runs inside the queue's exclusive slot, so it can
// never overlap a job on the main page. It never types credentials, never answers MFA, never runs beside a job, a hold,
// a Connect, a retained window in the main browser or a page it did not open (except its own stale sign-in popup, see
// auth.mjs). A retained worker window that is a local out in a separate browser does not stop it (o-worker-hold).
import {lockedHome} from './idle-session.mjs';
import {CODES} from './auto-reconnect.mjs';
import {staleSignInPopups,restartOwnSignIn} from './auth.mjs';

export function lockRepairEnabled(cfg){return cfg?.lock_repair!==false;}

// Pure eligibility; returns a skip reason or null. inSlot: the caller already holds the queue's exclusive slot, which
// itself makes queue.busy true, so only the other busy signals are checked.
export async function lockRepairSkip({runner,queue,reconnect,workers,isConnecting,inSlot=false}){
  if(queue.closing)return 'closing';
  if((!inSlot&&queue.busy)||queue.active?.size||queue.paused||isConnecting())return 'busy';
  if(queue.store.count(['queued','running','waiting_sign_in']))return 'work_pending';
  // o-worker-hold (Nov 13 2026): a retained worker window is its own isolated browser context. It blocks the main window's
  // repair only when it is not provably apart from the main browser (global review hold, or a worker context inside the
  // main browser, which a reconnect's background handoff would close). Nothing here reads, clicks or closes that window.
  if(workers?.held?.size&&(queue.workerHoldGlobal||workers.heldApart?.()!==true))return 'worker_retained';
  const page=runner.page,ctx=runner.ctx;
  if(!page||page.isClosed?.()||!ctx)return 'no_page';
  if(runner.busy||runner.authPending||runner.passwordSubmission)return 'auth_in_progress';
  if(ctx.pages().some(p=>p!==page&&!p.isClosed()))return staleSignInPopups(runner).length&&ctx.pages().every(p=>p===page||p.isClosed()||staleSignInPopups(runner).includes(p))?'stale_popup':'other_page';
  // PCNX can drop directly to Enterprise Login on Home without ever painting "Locked".
  // Admit that first repair only in the already open, owned, pinned saved-session context.
  const cfg=runner.auth?.cfg;
  const idleLogin=cfg?.reuse_session===true&&/^[a-f0-9]{64}$/.test(cfg.session_identifier_sha256)&&
    !runner.taskAuthInvalid&&!runner.sessionRestoreBrowser?.isConnected()&&ctx.pages().includes(page);
  if(await page.evaluate(lockedHome,{idleLogin}).catch(()=>false))return null;
  // Not the Locked screen. After a failed attempt the page can be left signed out on the Enterprise login or the system
  // chooser: that is retried too. A signed-in page, or a page with no failure behind it, is not ours to repair.
  if(!reconnect?.failures)return 'not_locked';
  if(await runner.isAuthenticated?.().catch(()=>true)!==false)return 'signed_in';
  return null;
}

// Review fix 2: the connect slot for a repair pass is the queue's exclusive browser slot (Queue.exclusive returns {value} or null),
// so Queue.pump cannot start a job on the main page while the up-to-45-second routing pass runs.
export const exclusiveConnectSlot=({queue,isConnecting,setConnecting,onClaim=()=>{}})=>async fn=>{
  const r=await queue.exclusive(async()=>{if(isConnecting()||queue.closing)return null;setConnecting(true);onClaim();try{return await fn();}finally{setConnecting(false);}});
  return r?.value??null;
};

export function startLockRepair({runner,queue,reconnect,workers,isConnecting=()=>false,withConnectSlot,enabled=true,pollMs=60000,now=()=>Date.now()}){
  const state={enabled:!!enabled,attempts:0,last_attempt_at:null,last_result:null,lock_seen_at:null,last_skip:null,next_at:null,stale_popups_closed:0,last_restart:null};
  if(!enabled)return {state,tick:async()=>'disabled',stop(){}};
  let running=false;
  const tick=async()=>{
    if(running)return 'running';running=true;
    try{
      const skip=await lockRepairSkip({runner,queue,reconnect,workers,isConnecting});
      state.last_skip=skip;
      if(skip==='signed_in'){
        // A person (or PCNX) finished the sign-in: verified clean Home ends the failure streak.
        if(await runner.reportReviewResolved?.().catch(()=>false))await reconnect?.noteVerifiedHome?.('verified_home');
        state.lock_seen_at=null;state.next_at=null;return skip;
      }
      if(skip==='not_locked'){state.lock_seen_at=null;state.next_at=null;return skip;}
      if(skip&&skip!=='stale_popup')return skip;
      state.lock_seen_at??=new Date(now()).toISOString();
      if(state.next_at&&now()<Date.parse(state.next_at)){state.last_skip='waiting_allowed_time';return 'waiting_allowed_time';}
      const gate=reconnect?.check?.();
      if(gate?.code===CODES.VERIFICATION){state.next_at=null;state.last_skip='verification_pending';return 'verification_pending';}
      if(gate?.next_allowed_at){state.next_at=gate.next_allowed_at;state.last_skip='waiting_allowed_time';return 'waiting_allowed_time';}
      if(gate)return state.last_skip=gate.code||'refused';
      if(skip==='stale_popup'){
        // 0.18.45 (h2): only when a retry is due (the gate admits one), so an in-flight popup sign-in has had the whole
        // backoff to finish by itself. Own stale popup without a prompt closed, own stuck sign-in Home reloaded (auth.mjs),
        // inside the exclusive slot; the next tick routes from there.
        const r=await withConnectSlot(async()=>(await lockRepairSkip({runner,queue,reconnect,workers,isConnecting:()=>false,inSlot:true}))==='stale_popup'?restartOwnSignIn(runner):null);
        if(r?.closed){state.stale_popups_closed+=r.closed;state.last_restart=r.outcome;return 'stale_popup_closed';}
        if(r)state.last_restart=r.outcome;
        return skip;
      }
      const page=runner.page;
      const r=await withConnectSlot(async()=>{
        // Re-check everything the awaits could have changed, inside the claimed slot.
        if(await lockRepairSkip({runner,queue,reconnect,workers,isConnecting:()=>false,inSlot:true})!==null||runner.page!==page)return {state:'skipped'};
        state.attempts++;state.last_attempt_at=new Date(now()).toISOString();
        // After a failed attempt, the next try starts from a freshly reloaded Locked page (idle-session.mjs reloads only
        // an exact Locked Home with no dialog, form or prompt); the fresh-page sign-ins of Nov 11 succeeded.
        if(reconnect?.failures){runner.idleReloadPage=null;state.last_restart=(await restartOwnSignIn(runner).catch(()=>({outcome:'unavailable'}))).outcome;}
        // 0.18.49 review: noRelaunch. If the main page closed meanwhile (a person closed the tab during the restart), open
        // returns the 'closed' status without closing or launching a browser, so a retained worker window sharing the main
        // browser survives; that is "not repaired", never a routing failure.
        try{return await (runner.connect?runner.connect({interactive:false,noRelaunch:true}):runner.open({interactive:false,noRelaunch:true}));}
        catch(e){return {state:'error',code:e?.code??'CONNECT_FAILED'};}
      });
      if(!r){state.last_skip='busy';return 'busy';}
      if(r.state==='skipped')return 'skipped';
      // A refusal is not an attempt: wait for the gate's next allowed time.
      if([CODES.BUDGET,CODES.COOLDOWN,CODES.UNWRITABLE,CODES.VERIFICATION].includes(r.code)){state.attempts--;state.next_at=reconnect?.check?.()?.next_allowed_at??null;}
      else if(r.state!=='ready')state.next_at=reconnect?.check?.()?.next_allowed_at??null;
      state.last_result={at:state.last_attempt_at,state:r.state,...(r.code?{code:r.code}:{})};
      if(r.state==='ready'){state.lock_seen_at=null;state.next_at=null;}
      return r.state;
    }catch{state.last_skip='error';return 'error';}
    finally{running=false;}
  };
  const timer=setInterval(tick,pollMs);timer.unref?.();
  return {state,tick,stop(){clearInterval(timer);}};
}
