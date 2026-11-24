
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rename,truncate,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Store,key} from './store.mjs';
import {inspectCatalogFile,provider,programs} from './report.mjs';
import {attachmentIdentity,startLegacyAttachmentValidation} from './legacy-attachments.mjs';
import {attachmentDateProof,attachmentDatePending,attachmentDateIssue,attachmentDateExhausted} from './catalog-evidence.mjs';
import {ArchiveBridge} from './archive-bridge.mjs';
import {csvUnavailable,maxCsvBytes} from './catalog-validation.mjs';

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
async function sweep(store,verify,clock){
  const task=startLegacyAttachmentValidation(store,{intervalMs:0,verify,clock});
  try{return await task.initial;}finally{await task.close();}
}
async function assertNoReparse(store){
  let calls=0;
  assert.deepEqual(await sweep(store,()=>{calls++;return null;}),{checked:0,verified:0});
  assert.equal(calls,0);
}
function defer(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
const checkReceipt=(store,id)=>store.stmt('SELECT * FROM legacy_attachment_checks WHERE batch=?').get(id);
const dispatchFor=store=>Object.assign(Object.create(ArchiveBridge.prototype),{store});
function assertHeld(dispatch,id,issue){
  const receipt=dispatch.receipt(id);
  assert.equal(receipt.state,'held');
  assert.equal(receipt.result.error,issue.code);
  assert.equal(receipt.attempts,0);
}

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
  assertHeld(dispatchFor(s),id,attachmentDateIssue);
  await writeFile(file,original);
  assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_VALIDATION_PENDING');
  assert.deepEqual(await sweep(s),{checked:1,verified:1});
  assert.equal(s.snapshotEligible(batch),true);
});

test('a transient worker failure retries after durable backoff and synchronizes the archive hold',async t=>{
  const {dir,db,beforeCleanup}=await fixture(t);
  let s=new Store(db),time=Date.now(),calls=0;
  beforeCleanup(()=>{if(s.db.isOpen)s.close();});
  const clock=()=>time;
  const {id,file,batch}=await seed(s,dir,csv());
  const {candidate}=s.legacyAttachmentPage(Number.MAX_SAFE_INTEGER)[0];
  s.stmt(`INSERT INTO legacy_attachment_checks(batch,version,binding,file_identity,verified) VALUES (?,?,?,?,1)`
  ).run(id,'catalog-attachment-dates-v3',candidate.binding,attachmentIdentity(file));
  const verify=async(...args)=>{
    if(++calls===1)throw csvUnavailable();
    return inspectCatalogFile(...args);
  };
  assert.equal(s.snapshotScopeIssue(batch),attachmentDatePending);
  assert.deepEqual(await sweep(s,verify,clock),{checked:1,verified:0});
  assertHeld(dispatchFor(s),id,attachmentDatePending);
  const {retry_count,retry_at,version}=checkReceipt(s,id);
  assert.equal(retry_count,1);
  assert.equal(retry_at,time+30000);
  assert.equal(version,attachmentDateProof);
  s.close();s=new Store(db);
  assert.deepEqual(await sweep(s,verify,clock),{checked:0,verified:0});
  assert.equal(calls,1);
  assertHeld(dispatchFor(s),id,attachmentDatePending);
  time=retry_at;
  assert.deepEqual(await sweep(s,verify,clock),{checked:1,verified:1});
  assert.equal(checkReceipt(s,id).retry_count,0);
  assert.equal(s.cached(filters,60).id,id);
  assert.equal(dispatchFor(s).nextEligibleCapture().snapshot_id,id);
  await assertNoReparse(s);
});

test('retry exhaustion is distinct from an invalid source and replacement starts a new check',async t=>{
  const {dir,db,beforeCleanup}=await fixture(t),s=new Store(db);
  beforeCleanup(()=>s.close());
  const original=csv(),{id,file,batch}=await seed(s,dir,original);
  let time=Date.now(),calls=0;
  const fail=async()=>{calls++;throw csvUnavailable();};
  const clock=()=>time;
  for(let attempt=1;attempt<=5;attempt++){
    assert.deepEqual(await sweep(s,fail,clock),{checked:1,verified:0});
    const {retry_count,retry_at}=checkReceipt(s,id);
    assert.equal(retry_count,attempt);
    assert.equal(retry_at,attempt===5?0:time+30000*2**(attempt-1));
    time=retry_at||time;
  }
  assert.equal(s.snapshotScopeIssue(batch),attachmentDateExhausted);
  assertHeld(dispatchFor(s),id,attachmentDateExhausted);
  await assertNoReparse(s);
  assert.equal(calls,5);
  const replacement=path.join(dir,'restored.csv');
  await writeFile(replacement,original);await rename(replacement,file);
  assert.equal(s.snapshotScopeIssue(batch),attachmentDatePending);
  assert.deepEqual(await sweep(s,undefined,clock),{checked:1,verified:1});
  assert.equal(dispatchFor(s).nextEligibleCapture().snapshot_id,id);
});

test('a racing transient result cannot replace a committed verification or reopen a sent capture',{timeout:20000},async t=>{
  const {dir,db,beforeCleanup}=await fixture(t),s=new Store(db),other=new Store(db);
  beforeCleanup(()=>{s.close();other.close();});
  const {id,batch}=await seed(s,dir,csv()),entered=defer(),finish=defer();
  const first=startLegacyAttachmentValidation(s,{intervalMs:0,verify:async()=>{
    entered.resolve();await finish.promise;throw csvUnavailable();
  }});
  try{
    await entered.promise;
    assert.deepEqual(await sweep(other),{checked:1,verified:1});
    assert.equal(dispatchFor(other).nextEligibleCapture().snapshot_id,id);
    other.stmt("UPDATE archive_outbox SET state='published',attempts=1 WHERE snapshot_id=?").run(id);
    finish.resolve();
    assert.deepEqual(await first.initial,{checked:0,verified:0});
    assert.equal(checkReceipt(s,id).verified,1);
    assert.equal(s.snapshotEligible(batch),true);
    assert.equal(dispatchFor(s).receipt(id).state,'published');
    assert.equal(dispatchFor(s).nextEligibleCapture(),undefined);
  }finally{finish.resolve();await first.close();}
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
  const fixedLimit=await seed(s,dir,csv());
  const malformed=await seed(s,dir,csv());
  const badJob={...malformed.job,result:{...malformed.job.result,programs:'ALL'}};
  s.save(badJob);
  const old=await seed(s,dir,csv());
  const f={...filters,report:'progress-note-status'},v6='owned-report-export-v6-progress-note-period';
  s.save({...old.job,filters:f,result:{...old.job.result,date_scope_proof:v6}});
  const oldBatch={...old.batch,report:f.report,filters:f,date_scope_proof:v6};
  s.stmt('UPDATE batches SET report=?,k=?,d=? WHERE id=?').run(f.report,key(f),JSON.stringify(oldBatch),old.id);
  let attempts=0;
  assert.deepEqual(await sweep(s,async(...args)=>{
    attempts++;
    if(args[0]===fixedLimit.file)throw csvUnavailable({retryable:false});
    return inspectCatalogFile(...args);
  }),{checked:5,verified:0});
  assert.equal(attempts,3);
  assert.equal(checkReceipt(s,fixedLimit.id).retry_count,0);
  s.stmt("UPDATE archive_outbox SET receipt=? WHERE snapshot_id=?").run(
    JSON.stringify({state:'held',error:attachmentDatePending.code}),contradictory.id);
  s.close();s=new Store(db);
  try{
    await assertNoReparse(s);
    for(const {batch} of [contradictory,missing,overLimit,badSidecar,fixedLimit,malformed])assert.equal(s.snapshotScopeIssue(batch).code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
    assert.equal(s.snapshotScopeIssue(oldBatch).code,'DATE_SCOPE_REVIEW_REQUIRED');
    assert.equal(s.latest('census'),undefined);
    let launches=0;
    const archive=new ArchiveBridge(s,{}, {launch:()=>{launches++;throw new Error('Unexpected dispatch');}});
    try{
      assertHeld(archive,contradictory.id,attachmentDateIssue);
      assert.equal(launches,0);
    }finally{await archive.close();}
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
