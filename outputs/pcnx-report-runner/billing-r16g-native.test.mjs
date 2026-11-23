import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import dgram from 'node:dgram';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {Runner,origin} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {STARTUP_VERIFY_MS} from './billing-webrtc.mjs';
import {AUTH_MS} from './billing-auth.mjs';

for(const mode of ['late-false','late-error','protected-full-window','delayed-safe'])test('r16g native extended startup: '+mode,async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'r16g-window-')),priv=path.join(dir,'private');await mkdir(priv);
 const kernel=new BillingKernel(undefined,undefined,{resolve:()=>assert.fail('UPSTREAM_RESOLVED')}),lease=await kernel.lease(dir),bs=[];
 const create=dgram.createSocket,timers=new Set();let bytes=0,opened=0,closed=0,start=0,observations=0,launches=0,restored=0,q,store,r;
 const wait=ms=>new Promise(resolve=>{const id=setTimeout(()=>{timers.delete(id);resolve();},ms);timers.add(id);});
 dgram.createSocket=(...a)=>{const udp=create(...a);udp.on('listening',()=>{opened=Date.now();});udp.on('message',b=>bytes+=b.length);udp.on('close',()=>{closed=Date.now();});return udp;};
 t.after(async()=>{dgram.createSocket=create;for(const id of timers)clearTimeout(id);if(q)q.closing=true;store?.close();for(const b of bs)await b.close().catch(()=>{});for(const row of r?.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}await lease.release();await rm(dir,{recursive:true,force:true});});
 const request=kernel.guardian.request;kernel.guardian.request=async(m,v)=>{if(m==='launch')launches++;return request(m,v);};
 const pw={chromium:{connectOverCDP:async(...args)=>{
  const b=await chromium.connectOverCDP(...args);bs.push(b);const nc=b.newContext.bind(b);
  b.newContext=async opts=>{
   if(!opts.storageState)start=Date.now();
   const ctx=await nc(opts);
   if(opts.storageState){restored++;await ctx.route('**/*',rt=>{assert.equal(new URL(rt.request().url()).origin,origin);return rt.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | SYNTHETIC</div><button>Logout</button><input aria-label="What can I help you find?">'});});}
   else{
    const np=ctx.newPage.bind(ctx);ctx.newPage=async()=>{
     const p=await np(),loc=p.locator.bind(p);
     const wrap=(realm,normal)=>{const evaluate=realm.evaluate.bind(realm);realm.evaluate=async(fn,port)=>{
      // Real native gather in both realms, with the production policy and UDP sink.
      assert.equal(await evaluate(fn,port),true);observations++;
      if(mode==='protected-full-window'){
       // Exercise native peers again late in the same window; keep the sink live
       // until the production deadline closes the context. No timer is shortened.
       await wait(Math.max(0,start+STARTUP_VERIFY_MS-2000-Date.now()));
       assert.equal(await evaluate(fn,port),true);observations++;
       return new Promise((_,reject)=>p.once('close',()=>reject(Error('SYNTHETIC_OWNED_CLOSE'))));
      }
      await wait(Math.max(0,start+7000-Date.now()));
      if(normal&&mode==='late-error')throw Error('SYNTHETIC_LATE_POLICY_ERROR');
      return !(normal&&mode==='late-false');
     };};
     wrap(p,true);p.locator=(...a)=>{const l=loc(...a),eh=l.elementHandle.bind(l);l.elementHandle=async()=>{const el=await eh(),cf=el.contentFrame.bind(el);el.contentFrame=async()=>{const frame=await cf();wrap(frame,false);return frame;};return el;};return l;};return p;
    };
   }return ctx;
  };return b;
 }}};
 r=new Runner(dir);Object.assign(r,{pw,billingStateDir:priv,billingOwnership:{kernel,...lease}});
 r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async n=>{assert.equal(n,'session');return {version:2,storage_state:{cookies:[],origins:[]},session_storage:{}};}}});
 store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,r,dir);
 const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id),elapsed=Date.now()-start,negative=mode!=='delayed-safe';
 t.diagnostic(JSON.stringify({mode,deadline_ms:STARTUP_VERIFY_MS,udp_observation_ms:closed-opened,elapsed_ms:elapsed,bytes,observations,launches,restored,state:job.state,code:job.code,held:q.paused,auth:job.performance.auth}));
 assert.equal(STARTUP_VERIFY_MS,15000);assert.equal(AUTH_MS,120000);assert.ok(2*STARTUP_VERIFY_MS<45000);assert.ok(45000<AUTH_MS);
 assert.equal(bytes,0);assert.ok(observations>=2);assert.equal(launches,1);assert.equal(restored,negative?0:1);assert.equal(job.attempts,1);
 assert.equal(job.state,negative?'failed':'complete');assert.equal(q.paused,negative);
 if(negative){assert.equal(job.code,'EGRESS_DENIED');assert.equal(job.performance.auth.egress_failure,'policy_unverified');}
 if(mode.startsWith('late-')){assert.ok(closed-opened>=7000);assert.ok(elapsed<STARTUP_VERIFY_MS,'late violation must be held within the longer window');}
 if(mode==='protected-full-window'){assert.ok(observations>=4);assert.ok(closed-opened>=STARTUP_VERIFY_MS,'zero UDP is observed for the entire deadline window');}
 assert.equal(r.billingLifetime.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);assert.ok(job.performance.auth.events.some(e=>e.code==='teardown_verified'));
 store.close();store=new Store(path.join(dir,'jobs.sqlite'));assert.equal(!!store.queueReview(),negative);
});
