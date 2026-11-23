import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {jobAttempt} from './catalog-evidence.mjs';
import {resolveBatch} from './document-batch.mjs';
import {documentCoverage} from './document-coverage.mjs';
import {resolveDocument} from './document-detail.mjs';
import {printout} from './document-printout.mjs';
import {readDocuments} from './document-store.mjs';
import {resolvePatient,validateDocuments} from './documents.mjs';
import {origin,provider} from './report.mjs';
import {viewerOrigin} from './report-viewer-proof.mjs';
import {Store} from './store.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',header:'EXAMPLE, ALPHA (000123)',episode_scope:'All Episodes',verified_in_chart_header:true};
const v={form:'Progress Note Printout',patid:'000123',start_date:'2026-07-08',end_date:'2026-07-09'};
async function state(t){
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-identity-test-')),store=new Store(':memory:');
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 return {dir,store};
}

test('saved index records use one identity contract across index, detail, batch and coverage reads',async t=>{
 const {dir,store}=await state(t),category='Clinical Documentation',cells=['Synthetic Form','1','10/02/2026','10 AM','Synthetic Author','Final'];
 const stamp='2026-10-02T19:00:00.000Z';
 const create=async(change=()=>{})=>{
  const id=randomUUID(),document_id=id+':1',source_file=path.join(dir,id+'.json');
  const entries=[{document_id,document_type:cells[0],category,metadata_fingerprint:hash(JSON.stringify([category,cells])),source:{cells}}];
  const d={action:'index',identity:{...identity,selected_client:'ALPHA EXAMPLE ID #: 123'},identity_verified:true,entries,generated_at:stamp};
  const j={id,state:'complete',attempts:2,last_started_at:stamp,finished_at:stamp,filters:validateDocuments({action:'index',query:'Example, Alpha'}),result:{action:'index',identity:{...identity},identity_verified:true,source_file,generated_at:stamp}};
  change(d,j);const b=JSON.stringify(d);await writeFile(source_file,b);j.result.sha256=hash(b);store.save(j);
  return {id,source_file,b,reads:[()=>readDocuments(store,dir,{snapshot_id:id}),()=>resolveDocument(store,dir,id,document_id),()=>resolveBatch(store,dir,{index_snapshot_id:id,document_ids:[document_id]}),()=>documentCoverage(store,dir,{index_snapshot_id:id})]};
 };
 const good=await create((d,j)=>{
  d.identity.header='ALPHA EXAMPLE Age: (42) [000123] MRN: 123 Phone: (213) 555-0101';
  d.snapshot_id=j.result.snapshot_id=j.id;d.attempt=j.result.attempt=jobAttempt(j);
 });
 for(const read of good.reads)await read();
 const numeric=await create((d,j)=>{j.filters=validateDocuments({action:'index',query:' 000123 ',expected_name:'Alpha Example'});});
 for(const read of numeric.reads)await read();
 assert.deepEqual(resolvePatient([identity],{query:' 000123 '}),identity);
 const legacy=await create((d,j)=>{delete d.identity.header;delete d.identity.selected_client;delete j.last_started_at;delete j.result.identity;});
 for(const read of legacy.reads)await read();
 for(const [label,code,change] of [
  ['query name','IDENTITY_MISMATCH',(d,j)=>{j.filters.query='Example, Bravo';}],
  ['query word boundaries','IDENTITY_MISMATCH',(d,j)=>{j.filters.query='Alph Aexample';}],
  ['query numeric','IDENTITY_MISMATCH',(d,j)=>{j.filters.query='999';}],
  ['invalid request pair','IDENTITY_MISMATCH',(d,j)=>{j.filters.patid='123';}],
  ['second parenthetical ID','IDENTITY_MISMATCH',d=>{d.identity.header+=' / BRAVO EXAMPLE (000999)';}],
  ['second bracketed ID','IDENTITY_MISMATCH',d=>{d.identity.header+=' [000999]';}],
  ['second labeled ID','IDENTITY_MISMATCH',d=>{d.identity.header+=' ID #: 456';}],
  ['second MRN','IDENTITY_MISMATCH',d=>{d.identity.header+=' (MRN: 456)';}],
  ['ambiguously related digits','IDENTITY_MISMATCH',d=>{d.identity.header+=' (42)';}],
  ['selected client','IDENTITY_MISMATCH',d=>{d.identity.selected_client='BRAVO EXAMPLE ID #: 123';}],
  ['completion header','IDENTITY_MISMATCH',(d,j)=>{j.result.identity.header+=' MRN 456';}],
  ['expected name','IDENTITY_MISMATCH',(d,j)=>{j.filters.expected_name='Bravo Example';}],
  ['snapshot reference','SOURCE_CHANGED',(d,j)=>{j.result.snapshot_id=randomUUID();}],
  ['attempt binding','SOURCE_CHANGED',(d,j)=>{d.attempt=j.result.attempt=jobAttempt(j);j.attempts++;}],
  ['stale capture time','SOURCE_CHANGED',(d,j)=>{d.generated_at=j.result.generated_at='2026-10-02T18:59:59.999Z';}]
 ]){
  const bad=await create(change);for(const read of bad.reads)await assert.rejects(read(),{code},label);
  assert.equal(await readFile(bad.source_file,'utf8'),bad.b);
 }
 assert.equal(await readFile(good.source_file,'utf8'),good.b);
});

test('printout job only accepts matching form and PDF identity and dates',async t=>{
 const {dir,store}=await state(t),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,args:['--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
 t.after(()=>browser.close());
 const renderer=await browser.newPage(),patient='EXAMPLE, ALPHA (000123)',params=`Parameters Selected: Patient: ${patient}, Date Range: 7/8/2026 - 7/9/2026`;
 let saved,original;
 for(const [label,input,parameters,header,date,code] of [
  ['matching',patient,params,`${patient} [123] Phone: (213) 555-0101 Age: (42)`,'07/08/2026',null],
  ['same ID wrong selected name','BRAVO EXAMPLE (123)',params,patient,'07/08/2026','IDENTITY_MISMATCH'],
  ['additional selected ID',`${patient} MRN: 456`,params,patient,'07/08/2026','IDENTITY_MISMATCH'],
  ['same ID wrong printed name',patient,params,'EXAMPLE, BRAVO (123)','07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second printed ID',patient,params,`${patient} / EXAMPLE, BRAVO (999)`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second printed ID following DOB',patient,params,`${patient}</p><p>DOB: 01/01/1990</p><p>MRN: 999`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['different parameter patient',patient,params.replace('ALPHA','BRAVO'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second parameter ID',patient,params.replace('(000123)','(000123) [999]'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['different parameter dates',patient,params.replace('7/9/2026','7/10/2026'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['outside clinical dates',patient,params,patient,'07/10/2026','DOCUMENT_IDENTITY_REVIEW']
 ])await t.test(label,async()=>{
  await renderer.setContent([v.form.toUpperCase(),parameters,`Provider: ${provider}`,`Patient Name (PATID): ${header}`,`Date of Service: ${date}`].map(s=>`<p>${s}</p>`).join(''));
  const pdf=await renderer.pdf(),id=randomUUID(),ctx=await browser.newContext({acceptDownloads:true}),page=await ctx.newPage();
  try{
   const viewer=`${viewerOrigin}/AvatarNX-ReportViewer/View.aspx?synthetic=1`;
   const form=`<input aria-label="PATID search" value="${input}"><button>Select Provider(s) Clear</button><div role="option" class="ui-state-highlight">${provider}</div><input aria-label="Start Date date"><input aria-label="End Date date"><button onclick="window.open('${viewer}')">Process</button>`;
   const controls='<button onclick="opts.hidden=false">Export</button><div id="opts" hidden><select id="FormatOptions"><option>Adobe Acrobat (PDF)</option></select><button onclick="location.href=\'/download\'">Ok</button></div>';
   await ctx.route('**/*',route=>{
    const url=new URL(route.request().url());
    return url.pathname==='/download'?route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename="synthetic.pdf"'},body:pdf}):route.fulfill({contentType:'text/html',body:url.origin===origin?form:url.pathname==='/controls'?controls:'<iframe id="Viewer" src="/controls"></iframe>'});
   });
   await page.goto(`${origin}/#/printout`);let popupCount=0;page.on('popup',()=>popupCount++);
   const run=printout({page,ctx,preserveTaskReview:true},v,id,dir,identity,()=>{}),file=path.join(dir,id+'.json');
   if(code){
    await assert.rejects(run,{code});await assert.rejects(access(file),{code:'ENOENT'});
    if(code==='IDENTITY_MISMATCH')assert.equal(popupCount,0);
    else{
     assert.deepEqual(await readFile(path.join(dir,id+'.pdf')),pdf);
     const review=JSON.parse(await readFile(path.join(dir,id+'.printout-review.json'),'utf8'));
     assert.deepEqual(Object.keys(review).sort(),['code','document_dates_verified','document_identity_verified']);
    }
   }else{
    const d=await run;assert.equal(d.document_identity_verified,true);assert.equal(d.document_dates_verified,true);assert.equal(d.verification.parameters_verified,true);
    const job={id,state:'complete',filters:validateDocuments({action:'printout',...v}),result:{source_file:file,snapshot_id:id,identity,document_identity_verified:true,document_dates_verified:true}};
    const save=async data=>{const b=JSON.stringify(data);await writeFile(file,b);job.result.sha256=hash(b);store.save(job);};
    await save(d);assert.equal((await readDocuments(store,dir,{snapshot_id:id})).rows.length,1);
    const changed=structuredClone(d);changed.pages[0].text=changed.pages[0].text.replace('ALPHA (000123) [123]','ALPHA (000123) [999]');
    assert.notEqual(changed.pages[0].text,d.pages[0].text);
    await save(changed);await assert.rejects(readDocuments(store,dir,{snapshot_id:id}),{code:'DOCUMENT_IDENTITY_REVIEW'});
    await save(d);saved=d;original=pdf;
   }
  }finally{await ctx.close();}
 });
 await renderer.close();
 assert.deepEqual(await readFile(saved.pdf.source_file),original);
});
