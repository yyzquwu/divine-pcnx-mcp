import './test-routing-exemption.mjs';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {catalogBrowser,fixture,csv,filters} from './catalog-browser.fixture.mjs';
import {catalogCaptureProof} from './catalog-evidence.mjs';
import {origin,provider} from './report.mjs';
import {originalViewerPages,reportViewerCurrent} from './report-viewer-proof.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';

const scoped=(year=2026,program='All')=>csv.replace('\r\n',
  `\r\n"Date Range: 10/01/${year} - 10/02/${year}","Provider: ${provider}","Program(s): ${program}"\r\n`)
  .replace('10/01/2026","Final',`10/01/${year}","Final`);

const queue=(t,r)=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  return {store,q:new Queue(store,r,r.dir)};
};
const files=r=>readdir(r.dir);
const outbox=store=>store.db.prepare('SELECT COUNT(*) n FROM archive_outbox').get().n;
const oldScript="<script>const previous=setInterval(()=>{if(window.oldReady){clearInterval(previous);location.href='/download?previous';}},20)</script>";
let browser;
const runFixture=async(t,options={})=>fixture(t,{browser:await (browser??=catalogBrowser()),...options});
after(async()=>{if(browser)await (await browser).close();});

test('catalog accepts an owned current attachment through the normal queue', {timeout:180000}, async t=>{
  for(const name of ['inline','native submit','named','listener','delegated','blank'])await t.test(name,async t=>{
    const source=['listener','delegated','blank'].includes(name)?scoped():csv;
    const {r,ctx}=await runFixture(t,{processMode:name==='native submit'?'inline':name,nativeSubmit:name==='native submit',download:()=>source});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    assert.equal(job.state,'complete',JSON.stringify(job.report_failure));
    assert.equal(job.result.records,1);
    const file=path.join(r.dir,job.result.name);
    assert.equal(await readFile(file,'utf8'),source);
    assert.equal(JSON.parse(await readFile(file+'.json','utf8')).catalog_capture.proof,catalogCaptureProof);
    assert.deepEqual(store.snapshots().map(s=>s.id),[job.id]);
    assert.equal(originalViewerPages(r,ctx).size,0);
    assert.equal(r.page.url(),origin+'/#/home');
  });
});

test('catalog keeps ambiguous or mismatched results out of the archive and holds the original', {timeout:180000}, async t=>{
  for(const [name,options,reason,requestCount] of [
    ['delayed previous attachment after no-op OK',
      {okAction:'window.oldReady=true',controlScript:oldScript,download:()=>scoped(2025)},'download_origin_unverified',1],
    ['old report navigates the new blank viewer',
      {processMode:'stale-blank',heading:u=>'<p>Date Range: 10/01/'+(u.search?2025:2026)+' - 10/02/'+(u.search?2025:2026)+'</p>'},
      'catalog_result_mismatch',0],
    ['current heading with a previous-year qualifying CSV',
      {download:()=>scoped(2025)},'catalog_result_mismatch',1],
    ['blank viewer without scope in the attachment',
      {processMode:'blank'},'catalog_result_scope_unverified',1],
    ['blank viewer with conflicting programs',
      {processMode:'blank',download:()=>scoped(2026,'Previous Program')},'catalog_result_scope_unverified',1],
    ['failed download', {attachment:route=>route.abort()},'download_origin_unverified',1]
  ])await t.test(name,async t=>{
    const {r,ctx}=await runFixture(t,options);
    let requested=0;
    ctx.on('request',req=>{if(new URL(req.url()).pathname==='/download')requested++;});
    const late=name.startsWith('delayed');
    const oldRequest=late?ctx.waitForEvent('request',{predicate:req=>req.url().endsWith('/download?previous'),timeout:15000}):null;
    oldRequest?.catch(()=>{});
    const {q,store}=queue(t,r);
    const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
    await oldRequest;
    assert.equal(job.state,'failed');
    assert.equal(job.report_failure?.review_reason,reason);
    assert.equal(job.result,undefined);
    assert.equal(job.download_url,undefined);
    assert.equal(requested,requestCount);
    assert.deepEqual(store.snapshots(),[]);
    assert.equal(outbox(store),0);
    assert.deepEqual(await files(r),[]);
    assert.equal(q.paused,true);
    assert.equal(r.page.url(),origin+'/#/form/report');
    const [viewer]=originalViewerPages(r,ctx);
    assert.ok(viewer&&!viewer.isClosed());
    assert.equal(await viewer.opener(),r.page);
    assert.equal(reportViewerCurrent(viewer),false);
  });
});

test('interrupting the current catalog attempt before admission saves no file or snapshot', {timeout:20000}, async t=>{
  const {r}=await runFixture(t);
  const {q,store}=queue(t,r),run=r.run.bind(r);
  r.run=(filters,id,update,options)=>run(filters,id,(message,metrics)=>{
    update(message,metrics);
    if(message==='Receiving report file')q.interruptActive();
  },options);
  const job=await q.wait(q.submit(filters).id,{timeoutMs:15000});
  assert.equal(job.state,'failed');
  assert.equal(job.code,'INTERRUPTED');
  assert.equal(job.result,undefined);
  assert.deepEqual(await files(r),[]);
  assert.deepEqual(store.snapshots(),[]);
  assert.equal(outbox(store),0);
});
