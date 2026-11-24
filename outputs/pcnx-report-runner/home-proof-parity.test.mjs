import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Runner,HOME_URL,origin,homeDomVerified,homeSurfaceBlocked,rememberOwnedSearch} from './report.mjs';
import {createServer} from './server.mjs';
import {Store} from './store.mjs';
import {startHoldWatch} from './hold-policy.mjs';
import {classifyWorker} from './harmless-close.mjs';
import {closeVaultWorkers} from './vault.mjs';
test.afterEach(closeVaultWorkers);

const normal='<div>AVPM | DIVI | Synthetic</div><button>Logout</button><input id="homeviewSearchText" aria-label="What can I help you find?"><input id="customizeToggle" type="checkbox">';
const initial='<!doctype html><body>'+normal+'</body>';
const prompts={
  email:'<input type="email" value="synthetic@example.invalid">',
  username:'<input autocomplete="section-login username" value="synthetic">',
  discovery:'<input id="idp-discovery-username">',
  otp:'<input autocomplete="section-login ONE-TIME-CODE" value="123456">',
  password:'<input autocomplete="section-login current-password">',
  newPassword:'<input autocomplete="section-reset new-password">',
  changedSelection:'<select id="synthetic-choice"><option>One</option><option>Two</option></select><script>document.querySelector("#synthetic-choice").selectedIndex=1</script>',
  changedCheckbox:'<input id="synthetic-check" type="checkbox" checked><script>document.querySelector("#synthetic-check").checked=false</script>',
  rolelessDialog:'<dialog open style="display:none">Synthetic review</dialog>',
  ariaModal:'<div aria-modal="true">Synthetic review</div>',
  modal:'<div class="p-dialog" style="display:contents"><span>Synthetic review</span></div>',
  form:'<form><input aria-label="Pending synthetic field"></form>',
  namedForm:'<section role="form">Pending synthetic edits</section>',
  text:'<input value="Synthetic draft">',
  emptyType:'<input type="" value="Synthetic draft">',
  unknownType:'<input type="synthetic-type" value="Synthetic draft">',
  dateInput:'<input type="date" value="2025-01-02">',
  textArea:'<textarea>Synthetic draft</textarea>',
  save:'<button>Save draft</button>',
  submit:'<button>Submit</button>',
  embeddedOtp:'<iframe title="Synthetic verification" srcdoc="<input autocomplete=one-time-code>"></iframe>',
  opaqueFrame:'<iframe sandbox title="Synthetic verification" srcdoc="<form><input type=email></form>"></iframe>',
  enterprise:'<button id="app-login-niam-unlock-button">Unlock</button>'
};

async function fixture(t,{lost=false}={}){
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-home-proof-parity-')),browsers=[];
  let app;
  t.after(async()=>{
    // The test owns these browsers, including deliberately retained synthetic pages.
    // Dispose them after the final assertion before closing the temporary service.
    try{
      for(const browser of browsers){for(const ctx of browser.contexts())await ctx.close();await browser.close();}
      await app?.close({forceWorkerReview:true});
      await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
    }finally{if(app?.server.listening){app.server.closeAllConnections();app.server.close();}}
  });
  const launch=async()=>{
    const browser=await chromium.launch({channel:'chrome',headless:true,args:[
      '--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
      '--disable-quic','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND'
    ]});
    browsers.push(browser);
    const newContext=browser.newContext.bind(browser);
    browser.newContext=async options=>{
      const ctx=await newContext({...options,serviceWorkers:'block'});
      await ctx.routeWebSocket('**/*',ws=>ws.close());
      await ctx.route('**/*',route=>new URL(route.request().url()).origin===origin
        ?route.fulfill({contentType:'text/html',body:initial}):route.abort('blockedbyclient'));
      return ctx;
    };
    return browser;
  };
  const browser=await launch(),ctx=await browser.newContext(),page=await ctx.newPage();
  await page.goto(HOME_URL);
  const auth={cfg:{reuse_session:false,auto_sign_in:false,headless:true},session:{cookies:[],origins:[]}};
  const runner=new Runner(dir,{chromium:{launch}});
  Object.assign(runner,{browser,ctx,page,headless:true,auth});
  if(lost){
    const privateDir=path.join(dir,'private');await mkdir(privateDir);
    const store=new Store(path.join(privateDir,'reports.sqlite'));
    try{store.beginWorkerHold(randomUUID(),'lost-synthetic',new Date().toISOString(),'held');}
    finally{store.close();}
  }
  const ownershipKernel={lease:async()=>({owner:{instance:randomUUID()},valid:()=>true,release:async()=>{}})};
  app=await createServer({port:0,runner,stateDir:dir,downloads:dir,ownershipKernel,alertWebhook:'',autoRecoverPollMs:60000,browserWorkers:4});
  const request=async(route,body)=>{
    const headers={'X-PCNX-Token':app.token,Origin:app.base,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json'};
    const res=await fetch(app.base+route,body===undefined?{headers}:{method:'POST',headers,body:JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  };
  return {app,runner,browser,page,request,browsers};
}

async function surface(page,html='',url=HOME_URL){
  if(page.url()!==url)await page.goto(url);
  await page.setContent('<!doctype html><body>'+normal+html+'</body>');
}

test('Home accepts its Explore search form and retains foreign forms and manual queries',async t=>{
  const {page}=await fixture(t);
  const widget='<app-dashboard><main><app-homeview><app-exploresearch><form id="explore"><input type="text" id="homeviewSearchText" aria-label="What can I help you find?"></form></app-exploresearch></app-homeview></main></app-dashboard>';
  const reset=()=>page.setContent('<div>AVPM | DIVI | Synthetic</div><button>Logout</button>'+widget);
  const verify=async expected=>{
    assert.equal(await homeSurfaceBlocked(page),!expected);
    assert.equal(await homeDomVerified(page),expected);
  };
  await reset();await verify(true);
  const input=page.locator('#homeviewSearchText');
  await input.fill('manual');await verify(false);
  await input.fill('Synthetic report');await rememberOwnedSearch(page,input,'Synthetic report','catalog');await verify(true);
  await input.fill('changed');await verify(false);
  for(const mutate of [
    ()=>document.querySelector('form').insertAdjacentHTML('afterend','<form><input></form>'),
    ()=>document.body.insertAdjacentHTML('beforeend','<input form="explore">'),
    ()=>document.querySelector('form').setAttribute('aria-modal','true'),
    ()=>document.querySelector('form').append(document.createElement('button')),
    ()=>document.body.append(document.querySelector('form')),
    ()=>document.querySelector('input').setAttribute('autocomplete','one-time-code')
  ]){
    await reset();await page.evaluate(mutate);await verify(false);
  }
});

test('watcher retains the original worker and durable checkpoint for every startup blocker',async t=>{
  const {app,runner,browser}=await fixture(t);
  const ctx=await browser.newContext(),page=await ctx.newPage();
  const worker=new Runner('unused');
  Object.assign(worker,{ctx,page,headless:false,close:async({context=ctx}={})=>{
    assert.equal(context,ctx);await ctx.close();Object.assign(worker,{ctx:null,page:null});
  }});
  await surface(page);
  const login='<button id="app-login-niam-login-button">Login with Enterprise Credentials</button>';
  await page.setContent(login+'<div id="verification"></div>');
  await page.evaluate(()=>document.getElementById('verification').attachShadow({mode:'closed'}).innerHTML='<input autocomplete="one-time-code">');
  await assert.rejects(app.workers.requireHome(worker),{worker_review_required:true});
  await page.setContent(login);
  await assert.rejects(app.workers.requireHome(worker),{code:'SIGN_IN_REQUIRED',worker_auth_failed:true});
  const key=app.workers.keep('watch-synthetic',worker,'preserved');
  app.workers.markOut(key,{job_id:key,since:new Date().toISOString()});
  const [checkpoint]=app.store.workerHolds();
  assert.ok(checkpoint);
  const watch=startHoldWatch({queue:app.queue,runner,workers:app.workers,resume:async()=>assert.fail('Unexpected queue resume'),pollMs:60000});
  t.after(()=>watch.stop());
  await watch.tick();
  assert.deepEqual(app.store.workerHolds(),[checkpoint]);
  for(const [kind,html] of Object.entries(prompts)){
    await surface(page,html);
    await assert.rejects(app.workers.requireHome(worker),{worker_review_required:true});
    await watch.tick();
    assert.equal(page.isClosed(),false,kind);
    assert.deepEqual(app.store.workerHolds(),[checkpoint],kind);
  }
  await surface(page,'',origin+'/?synthetic=1#/home');
  await watch.tick();
  assert.equal(page.isClosed(),false);
  assert.deepEqual(app.store.workerHolds(),[checkpoint]);
  await surface(page,'<input type="email" hidden>');
  await app.workers.requireHome(worker);
  await watch.tick();
  assert.equal(page.isClosed(),true);
  assert.deepEqual(app.store.workerHolds(),[]);
  assert.equal(app.queue.holdStats.returned_to_pool,1);
});

test('watcher checks the original page again after proving the last retained page',async t=>{
  const {app,runner,browser}=await fixture(t);
  const ctx=await browser.newContext(),page=await ctx.newPage(),popup=await ctx.newPage();
  await surface(page);await surface(popup);
  const worker=new Runner('unused');
  Object.assign(worker,{ctx,page,close:async()=>{await ctx.close();Object.assign(worker,{ctx:null,page:null});}});
  const key=app.workers.keep('late-synthetic',worker,'preserved');
  app.workers.markOut(key,{job_id:key,since:new Date().toISOString()});
  const locate=popup.locator.bind(popup);
  popup.locator=(selector,...args)=>{
    const loc=locate(selector,...args);
    if(selector==='body'){
      const read=loc.innerText.bind(loc);
      loc.innerText=async(...params)=>{
        await page.evaluate(html=>document.body.insertAdjacentHTML('beforeend',html),prompts.otp);
        return read(...params);
      };
    }
    return loc;
  };
  const watch=startHoldWatch({queue:app.queue,runner,workers:app.workers,resume:async()=>assert.fail('Unexpected queue resume'),pollMs:60000});
  t.after(()=>watch.stop());
  await watch.tick();
  assert.equal(await page.locator('input[autocomplete]').count(),1);
  assert.equal(page.isClosed(),false);assert.equal(popup.isClosed(),false);
  assert.equal(app.store.workerHolds().length,1);
  popup.locator=locate;await surface(page);
  await watch.tick();
  assert.equal(page.isClosed(),true);assert.equal(popup.isClosed(),true);
  assert.deepEqual(app.store.workerHolds(),[]);
});

test('attended Open and Acknowledge preserve prompts, then accept verified Home',async t=>{
  const {app,runner,browser,page,request,browsers}=await fixture(t,{lost:true});
  const {generation}=(await request('/api/status')).data.worker_review;
  const review=action=>request('/api/session/worker-review',{action,generation});
  const original=app.store.workerHolds();
  for(const [kind,html] of Object.entries(prompts)){
    await surface(page,html);
    assert.equal((await review('open')).data.code,'WORKER_REVIEW_UNAVAILABLE',kind);
    assert.equal(runner.page,page);assert.equal(browser.isConnected(),true);
    assert.equal(browsers.length,1);
    assert.deepEqual(app.store.workerHolds(),original);
  }
  await surface(page,'',origin+'/?synthetic=1#/home');
  assert.equal((await review('open')).data.code,'WORKER_REVIEW_UNAVAILABLE');
  await surface(page);
  const checkpoint=runner.saveSession.bind(runner);
  runner.saveSession=async()=>page.evaluate(html=>document.body.insertAdjacentHTML('beforeend',html),prompts.otp);
  assert.equal((await review('open')).data.code,'WORKER_REVIEW_UNAVAILABLE');
  assert.equal(browser.isConnected(),true);
  runner.saveSession=checkpoint;await surface(page);
  assert.equal((await review('open')).status,200);
  assert.equal(browser.isConnected(),false);assert.equal(runner.headless,false);
  const visible=runner.page;
  for(const [kind,html] of Object.entries(prompts)){
    await surface(visible,html);
    assert.equal((await review('acknowledge')).data.code,'WORKER_REVIEW_HOME_REQUIRED',kind);
    assert.equal(visible.isClosed(),false);
    assert.deepEqual(app.store.workerHolds(),original);
  }
  await surface(visible,'',origin+'/?synthetic=1#/home');
  assert.equal((await review('acknowledge')).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  await surface(visible,'<style>#late-otp{display:none}</style><input id="late-otp" autocomplete="section-login one-time-code">');
  const evaluate=visible.evaluate.bind(visible);
  visible.evaluate=async(fn,arg)=>{
    // CSSOM makes the field visible without firing the document mutation observer.
    if(arg?.mutationKey)await evaluate(()=>{const sheet=document.querySelector('style').sheet;if(sheet.cssRules.length)sheet.deleteRule(0);});
    return evaluate(fn,arg);
  };
  assert.equal((await review('acknowledge')).data.code,'WORKER_REVIEW_HOME_REQUIRED');
  assert.equal(await visible.locator('#late-otp').isVisible(),true);
  assert.deepEqual(app.store.workerHolds(),original);
  visible.evaluate=evaluate;
  await surface(visible,'<input autocomplete="section-login username" hidden>');
  assert.equal((await review('acknowledge')).data.state,'worker_review_acknowledged');
  assert.deepEqual(app.store.workerHolds(),[]);
});

test('the harmless blank-popup rule requires genuine clean Home and an empty owned popup',async t=>{
  const {browser}=await fixture(t);
  const ctx=await browser.newContext(),anchor=await ctx.newPage(),popup=await ctx.newPage();
  const worker={ctx,page:anchor,ownedPages:new Set([anchor,popup])};
  await surface(anchor);
  assert.equal((await classifyWorker(worker)).rule,'blank_popup');
  await surface(anchor,prompts.otp);
  assert.equal((await classifyWorker(worker)).harmless,false);
  await surface(anchor,'',origin+'/?synthetic=1#/home');
  assert.equal((await classifyWorker(worker)).harmless,false);
  await surface(anchor);
  await popup.evaluate(html=>{
    const host=document.body.appendChild(document.createElement('div'));
    host.attachShadow({mode:'open'}).innerHTML=html;
  },prompts.form);
  assert.equal((await classifyWorker(worker)).harmless,false);
});
