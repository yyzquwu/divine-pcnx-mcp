import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createTestServer as createServer} from './test-vault.mjs';
import {validateDocuments} from './documents.mjs';

test('batch request bounds and selectors are validated before queue submission',()=>{
 const id=randomUUID(),v={action:'documents',index_snapshot_id:id,document_ids:[id+':1',id+':2']};assert.equal(validateDocuments(v).action,'documents');
 for(const bad of [{...v,document_ids:[]},{...v,document_ids:[id+':1',id+':1']},{...v,document_ids:Array.from({length:6},(_,i)=>id+':'+i)},{...v,document_ids:[randomUUID()+':1']},{...v,patid:'123'},{...v,document_ids:['../x']},{...v,document_ids:[null]}])assert.throws(()=>validateDocuments(bad));
});

// Dec 5 2026: ran on the legacy toolset until 0.19.0 removed it; now the compact toolset (same tool name and arguments, one JSON text copy).
test('MCP batch roundtrip retains partial state, pages its manifest, and rejects mixed selectors',async t=>{
 const root=path.dirname(fileURLToPath(import.meta.url)),stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-batch-mcp-')),dir=path.join(stateDir,'private','documents'),app=await createServer({port:0,stateDir,runner:{status:async()=>({state:'ready'}),close:async()=>{}}}),c=new Client({name:'batch-test',version:'1'}),id=randomUUID();
 t.after(async()=>{await c.close();await app.close();await rm(stateDir,{recursive:true,force:true});});await mkdir(dir,{recursive:true});
 app.queue.documents=async(v,jobId)=>{
  assert.equal(v.action,'documents');assert.deepEqual(v.document_ids,[id+':1',id+':2']);
  const data={action:'documents',identity:{patid:'123',name:'SYNTHETIC PERSON'},identity_verified:true,index_snapshot_id:id,parent_sha256:'a'.repeat(64),batch_status:'partial',stop_error:{code:'DOCUMENT_PREVIEW_EMPTY',phase:'capture',document_id:id+':2'},counts:{requested:2,captured:1,failed:1,not_attempted:0},items:[{document_id:id+':1',state:'preview_captured',snapshot_id:randomUUID(),sha256:'b'.repeat(64)},{document_id:id+':2',state:'failed',snapshot_id:randomUUID(),failure_code:'DOCUMENT_PREVIEW_EMPTY'}]},b=JSON.stringify(data),source_file=path.join(dir,jobId+'.json');await writeFile(source_file,b);return {action:'documents',identity:data.identity,source_file,sha256:createHash('sha256').update(b).digest('hex')};
 };
 await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'compact',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'}));
 const call=async(args)=>{const r=await c.callTool({name:'pcnx_document_batch',arguments:args});assert(!r.isError);return JSON.parse(r.content[0].text);};
 const job=await call({index_snapshot_id:id,document_ids:[id+':1',id+':2']});assert.equal((await app.queue.wait(job.id)).state,'complete');
 const a=await call({snapshot_id:job.id,limit:1});assert.equal(a.records,2);assert.equal(a.next_offset,1);assert.equal(a.source.batch_status,'partial');assert.equal(a.source.items,undefined);assert.equal(a.rows[0].state,'preview_captured');
 const b=await call({snapshot_id:job.id,limit:1,offset:1});assert.equal(b.rows[0].failure_code,'DOCUMENT_PREVIEW_EMPTY');assert.equal(b.next_offset,null);
 for(const extra of [{document_ids:[id+':1']},{index_snapshot_id:id}])assert.equal((await c.callTool({name:'pcnx_document_batch',arguments:{snapshot_id:job.id,...extra}})).isError,true);
 assert.equal((await c.callTool({name:'pcnx_document_detail',arguments:{snapshot_id:job.id}})).isError,true);
});
