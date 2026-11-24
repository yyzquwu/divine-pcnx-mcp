import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {isFullyQualified} from './paths.mjs';
import {ARCHIVE_DEFERRED_REPORTS,deferUnsupported,releaseSupported} from './archive-scope.mjs';
import {catalogScopeIssue} from './catalog-evidence.mjs';

// An outbox entry commits with the validated capture. A receipt only follows a
// PostgreSQL acknowledgement; a lost acknowledgement is safe to replay.
export class ArchiveBridge {
  constructor(store,cfg,{launch=spawn,retryMs=1000,timeoutMs=1200000,deferred=ARCHIVE_DEFERRED_REPORTS}={}) {
    Object.assign(this,{store,cfg,launch,retryMs,timeoutMs,deferred,ready:false,closed:false,error:null});
    store.db.exec("UPDATE archive_outbox SET state='retry',next_at=0 WHERE state='running'");
    releaseSupported(store,deferred); // 0.18.45: archive-scope.mjs; a report removed from the deferred list publishes after restart.
    store.onCapture=()=>this.wake();
    this.wake();
  }
  receipt(id) {
    const r=this.store.stmt('SELECT state,attempts,next_at,receipt FROM archive_outbox WHERE snapshot_id=?').get(id);
    return r?{snapshot_id:id,state:r.state,attempts:r.attempts,...(r.next_at?{retry_at:new Date(r.next_at).toISOString()}:{}),...(r.receipt?{result:JSON.parse(r.receipt)}:{})}:null;
  }
  status() {
    const counts=Object.fromEntries(this.store.stmt('SELECT state,COUNT(*) n FROM archive_outbox GROUP BY state').all().map(r=>[r.state,r.n]));
    return {enabled:true,worker:this.ready?'ready':this.child?'starting':'idle',counts,...(this.error?{error:this.error}:{}),...(this.current?{current_snapshot:this.current}: {})};
  }
  nextEligibleCapture() {
    const next=this.store.stmt("SELECT snapshot_id,next_at FROM archive_outbox WHERE state IN ('pending','retry') ORDER BY next_at,rowid LIMIT 1");
    let row;
    while((row=next.get())){
      const batch=this.store.batch(row.snapshot_id);
      if(!batch||this.store.snapshotEligible(batch))return row;
      this.store.stmt("UPDATE archive_outbox SET state='held',next_at=0,receipt=? WHERE snapshot_id=?").run(
        JSON.stringify({state:'held',error:catalogScopeIssue(batch.report).code}),row.snapshot_id);
    }
  }
  wake() {
    if(this.closed||this.current)return;
    clearTimeout(this.timer);
    deferUnsupported(this.store,this.deferred); // 0.18.45: never send a capture internal-db would hold as an unknown report.
    const r=this.nextEligibleCapture();
    if(!r)return;
    if(r.next_at>Date.now()) {this.timer=setTimeout(()=>this.wake(),r.next_at-Date.now());this.timer.unref();return;}
    if(!this.child){this.start();return;}
    if(!this.ready)return;
    this.current=r.snapshot_id;
    this.store.stmt("UPDATE archive_outbox SET state='running',attempts=attempts+1,next_at=0 WHERE snapshot_id=?").run(r.snapshot_id);
    this.deadline=setTimeout(()=>this.fail('worker_timeout'),this.timeoutMs);this.deadline.unref();
    this.child.stdin.write(JSON.stringify({snapshot_id:r.snapshot_id})+'\n');
  }
  start() {
    const c=this.cfg;
    try {
      this.child=this.launch(c.python,['-u',c.worker,'--root',c.root,'--release',c.release,'--store',c.store],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      const child=this.child;
      child.stdin.on('error',()=>{if(this.child===child)this.fail('worker_pipe');});
      child.stderr.resume(); // Never copy private configuration or tracebacks to job responses.
      const lines=createInterface({input:child.stdout});
      lines.on('line',s=>{if(this.child===child)this.receive(s);});
      child.on('error',()=>{if(this.child===child)this.fail('worker_start');});
      child.on('exit',()=>{lines.close();if(this.child===child)this.fail('worker_exit');});
      this.deadline=setTimeout(()=>this.fail('worker_start_timeout'),30000);this.deadline.unref();
    } catch {this.fail('worker_start');}
  }
  receive(line) {
    let r;try{if(line.length>4096)throw Error();r=JSON.parse(line);}catch{this.fail('worker_protocol');return;}
    if(!this.ready) {
      if(r.state!=='ready'||r.protocol!==1){this.fail('worker_protocol');return;}
      clearTimeout(this.deadline);this.ready=true;this.error=null;this.wake();return;
    }
    if(!this.current||r.snapshot_id!==this.current||!['published','held','retry'].includes(r.state)){this.fail('worker_protocol');return;}
    clearTimeout(this.deadline);
    const id=this.current;
    const n=this.receipt(id).attempts, next=r.state==='retry'?Date.now()+Math.min(300000,this.retryMs*2**Math.min(n,8)):0;
    const receipt={state:r.state,acknowledged_at:new Date().toISOString(),added_captures:r.added_captures,new_rows:r.new_rows,errors:r.errors,seconds:r.seconds,...(r.state==='retry'?{error:'database_unavailable'}:{})};
    this.store.stmt('UPDATE archive_outbox SET state=?,next_at=?,receipt=? WHERE snapshot_id=?').run(r.state,next,JSON.stringify(receipt),id);
    this.current=null;this.error=r.state==='retry'?'database_unavailable':null;this.wake();
  }
  fail(code) {
    clearTimeout(this.deadline);this.ready=false;this.error=code;
    const child=this.child;this.child=null;child?.kill();
    if(this.current){
      const n=this.receipt(this.current).attempts;
      this.store.stmt("UPDATE archive_outbox SET state='retry',next_at=?,receipt=? WHERE snapshot_id=?").run(Date.now()+Math.min(300000,this.retryMs*2**Math.min(n,8)),JSON.stringify({state:'retry',error:code}),this.current);
      this.current=null;
    }
    if(!this.closed){clearTimeout(this.timer);this.timer=setTimeout(()=>this.wake(),Math.max(1000,this.retryMs));this.timer.unref();}
  }
  async close() {
    this.closed=true;this.store.onCapture=null;clearTimeout(this.timer);
    const until=Date.now()+10000;
    while(this.current&&Date.now()<until)await new Promise(r=>setTimeout(r,25));
    this.fail('worker_stopped');
  }
}

export async function openArchive(store,dir) {
  let cfg;
  try {cfg=JSON.parse(await readFile(path.join(dir,'archive.json'),'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;return {status:()=>({enabled:false,error:'invalid_archive_config'}),receipt:()=>null,close:async()=>{}};}
  if(!cfg||!['python','worker','root','release'].every(k=>isFullyQualified(cfg[k])))
    return {status:()=>({enabled:false,error:'invalid_archive_config'}),receipt:()=>null,close:async()=>{}};
  return new ArchiveBridge(store,{...cfg,store:path.join(dir,'reports.sqlite')});
}
