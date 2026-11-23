import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash,randomUUID} from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {BILLING_LOCAL_STATE,billingResolverFlag,verifyBillingDNS} from './billing-dns.mjs';

// Every address in these controls is an owned ephemeral loopback listener. The
// positive control changes only this empty synthetic browser and cannot restore a
// session. Secure mode has no system-DNS fallback; its sole template is literal IP.
for(const name of ['protected','secure-control','literal-endpoint-blocked','resolver-exception','local-state-mode','local-state-template','local-state-missing','effective-mode'])test('DNS native '+name,{timeout:60000},async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'billing-dns-')),certDir=path.join(dir,'cert'),evidence=path.join(dir,'evidence');
  await mkdir(certDir);await mkdir(evidence);
  execFileSync(process.env.PCNX_POWERSHELL||'pwsh.exe',['-NoProfile','-File',path.join(import.meta.dirname,'billing-r14-cert.ps1'),certDir],{windowsHide:true});
  const cert=await readFile(path.join(certDir,'cert.pem')),key=await readFile(path.join(certDir,'key.pem'));
  const pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const sockets=new Set(),resolved=[];let wire=0,dohConnections=0,queries=0,appRequests=0,browser,kernel,lease,finished=false,stimulusOutcome=null;
  const doh=https.createServer({cert,key},(req,res)=>{
    const chunks=[];req.on('data',b=>chunks.push(b));req.on('end',()=>{
      const data=req.method==='POST'?Buffer.concat(chunks):Buffer.from(new URL(req.url,'https://127.0.0.1').searchParams.get('dns')||'','base64url');
      if(data.length<12){res.writeHead(400);res.end();return;}
      queries++;wire+=data.length;const answer=Buffer.from(data);answer.writeUInt16BE(0x8183,2);answer.fill(0,6,12);
      res.writeHead(200,{'content-type':'application/dns-message'});res.end(answer);
    });
  });
  const app=https.createServer({cert,key},(_req,res)=>{appRequests++;res.end('SYNTHETIC_PROXY_OK');});
  for(const server of [doh,app]){server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));if(server===doh)dohConnections++;});await new Promise(r=>server.listen(0,'127.0.0.1',r));}
  const template=`https://127.0.0.1:${doh.address().port}/dns-query`,netlog=path.join(evidence,'netlog.json');
  const row={marker:randomUUID(),containment:'windows-job-v1'};
  t.after(async()=>{
    if(kernel?.guardian&&!finished){await kernel.terminate(row);await kernel.finish(row,dir);}
    await browser?.close().catch(()=>{});await lease?.release();
    for(const s of sockets)s.destroy();await Promise.all([doh,app].map(server=>new Promise(r=>server.close(r))));
    await rm(certDir,{recursive:true,force:true});
  });
  kernel=new BillingKernel(undefined,undefined,{resolve:host=>{resolved.push(host);return {host:'127.0.0.1',port:app.address().port};}});lease=await kernel.lease(dir);
  const request=kernel.guardian.request;
  kernel.guardian.request=async(mode,value)=>{
    if(mode!=='launch')return request(mode,value);
    const profile=path.join(dir,'billing-profiles',row.marker),flag=billingResolverFlag(kernel.proxies.get(row.marker).url);
    let command=value.command;assert.equal(command.split('"'+flag+'"').length,2);
    if(['secure-control','literal-endpoint-blocked','effective-mode'].includes(name))await writeFile(path.join(profile,'Local State'),JSON.stringify({dns_over_https:{mode:'secure',templates:template}}));
    if(['secure-control','literal-endpoint-blocked'].includes(name)){
      // Resolve exactly one synthetic name through the local DoH detector and
      // permit exactly its literal-IP endpoint. Every other target stays blocked.
      const endpoint=name==='secure-control'?'MAP 127.0.0.1:'+doh.address().port+' 127.0.0.1, ':'';
      command=command.replace('"'+flag+'"','"'+flag.replace('=MAP ','=EXCLUDE dns-control.example, '+endpoint+'MAP ')+'"');
    }
    if(name==='resolver-exception')command=command.replace('"'+flag+'"','"'+flag.replace('=MAP ','=MAP blocked.example 127.0.0.1, MAP ')+'"');
    return request(mode,{...value,command:command+' --ignore-certificate-errors-spki-list='+pin+' "--log-net-log='+netlog+'"'});
  };
  const startup=kernel.verifyStartup.bind(kernel);
  kernel.verifyStartup=async(b,r,profile)=>{
    browser=b;
    if(['secure-control','literal-endpoint-blocked'].includes(name)){await assert.rejects(verifyBillingDNS(b),{code:'EGRESS_DENIED'});return;}
    if(name==='effective-mode')await writeFile(path.join(profile,'Local State'),JSON.stringify(BILLING_LOCAL_STATE)); // Disk says off; loaded resolver still says secure.
    if(name==='local-state-mode')await writeFile(path.join(profile,'Local State'),JSON.stringify({dns_over_https:{mode:'automatic',templates:''}}));
    if(name==='local-state-template')await writeFile(path.join(profile,'Local State'),JSON.stringify({dns_over_https:{mode:'off',templates:template}}));
    if(name==='local-state-missing')await writeFile(path.join(profile,'Local State'),'{}');
    return startup(b,r,profile);
  };
  if(!['protected','secure-control','literal-endpoint-blocked'].includes(name)){
    await assert.rejects(kernel.launch(row,{chromium},dir,()=>{}),{code:'EGRESS_DENIED'});
    assert.equal(dohConnections,0);assert.equal(wire,0);assert.equal(queries,0);assert.equal(appRequests,0);assert.deepEqual(resolved,[]);
  }else{
    browser=await kernel.launch(row,{chromium},dir,()=>{});
    const page=await browser.contexts()[0].newPage();
    await page.goto('chrome://net-internals/#dns',{timeout:15000});
    const expected=name==='literal-endpoint-blocked'?'net::ERR_DNS_SECURE_RESOLVER_HOSTNAME_RESOLUTION_FAILED':'net::ERR_NAME_NOT_RESOLVED';
    stimulusOutcome=await page.evaluate(async expected=>{
      const {sendWithPromise}=await import('chrome://resources/js/cr.js');
      let timer;
      try{
        await Promise.race([sendWithPromise('resolveHost','dns-control.example'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('SYNTHETIC_DNS_CONTROL_TIMEOUT')),10000);})]);
      }catch(error){
        // The sink intentionally returns NXDOMAIN; the blocked endpoint has its
        // own exact transport error. Timeout and every other rejection still fail.
        if((typeof error==='string'?error:error?.message)!==expected)throw error;
        return expected;
      }finally{clearTimeout(timer);}
      throw Error('SYNTHETIC_DNS_UNEXPECTED_SUCCESS');
    },expected);
    assert.equal(stimulusOutcome,expected);
    if(name==='secure-control'){assert.ok(dohConnections>0,'LOCAL DOH DETECTOR SAW NO CONNECTION');assert.ok(wire>0,'LOCAL DOH DETECTOR SAW NO DNS BYTES');assert.ok(queries>0,'LOCAL DOH DETECTOR SAW NO DNS REQUEST');assert.deepEqual(resolved,[]);}
    else if(name==='literal-endpoint-blocked'){
      // Even deliberately enabled DoH cannot connect to a literal-IP endpoint
      // when the exact owned-proxy MAP is its only permitted socket mapping.
      assert.equal(dohConnections,0,'LITERAL-IP DOH CONNECTED OUTSIDE OWNED PROXY');assert.equal(wire,0,'LITERAL-IP DOH BYPASSED RESOLVER RULES');assert.equal(queries,0);assert.deepEqual(resolved,[]);
    }else{
      await page.goto('https://lasapcnx.netsmartcloud.com/synthetic-dns-control',{timeout:15000});
      assert.equal(await page.textContent('body'),'SYNTHETIC_PROXY_OK');
      assert.ok(appRequests>0);assert.ok(resolved.length>0);assert.ok(resolved.every(h=>h==='lasapcnx.netsmartcloud.com'));
      assert.equal(dohConnections,0,'DOH CONNECTED OUTSIDE OWNED PROXY');assert.equal(wire,0,'DOH BYPASSED OWNED PROXY');assert.equal(queries,0);
    }
    await page.close();
  }
  // Explicit CDP Browser.close lets Chrome finish its NetLog writer. Playwright's
  // close() on this attached browser only disconnects its transport. CDP closure
  // can precede child exit, so drain the exact owned Job before touching handles.
  // Any timeout fails; t.after retains ownership-based forced cleanup on failure.
  let closeTimer,closeAck='completed';
  const closeNative=(async()=>{
    const cdp=await browser.newBrowserCDPSession();
    try{await cdp.send('Browser.close');}
    catch(error){
      if(!/^(?:cdpSession\.send: )?Target page, context or browser has been closed$/.test(error?.message||''))throw error;
      closeAck='target_closed'; // Accepted only after the exact owned Job drains below.
    }
  })();
  try{await Promise.race([closeNative,new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(Error('SYNTHETIC_DNS_CLOSE_TIMEOUT')),15000);})]);}
  finally{clearTimeout(closeTimer);}
  const until=Date.now()+15000;
  while(await kernel.active(row)){assert.ok(Date.now()<until,'SYNTHETIC_DNS_JOB_DRAIN_TIMEOUT');await new Promise(r=>setTimeout(r,50));}
  await kernel.terminate(row);await kernel.finish(row,dir);finished=true;
  if(name!=='secure-control'){assert.equal(dohConnections,0);assert.equal(wire,0);assert.equal(queries,0);}
  const log=JSON.parse(await readFile(netlog,'utf8'));
  const types=log.constants.logEventTypes,sources=log.constants.logSourceType;
  const configs=log.events.filter(e=>e.type===types.DNS_CONFIG_CHANGED),dohEvents=log.events.filter(e=>e.source?.type===sources.DNS_OVER_HTTPS);
  assert.ok(configs.length>0,'NO NATIVE DNS CONFIGURATION EVIDENCE');
  if(name==='protected'){assert.ok(configs.every(e=>e.params.secure_dns_mode===0),'EFFECTIVE DOH MODE WAS NOT OFF');assert.equal(dohEvents.length,0,'NATIVE DOH REQUEST WAS CREATED');}
  if(['secure-control','literal-endpoint-blocked'].includes(name)){assert.ok(configs.some(e=>e.params.secure_dns_mode===2));assert.ok(dohEvents.length>0,'DOH CHALLENGE DID NOT REACH NATIVE DNS TRANSPORT');}
  const result={case:name,stimulus_outcome:stimulusOutcome,graceful_close:true,close_ack:closeAck,detector_connections:dohConnections,dns_message_bytes:wire,doh_queries:queries,app_requests:appRequests,resolved,secure_dns_modes:configs.map(e=>e.params.secure_dns_mode),doh_events:dohEvents.length,owners_active:await kernel.active(row),proxies:kernel.proxies.size,transports:kernel.transports.size};
  // NetLog and compact evidence contain synthetic execution only; no session is loaded.
  await writeFile(path.join(evidence,'result.json'),JSON.stringify(result,null,2));t.diagnostic(JSON.stringify(result));
  assert.equal(result.owners_active,0);assert.equal(result.proxies,0);assert.equal(result.transports,0);
});
