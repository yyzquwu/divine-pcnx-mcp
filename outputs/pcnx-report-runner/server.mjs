import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Runner, ReportError, validate, provider, programs, origin, inspectCatalogFile } from './report.mjs';
import { startLegacyAttachmentValidation } from './legacy-attachments.mjs';
import { Vault, config as readConfig } from './vault.mjs';
import { publicReports, reportById } from './catalog.mjs';
import { catalogResultScope, completedCatalogMatches } from './catalog-evidence.mjs';
import { closeIdleCatalogValidator } from './catalog-validation.mjs';
import { publicBillingExports, billingReportIds } from './billing-expected.mjs';
import { Store } from './store.mjs';
import { Queue, alertHold, signInWaitMessage } from './queue.mjs';
import { AutoReconnect, installAutoReconnect, CODES as RECONNECT, explicitRequest, isRefusal } from './auto-reconnect.mjs';
import {restartOwnSignIn} from './auth.mjs';
import { inquire, dates } from './inquiry.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {readDocuments} from './document-store.mjs';
import {dataOptions,liveRequest,jobData} from './live-data.mjs';
import {openArchive} from './archive-bridge.mjs';
import {fetchRequest,fetched} from './cached-fetch.mjs';
import {openWorkflows,workflowRequest,WORKFLOW_RESUME_ANSWER_MS} from './workflow-bridge.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';
import {envPath} from './paths.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {BillingKernel} from './billing-kernel.mjs';
import {authTelemetry} from './billing-auth.mjs';
import {BrowserWorkers,workerCount} from './browser-workers.mjs';
import {startKeepAlive,keepAliveMinutes} from './keep-alive.mjs';
import {holdPolicy,startHoldWatch,lostReviewMessage,serialReviewMessage,workerJournalError} from './hold-policy.mjs';
import {startLockRepair,lockRepairEnabled,exclusiveConnectSlot} from './lock-repair.mjs';
import {withCaller,takeBodyCaller,CALLER_HEADER} from './caller.mjs';
import {configureFreshness,freshnessGlance,freshnessConfig} from './freshness.mjs';
import {configureCheckGroups} from './billing-check-groups.mjs';
import {configureTitleOverrides} from './report-title-overrides.mjs'; // workstream J
import {ensureUsage,withCallers,usageReport,statusExtras} from './usage.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
// package.json is the single version source; the MCP worker reads the same file.
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const publicCatalogResult = (result, status) => {
  if(result&&status.attachment_date_status==='unresolved')result={...result,attachment_date_proof:undefined};
  if (!result) return result;
  if (status.patient_scope_status==='unresolved') return {...result,patient_scope:undefined,patient_scope_proof:undefined};
  if (status.date_scope_status==='unresolved') return {...result,date_scope_proof:undefined};
  return result;
};

export async function createServer({ port = 4127, stateDir = path.resolve(root, '../../work/pcnx-runner'), downloads = path.join(root, 'downloads'), runner, inquiry, workflowBridge, token = randomBytes(32).toString('hex'), alertWebhook = process.env.PCNX_ALERT_WEBHOOK, workflowAnswerMs = WORKFLOW_RESUME_ANSWER_MS, onStop, autoRecoverDelays = [60000, 300000, 900000], autoRecoverPollMs = 15000, autoRecoverHourly = 6, ownershipKernel = new BillingKernel(), browserWorkers = process.env.PCNX_BROWSER_WORKERS || 4, shutdownGraceMs = 30000, shutdownAbortMs = 15000, autoReconnect } = {}) {
  const capacity=workerCount(browserWorkers);
  for(const ms of [shutdownGraceMs,shutdownAbortMs])if(!Number.isSafeInteger(ms)||ms<0||ms>300000)throw new ReportError('INVALID_CONFIG','Shutdown time limits must be integers from 0 to 300000 milliseconds.');
  // Bind FIRST: duplicate launches cannot touch state, reconstruct jobs or recover browsers.
  let handler, lease, store, attachmentValidation, closing, uninstallReconnect = () => {};
  // 0.18.45: each request carries its caller label (X-PCNX-Requested-By, or a body requested_by) to queue.submit.
  const server = http.createServer((req,res) => handler ? withCaller(req.headers[CALLER_HEADER],()=>handler(req,res)) : (res.writeHead(503),res.end()));
  await new Promise((resolve,reject) => { server.once('error',reject);server.listen(port,'127.0.0.1',resolve); });
  try {
  lease = await ownershipKernel.lease(stateDir);
  runner ||= new Runner(downloads);
  runner.billingOwnership = {kernel:ownershipKernel,owner:lease.owner,valid:lease.valid};
  const privateDir = path.join(stateDir, 'private');
  await new Vault(privateDir).secure();
  store = new Store(path.join(privateDir, 'reports.sqlite'),{downloads});
  const runInquiry = inquiry || (async (f,id) => {
    const dir=path.join(privateDir,'inquiries',id),r=await inquire({PATID:f.patid,month:f.month},undefined,dir);
    if (r.error?.includes('sign-in')) throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);
    if (!r.request_scope_verified || !r.identity_verified || !['Active Medicaid','Inactive Medicaid'].includes(r.coverage)) throw new ReportError('INQUIRY_REVIEW_REQUIRED','Historical inquiry could not be verified. Private evidence is retained; no count or chart change was made.',422);
    const file=path.join(dir,`${f.month}_${f.patid}.json`);
    return {patid:f.patid,month:f.month,coverage:r.coverage,other_payer:r.other_payer,county_code:r.county_code,aid_code:r.aid_code,agency_episode_covers_month_end:r.agency_episode_covers_month_end,request_scope_verified:true,identity_verified:true,posted:false,source_file:file,sha256:createHash('sha256').update(await readFile(file)).digest('hex'),completed_at:r.completed_at};
  });
  // Only an absolute http(s) URL is accepted for alert delivery. Invalid or absent values mean no webhook.
  const webhook=(()=>{try{const u=new URL(alertWebhook??'');return['http:','https:'].includes(u.protocol)?u.href:undefined;}catch{return undefined;}})();
  const workers=capacity>1&&runner instanceof Runner?new BrowserWorkers(runner,capacity):null;
  const alerts={file:path.join(privateDir,'alerts.jsonl'),webhook};
  // 0.18.43: the durable auto-reconnect latch (<private>\auto-reconnect.json). Loaded fail-closed before any job,
  // recovery or route can run, installed process-wide so every Runner in this process is gated, and attached to the
  // main runner. Its stop alert uses the existing alerts.jsonl writer (and webhook).
  let reconnectConfig={};try{reconnectConfig=await readConfig();}catch{/* defaults */}
  const reconnect=autoReconnect??await AutoReconnect.open({dir:privateDir,config:reconnectConfig,alert:payload=>alertHold(alerts,payload)});
  configureFreshness(reconnectConfig);ensureUsage(store); // 0.18.45: config.json freshness_policy; usage_events table
  configureCheckGroups(reconnectConfig); // workstream I: config.json check_eft_max_checks / check_eft_group_size (billing-check-groups.mjs)
  configureTitleOverrides(reconnectConfig); // workstream J: config.json report_title_overrides (report-title-overrides.mjs)
  uninstallReconnect=installAutoReconnect(reconnect);
  if(runner&&typeof runner==='object'&&!runner.autoReconnect)runner.autoReconnect=reconnect;
  const queue = new Queue(store, runner, downloads, runInquiry, {workers,alerts,policy:holdPolicy(reconnectConfig)});
  await queue.catalogRecovery;
  const archive = await openArchive(store,privateDir);
  const workflows = workflowBridge ?? await openWorkflows(privateDir);
  const comparisons = new ComparisonWorker(path.join(privateDir,'reports.sqlite'));
  if(workers)workers.autoCloseEnabled=queue.policy.auto_close_harmless_windows; // 0.18.45 hold-policy.mjs
  runner.billingStateDir = privateDir;
  const billing = billingLifetime(runner);
  const billingJob={filters:{report:'eob-summary'}};
  const workerReviewState=queue.workerReview.inspect();
  const workerReviewBlocked=workerReviewState.fault||workerReviewState.lost.length>0;
  if(!workerReviewBlocked)try {await billing.cleanProfiles();} catch {queue.startHold('report_review',{code:'BILLING_SESSION_CLOSE_FAILED',job:billingJob});}
  if(billing.unresolved()){
    queue.startHold('report_review',{code:'INTERRUPTED',job:billingJob});
    if(!workerReviewBlocked)try{await billing.recover();}catch{/* Durable ownership and review remain; Connect can retry termination. */}
  }
  const workerGeneration=lost=>createHash('sha256').update(JSON.stringify([lease.owner.instance,...lost.map(r=>`${r.id}:${r.loss}:${r.revision}`).sort()])).digest('hex');
  let presentedWorkerReview;
  const lostReviewStatus=({lost,fault})=>fault?{state:'journal_unavailable',message:workerJournalError().message}:lost.length?{
    state:'acknowledgment_required',generation:workerGeneration(lost),count:lost.length,hold_since:lost[0].hold_since,message:lostReviewMessage(lost),
    jobs:[...new Set(lost.map(r=>r.job_id))].map(id=>({id,report:store.job(id)?.filters?.report??null}))
  }:null;
  const reviewPaused=()=>queue.paused&&queue.pauseReason==='report_review';
  const billingReview=()=>reviewPaused()&&[...billingReportIds,'billing-auth-probe'].includes(store.queueHold()?.report);
  // 0.18.0: billing runs on the shared session, so its review hold is released like any report review: verified clean Home.
  const billingReviewStep='Billing is held for review. Use Connect PCNX on the control page to show the dedicated PCNX window. Review PCNX server-side state without discarding or submitting anything, return the window to authenticated clean Home, then call pcnx_connect (billing_recovery="catalog_only_after_review" is also accepted). Failed billing jobs are never replayed.';
  const pauseStatus=()=>({paused_for_sign_in:queue.paused&&!reviewPaused()||store.count(['waiting_sign_in'])>0,paused_for_report_review:reviewPaused()});
  const retainedWorkerReview=()=>!!(workers?.held.size&&(queue.workerHoldGlobal||!workers.outsLocal()));
  const workerReviewMessage='Use Connect PCNX on the control page to bring retained worker windows forward. Return those windows to authenticated Home, then use Connect PCNX again to verify the main session.';
  const reviewMessage=()=>{
    if(queue.workerReview.liveSerial())return serialReviewMessage;
    if(retainedWorkerReview())return workerReviewMessage;
    if(store.queueHold()?.code==='REPORT_DATE_REVIEW_REQUIRED')return 'Review the report date warning in the dedicated PCNX window and return to Home before using Connect PCNX to resume queued reports.';
    return 'PCNX browser review is required. Review the dedicated PCNX window and return to clean authenticated Home before connecting again.';
  };
  const nextSteps={report_review:'Open the dedicated PCNX window, resolve the dialog without discarding forms, return to Home, then call pcnx_connect.',sign_in:'Use Connect PCNX on the control page to show the dedicated PCNX window. Complete sign-in and any verification prompt, then return to Home. The existing queue resumes automatically after clean authenticated Home is verified.',dialog_open:'A PCNX dialog is open on the signed-in dedicated page. Use Connect PCNX on the control page to show the window. Review the dialog without discarding forms or submitting anything, return to Home, then call pcnx_connect.'};
  // Hold details are durable: report-date holds are stored with the hold row, sign-in holds on the waiting job.
  const holdStatus=(workerReview=lostReviewStatus(queue.workerReview.inspect()))=>{
    const p=pauseStatus();if(!p.paused_for_report_review&&!p.paused_for_sign_in)return null;
    const review=p.paused_for_report_review,serial=review&&queue.workerReview.liveSerial();
    const meta=review?(store.queueHold()??(serial?{...serial.row,code:'WORKER_REVIEW_REQUIRED',report:'patient-documents'}:{})):{},waiting=review?undefined:store.first(['waiting_sign_in']);
    const dialogOpen = runner.modalHint && runner.modalHint !== 'login';
    const wait = recovery.hold === recoverHold() ? recovery.waiting : null;
    let nextStep = 'PCNX is watching for Home and retries automatically when eligible. Keep the existing request. It resumes after sign-in is verified.';
    if (review) nextStep = workerReview?.message ?? (serial ? serialReviewMessage : billingReview() ? billingReviewStep : retainedWorkerReview() ? workerReviewMessage : nextSteps.report_review);
    else if (dialogOpen || wait === 'unexpected_page') nextStep = nextSteps.dialog_open;
    else if (reconnect.snapshot().needs_person) nextStep = reconnect.statusMessage();
    else if (runner.authPending || runner.passwordSubmission || ['no_saved_login','verification_required','saved_login_rejected','credential_outcome_unknown','person_needed'].includes(wait)) nextStep = nextSteps.sign_in;
    return {...(review&&queue.holdAutoRelease?{auto_release:'verified_clean_home'}:{}),reason:review?'report_review':'sign_in',code:review?(meta.code??(workerReview?.state==='journal_unavailable'?'WORKER_HOLD_JOURNAL_UNAVAILABLE':workerReview?'WORKER_REVIEW_ACK_REQUIRED':'REPORT_DATE_REVIEW_REQUIRED')):(waiting?.code??'SIGN_IN_REQUIRED'),hold_since:(review?meta.hold_since??workerReview?.hold_since:waiting?.hold_since)??null,job_id:(review?meta.job_id:waiting?.id)??null,report:(review?meta.report:waiting?.filters?.report)??null,blocked_queued:store.count(['queued']),...(workers?{worker_windows_out:workers.status().out.length}:{}),next_step:nextStep,...(!review&&dialogOpen?{dialog_open:true}:{}),
      // 0.18.45 (H): recovery never ends. stopped is always null (kept for readers); waiting names a state only a person
      // can finish (no routing while it lasts, observation continues); next_at is the next attempt.
      ...(review?{}:{auto_recovery:{attempts:recovery.attempts,max:null,next_at:!recovery.next_at||recovery.waiting==='verification_required'?null:new Date(recovery.next_at).toISOString(),stopped:null,waiting:recovery.waiting,observing_home:!queue.closing,home_check_ms:autoRecoverPollMs,last:recovery.last,last_restart:recovery.restart??null}})};
  };
  // 0.18.45 (H): while a sign-in failure streak or a person-only prompt is waiting, status says so plainly (not over a
  // ready or running session, and not over a review hold's own message).
  const reconnectMessage=(state,current)=>!current&&!['ready','running','report_review_required'].includes(state)?reconnect.statusMessage():null;
  const resumeVerified=async({probeBilling=false,reviewRecovery=null,serialRecovery=null,authority=null}={})=>{
    queue.workerReview.requireAvailable();
    // 0.18.45: a worker window that is out of the pool (not under a global hold) does not block the resume.
    if(workers&&!await workers.reviewResolved()&&(queue.workerHoldGlobal||!workers.outsLocal()))throw new ReportError('WORKER_REVIEW_REQUIRED','Return every retained worker window to clean Home before resuming.',409);
    const reviewed=reviewPaused();
    // No isolated browser: a review hold (billing included) and billing_recovery="enable" both need the verified clean Home.
    // 0.17.15: the hold keeps its own code and message (report-date or browser review).
    if((reviewed||probeBilling)&&!await runner.reportReviewResolved?.())throw new ReportError(reviewed?(store.queueHold()?.code??'WORKER_REVIEW_REQUIRED'):'BILLING_HOME_REVIEW_REQUIRED',reviewed?reviewMessage():'Return the dedicated PCNX window to authenticated clean Home, then call pcnx_connect with billing_recovery="enable" again.',409);
    if(probeBilling&&(billing.state.disabled||billing.state.signinRejected||billing.state.signinHold)){Object.assign(billing.state,{disabled:false,signinRejected:false,signinHold:0});billing.save();} // history only; nothing reads it on the live path
    if(reviewRecovery&&(!await reviewRecovery.refresh()||!reviewRecovery.valid()))throw new ReportError('WORKER_REVIEW_REQUIRED',reviewMessage(),409);
    if(serialRecovery){
      const {original}=serialRecovery;
      const current=()=>reconnect.attendedBound(authority)&&queue.workerReview.liveSerial()===serialRecovery&&
        runner.page===original.page&&runner.ctx===original.ctx&&runner.browser===serialRecovery.browser&&
        runner.headless===false&&!runner.taskReviewOrigin&&!runner.authPending&&!runner.passwordSubmission&&!billing.unresolved();
      const proof=await runner.attendedHomeProof?.({liveAuth:true});
      try{
        if(!proof||!await proof.refresh()||!proof.valid()||!current())throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
        queue.workerReview.settleSerial(serialRecovery);
        queue.resume({reviewed});
      }finally{await proof?.dispose();}
    }else queue.resume({reviewed});
    reviewRecovery?.commit();
  };
  queue.documents=(v,id,update,worker=runner)=>documents(worker,v,id,path.join(privateDir,'documents'),update,store);
  queue.preflight=async v=>{
    const dir=path.join(privateDir,'documents');
    if(v.report==='patient-documents'&&v.action==='document')await (await import('./document-detail.mjs')).resolveDocument(store,dir,v.index_snapshot_id,v.document_id);
    if(v.report==='patient-documents'&&v.action==='documents')await (await import('./document-batch.mjs')).resolveBatch(store,dir,{index_snapshot_id:v.index_snapshot_id,document_ids:v.document_ids});
  };
  let connecting = false, app, verificationTimer, attendedAuthority = null;
  // 0.18.43: attended authority belongs to one Connect request. It survives that request only to observe the person
  // finishing a prompt in the window, bound to the request's page, context and hold, and ends at the first change.
  const endAttended=()=>{if(attendedAuthority){reconnect.endAttended(attendedAuthority);attendedAuthority=null;}};
  const currentAuthority=hold=>{
    const a=attendedAuthority;if(!a)return null;
    if(!reconnect.attendedBound(a)||a.page!==runner.page||a.ctx!==runner.ctx||a.hold!==hold){endAttended();return null;}
    return a;
  };
  // A durably cleared stop ends the failed idle period. Its reload claim must not poison the next idle period.
  // The caller has verified clean Home; a failed/stale clear retains both the stop and the claim.
  const clearAttended=async a=>{
    const proof=runner instanceof Runner?await runner.attendedHomeProof():null;
    if(runner instanceof Runner&&!proof){reconnect.endAttended(a);return false;}
    const bound=a.bound;
    if(proof){a.bound=()=>bound()&&proof.valid();a.refreshHome=proof.refresh;}
    try{const cleared=await reconnect.clearAttended(a);if(cleared)runner.idleReloadPage=null;return cleared;}
    finally{if(proof){if(!proof.valid())reconnect.endAttended(a);await proof.dispose();a.bound=bound;delete a.refreshHome;}}
  };
  // 0.18.45 (H): there is no stop to wait for. Callers have verified clean authenticated Home; that ends the failure
  // streak (as attended when a person's Connect authority is live) and the held queue resumes. Never waits for a person.
  const latchReleased=async hold=>{
    const a=currentAuthority(hold);let cleared=false;
    if(a){cleared=await clearAttended(a);endAttended();}
    if(!cleared&&await reconnect.noteVerifiedHome('verified_home'))runner.idleReloadPage=null;
    return true;
  };
  const watchVerification=()=>{
    clearTimeout(verificationTimer);
    verificationTimer=setTimeout(async()=>{
      if(queue.closing)return;
      const hold=recoverHold();if(!hold||reviewPaused())return;
      if(queue.busy||connecting){watchVerification();return;}
      connecting=true;
      try{
        if(await runner.modalError?.())return;
        if(queue.closing||queue.busy||recoverHold()!==hold)return;
        // Only observes, always: expiry or a replaced page ends routing authority for good. A new pass needs a new click.
        const status=await runner.finishVerification({requireCleanHome:currentAuthority(hold)!==null});
        if(queue.closing||queue.busy||recoverHold()!==hold)return;
        if(status.state==='ready'){
          if(runner.reportReviewResolved&&!await runner.reportReviewResolved())return;
          if(await latchReleased(hold)){
            if(!queue.closing&&!queue.busy&&recoverHold()===hold)await resumeVerified();
            return;
          }
        }
        if(status.state==='closed')return;
      }catch{ return; } // Preserve the window and paused jobs on an unexpected state.
      finally{connecting=false;}
      watchVerification();
    },2000);verificationTimer.unref();
  };
  // A sign-in hold (for example PCNX's idle "Locked" page) recovers on its own when a saved login is configured: a bounded,
  // non-interactive Connect PCNX, i.e. the same autoSignIn that clicks "Login with Enterprise Credentials". It never routes
  // for a report-date hold, while Microsoft verification (MFA) is pending, or after the saved login was rejected, so a
  // password is never retried and MFA is never answered. The first attempt of a hold waits autoRecoverDelays[0]; later
  // attempts follow the auto-reconnect gate's backoff (next_allowed_at); at most autoRecoverHourly attempts in any hour.
  // 0.18.45 (H): it never ends. A state only a person can finish sets recovery.waiting and routes nothing while it lasts;
  // every tick re-evaluates it, and observation of a verified clean Home resumes the queue at once.
  let recoverTimer,recovery={hold:null,attempts:0,next_at:null,stopped:null,waiting:null,last:null},recoverLog=[];
  const recoverHold=()=>queue.paused&&queue.pauseReason==='sign_in'?(store.first(['waiting_sign_in'])?.hold_since??'paused'):null;
  const scheduleRecover=()=>{clearTimeout(recoverTimer);if(queue.closing)return;recoverTimer=setTimeout(tickRecover,autoRecoverPollMs);recoverTimer.unref();};
  const rejected=()=>/rejected the saved login|credentials are unavailable/i.test(runner.authMessage||'');
  const tickRecover=async()=>{
    let owned=false;
    try{
      const hold=recoverHold();
      if(!hold){
        recovery={hold:null,attempts:0,next_at:null,stopped:null,waiting:null,last:recovery.last};
        const workerReview=queue.workerReview.inspect();
        if(workerReview.fault||workerReview.lost.length)return;
        // 0.18.46 (integration review): a resume can happen while the last route is still settling, when noteVerifiedHome
        // declines; the streak (retrying, backoff step) then outlived the verified Home. With no hold, nothing busy and the main
        // page verified at clean authenticated Home, end it here (noteVerifiedHome itself still refuses while anything routes).
        if(reconnect.failures&&!queue.busy&&!connecting&&!queue.closing&&await runner.reportReviewResolved?.().catch(()=>false)===true&&!queue.busy&&!connecting)await reconnect.noteVerifiedHome('verified_home');
        return;
      }
      if(recovery.hold!==hold)recovery={hold,attempts:0,next_at:Date.now()+autoRecoverDelays[0],stopped:null,waiting:null,last:recovery.last};
      if(queue.busy||connecting||queue.closing)return;
      // Claim the connect slot synchronously, before any await, and hold it through eligibility, connect and resume, so
      // Connect PCNX, the verification watcher, the shutdown guard and close() all see the operation.
      connecting=true;owned=true;
      // Retry limits stop sign-in attempts, not observation of a completed human sign-in. This also covers restored
      // holds without a verification watcher. Require clean Home twice; a ready label alone cannot release the queue.
      const current=()=>!queue.closing&&!queue.busy&&recoverHold()===hold;
      if(await runner.reportReviewResolved?.()){
        if(!current())return;
        clearTimeout(verificationTimer);
        const s=await (runner.finishVerification?.()??runner.status());
        if(!current())return;
        if(s.state==='ready'&&await runner.reportReviewResolved?.()&&current()&&await latchReleased(hold)&&current()){
          recovery.last={at:new Date().toISOString(),state:'ready',via:'verified_home'};
          await resumeVerified();
        }
        return;
      }
      if(!current()||!recovery.next_at||Date.now()<recovery.next_at)return;
      // A person is finishing an attended Connect: automatic routing stays out of that window.
      if(currentAuthority(hold))return;
      // States only a person can finish route nothing; each tick re-evaluates them (observation above continues).
      const waitFor=reason=>{recovery.waiting=reason;};
      if(runner.authPending)return waitFor('verification_required');
      if(rejected())return waitFor('saved_login_rejected');
      if(runner.passwordSubmission)return waitFor('credential_outcome_unknown');
      // A signed-in page behind a PCNX dialog is a review matter: no browser work, no credential, nothing dismissed.
      if(await runner.modalError?.())return waitFor('dialog_open');
      if(!await (runner.canConnect?.()??runner.canAutoSignIn?.()??false))return waitFor('no_saved_login');
      // Re-check everything the await could have changed before any browser work.
      if(queue.closing||queue.busy||recoverHold()!==hold)return;
      if(runner.authPending)return waitFor('verification_required');
      if(rejected())return waitFor('saved_login_rejected');
      if(runner.passwordSubmission)return waitFor('credential_outcome_unknown');
      // The connector's own gate comes first: retry wait, budget, minimum gap and the verification watch postpone this
      // hold's next attempt to next_allowed_at, where every normal gate is re-evaluated. Nothing here is terminal.
      const postpone=g=>{recovery.next_at=Math.max(Date.now()+1000,Date.parse(g.next_allowed_at)||0);};
      const later=()=>{recovery.next_at=Date.now()+autoRecoverDelays[Math.min(Math.max(0,recovery.attempts),autoRecoverDelays.length-1)];};
      const gate=reconnect.check();
      if(gate?.code===RECONNECT.VERIFICATION)return waitFor('verification_required');
      if(gate?.next_allowed_at){recovery.waiting=gate.reason==='person_needed'?'person_needed':null;postpone(gate);return;}
      if(gate){later();return;}
      const now=Date.now();recoverLog=recoverLog.filter(t=>now-t<3600000);
      if(recoverLog.length>=autoRecoverHourly){recovery.next_at=recoverLog[0]+3600000;return;}
      recovery.waiting=null;
      // After a failure: close only this connector's own stale sign-in popup (no prompt on it), and let the next try
      // start from a freshly reloaded Locked page (auth.mjs, idle-session.mjs).
      // 0.18.45 (h2): restart from a routable state: own stale popup closed, own stuck sign-in Home reloaded (auth.mjs).
      if(reconnect.failures){recovery.restart=(await restartOwnSignIn(runner).catch(()=>({outcome:'unavailable'}))).outcome;runner.idleReloadPage=null;}
      if(!current())return;
      recoverLog.push(now);recovery.attempts++;
      clearTimeout(verificationTimer);
      let s;
      try{s=await (runner.connect?runner.connect({interactive:false}):runner.open({interactive:false}));}
      catch(e){s={state:'error',code:e?.code??'CONNECT_FAILED'};}
      recovery.last={at:new Date(now).toISOString(),state:s.state,...(s.code?{code:s.code}:{})};
      // A refusal, or a surface that stopped routing before any click, is not an attempt.
      if([RECONNECT.STOPPED,RECONNECT.BUDGET,RECONNECT.COOLDOWN,RECONNECT.UNWRITABLE,RECONNECT.VERIFICATION,'UNEXPECTED_OPEN_FORM'].includes(s.code)){recoverLog.pop();recovery.attempts--;}
      if(s.code==='UNEXPECTED_OPEN_FORM'){recovery.waiting='unexpected_page';later();return;}
      if(s.state==='ready'&&!queue.closing&&recoverHold()===hold){await resumeVerified();return;}
      if(runner.authPending){recovery.waiting='verification_required';if(s.session_surface?.browser_visible&&runner.finishVerification){connecting=false;owned=false;watchVerification();}return;}
      if(rejected())return waitFor('saved_login_rejected');
      if(runner.passwordSubmission)return waitFor('credential_outcome_unknown');
      // Not ready: the gate's backoff decides when the next attempt is allowed, indefinitely.
      const g=reconnect.check();
      if(g?.code===RECONNECT.VERIFICATION)return waitFor('verification_required');
      if(g?.next_allowed_at){recovery.waiting=g.reason==='person_needed'?'person_needed':null;postpone(g);}
      else later();
    }catch{/* Preserve the hold, window and paused jobs on an unexpected state; the next tick re-evaluates. */}
    finally{if(owned)connecting=false;scheduleRecover();}
  };
  // Shutdown guard for /api/service/stop and /admin/shutdown. It refuses while an export, a connect or a hold is active,
  // and unless the browser surface is verified Home with no form or dialog. The check runs in the queue's browser slot,
  // so no job can start between it and the close. force_after_review skips only the hold and surface checks, for a person
  // who has looked at the window. A running export or connect still refuses.
  const workerStopRefusal=force=>{
    const review=queue.workerReview.inspect();
    if(review.fault)return 'worker_hold_journal_unavailable';
    if(!force&&(queue.workerReview.liveHeldKeys(review.lost).length||queue.workerReview.serialSurvivor()||runner.taskReviewOrigin?.serial))return 'worker_review_required';
    return null;
  };
  const shutdownVerdict = async ({ force = false } = {}) => {
    const held = await queue.exclusive(async () => {
      if (runner.sessionRestoreBrowser?.isConnected()) return {safe:false,reason:'session_restore_browser_retained'};
      const workerReason=workerStopRefusal(force);
      if(workerReason)return {safe:false,reason:workerReason};
      if (connecting || store.count(['running']) || (!force && (queue.paused || store.count(['waiting_sign_in'])))) return { safe: false, reason: 'work_or_hold_active' };
      if (!force) {
        let surface = null;try { surface = await runner.shutdownSurface?.(); } catch {}
        if (!surface?.safe) return surface?.reason ? surface : { safe: false, reason: 'surface_unverifiable' };
      }
      queue.closing = true;
      return { safe: true };
    });
    return held?.value ?? { safe: false, reason: 'work_or_hold_active' };
  };
  // A resume can outlast the caller's budget; the bridge allows it up to its own hard cap. Past workflowAnswerMs the caller
  // gets 202 and the bridge keeps the resume going. The worker is serial, so a read for that run would wait behind it, and a
  // second resume would run after the first. Both get the same 202 here and never reach the worker.
  const resumeInProgress = run_id => ({ state: 'resume_in_progress', code: 'WORKFLOW_RESUME_IN_PROGRESS', run_id, message: 'A resume for this run is still running in the Divine workflow worker, so it was not started again. Call pcnx_workflow with action=read and this run_id for its result. Do not resume it again until read shows the run has not finished.' });
  const workflowAnswer = async v => {
    if (v.action !== 'start' && workflows.resumeInFlight?.(v.run_id)) return [202, resumeInProgress(v.run_id)];
    const work = workflows.request(v);
    if (v.action !== 'resume') return [200, await work];
    const LATE = Symbol('late');let timer;
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(LATE), workflowAnswerMs); });
    try {
      // A rejection after the answer window is still handled: Promise.race has subscribed to work.
      const result = await Promise.race([work, late]);
      return result === LATE ? [202, resumeInProgress(v.run_id)] : [200, result];
    } finally { clearTimeout(timer); }
  };
  const refuseShutdown = (send, verdict) => send(409, { busy: true, code: 'BUSY', reason: verdict.reason, message: 'PCNX work, a hold, or an unverified browser surface is active. Return the dedicated PCNX window to Home and retry.' });
  const stoppingError = () => new ReportError('STOPPING','Service is stopping. Retry after it restarts.',503);
  const readBody = async (req,maxBytes=16384) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new ReportError('INVALID_REQUEST', 'Use Content-Type: application/json.', 415);
    const chunks=[];let size=0;
    for await (const c of req) { size+=c.length; if (size > maxBytes) throw new ReportError('REQUEST_TOO_LARGE', `Request exceeds ${maxBytes/1024} KB.`, 413);chunks.push(c); }
    // Shutdown can start while the body is still arriving. The request passed the check at arrival, so re-check once the
    // body is complete, before any route acts on it.
    if (queue.closing) throw stoppingError();
    let v;try { v=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ReportError('INVALID_JSON', 'Invalid JSON.'); }
    return takeBodyCaller(v); // 0.18.45: requested_by is a label, removed before route validation
  };
  const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
  // 0.18.44: owner opt-in idle keep-alive on the main dedicated page only (keep-alive.mjs).
  const keepAlive=startKeepAlive({runner,queue,isConnecting:()=>connecting,minutes:runner instanceof Runner?keepAliveMinutes(reconnectConfig):0});
  // 0.18.45: bounded waits, out-of-pool worker return and main-window hold release (hold-policy.mjs).
  const holdWatch=startHoldWatch({queue,runner,workers,reconnect,resume:()=>resumeVerified(),isConnecting:()=>connecting,pollMs:autoRecoverPollMs});
  // 0.18.45: an idle lock with no hold gets gated non-interactive reconnects on the retry schedule (lock-repair.mjs; config lock_repair, default on with keep-alive).
  // The attempt holds the queue's exclusive slot (Queue.pump checks it; `connecting` alone it does not), so it can never overlap a job (review fix 2).
  const lockRepair=startLockRepair({runner,queue,reconnect,workers,isConnecting:()=>connecting,enabled:runner instanceof Runner&&keepAliveMinutes(reconnectConfig)>0&&lockRepairEnabled(reconnectConfig),
    withConnectSlot:exclusiveConnectSlot({queue,isConnecting:()=>connecting,setConnecting:v=>{connecting=v;},onClaim:()=>clearTimeout(verificationTimer)})});
  handler = async (req, res) => {
    const host = `127.0.0.1:${server.address().port}`;
    const base = `http://${host}`;
    let acceptedId;
    // A Check/EFT job has one archive capture per file (result.snapshot_ids); its receipts are listed under database.captures.
    const send = (code, body) => { if(archive&&body?.id){const ids=body.result?.snapshot_ids;if(store.batch(body.id))body={...body,database:archive.receipt(body.id)};else if(Array.isArray(ids)&&ids.length&&ids.every(id=>typeof id==='string'&&id.startsWith(body.id+'-c')))body={...body,database:{captures:ids.map(id=>archive.receipt(id))}};}res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const waitJob=async(id,ms)=>{
      if(!ms)return;
      const ctl=new AbortController(),abort=()=>ctl.abort();res.once('close',abort);
      try{if(res.destroyed)ctl.abort();await queue.wait(id,{timeoutMs:ms,signal:ctl.signal});}
      finally{res.off('close',abort);}
    };
    const sendData=data=>send(data.state==='complete'?200:['queued','running'].includes(data.state)?202:data.state==='waiting_sign_in'?409:502,data);
    // Catalog exports have one file (result.name). Billing exports list result.files; a job with several (one per Check/EFT) needs
    // ?name=<exact file name from the result>. A name that is not in the result is never read from disk.
    const fileTypes = { csv: 'text/csv', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', pdf: 'application/pdf' };
    const sendFile = async (job, requested = null) => {
      const entry = Array.isArray(job.result.files)
        ? (requested !== null ? job.result.files.find(f => f.name === requested) : job.result.files.length === 1 ? job.result.files[0] : undefined)
        : requested === null || requested === job.result.name ? { name: job.result.name, format: job.result.format, charset: job.result.charset } : undefined;
      if (!entry) throw new ReportError(requested === null && job.result.files?.length ? 'FILE_NAME_REQUIRED' : 'NOT_FOUND', requested === null && job.result.files?.length ? 'This job has several files. Add ?name= with a file name from its result.' : 'No such file in this job.', requested === null && job.result.files?.length ? 400 : 404);
      if(typeof entry.name!=='string'||path.basename(entry.name)!==entry.name)throw new ReportError('SOURCE_CHANGED','The saved attachment no longer matches this job.',409);
      const file = path.join(downloads, entry.name);
      const headers = (size,charset) => {
        if (job.result.warnings?.length && !Array.isArray(job.result.files)) res.setHeader('X-PCNX-Date-Scope-Review', 'required');
        res.writeHead(200, { 'Content-Type': entry.format === 'csv' ? `text/csv; charset=${charset || entry.charset || 'utf-8'}` : fileTypes[entry.format] ?? fileTypes.xlsx, 'Content-Length': size, 'Content-Disposition': `attachment; filename="${entry.name}"`, 'X-PCNX-Job': job.id });
      };
      if (reportById(job.filters.report) && !billingReportIds.includes(job.filters.report)) {
        const ctl=new AbortController(),abort=()=>ctl.abort();
        res.once('close',abort);
        const send = ({data,csv}) => new Promise(resolve=>{
          if (res.destroyed) { resolve(); return; }
          headers(data.length,csv?.charset);
          res.once('close',resolve);
          res.setTimeout(15000,()=>res.destroy());
          res.end(data,()=>{res.off('close',resolve);resolve();});
        });
        try{
          if (res.destroyed) ctl.abort();
          await inspectCatalogFile(file,job.filters,undefined,catalogResultScope(job.result),{
            signal:ctl.signal,
            send:async checked=>{
              const batch=store.batch(job.id);
              if(!await completedCatalogMatches(file,job,batch,checked.sha256,checked.patientSelector))
                throw new ReportError('SOURCE_CHANGED','The saved attachment no longer matches this job.',409);
              const status=store.savedScopeStatus(job,batch);
              const attachment=status.attachment_date_check??status.attachment_date_status??'verified';
              res.setHeader('X-PCNX-Attachment-Date-Status',attachment);
              if(status.date_scope_status)res.setHeader('X-PCNX-Date-Scope-Status',status.date_scope_status);
              if(status.attachment_date_check==='pending')res.setHeader('X-PCNX-Attachment-Date-Check','pending');
              if(status.patient_scope_status==='unresolved')
                res.setHeader('X-PCNX-Patient-Scope-Review','required');
              if(status.date_scope_status==='unresolved'||status.attachment_date_status==='unresolved')
                res.setHeader('X-PCNX-Date-Scope-Review','required');
              return send(checked);
            }
          });
        }catch(error){
          if(error.code==='ENOENT')throw new ReportError('SOURCE_MISSING','The saved attachment is missing.',404);
          throw error;
        }finally{res.off('close',abort);}
      } else {
        headers((await stat(file)).size);
        createReadStream(file).on('error', () => res.destroy()).pipe(res);
      }
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (req.headers.host !== host || req.headers.origin && req.headers.origin !== base)
        throw new ReportError('FORBIDDEN', 'Only this local application may use the endpoint.', 403);
      const u = new URL(req.url, base);
      if (req.method === 'GET' && assets[u.pathname]) {
        const [name, type] = assets[u.pathname];
        res.setHeader('Content-Type', `${type}; charset=utf-8`);
        const content = await readFile(path.join(root, name));
        res.end(content); return;
      }
      const supplied = Buffer.from(req.headers['x-pcnx-token'] || '');
      const expected = Buffer.from(token);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        throw new ReportError('UNAUTHORIZED', 'Open the app using Start PCNX Reports, or supply X-PCNX-Token.', 401);
      if(queue.closing&&req.method==='POST')throw new ReportError('STOPPING','Service is stopping. Retry after it restarts.',503);
      if (req.method === 'GET' && u.pathname === '/api/reports') {
        send(200, { provider, programs, reports: publicReports(), billing_exports: publicBillingExports() }); return;
      }
      if (req.method === 'GET' && u.pathname === '/api/health') {
        send(200, { version, state: 'available', session_reuse_only: typeof runner.restoreSessionOnly === 'function', ...pauseStatus(), queued: store.count(['queued']), auto_reconnect_stopped: reconnect.stopped, auto_reconnect_retrying: reconnect.failures > 0, auto_reconnect_needs_person: reconnect.personNeeded !== null }); return;
      }
      if (req.method === 'GET' && u.pathname === '/api/data/snapshots') { send(200, { snapshots: store.snapshots() }); return; }
      if(req.method==='GET'&&u.pathname==='/api/archive/status'){send(200,archive?.status()??{enabled:false});return;}
      if(req.method==='GET'&&u.pathname==='/api/workflows/status'){send(200,workflows?.status()??{enabled:false,reason:'Divine workflow integration is not configured.'});return;}
      if(req.method==='POST'&&u.pathname==='/api/workflows'){
        const v=workflowRequest(await readBody(req,512*1024));
        if(!workflows)throw new ReportError('WORKFLOW_UNAVAILABLE','Configure the Divine database workflow bridge before starting a workflow.',503);
        const [code,body]=await workflowAnswer(v);send(code,body);return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/readiness'){
        send(200,(await import('./source-readiness.mjs')).sourceReadiness(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/source-set'){
        send(200,(await import('./source-set.mjs')).sourceSet(store,await readBody(req,128*1024),archive));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/cohort'){
        send(200,(await import('./patient-cohort.mjs')).patientCohort(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/activity'){
        send(200,(await import('./patient-activity.mjs')).patientActivity(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/authorization-review'){
        send(200,(await import('./authorization-review.mjs')).authorizationReview(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/changes'){
        send(200,await comparisons.request(await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/usage'){send(200,usageReport(store,await readBody(req)));return;} // 0.18.45: metadata only
      if(req.method==='GET'&&u.pathname==='/api/freshness'){send(200,{...freshnessGlance(store),freshness_policy:freshnessConfig()});return;} // 0.18.45
      // Saved-data tools (pcnx_changes, pcnx_worklist, pcnx_match): read the store only; no job, browser or write.
      if(req.method==='POST'&&u.pathname==='/api/data/changes-since'){send(200,await comparisons.request(await readBody(req),'changes'));return;}
      if(req.method==='POST'&&u.pathname==='/api/data/worklist'){send(200,(await import('./worklists.mjs')).worklist(store,await readBody(req)));return;}
      if(req.method==='POST'&&u.pathname==='/api/data/authorization-scope'){send(200,(await import('./authorization-scope.mjs')).authorizationScope(store,await readBody(req)));return;} // L: counts only
      if(req.method==='POST'&&u.pathname==='/api/patient/match'){send(200,(await import('./identity-match.mjs')).identityMatch(store,await readBody(req,96*1024)));return;}
      if(req.method==='POST'&&u.pathname==='/api/jobs/read'){
        send(200,(await import('./jobs-read.mjs')).jobsRead(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/documents'){
        const j=await (await import('./document-cache.mjs')).submitDocuments(store,queue,path.join(privateDir,'documents'),await readBody(req));send(j.state==='complete'?200:202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/documents/read'){
        send(200,await readDocuments(store,path.join(privateDir,'documents'),await readBody(req)));return;
      }
      if(req.method==='POST'&&['/api/patient/data','/api/patient/overview','/api/patient/ids'].includes(u.pathname)){
        const {patientData,patientOverview,patientIds}=await import('./patient-data.mjs');
        const fn={'/api/patient/data':patientData,'/api/patient/overview':patientOverview,'/api/patient/ids':patientIds};send(200,fn[u.pathname](store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/snapshots'){
        send(200,(await import('./document-store.mjs')).patientSnapshots(store,await readBody(req)));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/patient/document-coverage'){
        send(200,await (await import('./document-coverage.mjs')).documentCoverage(store,path.join(privateDir,'documents'),await readBody(req)));return;
      }
      if (req.method === 'POST' && u.pathname === '/api/reports/discover') {
        const j=queue.submit((await import('./discovery.mjs')).discoveryFilters(await readBody(req)));
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if (req.method === 'POST' && u.pathname === '/api/reports/billing-auth-probe') {
        const v=await readBody(req);
        if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['diagnose_netsmart_host','diagnose_auth_surface'].includes(k))||['diagnose_netsmart_host','diagnose_auth_surface'].some(k=>k in v&&typeof v[k]!=='boolean'))throw new ReportError('INVALID_REQUEST','Auth probe accepts only optional diagnostic booleans.');
        const j=queue.submit({report:'billing-auth-probe',format:'json',...(v.diagnose_netsmart_host===true?{diagnose_netsmart_host:true}:{}),...(v.diagnose_auth_surface===true?{diagnose_auth_surface:true}:{})});
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      if (req.method === 'POST' && u.pathname === '/api/reports/billing-export') {
        const j=queue.submit((await import('./billing-export.mjs')).billingFilters(await readBody(req)));
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      // 0.18.14: capture the verified files of a failed Check/EFT job (HTTP only; no export, no PCNX access).
      if (req.method === 'POST' && u.pathname === '/api/reports/billing-capture') {
        send(200,await (await import('./billing-export.mjs')).backfillCapture(store,downloads,await readBody(req)));return;
      }
      if (req.method === 'POST' && u.pathname === '/api/eligibility/inquire') {
        const v=await readBody(req);
        if (!v || Array.isArray(v) || Object.keys(v).some(k=>!['patid','month'].includes(k)) || typeof v.patid!=='string' || !/^\d{1,12}$/.test(v.patid) || typeof v.month!=='string') throw new ReportError('INVALID_REQUEST','Supply only a numeric patid and YYYY-MM month.');
        let d;try {d=dates(v.month);} catch {throw new ReportError('INVALID_REQUEST','Use a valid month within the supported historical year.');}
        const j=queue.submit({report:'historical-eligibility',patid:v.patid,month:v.month,start_date:d.a,end_date:d.z,programs:['ALL'],format:'json'});
        send(202,{...j,status_url:`/api/jobs/${j.id}`});return;
      }
      // 0.18.45: saved Problem List Reminder / Documents in Draft rows (end_from/end_to: plan deadline, document date).
      if (req.method === 'POST' && ['/api/data/plan-reviews','/api/data/draft-documents'].includes(u.pathname)) { send(200, store.query(u.pathname.endsWith('/plan-reviews') ? 'problem-list-reminder' : 'documents-in-draft', await readBody(req))); return; }
      if (req.method === 'POST' && ['/api/data/census','/api/data/authorizations','/api/data/eligibility','/api/data/financial-eligibility'].includes(u.pathname)) {
        send(200, store.query(u.pathname.endsWith('/financial-eligibility') ? 'financial-eligibility-change' : u.pathname.endsWith('/census') ? 'census' : u.pathname.endsWith('/eligibility') ? 'county-aid-code' : 'authorization-status', await readBody(req))); return;
      }
      if (req.method === 'POST' && ['/api/data/medications','/api/data/diagnoses'].includes(u.pathname)) {
        send(200,store.history(u.pathname.endsWith('/medications')?'medication-history':'diagnosis-history',await readBody(req)));return;
      }
      if (req.method === 'GET' && u.pathname === '/api/status') {
        const workerReview=lostReviewStatus(queue.workerReview.inspect());
        const status = reviewPaused()?{state:'report_review_required',message:workerReview?.message??reviewMessage(),...(runner.reportReviewStatus?{report_review_surface:await runner.reportReviewStatus()}: {})}:await runner.status();
        const current = store.first(['running']);
          send(200, { ...status, version, session_reuse_idle:true, browser_workers:workers?.status()??{limit:1,active:queue.active.size,review_required:0,isolation:'serial'},current_jobs:[...queue.active.keys()], billing_auth:authTelemetry(current?.performance?.auth || (store.queueHold()?.job_id ? store.job(store.queueHold().job_id)?.performance?.auth : null) || runner.billingAuthTelemetry), database_archive:archive?.status()??{enabled:false}, ...pauseStatus(), queued: store.count(['queued']), hold: holdStatus(workerReview), ...(workerReview?{worker_review:workerReview}:{}), ...(queue.paused && !reviewPaused() && status.state === 'ready' ? { message: 'Signed in. Return to clean Home; the existing queue resumes automatically after verification.' } : {}), ...(current ? { current_job: current.id, message: current.message,...(!queue.paused?{state:'running'}:{}) } : {}), auto_reconnect: reconnect.snapshot(), keep_alive: {...keepAlive.state}, hold_policy: {...queue.policy, ...holdWatch.state}, lock_repair: {...lockRepair.state}, ...statusExtras(store,[...queue.active.keys()]), ...(reconnectMessage(status.state, current) ? { message: reconnectMessage(status.state, current) } : {}) }); return;
      }
      if (req.method === 'POST' && u.pathname === '/api/session/reuse') {
        const input = await readBody(req);
        if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).length) throw new ReportError('INVALID_REQUEST','Expected an empty JSON object.');
        if (typeof runner.restoreSessionOnly !== 'function') throw new ReportError('NOT_FOUND','Session reuse is unavailable.',404);
        const idle = () => !connecting && !queue.closing && !queue.paused && !store.queueHold() &&
          !store.count(['queued','running','waiting_sign_in']) && !workers?.active.size && !workers?.held.size &&
            !billing.unresolved(); // Session routing must preserve, not enable, disabled billing.
        const result = await queue.exclusive(async () => {
          queue.workerReview.requireAvailable();
          if (!idle()) throw new ReportError('BUSY','PCNX session reuse requires an idle connector without holds.',409);
          try { await runner.restoreSessionOnly(idle); }
          catch (e) {
            if (e.code === 'SESSION_REUSE_CLEANUP_UNVERIFIED') queue.startHold('report_review',{code:e.code});
            // Capture this request's settled stop before releasing the exclusive slot. A later
            // status alone could be stale and must never link a different failure to an old clear.
            e.session_reuse_auto_reconnect = reconnect.snapshot();
            throw e;
          }
          return {state:'ready',session_reuse_only:true};
        });
        if (!result) throw new ReportError('BUSY','Wait for the current operation to finish.',409);
        send(200,result.value);return;
      }
      if(req.method==='POST'&&u.pathname==='/api/session/worker-review'){
        if(req.headers.origin!==base||req.headers['sec-fetch-site']!=='same-origin')throw new ReportError('FORBIDDEN','Use the local PCNX control page to review a lost worker surface.',403);
        const v=await readBody(req);
        if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==2||!['open','acknowledge'].includes(v.action)||typeof v.generation!=='string'||!/^[a-f0-9]{64}$/.test(v.generation))throw new ReportError('INVALID_REQUEST','Select a worker review action for the current hold.');
        const current=()=>{
          const s=queue.workerReview.inspect();
          if(s.fault)throw workerJournalError();
          if(!s.lost.length||workerGeneration(s.lost)!==v.generation)throw new ReportError('WORKER_REVIEW_CHANGED','The worker review changed. Check connection for the current review.',409);
          if(queue.closing||!lease?.valid?.()||runner.sessionRestoreBrowser?.isConnected())throw new ReportError('WORKER_REVIEW_UNAVAILABLE','The connector cannot verify ownership of a clean Home surface.',409);
          return s.lost;
        };
        const result=await queue.exclusive(async()=>{
          if(connecting)throw new ReportError('BUSY','Wait for the current connection to finish.',409);
          const lost=current();
          connecting=true;
          try{
            const headed=()=>{
              const {browser,ctx,page,headless}=runner;
              return headless===false&&browser?.isConnected()&&ctx?.browser()===browser&&page&&!page.isClosed()&&ctx.pages().includes(page);
            };
            const presentError=()=>new ReportError('WORKER_REVIEW_WINDOW_REQUIRED','Open PCNX for review from the local control page and verify the dedicated headed window before acknowledging.',409);
            const serialForReview=()=>{
              const surface=queue.workerReview.serialSurface();
              if(!surface||surface.gone)return null;
              if(!surface.reviewable||runner.headless!==false||!lost.some(r=>r.id===surface.checkpoint.row.id))throw presentError();
              return surface;
            };
            const sameSerial=(a,b)=>a===null?b===null:!!b&&a.checkpoint===b.checkpoint&&
              a.pages.length===b.pages.length&&a.pages.every(p=>b.pages.includes(p));
            if(v.action==='open'){
              presentedWorkerReview=null;
              await workers?.presentHeldReview(current);
              current();
              const serial=serialForReview();
              if(serial&&!serial.pages.includes(runner.page))runner.page=serial.pages[0];
              if(!headed()){
                const {browser,ctx,page,headless}=runner;
                const unavailable=()=>new ReportError('WORKER_REVIEW_UNAVAILABLE','The dedicated PCNX browser still has an unverified surface. Preserve it and return it to Home.',409);
                // Runner.open reuses an authenticated headless page. Prove
                // the exact main context safe to retire before opening headed.
                const same=()=>runner.browser===browser&&runner.ctx===ctx&&runner.page===page&&runner.headless===headless&&
                  (!browser?.isConnected()||browser.contexts().every(c=>c===ctx));
                if(!same()||serial)throw unavailable();
                if(page&&!page.isClosed()){
                  if(headless!==true||!browser?.isConnected()||ctx?.browser()!==browser||runner.authPending||runner.passwordSubmission)throw unavailable();
                  const proof=await runner.attendedHomeProof?.({liveAuth:true});
                  try{
                    if(!proof||!await proof.refresh()||!proof.valid()||!same())throw unavailable();
                    current();
                    await runner.saveSession?.();
                    if(!await proof.refresh()||!proof.valid()||!same())throw unavailable();
                    current();
                    await browser.close();
                  }finally{await proof?.dispose();}
                  if(runner.browser!==browser||(runner.ctx&&runner.ctx!==ctx)||(runner.page&&runner.page!==page)||browser.isConnected())throw unavailable();
                  Object.assign(runner,{browser:null,ctx:null,page:null,taskSeed:null});
                }else if(ctx?.pages().some(p=>!p.isClosed()))throw unavailable();
                current();
                const authority=reconnect.beginAttended();
                authority.bound=()=>{
                  current();
                  return authority.page===runner.page&&authority.ctx===runner.ctx;
                };
                try{await runner.open({interactive:true,attended:authority});}
                finally{reconnect.endAttended(authority);}
              }
              if(!headed())throw presentError();
              const {page,ctx,browser}=runner;
              const presented=()=>headed()&&runner.page===page&&runner.ctx===ctx&&runner.browser===browser&&sameSerial(serial,serialForReview());
              for(const p of [...(serial?.pages.filter(p=>p!==page)??[]),page]){
                if(!presented())throw presentError();
                try{await p.bringToFront();}catch{current();throw presentError();}
                current();
              }
              if(!presented())throw presentError();
              presentedWorkerReview={generation:v.generation,page,ctx,browser,serial};
              return {state:'worker_review_required',message:lostReviewMessage(lost)};
            }
            const serial=serialForReview();
            const presented=()=>{
              return headed()&&presentedWorkerReview?.generation===v.generation&&presentedWorkerReview.page===runner.page&&
                presentedWorkerReview.ctx===runner.ctx&&presentedWorkerReview.browser===runner.browser&&sameSerial(presentedWorkerReview.serial,serialForReview());
            };
            if(!presented())throw presentError();
            const proofs=[];
            const guarded=()=>{current();return presented()&&proofs.every(proof=>proof.valid());};
            const homeRequired=()=>new ReportError('WORKER_REVIEW_HOME_REQUIRED','Verify clean authenticated PCNX Home on every surviving original before acknowledging the review.',409);
            try{
              for(const page of serial?.pages??[runner.page]){
                if(!guarded())throw homeRequired();
                const proof=await runner.attendedHomeProof?.({liveAuth:true,...(serial?{page,allowedPages:serial.pages}:{})});
                if(!proof)throw homeRequired();
                proofs.push(proof);
                const refreshed=await proof.refresh();
                if(!guarded()||!refreshed)throw homeRequired();
              }
              const survivors=queue.workerReview.liveLost(lost);
              if(survivors.length){
                const verified=await workers.resolveLost(survivors,guarded);
                current();
                if(!verified)throw new ReportError('WORKER_REVIEW_REQUIRED','Return every surviving original worker page to clean authenticated Home before acknowledging.',409);
              }
              if(survivors.length||proofs.length>1)for(const proof of proofs){
                const refreshed=await proof.refresh();
                if(!guarded()||!refreshed)throw homeRequired();
              }
              if(!guarded())throw homeRequired();
              const readyToClear=current();
              queue.workerReview.acknowledge(readyToClear,guarded);
              const review=store.queueReview();
              presentedWorkerReview=null;
              alertHold(alerts,{event:'pcnx_worker_review_acknowledged',code:'WORKER_REVIEW_ACKNOWLEDGED',since:readyToClear[0].hold_since,count:readyToClear.length});
              if(!review&&billing.unresolved())queue.startHold('report_review',{code:'INTERRUPTED',job:billingJob});
              else if(!review){
                const waiting=store.count(['waiting_sign_in'])>0;
                queue.workerHoldGlobal=false;
                queue.pauseReason=waiting?'sign_in':null;
                queue.paused=waiting;
              }
              return {state:'worker_review_acknowledged',paused_for_report_review:reviewPaused(),paused_for_sign_in:pauseStatus().paused_for_sign_in};
            }finally{await Promise.all(proofs.map(proof=>proof.dispose()));}
          }finally{connecting=false;}
        });
        if(!result)throw new ReportError('BUSY','Wait for the current operation to finish.',409);
        send(200,result.value);return;
      }
      if (req.method === 'POST' && u.pathname === '/api/session/open') {
        const v = !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length'] === '0') ? {} : await readBody(req);
        if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['interactive','billing_recovery','attended'].includes(k)) || v.interactive !== undefined && typeof v.interactive !== 'boolean' || v.attended !== undefined && typeof v.attended !== 'boolean' || v.billing_recovery !== undefined && !['catalog_only_after_review','enable'].includes(v.billing_recovery)) throw new ReportError('INVALID_REQUEST','Supply optional interactive and billing_recovery="catalog_only_after_review" or "enable" after reviewing server-side state.');
        // 0.18.43: attended only for the control page's Connect PCNX button: attended:true AND the browser's own
        // same-origin headers. Anything else (MCP pcnx_connect, scripts, {} or {"interactive":false}) is unattended.
        const attended = v.attended === true && req.headers.origin === base && req.headers['sec-fetch-site'] === 'same-origin';
        // Every attended Connect leaves one value-free journal line, including one refused before it could start.
        const refuseConnect = async e => { if (attended) await reconnect.noteAttendedConnect(null,{outcome:'failed'}); throw e; };
        // Checked synchronously with the slot claim below, so no shutdown can close the browser between the two.
        if (queue.closing) await refuseConnect(stoppingError());
        try{queue.workerReview.requireAvailable();}catch(e){await refuseConnect(e);}
        if(queue.workerReview.liveSerial()&&(!attended||v.interactive===false||v.billing_recovery))await refuseConnect(new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409));
        if (runner.sessionRestoreBrowser?.isConnected()) await refuseConnect(new ReportError('SESSION_REUSE_CLEANUP_UNVERIFIED','The owned session probe requires browser review.',409));
        // resumeVerified can wake the queue before this request finishes its journal and Home proof.
        // Keep browser ownership through that final cleanup as well.
        if (connecting || !await queue.exclusive(connectSession)) await refuseConnect(new ReportError('BUSY', 'Wait for the current operation to finish.', 409));
        return;
        async function connectSession() {
          const paused = queue.paused;
          clearTimeout(verificationTimer);
          connecting = true;
          queue.paused = true;
          // One request, one authority, captured at arrival: the current stop generation is the only one it can clear.
          let authority = null, attendedCleared = false, reviewRecovery = null, serialRecovery = null;
          if (attended) {
            endAttended(); authority = reconnect.beginAttended();
            // Re-checked on every action of this request's routing pass, with the page and context routingAttempt binds.
            authority.hold = recoverHold();
            authority.bound = () => !queue.closing && recoverHold() === authority.hold && lease?.valid?.() === true && authority.page === runner.page && authority.ctx === runner.ctx;
          }
          const noteAttended = async outcome => { if (authority && !authority.noted) { authority.noted = true; await reconnect.noteAttendedConnect(authority,{outcome,cleared:attendedCleared}); } };
          try {
            queue.workerReview.requireAvailable();
            const serial=queue.workerReview.liveSerial();
            if(serial){
              const mayReview=()=>authority?.active===true&&v.interactive!==false&&!v.billing_recovery&&!queue.closing&&lease?.valid?.()===true&&
                recoverHold()===authority.hold&&reviewPaused()&&queue.workerReview.liveSerial()===serial&&
                !runner.authPending&&!runner.passwordSubmission&&!workers?.held.size;
              const page=runner.page;
              if(!mayReview()||runner.headless!==false||!page?.bringToFront)throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
              await page.bringToFront();
              if(!mayReview()||runner.page!==page)throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
              serialRecovery=serial;serial.recovering=true;
              if(!await runner.recoverSerialTaskHome?.(mayReview,p=>{serial.releasing=p;}))throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
            }
            await billing.recover(); // Orphaned isolated-billing Job Objects from older releases only; 0.18.0 starts none.
            queue.workerReview.requireAvailable();
            const workerReviewPending=workers?.held.size>0&&!await workers.reviewResolved();
            queue.workerReview.requireAvailable();
            if(workerReviewPending){
              const present=attended&&v.interactive!==false;
              if(present)await workers.showReview();
              if(present||queue.workerHoldGlobal||!workers.outsLocal())throw new ReportError('WORKER_REVIEW_REQUIRED',workerReviewMessage,409);
            }
            const mayReviewSerialTask=()=>authority?.active===true&&!queue.closing&&lease?.valid?.()===true&&recoverHold()===authority.hold&&reviewPaused()&&store.queueHold()?.code==='WORKER_REVIEW_REQUIRED'&&!workers?.held.size;
            if(!serial&&runner.taskReviewOrigin?.serial&&(!mayReviewSerialTask()||v.billing_recovery==='catalog_only_after_review'||!await runner.recoverSerialTaskHome?.(mayReviewSerialTask)))
              throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
            if(authority&&v.billing_recovery!=='catalog_only_after_review'&&runner instanceof Runner&&runner.taskAuthInvalid?.context===runner.ctx&&runner.taskAuthInvalid?.anchor===runner.page&&reviewPaused()&&store.queueHold()?.code==='WORKER_REVIEW_REQUIRED'&&!workers?.held.size){
              const hold=JSON.stringify(store.queueHold()),bound=authority.bound;
              authority.bound=()=>bound()&&reviewPaused()&&JSON.stringify(store.queueHold())===hold&&!workers?.held.size;
              Object.assign(authority,{page:runner.page,ctx:runner.ctx});
              reviewRecovery=await runner.recoverReviewedHome(authority);
            }
            // Kept for client compatibility. It releases a review hold after the dedicated window is verified at clean Home;
            // it no longer disables billing (billing has no separate session to disable).
            if(v.billing_recovery==='catalog_only_after_review'){
              if(!reviewPaused()&&!billing.state.disabled)throw new ReportError('INVALID_REQUEST','No review hold is active.');
              if(!await runner.reportReviewResolved?.())throw new ReportError('BILLING_HOME_REVIEW_REQUIRED','The dedicated PCNX window is not verified at clean authenticated Home. '+billingReviewStep,409);
              if(billing.state.disabled){billing.state.disabled=false;billing.save();}
              queue.resume({reviewed:true});
              await noteAttended('verified_home');
              send(200,{state:'ready',billing_disabled:false,...(workers?{worker_windows_out:workers.status().out.length}:{}),message:'Queue released after explicit review at verified clean Home. Billing runs on the shared session; failed billing jobs are never replayed.'});return;
            }
            if(reviewPaused()&&runner.page&&!runner.page.isClosed()&&!await runner.reportReviewResolved?.())throw new ReportError(store.queueHold()?.code??'WORKER_REVIEW_REQUIRED',reviewMessage(),409);
            const options={interactive:v.interactive ?? attended,...(authority?{attended:authority}:{})};
            // 0.18.45 (H): an unattended Connect (MCP pcnx_connect, scripts) is an explicit request: an earlier failure never
            // refuses it (no backoff, no budget; the minimum gap stays). While a verification prompt may be waiting it starts
            // nothing that could send another prompt and answers with the ordinary not-ready status and sign-in hold.
            const run=()=>runner.connect?runner.connect(options):runner.open(options);
            // 0.18.45 (h2): after a failure, an explicit Connect that the gate would admit first restarts the connector's own sign-in
            // surface (own stale popup without a prompt closed, own stuck sign-in Home reloaded), so its own popup cannot refuse it.
            if(!authority&&!reviewRecovery&&reconnect.failures&&!reconnect.check('sign_in',{explicit:true})){await restartOwnSignIn(runner).catch(()=>{});runner.idleReloadPage=null;}
            let s;
            if(reviewRecovery||serialRecovery)s=await runner.status();
            else try{s=await (authority?run():explicitRequest(run));}
            catch(e){if(authority||!isRefusal(e)||e.code!==RECONNECT.VERIFICATION)throw e;s={...await runner.status(),code:e.code,message:e.message,auto_reconnect:reconnect.snapshot()};}
            let attendedOutcome = 'not_ready';
            if (s.state === 'ready') {
              // An attended Connect that ends at verified clean Home clears the latch, including on an already signed-in page.
              if (authority) {
                // Bind before the awaited proof, including the already-Home path with no routing scope.
                if (authority.page === undefined) Object.assign(authority,{page:runner.page,ctx:runner.ctx});
                if ((runner instanceof Runner || (await runner.reportReviewResolved?.()) === true) && reconnect.attendedBound(authority)) {
                  attendedCleared = await clearAttended(authority);
                  if (reconnect.attendedBound(authority) && !reconnect.stopped) attendedOutcome = 'verified_home';
                }
                if (attendedOutcome !== 'verified_home') throw new ReportError('SIGN_IN_REQUIRED','Attended Home authority ended; the stop and idle claim remain held.',409);
              }
              await resumeVerified({probeBilling:v.billing_recovery==='enable',reviewRecovery,serialRecovery,authority});
            }
            else {
              const since=new Date().toISOString(),j = store.first(['queued']);
              queue.startHold('sign_in',{code:'SIGN_IN_REQUIRED',job:j,since});
              if (j) {store.save({ ...j, state: 'waiting_sign_in', code: 'SIGN_IN_REQUIRED', hold_since: since, message: holdStatus()?.next_step || signInWaitMessage });queue.notify(j.id);}
              // The window is now waiting for the person at a prompt: the authority lives on, bound to this page, context and
              // hold, only to observe the finish. Any other not-ready outcome is a failure and ends it.
              if (authority && (runner.authPending || ['mfa_required','credentials_required','identifier_required','account_prompt'].includes(runner.taskAuthDiagnostics?.reason))) {
                Object.assign(authority,{page:runner.page,ctx:runner.ctx,hold:recoverHold()});attendedAuthority=authority;
              }
              if(s.session_surface?.browser_visible&&runner.finishVerification)watchVerification();
            }
            await noteAttended(attendedOutcome);
            // Review fix 5: a Connect never looks like a full recovery while a worker window is still out of the pool.
            send(200,{...s,...(workers?{worker_windows_out:workers.status().out.length}:{})});
          } catch (e) {
            await noteAttended('failed');
            queue.paused = paused || e.code === 'SIGN_IN_REQUIRED';
            queue.workerReview.inspect();
            if(billing.unresolved())queue.startHold('report_review',{code:e.code,job:{filters:{report:'eob-summary'}}});
            if (e.code === 'SIGN_IN_REQUIRED'&&!reviewPaused()) {
              const since=new Date().toISOString(),j = store.first(['queued']);
              queue.startHold('sign_in',{code:e.code,job:j,since});
              if (j) {store.save({...j,state:'waiting_sign_in',code:e.code,hold_since:since,message:holdStatus()?.next_step || signInWaitMessage});queue.notify(j.id);}
            }
            // A signed-in page behind the exact missing-date dialog is the report-date review hold, not a sign-in problem.
            if (e.code === 'REPORT_DATE_REVIEW_REQUIRED' && !reviewPaused()) queue.startHold('report_review', { code: e.code, job: store.first(['queued']) });
            if (!queue.paused) setImmediate(() => queue.pump());
            throw e;
          } finally { try{await reviewRecovery?.dispose();}finally{if(serialRecovery){serialRecovery.recovering=false;serialRecovery.releasing=null;}connecting = false; if (authority && attendedAuthority !== authority) reconnect.endAttended(authority);} }
        }
      }
      if (req.method === 'POST' && u.pathname === '/api/service/stop') {
        // Same guard as /admin/shutdown. A body-less request is an ordinary stop. {"force_after_review": true} is the
        // escape hatch for a person who has checked the dedicated window; the response then says so.
        const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || !!req.headers['transfer-encoding'];
        const force = hasBody && (await readBody(req))?.force_after_review === true;
        const verdict = await shutdownVerdict({ force });
        if (!verdict.safe) { refuseShutdown(send, verdict); return; }
        send(200, { state: 'stopping', ...(force ? { forced_after_review: true } : {}) }); setTimeout(() => app.close({forceWorkerReview:force}).catch(() => {}), 100); return;
      }
      if (req.method === 'POST' && u.pathname === '/admin/shutdown') {
        // Upgrade handover. Refuse unless the browser is verifiably idle (see shutdownVerdict).
        const verdict = await shutdownVerdict();
        if (!verdict.safe) { refuseShutdown(send, verdict); return; }
        send(200, { stopping: true, version }); setTimeout(() => app.close().then(() => onStop?.()).catch(() => { console.error('PCNX shutdown is incomplete; ownership was retained for review.'); process.exitCode = 1; }), 100); return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/fetch'){
        const f=fetchRequest(store,await readBody(req));
        if(f.plan){send(200,f.plan);return;}
        const j=f.saved||queue.submit(f.filters,f.max_age_minutes);acceptedId=j.id;
        await waitJob(j.id,f.options.wait_ms);
        if(!res.destroyed)sendData(fetched(store,j.id,f.options,!!f.saved||j.reused,f.reuse??j.reuse));return;
      }
      if(req.method==='POST'&&u.pathname==='/api/data/live'){
        const {filters,options}=liveRequest(await readBody(req)),job=queue.submit(filters,0,{coalesce:false});
        acceptedId=job.id;
        await waitJob(job.id,options.wait_ms);
        if(!res.destroyed)sendData(jobData(store,job.id,options,true));return;
      }
      if (req.method === 'POST' && ['/api/reports/export', '/api/reports/download','/api/data/refresh'].includes(u.pathname)) {
        const direct = u.pathname.endsWith('/download');
        const input = await readBody(req);
        let maxAge = 0;
        let priority='interactive';
        if (u.pathname === '/api/data/refresh') {
          if(!input||typeof input!=='object'||Array.isArray(input))throw new ReportError('INVALID_REQUEST','Send report filters as a JSON object.');
          maxAge = input.max_age_minutes ?? 60;
          if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 1440) throw new ReportError('INVALID_REQUEST','max_age_minutes must be 0–1440.');
          delete input.max_age_minutes;
          priority=input.priority??'interactive';delete input.priority;
          if (input.format && input.format !== 'csv') throw new ReportError('INVALID_REQUEST','Data refresh requires CSV.');
          input.format = 'csv';
        }
        const filters = validate(input);
        const job = queue.submit(filters,maxAge,{priority});
        acceptedId=job.id;
        if (!direct) { send(job.state === 'complete' ? 200 : 202, { ...job, status_url: `/api/jobs/${job.id}` }); return; }
        if (direct) {
          const ctl=new AbortController(),abort=()=>ctl.abort();res.once('close',abort);
          let finished;
          try{if(res.destroyed)ctl.abort();finished=await queue.wait(job.id,{signal:ctl.signal});}finally{res.off('close',abort);}
          if (res.destroyed) return;
          if (finished.state !== 'complete') { send(finished.state === 'waiting_sign_in' ? 409 : 502, { id: job.id, code: finished.code, message: finished.message }); return; }
          await sendFile(finished);
        }
        return;
      }
      const match = u.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})(\/download|\/export|\/data)?$/);
      if (req.method === 'GET' && match) {
        const job = store.job(match[1]);
        if (!job) throw new ReportError('NOT_FOUND', 'Job not found. Completed files remain in downloads after a restart.', 404);
        if(!match[2]||match[2]==='/data'){
          const args={};for(const [k,v]of u.searchParams){if(!['wait_ms','limit','offset'].includes(k)||Object.hasOwn(args,k)||!/^\d+$/.test(v))throw new ReportError('INVALID_REQUEST','Use distinct integer wait_ms, limit and offset query parameters.');args[k]=Number(v);}
          const options=dataOptions(args);
          if(!match[2]&&(Object.hasOwn(args,'limit')||Object.hasOwn(args,'offset')))throw new ReportError('INVALID_REQUEST','Row paging requires the data endpoint.');
          if(match[2]&&job.filters.format!=='csv')throw new ReportError('UNSUPPORTED_RESULT','This endpoint reads validated CSV report rows.',400);
          await waitJob(job.id,options.wait_ms);if(res.destroyed)return;
          if(match[2])sendData(jobData(store,job.id,options));
          else {
            const current=store.job(job.id),scopeStatus=store.savedScopeStatus(current);
            send(200,{...withCallers(store,current),result:publicCatalogResult(current.result,scopeStatus),...scopeStatus});
          }
          return;
        }
        if (job.filters.format === 'json') throw new ReportError('NOT_DOWNLOAD','Read this result through the job endpoint.',400);
        if (job.state !== 'complete') throw new ReportError('NOT_READY', 'The export has not completed.', 409);
        if (match[2] === '/export') {
          const b = store.batch(job.id), source = b ? store.fresh(b) : undefined;
          const scopeStatus=store.savedScopeStatus(job,b);
          send(200, { id: job.id, state: job.state, filename: job.result.name, ...(Array.isArray(job.result.files) ? { files: job.result.files } : {}), file: source?.source_file, result: publicCatalogResult(job.result,scopeStatus), filters: job.filters, source, download_url: job.download_url, ...scopeStatus }); return;
        }
        const names = [...u.searchParams.keys()];
        if (names.some(k => k !== 'name') || u.searchParams.getAll('name').length > 1) throw new ReportError('INVALID_REQUEST', 'Use at most one name query parameter.');
        await sendFile(job, u.searchParams.get('name')); return;
      }
      throw new ReportError('NOT_FOUND', 'Endpoint not found.', 404);
    } catch (e) {
      if(res.destroyed)return;
      if(!res.headersSent && e.status===503 && Number.isSafeInteger(e.retry_after_seconds) && e.retry_after_seconds>0){
        res.setHeader('Retry-After',String(e.retry_after_seconds));
      }
      if (!res.headersSent) send(e.status || 500, { code: e.code || 'INTERNAL_ERROR', message: e instanceof ReportError ? e.message : 'The local runner could not finish this action. Check that Chrome is installed and restart the app.',...(e?.auto_reconnect_refusal?{auto_reconnect:reconnect.snapshot(),...(e.next_allowed_at?{next_allowed_at:e.next_allowed_at}:{})}:{}),...(e.session_reuse_auto_reconnect?{auto_reconnect:e.session_reuse_auto_reconnect}:{}),...(e.code==='BILLING_HOME_REVIEW_REQUIRED'&&e instanceof ReportError?{next_step:e.message}:{}),...(Number.isSafeInteger(e.retry_after_seconds)?{retry_after_seconds:e.retry_after_seconds}:{}),...(e.code==='BILLING_CAPTURE_REFUSED'&&Array.isArray(e.refused)?{refused:e.refused}:{}),...(acceptedId?{id:acceptedId,status_url:`/api/jobs/${acceptedId}`}:{}) });
      else res.end();
    }
  };
  // Must exceed the longest allowed wait (live-data.mjs caps wait_ms at 50000) plus response time.
  server.requestTimeout = 70000;
  server.headersTimeout = 15000;
  const base = `http://127.0.0.1:${server.address().port}`;
  await writeFile(path.join(privateDir, 'connection.json'), JSON.stringify({ base, token, pid: process.pid }), { mode: 0o600 });
  let abortWork,browserCloseWork,resumeWorkers;
  const drain=async ms=>{const end=Date.now()+ms;while((connecting||queue.busy)&&Date.now()<end)await new Promise(r=>setTimeout(r,10));return !connecting&&!queue.busy;};
  const boundedClose=async fn=>{let timer;try{const done=await Promise.race([Promise.resolve().then(fn).then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),shutdownAbortMs);})]);if(!done)throw new ReportError('SHUTDOWN_INCOMPLETE','Browser shutdown did not settle in time. The service remains closed to new work and retains its database and ownership lease.',503);}finally{clearTimeout(timer);}};
  const refuseWorkerStop=reason=>{
    resumeWorkers?.();resumeWorkers=null;abortWork=null;
    queue.closing=false;
    scheduleRecover();
    if(runner.authPending&&!reviewPaused())watchVerification();
    setImmediate(()=>queue.pump());
    throw new ReportError('SHUTDOWN_WORKER_REVIEW_REQUIRED',reason==='worker_hold_journal_unavailable'?workerJournalError().message:'A worker window could still require review. The service and its recovery controls remain available.',409);
  };
  attachmentValidation=startLegacyAttachmentValidation(store);
  app = { server, runner, store, queue, workers, archive, workflows, comparisons, attachmentValidation, token, base, autoReconnect: reconnect, keepAlive, close: ({forceWorkerReview=false}={}) => closing ??= (async () => {
    const guard=()=>{const reason=workerStopRefusal(forceWorkerReview);if(reason)refuseWorkerStop(reason);};
    // A retry after timeout must join cancellation before it can reopen admission.
    if(abortWork)await boundedClose(()=>abortWork);
    if(!browserCloseWork)guard();queue.closing=true;
    if(!await drain(shutdownGraceMs)){
      guard();
      abortWork ||= (async()=>{
        if(workers)resumeWorkers=await workers.cancel(()=>{guard();queue.interruptActive();});
        else queue.interruptActive();
        guard();
        await runner.close();
        const review=queue.workerReview.inspect();
        if(!review.fault&&!review.lost.length)await billing.recover();
      })().catch(e=>{
        abortWork=null;
        if(e.code==='WORKER_REVIEW_REQUIRED')refuseWorkerStop('worker_review_required');
        throw e;
      });
      await boundedClose(()=>abortWork);
      if(!await drain(shutdownAbortMs))throw new ReportError('SHUTDOWN_INCOMPLETE','Browser shutdown did not settle in time. The service remains closed to new work and retains its database and ownership lease.',503);
    }
    if(!browserCloseWork)guard();clearTimeout(verificationTimer);clearTimeout(recoverTimer);keepAlive.stop();holdWatch.stop();lockRepair.stop();
    browserCloseWork ||= Promise.resolve().then(async()=>{if(workers)await workers.serial(()=>workers.close());await runner.close();}).catch(e=>{browserCloseWork=null;throw e;});
    await boundedClose(()=>browserCloseWork);await workflows?.close();await comparisons.close();server.closeAllConnections();await new Promise(r=>server.close(r));await attachmentValidation.close();await closeIdleCatalogValidator();await archive?.close();store.close();await lease.release();uninstallReconnect();
  })().catch(e=>{closing=null;throw e;}) };
  setImmediate(() => queue.pump());
  scheduleRecover();
  return app;
  } catch(e) { uninstallReconnect();server.closeAllConnections();await new Promise(r=>server.close(r));await attachmentValidation?.close();await closeIdleCatalogValidator();store?.close();await lease?.release();throw e; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Unset or empty variables keep the createServer defaults. A relative value stops the server before it binds.
  let stateDir, downloads;
  try { stateDir = envPath('PCNX_STATE_DIR'); downloads = envPath('PCNX_DOWNLOADS_DIR'); }
  catch (e) { console.error(`PCNX Report Runner not started: ${e.message}`); process.exit(1); }
  const app = await createServer({ onStop: () => process.exit(0), stateDir, downloads });
  console.log(`PCNX Report Runner: ${app.base} (local only)`);
  console.log('Use the launcher to open the authenticated control page.');
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { app.close().then(()=>process.exit(0),()=>{console.error('PCNX shutdown is incomplete; ownership was retained for review.');process.exitCode=1;}); });
}
