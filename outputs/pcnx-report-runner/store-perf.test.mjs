import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, key } from './store.mjs';
import { patientSnapshots } from './document-store.mjs';
import { provider } from './report.mjs';

const f = { report:'census',programs:['ALL'],start_date:'2000-01-01',end_date:'2026-09-30',format:'csv' };
const job = (id,filters=f,state='complete') => ({id,filters,state,message:id});
const batch = (id,filters=f,extra={}) => ({id,report:filters.report,filters,generated_at:new Date().toISOString(),sha256:'synthetic-source-hash',...extra});
const put = (s,b) => s.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(b.id,b.report,key(b.filters),b.generated_at,JSON.stringify(b));
const row = (s,b,seq,patid,site,status,loc='',end=null) => s.db.prepare('INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)').run(b,seq,patid,site,status,loc,end,JSON.stringify({patid,site,status,loc,end,seq}));
const hist = (s,b,seq,slot,extra={}) => {
  const e={patid:'00123',site:'Site A',status:'Active',seq,slot,name:'Synthetic medication',start_date:'2026-06-01',...extra};
  s.db.prepare('INSERT INTO history_entries VALUES (?,?,?,?,?,?,?)').run(b,seq,slot,e.patid,e.site,e.status,JSON.stringify(e));
};
const oldFresh = (s,b) => {
  const scope=v=>JSON.stringify([v.report,[...v.programs].sort(),v.date_basis||null]);
  const a=s.jobs().filter(j=>scope(j.filters)===scope(b.filters)).at(-1);
  return {...b,age_minutes:Math.round((Date.now()-Date.parse(b.generated_at))/60000),stale:Date.now()-Date.parse(b.generated_at)>86400000||!!(a&&['failed','waiting_sign_in'].includes(a.state)&&a.id!==b.id),last_refresh:a?{id:a.id,state:a.state,code:a.code,message:a.message}:null};
};
const memory = t => { const s=new Store(':memory:'); t.after(()=>s.close()); return s; };

test('CSV ingest saves the same row JSON for literal property names and empty cells',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-ingest-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const s=memory(t),name='census.csv',file=path.join(dir,name);
  const columns=['Patient ID','Program','__proto__','Patient Status','Site Admission Date','Date of Discharge','constructor','2','Note'];
  const cells=[['00123','Site A','literal','Active','9/1/2026','','ctor','two','comma, and "quotes"'],['00123','Site B','','Discharged','9/2/2026','9/3/2026','','','']];
  const line=row=>row.map(cell=>'"'+cell.replaceAll('"','""')+'"').join(',');
  await writeFile(file,['Census Report',line(columns),...cells.map(line)].join('\r\n'));
  await writeFile(file+'.json',JSON.stringify({...f,provider,records:cells.length,generated_at:new Date().toISOString()}));
  const j={...job('csv',f,'running'),result:{name,records:cells.length}};
  const b=await s.ingest(j,dir);
  const expected=cells.map(row=>Object.fromEntries(columns.map((key,i)=>[key,row[i]])));
  assert.deepEqual(b.columns,columns);
  assert.equal(b.unique_clients,1);
  assert.deepEqual(s.query('census',{snapshot_id:b.id}).rows,expected);
  assert.deepEqual(s.db.prepare('SELECT d FROM rows WHERE batch=? ORDER BY seq').all(b.id).map(r=>r.d),expected.map(row=>JSON.stringify(row)));
});

test('old database upgrades retain rows, source hashes, insertion order and legacy insert compatibility',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-store-')),file=path.join(dir,'old.sqlite');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY,k TEXT NOT NULL,state TEXT NOT NULL,d TEXT NOT NULL); CREATE TABLE batches (id TEXT PRIMARY KEY,report TEXT NOT NULL,k TEXT NOT NULL,at TEXT NOT NULL,d TEXT NOT NULL)');
  for(const j of [job('a',f,'queued'),job('b',f,'running'),job('c',f,'waiting_sign_in'),job('d')]) db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(j.id,key(j.filters),j.state,JSON.stringify(j));
  const b=batch('d'); db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(b.id,b.report,key(f),b.generated_at,JSON.stringify(b)); db.close();
  let s=new Store(file);
  try {
    assert.deepEqual(s.jobs().map(j=>j.id),['a','b','c','d']);
    assert.deepEqual(s.batch('d'),b);
    assert.deepEqual(s.jobs(['queued','running']).map(j=>j.id),['a','b']);
    assert.equal(s.first(['running','queued']).id,'a');
    assert.equal(s.count(['queued','waiting_sign_in']),2);
    assert.equal(s.count('complete'),1);
    assert.equal(s.count("queued') OR 1=1 --"),0);
    assert.deepEqual(s.jobs([]),[]); assert.equal(s.count([]),0); assert.equal(s.first([]),undefined);
    s.save({...s.job('a'),state:'complete'});
    assert.equal(s.first(['running','queued']).id,'b');
    assert.equal(s.pending({...f,programs:['ALL']}).id,'b');
    const j=job('e',f,'queued'); s.db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(j.id,key(f),j.state,JSON.stringify(j));
    assert.deepEqual(s.db.prepare('PRAGMA table_info(jobs)').all().map(c=>c.name),['id','k','state','d']);
    s.close(); s=new Store(file);
    assert.deepEqual(s.jobs().map(j=>j.id),['a','b','c','d','e']);
    assert.equal(s.batch('d').sha256,b.sha256);
    assert.equal(s.count('queued'),1);
  } finally { s.close(); }
});

test('indexed freshness matches prior source-scope behavior across dates, sites, formats and failed refreshes',t=>{
  const s=memory(t),at=Date.now(); t.mock.method(Date,'now',()=>at);
  const dx={...f,report:'diagnosis-history',date_basis:'diagnosis-date'};
  const bb=[batch('all'),batch('sites',{...f,programs:['Site B','Site A']}),batch('dx',dx),batch('entry',{...dx,date_basis:'diagnosis-entry'}),batch('old',f,{generated_at:new Date(at-86400001).toISOString()})];
  const jj=[job('all'),job('sites',{...f,programs:['Site A','Site B']}),job('other-site',{...f,programs:['Site A']},'failed'),job('dx',dx),job('other-basis',{...dx,date_basis:'diagnosis-entry'},'failed'),job('failed-date',{...f,start_date:'2025-01-01',end_date:'2025-01-31',format:'xlsx'},'failed'),job('waiting',{...f,programs:['Site B','Site A']},'waiting_sign_in'),job('retry',f,'running'),job('later',f,'complete')];
  for(const j of jj) { s.save(j); for(const b of bb) assert.deepEqual(s.fresh(b),oldFresh(s,b)); }
  s.save({...s.job('all'),state:'failed'}); // Updating an older job must not make it the latest attempt.
  for(const b of bb) assert.deepEqual(s.fresh(b),oldFresh(s,b));
  assert.equal(s.fresh(bb[0]).last_refresh.id,'later');
  assert.equal(s.fresh(bb[1]).stale,true);
  assert.equal(s.fresh(bb[2]).stale,false);
  const changed={...f,programs:['Site C']}; s.save({...s.job('later'),filters:changed,state:'queued'});
  assert.equal(s.pending(changed).id,'later'); assert.equal(s.pending(f).id,'retry');
  for(const b of bb) assert.deepEqual(s.fresh(b),oldFresh(s,b));
});

test('snapshots and cached refresh retain archived ordering, bounds, dedupe and latest ALL-sites selection',t=>{
  const s=memory(t),at=Date.now(); t.mock.method(Date,'now',()=>at);
  for(let i=0;i<102;i++) { const b=batch(`b${i}`,f,{generated_at:new Date(at-i*1000).toISOString()}); put(s,b);s.save(job(b.id)); }
  const sub=batch('subset',{...f,programs:['Site A']});put(s,sub);s.save(job(sub.id,sub.filters));
  const bb=s.snapshots();assert.equal(bb.length,100);assert.equal(bb[0].id,'subset');assert.equal(bb.at(-1).id,'b3');
  assert.equal(s.query('census').snapshot.id,'b101');
  assert.equal(s.query('census',{snapshot_id:'b0'}).snapshot.id,'b0');
  assert.equal(s.cached(f,60).id,'b101');
  s.save(job('pending',{...f,programs:['ALL']},'queued'));assert.equal(s.pending(f).id,'pending');
  s.save({...s.job('pending'),state:'failed'});assert.equal(s.cached(f,60),null);
  assert.equal(s.cached({...f,end_date:'2001-01-01'},60),null);
  assert.throws(()=>s.query('authorization-status',{snapshot_id:'b0'}),e=>e.code==='NO_SNAPSHOT');
});

test('filtered rows retain case-insensitive matching, inclusive dates, stable pages and distinct client counts',t=>{
  const s=memory(t),b=batch('auth',{...f,report:'authorization-status'});put(s,b);s.save(job(b.id,b.filters));
  row(s,b.id,2,'00234','Site B','Pending','OP','2026-10-01');
  row(s,b.id,0,'00123','Site A','Approved','OP','2026-09-30');
  row(s,b.id,1,'00123','Site A','Approved','IOP',null);
  assert.equal(s.query(b.report).unique_clients,2);
  const q=s.query(b.report,{site:' site a ',status:'approved',limit:1});
  assert.equal(q.records,2);assert.equal(q.unique_clients,1);assert.equal(q.rows[0].seq,0);assert.equal(q.next_offset,1);
  assert.equal(s.query(b.report,{site:'SITE A',status:'APPROVED',offset:1,limit:1}).rows[0].seq,1);
  assert.equal(s.query(b.report,{patid:'00123',level_of_care:'op',end_from:'2026-09-30',end_to:'2026-09-30'}).records,1);
  assert.equal(s.query(b.report,{end_to:'2026-09-30'}).records,1);
  assert.equal(s.query(b.report,{patid:'123'}).records,0);
});

test('history defaults require quality and ALL sites while archived rows retain medication slots and filters',t=>{
  const s=memory(t),mf={...f,report:'medication-history'};
  for(const b of [batch('verified',mf,{quality:{}}),batch('missing-quality',mf),batch('site-only',{...mf,programs:['Site A']},{quality:{}})]) {put(s,b);s.save(job(b.id,b.filters));}
  hist(s,'verified',1,1,{patid:'00456',name:'Different',start_date:null});hist(s,'verified',0,6,{name:null,unlisted_name:'Synthetic medication',route:null});hist(s,'verified',0,1,{route:'Oral'});
  const q=s.history(mf.report,{name:'synthetic MEDICATION',site:'site a',status:'active',limit:1});
  assert.equal(q.snapshot.id,'verified');assert.equal(q.records,2);assert.equal(q.unique_clients,1);assert.equal(q.source_rows,1);assert.equal(q.rows[0].slot,1);assert.equal(q.next_offset,1);
  assert.equal(s.history(mf.report,{snapshot_id:'verified',patid:'00123',offset:1,limit:1}).rows[0].slot,6);
  assert.equal(s.history(mf.report,{date_field:'start_date',date_from:'2026-06-01',date_to:'2026-06-01'}).records,2);
  assert.equal(s.history(mf.report,{route:'oral'}).records,1);
  assert.throws(()=>s.history(mf.report,{snapshot_id:'missing-quality'}),e=>e.code==='NO_SNAPSHOT');
  assert.equal(s.history(mf.report,{snapshot_id:'site-only'}).records,0);
});

test('document lookup indexes upgrade old jobs unchanged and serve patient paging after state updates',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-doc-index-')),file=path.join(dir,'old.sqlite');
 const filters={report:'patient-documents',action:'index',programs:['ALL']},jj=[
  {...job('old-index',filters),result:{identity:{patid:'123',source_patid:'000123'},sha256:'a'.repeat(64)}},
  {...job('pending',{...filters,action:'profile'},'queued'),result:{identity:{patid:'123'}}},
  {...job('other-report'),result:{identity:{patid:'123'}}}
 ],raw=jj.map(j=>JSON.stringify(j)),db=new DatabaseSync(file);
 db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY,k TEXT NOT NULL,state TEXT NOT NULL,d TEXT NOT NULL)');
 jj.forEach((j,i)=>db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(j.id,key(j.filters),j.state,raw[i]));db.close();
 const s=new Store(file);t.after(async()=>{s.close();await rm(dir,{recursive:true,force:true});});
 assert.deepEqual(s.db.prepare('SELECT d FROM jobs ORDER BY rowid').all().map(r=>r.d),raw);
 const plans=[],stmt=s.stmt.bind(s);t.mock.method(s,'stmt',sql=>{
  const p=stmt(sql);if(!sql.includes("json_extract(d,'$.result.identity.patid')=?"))return p;
  const run=(fn,args)=>{plans.push(s.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail).join(' '));return p[fn](...args);};
  return {get:(...args)=>run('get',args),all:(...args)=>run('all',args)};
 });
 assert.deepEqual(patientSnapshots(s,{patid:'000123'}).snapshots.map(j=>j.snapshot_id),['old-index']);
 assert.equal(patientSnapshots(s,{patid:'123',action:'index'}).records,1);
 assert.ok(plans.length>=4);for(const p of plans){assert.match(p,/USING INDEX jobs_patient_documents/);assert.doesNotMatch(p,/SCAN jobs|TEMP B-TREE/);}
 s.save({...jj[1],state:'complete'});assert.deepEqual(patientSnapshots(s,{patid:'123',limit:1}).snapshots.map(j=>j.snapshot_id),['pending']);
 s.save({...jj[1],state:'complete',result:{identity:{patid:'999'}}});assert.equal(patientSnapshots(s,{patid:'123'}).records,1);
 assert.equal(s.job('old-index').result.sha256,'a'.repeat(64));
});

test('calculation retention obeys LRU, bytes, expiry, failed calculation and mutation boundaries',t=>{
 const s=memory(t);s.cacheMaxEntries=2;s.cacheMaxBytes=500;s.cacheTtlMs=10;
 let at=Date.now(),calls=0;t.mock.method(Date,'now',()=>at);const get=id=>s.calculation(id,()=>({n:++calls}));
 assert.equal(get('a').n,1);assert.equal(get('b').n,2);assert.equal(get('a').n,1);get('c');assert.deepEqual([...s.calculations.keys()],['a','c']);assert.equal(get('b').n,4);
 at+=11;assert.equal(get('b').n,5);assert.equal(s.calculations.size,1);
 assert.equal(s.calculation('large',()=>({data:'x'.repeat(1000)})).data.length,1000);assert.equal(s.calculations.has('large'),false);assert.ok(s.calculationBytes<=s.cacheMaxBytes);
 assert.throws(()=>s.calculation('error',()=>{throw Error('no partial result');}));assert.equal(s.calculations.has('error'),false);
 assert.throws(()=>s.calculation('mutates',()=>{s.save(job('new'));return {ok:true};}),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.has('mutates'),false);
 s.cacheMaxBytes=20;get('x');assert.ok(s.calculationBytes<=20);assert.ok(s.calculations.size<=2);
});

test('filtered summaries reuse calculations without exposing mutable groups and reflect metadata and row changes',t=>{
 const s=memory(t),b=batch('b');put(s,b);row(s,'b',0,'001','Site A','Active');row(s,'b',1,'002','Site A','Active');
 let counts=0;const stmt=s.stmt.bind(s);t.mock.method(s,'stmt',sql=>{if(sql.startsWith('SELECT COUNT(*) records'))counts++;return stmt(sql);});
 const q=s.query('census',{snapshot_id:'b',site:'Site A',limit:1});assert.equal(counts,1);q.groups[0].records=99;
 s.save(job('failed',f,'failed'));const next=s.query('census',{snapshot_id:'b',site:'Site A',offset:1,limit:1});assert.equal(counts,1);assert.equal(next.records,2);assert.equal(next.groups[0].records,2);assert.equal(next.snapshot.stale,true);
 row(s,'b',2,'003','Site A','Active');assert.equal(s.query('census',{snapshot_id:'b',site:'Site A'}).records,3);assert.equal(counts,2);
 const med=batch('med',{...f,report:'medication-history'},{quality:{}});put(s,med);hist(s,'med',0,1);hist(s,'med',0,2);
 const opts={snapshot_id:'med',patid:'00123',limit:1};assert.equal(s.history('medication-history',opts).records,2);assert.equal(counts,3);assert.equal(s.history('medication-history',{...opts,offset:1}).rows[0].slot,2);assert.equal(counts,3);
 hist(s,'med',1,1);assert.equal(s.history('medication-history',opts).records,3);assert.equal(counts,4);
});

test('external-connection writes invalidate retained summaries even with unchanged source metadata',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-external-')),file=path.join(dir,'db.sqlite'),s=new Store(file);let external;
 t.after(async()=>{external?.close();s.close();await rm(dir,{recursive:true,force:true});});
 const b=batch('b');put(s,b);row(s,'b',0,'001','Site A','Active');assert.equal(s.query('census',{snapshot_id:'b'}).records,1);
 external=new DatabaseSync(file);external.prepare('DELETE FROM rows WHERE batch=?').run('b');assert.equal(s.query('census',{snapshot_id:'b'}).records,0);
});

test('owned read-only connections skip startup migrations and retain queries and cross-connection invalidation',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-read-only-')),file=path.join(dir,'db.sqlite'),writer=new Store(file);let reader;
 t.after(async()=>{reader?.close();writer.close();await rm(dir,{recursive:true,force:true});});
 const b=batch('b');put(writer,b);row(writer,'b',0,'001','Site A','Active');writer.db.exec('DELETE FROM store_migrations');
 reader=new Store(file,{readOnly:true});assert.equal(reader.query('census',{snapshot_id:'b'}).records,1);assert.equal(reader.db.prepare('SELECT COUNT(*) n FROM store_migrations').get().n,0);
 assert.equal(reader.db.prepare('SELECT total_changes() n').get().n,0);assert.throws(()=>reader.save(job('forbidden')));
 row(writer,'b',1,'002','Site A','Active');assert.equal(reader.query('census',{snapshot_id:'b'}).records,2);assert.equal(reader.db.prepare('SELECT total_changes() n').get().n,0);
});

test('a row revision between cached summary and page retrieval cannot return mixed counts and rows',t=>{
 const s=memory(t),b=batch('b');put(s,b);row(s,'b',0,'001','Site A','Active');assert.equal(s.query('census',{snapshot_id:'b'}).records,1);
 let changed=false;const calculation=s.calculation.bind(s);t.mock.method(s,'calculation',(id,calculate)=>{const v=calculation(id,calculate);if(!changed){changed=true;row(s,'b',1,'002','Site A','Active');}return v;});
 assert.throws(()=>s.query('census',{snapshot_id:'b'}),e=>e.code==='SOURCE_READ_FAILED');assert.equal(s.calculations.size,0);assert.equal(s.query('census',{snapshot_id:'b'}).records,2);
});

test('versioned migrations preserve evidence and archive retry state and do not rescan applied history',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-migrations-')),file=path.join(dir,'db.sqlite'),db=new DatabaseSync(file),rawKey=JSON.stringify({...f,programs:['Z','A']}),j=job('j'),b=batch('b');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY,k TEXT NOT NULL,state TEXT NOT NULL,d TEXT NOT NULL); CREATE TABLE batches (id TEXT PRIMARY KEY,report TEXT NOT NULL,k TEXT NOT NULL,at TEXT NOT NULL,d TEXT NOT NULL)');
 db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(j.id,rawKey,j.state,JSON.stringify(j));db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(b.id,b.report,rawKey,b.generated_at,JSON.stringify(b));db.close();
 let s=new Store(file);
 try {
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM store_migrations').get().n,2);assert.equal(s.db.prepare('SELECT k FROM jobs').get().k,key(JSON.parse(rawKey)));assert.deepEqual(s.job('j'),j);assert.deepEqual(s.batch('b'),b);
  assert.equal(s.db.prepare('SELECT state FROM archive_outbox WHERE snapshot_id=?').get('b').state,'pending');
  s.db.prepare('UPDATE archive_outbox SET state=?,attempts=?,next_at=?,receipt=? WHERE snapshot_id=?').run('retry',3,12345,'unchanged receipt','b');
  // This deliberately noncanonical raw key proves an applied migration is not rerun.
  s.db.prepare('UPDATE jobs SET k=? WHERE id=?').run(rawKey,'j');s.close();s=new Store(file);
  assert.equal(s.db.prepare('SELECT k FROM jobs').get().k,rawKey);assert.deepEqual({...s.db.prepare('SELECT state,attempts,next_at,receipt FROM archive_outbox WHERE snapshot_id=?').get('b')},{state:'retry',attempts:3,next_at:12345,receipt:'unchanged receipt'});
  s.save(j);assert.equal(s.db.prepare('SELECT k FROM jobs').get().k,key(f));put(s,batch('new'));assert.equal(s.db.prepare('SELECT state FROM archive_outbox WHERE snapshot_id=?').get('new').state,'pending');
 }finally{s.close();}
});

test('migration failure rolls back historical keys and applied markers together and retries safely',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-migration-failure-')),file=path.join(dir,'db.sqlite'),db=new DatabaseSync(file),rawKey=JSON.stringify({...f,programs:['Z','A']}),b=batch('b');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY,k TEXT NOT NULL,state TEXT NOT NULL,d TEXT NOT NULL); CREATE TABLE batches (id TEXT PRIMARY KEY,report TEXT NOT NULL,k TEXT NOT NULL,at TEXT NOT NULL,d TEXT NOT NULL)');
 db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run('j',rawKey,'queued',JSON.stringify(job('j')));// The stored key must make key() throw during the migration. Until DEFECT-STORE-02 (Dec 3 2026) programs:1 did that; a
 // non-array programs is now keyed as its own value, so the injected fault is an unsortable programs array.
 db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run('b',b.report,JSON.stringify({...f,programs:[{toString:''},{}]}),b.generated_at,JSON.stringify(b));db.close();
 assert.throws(()=>new Store(file));
 const check=new DatabaseSync(file);try{assert.equal(check.prepare('SELECT k FROM jobs').get().k,rawKey);assert.equal(check.prepare('SELECT COUNT(*) n FROM store_migrations').get().n,0);check.prepare('UPDATE batches SET k=?').run(rawKey);}finally{check.close();}
 const s=new Store(file);try{assert.equal(s.db.prepare('SELECT COUNT(*) n FROM store_migrations').get().n,2);assert.equal(s.db.prepare('SELECT k FROM jobs').get().k,key(JSON.parse(rawKey)));assert.equal(s.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n,1);}finally{s.close();}
});

test('filtered query plans use covering row indexes, stmt LRU retains hot queries, and snapshots deduplicate scope lookups',t=>{
 const s=memory(t),at=Date.now();t.mock.method(Date,'now',()=>at);
 const af={...f,report:'authorization-status'};
 const b=batch('auth',af);put(s,b);s.save(job(b.id,af));
 for(let i=0;i<50;i++)row(s,b.id,i,String(1000+i%10),i%2?'Site B':'Site A',i%3?'Pending':'Approved',i%2?'IOP':'OP',`2026-06-${String(i%28+1).padStart(2,'0')}`);
 const plan=(sql,...args)=>s.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail).join(' | ');
 assert.match(plan("SELECT d FROM rows WHERE batch=? AND patid=? COLLATE NOCASE AND patid!='' ORDER BY seq LIMIT ? OFFSET ?",b.id,'1001',10,0),/USING INDEX rows_patient_query/);
 assert.match(plan("SELECT site,status,COUNT(*),COUNT(DISTINCT patid) FROM rows WHERE batch=? AND patid=? COLLATE NOCASE AND patid!='' GROUP BY 1,2 ORDER BY 1,2",b.id,'1001'),/USING COVERING INDEX rows_patient_query/);
 assert.match(plan('SELECT COUNT(*),COUNT(DISTINCT patid) FROM rows WHERE batch=? AND end_date>=? AND end_date<=?',b.id,'2026-06-01','2026-06-15'),/USING COVERING INDEX rows_end_date_query/);
 assert.match(plan("SELECT COUNT(*),COUNT(DISTINCT patid) FROM rows WHERE batch=? AND loc=? COLLATE NOCASE AND loc!=''",b.id,'IOP'),/USING COVERING INDEX rows_loc_query/);
 const res=s.query('authorization-status',{level_of_care:'iop',end_from:'2026-06-01',end_to:'2026-06-15'});
 assert.ok(res.records>0&&res.rows.every(r=>r.loc==='IOP'&&r.end>='2026-06-01'&&r.end<='2026-06-15'));
 // LRU keeps a recently used statement while evicting the least recently used one.
 const hot='SELECT 1 AS hot';s.stmt(hot);
 for(let i=0;i<127;i++)s.stmt(`SELECT ${i+2} AS n`);
 s.stmt(hot);s.stmt('SELECT 999 AS extra');
 assert.equal(s.stmts.has(hot),true);assert.equal(s.stmts.has('SELECT 2 AS n'),false);
 // snapshots() deduplicates scope queries across batches with identical scopes while matching fresh().
 for(let i=0;i<10;i++){const id=`c${i}`;put(s,batch(id,f));s.save(job(id,f));}
 s.save(job('c-fail',f,'failed'));
 let scopeQueries=0;const orig=s.stmt.bind(s);t.mock.method(s,'stmt',sql=>{if(sql.includes('FROM jobs WHERE json_extract'))scopeQueries++;return orig(sql);});
 const list=s.snapshots();
 assert.equal(scopeQueries,2);
 for(const snap of list)assert.deepEqual(snap,oldFresh(s,s.batch(snap.id)));
});
