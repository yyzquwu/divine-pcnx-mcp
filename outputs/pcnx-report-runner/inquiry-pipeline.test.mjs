import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestServer as createServer} from './test-vault.mjs';
import {ReportError} from './report.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const root=path.dirname(fileURLToPath(import.meta.url));
test('paused queue preserves live login state and reconnect resumes it',async t=>{
 const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-'));t.after(()=>rm(stateDir,{recursive:true,force:true}));let state='sign_in_required';
 const runner={status:async()=>({state,message:state}),open:async()=>({state}),close:async()=>{}};
 const app=await createServer({port:0,stateDir,runner});
 const req=async(url,method='GET')=>(await fetch(app.base+url,{method,headers:{'X-PCNX-Token':app.token}})).json();
 try{
  app.queue.paused=true;
  for(state of ['sign_in_required','wrong_provider','ready']){const s=await req('/api/status');assert.equal(s.state,state);assert.equal(s.paused_for_sign_in,true);if(state==='ready')assert.match(s.message,/Signed in/);}
  await req('/api/session/open','POST');assert.equal((await req('/api/status')).paused_for_sign_in,false);
 }finally{await app.close();}
});
// Dec 5 2026: the MCP half ran on the legacy toolset until 0.19.0 removed it; now the compact toolset (pcnx_job takes job_id).
test('historical inquiry API and MCP share serialized durable jobs; invalid requests and failures cannot become counts',async t=>{
 const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),downloads=path.join(stateDir,'downloads');t.after(()=>rm(stateDir,{recursive:true,force:true}));await mkdir(downloads);
 let n=0,active=0,peak=0,fail=false;
 const runner={status:async()=>({state:'ready'}),close:async()=>{}},inquiry=async f=>{n++;peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,40));active--;if(fail)throw new ReportError('INQUIRY_REVIEW_REQUIRED','Fictional ambiguous result',422);return {patid:f.patid,month:f.month,coverage:'Active Medicaid',posted:false,request_scope_verified:true,identity_verified:true};};
 let app=await createServer({port:0,stateDir,downloads,runner,inquiry});
 const post=async v=>{const r=await fetch(app.base+'/api/eligibility/inquire',{method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:JSON.stringify(v)});return {status:r.status,data:await r.json()};};
 const client=new Client({name:'synthetic-inquiry-test',version:'1'});
 try {
  for(const v of [{patid:'../123',month:'2026-07'},{patid:'123',month:'2026-13'},{patid:'123',month:'2020-07'},{patid:'123',month:'2026-07',post:true}])assert.equal((await post(v)).status,400);
  const a=(await post({patid:'00123',month:'2026-07'})).data,b=(await post({patid:'00123',month:'2026-07'})).data,c=(await post({patid:'00456',month:'2026-07'})).data;
  assert.equal(a.id,b.id);assert.notEqual(a.id,c.id);assert.equal((await app.queue.wait(a.id)).result.posted,false);await app.queue.wait(c.id);assert.equal(n,2);assert.equal(peak,1);
  await app.close();app=await createServer({port:0,stateDir,downloads,runner,inquiry});assert.equal(app.store.job(a.id).result.coverage,'Active Medicaid');
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'}));
  const call=await client.callTool({name:'pcnx_inquire_month',arguments:{patid:'00789',month:'2026-08'}});assert.ok(!call.isError);const j=await app.queue.wait(JSON.parse(call.content[0].text).id);assert.equal(j.state,'complete');assert.equal(j.result.request_scope_verified,true);
  const job=await client.callTool({name:'pcnx_job',arguments:{job_id:j.id}});assert.equal(JSON.parse(job.content[0].text).result.posted,false);
  fail=true;const bad=(await post({patid:'00999',month:'2026-08'})).data;assert.equal((await app.queue.wait(bad.id)).state,'failed');assert.equal(app.store.job(bad.id).code,'INQUIRY_REVIEW_REQUIRED');assert.equal(app.store.job(bad.id).result,undefined);
 } finally {await client.close();await app.close();}
});
