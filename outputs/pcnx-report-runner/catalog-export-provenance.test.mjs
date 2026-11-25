import './test-routing-exemption.mjs';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {catalogBrowser,fixture,csv,dialog,filters} from './catalog-browser.fixture.mjs';
import {catalogProofFor} from './catalog-evidence.mjs';
import {admitValidation,downloadAdmission} from './catalog-validation.mjs';
import {inspectCatalogResult,origin,provider} from './report.mjs';
import {reportById} from './catalog.mjs';
import {originalViewerPages,reportViewerCurrent,viewerOrigin} from './report-viewer-proof.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';

const scoped=(year=2026,program='All')=>csv.replace('\r\n',
  `\r\n"Date Range: 10/01/${year} - 10/02/${year}","Provider: ${provider}","Program(s): ${program}"\r\n`)
  .replace('10/01/2026","Final',`10/01/${year}","Final`);

const queue=(t,r)=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  return {store,q:new Queue(store,r,r.dir)};
};
const files=r=>readdir(r.dir);
const outbox=store=>store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n;
const oldScript="<script>const previous=setInterval(()=>{if(window.oldReady){clearInterval(previous);location.href='/download?previous';}},20)</script>";
const aspButton=handler=>`<script>{
  const ok=document.querySelector('#submit');ok.type='button';ok.id='btnOk';
  window.__doPostBack=()=>document.getElementById('aspnetForm').submit();
  ok.setAttribute('onclick',${JSON.stringify(handler)});
}</script>`;
const oldPostback=`<script>const previous=setInterval(()=>{
  if(window.oldReady){clearInterval(previous);window.__doPostBack();}
},20)</script>`;
let browser;
const runFixture=async(t,options={})=>fixture(t,{browser:await (browser??=catalogBrowser()),...options});
after(async()=>{if(browser)await (await browser).close();});

test('catalog accepts an owned current attachment through the normal queue', {timeout:180000}, async t=>{
  const handlers={'form.submit':'this.form.submit()',postback:"__doPostBack('ok','')"};
  for(const name of ['inline','native submit','form.submit','postback','named','bound-blank'])await t.test(name,async t=>{
    const source=name==='bound-blank'?scoped():csv;
    const nativeSubmit=name==='native submit'||!!handlers[name];
    const {r,ctx}=await runFixture(t,{processMode:nativeSubmit?'inline':name,nativeSubmit,
      controlScript:handlers[name]?aspButton(handlers[name]):'',download:()=>source});
    const posts=[];
    if(nativeSubmit)ctx.on('request',req=>{if(new URL(req.url()).pathname==='/download')posts.push([req.method(),req.postData()]);});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
    assert.equal(job.result.records,1);
    const file=path.join(r.dir,job.result.name);
    assert.equal(await readFile(file,'utf8'),source);
    assert.equal(JSON.parse(await readFile(file+'.json','utf8')).catalog_capture.proof,catalogProofFor(filters.report));
    assert.deepEqual(store.snapshots().map(s=>s.id),[job.id]);
    if(nativeSubmit)assert.deepEqual(posts,[['POST','__VIEWSTATE=fixture']]);
    assert.equal(originalViewerPages(r,ctx).size,0);
    assert.equal(r.page.url(),origin+'/#/home');
  });
});

test('catalog retains matching repeated sections and detail text that resembles parameters', {timeout:30000}, async t=>{
  const source=scoped()+scoped().replace('00123','00456')
    .replace(`,"Provider: ${provider}"`,'')
    .replace('"Patient ID","Patient Name","Date of Service","Status"',
      `"Provider"\r\n"${provider}"\r\n"Status","Date of Service","Patient ID","Patient Name"`)
    .replace('"00456","Fictional Person","10/01/2026","Final"',
      '"Date Range: 10/01/2025 - 10/02/2025","10/01/2025","00456","Provider: Fictional Other Provider"');
  const {r}=await runFixture(t,{download:()=>source}),{q,store}=queue(t,r);
  const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
  assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
  assert.equal(job.result.records,2);
  assert.equal(job.result.date_scope.before_start,1);
  assert.equal(store.snapshots()[0].records,2);
  assert.deepEqual(store.query(filters.report,{patid:'00456'}).rows,[{
    'Patient ID':'00456','Patient Name':'Provider: Fictional Other Provider','Date of Service':'10/01/2025',
    Status:'Date Range: 10/01/2025 - 10/02/2025'
  }]);
  assert.equal(outbox(store),1);
  assert.equal(await readFile(path.join(r.dir,job.result.name),'utf8'),source);
});

test('a queued workbook download keeps its turn when more captures arrive', async()=>{
  const gate=Promise.withResolvers(), order=[];
  const first=admitValidation('xlsx',500,()=>gate.promise);
  const download=downloadAdmission('xlsx',500,()=>admitValidation('xlsx',500,()=>order.push('download')));
  const capture=admitValidation('xlsx',500,()=>order.push('capture'));
  gate.resolve();
  await Promise.all([first,download,capture]);
  assert.deepEqual(order,['download','capture']);
});

test('a small catalog capture can finish while a workbook validator holds the heavy lane', {timeout:30000}, async t=>{
  const {r}=await runFixture(t),{q}=queue(t,r);
  let release,heavyFinished=false;
  const gate=new Promise(resolve=>{release=resolve;});
  const heavy=admitValidation('xlsx',500,()=>gate).then(()=>{heavyFinished=true;});
  try {
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
    assert.equal(job.result.records,1);
    assert.equal(heavyFinished,false);
  } finally {
    release();
    await heavy;
  }
});

test('catalog holds conflicting inline fields and later report sections before publication', {timeout:90000}, async t=>{
  for(const [label,source] of [
    ['second inline provider',scoped().replace('","Program(s): All',', Provider: Fictional Other Provider","Program(s): All')],
    ['provider after details',scoped()+'"Provider","Fictional Other Provider"\r\n'+csv.split('\r\n').slice(1).join('\r\n')],
    ['later date range',scoped()+scoped(2025).replace('00123','00456')]
  ])await t.test(label,async t=>{
    const {r}=await runFixture(t,{download:()=>source}),{q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    assert.deepEqual([job.state,job.code,job.result,q.paused],['failed','REPORT_MISMATCH',undefined,true]);
    assert.deepEqual(await files(r),[]);
    assert.deepEqual(store.snapshots(),[]);
    assert.equal(outbox(store),0);
  });
});

test('catalog keeps ambiguous or mismatched results out of the archive and holds the original', {timeout:180000}, async t=>{
  for(const [name,options,reason,requestCount] of [
    ['delayed previous attachment after no-op OK',
      {okAction:'window.oldReady=true',controlScript:oldScript,download:()=>scoped(2025)},'download_origin_unverified',1],
    ['delayed previous POST from the same pinned form after no-op OK',
      {nativeSubmit:true,controlScript:aspButton('window.oldReady=true')+oldPostback,download:()=>scoped()},
      'download_origin_unverified',1],
    ['old report with identical filters navigates the new blank viewer',
      {processMode:'stale-blank-inline',download:()=>scoped().replace('Fictional Person','Earlier Fixture Edition')},
      'viewer_attempt_unverified',0],
    ['unbound navigation from the current Process callback',
      {processMode:'blank-inline',download:()=>scoped()},'viewer_attempt_unverified',0],
    ['direct listener without synchronous proof',
      {processMode:'listener',download:()=>scoped()},'viewer_process_unverified',0],
    ['delegated listener without synchronous proof',
      {processMode:'delegated',download:()=>scoped()},'viewer_process_unverified',0],
    ['older Promise opens a nonblank viewer inside a current click listener',
      {processMode:'listener-old-microtask',download:()=>scoped().replace('Fictional Person','Earlier Fixture Edition')},
      'viewer_process_unverified',0],
    ['current heading with a previous-year qualifying CSV',
      {download:()=>scoped(2025)},'catalog_result_mismatch',1],
    ['bound blank viewer without scope in the attachment',
      {processMode:'bound-blank'},'catalog_result_scope_unverified',1],
    ['bound blank viewer with conflicting programs',
      {processMode:'bound-blank',download:()=>scoped(2026,'Previous Program')},'catalog_result_mismatch',1],
    ['current inline viewer with a conflicting returned provider',
      {download:()=>scoped().replace(provider,'Fictional Other Provider')},'catalog_result_mismatch',1],
    ['current inline viewer with a conflicting provider in a multiline parameter cell',
      {download:()=>csv.replace('\r\n','\r\n"Date Range: 10/01/2026 - 10/02/2026\nProvider(s): Fictional Other Provider\nProgram(s): All"\r\n')},
      'catalog_result_mismatch',1],
    ['failed download', {attachment:route=>route.abort()},'download_origin_unverified',1]
  ])await t.test(name,async t=>{
    const {r,ctx}=await runFixture(t,options);
    let requested=0;
    ctx.on('request',req=>{if(new URL(req.url()).pathname==='/download')requested++;});
    const oldRequest=name.startsWith('delayed')?ctx.waitForEvent('request',{predicate:req=>
      req.url().endsWith('/download?previous')||req.url().endsWith('/download')&&req.method()==='POST',timeout:15000}):null;
    oldRequest?.catch(()=>{});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    await oldRequest;
    assert.equal(job.state,'failed');
    assert.equal(job.report_failure?.review_reason,reason);
    assert.equal(job.result,undefined);
    assert.equal(job.download_url,undefined);
    assert.equal(requested,requestCount);
    assert.deepEqual(store.snapshots(),[]);
    assert.equal(outbox(store),0);
    assert.deepEqual(await files(r),[]);
    assert.equal(q.paused,true);
    assert.equal(r.page.url(),origin+'/#/form/report');
    const [viewer]=originalViewerPages(r,ctx);
    assert.ok(viewer&&!viewer.isClosed());
    assert.equal(await viewer.opener(),r.page);
    assert.equal(reportViewerCurrent(viewer),false);
  });
});

test('catalog binds an asynchronous Process to its own session-token exchange and holds a chain the click did not start', {timeout:90000}, async t=>{
  const endpoints=['formPresubmit','getReportDataOnSubmit','createReportSessionToken'];
  const form=reportById(filters.report).form_id;
  const viewer=viewerOrigin+'/AvatarNX-ReportViewer/View.aspx?baseUrl=synthetic-base&statelessGuid=synthetic-form&reportTokenID=synthetic-token';
  const replies={formPresubmit:{},getReportDataOnSubmit:{data:{
    timeStamp:'synthetic-time',stackPointer:'synthetic-pointer',reportData:'synthetic-report'
  }},createReportSessionToken:{reportTokenID:'synthetic-token'}};
  // A continuation the click itself releases sends a new chain with the form's current values; the
  // printed scope binds its content. One that a timer runs well after the click's causal window did not come from this click.
  const expected={'current listener':['complete'],'continuation released by the click':['complete'],
    'owned blank':['failed','WORKER_REVIEW_REQUIRED','viewer_attempt_unverified'],
    'earlier continuation on a timer':['failed','WORKER_REVIEW_REQUIRED','viewer_process_unverified']};
  for(const mode of Object.keys(expected))await t.test(mode,async t=>{
    const owned=mode==='owned blank';
    const {r,p,ctx}=await runFixture(t,{processMode:owned?'inline':'listener',download:()=>scoped()});
    const exchanges=[],downloads=[],held=expected[mode][0]==='failed';
    await ctx.route(url=>url.origin===origin&&endpoints.includes(url.pathname.slice(1)),async route=>{
      const req=route.request();
      const name=new URL(req.url()).pathname.slice(1),body=req.postDataJSON();
      exchanges.push([name,req.method(),req.frame()===p.mainFrame(),body.statelessGuid,body.value?.form]);
      await route.fulfill({status:200,json:replies[name]});
    });
    ctx.on('request',req=>{
      if(new URL(req.url()).pathname==='/download')downloads.push(req);
    });
    const attemptedViewer=ctx.waitForEvent('request',{predicate:req=>req.url()===viewer,timeout:20000});
    attemptedViewer.catch(()=>{});
    await p.evaluate(({viewer,form,dialog,mode})=>{
      const statelessGuid='synthetic-form';
      const post=async(name,fields={})=>(await fetch('/'+name,{method:'POST',
        body:JSON.stringify({statelessGuid,...fields}),headers:{'Content-Type':'application/json'}})).json();
      const complete=async popup=>{
        await post('formPresubmit',{homeviewGuid:'synthetic-home'});
        await post('getReportDataOnSubmit');
        const {reportTokenID}=await post('createReportSessionToken',{value:{form}});
        document.body.innerHTML=dialog;
        const url=new URL(viewer);url.searchParams.set('reportTokenID',reportTokenID);
        (popup??window.open('about:blank')).location.href=url.href;
      };
      let release;
      if(mode==='continuation released by the click'){
        const previous=new Promise(resolve=>{release=resolve;});
        previous.then(()=>complete());
      }
      if(mode==='earlier continuation on a timer'){
        let clicked=false;
        // Runs well after the click's causal window.
        const previous=setInterval(()=>{if(clicked){clearInterval(previous);setTimeout(complete,1500);}},5);
        release=()=>{clicked=true;};
      }
      window.run=release??(()=>complete(mode==='owned blank'?window.open('about:blank'):null));
    },{viewer,form,dialog,mode});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:20000});
    await attemptedViewer;
    assert.deepEqual(exchanges,endpoints.map(name=>[name,'POST',true,'synthetic-form',
      name==='createReportSessionToken'?form:undefined]));
    assert.deepEqual([job.state,job.code,job.report_failure?.review_reason].slice(0,expected[mode].length),expected[mode],JSON.stringify(job.report_failure));
    if(!held){
      assert.equal(job.result.records,1);
      assert.equal(downloads.length,1);
      assert.equal(store.snapshots().length,1);
      return;
    }
    assert.equal(downloads.length,0);
    assert.deepEqual(await files(r),[]);
    assert.deepEqual(store.snapshots(),[]);
    assert.equal(outbox(store),0);
    assert.equal(q.paused,true);
    const [popup]=originalViewerPages(r,ctx);
    assert.ok(popup&&!popup.isClosed());
    assert.equal(await popup.opener(),r.page);
    assert.equal(reportViewerCurrent(popup),false);
  });
});

test('catalog accepts the live PCNX Process chain and refuses stale, foreign or mismatched results', {timeout:180000}, async t=>{
  for(const [name,processMode,download,expected] of [
    ['live chain with printed scope','pcnx-chain',()=>scoped(),null],
    ['live chain without printed scope','pcnx-chain',()=>csv,'catalog_result_scope_unverified'],
    ['live chain returning a previous-year result','pcnx-chain',()=>scoped(2025),'catalog_result_mismatch'],
    ['live chain whose CSV prints provider and program, dates proved by the viewer header','pcnx-chain',()=>csv.replace('\r\n','\r\n"Provider: '+provider+'","Program(s): All"\r\n'),null],
    ['viewer token the chain did not issue','pcnx-chain-stale-token',()=>scoped(),'viewer_attempt_unverified'],
    ['token request for another report form','pcnx-chain-other-form',()=>scoped(),'viewer_attempt_unverified'],
    ['two chains from one click','pcnx-chain-double',()=>scoped(),'viewer_attempt_unverified'],
    ['chain sent well after the click','pcnx-chain-timer',()=>scoped(),'viewer_process_unverified'],
    ['live chain through a cached send, timed inside the click','pcnx-chain-captured',()=>scoped(),null],
    ['cached-send chain run by a timer after the click','pcnx-chain-captured-timer',()=>scoped(),'viewer_process_unverified'],
    ['cached-send chain deferred briefly after the click, as live PCNX does','pcnx-chain-captured-deferred',()=>scoped(),null],
    ['chain continuing under the session the presubmit issued','pcnx-chain-new-guid',()=>scoped(),null],
    ['chain continuing under a session nothing in it issued','pcnx-chain-unlinked',()=>scoped(),'viewer_attempt_unverified']
  ])await t.test(name,async t=>{
    const {r,ctx}=await runFixture(t,{processMode,download});
    let requested=0;
    ctx.on('request',req=>{if(new URL(req.url()).pathname==='/download')requested++;});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:20000});
    if(!expected){
      assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
      assert.equal(job.result.records,1);
      assert.equal(requested,1);
      assert.deepEqual(store.snapshots().map(s=>s.id),[job.id]);
      assert.equal(originalViewerPages(r,ctx).size,0);
      return;
    }
    assert.equal(job.state,'failed');
    assert.equal(job.report_failure?.review_reason,expected,JSON.stringify(job.report_failure));
    assert.equal(job.result,undefined);
    assert.deepEqual(store.snapshots(),[]);
    assert.equal(outbox(store),0);
    assert.deepEqual(await files(r),[]);
    assert.equal(q.paused,true);
    if(expected.startsWith('viewer_'))assert.equal(requested,0);
    if(expected==='viewer_attempt_unverified'||expected==='viewer_process_unverified'){
      assert.equal(job.report_failure.viewer_chain?.in_click,!processMode.endsWith('timer'));
      if(processMode.endsWith('timer'))assert.equal(job.report_failure.viewer_chain?.page?.timed_in_window??false,false);
    }
  });
});

test('catalog accepts the live viewer frame layout and refuses an extra visible frame', {timeout:240000}, async t=>{
  const hidden='<iframe id="secondary" style="display:none"></iframe>';
  for(const [name,options,expected] of [
    ['page form around the viewer and a hidden secondary frame',{viewerForm:true,controlExtra:hidden},null],
    ['script-written blank content frame and a hidden helper on the viewer origin',{viewerForm:true,writtenContent:'written',controlExtra:'<iframe id="helper" style="display:none" src="/heading"></iframe>'},null],
    ['viewer toolbar fields beside the export control',{viewerForm:true,writtenContent:'written',controlExtra:'<input type="text" aria-label="Page"><select aria-label="Zoom"><option>100%</option></select>'},null],
    ['password field in the control frame',{viewerForm:true,controlExtra:'<input type="password" aria-label="Password">'},'viewer_surface_unverified'],
    ['sandboxed blank content frame',{viewerForm:true,writtenContent:'sandboxed'},'viewer_surface_unverified'],
    ['Export re-renders the control frame by a viewer postback',{viewerForm:true,exportPostback:'control'},null],
    ['format list posts the control frame back on change',{viewerForm:true,exportPostback:'select'},null],
    ['named OK submit button, as the live viewer posts it',{nativeSubmit:true,controlScript:'<script>{const ok=document.querySelector("#submit");ok.name="ExportButton";ok.value="Export";}</script>'},null],
    ['live CSV section radio groups',{viewerForm:true,namedSections:'live'},null],
    ['an extra option in a section radio group',{viewerForm:true,namedSections:'extra'},'viewer_surface_unverified'],
    ['Export navigates the viewer page itself',{viewerForm:true,exportPostback:'page'},'viewer_ownership_changed'],
    ['visible secondary frame in the control frame',{viewerForm:true,controlExtra:'<iframe id="secondary" src="/heading"></iframe>'},'viewer_surface_unverified'],
    ['two forms on the viewer page',{viewerForm:true,controlExtra:hidden,viewerExtra:'<form id="other"><input type="hidden"></form><p>x</p>'},'viewer_surface_unverified']
  ])await t.test(name,async t=>{
    const {r,ctx}=await runFixture(t,{processMode:'pcnx-chain',download:()=>scoped(),...options});
    let requested=0;
    ctx.on('request',req=>{if(new URL(req.url()).pathname==='/download')requested++;});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:20000});
    if(!expected){
      assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
      assert.equal(job.result.records,1);
      assert.equal(requested,1);
      return;
    }
    assert.equal(job.state,'failed');
    assert.equal(job.report_failure?.review_reason,expected,JSON.stringify(job.report_failure));
    assert.equal(requested,0);
    assert.deepEqual(store.snapshots(),[]);
    assert.deepEqual(await files(r),[]);
    if(expected==='viewer_surface_unverified')assert.ok(job.report_failure.viewer_chain.surface?.frames.some(c=>['c2','c2x','c3','c5n','c1o','c13','c11n'].includes(c))||job.report_failure.viewer_chain.controls==='content_origin',JSON.stringify(job.report_failure.viewer_chain.surface));
  });
});

test('a dropdown that mounts one empty search box when opened is part of the owned filter step', {timeout:90000}, async t=>{
  const census=reportById('census'),request={report:'census',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
  for(const [boxes,held] of [[1,false],[2,true]])await t.test(boxes+' search box(es)',async t=>{
    const {r}=await runFixture(t,{report:census,dropdownFilter:boxes,processMode:'pcnx-chain',download:()=>scoped()});
    // Own store: stop the queue and let held-job bookkeeping settle before closing it.
    const store=new Store(':memory:'),q=new Queue(store,r,r.dir);
    t.after(async()=>{q.closing=true;for(let i=0;i<100&&r.busy;i++)await new Promise(done=>setTimeout(done,50));await new Promise(done=>setTimeout(done,2000));store.close();});
    const job=await q.wait(q.submit(request).id,{timeoutMs:20000});
    if(held)assert.deepEqual([job.report_failure?.review_reason,job.report_failure?.form_why],['catalog_form_changed','end_new_input_open'],JSON.stringify(job.report_failure));
    else assert.notEqual(job.report_failure?.review_reason,'catalog_form_changed',JSON.stringify(job.report_failure));
  });
});

test('choosing a value may redraw another dropdown label but a changed chosen value is refused', {timeout:90000}, async t=>{
  const census=reportById('census'),request={report:'census',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
  for(const [mode,held] of [['same',false],['changed',true]])await t.test(mode,async t=>{
    const {r}=await runFixture(t,{report:census,rerender:mode,processMode:'pcnx-chain',download:()=>scoped()});
    // Own store: stop the queue and let held-job bookkeeping settle before closing it.
    const store=new Store(':memory:'),q=new Queue(store,r,r.dir);
    t.after(async()=>{q.closing=true;for(let i=0;i<100&&r.busy;i++)await new Promise(done=>setTimeout(done,50));await new Promise(done=>setTimeout(done,2000));store.close();});
    const job=await q.wait(q.submit(request).id,{timeoutMs:20000});
    if(held){assert.equal(job.state,'failed');assert.ok(job.report_failure?.review_reason==='catalog_form_changed'||job.code==='FILTER_MISMATCH',JSON.stringify([job.code,job.report_failure]));}
    else assert.notEqual(job.report_failure?.review_reason,'catalog_form_changed',JSON.stringify(job.report_failure));
  });
});

// Round 25 live shape (census Report Output, authorization date basis): PrimeNG moves id="p-highlighted-option"
// onto the chosen option and sets aria-selected. Any other id change, or the id landing outside the open list, is refused.
test('the chosen option may take PrimeNG\'s highlight id; other identity changes are still refused', {timeout:120000}, async t=>{
  const census=reportById('census'),request={report:'census',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
  for(const [mode,why] of [['chosen',null],['other-id','end_changed_option_group_shown_choose'],['outside','end_changed_option_list_shape_choose']])await t.test(mode,async t=>{
    const {r}=await runFixture(t,{report:census,highlight:mode,processMode:'pcnx-chain',download:()=>scoped()});
    // Own store: stop the queue and let held-job bookkeeping settle before closing it.
    const store=new Store(':memory:'),q=new Queue(store,r,r.dir);
    t.after(async()=>{q.closing=true;for(let i=0;i<100&&r.busy;i++)await new Promise(done=>setTimeout(done,50));await new Promise(done=>setTimeout(done,2000));store.close();});
    const job=await q.wait(q.submit(request).id,{timeoutMs:60000});
    if(why)assert.deepEqual([job.state,job.report_failure?.review_reason,job.report_failure?.form_why],['failed','catalog_form_changed',why],JSON.stringify(job.report_failure));
    // The census fixture serves a progress-note header, so the run stops later; what matters is that the filters
    // were accepted and Process ran its own chain.
    else{const f=job.report_failure??{};assert.notEqual(f.review_reason,'catalog_form_changed',JSON.stringify(f));assert.notEqual(f.primary_stage,'report_filters',JSON.stringify(f));assert.equal(f.viewer_chain?.steps,3,JSON.stringify(f));}
  });
});

// Round 25 live cleanup: after Yes on Form Return the dialog stays over the restored (aria-hidden) form for a moment,
// so Logout is briefly outside the accessibility tree. A finished export still returns its page to Home.
test('a Form Return dialog that closes after Yes does not hold a finished export', {timeout:90000}, async t=>{
  for(const returnDelay of [0,400])await t.test(returnDelay+' ms',async t=>{
    const {r}=await runFixture(t,{processMode:'pcnx-chain',download:()=>scoped(),returnDelay});
    const {q}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:30000});
    assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
    assert.equal(job.result.records,1);
    assert.equal(job.result.cleanup_proof,undefined,JSON.stringify([job.result.cleanup_proof,job.result.review_reason]));
    assert.equal(job.result.review_reason,undefined);
    assert.equal(new URL(r.page.url()).hash,'#/home');
  });
});

test('interrupting the current catalog attempt before admission saves no file or snapshot', {timeout:20000}, async t=>{
  const {r}=await runFixture(t);
  const {q,store}=queue(t,r),run=r.run.bind(r);
  r.run=(filters,id,update,options)=>run(filters,id,(message,metrics)=>{
    update(message,metrics);
    if(message==='Receiving report file')q.interruptActive();
  },options);
  const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
  assert.equal(job.state,'failed');
  assert.equal(job.code,'INTERRUPTED');
  assert.equal(job.result,undefined);
  assert.deepEqual(await files(r),[]);
  assert.deepEqual(store.snapshots(),[]);
  assert.equal(outbox(store),0);
});

test('blank-program authorization output agrees across capture and saved revalidation',async()=>{
  const report='authorization-status',spec=reportById(report);
  const blank={...filters,report,date_basis:'authorization-end',programs:['BLANK']};
  const all={...blank,programs:['ALL']};
  const output=value=>Buffer.from(scoped(2026,value).replace(reportById(filters.report).form,spec.form)
    .replace('"Patient ID","Patient Name","Date of Service","Status"','"Member ID","Program","Request Status","Begin Date","End Date"')
    .replace('"00123","Fictional Person","10/01/2026","Final"','"00123","","Approved","10/01/2026","10/02/2026"'));
  for(const value of ['All','Blank','']){
    await inspectCatalogResult(output(value),all,{...spec,all_blank:true});
    await inspectCatalogResult(output(value),blank);
  }
  await assert.rejects(inspectCatalogResult(output('Previous Program'),blank),{code:'REPORT_MISMATCH'});
  await assert.rejects(inspectCatalogResult(output(''),all),{code:'REPORT_MISMATCH'});
});

test('catalog scope recognizes formatted selections while refusing explicit conflicts',async()=>{
  const sites=['Synthetic Site A','Synthetic Site B'];
  const dates='Date Range: 10/01/2026 - 10/02/2026';
  const p=provider.replace(/\.$/,'');
  const verify=(...cells)=>inspectCatalogResult(Buffer.from(csv.replace('\r\n','\r\n'+cells.map(s=>`"${s}"`).join(',')+'\r\n')),
    filters,undefined,{programs:sites,scopeRequired:true});
  for(const inputs of [
    [`Parameters Selected: Provider: ${p}, Program(s): All Programs, ${dates}`],
    [`Provider: ${p}, Program(s): All Programs, ${dates}`],
    [dates,`Provider:\n${p}`,`Program(s):\n${sites.join('\n')}`],
    [dates,`Provider: ${p}`,'Program(s):',sites.join('\n')],
    ...['2026-10-01 - 2026-10-02','October 1, 2026 - October 2, 2026',
      '10/1/2026 12:00:00 AM - 10/2/2026 12:00:00 AM','10/1/2026 12:00:00AM - 10/2/2026 11:59:59PM']
      .map(range=>[`Date Range: ${range}`,`Provider: ${provider} (DIVI)`,'Program(s): All'])
  ]) assert.equal((await verify(...inputs)).scopeVerified,true);
  for(const inputs of [
    [`Parameters Selected: Provider: Fictional Other Provider., Program(s): All Programs, ${dates}`],
    [dates,'Provider: All','Program(s): All Programs'],
    [dates,`Provider: ${p}`,`Program(s): ${sites[0]}\nFictional Other Program`],
    [dates,`Provider: ${provider} (12345)`,'Program(s): All'],
    [dates,'Provider: Fictional Other Provider (DIVI)','Program(s): All'],
    ...['2025-10-01 - 2025-10-02','October 1, 2026 - October 3, 2026',
      '10/1/2026 1:00:00 AM - 10/2/2026 12:00:00 AM','10/1/2026 - 10/2/2026 6:00:00 PM',
      '2026-10-01T00:00:00Z - 2026-10-02T00:00:00Z','46296 - 46297']
      .map(range=>[`Date Range: ${range}`,`Provider: ${provider} (DIVI)`,'Program(s): All'])
  ]) await assert.rejects(verify(...inputs),{code:'REPORT_MISMATCH'});
});

test('catalog scope consumes adjacent fields without borrowing values from detail rows',async()=>{
  const verify=metadata=>inspectCatalogResult(Buffer.from(csv.replace('\r\n','\r\n'+metadata+'\r\n')),filters);
  await verify('"Start Date","End Date"\r\n"10/01/2026","10/02/2026"');
  await verify('"Date Range"\r\n"From: 10/01/2026"\r\n"To: 10/02/2026"');
  await verify(`"Provider","Program(s)"\r\n"${provider}","All"`);
  for(const fields of [
    '"Start Date","End Date"\r\n"10/01/2026"',
    '"Date Range: 10/01/2026 - 10/02/2026","and 10/05/2026 - 10/08/2026"',
    '"Date Range: 10/01/2026 - 10/02/2026"\r\n"through 10/08/2026"',
    '"Date Range"\r\n"From: 10/01/2026"',
    '"Date Range"\r\n"From: 09/30/2026"\r\n"To: 10/02/2026"',
    '"Date Range"\r\n"From: 10/01/2026"\r\n"To: 10/03/2026"',
    '"Date Range"\r\n"From: 10/01/2026"\r\n"To: 10/02/2026"\r\n"Additional Range: 10/05/2026 to 10/08/2026"',
    '"Date Range: 10/01/2026 - 10/02/2026, Program(s): All"\r\n"and 10/05/2026 - 10/08/2026"',
    '"Start Date: 10/01/2026","12:00 PM"\r\n"End Date: 10/02/2026"',
    `"Provider"\r\n"${provider}","Fictional Other Provider"`,
    '"Provider"'
  ]) await assert.rejects(verify(fields),{code:'REPORT_MISMATCH'});
});

test('an independently titled table needs its own printed scope for the viewer fallback',async()=>{
  const verify=body=>inspectCatalogResult(Buffer.from(body),filters,undefined,{scopeRequired:true});
  const continued=csv.slice(csv.indexOf('\r\n')+2).replace('00123','00456');
  assert.equal((await verify(scoped()+continued)).scopeVerified,true);
  assert.equal((await verify(scoped()+csv.replace('00123','00456'))).scopeVerified,false);
});

test('the OK postback body proof is field-wise and independent of the form charset', async () => {
  const {formBodyProof}=await import('./report-viewer-proof.mjs');
  const {createHash}=await import('node:crypto');
  const pairs=[['__VIEWSTATE','abc/+=='],['FormatOptions','Separated Values (CSV)'],['Delimiter','"'],['Label','\u00e9']];
  const hex=t=>createHash('sha256').update(t).digest('hex'),ascii=t=>/^[\x00-\x7f]*$/.test(t);
  const page=hex(JSON.stringify(pairs.map(([n,v])=>[ascii(n)?hex(n):'non-ascii',ascii(v)?hex(v):'non-ascii'])));
  const utf8=new URLSearchParams(pairs).toString();
  assert.equal(formBodyProof(Buffer.from(utf8)),page);
  assert.equal(formBodyProof(Buffer.from(utf8.replace('%C3%A9','%E9'))),page);
  assert.notEqual(formBodyProof(Buffer.from(utf8.replace('abc','abd'))),page);
  assert.notEqual(formBodyProof(Buffer.from(utf8+'&Extra=1')),page);
});
