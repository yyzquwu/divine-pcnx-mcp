import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdtemp,readFile,rm,stat,truncate,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {catalogBrowser} from './catalog-browser.fixture.mjs';
import {origin,provider,Runner} from './report.mjs';
import {viewerOrigin} from './report-viewer-proof.mjs';
import {createServer} from './server.mjs';
import {maxPrintoutBytes} from './printout-io.mjs';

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

for(const [name,continuation,review] of [
 ['matching padded heading and ordinary narrative',[
  [patient,'Service Date/Time: 07/09/2026 10:00 AM - 10:50 AM CPT Code: H0005','Client: ALPHA EXAMPLE'],
  ['PROBLEM (1)','DOS 07/01/2026 was rescheduled per client request.',other,'The name was quoted above.',
   'Transferred from sibling chart PATID: 999 last year.']
 ]],
 ['different patient heading',[[other,'Date of Service: 07/09/2026']],{identity:false,dates:true}],
 ['service interval through an outside date',[['Date of Service: 07/09/2026 through 07/10/2026']],{identity:true,dates:false}],
 ['an image-only clinical page',[[other,'Date of Service: 07/10/2026']],{identity:false,dates:false,scan:true}]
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
 await render.setContent(paragraphs(first)+continuation.map(lines=>`<div style="break-before:page">${paragraphs(lines)}</div>`).join(''));
 if(review?.scan)await render.evaluate(lines=>{
  const canvas=document.createElement('canvas'),drawing=canvas.getContext('2d');
  canvas.width=600;canvas.height=120;
  drawing.font='20px Arial';
  lines.forEach((text,i)=>drawing.fillText(text,10,30+i*35));
  document.querySelector('div').replaceChildren(canvas);
 },continuation[0]);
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
  assert.equal(saved.data.records,3);
  assert.ok(saved.data.rows[1].text.includes(patient));
  assert.ok(saved.data.rows[2].text.includes('The name was quoted above.'));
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
