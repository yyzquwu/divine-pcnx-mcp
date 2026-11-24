import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store,key} from './store.mjs';
import {ComparisonWorker} from './comparison-worker.mjs';
import {snapshotChanges} from './snapshot-changes.mjs';
import {createServer} from './server.mjs';

function populate(s,n){
  const f={report:'census',start_date:'2000-01-01',end_date:'2026-10-20',programs:['ALL'],format:'csv'};
  s.db.exec('BEGIN');
  for(const id of ['before','after']){const b={id,report:'census',filters:f,columns:['Patient ID','Status'],records:n,unique_clients:n,sha256:id.padEnd(64,'0'),generated_at:new Date().toISOString()};const result=verifiedCatalogScopeFixture(b);s.save({id,filters:f,state:'complete',result});s.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(id,'census',key(f),b.generated_at,JSON.stringify(b));const put=s.db.prepare('INSERT INTO rows VALUES(?,?,?,?,?,?,?,?)');for(let i=0;i<n;i++){const pid=String(i).padStart(8,'0');put.run(id,i,pid,'','','','',JSON.stringify({'Patient ID':pid,Status:id}));}}
  s.db.exec('COMMIT');
}
const args={domain:'admissions',before_snapshot_id:'before',after_snapshot_id:'after',limit:10};
test('bounded read-only comparison worker preserves complete contracts and safe retry after termination',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-comparison-worker-')),file=path.join(dir,'reports.sqlite'),s=new Store(file);populate(s,50);const w=new ComparisonWorker(file,{maxPending:1});
  try{const first=w.request(args);await assert.rejects(w.request(args),e=>e.code==='COMPARISON_BUSY');assert.deepEqual(await first,snapshotChanges(s,args));assert.equal((await w.request({...args,offset:10})).patients[0].patid,'00000010');await assert.rejects(w.request({...args,domain:'invalid'}),e=>e.code==='INVALID_QUERY');const p=w.request(args);w.fail();await assert.rejects(p,e=>e.code==='SOURCE_READ_FAILED');assert.equal((await w.request(args)).totals.changed_patients,50);}finally{await w.close();s.close();}
});
test('health requests remain responsive while full saved-source hashing runs on its owned worker',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-comparison-http-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);const app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}}});
  try{populate(app.store,20000);const headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'};let finished=false;const p=fetch(app.base+'/api/data/changes',{method:'POST',headers,body:JSON.stringify(args)}).then(async r=>{const v=await r.json();finished=true;return v;});await new Promise(r=>setTimeout(r,25));const h=await fetch(app.base+'/api/health',{headers});assert.equal(h.status,200);assert.equal(finished,false);assert.equal((await p).totals.changed_patients,20000);}finally{await app.close();}
});
