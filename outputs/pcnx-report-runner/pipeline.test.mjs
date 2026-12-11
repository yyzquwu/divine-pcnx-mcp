import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {createTestServer as createServer} from './test-vault.mjs';
import { BillingKernel } from './billing-kernel.mjs';
import { provider, ReportError } from './report.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {compactClient} from './proof-surface-mcp-support.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const stateDirs = [];
after(() => Promise.all(stateDirs.map(d => rm(d, { recursive: true, force: true }))));
const filters = { report: 'census', start_date: '2000-01-01', end_date: '2026-09-24', programs: ['ALL'], format: 'csv' };
const csv = '"Census Report"\r\n"Patient ID","Patient Name","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"00123","Fictional, A","Site A","Active","7/1/2024",""\r\n"00123","Fictional, A","Site B","Discharged","7/2/2024","9/1/2026"\r\n"00456","Fictional B","Site A","Active","9/2/2026",""\r\n';
const xlsx = 'Synthetic workbook fixture';
async function fixture(options={}) {
  const stateDir = await mkdtemp(path.join(tmpdir(),'pcnx-test-'));stateDirs.push(stateDir);
  const downloads = path.join(stateDir,'downloads'); await mkdir(downloads);
  let calls = 0, fail = false, signed = true, delay = 0, surface = { safe: true, reason: 'home' };
  const runner = { status: async () => ({ state: signed ? 'ready' : 'sign_in_required' }), open: async () => { signed = true; return { state: 'ready' }; }, close: async () => {}, shutdownSurface: async () => surface,
    run: async (f,id) => {
      calls++; if (delay) await new Promise(r => setTimeout(r,delay));
      if (fail) throw new ReportError('DOWNLOAD_FAILED','Fictional failed download.',502);
      const contents = f.format === 'xlsx' ? xlsx : csv;
      const name = id+'.'+f.format, result = { name, format: f.format, records: 3, bytes: Buffer.byteLength(contents), empty: false, programs: f.programs, warnings: [] };
      await writeFile(path.join(downloads,name),contents);
      await writeFile(path.join(downloads,`${name}.json`),JSON.stringify({ ...f,...result,provider,generated_at: new Date().toISOString() }));
      return result;
    } };
  const app = await createServer({ port: 0,stateDir,downloads,runner,...options });
  const headers = { 'X-PCNX-Token': app.token,'Content-Type':'application/json' };
  const post = async (url,v) => { const r = await fetch(app.base+url,{ method:'POST',headers,body:JSON.stringify(v) }); return { status:r.status,data:await r.json() }; };
  return { app,post,stateDir,downloads,runner,calls:()=>calls,fail:v=>{fail=v;},signed:v=>{signed=v;},delay:v=>{delay=v;},surface:v=>{surface=v;} };
}
test('refresh -> validate -> query -> cached refresh -> restart retains source and exact rows',async () => {
  const f = await fixture();
  let next;
  try {
    const { data:j } = await f.post('/api/data/refresh',{...filters,max_age_minutes:0});
    assert.equal((await f.app.queue.wait(j.id)).state,'complete');
    const {data:q} = await f.post('/api/data/census',{});
    assert.equal(q.records,3); assert.equal(q.unique_clients,2); assert.equal(q.rows[0]['Patient ID'],'00123');
    assert.equal(q.snapshot.columns.length,6); assert.equal(q.snapshot.sha256.length,64);
    assert.equal((await f.post('/api/data/census',{status:'Active'})).data.records,2);
    assert.equal((await f.post('/api/data/census',{limit:1,offset:0})).data.next_offset,1);
    assert.equal((await f.post('/api/data/census',{patid:"' OR 1=1 --"})).data.records,0);
    const cached = await f.post('/api/data/refresh',{...filters,max_age_minutes:60});
    assert.equal(cached.status,200); assert.equal(cached.data.id,j.id); assert.equal(f.calls(),1);
    await f.app.close();
    next = await createServer({port:0,stateDir:f.stateDir,downloads:f.downloads,runner:f.runner});
    assert.equal(next.store.query('census').records,3); assert.equal(next.store.job(j.id).state,'complete');
    assert.equal(next.store.query('census').snapshot.sha256,q.snapshot.sha256);
  } finally { if(next)await next.close(); else if(!f.app.queue.closing)await f.app.close(); }
});
test('duplicates coalesce, distinct requests queue, failures keep previous validated data stale',async () => {
  const f = await fixture(); f.delay(80);
  try {
    const a = f.app.queue.submit(filters), b = f.app.queue.submit(filters), c = f.app.queue.submit({...filters,start_date:'2001-01-01'});
    assert.equal(a.id,b.id); assert.notEqual(a.id,c.id);
    await f.app.queue.wait(a.id); await f.app.queue.wait(c.id); assert.equal(f.calls(),2);
    f.fail(true); const d = f.app.queue.submit({...filters,start_date:'2001-01-01'}); await f.app.queue.wait(d.id);
    const q = f.app.store.query('census'); assert.equal(q.snapshot.id,c.id); assert.equal(q.records,3); assert.equal(q.snapshot.stale,true);
    assert.equal(f.app.store.cached({...filters,start_date:'2001-01-01'},60),null);
  } finally { await f.app.close(); }
});
test('MFA pauses the queue and reconnect resumes the same job without repeated login attempts',async () => {
  const f = await fixture(); f.signed(false);
  try {
    const j=f.app.queue.submit(filters); const waiting=await f.app.queue.wait(j.id);
    assert.equal(waiting.state,'waiting_sign_in'); assert.equal(f.calls(),0);
    const next=f.app.queue.submit({...filters,start_date:'2001-01-01'}); assert.equal(next.state,'queued');
    assert.equal((await f.post('/api/session/open',{})).data.state,'ready');
    assert.equal((await f.app.queue.wait(j.id)).state,'complete');
    assert.equal((await f.app.queue.wait(next.id)).state,'complete'); assert.equal(f.calls(),2);
  } finally { await f.app.close(); }
});

test('completed interactive verification resumes the original queued job without another Connect click',async()=>{
  const f=await fixture();let polls=0;
  try{
    f.signed(false);const {data:j}=await f.post('/api/data/refresh',{...filters,max_age_minutes:0});
    assert.equal((await f.app.queue.wait(j.id)).state,'waiting_sign_in');
    f.runner.connect=async()=>({state:'sign_in_required',session_surface:{browser_visible:true}});
    f.runner.finishVerification=async()=>{polls++;f.signed(true);return {state:'ready',session_surface:{browser_visible:false}};};
    assert.equal((await f.post('/api/session/open',{})).data.state,'sign_in_required');
    for(let n=0;n<60&&f.app.store.job(j.id).state!=='complete';n++)await new Promise(r=>setTimeout(r,100));
    assert.equal(f.app.store.job(j.id).state,'complete');assert.equal(f.app.queue.paused,false);assert.equal(polls,1);assert.equal(f.calls(),1);assert.equal(f.app.store.jobs().length,1);
  }finally{await f.app.close();}
});

test('session API validates mode and recovers queued work after a connection infrastructure failure',async()=>{
  const f=await fixture();let enter,release,options;
  const entered=new Promise(r=>{enter=r;}),blocked=new Promise(r=>{release=r;});
  f.runner.open=async v=>{options=v;enter();await blocked;throw Error('synthetic browser launch failure');};
  try{
    for(const v of [null,[],true,{interactive:'false'},{unknown:true}])assert.equal((await f.post('/api/session/open',v)).status,400);
    const pending=f.post('/api/session/open',{interactive:false});await entered;
    assert.deepEqual(options,{interactive:false});assert.equal(f.app.queue.paused,true);
    const j=f.app.queue.submit(filters);release();
    assert.equal((await pending).status,500);assert.equal(f.app.queue.paused,false);
    assert.equal((await f.app.queue.wait(j.id)).state,'complete');assert.equal(f.calls(),1);
  }finally{release();await f.app.close();}
});

test('failed reconnect preserves an existing authentication pause and its waiting job',async()=>{
  const f=await fixture();f.signed(false);
  try{
    const j=f.app.queue.submit(filters);assert.equal((await f.app.queue.wait(j.id)).state,'waiting_sign_in');
    f.runner.open=async()=>{throw Error('synthetic browser failure');};
    assert.equal((await f.post('/api/session/open',{})).status,500);
    assert.equal(f.app.queue.paused,true);assert.equal(f.app.store.job(j.id).state,'waiting_sign_in');assert.equal(f.calls(),0);
  }finally{await f.app.close();}
});

test('a thrown sign-in requirement persists a newly queued job and its pause across restart',async()=>{
  const f=await fixture();let enter,release,next;
  const entered=new Promise(r=>{enter=r;}),blocked=new Promise(r=>{release=r;});
  f.runner.open=async()=>{enter();await blocked;throw new ReportError('SIGN_IN_REQUIRED','Synthetic verification required.',409);};
  try{
    const pending=f.post('/api/session/open',{});await entered;
    const j=f.app.queue.submit(filters);release();assert.equal((await pending).status,409);
    assert.equal(f.app.queue.paused,true);assert.equal(f.app.store.job(j.id).state,'waiting_sign_in');assert.equal(f.calls(),0);
    await f.app.close();next=await createServer({port:0,stateDir:f.stateDir,downloads:f.downloads,runner:f.runner});
    assert.equal(next.queue.paused,true);assert.equal(next.store.job(j.id).state,'waiting_sign_in');assert.equal(f.calls(),0);
  }finally{release();if(next)await next.close();else if(!f.app.queue.closing)await f.app.close();}
});
test('wrong metadata, malformed records and unrecognized filters fail closed',async () => {
  const f=await fixture();
  try {
    const j=f.app.queue.submit(filters); await f.app.queue.wait(j.id);
    const copy={...f.app.store.job(j.id),id:'fictional-bad-import'};
    await writeFile(path.join(f.downloads,copy.result.name),csv+'"00999","Truncated"\r\n');
    await assert.rejects(f.app.store.ingest(copy,f.downloads),e=>e.code==='IMPORT_INVALID');
    assert.equal(f.app.store.query('census').snapshot.id,j.id);
    for(const v of [{limit:0},{offset:-1},{sql:'SELECT * FROM rows'},{end_to:'2026-09-24'}]) assert.equal((await f.post('/api/data/census',v)).status,400);
    assert.equal((await f.post('/api/data/refresh',{...filters,max_age_minutes:-1})).status,400);
  } finally {await f.app.close();}
});
// Dec 5 2026: ran on the legacy toolset until 0.19.0 removed it; now the compact toolset. compactClient
// (proof-surface-mcp-support.mjs) sends each legacy tool name used here as its compact replacement (the same local request) and
// parses the one JSON text copy into structuredContent. The catalog checks name the compact tools that replaced the legacy ones.
test('MCP SDK handshake and tool calls cover refresh, status, query, export and validation',async () => {
  const f=await fixture(); const client=compactClient(new Client({name:'fictional-e2e',version:'1.0'}));
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(f.stateDir,'private','connection.json')},stderr:'pipe'});
  try {
    await client.connect(transport); const list=await client.listTools(); assert.equal(list.tools.length,32); assert.ok(list.tools.find(t=>t.name==='pcnx_query').inputSchema.properties.domain.enum.includes('eligibility')); assert.ok(list.tools.find(t=>t.name==='pcnx_inquire_month')); assert.ok(list.tools.find(t=>t.name==='pcnx_query').inputSchema.properties.domain.enum.includes('financial_eligibility')); assert.ok(list.tools.find(t=>t.name==='pcnx_report').inputSchema.properties.report.enum.includes('financial-eligibility-change')); for(const name of ['pcnx_patient_search','pcnx_printout','pcnx_document_batch','pcnx_patient_chart','pcnx_document_detail','pcnx_patient_data','pcnx_patient_overview','pcnx_snapshots','pcnx_patient_ids','pcnx_document_coverage'])assert.ok(list.tools.find(t=>t.name===name));
    const call=async(name,args={})=>{const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return r.structuredContent;};
    assert.equal((await call('pcnx_status')).state,'ready');
    const j=await call('pcnx_refresh',{...filters,format:undefined,max_age_minutes:0});
    await f.app.queue.wait(j.id);
    assert.equal((await call('pcnx_job',{id:j.id})).state,'complete');
    const q=await call('pcnx_census',{status:'Active',limit:1});assert.equal(q.records,2);assert.equal(q.rows.length,1);
    const exp=await call('pcnx_export',{id:j.id});assert.equal(await readFile(exp.file,'utf8'),csv);
    assert.equal((await call('pcnx_snapshots')).snapshots.length,1);
    const patient=await call('pcnx_patient_data',{patid:'00123',domain:'admissions',limit:1});assert.equal(patient.records,2);assert.equal(patient.rows.length,1);assert.equal(patient.next_offset,1);
    const overview=await call('pcnx_patient_overview',{patid:'00123',domains:['admissions','coverage'],snapshot_ids:{admissions:j.id}});assert.equal(overview.domains.admissions.records,2);assert.equal(overview.domains.coverage.state,'missing');
    assert.equal((await call('pcnx_patient_snapshots',{patid:'00123'})).records,0);
    const ids=await call('pcnx_patient_ids',{patid:'123',domains:['admissions'],snapshot_ids:{admissions:j.id}});assert.equal(ids.domains.admissions.candidates[0].patid,'00123');assert.equal(ids.domains.admissions.candidates[0].identity_verified,false);
    for(const [name,extra] of [['pcnx_patients',{query:'123'}],['pcnx_patient_profile',{patid:'123'}],['pcnx_patient_documents',{expected_name:'Another Patient'}],['pcnx_document',{kind:'medications'}],['pcnx_document_detail',{document_id:j.id+':1'}]])assert.equal((await client.callTool({name,arguments:{snapshot_id:j.id,...extra}})).isError,true);
    assert.equal((await client.callTool({name:'pcnx_patient_documents',arguments:{patid:'123',category:'Patient Information'}})).isError,true);
    const bad=await client.callTool({name:'pcnx_census',arguments:{limit:501}});assert.equal(bad.isError,true);
  } finally {await client.close();await f.app.close();}
});

test('MCP reads the saved census during an XLSX sign-in hold without losing the original export',async () => {
  const f=await fixture(),client=new Client({name:'fictional-hold-e2e',version:'1.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(f.stateDir,'private','connection.json')},stderr:'pipe'});
  try {
    await client.connect(transport);
    const call=async (name,args={})=>{
      const result=await client.callTool({name,arguments:args});
      assert.ok(!result.isError,JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const {data:saved}=await f.post('/api/data/refresh',{...filters,max_age_minutes:0});
    assert.equal((await f.app.queue.wait(saved.id)).state,'complete');
    f.signed(false);
    const {status,data:exportJob}=await f.post('/api/reports/export',{...filters,format:'xlsx'});
    assert.equal(status,202);
    const job_id=exportJob.id;
    const held=await call('pcnx_job',{job_id,wait_ms:1000});
    assert.equal(held.state,'waiting_sign_in');
    assert.equal(held.id,job_id);

    const census=await call('pcnx_query',{domain:'census',fields:['Patient ID']});
    assert.equal(census.snapshot.id,saved.id);
    assert.deepEqual(census.rows,[{'Patient ID':'00123'},{'Patient ID':'00123'},{'Patient ID':'00456'}]);
    assert.equal((await call('pcnx_job',{job_id})).state,'waiting_sign_in');
    assert.equal(f.calls(),1,'saved query must not trigger a live export');

    assert.equal((await call('pcnx_connect')).state,'ready');
    const complete=await call('pcnx_job',{job_id,wait_ms:1000});
    assert.equal(complete.state,'complete');
    const file=await call('pcnx_job',{job_id,output:'file'});
    assert.equal(file.id,job_id);
    assert.equal(file.filename,job_id+'.xlsx');
    const download=await fetch(f.app.base+file.download_url,{headers:{'X-PCNX-Token':f.app.token}});
    assert.equal(download.status,200);
    assert.equal(await download.text(),xlsx);
    assert.equal(f.calls(),2);
    assert.equal(f.app.store.jobs().length,2);
  } finally {await client.close();await f.app.close();}
});

test('accepting service stop immediately blocks new jobs and sign-in before the shutdown timer',async()=>{
  const f=await fixture();
  try{
    const closed=new Promise(r=>f.app.server.once('close',r));
    f.surface({safe:true,reason:'home'});assert.equal((await f.post('/api/service/stop',{})).status,200);assert.equal(f.app.queue.closing,true);
    const rr=await Promise.all([f.post('/api/data/refresh',filters),f.post('/api/session/open',{})]);
    for(const r of rr){assert.equal(r.status,503);assert.equal(r.data.code,'STOPPING');}
    assert.equal(f.calls(),0);await closed;
  }finally{await f.app.close();}
});

test('HTTP close precedes lease release; every close caller awaits the same complete shutdown',async t=>{
  const kernel=new BillingKernel(),lease=kernel.lease.bind(kernel);
  let release,entered,finished=false;
  const blocked=new Promise(r=>{release=r;}),releasing=new Promise(r=>{entered=r;});
  kernel.lease=async(...args)=>{const owner=await lease(...args);return {...owner,release:async()=>{entered();await blocked;await owner.release();finished=true;}};};
  const f=await fixture({ownershipKernel:kernel});
  try{
    const closed=new Promise(r=>f.app.server.once('close',r));
    assert.equal((await f.post('/api/service/stop',{})).status,200);
    await closed;await releasing;
    assert.equal(finished,false,'HTTP close does not release connector-instance.lock');
    const a=f.app.close(),b=f.app.close();assert.equal(a,b);
    release();await a;assert.equal(finished,true);
    t.diagnostic('Lease guardian released only after shared app.close completed.');
  }finally{release();await f.app.close();}
});

test('service stop refuses with 409 unless idle and the browser surface is verified safe; only force_after_review proceeds',async()=>{
  const f=await fixture();
  try{
    // Each unverified surface refuses with the runner's own reason. The queue stays open and nothing closes.
    for(const reason of ['form_open','dialog_open','not_at_home','surface_unknown']){
      f.surface({safe:false,reason});
      const refused=await f.post('/api/service/stop',{});
      assert.equal(refused.status,409);assert.equal(refused.data.busy,true);assert.equal(refused.data.code,'BUSY');assert.equal(refused.data.reason,reason);
      assert.equal(f.app.queue.closing,false);
    }
    // A surface that cannot be verified, or that throws while being read, is refused, never treated as idle.
    f.surface(null);assert.equal((await f.post('/api/service/stop',{})).data.reason,'surface_unverifiable');
    // Only boolean true forces. A body-less stop is an ordinary stop: refused the same way, with no JSON body needed.
    f.surface({safe:false,reason:'form_open'});
    assert.equal((await f.post('/api/service/stop',{force_after_review:'true'})).status,409);
    const bare=await fetch(f.app.base+'/api/service/stop',{method:'POST',headers:{'X-PCNX-Token':f.app.token}});
    assert.equal(bare.status,409);assert.equal((await bare.json()).reason,'form_open');
    assert.equal(f.app.queue.closing,false);

    // A running export refuses even a forced stop, because nobody can review the window mid-export.
    f.surface({safe:true,reason:'home'});f.delay(300);
    const job=await f.post('/api/data/refresh',{...filters,max_age_minutes:0});
    for(let i=0;i<200&&f.app.store.count(['running'])===0;i++)await new Promise(r=>setTimeout(r,5));
    const busy=await f.post('/api/service/stop',{force_after_review:true});
    assert.equal(busy.status,409);assert.equal(busy.data.reason,'work_or_hold_active');assert.equal(f.app.queue.closing,false);
    assert.equal((await f.app.queue.wait(job.data.id)).state,'complete');f.delay(0);

    // A hold refuses an ordinary stop even with a verified Home surface.
    f.app.queue.startHold('sign_in',{code:'SIGN_IN_REQUIRED'});f.surface({safe:true,reason:'home'});
    const held=await f.post('/api/service/stop',{});
    assert.equal(held.status,409);assert.equal(held.data.reason,'work_or_hold_active');assert.equal(f.app.queue.closing,false);

    // The escape hatch stops past a hold and an unverified surface, names itself in the response, and then closes.
    f.surface({safe:false,reason:'form_open'});
    const closed=new Promise(r=>f.app.server.once('close',r));
    const forced=await f.post('/api/service/stop',{force_after_review:true});
    assert.equal(forced.status,200);assert.deepEqual(forced.data,{state:'stopping',forced_after_review:true});assert.equal(f.app.queue.closing,true);
    await closed;
  }finally{await f.app.close();}
});
