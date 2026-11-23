import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {Runner,origin} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {BILLING_JQUERY_URL,BILLING_FONT_URL,BILLING_JQUERY_SRI,BILLING_JQUERY_SHA256} from './billing-static.mjs';

// Same test-only loopback resolver/SPKI exception as r14. Production policy and
// startup verification remain active; no CDN is resolved, contacted or trusted.
for(const negative of [false,true])test(`billing static native ${negative?'near-miss refuses':'pinned SRI Home'}`,{timeout:180000},async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'billing-static-native-')),priv=path.join(dir,'private');await mkdir(priv);
  let kernel,lease,runner,store,q,server;
  const sockets=new Set(),browsers=[],resolved=[],seen=[],connects=[],responses=[],pending=[],proxyPorts=new Set();
  const createServer=http.createServer;
  t.after(async()=>{
    http.createServer=createServer;if(q)q.closing=true;store?.close();
    for(const b of browsers)await b.close().catch(()=>{});
    for(const row of runner?.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}
    await lease?.release();for(const s of sockets)s.destroy();
    if(server?.listening)await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});
  });
  execFileSync(process.env.PCNX_POWERSHELL||'pwsh.exe',['-NoProfile','-File',path.join(import.meta.dirname,'billing-r14-cert.ps1'),dir],{windowsHide:true});
  const cert=await readFile(path.join(dir,'cert.pem')),key=await readFile(path.join(dir,'key.pem'));
  const pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const home='<div>AVPM | DIVI | FICTIONAL STATIC REVIEW</div><button>Logout</button><input aria-label="What can I help you find?">';
  const html=`<!doctype html><html><head><link rel="stylesheet" href="${BILLING_FONT_URL}" onload="window.fontLoaded=true"><script src="${BILLING_JQUERY_URL}${negative?'?near-miss=1':''}" integrity="${BILLING_JQUERY_SRI}" crossorigin="anonymous"></script></head><body><script>if(window.jQuery&&jQuery.fn.jquery==='3.5.0')jQuery(function(){if(window.fontLoaded)jQuery('body').html(${JSON.stringify(home)});});</script></body></html>`;
  server=https.createServer({cert,key},(req,res)=>{seen.push({host:req.headers.host,path:req.url});res.setHeader('Content-Type','text/html');res.end(html);});
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  // Passive observation of actual proxy CONNECT events; no route or decision substitution.
  http.createServer=function(...args){const s=Reflect.apply(createServer,this,args);s.on('connect',req=>connects.push({port:s.address()?.port,authority:req.url}));return s;};
  kernel=new BillingKernel(undefined,undefined,{resolve:host=>{resolved.push(host);return {host:'127.0.0.1',port:server.address().port};}});lease=await kernel.lease(dir);
  const request=kernel.guardian.request;
  kernel.guardian.request=(mode,v)=>request(mode,mode==='launch'?{...v,command:v.command+' --ignore-certificate-errors-spki-list='+pin}:v);
  const launch=kernel.launch.bind(kernel);
  kernel.launch=async(...args)=>{const b=await launch(...args);for(const p of kernel.proxies.values())proxyPorts.add(+new URL(p.url).port);return b;};
  const pw={chromium:{connectOverCDP:async(...args)=>{
    const b=await chromium.connectOverCDP(...args);browsers.push(b);const newContext=b.newContext.bind(b);
    b.newContext=async(...a)=>{const c=await newContext(...a);c.on('response',res=>{
      if(![BILLING_JQUERY_URL,BILLING_FONT_URL].includes(res.url()))return;
      pending.push((async()=>{const body=await res.body();responses.push({url:res.url(),status:res.status(),bytes:body.length,sha256:createHash('sha256').update(body).digest('hex')});})().catch(()=>responses.push({read_failed:true})));
    });return c;};return b;
  }}};
  runner=new Runner(dir);Object.assign(runner,{pw,billingStateDir:priv,billingOwnership:{kernel,...lease}});
  runner.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async()=>({version:2,storage_state:{cookies:[],origins:[]},session_storage:{}})}});
  store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,runner,dir);
  // Default Queue billing calls the actual probeBillingAuth, including its owned release.
  const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);await Promise.all(pending);
  const life=billingLifetime(runner),auth=job.performance.auth,actualConnects=connects.filter(x=>proxyPorts.has(x.port));
  assert.equal(job.attempts,1);assert.equal(life.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);
  assert.ok(browsers.every(b=>!b.isConnected()));assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);
  assert.ok(auth.events.some(e=>e.code==='startup_verified'));assert.ok(auth.events.some(e=>e.code==='teardown_verified'));
  assert.ok(resolved.length>0);assert.ok(resolved.every(h=>h===new URL(origin).hostname));
  assert.ok(seen.length>0);assert.ok(seen.every(r=>r.host===new URL(origin).hostname));
  assert.ok(actualConnects.some(c=>c.authority===new URL(origin).hostname+':443'));
  if(negative){
    assert.equal(job.state,'failed');assert.equal(job.code,'EGRESS_DENIED');assert.equal(auth.reason,'egress_denied');assert.ok(auth.egress_denials.non_allowlisted>0);
    assert.equal(q.pauseReason,'report_review');assert.ok(store.queueReview());assert.ok(actualConnects.some(c=>c.authority==='code.jquery.com:443'));
    assert.ok(!responses.some(r=>r.url===BILLING_JQUERY_URL));
  }else{
    assert.equal(job.state,'complete');assert.equal(q.paused,false);assert.equal(job.result.auth_probe,true);assert.equal(job.result.home_verified,true);assert.equal(job.result.teardown_verified,true);assert.equal(job.result.exported,false);
    assert.equal(Object.values(auth.egress_denials||{}).reduce((a,b)=>a+b,0),0);
    assert.ok(actualConnects.every(c=>c.authority===new URL(origin).hostname+':443'));
    assert.deepEqual(responses.filter(r=>r.url===BILLING_JQUERY_URL),[{url:BILLING_JQUERY_URL,status:200,bytes:89493,sha256:BILLING_JQUERY_SHA256}]);
    assert.deepEqual(responses.filter(r=>r.url===BILLING_FONT_URL),[{url:BILLING_FONT_URL,status:200,bytes:0,sha256:createHash('sha256').update('').digest('hex')}]);
    assert.ok(!responses.some(r=>r.read_failed));
  }
  t.diagnostic(JSON.stringify({case:negative?'static-near-miss':'static-sri-home',state:job.state,attempts:job.attempts,auth,asset_responses:responses,proxy_connects:actualConnects,fixture_resolved:resolved,fixture_requests:seen,owners:life.state.owners.length,proxies:kernel.proxies.size,transports:kernel.transports.size}));
});
