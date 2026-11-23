import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {chromium} from 'playwright';
import {CREDENTIAL_NAMES,authRequestAllowed,formPostAllowed,installCredentialGuard,guardBillingPage,AUTH_HEADER_NAMES,FORM_POST_FIELDS} from './billing-credential-guard.mjs';
import {origin} from './report.mjs';
import {authSurface,routeBillingSignIn} from './billing-auth.mjs';

const nav={accept:'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7','accept-language':'en-US','upgrade-insecure-requests':'1','user-agent':'Mozilla/5.0 synthetic','sec-fetch-mode':'navigate','sec-ch-ua':'"synthetic"'};
const snap=(o={})=>({method:'GET',resourceType:'document',url:origin+'/#/home',headers:{...nav},body:'',...o});
const known=async p=>p==='jar=1';

test('r13 auth allowlist: browser-default GET passes; everything outside fails closed',async()=>{
  assert.equal(await authRequestAllowed(snap(),known),true);
  assert.equal(await authRequestAllowed(snap({headers:{...nav,cookie:'jar=1'}}),known),true);
  assert.equal(await authRequestAllowed(snap({url:origin+'/authorize?client_id=x&state=s&nonce=n&redirect_uri=%2F'}),known),true);
  for(const [why,s] of [
    ['credential query',snap({url:origin+'/x?PassWord=SYNTHETIC'})],['encoded query',snap({url:origin+'/x?%70ass=SYNTHETIC'})],['user-info',snap({url:'https://u:SYNTHETIC@lasapcpcnx.netsmartcloud.com/'})],
    ['password header',snap({headers:{...nav,password:'SYNTHETIC'}})],['innocuous header',snap({headers:{...nav,'x-d':'SYNTHETIC'}})],['authorization',snap({headers:{...nav,authorization:'Bearer SYNTHETIC'}})],
    ['accept value',snap({headers:{...nav,accept:'SYNTHETIC'}})],['cache-control value',snap({headers:{...nav,'cache-control':'SYNTHETIC'}})],['GET content-type',snap({headers:{...nav,'content-type':'text/plain'}})],
    ['unknown cookie',snap({headers:{...nav,cookie:'jar=1; password=SYNTHETIC'}})],['changed jar value',snap({headers:{...nav,cookie:'jar=SYNTHETIC'}})],
    ['PUT',snap({method:'PUT'})],['OPTIONS',snap({method:'OPTIONS'})],['DELETE',snap({method:'DELETE'})],['ws scheme',snap({url:'wss://lasapcpcnx.netsmartcloud.com/'})],
    ['JSON POST',snap({method:'POST',resourceType:'fetch',headers:{...nav,'content-type':'application/json'},body:'{"report":"x"}'})],
    ['multipart',snap({method:'POST',resourceType:'fetch',headers:{...nav,'content-type':'multipart/form-data; boundary=x'},body:'--x'})],
    ['text/plain',snap({method:'POST',resourceType:'fetch',headers:{...nav,'content-type':'text/plain'},body:'d'})],
    ['beacon',snap({method:'POST',resourceType:'ping',headers:{...nav,'content-type':'text/plain;charset=UTF-8'},body:'d'})],
    ['empty POST',snap({method:'POST',resourceType:'fetch'})]
  ])assert.equal(await authRequestAllowed(s,known),false,why);
});

test('r13 form_post boundary: exact protocol fields from an IdP origin to a callback origin only',()=>{
  const fp=(o={})=>({method:'POST',resourceType:'document',url:'https://auth.netsmartcloud.com/callback',headers:{origin:'https://login.microsoftonline.com','content-type':'application/x-www-form-urlencoded'},body:'code=c&state=s&id_token=t&session_state=ss',...o});
  assert.equal(formPostAllowed(fp()),true);
  assert.equal(formPostAllowed(fp({body:'SAMLResponse=x&RelayState=y',url:origin+'/saml'})),true);
  for(const [why,s] of [['extra field',fp({body:'code=c&d=SYNTHETIC'})],['duplicate field',fp({body:'code=c&code=SYNTHETIC'})],['PCNX initiator',fp({headers:{origin,'content-type':'application/x-www-form-urlencoded'}})],
    ['null origin',fp({headers:{origin:'null','content-type':'application/x-www-form-urlencoded'}})],['foreign callback',fp({url:'https://example.invalid/callback'})],['fetch not navigation',fp({resourceType:'fetch'})],
    ['JSON',fp({headers:{origin:'https://login.microsoftonline.com','content-type':'application/json'},body:'{"code":"c"}'})],['empty',fp({body:''})]])assert.equal(formPostAllowed(s),false,why);
  assert.deepEqual(FORM_POST_FIELDS,['code','state','id_token','session_state','SAMLResponse','RelayState']);
  assert.ok(!AUTH_HEADER_NAMES.some(h=>/pass|auth|token|x-/.test(h)));
});

test('r13 export phase starts only on endAuth; script cookies, sockets and JSON objects are then permitted',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());
  const run=async end=>{
    const ctx=await browser.newContext(),fails=[],seen=[];
    await ctx.route(origin+'/**',r=>{seen.push(r.request().method()+' '+new URL(r.request().url()).pathname);return r.fulfill({contentType:'text/html',body:'<h1>synthetic</h1>'});});
    const guard=await installCredentialGuard(ctx,reason=>fails.push(reason),{jar:[]});
    const page=await ctx.newPage();await page.goto(origin+'/');
    if(end)assert.equal(await guard.endAuth(),true);
    const out=await page.evaluate(async()=>{const r={};document.cookie='synthetic_pref=1';r.cookie=document.cookie.includes('synthetic_pref=1');
      try{new WebSocket('wss://lasapcpcnx.netsmartcloud.com/ws').close();r.ws=true;}catch{r.ws=false;}
      r.post=await fetch('/api',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({report:'synthetic'})}).then(()=>true,()=>false);return r;});
    await page.waitForTimeout(50);await ctx.close();return {out,fails,seen,phase:guard.phase()};
  };
  const auth=await run(false);
  assert.deepEqual(auth.out,{cookie:false,ws:false,post:false});assert.ok(auth.fails.length>0);assert.equal(auth.phase,'auth');assert.ok(!auth.seen.includes('POST /api'));
  const exp=await run(true);
  assert.deepEqual(exp.fails,[]);assert.equal(exp.phase,'export');assert.equal(exp.out.cookie,true);assert.equal(exp.out.post,true);assert.ok(exp.seen.includes('POST /api'));
  // A document created after endAuth is also outside the auth phase; credential screens still apply.
  const ctx=await browser.newContext(),fails=[];await ctx.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:'ok'}));
  const guard=await installCredentialGuard(ctx,reason=>fails.push(reason));await guard.endAuth();
  const page=await ctx.newPage();await page.goto(origin+'/');
  assert.equal(await page.evaluate(()=>{document.cookie='later=1';return document.cookie.includes('later=1');}),true);
  assert.equal(await page.evaluate(()=>fetch('/x',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify('SYNTHETIC')}).then(()=>true,()=>false)),false);
  assert.deepEqual(fails,['credential_post']);await ctx.close();
});

// Serialized real guard in synthetic realms; no browser or native request implementation.
const storageProbe='cookietest=1; SameSite=Strict';
function probeRealm(before='',startOrigin=origin){
  const c=vm.createContext({fixtureOrigin:startOrigin});
  vm.runInContext(`
    const realGlobal=globalThis;
    globalThis.counts={writes:0,reads:0,reports:0,fetch:0,xhr:0,beacon:0,socket:0,store:0};
    globalThis.DOMException=class extends Error{constructor(message,name){super(message);this.name=name;}};
    globalThis.Document=class{};
    Object.defineProperty(Document.prototype,'cookie',{configurable:true,get(){counts.reads++;return 'original=unchanged';},set(v){counts.writes++;}});
    globalThis.originalDoc=globalThis.document=new Document();globalThis.location={origin:fixtureOrigin};
    globalThis.__pcnxCredentialBlocked=()=>{counts.reports++;return Promise.resolve();};
    globalThis.fetch=()=>{counts.fetch++;return Promise.resolve('sent');};
    globalThis.XMLHttpRequest=class{send(){counts.xhr++;return 'sent';}};
    globalThis.Navigator=class{sendBeacon(){counts.beacon++;return true;}};
    globalThis.WebSocket=class{constructor(){counts.socket++;}};
    globalThis.CookieStore=class{set(){counts.store++;return Promise.resolve();}delete(){counts.store++;return Promise.resolve();}};
  `,c);
  vm.runInContext(before,c);
  vm.runInContext(`(${guardBillingPage.toString()})({names:'password|email',secret:'SYNTHETIC_AUTH_ONLY'});`,c);
  return c;
}
function probeWrite(c,v,receiver='originalDoc'){
  if(arguments.length<2)v=storageProbe;
  c.value=v;return vm.runInContext(`(()=>{try{Object.getOwnPropertyDescriptor(Document.prototype,'cookie').set.call(${receiver},value);return 'returned';}catch(e){return e.name;}})()`,c);
}
async function probeBlocked(c){
  assert.equal(c.counts.writes,0);assert.ok(c.counts.reports>0);
  const r=await vm.runInContext(`(async()=>{let f,x;try{await fetch('/synthetic');f='sent';}catch(e){f=e.name;}try{new XMLHttpRequest().send();x='sent';}catch(e){x=e.name;}return [f,x,new Navigator().sendBeacon()];})()`,c);
  assert.deepEqual(Array.from(r),['SecurityError','SecurityError',false]);
  assert.equal(c.counts.fetch+c.counts.xhr+c.counts.beacon,0);
}
test('r176 fixed storage probe is refused without a credential latch',async()=>{
  const c=probeRealm();assert.equal(probeWrite(c),'SecurityError');
  assert.equal(c.counts.writes,0);assert.equal(c.counts.reports,0);assert.equal(c.__pcnxCredentialAttempt,undefined);
  assert.equal(await vm.runInContext("fetch('/synthetic')",c),'sent');assert.equal(c.counts.fetch,1);
});
test('r176 repeated fixed probes remain refused without cookie delivery',()=>{
  const c=probeRealm();for(let i=0;i<3;i++)assert.equal(probeWrite(c),'SecurityError');
  assert.equal(c.counts.writes+c.counts.reports,0);
});
test('r176 fixed probe does not replace or invoke the original cookie getter',()=>{
  const c=probeRealm();probeWrite(c);assert.equal(c.counts.reads,0);
  assert.equal(vm.runInContext('originalDoc.cookie',c),'original=unchanged');assert.equal(c.counts.reads,1);
});
test('r176 near-miss and deletion strings retain fatal cookie refusal',async()=>{
  for(const v of ['cookietest=1','cookietest=2; SameSite=Strict','cookietest=1;SameSite=Strict','cookietest=1; SameSite=strict','CookieTest=1; SameSite=Strict',storageProbe+' ',storageProbe+'; path=/',storageProbe+'; password=SYNTHETIC','cookietest=1; expires=Thu, 01-Jan-1970 00:00:01 GMT; SameSite=Strict','password=SYNTHETIC']){
    const c=probeRealm();assert.equal(probeWrite(c,v),'returned');await probeBlocked(c);
  }
});
test('r176 probe equality does not coerce objects or nonstring values',async()=>{
  let converted=0;for(const v of [null,undefined,1,new String(storageProbe),{toString(){converted++;return storageProbe;}}]){const c=probeRealm();probeWrite(c,v);await probeBlocked(c);}assert.equal(converted,0);
});
test('r176 CookieStore receives no fixed-probe exception',async()=>{
  const c=probeRealm();await assert.rejects(vm.runInContext("new CookieStore().set('cookietest','1')",c),e=>e.name==='SecurityError');
  assert.equal(c.counts.store,0);await probeBlocked(c);
});
test('r176 foreign and opaque origins retain fatal cookie refusal',async()=>{
  for(const o of ['https://foreign.invalid','http://lasapcpcnx.netsmartcloud.com','https://lasapcpcnx.netsmartcloud.com:444','null','']){const c=probeRealm('',o);probeWrite(c);await probeBlocked(c);}
});
test('r176 missing captured document cannot grant probe authority',async()=>{
  const c=probeRealm('globalThis.document=undefined;');probeWrite(c);await probeBlocked(c);
});
test('r176 capture failure falls back to the original fatal refusal',async()=>{
  const c=probeRealm("Object.defineProperty(globalThis,'location',{configurable:true,get(){throw Error('synthetic');}});");probeWrite(c);await probeBlocked(c);
});
test('r176 foreign document receiver cannot use a PCNX probe exception',async()=>{
  const c=probeRealm();vm.runInContext('globalThis.foreignDoc=new Document();',c);probeWrite(c,storageProbe,'foreignDoc');await probeBlocked(c);
});
test('r176 rebinding globalThis location and document cannot grant foreign authority',async()=>{
  const c=probeRealm('','https://foreign.invalid');
  vm.runInContext("globalThis.location={origin:'https://lasapcpcnx.netsmartcloud.com'};globalThis.document=originalDoc;globalThis.globalThis={location:{origin:'https://lasapcpcnx.netsmartcloud.com'},document:originalDoc};",c);
  probeWrite(c);await probeBlocked(c);
});
test('r176 replacement document cannot acquire captured document identity',async()=>{
  const c=probeRealm();vm.runInContext('globalThis.document=new Document();',c);probeWrite(c,storageProbe,'document');await probeBlocked(c);
});
test('r176 captured origin is read once before subsequent global mutation',()=>{
  const c=probeRealm("globalThis.originReads=0;Object.defineProperty(location,'origin',{get(){originReads++;return fixtureOrigin;}});");
  vm.runInContext("globalThis.globalThis={get location(){throw Error('must not read');},document:new Document()};",c);
  assert.equal(probeWrite(c),'SecurityError');assert.equal(c.originReads,1);assert.equal(c.counts.reports+c.counts.writes,0);
});
test('r176 an existing attempt wins before the fixed-probe branch',async()=>{
  const c=probeRealm();probeWrite(c,'password=SYNTHETIC');assert.equal(probeWrite(c),'returned');assert.equal(c.counts.reports,2);await probeBlocked(c);
});
test('r176 EXPORT ordinary cookie writes preserve the native setter',()=>{
  const c=probeRealm();vm.runInContext("__pcnxAuthPhaseEnd('SYNTHETIC_AUTH_ONLY');",c);assert.equal(probeWrite(c,'ordinary=1'),'returned');assert.equal(c.counts.writes,1);assert.equal(c.counts.reports,0);
});
test('r176 EXPORT fixed-probe string preserves the native setter',()=>{
  const c=probeRealm();vm.runInContext("__pcnxAuthPhaseEnd('SYNTHETIC_AUTH_ONLY');",c);assert.equal(probeWrite(c),'returned');assert.equal(c.counts.writes,1);assert.equal(c.counts.reports,0);
});
test('r176 ending AUTH cannot clear an already attempted latch',async()=>{
  const c=probeRealm();probeWrite(c,'password=SYNTHETIC');vm.runInContext("__pcnxAuthPhaseEnd('SYNTHETIC_AUTH_ONLY');",c);probeWrite(c);await probeBlocked(c);
});
test('r176 a refused fixed probe does not exempt a later unsupported channel',async()=>{
  const c=probeRealm();assert.equal(probeWrite(c),'SecurityError');assert.throws(()=>vm.runInContext("new WebSocket('wss://synthetic.invalid')",c),e=>e.name==='SecurityError');assert.equal(c.counts.socket,0);await probeBlocked(c);
});

// Synthetic DOM metadata only. The real serialized authSurface runs once per scan/action.
function localLoginSurface(change=()=>{}) {
  const elements=[],state={clicks:0,body:'Username Password',origin,attempted:false,popup:false,review:false};
  const node=(tag,attrs={},text='')=>{const e={tag,attrs,innerText:text,textContent:text,isConnected:true,visible:true,disabled:false,form:null,value:'',autofill:false,
    getAttribute(k){return Object.hasOwn(this.attrs,k)?this.attrs[k]:null;},getClientRects(){return this.visible?[{}]:[];},matches(){return this.autofill;},
    closest(){return this.parent;},click(){state.clicks++;}};Object.defineProperties(e,{type:{get(){return this.attrs.type||'submit';}},name:{get(){return this.attrs.name||'';}}});elements.push(e);return e;};
  const host=node('app-login');host.contains=e=>!!e&&e.parent===host;
  const user=node('input',{id:'loginUsername',type:'text',name:'uname',autocomplete:'false',placeholder:'Enter Username','aria-labelledby':'loginUserName-header'});
  const pass=node('input',{id:'loginpassword',type:'password',name:'psw',autocomplete:'one-time-code',placeholder:'Enter Password','aria-labelledby':'loginpassword-header'});
  const back=node('button',{id:'app-login-back-to-niam-login-button',type:'button'},'Login with Enterprise Credentials');
  const ulabel=node('h5',{id:'loginUserName-header'},'Username'),plabel=node('h5',{id:'loginpassword-header'},'Password');
  for(const e of elements)if(e!==host)e.parent=host;
  const q=sel=>sel==='app-login'?elements.filter(e=>e.tag==='app-login'):sel==='button,[role="button"]'?elements.filter(e=>e.tag==='button'):sel==='input,textarea'?elements.filter(e=>['input','textarea'].includes(e.tag)):sel==='input[autocomplete="one-time-code"]'?elements.filter(e=>e.tag==='input'&&e.attrs.autocomplete==='one-time-code'):sel==='input[type="email"],input[type="password"]'?elements.filter(e=>e.tag==='input'&&['email','password'].includes(e.type)):sel.startsWith('#')?elements.filter(e=>e.attrs.id===sel.slice(1)):sel==='h1,h2,h3,h4,h5,h6,[role="heading"]'?elements.filter(e=>e.tag==='h5'):[];
  const fixture={state,elements,host,user,pass,back,ulabel,plabel,node};change(fixture);
  const ctx=vm.createContext({document:{body:{innerText:state.body},querySelectorAll:q,querySelector:s=>s==='dialog[open]'&&state.review?{}:q(s)[0]||null},location:{origin:state.origin,hash:'#/home',href:state.origin+'/#/home'},getComputedStyle:()=>({visibility:'visible'}),__pcnxCredentialAttempt:state.attempted,__pcnxBillingAuthPopup:state.popup,__pcnxBilling:{valid:()=>true},__pcnxBillingAuthStopped:false});
  return {...fixture,scan:action=>vm.runInContext(`(${authSurface.toString()})(${JSON.stringify({names:CREDENTIAL_NAMES,action})})`,ctx)};
}
test('r179 exact empty public local form permits only its non-submit Enterprise switch',()=>{
  const f=localLoginSurface();assert.equal(f.scan().reason,null);assert.equal(f.state.clicks,0);const out=f.scan('enterprise');assert.equal(out.outcome,'clicked');assert.equal(f.state.clicks,1);assert.equal(f.user.value,'');assert.equal(f.pass.value,'');
});
const localRefusals=[
 ['username populated',f=>f.user.value='SYNTHETIC'],['password populated',f=>f.pass.value='SYNTHETIC'],
 ['username autofill',f=>f.user.autofill=true],['password autofill',f=>f.pass.autofill=true],
 ['foreign origin',f=>f.state.origin='https://foreign.example'],['Microsoft origin',f=>f.state.origin='https://login.microsoftonline.com'],['Netsmart origin',f=>f.state.origin='https://auth.netsmartcloud.com'],
 ['password marker',f=>f.pass.attrs.id='other-password'],['username marker',f=>f.user.attrs.name='other-name'],['password toggled text',f=>f.pass.attrs.type='text'],
 ['unknown email',f=>f.node('input',{type:'email'})],['real OTP',f=>f.node('input',{type:'text',autocomplete:'one-time-code',name:'otp'})],
 ['MFA phrase',f=>f.state.body='Verify your identity'],['open review',f=>f.state.review=true],['latched attempt',f=>f.state.attempted=true],['owned popup',f=>f.state.popup=true],
 ['button form owner',f=>f.back.form={}],['username external form',f=>f.user.form={}],['password external form',f=>f.pass.form={}],['explicit form association',f=>f.back.attrs.form='external'],
 ['duplicate component',f=>f.node('app-login')],['duplicate Enterprise',f=>f.node('button',{type:'button'},'Login with Enterprise Credentials')],
 ['submit button',f=>f.back.attrs.type='submit'],['disabled button',f=>f.back.disabled=true],['wrong switch id',f=>f.back.attrs.id='other-enterprise'],
 ['wrong password label',f=>f.plabel.innerText='Verification code'],['foreign component input',f=>f.user.parent={}],['hidden username',f=>f.user.visible=false]
];
for(const [name,change]of localRefusals)test('r179 known-empty qualification refuses '+name,()=>{
  const f=localLoginSurface(change),surface=f.scan();
  if(['button form owner','explicit form association','duplicate Enterprise','submit button','disabled button','wrong switch id'].includes(name)){assert.equal(surface.reason,null);assert.equal(surface.enterprise,false);assert.equal(surface.local_login,true);}
  else assert.notEqual(surface.reason,null);
  const out=f.scan('enterprise');assert.notEqual(out.outcome,'clicked');assert.equal(f.state.clicks,0);
});
test('r179 final routing task rechecks a field populated after an earlier empty scan',()=>{
  const f=localLoginSurface();assert.equal(f.scan().reason,null);f.user.value='SYNTHETIC';assert.notEqual(f.scan('enterprise').outcome,'clicked');assert.equal(f.state.clicks,0);
});

// The exact noninteractive public waiting component is progress, never Home or an action target.
function waitingSurface(change={}){
 const message=change.message||'Enterprise authentication in progress...',node={isConnected:true,getClientRects:()=>[{}]},label={...node,innerText:message};
 const dialog={...node,innerText:message,querySelectorAll:()=>[host],querySelector:()=>change.interactive?{}:null};
 const host={...node,closest:s=>s.startsWith('mat-dialog')?dialog:{},querySelector:()=>label};
 const extra={...node},query=s=>s==='app-waiting-dialog'?[host]:s.startsWith('[role="dialog"]')?[dialog,...(change.extra?[extra]:[])]:[];
 const c=vm.createContext({document:{body:{innerText:change.mfa?'Verify your identity':message},querySelectorAll:query,querySelector:()=>null},location:{origin:change.origin||origin,hash:'#/home'},getComputedStyle:()=>({visibility:'visible'}),__pcnxCredentialAttempt:!!change.attempted,__pcnxBillingAuthPopup:!!change.popup,__pcnxBilling:{valid:()=>true}});
 vm.runInContext('globalThis.top=globalThis;',c);c.opener=change.actualPopup?{}:null;if(change.child)c.top={};
 return (action,beforeEvaluate=()=>{})=>{const args={names:CREDENTIAL_NAMES,action,ssoProgress:change.progress===false?null:change.phase||'enterprise'};beforeEvaluate({label,dialog,document:c.document});return vm.runInContext(`(${authSurface.toString()})(${JSON.stringify(args)})`,c);};
}
test('r179 exact pending Enterprise waiting is noninteractive progress and cannot click or prove Home',()=>{for(const popup of [false,true]){const scan=waitingSurface({popup}),v=scan();assert.equal(v.reason,null);assert.equal(v.review,false);assert.equal(v.waiting,true);assert.equal(v.enterprise,false);assert.equal(scan('enterprise').outcome,'stopped');}});
for(const [name,change]of [['unknown message',{message:'Approve request'}],['interactive control',{interactive:true}],['another dialog',{extra:true}],['no Node transaction',{progress:false}],['foreign origin',{origin:'https://auth.netsmartcloud.com'}],['popup without Node primary progress',{popup:true,progress:false}],['MFA text',{mfa:true}],['latched attempt',{attempted:true}]])test('r179 waiting refuses '+name,()=>{assert.notEqual(waitingSurface(change)().reason,null);});

for(const phase of ['logging_in','transition'])test('r179 exact Logging waiting is allowed only in source-bound '+phase,()=>{const scan=waitingSurface({phase,message:'Logging you in...'}),v=scan();assert.equal(v.reason,null);assert.equal(v.waiting,true);assert.equal(v.enterprise,false);assert.equal(scan('enterprise').outcome,'stopped');});
test('r179 response-to-DOM transition permits only the two exact public progress messages',()=>{assert.equal(waitingSurface({phase:'transition'})().waiting,true);assert.notEqual(waitingSurface({phase:'transition',message:'Approve request'})().reason,null);});
test('r1712 waiting accepts Logging text after an enterprise snapshot without action or Home',()=>{const scan=waitingSurface({phase:'enterprise'}),advance=({label,dialog,document})=>{label.innerText=dialog.innerText=document.body.innerText='Logging you in...';};const v=scan(null,advance);assert.equal(v.reason,null);assert.equal(v.review,false);assert.equal(v.waiting,true);assert.equal(v.enterprise,false);assert.equal(scan('enterprise').outcome,'stopped');});
test('r1712 waiting accepts an earlier Enterprise render after a logging snapshot without action or Home',()=>{const scan=waitingSurface({phase:'logging_in',message:'Logging you in...'}),earlier=({label,dialog,document})=>{label.innerText=dialog.innerText=document.body.innerText='Enterprise authentication in progress...';};const v=scan(null,earlier);assert.equal(v.reason,null);assert.equal(v.review,false);assert.equal(v.waiting,true);assert.equal(v.enterprise,false);assert.equal(scan('enterprise').outcome,'stopped');});

test('r179 waiting refuses actual popup ownership even with a forged progress enum',()=>{assert.notEqual(waitingSurface({actualPopup:true})().reason,null);});
test('r179 waiting refuses a child frame even with a forged progress enum',()=>{assert.notEqual(waitingSurface({child:true})().reason,null);});
test('r1712 waiting refuses an unknown Node phase for both exact public messages',()=>{for(const message of ['Enterprise authentication in progress...','Logging you in...'])assert.notEqual(waitingSurface({phase:'unknown',message})().reason,null);});
test('r1712 waiting refuses Logging text when the Node capability is absent or expired',()=>{const v=waitingSurface({progress:false,message:'Logging you in...'})();assert.notEqual(v.reason,null);assert.equal(v.waiting,false);});

// The source-qualified ordinary password is not an OTP merely because its routing button is absent.
test('r1711 absent Enterprise leaves exact empty local fields readable but never actionable or Home',()=>{
 const f=localLoginSurface(f=>f.back.visible=false),v=f.scan();assert.equal(v.reason,null);assert.equal(v.local_login,true);assert.equal(v.enterprise,false);assert.equal(f.scan('enterprise').outcome,'stopped');assert.equal(f.state.clicks,0);
});
test('r1711 a duplicate exact-label Enterprise set cannot choose an arbitrary button',()=>{
 const f=localLoginSurface(f=>f.node('button',{id:'app-login-back-to-niam-login-button',type:'button'},'Login with Enterprise Credentials')),v=f.scan();assert.equal(v.reason,null);assert.equal(v.local_login,true);assert.equal(v.enterprise,false);assert.equal(f.scan('enterprise').outcome,'stopped');assert.equal(f.state.clicks,0);
});
test('r1711 a later exact Enterprise button permits only a fresh qualified action',()=>{
 const f=localLoginSurface(f=>f.back.visible=false);assert.equal(f.scan().enterprise,false);f.back.visible=true;assert.equal(f.scan('enterprise').outcome,'clicked');assert.equal(f.state.clicks,1);assert.equal(f.scan().local_login,true);
});
test('r1711 a button changing to submit after scan cannot receive the routing click',()=>{
 const f=localLoginSurface();assert.equal(f.scan().enterprise,true);f.back.attrs.type='submit';assert.equal(f.scan('enterprise').outcome,'stopped');assert.equal(f.state.clicks,0);
});
test('r1711 a button acquiring a form after scan cannot receive the routing click',()=>{
 const f=localLoginSurface();assert.equal(f.scan().enterprise,true);f.back.form={};assert.equal(f.scan('enterprise').outcome,'stopped');assert.equal(f.state.clicks,0);
});
test('r1711 absent Enterprise never exempts a later real OTP or populated local password',()=>{
 for(const mutate of [f=>f.node('input',{type:'text',autocomplete:'one-time-code',name:'otp'}),f=>f.pass.value='SYNTHETIC']){const f=localLoginSurface(f=>f.back.visible=false);assert.equal(f.scan().reason,null);mutate(f);assert.notEqual(f.scan().reason,null);assert.notEqual(f.scan('enterprise').outcome,'clicked');assert.equal(f.state.clicks,0);}
});
test('r1711 routing waits through local fields with fake Home markers without calling Home verification',async()=>{
 const f=localLoginSurface(f=>{f.back.visible=false;f.state.body='Username Password AVPM | DIVI |';f.node('button',{type:'button'},'Logout');});let scans=0,homeReads=0;
 const page={isClosed:()=>false,on(){},off(){},evaluate:async()=>f.scan()},r={page,ctx:{pages:()=>[page]},isAuthenticated:async()=>{homeReads++;assert.equal(f.scan().local_login,false);return true;}};
 await routeBillingSignIn(r,{timeout:1000,check:()=>{if(++scans===2)for(const e of f.elements)e.visible=false;}});
 assert.equal(scans,2);assert.equal(homeReads,1);assert.equal(r.authRoutingReady,true);assert.equal(f.state.clicks,0);
});
