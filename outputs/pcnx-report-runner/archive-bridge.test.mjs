import test from 'node:test';
import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Store,key} from './store.mjs';
import {ArchiveBridge,openArchive} from './archive-bridge.mjs';
import {fetchRequest} from './cached-fetch.mjs';
import {Queue} from './queue.mjs';

const f={report:'progress-note-status',start_date:'2026-01-01',end_date:'2026-04-01',programs:['ALL'],format:'csv'};
function capture(s,id,filters=f) {
  const at=new Date().toISOString(),b={id,report:filters.report,filters,generated_at:at,records:0};
  const result={snapshot_id:id,...verifiedCatalogScopeFixture(b)};
  s.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?)').run(id,filters.report,key(filters),at,JSON.stringify(b));
  s.save({id,filters,state:'complete',result});s.onCapture?.(id);
}
async function until(fn){for(let i=0;i<400;i++){if(fn())return;await new Promise(r=>setTimeout(r,15));}assert.fail('Receipt did not settle');}
async function fixture(t,mode='') {
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-archive-')),file=path.join(dir,'worker.mjs');
  await writeFile(file,`import {createInterface} from 'node:readline';
    let n=0;console.log(JSON.stringify({state:'ready',protocol:1}));
    for await(const l of createInterface({input:process.stdin})) {
      const r=JSON.parse(l);n++;
      if(${JSON.stringify(mode)}==='exit'){process.exit(1);}
      console.log(JSON.stringify({snapshot_id:r.snapshot_id,state:r.snapshot_id==='held'?'held':${JSON.stringify(mode)}==='retry'&&n===1?'retry':'published',added_captures:1,new_rows:0,errors:0}));
    }`);
  const s=new Store(path.join(dir,'reports.sqlite'));
  const opts={launch:()=>spawn(process.execPath,[file],{windowsHide:true,stdio:['pipe','pipe','pipe']}),retryMs:10};
  let b;
  t.after(async()=>{await b?.close();s.close();await rm(dir,{recursive:true,force:true});});
  return {s,opts,start:()=>b=new ArchiveBridge(s,{},opts),stop:async()=>{await b.close();}};
}
test('outbox commits atomically; backlog and new captures publish without a manual sync',async t=>{
  const x=await fixture(t);x.s.db.exec('BEGIN');capture(x.s,'rollback');x.s.db.exec('ROLLBACK');
  assert.equal(x.s.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,0);
  capture(x.s,'before');const b=x.start();await until(()=>b.receipt('before')?.state==='published');
  capture(x.s,'after');await until(()=>b.receipt('after')?.state==='published');
  assert.equal(b.status().counts.published,2);assert.equal(b.receipt('after').attempts,1);
  await x.stop();const next=x.start();await new Promise(r=>setTimeout(r,60));
  assert.equal(next.receipt('after').attempts,1);assert.equal(next.status().worker,'idle');
});
test('database retry recovers; held data is not repeatedly imported',async t=>{
  const x=await fixture(t,'retry');capture(x.s,'retry');capture(x.s,'held');const b=x.start();
  await until(()=>b.receipt('retry')?.state==='published'&&b.receipt('held')?.state==='held');
  assert.equal(b.receipt('retry').attempts,2);assert.equal(b.receipt('held').attempts,1);
});
test('lost worker remains pending across restart and recovers without losing its capture',async t=>{
  const x=await fixture(t,'exit');capture(x.s,'lost');const b=x.start();
  await until(()=>b.receipt('lost')?.state==='retry');await x.stop();
  assert.ok(x.s.batch('lost'));assert.equal(b.receipt('lost').state,'retry');
  x.s.db.prepare("UPDATE archive_outbox SET state='running',next_at=0 WHERE snapshot_id='lost'").run();
  const next=new ArchiveBridge(x.s,{}, {...x.opts,launch:()=>spawn(process.execPath,['--input-type=module','-e',`import{createInterface}from'node:readline';console.log('{"state":"ready","protocol":1}');for await(const l of createInterface({input:process.stdin}))console.log(JSON.stringify({...JSON.parse(l),state:'published',added_captures:0,new_rows:0}));`],{windowsHide:true,stdio:['pipe','pipe','pipe']})});
  await until(()=>next.receipt('lost').state==='published');assert.equal(next.receipt('lost').result.added_captures,0);await next.close();
});
test('large export plan has no gaps/overlaps, reuses only exact windows and never queues a huge job',()=>{
  const s=new Store(':memory:');try{
    const p=fetchRequest(s,f).plan;assert.equal(p.parts.length,3);assert.equal(p.missing_windows,3);
    assert.deepEqual(p.parts.map(p=>[p.filters.start_date,p.filters.end_date]),[['2026-01-01','2026-01-31'],['2026-02-01','2026-03-03'],['2026-03-04','2026-04-01']]);
    capture(s,'part',p.parts[0].filters);const q=fetchRequest(s,f).plan;
    assert.equal(q.parts[0].snapshot_id,'part');assert.equal(q.missing_windows,2);
    const queue=new Queue(s,{},'');assert.throws(()=>queue.submit(f),e=>e.code==='EXPORT_WINDOW_TOO_LARGE');assert.equal(s.count('queued'),0);
    capture(s,'full');assert.equal(fetchRequest(s,f).saved.id,'full');assert.equal(queue.submit(f,60).id,'full');
    assert.equal(fetchRequest(s,{...f,max_age_minutes:0}).plan.missing_windows,3);
    assert.equal(fetchRequest(s,{...f,programs:['DIVI 1200 Walnut Ave']}).saved,undefined);
  }finally{s.close();}
});

test('reuse respects exact scope failures, pending work and explicit freshness',()=>{
  const s=new Store(':memory:');try{
    const a={...f,start_date:'2026-01-01',end_date:'2026-01-02'},b={...a,start_date:'2026-01-02'};
    capture(s,'source',a);s.save({id:'unrelated',filters:b,state:'failed'});
    assert.equal(fetchRequest(s,a).saved.id,'source');
    s.save({id:'pending',filters:a,state:'queued'});assert.ok(!fetchRequest(s,a).saved);
    s.save({id:'pending',filters:a,state:'failed'});assert.ok(!fetchRequest(s,a).saved);
    capture(s,'new',a);assert.equal(fetchRequest(s,a).saved.id,'new');
    assert.ok(!fetchRequest(s,{...a,max_age_minutes:0}).saved);
    for(const v of [-1,null,1441,'60'])assert.throws(()=>fetchRequest(s,{...a,max_age_minutes:v}));
  }finally{s.close();}
});
test('archive config must name every path fully: root- or drive-relative paths disable the archive, and a full config enables it',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-archive-paths-')),s=new Store(path.join(dir,'reports.sqlite'));
  t.after(async()=>{s.close();await rm(dir,{recursive:true,force:true});});
  const full={python:path.join(dir,'python.exe'),worker:path.join(dir,'worker.mjs'),root:path.join(dir,'root'),release:path.join(dir,'release')};
  for(const key of Object.keys(full))for(const bad of ['\\pcnx\\'+key,'C:'+key]){
    await writeFile(path.join(dir,'archive.json'),JSON.stringify({...full,[key]:bad}));
    assert.deepEqual((await openArchive(s,dir)).status(),{enabled:false,error:'invalid_archive_config'},`${key}=${bad}`);
  }
  await writeFile(path.join(dir,'archive.json'),JSON.stringify(full));
  const b=await openArchive(s,dir);assert.equal(b.status().enabled,true);await b.close();
});
