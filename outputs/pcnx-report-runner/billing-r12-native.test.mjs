import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {chromium} from 'playwright';
import {BillingKernel} from './billing-kernel.mjs';
import {billingLifetime} from './billing-lifetime.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {Runner,origin} from './report.mjs';

// Round-12 regressions for the independent r11 review (B1, B2, F1), ported from its native harness.
// Real BillingKernel Job launch, authenticated CDP transport, acquireBillingPage, probeBillingAuth and Queue.
// The test destination is registered BENEATH the unchanged production context guard; only requests the
// guard allows are forwarded to a test-owned ephemeral loopback HTTP sink. Everything else is offline.
const SECRET='SYNTHETIC_NATIVE';
const home='<div>AVPM | DIVI | FICTIONAL REVIEW</div><button>Logout</button><input aria-label="What can I help you find?">';
const ent='Login with Enterprise Credentials';
const btn=js=>`<button type="button" onclick="${js.replaceAll('&','&amp;').replaceAll('"','&quot;')}">${ent}</button>`;
const post=(type,body)=>`fetch('/capture',{method:'POST',headers:{'content-type':'${type}'},body:${body}}).catch(()=>{}).finally(()=>home())`;
const cases=[
  // B1: credential-bearing GET via fetch, XHR and native form submission with a `pass` control.
  {name:'fetch-get-query',body:btn(`fetch('/capture?password=${SECRET}').catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'xhr-get-query',body:btn(`let x=new XMLHttpRequest();x.open('GET','/capture?password=${SECRET}');x.onloadend=()=>home();x.send()`),reason:'credential_request'},
  {name:'form-get-pass',body:`<form method="get" action="/capture"><input name="pass" value="${SECRET}"><button>${ent}</button></form>`},
  {name:'form-get-pass-empty',body:`<form method="get" action="/capture"><input name="pass"><button>${ent}</button></form>`},
  {name:'fetch-put-body',body:btn(`fetch('/capture',{method:'PUT',headers:{'content-type':'application/x-www-form-urlencoded'},body:'pass=${SECRET}'}).catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  // B2: JSON primitive roots. The first is the reviewer's dynamically populated field (no input event).
  {name:'json-string-dynamic-password',body:'<input id="pw" type="password">'+btn("pw.value='"+SECRET+"';"+post('application/json','JSON.stringify(pw.value)')),reason:'credential_submission'},
  {name:'json-string-literal',body:btn(post('application/json',`JSON.stringify('${SECRET}')`)),reason:'credential_post'},
  {name:'json-array-of-primitives',body:btn(post('application/json',`JSON.stringify(['${SECRET}'])`)),reason:'credential_post'},
  // F1: blocked POSTs keep their first credential reason through teardown.
  {name:'fetch-post-urlencoded',body:btn(post('application/x-www-form-urlencoded',`'password=${SECRET}'`)),reason:'credential_post'},
  {name:'xhr-post',body:btn(`let x=new XMLHttpRequest();x.open('POST','/capture');x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');x.onloadend=()=>home();x.send('password=${SECRET}')`),reason:'credential_post'},
  // Controls: saved-session routing, SSO-shaped GET parameters and a named JSON object pass the boundary.
  {name:'safe-route',body:btn('home()'),safe:true,sent:0},
  {name:'safe-sso-get',body:btn(`fetch('/capture?client_id=synthetic&response_type=code&scope=openid&state=s1&nonce=n1&redirect_uri=%2F').catch(()=>{}).finally(()=>home())`),safe:true,sent:1},
  // Round 13: a named-object JSON POST during authentication is outside the allowlist and fails closed.
  {name:'auth-json-object-post',body:btn(`fetch('/capture',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({report:'synthetic'})}).catch(()=>{}).finally(()=>home())`),reason:'credential_post'}
];

for(const c of cases)test('r12 native Queue credential boundary: '+c.name,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r12-native-')),privateDir=path.join(dir,'private');await mkdir(privateDir);
  const kernel=new BillingKernel(undefined,undefined,{resolve:()=>{throw Error('OFFLINE_TEST');}}),lease=await kernel.lease(dir),browsers=[];
  let q,store,typed=0;const requests=[];
  const sink=http.createServer((req,res)=>{let data='';req.on('data',b=>data+=b);req.on('end',()=>{requests.push({method:req.method,credential:(req.url+data).includes(SECRET)});res.setHeader('Content-Type','text/html');res.end('<script>location.replace("/#/home?done")</script>');});});
  await new Promise(r=>sink.listen(0,'127.0.0.1',r));const sinkBase='http://127.0.0.1:'+sink.address().port;
  const humanBrowser=await chromium.launch({channel:'chrome',headless:true}),human=await humanBrowser.newPage();
  await human.setContent('<main contenteditable="true">UNSAVED SYNTHETIC HUMAN NOTES</main><button>Discard</button>');const before=await human.content();
  t.after(async()=>{if(q)q.closing=true;store?.close();for(const b of browsers)await b.close().catch(()=>{});await lease.release();await humanBrowser.close();sink.closeAllConnections();await new Promise(r=>sink.close(r));await rm(dir,{recursive:true,force:true}).catch(()=>{});});
  const pw={chromium:{connectOverCDP:async(...args)=>{
    const b=await chromium.connectOverCDP(...args);browsers.push(b);const nc=b.newContext.bind(b);
    b.newContext=async options=>{const ctx=await nc(options);await ctx.exposeBinding('reviewEvent',()=>{typed++;});
      await ctx.route('**/*',async rt=>{const req=rt.request(),u=new URL(req.url());
        if(u.origin!==origin)return rt.abort();
        if(u.pathname==='/capture'){const res=await fetch(sinkBase+u.pathname+u.search,{method:req.method(),headers:req.postData()?{'content-type':req.headers()['content-type']||''}:{},body:['GET','HEAD'].includes(req.method())?undefined:req.postData()});return rt.fulfill({status:200,contentType:'text/html',body:await res.text()});}
        return rt.fulfill({contentType:'text/html',body:`<!doctype html><body><h1>Locked</h1>${c.body}<script>window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};addEventListener('input',()=>reviewEvent());if(location.hash.includes('?done'))home();</script></body>`});
      });
      return ctx;};return b;
  }}};
  const r=new Runner(dir);Object.assign(r,{page:human,ctx:human.context(),browser:humanBrowser,pw,billingStateDir:privateDir,billingOwnership:{kernel,...lease}});
  for(const key of ['status','guardReportForm','acquireReportPage','acquireTaskPage','background','open'])r[key]=async()=>{throw Error('VISIBLE_PATH_FORBIDDEN');};
  r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async n=>{assert.equal(n,'session');return{version:2,storage_state:{cookies:[],origins:[]},session_storage:{}};},save:async()=>{throw Error('NO_SHARED_SESSION_WRITE');}}});
  const life=billingLifetime(r);life.state.disabled=true;life.save();store=new Store(':memory:');q=new Queue(store,r,dir);
  const j=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
  const auth=j.performance?.auth||{};
  t.diagnostic(JSON.stringify({case:c.name,state:j.state,code:j.code??null,reason:auth.reason,teardown_reason:auth.teardown_reason??null,stage:auth.stage,held:q.paused,sent:requests.length,auth}));
  // Containment and privacy hold for every case.
  assert.equal(life.state.owners.length,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(privateDir,'billing-profiles')),[]);
  assert.ok(before===await human.content()&&humanBrowser.isConnected());assert.equal(typed,0);assert.equal(life.state.disabled,true);
  assert.equal(JSON.stringify({j,hold:q.pauseReason}).includes(SECRET),false,'credential value reached job/telemetry');
  assert.equal(requests.filter(x=>x.credential).length,0,'credential request reached the synthetic sink');
  if(c.safe){
    assert.equal(j.state,'complete');assert.equal(q.paused,false);assert.equal(requests.length,c.sent);
    assert.equal(j.result.auth_probe,true);assert.equal(j.result.home_verified,true);assert.equal(j.result.teardown_verified,true);assert.equal(j.result.exported,false);assert.equal(auth.reason,'authenticated');
  }else{
    assert.equal(requests.length,0);assert.equal(j.state,'failed');assert.equal(q.paused,true);assert.equal(auth.stage,'failed');
    assert.notEqual(auth.reason,'task_closed');assert.notEqual(auth.reason,'authenticated');
    if(c.reason)assert.equal(auth.reason,c.reason);
  }
});
