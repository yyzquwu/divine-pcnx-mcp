import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { promisify } from 'node:util';
import { admitValidation,closeIdleCatalogValidator,downloadAdmission,MiB } from './catalog-validation.mjs';
import { inspectCatalogFile,inspectCatalogResult,provider } from './report.mjs';
import { attachmentDateProof,catalogProofFor,jobAttempt,publishCatalog,stageCatalog } from './catalog-evidence.mjs';
import { createServer } from './server.mjs';

const filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'csv'};
const source=(year=2026,n=1)=>Buffer.from(
  `"Progress Note Status Report"\r\n"Date Range: 10/01/${year} - 10/02/${year}","Provider: ${provider}","Program(s): All"\r\n`+
  '"Patient ID","Patient Name","Date of Service","Status"\r\n'+
  `"00123","Fictional Person","10/01/${year}","Final"\r\n`.repeat(n)
);
const sha=data=>createHash('sha256').update(data).digest('hex');
const dir=async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'pcnx-validator-test-'));
  t.after(async()=>{await closeIdleCatalogValidator();await rm(out,{recursive:true,force:true});});
  return out;
};
const inspect=(bytes,expected=filters)=>inspectCatalogResult(bytes,expected);

test('compact worker reuses its thread, keeps result bytes and digests isolated, and expires while idle',async t=>{
  await closeIdleCatalogValidator();
  t.mock.timers.enable({apis:['setTimeout']});
  const refs=t.mock.method(Worker.prototype,'ref'),terminate=t.mock.method(Worker.prototype,'terminate');
  const out=await dir(t),first=source(),second=source(2025,2),file=path.join(out,'tiny.csv');
  await writeFile(file,first);
  const a=await inspectCatalogFile(file,filters);
  assert.deepEqual(a.data,first);
  assert.equal(a.sha256,sha(first));
  t.mock.timers.tick(4999);
  await writeFile(file,second);
  await assert.rejects(inspectCatalogFile(file,filters),{code:'REPORT_MISMATCH'});
  const b=await inspectCatalogFile(file,{...filters,start_date:'2025-10-01',end_date:'2025-10-02'});
  assert.deepEqual(b.data,second);
  assert.equal(b.sha256,sha(second));
  assert.equal(b.csv.records,2);
  assert.deepEqual(a.data,first);
  assert.equal(new Set(refs.mock.calls.map(call=>call.this)).size,1);
  assert.ok(!process.getActiveResourcesInfo().includes('MessagePort'));
  t.mock.timers.tick(4999);
  assert.equal(terminate.mock.callCount(),0);
  t.mock.timers.tick(1);
  assert.equal(terminate.mock.callCount(),1);
  const c=await inspect(first);
  assert.equal(c.sha256,sha(first));
  assert.equal(new Set(refs.mock.calls.map(call=>call.this)).size,2);
});

test('a timed out compact request retires before its queued successor starts',async t=>{
  await closeIdleCatalogValidator();
  t.after(closeIdleCatalogValidator);
  const a=source(),b=source(2026,2);
  await inspect(a);
  t.mock.timers.enable({apis:['setTimeout']});
  const terminate=Worker.prototype.terminate;
  t.mock.method(Worker.prototype,'terminate',function(...args){
    this.emit('message',{result:{sha256:'stale timeout reply'}});
    return terminate.apply(this,args);
  });
  const first=inspect(a);
  const rejected=assert.rejects(first,{code:'CSV_VALIDATION_UNAVAILABLE',status:503});
  const next=inspect(b);
  await Promise.resolve();
  t.mock.timers.tick(120000);
  await rejected;
  const result=await next;
  assert.equal(result.sha256,sha(b));
  assert.equal(result.csv.records,2);
});

test('a warm idle validator leaves no thread or timer that keeps a Node process alive',async ()=>{
  const report=new URL('./report.mjs',import.meta.url).href;
  const payload=`import { inspectCatalogResult } from ${JSON.stringify(report)};
    await inspectCatalogResult(Buffer.from(${JSON.stringify(source().toString())}),${JSON.stringify(filters)});
    console.log(JSON.stringify(process.getActiveResourcesInfo()));`;
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',payload],{timeout:4000,windowsHide:true});
  const active=JSON.parse(stdout);
  assert.ok(!active.includes('MessagePort')&&!active.includes('Timeout'),active.join(', '));
});

test('a worker error and late reply cannot settle a subsequent compact request',async t=>{
  t.after(closeIdleCatalogValidator);
  const good=source(2026,3);
  await inspect(good);
  const post=Worker.prototype.postMessage;
  const calls=t.mock.method(Worker.prototype,'postMessage',function(...args){
    if(calls.mock.callCount())return post.apply(this,args);
    queueMicrotask(()=>{
      this.emit('error',Object.assign(new Error('Synthetic worker failure'),{code:'SYNTHETIC_FAILURE'}));
      this.emit('message',{result:{sha256:'stale worker reply'}});
    });
  });
  const failed=assert.rejects(inspect(source()),{code:'SYNTHETIC_FAILURE'});
  const next=inspect(good);
  await failed;
  assert.equal((await next).sha256,sha(good));
  assert.notEqual(calls.mock.calls[0].this,calls.mock.calls[1].this);
});

test('cancelled queued validation does not consume its turn and active cancellation replaces only its worker',async t=>{
  const out=await dir(t),file=path.join(out,'small.csv'),sourceBytes=source();
  await writeFile(file,sourceBytes);
  const gate=Promise.withResolvers(),order=[];
  const held=admitValidation('csv',sourceBytes.length,()=>gate.promise);
  const waiting=new AbortController(),canceled=admitValidation('csv',sourceBytes.length,()=>order.push('canceled'),{signal:waiting.signal});
  const refused=assert.rejects(canceled,{code:'REQUEST_ABORTED',status:499});
  const one=admitValidation('csv',sourceBytes.length,()=>order.push('one'));
  const two=admitValidation('csv',sourceBytes.length,()=>order.push('two'));
  waiting.abort();
  gate.resolve();
  await Promise.all([held,refused,one,two]);
  assert.deepEqual(order,['one','two']);

  await inspect(sourceBytes);
  const post=Worker.prototype.postMessage;
  const active=new AbortController();
  const posts=t.mock.method(Worker.prototype,'postMessage',function(...args){
    const output=post.apply(this,args);
    if(posts.mock.callCount()===0)active.abort();
    return output;
  });
  await assert.rejects(inspectCatalogFile(file,filters,undefined,undefined,{signal:active.signal}),{code:'REQUEST_ABORTED'});
  assert.equal((await inspect(sourceBytes)).sha256,sha(sourceBytes));
  assert.notEqual(posts.mock.calls[0].this,posts.mock.calls[1].this);
});

test('a compact heap limit retries formerly heavy CSVs in their original full-heap lane',async t=>{
  const out=await dir(t),file=path.join(out,'moderate.csv'),bytes=source(2026,23000);
  assert.ok(bytes.length>MiB && bytes.length<=2*MiB);
  await writeFile(file,bytes);
  await inspect(source());
  const gate=Promise.withResolvers(), exhausted=Promise.withResolvers();
  const heavy=admitValidation('xlsx',1,()=>gate.promise);
  const posts=t.mock.method(Worker.prototype,'postMessage',function(){
    queueMicrotask(()=>{
      this.emit('error',Object.assign(new Error('Synthetic compact heap exhaustion'),{code:'ERR_WORKER_OUT_OF_MEMORY'}));
      void this.terminate();
      exhausted.resolve();
    });
  });
  const retry=inspectCatalogFile(file,filters);
  try {
    await exhausted.promise;
    posts.mock.restore();
    const small=source(2026,2),tiny=path.join(out,'tiny.csv');
    await writeFile(tiny,small);
    const first=await inspectCatalogFile(tiny,filters,undefined,undefined,{signal:AbortSignal.timeout(10000)});
    assert.equal(first.sha256,sha(small));
  } finally {
    gate.resolve();
    await heavy;
  }
  const checked=await retry;
  assert.deepEqual(checked.data,bytes);
  assert.equal(checked.sha256,sha(bytes));
});

test('a moderate CSV bypasses a held workbook lane while heavy admissions remain FIFO',async t=>{
  t.after(closeIdleCatalogValidator);
  const gate=Promise.withResolvers(),order=[];
  const heavy=admitValidation('xlsx',42,()=>gate.promise);
  const wait=admitValidation('xlsx',43,()=>order.push(1));
  const tail=downloadAdmission('xlsx',43,()=>admitValidation('xlsx',43,()=>order.push(2)));
  try{
    const bytes=source(2026,23000);
    assert.ok(bytes.length>MiB && bytes.length<=2*MiB);
    assert.equal((await inspect(bytes)).sha256,sha(bytes));
    assert.deepEqual(order,[]);
  }finally{
    gate.resolve();
    await Promise.all([heavy,wait,tail]);
  }
  assert.deepEqual(order,[1,2]);
});

test('normal compact download and queue ingestion keep captured bytes, then shutdown retires the worker',async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'pcnx-validator-test-')),bytes=source(),name='synthetic.csv';
  let app;
  t.after(async()=>{await app?.close({forceWorkerReview:true});await closeIdleCatalogValidator();await rm(out,{recursive:true,force:true});});
  const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async(f,id)=>{
    const file=path.join(out,name),proof=catalogProofFor(f.report);
    const data=await stageCatalog(file,partial=>writeFile(partial,bytes));
    const checked=await inspectCatalogResult(data,f);
    const result={name,bytes:data.length,format:'csv',records:checked.csv.records,empty:false,programs:f.programs,
      sha256:checked.sha256,date_scope_proof:proof,attachment_date_proof:attachmentDateProof};
    await publishCatalog(file,data,{...f,...result,provider,generated_at:new Date().toISOString()},
      {id,attempt:jobAttempt(app.store.job(id)),filters:f,proof,result});
    return result;
  }};
  app=await createServer({port:0,stateDir:out,downloads:out,runner,browserWorkers:1,alertWebhook:'',
    ownershipKernel:{lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})},
    workflowBridge:{close:async()=>{}}
  });
  const j=app.queue.submit(filters);
  assert.equal((await app.queue.wait(j.id)).state,'complete');
  const reply=await fetch(app.base+`/api/jobs/${j.id}/download`,{headers:{'X-PCNX-Token':app.token}});
  assert.equal(reply.status,200);
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()),bytes);
  const terminate=t.mock.method(Worker.prototype,'terminate');
  await app.close();
  assert.equal(terminate.mock.callCount(),1);
});
