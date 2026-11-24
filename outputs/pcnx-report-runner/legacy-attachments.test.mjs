
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rename,truncate,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Store,key} from './store.mjs';
import {inspectCatalogFile,provider,programs} from './report.mjs';
import {startLegacyAttachmentValidation} from './legacy-attachments.mjs';
import {attachmentDateProof} from './catalog-evidence.mjs';
import {ArchiveBridge} from './archive-bridge.mjs';
import {maxCsvBytes} from './catalog-validation.mjs';

const site=programs[0];
const q=row=>row.map(cell=>'"'+String(cell).replaceAll('"','""')+'"').join(',');
const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:['ALL'],format:'csv'};
const columns=['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
function csv(count=1,{bad=false,offset=0}={}){
  const rows=Array.from({length:count},(_,i)=>[String(99000001+i+offset),site,'Active','10/2/2026','']);
  return Buffer.from([['Census Report'],['Provider Site Admission Dates: 10/01/2026 - 10/31/2026'],
    ...(bad?[['End Date (inclusive):','10/30/2026']]:[]),['Provider: '+provider],['Program(s): All'],columns,...rows].map(q).join('\r\n')+'\r\n');
}
async function fixture(t){
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-legacy-attachments-')),db=path.join(dir,'x.sqlite');
  let cleanup;
  t.after(async()=>{await cleanup?.();await rm(dir,{recursive:true,force:true});});
  return {dir,db,beforeCleanup(fn){cleanup=fn;}};
}
async function seed(store,dir,bytes,count=1){
  const id=randomUUID(),name=id+'.csv',file=path.join(dir,name),at=new Date().toISOString(),sha256=createHash('sha256').update(bytes).digest('hex');
  await writeFile(file,bytes);
  const batch={id,report:filters.report,filters,generated_at:at,columns,records:count,sha256,source_file:file};
  const job={id,filters,state:'complete',result:{snapshot_id:id,name,format:'csv',sha256}};
  store.stmt('INSERT INTO batches VALUES(?,?,?,?,?)').run(id,batch.report,key(filters),at,JSON.stringify(batch));
  store.save(job);
  return {id,file,batch,job};
}
async function sweep(store,verify){
  const task=startLegacyAttachmentValidation(store,{intervalMs:0,verify});
  try{return await task.initial;}finally{await task.close();}
}
async function assertNoReparse(store){
  let calls=0;
  assert.deepEqual(await sweep(store,()=>{calls++;return null;}),{checked:0,verified:0});
  assert.equal(calls,0);
}
function defer(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}

test('historical CSVs over 2 MiB become eligible from durable background evidence on every restart',async t=>{
  const {dir,db,beforeCleanup}=await fixture(t);
  const s=new Store(db);
  beforeCleanup(()=>{if(s.db.isOpen)s.close();});
  const bytes=csv(42000);
  assert.ok(bytes.length>2*1024*1024);
  const {id,file,batch,job}=await seed(s,dir,bytes,42000);
  const dispatch=Object.assign(Object.create(ArchiveBridge.prototype),{store:s});
  assert.equal(dispatch.nextEligibleCapture(),undefined);
  assert.equal(dispatch.receipt(id).result.error,'ATTACHMENT_DATE_VALIDATION_PENDING');
  let wakes=0;s.onCapture=()=>wakes++;
  assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
  assert.equal(s.savedScopeStatus(job).attachment_date_check,'pending');
  assert.equal(s.cached(filters,60),null);
  const first=await sweep(s);
  assert.deepEqual(first,{checked:1,verified:1});
  assert.equal(s.snapshotEligible(batch),true);
  assert.equal(s.cached(filters,60).id,id);
  assert.equal(s.snapshots()[0].id,id);
  assert.equal(s.stmt('SELECT version FROM legacy_attachment_checks WHERE batch=?').get(id).version,attachmentDateProof);
  assert.equal(s.stmt('SELECT state FROM archive_outbox WHERE snapshot_id=?').get(id).state,'pending');
  assert.equal(wakes,1);
  assert.equal(dispatch.nextEligibleCapture().snapshot_id,id);
  s.close();
  for(const readOnly of [true,false]){
    const reopened=new Store(db,{readOnly});
    try{
      assert.equal(reopened.snapshotEligible(batch),true);
      assert.equal(reopened.latest('census').id,id);
      assert.deepEqual(reopened.savedScopeStatus(reopened.job(id)),{});
      if(readOnly)continue;
      await assertNoReparse(reopened);
      await writeFile(file+'.json','{malformed sidecar');
      assert.equal(reopened.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
      assert.deepEqual(await sweep(reopened),{checked:1,verified:0});
      assert.equal(reopened.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
    }finally{reopened.close();}
  }
});

test('a file replaced during verification cannot acquire a receipt for different bytes',{timeout:20000},async t=>{
  const {dir,db,beforeCleanup}=await fixture(t),s=new Store(db);
  beforeCleanup(()=>s.close());
  const original=csv(),replacement=csv(1,{offset:1});
  assert.equal(original.length,replacement.length);
  const {id,file,batch}=await seed(s,dir,original);
  const read=defer(),finish=defer();
  const task=startLegacyAttachmentValidation(s,{intervalMs:0,verify:async(...args)=>{
    const checked=await inspectCatalogFile(...args);read.resolve();await finish.promise;return checked;
  }});
  try{
    await read.promise;
    const staged=path.join(dir,'replacement.csv');
    await writeFile(staged,replacement);await rename(staged,file);
    assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
    finish.resolve();
    assert.deepEqual(await task.initial,{checked:0,verified:0});
    assert.equal(s.stmt('SELECT 1 FROM legacy_attachment_checks WHERE batch=?').get(id),undefined);
  }finally{finish.resolve();await task.close();}
  assert.deepEqual(await sweep(s),{checked:1,verified:0});
  assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
  await assertNoReparse(s);
  await writeFile(file,original);
  assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
  assert.deepEqual(await sweep(s),{checked:1,verified:1});
  assert.equal(s.snapshotEligible(batch),true);
});

test('failed, missing, malformed and v6 viewer evidence stay unavailable',async t=>{
  const {dir,db,beforeCleanup}=await fixture(t);
  let s=new Store(db);
  beforeCleanup(()=>{if(s.db.isOpen)s.close();});
  const contradictory=await seed(s,dir,csv(1,{bad:true}));
  const missing=await seed(s,dir,csv());
  await rm(missing.file);
  const overLimit=await seed(s,dir,csv());
  await truncate(overLimit.file,maxCsvBytes+1);
  const badSidecar=await seed(s,dir,csv());
  await writeFile(badSidecar.file+'.json','{not JSON');
  const malformed=await seed(s,dir,csv());
  const badJob={...malformed.job,result:{...malformed.job.result,programs:'ALL'}};
  s.save(badJob);
  const old=await seed(s,dir,csv());
  const f={...filters,report:'progress-note-status'},v6='owned-report-export-v6-progress-note-period';
  s.save({...old.job,filters:f,result:{...old.job.result,date_scope_proof:v6}});
  const oldBatch={...old.batch,report:f.report,filters:f,date_scope_proof:v6};
  s.stmt('UPDATE batches SET report=?,k=?,d=? WHERE id=?').run(f.report,key(f),JSON.stringify(oldBatch),old.id);
  let attempts=0;
  assert.deepEqual(await sweep(s,async(...args)=>{attempts++;return inspectCatalogFile(...args);}),{checked:4,verified:0});
  assert.equal(attempts,2);
  s.close();s=new Store(db);
  try{
    await assertNoReparse(s);
    for(const {batch} of [contradictory,missing,overLimit,badSidecar,malformed])assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
    assert.equal(s.snapshotScopeIssue(oldBatch).code,'DATE_SCOPE_REVIEW_REQUIRED');
    assert.equal(s.latest('census'),undefined);
  }finally{s.close();}
});

test('interrupted verification resumes from the original bytes after restart',{timeout:20000},async t=>{
  const {dir,db,beforeCleanup}=await fixture(t);
  let s=new Store(db);
  beforeCleanup(()=>{if(s.db.isOpen)s.close();});
  const {id,batch}=await seed(s,dir,csv());
  const read=defer();
  const task=startLegacyAttachmentValidation(s,{intervalMs:0,verify:async(file,filters,spec,scope,{signal})=>{
    read.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return null;
  }});
  await read.promise;
  await task.close();
  assert.equal(s.stmt('SELECT 1 FROM legacy_attachment_checks WHERE batch=?').get(id),undefined);
  s.close();s=new Store(db);
  assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
  assert.deepEqual(await sweep(s),{checked:1,verified:1});
  assert.equal(s.snapshotEligible(batch),true);
});
