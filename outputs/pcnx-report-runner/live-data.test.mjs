import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {request} from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestServer as createServer} from './test-vault.mjs';
import {createClient} from './client.mjs';
import {configureLiveReuse} from './freshness.mjs';
import {Queue} from './queue.mjs';
import {provider,ReportError} from './report.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const root=path.dirname(fileURLToPath(import.meta.url));
const filters={report:'census',start_date:'2000-01-01',end_date:'2026-09-24',programs:['ALL']};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const stateDirs=[];
after(()=>Promise.all(stateDirs.map(d=>rm(d,{recursive:true,force:true}))));
async function fixture(){
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),downloads=path.join(stateDir,'downloads');stateDirs.push(stateDir);await mkdir(downloads);
  const ctl={calls:0,delay:0,fail:false,signed:true};
  const runner={status:async()=>({state:ctl.signed?'ready':'sign_in_required'}),close:async()=>{},run:async(f,id)=>{
    const n=++ctl.calls;if(ctl.delay)await sleep(ctl.delay);
    if(ctl.fail)throw new ReportError('DOWNLOAD_FAILED','Synthetic failed export.',502);
    const csv=`"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00123","Fictional, José ${n}","Site A","Active","7/1/2024",""\r\n"00123","Fictional, José ${n}","Site B","Discharged","7/2/2024","9/1/2026"\r\n"00456","Fictional B","Site A","Active","9/2/2026",""\r\n`;
    const result={name:`${id}.csv`,format:'csv',records:3,bytes:Buffer.byteLength(csv),empty:false,programs:f.programs,warnings:[]};
    await writeFile(path.join(downloads,result.name),csv);await writeFile(path.join(downloads,result.name+'.json'),JSON.stringify({...f,...result,provider,generated_at:new Date().toISOString()}));return result;
  }};
  const app=await createServer({port:0,stateDir,downloads,runner}),headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'};
  const call=async(url,body)=>{const r=await fetch(app.base+url,{method:body===undefined?'GET':'POST',headers,...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};};
  return {app,ctl,call,headers,stateDir};
}

test('refresh defaults to reuse; explicit zero requests new source data',async()=>{
  const f=await fixture();try{
    const a=(await f.call('/api/data/refresh',filters)).data;await f.app.queue.wait(a.id);
    const b=(await f.call('/api/data/refresh',filters)).data;await f.app.queue.wait(b.id);
    assert.equal(a.id,b.id);assert.equal(f.ctl.calls,1);assert.equal(b.reused,true);
    const c=await f.call('/api/data/refresh',{...filters,max_age_minutes:0});await f.app.queue.wait(c.data.id);assert.notEqual(c.data.id,b.id);assert.equal(f.ctl.calls,2);
  }finally{await f.app.close();}
});

test('concurrent live calls each export fresh data and page their own validated snapshot',async()=>{
  const f=await fixture();f.ctl.delay=60;try{
    // change live (Dec 3 2026): a live call that arrives while an identical job has not started yet shares that job, so the
    // second call is sent once the first export has started; the two calls still overlap and must not share.
    const first=f.call('/api/data/live',{...filters,wait_ms:8000,limit:1});
    for(let i=0;i<400&&f.ctl.calls<1;i++)await sleep(5);
    const [a,b]=await Promise.all([first,f.call('/api/data/live',{...filters,wait_ms:8000,limit:1})]);
    assert.equal(a.status,200);assert.equal(b.status,200);assert.notEqual(a.data.id,b.data.id);assert.equal(f.ctl.calls,2);
    for(const {data:d} of [a,b]){assert.equal(d.records,3);assert.equal(d.unique_clients,2);assert.equal(d.rows.length,1);assert.equal(d.rows[0]['Patient ID'],'00123');assert.equal(d.next_offset,1);assert.equal(d.snapshot.id,d.id);assert.equal(d.snapshot.sha256.length,64);assert.equal(d.live_refresh_performed,true);assert.deepEqual(d.source_row_numbers,[1]);}
    assert.notEqual(a.data.snapshot.sha256,b.data.snapshot.sha256);
    const p=await f.call(a.data.data_url+'?offset=1&limit=2');assert.equal(p.status,200);assert.equal(p.data.rows[0]['Patient Name'],a.data.rows[0]['Patient Name']);assert.deepEqual(p.data.source_row_numbers,[2,3]);assert.equal(p.data.next_offset,null);assert.equal(p.data.live_refresh_performed,false);assert.equal(p.data.read_mode,'pinned_job_result');assert.equal(f.ctl.calls,2);
    assert.deepEqual((await f.call(a.data.data_url+'?offset=20')).data.rows,[]);
  }finally{await f.app.close();}
});

test('bounded waiting returns unknown pending rows then completion for the same job',async()=>{
  const f=await fixture();f.ctl.delay=180;try{
    const p=await f.call('/api/data/live',{...filters,wait_ms:20});assert.equal(p.status,202);assert.equal(p.data.rows,null);assert.equal(p.data.records,null);assert.equal(p.data.snapshot,null);assert.equal(p.data.live_refresh_performed,false);
    const done=await f.call(p.data.data_url+'?wait_ms=8000');assert.equal(done.status,200);assert.equal(done.data.id,p.data.id);assert.equal(done.data.rows.length,3);assert.equal(f.app.queue.waiters.size,0);
    const status=await f.call(p.data.status_url+'?wait_ms=8000');assert.equal(status.status,200);assert.equal(status.data.state,'complete');
  }finally{await f.app.close();}
});

// Dec 5 2026: live_reuse now defaults to "policy", which would answer the second live call from the first capture. This test
// is about the export path (a failed or sign-in-waiting live export never falls back), so it runs with live_reuse "off".
test('failed/sign-in jobs never fall back to earlier data and client errors retain the job ID',async()=>{
  const f=await fixture();configureLiveReuse({live_reuse:'off'});try{
    const old=await f.call('/api/data/live',{...filters,wait_ms:8000});f.ctl.fail=true;
    const fail=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(fail.status,502);assert.equal(fail.data.rows,null);assert.equal(fail.data.records,null);assert.notEqual(fail.data.id,old.data.id);assert.equal(fail.data.code,'DOWNLOAD_FAILED');
    const api=createClient({read:async()=>JSON.stringify({base:f.app.base,token:f.app.token})});
    await assert.rejects(api(fail.data.data_url),e=>e.code==='DOWNLOAD_FAILED'&&e.job_id===fail.data.id);
    f.ctl.fail=false;f.ctl.signed=false;
    const sign=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(sign.status,409);assert.equal(sign.data.state,'waiting_sign_in');assert.equal(sign.data.rows,null);assert.equal(sign.data.snapshot,null);assert.equal(f.ctl.calls,2);
    assert.equal(f.app.store.query('census').snapshot.id,old.data.id);
  }finally{await f.app.close();}
});

test('live API rejects malformed requests and paging before starting any export',async()=>{
  const f=await fixture();try{
    for(const body of [null,[],true,{...filters,format:'xlsx'},{...filters,max_age_minutes:60},{...filters,wait_ms:50001},{...filters,wait_ms:null},{...filters,limit:0},{...filters,offset:1.2}])assert.equal((await f.call('/api/data/live',body)).status,400);
    assert.equal(f.ctl.calls,0);
    const {data:j}=await f.call('/api/data/live',{...filters,wait_ms:8000});
    for(const qs of ['limit=0','offset=-1','offset=NaN','wait_ms=50001','limit=1&limit=2','extra=1','__proto__=1','constructor=1','offset=9007199254740992'])assert.equal((await f.call(j.data_url+'?'+qs)).status,400,qs);
    assert.equal((await f.call(j.status_url+'?offset=0')).status,400);assert.equal(f.ctl.calls,1);
    const saved=f.app.store.job(j.id);f.app.store.save({...saved,result:{...saved.result,snapshot_id:'missing'}});
    assert.equal((await f.call(j.data_url)).data.code,'SOURCE_READ_FAILED');
  }finally{await f.app.close();}
});

test('disconnected callers release their waiters while their source job is retained',async()=>{
  const f=await fixture();f.ctl.delay=300;try{
    const {data:j}=await f.call('/api/data/live',filters),ctl=new AbortController();
    const waiting=fetch(f.app.base+j.data_url+'?wait_ms=8000',{headers:f.headers,signal:ctl.signal});
    const aborted=assert.rejects(waiting,e=>e.name==='AbortError');
    for(let n=0;n<50&&!f.app.queue.waiters.has(j.id);n++)await sleep(5);
    assert.equal(f.app.queue.waiters.get(j.id)?.size,1);ctl.abort();await aborted;
    for(let n=0;n<50&&f.app.queue.waiters.size;n++)await sleep(5);
    assert.equal(f.app.queue.waiters.size,0);assert.equal((await f.app.queue.wait(j.id)).state,'complete');assert.equal(f.ctl.calls,1);
  }finally{await f.app.close();}
});

test('response validation failures preserve accepted job identity for recovery without resubmission',async()=>{
  const f=await fixture();try{
    f.app.store.batch=()=>null;
    const r=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(r.status,502);assert.equal(r.data.code,'SOURCE_READ_FAILED');assert.equal(f.app.store.job(r.data.id).state,'complete');assert.equal(r.data.status_url,`/api/jobs/${r.data.id}`);assert.equal(f.ctl.calls,1);
  }finally{await f.app.close();}
});

test('split UTF-8 request bytes preserve exact query values',async()=>{
  const f=await fixture();try{
    await f.call('/api/data/live',{...filters,wait_ms:8000});
    const b=Buffer.from(JSON.stringify({patid:'José'})),at=b.indexOf(Buffer.from('é'))+1;
    const result=await new Promise((resolve,reject)=>{
      const req=request(f.app.base+'/api/data/census',{method:'POST',headers:f.headers},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(Buffer.concat(chunks))}));});
      req.on('error',reject);req.write(b.subarray(0,at));setTimeout(()=>req.end(b.subarray(at)),20);
    });
    assert.equal(result.status,200);assert.equal(result.data.filters.patid,'José');assert.equal(result.data.records,0);
  }finally{await f.app.close();}
});

test('queue completion waiting avoids periodic SQLite reads and releases all listeners',async()=>{
  let reads=0,j={id:'a',state:'running'};
  const q=new Queue({jobs:()=>[],count:()=>0,job:()=>{reads++;return {...j};}},null,null);
  const a=q.wait('a'),b=q.wait('a');assert.equal(reads,2);await sleep(230);assert.equal(reads,2);
  j.state='complete';q.notify('a');assert.equal((await a).state,'complete');assert.equal((await b).state,'complete');assert.equal(q.waiters.size,0);assert.equal(reads,4);
  j.state='running';const ctl=new AbortController(),p=q.wait('a',{signal:ctl.signal});ctl.abort();await assert.rejects(p,e=>e.code==='REQUEST_ABORTED');assert.equal(q.waiters.size,0);
  assert.equal((await q.wait('a',{timeoutMs:10})).state,'running');assert.equal(q.waiters.size,0);
  const stopped=q.wait('a');q.closing=true;await assert.rejects(stopped,e=>e.code==='STOPPING');assert.equal(q.waiters.size,0);
});

// Dec 5 2026: ran on the legacy toolset until 0.19.0 removed it; now the compact toolset: pcnx_live_report / pcnx_refresh /
// pcnx_fetch are pcnx_report modes live / refresh / auto, and pcnx_job rows=true is pcnx_job output rows. The legacy schema
// default (max_age_minutes 60 in the published schema) has no compact counterpart: compact applies 60 in code, so the test
// checks the tool is listed and the refresh reuses the job, as before.
test('MCP exposes cached defaults, live report rows and bounded job paging; errors retain job IDs',async()=>{
  // Dec 5 2026: runs with live_reuse "off" (the default is now "policy"); the last live call must export and fail.
  const f=await fixture(),c=new Client({name:'live-api-test',version:'1'});configureLiveReuse({live_reuse:'off'});const transport=new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(f.stateDir,'private','connection.json')},stderr:'pipe'});
  try{
    await c.connect(transport);const {tools}=await c.listTools();assert.equal(tools.length,32);assert.ok(tools.find(t=>t.name==='pcnx_report').inputSchema.properties.max_age_minutes);
    const call=async(name,args)=>{const r=await c.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text);};
    const a=await call('pcnx_report',{mode:'live',...filters,limit:1});assert.equal(a.state,'complete');assert.equal(a.rows[0]['Patient ID'],'00123');
    const b=await call('pcnx_job',{job_id:a.id,output:'rows',wait_ms:8000,offset:1,limit:2});assert.equal(b.rows.length,2);assert.equal(b.snapshot.id,a.id);assert.equal(f.ctl.calls,1);
    const next=await call('pcnx_report',{mode:'refresh',...filters});await f.app.queue.wait(next.id);assert.equal(next.id,a.id);assert.equal(f.ctl.calls,1);
    const cached=await call('pcnx_report',{mode:'auto',...filters,limit:1});assert.equal(cached.reused,true);assert.equal(cached.rows.length,1);assert.equal(f.ctl.calls,1);
    assert.equal((await c.callTool({name:'pcnx_job',arguments:{job_id:a.id,offset:1}})).isError,true);
    f.ctl.fail=true;const r=await c.callTool({name:'pcnx_report',arguments:{mode:'live',...filters}});assert.equal(r.isError,true);const err=JSON.parse(r.content[0].text);assert.equal(err.code,'DOWNLOAD_FAILED');assert.equal(f.app.store.job(err.job_id).state,'failed');
  }finally{await c.close();await f.app.close();}
});

// Dec 5 2026 (owner decision): with no live_reuse key in config.json (the installed config has none) live_reuse is "policy". A
// live request inside the report's freshness window returns the newest exact capture flagged as a reuse; max_age_minutes 0 on
// auto or refresh still exports; GET /api/freshness shows the mode; "off" restores one export per live request.
test('Dec 5 2026: with no live_reuse key a repeated live request returns the capture as a flagged reuse, max_age_minutes 0 still exports, and /api/freshness shows the mode',async()=>{
  const f=await fixture();try{
    assert.equal((await f.call('/api/freshness')).data.live_reuse,'policy');
    const a=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(a.data.state,'complete');assert.equal(a.data.read_mode,'new_export');assert.equal(f.ctl.calls,1);
    const b=await f.call('/api/data/live',{...filters,wait_ms:8000});
    assert.equal(f.ctl.calls,1,'no second export');assert.equal(b.data.id,a.data.id);assert.equal(b.data.reused,true);assert.equal(b.data.read_mode,'saved_snapshot');assert.equal(b.data.live_refresh_performed,false);
    assert.equal(b.data.reuse.allowed_by,'report_policy');assert.equal(b.data.reuse.requested_max_age_minutes,0);assert.deepEqual(b.data.rows,a.data.rows);
    assert.match(b.data.reuse.message,/because live_reuse is "policy" \(the default; config\.json has no live_reuse\)\. For fresh data use max_age_minutes 0 \(mode auto or refresh\)\.$/);
    const c=await f.call('/api/data/fetch',{...filters,max_age_minutes:0,wait_ms:8000});assert.equal(f.ctl.calls,2);assert.notEqual(c.data.id,a.data.id);assert.notEqual(c.data.reused,true);
    const r=await f.call('/api/data/refresh',{...filters,max_age_minutes:0});await f.app.queue.wait(r.data.id);assert.equal(f.ctl.calls,3);assert.notEqual(r.data.id,c.data.id);
    const d=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(f.ctl.calls,3);assert.equal(d.data.id,r.data.id,'the newest capture');assert.equal(d.data.reused,true);
    configureLiveReuse({live_reuse:'off'});assert.equal((await f.call('/api/freshness')).data.live_reuse,'off');
    const e=await f.call('/api/data/live',{...filters,wait_ms:8000});assert.equal(f.ctl.calls,4);assert.notEqual(e.data.reused,true);assert.equal(e.data.read_mode,'new_export');
  }finally{await f.app.close();}
});
