import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {autoSignIn} from './auth.mjs';
import {authSurface,authTrace,authTelemetry,stateCounts} from './billing-auth.mjs';
import {CREDENTIAL_NAMES} from './billing-credential-guard.mjs';
import {acquireBillingPage,probeBillingAuth} from './billing-session.mjs';
import {captureSession,sessionState} from './session.mjs';
import {BillingLifetime} from './billing-lifetime.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';
import {jobsRead} from './jobs-read.mjs';

const pc='https://lasapcpcnx.netsmartcloud.com',ms='https://login.microsoftonline.com',ns='https://auth.netsmartcloud.com';
// Socket-free synthetic PCNX/IdP. Auth inspection/actions and storage initializers execute as actual DOM functions in VM.
// Context/Windows Job are fakes: no browser, native process lookup, native launch, or process signal.
export function authFixture({mode='popup',delay=0,legacy=false,seedMissing=false}={}){
  let connected=false,created=0,terminated=0,clicks=0,provider=0,typed=0;
  const scripts=[],pages=[],loads=[],events=[];
  const seed={version:2,storage_state:{cookies:[{name:'FAKE',value:'SECRET_VALUE',domain:'.microsoftonline.com',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'None'}],origins:[{origin:pc,localStorage:[{name:'FAKE_LOCAL',value:'SECRET_VALUE'}],indexedDB:[{name:'FAKE_DB',version:1,stores:[]}]}]},session_storage:{[pc]:[['token','SECRET_VALUE']]}};
  const ctx=new EventEmitter();
  class Page extends EventEmitter{
    constructor(state,opener=null){super();this.state=state;this.parent=opener;this.closed=false;this.expanded=false;this.at=Date.now();this.ss=new Map();pages.push(this);
      const el=(text,click=()=>{},attrs={})=>({innerText:text,textContent:text,isConnected:true,disabled:false,children:[],getClientRects:()=>[1],getAttribute:k=>attrs[k]??null,click});this.el=el;
      class E{};E.prototype.click=function(){};class Form{};Form.prototype.submit=Form.prototype.requestSubmit=function(){};
      const classes=Array.from({length:5},()=>class{});
      for(const C of classes)for(const k of ['value','checked','selectedIndex','selected'])Object.defineProperty(C.prototype,k,{configurable:true,get(){return '';},set(){typed++;}});
      this.dom={location:{origin:pc,hash:'#/home',href:pc+'/#/home'},document:{},getComputedStyle:()=>({visibility:'visible'}),HTMLElement:E,HTMLInputElement:classes[0],HTMLTextAreaElement:classes[1],HTMLSelectElement:classes[2],HTMLOptionElement:classes[3],addEventListener(){},open(){},sessionStorage:{getItem:k=>this.ss.get(k)??null,setItem:(k,v)=>this.ss.set(k,v),clear:()=>this.ss.clear()}};
      this.dom.HTMLFormElement=Form;this.dom.window=this.dom;vm.createContext(this.dom);this.render();
    }
    render(){
      if(this.state==='idp'&&Date.now()-this.at>=delay)this.state=mode==='idp-cookie-required'&&!ctx.restored.cookies.length?'credentials':['rejected','mfa','credentials','account','hang'].includes(mode)?mode:'chooser';
      const p=this,origin=['idp','mfa','rejected','credentials','account','hang'].includes(this.state)?ms:this.state==='chooser'?ns:pc;
      Object.assign(this.dom.location,{origin,href:origin+'/#/home',hash:'#/home'});
      const enterprise=this.el('Login with Enterprise Credentials',()=>{clicks++;if(mode==='same-tab'){this.state='idp';return;}this.dom.__pcnxBillingAuthPopup=true;const pop=new Page('idp',this);for(const [fn,arg]of scripts)pop.init(fn,arg);this.emit('popup',pop);});
      const dropdown=this.el('',()=>{provider++;this.expanded=true;},{'aria-label':'dropdown trigger'});
      const choice=this.el('DIVINE HEALTHCARE SERVICES, INC. (DIVI) :',()=>{provider++;root.state='home';if(this!==root)this.closed=true;});
      const input=this.el('');const chooser=this.el('System');
      const body={locked:'Locked\nLogin with Enterprise Credentials',home:'AVPM | DIVI | SYNTHETIC',mfa:'Approve sign-in request',rejected:'Microsoft rejected the saved login',account:'Pick an account',credentials:'',chooser:'Select system',idp:'Redirecting',hang:'Redirecting'}[this.state]||'';
      this.dom.document={body:{innerText:body},querySelector:s=>s==='#niam-system-code-header'&&this.state==='chooser'?chooser:null,querySelectorAll:s=>{
        if(s.startsWith('h1,'))return this.state==='locked'?[this.el('Locked')]:[];
        if(s==='button,[role="button"]')return this.state==='locked'?[enterprise]:this.state==='chooser'?[dropdown]:[];
        if(s==='*')return this.state==='chooser'&&this.expanded?[choice]:[];
        if(s.includes('one-time-code'))return [];
        if(s.includes('input'))return ['locked','credentials'].includes(this.state)?[input]:[];
        return [];
      }};
    }
    init(fn,arg){vm.runInContext('('+fn.toString()+')(arg)',Object.assign(this.dom,{arg}));}
    async evaluate(fn,arg){this.render();return vm.runInContext('('+fn.toString()+')(arg)',Object.assign(this.dom,{arg}));}
    url(){this.render();return this.dom.location.href;}
    isClosed(){return this.closed;}
    async opener(){return this.parent;}
    frames(){return [this];}
    context(){return ctx;}
    async goto(){for(const [fn,arg]of scripts)this.init(fn,arg);if(mode==='session')this.state=this.ss.get('token')==='SECRET_VALUE'?'home':'credentials';if(mode==='direct')this.state='home';if(mode==='idb')this.state=ctx.restored.origins[0]?.indexedDB?.length?'home':'credentials';if(mode==='cookie')this.state=ctx.restored.cookies.length?'home':'credentials';this.render();}
    locator(){return {count:async()=>0,isVisible:async()=>false};}
    getByRole(role,{name}={}){return {isVisible:async()=>name==='Discard'?false:this.state==='home',waitFor:async()=>{assert.equal(this.state,'home');}};}
    getByText(){return {last:()=>({isVisible:async()=>this.expanded})};}
  }
  let root;
  Object.assign(ctx,{exposeBinding:async()=>{},route:async()=>{},pages:()=>pages,newPage:async()=>root=new Page('locked'),setDefaultTimeout(){},setDefaultNavigationTimeout(){},addInitScript:async(fn,arg)=>scripts.push([fn,arg])});
  const browser={newContext:async opts=>{ctx.restored=opts.storageState;created++;return ctx;},isConnected:()=>connected,close:async()=>{connected=false;for(const p of pages)p.closed=true;}};
  const kernel={launch:async()=>{connected=true;return browser;},active:async()=>Number(connected),terminate:async()=>{terminated++;await browser.close();},finish:async()=>{}};
  const r={busy:false,billingOwnership:{kernel,owner:{instance:'fake',pid:123,born:'fake'},valid:()=>true},localVault:async()=>({cfg:{reuse_session:true},vault:{load:async key=>{loads.push(key);assert.equal(key,'session');return seedMissing?null:legacy?seed.storage_state:seed;}}}),pw:{},isAuthenticated:async p=>p.state==='home'};
  for(const key of ['page','ctx','browser'])Object.defineProperty(r,key,{get(){throw Error('VISIBLE_ACCESS_FORBIDDEN');}});
  return {r,seed,ctx,pages,events,loads,get root(){return root;},stats:()=>({created,terminated,clicks,provider,typed,connected}),kernel};
}
async function fixture(t,opts){const f=authFixture(opts);f.r.billingStateDir=await mkdtemp(path.join(os.tmpdir(),'pcnx-r10-'));t.after(()=>rm(f.r.billingStateDir,{recursive:true,force:true}));return f;}

for(const [probe,opt]of [[true,true],[true,false],[false,true]])test(`hostname diagnostic session propagation is probe-only: probe=${probe}, opted=${opt}`,async t=>{
  const f=await fixture(t,{mode:'direct'}),launch=f.kernel.launch,hosts=['synthetic-missing.netsmartcloud.com','later.netsmartcloud.com'];let callback;
  f.kernel.launch=async(row,pw,dir,deny,options)=>{assert.equal(options.diagnoseNetsmartHost,probe&&opt);callback=deny;return launch();};
  f.kernel.sessionPhase=()=>{for(const host of hosts)callback('non_allowlisted',{phase:'sign_in',source:'unattributed',destination:'netsmart_other_subdomain',denied_netsmart_host:host});};
  await assert.rejects(acquireBillingPage(f.r,{probe,diagnoseNetsmartHost:opt}),e=>{
    assert.equal(e.code,'EGRESS_DENIED');assert.equal(e.auth_telemetry.denied_netsmart_host,probe&&opt?hosts[0]:undefined);
    assert.equal(e.auth_telemetry.egress_denials.non_allowlisted,2);assert.ok(e.auth_telemetry.events.some(v=>v.code==='teardown_verified'));return true;
  });
  assert.equal(f.stats().connected,false);assert.equal(f.r.billingLifetime.unresolved(),false);
});

for(const mode of ['popup','same-tab','direct','session','cookie','idb'])test('r10 isolated restore and sign-in: '+mode,async t=>{
  const f=await fixture(t,{mode}),task=await acquireBillingPage(f.r,{update:v=>f.events.push(v)});await task.release();
  assert.equal(task.telemetry().home_verified,true);assert.equal(task.telemetry().stage,'teardown_verified');assert.equal(f.stats().typed,0);assert.equal(f.stats().connected,false);assert.deepEqual(f.loads,['session']);
  if(mode==='popup'){assert.equal(f.stats().clicks,1);assert.equal(f.stats().provider,2);assert.equal(task.telemetry().first_route,'pcnx_locked');assert.equal(task.telemetry().idp_redirect_seen,true);assert.equal(task.telemetry().chooser_seen,true);}
  assert.ok(!JSON.stringify(f.events).includes('SECRET_VALUE'));assert.equal(task.telemetry().session_storage,1);assert.equal(task.telemetry().indexed_db,1);
});
test('r10 SSO redirect slower than first scan waits for chooser and Home',async t=>{const f=await fixture(t,{delay:700});const task=await acquireBillingPage(f.r,{bootstrapMs:2500});assert.ok(task.telemetry().elapsed_ms>=700);await task.release();assert.equal(f.stats().clicks,1);});
for(const [mode,reason]of [['rejected','rejected'],['mfa','verification'],['credentials','credentials'],['account','account_prompt'],['hang','timeout']])test('r10 terminal hold '+reason,async t=>{
  const f=await fixture(t,{mode});await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:500,update:v=>f.events.push(v)}),e=>e.review_required&&e.auth_telemetry.reason===reason);
  assert.equal(f.stats().connected,false);assert.equal(f.stats().typed,0);assert.equal(f.stats().clicks,1);if(mode==='rejected')assert.equal(f.r.billingLifetime.state.signinRejected,true);
});
test('r10 legacy state missing sessionStorage is diagnosed rather than guessed',async t=>{const f=await fixture(t,{mode:'session',legacy:true});await assert.rejects(acquireBillingPage(f.r),e=>e.auth_telemetry.reason==='credentials'&&e.auth_telemetry.legacy_state&&e.auth_telemetry.session_storage===0);});
test('r10 missing state never launches',async t=>{const f=await fixture(t,{seedMissing:true});await assert.rejects(acquireBillingPage(f.r),e=>e.auth_telemetry.reason==='missing_state');assert.equal(f.stats().created,0);});
test('r10 slow unresolved operation has a bounded classified step timeout',async()=>{
 const p=new EventEmitter();p.isClosed=()=>false;p.evaluate=()=>new Promise(()=>{});p.opener=async()=>null;
 const r={page:p,ctx:{pages:()=>[p]},isAuthenticated:async()=>false};await assert.rejects(autoSignIn(r,{routingOnly:true,timeout:300,stepMs:30}),e=>e.code==='SIGN_IN_REQUIRED'&&e.authReason==='step_timeout');assert.equal(r.authReason,'step_timeout');
});
for(const job of [false,true])test('r11 acquisition distinguishes '+(job?'hard job':'auth')+' expiry',async t=>{
 const f=await fixture(t);f.r.localVault=()=>new Promise(()=>{});
 await assert.rejects(acquireBillingPage(f.r,{bootstrapMs:job?5000:30,deadline:Date.now()+(job?30:5000)}),e=>{const ok=e.code===(job?'JOB_TIME_BUDGET':'SIGN_IN_REQUIRED')&&e.auth_telemetry.reason===(job?'job_timeout':'timeout')&&e.auth_telemetry.stage==='failed'&&e.review_required;if(!ok)t.diagnostic(JSON.stringify({code:e.code,authReason:e.authReason,'auth_telemetry.reason':e.auth_telemetry?.reason,stage:e.auth_telemetry?.stage}));return ok;});
 assert.equal(f.stats().created,0);
});
for(const mode of ['mfa','credentials','rejected'])test('r10 final DOM action refuses late '+mode,async t=>{
 const f=await fixture(t);const p=await f.ctx.newPage();p.init(({token,deadline})=>{globalThis.__pcnxBilling={valid:()=>true};},{});
 const r={page:p,ctx:f.ctx,isAuthenticated:async()=>false};await autoSignIn(r,{routingOnly:true,beforeEnterprise:()=>{p.state=mode;return true;}});assert.equal(f.stats().clicks,0);assert.equal(r.authRoutingReady,false);
});
test('r10 revoked token forbids chooser and Enterprise actions',async t=>{const f=await fixture(t),p=await f.ctx.newPage();p.dom.__pcnxBilling={valid:()=>false};assert.equal((await p.evaluate(authSurface,{names:CREDENTIAL_NAMES,action:'enterprise'})).outcome,'stopped');p.state='chooser';p.expanded=true;assert.equal((await p.evaluate(authSurface,{names:CREDENTIAL_NAMES,action:'provider_select'})).outcome,'stopped');assert.equal(f.stats().provider,0);});
test('r10 shared Enterprise budget cannot be bypassed',async t=>{const f=await fixture(t);f.r.billingLifetime=new BillingLifetime(f.r.billingStateDir,f.r.billingOwnership);f.r.billingLifetime.state.signinHold=3;await assert.rejects(acquireBillingPage(f.r),e=>e.auth_telemetry.reason==='limit');assert.equal(f.stats().clicks,0);});
test('r10 probe through queue while disabled persists telemetry, preserves disablement and opens no report',async t=>{
 const f=await fixture(t,{mode:'session'});f.r.billingLifetime=new BillingLifetime(f.r.billingStateDir,f.r.billingOwnership);f.r.billingLifetime.state.disabled=true;
 const store=new Store(':memory:'),q=new Queue(store,f.r,f.r.billingStateDir);t.after(()=>{q.closing=true;store.close();});q.billing=probeBillingAuth; // isolated module (0.18.0 default is shared)
 const j=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);assert.equal(j.state,'complete');assert.equal(j.result.auth_probe,true);assert.equal(j.result.exported,false);assert.equal(j.performance.auth.home_verified,true);assert.equal(jobsRead(store,{ids:[j.id]}).jobs[0].performance.auth.stage,'teardown_verified');assert.equal(f.r.billingLifetime.state.disabled,true);assert.equal(f.r.billingLifetime.unresolved(),false);assert.equal(f.stats().typed,0);
});
test('r10 MFA probe is terminal report_review, no replay after resume or reconstruction',async t=>{
 const f=await fixture(t,{mode:'mfa'}),store=new Store(':memory:'),q=new Queue(store,f.r,f.r.billingStateDir);t.after(()=>{q.closing=true;store.close();});q.billing=probeBillingAuth;
 const j=await q.wait(q.submit({report:'billing-auth-probe',format:'json'}).id);assert.equal(j.state,'failed');assert.equal(j.performance.auth.reason,'verification');assert.equal(q.pauseReason,'report_review');q.resume({reviewed:true});await new Promise(r=>setTimeout(r,20));assert.equal(store.job(j.id).attempts,1);assert.equal(f.stats().created,1);
});
test('r10 auth telemetry rejects arbitrary text, URLs, labels and values',()=>{const out=authTelemetry({reason:'SECRET_VALUE',stage:'SECRET_VALUE',first_route:pc,events:[{code:'failed',elapsed_ms:1,value:'SECRET_VALUE'},{code:'SECRET_VALUE',elapsed_ms:2}],cookies:-1,token:'SECRET_VALUE'});assert.deepEqual(out,{events:[{code:'failed',elapsed_ms:1}]});});
test('r10 saved capture requests IndexedDB and includes PCNX/IdP sessionStorage',async()=>{
 let opts;const pages=[pc,ms,ns].map(origin=>({url:()=>origin,isClosed:()=>false,evaluate:async()=>({origin,entries:[['FAKE','SECRET_VALUE']]})}));const snapshot=await captureSession({pages:()=>pages,storageState:async v=>(opts=v,{cookies:[],origins:[]})},pages[0]);assert.equal(opts.indexedDB,true);assert.equal(Object.keys(sessionState(snapshot).session_storage).length,3);
});
test('r10 app-bound cookie encryption is not a profile-copy path',async()=>{const source=await readFile(new URL('./billing-session.mjs',import.meta.url),'utf8');assert.match(source,/storageState: seed.storage_state/);assert.doesNotMatch(source,/Cookies|Login Data|launchPersistentContext|captureSession/);});

test('r10 auth deadline refuses an action even before the full job token expires',async t=>{const f=await fixture(t),p=await f.ctx.newPage();p.dom.__pcnxBilling={valid:()=>true};assert.equal((await p.evaluate(authSurface,{names:CREDENTIAL_NAMES,action:'enterprise',deadline:Date.now()-1})).outcome,'stopped');assert.equal(f.stats().clicks,0);});
test('r10 failed Job teardown retains owner and reports teardown failure',async t=>{const f=await fixture(t,{mode:'mfa'});f.kernel.active=async()=>1;f.kernel.terminate=async()=>{throw Error('FAKE refusal');};await assert.rejects(acquireBillingPage(f.r),e=>e.code==='BILLING_SESSION_CLOSE_FAILED'&&e.auth_telemetry.reason==='teardown_failed');assert.equal(f.r.billingLifetime.unresolved(),true);});

test('r10 direct release normalizes filesystem failure and preserves the first refusal',async t=>{
 const f=await fixture(t,{mode:'direct'}),launch=f.kernel.launch,finish=f.kernel.finish;let deny,finishes=0,revocations=0,failedUpdates=0,failUpdate=true;
 f.kernel.launch=async(row,pw,dir,onDeny)=>{deny=onDeny;return launch();};
 const task=await acquireBillingPage(f.r,{probe:true,update:v=>{if(failUpdate&&v.teardown_reason==='teardown_failed'){failedUpdates++;throw Error('SYNTHETIC_SECRET telemetry callback');}}}),life=f.r.billingLifetime,add=f.ctx.addInitScript;
 f.ctx.addInitScript=async(...args)=>{revocations++;return add(...args);};
 deny('non_allowlisted',{phase:'sign_in',source:'page_correlated',destination:'other'});
 f.kernel.finish=async()=>{finishes++;throw Object.assign(Error('SYNTHETIC_SECRET locked profile'),{code:'EBUSY',path:'SYNTHETIC_SECRET/profile',syscall:'rmdir'});};
 const errors=[],check=e=>{
  assert.equal(e.code,'BILLING_SESSION_CLOSE_FAILED');assert.equal(e.review_required,true);assert.equal(e.auth_telemetry.reason,'egress_denied');assert.equal(e.auth_telemetry.teardown_reason,'teardown_failed');assert.equal(e.auth_telemetry.egress_denials.non_allowlisted,1);assert.equal(e.auth_telemetry.events.some(v=>v.code==='teardown_verified'),false);
  assert.equal(e.path,undefined);assert.equal(e.cause,undefined);assert.equal(JSON.stringify(e).includes('SYNTHETIC_SECRET'),false);assert.equal(e.message.includes('SYNTHETIC_SECRET'),false);errors.push(e);return true;
 };
 await Promise.all([assert.rejects(task.release(),check),assert.rejects(task.release(),check)]);
 assert.equal(errors[0],errors[1]);assert.equal(finishes,1);assert.equal(revocations,1);assert.equal(failedUpdates,1);
 assert.equal(life.state.owners.length,1);assert.equal(new BillingLifetime(f.r.billingStateDir,f.r.billingOwnership).state.owners.length,1);assert.equal(f.stats().connected,false);
 failUpdate=false;f.kernel.finish=finish;await life.recover();assert.equal(life.unresolved(),false);assert.equal(f.stats().created,1);
});

test('r10 real auth probe teardown failure immediately persists hold and never replays',async t=>{
 let q,store,runs=0;t.after(()=>{if(q)q.closing=true;store?.close();});
 const f=await fixture(t,{mode:'direct'}),file=path.join(f.r.billingStateDir,'jobs.sqlite'),finish=f.kernel.finish;store=new Store(file);q=new Queue(store,f.r,f.r.billingStateDir);
 f.r.run=async()=>{runs++;return {name:'synthetic.xlsx'};};f.r.status=async()=>({state:'ready'});
 f.kernel.finish=async()=>{throw Object.assign(Error('SYNTHETIC_SECRET locked profile'),{code:'EBUSY',path:'SYNTHETIC_SECRET/profile',syscall:'rmdir'});};
 // 0.18.0: the Queue's default dispatcher is the shared-session probe; this test executes the real isolated probeBillingAuth.
 q.billing=probeBillingAuth;
 const id=q.submit({report:'billing-auth-probe',format:'json'}).id,next=q.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-07',programs:['ALL'],format:'xlsx'}).id;
 const job=await q.wait(id),life=f.r.billingLifetime;
 assert.equal(job.state,'failed');assert.equal(job.code,'BILLING_SESSION_CLOSE_FAILED');assert.equal(q.paused,true);assert.equal(q.pauseReason,'report_review');assert.equal(job.performance.auth.home_verified,true);assert.equal(job.performance.auth.reason,'teardown_failed');assert.equal(job.performance.auth.events.some(v=>v.code==='teardown_verified'),false);
 assert.equal(life.state.owners.length,1);assert.equal(new BillingLifetime(f.r.billingStateDir,f.r.billingOwnership).state.owners.length,1);assert.equal(store.job(next).state,'queued');assert.equal(runs,0);assert.equal(job.attempts,1);
 const reopened=new Store(file);try{
  assert.equal(reopened.queueHold().job_id,id);assert.equal(reopened.queueHold().code,'BILLING_SESSION_CLOSE_FAILED');assert.ok(reopened.queueReview());assert.equal(reopened.job(id).state,'failed');assert.equal(JSON.stringify([reopened.job(id),reopened.queueHold(),jobsRead(reopened,{ids:[id]})]).includes('SYNTHETIC_SECRET'),false);
 }finally{reopened.close();}
 f.kernel.finish=finish;await life.recover();await q.pump();
 assert.equal(life.unresolved(),false);assert.equal(q.paused,true);assert.ok(store.queueReview());assert.equal(store.job(id).state,'failed');assert.equal(store.job(id).attempts,1);assert.equal(store.job(next).state,'queued');assert.equal(runs,0);assert.equal(f.stats().created,1);
 const restarted=new Queue(store,f.r,f.r.billingStateDir);restarted.closing=true;assert.equal(restarted.paused,true);assert.equal(restarted.pauseReason,'report_review');assert.equal(store.job(id).state,'failed');assert.equal(store.job(id).attempts,1);
});
test('r10 restarted auth probe is terminal and held, never replayed',()=>{const store=new Store(':memory:');try{store.save({id:'fake-probe',state:'running',filters:{report:'billing-auth-probe',format:'json'},attempts:1});const q=new Queue(store,{},'unused');q.closing=true;assert.equal(store.job('fake-probe').state,'failed');assert.equal(q.pauseReason,'report_review');}finally{store.close();}});
for(const missing of [false,true])test('r10 IdP cookie coverage candidate: missing='+missing,async t=>{const f=await fixture(t,{mode:'idp-cookie-required'});if(missing)f.seed.storage_state.cookies=[];if(missing)await assert.rejects(acquireBillingPage(f.r),e=>e.auth_telemetry.reason==='credentials'&&e.auth_telemetry.microsoft_cookies===0);else{const task=await acquireBillingPage(f.r);await task.release();assert.equal(task.telemetry().microsoft_cookies,1);}assert.equal(f.stats().typed,0);});
