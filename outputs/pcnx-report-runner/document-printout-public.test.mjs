import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,rm,stat,truncate,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {catalogBrowser} from './catalog-browser.fixture.mjs';
import {origin,provider,Runner} from './report.mjs';
import {viewerOrigin} from './report-viewer-proof.mjs';
import {createServer} from './server.mjs';
import {readDocuments} from './document-store.mjs';
import {inspectPrintout,maxPrintoutBytes} from './printout-io.mjs';
import {verifyPrintout} from './document-printout.mjs';
import {validateDocuments} from './documents.mjs';

const patient='ALPHA EXAMPLE (000123)',other='BRAVO EXAMPLE (000999)';
const filters={action:'printout',patid:'000123',form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-09'};
const banner='<div>AVPM | DIVI | Synthetic only</div><button>Logout</button>';
const viewer=viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?synthetic';
const form=banner+`<input aria-label="PATID search" value="${patient}"><button>Select Provider(s) Clear</button>
 <div role="option" class="ui-state-highlight">${provider}</div><input aria-label="Start Date date"><input aria-label="End Date date">
 <button id="nxSubmitButton_USER_Report108" onclick="window.open('${viewer}')">Process</button><button>Discard</button>`;
const home=banner+`<input aria-label="What can I help you find?" oninput="patients.hidden=this.value!=='000123';docChoices.hidden=this.value!=='Progress Note Printout'">
 <table id="patients" hidden><tr onclick="patients.hidden=true;chart.hidden=false"><td>${patient}</td></tr></table>
 <table id="docChoices" hidden><tr><td><button>Undock Progress Note Printout</button></td><td onclick="openForm()">Progress Note Printout</td></tr></table>
 <div id="chart" hidden><a href="#" aria-label="Client Name">${patient}</a><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 000123</li></ul>
 <select aria-label="Header Episode"><option>All Episodes</option></select></div>
 <script>window.openForm=()=>{location.hash='/form/printout';document.body.innerHTML=${JSON.stringify(form)}};</script>`;
const toolbar=`<button onclick="opts.hidden=false">Export</button><div id="opts" hidden>
 <select id="FormatOptions"><option>Adobe Acrobat (PDF)</option></select><button onclick="location.href='/download'">Ok</button></div>`;
const first=[filters.form.toUpperCase(),
 `Parameters Selected: Patient: ${patient}, Date Range: 7/8/2026 - 7/9/2026`,
 'Provider: '+provider,'Patient Name (PATID): '+patient,'Date of Service: 07/08/2026 (Wednesday) Location: Office',
 'Date of Service: 07/08/2026 - 07/08/2026',
 'Final - Electronically Signed: 07/11/2026; 09:30 AM Date/Time: SYNTHETIC SIGNER','Invented entry'];
const paragraphs=lines=>lines.map(line=>`<p>${line}</p>`).join('');
// The SVG uses only paths to paint synthetic digits 999 alongside an extractable page number.
const outline='<svg width="90" height="30"><path d="M0 0h20v30h-5V16H0Z M30 0h20v30h-5V16H30Z M60 0h20v30h-5V16H60Z"/></svg>';
const numbered='Page 2 of 2';
const pageBreak=content=>`<div style="break-before:page">${content}</div>`;
const hash=b=>createHash('sha256').update(b).digest('hex');

const secondNote=['Patient Name (PATID): '+patient,'Note Type: Second invented note','Date of Service: 07/09/2026','Beginning of second note.'];
const secondSigner='Final - Electronically Signed: 07/10/2026; 11:00 AM Date/Time: SECOND SYNTHETIC SIGNER';
for(const [name,continuation,review,extra] of [
 ['matching padded heading and ordinary narrative',[
  [patient,'Service Date/Time: 07/09/2026 10:00 AM - 10:50 AM CPT Code: H0005','Client: ALPHA EXAMPLE'],
  ['PROBLEM (1)','DOS 07/01/2026 was rescheduled per client request.',`The note quotes the name “${other}”.`,
   'Transferred from sibling chart PATID: 999 last year.']
 ]],
 ['different patient heading',[[other,'Date of Service: 07/09/2026']],{identity:false,dates:true}],
 ['different patient between narrative lines',[['Narrative continues.',other,'Narrative continues.']],{identity:false,dates:true}],
 ['different patient followed by text about a quotation',[['Narrative continues.',other,'The name was quoted above.']],{identity:false,dates:true}],
 ['different patient with adjacent demographics',[['Clinical Documentation - continued',other+'   DOB: 01/02/1988','Note Type: Individual']],{identity:false,dates:true}],
 ['matching continuation heading with episode number',[['Clinical Documentation - continued',patient+'   Episode Number: 2',
  'Narrative continued on page two.']],null,{continuationText:'Narrative continued on page two.',legacyIdentity:true}],
 ['different patient continuation heading with episode number',[['Clinical Documentation - continued',other+'   Episode Number: 2',
  'Narrative continued on page two.']],{identity:false,dates:true},{legacyIdentity:true}],
 ['matching continuation heading with episode after a slash',[['Clinical Documentation - continued',patient+' / Episode Number: 2',
  'Narrative continued on page two.']],null,{continuationText:'Narrative continued on page two.',legacyIdentity:true}],
 ['different patient continuation heading with episode after a slash',[['Clinical Documentation - continued',other+' / Episode Number: 2',
  'Narrative continued on page two.']],{identity:false,dates:true},{legacyIdentity:true}],
 ['matching continuation heading with episode after an em dash',[['Clinical Documentation - continued',patient+' — Episode Number: 2',
  'Narrative continued on page two.']],null,{continuationText:'Narrative continued on page two.',legacyIdentity:true}],
 ['different patient continuation heading with episode after an em dash',[['Clinical Documentation - continued',other+' — Episode Number: 2',
  'Narrative continued on page two.']],{identity:false,dates:true},{legacyIdentity:true}],
 ['matching continuation with respiratory and assessment measurements',[['Narrative continues.',
  'Respiratory Rate: 16','Respiratory Rate: 16 breaths per minute','Depression Score: 6','Fall Risk: 4',
  'Recovery Capital: 32','Craving Score: 3','Narrative continued.']],null,{continuationText:'Craving Score: 3',legacyIdentity:true}],
 ['matching continuation with an all-episodes annotation and typed note fields',[['Clinical Documentation - continued',
  patient+' Episode: All Episodes','Accession ID: 123456','0800 Methadone Dosed','Abstinent Since 2019','Narrative continued.']],
  null,{continuationText:'0800 Methadone Dosed',legacyIdentity:true}],
 ['different patient with an unpadded number-first heading',[['Narrative continues.','4512 Beta Other','Narrative continued.']],
  {identity:false,dates:true},{legacyIdentity:true}],
 ['matching continuation heading with a second chart in the episode tail',[['Clinical Documentation - continued',
  patient+' Episode: 2 Program: Synthetic Site / BRAVO EXAMPLE {000999}','Narrative continued.']],
  {identity:false,dates:true},{legacyIdentity:true}],
 ['ambiguous continuation heading with a competing episode value',[['Clinical Documentation - continued',patient+'   Episode Number: 2 or 3',
  'Narrative continued on page two.']],{identity:false,dates:true},{legacyIdentity:true}],
 ['ambiguous continuation heading with an unrecognized field',[['Clinical Documentation - continued',patient+'   Section Reference: 7',
  'Narrative continued on page two.']],{identity:false,dates:true}],
 ['different patient with a tight chart identifier',[['Clinical Documentation - continued','BRAVO EXAMPLE(000999)','Note Type: Individual']],{identity:false,dates:true}],
 ['different patient with an adjacent page counter',[['Narrative continues.',other+' Page 2 of 3','The note continued.']],{identity:false,dates:true}],
 ['different patient with a bare unbracketed identifier',[['Narrative continues.','BRAVO EXAMPLE 999','The note continued.']],{identity:false,dates:true}],
 ['ambiguous title-case chart tuple between narrative lines',[['Narrative continues.','Beta Other 999','The note continued.']],
  {identity:false,dates:true},{legacyIdentity:true}],
 ['labelled vitals, group numbers and time-first activities',[['Narrative continues.','Heart Rate: 72','Pain Level: 7',
  'Matrix Group #4','0800 Vitals taken','Payer Member ID: 12345678','Narrative continued.']],null,
  {continuationText:'0800 Vitals taken',legacyIdentity:true}],
 ['different patient with an explicitly labelled identifier',[['Narrative continues.','BRAVO EXAMPLE ID#: 000999 (Episode 2)','The note continued.']],{identity:false,dates:true}],
 ['different patient with a Group Note suffix',[['Narrative continues.',other+' - Group Note','The note continued.']],{identity:false,dates:true}],
 ['different patient with an unbracketed slash identifier',[['Narrative continues.','Bravo Example / 000999','The note continued.']],{identity:false,dates:true}],
 ['different patient with a number-first chart heading',[['Narrative continues.','(000999) BRAVO EXAMPLE','The note continued.']],{identity:false,dates:true}],
 ['different patient with a qualified bracket identifier and admission field',[['Narrative continues.',
  'Name: BRAVO EXAMPLE (PATID: 000999) Admission Date: 01/02/2026','The note continued.']],{identity:false,dates:true}],
 ['an ambiguous unlabelled curriculum-shaped line',[['Narrative continues.','Seeking Safety (12)','The note continued.']],{identity:false,dates:true}],
 ['matching unbracketed identity with adjacent page and age fields',[['ALPHA EXAMPLE 000123 Page 2 of 3 Age: 36',
  'The fictional note continued.']],null,{continuationText:'The fictional note continued.'}],
 ['matching demographic header with independent dated detail',[['Clinical Documentation - continued','ALPHA EXAMPLE(000123) DOB: 01/02/1988',
  'The fictional note continued.']],null,{formatRows:['Printed: 11/23/2026 9:15 AM','Prior visit summary','7/10/2026 - 7/11/2026'],
  continuationText:'The fictional note continued.'}],
 ['an unlabelled site-shaped tuple',[['Synthetic Program (4401)']],{identity:false,dates:true}],
 ['qualified staff and site with ordinary numbered prose',[['EXAMPLE, JANE LMFT (12345)','Program: Synthetic Program (4401)',
  'Client attended group and completed worksheet (3)']],null,{inlineRange:' Printed: 11/23/2026 9:15 AM',continuationText:'completed worksheet (3)'}],
 ['short clinical counts, qualified staff and explicit prose',[['Goal (1)','Naltrexone (50).','Jane Example, CADC-II (12345)',
  'Jane Example, RADT (12345)','Staff ID#: 456','Parent: Example Person (3105551234)',
  `The note quotes the name “${other}”.`]],null,{continuationText:'The note quotes the name'}],
 ['ordinary numbered narrative and clinical fields',[['The fictional note continued.','has been sober since 2019.','Blood Pressure 120',
  'CPT Code 90837','Los Angeles, CA 90044','Referral ID 4512','CalOMS ID 55120']],null,{continuationText:'Blood Pressure 120'}],
 ['ordinary numbered record fields and labelled prose',[['Note ID: 123456','Treatment Plan ID: 9','Crisis Intervention (30)',
  'Jane Example, CADC-CAS (12345)','Client: reported an income of 1500.']],null,{continuationText:'reported an income'}],
 ['timed dosing notes and numbered laboratory records',[['Narrative continues.','0800 Methadone dosed',
  'Medication given 0800','Specimen ID: 123456','Bed ID: 104','PO BOX 1234']],null,{continuationText:'0800 Methadone dosed'}],
 ['different patient heading across clinical fields',[['Clinical Documentation',other,'Note Type: Individual','Date of Service: 07/09/2026']],{identity:false,dates:true}],
 ['two printed parameter ranges',[],{identity:true,dates:false},{inlineRange:' and 7/10/2026 - 7/11/2026'}],
 ['a wrapped printed parameter extension',[],{identity:true,dates:false},{wrappedRange:['and','7/10/2026 - 7/11/2026']}],
 ['a competing standalone parameter range',[],{identity:true,dates:false},{wrappedRange:['     7/10/2026 - 7/11/2026']}],
 ['an ambiguous later date on the same page',[],{identity:true,dates:true},{append:secondNote.slice(2)}],
 ['two signed notes starting on one page',[[numbered,'Second note continued.',secondSigner]],null,{append:secondNote}],
 ['a second note preamble whose date crosses the page break',[[numbered,...secondNote.slice(2),'Second note continued.',secondSigner]],
  null,{append:secondNote.slice(0,2),crossesBreak:true}],
 ['competing new-note preambles across the page break',[[...secondNote.slice(0,1),'Note Type: Competing preamble',...secondNote.slice(2),secondSigner]],
  {identity:true,dates:true},{append:secondNote.slice(0,2)}],
 ['service interval through an outside date',[['Date of Service: 07/09/2026 through 07/10/2026']],{identity:true,dates:false}],
 ['an image-only clinical page',[[other,'Date of Service: 07/10/2026']],{identity:false,dates:false,scan:true}],
 ['a raster clinical page with an extractable number',[[other,'Date of Service: 07/10/2026']],{identity:false,dates:false,scan:true,numbered:true}],
 ['outlined glyphs with an extractable number',[[numbered,outline]],{identity:false,dates:false}]
])test('public multipage printout rejects or reads '+name,{timeout:120000},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-printout-public-'));
 let app,browser,ctx;
 t.after(async()=>{
  await ctx?.close();
  await browser?.close();
  await app?.close({forceWorkerReview:true});
  assert.ok(!app?.server.listening);
  await rm(dir,{recursive:true,force:true});
 });
 browser=await catalogBrowser();
 const render=await browser.newPage();
 const opening=[...first,...(extra?.append??[])];
 if(extra?.inlineRange)opening[1]+=extra.inlineRange;
 if(extra?.wrappedRange)opening.splice(2,0,...extra.wrappedRange);
 if(extra?.formatRows)opening.splice(2,0,...extra.formatRows);
 await render.setContent(paragraphs(opening)+continuation.map(lines=>pageBreak(paragraphs(lines))).join(''));
 if(review?.scan)await render.evaluate(({lines,pageNumber})=>{
  const canvas=document.createElement('canvas'),drawing=canvas.getContext('2d');
  canvas.width=600;canvas.height=120;
  drawing.font='20px Arial';
  lines.forEach((text,i)=>drawing.fillText(text,10,30+i*35));
  document.querySelector('div').replaceChildren(canvas,...(pageNumber?[document.createTextNode(pageNumber)]:[]));
 },{lines:continuation[0],pageNumber:review.numbered?numbered:null});
 const pdf=await render.pdf();
 await render.close();

 ctx=await browser.newContext({acceptDownloads:true,serviceWorkers:'block'});
 await ctx.routeWebSocket('**/*',ws=>ws.close());
 let downloads=0;
 await ctx.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===viewerOrigin&&url.pathname==='/download'){
   downloads++;
   return route.fulfill({contentType:'application/pdf',headers:{'Content-Disposition':'attachment; filename=fixture.pdf'},body:pdf});
  }
  return route.fulfill({contentType:'text/html',body:url.origin===origin?home:
   url.pathname==='/controls'?toolbar:'<iframe id="Viewer" src="/controls"></iframe>'});
 });
 const anchor=await ctx.newPage();
 await anchor.goto(origin+'/#/home');
 const runner=new Runner(dir);
 Object.assign(runner,{page:anchor,browser,ctx,headless:true,
  auth:{saved:false,cfg:{headless:true,reuse_session:false,auto_sign_in:false}},canAutoSignIn:async()=>false});
 runner.open=async()=>runner.status();
 const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
 app=await createServer({port:0,stateDir:dir,downloads:dir,runner,ownershipKernel,
  browserWorkers:1,alertWebhook:'',workflowBridge:{close:async()=>{}}});
 const post=async(route,body)=>{
  const response=await fetch(app.base+route,{method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
 };
 const sub=await post('/api/patient/documents',filters);
 assert.equal(sub.status,202);
 const job=await app.queue.wait(sub.data.id,{timeoutMs:55000});
 const saved=await post('/api/patient/documents/read',{snapshot_id:job.id,expected_action:'printout'});
 assert.equal(downloads,1,job.code??job.message);
 const evidence=path.join(dir,'private','documents',job.id);
 assert.deepEqual(await readFile(evidence+'.pdf'),pdf);
 if(extra?.legacyIdentity){
  const snapshot_id=randomUUID(),file=path.join(path.dirname(evidence),snapshot_id);
  const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',header:patient,episode_scope:'All Episodes',verified_in_chart_header:true};
  const pages=(await inspectPrintout(pdf,()=>new Error('Synthetic episode fixture could not be inspected'))).map(({page,text})=>({page,text}));
  const verification={...verifyPrintout(pages,filters,identity),identity_ok:true};
  const source_file=file+'.json',meta={source_file:file+'.pdf',sha256:hash(pdf),bytes:pdf.length};
  const legacy=JSON.stringify({action:'printout',form:filters.form,identity,pages,verification,pdf:meta,
   request:{patient,provider,start_date:filters.start_date,end_date:filters.end_date,verified_before_generation:true},
   document_identity_verified:true,document_dates_verified:true});
  await writeFile(meta.source_file,pdf);
  await writeFile(source_file,legacy);
  app.store.save({id:snapshot_id,state:'complete',filters:validateDocuments(filters),
   result:{action:'printout',source_file,sha256:hash(legacy),identity,pdf:meta}});
  const read=await post('/api/patient/documents/read',{snapshot_id,expected_action:'printout',offset:1,limit:1});
  if(review){
   assert.deepEqual([read.status,read.data.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
   assert.equal(read.data.rows,undefined);
  }else{
   assert.equal(read.status,200);
   assert.equal(read.data.rows[0].text,pages[1].text);
  }
  assert.deepEqual(await readFile(meta.source_file),pdf);
 }
 if(review){
  assert.equal(job.state,'failed');
  assert.equal(job.code,'DOCUMENT_IDENTITY_REVIEW');
  assert.equal(job.result,undefined);
  assert.equal(app.queue.paused,true);
  assert.ok(ctx.pages().some(page=>page.url()===viewer));
  assert.deepEqual([saved.status,saved.data.code],[404,'NO_SNAPSHOT']);
  await assert.rejects(access(evidence+'.json'),{code:'ENOENT'});
  assert.deepEqual(JSON.parse(await readFile(evidence+'.printout-review.json','utf8')),{
   code:job.code,document_identity_verified:review.identity,document_dates_verified:review.dates
  });
 }else{
  assert.equal(job.state,'complete');
  assert.equal(job.result.document_identity_verified,true);
  assert.equal(job.result.document_dates_verified,true);
  assert.equal(app.queue.paused,false);
  assert.equal(saved.status,200);
  if(extra?.continuationText){
   const selected=await post('/api/patient/documents/read',{snapshot_id:job.id,expected_action:'printout',offset:1,limit:1});
   assert.equal(selected.status,200);
   assert.ok(selected.data.rows[0].text.includes(extra.continuationText));
   assert.deepEqual(selected.data.source.documents.map(d=>[d.first_page,d.last_page,d.service_date,d.finalized_by]),[[1,2,'2026-07-08','SYNTHETIC SIGNER']]);
   return;
  }
  if(extra?.append){
   const metadata=doc=>[doc.first_page,doc.last_page,doc.service_date,doc.note_type,doc.finalized_by];
   const firstNote=[1,1,'2026-07-08',null,'SYNTHETIC SIGNER'];
   const second=[1,2,'2026-07-09','Second invented note','SECOND SYNTHETIC SIGNER'];
   const read=offset=>post('/api/patient/documents/read',{snapshot_id:job.id,offset,limit:1,expected_action:'printout'});
   const [pageOne,pageTwo]=await Promise.all([read(0),read(1)]);
   assert.deepEqual([pageOne.status,pageTwo.status],[200,200]);
   assert.deepEqual(pageOne.data.source.documents.map(metadata),[firstNote,second]);
   assert.deepEqual(pageTwo.data.source.documents.map(metadata),[second]);
   assert.match(pageTwo.data.rows[0].text,/Second note continued\./);
   const captured=JSON.parse(await readFile(evidence+'.json','utf8')),originalDocs=captured.documents;
   const save=async documents=>{
    captured.documents=documents;
    const bytes=JSON.stringify(captured);
    await writeFile(evidence+'.json',bytes);
    app.store.save({...job,result:{...job.result,sha256:hash(bytes)}});
   };
   await save([{...originalDocs[0],last_page:2}]);
   const obsolete=await read(1);
   assert.deepEqual([obsolete.status,obsolete.data.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
   await save([originalDocs[0],{...originalDocs[1],note_type:'Second invented note   Service Type: Counseling'}]);
   const reparsed=await read(1);
   assert.equal(reparsed.status,200);
   assert.deepEqual(reparsed.data.source.documents.map(metadata),[second]);
   if(extra.crossesBreak){
    await save([originalDocs[0],{...originalDocs[1],first_page:2,note_type:null}]);
    const lostPreamble=await read(1);
    assert.deepEqual([lostPreamble.status,lostPreamble.data.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
   }
   await save(undefined);
   const derived=await read(1);
   assert.equal(derived.status,200);
   assert.equal(derived.data.source.document_metadata_scope.derived,true);
   assert.deepEqual(derived.data.source.documents.map(metadata),[second]);
   return;
  }
  assert.equal(saved.data.records,3);
  assert.ok(saved.data.rows[1].text.includes(patient));
  assert.ok(saved.data.rows[2].text.includes('The note quotes the name'));
  const captured=JSON.parse(await readFile(evidence+'.json','utf8'));
  const save=async change=>{
   const legacy=structuredClone(captured);
   legacy.pages.forEach(page=>delete page.coverage);
   change(legacy);
   const bytes=JSON.stringify(legacy);
   await writeFile(evidence+'.json',bytes);
   app.store.save({...job,result:{...job.result,sha256:createHash('sha256').update(bytes).digest('hex')}});
  };
  const readPage=offset=>post('/api/patient/documents/read',{snapshot_id:job.id,expected_action:'printout',offset,limit:1});
  for(const change of [
   d=>{d.documents=[{...d.documents[0],last_page:3}];},
   d=>{d.documents[1].first_page=3;delete d.documents[1].document_date;delete d.documents[1].service_date;delete d.documents[1].date_basis;},
   d=>{d.documents[0].finalized_date='2025-07-11';},
   d=>{d.documents[0].status='Draft';},
   d=>{d.pages[2].text+='\nPATID: 999';},
   d=>{d.pages[1].text+='\nBravo Example (000999)\nDate of Service: 07/09/2026';},
   d=>{d.pages[1].text=d.pages[1].text.replace('CPT Code: H0005','Location: Office through 07/10/2026');}
  ]){
   await save(change);
   const rejected=await readPage(2);
   assert.deepEqual([rejected.status,rejected.data.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
  }
  for(const change of [d=>delete d.documents,d=>{delete d.documents[1].service_date;}]){
   await save(change);
   const legacy=await readPage(2);
   assert.equal(legacy.status,200);
   const [note]=legacy.data.source.documents;
   assert.deepEqual([note.first_page,note.last_page,note.service_date],[2,3,'2026-07-09']);
  }
  await truncate(evidence+'.pdf',maxPrintoutBytes+1);
  const oversized=await post('/api/patient/documents/read',{snapshot_id:job.id,expected_action:'printout'});
  assert.deepEqual([oversized.status,oversized.data.code],[422,'SOURCE_TOO_LARGE']);
  assert.equal((await stat(evidence+'.pdf')).size,maxPrintoutBytes+1);
 }
});

test('public saved printout reads recheck digest-bound page coverage before and after restart',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-printout-public-'));
 let browser,app,runs=0;
 t.after(async()=>{await browser?.close();await app?.close();await rm(dir,{recursive:true,force:true});});
 const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
 const boot=()=>createServer({port:0,stateDir:dir,downloads:dir,ownershipKernel,browserWorkers:1,alertWebhook:'',
  runner:{status:async()=>({state:'ready'}),run:async()=>{runs++;},close:async()=>{}},workflowBridge:{close:async()=>{}}});
 const read=async(id,offset=0)=>{
  const response=await fetch(app.base+'/api/patient/documents/read',{method:'POST',
   headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:JSON.stringify({snapshot_id:id,expected_action:'printout',offset,limit:1})});
  return [response.status,await response.json(),response.headers.get('Retry-After')];
 };
 browser=await catalogBrowser();
 const render=await browser.newPage(),pdfs={};
 for(const [kind,content] of Object.entries({text:paragraphs([numbered]),blank:'',outline:paragraphs([numbered,outline]),scan:paragraphs([numbered])+'<canvas width="300" height="60"></canvas>'})){
  await render.setContent(paragraphs(first)+pageBreak(content||'<br>'));
  if(kind==='scan')await render.evaluate(text=>document.querySelector('canvas').getContext('2d').fillText(text,10,20),other);
  pdfs[kind]=await render.pdf();
 }
 await browser.close();browser=undefined;
 app=await boot();
 const privateDir=path.join(dir,'private','documents');await mkdir(privateDir,{recursive:true});
 const identity={patid:'123',source_patid:'000123',name:'ALPHA EXAMPLE',header:patient,episode_scope:'All Episodes',verified_in_chart_header:true};
 const ids={},files={},extracted={};
 for(const [kind,pdf] of Object.entries(pdfs)){
  const inspected=await inspectPrintout(pdf,()=>new Error('Synthetic fixture could not be inspected'));
  assert.equal(inspected.length,2);
  assert.equal(inspected[1].coverage,kind==='scan'||kind==='outline'?'uninspectable':kind==='blank'?'blank':'text');
  extracted[kind]=inspected;
 }
 for(const kind of [...Object.keys(pdfs),'line_endings','coverage','page_count','text_mismatch','bytes','changed']){
  const id=ids[kind]=randomUUID(),file=path.join(privateDir,id+'.json'),original=files[kind]=path.join(privateDir,id+'.pdf');
  const pdf=pdfs[kind]??pdfs.text,inspected=extracted[kind]??extracted.text;
  const pages=inspected.map(({page,text})=>({page,text}));
  if(kind!=='blank')assert.equal(pages[1].text.trim(),numbered);
  const verification=verifyPrintout(inspected.map(p=>({...p,coverage:p.text.trim()?'text':'blank'})),filters,identity);
  assert.ok(verification.identity_ok&&verification.dates_ok);
  if(kind==='coverage')pages[1].coverage='blank';
  if(kind==='page_count')pages.pop();
  if(kind==='text_mismatch')pages[1].text+='\nExtra text';
  if(kind==='line_endings')for(const p of pages)p.text=p.text.replace(/\r?\n/g,'\r\n')+'\r\n';
  const meta={source_file:original,sha256:hash(pdf),bytes:pdf.length+Number(kind==='bytes')};
  const evidence=JSON.stringify({action:'printout',form:filters.form,identity,
   request:{patient,provider,start_date:filters.start_date,end_date:filters.end_date,verified_before_generation:true},
   pdf:meta,pages,verification,document_identity_verified:true,document_dates_verified:true});
  await writeFile(original,kind==='changed'?pdfs.outline:pdf);
  await writeFile(file,evidence);
  app.store.save({id,state:'complete',filters:validateDocuments(filters),result:{action:'printout',source_file:file,sha256:hash(evidence),identity,pdf:meta}});
 }
 for(let start=0;start<3;start++){
  if(start===0){
   const cold=await Promise.all(Array.from({length:12},()=>read(ids.text,1)));
   assert.ok(cold.some(([status])=>status===503));
   for(const [status,result,retry] of cold){
    if(status===200)assert.equal(result.rows[0].page,2);
    else assert.deepEqual([status,result.code,result.retry_after_seconds,retry],[503,'PDF_VALIDATION_UNAVAILABLE',2,'2']);
   }
   const args={snapshot_id:ids.text,expected_action:'printout',limit:1,offset:1};
   const pending=Array.from({length:16},()=>readDocuments(app.store,privateDir,args));
   await assert.rejects(readDocuments(app.store,privateDir,args),e=>
    e.status===503&&e.code==='PDF_VALIDATION_UNAVAILABLE'&&e.retry_after_seconds===2);
   const pages=await Promise.all(pending);
   assert.ok(pages.every(p=>p.rows.length===1&&p.rows[0].page===2&&p.source.document_identity_verified===true));
   const burst=await Promise.all(Array.from({length:12},()=>read(ids.text,1)));
   assert.ok(burst.every(([status,result])=>status===200&&result.rows[0].page===2));
  }
  for(const [kind,id] of Object.entries(ids)){
   const [status,res]=await read(id,1);
   if(kind==='text'||kind==='blank'||kind==='line_endings'){
    assert.equal(status,200,kind);
    assert.equal(res.rows[0].coverage,kind==='line_endings'?'text':kind);
    assert.equal(res.source.document_identity_verified,true);
    assert.equal(res.source.document_dates_verified,true);
   }else{
    assert.deepEqual([status,res.code],[409,kind==='changed'||kind==='bytes'?'SOURCE_CHANGED':'DOCUMENT_IDENTITY_REVIEW'],kind);
    assert.equal(res.rows,undefined);
   }
   assert.deepEqual(await readFile(files[kind]),kind==='changed'?pdfs.outline:pdfs[kind]||pdfs.text);
  }
  assert.equal(runs,0);
  if(start<2){await app.close();app=await boot();}
 }
 const [firstPageStatus,firstPage]=await read(ids.outline,0);
 assert.deepEqual([firstPageStatus,firstPage.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
 // Replace the file in the extractor process after the service has read and hashed it.
 const replacement=path.join(dir,'replacement.pdf');
 await writeFile(replacement,pdfs.text);
 await writeFile(path.join(dir,'sitecustomize.py'),`from shutil import copyfile\ncopyfile(${JSON.stringify(replacement)}, ${JSON.stringify(files.scan)})\n`);
 const pythonPath=process.env.PYTHONPATH;
 try{
  process.env.PYTHONPATH=dir;
  const [cachedStatus,cachedResult]=await read(ids.scan,1);
  assert.deepEqual([cachedStatus,cachedResult.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
  assert.deepEqual(await readFile(files.scan),pdfs.scan);
  await app.close();app=await boot();
  const [status,res]=await read(ids.scan,1);
  assert.deepEqual([status,res.code],[409,'DOCUMENT_IDENTITY_REVIEW']);
  assert.match(res.message,/visual review/);
  assert.deepEqual(await readFile(files.scan),pdfs.text);
 }finally{
  if(pythonPath===undefined)delete process.env.PYTHONPATH;else process.env.PYTHONPATH=pythonPath;
  await writeFile(files.scan,pdfs.scan);
 }
});
