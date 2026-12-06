import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {browserLease} from './browser-fixture.mjs';
import {autoSignIn,bootstrapTaskSession} from './auth.mjs';
import {createHash} from 'node:crypto';

const origin='https://lasapcpcnx.netsmartcloud.com';
const home='<div>AVPM | DIVI | Synthetic</div><button>Logout</button>';
const locked=`<button id="app-login-niam-login-button" onclick="window.wrong=true">Login with Enterprise Credentials</button><h2>Locked</h2><button id="app-login-niam-unlock-button" onclick="window.unlocked=true;document.body.innerHTML=window.home">Login with Enterprise Credentials</button>`;

test('locked Home routes through the exact unlock button without credential access',async t=>{
  const browser=await browserLease({channel:'chrome',headless:true});t.after(()=>browser.close());
  for(const mode of ['bootstrap','automatic'])await t.test(mode,async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:locked}));
      const page=await ctx.newPage();await page.goto(origin+'/#/home');await page.evaluate(h=>window.home=h,home);
      assert.equal(await page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).count(),2);
      await assert.rejects(page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true}).isVisible(),/strict mode/);
      const ready=()=>page.getByRole('button',{name:'Logout',exact:true}).isVisible();
      // 'automatic' runs autoSignIn with the identifier pin, the only automatic route since the legacy loop was removed (Dec 5 2026).
      const runner={page,ctx,isAuthenticated:ready,authStats:{},auth:{saved:true,cfg:{session_identifier_sha256:createHash('sha256').update('fixture@example.test').digest('hex')},vault:{load:()=>assert.fail('Credentials must not be read')}}};
      if(mode==='bootstrap')assert.equal((await bootstrapTaskSession(page,ready,{timeout:1200})).ready,true);
      else await autoSignIn(runner,{timeout:1200});
      assert.equal(await ready(),true);assert.deepEqual(await page.evaluate(()=>({wrong:!!window.wrong,unlocked:window.unlocked})),{wrong:false,unlocked:true});
    }finally{await ctx.close();}
  });
});

test('saved Netsmart identifier continues once and refuses mismatches and challenges',async t=>{
  const browser=await browserLease({channel:'chrome',headless:true});t.after(()=>browser.close());
  const hash=createHash('sha256').update('fixture@example.test').digest('hex');
  for(const [label,value,extra,expected]of [
    ['matching','fixture@example.test','',true],['wrong','someone@example.test','',false],['blank','','',false],
    ['password','fixture@example.test','<input type="password">',false],
    ['MFA','fixture@example.test','<p>Verify your identity</p>',false]
  ])await t.test(label,async()=>{
    const ctx=await browser.newContext();try{
      await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:new URL(r.request().url()).origin===origin
        ? `<button onclick="window.open('https://auth.netsmartcloud.com/')">Login with Enterprise Credentials</button><script>addEventListener('message',()=>document.body.innerHTML=${JSON.stringify(home)})</script>`
        : `<label for="idp-discovery-username">Netsmart ID</label><input id="idp-discovery-username" value="${value}">${extra}<button id="idp-discovery-submit" onclick="window.clicked=true;opener.postMessage('ready','${origin}');window.close()">Next</button>`}));
      const page=await ctx.newPage();await page.goto(origin+'/#/home');
      const result=await bootstrapTaskSession(page,()=>page.getByRole('button',{name:'Logout',exact:true}).isVisible(),{identifierHash:hash,timeout:2500});
      assert.equal(result.ready,expected);assert.equal(result.diagnostics.identifier_continuations||0,Number(expected));
      if(!expected)assert.equal(await result.popups[0].evaluate(()=>!!window.clicked),false);
    }finally{await ctx.close();}
  });
});
