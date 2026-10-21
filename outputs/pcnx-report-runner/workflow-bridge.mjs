import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {ReportError} from './report.mjs';

const err=(code,message,status=503)=>new ReportError(code,message,status);
export function workflowRequest(v) {
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['action','parameters','run_id','key','limit','offset','acknowledge_scope'].includes(k)))throw err('INVALID_QUERY','Use workflow action, parameters or run_id and paging.',400);
  if(!['start','resume','read'].includes(v.action))throw err('INVALID_QUERY','Choose start, resume or read.',400);
  if(v.action==='start'&&(!v.parameters||typeof v.parameters!=='object'||Array.isArray(v.parameters)))throw err('INVALID_QUERY','Start requires workflow parameters.',400);
  if(v.action!=='start'&&(typeof v.run_id!=='string'||!/^\d{1,20}$/.test(v.run_id)))throw err('INVALID_QUERY','Resume/read requires an exact database run_id.',400);
  if(v.action!=='start'&&(v.parameters!==undefined||v.key!==undefined)||v.action==='start'&&v.run_id!==undefined)throw err('INVALID_QUERY','Start selectors and saved-run selectors are separate.',400);
  if(v.action==='start'&&(typeof v.key!=='string'||!v.key.trim()||v.key.length>120))throw err('INVALID_QUERY','Start requires a stable request key up to 120 characters; retain it for safe retries.',400);
  for(const [k,min,max] of [['limit',1,100],['offset',0,Number.MAX_SAFE_INTEGER]])if(v[k]!==undefined&&(!Number.isSafeInteger(v[k])||v[k]<min||v[k]>max))throw err('INVALID_QUERY','Use limit 1–100 and a nonnegative offset.',400);
  if(v.acknowledge_scope!==undefined&&typeof v.acknowledge_scope!=='boolean')throw err('INVALID_QUERY','acknowledge_scope must be boolean.',400);
  return v;
}

// Persistence and authorization belong to Divine's existing PostgreSQL Job engine.
// This bounded transport retains no patient calculation or workflow state.
export class WorkflowBridge {
  constructor(file,cfg,{launch=spawn,timeoutMs=60000,maxPending=8}={}) {
    Object.assign(this,{file,cfg,launch,timeoutMs,maxPending,pending:[],ready:false,closed:false});
  }
  status(){return {enabled:true,worker:this.ready?'ready':this.child?'starting':'idle',pending:this.pending.length,...(this.error?{error:this.error}:{})};}
  request(v) {
    workflowRequest(v);
    if(this.closed)return Promise.reject(err('STOPPING','Workflow bridge is stopping.'));
    if(this.pending.length>=this.maxPending)return Promise.reject(err('WORKFLOW_BUSY','Workflow request budget is full. Retry using the same key/run_id.',429));
    return new Promise((resolve,reject)=>{
      const item={id:randomUUID(),v,resolve,reject};
      item.timer=setTimeout(()=>this.fail('WORKFLOW_TIMEOUT'),this.timeoutMs);
      this.pending.push(item);
      if(!this.child)this.start();else this.pump();
    });
  }
  start() {
    try {
      const child=this.child=this.launch(this.cfg.python,['-u',this.cfg.worker,'--config',this.file],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      child.stderr.resume();
      let buffered=0;
      child.stdout.on('data',chunk=>{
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
  pump(){if(this.ready&&!this.current&&this.pending.length){this.current=this.pending[0];this.child.stdin.write(JSON.stringify({id:this.current.id,...this.current.v})+'\n');}}
  receive(line) {
    let r;try{if(line.length>4*1024*1024)throw Error();r=JSON.parse(line);}catch{this.fail('WORKFLOW_PROTOCOL');return;}
    if(!this.ready){if(r?.state!=='ready'||r.protocol!==1){this.fail('WORKFLOW_PROTOCOL');return;}this.ready=true;this.error=null;this.pump();return;}
    if(!this.current||r?.id!==this.current.id||(!r.result&&!r.error)||r.result&&r.error){this.fail('WORKFLOW_PROTOCOL');return;}
    const item=this.pending.shift();clearTimeout(item.timer);this.current=null;
    if(r.error){const codes={PERMISSION_DENIED:403,INVALID_QUERY:400,NOT_FOUND:404,SCOPE_ACKNOWLEDGEMENT_REQUIRED:409};const code=Object.hasOwn(codes,r.error.code)?r.error.code:'WORKFLOW_FAILED';item.reject(err(code,code==='PERMISSION_DENIED'?'The configured Divine account cannot access this workflow.':code==='SCOPE_ACKNOWLEDGEMENT_REQUIRED'?'Review the source scope and explicitly acknowledge it.':'Workflow request could not complete. The durable run is retained; retry with the same key/run_id.',codes[code]??503));}
    else item.resolve(r.result);
    this.pump();
  }
  fail(code){this.error=code;this.ready=false;const child=this.child;this.child=null;this.current=null;child?.kill();for(const p of this.pending.splice(0)){clearTimeout(p.timer);p.reject(err(code,'Workflow worker unavailable. Durable runs remain in Divine; resume using the same key/run_id.'));}}
  async close(){this.closed=true;this.fail('STOPPING');}
}

export async function openWorkflows(dir) {
  const file=path.join(dir,'workflow.json');let cfg;
  try{cfg=JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return null;return {status:()=>({enabled:false,error:'invalid_workflow_config'}),request:async()=>{throw err('WORKFLOW_UNAVAILABLE','Workflow configuration requires repair.');},close:async()=>{}};}
  if(!cfg||!['python','worker','root','release','connection_file','store'].every(k=>typeof cfg[k]==='string'&&path.isAbsolute(cfg[k]))||!Number.isSafeInteger(cfg.actor_id)||cfg.actor_id<1) return {status:()=>({enabled:false,error:'invalid_workflow_config'}),request:async()=>{throw err('WORKFLOW_UNAVAILABLE','Workflow configuration requires repair.');},close:async()=>{}};
  return new WorkflowBridge(file,cfg);
}
