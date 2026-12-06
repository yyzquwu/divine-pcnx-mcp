import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {createTestServer as createServer} from './test-vault.mjs';
import { Runner, origin } from './report.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const filters = { report: 'census', start_date: '2000-01-01', end_date: '2026-10-01', programs: ['ALL'], format: 'csv' };

test('old export metadata stays available beyond 100 snapshots through HTTP and MCP', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}}});
  const c = new Client({name:'efficiency-check',version:'1'}), ids = [];
  try {
    for (let i = 0; i < 102; i++) {
      const id = randomUUID(), at = new Date().toISOString(), b = {id,report:'census',filters,generated_at:at,source_file:path.join(downloads,id+'.csv'),sha256:'a'.repeat(64)};
      ids.push(id);
      app.store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,'census',JSON.stringify(filters),at,JSON.stringify(b));
      app.store.save({id,filters,state:'complete',result:{name:id+'.csv',snapshot_id:id},download_url:`/api/jobs/${id}/download`});
    }
    assert.equal(app.store.snapshots().some(b=>b.id===ids[0]),false);
    const headers = {'X-PCNX-Token':app.token};
    const r = await fetch(`${app.base}/api/jobs/${ids[0]}/export`,{headers}), d = await r.json();
    assert.equal(r.status,200); assert.equal(d.source.id,ids[0]); assert.equal(d.file,path.join(downloads,ids[0]+'.csv')); assert.equal(d.source.sha256,'a'.repeat(64));
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'}));
    // Dec 5 2026: legacy pcnx_export (removed in 0.19.0) is compact pcnx_job output file: the same GET /api/jobs/<id>/export.
    const out = await c.callTool({name:'pcnx_job',arguments:{job_id:ids[0],output:'file'}}), outData = JSON.parse(out.content[0].text);
    assert.equal(out.isError,undefined); assert.equal(outData.file,d.file); assert.equal(outData.source.id,ids[0]);
    app.queue.paused=true;
    const j=app.queue.submit({...filters,end_date:'2026-10-02'});
    const pending=await fetch(`${app.base}/api/jobs/${j.id}/export`,{headers}); assert.equal(pending.status,409); assert.equal((await pending.json()).code,'NOT_READY');
    const json={id:randomUUID(),filters:{report:'patient-documents',programs:['ALL'],format:'json'},state:'complete'}; app.store.save(json);
    const noFile=await fetch(`${app.base}/api/jobs/${json.id}/export`,{headers}); assert.equal(noFile.status,400); assert.equal((await noFile.json()).code,'NOT_DOWNLOAD');
    // Queue/status operations must not deserialize the entire completed history.
    app.store.jobs=()=>{throw new Error('unbounded history scan');};
    assert.equal(app.queue.submit({...filters,end_date:'2026-10-02'}).id,j.id);
    assert.equal((await (await fetch(app.base+'/api/status',{headers})).json()).queued,1);
    await assert.rejects(app.queue.wait(randomUUID()),e=>e.code==='NOT_FOUND');
    app.queue.closing=true; assert.throws(()=>app.queue.submit(filters),e=>e.code==='STOPPING');
  } finally {await c.close();await app.close();}
});

test('report preflight preserves unknown open forms before login, navigation or close', async () => {
  for (const url of [origin+'/#/form/clinical',origin+'/#/home']) {
    const r = new Runner('unused'); let touched=false;
    r.page={url:()=>url,isClosed:()=>false,getByRole:()=>({isVisible:async()=>true}),locator:()=>({count:async()=>0})};
    r.canAutoSignIn=r.open=r.close=async()=>{touched=true;};
    await assert.rejects(r.run(filters,'unused',()=>{}),e=>e.code==='UNEXPECTED_OPEN_FORM'); assert.equal(touched,false);
  }
});

test('report preflight permits Home and recognized report controls, rejects ambiguous controls', async () => {
  const r=new Runner('unused'); let n=1,all=1;
  r.page={url:()=>origin+'/#/form/report',isClosed:()=>false,getByRole:()=>({isVisible:async()=>true}),locator:s=>({count:async()=>s.includes('id^=')?all:n})};
  await r.guardReportForm(); n=2; await assert.rejects(r.guardReportForm(),e=>e.code==='UNEXPECTED_OPEN_FORM');
  n=1;all=2;await assert.rejects(r.guardReportForm(),e=>e.code==='UNEXPECTED_OPEN_FORM');
  r.page={url:()=>origin+'/#/home',isClosed:()=>false,getByRole:()=>({isVisible:async()=>false})}; await r.guardReportForm();
});
