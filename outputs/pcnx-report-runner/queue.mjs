import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { ReportError, inspectCatalogFile, provider } from './report.mjs';
import { isValidationUnavailable } from './catalog-validation.mjs';
import {reportById} from './catalog.mjs';
import {jobTiming} from './job-timing.mjs';
import {boundExport} from './export-policy.mjs';
import {reportFailure} from './report-diagnostics.mjs';
import {billingReportIds} from './billing-expected.mjs';
import {lifetimeError} from './billing-lifetime.mjs';
import {parallelRead} from './browser-workers.mjs';
import {isDocumentAction} from './documents.mjs';
import {holdPolicy,settleWorkerHold,workerReviewJournal,serialReviewMessage,MAX_SURFACE_REQUEUES} from './hold-policy.mjs';
import {catalogName,hasCatalogEvidence,readCatalogEvidence,jobAttempt,catalogEvidenceCode,catalogEvidenceMessage,catalogRejected,attachmentDateProof} from './catalog-evidence.mjs';
import {savedSnapshot} from './freshness.mjs';
import {callerSlug,currentCaller} from './caller.mjs';
import {noteReuse,noteJoin,withCallers} from './usage.mjs';

const BILLING_REPORTS = new Set([...billingReportIds,'billing-auth-probe']);
export const signInWaitMessage = 'This request is waiting for PCNX Home. Check pcnx_status for the automatic retry time or any sign-in step that needs you. The same request resumes once Home is verified.';
// 0.18.0: billing exports and the probe run on the shared session (billing-export.mjs); the isolated stack is not on this path.
const defaultBilling = async (...args) => {const m=await import('./billing-export.mjs');return args[1].report==='billing-auth-probe'?m.probeBillingAuth(...args):m.exportBilling(...args);};
// Process may have been clicked: such a billing attempt is never replayed, after a restart or a sign-in interruption.
const mayHaveProcessed = j => !!(j.process_started||j.process_outcome_unknown||j.partial?.completed?.length);

// Restart recovery rule. A job that was RUNNING when the service stopped is re-queued ONCE only if replaying it
// cannot change PCNX: catalog exports and report discovery. Any other type, including an unknown one, and any
// job already re-queued once is marked INTERRUPTED, because it may have changed PCNX before the restart.
// Historical inquiries are excluded even though their query is read-only: their execution clicks "Process
// Request", which PCNX may have accepted before a crash, and a replay would send it again. Patient document
// jobs are excluded because batch captures get fresh ids and never dedupe, so a replay re-captures from zero
// rather than resuming. The caller decides whether to retry an INTERRUPTED job.
// Billing exports are NOT replayed after a restart: a replay could click the report's Process a second time. They end INTERRUPTED.
const READ_ONLY_QUEUE_REPORTS = new Set(['report-discovery']);
const NEVER_REQUEUE_REPORTS = new Set(['historical-eligibility', 'patient-documents']);
export const requeueable = j => !(j.requeues >= 1) && !NEVER_REQUEUE_REPORTS.has(j.filters?.report) && (READ_ONLY_QUEUE_REPORTS.has(j.filters?.report) || reportById(j.filters?.report) !== undefined);

// Alerts carry only an event, a code, the hold start time and the report name. No patient data, filters or
// job results. Delivery never throws: the JSONL line is best-effort, and the webhook is fire-and-forget with a
// 5 second bound.
export function alertHold(alerts = {}, {event, kind, code, since, report, count}) {
  const payload = {event, ...(kind ? {kind} : {}), code, since, report: report ?? null, ...(Number.isInteger(count) ? {count} : {})};
  if (alerts.file) { try { appendFileSync(alerts.file, JSON.stringify({at: new Date().toISOString(), ...payload}) + '\n', {mode: 0o600}); } catch {} }
  if (alerts.webhook) { try { fetch(alerts.webhook, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000)}).then(r => r.body?.cancel()).catch(() => {}); } catch {} }
}

// A FILTER_MISMATCH raised while the report is still being filtered (primary_stage report_filters) is retried within
// the attempt budget. report.mjs moves the stage to process_click immediately before the Process click, so this stage
// means no report was submitted or exported. Any later stage, or a mismatch with no stage, stays a single failure.
const preSubmitFilterMismatch = e => e.code === 'FILTER_MISMATCH' && e.report_failure?.primary_stage === 'report_filters';
const savedReference = f => f?.report==='patient-documents'&&['document','documents'].includes(f.action);
const catalogFile=(dir,j)=>{
  const {filters:f}=j;
  const name=reportById(f?.report)&&!BILLING_REPORTS.has(f.report)&&catalogName(f,j.id);
  return name?path.join(dir,name):null;
};

export class Queue {
  constructor(store, runner, dir, inquiry, {alerts = {},workers=null,policy} = {}) {
    this.waiters=new Map();
    this.active=new Map();this.workers=workers;this.readBarrier=null;
    this.validating=new Set();this.validated=new Set();
    // 0.18.45 (hold-policy.mjs): bounded waits, worker-local holds and the owner's harmless-window allow-list.
    this.policy=policy??holdPolicy();this.workerHoldGlobal=false;this.holdAutoRelease=false;
    this.holdStats={expired:0,last_expired_at:null,surface_requeues:0,auto_closed:0,auto_released:0,last_auto_release_at:null,returned_to_pool:0};
    Object.assign(this, { store, runner, dir, inquiry, alerts, busy: false, paused: false, closing: false });
    const recoverable=['running','queued','waiting_sign_in'];
    const evidence=new Map();
    for(const j of store.jobs(recoverable)){
      const file=catalogFile(dir,j);
      if(file&&hasCatalogEvidence(file))evidence.set(j.id,{j,file});
    }
    this.workerReview=workerReviewJournal(this,evidence);
    for(const {j} of evidence.values())if(!recoverable.includes(store.job(j.id)?.state))evidence.delete(j.id);
    for (const j of store.jobs(['running'])) {
      if(evidence.has(j.id))continue;
      if(BILLING_REPORTS.has(j.filters?.report)){
        store.save({...j,state:'failed',code:'INTERRUPTED',process_outcome_unknown:true,message:'Service restarted during billing. Process may have been accepted. No replay; review the interrupted job and PCNX before resuming.',finished_at:new Date().toISOString()});
        this.startHold('report_review',{code:'INTERRUPTED',job:j});continue;
      }
      if (requeueable(j)) store.save({ ...j, state: 'queued', requeues: (j.requeues ?? 0) + 1, message: 'Service restarted; re-queued once because this read-only request can safely run again.' });
      else store.save({ ...j, state: 'failed', code: 'INTERRUPTED', message: 'Service restarted during this export. Request a refresh to retry; previous data is retained.', finished_at: new Date().toISOString() });
    }
    // A billing job waits for sign-in only before any Process click (it then resumes like a catalog export). One that may have
    // processed, including any saved by an older candidate, is never permission to reopen the form: it ends reviewed.
    for (const j of store.jobs(['waiting_sign_in']).filter(j=>BILLING_REPORTS.has(j.filters?.report)&&mayHaveProcessed(j))) {
      store.save({...j,state:'failed',code:'INTERRUPTED',message:'This saved billing attempt will not resume automatically. Review it and submit a new request if needed.',finished_at:new Date().toISOString()});
      this.startHold('report_review',{code:'INTERRUPTED',job:j});
    }
    this.paused = store.count(['waiting_sign_in']) > 0;
    this.pauseReason=store.queueReview?.()?'report_review':this.paused?'sign_in':null;
    if(this.pauseReason==='report_review')this.paused=true;
    this.workerReview.inspect();
    this.catalogRecovery=evidence.size?this.recoverCatalog(evidence.values()):null;
  }
  async recoverCatalog(entries){
    for(const {j,file} of entries){
      try{
        const evidence=await readCatalogEvidence(file,j,provider,beforeInspect=>
          inspectCatalogFile(file,j.filters,undefined,undefined,{beforeInspect}));
        if(evidence){
          const recovered={...j,result:evidence.result,download_url:`/api/jobs/${j.id}/download`};
          delete recovered.code;
          delete recovered.hold_since;
          delete recovered.auto_reconnect_code;
          if(j.filters.format==='csv')await this.store.ingest(recovered,this.dir,evidence);
          else this.store.save({...recovered,result:{...recovered.result,attachment_date_proof:attachmentDateProof},state:'complete',message:'Excel report recovered from verified local evidence.',finished_at:new Date().toISOString()});
          continue;
        }
      }catch(e){
        if(isValidationUnavailable(e.code)){
          this.failCatalogReview(j,e);
          continue;
        }
        // The reader only validates contents after matching the finalized files,
        // their hash, the request and its attempt. A rejected report has a known
        // outcome. Any independently restored surface hold continues to apply.
        if(catalogRejected(e?.code)){
          delete j.result;
          delete j.download_url;
          delete j.hold_since;
          delete j.auto_reconnect_code;
          this.store.save({...j,state:'failed',code:e.code,message:e.message,
            report_failure:reportFailure({primary_stage:'validate_report',primary_code:e.code,attempt:j.attempts}),
            finished_at:new Date().toISOString()});
          continue;
        }
      }
      this.failCatalogReview(j);
    }
    if(this.pauseReason==='sign_in'&&!this.store.count(['waiting_sign_in'])){
      this.paused=false;
      this.pauseReason=null;
    }
  }
  failCatalogReview(j,limit){
    delete j.result;
    delete j.download_url;
    if(limit)j.report_failure=reportFailure({primary_stage:'validate_report',primary_code:limit.code,attempt:j.attempts});
    this.workerReview.reviewCatalog(Object.assign(j,{state:'failed',code:catalogEvidenceCode,message:catalogEvidenceMessage,finished_at:new Date().toISOString()}));
  }
  get closing(){return this._closing;}
  // Local validations only count as busy during shutdown, when they may still need the Store.
  get busy(){return this._exclusive||this.active.size>0||this.closing&&this.validating.size>0;}
  workerCapacity(){return this.workers?(typeof this.workers.capacity==='function'?this.workers.capacity():this.workers.limit):1;}
  set busy(value){this._exclusive=value;}
  set closing(value){this._closing=value;if(value)for(const id of this.waiters.keys())this.notify(id);}
  notify(id){for(const fn of [...(this.waiters.get(id)||[])])fn();}
  interruptActive(){for(const slot of this.active.values())slot.interrupted=true;}
  // Holds the browser-operation slot while fn runs. Pump, session open and the verification watcher all wait for
  // this flag, so no browser step can start between fn's checks and its effects. Returns null if the slot is taken.
  async exclusive(fn){
    if(this.busy)return null;
    this.busy=true;
    try{return {value:await fn()};}
    finally{this.busy=false;if(!this.closing)setImmediate(()=>this.pump());}
  }
  // Every new hold passes through here: durable report-date metadata, one alert when the hold starts, and no
  // downgrade of a report-date hold to a sign-in pause. Returns false only if report-date metadata could not be saved.
  startHold(reason,{code,job,since=new Date().toISOString(),autoRelease=false}={}){
    if(this.pauseReason==='report_review'&&reason!=='report_review')return true;
    const fresh=this.pauseReason!==reason,report=job?.filters?.report??null;
    // 0.18.45: only a review hold that began, and stayed, as a main-window surface may release on verified clean Home.
    // Review fix 1: never on top of a sign-in pause (evaluated before pauseReason changes): sign-in keeps its own release.
    if(reason==='report_review')this.holdAutoRelease=fresh?(!!autoRelease&&this.pauseReason!=='sign_in'):this.holdAutoRelease&&!!autoRelease;
    this.paused=true;this.pauseReason=reason;this.validated=new Set();
    let saved=true;
    if(reason==='report_review'){try{this.store.queueReview?.(true,{hold_since:since,code,job_id:job?.id??null,report});}catch{saved=false;}}
    if(fresh)alertHold(this.alerts,{event:'pcnx_hold_started',code,since,report});
    return saved;
  }
  submit(filters, maxAge = 0, {coalesce=true,priority='interactive',requested_by}={}) {
    if (this.closing) throw new ReportError('STOPPING', 'Service is stopping. Retry after it restarts.', 503);
    if(!['interactive','operational','backfill'].includes(priority))throw new ReportError('INVALID_REQUEST','Choose interactive, operational or backfill priority.');
    // 0.18.45: the caller label is stored, never keyed; saved reuse follows the per-report freshness policy (freshness.mjs).
    const by=callerSlug(requested_by)??currentCaller();
    const pending=coalesce&&this.store.pending(filters),saved=!pending&&savedSnapshot(this.store,filters,maxAge),existing=pending||saved?.job;
    if (existing) {
      const rank={interactive:0,operational:1,backfill:2};
      if(existing.state==='queued'&&rank[priority]<rank[existing.priority??'interactive']){existing.priority=priority;this.store.save(existing);}
      if(saved)noteReuse(this.store,filters,saved.reuse,by);else noteJoin(this.store,existing,by);
      return { ...withCallers(this.store,existing), reused: true, ...(saved?{reuse:saved.reuse}:{}) };
    }
    boundExport(filters);
    if (this.store.count(['queued','waiting_sign_in']) >= 30) throw new ReportError('QUEUE_FULL', 'Up to 30 exports may wait. Try again after they finish.', 429);
    const j = this.store.save({ id: randomUUID(), filters, state: 'queued', priority, requested_by: by, message: this.paused ? this.pauseReason==='report_review'?(this.store.queueHold()?.code==='REPORT_DATE_REVIEW_REQUIRED'?'Queued; the owned PCNX report date warning requires review.':'Queued; a PCNX browser surface requires review.'):'Queued; PCNX needs sign-in attention.' : 'Queued for export', created_at: new Date().toISOString(), attempts: 0 });
    // A full pool can latch its first waiting exclusive before a later submit changes the ranked queue.
    if(this.workers&&this.active.size&&this.active.size>=this.workerCapacity()&&!parallelRead(filters))void this.pump();
    else setImmediate(() => this.pump());
    return j;
  }
  async pump() {
    if(this.catalogRecovery)await this.catalogRecovery;
    if (this._exclusive || this.paused || this.closing) return;
    try{this.workerReview.requireAvailable();}
    catch(error){
      if(!this.paused||!['WORKER_REVIEW_ACK_REQUIRED','WORKER_HOLD_JOURNAL_UNAVAILABLE'].includes(error?.code))this.startHold('report_review',{code:'WORKER_HOLD_JOURNAL_UNAVAILABLE'});
      return;
    }
    if(this.runner.billingLifetime?.unresolved()){this.startHold('report_review',{code:'BILLING_SESSION_CLOSE_FAILED',job:{filters:{report:'eob-summary'}}});return;}
    if([...this.active.values()].some(x=>!x.parallel))return;
    // Aged work wins FIFO after five minutes, bounding starvation while a new
    // interactive request can pass recent backfills. Never preempt active work.
    const cutoff=Date.now()-300000,rank={interactive:0,operational:1,backfill:2};
    const score=j=>Date.parse(j.created_at)<=cutoff?-1:rank[j.priority]??0;
    // Submission caps this list at 30. Stable sorting preserves the Store's
    // insertion order within each class and its lightweight adapter contract.
    const pending=this.store.jobs(['queued']).sort((a,b)=>score(a)-score(b)),started=[],ready=[];
    const queuedIds=new Set(pending.map(j=>j.id));
    for(const id of this.validated)if(!queuedIds.has(id))this.validated.delete(id);
    // Saved-reference checks use local storage. Keep their jobs queued for coalescing, cap concurrent checks
    // independently of browser reservations, and return verified jobs to the ranked browser queue.
    for(const j of pending){
      if(!this.workers||!this.preflight||!savedReference(j.filters)||this.validated.has(j.id))ready.push(j);
      else if(this.validating.size<this.workers.limit&&!this.validating.has(j.id))started.push(this.validate(j));
    }
    // 0.18.45: a worker window out of the pool lowers capacity. Exclusive work never runs beside a retained window, so
    // while one is out it waits in place and reads may pass it; it runs first once the window is resolved.
    const limit=this.workerCapacity(),outs=!!this.workers?.outsLocal?.();
    // The barrier belongs to this process's active reservations. Once latched, it wins over later priority changes
    // and gets no more read admissions after the first pass. Restart reconstructs the queue with no active slots.
    const barrier=pending.find(j=>j.id===this.readBarrier?.id);
    if(!barrier)this.readBarrier=null;
    const candidates=barrier&&!outs?[...ready.filter(j=>this.readBarrier.ahead.has(j.id)),barrier]:ready;
    for(const j of candidates){
      const parallel=!!this.workers&&parallelRead(j.filters);
      if(!parallel&&outs){if(!j.deferred_since){j.deferred_since=new Date().toISOString();j.message='Waiting: exclusive PCNX work starts only when no worker window is retained for review. Other read requests continue meanwhile.';this.store.save(j);}continue;}
      if(!parallel&&this.active.size){
        this.readBarrier??={id:j.id,ahead:new Set()};
        if(!barrier&&this.active.size<limit)continue;
        break;
      }
      if(this.active.size>=limit){
        // Freeze the ranked predecessors, even when the first waiting exclusive is behind an existing read backlog.
        if(this.workers&&!outs&&!this.readBarrier){
          const i=ready.findIndex(job=>!parallelRead(job.filters));
          if(i>=0)this.readBarrier={id:ready[i].id,ahead:new Set(ready.slice(0,i).map(job=>job.id))};
        }
        break;
      }
      this.active.set(j.id,{parallel});
      // Reserve synchronously so reentrant pumps cannot select this job twice.
      j.state='running';this.store.save(j);
      this.validated.delete(j.id);
      started.push(this.execute(j,parallel));
      if(!parallel){this.readBarrier=null;break;}
    }
    await Promise.all(started);
  }
  async validate(j){
    this.validating.add(j.id);
    const validated=this.validated;
    try{
      await this.preflight(j.filters);
      if(!this.paused&&!this.closing&&this.validated===validated)validated.add(j.id);
    }catch(error){
      const current=this.closing||this.validated!==validated?null:this.store.job(j.id);
      if(current?.state==='queued')await this.execute(current,true,{error});
    }finally{
      this.validating.delete(j.id);
      if(!this.closing)setImmediate(()=>this.pump());
    }
  }
  async execute(j,parallel,preflightFailure=null){
    let worker=null,lastError,deferHold=false,retainedSerial=false;delete j.deferred_since;
    const interrupted=()=>this.active.get(j.id)?.interrupted;
    const checkInterrupt=()=>{if(interrupted())throw new ReportError('INTERRUPTED','The service interrupted this unfinished operation after its shutdown grace period.',503);};
    try {
      for (;;) {
        delete j.report_failure;
        const at=new Date().toISOString();Object.assign(j, { state: 'running', message: 'Connecting to PCNX', attempts: j.attempts + 1,started_at:j.started_at||at,last_started_at:at,performance:{attempt:j.attempts+1} }); this.store.save(j);
        try {
          if(preflightFailure)throw preflightFailure.error;
          if(j.filters.report==='patient-documents'&&!isDocumentAction(j.filters.action))throw new ReportError('INVALID_REQUEST','Use a supported document action.');
          if(parallel&&!worker){
            if(!savedReference(j.filters))await this.preflight?.(j.filters);
            checkInterrupt();
            if(!this.paused&&!this.closing)worker=await this.workers.acquire(j.id);
            checkInterrupt();
            if(this.paused||this.closing){Object.assign(j,{state:'queued',message:'Waiting for the current browser hold to clear.'});this.store.save(j);break;}
          }
          const runner=worker||this.runner;
          // Billing makes the same check (and background Connect) itself in sharedPage, like Runner.run, before any owned page opens.
          if (!BILLING_REPORTS.has(j.filters.report) && (await runner.status()).state !== 'ready' && !(await (runner.canConnect?.() ?? runner.canAutoSignIn?.()))) throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);
          if (j.filters.report === 'report-discovery') {
            j.result = await (await import('./discovery.mjs')).discover(this.runner,j.filters.target,j.filters.title,{diagnoseLabels:j.filters.diagnose_labels===true});
            checkInterrupt();
            Object.assign(j,{state:'complete',message:'Report controls discovered; no export submitted.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          if (BILLING_REPORTS.has(j.filters.report)) {
            // 0.18.14: Check/EFT files are captured one by one as they verify (capture), so a later check's failure keeps them.
            j.result = await (this.billing ?? defaultBilling)(this.runner,j.filters,j.id,(message,metrics) => { j.message = message;j.performance={...j.performance,...jobTiming(metrics),attempt:j.attempts};this.store.save(j); },{capture:this.store.captureBillingFile?(f,o)=>this.store.captureBillingFile(j,this.dir,f,o):undefined});
            checkInterrupt();
            if (j.result?.files?.length) j.download_url = `/api/jobs/${j.id}/download`;
            // 0.18.27 (Sol R3-7) / 0.18.32: a Check/EFT job's message always ends with the standardized coverage marker, complete or UNKNOWN, on every final branch (the unknown-file success too); failures carry it from exportBilling.
            const coverage=j.result?.checks?.list_coverage==='unknown'?' Check-list coverage: UNKNOWN (accept_unknown_coverage): the check list was not proven complete.':j.result?.checks?.list_coverage==='complete'?' Check-list coverage: complete.':'';
            Object.assign(j,{state:'complete',message:j.result?.auth_probe?'Shared-session Home verified on an owned page, which was closed; no report opened.':(j.result?.files?.length?(j.result?.checks?.list_coverage==='unknown'?'Billing report downloaded with UNKNOWN check-list coverage (accept_unknown_coverage): the list could not be proven complete, so this is not complete coverage; nothing was changed in PCNX.':'Billing report downloaded; nothing was changed in PCNX.'):j.result?.checks?.empty?.length?'Every listed check returned an empty report; nothing was archived.':'No checks were listed for that date range; nothing was exported.')+coverage,finished_at:new Date().toISOString()});
            // One archive capture per verified file, committed with the completed job (store.captureBilling).
            // A capture failure never invalidates the verified files; the job says so and nothing is replayed.
            try{if(j.result?.files?.length&&this.store.captureBilling)this.store.captureBilling(j,this.dir);else this.store.save(j);}
            catch{j.archive_warning='The verified billing files were saved, but their archive capture could not be recorded. Nothing was replayed.';this.store.save(j);}
            // A saved export does not excuse an unexpected dialog or an unproven form: the page is left as it is and the review hold starts.
            if (j.result?.review_required) this.startHold('report_review',{code:'REPORT_DATE_REVIEW_REQUIRED',job:j});
            break;
          }
          if(j.filters.report==='patient-documents'){
            const checkpoint=!worker&&j.filters.action!=='sage_lookup'?this.workerReview.beginSerial(j.id):null;
            try{j.result=await this.documents(j.filters,j.id,(message,metrics)=>{j.message=message;j.performance={...j.performance,...jobTiming(metrics),attempt:j.attempts};this.store.save(j);},runner);}
            finally{retainedSerial=this.workerReview.finishSerial(checkpoint,runner.taskReviewOrigin);}
            checkInterrupt();
            if(!worker&&!retainedSerial&&j.result?.review_required)this.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});
            Object.assign(j,{state:'complete',message:'Read-only document request completed.',finished_at:new Date().toISOString()});this.store.save(j);break;
          }
          if (j.filters.report === 'historical-eligibility') {
            j.message = 'Checking historical coverage without posting to the chart'; this.store.save(j);
            await this.runner.close(); j.result = await this.inquiry(j.filters,j.id);
            checkInterrupt();
            Object.assign(j,{state:'complete',message:'Historical coverage response verified. Enrollment and billing qualification remain separate.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          j.result = await runner.run(j.filters,j.id,(message,metrics) => { j.message = message;j.performance={...j.performance,...jobTiming(metrics),attempt:j.attempts};this.store.save(j); },{attempt:jobAttempt(j),checkInterrupt});
          checkInterrupt();
          if(!worker&&j.result?.review_required)this.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});
          j.download_url = `/api/jobs/${j.id}/download`;
          if (j.filters.format === 'csv') {
            const ingestAt=performance.now();
            try{await this.store.ingest(j,this.dir);}
            catch(e){
              if(catalogRejected(e.code))e.report_failure=reportFailure({primary_stage:'validate_report',primary_code:e.code});
              if(j.result.review_required)e.worker_review_required=true;
              throw e;
            }
            j.performance={...j.performance,local_ingest_ms:Math.round(performance.now()-ingestAt)};this.store.save(j);
          }
          else { Object.assign(j,{ state: 'complete', message: 'Excel report downloaded.', finished_at: new Date().toISOString() }); this.store.save(j); }
          break;
        } catch (err) {
          // 0.18.43: an auto-reconnect refusal at job start (latched, budget, cooldown, unwritable state) is the
          // existing sign-in wait: waiting_sign_in plus a sign-in hold, never a new failure mode.
          let e=err;
          if(err?.auto_reconnect_refusal){e=new ReportError('SIGN_IN_REQUIRED',err.message,409);e.auto_reconnect_code=err.code;}
          lastError=e;
          if(interrupted()){
            Object.assign(j,{state:'failed',code:'INTERRUPTED',message:'Service shutdown interrupted this unfinished operation. It was not replayed.',interrupted_by_shutdown:true,finished_at:new Date().toISOString()});
            if(BILLING_REPORTS.has(j.filters.report)){j.process_outcome_unknown=true;this.startHold('report_review',{code:'INTERRUPTED',job:j});}
            this.store.save(j);break;
          }
          if(parallel&&e.code==='SIGN_IN_REQUIRED'&&(worker||e.worker_auth_failed))this.workers.invalidateAuth();
          if(e.auth_telemetry)j.performance={...j.performance,...jobTiming({auth:e.auth_telemetry})};
          if(e.quarantine)j.quarantine=e.quarantine;
          if(e.report_failure)j.report_failure=reportFailure({...e.report_failure,attempt:j.attempts});
          if(e.partial&&BILLING_REPORTS.has(j.filters.report))j.partial=e.partial; // ordinals, file names, sizes and hashes only
          if(e.process_started&&BILLING_REPORTS.has(j.filters.report))j.process_started=true;
          if(e.process_outcome_unknown&&BILLING_REPORTS.has(j.filters.report))j.process_outcome_unknown=true; // the report's Process may have been accepted
          j.failed_step = j.message;
          const file=catalogFile(this.dir,j);
          const rejected=!!file&&catalogRejected(e.code);
          if(rejected){delete j.result;delete j.download_url;}
          // Once a billing Process may have been accepted, a sign-in interruption ends the job: completing sign-in never re-runs the form.
          // Before any Process, a billing sign-in need is the ordinary sign-in hold below (auto-recovery, resume after Home).
          if(retainedSerial){
            const primaryRefused=['DOCUMENT_IDENTITY_REVIEW','PDF_VALIDATION_UNAVAILABLE'].includes(e.code)&&e.preserve_viewer;
            Object.assign(j,{state:'failed',code:primaryRefused?e.code:'WORKER_REVIEW_REQUIRED',
              message:primaryRefused?e.message:serialReviewMessage,finished_at:new Date().toISOString()});
            if(primaryRefused)j.cleanup_warning=serialReviewMessage;
          }
          else if(e.code===catalogEvidenceCode||file&&!rejected&&hasCatalogEvidence(file)){
            if(e.worker_review_required)this.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});
            this.failCatalogReview(j,isValidationUnavailable(e.code)?e:undefined);
            break;
          }
          else if (e.code === 'SIGN_IN_REQUIRED' && BILLING_REPORTS.has(j.filters.report) && mayHaveProcessed(j)) { Object.assign(j,{ state: 'failed', code: 'INTERRUPTED', message: e.message, finished_at: new Date().toISOString() }); this.startHold('report_review',{code:'SIGN_IN_REQUIRED',job:j}); }
          else if (e.code === 'SIGN_IN_REQUIRED') {
            const since = new Date().toISOString();
            const message = e.auto_reconnect_code === 'AUTO_RECONNECT_VERIFICATION_PENDING'
              ? 'Check the verification prompt in the dedicated PCNX window. This request resumes when PCNX Home is verified.'
              : signInWaitMessage;
            Object.assign(j, {state:'waiting_sign_in',code:e.code,hold_since:since,message,...(e.auto_reconnect_code?{auto_reconnect_code:e.auto_reconnect_code}:{})});
            this.startHold('sign_in',{code:e.code,job:j,since});
          }
          // 0.18.45: a surface already on the main PCNX window, met before this request opened anything, is a wait under
          // the review hold (bounded retries), not a failure; nothing was clicked, dismissed or submitted.
          else if(e.main_surface&&!BILLING_REPORTS.has(j.filters.report)&&(j.surface_requeues??0)<MAX_SURFACE_REQUEUES&&!this.closing){
            // Review fix 8: a surface wait is not an attempt, so the automatic PCNX_TIMEOUT retry (attempts < 2) is kept.
            j.surface_requeues=(j.surface_requeues??0)+1;this.holdStats.surface_requeues++;delete j.failed_step;j.attempts=Math.max(0,j.attempts-1);
            Object.assign(j,{state:'queued',message:'Waiting: the main PCNX window shows a dialog, form or page this request did not open. Nothing was clicked or dismissed; the request runs after the window is back at clean Home.'});
            if(!this.startHold('report_review',{code:e.code,job:j,autoRelease:true}))j.message='Waiting for review of the main PCNX window. Its queue hold could not be saved; keep this service open until the window is reviewed.';
          }
          else if(['REPORT_DATE_REVIEW_REQUIRED','WORKER_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED'].includes(e.code)||e.worker_review_required&&(parallel||rejected||isValidationUnavailable(e.code))||(BILLING_REPORTS.has(j.filters.report)&&e.review_required)){Object.assign(j,{state:'failed',code:e.code,message:e.message,finished_at:new Date().toISOString()});
            // 0.18.45: a surface inside this job's own worker context is settled after release (closed as harmless, out of the pool, or global).
            if(parallel&&!BILLING_REPORTS.has(j.filters.report)&&this.policy.isolate_worker_holds&&typeof this.workers?.markOut==='function'&&(worker||this.workers.heldKey(j.id)!==null))deferHold=true;
            else if(!this.startHold('report_review',{code:rejected?'WORKER_REVIEW_REQUIRED':e.code,job:j}))j.message='The report requires review. Its queue hold could not be saved; keep this service open until the owned window is reviewed.';}
          else if (!parallel && !BILLING_REPORTS.has(j.filters.report) && (['PCNX_TIMEOUT','PCNX_ERROR'].includes(e.code) && !(e.code === 'PCNX_TIMEOUT' && ['medication-history','diagnosis-history'].includes(j.filters.report)) || preSubmitFilterMismatch(e)) && j.attempts < 2 && !this.closing) { continue; }
          else if (e.code === 'BILLING_FORM_MISMATCH') { alertHold(this.alerts,{event:'pcnx_billing_form_mismatch',code:e.code,since:new Date().toISOString(),report:j.filters.report}); Object.assign(j,{ state: 'failed', code: e.code, message: e.message, finished_at: new Date().toISOString() }); }
          else Object.assign(j,{ state: 'failed', code: e.code || 'IMPORT_OR_EXPORT_FAILED', message: e instanceof ReportError ? e.message : 'Export/import failed. Previous validated data is retained.', finished_at: new Date().toISOString() });
          this.store.save(j); break;
        }
      }
    } finally {
      try{
        let key=null;
        if(worker){
          const released=await this.workers.release(j.id,{interrupted:!!interrupted(),preserve:deferHold||!!lastError?.worker_review_required||!!j.result?.review_required||!!j.result?.cleanup_warning||lastError?.code==='REPORT_DATE_REVIEW_REQUIRED'});
          if(!released)key=this.workers.heldKey?this.workers.heldKey(j.id):interrupted()?null:j.id;
        }else if(deferHold||interrupted())key=this.workers?.heldKey?.(j.id)??null;
        if(key!==null){
          // 0.18.45 (hold-policy.mjs): closed as a harmless own window, out of the pool, or today's global review hold.
          if(!interrupted()&&!this.workers.heldSurface?.(key)?.loss&&this.policy.isolate_worker_holds&&typeof this.workers.markOut==='function')await settleWorkerHold(this,j,key,lastError);
          else{this.workerHoldGlobal=true;j.cleanup_warning='A parallel worker window requires review before more work can start.';this.store.save(j);this.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED',job:j});}
        }
      }finally{this.active.delete(j.id);this.notify(j.id);if(!this.closing)setImmediate(()=>this.pump());}
    }
  }
  resume({reviewed=false}={}) {
    if(this.active.size)throw new ReportError('BUSY','Wait for all active workers to finish before resuming.',409);
    this.workerReview.requireAvailable();
    if(this.workerReview.liveSerial())throw new ReportError('WORKER_REVIEW_REQUIRED',serialReviewMessage,409);
    // 0.18.45: windows out of the pool do not block a resume; windows under a global review hold still do.
    if(this.workers?.held.size&&(this.workerHoldGlobal||!this.workers.outsLocal?.()))throw new ReportError('WORKER_REVIEW_REQUIRED','Return every retained worker window to Home before resuming.',409);
    if(this.runner.billingLifetime?.unresolved())throw lifetimeError();
    if(this.pauseReason==='report_review'&&!reviewed)throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Return the owned PCNX window to authenticated Home after reviewing the date warning before resuming.',409);
    for (const j of this.store.jobs(['waiting_sign_in'])) {
      if(BILLING_REPORTS.has(j.filters?.report)&&mayHaveProcessed(j)){this.store.save({...j,state:'failed',code:'INTERRUPTED',message:'A billing attempt that may have clicked Process never resumes. Submit a new request if needed.',finished_at:new Date().toISOString()});continue;}
      delete j.code; delete j.hold_since; delete j.auto_reconnect_code; this.store.save({ ...j, state: 'queued', message: 'Sign-in complete; queued for export' });
    }
    this.store.queueReview?.(false);this.pauseReason=null;this.paused = false;this.workerHoldGlobal=false;this.holdAutoRelease=false;this.validated=new Set(); setImmediate(() => this.pump());
  }
  wait(id,{timeoutMs=0,signal}={}) {
    return new Promise((resolve,reject)=>{
      let timer,done=false;
      const finish=(j,e)=>{
        if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
        const set=this.waiters.get(id);set?.delete(check);if(!set?.size)this.waiters.delete(id);
        e?reject(e):resolve(j);
      };
      const abort=()=>finish(null,new ReportError('REQUEST_ABORTED','Stopped waiting; the submitted job is retained.',499));
      const check=(expired=false)=>{
        try{
          if(this.closing)throw new ReportError('STOPPING','Service is stopping. Job history is retained.',503);
          const j=this.store.job(id);if(!j)throw new ReportError('NOT_FOUND','Job not found.',404);
          if(expired||!['queued','running'].includes(j.state))finish(j);
        }catch(e){finish(null,e);}
      };
      if(signal?.aborted){abort();return;}
      if(!this.waiters.has(id))this.waiters.set(id,new Set());this.waiters.get(id).add(check);
      signal?.addEventListener('abort',abort,{once:true});
      if(timeoutMs>0)timer=setTimeout(()=>check(true),timeoutMs);
      check();
    });
  }
}
