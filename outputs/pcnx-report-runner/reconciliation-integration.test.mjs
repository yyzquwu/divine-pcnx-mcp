import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {createTestServer as createServer} from './test-vault.mjs';
import { key } from './store.mjs';
import {compactClient} from './proof-surface-mcp-support.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
// Dec 5 2026: the MCP half ran on the legacy toolset until 0.19.0 removed it; now the compact toolset. compactClient
// (proof-surface-mcp-support.mjs) sends pcnx_source_readiness as pcnx_source_set readiness true and pcnx_jobs as pcnx_job job_ids
// (the same local requests) and parses the one JSON text copy into structuredContent.
test('reconciliation tools work over authenticated HTTP and real MCP without browser work',async t=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),downloads=path.join(stateDir,'downloads'); t.after(()=>rm(stateDir,{recursive:true,force:true})); await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{},run:()=>{throw Error('Unexpected browser work');}}}),client=compactClient(new Client({name:'reconciliation-check',version:'1'}));
  const id=randomUUID(),missing=randomUUID(),filters={report:'census',start_date:'2000-01-01',end_date:'2026-10-14',programs:['ALL'],format:'csv'},row={'Patient ID':'000123','Patient Name':'SYNTHETIC EXAMPLE',Program:'DIVI 1200 Walnut Ave','Patient Status':'Active','Site Admission Date':'10/1/2026','Date of Discharge':''};
  const b={id,report:'census',filters,generated_at:new Date().toISOString(),columns:Object.keys(row),records:1,unique_clients:1,sha256:'a'.repeat(64),source_file:'synthetic.csv',coverage_start:filters.start_date,coverage_end:filters.end_date,empty:false};
  app.store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,b.report,key(filters),b.generated_at,JSON.stringify(b));
  app.store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,0,'000123',row.Program,'Active','',null,JSON.stringify(row));
  app.store.save({id,filters,state:'complete',result:{snapshot_id:id}});
  const post=(route,body,token=app.token)=>fetch(app.base+route,{method:'POST',headers:{'Content-Type':'application/json','X-PCNX-Token':token},body:JSON.stringify(body)});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private/connection.json')},stderr:'pipe'}));
    const list=await client.listTools(); assert.equal(list.tools.length,32);
    for(const name of ['pcnx_patient_cohort','pcnx_source_set','pcnx_job'])assert.equal(list.tools.find(t=>t.name===name).annotations.readOnlyHint,true);
    const req={requests:[{report:'census',start_date:filters.start_date,end_date:filters.end_date}],max_age_minutes:60};
    const pre=await client.callTool({name:'pcnx_source_readiness',arguments:req}); assert.ok(!pre.isError); assert.equal(pre.structuredContent.ready,true); assert.equal(pre.structuredContent.snapshot_ids.census,id);
    assert.deepEqual(pre.structuredContent.patient_snapshot_ids,{admissions:id});
    const args={patids:['000123','123'],domains:['admissions','coverage'],snapshot_ids:pre.structuredContent.patient_snapshot_ids,rows_per_domain:1};
    const counts=await client.callTool({name:'pcnx_patient_cohort',arguments:{...args,rows_per_domain:0}});assert.ok(!counts.isError);assert.equal(counts.structuredContent.preview_mode,'counts_only');assert.equal(counts.structuredContent.patients[0].domains.admissions.records,1);assert.deepEqual(counts.structuredContent.patients[0].domains.admissions.rows,[]);assert.equal(counts.structuredContent.patients[1].domains.admissions.records,0);assert.equal(counts.structuredContent.patients[0].domains.coverage.records,null);const first=await client.callTool({name:'pcnx_patient_data',arguments:counts.structuredContent.patients[0].domains.admissions.next_query.arguments});assert.ok(!first.isError);assert.deepEqual(first.structuredContent.rows,[row]);
    const out=await client.callTool({name:'pcnx_patient_cohort',arguments:args}),q=out.structuredContent; assert.ok(!out.isError); assert.equal(q.patients[0].domains.admissions.records,1); assert.equal(q.patients[1].domains.admissions.records,0); assert.equal(q.patients[0].domains.coverage.records,null); assert.equal(q.sources.admissions.snapshot.sha256,b.sha256);
    assert.deepEqual((await (await post('/api/patient/cohort',args)).json()).patients,q.patients);
    const jobs=await client.callTool({name:'pcnx_jobs',arguments:{ids:[missing,id]}}); assert.ok(!jobs.isError); assert.equal(jobs.structuredContent.jobs[0].id,missing); assert.equal(jobs.structuredContent.jobs[1].state,'complete');
    for(const route of ['/api/patient/cohort','/api/data/readiness','/api/jobs/read'])assert.equal((await post(route,{},'wrong')).status,401);
    assert.equal((await post('/api/patient/cohort',{...args,patids:['123','123']})).status,400);
    assert.equal((await post('/api/data/readiness',{...req,requests:[...req.requests,...req.requests]})).status,400);
    assert.equal((await client.callTool({name:'pcnx_jobs',arguments:{ids:[id,id]}})).isError,true);
    assert.equal(app.store.count(['queued','running','waiting_sign_in']),0); assert.equal(app.store.snapshots().length,1);
  } finally { await client.close(); await app.close(); }
});
