import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Runner,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function fixture(n=2){
 const r=new Runner('unused'),s={url:origin+'/#/home',logout:true,provider:true,enterprise:false,discard:false,modal:0,reads:0,actions:0},pages=[];
 const page=()=>({context:()=>shadowFreeContext,isClosed:()=>false,url:()=>s.url,locator:sel=>({count:async()=>s.modal,innerText:async()=>{s.reads++;await s.onRead?.();return s.provider?'AVPM | DIVI | Synthetic provider':'AVPM | OTHER | Other provider';}}),getByRole:(_,o)=>({isVisible:async()=>o.name==='Logout'?s.logout:o.name==='Discard'?s.discard:o.name==='Login with Enterprise Credentials'?s.enterprise:false}),evaluate:async()=>({home:s.url===origin+'/#/home',logout:s.logout,divine:s.provider,clear:!s.modal&&!s.discard&&!s.enterprise}),reload:()=>{s.actions++;throw Error('No reload');},goto:()=>{s.actions++;throw Error('No navigation');}});
 for(let i=0;i<n;i++)pages.push(page());
 r.page=pages[0];r.ctx={pages:()=>pages};r.taskAuthInvalid={context:r.ctx,anchor:r.page};r.passwordSubmission={sentinel:true};r.taskSeed={sentinel:true};r.authPending=true;
 let closed=0;r.close=async()=>{closed++;for(const p of pages)p.isClosed=()=>true;r.ctx.pages=()=>[];};
 const w=new BrowserWorkers(r);w.keep('synthetic',r,'preserved');
 return {r,s,pages,w,closed:()=>closed};
}
test('latched genuine Home is teardown-only, without state changes or actions',async()=>{
 const {r,s,pages,w,closed}=fixture(),marker=r.taskAuthInvalid,pw=r.passwordSubmission,seed=r.taskSeed;
 assert.equal(await r.isAuthenticated(),false);assert.equal(s.reads,0);
 assert.equal(await r.reportReviewResolved({allowedPages:pages}),false);
 assert.equal(await r.workerTeardownHome({allowedPages:pages}),true);
 assert.equal(await w.reviewResolved(),true);assert.equal(closed(),1);assert.equal(w.held.size,0);
 assert.equal(r.taskAuthInvalid,marker);assert.equal(r.passwordSubmission,pw);assert.equal(r.taskSeed,seed);assert.equal(r.authPending,true);assert.equal(s.actions,0);
 assert.equal(await r.isAuthenticated(),false);
});
test('normal authentication retains original credential-state behavior',async()=>{
 const {r}=fixture(1);r.taskAuthInvalid=null;
 assert.equal(await r.isAuthenticated(),true);assert.equal(r.passwordSubmission,null);
});
test('missing auth, wrong provider, login/MFA surface, forms and Discard remain held',async()=>{
 for(const kind of ['logout','provider','enterprise','discard','modal','route','origin']){
  const {r,s,w,closed}=fixture();
  if(kind==='logout'||kind==='provider')s[kind]=false;
  if(kind==='enterprise'||kind==='discard')s[kind]=true;
  if(kind==='modal')s.modal=1;
  if(kind==='route')s.url=origin+'/#/form/synthetic';
  if(kind==='origin')s.url='https://login.invalid/#/home';
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed(),0,kind);assert.equal(w.held.size,1,kind);
 }
});
test('all retained pages must pass before any worker closes',async()=>{
 const {pages,w,closed}=fixture();pages[1].getByRole=()=>({isVisible:async()=>false});
 assert.equal(await w.reviewResolved(),false);assert.equal(closed(),0);
});
test('ownership, page inventory and held-map changes fail closed across awaits',async()=>{
 for(const kind of ['context','anchor','route','new_page','removed_page','new_worker','unreadable']){
  const {r,s,pages,w,closed}=fixture();let once=false;
  s.onRead=()=>{if(once)return;once=true;
   if(kind==='context')r.ctx={pages:()=>pages};
   if(kind==='anchor')r.page={...r.page};
   if(kind==='route')s.url=origin+'/#/form/synthetic';
   if(kind==='new_page')pages.push({...pages[0]});
   if(kind==='removed_page')pages.pop();
   if(kind==='new_worker')w.held.set('foreign',fixture(1).r);
   if(kind==='unreadable')r.ctx.pages=()=>{throw Error('unreadable');};
  };
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed(),0,kind);assert.ok(w.held.has('synthetic'),kind);
 }
});
test('bounded teardown proof cannot close later after deadline',async()=>{
 const {r,s,w,closed}=fixture(1);let release;s.onRead=()=>new Promise(ok=>{release=ok;});
 const proof=r.workerTeardownHome.bind(r);r.workerTeardownHome=o=>proof({...o,timeoutMs:50});
 assert.equal(await w.reviewResolved(),false);assert.equal(r.homeCheck.state,'timed_out');assert.equal(closed(),0);
 release();await delay(80);assert.equal(r.homeCheck.state,'timed_out');assert.equal(closed(),0);assert.equal(w.held.size,1);
});
test('blocking the event loop past the budget cannot pass teardown',async()=>{
 const {r,s}=fixture(1);s.onRead=()=>{const end=performance.now()+80;while(performance.now()<end){}};
 assert.equal(await r.workerTeardownHome({timeoutMs:50}),false);assert.equal(r.homeCheck.state,'timed_out');
});
test('closed, missing or unreadable original surfaces cannot prove verified worker teardown',async()=>{
 for(const kind of ['closed','live_empty','missing','unreadable']){
  const {r,w,closed}=fixture(1);
  if(kind==='closed')r.page.isClosed=()=>true;
  if(kind==='missing')r.ctx=null;else r.ctx.pages=()=>{if(kind==='unreadable')throw Error('unreadable');return [];};
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed(),0,kind);
 }
});
test('worker admission and job readiness retain the authentication latch',async()=>{
 for(const fn of [BrowserWorkers.prototype.prepare,BrowserWorkers.prototype.requireHome])
  assert.doesNotMatch(fn.toString(),/workerTeardownHome\(/);
 const report=await readFile(new URL('./report.mjs',import.meta.url),'utf8');
 assert.equal((report.match(/workerTeardownHome\(/g)||[]).length,1);
 assert.match(report,/reportReviewResolved\(options\)\{return homeProof\(this,options,p=>this\.isAuthenticated\(p\)\);\}/);
});

test('earlier workers changing during later proof are retained before first close',async()=>{
 const a=fixture(1),b=fixture(1),w=new BrowserWorkers(a.r);w.keep('a',a.r,'preserved');w.keep('b',b.r,'preserved');b.s.onRead=()=>{a.s.modal=1;};
 assert.equal(await w.reviewResolved(),false);assert.equal(a.closed()+b.closed(),0);assert.equal(w.held.size,2);
});
test('surviving workers changing during prior close are rechecked and retained',async()=>{
 const a=fixture(1),b=fixture(1),w=new BrowserWorkers(a.r),close=a.r.close;a.r.close=async()=>{await close();b.s.modal=1;};w.keep('a',a.r,'preserved');w.keep('b',b.r,'preserved');
 assert.equal(await w.reviewResolved(),false);assert.equal(a.closed(),1);assert.equal(b.closed(),0);assert.ok(w.held.has('b'));
});
test('an authentication prompt appearing during authentication reads stays held',async()=>{
 const {s,w,closed}=fixture(1);s.onRead=()=>{s.enterprise=true;};
 assert.equal(await w.reviewResolved(),false);assert.equal(closed(),0);
});

test('a replacement context during awaited close is retained',async()=>{
 const {r,w}=fixture(1);const other={pages:()=>[]};r.close=async()=>{r.ctx=other;};
 assert.equal(await w.reviewResolved(),false);assert.equal(r.ctx,other);assert.ok(w.held.has('synthetic'));
});

test('new active or held ownership during final close cannot release the pool',async()=>{
 for(const kind of ['active','held']){const {r,w}=fixture(1);r.close=async()=>{if(kind==='active')w.active.set('foreign',{});else w.held.set('foreign',fixture(1).r);};assert.equal(await w.reviewResolved(),false,kind);assert.ok(w.held.has('synthetic'),kind);}
});

test('independent earlier page changes during last page auth are rejected by final DOM fence',async()=>{
 for(const kind of ['route','modal']){
  const a=fixture(1),b=fixture(1);let reads=0;a.pages.push(b.r.page);a.w.forget('synthetic');a.w.keep('synthetic',a.r,'preserved');b.s.onRead=()=>{if(++reads!==2)return;if(kind==='route')a.s.url=origin+'/#/form/synthetic';else a.s.modal=1;};
  assert.equal(await a.w.reviewResolved(),false,kind);assert.equal(a.closed(),0,kind);assert.equal(a.w.held.size,1,kind);
 }
});
test('unreadable, ambiguous or late final DOM snapshots cannot close workers',async()=>{
 for(const kind of ['unreadable','extra','false','late']){
  const {pages,w,closed}=fixture(1);pages[0].evaluate=async()=>{if(kind==='unreadable')throw Error('unreadable');if(kind==='late')await delay(3100);return {home:true,logout:true,divine:true,clear:kind!=='false',...(kind==='extra'?{unexpected:true}:{})};};
  assert.equal(await w.reviewResolved(),false,kind);assert.equal(closed(),0,kind);
 }
});
