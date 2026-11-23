// Measures admission in the real queue and in-memory Store. The synthetic workers use timers and never open a browser.
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const [baseline,candidate]=process.argv.slice(2);
assert(baseline&&candidate,'Pass the published and candidate runner directories, in that order.');
const read={report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL'],format:'json'};
const catalog={report:'census',start_date:'2020-01-01',end_date:'2020-01-07',programs:['ALL'],format:'xlsx'};
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]; // Five repetitions.
const scenarios=['waiting_exclusive','long_backfill','blocked_validations'];

async function measure(root,scenario){
  const load=name=>import(pathToFileURL(path.resolve(root,name)));
  const {Queue}=await load('queue.mjs'),{Store}=await load('store.mjs');
  const store=new Store(':memory:'),status=async()=>({state:'ready'});
  let started,readStart,readEnd,exclusiveStart,exclusive=false,validations=0,activeReads=0;
  const runner={status,run:async()=>{assert.equal(exclusive,false);activeReads++;readStart=performance.now();
    await delay(scenario==='long_backfill'?650:25);readEnd=performance.now();activeReads--;return {};},billingLifetime:{unresolved:()=>false}};
  const workers={limit:4,acquire:async()=>runner,release:async()=>true};
  const queue=new Queue(store,runner,'unused',null,{workers});queue.paused=true;
  queue.documents=async f=>{assert.equal(exclusive,false);activeReads++;await delay(f.action==='lookup'?400:10);activeReads--;return {};};
  queue.billing=async()=>{assert.equal(activeReads,0);exclusiveStart=performance.now();exclusive=true;await delay(80);exclusive=false;return {};};
  queue.preflight=async f=>{if(f.action==='document'){validations++;await delay(350);}};
  try{
    const requests=scenario!=='blocked_validations'
      ? [read,{report:'check-eft',format:'pdf'},catalog]
      : [0,1,2,3].map(i=>({...read,action:'document',index_snapshot_id:'synthetic-index',document_id:String(i)})).concat(catalog);
    const jobs=requests.map(f=>queue.submit(f));
    started=performance.now();queue.paused=false;
    const draining=queue.pump();
    const done=await Promise.all(jobs.map(j=>queue.wait(j.id,{timeoutMs:5000})));
    await draining;
    assert(done.every(j=>j.state==='complete'));
    assert.equal(activeReads,0);assert.equal(validations,scenario==='blocked_validations'?4:0);
    return {jobs:done.length,ready_read_start_ms:Math.round(readStart-started),ready_read_end_ms:Math.round(readEnd-started),
      exclusive_start_ms:exclusiveStart===undefined?null:Math.round(exclusiveStart-started)};
  }finally{queue.closing=true;while(queue.busy)await delay(1);store.close();}
}

const runs=[];
for(let repetition=1;repetition<=5;repetition++){
  const arms=[['baseline',baseline],['candidate',candidate]];
  if(repetition%2===0)arms.reverse();
  for(const scenario of scenarios){
    for(const [arm,root] of arms)runs.push({repetition,scenario,arm,...await measure(root,scenario)});
  }
}
const summary=[];
for(const scenario of scenarios){
  for(const arm of ['baseline','candidate']){
    const sample=runs.filter(r=>r.scenario===scenario&&r.arm===arm);
    summary.push({scenario,arm,runs:sample.length,median_ready_read_start_ms:median(sample.map(r=>r.ready_read_start_ms)),
      median_ready_read_end_ms:median(sample.map(r=>r.ready_read_end_ms)),
      median_exclusive_start_ms:scenario==='blocked_validations'?null:median(sample.map(r=>r.exclusive_start_ms))});
  }
}
console.log(JSON.stringify({fixture_delays_ms:{slow_read:400,exclusive:80,validation:350,ready_read:25,long_backfill:650},summary,runs},null,2));
