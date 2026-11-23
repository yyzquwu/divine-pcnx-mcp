import './test-routing-exemption.mjs';
import {trackBilling} from './billing-proof.mjs';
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

// Round-13 native matrix: Astra's 17 r11 repros, Sol's 15 r12 nearby repros and saved-session SSO
// control, plus allowlist-boundary cases. Real BillingKernel Job, authenticated CDP, Queue and probe.
// Test destinations are registered BENEATH the unchanged production guard. Requests the guard allows to
// /capture or a /callback reach a test-owned loopback sink with ALL request headers, so header and
// cookie transmission is observed independently. Everything else is offline.
const S='SYNTHETIC_NATIVE';
const home='<div>AVPM | DIVI | FICTIONAL REVIEW</div><button>Logout</button><input aria-label="What can I help you find?">';
const ent='Login with Enterprise Credentials';
const MS='https://login.microsoftonline.com',NS='https://auth.netsmartcloud.com';
const btn=js=>`<button type="button" onclick="${js.replaceAll('&','&amp;').replaceAll('"','&quot;')}">${ent}</button>`;
const form=(type='',value='')=>`<form id="f" method="post" action="/capture"><input name="pw" type="password" value="${value}"><button ${type}>${ent}</button></form>`;
const send=(method,encoding='url')=>`fetch('/capture${encoding==='query'?'?password='+S:''}',{method:'${method}'${encoding==='query'?'':encoding==='json'?`,headers:{'content-type':'application/json'},body:JSON.stringify({password:'${S}'})`:`,headers:{"content-type":"application/x-www-form-urlencoded"},body:"password=${S}"`}}).catch(()=>{}).finally(()=>home())`;
const post=(type,body)=>btn(`fetch('/capture',{method:'POST',headers:{'content-type':'${type}'},body:${body}}).catch(()=>{}).finally(()=>home())`);
const chooser=`<h1 id="niam-system-code-header">Select system</h1><button aria-label="dropdown trigger" onclick="document.getElementById('choice').hidden=false">Expand</button><button id="choice" hidden onclick="location.replace('${origin}/#/home?done')">DIVINE HEALTHCARE SERVICES, INC. (DIVI) :</button>`;
const jar=[{name:'review_session',value:'SYNTHETIC_SESSION',domain:'login.microsoftonline.com',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'None'}];
const idpForm=fields=>`<form method="post" action="${NS}/callback">${Object.entries(fields).map(([k,v])=>`<input type="hidden" name="${k}" value="${v}">`).join('')}</form><script>document.forms[0].submit()</script>`;
const sso={jar,requireCookie:true,safe:true,sso:true};
const cases=[
  // Astra r11 matrix (16) + JSON-string case.
  {name:'astra-default-empty',body:form()},{name:'astra-default-filled',body:form('',S)},{name:'astra-explicit-submit',body:form('type="submit"',S)},
  {name:'astra-external-form',body:`<form id="f" method="post" action="/capture"><input name="pw" type="password"></form><button form="f">${ent}</button>`},
  {name:'astra-button-in-form',body:'<form><input name="pw" type="password">'+btn('home()')+'</form>',safe:true},
  {name:'astra-script-submit',body:'<form id="f" method="post" action="/capture"><input name="pw" type="password"></form>'+btn('f.submit();home()')},
  {name:'astra-script-request-submit',body:'<form id="f" method="post" action="/capture"><input name="pw" type="password"></form>'+btn('f.requestSubmit();home()')},
  {name:'astra-fetch-post',body:btn(send('POST')),reason:'credential_post'},{name:'astra-fetch-post-json',body:btn(send('POST','json')),reason:'credential_post'},
  {name:'astra-fetch-post-query',body:btn(send('POST','query')),reason:'credential_post'},
  {name:'astra-xhr-post',body:btn(`let x=new XMLHttpRequest();x.open('POST','/capture');x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');x.onloadend=()=>home();x.send('password=${S}')`),reason:'credential_post'},
  {name:'astra-fetch-get-query',body:btn(send('GET','query')),reason:'credential_request'},
  {name:'astra-xhr-get-query',body:btn(`let x=new XMLHttpRequest();x.open('GET','/capture?password=${S}');x.onloadend=()=>home();x.send()`),reason:'credential_request'},
  {name:'astra-form-get-pass',body:`<form method="get" action="/capture"><input name="pass" value="${S}"><button>${ent}</button></form>`},
  {name:'astra-enter-key',body:form('type="submit"',S),trigger:'enter'},
  {name:'astra-safe-route',body:btn('home()'),safe:true},
  {name:'astra-json-string-password',body:'<input id="pw" type="password">'+btn(`pw.value='${S}';fetch('/capture',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(pw.value)}).catch(()=>{}).finally(()=>home())`)},
  // Sol r12 nearby matrix (15). Blockers: header, cookie, nested JSON string, innocuous multipart.
  {name:'sol-header-password',body:btn(`fetch('/capture',{headers:{password:'${S}'}}).catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'sol-cookie-password',body:btn(`document.cookie='password=${S}; path=/; Secure';fetch('/capture').catch(()=>{}).finally(()=>home())`)},
  {name:'sol-multipart-password',body:btn(`let f=new FormData();f.append('password','${S}');fetch('/capture',{method:'POST',body:f}).catch(()=>{}).finally(()=>home())`),reason:'credential_post'},
  {name:'sol-multipart-innocuous',body:btn(`let f=new FormData();f.append('d','${S}');fetch('/capture',{method:'POST',body:f}).catch(()=>{}).finally(()=>home())`),reason:'credential_post'},
  {name:'sol-text-plain',body:post('text/plain',`'password=${S}'`),reason:'credential_post'},
  {name:'sol-beacon-text',body:btn(`navigator.sendBeacon('/capture','password=${S}');setTimeout(home,500)`),reason:'credential_post'},
  {name:'sol-beacon-form',body:btn(`let f=new FormData();f.append('password','${S}');navigator.sendBeacon('/capture',f);setTimeout(home,500)`),reason:'credential_post'},
  {name:'sol-nested-json-string',body:post('application/json',`JSON.stringify({d:JSON.stringify({password:'${S}'})})`),reason:'credential_post'},
  {name:'sol-nested-json-object',body:post('application/json',`JSON.stringify({d:{password:'${S}'}})`),reason:'credential_post'},
  {name:'sol-query-case',body:btn(`fetch('/capture?PassWord=${S}').catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'sol-query-encoded',body:btn(`fetch('/capture?%70ass=${S}').catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'sol-href-query',body:btn(`location.href='/capture?password=${S}'`),reason:'credential_request'},
  {name:'sol-fragment',body:btn(`fetch('/capture#password=${S}').catch(()=>{}).finally(()=>home())`),safe:true,sent:1},
  // Deviation (receipt): the r12 SSO-shaped control's named-object JSON POST is not saved-session SSO. Under the
  // allowlist it fails closed during auth (its GET still reaches the sink first); see sso-shape-get for the GET control.
  {name:'sol-sso-shape',body:btn(`fetch('/capture?client_id=synthetic&state=s1&nonce=n1&redirect_uri=%2F').then(()=>fetch('/capture',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({report:'synthetic',ids:[1,2],nested:{flag:true}})})).catch(()=>{}).finally(()=>home())`),sent:1,reason:'credential_post'},
  {name:'sso-shape-get',body:btn(`fetch('/capture?client_id=synthetic&state=s1&nonce=n1&redirect_uri=%2F').catch(()=>{}).finally(()=>home())`),safe:true,sent:1},
  {name:'sol-dynamic-innocuous',body:'<input id="pw" type="password">'+btn(`pw.value='${S}';fetch('/capture',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({d:pw.value})}).catch(()=>{}).finally(()=>home())`)},
  // Sol's native saved-session SSO control: restored HttpOnly IdP cookie, Enterprise -> Microsoft -> Netsmart chooser -> Home.
  {name:'sol-saved-session-idp',body:btn(`location.href='${MS}/review'`),ms:`<script>location.replace("${NS}/review")</script>`,...sso},
  // Allowlist boundary: protocol form_post from the IdP is the only permitted body; everything else fails closed.
  {name:'sso-form-post-callback',body:btn(`location.href='${MS}/review'`),ms:idpForm({code:'c1',state:'s1',id_token:'t1',session_state:'ss1'}),...sso,sent:1},
  {name:'form-post-extra-field',body:btn(`location.href='${MS}/review'`),ms:idpForm({code:'c1',d:S}),jar,requireCookie:true,reason:'credential_post'},
  {name:'form-post-from-pcnx',body:btn(`let f=document.createElement('form');f.method='post';f.action='${NS}/callback';let i=document.createElement('input');i.name='code';i.value='${S}';f.append(i);document.body.append(f);f.submit()`),reason:'credential_post'},
  {name:'innocuous-header',body:btn(`fetch('/capture',{headers:{'x-d':'${S}'}}).catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'accept-header-value',body:btn(`fetch('/capture',{headers:{accept:'${S}'}}).catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'empty-post',body:btn(`fetch('/capture',{method:'POST'}).catch(()=>{}).finally(()=>home())`),reason:'credential_post'},
  {name:'put-method',body:btn(`fetch('/capture',{method:'PUT'}).catch(()=>{}).finally(()=>home())`),reason:'credential_request'},
  {name:'iframe-cookie',body:btn(`let fr=document.createElement('iframe');document.body.append(fr);fr.contentDocument.cookie='password=${S}; path=/; Secure';fetch('/capture').catch(()=>{}).finally(()=>home())`)},
  {name:'cookie-store',body:btn(`cookieStore.set('password','${S}').catch(()=>{}).finally(()=>fetch('/capture').catch(()=>{}).finally(()=>home()))`)},
  {name:'websocket',body:btn(`try{new WebSocket('wss://lasapcpcnx.netsmartcloud.com/ws')}catch{}home()`)},
  {name:'websocket-constructor-alias',body:btn(`try{new (WebSocket.prototype.constructor)('wss://lasapcpcnx.netsmartcloud.com/ws')}catch{}home()`)},
  {name:'iframe-websocket',body:btn(`let fr=document.createElement('iframe');document.body.append(fr);try{new fr.contentWindow.WebSocket('wss://lasapcpcnx.netsmartcloud.com/ws')}catch{}home()`)},
  {name:'webrtc',body:btn(`try{new RTCPeerConnection()}catch{}home()`)},
  {name:'worker',body:btn(`try{new Worker(window.URL.createObjectURL(new Blob(['postMessage(1)'])))}catch{}home()`)}
];

for(const c of cases)test('r13 native auth boundary: '+c.name,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r13-native-')),privateDir=path.join(dir,'private');await mkdir(privateDir);
  const kernel=new BillingKernel(undefined,undefined,{resolve:()=>{throw Error('OFFLINE_TEST');}}),lease=await kernel.lease(dir),browsers=[];
  const record=trackBilling(t,kernel);let q,store,typed=0;const requests=[];
  const sink=http.createServer((req,res)=>{let data='';req.on('data',b=>data+=b);req.on('end',()=>{requests.push({method:req.method,credential:(req.url+data+JSON.stringify(req.headers)).includes(S)});res.setHeader('Content-Type','text/html');res.end('<script>location.replace("/#/home?done")</script>');});});
  await new Promise(r=>sink.listen(0,'127.0.0.1',r));const sinkBase='http://127.0.0.1:'+sink.address().port;
  const humanBrowser=await chromium.launch({channel:'chrome',headless:true}),human=await humanBrowser.newPage();
  await human.setContent('<main contenteditable="true">UNSAVED SYNTHETIC HUMAN NOTES</main><button>Discard</button>');const before=await human.content();
  t.after(async()=>{if(q)q.closing=true;store?.close();for(const b of browsers)await b.close().catch(()=>{});await lease.release();await humanBrowser.close();sink.closeAllConnections();await new Promise(r=>sink.close(r));await rm(dir,{recursive:true,force:true}).catch(()=>{});});
  const forward=async req=>{const u=new URL(req.url());const res=await fetch(sinkBase+u.pathname+u.search,{method:req.method(),headers:Object.fromEntries(Object.entries(await req.allHeaders()).filter(([k])=>!['host','content-length','connection'].includes(k)&&!k.startsWith(':'))),body:['GET','HEAD'].includes(req.method())?undefined:req.postData()});return res.text();};
  const pw={chromium:{connectOverCDP:async(...args)=>{
    const b=await chromium.connectOverCDP(...args);browsers.push(b);const nc=b.newContext.bind(b);
    b.newContext=async options=>{const ctx=await nc(options);await ctx.exposeBinding('reviewEvent',()=>{typed++;});
      await ctx.route('**/*',async rt=>{const req=rt.request(),u=new URL(req.url());
        if(u.origin===MS&&c.ms){if(c.requireCookie&&!(await req.allHeaders()).cookie?.includes('review_session=SYNTHETIC_SESSION'))return rt.abort();return rt.fulfill({contentType:'text/html',body:c.ms});}
        if(u.origin===NS){if(u.pathname==='/callback')await forward(req);return rt.fulfill({contentType:'text/html',body:chooser});}
        if(u.origin!==origin)return rt.abort();
        if(u.pathname==='/capture')return rt.fulfill({status:200,contentType:'text/html',body:await forward(req)});
        return rt.fulfill({contentType:'text/html',body:`<!doctype html><body><h1>Locked</h1>${c.body}<script>window.home=()=>{location.hash='/home';document.body.innerHTML=${JSON.stringify(home)}};addEventListener('input',()=>reviewEvent());if(location.hash.includes('?done'))home();</script></body>`});
      });
      if(c.trigger==='enter'){const np=ctx.newPage.bind(ctx);ctx.newPage=async()=>{const p=await np(),go=p.goto.bind(p);p.goto=async(...a)=>{const x=await go(...a);await p.locator('input[type=password]').press('Enter');return x;};return p;};}
      return ctx;};return b;
  }}};
  const r=new Runner(dir);Object.assign(r,{page:human,ctx:human.context(),browser:humanBrowser,pw,billingStateDir:privateDir,billingOwnership:{kernel,...lease}});
  for(const key of ['status','guardReportForm','acquireReportPage','acquireTaskPage','background','open'])r[key]=async()=>{throw Error('VISIBLE_PATH_FORBIDDEN');};
  r.localVault=async()=>({cfg:{reuse_session:true},vault:{load:async n=>{assert.equal(n,'session');return{version:2,storage_state:{cookies:c.jar||[],origins:[]},session_storage:{}};},save:async()=>{throw Error('NO_SHARED_SESSION_WRITE');}}});
  const life=billingLifetime(r);life.state.disabled=true;life.save();store=new Store(path.join(dir,'jobs.sqlite'));q=new Queue(store,r,dir);
  const j=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);
  const auth=j.performance?.auth||{};
  await record({job:j,q,dir,priv:privateDir,delivery:requests.filter(x=>x.credential).length,expectedFailure:!c.safe});
  t.diagnostic(JSON.stringify({case:c.name,state:j.state,code:j.code??null,reason:auth.reason,teardown_reason:auth.teardown_reason??null,stage:auth.stage,held:q.paused,sent:requests.length,idp:auth.idp_redirect_seen,chooser:auth.chooser_seen,provider_actions:auth.provider_actions}));
  assert.equal(life.state.owners.length,0);assert.equal(kernel.transports.size,0);assert.deepEqual(await readdir(path.join(privateDir,'billing-profiles')),[]);
  assert.ok(before===await human.content()&&humanBrowser.isConnected());assert.equal(typed,0);assert.equal(life.state.disabled,true);
  assert.equal(JSON.stringify({j,hold:q.pauseReason}).includes(S),false,'credential value reached job/telemetry');
  assert.equal(requests.filter(x=>x.credential).length,0,'credential reached the synthetic sink');
  assert.equal(requests.length,c.sent??0);
  if(c.safe){
    assert.equal(j.state,'complete');assert.equal(q.paused,false);assert.equal(auth.reason,'authenticated');
    assert.equal(j.result.auth_probe,true);assert.equal(j.result.home_verified,true);assert.equal(j.result.teardown_verified,true);assert.equal(j.result.exported,false);
    if(c.sso){assert.equal(auth.idp_redirect_seen,true);assert.equal(auth.chooser_seen,true);assert.equal(auth.provider_actions,2);assert.equal(auth.enterprise_clicks,1);}
  }else{
    assert.equal(j.state,'failed');assert.equal(q.paused,true);assert.equal(auth.stage,'failed');
    assert.notEqual(auth.reason,'task_closed');assert.notEqual(auth.reason,'authenticated');
    if(c.reason)assert.equal(auth.reason,c.reason);
  }
});
