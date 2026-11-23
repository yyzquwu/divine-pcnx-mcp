import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {acquireBillingPage} from './billing-session.mjs';
import {Runner} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {jobsRead} from './jobs-read.mjs';
import {authTelemetry} from './billing-auth.mjs';

for(const [phase,host,destination,diagnoseNetsmartHost=false]of [
  ['startup','android.clients.google.com','google_service'],
  ['sign_in','aadcdn.msauth.net','microsoft_static_cdn'],
  ['sign_in','assets.netsmartcloud.com','netsmart_other_subdomain'],
  ['export','login.microsoftonline.com','microsoft_other'],
  ['sign_in','53594e5448455449435f534543524554.blocked.example','other'],
  ['sign_in','synthetic-missing.netsmartcloud.com','netsmart_other_subdomain',true],
  ['sign_in','synthetic.secret.netsmartcloud.com','netsmart_other_subdomain',true]
])test(`r16 native ${phase} ${destination} opt-in=${diagnoseNetsmartHost} ${diagnoseNetsmartHost?host:''}: zero delivery, bounded diagnostics, durable hold and teardown`,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r16-native-')),priv=path.join(dir,'private');await mkdir(priv);
  execFileSync(process.env.PCNX_POWERSHELL,['-NoProfile','-File',path.join(import.meta.dirname,'billing-r14-cert.ps1'),dir],{windowsHide:true});
  const cert=await readFile(path.join(dir,'cert.pem')),key=await readFile(path.join(dir,'key.pem'));
  const pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const seen=[],resolved=[],sockets=new Set();
  const server=https.createServer({cert,key},(req,res)=>{seen.push(req.headers.host);res.setHeader('Content-Type','text/html');res.end('<link rel="icon" href="data:,"><div>AVPM | DIVI | SYNTHETIC</div><button>Logout</button><input aria-label="What can I help you find?">');});
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const kernel=new BillingKernel(undefined,undefined,{resolve:h=>{resolved.push(h);return{host:'127.0.0.1',port:server.address().port};}}),lease=await kernel.lease(dir);
  const request=kernel.guardian.request;kernel.guardian.request=(mode,v)=>request(mode,mode==='launch'?{...v,command:v.command+' --ignore-certificate-errors-spki-list='+pin}:v);
  const r=new Runner(dir);Object.assign(r,{pw:{chromium},billingStateDir:priv,billingOwnership:{kernel,...lease}});
  r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async name=>{assert.equal(name,'session');return{version:2,storage_state:{cookies:[],origins:[]},session_storage:{}};}}});
  let store=new Store(path.join(dir,'jobs.sqlite'));const q=new Queue(store,r,dir);
  t.after(async()=>{q.closing=true;store.close();for(const row of r.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}await lease.release();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
  const startup=kernel.verifyStartup.bind(kernel);
  // Repeated owned checks must not mask the later real refusal, durable hold or teardown.
  kernel.verifyStartup=async(b,row,profile)=>{await startup(b,row,profile);await startup(b,row,profile);};
  if(phase==='startup'){
    const verify=kernel.verifyStartup.bind(kernel);
    // Native startup-context request after the real startup checks, before any restored context.
    kernel.verifyStartup=async(b,row,profile)=>{await verify(b,row,profile);const p=await b.contexts()[0].newPage();await p.goto('https://'+host+'/SYNTHETIC_SECRET').catch(()=>{});};
  }
  q.billing=async(_r,_f,id,update)=>{
    const task=await acquireBillingPage(r,{job:id,probe:phase!=='export',diagnoseNetsmartHost,update:auth=>update('Synthetic diagnostic',{auth})});
    try{
      await Promise.race([task.page.evaluate(h=>{new Image().src='https://'+h+'/SYNTHETIC_SECRET';},host),task.interrupted]).catch(()=>{});
      await Promise.race([task.interrupted,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('DENIAL_NOT_OBSERVED')),5000);timer.unref();})]);
    }finally{await task.release();}
  };
  const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
  t.diagnostic(JSON.stringify({phase,destination,state:job.state,code:job.code,auth:job.performance.auth,held:q.paused,resolved_denied:resolved.includes(host),delivered_denied:seen.includes(host),owners:r.billingLifetime.state.owners.length,proxies:kernel.proxies.size,transports:kernel.transports.size,profiles:await readdir(path.join(priv,'billing-profiles'))}));
  assert.equal(job.state,'failed');assert.equal(job.code,'EGRESS_DENIED');assert.equal(q.pauseReason,'report_review');assert.match(job.message,/connection was refused/);
  const auth=job.performance.auth;assert.equal(auth.egress_failure,'destination_refused');
  const detail=`${phase}.${phase==='startup'?'browser_startup':'page_correlated'}.${destination}`;assert.ok(auth.egress_denial_details[detail]>0,JSON.stringify(auth));
  assert.equal(resolved.includes(host),false);assert.equal(seen.includes(host),false);
  assert.equal(auth.enterprise_clicks,0);assert.equal(auth.events.some(e=>e.code==='teardown_verified'),true);
  if(phase==='startup'){assert.equal(auth.home_verified,false);assert.equal(auth.events.some(e=>e.code==='context_created'),false);}
  assert.equal(r.billingLifetime.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);
  store.close();store=new Store(path.join(dir,'jobs.sqlite'));assert.ok(store.queueReview());
  const surfaces=JSON.stringify([store.job(job.id),jobsRead(store,{ids:[job.id]}),authTelemetry(store.job(job.id).performance.auth),store.queueReview()]);
  const expected=diagnoseNetsmartHost&&host==='synthetic-missing.netsmartcloud.com'?host:undefined;
  assert.equal(auth.denied_netsmart_host,expected);
  assert.equal(jobsRead(store,{ids:[job.id]}).jobs[0].performance.auth.denied_netsmart_host,expected);
  for(const secret of [...(expected?[]:[host]),'SYNTHETIC_SECRET','53594e5448455449435f534543524554']){assert.equal(surfaces.includes(secret),false);assert.equal((await readFile(path.join(dir,'jobs.sqlite'))).includes(Buffer.from(secret)),false);}
  t.diagnostic(JSON.stringify({phase,destination,detail:auth.egress_denial_details,held:true,denied_delivery:0,owners:0}));
});
