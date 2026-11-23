import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from './server.mjs';
import {Store} from './store.mjs';
import {alertHold} from './queue.mjs';
import {ReportError} from './report.mjs';

const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const req=(app,p,{method='GET',body}={})=>fetch(app.base+p,{method,headers:{'X-PCNX-Token':app.token,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body!==undefined?JSON.stringify(body):undefined}).then(async r=>({status:r.status,data:await r.json()}));
const lines=async file=>(await readFile(file,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));

// Synthetic runner: the first export hits the owned report-date warning; later exports succeed.
function heldRunner(state={runs:0}){
  return {state,status:async()=>({state:'ready'}),close:async()=>{},reportReviewResolved:async()=>false,
    run:async()=>{state.runs++;if(state.runs===1)throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review the owned report date warning.',409);return {synthetic:true};}};
}

test('a report-date hold records durable metadata, alerts once, and is visible through pcnx_status without blocking saved reads',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-hold-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const alertFile=path.join(stateDir,'private','alerts.jsonl');let app,restarted;
  try{
    app=await createServer({port:0,stateDir,downloads,runner:heldRunner(),alertWebhook:''});
    const failed=await app.queue.wait(app.queue.submit(filters).id);
    assert.equal(failed.code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(app.queue.pauseReason,'report_review');
    const hold=app.store.queueHold();assert.equal(hold.code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(hold.job_id,failed.id);assert.equal(hold.report,'census');assert.match(hold.hold_since,/^\d{4}-\d{2}-\d{2}T/);
    const waiting=app.queue.submit({...filters,start_date:'2026-09-01'});assert.equal(app.store.count(['queued']),1);

    const status=await req(app,'/api/status');assert.equal(status.status,200);
    assert.equal(status.data.state,'report_review_required');
    assert.equal(status.data.hold.reason,'report_review');assert.equal(status.data.hold.job_id,failed.id);assert.equal(status.data.hold.report,'census');
    assert.equal(status.data.hold.hold_since,hold.hold_since);assert.equal(status.data.hold.blocked_queued,1);
    assert.match(status.data.hold.next_step,/pcnx_connect/);assert.match(status.data.hold.next_step,/without discarding forms/);

    // Saved-data reads and job reads are not browser work and must not be gated by the hold.
    const census=await req(app,'/api/data/census',{method:'POST',body:{}});assert.equal(census.status,404);assert.equal(census.data.code,'NO_SNAPSHOT');
    const job=await req(app,`/api/jobs/${failed.id}`);assert.equal(job.status,200);assert.equal(job.data.id,failed.id);

    // One alert per hold start: codes, times and report names only.
    const alerts=await lines(alertFile);assert.equal(alerts.length,1);
    assert.deepEqual(Object.keys(alerts[0]).sort(),['at','code','event','report','since']);
    assert.equal(alerts[0].event,'pcnx_hold_started');assert.equal(alerts[0].code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(alerts[0].report,'census');
    assert.equal(alerts[0].since,hold.hold_since);assert.ok(!JSON.stringify(alerts[0]).includes(failed.id));

    // Restarting keeps the hold and its metadata; it is not a new hold, so no second alert.
    await app.close();app=null;
    restarted=await createServer({port:0,stateDir,downloads,runner:heldRunner(),alertWebhook:''});
    assert.equal(restarted.queue.pauseReason,'report_review');assert.equal(restarted.store.queueHold().job_id,failed.id);
    assert.equal((await req(restarted,'/api/status')).data.hold.hold_since,hold.hold_since);
    assert.equal((await lines(alertFile)).length,1);
    assert.equal(waiting.state,'queued');
  }finally{
    await app?.close();await restarted?.close();await rm(stateDir,{recursive:true,force:true});
  }
});

test('a sign-in pause is a hold too: it reports the waiting job, alerts once, and keeps the sign-in next step',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-hold-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  let app;
  try{
    const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async()=>{throw new ReportError('SIGN_IN_REQUIRED','PCNX sign-in is required.',409);}};
    app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:''});
    const j=await app.queue.wait(app.queue.submit(filters).id);assert.equal(j.state,'waiting_sign_in');
    const status=(await req(app,'/api/status')).data.hold;
    assert.equal(status.reason,'sign_in');assert.equal(status.code,'SIGN_IN_REQUIRED');assert.equal(status.job_id,j.id);assert.equal(status.report,'census');
    assert.match(status.hold_since,/^\d{4}-\d{2}-\d{2}T/);assert.equal(status.hold_since,j.hold_since);assert.match(status.next_step,/retries automatically/);
    assert.match(j.message,/same request resumes/);assert.doesNotMatch(status.next_step,/complete sign-in|click connect/i);
    const alerts=await lines(path.join(stateDir,'private','alerts.jsonl'));assert.equal(alerts.length,1);assert.equal(alerts[0].code,'SIGN_IN_REQUIRED');
    // A second sign-in failure while already paused does not start another hold.
    app.queue.startHold('sign_in',{code:'SIGN_IN_REQUIRED'});assert.equal((await lines(path.join(stateDir,'private','alerts.jsonl'))).length,1);
  }finally{
    await app?.close();await rm(stateDir,{recursive:true,force:true});
  }
});

test('no hold means no hold object',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-hold-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  let app;
  try{
    app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},alertWebhook:''});
    const status=await req(app,'/api/status');assert.equal(status.status,200);assert.equal(status.data.hold,null);
  }finally{await app?.close();await rm(stateDir,{recursive:true,force:true});}
});

test('an attended Connect keeps browser ownership until its final journal write settles',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-connect-slot-'));
  const journal=Promise.withResolvers(), release=Promise.withResolvers();
  const runner={page:{},ctx:{},status:async()=>({state:'ready'}),connect:async()=>({state:'ready'}),
    reportReviewResolved:async()=>true,close:async()=>{},run:async()=>({synthetic:true})};
  const app=await createServer({port:0,stateDir,runner,alertWebhook:''});
  let response,timer;
  try{
    const record=app.autoReconnect.noteAttendedConnect.bind(app.autoReconnect);
    app.autoReconnect.noteAttendedConnect=async(...args)=>{journal.resolve();await release.promise;return record(...args);};
    response=fetch(app.base+'/api/session/open',{method:'POST',headers:{'Content-Type':'application/json',
      'X-PCNX-Token':app.token,Origin:app.base,'Sec-Fetch-Site':'same-origin'},body:JSON.stringify({interactive:false,attended:true})});
    await Promise.race([journal.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Connect missed final journal')),10000);})]);
    assert.equal(app.queue.paused,false);
    const job=app.queue.submit(filters);
    await app.queue.pump();
    assert.equal(app.store.job(job.id).state,'queued');
    release.resolve();
    assert.equal((await response).status,200);
    assert.equal((await app.queue.wait(job.id,{timeoutMs:3000})).state,'complete');
  }finally{clearTimeout(timer);release.resolve();await response;await app.close();await rm(stateDir,{recursive:true,force:true});}
});

test('the hold survives a store reopened from a database created before hold metadata existed',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-hold-legacy-')),file=path.join(dir,'reports.sqlite');
  try{
    const legacy=new DatabaseSync(file);legacy.exec('CREATE TABLE queue_review_hold (id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO queue_review_hold VALUES (1);');legacy.close();
    const s=new Store(file);
    try{assert.equal(s.queueReview(),true);assert.deepEqual(s.queueHold(),{});}finally{s.close();}
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('the store keeps the first hold metadata and clears it when the hold is released',()=>{
  const s=new Store(':memory:');
  try{
    assert.equal(s.queueHold(),null);
    s.queueReview(true,{hold_since:'2026-10-21T10:00:00.000Z',code:'REPORT_DATE_REVIEW_REQUIRED',job_id:'first',report:'census'});
    s.queueReview(true,{hold_since:'2026-10-21T11:00:00.000Z',code:'REPORT_DATE_REVIEW_REQUIRED',job_id:'second',report:'authorization-status'});
    assert.deepEqual(s.queueHold(),{hold_since:'2026-10-21T10:00:00.000Z',code:'REPORT_DATE_REVIEW_REQUIRED',job_id:'first',report:'census'});
    s.queueReview(false);assert.equal(s.queueReview(),false);assert.equal(s.queueHold(),null);
  }finally{s.close();}
});

test('alert delivery never throws and never blocks, even for bad destinations',async()=>{
  const event={event:'pcnx_hold_started',code:'SIGN_IN_REQUIRED',since:'2026-10-21T10:00:00.000Z',report:'census'};
  assert.doesNotThrow(()=>alertHold({webhook:'not a url'},event));
  assert.doesNotThrow(()=>alertHold({webhook:'http://127.0.0.1:1/unreachable'},event));
  assert.doesNotThrow(()=>alertHold({file:path.join(tmpdir(),'pcnx-missing-dir-'+process.pid,'nested','alerts.jsonl')},event));
  assert.doesNotThrow(()=>alertHold(undefined,event));
});

test('an alert webhook receives exactly event, code, since and report as JSON',async t=>{
  const received=[];
  const hook=http.createServer((r,res)=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{received.push({type:r.headers['content-type'],body:JSON.parse(b)});res.statusCode=204;res.end();});});
  await new Promise(resolve=>hook.listen(0,'127.0.0.1',resolve));t.after(()=>hook.close());
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-hold-hook-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  let app,leased=false;
  const ownershipKernel={lease:async dir=>{
    assert.equal(dir,stateDir);assert.equal(leased,false);leased=true;
    return {owner:{instance:'synthetic-webhook',pid:process.pid,born:new Date().toISOString()},
      valid:()=>leased,release:async()=>{leased=false;}};
  }};
  try{
    app=await createServer({port:0,stateDir,downloads,runner:heldRunner(),ownershipKernel,alertWebhook:`http://127.0.0.1:${hook.address().port}/alert`});
    await app.queue.wait(app.queue.submit(filters).id);
    for(let i=0;i<100&&!received.length;i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(received.length,1);assert.match(received[0].type,/^application\/json/);
    assert.deepEqual(Object.keys(received[0].body).sort(),['code','event','report','since']);
    assert.equal(received[0].body.event,'pcnx_hold_started');assert.equal(received[0].body.report,'census');
  }finally{await app?.close();await rm(stateDir,{recursive:true,force:true});}
  assert.equal(leased,false);
});
