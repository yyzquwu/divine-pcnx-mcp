import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {Runner,origin} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';

for(const mode of ['negative-normal','negative-opaque'])test('review native Queue must hold observed negative plus other-realm deadline: '+mode,async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'review-mixed-')),priv=path.join(dir,'private');await mkdir(priv);
 const kernel=new BillingKernel(undefined,undefined,{resolve:()=>assert.fail('UPSTREAM_RESOLVED')}),lease=await kernel.lease(dir),bs=[];
 let launches=0,negative=0,restored=0,q,store,r;
 t.after(async()=>{if(q)q.closing=true;store?.close();for(const b of bs)await b.close().catch(()=>{});for(const row of r?.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}await lease.release();await rm(dir,{recursive:true,force:true});});
 const request=kernel.guardian.request;kernel.guardian.request=async(m,v)=>{if(m==='launch')launches++;return request(m,v);};
 const pw={chromium:{connectOverCDP:async(...args)=>{
  const b=await chromium.connectOverCDP(...args);bs.push(b);const nc=b.newContext.bind(b);
  b.newContext=async opts=>{
   const ctx=await nc(opts);
   if(opts.storageState){restored++;await ctx.route('**/*',rt=>{assert.equal(new URL(rt.request().url()).origin,origin);return rt.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | SYNTHETIC</div><button>Logout</button><input aria-label="What can I help you find?">'});});}
   else if(launches===1){
    const np=ctx.newPage.bind(ctx);ctx.newPage=async()=>{
     const p=await np(),loc=p.locator.bind(p);
     const neg=async()=>{negative++;return false;},stall=()=>new Promise((_,reject)=>p.once('close',()=>reject(Error('SYNTHETIC_CLOSED'))));
     p.evaluate=mode==='negative-normal'?neg:stall;
     p.locator=(...args)=>{const l=loc(...args),eh=l.elementHandle.bind(l);l.elementHandle=async()=>{const el=await eh(),cf=el.contentFrame.bind(el);el.contentFrame=async()=>{const f=await cf();f.evaluate=mode==='negative-opaque'?neg:stall;return f;};return el;};return l;};
     return p;
    };
   }
   return ctx;
  };return b;
 }}};
 r=new Runner(dir);Object.assign(r,{pw,billingStateDir:priv,billingOwnership:{kernel,...lease}});
 r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async n=>{assert.equal(n,'session');return {version:2,storage_state:{cookies:[],origins:[]},session_storage:{}};}}});
 store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,r,dir);
 const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
 t.diagnostic(JSON.stringify({mode,negative,launches,restored,state:job.state,code:job.code,held:q.paused,auth:job.performance.auth,owners:r.billingLifetime.state.owners.length,proxies:kernel.proxies.size,transports:kernel.transports.size,profiles:await readdir(path.join(priv,'billing-profiles'))}));
 assert.equal(negative,1);assert.equal(launches,1,'a completed negative result must not authorize a second launch');assert.equal(restored,0);assert.equal(job.state,'failed');assert.equal(q.paused,true);assert.equal(job.code,'EGRESS_DENIED');assert.equal(job.performance.auth.egress_failure,'policy_unverified');assert.equal(job.performance.auth.startup_retries,undefined);
 assert.equal(r.billingLifetime.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);assert.ok(job.performance.auth.events.some(e=>e.code==='teardown_verified'));
 store.close();store=new Store(path.join(dir,'jobs.sqlite'));assert.ok(store.queueReview());
});
