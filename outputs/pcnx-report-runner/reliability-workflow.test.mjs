import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {WorkflowBridge} from './workflow-bridge.mjs';

// Fake worker. Each launch creates a new child; tests read what the bridge wrote to stdin and write replies to stdout.
function fixture(options={}) {
  let child,calls=0;
  const bridge=new WorkflowBridge('private-config.json',{python:'python',worker:'worker'},{...options,launch:()=>{
    calls++;child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>child.emit('exit',0);
    return child;
  }});
  const sent=()=>JSON.parse(child.stdin.read().toString());
  return {bridge,child:()=>child,calls:()=>calls,ready:()=>child.stdout.write('{"state":"ready","protocol":1}\n'),reply:r=>child.stdout.write(JSON.stringify(r)+'\n'),sent};
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

test('an unresponsive in-flight request restarts the worker, rejects only that request, and queued requests run on the new worker',async()=>{
  const f=fixture({timeoutMs:200});
  const a=f.bridge.request({action:'read',run_id:'1'});f.ready();assert.equal(f.sent().run_id,'1');
  await sleep(50);
  const b=f.bridge.request({action:'read',run_id:'2'});// Queued behind the silent in-flight request; its deadline is later.
  await assert.rejects(a,e=>e.code==='WORKFLOW_TIMEOUT');
  assert.equal(f.calls(),2,'a silent worker is replaced');
  // The queued request was not rejected by the restart. It goes to the replacement worker.
  f.ready();const second=f.sent();assert.equal(second.run_id,'2');
  f.reply({id:second.id,result:{run_id:'2',status:'complete'}});assert.equal((await b).status,'complete');
  await f.bridge.close();
});

test('a timed-out request whose worker is still answering is abandoned; its late reply is discarded and the worker keeps serving',async()=>{
  const f=fixture({timeoutMs:200});
  const a=f.bridge.request({action:'read',run_id:'1'}),b=f.bridge.request({action:'read',run_id:'2'});
  f.ready();const sendA=f.sent();
  await sleep(50);
  f.reply({id:sendA.id,result:{run_id:'1',status:'complete'}});assert.equal((await a).status,'complete');
  // B is in flight from t≈50. The worker answered A at t≈50, so it is alive when B's own deadline passes.
  const sendB=f.sent();assert.equal(sendB.run_id,'2');
  await sleep(50);
  const c=f.bridge.request({action:'read',run_id:'3'});// Queued behind B at t≈100.
  await assert.rejects(b,e=>e.code==='WORKFLOW_TIMEOUT');
  assert.equal(f.calls(),1,'the worker is not restarted while it is still answering');
  const sendC=f.sent();assert.equal(sendC.run_id,'3');
  // The late reply for abandoned B is discarded without a protocol failure.
  f.reply({id:sendB.id,result:{run_id:'2',status:'late'}});
  f.reply({id:sendC.id,result:{run_id:'3',status:'complete'}});assert.equal((await c).status,'complete');
  assert.equal(f.bridge.status().worker,'ready');assert.equal(f.bridge.status().error,undefined);
  await f.bridge.close();
});

test('a worker that never reports ready fails its waiting request with a retryable code and returns to idle',async()=>{
  const f=fixture({timeoutMs:40});
  const a=f.bridge.request({action:'start',parameters:{},key:'start-once'});
  await assert.rejects(a,e=>e.code==='WORKFLOW_TIMEOUT');
  // The request deadline and the startup deadline fire in the same window; the startup deadline then stops the worker.
  for(let i=0;i<100&&f.bridge.status().worker!=='idle';i++)await sleep(5);
  assert.equal(f.bridge.status().worker,'idle');
  await f.bridge.close();
});

test('a timed-out start keeps its key: a retry with the same key is dispatched to the replacement worker',async()=>{
  const f=fixture({timeoutMs:200});
  const a=f.bridge.request({action:'start',parameters:{},key:'same-key'});f.ready();assert.equal(f.sent().key,'same-key');
  await sleep(100);
  const retry=f.bridge.request({action:'start',parameters:{},key:'same-key'});
  await assert.rejects(a,e=>e.code==='WORKFLOW_TIMEOUT');
  f.ready();const second=f.sent();assert.equal(second.key,'same-key');
  f.reply({id:second.id,result:{run_id:'9'}});assert.equal((await retry).run_id,'9');
  await f.bridge.close();
});
