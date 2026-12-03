import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestServer as createServer} from './test-vault.mjs';

const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-20',programs:['ALL'],format:'xlsx'};
const packageVersion=JSON.parse(await readFile(fileURLToPath(new URL('./package.json',import.meta.url)),'utf8')).version;
const req=(app,p,{method='GET',token=app.token,body}={})=>fetch(app.base+p,{method,headers:{...(token?{'X-PCNX-Token':token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body!==undefined?JSON.stringify(body):undefined}).then(async r=>({status:r.status,data:await r.json()}));
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function until(fn,ms=2000){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw Error('condition not reached');await new Promise(r=>setTimeout(r,5));}}

test('the reported version comes from package.json in every status surface',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  let app;
  try{
    app=await createServer({port:0,stateDir,downloads,runner:{status:async()=>({state:'ready'}),close:async()=>{}},alertWebhook:''});
    assert.equal((await req(app,'/api/health')).data.version,packageVersion);
    assert.equal((await req(app,'/api/status')).data.version,packageVersion);
  }finally{await app?.close();await rm(stateDir,{recursive:true,force:true});}
});

test('idle admin shutdown refuses any browser surface that is not verified Home, and closes only when it is',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  let app,closedApp,stopping;
  const stoppedAt=new Promise(r=>{stopping=r;});
  let closes=0,stopped=0,surface={safe:false,reason:'form_open'};
  try{
    const runner={status:async()=>({state:'ready'}),close:async()=>{closes++;},shutdownSurface:async()=>surface};
    app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:'',onStop:()=>{stopped++;stopping();}});
    // Queue flags are clear, yet an open form, an unknown surface or a dialog must refuse with the runner's reason.
    for(const reason of ['form_open','surface_unknown','not_at_home','dialog_open']){
      surface={safe:false,reason};
      const refused=await req(app,'/admin/shutdown',{method:'POST'});
      assert.equal(refused.status,409);assert.equal(refused.data.busy,true);assert.equal(refused.data.reason,reason);
      assert.equal(app.queue.closing,false);assert.equal(app.queue.busy,false);
    }
    assert.equal(closes,0);assert.equal(stopped,0);

    // A verified Home surface lets the handover proceed; the browser closes once.
    surface={safe:true,reason:'home'};
    const ok=await req(app,'/admin/shutdown',{method:'POST'});
    assert.equal(ok.status,200);assert.deepEqual(ok.data,{stopping:true,version:packageVersion});
    await stoppedAt;
    assert.equal(closes,1);assert.equal(stopped,1);assert.equal(app.queue.closing,true);
  }finally{if(stopped===0)await app?.close();await rm(stateDir,{recursive:true,force:true});}

  // A runner that cannot verify its surface at all is treated as unsafe, never as idle.
  const stateDir2=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads2=path.join(stateDir2,'downloads');await mkdir(downloads2);
  try{
    closedApp=await createServer({port:0,stateDir:stateDir2,downloads:downloads2,runner:{status:async()=>({state:'ready'}),close:async()=>{closes++;}},alertWebhook:'',onStop:()=>{stopped++;}});
    const unverifiable=await req(closedApp,'/admin/shutdown',{method:'POST'});
    assert.equal(unverifiable.status,409);assert.equal(unverifiable.data.reason,'surface_unverifiable');
    assert.equal(closes,1);assert.equal(stopped,1);
    assert.equal(closedApp.queue.closing,false);
  }finally{await closedApp?.close();await rm(stateDir2,{recursive:true,force:true});}
});

// Writes the headers, lets the server start on the request, runs act() while the body is still outstanding, then sends the body.
function postWithDelayedBody(app,p,body,act){
  const payload=Buffer.from(JSON.stringify(body)),port=new URL(app.base).port;
  return new Promise((resolve,reject)=>{
    const out=http.request({host:'127.0.0.1',port,path:p,method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json','Content-Length':payload.length}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',c=>{text+=c;});res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));
    });
    out.on('error',reject);out.flushHeaders();
    setTimeout(()=>Promise.resolve().then(act).then(()=>out.end(payload),reject),30);
  });
}

test('a body that finishes arriving after shutdown began is refused before the browser or store is touched',async()=>{
  // Connect is the browser route; the census read covers the store-only body readers.
  for(const p of ['/api/session/open','/api/data/census']){
    const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
    let app,connects=0,stopped=false,markStopped;
    const stoppedAt=new Promise(r=>{markStopped=r;});
    try{
      const runner={status:async()=>({state:'ready'}),close:async()=>{},shutdownSurface:async()=>({safe:true,reason:'home'}),connect:async()=>{connects++;return {state:'ready'};}};
      app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:'',onStop:()=>{stopped=true;markStopped();}});
      const reply=await postWithDelayedBody(app,p,{},async()=>{assert.equal((await req(app,'/admin/shutdown',{method:'POST'})).status,200);});
      assert.equal(reply.status,503,p);assert.equal(reply.data.code,'STOPPING',p);
      assert.equal(connects,0,p);
      await stoppedAt;assert.equal(stopped,true);
    }finally{if(!stopped)await app?.close();await rm(stateDir,{recursive:true,force:true});}
  }
});

test('the browser slot is held while the shutdown surface is checked, so no job can start before the close decision',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const verify=deferred();let runs=0,stopped=0,stopping;
  const stoppedAt=new Promise(r=>{stopping=r;});
  let app;
  try{
    const runner={status:async()=>({state:'ready'}),close:async()=>{},run:async()=>{runs++;return {synthetic:true};},shutdownSurface:async()=>{await verify.promise;return {safe:true,reason:'home'};}};
    app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:'',onStop:()=>{stopped++;stopping();}});
    const pending=req(app,'/admin/shutdown',{method:'POST'});
    await until(()=>app.queue.busy===true);
    // A new job is accepted into the queue but cannot start while the slot is held.
    const queued=app.queue.submit(filters);
    await new Promise(r=>setTimeout(r,50));
    assert.equal(queued.state,'queued');assert.equal(app.store.count(['running']),0);assert.equal(runs,0);
    verify.resolve();
    assert.equal((await pending).status,200);
    // Checked before the delayed close, because the store is closed once the process hook runs.
    assert.equal(runs,0);assert.equal(app.store.job(queued.id).state,'queued');assert.equal(app.queue.closing,true);
    await stoppedAt;
  }finally{if(stopped===0)await app?.close();await rm(stateDir,{recursive:true,force:true});}
});

test('admin shutdown requires the token, refuses while work or a hold is active, then closes the browser and stops cleanly',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const gate=deferred();let closes=0,stopped=0;
  let app,stopping;
  const stoppedAt=new Promise(r=>{stopping=r;});
  try{
    const runner={status:async()=>({state:'ready'}),close:async()=>{closes++;},run:async()=>{await gate.promise;return {synthetic:true};},shutdownSurface:async()=>({safe:true,reason:'home'})};
    app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:'',onStop:()=>{stopped++;stopping();}});

    // Unauthenticated callers cannot stop the service.
    assert.equal((await req(app,'/admin/shutdown',{method:'POST',token:''})).status,401);
    assert.equal((await req(app,'/admin/shutdown',{method:'POST',token:'wrong'})).status,401);
    assert.equal(stopped,0);

    // A running job refuses the handover; nothing is closed.
    const j=app.queue.submit(filters);
    await until(()=>app.store.count(['running'])===1);
    const busy=await req(app,'/admin/shutdown',{method:'POST'});
    assert.equal(busy.status,409);assert.equal(busy.data.busy,true);
    assert.equal(closes,0);assert.equal(stopped,0);
    gate.resolve();assert.equal((await app.queue.wait(j.id)).state,'complete');

    // A hold refuses the handover too, even with no job running.
    app.queue.startHold('sign_in',{code:'SIGN_IN_REQUIRED'});
    const held=await req(app,'/admin/shutdown',{method:'POST'});
    assert.equal(held.status,409);assert.equal(held.data.busy,true);assert.equal(stopped,0);
    app.queue.resume();

    // Idle: the response names the version, then the browser closes and the process hook runs once.
    const ok=await req(app,'/admin/shutdown',{method:'POST'});
    assert.equal(ok.status,200);assert.deepEqual(ok.data,{stopping:true,version:packageVersion});
    await stoppedAt;
    assert.equal(closes,1);assert.equal(stopped,1);
    assert.equal(app.queue.closing,true);
  }finally{if(stopped===0)await app?.close();await rm(stateDir,{recursive:true,force:true});}
});


test('admin shutdown never exits after failed browser cleanup and retains the stopping lease',async()=>{
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-admin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const gate=deferred();let app,stopped=0,released=0,attempted=0;const prior=process.exitCode;
  try{
    const runner={status:async()=>({state:'ready'}),shutdownSurface:async()=>({safe:true,reason:'home'}),close:async()=>{attempted++;await gate.promise;}};
    const ownershipKernel={lease:async()=>({owner:{},valid:()=>true,release:async()=>{released++;}})};
    app=await createServer({port:0,stateDir,downloads,runner,ownershipKernel,alertWebhook:'',shutdownAbortMs:20,onStop:()=>{stopped++;}});
    assert.equal((await req(app,'/admin/shutdown',{method:'POST'})).status,200);
    await until(()=>attempted===1);await until(()=>process.exitCode===1);
    assert.equal(stopped,0);assert.equal(released,0);assert.equal(app.server.listening,true);assert.equal(app.queue.closing,true);
    assert.equal((await req(app,'/api/jobs',{method:'POST',body:filters})).status,503);
    assert.equal(app.store.count(['running','queued']),0);
    gate.resolve();await app.close();assert.equal(released,1);assert.equal(stopped,0);assert.equal(app.server.listening,false);
  }finally{gate.resolve();process.exitCode=prior;await app?.close();await rm(stateDir,{recursive:true,force:true});}
});
