import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { attachmentDateProof, historicalAttachmentDateProof, catalogCaptureProof, catalogEvidenceCode, catalogName, catalogProofFor, jobAttempt, publishCatalog, stageCatalog } from './catalog-evidence.mjs';
import { headerChecks } from './report-header.mjs';
import { createServer } from './server.mjs';
import { origin, provider, programs, ReportError, Runner, HOME_BLOCKERS } from './report.mjs';
import { originalViewerPages, watchReportViewer } from './report-viewer-proof.mjs';
import { key, Store } from './store.mjs';
import { Queue } from './queue.mjs';
import { ArchiveBridge } from './archive-bridge.mjs';
import { reportById } from './catalog.mjs';
import { catalogBrowser, fixture as browserFixture } from './catalog-browser.fixture.mjs';
import { maxWorkbookBytes } from './ooxml.mjs';
import { admitValidation, maxCsvBytes } from './catalog-validation.mjs';
import { brokenStylesParts, catalogFormulaWorkbook, emptyFillParts, missingCellStyleParts, misspelledFillAttributeParts, referencedStyleParts, sheetPath, solidFillParts, workbookParts, zipWorkbook } from './workbook-fixture.mjs';

const at=()=>new Date().toISOString();
const doc={report:'patient-documents',action:'lookup',query:'Synthetic Fixture',programs:['ALL'],format:'json'};
const report={report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:['ALL'],format:'xlsx'};
const job=(id,filters=report)=>({id,filters,state:'running',attempts:1,last_started_at:at(),created_at:at()});

function syntheticRunner(){
  const state={pages:[],presented:0,closes:0,connects:0,runs:[],ready:true};
  const makePage=()=>{
    const page={isClosed:()=>!state.pages.includes(page),bringToFront:async()=>{state.presented++;},
      close:async()=>{state.pages=state.pages.filter(p=>p!==page);}};
    state.pages.push(page);
    return page;
  };
  const browser={isConnected:()=>state.pages.length>0,contexts:()=>[ctx]};
  const ctx={browser:()=>browser,pages:()=>state.pages.slice()};
  const anchor=makePage();
  const runner={
    browser,ctx,page:anchor,headless:false,
    status:async()=>({state:state.ready?'ready':'review_required'}),
    reportReviewResolved:async()=>state.ready&&state.pages.length===1,
    attendedHomeProof:async()=>state.ready&&state.pages.length===1?{
      refresh:async()=>true,valid:()=>state.ready&&state.pages.length===1,dispose:async()=>{}
    }:null,
    close:async()=>{state.closes++;state.pages=[];},
    connect:async()=>{state.connects++;return runner.status();},
    run:async(f,id)=>{state.runs.push(id);return {name:'synthetic.xlsx'};}
  };
  const retain=()=>{
    const task=makePage();
    runner.page=task;
    runner.taskReviewOrigin={serial:true,ctx,page:anchor,taskPage:task,pages:[anchor,task]};
    return task;
  };
  return {runner,state,anchor,retain,makePage};
}

async function fixture(t){
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-serial-restart-')),privateDir=path.join(dir,'private');
  await mkdir(privateDir);
  const open=()=>new Store(path.join(privateDir,'reports.sqlite')),apps=[];
  t.after(async()=>{for(const app of apps.reverse())await app.close({forceWorkerReview:true});await rm(dir,{recursive:true,force:true});});
  const launch=async(runner,options={})=>{
    const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
    const app=await createServer({port:0,stateDir:dir,downloads:dir,runner,ownershipKernel,
      browserWorkers:1,alertWebhook:'',workflowBridge:{close:async()=>{}},...options});
    apps.push(app);
    const request=async(route,body,attended=false)=>{
      const headers={'X-PCNX-Token':app.token,...(attended?{Origin:app.base,'Sec-Fetch-Site':'same-origin'}:{})};
      const response=await fetch(app.base+route,body===undefined?{headers}:{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
      return {status:response.status,data:await response.json()};
    };
    return {app,request,connect:(body={},attended=false)=>request('/api/session/open',body,attended),
      review:(action,generation,attended=true)=>request('/api/session/worker-review',{action,generation},attended),
      reviewStatus:async()=>(await request('/api/status')).data.worker_review};
  };
  return {dir,open,launch};
}

test('serial document retention binds its attempt and only attended proof can settle the live original',async t=>{
  const f=await fixture(t),{runner,state,anchor,retain}=syntheticRunner(),api=await f.launch(runner);
  let task,recoveries=0;
  api.app.queue.documents=async()=>{
    const [pending]=api.app.store.workerHolds();
    assert.deepEqual([pending.kind,pending.phase],['serial','pending']);
    task=retain();
    throw new ReportError('WORKER_REVIEW_REQUIRED','Synthetic original needs review.');
  };
  runner.recoverSerialTaskHome=async (current,release)=>{
    recoveries++;
    assert.equal(current(),true);
    if(recoveries===1)return false;
    release(task);
    await task.close();
    runner.page=anchor;
    runner.taskReviewOrigin=null;
    return true;
  };
  const j=api.app.queue.submit(doc),failed=await api.app.queue.wait(j.id);
  const [row]=api.app.store.workerHolds();
  assert.deepEqual([row.kind,row.phase,row.job_id,row.attempt],['serial','held',j.id,jobAttempt(failed)]);
  assert.equal((await api.connect()).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal((await api.connect({attended:true})).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal((await api.connect({attended:true,interactive:false},true)).data.code,'WORKER_REVIEW_REQUIRED');
  runner.authPending=true;
  assert.equal((await api.connect({attended:true},true)).data.code,'WORKER_REVIEW_REQUIRED');
  runner.authPending=false;
  assert.deepEqual([recoveries,state.presented,state.connects],[0,0,0]);
  assert.equal((await api.connect({attended:true},true)).status,409);
  assert.equal(task.isClosed(),false);
  assert.deepEqual(api.app.store.workerHolds(),[row]);
  await assert.rejects(api.app.close(),{code:'SHUTDOWN_WORKER_REVIEW_REQUIRED'});
  assert.equal((await api.connect({attended:true},true)).status,200);
  assert.deepEqual([recoveries,state.presented,state.connects,task.isClosed()],[2,2,0,true]);
  assert.deepEqual(api.app.store.workerHolds(),[]);
  assert.equal(api.app.queue.paused,false);
});

test('serial printout retains the original and the primary clinical error across restart',async t=>{
  const f=await fixture(t),first=syntheticRunner(),before=await f.launch(first.runner);
  before.app.queue.documents=async()=>{
    first.retain();
    throw Object.assign(new ReportError('DOCUMENT_IDENTITY_REVIEW','Synthetic printout identity mismatch.',422),
      {worker_review_required:true,preserve_viewer:true});
  };
  const {id}=before.app.queue.submit({...doc,action:'printout',patid:'123',expected_name:'Fictional Example',
    form:'Progress Note Printout',start_date:'2026-07-08',end_date:'2026-07-09'});
  const failed=await before.app.queue.wait(id);
  assert.equal(failed.code,'DOCUMENT_IDENTITY_REVIEW');
  assert.ok(failed.cleanup_warning);
  assert.equal(failed.result,undefined);
  assert.equal(before.app.store.workerHolds()[0].job_id,id);
  assert.equal(first.runner.page.isClosed(),false);
  await before.app.close({forceWorkerReview:true});

  const after=await f.launch(syntheticRunner().runner);
  assert.equal(after.app.store.job(id).code,'DOCUMENT_IDENTITY_REVIEW');
  assert.equal(after.app.store.workerHolds()[0].job_id,id);
  assert.equal(after.app.queue.paused,true);
});

test('serial restart rejects Connect at new clean Home and acknowledges only the lost attempt after presentation',async t=>{
  const f=await fixture(t),first=syntheticRunner(),before=await f.launch(first.runner);
  before.app.queue.documents=async()=>{first.retain();return {review_required:true,verified:true};};
  const retained=before.app.queue.submit(doc),completed=await before.app.queue.wait(retained.id);
  assert.equal(completed.state,'complete');
  await before.app.close({forceWorkerReview:true});

  const seed=f.open();
  const interrupted=job('same-attempt',doc),newer=job('newer-attempt',doc);
  for(const j of [interrupted,newer]){
    seed.save(j);
    seed.beginWorkerHold(randomUUID(),j.id,at(),'pending',{kind:'serial',bindAttempt:true});
  }
  seed.save({...newer,state:'queued',attempts:2});
  seed.close();

  const second=syntheticRunner(),after=await f.launch(second.runner);
  const review=await after.reviewStatus();
  assert.equal(review.count,3);
  assert.equal(after.app.store.job(interrupted.id).code,'INTERRUPTED');
  assert.deepEqual(after.app.store.job(retained.id).result,completed.result);
  assert.deepEqual([after.app.store.job(newer.id).state,after.app.store.job(newer.id).attempts],['queued',2]);
  assert.equal((await after.connect()).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal((await after.connect({attended:true},true)).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal(second.state.connects,0);
  assert.equal((await after.review('acknowledge',review.generation,false)).status,403);
  assert.equal((await after.review('acknowledge',review.generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await after.review('open',review.generation)).status,200);
  after.app.queue.pump=async()=>{};
  assert.equal((await after.review('acknowledge',review.generation)).status,200);
  assert.equal(after.app.store.job(newer.id).attempts,2);
  assert.equal(after.app.store.job(newer.id).state,'queued');
  assert.equal(after.app.store.job(interrupted.id).attempts,1);
  assert.equal(after.app.queue.paused,false);
});

test('loss of a live serial task requires presentation of its original surviving Home',async t=>{
  const f=await fixture(t),{runner,state,anchor,retain}=syntheticRunner(),api=await f.launch(runner);
  let task;
  api.app.queue.documents=async()=>{task=retain();return {review_required:true};};
  const j=api.app.queue.submit(doc);
  await api.app.queue.wait(j.id);
  await task.close();
  const {generation}=await api.reviewStatus();
  assert.equal((await api.connect()).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal((await api.review('open',generation)).status,200);
  assert.equal(runner.page,anchor);
  assert.equal((await api.review('acknowledge',generation)).status,200);
  assert.deepEqual([state.presented,state.closes,anchor.isClosed()],[1,0,false]);
  assert.equal(runner.taskReviewOrigin,null);
});

test('all surviving serial originals need presentation and Home proof, and a second loss invalidates both',async t=>{
  const f=await fixture(t),{runner,state,anchor,retain,makePage}=syntheticRunner(),api=await f.launch(runner);
  let task,popup;
  const reads=[];
  const atHome=new Set();
  runner.attendedHomeProof=async({page,allowedPages})=>{
    reads.push(page);
    assert.deepEqual(allowedPages,state.pages);
    return {refresh:async()=>atHome.has(page),valid:()=>atHome.has(page),dispose:async()=>{}};
  };
  api.app.queue.documents=async()=>{
    task=retain();
    popup=makePage();
    runner.taskReviewOrigin.pages.push(popup);
    return {review_required:true};
  };
  await api.app.queue.wait(api.app.queue.submit(doc).id);
  await anchor.close();
  const first=(await api.reviewStatus()).generation;
  assert.equal((await api.review('open',first)).status,200);
  assert.equal(state.presented,2);
  atHome.add(task);
  assert.equal((await api.review('acknowledge',first)).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  assert.deepEqual(reads,[task,popup]);
  assert.equal(api.app.store.workerHolds().length,1);
  await popup.close();
  const second=(await api.reviewStatus()).generation;
  assert.notEqual(first,second);
  assert.equal((await api.review('acknowledge',first)).data.code,'WORKER_REVIEW_CHANGED');
  assert.equal((await api.review('acknowledge',second)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await api.review('open',second)).status,200);
  assert.equal((await api.review('acknowledge',second)).status,200);
  assert.equal(state.presented,3);
  assert.deepEqual(api.app.store.workerHolds(),[]);
});

test('an open serial original omitted from context inventory cannot be replaced or acknowledged',async t=>{
  const f=await fixture(t),{runner,state,anchor,retain}=syntheticRunner(),api=await f.launch(runner);
  api.app.queue.documents=async()=>{retain();return {review_required:true};};
  await api.app.queue.wait(api.app.queue.submit(doc).id);
  anchor.isClosed=()=>false;
  state.pages=state.pages.filter(p=>p!==anchor);
  const {generation}=await api.reviewStatus();
  assert.equal((await api.review('open',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await api.review('acknowledge',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.deepEqual([state.presented,state.closes,state.connects],[0,0,0]);
  assert.equal(api.app.store.workerHolds().length,1);
});

test('a late journaled viewer and subsequent loss require fresh presentation and Home proof',async t=>{
  const f=await fixture(t),{runner,state,anchor,retain,makePage}=syntheticRunner(),api=await f.launch(runner);
  Object.setPrototypeOf(runner.ctx,EventEmitter.prototype);
  Object.setPrototypeOf(anchor,EventEmitter.prototype);
  let task;
  api.app.queue.documents=async()=>{
    task=retain();
    Object.setPrototypeOf(task,EventEmitter.prototype);
    watchReportViewer(runner,task,'patient-documents',HOME_BLOCKERS);
    return {review_required:true};
  };
  await api.app.queue.wait(api.app.queue.submit(doc).id);
  const viewer=makePage();
  Object.setPrototypeOf(viewer,EventEmitter.prototype);
  let closed=false;
  viewer.isClosed=()=>closed;
  runner.ctx.emit('page',viewer);
  assert.equal((await api.connect({attended:true},true)).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  const home=new Set([anchor,task]);
  runner.attendedHomeProof=async({page,allowedPages})=>{
    assert.ok(allowedPages.includes(page));
    return {refresh:async()=>home.has(page),valid:()=>home.has(page),dispose:async()=>{}};
  };
  const first=(await api.reviewStatus()).generation;
  assert.equal((await api.review('open',first)).status,200);
  assert.equal(state.presented,3);
  assert.equal((await api.review('acknowledge',first)).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  state.pages=state.pages.filter(p=>p!==viewer);
  const omitted=(await api.reviewStatus()).generation;
  assert.notEqual(omitted,first);
  assert.equal((await api.review('open',omitted)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  state.pages.push(viewer);
  const restored=(await api.reviewStatus()).generation;
  assert.notEqual(restored,omitted);
  assert.equal((await api.review('open',restored)).status,200);
  assert.equal(state.presented,6);
  await viewer.close();closed=true;viewer.emit('close');
  const lost=(await api.reviewStatus()).generation;
  assert.notEqual(lost,restored);
  assert.equal((await api.review('acknowledge',restored)).data.code,'WORKER_REVIEW_CHANGED');
  assert.equal((await api.review('acknowledge',lost)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await api.review('open',lost)).status,200);
  assert.equal((await api.review('acknowledge',lost)).status,200);
  assert.equal(state.presented,8);
  assert.equal(api.app.store.workerHolds().length,0);
  assert.equal(originalViewerPages(runner,runner.ctx).size,0);
  assert.equal([anchor,task].every(p=>!p.isClosed()),true);
});

test('serial restart without a browser needs attended presentation of restored Home before review can settle',async t=>{
  const f=await fixture(t),before=await f.launch(syntheticRunner().runner),j=job('serial-no-surface',doc);
  before.app.store.save(j);
  before.app.store.beginWorkerHold(randomUUID(),j.id,at(),'pending',{kind:'serial',bindAttempt:true});
  before.app.store.save({...j,state:'queued'});
  await before.app.close({forceWorkerReview:true});
  const {runner,state,anchor}=syntheticRunner(),surface={browser:runner.browser,ctx:runner.ctx,page:anchor};
  Object.assign(runner,{browser:null,ctx:null,page:null,open:async({interactive})=>{
    assert.equal(interactive,true);
    Object.assign(runner,surface);
  }});
  const after=await f.launch(runner),{generation}=await after.reviewStatus();
  assert.equal(after.app.store.job(j.id).code,'INTERRUPTED');
  assert.equal((await after.connect({attended:true},true)).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal((await after.review('acknowledge',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal(runner.page,null);
  assert.equal((await after.review('open',generation)).status,200);
  assert.equal(runner.page,anchor);
  assert.equal((await after.review('acknowledge',generation)).status,200);
  assert.deepEqual([state.presented,state.connects,state.runs.length],[1,0,0]);
  assert.equal(after.app.store.job(j.id).attempts,1);
});

test('completed downloads match their stored capture even when another edition has the same filters and length',async t=>{
  const f=await fixture(t),seed=f.open(),first=job(randomUUID(),{...report,format:'csv'}),second=job(randomUUID(),first.filters);
  const other=Buffer.from(csv.toString().replace('99000001','99000002'));
  assert.equal(other.length,csv.length);
  for(const [j,bytes] of [[first,csv],[second,other]]){
    await publish(f,j,bytes);
    seed.save(j);
  }
  seed.close();
  const file=fileFor(f,first);
  for(let pass=0;pass<2;pass++){
    const {app}=await f.launch(syntheticRunner().runner);
    const get=j=>fetch(app.base+'/api/jobs/'+j.id+'/download',{headers:{'X-PCNX-Token':app.token}});
    try{
      assert.equal(app.store.job(first.id).state,'complete');
      await writeFile(file,other);
      const refused=await get(first);
      assert.equal(refused.status,409);
      assert.equal(refused.headers.get('content-disposition'),null);
      assert.equal((await refused.json()).code,'SOURCE_CHANGED');
      await writeFile(file,csv);
      for(const [j,bytes] of [[first,csv],[second,other]]){
        const res=await get(j);
        assert.equal(res.status,200);
        assert.deepEqual(Buffer.from(await res.arrayBuffer()),bytes);
      }
    }finally{await app.close({forceWorkerReview:true});}
  }
});

test('a genuine serial restart restores a headed Home fixture without replaying the retained task',{skip:process.platform!=='win32',timeout:60000},async t=>{
  // Finish native Windows browser cleanup before the fixture releases its service and database.
  let fixtureBrowser;
  t.after(async()=>{await fixtureBrowser?.close();});
  const f=await fixture(t),first=syntheticRunner(),before=await f.launch(first.runner);
  before.app.queue.documents=async()=>{first.retain();return {review_required:true};};
  const j=await before.app.queue.wait(before.app.queue.submit(doc).id);
  await before.app.close({forceWorkerReview:true});
  const {chromium}=await import('playwright');
  const launch=async options=>{
    assert.equal(options.headless,false);
    const browser=await chromium.launch({...options,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
      '--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
    fixtureBrowser=browser;
    const create=browser.newContext.bind(browser);
    browser.newContext=async options=>{
      const ctx=await create({...options,serviceWorkers:'block'});
      await ctx.routeWebSocket('**/*',ws=>ws.close());
      await ctx.route('**/*',route=>route.request().url()===origin+'/'
        ?route.fulfill({contentType:'text/html',body:'<!doctype html><div>AVPM | DIVI | Synthetic</div><button>Logout</button>'})
        :route.abort('blockedbyclient'));
      return ctx;
    };
    return browser;
  };
  const runner=new Runner(f.dir,{chromium:{launch}});
  runner.auth={cfg:{headless:true,reuse_session:false,auto_sign_in:false},session:{cookies:[],origins:[]}};
  const after=await f.launch(runner),{generation}=await after.reviewStatus();
  after.app.queue.documents=async()=>assert.fail('the retained task must not replay');
  assert.equal(runner.page,null);
  assert.equal((await after.review('acknowledge',generation)).data.code,'WORKER_REVIEW_WINDOW_REQUIRED');
  assert.equal((await after.review('open',generation)).status,200);
  assert.equal(runner.authOutcome,'session_restored');
  const cdp=await runner.ctx.newCDPSession(runner.page);
  try{
    const {windowId,bounds}=await cdp.send('Browser.getWindowForTarget');
    assert.ok(windowId>0&&bounds.width>0&&bounds.height>0&&bounds.windowState!=='minimized');
  }finally{await cdp.detach();}
  assert.equal((await after.review('acknowledge',generation)).status,200);
  assert.deepEqual(after.app.store.job(j.id),j);
  assert.deepEqual(after.app.store.workerHolds(),[]);
});

test('shutdown during attended serial recovery leaves the checkpoint for a new service',async t=>{
  const f=await fixture(t),first=syntheticRunner(),before=await f.launch(first.runner);
  const entered=Promise.withResolvers(),proceed=Promise.withResolvers();
  let guardAtExit=true;
  before.app.queue.documents=async()=>{first.retain();return {review_required:true};};
  first.runner.recoverSerialTaskHome=async current=>{
    entered.resolve();
    await proceed.promise;
    guardAtExit=current();
    return false;
  };
  const j=before.app.queue.submit(doc);
  await before.app.queue.wait(j.id);
  const connect=before.connect({attended:true},true);
  await entered.promise;
  const stop=before.app.close({forceWorkerReview:true});
  proceed.resolve();
  assert.equal((await connect).data.code,'WORKER_REVIEW_REQUIRED');
  assert.equal(guardAtExit,false);
  await stop;
  const after=await f.launch(syntheticRunner().runner);
  assert.equal((await after.reviewStatus()).count,1);
  assert.equal((await after.connect()).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal(after.app.store.job(j.id).state,'complete');
});

test('interrupted attended acknowledgment preserves the legacy serial hold across reopening',async t=>{
  const f=await fixture(t),seed=f.open(),j=job('legacy',doc);
  seed.save({...j,state:'failed',code:'WORKER_REVIEW_REQUIRED'});
  seed.queueReview(true,{code:'WORKER_REVIEW_REQUIRED',report:doc.report,job_id:j.id,hold_since:at()});
  seed.close();
  const first=syntheticRunner(),entered=Promise.withResolvers(),proceed=Promise.withResolvers();
  first.runner.attendedHomeProof=async()=>({
    refresh:async()=>{entered.resolve();await proceed.promise;return true;},valid:()=>true,dispose:async()=>{}
  });
  const before=await f.launch(first.runner),old=(await before.reviewStatus()).generation;
  assert.equal((await before.review('open',old)).status,200);
  const ack=before.review('acknowledge',old);
  await entered.promise;
  const stop=before.app.close({forceWorkerReview:true});
  proceed.resolve();
  assert.equal((await ack).data.code,'WORKER_REVIEW_UNAVAILABLE');
  await stop;

  const after=await f.launch(syntheticRunner().runner),current=(await after.reviewStatus()).generation;
  assert.notEqual(current,old);
  assert.equal((await after.review('acknowledge',old)).data.code,'WORKER_REVIEW_CHANGED');
  assert.equal((await after.review('open',current)).status,200);
  assert.equal((await after.review('acknowledge',current)).status,200);
  assert.equal(after.app.store.queueHold(),null);
  assert.equal(after.app.store.job(j.id).code,'WORKER_REVIEW_REQUIRED');
});

const xlsx=zipWorkbook();
const csv=Buffer.from('"Census Report"\r\n"Patient ID","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"99000001","Synthetic Site","Active","10/2/2026",""\r\n');
const fileFor=(f,j)=>path.join(f.dir,catalogName(j.filters,j.id));

test('catalog ingestion binds the capture pair to the job and attempt before adding archive rows',async t=>{
  const f=await fixture(t),store=f.open(),filters={...report,format:'csv'};
  try{
    const owner=job(randomUUID(),filters),other=job(randomUUID(),filters);
    const file=await publish(f,owner,csv),meta=JSON.parse(await readFile(file+'.json','utf8'));
    const capture=meta.catalog_capture;
    owner.result={...capture.result,sha256:capture.sha256};
    const later=Buffer.from(csv.toString().replace('99000001','99000002'));
    const foreign=JSON.parse(await readFile((await publish(f,other,later))+'.json','utf8'));
    const {catalog_capture:originalReceipt,...metadataOnly}=meta;
    for(const [data,receipt] of [
      [later,foreign],
      [csv,metadataOnly],
      [csv,{...meta,catalog_capture:{...originalReceipt,proof:undefined}}],
      [csv,{...meta,catalog_capture:{...originalReceipt,proof:'owned-report-export-v1'}}],
      [csv,{...meta,catalog_capture:{...capture,id:other.id}}],
      [csv,{...meta,catalog_capture:{...capture,attempt:jobAttempt({...owner,attempts:2})}}]
    ]){
      await writeFile(file,data);
      await writeFile(file+'.json',JSON.stringify(receipt));
      await assert.rejects(store.ingest(owner,f.dir),{code:'IMPORT_INVALID'});
      for(const table of ['batches','rows','archive_outbox']){
        assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
      }
      assert.equal(owner.state,'running');
    }
    await writeFile(file,csv);
    await writeFile(file+'.json',JSON.stringify(meta));
    await store.ingest(owner,f.dir);
    assert.equal(store.job(owner.id).state,'complete');
    assert.equal(store.batch(owner.id).sha256,capture.sha256);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM archive_outbox').get().n,1);
  }finally{store.close();}
});
// Seed the recovery boundary with bytes already verified at capture time.
async function publish(f,j,bytes,{metaFilters=j.filters,proof=catalogCaptureProof,records=1,patientScope,dateScopeProof,attachmentProof=proof===catalogProofFor(j.filters.report)?attachmentDateProof:undefined}={}){
  const file=fileFor(f,j);
  const data=await stageCatalog(file,partial=>writeFile(partial,bytes));
  const result={name:path.basename(file),bytes:bytes.length,format:j.filters.format,empty:false,...(j.filters.format==='csv'?{records}:{}),
    ...(patientScope&&{patient_scope:patientScope}),
    ...(attachmentProof&&{attachment_date_proof:attachmentProof}),
    ...(patientScope&&(proof===catalogProofFor(j.filters.report)||/owned-report-export-v[456]-/.test(proof))&&{patient_scope_proof:proof}),
    ...(dateScopeProof&&{date_scope_proof:dateScopeProof})};
  await publishCatalog(file,data,{...j.filters,...result,provider,generated_at:at()},{id:j.id,attempt:jobAttempt(j),filters:metaFilters,result,proof:proof??undefined});
  return file;
}

test('complete catalog evidence recovers the exact job without export or duplicate CSV archive',async t=>{
  const f=await fixture(t),seed=f.open(),excel=job('complete-xlsx'),sheet=job('complete-csv',{...report,format:'csv'}),unstarted=job('unstarted');
  for(const j of [excel,sheet,unstarted])seed.save(j);
  const excelFile=await publish(f,excel,xlsx),sheetFile=await publish(f,sheet,csv);
  await link(excelFile,excelFile+'.partial');
  await link(sheetFile+'.json',sheetFile+'.json.partial');
  const originals=await Promise.all([excelFile,sheetFile,excelFile+'.json',sheetFile+'.json'].map(file=>readFile(file)));
  seed.close();
  const fake=syntheticRunner(),first=await f.launch(fake.runner);
  await first.app.queue.wait(unstarted.id);
  assert.deepEqual(fake.state.runs,[unstarted.id]);
  assert.equal(first.app.store.job(unstarted.id).requeues,1);
  for(const j of [excel,sheet]){
    assert.equal(first.app.store.job(j.id).state,'complete');
    assert.equal(first.app.store.job(j.id).attempts,1);
  }
  assert.deepEqual(first.app.store.snapshots().map(s=>[s.id,s.records]),[[sheet.id,1]]);
  assert.equal(first.app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
  assert.deepEqual(await Promise.all([excelFile,sheetFile,excelFile+'.json',sheetFile+'.json'].map(file=>readFile(file))),originals);
  await first.app.close();
  const next=syntheticRunner(),after=await f.launch(next.runner);
  assert.deepEqual(next.state.runs,[]);
  assert.equal(after.app.store.snapshots().length,1);
  assert.equal(after.app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
});

test('finalized evidence completes its exact checkpointed job and keeps the separate review across restarts',async t=>{
  const f=await fixture(t),seed=f.open(),j=job('checkpointed-csv',{...report,format:'csv'});
  seed.save(j);
  seed.beginWorkerHold(randomUUID(),j.id,at(),'pending',{bindAttempt:true});
  const [checkpoint]=seed.workerHolds(),file=await publish(f,j,csv),sidecar=await readFile(file+'.json');
  seed.close();

  let result;
  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),api=await f.launch(fake.runner),saved=api.app.store.job(j.id);
    assert.deepEqual([saved.state,saved.code,saved.attempts,saved.result.snapshot_id],['complete',undefined,1,j.id]);
    if(pass)assert.deepEqual(saved,result);
    result=saved;
    assert.deepEqual(api.app.store.snapshots().map(s=>[s.id,s.records]),[[j.id,1]]);
    assert.equal(api.app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
    assert.deepEqual(api.app.store.workerHolds(),[checkpoint]);
    assert.deepEqual(fake.state.runs,[]);
    assert.deepEqual(await readFile(file),csv);
    assert.deepEqual(await readFile(file+'.json'),sidecar);
    const {generation,count}=await api.reviewStatus();
    assert.equal(count,1);
    assert.equal((await api.connect({attended:true},true)).data.code,'WORKER_REVIEW_ACK_REQUIRED');
    if(pass){
      assert.equal((await api.review('open',generation)).status,200);
      assert.equal((await api.review('acknowledge',generation)).status,200);
      assert.deepEqual(api.app.store.job(j.id),result);
      assert.deepEqual(api.app.store.workerHolds(),[]);
    }
    await api.app.close({forceWorkerReview:true});
  }
});

test('restart rejects an explicit provider conflict and holds an older receipt without attempt proof',async t=>{
  const f=await fixture(t),seed=f.open(),filters={...report,format:'csv'};
  const conflict=job(randomUUID(),filters),unproven=job(randomUUID(),filters);
  seed.save(conflict);seed.save(unproven);
  const wrong=Buffer.from(csv.toString().replace('\r\n','\r\n"Provider: Fictional Other Provider"\r\n'));
  const oldProof='owned-report-export-v1';
  await publish(f,conflict,wrong,{proof:oldProof});
  await publish(f,unproven,csv,{proof:oldProof});
  seed.close();
  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    assert.equal(app.store.job(conflict.id).code,'REPORT_MISMATCH');
    assert.equal(app.store.job(unproven.id).code,catalogEvidenceCode);
    for(const j of [conflict,unproven])assert.equal(app.store.job(j.id).download_url,undefined);
    assert.deepEqual(app.store.snapshots(),[]);
    assert.deepEqual(fake.state.runs,[]);
    assert.equal(app.queue.paused,true);
    await app.close({forceWorkerReview:true});
  }
});

test('completed downloads and recovery both reject conflicting late catalog parameters',async t=>{
  const f=await fixture(t),seed=f.open(),samples=[];
  const other='Fictional Other Provider', goodRange='10/01/2026 - 10/31/2026', oldRange='10/01/2025 - 10/31/2025';
  const artifactCsv=(org,range)=>Buffer.from(csv.toString()+`"Provider: ${org}","Date Range: ${range}"\r\n`);
  const sheet2='xl/worksheets/sheet2.xml', book='xl/workbook.xml', rel='xl/_rels/workbook.xml.rels', types='[Content_Types].xml';
  const row=(i,cells)=>`<row r="${i}">${cells.map((text,j)=>`<c r="${String.fromCharCode(65+j)}${i}" t="inlineStr"><is><t>${text}</t></is></c>`).join('')}</row>`;
  const artifactXlsx=(org,year)=>zipWorkbook({
    ...workbookParts,
    [types]:workbookParts[types].replace('</Types>',workbookParts[types].match(/<Override PartName="\/xl\/worksheets\/sheet1\.xml"[^>]+>/)[0]
      .replace('sheet1','sheet2')+'</Types>'),
    [book]:workbookParts[book].replace('</sheets>','<sheet name="Later scope" sheetId="2" r:id="rId2"/></sheets>'),
    [rel]:workbookParts[rel].replace('</Relationships>',workbookParts[rel].match(/<Relationship Id="rId1"[^>]+>/)[0]
      .replace('rId1','rId2').replace('sheet1','sheet2')+'</Relationships>'),
    [sheetPath]:workbookParts[sheetPath].replace('</sheetData>',row(2,['Patient ID','Program','Patient Status'])+
      row(3,['99000001',`Provider: ${other}`,`Date Range: ${oldRange}`])+'</sheetData>'),
    [sheet2]:workbookParts[sheetPath].replace(/<row .*?<\/row>/,row(41,[`Provider: ${org}`,'Start Date',`10/01/${year}`]))
  });
  const drafts={report:'documents-in-draft',start_date:'2026-01-01',end_date:'2026-11-10'};
  for(const [format,bytes,valid,scope=report] of [
    ['csv',artifactCsv(provider,goodRange),true], ['csv',artifactCsv(other,goodRange),false], ['csv',artifactCsv(provider,oldRange),false],
    ['xlsx',artifactXlsx(provider,2026),true], ['xlsx',artifactXlsx(other,2026),false], ['xlsx',artifactXlsx(provider,2025),false],
    ...['detail','matchingDateBelow','cached','formulaBelow','dateBelow','foreignTitle'].map(mode=>
      ['xlsx',catalogFormulaWorkbook(mode),mode==='detail'||mode==='matchingDateBelow',drafts])
  ]){
    const filters={...report,...scope,format};
    const interrupted=job(randomUUID(),filters),completed=job(randomUUID(),filters);
    await publish(f,interrupted,bytes);
    await writeFile(fileFor(f,completed),bytes);
    seed.save(interrupted);
    seed.save({...completed,state:'complete',result:{name:catalogName(filters,completed.id),format,bytes:bytes.length},finished_at:at()});
    samples.push({interrupted,completed,bytes,valid});
  }
  seed.close();
  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    for(const {interrupted,completed,bytes,valid} of samples){
      assert.deepEqual([app.store.job(interrupted.id).state,app.store.job(interrupted.id).code],
        valid?['complete',undefined]:['failed','REPORT_MISMATCH']);
      for(const [j,status] of [[interrupted,valid?200:409],[completed,valid?200:502]]){
        const response=await fetch(app.base+`/api/jobs/${j.id}/download`,{headers:{'X-PCNX-Token':app.token}});
        assert.equal(response.status,status);
        assert.equal(response.headers.has('Content-Disposition'),valid);
        if(valid)assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
        else assert.equal((await response.json()).code,status===409?'NOT_READY':'REPORT_MISMATCH');
        assert.deepEqual(await readFile(fileFor(f,j)),bytes);
      }
    }
    assert.deepEqual(fake.state.runs,[]);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
    await app.close({forceWorkerReview:true});
  }
});

test('oversized workbook stays under review on restart and returns 503 before download',async t=>{
  const f=await fixture(t),seed=f.open(),interrupted=job(randomUUID()),completed=job(randomUUID());
  seed.save(interrupted);
  const interruptedFile=await publish(f,interrupted,xlsx);
  const completedFile=await publish(f,completed,xlsx,{proof:null});
  for(const file of [interruptedFile,completedFile])await truncate(file,maxWorkbookBytes+1);
  seed.save({...completed,state:'complete',result:{name:path.basename(completedFile),format:'xlsx'}});
  seed.close();

  const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
  assert.deepEqual(fake.state.runs,[]);
  assert.equal(app.store.job(interrupted.id).code,catalogEvidenceCode);
  const response=await fetch(app.base+`/api/jobs/${completed.id}/download`,{headers:{'X-PCNX-Token':app.token}});
  assert.equal(response.status,503);
  assert.equal(response.headers.get('content-disposition'),null);
  assert.equal((await response.json()).code,'WORKBOOK_VALIDATION_UNAVAILABLE');
});

test('oversized legacy CSV is retained and refused during ingestion, restart, and download',async t=>{
  const f=await fixture(t),seed=f.open(),filters={...report,format:'csv'};
  const interrupted=job(randomUUID(),filters),completed=job(randomUUID(),filters);
  seed.save(interrupted);
  const interruptedFile=await publish(f,interrupted,csv);
  const completedFile=await publish(f,completed,csv,{proof:null});
  for(const file of [interruptedFile,completedFile])await truncate(file,maxCsvBytes+1);
  const result={name:path.basename(completedFile),format:'csv'};
  await assert.rejects(seed.ingest({...completed,result},f.dir),{code:'CSV_VALIDATION_UNAVAILABLE',status:503});
  seed.save({...completed,state:'complete',result});
  seed.close();

  const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
  const saved=app.store.job(interrupted.id);
  assert.deepEqual(fake.state.runs,[]);
  assert.equal(saved.code,catalogEvidenceCode);
  assert.equal(saved.report_failure.primary_code,'CSV_VALIDATION_UNAVAILABLE');
  const response=await fetch(app.base+`/api/jobs/${completed.id}/download`,{headers:{'X-PCNX-Token':app.token}});
  assert.equal(response.status,503);
  assert.equal(response.headers.get('content-disposition'),null);
  assert.equal((await response.json()).code,'CSV_VALIDATION_UNAVAILABLE');
  for(const file of [interruptedFile,completedFile])assert.equal((await stat(file)).size,maxCsvBytes+1);
});

test('concurrent workbook downloads bound admission and complete after the heavy lane clears',async t=>{
  const f=await fixture(t),seed=f.open(),completed=job(randomUUID());
  const file=await publish(f,completed,xlsx,{proof:null});
  seed.save({...completed,state:'complete',result:{name:path.basename(file),format:'xlsx'}});
  seed.close();
  const {app}=await f.launch(syntheticRunner().runner);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const heavy=admitValidation('xlsx',xlsx.length,()=>gate);
  const request=()=>fetch(app.base+`/api/jobs/${completed.id}/download`,{
    headers:{'X-PCNX-Token':app.token},signal:AbortSignal.timeout(5000)
  });
  const requests=[request(),request(),request()];
  try {
    const first=await Promise.race(requests);
    assert.equal(first.status,503);
    assert.equal(first.headers.get('retry-after'),'2');
    assert.equal(first.headers.get('content-disposition'),null);
    assert.equal((await first.json()).code,'CATALOG_VALIDATION_BUSY');
  } finally {
    release();
    await heavy;
    await Promise.allSettled(requests);
  }
  const downloads=(await Promise.all(requests)).filter(response=>response.status===200);
  assert.equal(downloads.length,2);
  for(const response of downloads)assert.deepEqual(Buffer.from(await response.arrayBuffer()),xlsx);
});

test('restart rejects matching but invalid catalog evidence without creating a surface hold',async t=>{
  for(const held of [false,true])await t.test(held?'existing worker checkpoint':'no outstanding window',async t=>{
    const f=await fixture(t),seed=f.open(),filters={...report,format:'csv'};
    const good=job('good-csv',filters),bad=job('bad-csv',filters),broken=job('bad-workbook');
    const duplicate=Buffer.from(csv.toString().replace('"Date of Discharge"','"Patient Status"'));
    const incomplete=xlsx.subarray(0,-22);
    for(const [j,data] of [[good,csv],[bad,duplicate],[broken,incomplete]]){
      seed.save(j);await publish(f,j,data);
    }
    if(held)seed.beginWorkerHold(randomUUID(),bad.id,at(),'pending',{bindAttempt:true});
    const originals=seed.workerHolds();
    seed.close();
    for(let pass=0;pass<2;pass++){
      const fake=syntheticRunner(),api=await f.launch(fake.runner),{store,queue}=api.app;
      for(const [j,code,data] of [[bad,'IMPORT_INVALID',duplicate],[broken,'INVALID_DOWNLOAD',incomplete]]){
        const saved=store.job(j.id);
        assert.deepEqual([saved.state,saved.code,saved.attempts,saved.result,saved.download_url],['failed',code,1,undefined,undefined]);
        assert.deepEqual(saved.report_failure,{primary_stage:'validate_report',primary_code:code,attempt:1});
        assert.deepEqual(await readFile(fileFor(f,j)),data);
      }
      assert.deepEqual(store.snapshots().map(s=>s.id),[good.id]);
      assert.deepEqual(store.workerHolds(),originals);
      assert.equal(queue.paused,held);
      assert.deepEqual(fake.state.runs,[]);
      if(pass){
        const next=queue.submit(report);
        if(held){
          assert.equal(store.job(next.id).state,'queued');
          const {generation}=await api.reviewStatus();
          assert.equal((await api.review('open',generation)).status,200);
          assert.equal((await api.review('acknowledge',generation)).status,200);
        }
        assert.equal((await queue.wait(next.id)).state,'complete');
        assert.deepEqual(fake.state.runs,[next.id]);
        assert.deepEqual(store.workerHolds(),[]);
      }
      await api.app.close({forceWorkerReview:true});
    }
  });
});

test('linked styles are checked during recovery and before serving legacy catalog downloads',async t=>{
  const f=await fixture(t),seed=f.open(),good=job(randomUUID()),legacyGood=job(randomUUID()),legacyLimit=job(randomUUID());
  const intact=zipWorkbook(solidFillParts,{compressed:true});
  const book='xl/workbook.xml',oversized=zipWorkbook({...referencedStyleParts,[book]:referencedStyleParts[book]+' '.repeat(4*1024**2)},{compressed:true});
  const damaged=[brokenStylesParts,missingCellStyleParts,emptyFillParts,misspelledFillAttributeParts].map(parts=>({
    job:job(randomUUID()),legacy:job(randomUUID()),bytes:zipWorkbook(parts,{compressed:true})
  }));
  const samples=[[good,intact,false],[legacyGood,intact,true],[legacyLimit,oversized,true],
    ...damaged.flatMap(({job,legacy,bytes})=>[[job,bytes,false],[legacy,bytes,true]])];
  for(const [j,bytes,legacy] of samples){
    seed.save(j);
    const file=await publish(f,j,bytes,{proof:legacy?null:catalogCaptureProof});
    if(legacy)seed.save({...j,state:'complete',result:{name:path.basename(file),bytes:bytes.length,format:'xlsx'},
      download_url:`/api/jobs/${j.id}/download`,finished_at:at()});
  }
  seed.close();

  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),{app,request}=await f.launch(fake.runner);
    const {store,queue}=app,route=j=>`/api/jobs/${j.id}/download`;
    assert.equal(queue.paused,false);
    assert.deepEqual(fake.state.runs,[]);
    const get=j=>fetch(app.base+route(j),{headers:{'X-PCNX-Token':app.token}});
    for(const {job,legacy,bytes} of damaged){
      const saved=store.job(job.id);
      assert.deepEqual([saved.state,saved.code,saved.attempts,saved.result,saved.download_url],['failed','INVALID_DOWNLOAD',1,undefined,undefined]);
      assert.deepEqual(saved.report_failure,{primary_stage:'validate_report',primary_code:'INVALID_DOWNLOAD',attempt:1});
      assert.equal((await request(route(job))).status,409);
      const refused=await get(legacy);
      assert.equal(refused.status,502);
      assert.equal(refused.headers.get('content-disposition'),null);
      assert.equal((await refused.json()).code,'INVALID_DOWNLOAD');
      for(const j of [job,legacy])assert.deepEqual(await readFile(fileFor(f,j)),bytes);
    }
    for(const j of [good,legacyGood]){
      const accepted=await get(j);
      assert.equal(accepted.status,200);
      assert.match(accepted.headers.get('content-disposition'),/attachment/);
      assert.deepEqual(Buffer.from(await accepted.arrayBuffer()),intact);
    }
    const unavailable=await get(legacyLimit);
    assert.equal(unavailable.status,503);
    assert.equal(unavailable.headers.get('content-disposition'),null);
    assert.equal((await unavailable.json()).code,'WORKBOOK_VALIDATION_UNAVAILABLE');
    await app.close();
  }
});

test('catalog section and window conflicts are refused on recovery and legacy download', async t=>{
  const f=await fixture(t),seed=f.open();
  const csvFilters={...report,format:'csv'};
  const bookFilters={report:'documents-in-draft',start_date:'2026-01-01',end_date:'2026-11-10',programs:['ALL'],format:'xlsx'};
  const body=csv.toString();
  const bounds='"Date Range"\r\n"10/1/2026 - 10/31/2026"\r\n';
  const csvWith=fields=>Buffer.from(body.replace('\r\n','\r\n'+fields));
  const samples=[
    ['csv-valid',csvFilters,csvWith(bounds),1,true],
    ...['and','or'].map(join=>['csv-extended-'+join,csvFilters,csvWith(bounds+'"'+join+' 11/1/2026 - 11/7/2026"\r\n')]),
    ...['Referral Number','Referral\nNumber'].map((caption,i)=>['csv-foreign-'+i,csvFilters,
      Buffer.from(body+'"'+caption+'","Referral Reason","Disposition","Closed On"\r\n'+
        '"00456","Transportation","Declined","10/8/2026"\r\n'),2]),
    ['csv-missing-id',csvFilters,Buffer.from(body+'"","Synthetic Site","Discharged","10/3/2026","10/4/2026"\r\n')],
    ...['serialMidnight','serialNoon','extendedRange','formulaExtendedRange','foreignTable'].map(mode=>
      [mode,bookFilters,catalogFormulaWorkbook(mode),undefined,mode==='serialMidnight'])
  ];
  const seeded=[];
  for(const [name,filters,bytes,records,valid] of samples){
    const pending=job(randomUUID(),filters),legacy=job(randomUUID(),filters);
    seed.save(pending);
    await publish(f,pending,bytes,{records});
    const file=fileFor(f,legacy);
    await writeFile(file,bytes);
    seed.save({...legacy,state:'complete',result:{name:path.basename(file),bytes:bytes.length,format:filters.format},finished_at:at()});
    seeded.push({name,pending,legacy,bytes,valid});
  }
  seed.close();
  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    const get=id=>fetch(app.base+'/api/jobs/'+id+'/download',{headers:{'X-PCNX-Token':app.token}});
    for(const {name,pending,legacy,bytes,valid} of seeded){
      const saved=app.store.job(pending.id);
      assert.deepEqual([saved.state,saved.code],valid?['complete',undefined]:['failed','REPORT_MISMATCH'],name);
      for(const j of [pending,legacy]){
        const response=await get(j.id);
        assert.equal(response.status,valid?200:j===legacy?502:409,name);
        if(valid) assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes,j.id);
        else assert.equal(response.headers.get('content-disposition'),null,j.id);
        assert.deepEqual(await readFile(fileFor(f,j)),bytes,j.id);
      }
    }
    assert.deepEqual(app.store.snapshots().map(s=>s.id),[seeded[0].pending.id]);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
    assert.deepEqual(fake.state.runs,[]);
    await app.close();
  }
});

test('County and Aid Code checks selector fields only as viewer parameters',()=>{
  const spec=reportById('county-aid-code');
  const filters={start_date:'2026-01-01',end_date:'2026-07-31'};
  const header='Parameters Selected: From: 1/1/2026 to 7/31/2026';
  for (const [suffix, expected] of [
    ['', 'omitted'],
    ['\nPATID: N/A','all'],
    ['\nPATID(s): (All)','all'],
    ['\nPATID # = <All>','all'],
    ['\nPATID: Not Selected','all'],
    ['\nClient ID\tAll Patients','all'],
    ['\nPATID:\n00123','conflict'],
    ['\nSelect Client ID\t00123','conflict'],
    ['\nPATID: All\nPatient ID: 00123','conflict'],
    ['\nClient Number:\t00123','conflict'],
    ['\nLookup Token:\tFictional Person','conflict'],
    ['\nPATID: None','conflict'],
    ['\nPATID: *','conflict'],
    ['\nPatid-Ep\t271 Posted Date\tEligibility Period\n00123-1\t1/2/2026\tActive','omitted'],
    ['\nPatient ID\tPatient Name\tPatid-Ep\t271 Posted Date\n00123\tFictional Person\t00123-1\t1/2/2026','omitted'],
  ]) {
    const check=headerChecks(header+suffix,filters,spec,true);
    assert.equal(check.patient_selector,expected,suffix);
    assert.equal(check.ok,expected!=='conflict',suffix);
  }
  assert.equal(headerChecks(header.replace('From:','PATID 00123, From:'),filters,spec).ok,false);
  assert.equal(headerChecks(header.replace('From:','MRN: 00123, From:'),filters,spec).patient_selector,'conflict');
  assert.equal(headerChecks(header+' Lookup Token: Fictional Person',filters,spec).patient_selector,'conflict');
});

test('County and Aid Code holds conflicting viewer selectors before opening export', {timeout:120000}, async t=>{
  const browser=await catalogBrowser(), spec=reportById('county-aid-code');
  t.after(()=>browser.close());
  const filters={report:spec.id,start_date:'2026-01-01',end_date:'2026-07-31',programs:['ALL'],format:'csv'};
  for(const [name,heading,attachmentSelector] of [
    ['MRN with omitted attachment selector','<p>Parameters Selected: MRN: 00123, From: 1/1/2026 to 7/31/2026</p>',''],
    ['unknown field with all-patient attachment','<header><p>Parameters Selected: From: 1/1/2026 to 7/31/2026</p><table><tr><th scope="row">Lookup Token:</th><td>Fictional Person</td></tr></table></header>',
      'PATID: (All), ']
  ]) await t.test(name,async t=>{
    let downloads=0;
    const {r,ctx}=await browserFixture(t,{report:spec,browser,
      heading:()=>heading,
      download:()=>{
        downloads++;
        return `"Parameters Selected: ${attachmentSelector}From: 1/1/2026 to 7/31/2026"\r\n`+
          '"Patid-Ep","271 Posted Date","Eligibility Period","Eligibilty Info"\r\n'+
          '"00123-1","1/2/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n'+
          '"00123-2","1/3/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n';
      }});
    const store=new Store(':memory:');
    t.after(()=>store.close());
    const queue=new Queue(store,r,r.dir);
    const saved=await queue.wait(queue.submit(filters).id,{timeoutMs:30000});
    assert.equal(saved.code,'REPORT_MISMATCH');
    assert.match(saved.message,/all-patient request/);
    assert.equal(saved.report_failure.primary_stage,'verify_report_header');
    assert.equal(saved.report_failure.header.checks.patient_selector,'conflict');
    assert.doesNotMatch(JSON.stringify(saved.report_failure),/00123/);
    assert.equal(downloads,0);
    const [viewer]=[...originalViewerPages(r,ctx)].filter(page=>!page.isClosed());
    assert.ok(viewer);
    assert.equal(await viewer.frameLocator('#Viewer').locator('#options').isHidden(),true);
    assert.equal(store.batch(saved.id),null);
    assert.equal(store.db.prepare('SELECT count(*) n FROM archive_outbox').get().n,0);
    await assert.rejects(stat(fileFor({dir:r.dir},saved)),{code:'ENOENT'});
  });
});

test('County and Aid Code current receipt binds the viewer and attachment without upgrading legacy scope',async t=>{
  const f=await fixture(t), seed=f.open();
  const filters={report:'county-aid-code',start_date:'2026-01-01',end_date:'2026-07-31',programs:['ALL'],format:'csv'};
  const source=Buffer.from('"Parameters Selected: From: 1/1/2026 to 7/31/2026"\r\n'+
    '"Patid-Ep","271 Posted Date","Eligibility Period","Eligibilty Info"\r\n"00123-1","1/2/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n');
  const withSelector=selector=>Buffer.from(source.toString().replace('Parameters Selected:',`Parameters Selected: ${selector},`));
  const explicit=withSelector('PATID # = (All)');
  const unknown=withSelector('Lookup Token: Fictional Person');
  const proof=catalogProofFor(filters.report), good={viewer:'all',attachment:'omitted'};
  const samples=[];
  try {
    for(const [name,version,scope,bytes=source] of [
      ['current',proof,good], ['old',catalogCaptureProof,undefined], ['removed',proof,undefined],
      ['historical v3','owned-report-export-v3-county-selector',good],
      ['historical v4','owned-report-export-v4-county-selector',good],
      ['historical v5','owned-report-export-v5-county-selector',good],
      ['historical v6','owned-report-export-v6-county-selector',good],
      ['unproved',proof,{viewer:'omitted',attachment:'omitted'}], ['wrong attachment',proof,{viewer:'all',attachment:'all'}],
      ['legacy carrying a new claim',catalogCaptureProof,good],
      ['attachment proved',proof,{viewer:'omitted',attachment:'all'},explicit],
      ['unrecognized field',proof,good,unknown]
    ]) {
      const pending=job(randomUUID(),filters);
      const valid=name==='current'||name==='attachment proved';
      const file=await publish(f,pending,bytes,{proof:version,patientScope:scope});
      const {catalog_capture}=JSON.parse(await readFile(file+'.json','utf8'));
      if(!valid) await assert.rejects(seed.ingest({...pending,result:catalog_capture.result},f.dir),
        {code:name==='unrecognized field'?'REPORT_MISMATCH':'IMPORT_INVALID'});
      seed.save(pending);
      samples.push({name,pending,file,valid,scope,bytes});
    }
    const legacy=[];
    for(const [bytes,status] of [[source,200],[withSelector('PATID: Not Selected'),200],[unknown,502]]){
      const saved=job(randomUUID(),filters), file=fileFor(f,saved);
      await writeFile(file,bytes);
      seed.save({...saved,state:'complete',result:{name:path.basename(file),bytes:bytes.length,format:'csv'},finished_at:at()});
      legacy.push({id:saved.id,bytes,status});
    }
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    try {
      await app.queue.catalogRecovery;
      for(const {name,pending,file,valid,scope,bytes} of samples){
        const recovered=app.store.job(pending.id), batch=app.store.batch(pending.id);
        if(valid){
          assert.equal(recovered.state,'complete',JSON.stringify({name,code:recovered.code}));
          assert.deepEqual(recovered.result.patient_scope,scope);
          assert.deepEqual(batch.patient_scope,scope);
          assert.equal(recovered.result.patient_scope_proof,proof);
          assert.equal(batch.patient_scope_proof,proof);
        }else{
          assert.equal(recovered.code,name==='unrecognized field'?'REPORT_MISMATCH':catalogEvidenceCode,name);
          assert.equal(batch,null,name);
        }
        assert.deepEqual(await readFile(file),bytes,name);
      }
      const get=id=>fetch(`${app.base}/api/jobs/${id}/download`,{headers:{'X-PCNX-Token':app.token}});
      const current=samples[0], currentResponse=await get(current.pending.id);
      assert.equal(currentResponse.status,200);
      assert.deepEqual(Buffer.from(await currentResponse.arrayBuffer()),source);
      const sidecar=JSON.parse(await readFile(current.file+'.json','utf8'));
      sidecar.catalog_capture.result.patient_scope.viewer='omitted';
      await writeFile(current.file+'.json',JSON.stringify(sidecar));
      const changedProof=await get(current.pending.id);
      assert.equal(changedProof.status,409);
      assert.equal(changedProof.headers.get('Content-Disposition'),null);
      for(const {id,bytes,status} of legacy){
        const legacyResponse=await get(id);
        assert.equal(legacyResponse.status,status);
        if(status===200) assert.deepEqual(Buffer.from(await legacyResponse.arrayBuffer()),bytes);
        else {
          assert.equal(legacyResponse.headers.get('Content-Disposition'),null);
          assert.equal((await legacyResponse.json()).code,'REPORT_MISMATCH');
        }
        assert.equal(app.store.job(id).result.patient_scope,undefined);
      }
      assert.deepEqual(fake.state.runs,[]);
      assert.equal(app.store.db.prepare('SELECT count(*) n FROM archive_outbox').get().n,2);
    } finally {await app.close();}
  } finally {seed.close();}
});

test('County and Aid Code captures the packaged From header and verifies each saved read', {timeout:240000}, async t=>{
  const f=await fixture(t), browser=await catalogBrowser(), spec=reportById('county-aid-code');
  t.after(()=>browser.close());
  const filters={report:spec.id,start_date:'2026-01-01',end_date:'2026-07-31',programs:['ALL'],format:'csv'};
  const header=`Parameters Selected: PATID: N/A, Provider: ${provider}, From: 1/1/2026 to 7/31/2026`;
  const source=`"${header}"\r\n"Patid-Ep","271 Posted Date","Eligibility Period","Eligibilty Info"\r\n`+
    '"00123-1","1/2/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n'+
    '"00123-2","1/3/2026","01/01/2026 - 01/31/2026","Active Coverage"\r\n';
  const omittedSource=source.replace('PATID: N/A, ','');
  const patientScope={viewer:'all',attachment:'omitted'};
  const cases=[
    ['all-patient viewer and two episodes of one patient with no attachment selector',omittedSource,null],
    ['printed single-patient selector',source.replace('PATID: N/A','PATID: 00123'),'REPORT_MISMATCH'],
    ['different provider',source.replace(provider,'Fictional Other Provider'),'REPORT_MISMATCH'],
    ['previous-year From interval',source.replace('From: 1/1/2026 to 7/31/2026','From: 1/1/2025 to 7/31/2025'),'REPORT_MISMATCH'],
    ['additional From interval',source.replace(header,header+' and 1/1/2025 to 7/31/2025'),'REPORT_MISMATCH'],
    ['changed eligibility columns',source.replace('Eligibility Period','Unknown Period'),'INVALID_DOWNLOAD']
  ];
  let captured, interrupted;
  for(const [name,body,code] of cases)await t.test(name,async t=>{
    // The viewer is correct in every case. The attachment has to prove its own metadata and schema.
    const {r}=await browserFixture(t,{report:spec,browser,heading:()=>`<p>${header.replace('PATID: N/A','PATID(s): (All)')}</p>`+
      '<table><tr><th scope="col">Patient ID</th><th scope="col">Patient Name</th><th scope="col">Patid-Ep</th><th scope="col">271 Posted Date</th></tr>'+
      '<tr><td>00123</td><td>Fictional Person</td><td>00123-1</td><td>1/2/2026</td></tr></table>',download:()=>body});
    const store=code?new Store(':memory:'):f.open();
    t.after(()=>store.close());
    if(!code)r.dir=f.dir;
    const queue=new Queue(store,r,r.dir), original=r.run.bind(r);
    r.run=(filters,id,...args)=>{
      if(!code)interrupted=structuredClone(store.job(id));
      return original(filters,id,...args);
    };
    const saved=await queue.wait(queue.submit(filters).id,{timeoutMs:30000});
    assert.equal(saved.state,code?'failed':'complete',JSON.stringify(saved.report_failure));
    if(code){
      assert.equal(saved.code,code);
      assert.equal(saved.report_failure.primary_stage,'validate_report');
      assert.equal(store.batch(saved.id),null);
      assert.deepEqual(store.db.prepare('SELECT count(*) n FROM archive_outbox').get().n,0);
      await assert.rejects(stat(fileFor({dir:r.dir},saved)),{code:'ENOENT'});
      await assert.rejects(stat(fileFor({dir:r.dir},saved)+'.json'),{code:'ENOENT'});
      return;
    }
    captured=saved;
    assert.equal(saved.result.records,2);
    assert.equal(store.batch(saved.id).unique_clients,1);
    assert.deepEqual(store.query(spec.id,{patid:'00123'}).rows.map(row=>row['Patid-Ep']),['00123-1','00123-2']);
    assert.deepEqual(saved.result.patient_scope,patientScope);
    assert.deepEqual(store.batch(saved.id).patient_scope,patientScope);
    assert.equal(await readFile(fileFor(f,saved),'utf8'),body);
  });
  assert.ok(captured && interrupted);
  const receipt=JSON.parse(await readFile(fileFor(f,captured)+'.json','utf8')).catalog_capture;
  assert.equal(receipt.id,captured.id);
  assert.equal(receipt.proof,catalogProofFor(spec.id));
  assert.deepEqual(receipt.result.patient_scope,patientScope);
  const rejected=[];
  const seed=f.open();
  try {
    for(const [label,body,code] of cases.slice(1)){
      const legacy=job(randomUUID(),filters), pending=job(randomUUID(),filters), data=Buffer.from(body);
      await writeFile(fileFor(f,legacy),data);
      seed.save({...legacy,state:'complete',result:{name:path.basename(fileFor(f,legacy)),bytes:data.length,format:'csv'},finished_at:at()});
      const pendingFile=await publish(f,pending,data,{records:2});
      seed.save(pending);
      if(label==='printed single-patient selector'){
        const {catalog_capture}=JSON.parse(await readFile(pendingFile+'.json','utf8'));
        await assert.rejects(seed.ingest({...pending,result:catalog_capture.result},f.dir),{code:'REPORT_MISMATCH'});
        assert.equal(seed.batch(pending.id),null);
        t.diagnostic('Direct ingestion rejected the conflicting selector with REPORT_MISMATCH.');
      }
      rejected.push({label,legacy,pending,data,code});
    }
  } finally { seed.close(); }
  for(const phase of ['complete','interrupted','restarted']){
    if(phase==='interrupted'){
      const reset=f.open();
      try {
        for(const sql of ['DELETE FROM rows WHERE batch=?','DELETE FROM archive_outbox WHERE snapshot_id=?','DELETE FROM batches WHERE id=?'])
          reset.db.prepare(sql).run(captured.id);
        reset.save(interrupted);
      } finally { reset.close(); }
    }
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    const get=id=>fetch(`${app.base}/api/jobs/${id}/download`,{headers:{'X-PCNX-Token':app.token}});
    const response=await get(captured.id);
    assert.equal(app.store.job(captured.id).state,'complete',phase);
    assert.equal(response.status,200,phase);
    assert.equal(await response.text(),omittedSource);
    assert.deepEqual(app.store.job(captured.id).result.patient_scope,patientScope);
    assert.deepEqual(app.store.batch(captured.id).patient_scope,patientScope);
    assert.deepEqual(app.store.query(spec.id,{patid:'00123'}).rows.map(row=>row['Patid-Ep']),['00123-1','00123-2']);
    assert.equal(app.store.db.prepare('SELECT count(*) n FROM archive_outbox').get().n,1);
    for(const {label,legacy,pending,data,code} of rejected){
      const refusal=await get(legacy.id);
      assert.equal(refusal.status,502,label);
      assert.equal(refusal.headers.get('Content-Disposition'),null);
      assert.equal((await refusal.json()).code,code,label);
      assert.equal(app.store.job(pending.id).code,code,label);
      assert.equal(app.store.batch(pending.id),null);
      const recoveryStatus=(await get(pending.id)).status;
      assert.equal(recoveryStatus,409,label);
      assert.deepEqual(await readFile(fileFor(f,pending)),data);
      if(label==='printed single-patient selector') {
        assert.deepEqual(await readFile(fileFor(f,legacy)),data);
        t.diagnostic(JSON.stringify({phase,allPatientHttp:response.status,exact:true,
          records:app.store.batch(captured.id).records,uniquePatients:app.store.batch(captured.id).unique_clients,
          conflictingLegacyHttp:refusal.status,conflictingRecoveryHttp:recoveryStatus,code}));
      }
    }
    assert.deepEqual(fake.state.runs,[]);
    await app.close();
  }
});

test('Discharge Reason Excel recovery requires current patient scope and serves the original workbook', async t=>{
  const f=await fixture(t), seed=f.open();
  const filters={report:'discharge-reason',start_date:'2026-09-01',end_date:'2026-09-21',programs:['ALL'],format:'xlsx'};
  const current=job(randomUUID(),filters), conflict=job(randomUUID(),filters), legacy=job(randomUUID(),filters), completedV3=job(randomUUID(),filters);
  const book=selector=>{
    const rows=[['Discharge Reason Report'],[`Parameters Selected: ${selector}, 9/1/2026 to 9/21/2026`],
      ['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'],
      ['00123','Fictional Person','DIVI Synthetic','9/3/2026','Completed']];
    const xml=rows.map((row,index)=>`<row r="${index+1}">`+row.map((value,column)=>
      `<c r="${String.fromCharCode(65+column)}${index+1}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')+'</row>').join('');
    return zipWorkbook({...workbookParts,[sheetPath]:workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/s,`<sheetData>${xml}</sheetData>`)});
  };
  const bytes=book('PATID '), narrowed=book('PATID 00123'), scope={viewer:'omitted',attachment:'all'};
  try {
    const proof=catalogProofFor(filters.report);
    await publish(f,current,bytes,{proof,patientScope:scope});
    await publish(f,conflict,narrowed,{proof,patientScope:scope});
    const earlier='owned-report-export-v3-discharge-selector';
    await publish(f,legacy,bytes,{proof:earlier,patientScope:scope});
    const original=await publish(f,completedV3,bytes,{proof:earlier,patientScope:scope});
    const {catalog_capture}=JSON.parse(await readFile(original+'.json','utf8'));
    seed.save({...completedV3,state:'complete',result:{...catalog_capture.result,sha256:catalog_capture.sha256}});
    for(const pending of [current,conflict,legacy]) seed.save(pending);
  }finally{seed.close();}
  const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
  try {
    assert.equal(app.store.job(current.id).state,'complete');
    assert.deepEqual(app.store.job(current.id).result.patient_scope,scope);
    const get=id=>fetch(`${app.base}/api/jobs/${id}/download`,{headers:{'X-PCNX-Token':app.token}});
    const response=await get(current.id);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('X-PCNX-Patient-Scope-Review'),null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
    const historical=await get(completedV3.id);
    assert.equal(historical.status,200);
    assert.equal(historical.headers.get('X-PCNX-Patient-Scope-Review'),'required');
    assert.deepEqual(Buffer.from(await historical.arrayBuffer()),bytes);
    assert.equal(app.store.job(conflict.id).code,'REPORT_MISMATCH');
    assert.equal((await get(conflict.id)).status,409);
    assert.equal(app.store.job(legacy.id).code,catalogEvidenceCode);
    assert.equal((await get(legacy.id)).status,409);
    assert.deepEqual(fake.state.runs,[]);
  }finally{await app.close();}
});

test('Progress Note Status separates archived originals from verified period reuse', async t=>{
  const f=await fixture(t),seed=f.open();
  const filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
  const old=job(randomUUID(),filters), stale=job(randomUUID(),filters), current=job(randomUUID(),filters);
  const columns=['Patient ID','Patient Name','Date of Service','Status'];
  const row=['00123','Fictional Person','10/01/2026','Final'];
  const bytes=Buffer.from('"Progress Note Status Report"\r\n"Date Range: 10/01/2026 - 10/02/2026"\r\n'+columns.join(',')+'\r\n'+row.join(',')+'\r\n');
  const proof=catalogProofFor(filters.report);
  const xlsxFilters={...filters,format:'xlsx'};
  const oldWorkbook=job(randomUUID(),xlsxFilters), currentWorkbook=job(randomUUID(),xlsxFilters);
  const sheets=[['Progress Note Status Report'],['Date Range: 10/01/2026 - 10/02/2026'],columns,row];
  const xml=sheets.map((cells,i)=>`<row r="${i+1}">${cells.map((value,j)=>
    `<c r="${String.fromCharCode(65+j)}${i+1}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`).join('');
  const workbook=zipWorkbook({...workbookParts,[sheetPath]:workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/,`<sheetData>${xml}</sheetData>`)});
  const xlsxOriginal=await publish(f,oldWorkbook,workbook);
  await publish(f,currentWorkbook,workbook,{proof,dateScopeProof:proof});
  seed.save({...oldWorkbook,state:'complete',finished_at:at(),result:{name:path.basename(xlsxOriginal),format:'xlsx',sha256:createHash('sha256').update(workbook).digest('hex')}});
  seed.save(currentWorkbook);
  const original=await publish(f,old,bytes);
  await publish(f,stale,bytes);
  await publish(f,current,bytes,{proof,dateScopeProof:proof});
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const batch={id:old.id,report:filters.report,filters,columns,records:1,generated_at:at(),source_file:original,sha256};
  seed.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(old.id,filters.report,key(filters),batch.generated_at,JSON.stringify(batch));
  seed.stmt('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(old.id,0,row[0],'',row[3],'',null,JSON.stringify(Object.fromEntries(columns.map((name,i)=>[name,row[i]]))));
  seed.save({...old,state:'complete',finished_at:at(),result:{name:path.basename(original),format:'csv',snapshot_id:old.id,sha256}});
  seed.save(stale);
  seed.save(current);
  const bridge=new ArchiveBridge(seed,{}, {launch:()=>assert.fail('The historical capture reached dispatch')});
  assert.equal(bridge.receipt(old.id).state,'held');
  assert.equal(bridge.receipt(old.id).result.error,'DATE_SCOPE_REVIEW_REQUIRED');
  await bridge.close();
  seed.close();
  for(const phase of ['recovery','restart']){
    const fake=syntheticRunner(),{app,request}=await f.launch(fake.runner);
    try{
      await app.queue.catalogRecovery;
      assert.equal(app.store.job(stale.id).code,catalogEvidenceCode,phase);
      assert.deepEqual(await readFile(fileFor(f,stale)),bytes);
      const get=id=>fetch(app.base+'/api/jobs/'+id+'/download',{headers:{'X-PCNX-Token':app.token}});
      const prior=await request('/api/jobs/'+old.id+'/data');
      assert.equal(prior.status,409);
      assert.equal(prior.data.code,'DATE_SCOPE_REVIEW_REQUIRED');
      const patient={domain:'progress-notes',patid:row[0]};
      const held=await request('/api/patient/data',{...patient,snapshot_id:old.id});
      assert.equal(held.data.state,'unvalidated');
      assert.equal(held.data.error.code,'DATE_SCOPE_REVIEW_REQUIRED');
      assert.equal(held.data.rows,null);
      const available=await request('/api/patient/data',patient);
      assert.equal(available.data.snapshot.id,current.id);
      assert.equal(available.data.rows.length,1);
      assert.equal((await request('/api/jobs/read',{ids:[old.id]})).data.jobs[0].date_scope_status,'unresolved');
      const oldDownload=await get(old.id);
      assert.equal(oldDownload.status,200);
      assert.equal(oldDownload.headers.get('x-pcnx-date-scope-review'),'required');
      assert.deepEqual(Buffer.from(await oldDownload.arrayBuffer()),bytes);
      assert.equal(app.store.job(current.id).state,'complete');
      assert.equal((await request('/api/jobs/'+current.id+'/data')).data.snapshot.date_scope_status,'verified_period');
      assert.equal((await request('/api/data/fetch',filters)).data.id,current.id);
      assert.equal((await request('/api/data/refresh',filters)).data.id,current.id);
      const download=await get(current.id);
      assert.equal(download.status,200);
      assert.equal(download.headers.get('x-pcnx-date-scope-review'),null);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
      for(const [entry,label] of [[oldWorkbook,'unresolved'],[currentWorkbook,'verified_period']]){
        const meta=await request('/api/jobs/'+entry.id+'/export');
        assert.equal(meta.data.date_scope_status,label);
        const res=await get(entry.id);
        assert.equal(res.status,200);
        assert.equal(res.headers.get('x-pcnx-date-scope-review'),label==='unresolved'?'required':null);
        assert.deepEqual(Buffer.from(await res.arrayBuffer()),workbook);
        assert.equal(app.store.batch(entry.id),null);
      }
      assert.deepEqual(fake.state.runs,[]);
    }finally{await app.close({forceWorkerReview:true});}
  }
});

test('patient-scope archive eligibility stays consistent across restart and recovery', async t=>{
  const f=await fixture(t),seed=f.open(),patientScope={viewer:'all',attachment:'omitted'};
  const aidColumns=['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info'];
  const dischargeColumns=['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'];
  const windows=[
    {report:'county-aid-code',start_date:'2026-07-01',end_date:'2026-08-12',programs:['ALL'],format:'csv'},
    {report:'discharge-reason',start_date:'2026-09-01',end_date:'2026-10-12',programs:['ALL'],format:'csv'}
  ];
  const csv=(columns,rows,header)=>Buffer.from([header,...[columns,...rows].map(row=>row.map(value=>`"${value}"`).join(','))].join('\r\n')+'\r\n');
  const samples=[];
  try{
    for(const filters of windows){
      const aid=filters.report==='county-aid-code',range=aid?'From: 7/1/2026 to 8/12/2026':'9/1/2026 to 10/12/2026';
      const columns=aid?aidColumns:dischargeColumns,rows=aid?
        [['00123-1','7/2/2026','07/01/2026 - 07/31/2026','Active Coverage'],
          ['00123-2','7/3/2026','07/01/2026 - 07/31/2026','Active Coverage']]:
        [['00123','Fictional Person','DIVI Synthetic','9/4/2026','Completed'],
          ['00123','Fictional Person','DIVI Synthetic','9/7/2026','Completed']];
      const bytes=selector=>csv(columns,rows,`${aid?'':'Discharge Reason Report\r\n'}"Parameters Selected: ${selector?selector+', ':''}${range}"`);
      for(const [selector,downloadStatus,earlier] of [['PATID: 00123',502],['',200],['PATID: All',200],
        ['',200,aid?'owned-report-export-v3-county-selector':'owned-report-export-v3-discharge-selector'],
        ['',200,aid?'owned-report-export-v4-county-selector':'owned-report-export-v4-discharge-selector'],
        ['',200,aid?'owned-report-export-v5-county-selector':'owned-report-export-v5-discharge-selector'],
        ['',200,aid?'owned-report-export-v6-county-selector':'owned-report-export-v6-discharge-selector']]){
        const old=job(randomUUID(),filters),original=bytes(selector),file=fileFor(f,old),sha256=createHash('sha256').update(original).digest('hex');
        if(earlier)await publish(f,old,original,{proof:earlier,records:2,patientScope});
        else await writeFile(file,original);
        // Already committed by an older importer. An explicit attachment value
        // cannot reconstruct the missing historical viewer evidence.
        const b={id:old.id,report:filters.report,filters,columns,records:2,unique_clients:1,generated_at:at(),source_file:file,sha256};
        if(earlier)b.patient_scope=patientScope;
        if(/-v[456]-/.test(earlier))b.patient_scope_proof=earlier;
        seed.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(b.id,b.report,key(filters),b.generated_at,JSON.stringify(b));
        for(const [seq,row] of rows.entries()){
          const detail=Object.fromEntries(columns.map((column,i)=>[column,row[i]]));
          seed.stmt('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(b.id,seq,'00123','',row[3],'',null,JSON.stringify(detail));
        }
        seed.save({...old,state:'complete',finished_at:at(),result:{name:path.basename(file),format:'csv',records:2,snapshot_id:b.id,sha256,
          ...(earlier&&{patient_scope:patientScope}),...(b.patient_scope_proof&&{patient_scope_proof:b.patient_scope_proof})}});
        samples.push({old,original,downloadStatus,aid});
      }
    }
    let launches=0;
    const archive=new ArchiveBridge(seed,{}, {launch:()=>{launches++;throw new Error('Unexpected synthetic archive launch');}});
    try{
      assert.equal(launches,0);
      for(const {old} of samples){
        const receipt=archive.receipt(old.id);
        assert.equal(receipt.state,'held');
        assert.equal(receipt.attempts,0);
        assert.equal(receipt.result.error,'PATIENT_SCOPE_REVIEW_REQUIRED');
      }
    }finally{await archive.close();}
  }finally{seed.close();}
  for(const phase of ['first start','restart after recovery']){
    if(phase==='restart after recovery'){
      const s=f.open();
      try{
        for(const entry of samples.filter(sample=>sample.downloadStatus!==200)){
          const {filters}=entry.old;
          // Use the corresponding omitted original as current verified bytes.
          const {original}=samples.find(sample=>sample.old.filters===filters&&sample.downloadStatus===200);
          entry.current=job(randomUUID(),filters);
          await publish(f,entry.current,original,{proof:catalogProofFor(filters.report),records:2,patientScope});
          s.save(entry.current);
        }
      }finally{s.close();}
    }
    const fake=syntheticRunner(),{app,request}=await f.launch(fake.runner);
    fake.runner.run=async (_filters,id)=>{
      fake.state.runs.push(id);
      throw new ReportError('SYNTHETIC_REFRESH','Synthetic test intercepted a new export.');
    };
    try{
      await app.queue.catalogRecovery;
      for(const {old,original,downloadStatus,aid,current} of samples){
        const endpoint=`/api/jobs/${old.id}`,archived=await request(endpoint+'/data');
        assert.equal(archived.status,409,phase);
        assert.equal(archived.data.code,'PATIENT_SCOPE_REVIEW_REQUIRED');
        assert.equal(archived.data.rows,undefined);
        const status=(await request(endpoint)).data;
        assert.equal(status.patient_scope_status,'unresolved');
        assert.equal(status.result.patient_scope,undefined);
        assert.equal((await request('/api/jobs/read',{ids:[old.id]})).data.jobs[0].patient_scope_status,'unresolved');
        const metadata=await request(endpoint+'/export');
        assert.equal(metadata.data.patient_scope_status,'unresolved');
        assert.equal(metadata.data.result.patient_scope,undefined);
        assert.equal(metadata.data.file,undefined);
        const response=await fetch(app.base+endpoint+'/download',{headers:{'X-PCNX-Token':app.token}});
        assert.equal(response.status,downloadStatus,phase);
        if(downloadStatus===200){
          assert.equal(response.headers.get('X-PCNX-Patient-Scope-Review'),'required');
          assert.deepEqual(Buffer.from(await response.arrayBuffer()),original);
        }else{
          assert.equal(response.headers.get('Content-Disposition'),null);
          assert.equal((await response.json()).code,'REPORT_MISMATCH');
        }
        if(aid){
          const pinned=await request('/api/data/eligibility',{snapshot_id:old.id});
          assert.equal(pinned.status,409);
          assert.equal(pinned.data.code,'PATIENT_SCOPE_REVIEW_REQUIRED');
        }
        if(downloadStatus===200)continue;
        const {format,...requestFilters}=old.filters;
        const {data:readiness}=await request('/api/data/readiness',{requests:[requestFilters]});
        assert.equal(readiness.ready,!!current);
        if(!current)assert.ok(readiness.requests[0].reasons.includes('patient_scope_unresolved'));
        const fetched=await request('/api/data/fetch',old.filters);
        const eligibility=aid?await request('/api/data/eligibility',{patid:'00123'}):null;
        if(!current){
          assert.equal(fetched.status,202);
          assert.equal(fetched.data.read_mode,'bounded_refresh');
          assert.equal(fetched.data.reused,false);
          assert.ok(!samples.some(sample=>sample.old.id===fetched.data.id));
          await app.queue.wait(fetched.data.id,{timeoutMs:5000});
          if(eligibility)assert.equal(eligibility.data.code,'NO_SNAPSHOT');
        }else{
          assert.equal(fetched.status,200);
          assert.equal(fetched.data.id,current.id);
          assert.equal(fetched.data.read_mode,'saved_snapshot');
          assert.deepEqual(fetched.data.snapshot.patient_scope,patientScope);
          assert.equal(fetched.data.snapshot.patient_scope_status,'verified_all_patients');
          assert.equal(fetched.data.records,2);
          assert.equal(fetched.data.unique_clients,1);
          assert.equal((await request(`/api/jobs/${current.id}/data`)).data.rows.length,2);
          if(eligibility)assert.deepEqual(eligibility.data.rows.map(row=>row['Patid-Ep']),['00123-1','00123-2']);
        }
      }
      assert.equal(fake.state.runs.length,phase==='first start'?2:0);
      assert.equal(app.store.stmt('SELECT count(*) n FROM rows').get().n,samples.length*2+(phase==='first start'?0:4));
    }finally{await app.close();}
  }
});

test('Discharge Reason carries all-patient proof through capture, archive, recovery and downloads', {timeout:180000}, async t=>{
  const f=await fixture(t), browser=await catalogBrowser(), spec=reportById('discharge-reason'), [site]=programs;
  t.after(()=>browser.close());
  const filters={report:spec.id,start_date:'2026-09-01',end_date:'2026-09-21',programs:[site],format:'csv'};
  const range='9/1/2026 to 9/21/2026', blank=`Parameters Selected: PATID , ${range}`;
  const omitted=`Parameters Selected: ${range}`, narrowed=`Parameters Selected: PATID 00123, ${range}`;
  assert.equal(headerChecks(`Parameters Selected:\tPATID 00123, ${range}`,filters,spec,true).patient_selector,'conflict');
  const body=header=>`"Discharge Reason Report"\r\n"${header}"\r\n`+
    '"PATID","Patient Name","Program","Date of Discharge","Discharge Reason"\r\n'+
    `"00123","Fictional Person","${site}","9/3/2026","Completed"\r\n`+
    `"00123","Fictional Person","${site}","9/5/2026","Other episode"\r\n`;
  const samples=[
    {name:'printed blank viewer',viewer:blank,attachment:omitted,scope:{viewer:'all',attachment:'omitted'}},
    {name:'printed blank attachment',viewer:omitted,attachment:blank,scope:{viewer:'omitted',attachment:'all'}},
    {name:'single patient in viewer',viewer:narrowed,attachment:blank,stage:'verify_report_header',
      markup:`<table><tr><th scope="row">Parameters Selected:</th><td>PATID 00123, ${range}</td></tr></table>`},
    {name:'single patient in attachment',viewer:blank,attachment:narrowed,stage:'validate_report'},
    {name:'no printed selector in either source',viewer:omitted,attachment:omitted,stage:'validate_report'}
  ];
  const completed=[];
  for(const sample of samples) await t.test(sample.name,async t=>{
    const {viewer,attachment,scope,stage}=sample;
    let requests=0, interrupted;
    const {r,ctx}=await browserFixture(t,{report:spec,browser,heading:()=>sample.markup??`<p>${viewer}</p>`,
      download:()=>{requests++;return body(attachment);}});
    const store=stage?new Store(':memory:'):f.open();
    t.after(()=>store.close());
    if(scope) r.dir=f.dir;
    const queue=new Queue(store,r,r.dir), original=r.run.bind(r);
    r.run=(filters,id,...args)=>{
      interrupted=structuredClone(store.job(id));
      return original(filters,id,...args);
    };
    const saved=await queue.wait(queue.submit(filters).id,{timeoutMs:30000});
    if(stage) {
      assert.equal(saved.code,'REPORT_MISMATCH',JSON.stringify(saved.report_failure));
      assert.equal(saved.report_failure.primary_stage,stage);
      assert.equal(store.batch(saved.id),null);
      await assert.rejects(stat(fileFor({dir:r.dir},saved)),{code:'ENOENT'});
      if(stage==='verify_report_header'){
        assert.equal(saved.report_failure.header.checks.patient_selector,'conflict');
        assert.doesNotMatch(JSON.stringify(saved.report_failure),/00123/);
        assert.equal(requests,0);
        const [held]=[...originalViewerPages(r,ctx)].filter(page=>!page.isClosed());
        assert.ok(held);
        assert.equal(await held.frameLocator('#Viewer').locator('#options').isHidden(),true);
      }else assert.equal(requests,1);
      return;
    }
    assert.equal(saved.state,'complete',JSON.stringify(saved.report_failure));
    const batch=store.batch(saved.id), bytes=Buffer.from(body(attachment));
    assert.deepEqual(saved.filters,filters);
    assert.deepEqual(saved.result.patient_scope,scope);
    assert.deepEqual([batch.records,batch.unique_clients],[2,1]);
    assert.deepEqual(batch.patient_scope,scope);
    assert.deepEqual(await readFile(fileFor(f,saved)),bytes);
    const {catalog_capture}=JSON.parse(await readFile(fileFor(f,saved)+'.json','utf8'));
    assert.equal(catalog_capture.proof,catalogProofFor(spec.id));
    assert.deepEqual(catalog_capture.result.patient_scope,scope);
    completed.push({saved,interrupted,bytes,scope});
  });
  assert.equal(completed.length,2);
  const original=completed[0], seed=f.open();
  const oldPending=job(randomUUID(),filters), conflicting=job(randomUUID(),filters);
  try {
    for (const sql of ['DELETE FROM rows WHERE batch=?','DELETE FROM archive_outbox WHERE snapshot_id=?','DELETE FROM batches WHERE id=?'])
      seed.db.prepare(sql).run(original.saved.id);
    seed.save(original.interrupted);
    const oldFile=await publish(f,oldPending,Buffer.from(body(blank)),{records:2});
    const {catalog_capture}=JSON.parse(await readFile(oldFile+'.json','utf8'));
    await assert.rejects(seed.ingest({...oldPending,result:catalog_capture.result},f.dir),{code:'IMPORT_INVALID'});
    seed.save(oldPending);
    const badFile=fileFor(f,conflicting), badBytes=Buffer.from(body(narrowed));
    await writeFile(badFile,badBytes);
    seed.save({...conflicting,state:'complete',result:{name:path.basename(badFile),bytes:badBytes.length,format:'csv'},finished_at:at()});
  } finally {seed.close();}
  for(const phase of ['interrupted','restarted']){
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    try {
      const get=id=>fetch(`${app.base}/api/jobs/${id}/download`,{headers:{'X-PCNX-Token':app.token}});
      for(const {saved,bytes,scope} of completed){
        const response=await get(saved.id);
        assert.equal(response.status,200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
        assert.deepEqual(app.store.job(saved.id).result.patient_scope,scope);
        assert.deepEqual(app.store.batch(saved.id).patient_scope,scope);
        assert.equal(app.store.query(spec.id,{snapshot_id:saved.id,patid:'00123',site}).records,2);
      }
      assert.equal(app.store.job(oldPending.id).code,catalogEvidenceCode);
      assert.equal((await get(oldPending.id)).status,409);
      const refused=await get(conflicting.id);
      assert.equal(refused.status,502);
      assert.equal(refused.headers.get('content-disposition'),null);
      assert.equal((await refused.json()).code,'REPORT_MISMATCH');
      assert.equal(app.store.db.prepare('SELECT count(*) n FROM archive_outbox').get().n,2);
      assert.deepEqual(fake.state.runs,[]);
      t.diagnostic(JSON.stringify({phase,currentExports:2,episodesEach:2,oldPendingHttp:409,conflictingLegacyHttp:502,browserReplays:0}));
    } finally {await app.close();}
  }
});

test('Census enforces its named program at capture, recovery and saved download', {timeout:120000}, async t=>{
  const f=await fixture(t),browser=await catalogBrowser(),spec=reportById('census'),[site,other]=programs;
  t.after(()=>browser.close());
  const filters={...report,format:'csv',programs:[site]};
  const dates='Provider Site Admission Dates: 10/01/2026 - 10/31/2026';
  const scoped=csv.toString().replace('\r\n','\r\n"'+dates+'","Provider: '+provider+'","Program(s): '+site+'"\r\n')
    .replace('"99000001"','"Program: '+site+'"\r\n"99000001"').replace('Synthetic Site',site);
  const wrong=scoped+'"99000002","'+other+'","Discharged","10/3/2026","10/4/2026"\r\n';
  const withoutPrefix=site.slice('DIVI '.length);
  const right=scoped+'"Program","Date of Discharge","Patient ID","Site Admission Date","Patient Status"\r\n'+
    '"'+withoutPrefix+'","10/4/2026","99000002","10/3/2026","Discharged"\r\n';
  let seed=f.open(),captured;
  try {
    for(const [data,ok] of [[right,true],[wrong,false]]){
      const {r}=await browserFixture(t,{report:spec,browser,heading:()=>'<p>'+dates+'</p>',download:()=>data});
      r.dir=f.dir;
      const queue=new Queue(seed,r,r.dir);
      const saved=await queue.wait(queue.submit(filters).id,{timeoutMs:30000});
      assert.equal(saved.state,ok?'complete':'failed',JSON.stringify(saved.report_failure));
      if(ok) captured=saved;
      else {
        assert.equal(saved.code,'REPORT_MISMATCH');
        assert.equal(saved.report_failure.primary_stage,'validate_report');
        assert.equal(seed.batch(saved.id),null);
        await assert.rejects(stat(fileFor(f,saved)),{code:'ENOENT'});
      }
    }
    assert.ok(captured);
    const pending=job(randomUUID(),filters),legacy=job(randomUUID(),filters);
    seed.save(pending);
    const bytes=Buffer.from(wrong),file=await publish(f,pending,bytes,{records:2});
    const meta=JSON.parse(await readFile(file+'.json','utf8'));
    await assert.rejects(seed.ingest({...pending,result:meta.catalog_capture.result},f.dir),{code:'REPORT_MISMATCH'});
    const savedLegacy=fileFor(f,legacy);
    await writeFile(savedLegacy,bytes);
    seed.save({...legacy,state:'complete',result:{name:path.basename(savedLegacy),bytes:bytes.length,format:'csv'},finished_at:at()});
    seed.close();
    seed=undefined;
    for(let pass=0;pass<2;pass++){
      const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
      const get=id=>fetch(app.base+'/api/jobs/'+id+'/download',{headers:{'X-PCNX-Token':app.token}});
      const response=await get(captured.id);
      assert.equal(response.status,200);
      assert.equal(await response.text(),right);
      const refused=await get(legacy.id);
      assert.equal(refused.status,502);
      assert.equal(refused.headers.get('content-disposition'),null);
      assert.equal((await refused.json()).code,'REPORT_MISMATCH');
      assert.equal(app.store.job(pending.id).code,'REPORT_MISMATCH');
      assert.equal((await get(pending.id)).status,409);
      assert.deepEqual(app.store.snapshots().map(snapshot=>snapshot.id),[captured.id]);
      assert.equal(app.store.query('census',{site,snapshot_id:captured.id}).rows.length,2);
      assert.deepEqual(app.store.query('census',{site,patid:'99000002',snapshot_id:captured.id}).rows,[{
        'Patient ID':'99000002',Program:withoutPrefix,'Patient Status':'Discharged',
        'Site Admission Date':'10/3/2026','Date of Discharge':'10/4/2026'
      }]);
      assert.equal(app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
      assert.deepEqual(fake.state.runs,[]);
      await app.close();
    }
  } finally { seed?.close(); }
});

test('catalog section validation agrees in direct ingestion, restart recovery and legacy downloads',async t=>{
  const f=await fixture(t), seed=f.open(), filters={...report,format:'csv'};
  const second='"Census Report"\r\n"Provider"\r\n"'+provider+'"\r\n'+
    '"Date of Discharge","Program","Patient Status","Site Admission Date","Patient ID"\r\n'+
    '"10/3/2026","Synthetic Site","Discharged","10/2/2026","99000002"\r\n';
  const cases=[
    ['reordered',second,null],
    ['foreign',second.replace('Census Report','Discharge Reason Report'),'REPORT_MISMATCH'],
    ['schema',second.replace('Date of Discharge','Unknown Column'),'IMPORT_INVALID'],
    ['duplicate',second.replace('Date of Discharge','patient status'),'IMPORT_INVALID'],
    ['provider',second.replace(provider,'Fictional Other Provider'),'REPORT_MISMATCH'],
    ['date',second.replace('"Provider"','"Date Range: 10/01/2026 - 10/31/2026 and 01/01/2025 - 02/01/2025"\r\n"Provider"'),'REPORT_MISMATCH'],
    ['date after blank',second.replace('"Provider"','"Date Range"\r\n"10/01/2026 - 10/31/2026"\r\n""\r\n"and 01/01/2025 - 02/01/2025"\r\n"Provider"'),'REPORT_MISMATCH'],
    ['prior period',second.replace('"Provider"','"Date Range: 10/01/2026 - 10/31/2026"\r\n"Prior period 01/01/2025 - 02/01/2025"\r\n"Provider"'),'REPORT_MISMATCH']
  ];
  const samples=[];
  for(const [name,section,code] of cases){
    const data=Buffer.from(csv.toString()+section), interrupted=job(randomUUID(),filters), legacy=job(randomUUID(),filters);
    seed.save(interrupted);
    const file=await publish(f,interrupted,data,{records:2});
    const meta=JSON.parse(await readFile(file+'.json','utf8'));
    if(code)await assert.rejects(seed.ingest({...interrupted,result:meta.catalog_capture.result},f.dir),{code});
    assert.equal(seed.batch(interrupted.id),null);
    await writeFile(fileFor(f,legacy),data);
    seed.save({...legacy,state:'complete',result:{name:path.basename(fileFor(f,legacy)),bytes:data.length,format:'csv'},finished_at:at()});
    samples.push({name,data,interrupted,legacy,code});
  }
  seed.close();
  for(let pass=0;pass<2;pass++){
    const fake=syntheticRunner(),{app}=await f.launch(fake.runner);
    for(const {name,data,interrupted,legacy,code} of samples){
      const saved=app.store.job(interrupted.id);
      assert.equal(saved.state,code?'failed':'complete',name);
      assert.equal(saved.code,code??undefined,name);
      assert.deepEqual(await readFile(fileFor(f,interrupted)),data);
      for(const id of code?[legacy.id]:[interrupted.id,legacy.id]){
        const response=await fetch(app.base+'/api/jobs/'+id+'/download',{headers:{'X-PCNX-Token':app.token}});
        assert.equal(response.status,code?502:200,name);
        if(code)assert.equal(response.headers.get('content-disposition'),null);
        else assert.deepEqual(Buffer.from(await response.arrayBuffer()),data);
      }
    }
    assert.deepEqual(app.store.query('census',{patid:'99000002'}).rows,[{
      'Patient ID':'99000002',Program:'Synthetic Site','Patient Status':'Discharged',
      'Site Admission Date':'10/2/2026','Date of Discharge':'10/3/2026'
    }]);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);
    assert.deepEqual(fake.state.runs,[]);
    await app.close();
  }
});

test('observed invalid, mismatched and rejected imports leave prior CSV data and other jobs available',async t=>{
  const f=await fixture(t),fake=syntheticRunner(),api=await f.launch(fake.runner);
  const filters={...report,format:'csv'};
  const duplicate=Buffer.from(csv.toString().replace('"Date of Discharge"','"Patient Status"'));
  const failures=['INVALID_DOWNLOAD','REPORT_MISMATCH','IMPORT_INVALID'];
  let index=-1;
  fake.runner.run=async(_filters,id)=>{
    const current=api.app.store.job(id),code=failures[index++];
    if(code&&code!=='IMPORT_INVALID'){
      await stageCatalog(fileFor(f,current),partial=>writeFile(partial,'Synthetic rejected bytes'));
      throw Object.assign(new ReportError(code,'Synthetic validation refused.',502),{
        report_failure:{primary_stage:'validate_report',primary_code:code,page_text:'Synthetic value to omit'}
      });
    }
    const source=code?duplicate:csv;
    const file=await publish(f,current,source);
    const meta=JSON.parse(await readFile(file+'.json','utf8'));
    return meta.catalog_capture.result;
  };
  const run=()=>api.app.queue.wait(api.app.queue.submit(filters).id);
  const first=await run(),before=api.app.store.batch(first.id);
  assert.equal(first.state,'complete');
  for(const code of failures){
    const failed=await run();
    assert.deepEqual([failed.state,failed.code,failed.attempts,failed.result,failed.download_url],['failed',code,1,undefined,undefined]);
    assert.deepEqual(failed.report_failure,{primary_stage:'validate_report',primary_code:code,attempt:1});
    assert.deepEqual(api.app.store.batch(first.id),before);
    assert.equal(api.app.store.snapshots().length,1);
    assert.equal(api.app.queue.paused,false);
    assert.deepEqual(api.app.store.workerHolds(),[]);
  }
  assert.equal((await run()).state,'complete');
  assert.equal(api.app.store.snapshots().length,2);
});

test('a genuine browser hold on a rejected catalog result preserves the primary code and diagnostic',async t=>{
  const f=await fixture(t),fake=syntheticRunner(),api=await f.launch(fake.runner);
  fake.runner.run=async(_filters,id)=>{
    const current=api.app.store.job(id);
    await stageCatalog(fileFor(f,current),partial=>writeFile(partial,'Synthetic rejected bytes'));
    throw Object.assign(new ReportError('INVALID_DOWNLOAD','Synthetic validation refused.',502),{
      worker_review_required:true,
      report_failure:{primary_stage:'validate_report',primary_code:'INVALID_DOWNLOAD',review_reason:'catalog_form_unverified'}
    });
  };
  const failed=await api.app.queue.wait(api.app.queue.submit(report).id);
  assert.equal(failed.code,'INVALID_DOWNLOAD');
  assert.equal(failed.report_failure.review_reason,'catalog_form_unverified');
  assert.equal(api.app.queue.pauseReason,'report_review');
  assert.equal(api.app.store.queueHold().code,'WORKER_REVIEW_REQUIRED');
  assert.deepEqual(api.app.store.workerHolds(),[]);
});

test('incomplete or changed catalog evidence and mismatched attempt or ownership proof require review',async t=>{
  const f=await fixture(t),seed=f.open(),staged=job('staging'),torn=job('torn-metadata'),legacy=job('legacy'),changed=job('changed'),scope=job('scope'),older=job('older');
  const missingProof=job('missing-proof'),alteredProof=job('altered-proof');
  await stageCatalog(fileFor(f,staged),partial=>writeFile(partial,'first bytes'));
  await writeFile(fileFor(f,torn),xlsx);
  await writeFile(fileFor(f,torn)+'.json.partial','{"incomplete":');
  await writeFile(fileFor(f,legacy),xlsx);
  await writeFile(fileFor(f,legacy)+'.json',JSON.stringify({...report,provider,bytes:xlsx.length}));
  const changedFile=await publish(f,changed,xlsx);
  const tampered=Buffer.concat([xlsx.subarray(0,-1),Buffer.from('!')]);
  await writeFile(changedFile,tampered);
  await publish(f,scope,xlsx,{metaFilters:{...report,programs:['Synthetic Other Site']}});
  const olderFile=await publish(f,older,xlsx);
  await publish(f,missingProof,xlsx,{proof:null});
  await publish(f,alteredProof,xlsx,{proof:'synthetic-older-ownership-proof'});
  const interrupted=[staged,torn,legacy,changed,scope,missingProof,alteredProof,{...older,state:'queued',attempts:2}];
  for(const j of interrupted)seed.save(j);
  seed.close();
  const fake=syntheticRunner(),api=await f.launch(fake.runner),review=await api.reviewStatus();
  assert.equal(review.count,interrupted.length);
  assert.match(review.message,/Saved catalog evidence/);
  for(const j of interrupted)assert.equal(api.app.store.job(j.id).code,catalogEvidenceCode);
  assert.equal(api.app.store.job(older.id).attempts,2);
  assert.equal((await api.connect()).data.code,'WORKER_REVIEW_ACK_REQUIRED');
  assert.equal((await api.review('open',review.generation)).status,200);
  assert.equal((await api.review('acknowledge',review.generation)).status,200);
  assert.deepEqual(fake.state.runs,[]);
  assert.deepEqual(await readFile(changedFile),tampered);
  assert.deepEqual(await readFile(olderFile),xlsx);
  assert.equal(await readFile(fileFor(f,staged)+'.partial','utf8'),'first bytes');
  assert.equal(await readFile(fileFor(f,torn)+'.json.partial','utf8'),'{"incomplete":');
});

test('same-ID publication refuses existing bytes before browser work and never replaces a concurrent winner',async t=>{
  const f=await fixture(t),j=job('same-id'),file=await publish(f,j,xlsx);
  const sidecar=await readFile(file+'.json');
  await assert.rejects(stageCatalog(file,()=>assert.fail('download must not run')),{code:'EEXIST'});
  const runner=new Runner(f.dir);
  runner.guardReportForm=async()=>assert.fail('browser must not be used');
  await assert.rejects(runner.run(j.filters,j.id,()=>{}),{code:catalogEvidenceCode});
  assert.deepEqual(await readFile(file),xlsx);
  assert.deepEqual(await readFile(file+'.json'),sidecar);

  const other=job('late-winner'),otherFile=fileFor(f,other);
  const data=await stageCatalog(otherFile,partial=>writeFile(partial,xlsx));
  const winning=Buffer.from('first published evidence');
  await writeFile(otherFile,winning,{flag:'wx'});
  await assert.rejects(publishCatalog(otherFile,data,{},{}),{code:'EEXIST'});
  assert.deepEqual(await readFile(otherFile),winning);
  assert.deepEqual(await readFile(otherFile+'.partial'),xlsx);
});

test('archived Census attachments need explicit current date evidence for legacy reuse and recovery',async t=>{
  const f=await fixture(t),seed=f.open();
  const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:['ALL'],format:'csv'};
  const columns=['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
  const row=['00123','Synthetic Site','Active','10/02/2026',''];
  const line=cells=>cells.map(cell=>'"'+cell+'"').join(',')+'\r\n';
  const positive=['Provider Site Admission Dates: 10/01/2026 - 10/31/2026'];
  const fixtures=[];
  for(const [kind,metadata] of [['match',[positive]],['contradiction',[positive,['End Date (inclusive):','10/30/2026']]],['omitted',[]]]){
    const bytes=Buffer.from([['Census Report'],...metadata,columns,row].map(line).join(''));
    const j=job(randomUUID(),filters),pending=job(randomUUID(),filters);
    const file=await publish(f,j,bytes,{attachmentProof:historicalAttachmentDateProof});
    await publish(f,pending,bytes,{attachmentProof:historicalAttachmentDateProof});
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const batch={id:j.id,report:filters.report,filters,columns,records:1,generated_at:at(),source_file:file,sha256,attachment_date_proof:historicalAttachmentDateProof};
    seed.stmt('INSERT INTO batches VALUES(?,?,?,?,?)').run(j.id,batch.report,key(filters),batch.generated_at,JSON.stringify(batch));
    seed.stmt('INSERT INTO rows VALUES(?,?,?,?,?,?,?,?)').run(j.id,0,row[0],row[1],row[2],'',null,JSON.stringify(Object.fromEntries(columns.map((c,i)=>[c,row[i]]))));
    seed.save({...j,state:'complete',result:{name:path.basename(file),format:'csv',snapshot_id:j.id,sha256,attachment_date_proof:historicalAttachmentDateProof}});
    seed.save(pending);
    fixtures.push({kind,j,pending,file,bytes});
  }
  seed.close();
  for(const phase of ['upgrade','restart']){
    const fake=syntheticRunner(),{app,request}=await f.launch(fake.runner);
    try{
      await app.queue.catalogRecovery;
      await app.attachmentValidation.initial;
      for(const {kind,j,pending,file,bytes} of fixtures){
        const match=kind==='match',bad=kind==='contradiction';
        const old=await request('/api/jobs/'+j.id+'/data');
        assert.equal(old.status,match?200:409,kind);
        if(!match)assert.equal(old.data.code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
        const original=await fetch(app.base+'/api/jobs/'+j.id+'/download',{headers:{'X-PCNX-Token':app.token}});
        assert.equal(original.status,bad?502:200,kind);
        if(bad)assert.equal((await original.json()).code,'REPORT_MISMATCH');
        else{
          assert.deepEqual(Buffer.from(await original.arrayBuffer()),bytes);
          assert.equal(original.headers.get('x-pcnx-date-scope-review'),match?null:'required');
        }
        const recovered=app.store.job(pending.id);
        assert.equal(recovered.state,match?'complete':'failed',phase+' '+kind);
        if(match)assert.equal(recovered.result.attachment_date_proof,attachmentDateProof);
        else{
          assert.equal(recovered.code,bad?'REPORT_MISMATCH':catalogEvidenceCode);
          assert.equal(app.store.batch(pending.id),null);
        }
        assert.deepEqual(await readFile(file),bytes);
      }
      assert.deepEqual(fake.state.runs,[]);
    }finally{await app.close({forceWorkerReview:true});}
  }
});
