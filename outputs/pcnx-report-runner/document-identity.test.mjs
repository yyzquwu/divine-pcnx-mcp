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
import {chartIdentityMatches,resolvePatient,savedChartIdentityMatches,validateDocuments} from './documents.mjs';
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
 const ancillary=await create((d,j)=>{
  d.identity.search_name='EXAMPLE, ALPHA';
  d.identity.source_text='Active '+patient+' Episode (2) Visits (12) Alias: EXAMPLE, AL (123) Guardian: EXAMPLE, BRAVO (999)';
  d.candidates=[{patid:'123',name:d.identity.search_name,source_text:d.identity.source_text}];
  j.result.candidates=structuredClone(d.candidates);
 });
 for(const read of ancillary.reads)await read();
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
  ['row prefix and count cannot conceal a conflicting patient','IDENTITY_MISMATCH',d=>{d.identity.search_name='EXAMPLE, ALPHA';d.identity.source_text='Active '+patient+' Visits (12) EXAMPLE, BRAVO (999)';}],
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
test('search evidence distinguishes named ancillary cells from ambiguous numeric values',()=>{
 const search_name='EXAMPLE, ALPHA';
 const hit=source_text=>({patid:identity.patid,name:search_name,source_text});
 const saved=(source_text,name=search_name)=>savedChartIdentityMatches({...identity,source_text,search_name:name},identity);
 for(const source of [
  patient+' Episode (2)',patient+' Visits (12)',patient+' Alias: EXAMPLE, AL (000123)',
  '1 '+patient,'Active '+patient,patient+' Program: SYNTHETIC PROGRAM (7042)',
  patient+' Guardian: EXAMPLE, PARENT (000777)'
 ]){
  assert.equal(chartIdentityMatches(patient,hit(source),v),true,source);
  assert.equal(saved(source),true,source);
 }
 for(const source of [
  patient+' (36)',patient+' SYNTHETIC PROGRAM (7042)',patient+' Alias: EXAMPLE, AL (000999)',
  'Active '+patient+' Visits (12) EXAMPLE, BRAVO (000999)',patient+' Episode (2) MRN: 000999',
  patient+' EXAMPLE, EPISODE (000999)',patient+' EXAMPLE, VISITS (000999)'
 ]){
  assert.equal(chartIdentityMatches(patient,hit(source),v),false,source);
  assert.equal(saved(source),false,source);
 }
 assert.equal(savedChartIdentityMatches({...identity,source_text:'Active '+patient},identity),false);
});
test('unqualified patient headings are checked throughout each printout page',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026'].join('\n');
 const check=second=>verifyPrintout([{text:first},{text:second}],v,identity).identity_ok;
 for(const text of [
  '\r\n  ALPHA EXAMPLE ( 000123 )\r\nContinuation.',
  'ALPHA\u00a0EXAMPLE (\u00a0000123\u00a0)\nContinuation.',
  'Alpha Example (000123)\nContinuation.',
  'Alpha Example(000123) DOB: 01/02/1988\nContinuation.',
  'DOB: 01/02/1988 Alpha Example [000123]\nContinuation.',
  'Page 2 of 2\nAlpha Example\n(000123)\nContinuation.',
  'Alpha Example (\n000123)\nContinuation.',
  'Page 2 of 2\nEXAMPLE, ALPHA [00123]\nContinuation.',
  'PROBLEM (1)\nContinuation.',
  'PROBLEM (1)\nDate of Service: 07/09/2026',
  'GROUP SESSION (2)\nContinuation.',
  'Episode (2)\nDate of Service: 07/09/2026',
  'EXAMPLE, JANE LMFT (12345)\nContinuation.',
  'Program: Synthetic Program (4401)\nContinuation.',
  'Client attended group and completed worksheet (3)\nContinuation.',
  'The note quotes “BRAVO EXAMPLE (000999)”.\nContinuation.',
  'Goal (1) Page 2 of 3\nNaltrexone (50).\nObjective (2)\nUrine Drug Screen (5)',
  '0800 Methadone dosed\nMedication given 0800\nSpecimen ID: 123456\nBed ID: 104\nPO BOX 1234',
  'Jane Example, CADC-II (12345)\nJane Example, RADT (12345)\nDr. Jane Example (55512)',
  'Staff ID#: 456\nParent: Example Person (3105551234)\nContinuation.',
  'EXAMPLE, ALPHA 000123 Page 2 of 3\nContinuation.',
  'ALPHA EXAMPLE ID#: 000123 (Episode 2)\nContinuation.',
  'ALPHA EXAMPLE MRN [000123] Page 2 of 3\nContinuation.',
  'Note: BRAVO EXAMPLE (000999)\nContinuation.'
 ])assert.equal(check(text),true,text);
 for(const text of [
  'BRAVO EXAMPLE (000999)\nDate of Service: 07/09/2026',
  'Bravo Example (000999)\nDate of Service: 07/09/2026',
  'BRAVO EXAMPLE\n(000999)\nDate of Service: 07/09/2026',
  'Bravo Example\n[000123]\nDate of Service: 07/09/2026',
  'BRAVO\u00a0EXAMPLE (\u00a0000999\u00a0)',
  'Page 2 / 2\nPROGRESS NOTE PRINTOUT - Continued\nEXAMPLE, BRAVO (000123)',
  provider+'\nBravo Example (000999)\nContinuation.',
  'Printed: 07/10/2026 9:15 AM\nBravo Example (000999)\nContinuation.',
  'Continuation.\nBravo Example (000999)\nDate of Service: 07/09/2026',
  'Continuation.\nBravo Example (000999)\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE (000999)\nThe clinician discussed that name in the note.',
  'Continuation.\nBravo Example\n(000999)\nThe clinician discussed that name in the note.',
  'Client: reported feeling better.\nBRAVO EXAMPLE (000999)\nThe clinician discussed that name in the note.',
  'Continuation.\nBRAVO EXAMPLE (000999).\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE (000999) - Progress Note\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE (000999) (Episode 2)\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE 999\nContinuation.',
  'Continuation.\nRiver (17)\nContinuation.',
  'Continuation.\nGoal (009)\nContinuation.',
  'Continuation.\nOther, Beta 4512\nContinuation.',
  'Continuation.\n0800 GIVEN, ALPHA\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE ID#: 000999\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE MRN [000999]\nContinuation.',
  'BRAVO EXAMPLE (000999) Page 2 of 3\nContinuation.',
  'BRAVO EXAMPLE 000999 Page 2 of 3 Age: 36\nContinuation.',
  'Continuation.\nbravo example (000999)\nContinuation.',
  'Continuation.\nBravo Example(000999)\nContinuation.',
  'Continuation.\nBravo Example (000999) DOB: 01/02/1988\nContinuation.',
  'Continuation.\nBravo Example\n[000999] Age: 42\nContinuation.',
  'DOB: 01/02/1988 Bravo Example (000999)\nContinuation.',
  'CONFIDENTIAL PATIENT INFORMATION\nBravo Example (000999)\nContinuation.',
  'Page 2 of 3\nPrinted by SYNTHETIC USER\nBravo Example (000999)\nContinuation.',
  'Continuation.\nBRAVO EXAMPLE (000999)\nProgram: Synthetic Program\nContinuation.',
  'Synthetic Program (4401)\nDate of Service: 07/09/2026',
  'ALPHA EXAMPLE (000123)\nProvider: '+provider+'\nBRAVO EXAMPLE [000999]',
  'Chart #: 000999'
 ])assert.equal(check(text),false,text);
 assert.equal(check('Chart #: 000123\nContinuation.'),true);
});
test('printout parameter suffixes distinguish printed metadata from range extensions',()=>{
 const check=suffix=>verifyPrintout([{text:[v.form.toUpperCase(),params+' '+suffix,'Provider: '+provider,
  'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026'].join('\n')}],v,identity).dates_ok;
 for(const suffix of ['Printed: 11/23/2026 9:15 AM','(Date of Service)','Page 1 of 3','inclusive'])assert.equal(check(suffix),true,suffix);
 for(const suffix of ['and 7/10/2026 - 7/11/2026','(Medication Review Date)','inclusive 7/10/2026',
  'Printed: 11/23/2026 9:15 AM and 7/10/2026 - 7/11/2026'])assert.equal(check(suffix),false,suffix);
});
test('bare numbers need chart or heading evidence, and report annotations preserve the subject',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026'].join('\n');
 const check=(...lines)=>verifyPrintout([{text:first},{text:lines.join('\n')}],v,identity).identity_ok;
 const body='Narrative continues.',nextDate='Date of Service: 07/09/2026';
 for(const line of ['has been sober since 2019.','Sober date March 2019','diagnosed in 2015.','Date of last use 2024',
  'Methadone Dose 120','Blood Pressure 120','CPT Code 90837','Los Angeles, CA 90044','Long Beach CA 90813',
  'Referral ID 4512','CalOMS ID 55120','Group Room 101','Bed Number 104','Pharmacy Fax 3235551212']){
  assert.equal(check(line,nextDate),true,line);
  assert.equal(check(body,line,body),true,line);
 }
 for(const line of ['OTHER, BETA 000999','Beta Other 000999','BRAVO EXAMPLE 999','BRAVO IN 90044',
  'Beta Other #000999','Beta Other / 000999'])
  assert.equal(check(body,line,body),false,line);
 assert.equal(check('Beta Other 999',body),false);
 assert.equal(check(body,'Beta Other 999',nextDate),false);
 for(const suffix of [' - Group Note',' Episode 2',' Outpatient',' Individual Session',' continued',' cont.',
  ' Female 36',' Admit: 01/01/2026']){
  assert.equal(check(body,'BRAVO EXAMPLE (000999)'+suffix,body),false,suffix);
  assert.equal(check(body,patient+suffix,body),true,suffix);
 }
});
test('numbered record fields and wrapped prose are distinct from structured chart headings',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026'].join('\n');
 const check=(...lines)=>verifyPrintout([{text:first},{text:lines.join('\n')}],v,identity).identity_ok;
 const body='Narrative continues.';
 for(const field of ['Los Angeles, California 90044','License Number 190512','Site Code 1942','Report ID 4471',
  'Note ID: 123456','Appointment ID: 5567','Group ID: 12','Treatment Plan ID: 9','User ID: 123',
  'Counselor Jane Example (12345)','Jane Example, SUDCC (12345)','ASAM Dimension (3)',
  'Client: reported an income of 1500.','Re: discussed referral options with another provider']){
  assert.equal(check(field,body),true,field);
 }
 for(const field of ['Page 2 of 3 BRAVO EXAMPLE (000999)','Name: BRAVO EXAMPLE {000999}',
  '(000999) BRAVO EXAMPLE','000999 - BRAVO EXAMPLE','BRAVO EXAMPLE (PATID: 000999)',
  'BRAVO EXAMPLE (#000999)','BRAVO EXAMPLE (000999-1)','BRAVO EXAMPLE 2ND (000999)',
  'BRAVO EXAMPLE (000999) Admission Date: 01/02/2026','BRAVO EXAMPLE (000999) Printed: 07/09/2026 9:15 AM',
  'BRAVO EXAMPLE (000999) Counselor: Jane Example','BRAVO EXAMPLE Chart # 000999']){
  assert.equal(check(body,field,body),false,field);
 }
 assert.equal(check(body,'(000123) ALPHA EXAMPLE',body),true);
 assert.equal(check(body,'Client: ALPHA EXAMPLE 000123',body),true);
 assert.equal(check(body,'Seeking Safety (12)',body),false);
});
test('typed measurements, group numbers and timed activities stay distinct from bare chart headings',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026'].join('\n');
 const body='The fictional note continued.';
 const check=(...rows)=>verifyPrintout([{text:first},{text:[...rows,body].join('\n')}],v,identity).identity_ok;
 for(const row of ['Heart Rate: 72','Oxygen Saturation: 98','Pain Level: 7','Session Duration: 60',
  'Respiratory Rate: 16','Respiratory Rate 16','Respiratory Rate: 16 breaths per minute',
  'Depression Score: 6','Fall Risk: 4','Recovery Capital: 32','Craving Score: 3','Fall Risk Score: 0',
  'Matrix Group #4','Seeking Safety #12','Step Study / 4','0930 Client arrived at group','0800 Vitals taken',
  '0900 Morning Group','[2026] Annual Review','Counselor ID: 44','Medication Chart 12','Divine Healthcare Services 8900',
  '0800 Methadone Dosed','0800 Client signed in','Medication Given 0800','Next session Tuesday 0900','Accession ID: 123456',
  'Case Manager Smith 2231','Updated March 2024','Abstinent Since 2019','Days Supply: 30','Relapse Prevention 101',
  'Bellflower CA 90706','Payer Member ID: 12345678','12 Step Meeting','4 Children','30 Day Notice',
  '1300 Art Therapy','0815 Snack','Pulse Oximetry: 98','Diastolic Pressure 80','Anxiety Score 6',
  'Pain Score 4','Body Mass Index 23','Patient Health Questionnaire 6','Invoice ID: 4456',
  'Service Start Time: 09:00 AM','Service End Time: 10:00 AM','Pain Interference: 4',
  '12 Step Meeting | Speaker: Staff','0815 Snack | Location: Kitchen']){
  assert.equal(check(row),true,row);
  assert.equal(check(body,row,'Location: Office'),true,row);
 }
 for(const row of ['Beta Other 999','Jane Example 12345','999 OTHER, BETA','BRAVO J EXAMPLE 999',
  '214262 Beta Other','4512 Beta Other','0930 Beta Other','42 Beta Other','999 Beta Other','Accession PATID: 000999',
  'BRAVO EXAMPLE No. 999','EXAMPLE, BRAVO <000999>','BRAVO EXAMPLE (000999) Staff: Synthetic Staff',
  'BRAVO EXAMPLE (000999) Residential','Member ID: 12345678','Patient: Heart Rate 72','Patient: Respiratory Rate 16',
  'Respiratory Rate: 000999','Depression Score (6)','Craving Score #3',
  'Respiratory Rate: 16 PATID: 000999'])assert.equal(check(body,row),false,row);
});
test('continuation headings verify the chart tuple beside independent episode fields',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026'].join('\n');
 const check=(...rows)=>verifyPrintout([{text:first},{text:['Clinical Documentation - continued',...rows,
  'The fictional note continued.'].join('\n')}],v,identity).identity_ok;
 for(const suffix of [' Episode Number: 2',' (Episode No. 2) Page 2 of 2',' Episode #2',' Episode ID: 2',' Episode Number: (2)',
  ' Episode Number: 2 DOB: 01/02/1988','\nEpisode Number: 2',' - Episode Number: 2',' — Episode Number: 2',
  ' / Episode Number: 2',' | Episode Number: 2',', Episode Number: 2','/Episode Number: 2',': (Episode 2)',
  ' Episode #: (2)',' Episode: All Episodes',' Episode: 2 - Outpatient',' Episode: 2 (Outpatient)',
  ' Episode Number: 000002',' EP 2',' Episode 2 of 3',' Episode Status: Open',' Active Outpatient',
  ' Episode Opened 01/05/2026',' Episode Admit Date: 01/05/2026',' Episode: 1 Admission: 01/05/2026']){
  assert.equal(check(patient+suffix),true,suffix);
  assert.equal(check('BRAVO EXAMPLE (000999)'+suffix),false,suffix);
  assert.equal(check('ALPHA EXAMPLE (000999)'+suffix),false,suffix);
  assert.equal(check('BRAVO EXAMPLE (000123)'+suffix),false,suffix);
 }
 for(const suffix of [' Episode Number: 2 or 3',' Episode: 2 or 3',' Episode Number: 2 BRAVO EXAMPLE (000999)',
  ' Section Reference: 7',' Episode Number: 2 Patient ID: 999',' — Episode Number:',' / Episode 2 or 3',
  ' - Episode Number: 2 Patient ID: 999',' Episode: 2 (000999)',' Explanation UNKNOWN',
  ' Episode: All Episodes Program: Synthetic Site / BRAVO EXAMPLE {000999}',
  ' Episode: 2 Program: Synthetic Site / BRAVO EXAMPLE <000999>',
  ' Episode: 2 Program: Synthetic Site Chart: 000999'])assert.equal(check(patient+suffix),false,suffix);
 assert.equal(check('BRAVO EXAMPLE (000999) Explanation UNKNOWN'),false);
 assert.equal(check('ALPHA EXAMPLE 000123 Episode Number: 2'),true);
 assert.equal(check('BRAVO EXAMPLE 000999 Episode Number: 2'),false);
 for(const tail of ['', ' Episode 2', ' — Episode: Two', ' Room: 12']){
  assert.equal(check('000123 EXAMPLE, ALPHA'+tail),true,tail);
  assert.equal(check('000999 EXAMPLE, BRAVO'+tail),false,tail);
 }
 for(const [own,other] of [
  ['000123 - ALPHA EXAMPLE','000999 - BRAVO EXAMPLE'],
  ['(000123) ALPHA EXAMPLE','(000999) BRAVO EXAMPLE'],
  ['[000123] EXAMPLE, ALPHA','[000999] EXAMPLE, BRAVO'],
  ['ALPHA EXAMPLE (000123)','BRAVO EXAMPLE (000999)']
 ])for(const tail of [' | Treatment Team: East','; Review Unit = Central',' — Coverage Group: East',' Treatment Team: East']){
  assert.equal(check(own+tail),true,own+tail);
  assert.equal(check(other+tail),false,other+tail);
 }
 for(const tail of [' - Episode Number: 2',' / Episode ID: 3',', Episode Status: Active']){
  assert.equal(check('(000123) ALPHA EXAMPLE'+tail),true,tail);
  assert.equal(check('(000999) BRAVO EXAMPLE'+tail),false,tail);
 }
 assert.equal(check('000123 - BRAVO EXAMPLE | Treatment Team: East'),false);
 assert.equal(check('000123 - ALPHA EXAMPLE SMITH Treatment Team: East'),false);
 assert.equal(check('000123 - Alpha Example Treatment Team: East'),true);
 assert.equal(check('000123 - ALPHA EXAMPLE | Treatment Team: East PATID: 000999'),false);
 assert.equal(check('000123 - ALPHA EXAMPLE | Treatment Team: East / BRAVO EXAMPLE (000123)'),false);
 assert.equal(check('ALPHA EXAMPLE','(000123) Episode Number: 2'),true);
 for(const tail of [' (continued)',' Female, 34',' IOP',' Primary Counselor: Synthetic Staff',' Program: Synthetic Site (1942)',
  ' Episode: 2 Chart: 000123',' {000123}',' and EXAMPLE, ALPHA (000123)'])assert.equal(check(patient+tail),true,tail);
 for(const tail of [' (continued)',' Dx: F11.20',' Unknown Annotation',' Hawthorne Outpatient']){
  assert.equal(check('Narrative continues.','BRAVO EXAMPLE (000999)'+tail,'Further text.'),false,tail);
 }
 for(const tail of [' and BRAVO EXAMPLE (000999)',' / 999',' #999',' ID# 999',' Program: Synthetic Site [000999]',
  ' Program: Synthetic Site PATID: 000999',' Program: Synthetic Site BRAVO, EXAMPLE 999',
  ' Program: Synthetic Site / BRAVO EXAMPLE (000123)',' Program: Synthetic Site / 999']){
  assert.equal(check('Narrative continues.',patient+tail,'Further text.'),false,tail);
 }
 assert.equal(check('Program: Synthetic Site PATID: 000999'),false);
 assert.equal(check('DOB: 01/02/1988 Age: 38'),true);
 assert.equal(check('DOB: 01/02/1988 Age: 38 MRN: 000999'),false);
 assert.equal(check('Client reports that he moved from Fresno to','Los Angeles 2019','and has lived with family since then.'),true);
 assert.equal(check('Client reports that he moved from Fresno to','BETA OTHER 999','and has lived with family since then.'),false);
 assert.equal(check('Episode Number: 2','Program: BRAVO EXAMPLE (000999)',
  'The note discusses BRAVO EXAMPLE (000999) in a quotation.'),true);
});
test('clinical fields next to chart evidence retain their role',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026','The fictional patient attends meetings at'].join('\n');
 const check=(...rows)=>verifyPrintout([{text:first},{text:rows.join('\n')}],v,identity).identity_ok;
 for(const row of ['Status: Active   Episode ID: 2','Insurance: Medi-Cal   Member ID: 123456789',
  'Payer: L.A. Care   Member ID: 123456789','Staff: SMITH, JOHN   ID: 4412',
  'Location: Office   Client Name: EXAMPLE, ALPHA','Service Type: Collateral   Client: Not present',
  patient+' Counselor: SMITH, JOHN',patient+' Site: Hawthorne, CA',
  'Alcoholics Anonymous 2019 and attends weekly.','12 Step Meeting','2 Weeks Sober','3 Daughters',
  '0800 Vitals Taken','0900 Client Left Facility']){
  assert.equal(check(row,'The fictional note continued.'),true,row);
 }
 const body=(row)=>check('The fictional note began.',row,'The fictional note continued.');
 for(const tail of ['attended group today.','Hawthorne Clinic','Long Beach, CA 90805','Room #12','Session 2 / 12','Day 45 of 90']){
  assert.equal(body(patient+' '+tail),true,tail);
  assert.equal(body('BRAVO EXAMPLE (000999) '+tail),false,tail);
 }
 for(const row of ['Insurance: Medi-Cal   Patient ID: 9','Location: Office   Client Name: EXAMPLE, BRAVO',
  'Staff: SMITH, JOHN   PATID: 9','Location: Office   ID: 9',
  patient+' Counselor: SMITH, JOHN | PATID: 9',patient+' / 9',patient+' #9',
  patient+' / BRAVO EXAMPLE',patient+' Unassigned value 9','#000999 Bravo Example']){
  assert.equal(body(row),false,row);
 }
});
test('chart tuples survive collapsed fields and keep scoped numbers in clinical roles',()=>{
 for(const [form,date] of [['Progress Note Printout','Date of Service'],['Patient Medications Printout','Medication Review Date']]){
  const request={...v,form};
  const first=[form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
   date+': 07/08/2026','The fictional patient described their goals.'].join('\n');
  const check=(row,body=false)=>verifyPrintout([{text:first},{
   text:[...(body?['Continued the synthetic discussion.']:[]),row,'Location: Clinic'].join('\n')
  }],request,identity).identity_ok;
  for(const field of ['Treatment Team: Synthetic Staff','Clinician: Synthetic Staff','Wing: North','Cohort 7',
   'Recovery Bridge Housing','see prior page']){
   for(const gap of [' ','   ','\n']){
    assert.equal(check('000123 Alpha Example'+gap+field),true,field);
    assert.equal(check('000999 Beta Other'+gap+field),false,field);
   }
  }
  for(const row of ['OTHER, BETA 000999 Recovery Bridge Housing','OTHER, BETA 000999 see prior page',
   '000999; OTHER, BETA','000123 Alpha Example Smith Clinic 2','Client #000999','Chart Number: 000999',
   ...['OTHER, AL 70412','OTHER, PA 70412','OTHER, BETA 000999 Treatment Team: East',
    'Clinician: SMITH, JOHN PATID: 000999','Unit 3B / OTHER, BETA (000999)'].map(tail=>patient+' '+tail)]){
   assert.equal(check(row),false,row);
   assert.equal(check(row,true),false,row);
  }
  for(const row of ['Chart Number: 000123',patient+' Client ID 123 Episode 2','1200 Walnut Ave Apt 204',
   'Pain Severity: 4','Craving Strength: 5','Days Since Last Use: 14',
   '24 Hour Supervision','2 Late Arrivals','1000 Anger Management','988 Called','Clinician: SMITH, JOHN',
   ...['Hawthorne, CA 90250','Long Beach CA 90805','Hawthorne Clinic 2','Unit 3B','Week 6 of 12','IOP 3x weekly'].map(tail=>patient+' '+tail)])
   assert.equal(check(row),true,row);
  assert.equal(check(patient+' attended group today.'),false);
  assert.equal(check('Narrative begins.\n'+patient+' attended group today.\nNarrative continues.',true),true);
 }
});
test('chart delimiters, record roles and episode dates keep independent meanings',()=>{
 for(const [form,field] of [['Progress Note Printout','Date of Service'],['Patient Medications Printout','Medication Review Date']]){
  const request={...v,form};
  const first=[form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
   field+': 07/08/2026','Fictional note starts.'].join('\n');
  const check=(row,body=false)=>verifyPrintout([{text:first},{text:[
   ...(body?['The discussion continued.']:[]),row,'Location: Clinic','Discussion ends.'
  ].join('\n')}],request,identity);
  for(const row of ['000123:EXAMPLE, ALPHA | Pod: D','123/EXAMPLE, ALPHA - Intake Date: 05/01/2018',
   '000123 — EXAMPLE, ALPHA | Episode: 3 Opened: 01/05/2026 Closed:',
   patient+' - on 01/02/1998',patient+'   Episode Num: 3 ASAM: 3.5',
   patient+'   No. 000123','Screening Hours: 25','Respirations Per Minute: 13','14 / 28','5 Weekend Pass']){
   const result=check(row);
   assert.equal(result.identity_ok,true,row);assert.equal(result.dates_ok,true,row);
   assert.deepEqual(result.document_dates,['2026-07-08'],row);
  }
  for(const row of ['8137/OTHER, BETA Unknown Queue 14','9: Other, Beta Visitor Queue 4',
   '123 / EXAMPLE, ALPHA | PATID: 000999',patient+' - on 01/02/1998 Client ID: 999',
   patient+'   No. 000122','OTHER, HOUSE 2026','Other House 2026']){
   assert.equal(check(row).identity_ok,false,row);
   assert.equal(check(row,true).identity_ok,false,row);
  }
  for(const role of ['&','c/o','Parent:','Site:']){
   const raw=role+' OTHER, BETA (000999)';
   const result=verifyPrintout([{text:first.replace(field+':',raw+'\n'+field+':')}],request,identity);
   assert.equal(result.identity_ok,false,raw);
  }
  for(const relation of ['merged from','duplicate of']){
   const beneath=id=>verifyPrintout([{text:first.replace(field+':',relation+' '+id+'\n'+field+':')}],request,identity);
   assert.equal(beneath('900002').identity_ok,false,relation);
   assert.equal(beneath('000123').identity_ok,true,relation);
  }
 }
});
test('typed chart values bind to captions within one physical page',()=>{
 for(const [form,field] of [['Progress Note Printout','Date of Service'],['Patient Medications Printout','Medication Review Date']]){
  const request={...v,form};
  const p1=[form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
   field+': 07/08/2026','The visit began.'].join('\n');
  const check=(...rows)=>verifyPrintout([{text:p1},{text:['Page 2 of 2',...rows].join('\n')}],request,identity).identity_ok;
  for(const [id,name,want] of [['000123','EXAMPLE, ALPHA',true],['000999','EXAMPLE, BRAVO',false],
   ['000123','EXAMPLE, BRAVO',false],['000999','EXAMPLE, ALPHA',false]]){
   assert.equal(check('Medical Record No.',id,'Patient Full Name (Last, First)',name),want);
   assert.equal(check('Medical Record Number (MRN)','Name of Patient',id,name),want);
   assert.equal(check('Chart Number / Client Name',id+' '+name),want);
   assert.equal(check('Medical Record No.: '+id,'Patient Full Name (Last, First): '+name),want);
  }
  assert.equal(check('Patient First Name: ALPHA','Patient Last Name: EXAMPLE','Patient Number: 000123'),true);
  assert.equal(check('Patient First Name','BRAVO','Patient Last Name','EXAMPLE','Patient Number','000123'),false);
  assert.equal(check('000999','BRAVO EXAMPLE','Treatment Team: East'),false);
  assert.equal(check('Medical Record No.','Patient Full Name (Last, First)','EXAMPLE, ALPHA'),false);
  assert.equal(check('Medical Record No.','000123','Patient Full Name (Last, First)','Care coordination resumed.'),false);
  assert.equal(check('The patient discussed a medical record number with staff.','Lab Accession ID: 900002'),true);
  assert.equal(check('42 CFR Part 2'),true);
  assert.equal(verifyPrintout([{text:p1+'\nMedical Record No.'},{text:'000123\nPage 2 of 2'}],request,identity).identity_ok,false);
 }
});
test('visible columns separate chart subjects, typed annotations, and secondary identifiers',()=>{
 const first=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,
  'Date of Service: 07/08/2026','The fictional note began.'].join('\n');
 const banner='Clinical Documentation - continued',continued='The fictional note continued.';
 const check=(...rows)=>verifyPrintout([{text:first},{text:rows.join('\n')}],v,identity).identity_ok;
 const afterPatient=(row)=>verifyPrintout([{text:first.replace('Date of Service:',row+'\nDate of Service:')}],v,identity).identity_ok;
 for(const [own,other] of [['000123 Alpha Example','9 Beta Other'],['[000123] EXAMPLE, ALPHA','[000999] OTHER, BETA'],
  ['(000123) EXAMPLE, ALPHA','(000999) OTHER, BETA'],[patient,'OTHER, BETA (000999)']]){
  for(const tail of ['Recovery Bridge Housing','Episode: 2 - Recovery Bridge Housing','Treatment Team: Synthetic Staff','(page 2)']){
   assert.equal(check(banner,own+'   '+tail,continued),true,own+' '+tail);
   assert.equal(check(banner,other+'   '+tail,continued),false,other+' '+tail);
   assert.equal(check(continued,other+'   '+tail,continued),false,other+' '+tail);
  }
 }
 for(const row of ['Pulse Oximetry: 98 and stable','AUDIT Score: 12 / moderate risk','Wake Time 0630 and breakfast',
  'Harbor UCLA 2023 and has not returned since.','Rent Paid 950','2 Week Follow Up','1400 Gym',
  '000123 Alpha Example see prior page','(000123)Alpha Example see prior page','Chart: [000123]'])
  assert.equal(check(row,continued),true,row);
 for(const row of ['Chart: 9','Chart: (9)','Chart: [000999]','OTHER, BETA; 9','OTHER, BETA Medical Record Number 900002',
  'OTHER, BETA (000999) was seen today.','AUDIT Score: 12 | PATID: 9','AUDIT Score: 12 / 9',
  patient+'   Bed: 4 Beta Other 9',patient+'   Bed: 4 Beta Other 9 appears here.',patient+'   Program: 1200 Synthetic Ave (900002)',
  patient+'   Episode: 2 - 9','9 Beta Other   Unfamiliar title','9 Beta Other review on next page',
  '(9)Beta Other see prior page','90 Day Holder'])
  assert.equal(check(continued,row,continued),false,row);
 for(const row of ['Episode: 2 Chart 9','Episode: 2 - 9','duplicate chart 9','Roommate: OTHER, BETA (000999)',
  '; OTHER, BETA (000999)','Page 2 000999'])assert.equal(afterPatient(row),false,row);
 assert.equal(afterPatient('Episode: 2 Chart 000123'),true);
 assert.equal(check('The note discussed OTHER, BETA (000999) as a narrative reference.',continued),true);
});
test('printed parameter ranges include contiguous intervals and stop at independent details',()=>{
 const check=(...rows)=>verifyPrintout([{text:[v.form.toUpperCase(),params,...rows,'Provider: '+provider,
  'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026'].join('\n')}],v,identity).dates_ok;
 for(const rows of [['  7/10/2026 - 7/11/2026'],['inclusive','  7/10/2026 - 7/11/2026'],
  ['or','7/10/2026 - 7/11/2026'],['Jul 10, 2026','- Jul 11, 2026']])assert.equal(check(...rows),false,rows.join('\n'));
 for(const rows of [['Printed: 11/23/2026 9:15 AM','Visit history','7/10/2026 - 7/11/2026'],
  ['7/10/2026 synthetic follow-up entry.'],['and 2 other entries followed.']])assert.equal(check(...rows),true,rows.join('\n'));
});
test('stacked chart fields bind by caption and keep unresolved values on review',()=>{
 const name='ALPHA EXAMPLE',id='000123';
 for(const [form,dateLabel] of [['Progress Note Printout','Date of Service'],['Patient Medications Printout','Medication Review Date']]){
  const head=[form.toUpperCase(),params,'Provider: '+provider];
  const date=dateLabel+': 07/08/2026';
  const body=['Treatment Team: East','The synthetic note continued.','Final - Electronically Signed: 07/08/2026; 09:00 AM Date/Time: SYNTHETIC SIGNER'];
  const first=[...head,'Patient Name (PATID): '+patient,date].join('\n');
  const check=(layout)=>verifyPrintout([{text:first},{text:['Clinical Documentation - continued',...layout,...body].join('\n')}],
   {...v,form},identity).identity_ok;
  for(const layout of [
   ['Chart Number',id,'Client Name',name],['Client Name:',name,'Chart ID:',`[${id}]`],
   ['Chart Number   Client Name',id,name],['Client Name | Chart Number',name+'   '+id],
   ['Chart Number Client Name',id+'   '+name],['Chart Number','Client Name',id,name],[id,'EXAMPLE, ALPHA']
  ]){
   assert.equal(check(layout),true,layout.join(' / '));
   const only=[...head,...layout,date,...body].join('\n');
   assert.equal(verifyPrintout([{text:only}],{...v,form},identity).identity_ok,true,layout.join(' / '));
  }
  for(const layout of [
   ['Chart Number','000999','Client Name',name],['Chart Number',id,'Client Name','BRAVO EXAMPLE'],
   ['Chart Number   Client Name','000999','BRAVO EXAMPLE'],['Client Name   Chart Number',id,name],
   ['Chart Number   Client Name', id],['Chart Number','Client Name',name],['Chart NumberClient Name','9BRAVO EXAMPLE'],
   ['Chart Number   Chart ID',id,id],['Client Name   Chart Number',name,'(9)'],
   ['Chart Number',id,'Client Name',''],['Chart Number',id,'Client Name',name,'Chart ID','9'],
   ['000999','EXAMPLE, BRAVO']
  ])assert.equal(check(layout),false,layout.join(' / '));
 }
});
test('catalogued patient fields distinguish chart IDs, episode suffixes and qualified IDs',()=>{
 const text=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026','Note: Synthetic narrative.'].join('\n');
 const check=extra=>verifyPrintout([{text},{text:extra}],v,identity).identity_ok;
 for(const field of vendorConflicts)assert.equal(check(field),false,field);
 for(const field of [
  'Client Name\n(PATID)\n:\n\nDOB:\nEXAMPLE, ALPHA\n(000123)',
  'Patient Name (ID): EXAMPLE, ALPHA\nMember ID:\n[000123]',
  'Client: EXAMPLE, ALPHA (123)\nClient ID # 123\nPATID-EP: [000123-99]',
  'Transferred from sibling chart PATID: 999 last year.',
  'Payer Member ID: (456)\nInsurance:\nMember ID: 456\nPolicy ID: [456]\nGuardian Client ID: 456\nGuardian: EXAMPLE, BRAVO (456)',
  'Client: reported feeling better.\nThe patient brought a form mentioning Client ID: 456 for discussion.\nDiscussed the form.  PATID: 456 was quoted in the note.'
 ])assert.equal(check(field),true,field);
 for(const field of ['PATID: 999','PATID-EP: 123','PATID-EP: 123-1-2','Client ID: 123-1','Member ID:','Client: EXAMPLE, BRAVO','Client ID: 123 Member ID: 456'])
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
  const good=check(field.toUpperCase().replace(' ','\n')+' =\n 07/09/2026    Provider: '+provider+'\nAnd the note continues.');
  assert.equal(good.identity_ok,true);assert.equal(good.dates_ok,true);
  assert.deepEqual(good.document_dates,['2026-07-08','2026-07-09']);
  assert.equal(check(field+' - 07/09/2026').dates_ok,true);
  assert.equal(check(field+' - 07/10/2026').dates_ok,false);
  for(const value of [
   '07/10/2026','','07/09/2026x','07/09/2026 - 07/10/2026','07/09/2026 – 07/10/2026',
   '07/09/2026 through 07/10/2026','07/08/2026 through 07/09/2026','07/09/2026 through',
   '07/09/2026\nthrough 07/10/2026','07/09/2026\nthrough\n07/10/2026','07/09/2026\n07/10/2026',
   '07/09/2026\nthrough July 10, 2026','07/09/2026\nJuly 10, 2026'
  ])assert.equal(check(field.toUpperCase()+': '+value).dates_ok,false,value);
 }
});

test('structured visit details preserve one clinical date and expose conflicting fields',()=>{
 const prefix=[v.form.toUpperCase(),params,'Provider: '+provider,'Patient Name (PATID): '+patient].join('\n');
 const check=value=>verifyPrintout([{text:prefix+'\nDate of Service: '+value}],v,identity);
 for(const value of [
  '07/08/2026   Location: Office','07/08/2026 Duration: 50',
  '07/08/2026 10:00 AM - 10:50 AM','07/08/2026 (Wednesday)','07/08/2026, 10:00 AM',
  '07/08/2026 - 07/08/2026','07/08/2026 through 7/8/2026',
  '07/08/2026 Start Time: 10:00 AM','07/08/2026 CPT Code: H0005',
  '07/08/2026 (Wednesday) Location: Office Duration: 50 Start Time: 10:00 AM CPT Code: H0005'
 ]){
  const result=check(value);
  assert.equal(result.identity_ok&&result.dates_ok,true,value);
  assert.deepEqual(result.document_dates,['2026-07-08']);
 }
 for(const value of [
  '07/08/2026 (Thursday)','07/08/2026 11:30 PM - 1:00 AM',
  '07/08/2026 10:00 AM - 07/10/2026 10:50 AM',
  '07/08/2026 - 07/09/2026','07/10/2026 - 07/10/2026',
  '07/08/2026 Location: Office through July 10, 2026',
  '07/08/2026 Duration: 50 through 07/10/2026',
  '07/08/2026 Location: Office\nthrough July 10, 2026',
  '07/08/2026 Location: Office\nthrough July\n10, 2026',
  '07/08/2026 Location: Office Date of Service: 07/10/2026',
  '07/08/2026\n07/15/2026\nNext appointment'
 ])assert.equal(check(value).dates_ok,false,value);
 for(const value of [
  '07/08/2026 10:00 AM - 10:50 AM Patient Name (PATID): Bravo Example (000999)',
  '\n07/08/2026 Location: Office Chart #: 000999',
  '07/08/2026 (Wednesday) CPT Code: H0005 Provider: Different Provider'
 ])assert.equal(check(value).identity_ok,false,value);
 const extraInitial=prefix.replace('Patient Name (PATID): '+patient,'Patient Name (PATID): EXAMPLE, ALPHA J (000123)');
 assert.equal(verifyPrintout([{text:extraInitial+'\nDate of Service: 07/08/2026'}],v,identity).identity_ok,false);
});

test('corroborating printout fields preserve matching names, qualified identifiers and clock times',()=>{
 const prefix=[v.form.toUpperCase(),params,'Provider: '+provider].join('\n')+'\n';
 const date='Date of Service: 07/08/2026';
 const check=(header,extra='')=>verifyPrintout([{text:prefix+[header,date,extra].join('\n')}],v,identity);
 const complete='Patient Name (PATID): '+patient;
 for(const value of ['Client: ALPHA EXAMPLE','Patient Name: EXAMPLE, ALPHA','Guardian: EXAMPLE, PARENT (000777)','Medi-Cal Member ID: 91234567A'])
  assert.equal(check(complete,value).identity_ok,true,value);
 for(const value of ['Client: BRAVO EXAMPLE','Patient Name: EXAMPLE, BRAVO','Client: Doing Well Today','Member ID: 91234567A','MRN: 000123-2','MRN: N/A'])
  assert.equal(check(complete,value).identity_ok,false,value);
 assert.equal(check('Patient Name: EXAMPLE, ALPHA').identity_ok,false);
 assert.equal(check(complete+'    Program: Synthetic Program (4401)    Episode #: (2)').identity_ok,true);
 for(const value of ['DOS 07/01/2026 was rescheduled per client request.','Date of Service: 07/08/2026 10:30 AM','Service Date/Time: 07/08/2026 10:00'])
  assert.equal(check(complete,value).dates_ok,true,value);
 for(const value of ['DOS: 07/01/2026 was rescheduled per client request.','Service Date/Time: 07/10/2026 10:00','Date of Service: 07/08/2026 10:30 AM through 07/10/2026'])
  assert.equal(check(complete,value).dates_ok,false,value);
 assert.equal(check(complete,'Service Date/Time: 07/09/2026 MRN: 000999').identity_ok,false);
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
    for(const field of ['document_date','service_date']){
     const changed=structuredClone(d);
     changed.documents[0][field]='2025-07-08';
     await save(changed);await assert.rejects(readDocuments(store,dir,{snapshot_id:id}),{code:'DOCUMENT_IDENTITY_REVIEW'});
    }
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
    for(const text of ['BRAVO EXAMPLE (000999)\nDate of Service: 07/09/2026','Date of Service: 07/09/2026 through 07/10/2026']){
     const changed=structuredClone(d);changed.pages.push({page:2,text});
     changed.verification.document_dates=['2026-07-08','2026-07-09'];
     await save(changed);await assert.rejects(readDocuments(store,dir,{snapshot_id:id}),{code:'DOCUMENT_IDENTITY_REVIEW'});
    }
    await save(d);assert.equal((await readDocuments(store,dir,{snapshot_id:id})).rows.length,1);saved=d;original=pdf;
   }
  }finally{await ctx.close();}
 });
 await renderer.close();
 assert.deepEqual(await readFile(saved.pdf.source_file),original);
});
