import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {Runner,origin} from './report.mjs';

const home='<div>AVPM | DIVI | Synthetic</div><button>Logout</button><input aria-label="What can I help you find?">';
const microsoft='https://login.microsoftonline.com',netsmart='https://auth.netsmartcloud.com';

test('Connect tries background first and opens verification only when needed',async()=>{
  const r=new Runner('unused');let calls=[],ready=true,handoffs=0;
  r.open=async v=>{calls.push(v);return {state:ready?'ready':'sign_in_required'};};r.background=async()=>{handoffs++;};r.status=async()=>({state:'ready'});
  await r.connect();assert.deepEqual(calls,[{interactive:false}]);assert.equal(handoffs,1);
  calls=[];ready=false;await r.connect({interactive:false});assert.deepEqual(calls,[{interactive:false}]);
  calls=[];await r.connect();assert.deepEqual(calls,[{interactive:false},{interactive:true}]);
});

test('automatic login routing and verified headless handoff',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});t.after(()=>browser.close());
  async function fixture(body){
    const ctx=await browser.newContext();await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body}));
    const p=await ctx.newPage();await p.goto(origin+'/#/home');
    const r=new Runner('unused');Object.assign(r,{ctx,page:p,headless:true,auth:{saved:false,cfg:{headless:true,reuse_session:true},vault:{load:async()=>{throw Error('No password access');},save:async()=>{}}}});
    return {r,ctx,p};
  }
  await t.test('Enterprise recovery accepts a login screen and preserves an unexpected clinical form',async()=>{
    const f=await fixture('<button>Login with Enterprise Credentials</button>');
    try{
      await f.p.evaluate(()=>history.replaceState(null,'','/#/login'));await f.r.guardReportForm();
      await f.p.evaluate(()=>document.body.innerHTML+='<button>Discard</button><button id="nxSubmitButton_unowned">Process</button>');
      await assert.rejects(f.r.guardReportForm(),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(await f.p.getByRole('button',{name:'Discard'}).isVisible(),true);
    }finally{await f.ctx.close();}
  });
  for(const mode of ['success','challenge','form_changed','extra_page'])await t.test(`visible to headless handoff: ${mode}`,async()=>{
    const f=await fixture(home);let candidate,closes=0,launches=0,saves=0;
    const old={close:async()=>{closes++;await f.ctx.close();}};
    Object.assign(f.r,{browser:old,headless:false,pw:{chromium:{launch:async options=>{
      assert.equal(options.headless,true);launches++;
      return {newContext:async opts=>{candidate=await browser.newContext(opts);await candidate.route('**/*',route=>route.fulfill({contentType:'text/html',body:mode==='challenge'?'Sign in':home}));return candidate;},on:()=>{},close:async()=>candidate?.close()};
    }}}});f.r.auth.vault.save=async()=>{saves++;};
    if(mode==='extra_page')await f.ctx.newPage();
    if(mode==='challenge'||mode==='form_changed')f.r.bootstrapTaskSession=async()=>{
      if(mode==='form_changed')await f.p.evaluate(()=>{document.body.innerHTML+='<button>Discard</button>';});
      return {ready:mode==='form_changed',popups:[]};
    };
    try{
      if(mode==='success'){
        await f.r.background();assert.equal(f.r.headless,true);assert.equal(await f.r.isAuthenticated(),true);assert.equal(closes,1);assert.equal(saves,1);assert.equal(f.r.authStats.background_handoffs,1);
        await f.r.background();assert.equal(launches,1);await f.r.saveSession();assert.equal(saves,1);assert.ok(f.r.authStats.session_unchanged>=1);
      }else{
        await assert.rejects(f.r.background(),e=>['SIGN_IN_REQUIRED','UNEXPECTED_OPEN_FORM'].includes(e.code));assert.equal(closes,0);assert.equal(f.r.browser,old);assert.equal(f.p.isClosed(),false);assert.equal(saves,0);
      }
    }finally{await candidate?.close();await f.ctx.close();}
  });
  await t.test('a failed checkpoint remains retryable; changed session values are saved',async()=>{
    const f=await fixture(home);let writes=0;
    f.r.auth.vault.save=async()=>{if(++writes===1)throw Error('Synthetic disk failure');};
    try{
      await assert.rejects(f.r.saveSession());await f.r.saveSession();await f.r.saveSession();assert.equal(writes,2);
      await f.p.evaluate(()=>sessionStorage.setItem('fixture','changed'));await f.r.saveSession();assert.equal(writes,3);
    }finally{await f.ctx.close();}
  });
});
