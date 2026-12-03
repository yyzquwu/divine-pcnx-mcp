import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {browserLease} from './browser-fixture.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {buildServer} from './mcp-server.mjs';
import {createServer} from './server.mjs';
import {documents,validateDocuments} from './documents.mjs';
import {readDocuments} from './document-store.mjs';
import {parallelRead} from './browser-workers.mjs';
import {Runner,origin} from './report.mjs';
import {sageDob,validateSageRequest,parseSageGrid,sageIdentityMatch,captureSageSearch} from './sage-client-search.mjs';

const request={action:'sage_lookup',last_name:'Example',first_name:'Alpha',dob:'2000-01-02'};
const headers=['Info','Score','Name','ID','Date Of Birth','Social Security Number'];
const row=(id='000123',dob='01/02/2000',name='EXAMPLE,ALPHA')=>['Info','100',name,id,dob,'synthetic secret not retained'];
const candidate=(id='000123',dob='01/02/2000',name='EXAMPLE,ALPHA')=>parseSageGrid(headers,[row(id,dob,name)])[0];

test('Sage lookup rejects malformed requests and clinical/write selectors before queueing',()=>{
 assert.deepEqual(validateSageRequest(request),request);
 assert.equal(validateDocuments(request).report,'patient-documents');
 assert.equal(parallelRead(validateDocuments(request)),false,'Sage form ownership is exclusive');
 for(const v of [null,[],{}, {...request,action:'admit'}, {...request,last_name:''},{...request,last_name:'Example\nInjected'},{...request,dob:'2000-02-30'},{...request,dob:'01/02/2000'}, {...request,patid:'123'}, {...request,select:true},{...request,form:'Admission'}, {...request,save:true}])assert.throws(()=>validateDocuments(v));
 for(const [s,d]of [['01/02/2000','2000-01-02'],['2000-01-02','2000-01-02'],['2/30/2000',null],['2/29/2000','2000-02-29'],['',null]])assert.equal(sageDob(s),d);
});
test('Sage grid reads only name, exact source ID and DOB and rejects shifted/unknown columns',()=>{
 assert.deepEqual(candidate(),{name:'EXAMPLE,ALPHA',source_patid:'000123',patid:'123',dob:'2000-01-02',source_dob:'01/02/2000'});
 assert.ok(!JSON.stringify(candidate()).includes('secret'));
 assert.deepEqual(parseSageGrid(headers,[['No records found']]),[]);
 for(const [hs,rs]of [[['Name','ID'],[row()]],[['Name','ID','ID','Date Of Birth'],[row()]],[headers,[['shifted']]],[headers,[row('0')]],[headers,[row('123|456')]]])assert.throws(()=>parseSageGrid(hs,rs));
});
test('Sage identity classification never chooses between duplicates or conflicting DOBs',()=>{
 const hit=candidate();assert.equal(sageIdentityMatch(request,[hit],true).status,'unique_name_dob_match');
 assert.equal(sageIdentityMatch(request,[hit],true).source_patid,'000123');
 for(const [q,rows,complete,status]of [
  [request,[hit,candidate('456')],true,'ambiguous_ids'],
  [request,[hit,candidate('123','01/03/2000')],true,'identity_conflict'],
  [request,[candidate('123','01/03/2000')],true,'no_exact_match'],
  [request,[candidate('123','01/02/2000','EXAMPLE,BETA')],true,'no_exact_match'],
  [{action:'sage_lookup',last_name:'Example',first_name:'Alpha'},[hit],true,'missing_identifiers'],
  [request,[hit],false,'incomplete_search'],[request,[],true,'no_exact_match']]){
   const result=sageIdentityMatch(q,rows,complete);assert.equal(result.status,status);assert.equal(result.source_patid,undefined);assert.equal(result.clinical_identity_verified,false);
  }
});

function fixtureHtml(pages,{readOnly=true,badHeaders=false,clipped=false}={}){
 return `<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button><main></main><script>
 const pages=${JSON.stringify(pages)},badHeaders=${JSON.stringify(badHeaders)},clipped=${JSON.stringify(clipped)};let index=0;window.writes=0;window.rowSelections=0;
 const main=document.querySelector('main');
 function home(){main.innerHTML='<label>What can I help you find?<input id="homeSearch"></label><table><tbody id="forms"></tbody></table>';homeSearch.oninput=()=>{forms.innerHTML='<tr><td><button>Undock Admission (Outpatient)</button></td><td>Admission (Outpatient)</td></tr>';forms.querySelectorAll('td')[1].onclick=()=>{openSearch();const grid=document.querySelector('#grid'),box=document.createElement('div');box.className='p-virtualscroller';box.style='height:150px;overflow:auto';grid.before(box);box.append(grid);document.querySelector('#grid thead').innerHTML='';if(clipped)box.insertAdjacentHTML('beforeend','<div style="height:2000px"></div>');};};}
 function render(){const hs=${JSON.stringify(headers)};if(badHeaders)hs[3]='Unknown ID';document.querySelector('#grid thead').innerHTML='<tr>'+hs.map(s=>'<th>'+s+'</th>').join('')+'</tr>';document.querySelector('#grid tbody').innerHTML=(pages[index]?.length?pages[index].map(r=>'<tr>'+r.map(s=>'<td>'+s+'</td>').join('')+'</tr>').join(''):'<tr><td colspan="6">No records found</td></tr>');for(const r of document.querySelectorAll('#grid tbody tr'))r.onclick=()=>{window.rowSelections++;fetch('/write',{method:'POST'});};document.querySelector('#pager').innerHTML=pages.length>1?'<div class="p-paginator"><button class="p-paginator-next" '+(index===pages.length-1?'disabled':'')+'>Next Page</button></div>':'';const next=document.querySelector('.p-paginator-next');if(next)next.onclick=()=>{index++;render();};}
 function openSearch(){main.innerHTML='<h4>Opening: Admission (Outpatient) ${readOnly?'[Read-only]':''}</h4><h4>Client Search</h4><label>Last Name<input id="last"></label><label>First Name<input id="first"></label><label>Date of Birth<input id="dob"></label><button id="nx-admission-search-search">Search</button><table id="grid"><thead></thead><tbody><tr><td colspan="6"></td></tr></tbody></table><div id="pager"></div><button id="newClient">New Client</button><button id="nx-admission-search-cancel">Cancel</button>';document.querySelector('#grid thead').innerHTML='<tr>'+${JSON.stringify(headers)}.map(s=>'<th>'+s+'</th>').join('')+'</tr>';document.querySelector('#nx-admission-search-search').onclick=async()=>{const response=await fetch('/clientSearch',{method:'POST',body:JSON.stringify({last_name:last.value,first_name:first.value,dob:dob.value})});await response.json();index=0;render();};document.querySelector('#newClient').onclick=()=>{window.writes++;fetch('/write',{method:'POST'});};document.querySelector('#nx-admission-search-cancel').onclick=home;}
 home();</script>`;
}
async function browserFixture(t,pages,options={}){
 const browser=await browserLease({channel:'chrome',headless:true});t.after(()=>browser.close());const ctx=await browser.newContext(),p=await ctx.newPage();let searchRequests=0,writes=0;
 await ctx.route('**/*',route=>{
  const u=new URL(route.request().url());if(u.pathname==='/write'){writes++;return route.fulfill({status:500,body:'forbidden'});}
  if(u.pathname==='/clientSearch'){searchRequests++;return route.fulfill({status:options.httpError?503:200,contentType:'application/json',body:'{"done":true}'});}
  return route.fulfill({contentType:'text/html',body:fixtureHtml(pages,options)});
 });await p.goto(origin+'/#/home');return {p,counts:()=>({searchRequests,writes})};
}
test('read-only Admission lookup captures multiple pages and never selects, creates, admits or saves',async t=>{
 const f=await browserFixture(t,[[row()],[row('000456')]]),data=await captureSageSearch(f.p,request);
 assert.equal(data.method,'Admission (Outpatient) > Client Search');assert.equal(data.candidates.length,2);assert.equal(data.identity_match.status,'ambiguous_ids');assert.equal(data.coverage.captured_pages,2);
 assert.deepEqual(f.counts(),{searchRequests:1,writes:0});assert.equal(await f.p.evaluate(()=>window.rowSelections),0);assert.equal(await f.p.getByRole('textbox',{name:'What can I help you find?',exact:true}).isVisible(),true);
 assert.ok(!JSON.stringify(data).includes('synthetic secret'));assert.equal(data.changed_clinical_records,false);
});
for(const [label,options,code]of [['writable Admission',{readOnly:false},'SAGE_SEARCH_SURFACE_CHANGED'],['unknown grid',{badHeaders:true},'SAGE_GRID_CHANGED'],['failed search response',{httpError:true},'SAGE_SEARCH_RESPONSE_FAILED'],['clipped virtual results',{clipped:true},'SAGE_GRID_INCOMPLETE']])test(`Sage lookup fails closed on ${label}`,async t=>{
 const f=await browserFixture(t,[[row()]],options);await assert.rejects(captureSageSearch(f.p,request),e=>e.code===code);assert.equal(f.counts().writes,0);assert.equal(await f.p.evaluate(()=>window.rowSelections),0);
});
test('missing DOB can discover candidates but never returns a verified ID',async t=>{
 const f=await browserFixture(t,[[row()]]),data=await captureSageSearch(f.p,{action:'sage_lookup',last_name:'Example',first_name:'Alpha'});
 assert.equal(data.identity_match.status,'missing_identifiers');assert.equal(data.identity_match.source_patid,undefined);assert.equal(f.counts().writes,0);
});
for(const [q,name,status,criteria]of [
 [{...request,last_name:'Sanchez Sermeno',first_name:'Joe'},'JOE SANCHEZ SERMENO','ambiguous_ids',{last_name:'Sanchez',first_name:'Joe',dob:request.dob}],
 [{...request,first_name:'Alpha Middle'},'ALPHA MIDDLE EXAMPLE','ambiguous_ids',{last_name:'Example',first_name:'Alpha',dob:request.dob}]
])test(`spaced name uses supported search tokens while full identity comparison remains strict: ${q.first_name}`,async t=>{
 const f=await browserFixture(t,[[row('123','01/02/2000',name),row('456','01/02/2000',name)]]),data=await captureSageSearch(f.p,q);
 assert.deepEqual(data.request,q);assert.deepEqual(data.criteria,criteria);assert.equal(data.identity_match.status,status);assert.equal(data.identity_match.source_patid,undefined);assert.equal(f.counts().writes,0);
});
test('queued normalized document filters execute a Sage lookup and save only request-bound identity candidates',async t=>{
 const f=await browserFixture(t,[[row()]]),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-sage-queue-')),id=randomUUID();let released=false;
 const r={page:f.p,open:async()=>{},guardReportForm:async()=>{},status:async()=>({state:'ready'}),acquireTaskPage:async()=>({page:f.p,release:async opts=>{assert.deepEqual(opts,{requiredHome:true});assert.equal(await f.p.getByRole('textbox',{name:'What can I help you find?',exact:true}).isVisible(),true);released=true;}})};
 const result=await documents(r,validateDocuments(request),id,dir,()=>{}),bytes=await readFile(result.source_file),data=JSON.parse(bytes);
 assert.equal(result.sha256,createHash('sha256').update(bytes).digest('hex'));assert.deepEqual(data.request,request);assert.equal(result.identity_match.source_patid,'000123');assert.equal(result.identity_verified,false);assert.equal(released,true);assert.equal(r.busy,false);assert.equal(f.counts().writes,0);
});
for(const [options,code]of [[{clipped:true},'SAGE_GRID_INCOMPLETE'],[{httpError:true},'SAGE_SEARCH_RESPONSE_FAILED']])test(`queued ${code} cancels only its verified read-only search and publishes no snapshot`,async t=>{
 const f=await browserFixture(t,[[row()]],options),dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-sage-error-'));let released=false;
 const r={page:f.p,open:async()=>{},guardReportForm:async()=>{},status:async()=>({state:'ready'}),acquireTaskPage:async()=>({page:f.p,release:async()=>{released=true;assert.equal(await f.p.getByRole('textbox',{name:'What can I help you find?',exact:true}).isVisible(),true);}})};
 await assert.rejects(documents(r,validateDocuments(request),randomUUID(),dir,()=>{}),e=>e.code===code);assert.equal(released,true);assert.equal(r.busy,false);assert.equal(f.counts().writes,0);
});
test('Sage task release preserves forms, dialogs, authentication loss and unexpected popups for review',async t=>{
 for(const kind of ['form','dialog','auth','popup','unreadable','clean'])await t.test(kind,async t=>{
  const f=await browserFixture(t,[]),ctx=f.p.context(),r=new Runner('unused',null,{bootstrapTaskSession:async()=>({ready:true,popups:[],diagnostics:{reason:'authenticated'}})});
  Object.assign(r,{ctx,page:f.p,headless:true,auth:{cfg:{reuse_session:false}},saveSession:async()=>true});
  const task=await r.acquireTaskPage();assert.equal(r.preserveTaskReview,undefined);
  if(kind==='form')await task.page.setContent('<h4>Client Search</h4><input value="unsaved">');
  if(kind==='dialog')await task.page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Unknown prompt</div>'));
  if(kind==='auth')await task.page.evaluate(()=>document.body.innerHTML='<label>What can I help you find?<input></label>');
  if(kind==='popup'){const extra=await ctx.newPage();await extra.setContent('<input value="unsaved">');}
  if(kind==='unreadable')task.page.getByRole=()=>{throw Error('Synthetic interrupted inspection');};
  if(kind==='clean'){await task.release({requiredHome:true});assert.equal(task.page.isClosed(),true);assert.equal(r.page,f.p);}
  else{await assert.rejects(task.release({requiredHome:true}),e=>e.code==='WORKER_REVIEW_REQUIRED'&&e.worker_review_required);assert.equal(task.page.isClosed(),false);assert.equal(r.page,task.page);}
  assert.equal(f.p.isClosed(),false);assert.equal(f.counts().writes,0);
 });
});
test('MCP exposes the dedicated route and strict saved/live selector boundaries',async()=>{
 const calls=[],api=async(url,body)=>{calls.push({url,body});return {state:'queued'};},s=buildServer({api}),c=new Client({name:'sage-fixture',version:'1'}),[a,b]=InMemoryTransport.createLinkedPair();await s.connect(a);await c.connect(b);
 try{
  assert.ok((await c.listTools()).tools.some(x=>x.name==='pcnx_sage_client_lookup'));
  let r=await c.callTool({name:'pcnx_sage_client_lookup',arguments:{last_name:'Example',first_name:'Alpha',dob:'2000-01-02'}});assert.ok(!r.isError);assert.deepEqual(calls[0],{url:'/api/patient/documents',body:request});
  const id=randomUUID();r=await c.callTool({name:'pcnx_sage_client_lookup',arguments:{snapshot_id:id,limit:2}});assert.ok(!r.isError);assert.deepEqual(calls[1],{url:'/api/patient/documents/read',body:{snapshot_id:id,limit:2,offset:0,expected_action:'sage_lookup'}});
  for(const args of [{},{snapshot_id:id,last_name:'Example'},{last_name:'Example',limit:2}]){r=await c.callTool({name:'pcnx_sage_client_lookup',arguments:args});assert.equal(r.isError,true);}assert.equal(calls.length,2);
 }finally{await c.close();await s.close();}
});
test('saved Sage results are hash-bound, request-bound, paged and cannot be read as chart identity',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-sage-fixture-')),app=await createServer({port:0,stateDir:dir,runner:{status:async()=>({state:'ready'}),close:async()=>{}}});t.after(()=>app.close());const id=randomUUID(),folder=path.join(dir,'private/documents');await mkdir(folder,{recursive:true});
 const d={action:'sage_lookup',method:'Admission (Outpatient) > Client Search',request,read_only_surface_verified:true,candidates:[candidate()],identity:null,identity_verified:false,changed_clinical_records:false,coverage:{visible_results_exhausted:true},identity_match:sageIdentityMatch(request,[candidate()],true)};
 const save=async data=>{const bytes=JSON.stringify(data),file=path.join(folder,id+'.json');await writeFile(file,bytes);app.store.save({id,state:'complete',filters:validateDocuments(request),result:{action:'sage_lookup',source_file:file,sha256:createHash('sha256').update(bytes).digest('hex')}});};await save(d);
 const result=await readDocuments(app.store,folder,{snapshot_id:id,expected_action:'sage_lookup'});assert.equal(result.rows[0].source_patid,'000123');assert.equal(result.source.identity_verified,false);assert.equal(result.source.identity_match.status,'unique_name_dob_match');
 await assert.rejects(readDocuments(app.store,folder,{snapshot_id:id,expected_action:'profile'}),e=>e.code==='SNAPSHOT_TYPE_MISMATCH');
 await writeFile(path.join(folder,id+'.json'),JSON.stringify(d)+' ');await assert.rejects(readDocuments(app.store,folder,{snapshot_id:id}),e=>e.code==='SOURCE_CHANGED');
 await save({...d,request:{...request,dob:'2000-01-03'}});await assert.rejects(readDocuments(app.store,folder,{snapshot_id:id}));
 await save({...d,identity_match:{...d.identity_match,status:'ambiguous_ids'}});await assert.rejects(readDocuments(app.store,folder,{snapshot_id:id}));
});
