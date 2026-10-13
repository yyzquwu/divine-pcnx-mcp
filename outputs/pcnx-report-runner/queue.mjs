import { randomUUID } from 'node:crypto';
import { ReportError } from './report.mjs';

export class Queue {
  constructor(store, runner, dir, inquiry) {
    Object.assign(this, { store, runner, dir, inquiry, busy: false, paused: false, closing: false });
    for (const j of store.jobs(['running'])) store.save({ ...j, state: 'failed', code: 'INTERRUPTED', message: 'Service restarted during this export. Request a refresh to retry; previous data is retained.', finished_at: new Date().toISOString() });
    this.paused = store.count(['waiting_sign_in']) > 0;
  }
  submit(filters, maxAge = 0) {
    if (this.closing) throw new ReportError('STOPPING', 'Service is stopping. Retry after it restarts.', 503);
    const existing = this.store.pending(filters) || (maxAge > 0 && this.store.cached(filters,maxAge));
    if (existing) return { ...existing, reused: true };
    if (this.store.count(['queued','waiting_sign_in']) >= 30) throw new ReportError('QUEUE_FULL', 'Up to 30 exports may wait. Try again after they finish.', 429);
    const j = this.store.save({ id: randomUUID(), filters, state: 'queued', message: this.paused ? 'Queued; PCNX needs sign-in attention.' : 'Queued for export', created_at: new Date().toISOString(), attempts: 0 });
    setImmediate(() => this.pump());
    return j;
  }
  async pump() {
    if (this.busy || this.paused || this.closing) return;
    const j = this.store.first(['queued']);
    if (!j) return;
    this.busy = true;
    try {
      for (;;) {
        Object.assign(j, { state: 'running', message: 'Connecting to PCNX', attempts: j.attempts + 1 }); this.store.save(j);
        try {
          if ((await this.runner.status()).state !== 'ready' && !(await (this.runner.canConnect?.() ?? this.runner.canAutoSignIn?.()))) throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);
          if (j.filters.report === 'report-discovery') {
            j.result = await (await import('./discovery.mjs')).discover(this.runner,j.filters.target);
            Object.assign(j,{state:'complete',message:'Report controls discovered; no export submitted.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          if(j.filters.report==='patient-documents'){
            j.result=await this.documents(j.filters,j.id,message=>{j.message=message;this.store.save(j);});
            Object.assign(j,{state:'complete',message:'Read-only document request completed.',finished_at:new Date().toISOString()});this.store.save(j);break;
          }
          if (j.filters.report === 'historical-eligibility') {
            j.message = 'Checking historical coverage without posting to the chart'; this.store.save(j);
            await this.runner.close(); j.result = await this.inquiry(j.filters,j.id);
            Object.assign(j,{state:'complete',message:'Historical coverage response verified. Enrollment and billing qualification remain separate.',finished_at:new Date().toISOString()}); this.store.save(j); break;
          }
          j.result = await this.runner.run(j.filters,j.id,message => { j.message = message; this.store.save(j); });
          j.download_url = `/api/jobs/${j.id}/download`;
          if (j.filters.format === 'csv') await this.store.ingest(j,this.dir);
          else { Object.assign(j,{ state: 'complete', message: 'Excel report downloaded.', finished_at: new Date().toISOString() }); this.store.save(j); }
          break;
        } catch (e) {
          j.failed_step = j.message;
          if (e.code === 'SIGN_IN_REQUIRED') { Object.assign(j,{ state: 'waiting_sign_in', code: e.code, message: 'Sign-in needed. Use Connect PCNX; the queued request will resume after verification.' }); this.paused = true; }
          else if (['PCNX_TIMEOUT','PCNX_ERROR'].includes(e.code) && !(e.code === 'PCNX_TIMEOUT' && ['medication-history','diagnosis-history'].includes(j.filters.report)) && j.attempts < 2 && !this.closing) { await this.runner.close().catch(() => {}); continue; }
          else Object.assign(j,{ state: 'failed', code: e.code || 'IMPORT_OR_EXPORT_FAILED', message: e instanceof ReportError ? e.message : 'Export/import failed. Previous validated data is retained.', finished_at: new Date().toISOString() });
          this.store.save(j); break;
        }
      }
    } finally { this.busy = false; if (!this.closing) setImmediate(() => this.pump()); }
  }
  resume() {
    for (const j of this.store.jobs(['waiting_sign_in'])) { delete j.code; this.store.save({ ...j, state: 'queued', message: 'Sign-in complete; queued for export' }); }
    this.paused = false; setImmediate(() => this.pump());
  }
  async wait(id) {
    while (!this.closing) { const j = this.store.job(id); if (!j) throw new ReportError('NOT_FOUND', 'Job not found.', 404); if (!['queued','running'].includes(j.state)) return j; await new Promise(r => setTimeout(r,100)); }
    throw new ReportError('STOPPING', 'Service is stopping. Job history is retained.', 503);
  }
}
