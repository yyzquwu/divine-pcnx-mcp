import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {Store,key} from './store.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';

const dir=await mkdtemp(path.join(tmpdir(),'pcnx-worker-bench-')),file=path.join(dir,'reports.sqlite'),s=new Store(file),n=100000;
const f={report:'census',start_date:'2000-01-01',end_date:'2026-10-20',programs:['ALL'],format:'csv'};
s.db.exec('BEGIN');
for(const id of ['before','after']){const b={id,report:'census',filters:f,columns:['Patient ID','Status'],records:n,unique_clients:n,sha256:id.padEnd(64,'0'),generated_at:new Date().toISOString()};s.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(id,'census',key(f),b.generated_at,JSON.stringify(b));const put=s.db.prepare('INSERT INTO rows VALUES(?,?,?,?,?,?,?,?)');for(let i=0;i<n;i++){const pid=String(i).padStart(8,'0');put.run(id,i,pid,'','','','',JSON.stringify({'Patient ID':pid,Status:id}));}}
s.db.exec('COMMIT');
const v={domain:'admissions',before_snapshot_id:'before',after_snapshot_id:'after',limit:10},w=new ComparisonWorker(file),timer=()=>new Promise(r=>{const at=performance.now();setTimeout(()=>r(performance.now()-at),0);});
try{
  let at=performance.now();const td=timer(),direct=snapshotChanges(s,v),direct_ms=performance.now()-at,direct_timer_ms=await td;
  at=performance.now();const tw=timer(),pending=w.request(v),worker_timer_ms=await tw,result=await pending,worker_first_ms=performance.now()-at;assert.deepEqual(result,direct);
  const a=[];for(let i=0;i<35;i++){const start=performance.now();await w.request({...v,offset:(i%10)*10});if(i>=5)a.push(performance.now()-start);}a.sort((x,y)=>x-y);
  const out={synthetic:true,rows_per_source:n,first_direct_ms:direct_ms,first_worker_ms:worker_first_ms,direct_zero_timer_delay_ms:direct_timer_ms,worker_zero_timer_delay_ms:worker_timer_ms,warm_worker_page:{n:a.length,median_ms:a[Math.floor(a.length*.5)],p95_ms:a[Math.ceil(a.length*.95)-1]},equivalent_complete_response:true,bytes:Buffer.byteLength(JSON.stringify(result)),limitations:['Single first-calculation/timer observations; no p95 claim for cold path.','Same complete contracts/fixture; warm worker overhead includes message transport.','No PCNX, PostgreSQL or Monday operations. Raw/external SQLite writes conservatively invalidate retained results.']};
  if(process.argv[2])await writeFile(process.argv[2],JSON.stringify(out,null,2));console.log(JSON.stringify(out));
}finally{await w.close();s.close();await rm(dir,{recursive:true,force:true});}
