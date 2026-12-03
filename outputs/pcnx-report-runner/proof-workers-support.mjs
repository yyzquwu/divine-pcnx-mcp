// Fakes for proof-workers*.test.mjs: a scriptable browser world in which the REAL BrowserWorkers class runs.
// Only Playwright objects and the Runner's page probes (isAuthenticated, modalError, reportReviewResolved,
// shutdownSurface, workerTeardownHome) are replaced; every pool decision (acquire, release, keep, markOut, resolveOne,
// resolveClosed, reviewAll, close, cancel) is the real code in browser-workers.mjs.
// Synthetic only: no patient data, no network, no real browser.
import {Runner,ReportError,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {exploreReplay} from './prop.mjs';

export const HOME=origin+'/#/home';

// Runner.prototype probes are swapped for world-driven ones while a test runs; restore() puts the originals back.
const PROBES=['isAuthenticated','modalError','reportReviewResolved','shutdownSurface','workerTeardownHome'];
export function patchRunnerProbes(){
  const saved=Object.fromEntries(PROBES.map(k=>[k,Runner.prototype[k]]));
  const open=p=>!!p&&!p.closed;
  Object.assign(Runner.prototype,{
    async isAuthenticated(page=this.page){await page?.world?.tick();return open(page)&&page.authed;},
    async modalError(page=this.page){await page?.world?.tick();return open(page)&&page.surface==='dialog'?new ReportError('REPORT_DATE_REVIEW_REQUIRED','Synthetic dialog.',409):null;},
    async reportReviewResolved(){const p=this.page;await p?.world?.tick();return open(p)&&p.authed&&p.surface==='home'&&p.url_===HOME&&!!this.ctx?.pages().every(q=>q===p);},
    async shutdownSurface(){
      const p=this.page;await p?.world?.tick();
      if(!open(p)||!this.ctx)return {safe:false,reason:'surface_unknown'};
      if(this.ctx.pages().some(q=>q!==p))return {safe:false,reason:'extra_pages_open'};
      if(p.surface!=='home')return {safe:false,reason:'form_open'};
      return {safe:true,reason:'home'};
    },
    async workerTeardownHome(){const p=this.page;await p?.world?.tick();return open(p)&&p.authed&&p.surface==='home'&&p.url_===HOME;}
  });
  return ()=>Object.assign(Runner.prototype,saved);
}

export class World{
  constructor({tick}={}){this.tick=tick||(()=>Promise.resolve());this.contexts=[];this.pages=[];this.closeCalls=[];this.nextOutcome='ok';this.seq=0;}
  page(ctx){
    const w=this,p={world:w,tag:`p${++w.seq}`,ctx,closed:false,url_:'about:blank',surface:'home',authed:true,listeners:{},
      isClosed:()=>p.closed,url:()=>p.url_,
      async goto(u){await w.tick();if(p.closed)throw new Error('Target closed');p.url_=u;},
      async evaluate(fn,arg){
        await w.tick();if(p.closed)throw new Error('Target closed');
        if(arg&&typeof arg==='object'&&'href'in arg)return {home:p.url_===arg.href,logout:p.authed,divine:true,clear:p.surface==='home'};
        if(typeof arg==='string')return {origin:new URL(p.url_).origin,entries:[]};
        return 'none';
      },
      on(ev,f){(p.listeners[ev]??=[]).push(f);},off(){},async bringToFront(){},async opener(){return null;},context:()=>ctx};
    w.pages.push(p);return p;
  }
  context(browser){
    const w=this,ctx={world:w,tag:`c${++w.seq}`,browser_:browser,closed:false,pages_:[],closeThrowsOnce:false,newPageThrows:false,
      pages:()=>ctx.pages_.filter(p=>!p.closed),browser:()=>browser,
      async newPage(){await w.tick();if(ctx.closed||ctx.newPageThrows)throw new Error('Synthetic newPage failure');const p=w.page(ctx);ctx.pages_.push(p);return p;},
      async close(){
        w.closeCalls.push(ctx);await w.tick();
        if(ctx.closeThrowsOnce){ctx.closeThrowsOnce=false;throw new Error('Synthetic close failure');}
        ctx.closed=true;for(const p of ctx.pages_)p.closed=true;
      },
      async addInitScript(){await w.tick();},setDefaultTimeout(){},setDefaultNavigationTimeout(){},
      async storageState(){await w.tick();return {cookies:[],origins:[]};}};
    w.contexts.push(ctx);return ctx;
  }
  browser(){
    const w=this,b={tag:`b${++w.seq}`,closed:false,isConnected:()=>!b.closed,async newContext(){await w.tick();if(b.closed)throw new Error('Browser closed');return w.context(b);},async close(){b.closed=true;}};
    return b;
  }
  // The main (owner) session at verified clean Home. A plain object: Runner.prototype patches do not reach it.
  owner(){
    const w=this,browser=w.browser(),ctx=w.context(browser),page=w.page(ctx);page.url_=HOME;ctx.pages_.push(page);
    w.ownerParts={browser,ctx,page};
    const bootstrap=Object.assign(async p=>{
      await w.tick();const o=w.nextOutcome;
      if(o==='surface')p.surface='dialog';
      if(o==='signout'||o==='cleanup_throws')p.authed=false;
      if(o==='cleanup_throws')p.ctx.closeThrowsOnce=true;
      if(o==='extra'){const q=await p.ctx.newPage();q.url_=HOME;}
      return o==='notready'?{ready:false,reason:'refused',popups:[]}:{ready:true,popups:[]};
    },{__autoReconnectGated:true});
    return {dir:'unused',pw:{chromium:{launch:async()=>{throw new Error('a worker never launches when the owner is visible');}}},browser,ctx,page,headless:false,
      auth:{cfg:{headless:false},session:{session_storage:{}}},open:async()=>({state:'ready'}),background:async()=>{},
      modalError:async()=>null,isAuthenticated:async()=>true,reportReviewResolved:async()=>true,mergeTaskSeed:s=>s,bootstrapTaskSession:bootstrap};
  }
  // Configure the next acquire. 'nopage': the worker's newPage fails and its context close fails once.
  arm(outcome){this.nextOutcome=outcome;}
}

// Make the context created by the next newContext call fail as 'nopage' requires.
export function armNoPage(world){
  const orig=world.context.bind(world);
  world.context=b=>{const c=orig(b);c.newPageThrows=true;c.closeThrowsOnce=true;world.context=orig;return c;};
}

// Person actions on a retained window (the operator, not the connector).
export function personHome(r){for(const p of r?.ctx?.pages?.()??[]){p.surface='home';p.authed=true;p.url_=HOME;}}
export function personCloseWindow(r){for(const p of r?.ctx?.pages_??[])p.closed=true;}

// Plain-data summary of the pool, used as the exploration key.
export function observePool(w,world){
  const runners=new Map();
  const ctxOwner=new Map();
  for(const [id,slot] of w.active){if(slot.runner?.ctx)ctxOwner.set(slot.runner.ctx,'active');runners.set(slot.runner,'active:'+id);}
  for(const [key,r] of w.held)if(r?.ctx)ctxOwner.set(r.ctx,'held');
  const pageState=r=>r?.page?(r.page.closed?'closed':r.page.surface+(r.page.authed?'':'-signedout')):'none';
  return {
    active:[...w.active.keys()].sort(),
    held:[...w.held].map(([k,r])=>[k,w.reasons.get(k)??null,w.outs.has(k),pageState(r),r?.ctx?(r.ctx.closed?'ctx-closed':r.ctx.pages().length):'no-ctx']).sort((a,b)=>a[0]<b[0]?-1:1),
    leaked:world.contexts.filter(c=>c!==world.ownerParts?.ctx&&!c.closed&&!ctxOwner.has(c)).length
  };
}

// ---- Pool exploration harness shared by proof-workers-pool and proof-workers-recovery ----
export const LIMIT=2,IDS=['a','b'];
// Startup outcomes the fake world can produce (see World.owner bootstrap). 'nopage' is handled by its own tests below.
export const OUTCOMES=['ok','surface','signout','notready','cleanup_throws','extra'];
export const RELEASES=['clean','unsafe','preserve','interrupted','close_throws'];

export function make(){const world=new World(),owner=world.owner(),w=new BrowserWorkers(owner,LIMIT,{autoClose:false});return {world,owner,w,path:[],leased:new Map(),errors:[]};}

export async function perform(x,action){
  x.path.push(action);
  const [op,a,b]=action.split(':');
  const {w,world}=x;
  if(op==='acq'){
    if(b==='nopage')armNoPage(world);else world.arm(b);
    try{const r=await w.acquire(a);x.leased.set(a,r);if([...w.held.values()].includes(r))x.errors.push('acquire returned a held runner');}
    catch(e){if(!e?.code)x.errors.push('acquire threw an uncoded error: '+e);}
  }else if(op==='rel'){
    const r=w.active.get(a)?.runner;
    if(r&&b==='unsafe')r.page.surface='form';
    if(r&&b==='close_throws')r.ctx.closeThrowsOnce=true;
    await w.release(a,{preserve:b==='preserve',interrupted:b==='interrupted'});
    x.leased.delete(a);
  }else if(op==='out')w.markOut(a,{job_id:a,code:'WORKER_REVIEW_REQUIRED',report:null,since:new Date().toISOString()});
  else if(op==='home')personHome(w.held.get(a));
  else if(op==='shut')personCloseWindow(w.held.get(a));
  else if(op==='resolveOuts')await w.resolveOuts();
  else if(op==='resolveClosed')await w.resolveClosed();
  else if(op==='review')await w.reviewResolved();
  else throw new Error('unknown action '+action);
}

// Structural invariants that must hold after every operation.
export function structural(x){
  const {w,world,owner}=x,bad=[...x.errors];
  if(w.active.size+w.held.size>w.limit)bad.push(`active ${w.active.size} + held ${w.held.size} exceeds limit ${w.limit}`);
  const activeRunners=[...w.active.values()].map(s=>s.runner).filter(Boolean),heldRunners=[...w.held.values()];
  if(activeRunners.some(r=>heldRunners.includes(r)))bad.push('a leased runner is also set aside');
  if(new Set(activeRunners).size!==activeRunners.length)bad.push('one runner leased to two jobs');
  if(new Set(heldRunners.filter(Boolean)).size!==heldRunners.filter(Boolean).length)bad.push('one runner set aside under two keys');
  for(const [id,r] of x.leased)if(w.active.get(id)?.runner!==r)bad.push(`job ${id} holds a runner the pool no longer leases to it`);
  for(const k of w.outs.keys())if(!w.held.has(k))bad.push('out without a held window');
  for(const k of w.reasons.keys())if(!w.held.has(k))bad.push('reason without a held window');
  for(const k of w.held.keys())if(!w.reasons.has(k))bad.push('held window without a reason');
  for(const k of w.heldKeys.values())if(!w.held.has(k))bad.push('heldKeys points to a forgotten window');
  for(const k of w.autoTried)if(!w.held.has(k))bad.push('autoTried for a forgotten window');
  if(world.closeCalls.some(c=>c===owner.ctx)||owner.page.closed||owner.browser.closed)bad.push('the main session was closed');
  if(world.closeCalls.some(c=>!world.contexts.includes(c)))bad.push('closed a context the world never created');
  const o=observePool(w,world);if(o.leaked)bad.push(`${o.leaked} pool context(s) open with no owner`);
  return bad.length?bad.join('; '):true;
}

// Replays x.path on a fresh pool, then runs a recovery procedure; returns null when every window was recovered.
export async function recover(path,mode){
  const y=make();
  for(const a of path)await perform(y,a);
  for(const id of [...y.w.active.keys()])await y.w.release(id);
  for(const r of y.w.held.values())(mode==='closed'?personCloseWindow:personHome)(r);
  if(mode==='closed')await y.w.resolveClosed();
  else if(mode==='home')await y.w.reviewResolved();
  else{for(const k of y.w.held.keys())y.w.markOut(k,{since:new Date().toISOString()});await y.w.resolveOuts();}
  return y.w.held.size?`${mode}: ${y.w.held.size} window(s) still held: ${JSON.stringify(observePool(y.w,y.world).held)}`:null;
}
// Replays x.path, tears the pool down, and checks teardown closed every pool context and nothing else.
export async function teardown(path){
  const y=make();
  for(const a of path)await perform(y,a);
  try{await y.w.close();}catch(e){return 'close threw: '+e.message;}
  const {world,owner,w}=y;
  if(owner.page.closed||owner.browser.closed||world.closeCalls.includes(owner.ctx))return 'teardown closed the main session';
  const open=world.contexts.filter(c=>c!==owner.ctx&&!c.closed);
  if(open.length)return `teardown left ${open.length} pool context(s) open`;
  if(w.active.size||w.held.size||w.outs.size||w.reasons.size||w.heldKeys.size)return 'teardown left pool bookkeeping';
  return null;
}

export function actionsFor(o,outcomes){
  const out=[];
  for(const id of IDS)if(!o.active.includes(id))for(const k of outcomes)out.push(`acq:${id}:${k}`);
  for(const id of o.active)for(const m of RELEASES)out.push(`rel:${id}:${m}`);
  for(const [key,,isOut,page] of o.held){if(!isOut)out.push(`out:${key}`);if(page!=='closed'&&page!=='none'){out.push(`home:${key}`);out.push(`shut:${key}`);}}
  if(o.held.length)out.push('resolveOuts','resolveClosed','review');
  return out;
}

export async function run({outcomes,maxDepth,checkRecovery}){
  return exploreReplay({
    make,perform,maxDepth,
    observe:async x=>{
      const s=structural(x),o=observePool(x.w,x.world);
      const res={...o,structural:s};
      if(checkRecovery&&!o.active.length&&o.held.length){
        res.closed=await recover(x.path,'closed');res.home=await recover(x.path,'home');res.outs=await recover(x.path,'outs');
      }
      if(checkRecovery)res.teardown=await teardown(x.path);
      return res;
    },
    actions:o=>actionsFor(o,outcomes),
    invariant:o=>o.structural!==true?o.structural:o.closed||o.home||o.outs||o.teardown||true
  });
}

