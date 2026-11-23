import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,rm,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {Runner,origin} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {verifyBillingWebRTC} from './billing-webrtc.mjs';

const home='<div>AVPM | DIVI | FICTIONAL REVIEW</div><button>Logout</button><input aria-label="What can I help you find?">';
for(const mode of ['webrtc-deadline','nonce-deadline','refusal-with-deadline','delivery-with-deadline','teardown-failed','launch-limit','late-connect','late-refusal'])test('r16f native terminal startup: '+mode,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r16c-native-')),priv=path.join(dir,'private');await mkdir(priv);
  const kernel=new BillingKernel(undefined,undefined,{resolve:()=>mode==='late-connect'?new Promise(()=>{}):assert.fail('UPSTREAM_RESOLVED')}),lease=await kernel.lease(dir),browsers=[],markers=[],restored=[];
  let q,store,r,launches=0,checks=0,requests=0,udp,bytes=0;
  const emit=http.Server.prototype.emit,finish=kernel.finish.bind(kernel),create=dgram.createSocket;
  t.after(async()=>{
    http.Server.prototype.emit=emit;dgram.createSocket=create;kernel.finish=finish;if(q)q.closing=true;
    for(const b of browsers)await b.close().catch(()=>{});
    for(const row of r?.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}
    await lease.release();store?.close();await rm(dir,{recursive:true,force:true});
  });
  const request=kernel.guardian.request;
  kernel.guardian.request=async(m,v)=>{
    if(m==='launch'){
      assert.equal(launches,0,'startup must never reserve a second native launch');
      launches++;markers.push(v.marker);
      if(mode==='delivery-with-deadline'){
        const f=path.join(priv,'billing-profiles',v.marker,'Default','Preferences'),prefs=JSON.parse(await readFile(f));delete prefs.webrtc;await writeFile(f,JSON.stringify(prefs));
        v={...v,command:v.command.replace('"--webrtc-ip-handling-policy=disable_non_proxied_udp"','')};
      }
    }
    return request(m,v);
  };
  if(mode==='delivery-with-deadline'){
    // Test-only misconfiguration bypasses static checks; the real behavioral
    // verifier must still refuse a deadline miss with actual native UDP delivery.
    kernel.verifyStartup=verifyBillingWebRTC;
    dgram.createSocket=(...a)=>{udp=create(...a);udp.on('message',b=>bytes+=b.length);return udp;};
  }
  if(mode.startsWith('nonce'))http.Server.prototype.emit=function(event,...a){
    if(event==='request'&&/^http:\/\/pcnx-egress-check\.invalid\//.test(a[0].url)){checks++;return true;}
    return emit.call(this,event,...a);
  };
  const pw={chromium:{connectOverCDP:async(...a)=>{
    const b=await chromium.connectOverCDP(...a);browsers.push(b);const nc=b.newContext.bind(b);
    b.newContext=async options=>{const started=Date.now();
      const ctx=await nc(options);
      if(options.storageState){restored.push(markers.at(-1));await ctx.route('**/*',rt=>{requests++;assert.equal(new URL(rt.request().url()).origin,origin);return rt.fulfill({contentType:'text/html',body:home});});}
      else if(!mode.startsWith('nonce')){
        const np=ctx.newPage.bind(ctx);ctx.newPage=async()=>{
          const p=await np();p.setContent=()=>new Promise((resolve,reject)=>{
            setTimeout(resolve,Math.max(0,started+5010-Date.now()));
            p.once('close',()=>reject(Error('SYNTHETIC_CLOSED')));
            if(mode==='refusal-with-deadline')p.goto('http://blocked.example/').catch(()=>{});
            if(mode==='delivery-with-deadline')p.evaluate(port=>{window.pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:'+port}]});pc.createDataChannel('x');return pc.createOffer().then(o=>pc.setLocalDescription(o));},udp.address().port).catch(()=>{});
          });return p;
        };
      }
      return ctx;
    };return b;
  }}};
  r=new Runner(dir);Object.assign(r,{pw,billingStateDir:priv,billingOwnership:{kernel,...lease}});
  r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async n=>{assert.equal(n,'session');return {version:2,storage_state:{cookies:[],origins:[]},session_storage:{}};}}});
  const life=billingLifetime(r);
  if(mode==='launch-limit'){life.state.launches=Array(59).fill(Date.now());life.save();}
  if(mode.startsWith('late-'))kernel.finish=async(row,...args)=>{
    const proxy=kernel.proxies.get(row.marker);assert.ok(proxy.retryableStartup());
    const u=new URL(proxy.url);
    await new Promise((resolve,reject)=>{
      const socket=net.connect(+u.port,u.hostname);socket.on('error',reject);
      socket.once('connect',()=>socket.write(mode==='late-connect'?'CONNECT lasapcpcnx.netsmartcloud.com:443 HTTP/1.1\r\nHost: lasapcpcnx.netsmartcloud.com:443\r\n\r\n':'GET http://blocked.example/ HTTP/1.1\r\nHost: blocked.example\r\n\r\n'));
      const until=Date.now()+1000,check=()=>{if(!proxy.retryableStartup()){socket.destroy();resolve();}else if(Date.now()>=until){socket.destroy();reject(Error('SYNTHETIC_REQUEST_NOT_OBSERVED'));}else setTimeout(check,5);};check();
    });
    await finish(row,...args);
  };
  if(mode==='teardown-failed')kernel.finish=async()=>{throw Error('SYNTHETIC_TEARDOWN_FAILURE');};
  store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,r,dir);
  const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id),auth=job.performance.auth;
  t.diagnostic(JSON.stringify({mode,launches,checks,restored:restored.length,requests,udp_bytes:bytes,state:job.state,code:job.code,auth,held:q.paused}));
  assert.equal(launches,1);assert.equal(new Set(markers).size,1);
  assert.equal(job.state,'failed');assert.equal(q.paused,true);assert.equal(restored.length,0);assert.equal(requests,0);
  assert.equal(auth.startup_retries,undefined);
  assert.equal(job.code,mode==='teardown-failed'?'BILLING_SESSION_CLOSE_FAILED':'EGRESS_DENIED');
  const reopened=new Store(path.join(dir,'jobs.sqlite'));assert.ok(reopened.queueReview());reopened.close();
  if(mode==='refusal-with-deadline')assert.equal(auth.egress_denials.non_allowlisted,1);
  if(mode==='delivery-with-deadline')assert.ok(bytes>0);else assert.equal(bytes,0);
  if(mode!=='teardown-failed'){assert.equal(life.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);assert.ok(auth.events.some(e=>e.code==='teardown_verified'));}
  else assert.equal(life.state.owners.length,1);
});
