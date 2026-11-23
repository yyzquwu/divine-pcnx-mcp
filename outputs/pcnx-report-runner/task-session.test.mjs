import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {Runner,origin} from './report.mjs';
import {bootstrapTaskSession} from './auth.mjs';

const microsoft='https://login.microsoftonline.com';
const home='<div>AVPM | DIVI | Synthetic provider</div><button>Logout</button>';
const enterprise=`<button onclick="window.open('${microsoft}/fixture')">Login with Enterprise Credentials</button>`;
const chooser='<div id="niam-system-code-header">System</div><button onclick="document.body.innerHTML=window.fixtureHome">DIVINE HEALTHCARE SERVICES, INC. (DIVI) : Synthetic</button>';
const entry=`${enterprise}<script>window.fixtureHome=${JSON.stringify(home)};addEventListener('message',e=>{if(e.origin===${JSON.stringify(microsoft)}&&e.data==='synthetic-authorized')document.body.innerHTML=${JSON.stringify(chooser)};});</script>`;

test('owned task session bootstrap uses only session routing and safe diagnostics',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  async function fixture(popup,timeout=10000){
    const ctx=await browser.newContext();let loads=0,saves=0,submissions=0;
    await ctx.exposeFunction('fixtureSubmit',()=>{submissions++;});
    await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:new URL(route.request().url()).origin===microsoft?popup:entry}));
    const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');await anchor.setContent(home);
    const unrelated=await ctx.newPage();await unrelated.goto(microsoft+'/unrelated');await unrelated.setContent('<p>Approve sign-in request in your Authenticator</p><button onclick="window.touched=true">Next</button>');
    const r=new Runner('unused',null,{bootstrapTaskSession:(page,ready)=>bootstrapTaskSession(page,ready,{timeout})});
    Object.assign(r,{ctx,page:anchor,headless:true,auth:{saved:true,cfg:{reuse_session:true},vault:{load:async()=>{loads++;throw Error('credential access forbidden');},save:async()=>{saves++;}}}});
    return {ctx,r,anchor,unrelated,counts:()=>({loads,saves}),submissions:()=>submissions};
  }
  await t.test('Enterprise and owned silent SSO popup select DIVI without the unrelated MFA tab',async()=>{
    const f=await fixture(`<script>setTimeout(()=>{opener.postMessage('synthetic-authorized',${JSON.stringify(origin)});close();},100);</script>`);try{
      const task=await f.r.acquireTaskPage();assert.equal(await f.r.isAuthenticated(task.page),true);assert.equal(f.r.authStats.task_session_restored,1);assert.equal(f.r.authStats.credential_fallback,0);
      assert.equal(f.r.taskAuthDiagnostics.enterprise_actions,1);assert.equal(f.r.taskAuthDiagnostics.provider_actions,1);assert.equal(f.r.taskAuthDiagnostics.owned_popups,1);assert.equal(f.r.taskAuthDiagnostics.reason,'authenticated');
      assert.equal(f.counts().loads,0);assert.equal(await f.unrelated.evaluate(()=>window.touched||false),false);assert.equal(f.unrelated.isClosed(),false);
      await task.release();assert.deepEqual(f.ctx.pages(),[f.anchor,f.unrelated]);assert.equal(f.counts().saves,1);assert.equal(f.r.page,f.anchor);
    }finally{await f.ctx.close();}
  });
  for(const closed of [true,false])await t.test(closed?'SSO popup closing during challenge inspection continues to DIVI':'an active popup inspection failure stops even if the main page becomes ready',async()=>{
    const f=await fixture('<p>Silent SSO</p>');let triggered=0;
    f.ctx.on('page',p=>{if(p!==f.anchor&&p!==f.unrelated)p.on('popup',popup=>{
      const locator=popup.locator.bind(popup);
      popup.locator=(selector,...args)=>{
        const loc=locator(selector,...args);
        if(selector==='input[type="email"]:visible,input[type="password"]:visible')loc.count=async()=>{
          triggered++;
          if(closed){await popup.evaluate(target=>opener.postMessage('synthetic-authorized',target),origin);await popup.close();}
          else await p.evaluate(()=>document.body.innerHTML=window.fixtureHome);
          throw Error('Synthetic challenge inspection interrupted');
        };
        return loc;
      };
    });});
    try{
      if(closed){const task=await f.r.acquireTaskPage();assert.equal(f.r.taskAuthDiagnostics.provider_actions,1);assert.equal(f.r.taskAuthDiagnostics.reason,'authenticated');await task.release();}
      else{await assert.rejects(f.r.acquireTaskPage(),e=>e.code==='SIGN_IN_REQUIRED'&&e.auth_diagnostics.reason==='bootstrap_unavailable');assert.equal(f.counts().saves,0);assert.equal(f.r.taskSeed,undefined);}
      assert.equal(triggered,1);assert.equal(f.counts().loads,0);assert.equal(f.submissions(),0);assert.deepEqual(f.ctx.pages(),[f.anchor,f.unrelated]);
    }finally{await f.ctx.close();}
  });
  for(const [reason,body] of [
    ['credentials_required','<input type="email"><button onclick="window.fixtureSubmit()">Next</button>'],
    ['credentials_required','<input type="password"><button onclick="window.fixtureSubmit()">Sign in</button>'],
    ['mfa_required','<p>Approve sign-in request in your Authenticator</p><button onclick="window.fixtureSubmit()">Next</button>'],
    ['account_prompt','<p>Choose an account</p><button onclick="window.fixtureSubmit()">synthetic@example.test</button>']
  ])await t.test(`${reason} requires explicit Connect and preserves the good cache`,async()=>{
    const f=await fixture(body);let popup;f.ctx.on('page',p=>{if(p!==f.anchor&&p!==f.unrelated)p.on('popup',q=>popup=q);});try{
      await assert.rejects(f.r.acquireTaskPage(),e=>{assert.equal(e.code,'SIGN_IN_REQUIRED');assert.equal(e.auth_diagnostics.reason,reason);assert.ok(!JSON.stringify(e.auth_diagnostics).includes('@'));return true;});
      assert.equal(f.r.authStats.task_session_failed,1);assert.equal(f.r.authStats.credential_fallback,0);assert.deepEqual(f.counts(),{loads:0,saves:0});assert.equal(f.submissions(),0);assert.equal(popup.isClosed(),true);
      assert.deepEqual(f.ctx.pages(),[f.anchor,f.unrelated]);assert.equal(f.unrelated.isClosed(),false);assert.equal((await f.r.status()).state,'sign_in_required');assert.equal((await f.r.status()).auth_session.last_task.reason,reason);
    }finally{await f.ctx.close();}
  });
  await t.test('unrecognized task state has a short injected test deadline and no auth actions',async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<p>Loading</p>'}));const p=await ctx.newPage();await p.goto(origin+'/#/home');
      const start=Date.now(),result=await bootstrapTaskSession(p,async()=>false,{timeout:100});assert.equal(result.ready,false);assert.equal(result.reason,'timeout');assert.equal(result.diagnostics.enterprise_actions,0);assert.ok(Date.now()-start<1500);
    }finally{await ctx.close();}
  });
});
