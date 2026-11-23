import {Worker} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {ReportError} from './report.mjs';

// One read-only SQLite connection and bounded calculation cache per service.
// Hashing cannot block its HTTP/session/queue owner. Captures stay on that owner.
export class ComparisonWorker {
  constructor(file,{timeoutMs=120000,maxPending=8}={}){Object.assign(this,{file,timeoutMs,maxPending,pending:new Map(),closed:false});}
  // op 'changes' runs saved-changes.mjs (pcnx_changes) on the same read-only connection; default stays snapshotChanges.
  request(v,op='snapshot'){
    if(this.closed)return Promise.reject(new ReportError('STOPPING','Comparison worker is stopping.',503));
    if(this.pending.size>=this.maxPending)return Promise.reject(new ReportError('COMPARISON_BUSY','Saved comparison request budget is full. Retry after current work finishes.',429));
    if(!this.worker){
      const w=this.worker=new Worker(new URL('./comparison-worker-thread.mjs',import.meta.url),{workerData:{file:this.file},execArgv:[]});
      w.on('message',r=>{if(this.worker!==w)return;const p=this.pending.get(r.id);if(!p){this.fail();return;}clearTimeout(p.timer);this.pending.delete(r.id);r.error?p.reject(new ReportError(r.error.code,r.error.message,r.error.status)):p.resolve(r.result);});
      w.on('error',()=>{if(this.worker===w)this.fail();});w.on('exit',()=>{if(this.worker===w)this.fail();});
    }
    return new Promise((resolve,reject)=>{const id=randomUUID(),timer=setTimeout(()=>this.fail(),this.timeoutMs);this.pending.set(id,{resolve,reject,timer});this.worker.postMessage({id,v,op});});
  }
  fail(){const w=this.worker;this.worker=null;w?.terminate();for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new ReportError('SOURCE_READ_FAILED','Saved comparison worker stopped before validation completed. Retry the same explicit snapshots.',503));}this.pending.clear();}
  async close(){this.closed=true;const w=this.worker;this.fail();if(w)await w.terminate();}
}
