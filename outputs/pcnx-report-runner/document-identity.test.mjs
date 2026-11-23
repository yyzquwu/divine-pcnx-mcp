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
import {printout,verifyPrintout} from './document-printout.mjs';
import {readDocuments} from './document-store.mjs';
import {resolvePatient,validateDocuments} from './documents.mjs';
import {origin,provider} from './report.mjs';
import {viewerOrigin} from './report-viewer-proof.mjs';
import {Store} from './store.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',header:'EXAMPLE, ALPHA (000123)',episode_scope:'All Episodes',verified_in_chart_header:true};
const v={form:'Progress Note Printout',patid:'000123',start_date:'2026-07-08',end_date:'2026-07-09'};
const patient='EXAMPLE, ALPHA (000123)',params=`Parameters Selected: Patient: ${patient}, Date Range: 7/8/2026 - 7/9/2026`;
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
  const coverage=()=>documentCoverage(store,dir,{indexes:[{index_snapshot_id:id,expected_patid:'000123'}]});
  return {id,source_file,b,coverage,reads:[()=>readDocuments(store,dir,{snapshot_id:id}),()=>resolveDocument(store,dir,id,document_id),()=>resolveBatch(store,dir,{index_snapshot_id:id,document_ids:[document_id]}),()=>documentCoverage(store,dir,{index_snapshot_id:id})]};
 };
 const good=await create((d,j)=>{
  d.identity.header='ALPHA EXAMPLE Age: (42) [000123] MRN=123 Episode ID: [999] Phone: (213) 555-0101';
  d.identity.selected_client+=' Patient Name (PATID): EXAMPLE, ALPHA (000123)';
  d.identity.source_text='EXAMPLE, ALPHA (123) / EXAMPLE, ALPHA (000123) PATID-EP: 000123-2 Program ID: [999] Payer Member ID: [999] Guardian: EXAMPLE, BRAVO (999) Policy #: (999)';
  d.candidates=[{patid:'123',name:'EXAMPLE, ALPHA',source_text:d.identity.source_text},{patid:'999',name:'EXAMPLE, BRAVO',source_text:'EXAMPLE, BRAVO (999) MRN=999'}];
  j.result.candidates=structuredClone(d.candidates);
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
  ['explicit MRN after chart patient','IDENTITY_MISMATCH',d=>{d.identity.header+=' MRN=999';}],
  ['wrapped MRN after selected patient','IDENTITY_MISMATCH',d=>{d.identity.selected_client+='\nMRN:\n[000999]';}],
  ['second named patient with matching ID','IDENTITY_MISMATCH',d=>{d.identity.header+=' Patient Name (PATID): BRAVO EXAMPLE (123)';}],
  ['explicit MRN in source header','IDENTITY_MISMATCH',d=>{d.source={header:d.identity.header+' MRN=999'};}],
  ['explicit PATID in raw search result','IDENTITY_MISMATCH',d=>{d.identity.source_text='EXAMPLE, ALPHA (123) PATID=999';}],
  ['separate unlabelled identity in raw search result','IDENTITY_MISMATCH',d=>{d.identity.source_text='EXAMPLE, ALPHA (123) / EXAMPLE, BRAVO (999)';}],
  ['raw search result belongs to a different patient','IDENTITY_MISMATCH',d=>{d.identity.source_text='EXAMPLE, BRAVO (999)';}],
  ['same patient ID with another raw search name','IDENTITY_MISMATCH',d=>{d.identity.source_text='EXAMPLE, ALPHA (123) / EXAMPLE, BRAVO (123)';}],
  ['episode-field patient conflict in raw search result','IDENTITY_MISMATCH',d=>{d.identity.source_text='Client Name (PATID): EXAMPLE, ALPHA (123) PATID-EP: 999-123';}],
  ['explicit PATID in repeated selected search result','IDENTITY_MISMATCH',d=>{d.candidates=[{patid:'123',name:'EXAMPLE, ALPHA',source_text:'EXAMPLE, ALPHA (123) PATID=999'}];}],
  ['completion candidate has a separate MRN conflict','IDENTITY_MISMATCH',(d,j)=>{const c={patid:'123',name:'EXAMPLE, ALPHA',source_text:'EXAMPLE, ALPHA (123)'};d.candidates=[c];j.result.candidates=[{...c,source_text:c.source_text+' MRN=999'}];}],
  ['candidate list omits the selected patient','IDENTITY_MISMATCH',d=>{d.candidates=[{patid:'999',name:'EXAMPLE, BRAVO',source_text:'EXAMPLE, BRAVO (999)'}];}],
  ['completion candidate list omits the selected patient','IDENTITY_MISMATCH',(d,j)=>{j.result.candidates=[{patid:'999',name:'EXAMPLE, BRAVO'}];}],
  ['explicit PATID in completion search result','IDENTITY_MISMATCH',(d,j)=>{j.result.identity.source_text='EXAMPLE, ALPHA (123) PATID=999';}],
  ['ambiguously related digits','IDENTITY_MISMATCH',d=>{d.identity.header+=' (42)';}],
  ['selected client','IDENTITY_MISMATCH',d=>{d.identity.selected_client='BRAVO EXAMPLE ID #: 123';}],
  ['completion header','IDENTITY_MISMATCH',(d,j)=>{j.result.identity.header+=' MRN 456';}],
  ['expected name','IDENTITY_MISMATCH',(d,j)=>{j.filters.expected_name='Bravo Example';}],
  ['snapshot reference','SOURCE_CHANGED',(d,j)=>{j.result.snapshot_id=randomUUID();}],
  ['attempt binding','SOURCE_CHANGED',(d,j)=>{d.attempt=j.result.attempt=jobAttempt(j);j.attempts++;}],
  ['stale capture time','SOURCE_CHANGED',(d,j)=>{d.generated_at=j.result.generated_at='2026-10-02T18:59:59.999Z';}]
 ]){
  const bad=await create(change);for(const read of bad.reads)await assert.rejects(read(),{code},label);
  assert.equal((await bad.coverage()).results[0].error?.code,code,label);
  assert.equal(await readFile(bad.source_file,'utf8'),bad.b);
 }
 assert.equal(await readFile(good.source_file,'utf8'),good.b);
 const detail=randomUUID(),detailResult={action:'document',identity:{...identity},identity_verified:true,source_file:path.join(dir,detail+'.json'),sha256:hash('synthetic detail')};
 const complete=()=>store.save({id:detail,state:'complete',filters:validateDocuments({action:'document',index_snapshot_id:good.id,document_id:good.id+':1'}),result:detailResult});
 const status=async()=> (await good.coverage()).results[0].rows[0];
 complete();assert.equal((await status()).latest_detail_snapshot_id,detail);
 detailResult.identity.source_text='EXAMPLE, ALPHA (123) Client ID: 999';
 complete();assert.equal((await status()).failure_code,'DETAIL_METADATA_UNVERIFIED');assert.equal((await status()).latest_detail_snapshot_id,null);
 delete detailResult.identity.source_text;
 complete();assert.equal((await status()).latest_detail_snapshot_id,detail);
});

test('saved detail and batch publications reject contradictory identity fields and retain legacy recovery',async t=>{
 const {dir,store}=await state(t),index_snapshot_id=randomUUID(),document_id=index_snapshot_id+':1',parent_sha256=hash('synthetic index');
 for(const action of ['document','documents']){
  const id=randomUUID(),source_file=path.join(dir,id+'.json');
  const legacy={action,identity:{...identity},index_snapshot_id,parent_sha256,...(action==='document'
   ?{document_id,document:{identity:{...identity},lines:[{line:1,text:'Synthetic preview'}]}}
   :{items:[{document_id,state:'not_attempted',snapshot_id:null}],counts:{requested:1,captured:0,failed:0,not_attempted:1},batch_status:'partial'})};
  const filters=validateDocuments({action,index_snapshot_id,...(action==='document'?{document_id}:{document_ids:[document_id]})});
  const save=async(data,who)=>{
   const b=JSON.stringify(data);await writeFile(source_file,b);
   store.save({id,state:'complete',filters,result:{source_file,sha256:hash(b),identity:who}});
  };
  const read=()=>readDocuments(store,dir,{snapshot_id:id,expected_action:action});
  await save(legacy,{patid:'000123'});assert.equal((await read()).records,1);
  for(const target of ['identity','completion',...(action==='document'?['nested']:[])]){
   const d=structuredClone(legacy),completion={...identity};
   (target==='nested'?d.document.identity:target==='identity'?d.identity:completion).source_text='EXAMPLE, ALPHA (123) Patient Name (ID): EXAMPLE, BRAVO (999)';
   await save(d,completion);await assert.rejects(read(),{code:'IDENTITY_MISMATCH'},target);
  }
  await save(legacy,{...identity,header:identity.header+' MRN=000123'});assert.equal((await read()).records,1);
 }
});

const vendorConflicts=[
 'Client Name (PATID): EXAMPLE, BRAVO (456)',
 'MRN - 456','MRN No. 456','Patient ID Number: 456','Client ID: 456','Member ID: 456','Client: EXAMPLE, BRAVO (456)',
 'Patient Name (ID): EXAMPLE, BRAVO (456)','PATID-EP: 456-123'
];
test('catalogued patient fields distinguish chart IDs, episode suffixes and qualified IDs',()=>{
 const text=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026','Note: Synthetic narrative.'].join('\n');
 const check=extra=>verifyPrintout([{text},{text:extra}],v,identity).identity_ok;
 for(const field of vendorConflicts)assert.equal(check(field),false,field);
 for(const field of [
  'Client Name\n(PATID)\n:\n\nDOB:\nEXAMPLE, ALPHA\n(000123)',
  'Patient Name (ID): EXAMPLE, ALPHA\nMember ID:\n[000123]',
  'Client: EXAMPLE, ALPHA (123)\nClient ID # 123\nPATID-EP: [000123-99]',
  'Payer Member ID: (456)\nInsurance:\nMember ID: 456\nPolicy ID: [456]\nGuardian Client ID: 456\nGuardian: EXAMPLE, BRAVO (456)',
  'Client: reported feeling better.\nThe patient brought a form mentioning Client ID: 456 for discussion.\nDiscussed the form.  PATID: 456 was quoted in the note.'
 ])assert.equal(check(field),true,field);
 for(const field of ['PATID-EP: 123','PATID-EP: 123-1-2','Client ID: 123-1','Member ID:','Client: EXAMPLE, BRAVO','Client ID: 123 Member ID: 456'])
  assert.equal(check(field),false,field);
 assert.equal(verifyPrintout([{text:text.replace(params,params.replace('Patient:','  Patient:')).replace('Patient Name (PATID): '+patient,'')}],v,identity).identity_ok,false);
});

test('only structured clinical Service Date fields control progress note verification',()=>{
 const text=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026'].join('\n');
 const check=extra=>verifyPrintout([{text},{text:extra}],v,identity);
 const good=check('Service\nDate\n=\n07/09/2026\nDOB: 07/10/2026\nNext Service Date: 07/10/2026\nStaff discussed date of service: 07/10/2026.\nFollow-up is on 07/10/2026.');
 assert.equal(good.dates_ok,true);assert.deepEqual(good.document_dates,['2026-07-08','2026-07-09']);
 for(const field of ['Date of Service 07/10/2026','Service Date: 07/10/2026','DOS: 07/10/2026','DOS:','Service Date 07/10/2026','Service Date:','Service Date: 07/09/2026 - 2026-07-10'])
  assert.equal(check(field).dates_ok,false,field);
});

test('printed identity requires every labelled value, including wrapped fields and continuation pages',()=>{
 const make=(lines,next=[])=>[[v.form.toUpperCase(),params,'Provider: '+provider,...lines].join('\n'),...next].map(text=>({text}));
 const label='Patient Name (PATID):',date='Date of Service: 07/08/2026';
 const check=(lines,next)=>verifyPrintout(make(lines,next),v,identity).identity_ok;
 assert.equal(check([label,'DOB:','EXAMPLE, ALPHA','(000123)',date],['Encounter ID: (999)\nMedical Record Number = 000123']),true);
 assert.equal(check([label+' '+patient,date+'    '+label+' '+patient],['MRN:\n[123]\nService ID: [999]']),true);
 for(const other of [label+' EXAMPLE, BRAVO (123)',label,'patient name\n(PATID)\n:\nEXAMPLE, BRAVO (123)'])
  assert.equal(check([label+' '+patient,date+'    '+other]),false,other);
 assert.equal(check([label+' '+patient,label+' '+patient,date],['MRN:\n[999]']),false);
 assert.equal(check([label+' '+patient,date],['MRN = unreadable']),false);
 assert.equal(check([label+' '+patient,date],['MRN = 123 / 999']),false);
 assert.equal(check([label+' '+patient,date+' Patient Name (PATID)']),false);
 const sameRow=make([label+' '+patient,date])[0].text.replace('\n'+label,'    '+label);
 assert.equal(verifyPrintout([{text:sameRow}],v,identity).identity_ok,true);
 assert.equal(verifyPrintout([{text:sameRow.replace('\n'+date,'    Provider: OTHER\n'+date)}],v,identity).identity_ok,false);
});

test('all clinical-date labels are validated independently across both printout forms',()=>{
 for(const [form,field] of [[v.form,'Date of Service'],['Patient Medications Printout','Medication Review Date']]){
  const prefix=[form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,field+': 07/08/2026'].join('\n');
  const check=text=>verifyPrintout([{text:prefix+'\n'+text}],{...v,form},identity);
  const good=check(field.toUpperCase().replace(' ','\n')+' =\n07/09/2026');
  assert.equal(good.identity_ok,true);assert.equal(good.dates_ok,true);
  assert.deepEqual(good.document_dates,['2026-07-08','2026-07-09']);
  for(const value of ['07/10/2026','','07/09/2026x','07/09/2026 - 07/10/2026'])assert.equal(check(field.toUpperCase()+': '+value).dates_ok,false,value);
 }
});

test('printout job only accepts matching form and PDF identity and dates',async t=>{
 const {dir,store}=await state(t),browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,args:['--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
 t.after(()=>browser.close());
 const renderer=await browser.newPage();
 let saved,original;
 for(const [label,input,parameters,header,date,code] of [
  ['matching',patient,params,`${patient} [123] Phone: (213) 555-0101 Age: (42)`,'07/08/2026',null],
  ['matching repeated columns, padded MRN and uppercase date',patient,params,`${patient}</p><p>DATE OF SERVICE: 07/09/2026&nbsp;&nbsp;&nbsp;Patient Name (PATID): ${patient}</p><p>Encounter ID: [999]</p><p>MRN=000123`,'07/08/2026',null],
  ['matching alternate service date and qualified ancillary IDs',patient,params,`${patient}</p><p>Service Date 07/09/2026</p><p>Payer Member ID: [999]</p><p>PATID-EP: 000123-8`,'07/08/2026',null],
  ['same ID wrong selected name','BRAVO EXAMPLE (123)',params,patient,'07/08/2026','IDENTITY_MISMATCH'],
  ['additional selected ID',`${patient} MRN: 456`,params,patient,'07/08/2026','IDENTITY_MISMATCH'],
  ['same ID wrong printed name',patient,params,'EXAMPLE, BRAVO (123)','07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second printed ID',patient,params,`${patient} / EXAMPLE, BRAVO (999)`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second printed ID following DOB',patient,params,`${patient}</p><p>DOB: 01/01/1990</p><p>MRN: 999`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second patient to the right of a service date',patient,params,`${patient}</p><p>Date of Service: 07/08/2026&nbsp;&nbsp;&nbsp;Patient Name (PATID): EXAMPLE, BRAVO (999)`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['separate contradictory MRN after the service date',patient,params,`${patient}</p><p>Date of Service: 07/08/2026</p><p>MRN=999`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['different parameter patient',patient,params.replace('ALPHA','BRAVO'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second parameter ID',patient,params.replace('(000123)','(000123) [999]'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['different parameter dates',patient,params.replace('7/9/2026','7/10/2026'),patient,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
  ['second uppercase service date outside request',patient,params,`${patient}</p><p>DATE OF SERVICE: 07/10/2026`,'07/08/2026','DOCUMENT_IDENTITY_REVIEW'],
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
    if(d.verification.document_dates.length>1){
     const legacy=structuredClone(d);
     legacy.verification.document_dates=['2026-07-08'];
     await save(legacy);
     assert.deepEqual((await readDocuments(store,dir,{snapshot_id:id})).source.verification.document_dates,d.verification.document_dates);
     legacy.verification.document_dates=['2026-07-09'];
     await save(legacy);await assert.rejects(readDocuments(store,dir,{snapshot_id:id}),{code:'DOCUMENT_IDENTITY_REVIEW'});
    }
    for(const extra of ['Date of Service: 07/08/2026    Patient Name (PATID): EXAMPLE, BRAVO (123)','MRN=999','Patient Name (PATID):','DATE OF SERVICE: 07/10/2026','Service Date 07/10/2026',...vendorConflicts]){
     const changed=structuredClone(d);changed.pages[0].text+='\n'+extra;
     await save(changed);await assert.rejects(readDocuments(store,dir,{snapshot_id:id}),{code:'DOCUMENT_IDENTITY_REVIEW'});
    }
    await save(d);assert.equal((await readDocuments(store,dir,{snapshot_id:id})).rows.length,1);saved=d;original=pdf;
   }
  }finally{await ctx.close();}
 });
 await renderer.close();
 assert.deepEqual(await readFile(saved.pdf.source_file),original);
});
