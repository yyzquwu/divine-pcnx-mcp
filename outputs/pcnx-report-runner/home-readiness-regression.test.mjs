import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Runner,ReportError,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {BrowserWorkers} from './browser-workers.mjs';

const delay=ms=>new Promise(r=>setTimeout(r,ms));
function home({slow=0}={}){
 const r=new Runner('unused'),p={context:()=>shadowFreeContext,evaluate:async()=>({home:true,logout:true,divine:true,clear:true}),url:()=>origin+'/#/home',isClosed:()=>false,
  locator:()=>({count:async()=>{await delay(slow);return 0;},innerText:async()=>{await delay(slow);return 'AVPM | DIVI | Synthetic';}}),
  getByRole:(_,o)=>({isVisible:async()=>{await delay(slow);return o.name==='What can I help you find?'||o.name==='Logout';}})};
 r.page=p;r.ctx={pages:()=>[p]};r.isAuthenticated=async()=>{await delay(slow);return true;};return r;
}
test('a valid Home with ordinary slow read responses is not a browser-review failure',async()=>{
 const r=home({slow:220});assert.equal(await r.reportReviewResolved(),true);
});
test('real dialogs, forms, authentication failures and extra pages remain blocked',async()=>{
 for(const kind of ['dialog','discard','authentication']){
  const r=home();
  if(kind==='dialog')r.page.locator=()=>({count:async()=>1});
  if(kind==='discard')r.page.getByRole=()=>({isVisible:async()=>true});
  if(kind==='authentication')r.isAuthenticated=async()=>false;
  assert.equal(await r.reportReviewResolved(),false,kind);
 }
});
test('worker startup rejects extra pages while review verifies every retained Home page',async()=>{
 const r=home(),p=r.page,q={...p};r.modalError=async()=>null;r.ctx.pages=()=>[p,q];
 const w=new BrowserWorkers(r);await assert.rejects(w.requireHome(r),e=>e.code==='WORKER_REVIEW_REQUIRED');
 let closed=false;r.close=async()=>{closed=true;p.isClosed=q.isClosed=()=>true;r.ctx.pages=()=>[];};w.keep('synthetic',r,'preserved');
 assert.equal(await w.reviewResolved(),true);assert.equal(closed,true);assert.equal(w.held.size,0);
});
test('a late unreviewed page or missing context retains the worker without closing it',async()=>{
 for(const kind of ['new_page','missing_context','changed_context']){
  const r=home(),p=r.page,pages=[p];r.ctx.pages=()=>pages;let closed=false;
  r.close=async()=>{closed=true;};
  if(kind==='missing_context')r.ctx=null;
  else r.workerTeardownHome=async()=>{if(kind==='new_page')pages.push({...p,url:()=>origin+'/#/form/PRIVATE_SYNTHETIC'});else r.ctx={pages:()=>[p]};return true;};
  const w=new BrowserWorkers(r);w.keep('synthetic',r,'preserved');
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed,false,kind);assert.equal(w.held.size,1,kind);
 }
});
test('review fences copied page inventories, unreadable contexts and newly held workers',async()=>{
 for(const kind of ['late_page','unreadable','new_worker']){
  const r=home(),pages=[r.page];r.ctx.pages=()=>pages;let closed=false;const w=new BrowserWorkers(r);w.keep('one',r,'preserved');r.close=async()=>{closed=true;};
  r.workerTeardownHome=async()=>{if(kind==='late_page')pages.push({...r.page});else if(kind==='unreadable')r.ctx.pages=()=>{throw Error('PRIVATE_SYNTHETIC');};else w.held.set('two',home());return true;};
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed,false,kind);assert.ok(w.held.has('one'),kind);
 }
});
test('an externally closed original and an unreadable inventory both require review',async()=>{
 const r=home(),w=new BrowserWorkers(r);w.keep('one',r,'preserved');
 r.page.isClosed=()=>true;r.ctx.pages=()=>[];let closed=false;r.close=async()=>{closed=true;};
 assert.equal(await w.reviewResolved(),false);assert.equal(closed,false);assert.equal(w.held.size,1);
 const live=home(),v=new BrowserWorkers(live);v.keep('live',live,'preserved');live.ctx.pages=()=>[];assert.equal(await v.reviewResolved(),false);assert.equal(v.held.size,1);
});
test('ownership, route and modal changes during authentication cannot pass',async()=>{
 for(const kind of ['context','page','route','dialog']){
  const r=home();r.isAuthenticated=async()=>{
   if(kind==='context')r.ctx={pages:()=>[r.page]};
   if(kind==='page')r.page={...r.page};
   if(kind==='route')r.page.url=()=>origin+'/#/form/SYNTHETIC';
   if(kind==='dialog')r.page.locator=()=>({count:async()=>1});
   return true;
  };
  assert.equal(await r.reportReviewResolved(),false,kind);
 }
});
test('unavailable reads time out and late completion cannot change the recorded verdict',async()=>{
 const r=home({slow:40});let release;
 r.isAuthenticated=()=>new Promise(ok=>{release=ok;});
 const t=performance.now();assert.equal(await r.reportReviewResolved({timeoutMs:150}),false);
 assert.ok(performance.now()-t<1000);assert.equal(r.homeCheck.state,'timed_out');
 release(true);await delay(150);assert.equal(r.homeCheck.state,'timed_out');
 assert.ok(!JSON.stringify(r.homeCheck).includes('SYNTHETIC'));
});
test('an event-loop delay cannot turn an expired proof into a valid Home',async()=>{
 const r=home();r.isAuthenticated=async()=>{const until=performance.now()+90;while(performance.now()<until){}return true;};
 assert.equal(await r.reportReviewResolved({timeoutMs:50}),false);
 assert.equal(r.homeCheck.state,'timed_out');assert.ok(r.homeCheck.duration_ms>=50);
 assert.equal(r.homeCheck.budget_ms,50);
});
test('an unrelated browser review must never be described as a report date warning',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-home-proof-'));
 const r={status:async()=>({state:'ready'}),run:async()=>{throw new ReportError('WORKER_REVIEW_REQUIRED','Synthetic browser ownership review.',409);},reportReviewResolved:async()=>true,close:async()=>{}};
 const app=await createServer({port:0,stateDir:dir,runner:r});t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const j=await app.queue.wait(app.queue.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'csv'}).id);
 assert.equal(j.code,'WORKER_REVIEW_REQUIRED');
 const s=await (await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();
 assert.equal(s.state,'report_review_required');assert.doesNotMatch(s.message,/date warning/i);assert.match(s.message,/browser|surface/i);
 const pending=app.queue.submit({report:'census',start_date:'2026-10-02',end_date:'2026-10-20',programs:['ALL'],format:'csv'});
 assert.doesNotMatch(pending.message,/date warning/i);assert.match(pending.message,/surface requires review/i);
});
