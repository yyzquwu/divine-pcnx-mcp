// Synthetic, read-only request benchmark. Run: node source-resolution.bench.mjs [baseline-ref]
// Baseline modules come from Git; Store/SQLite and all other dependencies are identical.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Store,key } from './store.mjs';
import { patientActivity } from './patient-activity.mjs';
import { authorizationReview } from './authorization-review.mjs';
import { patientCohort } from './patient-cohort.mjs';

const dir=path.dirname(fileURLToPath(import.meta.url)),ref=process.argv[2]??'86206741f25f6b9f57e3832faa254344290ce927',tmp=await mkdtemp(path.join(tmpdir(),'pcnx-source-bench-'));
const modules=['patient-data.mjs','patient-cohort.mjs','patient-activity.mjs','authorization-review.mjs'],at='2026-10-20T12:00:00.000Z',clock=Date.now,patids=Array.from({length:50},(_,i)=>String(i).padStart(6,'0'));
try {
  for(const f of modules) {
    const src=execFileSync('git',['show',`${ref}:outputs/pcnx-report-runner/${f}`],{cwd:dir,encoding:'utf8'}).replace(/from (['"])(\.\/[^'"]+)\1/g,(_,q,p)=>`from ${q}${pathToFileURL(path.join(modules.includes(p.slice(2))?tmp:dir,p)).href}${q}`);
    await writeFile(path.join(tmp,f),src);
  }
  const old=[(await import(pathToFileURL(path.join(tmp,'patient-activity.mjs')))).patientActivity,(await import(pathToFileURL(path.join(tmp,'authorization-review.mjs')))).authorizationReview,(await import(pathToFileURL(path.join(tmp,'patient-cohort.mjs')))).patientCohort],current=[patientActivity,authorizationReview,patientCohort],results=[];
  Date.now=()=>Date.parse(at);
  for(const perPatient of [20,200]) {
    const s=new Store(':memory:');
    try {
      for(const [id,report,fields] of [['s','provider-services-closed',{'Contracting Provider Program':'A',Status:'Closed','Date of Service':'10/19/2026','Date Voided':''}],['a','authorization-status',{Program:'A','Request Status':'Approved','Authorization Level Of Care':'OP','Auth No.':'SYNTHETIC','Begin Date':'10/1/2026','End Date':'10/31/2026','Request Date / Time':'10/1/2026'}]]) {
        const filters={report,start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'csv'},b={id,report,filters,generated_at:at,records:patids.length*perPatient,columns:Object.keys(fields),sha256:'a'.repeat(64),empty:false};
        s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,report,key(filters),at,JSON.stringify(b));s.save({id,filters,state:'complete'});
        const ins=s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)');s.db.exec('BEGIN');let seq=0;
        for(const patid of patids)for(let n=0;n<perPatient;n++)ins.run(id,seq++,patid,'A','',null,null,JSON.stringify(fields));s.db.exec('COMMIT');
      }
      const stmt=s.stmt.bind(s);let calls=[];s.stmt=sql=>{calls.push(sql);return stmt(sql);};
      const requests=[{patids,as_of:'2026-10-20',domains:['services-closed']},{patids,as_of:'2026-10-20'},{patids,domains:['authorizations'],rows_per_domain:1}];
      for(let i=0;i<old.length;i++) {
        assert.deepEqual(current[i](s,requests[i]),old[i](s,requests[i]));
        const series=[[],[]],sql=[null,null],bytes=[];
        for(let warm=0;warm<10;warm++){old[i](s,requests[i]);current[i](s,requests[i]);}
        for(let n=0;n<60;n++)for(const j of n%2?[1,0]:[0,1]) {
          calls=[];const begin=performance.now(),r=[old[i],current[i]][j](s,requests[i]);series[j].push(performance.now()-begin);sql[j]??=calls;bytes[j]=Buffer.byteLength(JSON.stringify(r));
        }
        const stats=xx=>{const v=[...xx].sort((a,b)=>a-b);return {samples:v.length,median_ms:v[Math.floor(v.length/2)],p95_ms:v[Math.ceil(v.length*.95)-1]};};
        results.push({operation:['activity','authorization_review','cohort_preview'][i],patients:patids.length,source_rows:patids.length*perPatient,full_result_equivalent:true,before:{...stats(series[0]),sql_statements:sql[0].length,response_bytes:bytes[0]},after:{...stats(series[1]),sql_statements:sql[1].length,response_bytes:bytes[1]}});
      }
    }finally{s.close();}
  }
  console.log(JSON.stringify({baseline_ref:ref,node:process.version,measurement:'Synthetic saved-source, warm in-memory SQLite; alternating 60 runs after 10 warmups; identical Store and complete response contracts. No PCNX navigation, export, archive, network or Monday latency measured.',results},null,2));
}finally {
  Date.now=clock;
  assert.equal(path.dirname(path.resolve(tmp)),path.resolve(tmpdir()));assert.ok(path.basename(tmp).startsWith('pcnx-source-bench-'));
  await rm(tmp,{recursive:true,force:true});
}
