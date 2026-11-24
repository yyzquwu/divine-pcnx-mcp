import { verifiedCatalogScopeFixture } from './patient-scope.fixture.mjs';
import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from './server.mjs';
import {Runner,ReportError,origin} from './report.mjs';
import {key} from './store.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {sourceReadiness} from './source-readiness.mjs';
import {sourceSet} from './source-set.mjs';
const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
test('manual report review persists across restart without false MFA, unbounded status reads or premature Connect/resume',async t=>{
 const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-test-'));let runs=0,reads=0,connects=0,resolved=false,blockedStatus=false;
 const runner={page:{isClosed:()=>false},status:async()=>{reads++;if(blockedStatus)return new Promise(()=>{});return {state:'ready'};},run:async()=>{runs++;if(runs===1)throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review the owned report date warning.',409);return {synthetic:true};},connect:async()=>{connects++;return {state:'ready'};},reportReviewResolved:async()=>resolved,close:async()=>{}};
 let app=await createServer({port:0,stateDir,runner});t.after(()=>app.close());t.after(()=>rm(stateDir,{recursive:true,force:true}));const req=async(url,body)=>{const r=await fetch(app.base+url,{headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};};
 const failed=await app.queue.wait(app.queue.submit(filters).id);assert.equal(failed.code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(failed.attempts,1);assert.equal(app.queue.pauseReason,'report_review');assert.equal(app.store.queueReview(),true);assert.throws(()=>app.queue.resume(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');
 const queued=app.queue.submit({...filters,start_date:'2026-10-02'});assert.match(queued.message,/warning requires review/);assert.doesNotMatch(queued.message,/sign.in/i);await app.queue.pump();assert.equal(runs,1);
 // Source metadata retains saved evidence while exposing the review hold.
 const csv={...filters,format:'csv'},id='synthetic-saved',b={id,report:csv.report,filters:csv,records:0,empty:true,generated_at:new Date().toISOString(),sha256:'a'.repeat(64)};app.store.save({id,filters:csv,state:'complete',result:verifiedCatalogScopeFixture(b)});app.store.stmt('INSERT INTO batches VALUES (?,?,?,?,?)').run(id,csv.report,key(csv),b.generated_at,JSON.stringify(b));
 const {format,...request}=csv;for(const result of [sourceReadiness(app.store,{requests:[request]}),sourceSet(app.store,{requests:[request]})]){assert.equal(result.queue_waiting_sign_in,false);assert.equal(result.queue_waiting_report_review,true);assert.equal(result.ready,false);const window=(result.requests||result.windows)[0];assert.equal(window.state,'review_required');assert.equal(window.recommended_action,'review');assert.equal(window.source.snapshot_id,id);}
 blockedStatus=true;const before=reads,health=await req('/api/health'),status=await req('/api/status');assert.equal(health.data.paused_for_sign_in,false);assert.equal(health.data.paused_for_report_review,true);assert.equal(status.data.state,'report_review_required');assert.equal(status.data.paused_for_sign_in,false);assert.equal(status.data.paused_for_report_review,true);assert.equal(reads,before);assert.doesNotMatch(status.data.message,/Signed in|sign.in/i);
 runner.reportReviewStatus=async()=>({form_return_visible:true,home_verified:false,read_state:'complete'});assert.deepEqual((await req('/api/status')).data.report_review_surface,{form_return_visible:true,home_verified:false,read_state:'complete'});assert.equal(app.store.queueReview(),true);assert.equal(connects,0);assert.equal(runs,1);assert.equal(reads,before);
 assert.equal((await req('/api/session/open',{interactive:false})).status,409);assert.equal(connects,0);assert.equal(runs,1);
 await app.close();app=await createServer({port:0,stateDir,runner});assert.equal(app.queue.paused,true);assert.equal(app.queue.pauseReason,'report_review');assert.equal((await req('/api/status')).data.state,'report_review_required');assert.equal(reads,before);await app.queue.pump();assert.equal(runs,1);
 let enter,release;const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});runner.reportReviewResolved=async()=>{enter();await gate;return resolved;};const first=req('/api/session/open',{interactive:false});await entered;
 assert.equal((await req('/api/session/open',{interactive:false})).data.code,'BUSY');assert.equal((await req('/api/service/stop',{})).data.code,'BUSY');assert.equal(connects,0);release();assert.equal((await first).data.code,'REPORT_DATE_REVIEW_REQUIRED');runner.reportReviewResolved=async()=>resolved;
 resolved=true;blockedStatus=false;assert.equal((await req('/api/session/open',{interactive:false})).status,200);assert.equal(connects,1);assert.equal((await app.queue.wait(queued.id)).state,'complete');assert.equal(runs,2);assert.equal(app.store.queueReview(),false);assert.equal(app.queue.pauseReason,null);assert.equal((await req('/api/status')).data.paused_for_report_review,false);
});

test('review status reports current fixed surface and Home proof without navigation or exposing source text',async()=>{
 const r=new Runner('unused');let route=origin+'/#/form/PRIVATE_TOKEN',home=false;
 r.page={url:()=>route,isClosed:()=>false,getByRole:(_,o)=>({isVisible:async()=>['Logout','Form Return'].includes(o.name)}),locator:s=>({count:async()=>s.startsWith('[role')?1:0,isVisible:async()=>false})};r.reportReviewResolved=async()=>home;
 let s=await r.reportReviewStatus();assert.equal(s.form_return_visible,true);assert.equal(s.home_verified,false);assert.equal(s.route_class,'form');assert.ok(!JSON.stringify(s).includes('PRIVATE_TOKEN'));
 route=origin+'/#/home';home=true;s=await r.reportReviewStatus();assert.equal(s.home_verified,true);assert.equal(s.route_class,'home');
 r.page.getByRole=()=>({isVisible:()=>new Promise(()=>{})});const at=performance.now();s=await r.reportReviewStatus();assert.equal(s.read_state,'timed_out');assert.ok(performance.now()-at<1500);
});
test('a failed durable hold write keeps the queue paused in memory and does not retry the report',async t=>{
 const s=new Store(':memory:');let runs=0;const stmt=s.stmt.bind(s);s.stmt=sql=>sql.startsWith('INSERT OR IGNORE INTO queue_review_hold')?{run:()=>{throw Error('SYNTHETIC_STORAGE_FAILURE');}}:stmt(sql);
 const q=new Queue(s,{status:async()=>({state:'ready'}),run:async()=>{runs++;throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review required',409);}},'unused');t.after(()=>{q.closing=true;s.close();});
 const j=await q.wait(q.submit(filters).id);assert.equal(j.state,'failed');assert.equal(j.code,'REPORT_DATE_REVIEW_REQUIRED');assert.equal(q.paused,true);assert.equal(q.pauseReason,'report_review');assert.equal(s.queueReview(),true);assert.match(j.message,/could not be saved/);q.submit({...filters,start_date:'2026-10-02'});await q.pump();assert.equal(runs,1);
});
test('review resolution requires exact authenticated Home without dialogs/forms and bounds unavailable reads',async()=>{
 const r=new Runner('unused');let route=origin+'/#/form/report',modal=0,discard=false,auth=true,reads=0;const p={context:()=>shadowFreeContext,url:()=>route,isClosed:()=>false,locator:()=>({count:async()=>{reads++;return modal;}}),getByRole:()=>({isVisible:async()=>discard}),evaluate:async(_,args)=>({home:route===args.href,logout:auth,divine:auth,clear:!modal&&!discard})};Object.assign(r,{page:p,isAuthenticated:async()=>auth});
 r.ctx={pages:()=>[p]};assert.equal(await r.reportReviewResolved(),false);assert.equal(reads,0);route=origin+'/#/home';assert.equal(await r.reportReviewResolved(),true);modal=1;assert.equal(await r.reportReviewResolved(),false);modal=0;discard=true;assert.equal(await r.reportReviewResolved(),false);discard=false;auth=false;assert.equal(await r.reportReviewResolved(),false);
 p.locator=()=>({count:()=>new Promise(()=>{})});const start=performance.now();assert.equal(await r.reportReviewResolved({timeoutMs:500}),false);assert.ok(performance.now()-start<1500);
});
