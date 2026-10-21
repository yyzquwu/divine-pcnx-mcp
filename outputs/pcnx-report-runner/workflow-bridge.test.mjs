import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {WorkflowBridge,workflowRequest,openWorkflows} from './workflow-bridge.mjs';
import {createServer} from './server.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fileURLToPath} from 'node:url';
import {programs} from './report.mjs';

function fixture(options={}) {
  let child,calls=0;
  const bridge=new WorkflowBridge('private-config.json',{python:'python',worker:'worker'},{...options,launch:()=>{
    calls++;child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>child.emit('exit',0);
    return child;
  }});
  return {bridge,child:()=>child,calls:()=>calls,ready:()=>child.stdout.write('{"state":"ready","protocol":1}\n'),reply:r=>child.stdout.write(JSON.stringify(r)+'\n')};
}
test('workflow transport is lazy, bounded, serial and binds responses to the active request',async()=>{
  const f=fixture({maxPending:2});assert.equal(f.calls(),0);
  const a=f.bridge.request({action:'start',parameters:{workflow:'daily-counselor'},key:'same-request'}),b=f.bridge.request({action:'read',run_id:'1'});
  await assert.rejects(f.bridge.request({action:'read',run_id:'2'}),e=>e.code==='WORKFLOW_BUSY');
  f.ready();const r=JSON.parse(f.child().stdin.read().toString());assert.equal(r.key,'same-request');
  f.reply({id:r.id,result:{run_id:'1',status:'pending'}});assert.equal((await a).status,'pending');
  const s=JSON.parse(f.child().stdin.read().toString());assert.equal(s.run_id,'1');f.reply({id:s.id,result:{run_id:'1',status:'complete'}});assert.equal((await b).status,'complete');
  await f.bridge.close();
});
test('lost worker acknowledgement rejects safely; next request starts a new worker with same run key',async()=>{
  const f=fixture();const a=f.bridge.request({action:'start',parameters:{},key:'idempotent'});f.ready();f.child().emit('exit',1);await assert.rejects(a,e=>e.code==='WORKFLOW_UNAVAILABLE');
  const b=f.bridge.request({action:'start',parameters:{},key:'idempotent'});f.ready();const r=JSON.parse(f.child().stdin.read().toString());assert.equal(r.key,'idempotent');assert.equal(f.calls(),2);f.reply({id:r.id,result:{run_id:'10'}});assert.equal((await b).run_id,'10');await f.bridge.close();
});
test('invalid worker responses fail all pending calls and private error strings are never returned',async()=>{
  const f=fixture();const a=f.bridge.request({action:'read',run_id:'1'});f.ready();const r=JSON.parse(f.child().stdin.read().toString());f.reply({id:r.id,error:{code:'PERMISSION_DENIED',message:'private-patient-text'}});await assert.rejects(a,e=>e.code==='PERMISSION_DENIED'&&!e.message.includes('private-patient-text'));
  const b=f.bridge.request({action:'read',run_id:'1'});f.reply({id:'wrong',result:{}});await assert.rejects(b,e=>e.code==='WORKFLOW_PROTOCOL');await f.bridge.close();
});
test('timeouts and closure leave persistence in database and fail transport requests',async()=>{
  const f=fixture({timeoutMs:15}),a=f.bridge.request({action:'read',run_id:'1'});await assert.rejects(a,e=>e.code==='WORKFLOW_TIMEOUT');await f.bridge.close();await assert.rejects(f.bridge.request({action:'read',run_id:'1'}),e=>e.code==='STOPPING');
});
test('workflow selectors reject actor/path injection, unsafe IDs and conflicting operations',()=>{
  for(const v of [null,[],{action:'read',run_id:1},{action:'start',parameters:{},actor_id:1},{action:'read',run_id:'1',parameters:{}},{action:'start',parameters:{},run_id:'1'},{action:'read',run_id:'1',offset:-1},{action:'read',run_id:'1',acknowledge_scope:'true'}])assert.throws(()=>workflowRequest(v),e=>e.code==='INVALID_QUERY');
});
test('unconfigured and invalid private integration are explicit states',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-'));assert.equal(await openWorkflows(dir),null);await writeFile(path.join(dir,'workflow.json'),'{"python":"relative"}');const b=await openWorkflows(dir);assert.equal(b.status().enabled,false);await assert.rejects(b.request({action:'read',run_id:'1'}),e=>e.code==='WORKFLOW_UNAVAILABLE');
});
test('authenticated workflow endpoint uses bridge and does not create connector/browser jobs',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-http-'));const downloads=path.join(stateDir,'downloads');await mkdir(downloads);let calls=0;
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:{status:()=>({enabled:true,worker:'idle'}),request:async v=>{calls++;return {run_id:'12',status:'pending',action:v.action};},close:async()=>{}}});
  try{
    const headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'},body=JSON.stringify({action:'start',parameters:{workflow:'daily-counselor'},key:'safe'});
    assert.equal((await fetch(app.base+'/api/workflows',{method:'POST',headers:{'Content-Type':'application/json'},body})).status,401);
    const r=await fetch(app.base+'/api/workflows',{method:'POST',headers,body});assert.equal(r.status,200);assert.equal((await r.json()).run_id,'12');assert.equal(calls,1);assert.equal(app.store.jobs().length,0);
    assert.equal((await (await fetch(app.base+'/api/workflows/status',{headers})).json()).enabled,true);
  }finally{await app.close();}
});
test('real MCP preserves structured/text contracts for new source-set and workflow tools',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-mcp-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);const requests=[];
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:{status:()=>({enabled:true,worker:'ready'}),request:async v=>{requests.push(v);return {run_id:'42',status:v.action==='read'?'complete':'pending'};},close:async()=>{}}});
  const c=new Client({name:'workflow-synthetic',version:'1'}),transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./mcp.mjs',import.meta.url))],env:{...process.env,PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'});
  try{
    await c.connect(transport);const catalog=await c.listTools();assert.equal(catalog.tools.length,39);assert.equal(catalog.tools.find(t=>t.name==='pcnx_source_set').annotations.readOnlyHint,true);
    const call=async(name,args={})=>{const r=await c.callTool({name,arguments:args});if(!r.isError)assert.deepEqual(JSON.parse(r.content[0].text),r.structuredContent);return r;};
    assert.equal((await call('pcnx_workflow_status')).structuredContent.enabled,true);
    const parameters={workflow:'daily-counselor',as_of:'2026-10-20',period:{start:'2026-10-01',end:'2026-10-20'}};
    assert.equal((await call('pcnx_workflow',{action:'start',key:'daily-synthetic',parameters})).structuredContent.run_id,'42');
    assert.equal((await call('pcnx_workflow',{action:'read',run_id:'42',limit:1})).structuredContent.status,'complete');assert.equal(requests[1].run_id,'42');
    const missing=await call('pcnx_workflow',{action:'start',parameters});assert.equal(missing.isError,true);assert.equal(JSON.parse(missing.content[0].text).code,'INVALID_QUERY');
    const q=await call('pcnx_source_set',{requests:[{report:'progress-note-status',start_date:'2026-07-01',end_date:'2026-09-30'}]});assert.equal(q.structuredContent.window_count,3);assert.equal(q.structuredContent.ready,false);assert.equal(app.store.jobs().length,0);
  }finally{await c.close();await app.close();}
});
test('oversized streaming worker output fails before an unterminated line can accumulate',async()=>{
  const f=fixture(),p=f.bridge.request({action:'read',run_id:'1'});f.ready();for(let i=0;i<65;i++)f.child()?.stdout.write(Buffer.alloc(65536,97));await assert.rejects(p,e=>e.code==='WORKFLOW_PROTOCOL');await f.bridge.close();
});
test('bounded complete plans can exceed legacy request size while existing endpoints retain their cap',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-plan-bounds-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:{request:async()=>({run_id:'1'}),close:async()=>{}}});
  try{
    const headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'},requests=Array.from({length:100},(_,i)=>{const date=new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10);return {report:'progress-note-status',start_date:date,end_date:date,programs};}),body=JSON.stringify({requests});assert.ok(Buffer.byteLength(body)>16384);
    const r=await fetch(app.base+'/api/data/source-set',{method:'POST',headers,body});assert.equal(r.status,200);assert.equal((await r.json()).window_count,100);
    const params={workflow:'daily-counselor',as_of:'2026-10-20',period:{start:'2026-10-01',end:'2026-10-20'},patids:Array.from({length:2000},(_,i)=>String(i).padStart(12,'0'))};
    assert.equal((await fetch(app.base+'/api/workflows',{method:'POST',headers,body:JSON.stringify({action:'start',key:'large-plan',parameters:params})})).status,200);
    assert.equal((await fetch(app.base+'/api/data/refresh',{method:'POST',headers,body:JSON.stringify({padding:'x'.repeat(17000)})})).status,413);
    assert.equal(app.store.jobs().length,0);
  }finally{await app.close();}
});
