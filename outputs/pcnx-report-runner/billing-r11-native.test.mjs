import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {BillingLifetime} from './billing-lifetime.mjs';
import {billingCDP} from './billing-cdp.mjs';

test('r11 CDP gateway rejects discovery and unauthenticated or wrong-token clients',async()=>{
  const gateway=await billingCDP();
  try {
    const base=gateway.url.replace('ws:','http:').replace('/cdp','');
    for(const p of ['/json','/json/version','/json/list'])assert.equal((await fetch(base+p)).status,404);
    for(const headers of [{},{'X-PCNX-Job-Token':'wrong'}])await assert.rejects(chromium.connectOverCDP(gateway.url,{headers,timeout:2000}),/403/);
  }finally{await gateway.close();}
});

test('r11 an unauthenticated idle TCP connection cannot delay gateway cleanup',async()=>{
  const gateway=await billingCDP(),url=new URL(gateway.url),socket=net.connect(+url.port,url.hostname);
  socket.on('error',()=>{});await new Promise(r=>socket.once('connect',r));
  const at=Date.now();await gateway.close();assert.ok(Date.now()-at<2000);socket.destroy();
});

test('r11 native atomic Job, authenticated CDP pipes, teardown and profile removal',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r11-native-')),kernel=new BillingKernel(undefined,undefined,{resolve:()=>{throw Error('OFFLINE_TEST');}}),lease=await kernel.lease(dir);
  let browser,life,row;
  t.after(async()=>{try{if(row){await kernel.terminate(row);await kernel.finish(row);}}finally{await lease.release();await rm(dir,{recursive:true,force:true});}});
  // Only this synthetic Chromium receives the offline guard; native containment/transport is unchanged.
  const privateDir=path.join(dir,'private');
  life=new BillingLifetime(privateDir,{kernel,owner:lease.owner,valid:lease.valid});row=life.begin('native-synthetic');
  browser=await kernel.launch(row,{chromium},privateDir);await life.register(row);
  const ctx=await browser.newContext({serviceWorkers:'block'});await ctx.route('**/*',r=>r.abort());
  const page=await ctx.newPage();await page.setContent('<h1>Synthetic</h1>');assert.equal(await page.locator('h1').innerText(),'Synthetic');
  assert.ok(await kernel.active(row)>0);assert.equal((await readdir(path.join(privateDir,'billing-profiles',row.marker))).includes('DevToolsActivePort'),false);
  await browser.close();await kernel.terminate(row);assert.equal(await kernel.active(row),0);await life.finish(row);row=null;
  assert.deepEqual(await readdir(path.join(privateDir,'billing-profiles')),[]);assert.equal(life.unresolved(),false);assert.equal(kernel.transports.size,0);
  const marker=life.state.events.at(-1).marker,old=path.join(privateDir,'billing-profiles',marker),foreign=path.join(privateDir,'billing-profiles','unverified');
  await mkdir(old);await writeFile(path.join(old,'synthetic'),'leftover');await mkdir(foreign);
  const restored=new BillingLifetime(privateDir,{kernel,owner:lease.owner,valid:lease.valid});await restored.cleanProfiles();
  assert.deepEqual(await readdir(path.join(privateDir,'billing-profiles')),['unverified']);
});
