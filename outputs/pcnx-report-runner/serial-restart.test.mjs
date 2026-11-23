import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { catalogEvidenceCode, catalogName, jobAttempt, publishCatalog, stageCatalog } from './catalog-evidence.mjs';
import { createServer } from './server.mjs';
import { provider, ReportError, Runner } from './report.mjs';
import { Store } from './store.mjs';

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
  return {runner,state,anchor,retain};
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
  runner.recoverSerialTaskHome=async current=>{
    recoveries++;
    assert.equal(current(),true);
    if(recoveries===1)return false;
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

const xlsx=Buffer.from('PK[Content_Types].xml xl/workbook.xml '+'.'.repeat(100));
const csv=Buffer.from('"Census Report"\r\n"Patient ID","Program","Patient Status","Site Admission Date","Date of Discharge"\r\n"99000001","Synthetic Site","Active","10/2/2026",""\r\n');
const fileFor=(f,j)=>path.join(f.dir,catalogName(j.filters,j.id));
async function publish(f,j,bytes,{metaFilters=j.filters}={}){
  const file=fileFor(f,j);
  const data=await stageCatalog(file,partial=>writeFile(partial,bytes));
  const result={name:path.basename(file),bytes:bytes.length,format:j.filters.format,empty:false,...(j.filters.format==='csv'?{records:1}:{})};
  await publishCatalog(file,data,{...j.filters,...result,provider,generated_at:at()},{id:j.id,attempt:jobAttempt(j),filters:metaFilters,result});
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

test('partial, legacy, changed-hash, changed-scope and older-attempt catalog evidence all require review',async t=>{
  const f=await fixture(t),seed=f.open(),staged=job('staging'),torn=job('torn-metadata'),legacy=job('legacy'),changed=job('changed'),scope=job('scope'),older=job('older');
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
  const interrupted=[staged,torn,legacy,changed,scope,{...older,state:'queued',attempts:2}];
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
