import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';

test('r16b native automatic retry and repeated startup verification stay local',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r16b-repeat-')),denied=[];
  const kernel=new BillingKernel(undefined,undefined,{resolve:()=>assert.fail('CHECK_RESOLVED')}),lease=await kernel.lease(dir);
  const row={marker:randomUUID(),containment:'windows-job-v1'};let browser;
  t.after(async()=>{await browser?.close().catch(()=>{});await kernel.terminate(row);await kernel.finish(row,dir);assert.equal(kernel.proxies.size,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(dir,'billing-profiles')),[]);await lease.release();await rm(dir,{recursive:true,force:true});});
  // Test-only response loss after the handler consumes the nonce. Chromium itself retries;
  // no explicit reload/navigation retry or production instrumentation is involved.
  const emit=http.Server.prototype.emit;let checks=0,dropped=false;
  http.Server.prototype.emit=function(event,...args){
    if(event==='request'&&args[0].method==='GET'&&/^http:\/\/pcnx-egress-check\.invalid\/[-a-f0-9]{36}$/.test(args[0].url)){
      checks++;if(!dropped){dropped=true;const [req,res]=args;res.end=()=>{req.socket.destroy();return res;};}
    }
    return emit.call(this,event,...args);
  };
  try{browser=await kernel.launch(row,{chromium},dir,(...v)=>denied.push(v));}
  finally{http.Server.prototype.emit=emit;t.diagnostic(JSON.stringify({checks,denied}));}
  assert.ok(checks>=2,'Chromium did not retry the dropped check response');
  const cdp=await browser.newBrowserCDPSession();
  try{const {arguments:args}=await cdp.send('Browser.getBrowserCommandLine');for(const flag of ['--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding'])assert.equal(args.filter(a=>a===flag).length,1);}
  finally{await cdp.detach();}
  await kernel.verifyStartup(browser,row,path.join(dir,'billing-profiles',row.marker));
  kernel.sessionPhase(row);
  await kernel.verifyStartup(browser,row,path.join(dir,'billing-profiles',row.marker));
  kernel.exportPhase(row);
  await kernel.verifyStartup(browser,row,path.join(dir,'billing-profiles',row.marker));
  assert.deepEqual(denied,[]);assert.equal(kernel.proxies.get(row.marker).checked(),true);
});
