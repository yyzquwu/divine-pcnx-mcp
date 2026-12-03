// Helpers for prop-workers*.test.mjs. Builds on proof-workers-support.mjs (the invariant agent's fake browser world, in
// which the REAL BrowserWorkers class runs). Added here:
//  - ProbeWorld: fake pages that also answer the reads the REAL Runner.workerTeardownHome / homeProof / liveAuthenticated
//    make (locator().count(), getByRole().isVisible(), locator('body').innerText()), so held-window teardown can run the
//    real proof instead of a patched one. Every read records its selector, so a test can show what the proof looks at.
//  - patchProbes: proof-workers-support's probe patch, optionally keeping the real workerTeardownHome.
//  - retain / foreignPage / fakeQueue helpers.
// Synthetic only: no patient data, no network, no real browser.
import {Runner,origin} from './report.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {holdPolicy} from './hold-policy.mjs';
import {World,patchRunnerProbes,HOME,personHome,personCloseWindow} from './proof-workers-support.mjs';

export {HOME,personHome,personCloseWindow,origin};

export class ProbeWorld extends World{
  constructor(o){super(o);this.selectors=new Set();}
  page(ctx){
    const p=super.page(ctx),w=this;
    // typed: a person typed into a contenteditable / textarea on this page (nothing the proof selectors match).
    p.typed=false;
    p.locator=sel=>({
      async count(){w.selectors.add(sel);await w.tick();if(p.closed)throw new Error('Target closed');
        if(/niam/.test(sel))return p.authed?0:1;
        if(/dialog|nxSubmitButton/.test(sel))return p.surface==='home'?0:1;
        return 0;},
      async innerText(){w.selectors.add(sel);await w.tick();if(p.closed)throw new Error('Target closed');return p.banner===false?'':'AVPM | DIVI | Synthetic';}
    });
    p.getByRole=(role,{name}={})=>({async isVisible(){w.selectors.add(`role=${role}[name=${name}]`);await w.tick();if(p.closed)return false;
      if(name==='Logout')return !!p.authed&&p.surface!=='dialog';
      if(name==='Discard')return p.surface==='form';
      return false;}});
    return p;
  }
}

// Patch the Runner's page probes (proof-workers-support), but keep the real workerTeardownHome when asked.
export function patchProbes({realTeardown=true}={}){
  const real=Runner.prototype.workerTeardownHome;
  const restore=patchRunnerProbes();
  if(realTeardown)Runner.prototype.workerTeardownHome=real;
  return restore;
}

export function makePool({limit=2,autoClose=false}={}){
  const world=new ProbeWorld(),owner=world.owner(),w=new BrowserWorkers(owner,limit,{autoClose});
  return {world,owner,w};
}

// Lease a worker for id and set it aside with the given page surface; returns {key,r}.
export async function retain(w,id,{surface='form'}={}){
  const r=await w.acquire(id);r.page.surface=surface;
  await w.release(id,{preserve:true});
  return {key:w.heldKey(id),r};
}

// A page a person opened in the worker's context (Ctrl+T): not created through the connector's newPage, so not owned.
export function foreignPage(world,ctx,{url=HOME,surface='home'}={}){
  const p=world.page(ctx);p.url_=url;p.surface=surface;ctx.pages_.push(p);return p;
}

// The smallest queue settleWorkerHold needs.
export function fakeQueue(w,cfg={}){
  return {workers:w,policy:holdPolicy(cfg),store:{save(){},jobs:()=>[]},holds:[],alerts:{},holdStats:{auto_closed:0},pauseReason:null,workerHoldGlobal:false,
    startHold(kind,o){this.holds.push({kind,code:o?.code});return true;}};
}
