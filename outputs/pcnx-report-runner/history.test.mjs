import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {medCols,dxCols,entries} from './history.mjs';
import {inspectCsv} from './csv.mjs';
import {reportById} from './catalog.mjs';
import {provider,validate,headerMatches} from './report.mjs';
import {createTestServer as createServer} from './test-vault.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const root=path.dirname(fileURLToPath(import.meta.url));
const f=report=>({report,start_date:'2000-01-01',end_date:'2026-09-30',programs:['ALL'],format:'csv',...(report==='diagnosis-history'?{date_basis:'diagnosis-date'}:{})});
const csv=(report,rr,omit=false)=>[[reportById(report).form,'Date: Diagnosis Date, Date Range: 01/01/2000 to 09/30/2026'],report==='medication-history'?medCols:dxCols,...rr.map(r=>report==='diagnosis-history'&&omit?r.filter((_,i)=>i!==12):r)].map(r=>r.map(s=>'"'+String(s??'').replaceAll('"','""')+'"').join(',')).join('\r\n');
const dx=dxCols.map(k=>({'Provider':provider,'Client Name (PATID)':'Fictional, A (00123)','Record ID':'987','Diagnosis Date':'6/1/2026','ICD-10 Code':'F11.20','Diagnosis Description':'Fictional description','Status':'Active','Diagnosing Practitioner':'Fictional Doctor','Submitted By':'Fictional Clerk','Diagnosis Entry Date':'7/3/2026','Dx Form Submission Date':'7/4/2026'})[k]||'');
const med=medCols.map(k=>({'Patient ID':'00123',Program:'Site A','Medication Review Date':'7/1/2026','Medication Name 1':'Fictional Drug','Medication 1 Start Date':'6/1/2026','Medication 1 Route':'Oral','Medication 1 Status':'Active','Medication Name 6':'Fictional Drug','Symptoms being treated':'Source symptoms','Form Status':'Final'})[k]||'');
test('history schema adapter preserves 18-column and known 17-column diagnosis layouts without shifted dates',()=>{
 for(const omit of [false,true]){
  const c=inspectCsv(Buffer.from(csv('diagnosis-history',[dx],omit)),reportById('diagnosis-history'));
  assert.equal(c.records,1);assert.equal(c.dataRows[0][13],'Fictional Clerk');assert.equal(c.dataRows[0][16],'7/3/2026');assert.equal(c.dataRows[0][17],'7/4/2026');assert.equal(c.dataRows[0][12],omit?null:'Fictional Doctor');
 }
 for(const rr of [dx.slice(0,16),[...dx,'extra'],dx.map((s,i)=>i===1?'Invalid ID':s)])assert.throws(()=>inspectCsv(Buffer.from(csv('diagnosis-history',[rr])),reportById('diagnosis-history')));
 assert.throws(()=>inspectCsv(Buffer.from(csv('diagnosis-history',[dx])+'\r\n"No Data Found"'),reportById('diagnosis-history')));
 assert.throws(()=>inspectCsv(Buffer.from(csv('diagnosis-history',[])+'\r\n"Page -1 of 1","Confidential"'),reportById('diagnosis-history')),/Completeness is unverified/);
});
test('six medication slots, shared symptoms, null route and early starts retain their distinct meanings',()=>{
 const c=inspectCsv(Buffer.from(csv('medication-history',[med])),reportById('medication-history'));
 const ee=entries('medication-history',Object.fromEntries(medCols.map((k,i)=>[k,c.dataRows[0][i]])),0);
 assert.equal(ee.length,2);assert.deepEqual(ee.map(e=>e.slot),[1,6]);assert.equal(ee[0].start_date,'2026-06-01');assert.equal(ee[0].review_date,'2026-07-01');assert.equal(ee[1].route,null);assert.match(ee[1].symptoms_scope,/not drug-specific/);
 assert.throws(()=>inspectCsv(Buffer.from(csv('medication-history',[med.slice(0,65)])),reportById('medication-history')));
});
test('diagnosis date basis is mandatory and source aliases cannot accept the other date basis',()=>{
 assert.equal(validate(f('diagnosis-history')).date_basis,'diagnosis-date');
 assert.throws(()=>validate({...f('diagnosis-history'),date_basis:undefined}));
 assert.throws(()=>validate({...f('diagnosis-history'),programs:['DIVI 1200 Walnut Ave']}));
 assert.equal(headerMatches('Diagnosis Date, 01/01/2000 to 09/30/2026',f('diagnosis-history')),true);
 assert.equal(headerMatches('Data Entry Date, 01/01/2000 to 09/30/2026',f('diagnosis-history')),false);
 assert.equal(headerMatches('Submission Date, 01/01/2000 to 09/30/2026',{...f('diagnosis-history'),date_basis:'diagnosis-entry'}),true);
 assert.equal(headerMatches('Diagnosis Date, 01/01/2000 to 09/30/2026',{...f('diagnosis-history'),date_basis:'diagnosis-entry'}),false);
});
// Dec 5 2026: ran on the legacy toolset until 0.19.0 removed it; now the compact toolset: pcnx_refresh is pcnx_report mode refresh
// and pcnx_medications / pcnx_diagnoses are pcnx_query domain medications / diagnoses (same local requests), one JSON text copy.
test('history API/MCP refresh, narrow queries, empty source, atomic failure and restart preserve source rows and hashes',async t=>{
 const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),downloads=path.join(stateDir,'downloads');t.after(()=>rm(stateDir,{recursive:true,force:true}));await mkdir(downloads);
 let calls=0,active=0,peak=0,bad=false,empty=false;
 const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async(v,id)=>{
  calls++;peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,15));active--;
  const text=empty?csv(v.report,[]).replace('\r\n','\r\n"No Data Found for Selected Parameters"\r\n'):csv(v.report,[v.report==='medication-history'?med:dx],v.report==='diagnosis-history');
  const name=id+'.csv',result={name,format:'csv',records:empty?0:1};
  await writeFile(path.join(downloads,name),text);await writeFile(path.join(downloads,name+'.json'),JSON.stringify({...v,...result,provider,generated_at:new Date().toISOString(),date_basis:bad?'wrong':reportById(v.report).date_bases?.[v.date_basis]||reportById(v.report).date_basis,warnings:[]}));return result;
 }};
 let app=await createServer({port:0,stateDir,downloads,runner});const client=new Client({name:'history-test',version:'1'});
 try{
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'}));
  const call=async(name,args={})=>{const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text);};
  const a=await call('pcnx_report',{mode:'refresh',...f('medication-history'),format:undefined,max_age_minutes:0}),b=await call('pcnx_report',{mode:'refresh',...f('diagnosis-history'),format:undefined,max_age_minutes:0});
  assert.equal((await app.queue.wait(a.id)).state,'complete');assert.equal((await app.queue.wait(b.id)).state,'complete');assert.equal(peak,1);
  const mq=await call('pcnx_query',{domain:'medications',name:'Fictional Drug'}),dq=await call('pcnx_query',{domain:'diagnoses',patid:'00123',code:'F11.20',date_field:'diagnosis_date',date_to:'2026-06-30'});
  assert.equal(mq.records,2);assert.equal(mq.unique_clients,1);assert.equal(mq.source_rows,1);assert.equal(dq.records,1);assert.equal(dq.rows[0].source['Submitted By'],'Fictional Clerk');assert.equal(dq.rows[0].practitioner,null);
  assert.equal((await call('pcnx_query',{domain:'medications',limit:1})).next_offset,1);assert.equal((await call('pcnx_query',{domain:'diagnoses',patid:"' OR 1=1 --"})).records,0);
  for(const v of [1,[],{sql:'SELECT 1'},{date_from:'2026-01-01'},{date_field:'made-up'},{date_field:'diagnosis_date',date_to:'2026-02-30'},{site:'Site A'},{limit:501}])assert.throws(()=>app.store.history('diagnosis-history',v));
  bad=true;const j=app.queue.submit(f('diagnosis-history'));assert.equal((await app.queue.wait(j.id)).state,'failed');assert.equal(app.store.history('diagnosis-history').snapshot.id,b.id);bad=false;
  await client.close();await app.close();app=await createServer({port:0,stateDir,downloads,runner});
  assert.deepEqual(app.store.history('medication-history').rows,mq.rows);assert.equal(app.store.history('diagnosis-history').snapshot.sha256,dq.snapshot.sha256);
  empty=true;const z=app.queue.submit(f('medication-history'));assert.equal((await app.queue.wait(z.id)).state,'complete');assert.equal(app.store.history('medication-history').records,0);assert.equal(app.store.history('medication-history').snapshot.empty,true);
 }finally{await client.close();await app.close();}
});

test('long history timeouts fail once while existing census retains its bounded retry',async t=>{
 const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-'));t.after(()=>rm(stateDir,{recursive:true,force:true}));let n=0;
 const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async()=>{n++;const e=new Error('Fictional timeout');e.code='PCNX_TIMEOUT';throw e;}};
 const app=await createServer({port:0,stateDir,runner});
 try{
  const h=app.queue.submit(f('diagnosis-history'));assert.equal((await app.queue.wait(h.id)).attempts,1);assert.equal(n,1);
  const c=app.queue.submit({...f('medication-history'),report:'census'});assert.equal((await app.queue.wait(c.id)).attempts,2);assert.equal(n,3);
 }finally{await app.close();}
});
