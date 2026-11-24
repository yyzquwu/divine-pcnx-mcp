import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp,rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Store,key } from './store.mjs';
import { Queue } from './queue.mjs';

const f={report:'census',start_date:'2000-01-01',end_date:'2026-10-14',programs:['Site B','Site A'],format:'csv'};
const reverse=v=>Object.fromEntries(Object.entries(v).reverse());
test('equivalent JSON field/program order deduplicates one durable job while scope and document order stay distinct',()=>{
  const s=new Store(':memory:'),q=new Queue(s,{},'synthetic');q.paused=true;
  try {
    const a=q.submit(f),b=q.submit({...reverse(f),programs:['Site A','Site B']});assert.equal(a.id,b.id);assert.equal(b.reused,true);assert.equal(s.count('queued'),1);
    assert.notEqual(q.submit({...f,end_date:'2026-10-13'}).id,a.id);assert.notEqual(key({...f,date_basis:'a'}),key({...f,date_basis:'b'}));
    const d={report:'patient-documents',action:'documents',programs:['ALL'],format:'json',index_snapshot_id:'synthetic',document_ids:['first','second']};assert.equal(key(d),key(reverse(d)));assert.notEqual(key(d),key({...d,document_ids:['second','first']}));
    assert.notEqual(key({...f,patid:'00123'}),key({...f,patid:'123'}));
  } finally {q.closing=true;s.close();}
});

test('legacy key migration preserves evidence JSON, rowids and lookups and is idempotent on reopen',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-keys-')),file=path.join(dir,'old.sqlite');t.after(async()=>{assert.equal(path.dirname(dir),path.resolve(tmpdir()));await rm(dir,{recursive:true,force:true});});
  let db=new DatabaseSync(file);db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY,k TEXT NOT NULL,state TEXT NOT NULL,d TEXT NOT NULL);CREATE TABLE batches(id TEXT PRIMARY KEY,report TEXT NOT NULL,k TEXT NOT NULL,at TEXT NOT NULL,d TEXT NOT NULL)');
  const filters={...f,programs:['ALL']},legacy=JSON.stringify(filters),at=new Date().toISOString(),j={id:'saved',filters,state:'complete',result:{snapshot_id:'saved'}},b={id:'saved',report:'census',filters,generated_at:at,sha256:'original hash'},p={id:'pending',filters:reverse(filters),state:'queued'};
  j.result=verifiedCatalogScopeFixture(b);
  db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(j.id,legacy,j.state,JSON.stringify(j));db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(p.id,JSON.stringify(p.filters),p.state,JSON.stringify(p));db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(b.id,b.report,legacy,at,JSON.stringify(b));db.close();
  let s=new Store(file);assert.equal(s.pending(filters).id,p.id);assert.deepEqual(s.job(j.id),j);assert.deepEqual(s.batch(b.id),b);assert.deepEqual(s.db.prepare('SELECT rowid,id FROM jobs ORDER BY rowid').all().map(r=>[r.rowid,r.id]),[[1,'saved'],[2,'pending']]);
  for(const table of ['jobs','batches'])for(const r of s.db.prepare(`SELECT k FROM ${table}`).all())assert.equal(r.k,key(filters));s.close();
  s=new Store(file);assert.equal(s.db.prepare('SELECT total_changes() n').get().n,0);assert.equal(s.pending(reverse(filters)).id,p.id);assert.equal(s.cached(filters,60).id,j.id);s.close();
});
