import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {WorkflowBridge,workflowRequest,openWorkflows,WORKFLOW_RESUME_ANSWER_MS} from './workflow-bridge.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import {createClient,WORKFLOW_CLIENT_TIMEOUT_MS} from './client.mjs';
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
test('workflow config must name every path fully: root- or drive-relative paths are invalid_workflow_config, and a full config is accepted',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-paths-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const full={python:path.join(dir,'python.exe'),worker:path.join(dir,'worker.py'),root:path.join(dir,'root'),release:path.join(dir,'release'),connection_file:path.join(dir,'connection.json'),store:path.join(dir,'reports.sqlite'),actor_id:7};
  for(const key of ['python','worker','root','release','connection_file','store'])for(const bad of ['\\pcnx\\'+key,'C:'+key]){
    await writeFile(path.join(dir,'workflow.json'),JSON.stringify({...full,[key]:bad}));
    const b=await openWorkflows(dir);assert.equal(b.status().enabled,false,`${key}=${bad}`);assert.equal(b.status().error,'invalid_workflow_config');
    await assert.rejects(b.request({action:'read',run_id:'1'}),e=>e.code==='WORKFLOW_UNAVAILABLE');
  }
  await writeFile(path.join(dir,'workflow.json'),JSON.stringify(full));
  const ok=await openWorkflows(dir);assert.equal(ok.status().enabled,true);await ok.close();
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
// Dec 5 2026: ran on the legacy toolset (two copies: text and structuredContent) until 0.19.0 removed it; now the compact toolset,
// which answers in one JSON text copy. Same service calls and assertions on the answers.
test('real MCP (compact toolset) answers the source-set and workflow tools in one JSON text copy',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-mcp-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);const requests=[];
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:{status:()=>({enabled:true,worker:'ready'}),request:async v=>{requests.push(v);return {run_id:'42',status:v.action==='read'?'complete':'pending'};},close:async()=>{}}});
  const c=new Client({name:'workflow-synthetic',version:'1'}),transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./mcp.mjs',import.meta.url))],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'});
  try{
    await c.connect(transport);const catalog=await c.listTools();assert.equal(catalog.tools.length,32);assert.equal(catalog.tools.find(t=>t.name==='pcnx_source_set').annotations.readOnlyHint,true);
    const call=async(name,args={})=>{const r=await c.callTool({name,arguments:args});assert.equal(r.structuredContent,undefined);assert.equal(r.content.length,1);return {...r,structuredContent:r.isError?undefined:JSON.parse(r.content[0].text)};};
    assert.equal((await call('pcnx_workflow_status')).structuredContent.enabled,true);
    const parameters={workflow:'daily-counselor',as_of:'2026-10-20',period:{start:'2026-10-01',end:'2026-10-20'}};
    assert.equal((await call('pcnx_workflow',{action:'start',key:'daily-synthetic',parameters})).structuredContent.run_id,'42');
    assert.equal((await call('pcnx_workflow',{action:'read',run_id:'42',limit:1})).structuredContent.status,'complete');assert.equal(requests[1].run_id,'42');
    const missing=await call('pcnx_workflow',{action:'start',parameters});assert.equal(missing.isError,true);assert.equal(JSON.parse(missing.content[0].text).code,'INVALID_QUERY');
    const q=await call('pcnx_source_set',{requests:[{report:'progress-note-status',start_date:'2026-07-01',end_date:'2026-09-30'}]});assert.equal(q.structuredContent.window_count,3);assert.equal(q.structuredContent.ready,false);assert.equal(app.store.jobs().length,0);
  }finally{await c.close();await app.close();}
});
// A whitespace heartbeat with no newline counts as worker output (lastOutput) and parses as leading JSON whitespace.
const heartbeat=f=>setInterval(()=>f.child()?.stdout.write(' '),10);
test('an in-flight start is abandoned at its timeout, and the caller retry sends the same key and parameters',async()=>{
  const f=fixture({timeoutMs:60}),beat=heartbeat(f);
  try{
    const parameters={workflow:'daily-counselor',as_of:'2026-10-20'};
    const a=f.bridge.request({action:'start',parameters,key:'stable-key'});f.ready();
    const first=JSON.parse(f.child().stdin.read().toString());assert.equal(first.key,'stable-key');
    await assert.rejects(a,e=>e.code==='WORKFLOW_TIMEOUT');
    // The worker answers the abandoned request late: the reply is discarded, not a protocol error.
    f.reply({id:first.id,result:{run_id:'9',status:'pending'}});
    const retry=f.bridge.request({action:'start',parameters,key:'stable-key'});
    const second=JSON.parse(f.child().stdin.read().toString());
    assert.equal(second.key,'stable-key');assert.deepEqual(second.parameters,first.parameters);assert.equal(f.calls(),1);
    f.reply({id:second.id,result:{run_id:'9',status:'pending'}});assert.equal((await retry).run_id,'9');
  }finally{clearInterval(beat);await f.bridge.close();}
});
test('an in-flight resume is never abandoned at its request timeout; the worker answers after it',async()=>{
  const f=fixture({timeoutMs:30,resumeCapMs:400}),beat=heartbeat(f);
  try{
    const p=f.bridge.request({action:'resume',run_id:'7'});f.ready();
    const dispatched=JSON.parse(f.child().stdin.read().toString());assert.equal(dispatched.action,'resume');
    let settled=false;p.then(()=>{settled=true;},()=>{settled=true;});
    await new Promise(r=>setTimeout(r,150));
    assert.equal(settled,false);
    f.reply({id:dispatched.id,result:{run_id:'7',status:'complete'}});
    assert.equal((await p).status,'complete');assert.equal(f.calls(),1);
  }finally{clearInterval(beat);await f.bridge.close();}
});
test('a queued resume that never reaches the worker still times out as retryable while the in-flight one is held',async()=>{
  const f=fixture({timeoutMs:30,resumeCapMs:400}),beat=heartbeat(f);
  try{
    const inflight=f.bridge.request({action:'resume',run_id:'7'});f.ready();
    const first=JSON.parse(f.child().stdin.read().toString());
    const queued=f.bridge.request({action:'resume',run_id:'8'});
    await assert.rejects(queued,e=>e.code==='WORKFLOW_TIMEOUT');
    assert.equal(f.child().stdin.read(),null);
    f.reply({id:first.id,result:{run_id:'7',status:'complete'}});assert.equal((await inflight).status,'complete');
  }finally{clearInterval(beat);await f.bridge.close();}
});
test('a resume past its hard cap is AMBIGUOUS, restarts the worker, and the next request uses a new worker',async()=>{
  const f=fixture({timeoutMs:30,resumeCapMs:120});
  const p=f.bridge.request({action:'resume',run_id:'7'});f.ready();
  JSON.parse(f.child().stdin.read().toString());
  await assert.rejects(p,e=>e.code==='WORKFLOW_AMBIGUOUS'&&e.status===409&&/Check workflow status/.test(e.message));
  assert.equal(f.calls(),1);
  const q=f.bridge.request({action:'read',run_id:'7'});assert.equal(f.calls(),2);
  f.ready();const second=JSON.parse(f.child().stdin.read().toString());
  f.reply({id:second.id,result:{run_id:'7',status:'complete'}});assert.equal((await q).status,'complete');
  await f.bridge.close();
});
test('a worker exit while a resume is in flight is AMBIGUOUS, while the same exit for a start stays retryable',async()=>{
  const f=fixture();const a=f.bridge.request({action:'resume',run_id:'7'});f.ready();JSON.parse(f.child().stdin.read().toString());
  f.child().emit('exit',1);await assert.rejects(a,e=>e.code==='WORKFLOW_AMBIGUOUS');
  const g=fixture();const s=g.bridge.request({action:'start',parameters:{},key:'k'});g.ready();JSON.parse(g.child().stdin.read().toString());
  g.child().emit('exit',1);await assert.rejects(s,e=>e.code==='WORKFLOW_UNAVAILABLE');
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

// Real server, real bridge with a fake worker, and the real client. The answer window is shortened so the test stays fast.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn){for(let i=0;i<400&&!fn();i++)await sleep(5);assert.ok(fn(),'condition not reached');}
async function nextRequest(f){await waitFor(()=>f.child()?.stdin.readableLength>0);return JSON.parse(f.child().stdin.read().toString());}
async function resumeClientFixture(bridge){
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-answer-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,alertWebhook:'',runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:bridge,workflowAnswerMs:40});
  const api=createClient({read:async()=>JSON.stringify({base:app.base,token:app.token}),start:()=>assert.fail('Unexpected startup')});
  return {app,api,close:async()=>{await app.close();await rm(stateDir,{recursive:true,force:true});}};
}

test('a resume past the answer window is 202 resume_in_progress through the client; the bridge keeps it and reads wait for the worker',async()=>{
  const f=fixture({timeoutMs:60000,resumeCapMs:5000}),c=await resumeClientFixture(f.bridge);
  try{
    const answer=c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000});
    await waitFor(()=>f.child());f.ready();
    const dispatched=await nextRequest(f);assert.equal(dispatched.action,'resume');assert.equal(dispatched.run_id,'7');
    const first=await answer;
    assert.equal(first.state,'resume_in_progress');assert.equal(first.code,'WORKFLOW_RESUME_IN_PROGRESS');assert.equal(first.run_id,'7');
    // A second resume or a read for the same run gets the same answer and never reaches the serial worker.
    assert.equal((await c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000})).state,'resume_in_progress');
    assert.equal((await c.api('/api/workflows',{action:'read',run_id:'7'},{timeout:2000})).state,'resume_in_progress');
    await sleep(30);assert.equal(f.child().stdin.read(),null);
    // The caller was answered early; the worker's result still completes the resume inside the bridge.
    f.reply({id:dispatched.id,result:{run_id:'7',status:'complete'}});
    const read=c.api('/api/workflows',{action:'read',run_id:'7'},{timeout:2000});
    const r=await nextRequest(f);assert.equal(r.action,'read');f.reply({id:r.id,result:{run_id:'7',status:'complete'}});
    assert.equal((await read).status,'complete');assert.equal(f.calls(),1);
  }finally{await c.close();}
});

test('run_id aliases are canonical: "007" is run 7 for validation, the worker and the in-flight guard',async()=>{
  assert.equal(workflowRequest({action:'read',run_id:'007'}).run_id,'7');assert.equal(workflowRequest({action:'resume',run_id:'10'}).run_id,'10');
  for(const run_id of ['0','000','','7a','-7',' 7','123456789012345678901'])assert.throws(()=>workflowRequest({action:'read',run_id}),e=>e.code==='INVALID_QUERY');
  const f=fixture({timeoutMs:60000,resumeCapMs:5000}),c=await resumeClientFixture(f.bridge);
  try{
    const answer=c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000});
    await waitFor(()=>f.child());f.ready();
    const dispatched=await nextRequest(f);assert.equal(dispatched.run_id,'7');
    assert.equal((await answer).state,'resume_in_progress');
    // Aliases of the run in flight get the same 202 for both resume and read, and never reach the serial worker.
    for(const v of [{action:'resume',run_id:'007'},{action:'read',run_id:'007'},{action:'read',run_id:'0007'}]){
      const r=await c.api('/api/workflows',v,{timeout:2000});assert.equal(r.state,'resume_in_progress');assert.equal(r.run_id,'7');
    }
    await sleep(30);assert.equal(f.child().stdin.read(),null);
    f.reply({id:dispatched.id,result:{run_id:'7',status:'complete'}});
    // Once the resume has finished, an alias read is forwarded to the worker under the canonical run_id.
    const read=c.api('/api/workflows',{action:'read',run_id:'007'},{timeout:2000});
    const r=await nextRequest(f);assert.equal(r.action,'read');assert.equal(r.run_id,'7');f.reply({id:r.id,result:{run_id:'7',status:'complete'}});
    assert.equal((await read).status,'complete');assert.equal(f.calls(),1);
  }finally{await c.close();await f.bridge.close();}
});

test('a resume that hits its hard cap after its 202 fails inside the bridge only; the next read starts a new worker',async()=>{
  const f=fixture({timeoutMs:60000,resumeCapMs:120}),c=await resumeClientFixture(f.bridge);
  try{
    const answer=c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000});
    await waitFor(()=>f.child());f.ready();await nextRequest(f);
    assert.equal((await answer).state,'resume_in_progress');
    // No worker reply before the cap: the bridge rejects the resume as AMBIGUOUS and restarts the worker. No caller is waiting.
    await sleep(250);assert.equal(f.calls(),1);
    const read=c.api('/api/workflows',{action:'read',run_id:'7'},{timeout:2000});
    await waitFor(()=>f.calls()===2);f.ready();
    const r=await nextRequest(f);assert.equal(r.action,'read');f.reply({id:r.id,result:{run_id:'7',status:'complete'}});
    assert.equal((await read).status,'complete');
  }finally{await c.close();await f.bridge.close();}
});

test('the resume answer window sits inside the client workflow budget, so the caller gets the 202 before its own timeout',()=>{
  assert.ok(WORKFLOW_RESUME_ANSWER_MS+5000<=WORKFLOW_CLIENT_TIMEOUT_MS);
});

const maintenanceMessage='Divine database is in a maintenance window for a release; retry after 60 seconds with the same key/run_id. Nothing was started.';
const maintenanceError={code:'WORKFLOW_MAINTENANCE',retryable:true,retry_after_seconds:60,message:'private worker text'};

test('a release maintenance refusal of a start reaches the client as WORKFLOW_MAINTENANCE with retry-after; the worker stays up for the retry',async()=>{
  const f=fixture({timeoutMs:60000,resumeCapMs:5000}),c=await resumeClientFixture(f.bridge);
  try{
    const start=c.api('/api/workflows',{action:'start',key:'maintenance-key',parameters:{workflow:'daily-counselor'}},{timeout:2000});
    await waitFor(()=>f.child());f.ready();
    const first=await nextRequest(f);assert.equal(first.action,'start');
    f.reply({id:first.id,error:maintenanceError});
    await assert.rejects(start,e=>e.code==='WORKFLOW_MAINTENANCE'&&e.status===503&&e.retry_after_seconds===60&&e.message===maintenanceMessage&&!e.message.includes('private'));
    // Answered, not a worker failure: no restart, and the caller's retry with the same key reaches the same worker.
    assert.equal(f.calls(),1);
    const retry=c.api('/api/workflows',{action:'start',key:'maintenance-key',parameters:first.parameters},{timeout:2000});
    const second=await nextRequest(f);assert.equal(second.key,'maintenance-key');assert.equal(f.calls(),1);
    f.reply({id:second.id,result:{run_id:'11',status:'pending'}});assert.equal((await retry).run_id,'11');
  }finally{await c.close();await f.bridge.close();}
});

test('a refused resume did not run, so it is neither AMBIGUOUS nor a 202; the next resume reaches the same worker',async()=>{
  const f=fixture({timeoutMs:60000,resumeCapMs:5000}),c=await resumeClientFixture(f.bridge);
  try{
    const refused=c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000});
    await waitFor(()=>f.child());f.ready();
    const first=await nextRequest(f);assert.equal(first.action,'resume');
    f.reply({id:first.id,error:maintenanceError});
    await assert.rejects(refused,e=>e.code==='WORKFLOW_MAINTENANCE'&&e.status===503&&e.retry_after_seconds===60);
    assert.equal(f.bridge.resumeInFlight('7'),false);
    const again=c.api('/api/workflows',{action:'resume',run_id:'7'},{timeout:2000});
    const second=await nextRequest(f);assert.equal(second.action,'resume');assert.equal(second.run_id,'7');
    f.reply({id:second.id,result:{run_id:'7',status:'complete'}});assert.equal((await again).status,'complete');
    assert.equal(f.calls(),1);
  }finally{await c.close();await f.bridge.close();}
});

test('a maintenance refusal without a usable retry-after keeps its code, omits the number, and still says nothing started',async()=>{
  const f=fixture({timeoutMs:60000});
  try{
    for(const [i,retry_after_seconds] of [undefined,0,3601,'60',1.5].entries()){
      const p=f.bridge.request({action:'start',parameters:{},key:'bad-retry'});
      if(i===0)f.ready();
      const r=JSON.parse(f.child().stdin.read().toString());
      f.reply({id:r.id,error:{...maintenanceError,retry_after_seconds}});
      await assert.rejects(p,e=>e.code==='WORKFLOW_MAINTENANCE'&&e.status===503&&!('retry_after_seconds' in e)&&e.message==='Divine database is in a maintenance window for a release; retry later with the same key/run_id. Nothing was started.');
    }
    assert.equal(f.calls(),1);
  }finally{await f.bridge.close();}
});

test('a maintenance refusal reaches the MCP toolset as a coded error with retry-after, and the worker is not restarted',async()=>{
  for(const toolset of ['compact']){ // Dec 5 2026: the legacy toolset was removed in 0.19.0
    const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-workflow-maint-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
    const f=fixture({timeoutMs:60000,resumeCapMs:5000});
    const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},workflowBridge:f.bridge,workflowAnswerMs:40});
    const c=new Client({name:'workflow-maintenance',version:'1'}),transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./mcp.mjs',import.meta.url))],env:{...process.env,PCNX_TOOLSET:toolset,PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'});
    try{
      await c.connect(transport);
      const call=c.callTool({name:'pcnx_workflow',arguments:{action:'resume',run_id:'42'}});
      await waitFor(()=>f.child());f.ready();
      const r=await nextRequest(f);assert.equal(r.action,'resume');
      f.reply({id:r.id,error:maintenanceError});
      const result=await call;
      assert.equal(result.isError,true);
      assert.deepEqual(JSON.parse(result.content[0].text),{code:'WORKFLOW_MAINTENANCE',message:maintenanceMessage,retry_after_seconds:60},toolset);
      assert.equal(f.calls(),1);
    }finally{await c.close();await app.close();await f.bridge.close();await rm(stateDir,{recursive:true,force:true});}
  }
});
