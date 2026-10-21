// Synthetic local-query benchmark. No PCNX, archive worker or Monday traffic.
import {performance} from 'node:perf_hooks';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
const {Store,key}=await import(process.env.PCNX_BENCH_STORE??'./store.mjs');
const {snapshotChanges}=await import(process.env.PCNX_BENCH_COMPARISON??'./snapshot-changes.mjs');
const dir=mkdtempSync(path.join(tmpdir(),'pcnx-benchmark-')),file=path.join(dir,'fixture.sqlite'),n=Number(process.env.PCNX_BENCH_ROWS??20000),history=Number(process.env.PCNX_BENCH_HISTORY??10000);
const filters={report:'census',programs:['ALL'],start_date:'2026-01-01',end_date:'2026-10-20',format:'csv'},at='2026-10-20T12:00:00Z';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex'),stats=a=>{const s=[...a].sort((a,b)=>a-b);return {samples:a.length,median_ms:+s[Math.floor(s.length/2)].toFixed(3),p95_ms:+s[Math.ceil(s.length*.95)-1].toFixed(3)};};
const timed=fn=>{const t=performance.now(),v=fn();return [performance.now()-t,v];};
let s;
try {
 s=new Store(file);s.db.exec('BEGIN');
 const ins=s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)'),row=s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');
 for(const id of ['a','b']) {
  const b={id,report:'census',filters,generated_at:at,records:n,columns:['patid','Program','Status'],sha256:hash(id)};
  ins.run(id,b.report,key(filters),at,JSON.stringify(b));
  for(let i=0;i<n;i++){const pid=String(i).padStart(8,'0'),r={patid:pid,Program:`Site ${i%8}`,Status:id==='b'&&i%2?'Changed':'Active'};row.run(id,i,pid,r.Program,r.Status,'',null,JSON.stringify(r));}
 }
 for(let i=0;i<history;i++){const id=`history-${i}`,b={id,report:'census',filters,generated_at:at,records:0,columns:[],sha256:hash(id)};ins.run(id,b.report,key(filters),at,JSON.stringify(b));s.save({id,filters,state:'complete'});}
 s.db.exec('COMMIT');
 // Simulate an existing installation's first versioned upgrade, then distinguish
 // its one-time history scan from ordinary subsequent opens.
 if(s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_migrations'").get())s.db.exec('DELETE FROM store_migrations');
 s.close();s=null;
 const [upgradeMs,upgraded]=timed(()=>new Store(file));upgraded.close();
 const startup=[];for(let i=0;i<11;i++){const [ms,store]=timed(()=>new Store(file));startup.push(ms);store.close();}
 s=new Store(file);
 const q={domain:'admissions',before_snapshot_id:'a',after_snapshot_id:'b',limit:10};
 const loopStart=performance.now(),loopDelay=new Promise(resolve=>setTimeout(()=>resolve(performance.now()-loopStart),0));
 const [firstMs,first]=timed(()=>snapshotChanges(s,q)),firstLoopDelay=await loopDelay,pages=[],digests=[];
 for(let i=0;i<21;i++){const [ms,v]=timed(()=>snapshotChanges(s,{...q,offset:(i+1)*10}));pages.push(ms);digests.push(hash({totals:v.totals,patients:v.patients}));}
 const opts={snapshot_id:'b',site:'Site 1',limit:10},[summaryFirstMs,summary]=timed(()=>s.query('census',opts)),summaries=[];
 for(let i=0;i<21;i++)summaries.push(timed(()=>s.query('census',{...opts,offset:(i+1)*10}))[0]);
 const out={synthetic:true,node:process.version,rows_per_source:n,history_jobs:history,history_snapshots:history,history_first_open_ms:+upgradeMs.toFixed(3),startup:stats(startup),comparison_first_ms:+firstMs.toFixed(3),comparison_first_timer_delay_ms:+firstLoopDelay.toFixed(3),comparison_pages:stats(pages),summary_first_ms:+summaryFirstMs.toFixed(3),summary_pages:stats(summaries),comparison_response_bytes:Buffer.byteLength(JSON.stringify(first)),retained_calculation_bytes:s.calculationBytes??null,query_plans:{comparison:s.db.prepare('EXPLAIN QUERY PLAN SELECT patid,seq,d FROM rows WHERE batch=? ORDER BY patid').all('b').map(r=>r.detail),filtered_count:s.db.prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) records,COUNT(DISTINCT patid) unique_clients FROM rows WHERE batch=? AND site=? COLLATE NOCASE').all('b','Site 1').map(r=>r.detail)},equivalence:{comparison:hash({totals:first.totals,patients:first.patients}),pages:hash(digests),summary:hash({records:summary.records,unique_clients:summary.unique_clients,groups:summary.groups,rows:summary.rows})},limitations:['Synthetic SQLite/local calculations only; no end-to-end staff workflow, PCNX network or PostgreSQL/Monday latency.','Startup is repeated process-local opens of one database; OS file cache is warm.','p95 uses nearest-rank with 11 startup and 21 continuation samples; first calculation and first history upgrade are one observation.','Retained bytes count serialized keys and values, not JavaScript object heap overhead.']};
 if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(out,null,2)+'\n');
 console.log(JSON.stringify(out,null,2));
}finally{s?.close();rmSync(dir,{recursive:true,force:true});}
