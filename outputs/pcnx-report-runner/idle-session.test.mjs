import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sharedBrowser,releaseBrowser} from './browser-fixture.mjs';
import {Runner,origin} from './report.mjs';
import {bootstrapTaskSession} from './auth.mjs';
import {lockedHome,reloadLockedHome} from './idle-session.mjs';
import {startLockRepair} from './lock-repair.mjs';
import {AutoReconnect} from './auto-reconnect.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const iam='https://auth.netsmartcloud.com';
const hash=createHash('sha256').update('fixture@example.test').digest('hex');
const home='<div>AVPM | DIVI | Synthetic</div><button>Logout</button>';
const lock='<h2>Locked</h2><button id="app-login-niam-login-button">Login with Enterprise Credentials</button><div role="button" id="app-login-niam-unlock-button">Login with Enterprise Credentials</div>';
const controls='<label id="customizeToggleSwitch"><input id="customizeToggle" type="checkbox"></label><input id="homeviewSearchText" type="text" aria-label="What can I help you find?" placeholder="What can I help you find?">';
const login=`<button id="app-login-niam-login-button" onclick="window.open('${iam}/')">Login with Enterprise Credentials</button><script>addEventListener('message',()=>document.body.innerHTML=${JSON.stringify(home)})</script>`;
const next=`<label for="idp-discovery-username">Netsmart ID</label><input id="idp-discovery-username" value="fixture@example.test"><button id="idp-discovery-submit" onclick="opener.postMessage('ready','${origin}');setTimeout(()=>window.close(),150)">Next</button>`;

test('idle repair resumes plain Enterprise Login on its pinned Home with no prior failure',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});
  t.after(()=>releaseBrowser(browser));
  const dir=await mkdtemp(join(tmpdir(),'pcnx-idle-login-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let elapsed=0;
  const now=()=>Date.now()+elapsed;
  const guard=await AutoReconnect.open({dir,clock:now,monotonic:()=>performance.now()+elapsed,uptime:()=>process.uptime()+elapsed/1000});
  const ctx=await browser.newContext();
  let loads=0;
  await ctx.route('**/*',r=>{
    const idp=new URL(r.request().url()).origin===iam;
    if(!idp)loads++;
    return r.fulfill({contentType:'text/html',body:idp?next:login});
  });
  const page=await ctx.newPage();
  await page.goto(origin+'/#/home');
  const r=new Runner('unused',undefined,{autoReconnect:guard});
  const cfg={headless:true,reuse_session:true,session_identifier_sha256:hash};
  Object.assign(r,{browser,ctx,page,headless:true,auth:{cfg,vault:{
    load:()=>assert.fail('Credential load during idle repair'),save:async key=>assert.equal(key,'session')
  }}});
  let beforeSlot=()=>{};
  const repair=startLockRepair({runner:r,reconnect:guard,pollMs:3600000,now,
    queue:{active:new Map(),store:{count:()=>0}},withConnectSlot:async fn=>{await beforeSlot();return fn();}});
  t.after(()=>repair.stop());
  assert.equal(guard.failures,0);
  assert.equal(await repair.tick(),'ready');
  assert.equal(await r.reportReviewResolved(),true);
  assert.equal(r.taskAuthDiagnostics.enterprise_actions,1);
  assert.equal(r.taskAuthDiagnostics.identifier_continuations,1);
  assert.equal(loads,1);
  assert.equal(r.authStats.credential_fallback,0);
  assert.equal(await repair.tick(),'not_locked');
  assert.equal(repair.state.attempts,1);
  const button='<button id="app-login-niam-login-button">Login with Enterprise Credentials</button>';
  for(const body of [button+'<form><select><option>Draft</option></select></form>',
    button+'<button aria-label="Logout"></button>',button+'<aside role="dialog">Please review</aside>',
    button+'<input type="password">',button+'<p>Verify your identity</p>',button+button,
    button.replace('<button','<button disabled'),button+'<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML="<input type=password>"</script>']){
    await page.setContent(body);
    assert.equal(await repair.tick(),'not_locked');
  }
  await page.setContent(login);
  cfg.session_identifier_sha256='';
  assert.equal(await repair.tick(),'not_locked');
  cfg.session_identifier_sha256=hash;
  assert.equal(await repair.tick(),'waiting_allowed_time');
  elapsed+=6*60000;
  beforeSlot=()=>page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog">Review</div>'));
  assert.equal(await repair.tick(),'skipped');
  assert.equal(repair.state.attempts,1);
});

test('locked Home reloads once and resumes through prefilled Next without credentials',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});t.after(()=>releaseBrowser(browser));
  const ctx=await browser.newContext();let loads=0,saves=0;
  await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:new URL(r.request().url()).origin===iam?next:++loads===1?lock+controls:login}));
  const page=await ctx.newPage();await page.goto(origin+'/#/home');
  const r=new Runner('unused');Object.assign(r,{browser,ctx,page,headless:true,auth:{cfg:{reuse_session:true,session_identifier_sha256:hash},session:{session_storage:{}},saved:true,vault:{load:()=>assert.fail('No credentials'),save:async()=>{saves++;}}}});
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<span>AVPM | DIVI | Synthetic</span><a role="button" aria-label="Logout" style="display:inline-block;width:20px;height:20px"></a>'));
  assert.equal(await r.isAuthenticated(),false);assert.equal((await r.status()).state,'sign_in_required');
  await r.restoreSessionOnly(()=>true);
  assert.equal(await r.reportReviewResolved(),true);assert.equal(loads,2);assert.equal(saves,1);
  assert.equal(r.authStats.idle_home_reloads,1);assert.equal(r.authStats.credential_fallback,0);assert.equal(r.taskAuthDiagnostics.identifier_continuations,1);
  await r.restoreSessionOnly(()=>true);assert.equal(loads,2);
});

test('unsafe Home surfaces and ownership changes never reload',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});t.after(()=>releaseBrowser(browser));
  for(const [name,extra]of [['form','<button id="nxSubmitButton_1">Process</button>'],['discard','<button>Discard</button>'],['dialog','<div role="dialog">Review</div>'],['password','<input type="password">'],['MFA','<p>Verify your identity</p>'],['chart','<iframe></iframe>'],['editable','<textarea></textarea>'],['home_query',controls.replace('type="text"','type="text" value="unsaved"')],['customizing',controls.replace('type="checkbox"','type="checkbox" checked')]])await t.test(name,async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:lock+extra}));const page=await ctx.newPage();await page.goto(origin+'/#/home');
      let reloads=0;page.on('framenavigated',()=>reloads++);
      const r={page,ctx,authStats:{}};assert.equal(await reloadLockedHome(r),false);assert.equal(reloads,0);
    }finally{await ctx.close();}
  });
  for(const kind of ['foreign_route','extra_page','owner_changed','already_claimed'])await t.test(kind,async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:lock}));const page=await ctx.newPage();await page.goto(origin+(kind==='foreign_route'?'/#/form/fixture':'/#/home'));
      if(kind==='extra_page')await ctx.newPage();
      let reloads=0;page.on('framenavigated',()=>reloads++);const r={page,ctx,authStats:{},...(kind==='already_claimed'?{idleReloadPage:page}:{})};
      let checks=0;assert.equal(await reloadLockedHome(r,()=>kind!=='owner_changed'||++checks===1),false);assert.equal(reloads,0);
      if(kind==='already_claimed'){
        const runner=new Runner('unused',undefined,{bootstrapTaskSession:()=>assert.fail('Uncertain reload must not route again')});
        Object.assign(runner,{page,ctx,idleReloadPage:page,auth:{cfg:{session_identifier_sha256:hash}}});
        await assert.rejects(runner.restoreSessionOnly(()=>true),{code:'SESSION_REUSE_UNAVAILABLE'});assert.equal(reloads,0);
      }
    }finally{await ctx.close();}
  });
});

test('atomic reload rechecks a form arriving after the first inspection',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});t.after(()=>releaseBrowser(browser));const ctx=await browser.newContext();
  await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:lock}));const page=await ctx.newPage();await page.goto(origin+'/#/home');
  assert.equal(await page.evaluate(lockedHome),true);await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<button id="nxSubmitButton_1">Submit</button>'));
  assert.equal(await page.evaluate(lockedHome,{reload:true}),false);
});

test('Netsmart popup navigation and closure are observed without replaying Next',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});t.after(()=>releaseBrowser(browser));
  for(const step of ['inspect','empty_redirect','next'])await t.test(step,async()=>{
    const ctx=await browser.newContext();let injected=0;
    try{
      await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:new URL(r.request().url()).origin===iam?next:login}));
      const page=await ctx.newPage();await page.goto(origin+'/#/home');
      page.on('popup',p=>{
        if(step!=='next'){
          const locator=p.locator.bind(p);p.locator=(s,...args)=>{const loc=locator(s,...args);if(s==='body'){const read=loc.innerText.bind(loc);loc.innerText=async(...a)=>{if(!injected++){const e=Error(step==='inspect'?'Execution context was destroyed, most likely because of a navigation.':'Timeout 1000ms exceeded.');if(step==='empty_redirect')e.name='TimeoutError';throw e;}return read(...a);};}return loc;};
        }else{
          const locator=p.locator.bind(p);
          p.locator=(selector,...args)=>{
            const loc=locator(selector,...args);
            if(selector==='#idp-discovery-submit'){
              const evaluate=loc.evaluate.bind(loc);
              loc.evaluate=async(fn,arg)=>{
                const sent=await evaluate(fn,arg);
                if(arg?.value==='fixture@example.test'&&!injected++)throw Error('Execution context was destroyed, most likely because of a navigation.');
                return sent;
              };
            }
            return loc;
          };
        }
      });
      const result=await bootstrapTaskSession(page,()=>page.getByRole('button',{name:'Logout',exact:true}).isVisible(),{identifierHash:hash,timeout:7000});
      assert.equal(result.ready,true);assert.ok(injected>0);assert.equal(result.diagnostics.enterprise_actions,1);
    }finally{await ctx.close();}
  });
});

test('tag-independent unlock lookup clicks only the exact unlock element',async t=>{
  const browser=await sharedBrowser({channel:'chrome',headless:true});t.after(()=>releaseBrowser(browser));const ctx=await browser.newContext();
  await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:lock}));const page=await ctx.newPage();await page.goto(origin+'/#/home');
  await page.evaluate(h=>document.querySelector('#app-login-niam-unlock-button').onclick=()=>document.body.innerHTML=h,home);
  assert.equal((await bootstrapTaskSession(page,()=>page.getByRole('button',{name:'Logout',exact:true}).isVisible(),{timeout:2000})).ready,true);
});
