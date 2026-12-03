// keep-alive.mjs, idle-session.mjs (reloadLockedHome) and lock-repair.mjs: the idle timers that act on the main page.
// The REAL exported functions run against fake runners, queues and pages whose every answer is chosen by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {keepAliveMinutes,keepAliveSkip,startKeepAlive,HOME_URL} from './keep-alive.mjs';
import {reloadLockedHome} from './idle-session.mjs';
import {lockRepairSkip,startLockRepair,lockRepairEnabled} from './lock-repair.mjs';
import {CODES} from './auto-reconnect.mjs';
import {product,fc,explore} from './prop.mjs';

// Exploration depth for INV-WORKERS-34 and -42: 2 in the committed suite; deep runs set PCNX_PROOF_WORKERS_DEPTH (3 was run).
const DEPTH=Number(process.env.PCNX_PROOF_WORKERS_DEPTH)||2;

// ---------- keep-alive ----------

test('INV-WORKERS-30 | PROVED-EXHAUSTIVE | keepAliveMinutes is total and returns v exactly for integers 1..30, otherwise 0 (off)',()=>{
  // Domain: every integer -1000..1000 plus non-integers, strings, and non-number values. Outside -1000..1000 every
  // integer fails v<=30 or v>=1 the same way as the domain edges.
  for(let v=-1000;v<=1000;v++)assert.equal(keepAliveMinutes({keep_alive_minutes:v}),v>=1&&v<=30?v:0);
  for(const v of [0.5,1.5,29.999,30.0001,NaN,Infinity,-Infinity,'5','',null,undefined,true,[5],{},-0,2**53])
    assert.equal(keepAliveMinutes({keep_alive_minutes:v}),Number.isInteger(v)&&v>=1&&v<=30?v:0,String(v));
  for(const cfg of [undefined,null,{},[],'x',5])assert.equal(keepAliveMinutes(cfg),0);
});

// Keep-alive eligibility. Each tuple sets one fact; flip makes a fact change DURING the page reads (the awaits).
const KA={
  closing:[false,true],busy:[false,true],paused:[false,true],connecting:[false,true],
  page:['open','closed','null'],ctx:[true,false],runnerFlag:['none','busy','authPending','passwordSubmission'],
  other:['none','open','closed'],url:['home','home?x','client'],locked:[false,true,'throws'],clean:[true,false,'throws','missing'],
  flip:['none','busy','paused','connecting','pageSwap','pageClosed']
};
function kaWorld(c){
  const queue={closing:c.closing,busy:c.busy,paused:c.paused};let connecting=c.connecting;
  const flip=()=>{if(c.flip==='busy')queue.busy=true;if(c.flip==='paused')queue.paused=true;if(c.flip==='connecting')connecting=true;if(c.flip==='pageSwap')runner.page={isClosed:()=>false};if(c.flip==='pageClosed')state.closed=true;};
  const state={closed:c.page==='closed'},moves=[];
  const page=c.page==='null'?null:{isClosed:()=>state.closed,url:()=>c.url==='home'?HOME_URL:c.url==='home?x'?HOME_URL+'?x':'https://lasapcpcnx.netsmartcloud.com/#/client',
    evaluate:async()=>{flip();if(c.locked==='throws')throw new Error('x');return c.locked;},viewportSize:()=>({width:1200,height:800}),mouse:{move:async(x,y)=>{moves.push([x,y]);}}};
  const otherPage={isClosed:()=>c.other==='closed'};
  const ctx=c.ctx?{pages:()=>c.other==='none'?[page]:[page,otherPage]}:null;
  const runner={page,ctx,busy:c.runnerFlag==='busy',authPending:c.runnerFlag==='authPending',passwordSubmission:c.runnerFlag==='passwordSubmission'?{}:null};
  if(c.clean!=='missing')runner.reportReviewResolved=async()=>{if(c.clean==='throws')throw new Error('x');return c.clean;};
  return {queue,runner,isConnecting:()=>connecting,moves};
}
const KA_REASONS=new Set(['closing','busy','no_page','auth_in_progress','other_page','not_home','locked','not_clean_home']);

// Domain: the product of KA (2^4 * 3 * 2 * 4 * 3 * 3 * 3 * 4 * 6 = 248,832 cases). null (nudge allowed) exactly when
// nothing is closing, busy, paused or connecting, the main page is open with its context, no sign-in is in progress, no
// other open page exists, the URL is exactly Home, the Locked probe answered false, clean Home was proved, and nothing
// changed while those reads were awaited. Every other result is one of the fixed reasons.
test('INV-WORKERS-31 | PROVED-EXHAUSTIVE | keepAliveSkip allows a nudge only at verified, unlocked, clean, exact Home with the queue idle and nothing changing meanwhile',async()=>{
  const keys=Object.keys(KA);let n=0,allowed=0;
  for(const vals of product(...keys.map(k=>KA[k]))){
    const c=Object.fromEntries(keys.map((k,i)=>[k,vals[i]])),w=kaWorld(c);
    const got=await keepAliveSkip(w);
    const ok=!c.closing&&!c.busy&&!c.paused&&!c.connecting&&c.page==='open'&&c.ctx&&c.runnerFlag==='none'&&c.other!=='open'&&c.url==='home'&&c.locked===false&&c.clean===true&&c.flip==='none';
    if(ok){assert.equal(got,null,JSON.stringify(c));allowed++;}else assert.ok(KA_REASONS.has(got),JSON.stringify({c,got}));
    n++;
  }
  console.log(`[INV-WORKERS-31] ${n} cases, ${allowed} allow a nudge`);
});

// tick: a nudge is exactly one page.mouse.move to one of the two designed bottom-left points; no other member of the
// page is used to act. A tick already running makes a second tick return 'running' without touching the page.
// Argument for the "no job meanwhile" half: when viewportSize() answers (Playwright's default 1280x720 context, the
// only kind report.mjs:609 creates), keep-alive.mjs:43-50 has no await between keepAliveSkip's final recheck (:28)
// and mouse.move other than the resumption of keepAliveSkip's own promise, a microtask; Queue.pump is scheduled with
// setImmediate (queue.mjs:87) so it cannot start a job in between. The pin below shows the latent window when
// viewportSize() returns null (viewport:null contexts, not used today).
test('INV-WORKERS-32 | PROVED-BY-ARGUMENT | a keep-alive tick acts only by one mouse move to a designed bottom-left point, never while another tick runs',async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:0,max:8000}),fc.integer({min:0,max:5000}),fc.array(fc.boolean(),{minLength:1,maxLength:8}),async(width,height,overlaps)=>{
    const acts=[];let resolveProbe;
    const page=new Proxy({isClosed:()=>false,url:()=>HOME_URL,evaluate:()=>new Promise(r=>{resolveProbe=()=>r(false);}),viewportSize:()=>({width,height}),
      mouse:new Proxy({move:async(x,y,o)=>{acts.push(['move',x,y,o.steps]);}},{get(t,k){if(k!=='move'&&k!=='then')acts.push(['mouse.'+String(k)]);return t[k];}})},
      {get(t,k){if(!['isClosed','url','evaluate','viewportSize','mouse','then'].includes(k))acts.push(['page.'+String(k)]);return t[k];}});
    const runner={page,ctx:{pages:()=>[page]},reportReviewResolved:async()=>true};
    const ka=startKeepAlive({runner,queue:{closing:false,busy:false,paused:false},minutes:30,now:()=>0});
    try{
      for(const overlap of overlaps){
        const first=ka.tick();
        await new Promise(r=>setImmediate(r));
        if(overlap)assert.equal(await ka.tick(),'running');
        resolveProbe();assert.equal(await first,null);
      }
    }finally{ka.stop();}
    assert.equal(acts.length,overlaps.length);
    acts.forEach(([kind,x,y,steps],i)=>{
      assert.equal(kind,'move');assert.equal(steps,4);
      const flip=i%2===0;
      assert.equal(x,Math.max(5,Math.round(width*(flip?0.03:0.05))));assert.equal(y,Math.max(5,Math.round(height*(flip?0.6:0.62))));
    });
    assert.equal(ka.state.nudges,overlaps.length);assert.equal(ka.state.skip_counts.running??0,overlaps.filter(Boolean).length);
  }),{numRuns:100});
});
test('INV-WORKERS-32 pin | latent: with viewportSize() null the size read is awaited after the final check, so a job starting then still gets the move',async()=>{
  const queue={closing:false,busy:false,paused:false},moves=[];let reads=0;
  const page={isClosed:()=>false,url:()=>HOME_URL,viewportSize:()=>null,mouse:{move:async(x,y)=>moves.push([x,y])},
    evaluate:async(fn)=>{reads++;if(reads===2){queue.busy=true;return {width:100,height:100};}return false;}};
  const ka=startKeepAlive({runner:{page,ctx:{pages:()=>[page]},reportReviewResolved:async()=>true},queue,minutes:1});
  try{assert.equal(await ka.tick(),null);}finally{ka.stop();}
  assert.equal(queue.busy,true);assert.equal(moves.length,1);
});

// Disabled keep-alive never schedules anything and its tick is inert; enabled keep-alive uses exactly minutes*60000 ms.
test('INV-WORKERS-33 | PROVED-EXHAUSTIVE | keep-alive starts a timer only for 1..30 minutes, at exactly that interval, and stop() clears it',()=>{
  const real=globalThis.setInterval,realClear=globalThis.clearInterval;const made=[],cleared=[];
  globalThis.setInterval=(fn,ms)=>{const t={ms,unref(){}};made.push(t);return t;};globalThis.clearInterval=t=>cleared.push(t);
  try{
    for(const minutes of [0,...Array.from({length:30},(_,i)=>i+1)]){
      made.length=0;cleared.length=0;
      const ka=startKeepAlive({runner:{},queue:{},minutes});
      assert.equal(made.length,minutes?1:0);if(minutes)assert.equal(made[0].ms,minutes*60000);
      ka.stop();assert.equal(cleared.length,minutes?1:0);
      assert.equal(ka.state.enabled,minutes>0);
    }
  }finally{globalThis.setInterval=real;globalThis.clearInterval=realClear;}
});

// ---------- idle-session reloadLockedHome ----------

// reloadLockedHome claims the page before navigating (idle-session.mjs:35) so one page is reloaded at most once, and
// never while a sign-in, a task-auth invalidation, another page or a changed page/context is present.
// Domain: sequences of up to DEPTH calls (2 committed, 3 in the deep run), each with the probe answering {locked, not locked, throws} and the navigation
// {loads, times out, a dialog appears}, plus one ownership fact {clear, busy, authPending, passwordSubmission,
// taskAuthInvalid, other page, canContinue false}; explored exhaustively with the real function.
test('INV-WORKERS-34 | PROVED-BOUNDED | reloadLockedHome reloads a page at most once ever, and only an owned, idle, single-page Locked Home',async()=>{
  const FACTS=['clear','busy','authPending','passwordSubmission','taskAuthInvalid','other','cantContinue'];
  const PROBE=['locked','unlocked','throws'],NAV=['loads','timeout','dialog'];
  const run=async path=>{
    const page={closed:false,reloads:0,listeners:[],isClosed:()=>false,on(e,f){page.listeners.push(f);},off(e,f){page.listeners=page.listeners.filter(x=>x!==f);}};
    const r={page,ctx:{pages:()=>[page]},authStats:{}};let violations=[];
    for(const [fact,probe,nav] of path){
      Object.assign(r,{busy:fact==='busy',authPending:fact==='authPending',passwordSubmission:fact==='passwordSubmission'?{}:null,taskAuthInvalid:fact==='taskAuthInvalid'?{}:null});
      r.ctx.pages=()=>fact==='other'?[page,{isClosed:()=>false}]:[page];
      page.evaluate=async(fn,arg)=>{if(probe==='throws')throw new Error('x');if(arg?.reload){if(probe==='locked'){page.reloads++;if(nav==='dialog')page.listeners.forEach(f=>f());}return probe==='locked';}return probe==='locked';};
      page.waitForNavigation=()=>nav==='timeout'?Promise.reject(new Error('timeout')):Promise.resolve();
      const before=page.reloads;
      const ok=await reloadLockedHome(r,()=>fact!=='cantContinue');
      if(page.reloads>before&&(fact!=='clear'||probe!=='locked'))violations.push('reloaded while not owned/locked');
      if(ok&&(nav!=='loads'||page.reloads===before))violations.push('reported a reload that did not complete');
      if(page.listeners.length)violations.push('dialog listener leaked');
    }
    if(page.reloads>1)violations.push('reloaded twice');
    return {reloads:page.reloads,claimed:r.idleReloadPage===page,stats:r.authStats.idle_home_reloads??0,violations};
  };
  const steps=[...product(FACTS,PROBE,NAV)];
  const res=await explore({initial:[{p:[]}],actions:()=>steps,apply:(s,a)=>({p:[...s.p,a]}),key:s=>JSON.stringify(s.p),
    invariant:async s=>{const o=await run(s.p);return o.violations.length?o.violations.join('; '):true;},maxDepth:DEPTH});
  assert.equal(res.counterexample,null,JSON.stringify(res.counterexample));assert.equal(res.complete,true);
  console.log(`[INV-WORKERS-34] ${res.states} call sequences`);
});

