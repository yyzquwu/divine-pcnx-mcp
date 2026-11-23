import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fixture} from './billing-fixture.mjs';
import {acquireBillingPage,probeBillingAuth} from './billing-session.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {credentialPost} from './billing-credential-guard.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {origin} from './report.mjs';
import {createServer} from './server.mjs';

for(const [name,html] of [
  ['default filled','<form method="post"><input name="pw" type="password" value="SYNTHETIC"><button>'],
  ['explicit filled','<form method="post"><input name="pw" type="password" value="SYNTHETIC"><button type="submit">'],
  ['default empty','<form method="post"><input name="pw" type="password"><button>'],
  ['external form','<form id="f" method="post"><input name="pw" type="password"></form><button form="f">'],
  ['hidden credential','<form method="post"><input name="credential" type="hidden" value="SYNTHETIC"><button>'],
  ['script submit','<form id="f" method="post"><input name="pw" type="password"></form><button type="button" onclick="f.submit();window.home()">'],
  ['script requestSubmit','<form id="f" method="post"><input name="pw" type="password"></form><button type="button" onclick="f.requestSubmit();window.home()">'],
  ['fetch urlencoded',`<button type="button" onclick="fetch('/credential',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'pw=SYNTHETIC'}).catch(()=>{});window.home()">`],
  ['fetch JSON',`<button type="button" onclick="fetch('/credential',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nested:{password:'SYNTHETIC'}})}).catch(()=>{});window.home()">`],
  ['fetch multipart',`<button type="button" onclick="fetch('/credential',{method:'POST',headers:{'Content-Type':'multipart/form-data; boundary=x'},body:'--x\\r\\nContent-Disposition: form-data; name=pw\\r\\n\\r\\nSYNTHETIC\\r\\n--x--'}).catch(()=>{});window.home()">`],
  ['fetch query',`<button type="button" onclick="fetch('/credential?pw=SYNTHETIC',{method:'POST'}).catch(()=>{});window.home()">`],
  ['popup POST',`<button type="button" onclick="window.open('/popup')">`]
]) test('r11 real Queue probe blocks '+name,async t=>{
  let posted=0,inputs=0;
  const f=await fixture(t,{contextHook:async c=>{
    // Install destination beneath the production context guard (no page-route precedence).
    await c.route(origin+'/**',route=>{
      if(route.request().method()==='POST'){posted++;return route.fulfill({body:'<script>location.replace("/#/home")</script>',contentType:'text/html'});}
      if(route.request().url().endsWith('/popup'))return route.fulfill({contentType:'text/html',body:`<script>fetch('/credential',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'password=SYNTHETIC'}).catch(()=>{})</script>`});
      return route.fallback();
    });
  },pageHook:async p=>{
    await p.exposeFunction('typed',()=>inputs++);
    const go=p.goto.bind(p);p.goto=async(...args)=>{const res=await go(...args);await p.evaluate(html=>{
      document.body.innerHTML='<h1>Locked</h1>'+html+'Login with Enterprise Credentials</button></form>';
      document.addEventListener('input',()=>typed());
    },html);return res;};
  }});
  const life=billingLifetime(f.r);life.state.disabled=true;life.save();
  const store=new Store(':memory:'),q=new Queue(store,f.r,f.dir);t.after(()=>{q.closing=true;store.close();});
  q.billing=probeBillingAuth; // 0.18.0: the queue default is the shared-session probe; this file covers the isolated module
  const j=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
  // 0.18.0: a pre-Process SIGN_IN_REQUIRED is the ordinary sign-in hold (waiting_sign_in); any other refusal is a review hold.
  assert.equal(posted,0);assert.equal(inputs,0);assert.ok(['failed','waiting_sign_in'].includes(j.state));assert.equal(q.paused,true);assert.equal(q.pauseReason,j.state==='failed'?'report_review':'sign_in');
  assert.equal(j.performance.auth.stage,'failed');assert.equal(life.state.disabled,true);assert.equal(life.unresolved(),false);assert.equal(f.processed.length,0);
  await f.clean();
});

test('r11 POST parser rejects credential encodings and fails closed on unknown bodies',()=>{
  const req=(type,body)=>({method:()=> 'POST',url:()=>origin+'/synthetic',headers:()=>({'content-type':type}),postData:()=>body});
  for(const [type,body]of [['application/json','{"nested":[{"password":"SYNTHETIC"}]}'],['application/json','invalid'],['multipart/form-data','Content-Disposition: form-data; name="pwd2"\r\n\r\nSYNTHETIC'],['text/plain','pw=SYNTHETIC'],['application/x-www-form-urlencoded','%70%77=SYNTHETIC']])assert.equal(credentialPost(req(type,body)),true);
  assert.equal(credentialPost(req('application/json','{"report":"synthetic"}')),false);
  assert.equal(credentialPost(req('multipart/form-data','Content-Disposition: form-data; name=report\r\n\r\nSYNTHETIC')),false);
  assert.equal(credentialPost(req('multipart/form-data','uninspectable')),true);
  // Round 12: method-independent. A GET with a credential-named query parameter is a credential request.
  assert.equal(credentialPost({...req('text/plain',''),method:()=> 'GET',url:()=>origin+'/synthetic?password=SYNTHETIC'}),true);
  assert.equal(credentialPost({...req('text/plain',''),method:()=> 'GET'}),false);
});

for(const banner of ['Your account is locked','Too many attempts in this help text'])test('r11 structural Locked avoids false rejection latch: '+banner,async t=>{
  let clicks=0;const f=await fixture(t,{pageHook:async p=>{
    await p.exposeFunction('clicked',()=>clicks++);const go=p.goto.bind(p);p.goto=async(...a)=>{const res=await go(...a);await p.evaluate(banner=>{
      document.body.innerHTML='<h1>Locked</h1><p>'+banner+'</p><input type="password"><button type="button" onclick="clicked();window.home()">Login with Enterprise Credentials</button>';
    },banner);return res;};
  }});
  const task=await acquireBillingPage(f.r);await task.release();assert.equal(clicks,1);assert.equal(task.telemetry().locked_seen,true);assert.notEqual(billingLifetime(f.r).state.signinRejected,true);await f.clean();
});

test('r11 expired job budget refuses before reading saved state or launching',async()=>{
  let reads=0;const r={billingLifetime:{},localVault:()=>{reads++;throw Error('should not read');}};
  await assert.rejects(acquireBillingPage(r,{deadline:Date.now()-1}),e=>e.code==='JOB_TIME_BUDGET'&&e.auth_telemetry.reason==='job_timeout'&&e.review_required);
  assert.equal(reads,0);
});

for(const fresh of [false,true])test('r11 native lease restart with '+(fresh?'fresh':'reused')+' Runner',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r11-restart-'));let resolved=0;
  const make=()=>({page:{isClosed:()=>false},close:async()=>{},status:async()=>({state:'ready'}),reportReviewResolved:async()=>{resolved++;return true;},connect:async()=>({state:'ready'})});
  let r=make(),app=await createServer({port:0,stateDir:dir,runner:r,alertWebhook:''});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  app.queue.startHold('report_review',{code:'REPORT_DATE_REVIEW_REQUIRED',job:{filters:{report:'census'}}});
  const old=r.billingLifetime;await app.close();if(fresh)r=make();app=await createServer({port:0,stateDir:dir,runner:r,alertWebhook:''});
  const res=await fetch(app.base+'/api/session/open',{method:'POST',headers:{'X-PCNX-Token':app.token,'Content-Type':'application/json'},body:'{"interactive":false}'});
  assert.equal(res.status,200);assert.notEqual(old,r.billingLifetime);assert.equal(old.valid(),false);assert.equal(r.billingLifetime.valid(),true);assert.equal(resolved,2);assert.equal(app.queue.paused,false);
});
