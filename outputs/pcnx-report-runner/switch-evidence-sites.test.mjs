// Call sites of switch-evidence.mjs in the worker pool (Dec 5 2026). The REAL BrowserWorkers, harmless-close.mjs autoClose
// and Runner.workerTeardownHome run on prop-workers-support's fake world (ProbeWorld, extended here to answer the
// classifier's probe and the Home-content count and to record every browser call). GUARD: the same generated history runs
// with switch_evidence off and on; every step's result or error, the pool state, the ordered window actions (navigations,
// new pages, closes, focus) and each page's own sequence of calls must be identical, except for added read-only
// evaluations of the Home-content count or the final fence. With evidence off there is no extra read and no record.
// Synthetic only: invented pages and values, no network, no real browser.
import test,{before,after,mock} from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {HOME_BLOCKER_FORMS,HOME_BLOCKER_SWITCHES} from './report.mjs';
import {OUTCOMES,RELEASES,observePool} from './proof-workers-support.mjs';
import {ProbeWorld,patchProbes,HOME,origin,foreignPage,personHome,personCloseWindow} from './prop-workers-support.mjs';
import {BrowserWorkers,connectorOwnsAll,personTabFacts} from './browser-workers.mjs';
import {classifyWorker} from './harmless-close.mjs';
import {configureSwitchEvidence,SWITCH_EVIDENCE_FILE,summarizeSwitchEvidence} from './switch-evidence.mjs';

let restore;
before(()=>{restore=patchProbes({realTeardown:true});});
after(()=>restore?.());

// Evidence reads: the only calls the observation may add (Page.opener() is answered by Playwright's client from its own
// records, no page round trip; the person-tab evidence uses it as KEEP_PERSON_TABS would).
const EVIDENCE_READS=new Set(['evaluate:homeFormsInPage','evaluate:fence','opener']);
const FORMS={zero:{typed_text:0,save_control:0,frame:0},typed:{typed_text:2,save_control:0,frame:0},save:{typed_text:0,save_control:1,frame:0},frame:{typed_text:0,save_control:0,frame:1},malformed:'none',throw:'throw',hang:'hang'};

// ProbeWorld plus: the classifier's value-free probe answered from the page state, the Home-content count answered from
// page.forms, and a trace of every call (page calls per page, window actions in one ordered list).
export class TraceWorld extends ProbeWorld{
  constructor(o){super(o);this.calls=[];this.windowActions=[];}
  note(p,what){this.calls.push([p.tag,what]);}
  page(ctx){
    const p=super.page(ctx),w=this;p.forms=FORMS.zero;
    const {goto,evaluate,bringToFront,opener,locator,getByRole}=p;
    p.goto=async u=>{w.note(p,'goto');w.windowActions.push(['goto',p.tag]);return goto(u);};
    p.bringToFront=async()=>{w.note(p,'bringToFront');w.windowActions.push(['front',p.tag]);return bringToFront();};
    p.opener=async()=>{w.note(p,'opener');return opener();};
    p.locator=sel=>{const l=locator(sel);return {count:async()=>{w.note(p,'count:'+sel);return l.count();},innerText:async()=>{w.note(p,'innerText:'+sel);return l.innerText();}};};
    p.getByRole=(role,o)=>{const g=getByRole(role,o);return {isVisible:async()=>{w.note(p,`visible:${role}:${o?.name}`);return g.isVisible();}};};
    p.evaluate=async(fn,arg)=>{
      const name=arg&&typeof arg==='object'&&'href' in arg?'fence':fn?.name||'anonymous';
      w.note(p,'evaluate:'+name);
      if(name==='probe'){await w.tick();if(p.closed)throw new Error('Target closed');
        return {editable_values:0,savers:false,logout:!!p.authed&&p.surface!=='dialog',divine:p.banner!==false,dialogs:p.surface==='dialog'?1:0,submits:p.surface==='form'?['nxSubmitButton_000999']:[],discard:p.surface==='form',secret:0,login:!p.authed,hash:new URL(p.url_).hash};}
      if(name==='homeFormsInPage'){await w.tick();if(p.closed)throw new Error('Target closed');if(p.forms==='throw')throw new Error('Synthetic read failure');if(p.forms==='hang')return new Promise((_,reject)=>{(p.hung??=[]).push(reject);});return p.forms;}
      return evaluate(fn,arg);
    };
    return p;
  }
  context(browser){
    const c=super.context(browser),w=this,{close,newPage}=c;
    // A read still pending when its window closes fails, as Playwright's does.
    c.close=async()=>{w.windowActions.push(['close',c.tag]);const out=await close();for(const p of c.pages_)for(const reject of p.hung??[])reject(new Error('Target closed'));return out;};
    c.newPage=async()=>{w.windowActions.push(['newPage',c.tag]);return newPage();};
    return c;
  }
}

const IDS=['a','b'];
const held=(w,id)=>{const k=w.heldKey(id);return k===null?null:w.held.get(k);};
export const ACTIONS=[
  ...IDS.flatMap(id=>[...OUTCOMES,'nopage'].map(o=>`acq:${id}:${o}`)),
  ...IDS.flatMap(id=>RELEASES.map(m=>`rel:${id}:${m}`)),
  ...IDS.flatMap(id=>['out','home','shut','tab','tabform','popup','autoclose','signout','route'].map(a=>`${a}:${id}`)),
  ...IDS.flatMap(id=>Object.keys(FORMS).map(f=>`forms:${id}:${f}`)),
  // The same person actions on a window still leased to its job (active).
  ...IDS.flatMap(id=>['aroute','atab','asignout','adialog'].map(a=>`${a}:${id}`)),
  'resolveOuts','resolveClosed','review','cancel','close'
];
async function step(x,action){
  const {w,world}=x,[op,id,arg]=action.split(':');
  const r=id?held(w,id):null;
  if(op==='acq'){
    if(arg==='nopage'){const orig=world.context.bind(world);world.context=b=>{const c=orig(b);c.newPageThrows=true;c.closeThrowsOnce=true;world.context=orig;return c;};}
    else world.arm(arg);
    const got=await w.acquire(id);return got?'runner':got;
  }
  if(op==='rel'){const a=w.active.get(id)?.runner;if(a&&arg==='unsafe')a.page.surface='form';if(a&&arg==='close_throws')a.ctx.closeThrowsOnce=true;return w.release(id,{preserve:arg==='preserve',interrupted:arg==='interrupted'});}
  if(op==='out'){const k=w.heldKey(id);if(k!==null)w.markOut(k,{job_id:id,code:'WORKER_REVIEW_REQUIRED',report:null,since:'2026-12-05T10:00:00.000Z'});return k!==null;}
  if(op==='home'){personHome(r);return !!r;}
  if(op==='shut'){personCloseWindow(r);return !!r;}
  if(op==='signout'){for(const p of r?.ctx?.pages?.()??[])p.authed=false;return !!r;}
  if(op==='route'){if(r?.page&&!r.page.closed)r.page.url_=origin+'/#/chart';return !!r;}
  if(op==='tab'||op==='tabform'){if(!r?.ctx||r.ctx.closed)return false;foreignPage(world,r.ctx,{surface:op==='tab'?'home':'form'});return true;}
  if(op[0]==='a'&&['aroute','atab','asignout','adialog'].includes(op)){
    const a=w.active.get(id)?.runner;if(!a?.page||a.page.closed)return false;
    if(op==='aroute')a.page.url_=origin+'/#/chart';else if(op==='asignout')a.page.authed=false;else if(op==='adialog')a.page.surface='dialog';else foreignPage(world,a.ctx);
    return true;
  }
  if(op==='popup'){if(!r?.ctx||r.ctx.closed)return false;await r.ctx.newPage();return true;}
  if(op==='forms'){for(const p of r?.ctx?.pages_??[])p.forms=FORMS[arg];return !!r;}
  if(op==='autoclose'){const k=w.heldKey(id);return k===null?null:w.autoCloseHeld(k,{job:{filters:{report:'patient-documents',action:'index',patid:'000999'}},error:{code:'WORKER_REVIEW_REQUIRED'}});}
  if(op==='resolveOuts')return w.resolveOuts();
  if(op==='resolveClosed')return w.resolveClosed();
  if(op==='review')return w.reviewResolved();
  if(op==='cancel')return w.cancel();
  if(op==='close')return w.close();
  throw new Error('unknown action '+action);
}
// Plain data for one step's outcome and the pool after it.
const outcome=async(x,action)=>{
  let res;try{res={value:await step(x,action)};}catch(e){res={error:e?.code??'uncoded',message:String(e?.message)};}
  for(const k of ['value'])if(res[k]&&typeof res[k]==='object')res[k]=JSON.parse(JSON.stringify(res[k]));
  const {w,world}=x;
  return {action,...res,pool:observePool(w,world),status:JSON.parse(JSON.stringify(w.status(),(k,v)=>k==='at'&&typeof v==='string'?'time':v)),homeChecks:[...w.held.values()].map(r=>r?.homeCheck?.state??null),
    pages:world.pages.map(p=>[p.tag,p.closed,p.url_,p.surface,p.authed])};
};
// Runs one history in a fresh world with evidence off or on (an in-memory journal); returns every observation.
export async function runHistory(history,on){
  const files=new Map();
  const fs={async stat(f){if(!files.has(f))throw Object.assign(new Error('missing'),{code:'ENOENT'});return {size:Buffer.byteLength(files.get(f))};},async rename(a,b){files.set(b,files.get(a));files.delete(a);},async appendFile(f,t){files.set(f,(files.get(f)||'')+t);}};
  const stop=configureSwitchEvidence({dir:'evidence',enabled:on,fs});
  try{
    const world=new TraceWorld(),owner=world.owner(),w=new BrowserWorkers(owner,2,{autoClose:true}),x={world,owner,w};
    const steps=[];for(const a of history)steps.push(await outcome(x,a));
    // Let fire-and-forget evidence reads settle, then flush.
    for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));
    await stop();
    const journal=[...files.values()].join('').split('\n').filter(Boolean);
    return {steps,calls:world.calls,windowActions:world.windowActions,journal};
  }finally{await stop();}
}
// The guard comparison. Returns the evidence reads the on-run added.
export function compareRuns(off,on,history){
  const ctx=JSON.stringify(history);
  assert.deepEqual(on.steps,off.steps,ctx);
  assert.deepEqual(on.windowActions,off.windowActions,ctx);
  assert.deepEqual(off.journal,[],ctx);
  // With every Home switch off and evidence off, nothing reads the Home-content count and no fence read happens outside
  // teardownFence (whose reads appear in both runs).
  const extra=[];
  const byPage=calls=>{const m=new Map();for(const [tag,what] of calls){if(!m.has(tag))m.set(tag,[]);m.get(tag).push(what);}return m;};
  const a=byPage(off.calls),b=byPage(on.calls);
  for(const tag of new Set([...a.keys(),...b.keys()])){
    const want=a.get(tag)||[],got=b.get(tag)||[];let i=0;
    for(const c of got){if(i<want.length&&want[i]===c){i++;continue;}assert.ok(EVIDENCE_READS.has(c),`${ctx}: page ${tag} has an added call ${c}`);extra.push(c);}
    assert.equal(i,want.length,`${ctx}: page ${tag} lost calls ${JSON.stringify(want.slice(i))}`);
  }
  if(HOME_BLOCKER_FORMS.every(f=>HOME_BLOCKER_SWITCHES[f]!==true))assert.ok(!off.calls.some(([,c])=>c==='evaluate:homeFormsInPage'),ctx);
  return extra;
}
// Every action, with the ones that lead to an examined moment (a window set aside, a person at Home, the examination)
// drawn more often.
const LIKELY=IDS.flatMap(id=>[`acq:${id}:ok`,`rel:${id}:preserve`,`home:${id}`,`out:${id}`,`popup:${id}`,`autoclose:${id}`]).concat(['resolveOuts','review','cancel']);
const PREFIXES=[[],['acq:a:ok','rel:a:preserve','home:a'],['acq:a:ok','acq:b:ok','rel:a:preserve','home:a','out:a'],['acq:a:ok','rel:a:preserve','home:a','popup:a'],['acq:a:ok','acq:b:ok']];
const history=fc.tuple(fc.constantFrom(...PREFIXES),fc.array(fc.oneof({weight:2,arbitrary:fc.constantFrom(...ACTIONS)},{weight:3,arbitrary:fc.constantFrom(...LIKELY)}),{maxLength:14})).map(([p,h])=>[...p,...h]);
// Histories that reach each examined moment early (a retained window, a person at Home, the moment itself).
const SEEDED=[
  ['acq:a:ok','rel:a:preserve','home:a','out:a','resolveOuts'],
  ['acq:a:ok','rel:a:preserve','home:a','forms:a:typed','out:a','resolveOuts'],
  ['acq:a:ok','rel:a:preserve','home:a','forms:a:throw','review'],
  ['acq:a:ok','rel:a:preserve','home:a','popup:a','autoclose:a'],
  ['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:frame','autoclose:a'],
  ['acq:a:ok','rel:a:preserve','home:a','tab:a','out:a','resolveOuts','review'],
  ['acq:a:ok','acq:b:ok','cancel'],
  ['acq:a:ok','route:b','acq:b:extra','cancel'],
  ['acq:a:ok','rel:a:preserve','shut:a','resolveClosed'],
];

export async function guard({runs,seeded=SEEDED}){
  const kinds={};let extraReads=0,histories=0;
  const check=async h=>{
    const off=await runHistory(h,false),on=await runHistory(h,true);
    extraReads+=compareRuns(off,on,h).length;histories++;
    for(const [k,v] of Object.entries(summarizeSwitchEvidence(on.journal).kinds))kinds[k]=(kinds[k]||0)+v.n;
  };
  for(const h of seeded)await check(h);
  await fc.assert(fc.asyncProperty(history,check),{numRuns:runs});
  return {kinds,extraReads,histories};
}

test('switch evidence | Clean Home (DEFECT-WORKERS-07, DEFECT-REPORT-06) | GUARD: with switch_evidence on and off, every step result, pool state, window action and per-page call sequence is identical except added read-only Home-content counts; off adds nothing',async()=>{
  const g=await guard({runs:600});
  assert.ok(g.kinds.home_classify>0,JSON.stringify(g));
  assert.ok(g.kinds.home_teardown>0,JSON.stringify(g));
});

test('switch evidence | Clean Home | TESTED | what is recorded: the classifier\'s counts and verdicts, the retained-window proof\'s counts, state and the stricter state',async()=>{
  // Auto-close of a Home window with a blank popup: counts, today's kind, the kind with every switch on.
  const typed=await runHistory(['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:typed','autoclose:a'],true);
  const s=summarizeSwitchEvidence(typed.journal);
  assert.deepEqual(s.kinds.home_classify.distinct.map(d=>d.facts),[{typed_text:2,save_control:0,frame:0,read:'ok',today:'home_clean',stricter:'unknown'}]);
  assert.equal(typed.steps.at(-1).value.closed,true);
  // Out-resolution of a window a person returned to Home: verified today, refused by the stricter proof.
  const out=await runHistory(['acq:a:ok','rel:a:preserve','home:a','forms:a:save','out:a','resolveOuts'],true);
  assert.equal(out.steps.at(-1).value,1);
  assert.deepEqual(summarizeSwitchEvidence(out.journal).kinds.home_teardown.distinct.map(d=>d.facts),[{typed_text:0,save_control:1,frame:0,read:'ok',today:'verified',stricter:'home_content'}]);
  const clean=await runHistory(['acq:a:ok','rel:a:preserve','home:a','out:a','resolveOuts'],true);
  assert.deepEqual(summarizeSwitchEvidence(clean.journal).kinds.home_teardown.distinct.map(d=>d.facts),[{typed_text:0,save_control:0,frame:0,read:'ok',today:'verified',stricter:'verified'}]);
  const bad=await runHistory(['acq:a:ok','rel:a:preserve','home:a','forms:a:throw','out:a','resolveOuts'],true);
  assert.deepEqual(summarizeSwitchEvidence(bad.journal).kinds.home_teardown.distinct.map(d=>d.facts),[{read:'unreadable',today:'verified',stricter:'home_content'}]);
  // A window still showing its form never reaches the content point: no read, no record.
  const form=await runHistory(['acq:a:ok','rel:a:unsafe','out:a','resolveOuts'],true);
  assert.equal(summarizeSwitchEvidence(form.journal).kinds.home_teardown,undefined);
  assert.ok(!form.calls.some(([,c])=>c==='evaluate:homeFormsInPage'));
  // Off: the same histories make no count read and write nothing.
  for(const h of [['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:typed','autoclose:a'],['acq:a:ok','rel:a:preserve','home:a','forms:a:save','out:a','resolveOuts']]){
    const off=await runHistory(h,false);
    assert.deepEqual(off.journal,[]);assert.ok(!off.calls.some(([,c])=>c==='evaluate:homeFormsInPage'));
  }
});

test('switch evidence | shutdown abort (DEFECT-WORKERS-04) | GUARD: cancel() closes the same windows in the same order with evidence on and off; the only addition is one fence read per window at Home',async()=>{
  const g=await guard({runs:400,seeded:[...SEEDED,['acq:a:ok','acq:b:ok','cancel','acq:a:ok'],['acq:a:surface','acq:b:ok','cancel']]});
  assert.ok(g.kinds.careful_cancel>0,JSON.stringify(g));
});
test('switch evidence | shutdown abort | TESTED | what is recorded: the inventory in hand, the fence read, and whether CAREFUL_CANCEL would close (would_abort) or keep the window',async()=>{
  const facts=async h=>summarizeSwitchEvidence((await runHistory(h,true)).journal).kinds.careful_cancel?.distinct.map(d=>[d.n,d.facts]);
  const fenceReads=r=>r.calls.filter(([,c])=>c==='evaluate:fence').length;
  // Two workers at clean Home: the careful rule would close both too.
  assert.deepEqual(await facts(['acq:a:ok','acq:b:ok','cancel']),[[2,{pages:1,one_page:true,url_home:true,read:'ok',fence_home:true,fence_logout:true,fence_divine:true,fence_clear:true,in_time:true,would_abort:true}]]);
  // A page that left Home, or a second page: kept by the careful rule, decided from the inventory alone (no read).
  const routed=await runHistory(['acq:a:ok','aroute:a','cancel'],true);
  assert.deepEqual(summarizeSwitchEvidence(routed.journal).kinds.careful_cancel.distinct.map(d=>d.facts),[{pages:1,one_page:true,url_home:false,read:'skipped',would_abort:false}]);
  assert.equal(fenceReads(routed),0);
  assert.deepEqual(await facts(['acq:a:ok','atab:a','cancel']),[[1,{pages:2,one_page:false,url_home:true,read:'skipped',would_abort:false}]]);
  // At Home but signed out or behind a dialog: the fence read says so, and the careful rule would keep the window.
  assert.deepEqual(await facts(['acq:a:ok','asignout:a','cancel']),[[1,{pages:1,one_page:true,url_home:true,read:'ok',fence_home:true,fence_logout:false,fence_divine:true,fence_clear:true,in_time:true,would_abort:false}]]);
  assert.deepEqual(await facts(['acq:a:ok','adialog:a','cancel']),[[1,{pages:1,one_page:true,url_home:true,read:'ok',fence_home:true,fence_logout:true,fence_divine:true,fence_clear:false,in_time:true,would_abort:false}]]);
  // Every window is still closed, in the same order, with or without the evidence.
  for(const h of [['acq:a:ok','acq:b:ok','cancel'],['acq:a:ok','adialog:a','acq:b:ok','atab:b','cancel']]){
    const on=await runHistory(h,true),off=await runHistory(h,false);
    assert.deepEqual(on.windowActions,off.windowActions);assert.equal(off.windowActions.filter(([a])=>a==='close').length,2);
    assert.equal(fenceReads(off),0);assert.deepEqual(off.journal,[]);
  }
});

test('switch evidence | person tabs (DEFECT-WORKERS-06) | GUARD: review and out-resolution return and keep the same windows with evidence on and off; the only additions are Page.opener() lookups',async()=>{
  const g=await guard({runs:400,seeded:[...SEEDED,['acq:a:ok','rel:a:preserve','home:a','tab:a','review'],['acq:a:ok','rel:a:preserve','home:a','popup:a','tab:a','out:a','resolveOuts','autoclose:a']]});
  assert.ok(g.kinds.keep_person_tabs>0,JSON.stringify(g));
});
test('switch evidence | person tabs | TESTED | what is recorded: pages in the window, pages the connector did not open, and would_keep; the window is returned exactly as today',async()=>{
  const facts=async h=>{const r=await runHistory(h,true);return {last:r.steps.at(-1).value,facts:summarizeSwitchEvidence(r.journal).kinds.keep_person_tabs?.distinct.map(d=>[d.n,d.facts])};};
  // A person's Ctrl+T tab at Home in a retained window: today the window is returned with the tab; the rule would keep it.
  assert.deepEqual(await facts(['acq:a:ok','rel:a:preserve','home:a','tab:a','out:a','resolveOuts']),{last:1,facts:[[1,{site:'resolve_out',pages:2,person_pages:1,provable:true,would_keep:true}]]});
  // Only the connector's own pages (its anchor and a popup it opened): nothing to keep.
  assert.deepEqual(await facts(['acq:a:ok','rel:a:preserve','home:a','popup:a','review']),{last:false,facts:[[1,{site:'review',pages:2,person_pages:0,provable:true,would_keep:false}]]});
  assert.deepEqual(await facts(['acq:a:ok','rel:a:preserve','shut:a','resolveClosed']),{last:1,facts:[[1,{site:'resolve_closed',pages:0,person_pages:0,provable:true,would_keep:false}]]});
  // Off: no opener lookup and no record (out-resolution itself never asks for an opener).
  const off=await runHistory(['acq:a:ok','rel:a:preserve','home:a','tab:a','out:a','resolveOuts','review'],false);
  assert.equal(off.calls.filter(([,c])=>c==='opener').length,0);assert.deepEqual(off.journal,[]);
  const on=await runHistory(['acq:a:ok','rel:a:preserve','home:a','tab:a','out:a','resolveOuts','review'],true);
  assert.ok(on.calls.some(([,c])=>c==='opener'));
});
// Inventories as in prop-workers-pool's DEFECT-WORKERS-06 property: pages owned or not, opener none / throws / another page,
// closed or not, ownership record present or missing.
const inventory=fc.record({n:fc.integer({min:1,max:4}),owned:fc.array(fc.boolean(),{minLength:4,maxLength:4}),closed:fc.array(fc.boolean(),{minLength:4,maxLength:4}),
  opener:fc.array(fc.oneof(fc.constant('none'),fc.constant('throws'),fc.integer({min:0,max:3})),{minLength:4,maxLength:4}),record:fc.boolean()});
const build=inv=>{
  const pages=Array.from({length:inv.n},(_,i)=>({i,isClosed:()=>inv.closed[i]&&i>0}));
  for(const p of pages)p.opener=async()=>{const o=inv.opener[p.i];if(o==='throws')throw new Error('x');return o==='none'?null:pages[o]??null;};
  const owned=new Set(pages.filter(p=>inv.owned[p.i]));
  return {pages,r:inv.record?{ownedPages:owned}:{}};
};
test('switch evidence | person tabs | PROVED-BOUNDED | would_keep is exactly what KEEP_PERSON_TABS (connectorOwnsAll) would decide, and the evidence never changes the ownership record',async()=>{
  let kept=0,returned=0;
  await fc.assert(fc.asyncProperty(inventory,async inv=>{
    const a=build(inv),before=a.r.ownedPages?[...a.r.ownedPages]:null;
    const f=await personTabFacts(a.r,a.pages,'review');
    assert.deepEqual(a.r.ownedPages?[...a.r.ownedPages]:null,before);
    const b=build(inv),owns=await connectorOwnsAll(b.r,b.pages);
    assert.equal(f.would_keep,!owns,JSON.stringify(inv));
    if(f.provable)assert.equal(f.person_pages>0,!owns);
    f.would_keep?kept++:returned++;
  }),{numRuns:600});
  assert.ok(kept>50&&returned>50,JSON.stringify({kept,returned}));
});

// Dec 5 2026 (review): the classifier's count read is never awaited. A Home page whose count read never settles must not
// delay or change the classification: with setTimeout mocked (so the 4 s budget can never run out), autoCloseHeld and
// classifyWorker settle after the same number of event-loop rounds, with the same result and the same closes, evidence on
// or off. An awaited read would never settle here.
async function rounds(promise){
  let done=false,value;promise.then(v=>{done=true;value=v;},e=>{done=true;value={error:String(e?.message)};});
  for(let i=0;i<300;i++){if(done)return {rounds:i,value};await new Promise(r=>setImmediate(r));}
  return {rounds:'unsettled'};
}
async function classifyTicks(on,forms,how){
  const fs={async stat(){throw Object.assign(new Error('missing'),{code:'ENOENT'});},async rename(){},async appendFile(){}};
  const stop=configureSwitchEvidence({dir:'evidence',enabled:on,fs});
  try{
    const world=new TraceWorld(),owner=world.owner(),w=new BrowserWorkers(owner,2,{autoClose:true}),x={world,owner,w};
    for(const a of ['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:'+forms])await step(x,a);
    const key=w.heldKey('a'),r=w.held.get(key),job={filters:{report:'patient-documents',action:'index',patid:'000999'}},error={code:'WORKER_REVIEW_REQUIRED'};
    mock.timers.enable({apis:['setTimeout']});
    let res;
    try{
      res=await rounds(how==='classify'?classifyWorker(r,{job,error,...(on?{observe:()=>{}}:{})}).then(c=>({harmless:c.harmless,reason:c.reason??null,rule:c.rule??null,kinds:c.kinds??null})):w.autoCloseHeld(key,{job,error}));
    }finally{mock.timers.reset();}
    return {...res,windowActions:world.windowActions,countReads:world.calls.filter(([,c])=>c==='evaluate:homeFormsInPage').length};
  }finally{await stop();}
}
test('switch evidence | Clean Home | GUARD (review, Dec 5 2026): a count read that never settles changes nothing: classifyWorker and autoCloseHeld settle in the same number of rounds with the same result and closes, evidence on or off',async()=>{
  for(const how of ['classify','autoclose'])for(const forms of ['hang','zero','typed','throw']){
    const off=await classifyTicks(false,forms,how),on=await classifyTicks(true,forms,how);
    const ctx=JSON.stringify({how,forms});
    assert.notEqual(off.rounds,'unsettled',ctx);
    assert.equal(on.rounds,off.rounds,ctx);
    assert.deepEqual(on.value,off.value,ctx);
    assert.deepEqual(on.windowActions,off.windowActions,ctx);
    assert.equal(off.countReads,0,ctx);assert.equal(on.countReads,1,ctx);
    if(how==='autoclose')assert.equal(off.value.closed,true,ctx);
  }
  // The record arrives when the read settles: a failed read, or one that loses to the close, is 'unreadable'; a read that
  // never settles records nothing.
  const failed=await runHistory(['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:throw','autoclose:a'],true);
  assert.deepEqual(summarizeSwitchEvidence(failed.journal).kinds.home_classify.distinct.map(d=>d.facts),[{read:'unreadable',today:'home_clean',stricter:'unknown'}]);
  assert.equal(failed.steps.at(-1).value.closed,true);
  const lost=await runHistory(['acq:a:ok','rel:a:preserve','home:a','popup:a','forms:a:hang','autoclose:a'],true);
  assert.deepEqual(summarizeSwitchEvidence(lost.journal).kinds.home_classify.distinct.map(d=>d.facts),[{read:'unreadable',today:'home_clean',stricter:'unknown'}]);
  assert.equal(lost.steps.at(-1).value.closed,true);
  const hung=await runHistory(['acq:a:ok','rel:a:preserve','home:a','forms:a:hang','autoclose:a'],true);
  assert.equal(summarizeSwitchEvidence(hung.journal).kinds.home_classify,undefined);
  assert.deepEqual(hung.steps.at(-1).value,{closed:false,reason:'clean_home'});
});
