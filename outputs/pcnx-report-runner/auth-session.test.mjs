import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from './server.mjs';
import {Runner,ReportError,origin} from './report.mjs';
import {autoSignIn,bootstrapTaskSession} from './auth.mjs';
import {captureSession,installSessionStorage,sessionState,sessionStorage} from './session.mjs';

const state={cookies:[{name:'fixture',value:'synthetic-cookie',domain:new URL(origin).hostname,path:'/',expires:2100000000,httpOnly:true,secure:true,sameSite:'Lax'}],origins:[]};
const cache={version:2,storage_state:state,session_storage:{[origin]:[['fixture_auth','synthetic-session']]}};
const home='<div>AVPM | DIVI | Fictional provider</div><button>Logout</button>';

test('legacy and v2 caches retain exact expiry and reject unsupported or unscoped data',()=>{
  assert.deepEqual(sessionState(state),{version:2,storage_state:state,session_storage:{}});
  assert.deepEqual(sessionState(cache),cache);assert.equal(sessionState(cache).storage_state.cookies[0].expires,state.cookies[0].expires);
  for(const value of [null,[],{version:3,...state},{...cache,session_storage:{'https://untrusted.example':[['secret','synthetic']]}},{...cache,session_storage:{[origin]:[['broken']]}},{cookies:[{}],origins:[]}])assert.equal(sessionState(value),null);
});

test('ready authentication does not decrypt or submit saved credentials',async()=>{
  let loads=0;const r={auth:{saved:true,vault:{load:async()=>{loads++;throw Error('must not decrypt');}}},isAuthenticated:async()=>true};
  await autoSignIn(r);assert.equal(loads,0);assert.equal(r.authPending,false);
});

test('existing MFA popup is reused before enterprise login and never receives automatic input',async()=>{
  let clicks=0,loads=0,mfa=0;
  const main={on:()=>{},off:()=>{},url:()=>origin+'/#/home',isClosed:()=>false,getByRole:()=>({isVisible:async()=>true,isEnabled:async()=>true,click:async()=>{clicks++;}})};
  const popup={on:()=>{},off:()=>{},opener:async()=>main,url:()=> 'https://login.microsoftonline.com/fixture',isClosed:()=>false,locator:()=>({innerText:async()=> 'Approve sign-in request in your Authenticator'})};
  const r={auth:{saved:true,session:cache,vault:{load:async()=>{loads++;}}},page:main,ctx:{pages:()=>[main,popup]},isAuthenticated:async()=>false,noteAuth:key=>{if(key==='mfa_required')mfa++;}};
  await autoSignIn(r);await autoSignIn(r);assert.equal(clicks,0);assert.equal(loads,0);assert.equal(mfa,1);assert.equal(r.authPending,true);
});

test('checkpoint rejects incomplete authenticated-origin reads instead of publishing a partial cache',async()=>{
  let saves=0;const page={isClosed:()=>false,url:()=>origin,evaluate:async()=>{throw Error('synthetic navigation race');}},context={pages:()=>[page],storageState:async options=>{assert.equal(options.indexedDB,true);return state;}};
  const r=new Runner('unused');Object.assign(r,{page,ctx:context,auth:{cfg:{reuse_session:true},vault:{save:async()=>{saves++;}}},isAuthenticated:async()=>true});
  await assert.rejects(r.saveSession(),/session could not be captured/);assert.equal(saves,0);assert.equal(r.authStats.session_save_failed,1);
});

test('ready sessions ignore launch-mode preference and visible pending MFA survives background access',async()=>{
  let launches=0,front=0;const r=new Runner('unused',{chromium:{launch:async()=>{launches++;}}}),page={isClosed:()=>false,url:()=>origin+'/#/home',bringToFront:async()=>{front++;},getByRole:()=>({isVisible:async()=>true}),locator:()=>({count:async()=>0,innerText:async()=> 'AVPM | DIVI |'})};
  Object.assign(r,{page,ctx:{},headless:false,auth:{saved:false,cfg:{reuse_session:false,headless:true}}});
  assert.equal((await r.open({interactive:false})).state,'ready');assert.equal(r.headless,false);
  r.headless=true;assert.equal((await r.open()).state,'ready');assert.equal(front,1);assert.equal(launches,0);
  r.headless=false;r.authPending=true;page.getByRole=()=>({isVisible:async()=>false});r.signIn=async()=>{throw Error('pending flow must not restart');};
  assert.equal((await r.open({interactive:false})).state,'sign_in_required');assert.equal(r.page,page);assert.equal(launches,0);
});

test('canConnect permits saved-session-only restoration without a saved password',async()=>{
  const r=new Runner('unused',null,{localVault:async()=>({cfg:{reuse_session:true,auto_sign_in:false},vault:{exists:async name=>name==='session'}})});
  assert.equal(await r.canConnect(),true);assert.equal(await r.canAutoSignIn(),false);
});

// Synthetic Netsmart sign-in page driven through the real Runner and autoSignIn; the saved-login read is where a failure is injected.
function stuckRunner(load){
  const pg={home:false},el={isVisible:async()=>true,isEnabled:async()=>true,fill:async()=>{},click:async()=>{}};
  const page={on(){},off(){},opener:async()=>null,isClosed:()=>false,url:()=>pg.home?origin+'/#/home':'https://auth.netsmartcloud.com/login?code=SECRET-CODE',getByRole:()=>el,getByText:()=>({last:()=>el}),
    locator:()=>({isVisible:async()=>false,count:async()=>0,innerText:async()=>pg.home?'AVPM | DIVI | Synthetic':'Sign in'})};
  const r=new Runner('unused');Object.assign(r,{ctx:{pages:()=>[page]},page,headless:true,auth:{saved:true,cfg:{headless:true,reuse_session:false},vault:{load:async name=>load(name,pg)}}});
  return r;
}
const leaky=()=>Object.assign(new Error('failed https://login.microsoftonline.com/common?code=SECRET-CODE for synthetic.user@example.test with synthetic-password'),{code:'EBUSY'});

test('an unexpected failure inside automatic sign-in becomes a sign-in hold trigger with a plain message and one sanitized log line',async t=>{
  const logged=t.mock.method(console,'error',()=>{});let loads=0;
  const r=stuckRunner(async()=>{loads++;throw leaky();});
  await assert.rejects(r.open({interactive:false}),e=>e instanceof ReportError&&e.code==='SIGN_IN_REQUIRED'&&e.status===409&&!/https?:|SECRET|synthetic|EBUSY/i.test(e.message));
  assert.equal(loads,1,'no retry inside one attempt');
  assert.match(r.authMessage,/stopped unexpectedly; it will retry automatically/);assert.doesNotMatch(r.authMessage,/Signing in/);assert.equal((await r.status()).message,r.authMessage);
  const lines=logged.mock.calls.map(c=>c.arguments);assert.equal(lines.length,1);assert.equal(lines[0].length,1);
  assert.deepEqual(JSON.parse(lines[0][0]),{event:'auto_sign_in_failed',step:'credential_load',code:'EBUSY',origin:'netsmart'});
  assert.doesNotMatch(lines[0][0],/https?:|SECRET|synthetic|password|example\.test/i);
  assert.equal((await r.status()).state,'sign_in_required');
  // A later automatic attempt starts clean and can succeed on the same page.
  r.auth.vault.load=async()=>{r.page.url=()=>origin+'/#/home';return {username:'synthetic.user@example.test',password:'synthetic-password'};};
  r.page.locator=()=>({isVisible:async()=>false,count:async()=>0,innerText:async()=>'AVPM | DIVI | Synthetic'});
  assert.equal((await r.open({interactive:false})).state,'ready');assert.equal(r.authMessage,'');assert.equal(logged.mock.calls.length,1);
});

test('log classification never records the error text and falls back for non-Error throws',async t=>{
  const logged=t.mock.method(console,'error',()=>{});
  const r=stuckRunner(async()=>{throw 'https://login.microsoftonline.com/?code=SECRET-CODE';});
  await assert.rejects(r.open({interactive:false}),e=>e.code==='SIGN_IN_REQUIRED');
  assert.deepEqual(JSON.parse(logged.mock.calls[0].arguments[0]),{event:'auto_sign_in_failed',step:'credential_load',code:'Error',origin:'netsmart'});
  assert.doesNotMatch(logged.mock.calls[0].arguments[0],/https?:|SECRET/);
  const named=stuckRunner(async()=>{throw Object.assign(new Error('x'),{name:'Bad Name\n://"'});});
  await assert.rejects(named.open({interactive:false}),e=>e.code==='SIGN_IN_REQUIRED');
  assert.equal(JSON.parse(logged.mock.calls[1].arguments[0]).code,'BadName');
});

test('a page that closes during a successful sign-in click still counts as success',async t=>{
  const logged=t.mock.method(console,'error',()=>{});
  const r=stuckRunner(async(name,pg)=>{pg.home=true;throw Error('Target page, context or browser has been closed');});
  assert.equal((await r.open({interactive:false})).state,'ready');assert.equal(r.authMessage,'');assert.equal(logged.mock.calls.length,0);
});

test('an expired Microsoft rejection or MFA prompt is unchanged: no exception, no automatic retry message',async t=>{
  const logged=t.mock.method(console,'error',()=>{});
  const ms={on(){},off(){},opener:async()=>null,isClosed:()=>false,url:()=>'https://login.microsoftonline.com/x?s=SECRET-CODE',getByRole:()=>({isVisible:async()=>false}),locator:()=>({isVisible:async()=>false,count:async()=>0,innerText:async()=>'Your account or password is incorrect.'})};
  const r=new Runner('unused');Object.assign(r,{ctx:{pages:()=>[ms]},page:ms,headless:true,auth:{saved:true,cfg:{headless:true,reuse_session:false},vault:{load:async()=>({username:'u',password:'p'})}}});
  assert.equal((await r.open({interactive:false})).state,'sign_in_required');assert.match(r.authMessage,/rejected the saved login/);assert.equal(logged.mock.calls.length,0);
});

test('non-interactive connect with an unexpected sign-in failure starts the hold, counts one failure, and automatic recovery retries only after the backoff',async t=>{
  const logged=t.mock.method(console,'error',()=>{});let attempts=0,loads=0;
  const r=stuckRunner(async()=>{loads++;return null;});
  r.auth.cfg.session_identifier_sha256='a'.repeat(64);
  r.page.evaluate=async()=>false;
  r.page.on=event=>{if(event==='popup'){attempts++;throw leaky();}};
  const stateDir=await mkdtemp(path.join(tmpdir(),'pcnx-signin-')),downloads=path.join(stateDir,'downloads');await mkdir(downloads);
  const app=await createServer({port:0,stateDir,downloads,runner:r,alertWebhook:'',autoRecoverDelays:[400,400,400],autoRecoverPollMs:10});
  try{
    const h={'X-PCNX-Token':app.token},status=()=>fetch(app.base+'/api/status',{headers:h}).then(x=>x.json());
    const res=await fetch(app.base+'/api/session/open',{method:'POST',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({interactive:false})}),body=await res.json();
    assert.equal(res.status,409);assert.equal(body.code,'SIGN_IN_REQUIRED');assert.doesNotMatch(body.message,/Chrome is installed|https?:|SECRET|synthetic/i);
    let s=await status();assert.equal(s.hold.reason,'sign_in');assert.equal(s.hold.code,'SIGN_IN_REQUIRED');assert.equal(app.queue.paused,true);
    // Recovery is scheduled by the asynchronous poll, not by the session-open response.
    const scheduled=Date.now()+300;while(!s.hold.auto_recovery.next_at&&Date.now()<scheduled){await new Promise(resolve=>setTimeout(resolve,10));s=await status();}
    assert.equal(s.hold.auto_recovery.attempts,0);assert.ok(s.hold.auto_recovery.next_at,'automatic recovery is scheduled');
    assert.doesNotMatch(s.message,/Signing in/);assert.match(s.message,/retries by itself/);assert.equal(s.auto_reconnect.stopped,false);assert.equal(s.auto_reconnect.last_failure_code,'exception');assert.ok(s.auto_reconnect.next_allowed_at);
    // 0.18.45 (H): not stopped; the next automatic attempt waits for the guard's first backoff step (5 minutes).
    await new Promise(x=>setTimeout(x,1200));s=await status();
    assert.equal(s.hold.auto_recovery.stopped,null);assert.equal(s.hold.auto_recovery.attempts,0);assert.equal(app.queue.paused,true);
    assert.equal(attempts,1,'nothing retried inside the backoff');assert.equal(loads,0,'saved-session routing does not read a password');
    const lines=logged.mock.calls.map(c=>c.arguments[0]).filter(l=>typeof l==='string'&&l.includes('auto_sign_in_failed'));
    assert.equal(lines.length,1);for(const l of lines){assert.deepEqual(Object.keys(JSON.parse(l)),['event','step','code','origin']);assert.doesNotMatch(l,/https?:|SECRET|synthetic|password/i);}
  }finally{await app.close();await rm(stateDir,{recursive:true,force:true});}
});

test('isolated browser session restoration and task recovery',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  await t.test('origin-scoped initializers preserve refreshes across new tabs and navigations',async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:home}));await installSessionStorage(ctx,cache.session_storage);
      const first=await ctx.newPage();await first.goto(origin);assert.equal(await first.evaluate(()=>sessionStorage.getItem('fixture_auth')),'synthetic-session');
      await first.evaluate(()=>sessionStorage.setItem('fixture_auth','rotated-session'));await first.reload();assert.equal(await first.evaluate(()=>sessionStorage.getItem('fixture_auth')),'rotated-session');
      const second=await ctx.newPage();await installSessionStorage(second,{[origin]:[['fixture_auth','current-task-session']]},{replace:true});await second.goto(origin);assert.equal(await second.evaluate(()=>sessionStorage.getItem('fixture_auth')),'current-task-session');
      await second.evaluate(()=>sessionStorage.setItem('fixture_auth','task-refresh'));await second.reload();assert.equal(await second.evaluate(()=>sessionStorage.getItem('fixture_auth')),'task-refresh');
      await second.goto('https://untrusted.example/');assert.equal(await second.evaluate(()=>sessionStorage.length),0);
      const saved=await sessionStorage(ctx,first);assert.deepEqual(saved,{[origin]:[['fixture_auth','rotated-session']]});
    }finally{await ctx.close();}
  });
  await t.test('v2 cache restores IndexedDB and sessionStorage without credential access',async()=>{
    const seed=await browser.newContext();let r;try{
      await seed.route('**/*',route=>route.fulfill({contentType:'text/html',body:home}));const p=await seed.newPage();await p.goto(origin);
      await p.evaluate(async()=>{sessionStorage.setItem('fixture_auth','synthetic-session');await new Promise((resolve,reject)=>{const request=indexedDB.open('fixture',1);request.onupgradeneeded=()=>request.result.createObjectStore('state');request.onerror=reject;request.onsuccess=()=>{const db=request.result,tx=db.transaction('state','readwrite');tx.objectStore('state').put('synthetic-idb','token');tx.oncomplete=()=>{db.close();resolve();};tx.onerror=reject;};});});
      const snapshot=await captureSession(seed,p);let loads=0,launches=0,saves=0,restoredContext;
      const html=`<body>Starting</body><script>(async()=>{const value=await new Promise(resolve=>{const r=indexedDB.open('fixture',1);r.onsuccess=()=>{const db=r.result;if(!db.objectStoreNames.contains('state'))return resolve(null);const q=db.transaction('state').objectStore('state').get('token');q.onsuccess=()=>{db.close();resolve(q.result);};};});if(value==='synthetic-idb'&&sessionStorage.getItem('fixture_auth')==='synthetic-session')document.body.innerHTML=${JSON.stringify(home)};})();</script>`;
      const fakeBrowser={newContext:async options=>{restoredContext=await browser.newContext(options);await restoredContext.route('**/*',route=>route.fulfill({contentType:'text/html',body:html}));return restoredContext;},on:()=>{},close:async()=>restoredContext.close()};
      r=new Runner('unused',{chromium:{launch:async()=>{launches++;return fakeBrowser;}}},{prepareAuth:async()=>({cfg:{reuse_session:true,headless:true,auto_sign_in:false},saved:false,session:snapshot,vault:{exists:async n=>n==='session',load:async()=>{loads++;throw Error('no credential access');},save:async()=>{saves++;}}})});
      const result=await r.open({interactive:false});assert.equal(result.state,'ready');assert.equal(loads,0);assert.equal(r.authStats.credential_fallback,0);assert.equal(r.authStats.session_restored,1);assert.equal(launches,1);assert.equal(saves,1);
      await r.open({interactive:false});assert.equal(launches,1);assert.equal(r.authStats.browser_launches,1);assert.equal(r.authStats.session_reused,1);await r.close();assert.equal(saves,1);assert.ok(r.authStats.session_unchanged>=1);
    }finally{await r?.close();await seed.close();}
  });
  await t.test('failed task authentication invalidates stale Home; Connect refreshes only a safe anchor',async()=>{
    const ctx=await browser.newContext();try{
      let ready=true;await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:ready?home:'<p>Sign in</p>'}));const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');
      const r=new Runner('unused',null,{bootstrapTaskSession:(page,ready)=>bootstrapTaskSession(page,ready,{timeout:100})});Object.assign(r,{ctx,page:anchor,headless:false,auth:{saved:false,cfg:{reuse_session:false,headless:true}}});r.waitAuthenticated=async(page=r.page)=>r.isAuthenticated(page);
      ready=false;await assert.rejects(r.acquireTaskPage(),e=>e.code==='SIGN_IN_REQUIRED');assert.equal(r.authStats.task_pages,1);assert.equal(r.authStats.browser_launches,0);assert.equal(r.page,anchor);assert.deepEqual(ctx.pages(),[anchor]);assert.equal((await r.status()).state,'sign_in_required');ready=true;assert.equal((await r.open({interactive:false})).state,'ready');r.taskAuthInvalid={context:ctx,anchor};
      await anchor.evaluate(()=>history.replaceState(null,'','/#/form/unowned'));await assert.rejects(r.open(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(r.taskAuthInvalid.anchor,anchor);
      await anchor.evaluate(()=>history.replaceState(null,'','/#/home'));ready=true;assert.equal((await r.open()).state,'ready');assert.equal(r.taskAuthInvalid,null);assert.deepEqual(ctx.pages(),[anchor]);
      const task=await r.acquireTaskPage();await task.page.goto('https://login.microsoftonline.com/fixture');await task.release();assert.equal((await r.status()).state,'sign_in_required');assert.equal(r.taskAuthInvalid.anchor,anchor);assert.deepEqual(ctx.pages(),[anchor]);
      await anchor.goto('https://untrusted.example/#/home');await assert.rejects(r.open(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(anchor.url(),'https://untrusted.example/#/home');
      await anchor.goto(origin+'/#/home');assert.equal((await r.open()).state,'ready');assert.equal(r.taskAuthInvalid,null);
    }finally{await ctx.close();}
  });
  await t.test('task capture excludes unrelated storage and preserves verified closed-origin values',async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:home}));const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');
      const microsoft='https://login.microsoftonline.com',unrelated=await ctx.newPage();await unrelated.goto(microsoft+'/unrelated');await unrelated.evaluate(()=>sessionStorage.setItem('fixture','unrelated'));
      const saved=[],r=new Runner('unused');
      // The injected bootstrap owns this exact popup; no unrelated tab is offered.
      r.bootstrapTaskSession=async page=>{const [popup]=await Promise.all([page.waitForEvent('popup'),page.evaluate(url=>window.open(url),microsoft+'/owned')]);await popup.waitForLoadState('domcontentloaded');await popup.evaluate(()=>sessionStorage.setItem('fixture','owned'));return {ready:true,popups:[popup],diagnostics:{reason:'authenticated'}};};
      const prior={version:2,storage_state:{cookies:[],origins:[]},session_storage:{[microsoft]:[['fixture','verified-prior']],['https://auth.netsmartcloud.com']:[['fixture','verified-closed-origin']]}};
      Object.assign(r,{ctx,page:anchor,auth:{cfg:{reuse_session:true},session:prior,vault:{save:async(_,value)=>saved.push(value)}}});
      const task=await r.acquireTaskPage();await task.release();
      assert.deepEqual(r.taskSeed.baseline[microsoft],[['fixture','verified-prior']]);assert.deepEqual(r.taskSeed.latest[microsoft],[['fixture','owned']]);assert.deepEqual(saved.at(-1).session_storage[microsoft],[['fixture','owned']]);assert.deepEqual(saved.at(-1).session_storage['https://auth.netsmartcloud.com'],[['fixture','verified-closed-origin']]);
      assert.equal(await unrelated.evaluate(()=>sessionStorage.getItem('fixture')),'unrelated');assert.equal(unrelated.isClosed(),false);
      await r.saveSession();assert.deepEqual(saved.at(-1).session_storage[microsoft],[['fixture','owned']]);assert.ok(!JSON.stringify(saved).includes('unrelated'));
    }finally{await ctx.close();}
  });
  for(const expireAt of [1,2])await t.test(`authentication loss during task storage capture ${expireAt} preserves the prior seed and cache`,async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:home}));const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');let writes=0;
      const r=new Runner('unused');Object.assign(r,{ctx,page:anchor,auth:{cfg:{reuse_session:true},vault:{save:async()=>{writes++;}}}});
      const first=await r.acquireTaskPage();await first.release();const prior=r.taskSeed,before=writes,task=await r.acquireTaskPage(),evaluate=task.page.evaluate.bind(task.page);let reads=0;
      task.page.evaluate=async(...args)=>{const result=await evaluate(...args);if(++reads===expireAt)await task.page.goto('https://login.microsoftonline.com/expired');return result;};
      await task.release();assert.equal(r.taskSeed,prior);assert.equal(writes,before);assert.equal(r.taskAuthInvalid.anchor,anchor);assert.equal((await r.status()).state,'sign_in_required');assert.deepEqual(ctx.pages(),[anchor]);
    }finally{await ctx.close();}
  });
});
