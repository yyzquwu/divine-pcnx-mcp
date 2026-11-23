import test from 'node:test';
import assert from 'node:assert/strict';
import {guard,canon,nameKey,chartIdentityMatches,validateDocuments,resolvePatient,documents} from './documents.mjs';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createServer} from './server.mjs';
import {readDocuments} from './document-store.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {verifyPrintout,openExportDialog} from './document-printout.mjs';
import {captureIndex} from './document-index.mjs';
import {chromium} from 'playwright';
import {Runner} from './report.mjs';

test('document actions reject untrusted origins and preserve numeric patient identity',()=>{
 for(const url of ['http://lasapcpcnx.netsmartcloud.com/#/home','https://lasapcpcnx.netsmartcloud.com.evil.test/','https://other.example/','about:blank'])assert.throws(()=>guard({url:()=>url}),/approved PCNX origin/);
 assert.doesNotThrow(()=>guard({url:()=> 'https://lasapcpcnx.netsmartcloud.com/#/home'}));
 assert.equal(canon('000123456'),'123456');assert.notEqual(canon('000111222'),canon('000211222'));
});
test('only unique exact IDs/full names resolve; name mismatches and duplicate names require selection',()=>{
 const a={patid:'123',name:'ALPHA EXAMPLE'},b={patid:'124',name:'ALPHA EXAMPLE'};
 assert.equal(resolvePatient([a],{query:'EXAMPLE,ALPHA'}),a);
 assert.equal(resolvePatient([a,b],{query:'ALPHA EXAMPLE'}),null);
 assert.equal(resolvePatient([a],{query:'Alpha'}),null);
 assert.equal(resolvePatient([a,b],{patid:'000123',expected_name:'Example, Alpha'}),a);
 assert.equal(resolvePatient([a],{patid:'123',expected_name:'Wrong Person'}),null);
});
test('an unexpected open form is preserved without discard, navigation or closing',async()=>{
 let touched=false;const r={page:{isClosed:()=>false,url:()=> 'https://lasapcpcnx.netsmartcloud.com/#/form/existing',getByRole:()=>({isVisible:async()=>true}),locator:()=>({count:async()=>0})},guardReportForm:Runner.prototype.guardReportForm,open:async()=>{touched=true;},close:async()=>{touched=true;}};
 await assert.rejects(documents(r,{action:'lookup',query:'123'},'x','unused',()=>{}),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(touched,false);
});
test('PCNX search suffix omission requires exact ID and full expected chart name',()=>{
 const hit={patid:'123',name:'ALPHA EXAMPLE'},v={patid:'123',expected_name:'EXAMPLE,ALPHA JR'};
 assert.equal(nameKey('EXAMPLE,ALPHA JR'),nameKey('ALPHA EXAMPLE JR'));
 assert.equal(nameKey('EXAMPLE,ALPHA SR.'),nameKey('ALPHA EXAMPLE SR'));
 assert.equal(resolvePatient([hit],v),hit);
 assert.equal(resolvePatient([hit],{query:'EXAMPLE,ALPHA JR'}),null);
 assert.equal(resolvePatient([hit,hit],v),null);
 assert.equal(resolvePatient([{...hit,name:'ALPHA EXAMPLE SR'}],v),null);
 assert.equal(chartIdentityMatches('ALPHA EXAMPLE JR (000123)',hit,v),true);
 for(const header of ['ALPHA EXAMPLE SR (000123)','ALPHA EXAMPLE (000123)','ALPHA OTHER JR (000123)','ALPHA EXAMPLE JR (000124)','ALPHA EXAMPLE JR (000123) / OTHER EXAMPLE ( 000999 )','ALPHA EXAMPLE JR (000123) / OTHER EXAMPLE ID #: 000999'])assert.equal(chartIdentityMatches(header,hit,v),false);
 assert.equal(chartIdentityMatches('ALPHA EXAMPLE JR (000123)',hit,{patid:'123'}),false);
 assert.equal(chartIdentityMatches('ALPHA EXAMPLE (000123)',hit,{patid:'123',expected_name:'EXAMPLE,ALPHA'}),true);
});
test('export retries one ignored click and rejects a persistently missing format dialog',async()=>{
 let clicks=0;const frame={getByRole:()=>({click:async()=>{clicks++;}}),locator:()=>({waitFor:async()=>{if(clicks<2)throw Error('Not visible yet');}})};await openExportDialog(frame);assert.equal(clicks,2);clicks=0;frame.locator=()=>({waitFor:async()=>{throw Error('Not visible');}});await assert.rejects(openExportDialog(frame),e=>e.code==='EXPORT_DIALOG_UNAVAILABLE');assert.equal(clicks,2);
});
test('printout acceptance checks source patient, name, provider, parameters and clinical service date independently',()=>{
 const v={form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-08'},identity={patid:'123',name:'ALPHA EXAMPLE'},text='PROGRESS NOTE PRINTOUT\nParameters Selected: Patient: EXAMPLE,ALPHA (123), Date Range: 7/8/2026 - 7/8/2026\nProvider: DIVINE HEALTHCARE SERVICES, INC.\nPatient Name (PATID):\nDOB:\nEXAMPLE,ALPHA (123)\nDate of Service: 07/08/2026';
 assert.equal(verifyPrintout([{text}],v,identity).identity_ok,true);assert.equal(verifyPrintout([{text}],v,identity).dates_ok,true);
 assert.equal(verifyPrintout([{text:text.replaceAll('(123)','(124)')}],v,identity).identity_ok,false);
 assert.equal(verifyPrintout([{text:text.replaceAll('EXAMPLE,ALPHA','OTHER,PERSON')}],v,identity).identity_ok,false);
 assert.equal(verifyPrintout([{text:text.replace('Date of Service: 07/08/2026','Date of Service: 07/09/2026')}],v,identity).dates_ok,false);
 assert.equal(verifyPrintout([{text:text.replace('DIVINE HEALTHCARE SERVICES, INC.','OTHER PROVIDER')}],v,identity).identity_ok,false);
 assert.equal(verifyPrintout([{text:'No Data Found for Selected Parameters'}],v,identity).identity_ok,false);
});
test('All Doc grid pagination captures accessible cells and preserves incomplete source layouts',async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage();
 const cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
 const html=`<a href="#" aria-label="Client Name">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode"><option selected>All Episodes</option></select><main><div id="tabs"></div><div id="panel" role="tabpanel"></div></main><script>
 const cats=${JSON.stringify(cats)};let cat=cats[0],page=0;const data={'Patient Information':[['A','1','07/01/2026','10 AM','Clerk','Draft'],['B','1','07/02/2026','10 AM','Clerk','Final'],['C','1','07/03/2026','10 AM','Clerk','Final']],'Historical Forms':[['Historical note','1','01/01/2020','10 AM','Clerk','Final']],'Clinical Documentation':[['Unexpected','extra','column','layout','is','retained','here']]};
 tabs.innerHTML=cats.map(c=>'<button role="tab" onclick="cat=this.textContent;page=0;render()">'+c+'</button>').join('');
 function render(){const rows=data[cat]||[];panel.setAttribute('aria-label',cat);panel.innerHTML='<div role="table">'+rows.slice(page*2,page*2+2).map(r=>'<div role="row">'+r.map(c=>'<div role="cell">'+c+'</div>').join('')+'</div>').join('')+'</div><span>'+Math.min(page*2+2,rows.length)+' of '+rows.length+' rows</span><button onclick="page=0;render()">Clear Filters</button><button aria-label="Go to first page" '+(page===0?'disabled':'')+' onclick="page=0;render()">First</button><button aria-label="Go to next page" '+((page+1)*2>=rows.length?'disabled':'')+' onclick="setTimeout(()=>{page++;render()},200)">Next</button>';};render();</script>`;
 try{await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');const d=await captureIndex(p,{patid:'123',name:'ALPHA EXAMPLE',episode_scope:'All Episodes'},'fixture',()=>{});assert.equal(d.entries.length,4);assert.equal(d.sections[0].captured_pages,2);assert.equal(d.sections[0].count_verified,true);assert.equal(d.entries[3].historical,true);assert.equal(d.sections[4].rejected_rows.length,1);assert.equal(d.coverage.all_visible_category_pages_captured,false);}finally{await browser.close();}
});
test('MCP document jobs serialize, page saved evidence, retain exact hashes on restart, and reject tampering',async()=>{
 const root=path.dirname(fileURLToPath(import.meta.url)),stateDir=await mkdtemp(path.join(os.tmpdir(),'pcnx-doc-test-')),dir=path.join(stateDir,'private','documents');
 const runner={status:async()=>({state:'ready'}),close:async()=>{}};let app=await createServer({port:0,stateDir,runner}),active=0,peak=0;
 await mkdir(dir,{recursive:true});
 app.queue.documents=async(v,id)=>{
  peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,15));active--;
  const identity={patid:'123',name:'Alpha Example',header:'Alpha Example (000123)',episode_scope:'All Episodes',verified_in_chart_header:true},category='Clinical Documentation';
  const entries=['Draft','Final'].map((status,i)=>{
   const cells=['Fictional note','1','07/08/2026','10 AM','Synthetic Author',status];
   return {document_id:id+':'+(i+1),category,document_type:cells[0],status,source:{cells},metadata_fingerprint:createHash('sha256').update(JSON.stringify([category,cells])).digest('hex')};
  });
  const d={action:v.action,identity,identity_verified:true,generated_at:new Date().toISOString(),coverage:{longitudinal_completeness:false},...(v.action==='index'?{entries}:{})},b=JSON.stringify(d),source_file=path.join(dir,id+'.json');
  await writeFile(source_file,b);return {source_file,sha256:createHash('sha256').update(b).digest('hex')};
 };
 const c=new Client({name:'documents-test',version:'1'});
 try{
  await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp.mjs')],env:{...process.env,PCNX_TOOLSET:'legacy',PCNX_CONNECTION_FILE:path.join(stateDir,'private','connection.json')},stderr:'pipe'}));
  const call=async(name,args)=>{const r=await c.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return r.structuredContent;};
  const a=await call('pcnx_patient_documents',{name:'Alpha Example'}),b=await call('pcnx_document',{patid:'123',kind:'progress-note',start_date:'2026-07-08',end_date:'2026-07-08'});
  assert.equal((await app.queue.wait(a.id)).state,'complete');assert.equal((await app.queue.wait(b.id)).state,'complete');assert.equal(peak,1);
  const q=await call('pcnx_patient_documents',{snapshot_id:a.id,limit:1});assert.equal(q.rows[0].status,'Draft');assert.equal(q.next_offset,1);
  assert.equal((await call('pcnx_patient_documents',{snapshot_id:a.id,limit:1,offset:1})).rows[0].status,'Final');
  for(const v of [{snapshot_id:'../../x'},{snapshot_id:a.id,limit:101},{snapshot_id:a.id,offset:-1},{snapshot_id:a.id,sql:'SELECT 1'}])await assert.rejects(readDocuments(app.store,dir,v));
  await c.close();await app.close();app=await createServer({port:0,stateDir,runner});assert.deepEqual(await readDocuments(app.store,dir,{snapshot_id:a.id,limit:1}),q);
  const f=path.join(dir,a.id+'.json'),bytes=await readFile(f);await writeFile(f,Buffer.concat([bytes,Buffer.from(' ')]));await assert.rejects(readDocuments(app.store,dir,{snapshot_id:a.id}),e=>e.code==='SOURCE_CHANGED');
 }finally{await c.close();await app.close();}
});
test('document requests are narrowly validated before entering the queue',()=>{
 assert.equal(validateDocuments({action:'lookup',query:'320901'}).report,'patient-documents');
 for(const v of [null,[],{action:'delete'},{action:'lookup',query:''},{action:'index',patid:'1|2'},{action:'discover',form:'Patient Medications'},{action:'discover',patid:'.*'},{action:'discover',url:'https://other.example'}])assert.throws(()=>validateDocuments(v));
});
