import { randomUUID } from 'node:crypto';
import { ReportError } from './report.mjs';
import {jobTiming} from './job-timing.mjs';
import {boundExport} from './export-policy.mjs';
import {reportFailure} from './report-diagnostics.mjs';

export class Queue {
  constructor(store, runner, dir, inquiry) {
    this.waiters=new Map();
    Object.assign(this, { store, runner, dir, inquiry, busy: false, paused: false, closing: false });
    for (const j of store.jobs(['running'])) store.save({ ...j, state: 'failed', code: 'INTERRUPTED', message: 'Service restarted during this export. Request a refresh to retry; previous data is retained.', finished_at: new Date().toISOString() });
    this.paused = store.count(['waiting_sign_in']) > 0;
    this.pauseReason=store.queueReview?.()?'report_review':this.paused?'sign_in':null;
    if(this.pauseReason==='report_review')this.paused=true;
  }
  get closing(){return this._closing;}
  set closing(value){this._closing=value;if(value)for(const id of this.waiters.keys())this.notify(id);}
  notify(id){for(const fn of [...(this.waiters.get(id)||[])])fn();}
  submit(filters, maxAge = 0, {coalesce=true,priority='interactive'}={}) {
    if (this.closing) throw new ReportError('STOPPING', 'Service is stopping. Retry after it restarts.', 503);
    if(!['interactive','operational','backfill'].includes(priority))throw new ReportError('INVALID_REQUEST','Choose interactive, operational or backfill priority.');
    const existing = coalesce && this.store.pending(filters) || (maxAge > 0 && this.store.cached(filters,maxAge));
    if (existing) {
      const rank={interactive:0,operational:1,backfill:2};
      if(existing.state==='queued'&&rank[priority]<rank[existing.priority??'interactive']){existing.priority=priority;this.store.save(existing);}
      return { ...existing, reused: true };
    }
    boundExport(filters);
    if (this.store.count(['queued','waiting_sign_in']) >= 30) throw new ReportError('QUEUE_FULL', 'Up to 30 exports may wait. Try again after they finish.', 429);
    const j = this.store.save({ id: randomUUID(), filters, state: 'queued', priority, message: this.paused ? this.pauseReason==='report_review'?'Queued; the owned PCNX report date warning requires review.':'Queued; PCNX needs sign-in attention.' : 'Queued for export', created_at: new Date().toISOString(), attempts: 0 });
    setImmediate(() => this.pump());
    return j;
  }
  async pump() {
    if (this.busy || this.paused || this.closing) return;
    // Aged work wins FIFO after five minutes, bounding starvation while a new
    // interactive request can pass recent backfills. Never preempt active work.
    const cutoff=Date.now()-300000,rank={interactive:0,operational:1,backfill:2};
    const score=j=>Date.parse(j.created_at)<=cutoff?-1:rank[j.priority]??0;
    // Submission caps this list at 30. Stable sorting preserves the Store's
    // insertion order within each class and its lightweight adapter contract.
    const j=this.store.jobs(['queued']).sort((a,b)=>score(a)-score(b))[0];
    if (!j) return;
    this.busy = true;
    try {
      for (;;) {
        delete j.report_failure;
        const at=new Date().toISOString();Object.assign(j, { state: 'running', message: 'Connecting to PCNX', attempts: j.attempts + 1,started_at:j.started_at||at,last_started_at:at,performance:{attempt:j.attempts+1} }); this.store.save(j);
        try {
          if ((await this.runner.status()).state !== 'ready' && !(await (this.runner.canConnect?.() ?? this.runner.canAutoSignIn?.()))) throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);
          if (j.filters.report === 'report-discovery') {
            j.result = await (await import('./discovery.mjs')).discover(this.runner,j.filters.target);
            Object.assign(j,{state:'complete',message:'Report controls discovered; no export submitted.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          if(j.filters.report==='patient-documents'){
            j.result=await this.documents(j.filters,j.id,(message,metrics)=>{j.message=message;j.performance={...j.performance,...jobTiming(metrics),attempt:j.attempts};this.store.save(j);});
            Object.assign(j,{state:'complete',message:'Read-only document request completed.',finished_at:new Date().toISOString()});this.store.save(j);break;
          }
          if (j.filters.report === 'historical-eligibility') {
            j.message = 'Checking historical coverage without posting to the chart'; this.store.save(j);
            await this.runner.close(); j.result = await this.inquiry(j.filters,j.id);
            Object.assign(j,{state:'complete',message:'Historical coverage response verified. Enrollment and billing qualification remain separate.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          j.result = await this.runner.run(j.filters,j.id,(message,metrics) => { j.message = message;j.performance={...j.performance,...jobTiming(metrics),attempt:j.attempts};this.store.save(j); });
          j.download_url = `/api/jobs/${j.id}/download`;
          if (j.filters.format === 'csv') {
            const ingestAt=performance.now();await this.store.ingest(j,this.dir);
            j.performance={...j.performance,local_ingest_ms:Math.round(performance.now()-ingestAt)};this.store.save(j);
          }
          else { Object.assign(j,{ state: 'complete', message: 'Excel report downloaded.', finished_at: new Date().toISOString() }); this.store.save(j); }
          break;
        } catch (e) {
          if(e.report_failure)j.report_failure=reportFailure({...e.report_failure,attempt:j.attempts});
          j.failed_step = j.message;
          if (e.code === 'SIGN_IN_REQUIRED') { Object.assign(j,{ state: 'waiting_sign_in', code: e.code, message: 'Sign-in needed. Use Connect PCNX; the queued request will resume after verification.' }); this.paused = true;this.pauseReason='sign_in'; }
          else if(e.code==='REPORT_DATE_REVIEW_REQUIRED'){Object.assign(j,{state:'failed',code:e.code,message:e.message,finished_at:new Date().toISOString()});this.paused=true;this.pauseReason='report_review';try{this.store.queueReview?.(true);}catch{j.message='The report date warning requires review. Its queue hold could not be saved; keep this service open until the owned window is reviewed.';}}
          else if (['PCNX_TIMEOUT','PCNX_ERROR'].includes(e.code) && !(e.code === 'PCNX_TIMEOUT' && ['medication-history','diagnosis-history'].includes(j.filters.report)) && j.attempts < 2 && !this.closing) { continue; }
          else Object.assign(j,{ state: 'failed', code: e.code || 'IMPORT_OR_EXPORT_FAILED', message: e instanceof ReportError ? e.message : 'Export/import failed. Previous validated data is retained.', finished_at: new Date().toISOString() });
          this.store.save(j); break;
        }
      }
    } finally { this.busy = false; this.notify(j.id); if (!this.closing) setImmediate(() => this.pump()); }
  }
  resume({reviewed=false}={}) {
    if(this.pauseReason==='report_review'&&!reviewed)throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Return the owned PCNX window to authenticated Home after reviewing the date warning before resuming.',409);
    for (const j of this.store.jobs(['waiting_sign_in'])) { delete j.code; this.store.save({ ...j, state: 'queued', message: 'Sign-in complete; queued for export' }); }
    this.store.queueReview?.(false);this.pauseReason=null;this.paused = false; setImmediate(() => this.pump());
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
