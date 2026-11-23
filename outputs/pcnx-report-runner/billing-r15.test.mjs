import {trackBilling} from './billing-proof.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {BillingKernel,BILLING_PREFS,verifyBillingPrefs} from './billing-kernel.mjs';
import {verifyBillingWebRTC} from './billing-webrtc.mjs';
import {authTelemetry} from './billing-auth.mjs';
import {egressCounts,EGRESS_CATEGORIES} from './billing-egress.mjs';

test('r15 egress telemetry drops legacy hostnames and arbitrary keys and caps counts',()=>{
  const value='53594e544845544943.blocked.example';
  const auth=authTelemetry({denied_hosts:[value],egress_denials:{[value]:4,non_allowlisted:999999,ip_literal:-1,proxy_error:1.5,sign_in_host_in_export:2},egress_url:'https://'+value+'/secret?value'});
  assert.deepEqual(auth,{egress_denials:{non_allowlisted:255,sign_in_host_in_export:2},events:[]});
  assert.deepEqual(egressCounts(Object.fromEntries(EGRESS_CATEGORIES.map(k=>[k,Number.MAX_SAFE_INTEGER]))),Object.fromEntries(EGRESS_CATEGORIES.map(k=>[k,255])));
  for(const value of [undefined,'default','default_public_interface_only'])assert.throws(()=>verifyBillingPrefs({...BILLING_PREFS,webrtc:{ip_handling_policy:value}}),{code:'EGRESS_DENIED'});
});

for(const mode of ['missing-preference','ineffective-loaded-policy','protected'])test('r15 native startup '+mode,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r15-startup-')),kernel=new BillingKernel(undefined,undefined,{resolve:()=>{throw Error('OFFLINE');}}),lease=await kernel.lease(dir),row={marker:randomUUID(),containment:'windows-job-v1'};
  const record=trackBilling(t,kernel,{unprotected:mode==='ineffective-loaded-policy'}),store=new Store(path.join(dir,'jobs.sqlite')),q=new Queue(store,{},dir);
  let browser;const denied=[];
  t.after(()=>{q.closing=true;store.close();});
  t.after(async()=>{await browser?.close().catch(()=>{});await kernel.terminate(row);await kernel.finish(row,dir);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(dir,'billing-profiles')),[]);await lease.release();await rm(dir,{recursive:true,force:true});});
  q.billing=async()=>{
  if(mode==='missing-preference'){
    const verify=kernel.verifyStartup.bind(kernel);kernel.verifyStartup=async(b,r,p)=>{const f=path.join(p,'Default','Preferences'),prefs=JSON.parse(await readFile(f));delete prefs.webrtc;await writeFile(f,JSON.stringify(prefs));return verify(b,r,p);};
    await kernel.launch(row,{chromium},dir,c=>denied.push(c));assert.fail('missing preference was accepted');
  }
  if(mode==='ineffective-loaded-policy'){
    // Deliberately defeat only static checks to prove the behavioral check is live.
    kernel.verifyStartup=async()=>{};
    const request=kernel.guardian.request;kernel.guardian.request=async(m,v)=>{
      if(m==='launch'){const f=path.join(dir,'billing-profiles',row.marker,'Default','Preferences'),prefs=JSON.parse(await readFile(f));delete prefs.webrtc;await writeFile(f,JSON.stringify(prefs));v={...v,command:v.command.replace('"--webrtc-ip-handling-policy=disable_non_proxied_udp"','')};}
      return request(m,v);
    };
  }
  browser=await kernel.launch(row,{chromium},dir,c=>denied.push(c));
  if(mode==='protected'){await verifyBillingWebRTC(browser);assert.deepEqual(denied,[]);return {};}
  let rejection;try{await verifyBillingWebRTC(browser);}catch(e){rejection=e;}assert.equal(rejection?.code,'EGRESS_DENIED');
  // Independent positive wire control: the same misconfigured native browser really sends UDP.
  const udp=dgram.createSocket('udp4');let bytes=0;udp.on('message',b=>bytes+=b.length);await new Promise(r=>udp.bind(0,'127.0.0.1',r));
  const c=await browser.newContext();try{const p=await c.newPage();await p.evaluate(port=>{window.pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:'+port}]});pc.createDataChannel('x');return pc.createOffer().then(o=>pc.setLocalDescription(o));},udp.address().port);await new Promise(r=>setTimeout(r,1000));assert.ok(bytes>0);t.diagnostic(JSON.stringify({unprotected_udp_bytes:bytes,startup_rejected:true}));}finally{await c.close();await new Promise(r=>udp.close(r));}
  throw rejection;
  };
  const operation=q.billing;q.billing=async()=>{try{return await operation();}catch(e){e.auth_telemetry={reason:e.authReason,egress_failure:e.egressFailure};throw e;}};
  const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
  await browser?.close();await kernel.terminate(row);await kernel.finish(row,dir);
  const evidence=await record({job,q,dir,priv:dir,expectedFailure:mode!=='protected',teardown:await kernel.active(row)===0});
  assert.equal(evidence.proxies,0);assert.equal(evidence.transports,0);assert.deepEqual(evidence.profiles,[]);
  assert.equal(job.state,mode==='protected'?'complete':'failed');
  if(mode!=='protected'){assert.equal(job.code,'EGRESS_DENIED');assert.equal(evidence.durable_hold,true);}
});
