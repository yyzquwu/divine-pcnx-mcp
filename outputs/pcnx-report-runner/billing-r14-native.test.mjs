import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {BillingKernel,BILLING_PREFS,verifyBillingPrefs} from './billing-kernel.mjs';
import {acquireBillingPage} from './billing-session.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {Runner,origin} from './report.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';

const home='<div>AVPM | DIVI | FICTIONAL REVIEW</div><button>Logout</button><input aria-label="What can I help you find?">';
const attacks={
  'prefs-missing':'',
  'proxy-overridden':'',
  navigation:"location.href='https://blocked.example/top'",
  redirect:"location.href='/redirect'",
  iframe:"document.body.insertAdjacentHTML('beforeend','<iframe src=\"https://blocked.example/frame\"></iframe>')",
  sandbox:"document.body.insertAdjacentHTML('beforeend','<iframe sandbox=\"allow-scripts\" src=\"https://blocked.example/sandbox\"></iframe>')",
  websocket:"new WebSocket('wss://blocked.example/socket')",
  worker:"new Worker('/worker.js')",
  image:"new Image().src='https://blocked.example/image'",
  'signin-microsoft':"fetch('https://login.microsoftonline.com/resource').then(r=>r.text()).then(t=>window.result=t).catch(()=>{})",
  'signin-netsmart':"fetch('https://auth.netsmartcloud.com/resource').then(r=>r.text()).then(t=>window.result=t).catch(()=>{})",
  allowed:"fetch('https://lasapcnx.netsmartcloud.com/resource').then(r=>r.text()).then(t=>{window.result=t})"
};
test('r14 preferences fail closed for each missing or enabled setting',()=>{
  verifyBillingPrefs(BILLING_PREFS);
  for(const keys of [['credentials_enable_service'],['profile','password_manager_enabled'],['autofill','profile_enabled'],['autofill','credit_card_enabled']])for(const value of [true,undefined]){
    const p=structuredClone(BILLING_PREFS);let o=p;for(const k of keys.slice(0,-1))o=o[k];o[keys.at(-1)]=value;
    assert.throws(()=>verifyBillingPrefs(p),{authReason:'egress_denied'});
  }
});
for(const phase of ['EXPORT','SIGN_IN'])for(const [name,script]of Object.entries(attacks)){
  if(phase==='SIGN_IN'&&['prefs-missing','proxy-overridden','websocket','worker'].includes(name))continue;
  test(`r14 real HTTPS ${phase}: ${name}`,async t=>{
    const safe=name==='allowed'||phase==='SIGN_IN'&&name.startsWith('signin-');
    const dir=await mkdtemp(path.join(os.tmpdir(),'r14-egress-')),priv=path.join(dir,'private');await mkdir(priv);
    execFileSync(process.env.PCNX_POWERSHELL||'pwsh.exe',['-NoProfile','-File',path.join(import.meta.dirname,'billing-r14-cert.ps1'),dir],{windowsHide:true});
    const cert=await readFile(path.join(dir,'cert.pem')),key=await readFile(path.join(dir,'key.pem'));
    const pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const seen=[],resolved=[],connections=new Set();
    const server=https.createServer({cert,key},(req,res)=>{
      seen.push({host:req.headers.host,path:req.url});res.setHeader('Access-Control-Allow-Origin','*');
      if(req.url==='/redirect'){res.writeHead(302,{Location:'https://blocked.example/redirect-target'});res.end();return;}
      if(req.url==='/worker.js'){res.setHeader('Content-Type','application/javascript');res.end("fetch('https://blocked.example/worker').catch(()=>{})");return;}
      res.setHeader('Content-Type','text/html');res.end(req.url==='/resource'?'allowed':home);
    });
    server.on('connection',s=>{connections.add(s);s.on('close',()=>connections.delete(s));});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const kernel=new BillingKernel(undefined,undefined,{resolve:host=>{resolved.push(host);return {host:'127.0.0.1',port:server.address().port};}}),lease=await kernel.lease(dir);
    let store,q;const browsers=[];
    t.after(async()=>{if(q)q.closing=true;store?.close();for(const b of browsers)await b.close().catch(()=>{});for(const row of r.billingLifetime?.state.owners||[]){await kernel.terminate(row);await kernel.finish(row,priv);}await lease.release();for(const s of connections)s.destroy();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});});
    if(name==='prefs-missing'){const verify=kernel.verifyStartup.bind(kernel);kernel.verifyStartup=async(b,row,profile)=>{await writeFile(path.join(profile,'Default','Preferences'),'{}');return verify(b,row,profile);};}
    const request=kernel.guardian.request;
    kernel.guardian.request=(mode,v)=>request(mode,mode==='launch'?{...v,command:v.command+' --ignore-certificate-errors-spki-list='+pin+(name==='proxy-overridden'?' --proxy-bypass-list=*':'')}:v);
    const pw={chromium:{connectOverCDP:async(...a)=>{const b=await chromium.connectOverCDP(...a);browsers.push(b);return b;}}};
    const r=new Runner(dir);Object.assign(r,{pw,billingStateDir:priv,billingOwnership:{kernel,...lease}});
    r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async()=>({version:2,storage_state:{cookies:[],origins:[]},session_storage:{}})}});
    store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,r,dir);
    q.billing=async(_r,_f,id,update)=>{
      const task=await acquireBillingPage(r,{job:id,probe:phase==='SIGN_IN',update:auth=>update('Synthetic egress',{auth})});
      try{
        await Promise.race([task.page.evaluate(script),task.interrupted]).catch(()=>{});
        if(safe)await task.page.waitForFunction(()=>window.result==='allowed');
        else await Promise.race([task.interrupted,new Promise((_,j)=>setTimeout(()=>j(Error('DENIAL_NOT_OBSERVED')),5000))]);
      }finally{await task.release();}
      return {auth:task.telemetry()};
    };
    const job=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id),life=billingLifetime(r);
    t.diagnostic(JSON.stringify({case:'r14-'+phase+'-'+name,state:job.state,auth:job.performance.auth,held:q.paused,owners:life.state.owners.length,proxies:kernel.proxies.size,transports:kernel.transports.size,resolved,seen}));
    assert.equal(life.state.owners.length,0);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(priv,'billing-profiles')),[]);
    if(safe){assert.equal(job.state,'complete');assert.equal(q.paused,false);assert.ok(seen.some(x=>x.path==='/resource'));}
    else{
      assert.equal(job.state,'failed');assert.equal(job.code,'EGRESS_DENIED');assert.equal(job.performance.auth.reason,'egress_denied');assert.equal(q.pauseReason,'report_review');
      const host=name==='signin-microsoft'?'login.microsoftonline.com':name==='signin-netsmart'?'auth.netsmartcloud.com':'blocked.example';
      if(!['prefs-missing','proxy-overridden'].includes(name)){assert.ok(job.performance.auth.egress_denials[name.startsWith('signin-')?'sign_in_host_in_export':'non_allowlisted']>0);assert.ok(!resolved.includes(host));assert.ok(!seen.some(x=>x.host===host));}
      store.close();store=new Store(path.join(dir,'jobs.sqlite'));assert.ok(store.queueReview());
    }
  });
}
