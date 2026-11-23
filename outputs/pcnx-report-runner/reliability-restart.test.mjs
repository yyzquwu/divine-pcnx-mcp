import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from './store.mjs';
import {Queue,requeueable} from './queue.mjs';

const census={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const running=(filters,extra={})=>({id:randomUUID(),filters,state:'running',priority:'interactive',attempts:1,created_at:new Date().toISOString(),...extra});

// Restart = close the store and open the Queue again on the same file, as server startup does.
async function restart(file,fn){const s=new Store(file);try{const q=new Queue(s,{},'unused');return fn(s,q);}finally{s.close();}}

test('a read-only job running at restart is re-queued once, then marked INTERRUPTED on the second restart',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-restart-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reports.sqlite'),j=running(census);
  await restart(file,(s)=>{s.save(j);});

  await restart(file,(s,q)=>{
    const after=s.job(j.id);
    assert.equal(after.state,'queued');assert.equal(after.requeues,1);assert.equal(after.code,undefined);assert.equal(after.attempts,1);
    assert.match(after.message,/re-queued once/);
    assert.equal(q.paused,false);
    // Simulate the re-queued attempt starting and the service stopping again while it runs.
    s.save({...after,state:'running'});
  });

  await restart(file,(s)=>{
    const after=s.job(j.id);
    assert.equal(after.state,'failed');assert.equal(after.code,'INTERRUPTED');assert.equal(after.requeues,1);
    assert.match(after.message,/Request a refresh to retry/);assert.ok(after.finished_at);
  });
});

test('report discovery and catalog exports are requeued; a job type that is not known read-only is INTERRUPTED immediately',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-restart-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reports.sqlite');
  const discovery=running({report:'report-discovery',target:'medication-history',programs:['ALL'],format:'json'});
  const unknown=running({report:'some-future-write-report',programs:['ALL'],format:'json'});
  await restart(file,s=>{for(const j of [discovery,unknown])s.save(j);});
  await restart(file,s=>{
    assert.equal(s.job(discovery.id).state,'queued');assert.equal(s.job(discovery.id).requeues,1);
    assert.equal(s.job(unknown.id).state,'failed');assert.equal(s.job(unknown.id).code,'INTERRUPTED');assert.equal(s.job(unknown.id).requeues,undefined);
  });
});

test('an interrupted historical inquiry is never requeued, because its execution clicks Process Request',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-restart-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reports.sqlite');
  const inquiry=running({report:'historical-eligibility',patid:'00123',month:'2026-07',start_date:'2026-07-01',end_date:'2026-07-31',programs:['ALL'],format:'json'});
  await restart(file,s=>{s.save(inquiry);});
  assert.equal(requeueable(inquiry),false);
  await restart(file,s=>{
    const after=s.job(inquiry.id);
    assert.equal(after.state,'failed');assert.equal(after.code,'INTERRUPTED');assert.equal(after.requeues,undefined);
    assert.equal(s.count(['queued']),0);
  });
});

test('an interrupted patient-document job is never requeued: its batch captures do not dedupe and would be repeated',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-restart-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reports.sqlite');
  const documents=running({report:'patient-documents',action:'documents',index_snapshot_id:randomUUID(),document_ids:['x'],programs:['ALL'],format:'json'});
  await restart(file,s=>{s.save(documents);});
  assert.equal(requeueable(documents),false);
  await restart(file,s=>{assert.equal(s.job(documents.id).state,'failed');assert.equal(s.job(documents.id).code,'INTERRUPTED');});
});

test('the re-queue rule itself: read-only jobs with no prior re-queue are eligible; any other is not',()=>{
  assert.equal(requeueable(running(census)),true);
  assert.equal(requeueable(running(census,{requeues:1})),false);
  assert.equal(requeueable(running({report:'report-discovery',target:'medication-history',programs:['ALL'],format:'json'})),true);
  assert.equal(requeueable(running({report:'unknown-report',programs:['ALL']})),false);
  assert.equal(requeueable(running({report:'historical-eligibility',patid:'00123',month:'2026-07',programs:['ALL']})),false);
  assert.equal(requeueable(running({report:'patient-documents',action:'lookup',query:'SYNTHETIC',programs:['ALL']})),false);
  assert.equal(requeueable({}),false);
});

test('a re-queued job keeps its waiting-for-sign-in and hold state out of the restart path',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-restart-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'reports.sqlite'),waiting={id:randomUUID(),filters:census,state:'waiting_sign_in',priority:'interactive',attempts:1,created_at:new Date().toISOString(),code:'SIGN_IN_REQUIRED',hold_since:new Date().toISOString()};
  await restart(file,s=>{s.save(waiting);s.save(running({...census,start_date:'2026-09-01'}));});
  await restart(file,(s,q)=>{
    assert.equal(q.paused,true);assert.equal(s.job(waiting.id).state,'waiting_sign_in');
    assert.equal(s.job(waiting.id).hold_since,waiting.hold_since);
  });
});
