import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';
import {isFullyQualified} from './paths.mjs';

const err=(code,message,status=503)=>new ReportError(code,message,status);
const SILENCE_SLACK_MS=5;
// server.mjs answers a resume still running after this long with 202 resume_in_progress, and the bridge keeps it going.
// It sits well inside the caller's workflow budget (client.mjs WORKFLOW_CLIENT_TIMEOUT_MS), so no transport timeout is hit.
export const WORKFLOW_RESUME_ANSWER_MS=55000;
// resume is not idempotent under concurrency: resume_children (internal-db/core/source_workflows.py:614-636) reads
// children without a lock, then resets them to pending by primary key, so a child claimed in between
// (internal-db/core/ingest.py:1193-1208) can be reset and run twice. It is therefore never abandoned in flight.
const NEVER_ABANDON_ACTIONS=new Set(['resume']);
const ambiguousResume=()=>err('WORKFLOW_AMBIGUOUS','The workflow resume did not finish and its worker was restarted, so it may have partly run. Check workflow status for this run_id before retrying.',409);
// The worker refuses a start or resume while a release drain is active (internal-db/scripts/workflow_drain.py), before any
// database use. The refused request did not run, so it is neither ambiguous nor a reason to restart the worker.
const maintenanceRefusal=after=>{
  const seconds=Number.isSafeInteger(after)&&after>=1&&after<=3600?after:null;
  return Object.assign(err('WORKFLOW_MAINTENANCE',seconds?`Divine database is in a maintenance window for a release; retry after ${seconds} seconds with the same key/run_id. Nothing was started.`:'Divine database is in a maintenance window for a release; retry later with the same key/run_id. Nothing was started.',503),seconds?{retry_after_seconds:seconds}:{});
};
// run_id is a database integer. "007" and "7" name one run, so guards, queueing and the worker all see one spelling.
// Returns the canonical decimal string, or null for anything that is not a positive run_id.
export function canonicalRunId(id) {
  if(typeof id!=='string'||!/^\d{1,20}$/.test(id))return null;
  const run=id.replace(/^0+/,'');
  return run||null;
}
export function workflowRequest(v) {
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['action','parameters','run_id','key','limit','offset','acknowledge_scope'].includes(k)))throw err('INVALID_QUERY','Use workflow action, parameters or run_id and paging.',400);
  if(!['start','resume','read'].includes(v.action))throw err('INVALID_QUERY','Choose start, resume or read.',400);
  if(v.action==='start'&&(!v.parameters||typeof v.parameters!=='object'||Array.isArray(v.parameters)))throw err('INVALID_QUERY','Start requires workflow parameters.',400);
  if(v.action!=='start'){const run=canonicalRunId(v.run_id);if(!run)throw err('INVALID_QUERY','Resume/read requires an exact database run_id.',400);v={...v,run_id:run};}
  if(v.action!=='start'&&(v.parameters!==undefined||v.key!==undefined)||v.action==='start'&&v.run_id!==undefined)throw err('INVALID_QUERY','Start selectors and saved-run selectors are separate.',400);
  if(v.action==='start'&&(typeof v.key!=='string'||!v.key.trim()||v.key.length>120))throw err('INVALID_QUERY','Start requires a stable request key up to 120 characters; retain it for safe retries.',400);
  for(const [k,min,max] of [['limit',1,100],['offset',0,Number.MAX_SAFE_INTEGER]])if(v[k]!==undefined&&(!Number.isSafeInteger(v[k])||v[k]<min||v[k]>max))throw err('INVALID_QUERY','Use limit 1–100 and a nonnegative offset.',400);
  if(v.acknowledge_scope!==undefined&&typeof v.acknowledge_scope!=='boolean')throw err('INVALID_QUERY','acknowledge_scope must be boolean.',400);
  return v;
}

// Persistence and authorization belong to Divine's existing PostgreSQL Job engine.
// This bounded transport retains no patient calculation or workflow state.
//
// Timeout rules. Each request has its own deadline, measured from acceptance.
// - A request that has not reached the worker is removed and rejected. The worker is untouched.
// - An in-flight start or read is abandoned, not the worker, while the worker has produced output within the
//   last timeout window (a late reply for an abandoned request is discarded). Queued requests continue.
//   Abandoning is safe for these two. A start is keyed: internal-db/core/source_workflows.py:878 binds its Job key to
//   the caller's key, and internal-db/core/ingest.py:1024-1026 returns the same job for that key or rejects different
//   parameters. A read writes nothing. The worker reads stdin serially (internal-db/scripts/pcnx-workflow-worker.py:52),
//   so the caller's retry runs after the abandoned work finishes, never beside it.
// - An in-flight resume is never abandoned (see NEVER_ABANDON_ACTIONS). It waits for the worker up to resumeCapMs.
//   The HTTP caller stops waiting after WORKFLOW_RESUME_ANSWER_MS with 202 resume_in_progress; the resume stays here.
//   While it is queued or running, resumeInFlight() is true, and server.mjs answers any further resume or read for that
//   run with the same 202 without dispatching it. At the cap, or if the worker exits, it is rejected as WORKFLOW_AMBIGUOUS
//   and the worker is restarted. The caller must check workflow status before retrying, because the resume may have partly run.
// - The worker is restarted only when it is unresponsive: no output from any request for a full window.
//   Queued requests that never reached the worker stay queued for the new worker. Their own deadlines still apply.
// - A protocol error, process exit, or budget overflow rejects everything, as before.
// Every timed-out or abandoned start or read is rejected with a retryable code. Its durable run is kept by Divine;
// retry with the same key/run_id.
// A WORKFLOW_MAINTENANCE refusal is answered at once with its retry_after_seconds. It is not ambiguous, and the worker is not restarted.
export class WorkflowBridge {
  constructor(file,cfg,{launch=spawn,timeoutMs=60000,resumeCapMs=15*60000,maxPending=8}={}) {
    Object.assign(this,{file,cfg,launch,timeoutMs,resumeCapMs,maxPending,pending:[],abandoned:new Set(),current:null,ready:false,closed:false,lastOutput:0});
  }
  status(){return {enabled:true,worker:this.ready?'ready':this.child?'starting':'idle',pending:this.pending.length,...(this.error?{error:this.error}:{})};}
  // True while a resume for this run is queued or running here. Callers poll read instead of resuming again.
  resumeInFlight(runId){const run=canonicalRunId(runId);return run!==null&&this.pending.some(p=>p.v.action==='resume'&&p.v.run_id===run);}
  request(v) {
    const req=workflowRequest(v);
    if(this.closed)return Promise.reject(err('STOPPING','Workflow bridge is stopping.'));
    if(this.pending.length>=this.maxPending)return Promise.reject(err('WORKFLOW_BUSY','Workflow request budget is full. Retry using the same key/run_id.',429));
    return new Promise((resolve,reject)=>{
      const item={id:randomUUID(),v:req,resolve,reject};
      item.timer=setTimeout(()=>this.timedOut(item),this.timeoutMs);
      this.pending.push(item);
      if(!this.child)this.start();else this.pump();
    });
  }
  start() {
    try {
      const child=this.child=this.launch(this.cfg.python,['-u',this.cfg.worker,'--config',this.file],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      this.lastOutput=Date.now();
      // A worker that never reports ready is unresponsive. Startup failure is still a whole-worker failure.
      this.startTimer=setTimeout(()=>{if(this.child===child&&!this.ready)this.fail('WORKFLOW_TIMEOUT');},this.timeoutMs);
      child.stderr.resume();
      let buffered=0;
      child.stdout.on('data',chunk=>{
        this.lastOutput=Date.now();
        let at=0;
        while(at<chunk.length){const end=chunk.indexOf(10,at),n=end<0?chunk.length:end;buffered+=n-at;if(buffered>4*1024*1024){this.fail('WORKFLOW_PROTOCOL');return;}if(end<0)break;buffered=0;at=end+1;}
      });
      const lines=createInterface({input:child.stdout});
      lines.on('line',line=>{if(this.child===child)this.receive(line);});
      child.stdin.on('error',()=>{if(this.child===child)this.fail('WORKFLOW_UNAVAILABLE');});
      child.on('error',()=>{if(this.child===child)this.fail('WORKFLOW_UNAVAILABLE');});
      child.on('exit',()=>{lines.close();if(this.child===child)this.fail('WORKFLOW_UNAVAILABLE');});
    }catch{this.fail('WORKFLOW_UNAVAILABLE');}
  }
  pump(){
    if(!this.ready||this.current||!this.pending.length)return;
    const item=this.current=this.pending[0];
    // A never-abandoned request is judged from dispatch, not acceptance: the acceptance timer gives way to the hard cap.
    if(NEVER_ABANDON_ACTIONS.has(item.v.action)){clearTimeout(item.timer);item.timer=setTimeout(()=>this.timedOut(item),this.resumeCapMs);}
    this.child.stdin.write(JSON.stringify({id:item.id,...item.v})+'\n');
  }
  receive(line) {
    this.lastOutput=Date.now();
    let r;try{if(line.length>4*1024*1024)throw Error();r=JSON.parse(line);}catch{this.fail('WORKFLOW_PROTOCOL');return;}
    if(!this.ready){if(r?.state!=='ready'||r.protocol!==1){this.fail('WORKFLOW_PROTOCOL');return;}this.ready=true;this.error=null;clearTimeout(this.startTimer);this.pump();return;}
    // A late reply for a request already rejected as timed out is expected. It is discarded, not a protocol error.
    if(this.abandoned.has(r?.id)){this.abandoned.delete(r.id);return;}
    if(!this.current||r?.id!==this.current.id||(!r.result&&!r.error)||r.result&&r.error){this.fail('WORKFLOW_PROTOCOL');return;}
    const item=this.current;this.current=null;clearTimeout(item.timer);this.pending.splice(this.pending.indexOf(item),1);
    if(r.error?.code==='WORKFLOW_MAINTENANCE')item.reject(maintenanceRefusal(r.error.retry_after_seconds));
    else if(r.error){const codes={PERMISSION_DENIED:403,INVALID_QUERY:400,NOT_FOUND:404,SCOPE_ACKNOWLEDGEMENT_REQUIRED:409};const code=Object.hasOwn(codes,r.error.code)?r.error.code:'WORKFLOW_FAILED';item.reject(err(code,code==='PERMISSION_DENIED'?'The configured Divine account cannot access this workflow.':code==='SCOPE_ACKNOWLEDGEMENT_REQUIRED'?'Review the source scope and explicitly acknowledge it.':'Workflow request could not complete. The durable run is retained; retry with the same key/run_id.',codes[code]??503));}
    else item.resolve(r.result);
    this.pump();
  }
  timedOut(item){
    const at=this.pending.indexOf(item);if(at<0)return;
    this.pending.splice(at,1);
    const timeout=()=>err('WORKFLOW_TIMEOUT','Workflow request timed out. The durable run is retained; retry using the same key/run_id.');
    // Never dispatched: nothing reached the worker, so only this request is rejected.
    if(this.current!==item){item.reject(timeout());return;}
    this.current=null;
    // Only reached at the resume hard cap (see pump): the worker has held it that long, so restart it.
    if(NEVER_ABANDON_ACTIONS.has(item.v.action)){item.reject(ambiguousResume());this.restart();return;}
    // Timers can fire a few milliseconds before Date.now() shows the full window, so allow that slack.
    if(Date.now()-this.lastOutput+SILENCE_SLACK_MS>=this.timeoutMs){item.reject(timeout());this.restart();return;}
    // The worker answered something recently, so it is alive. Abandon only this request.
    this.abandoned.add(item.id);item.reject(timeout());this.pump();
  }
  restart(){
    const child=this.child;this.child=null;this.ready=false;this.current=null;this.abandoned.clear();clearTimeout(this.startTimer);this.error='WORKFLOW_TIMEOUT';
    child?.kill();
    if(this.pending.length&&!this.closed)this.start();
  }
  fail(code){const inflight=this.current;this.error=code;this.ready=false;const child=this.child;this.child=null;this.current=null;this.abandoned.clear();clearTimeout(this.startTimer);child?.kill();for(const p of this.pending.splice(0)){clearTimeout(p.timer);if(p===inflight&&NEVER_ABANDON_ACTIONS.has(p.v.action))p.reject(ambiguousResume());else p.reject(err(code,'Workflow worker unavailable. Durable runs remain in Divine; resume using the same key/run_id.'));}}
  async close(){this.closed=true;this.fail('STOPPING');}
}

export async function openWorkflows(dir) {
  const file=path.join(dir,'workflow.json');let cfg;
  try{cfg=JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return null;return {status:()=>({enabled:false,error:'invalid_workflow_config'}),request:async()=>{throw err('WORKFLOW_UNAVAILABLE','Workflow configuration requires repair.');},close:async()=>{}};}
  if(!cfg||!['python','worker','root','release','connection_file','store'].every(k=>isFullyQualified(cfg[k]))||!Number.isSafeInteger(cfg.actor_id)||cfg.actor_id<1) return {status:()=>({enabled:false,error:'invalid_workflow_config'}),request:async()=>{throw err('WORKFLOW_UNAVAILABLE','Workflow configuration requires repair.');},close:async()=>{}};
  return new WorkflowBridge(file,cfg);
}
