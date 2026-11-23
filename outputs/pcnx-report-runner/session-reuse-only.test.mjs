import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Runner,origin} from './report.mjs';
import {createServer} from './server.mjs';
import {Vault,closeVaultWorkers} from './vault.mjs';
import {chromium} from 'playwright';

function fixture({authenticated=true,dialog=false,closeFails=false}={}) {
  const calls=[];
  const page={context:()=>shadowFreeContext,url:()=>`${origin}/#/home`,isClosed:()=>false,goto:async()=>calls.push('navigate'),
    evaluate:async()=>({home:true,logout:authenticated,divine:authenticated,clear:!dialog}),
    getByRole:(_, {name})=>({isVisible:async()=>authenticated&&name==='Logout',click:async()=>assert.fail('Unexpected click')}),
    locator:s=>({count:async()=>dialog&&s.includes('dialog')?1:0,innerText:async()=>authenticated?'AVPM | DIVI | Fixture':'Sign in'})};
  const ctx={pages:()=>[page],newPage:async()=>page,addInitScript:async()=>{},setDefaultTimeout(){},setDefaultNavigationTimeout(){}};
  let connected=true;
  const browser={isConnected:()=>connected,newContext:async()=>ctx,on(){},close:async()=>{calls.push('close');if(closeFails)throw Error('Fixture teardown failed');connected=false;}};
  const runner=new Runner('unused',{chromium:{launch:async()=>{calls.push('launch');return browser;}}},{localVault:async()=>({cfg:{reuse_session:true},vault:{load:async key=>{
    assert.equal(key,'session');calls.push(key);return {cookies:[],origins:[]};
  }}})});
  runner.signIn=async()=>assert.fail('Credential path must not run');
  return {runner,page,ctx,browser,calls};
}

test('reuse adopts a proven checkpoint and recognizes existing clean Home without relaunching',async()=>{
  const {runner,page,calls}=fixture();
  await runner.restoreSessionOnly(()=>true);
  assert.equal(runner.page,page);
  assert.deepEqual(calls,['session','launch','navigate']);
  await runner.restoreSessionOnly(()=>true);
  assert.deepEqual(calls,['session','launch','navigate']);
});

test('expired checkpoint and open dialog preserve owned state and never sign in',async()=>{
  const expired=fixture({authenticated:false});
  await assert.rejects(expired.runner.restoreSessionOnly(()=>true),{code:'SESSION_REUSE_UNAVAILABLE'});
  assert.equal(expired.runner.page,null);
  assert.deepEqual(expired.calls,['session','launch','navigate','close']);
  const open=fixture({dialog:true});
  Object.assign(open.runner,{browser:open.browser,page:open.page,ctx:open.ctx});
  await assert.rejects(open.runner.restoreSessionOnly(()=>true),{code:'SESSION_REUSE_UNAVAILABLE'});
  assert.equal(open.runner.page,open.page);
  assert.deepEqual(open.calls,[]);
});

test('work arriving during verification prevents adoption and teardown failure is retained',async()=>{
  const race=fixture();let reads=0;
  await assert.rejects(race.runner.restoreSessionOnly(()=>++reads===1),{code:'SESSION_REUSE_UNAVAILABLE'});
  assert.equal(race.runner.page,null);
  assert.equal(race.calls.at(-1),'close');
  const unknown=fixture({authenticated:false,closeFails:true});
  await assert.rejects(unknown.runner.restoreSessionOnly(()=>true),{code:'SESSION_REUSE_CLEANUP_UNVERIFIED'});
  assert.equal(unknown.runner.sessionRestoreBrowser,unknown.browser);
});

test('loopback endpoint owns the queue slot, refuses overlap and preserves an existing hold',async()=>{
  const stateDir=await mkdtemp(join(tmpdir(),'pcnx-session-reuse-test-')),downloads=join(stateDir,'downloads');
  await mkdir(downloads);
  await mkdir(join(stateDir,'private'));
  const billingFile=join(stateDir,'private','billing-lifetime.json');
  await writeFile(billingFile,JSON.stringify({version:1,owners:[],launches:[],signins:[],events:[],disabled:true}));
  let entered,finish;
  const started=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>finish=resolve);
  const runner={restoreSessionOnly:async idle=>{assert.equal(idle(),true);entered();await gate;},close:async()=>{}};
  const app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:''});
  const post=(body={})=>fetch(app.base+'/api/session/reuse',{method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  try {
    assert.equal((await post({interactive:true})).status,400);
    const first=post();
    assert.equal(await Promise.race([started.then(()=>true),first.then(()=>false)]),true);
    assert.equal((await post()).status,409);
    finish();assert.deepEqual(await (await first).json(),{state:'ready',session_reuse_only:true});
    assert.equal(JSON.parse(await readFile(billingFile,'utf8')).disabled,true);
    app.queue.startHold('report_review',{code:'WORKER_REVIEW_REQUIRED'});
    assert.equal((await post()).status,409);
    assert.equal(app.queue.pauseReason,'report_review');
  } finally {finish();await app.close();}
});

test('cold Chrome restores an encrypted checkpoint and waits for Home to finish rendering',async()=>{
  const stateDir=await mkdtemp(join(tmpdir(),'pcnx-reuse-chrome-')),downloads=join(stateDir,'downloads');
  await mkdir(downloads);
  const vault=new Vault(join(stateDir,'private'));
  const cookie={name:'fixture',value:'only-this-test',domain:new URL(origin).hostname,path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'Lax'};
  const checkpoint={version:2,storage_state:{cookies:[cookie],origins:[]},session_storage:{[origin]:[['fixture','restored']]}};
  let launches=0,requests=0,reads=0;const browsers=[];
  const runner=new Runner(downloads,{chromium:{launch:async options=>{
    launches++;
    const browser=await chromium.launch({...options,args:['--disable-background-networking']});
    browsers.push(browser);
    const newContext=browser.newContext.bind(browser);
    browser.newContext=async settings=>{
      const ctx=await newContext({...settings,serviceWorkers:'block'});
      await ctx.route('**/*',async route=>{
        if(route.request().url()!==`${origin}/`)return route.abort();
        requests++;
        const headers=await route.request().allHeaders();
        const valid=headers.cookie?.includes('fixture=only-this-test');
        await route.fulfill({contentType:'text/html',body:`<body>Loading<script>setTimeout(()=>{if(${!!valid}&&sessionStorage.fixture==='restored')document.body.innerHTML='AVPM | DIVI | Fixture<button>Logout</button>';},1000)</script></body>`});
      });
      return ctx;
    };
    return browser;
  }}},{localVault:async()=>({cfg:{reuse_session:true,auto_sign_in:false},vault:{
    exists:async key=>vault.exists(key),load:async key=>{assert.equal(key,'session');reads++;return vault.load(key);},save:(...args)=>vault.save(...args)
  }})});
  runner.signIn=async()=>assert.fail('The credential path must stay unused');
  const app=await createServer({port:0,stateDir,downloads,runner,alertWebhook:''});
  const headers={'X-PCNX-Token':app.token,'Content-Type':'application/json'};
  try {
    await vault.save('session',checkpoint);
    assert.equal((await runner.status()).state,'closed');
    const response=await fetch(app.base+'/api/session/reuse',{method:'POST',headers,body:'{}'});
    assert.equal(response.status,200);
    const state=await (await fetch(app.base+'/api/status',{headers})).json();
    assert.equal(state.state,'ready');
    assert.equal(state.session_surface.at_home,true);
    assert.equal(state.hold,null);
    assert.deepEqual([launches,requests,reads,state.auth_session.credential_fallback],[1,1,1,0]);
  } finally {
    try{
      for(const browser of browsers){
        try{for(const ctx of browser.contexts())await ctx.close();}
        finally{await browser.close();}
      }
      await app.close();
      assert.equal(app.server.listening,false);
      assert.equal(runner.billingOwnership.valid(),false);
    }
    finally{
      try{if(app.server.listening)await app.close();}
      finally{closeVaultWorkers();}
    }
  }
});
