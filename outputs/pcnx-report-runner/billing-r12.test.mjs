import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {randomUUID} from 'node:crypto';
import {CREDENTIAL_NAMES,credentialRequest,jsonCredential,guardBillingPage} from './billing-credential-guard.mjs';
import {authSurface,authTrace,authTelemetry} from './billing-auth.mjs';
import {origin} from './report.mjs';

const req=(method,url,type='',body='')=>({method:()=>method,url:()=>origin+url,headers:()=>(type?{'content-type':type}:{}),postData:()=>body||null});

test('r12 request predicate inspects URL parameters for every method',()=>{
  for(const m of ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'])for(const k of ['password','pass','pw','passwd','pwd','username','user_name','email','loginfmt','otp','credential','secret','PASS','x-pass'])assert.equal(credentialRequest(req(m,'/s?'+k+'=SYNTHETIC')),true,m+' '+k);
  assert.equal(credentialRequest({...req('GET','/s'),url:()=>'https://user:SYNTHETIC@lasapcpcnx.netsmartcloud.com/s'}),true);
  assert.equal(credentialRequest(req('PUT','/s','application/x-www-form-urlencoded','pass=SYNTHETIC')),true);
  assert.equal(credentialRequest(req('PATCH','/s','text/plain','SYNTHETIC')),true);
  // Saved-session SSO/OIDC routing parameters and ordinary navigations are unaffected.
  for(const u of ['/#/home','/authorize?client_id=x&response_type=code&scope=openid&state=s&nonce=n&redirect_uri=%2F&code_challenge=c','/s?report=eob&from=2026-10-01'])assert.equal(credentialRequest(req('GET',u)),false,u);
  assert.equal(credentialRequest(req('POST','/s')),false);
});

test('r12 JSON safe-structure boundary fails closed on unclassifiable shapes',()=>{
  for(const body of ['"SYNTHETIC"','42','true','null','["SYNTHETIC"]','[["SYNTHETIC"]]','[{"a":1},"SYNTHETIC"]','{"nested":[{"password":"SYNTHETIC"}]}','{"pass":1}','not json'])assert.equal(credentialRequest(req('POST','/s','application/json',body)),true,body);
  for(const body of ['{}','[]','{"report":"synthetic","ids":[1,2],"nested":{"flag":true}}','[{"report":"synthetic"}]','{"rows":[[1,2],[3,4]]}'])assert.equal(credentialRequest(req('POST','/s','application/json',body)),false,body);
  assert.equal(jsonCredential('SYNTHETIC'),true);assert.equal(jsonCredential({ok:['a']}),false);
});

test('r12 DOM predicates share the request credential list',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());
  const ctx=await browser.newContext();await ctx.route('**/*',r=>r.abort());
  let blocked=0;await ctx.exposeBinding('__pcnxCredentialBlocked',()=>{blocked++;});
  await ctx.addInitScript(guardBillingPage,{names:CREDENTIAL_NAMES,secret:randomUUID()});
  let page;
  for(const name of ['pass','pw','password','user_name','email','loginfmt','otp','otp_code','credential','secret']){
    page=await ctx.newPage();await page.setContent(`<form id="f" method="get" action="/x"><input name="${name}"></form><textarea name="${name}">SYNTHETIC</textarea>`);
    const before=blocked;await page.evaluate(()=>{f.requestSubmit();f.submit();});
    await page.waitForFunction(()=>globalThis.__pcnxCredentialAttempt===true);assert.equal(page.url(),'about:blank');
    await page.waitForTimeout(20);assert.ok(blocked>before,name);
    const s=await page.evaluate(authSurface,{names:CREDENTIAL_NAMES});assert.equal(s.reason,'credential_submission',name);
    await page.evaluate(()=>{globalThis.__pcnxCredentialAttempt=false;});
    const filled=await page.evaluate(authSurface,{names:CREDENTIAL_NAMES});assert.equal(filled.reason,'credentials',name);
  }
  // Script population of a credential field without an input event latches an attempt.
  page=await ctx.newPage();await page.setContent('<input id="pw" type="password">');const before=blocked;
  await page.evaluate(()=>{pw.value='SYNTHETIC';});await page.waitForTimeout(20);assert.ok(blocked>before);
  await page.evaluate(()=>{globalThis.__pcnxCredentialAttempt=false;});
  await page.setContent('<input id="q" name="report">');const quiet=blocked;await page.evaluate(()=>{q.value='synthetic';});await page.waitForTimeout(20);assert.equal(blocked,quiet);
  await assert.rejects(page.evaluate(authSurface),/CREDENTIAL_NAMES_REQUIRED/);
});

test('r12 first credential-block reason survives teardown; teardown is recorded separately',()=>{
  let last;const trace=authTrace(v=>{last=v;});
  trace.emit('started');trace.emit('failed',{reason:'credential_post'});trace.emit('failed',{reason:'task_closed'});trace.emit('failed',{reason:'stopped'});trace.emit('teardown_verified');
  assert.equal(last.reason,'credential_post');assert.equal(last.teardown_reason,'task_closed');assert.equal(last.stage,'failed');
  trace.emit('failed',{reason:'teardown_failed'});assert.equal(authTelemetry(trace.data).teardown_reason,'teardown_failed');assert.equal(authTelemetry(trace.data).reason,'credential_post');
  // Non-credential failures keep the prior last-reason behaviour.
  const other=authTrace();other.emit('failed',{reason:'timeout'});other.emit('failed',{reason:'teardown_failed'});assert.equal(other.data.reason,'teardown_failed');assert.equal(other.data.teardown_reason,undefined);
  assert.equal(authTelemetry({teardown_reason:'SYNTHETIC'}).teardown_reason,undefined);
});
