import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {createTestServer as createServer} from './test-vault.mjs';
import { saveChartBundle } from './chart-bundle.mjs';
import { key } from './store.mjs';
import { validateDocuments } from './documents.mjs';
import {compactClient} from './proof-surface-mcp-support.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
// Dec 5 2026: the MCP half ran on the legacy toolset until 0.19.0 removed it; it now runs on the compact toolset. The four legacy
// tool names it used are sent as their compact replacements (same local requests): pcnx_patient_snapshots is pcnx_snapshots, and
// pcnx_patient_profile / _documents / _loc are pcnx_patient_chart with parts profile / documents / loc. Compact answers in one JSON
// text copy, which compactClient (proof-surface-mcp-support.mjs) parses into structuredContent so the assertions read as before.
test('activity and optional chart/component reuse work through HTTP and real MCP without browser access',async t=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-')),downloads=path.join(stateDir,'downloads');t.after(()=>rm(stateDir,{recursive:true,force:true}));await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{},run:()=>{throw Error('Unexpected browser work');}}}),c=compactClient(new Client({name:'optimization-check',version:'1'}));app.queue.paused=true;
  try {
    const identity={patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes',verified_in_chart_header:true},at=new Date().toISOString(),chartId=randomUUID(),parts=['profile','index','loc'].map(action=>({id:randomUUID(),data:{action,identity,identity_verified:true,generated_at:at,changed_clinical_records:false,...(action==='profile'?{profile:{episodes:[],coverage:{}}}:action==='index'?{entries:[],coverage:{}}:{chart_summary:{assessments:[],records:0,assessment_state:'visible_empty',requested_scope:{requested:null},coverage:{}}})},records:0,record_unit:'synthetic',actual_scope:{},coverage:{}}));
    const result=await saveChartBundle(app.store,path.join(stateDir,'private/documents'),chartId,identity,parts);app.store.save({id:chartId,filters:validateDocuments({action:'chart',patid:'123'}),state:'complete',created_at:at,finished_at:at,result});
    const id=randomUUID(),filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-14',programs:['ALL'],format:'csv'},rows=[{Program:'Synthetic Site A','Form Status':'Draft','Date of Service':'10/10/2026'},{Program:'Synthetic Site A','Form Status':'Draft','Date of Service':'10/14/2026'}],b={id,report:filters.report,filters,generated_at:at,records:2,columns:Object.keys(rows[0]),sha256:'a'.repeat(64),empty:false};
    app.store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,b.report,key(filters),at,JSON.stringify(b));rows.forEach((r,i)=>app.store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(id,i,'00123','Synthetic Site A','Draft','',null,JSON.stringify(r)));app.store.save({id,filters,state:'complete',result:{snapshot_id:id}});
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private/connection.json')},stderr:'pipe'}));
    const catalog=await c.listTools();assert.equal(catalog.tools.length,32);assert.equal(catalog.tools.find(t=>t.name==='pcnx_patient_activity').annotations.readOnlyHint,true);
    const baseJobs=app.store.jobs().length;
    const shared=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patids:['00123'],actions:['index','profile'],compact:true,max_age_minutes:60}});assert.ok(!shared.isError,JSON.stringify(shared.content));assert.equal(shared.structuredContent.coverage_encoding,'shared_by_coverage_ref');for(const a of Object.values(shared.structuredContent.patients[0].actions)){assert.equal(a.snapshots[0].coverage,undefined);assert.deepEqual(shared.structuredContent.coverage_profiles[a.snapshots[0].coverage_ref],{});}
    const singleShared=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patid:'123',action:'index',compact:true}});assert.ok(!singleShared.isError);assert.deepEqual(singleShared.structuredContent.coverage_profiles[singleShared.structuredContent.snapshots[0].coverage_ref],{});assert.equal((await c.callTool({name:'pcnx_patient_snapshots',arguments:{patids:['123'],compact:'true'}})).isError,true);
    const preflight=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patids:['00123','999'],actions:['index','profile'],max_age_minutes:60}});assert.ok(!preflight.isError,JSON.stringify(preflight.content));assert.equal(preflight.structuredContent.patients[0].actions.index.preflight.source_time_state,'within_requested_age');assert.equal(preflight.structuredContent.patients[0].actions.profile.preflight.source_hash_checked,false);assert.equal(preflight.structuredContent.patients[1].actions.index.preflight.source_time_state,'missing');
    const singlePreflight=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patid:'123',action:'index',max_age_minutes:0}});assert.ok(!singlePreflight.isError);assert.equal(singlePreflight.structuredContent.preflight.actions.index.source_time_state,'fresh_capture_requested');assert.equal((await c.callTool({name:'pcnx_patient_snapshots',arguments:{patids:['123'],max_age_minutes:-1}})).isError,true);
    const inventory=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patids:['00123','999'],actions:['index','profile']}});assert.ok(!inventory.isError,JSON.stringify(inventory.content));assert.equal(inventory.structuredContent.patients[0].actions.index.snapshots[0].snapshot_id,parts[1].id);assert.equal(inventory.structuredContent.patients[1].actions.index.records,0);
    const coverage=await c.callTool({name:'pcnx_document_coverage',arguments:{indexes:[{index_snapshot_id:parts[1].id,expected_patid:'000123'}],rows_per_index:0,document_types:['Problem List/Treatment Plan']}});assert.ok(!coverage.isError,JSON.stringify(coverage.content));assert.equal(coverage.structuredContent.results[0].source.parent_hash_verified,true);assert.equal(coverage.structuredContent.results[0].records,0);assert.equal(coverage.structuredContent.results[0].coverage.index_capture_complete,false);
    const legacyInventory=await c.callTool({name:'pcnx_patient_snapshots',arguments:{patid:'123',action:'index'}});assert.ok(!legacyInventory.isError);assert.equal(legacyInventory.structuredContent.snapshots[0].snapshot_id,parts[1].id);
    const legacyCoverage=await c.callTool({name:'pcnx_document_coverage',arguments:{index_snapshot_id:parts[1].id}});assert.ok(!legacyCoverage.isError);assert.equal(legacyCoverage.structuredContent.total_index_rows,0);
    const ids=await c.callTool({name:'pcnx_patient_ids',arguments:{patids:['00123','123'],domains:['progress-notes']}});assert.ok(!ids.isError);assert.equal(ids.structuredContent.patients.length,2);
    const delta=await c.callTool({name:'pcnx_snapshot_changes',arguments:{domain:'progress-notes',before_snapshot_id:id,after_snapshot_id:id}});assert.ok(!delta.isError);assert.equal(delta.structuredContent.totals.changed_patients,0);assert.equal(delta.structuredContent.totals.unchanged_patients,1);
    const af={...filters,report:'authorization-status'},ar={Program:'Site A','Request Status':'Approved','Authorization Level Of Care':'RBH','Auth No.':'A1','Begin Date':'10/1/2026','End Date':'10/20/2026'},ab={...b,id:'auth',report:af.report,filters:af,records:1,columns:Object.keys(ar)};
    app.store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run('auth',ab.report,key(af),at,JSON.stringify(ab));app.store.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run('auth',0,'00123','Site A','Approved',null,null,JSON.stringify(ar));
    const auth=await c.callTool({name:'pcnx_authorization_review',arguments:{patids:['00123'],as_of:'2026-10-14'}});assert.ok(!auth.isError);assert.equal(auth.structuredContent.groups[0].ends_within_window,1);assert.equal(auth.structuredContent.source.snapshot.id,'auth');
    const cited=await c.callTool({name:'pcnx_patient_data',arguments:auth.structuredContent.groups[0].example_query.arguments});assert.ok(!cited.isError);assert.deepEqual(cited.structuredContent.source_row_numbers,[1]);assert.equal(cited.structuredContent.rows[0]['Auth No.'],'A1');
    for(const name of ['pcnx_snapshot_changes','pcnx_authorization_review','pcnx_patient_ids'])assert.equal(catalog.tools.find(t=>t.name===name).annotations.readOnlyHint,true);
    for(const [tool,action] of [['pcnx_patient_chart','chart'],['pcnx_patient_profile','profile'],['pcnx_patient_documents','index'],['pcnx_patient_loc','loc']]) {
      assert.equal(catalog.tools.find(t=>t.name==='pcnx_patient_chart').inputSchema.properties.max_age_minutes.maximum,1440);
      const out=await c.callTool({name:tool,arguments:{patid:'000123',max_age_minutes:60}});assert.ok(!out.isError,JSON.stringify(out.content));assert.equal(out.structuredContent.reused,true);assert.equal(out.structuredContent.cache_hashes_verified,true);assert.equal(out.structuredContent.result.action,action);
    }
    assert.equal(app.store.jobs().length,baseJobs);
    const activity=await c.callTool({name:'pcnx_patient_activity',arguments:{patids:['00123','123'],as_of:'2026-10-14',domains:['progress-notes']}});assert.ok(!activity.isError);const r=activity.structuredContent.results['progress-notes'];assert.equal(r.groups[0].latest_date,'2026-10-14');assert.equal(r.groups[0].status,'Draft');assert.deepEqual(r.patients.map(p=>p.source_rows),[2,0]);
    assert.equal((await c.callTool({name:'pcnx_patient_profile',arguments:{snapshot_id:parts[0].id,max_age_minutes:60}})).isError,true);
    const post=(route,body,token=app.token)=>fetch(app.base+route,{method:'POST',headers:{'Content-Type':'application/json','X-PCNX-Token':token},body:JSON.stringify(body)});
    assert.equal((await post('/api/patient/activity',{},'wrong')).status,401);
    for(const route of ['/api/patient/authorization-review','/api/data/changes']){assert.equal((await post(route,{},'wrong')).status,401);assert.equal((await post(route,{})).status,400);}
    const fresh=await c.callTool({name:'pcnx_patient_profile',arguments:{patid:'123',max_age_minutes:0}});assert.ok(!fresh.isError);assert.equal(fresh.structuredContent.state,'queued');assert.equal(app.store.jobs().length,baseJobs+1);
    const same=await post('/api/patient/documents',{max_age_minutes:60,patid:'123',action:'profile'});assert.equal(same.status,202);assert.equal((await same.json()).id,fresh.structuredContent.id);
  } finally {await c.close();await app.close();}
});
