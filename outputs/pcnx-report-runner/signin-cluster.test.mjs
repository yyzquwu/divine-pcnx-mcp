// Dec 5 2026 stall (analysis stall-1205): SIGNIN_CLUSTER, built and OFF, and its count-only evidence (switch-evidence kind
// signin_cluster). Node only: settleWorkerHold runs against a recording queue and the REAL BrowserWorkers bookkeeping with
// synthetic windows (URL strings and fixed surfaces; no browser, no patient data).
// Guards: (1) switch off, evidence off: every effect equals the frozen pre-change settleWorkerHold (oracle below, copied
// from 691866d); (2) evidence on vs off: identical effects, the only extra calls are one read-only read of the main page per
// cluster firing, and one record per firing; (3) switch on: differs only where the verdict holds, and then only in the
// documented way (sign-in out + sign-in pause instead of the global review hold); no window is ever closed.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {settleWorkerHold,holdPolicy,MAIN_SURFACE_CODES,SIGNIN_CLUSTER,signinStartupWindow,popupClass,configureSigninCluster} from './hold-policy.mjs';
import {alertHold} from './queue.mjs';
import {BrowserWorkers} from './browser-workers.mjs';
import {configureSwitchEvidence,flushSwitchEvidence,summarizeSwitchEvidence,SWITCH_EVIDENCE_FILE,sanitizeSwitchEvidence,signinClusterFacts} from './switch-evidence.mjs';
import {origin} from './report.mjs';

// ---- Oracle: settleWorkerHold exactly as at 691866d (hold-policy.mjs lines 112-150). Never edit. ----
async function frozenSettleWorkerHold(queue,j,key,error){
  const w=queue.workers,policy=queue.policy??holdPolicy(),since=new Date().toISOString(),report=j.filters?.report??null;
  const auth=error?.code==='SIGN_IN_REQUIRED'||!!error?.worker_auth_failed;
  const code=MAIN_SURFACE_CODES.has(error?.code)||error?.code==='WORKER_CLEANUP_FAILED'?error.code:'WORKER_REVIEW_REQUIRED';
  const capable=typeof w?.markOut==='function';
  const global=reason=>{
    j.cleanup_warning??='A parallel worker window requires review before more work can start.';
    j.worker_hold={scope:'global',reason,since};queue.store.save(j);
    queue.workerHoldGlobal=true;
    const autoRelease=code==='WORKER_REVIEW_REQUIRED'&&['second_worker_within_window','no_worker_left'].includes(reason)&&queue.pauseReason!=='report_review';
    if(!queue.startHold('report_review',{code,job:j,autoRelease}))j.message='The report requires review. Its queue hold could not be saved; keep this service open until the owned window is reviewed.';
    queue.store.save(j);
  };
  if(!capable||!policy.isolate_worker_holds)return global('isolation_disabled');
  if(policy.auto_close_harmless_windows&&!auth&&typeof w.autoCloseHeld==='function'){
    const r=await w.autoCloseHeld(key,{job:j,error});
    if(['close_failed','changed'].includes(r.reason))return global('auto_close_'+r.reason);
    if(r.closed){
      queue.holdStats.auto_closed++;
      alertHold(queue.alerts,{event:'pcnx_window_auto_closed',kind:r.rule,code,since,report});
      j.worker_hold={scope:'auto_closed',rule:r.rule,since,home_verified:!!r.verified};
      if(j.cleanup_warning==='A parallel worker window requires review before more work can start.')delete j.cleanup_warning;
      queue.store.save(j);
      if(!r.verified){j.worker_hold.scope='auto_closed_unverified';queue.workerHoldGlobal=true;queue.startHold('report_review',{code:'WORKER_AUTO_CLOSE_UNVERIFIED',job:j});queue.store.save(j);}
      return;
    }
  }
  const recent=w.recentOuts(policy.worker_hold_window_minutes*60000,Date.now(),{retainedOnly:true});
  if(w.held.size>=w.limit)return global('no_worker_left');
  if(!auth&&recent>=1)return global('second_worker_within_window');
  w.markOut(key,{job_id:j.id,code:auth?'SIGN_IN_REQUIRED':code,report,since,auth});
  j.worker_hold={scope:'worker',reason:w.heldReason?.(key)??null,since};
  j.cleanup_warning??='This request\'s own worker window was kept for review. The other workers continue; return that window to Home when convenient.';
  queue.store.save(j);
  alertHold(queue.alerts,{event:'pcnx_hold_started',kind:'worker',code:auth?'SIGN_IN_REQUIRED':code,since,report});
}

// ---- The recorded world ----
// The surface the live connector saved for both jobs this morning (report_failure.surface of census and authorization-status).
export const INCIDENT_SURFACE=Object.freeze({page_closed:false,logout_visible:false,enterprise_login_visible:false,system_chooser_visible:false,discard_visible:false,form_return_visible:false,
  owned_popup_count_capped:false,modal_count:1,report_control_count:0,owned_popup_count:1,read_failures:0,origin_class:'pcnx',route_class:'home',read_state:'complete'});
const INCIDENT_FAILURE=Object.freeze({primary_stage:'report_setup',primary_code:'OTHER_REPORT_ERROR',surface:INCIDENT_SURFACE,attempt:1});
const URLS={signin:'https://auth.netsmartcloud.com/oauth2/default/v1/authorize',microsoft:'https://login.microsoftonline.com/common/oauth2/authorize',blank:'about:blank',pcnx:origin+'/#/home',viewer:'https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?x=1',other:'https://example.invalid/'};
const tick=()=>new Promise(r=>setImmediate(r));

// A main page that answers reportSurface's reads and logs every call (any call is a page read).
function mainPage(log,{signedIn=false,closed=false}={}){
  const loc=name=>({isVisible:async()=>{log.push('main:read');return name==='Logout'?signedIn:name==='Login with Enterprise Credentials'?!signedIn:false;},count:async()=>{log.push('main:read');return 0;}});
  return {url:()=>{log.push('main:url');return origin+'/#/home';},isClosed:()=>closed,getByRole:(role,o)=>loc(o?.name),locator:()=>loc(null),evaluate:async()=>{log.push('main:evaluate');return null;}};
}
function windowRunner(log,tag,urls){
  const anchor={tag:tag+':anchor',url:()=>origin+'/#/home',isClosed:()=>false};
  const pages=[anchor,...urls.map((u,i)=>({tag:`${tag}:p${i}`,url:()=>u,isClosed:()=>false}))];
  return {page:anchor,ctx:{pages:()=>[...pages],close:async()=>{log.push('close:'+tag);}},close:async()=>{log.push('close:'+tag);}};
}
// Builds one queue + pool from a plain scenario. Every effect is logged in order.
function build(s,log,{evidence=false}={}){
  const owner={page:mainPage(log,s.main)},w=new BrowserWorkers(owner,s.limit,{autoClose:s.autoClose});
  const records=new Map(),now=Date.now();
  const markOut=w.markOut.bind(w);w.markOut=(k,m)=>{log.push(['markOut',k,{...m,since:'T'}]);markOut(k,m);};
  w.invalidateAuth=()=>log.push('invalidateAuth');
  for(const [i,o] of s.outs.entries()){
    const id='out'+i,r=windowRunner(log,id,o.urls);w.keep(id,r,o.reason);
    records.set(id,{id,code:o.code,report_failure:o.failure});
    if(o.out)markOut(id,{job_id:id,code:o.code,report:'census',since:new Date(now-(o.ageMs??o.ageMin*60000)).toISOString(),auth:false});
  }
  const j={id:'job',filters:{report:'authorization-status'},state:'failed',code:s.code,report_failure:s.failure};records.set('job',j);
  const key=w.keep('job',windowRunner(log,'job',s.urls),s.reason);
  const queue={workers:w,policy:holdPolicy(s.policy),holdStats:{auto_closed:0},alerts:{},runner:{page:owner.page},workerHoldGlobal:false,pauseReason:s.pause,paused:!!s.pause,holdAutoRelease:false,
    store:{save:x=>log.push(['save',JSON.stringify({...x,worker_hold:x.worker_hold&&{...x.worker_hold,since:'T'}})]),job:id=>records.get(id)},
    startHold(reason,{code,job,autoRelease=false}={}){log.push(['startHold',reason,code,job?.id??null,autoRelease,this.pauseReason]);if(this.pauseReason==='report_review'&&reason!=='report_review')return true;this.paused=true;this.pauseReason=reason;return true;}};
  const error=s.errorCode==='none'?undefined:Object.assign(new Error('synthetic'),{code:s.errorCode,...(s.authFailed?{worker_auth_failed:true}:{})});
  return {queue,j,key,error,w};
}
const outcome=x=>({paused:x.queue.paused,pause:x.queue.pauseReason,global:x.queue.workerHoldGlobal,outs:[...x.w.outs.keys()].sort(),held:[...x.w.held.keys()].sort(),auto_closed:x.queue.holdStats.auto_closed});

// ---- Generators: ordinary and incident-like windows, perturbed one fact at a time and more ----
const bool=fc.boolean(),small=fc.integer({min:0,max:3});
const surfaceArb=fc.record({
  page_closed:fc.oneof(fc.constant(false),bool),logout_visible:fc.oneof(fc.constant(false),bool),enterprise_login_visible:bool,system_chooser_visible:fc.oneof(fc.constant(false),bool),
  discard_visible:fc.oneof(fc.constant(false),bool),form_return_visible:fc.oneof(fc.constant(false),bool),owned_popup_count_capped:fc.oneof(fc.constant(false),bool),
  modal_count:fc.oneof(fc.constant(1),small),report_control_count:fc.oneof(fc.constant(0),small),owned_popup_count:fc.oneof(fc.constant(1),small),read_failures:fc.oneof(fc.constant(0),small),
  origin_class:fc.oneof(fc.constant('pcnx'),fc.constantFrom('pcnx','report_viewer','microsoft','netsmart_auth','other','unknown')),
  route_class:fc.oneof(fc.constant('home'),fc.constantFrom('home','login','form','other','unknown')),
  read_state:fc.oneof(fc.constant('complete'),fc.constantFrom('complete','partial','unavailable','timed_out','page_closed'))},{requiredKeys:[]});
const failureArb=fc.oneof(fc.constant(INCIDENT_FAILURE),fc.constant(undefined),
  fc.record({primary_stage:fc.oneof(fc.constant('report_setup'),fc.constantFrom('report_search','report_filters','report_cleanup')),primary_code:fc.constant('OTHER_REPORT_ERROR'),surface:fc.oneof(fc.constant(INCIDENT_SURFACE),surfaceArb)}));
const codeArb=fc.oneof(fc.constant('WORKER_REVIEW_REQUIRED'),fc.constantFrom('WORKER_REVIEW_REQUIRED','UNEXPECTED_OPEN_FORM','REPORT_DATE_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED','SIGN_IN_REQUIRED'));
const urlsArb=fc.oneof(fc.constant([URLS.signin]),fc.array(fc.constantFrom(...Object.values(URLS)),{maxLength:2}));
const reasonArb=fc.constantFrom('startup_surface','preserved','form_open','extra_pages_open','cleanup_failed');
const scenarioArb=fc.record({
  limit:fc.integer({min:2,max:4}),autoClose:bool,
  policy:fc.record({worker_hold_window_minutes:fc.constantFrom(5,30,240),isolate_worker_holds:fc.oneof(fc.constant(true),bool),auto_close_harmless_windows:bool}),
  pause:fc.constantFrom(null,null,'sign_in','report_review'),
  main:fc.record({signedIn:bool,closed:fc.oneof(fc.constant(false),bool)}),
  outs:fc.array(fc.record({code:codeArb,failure:failureArb,urls:urlsArb,reason:fc.oneof(fc.constant('startup_surface'),reasonArb),out:fc.oneof(fc.constant(true),bool),ageMin:fc.oneof(fc.constant(0),fc.integer({min:0,max:300}))}),{maxLength:3}),
  code:codeArb,failure:failureArb,urls:urlsArb,reason:fc.oneof(fc.constant('startup_surface'),reasonArb),
  errorCode:fc.oneof(fc.constant('WORKER_REVIEW_REQUIRED'),fc.constantFrom('WORKER_REVIEW_REQUIRED','UNEXPECTED_OPEN_FORM','SIGN_IN_REQUIRED','REPORT_DATE_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED','none')),
  authFailed:fc.oneof(fc.constant(false),bool)});
// The incident itself: census already out (startup surface, 0 min ago), authorization-status settling now.
export const INCIDENT={limit:4,autoClose:true,policy:{},pause:null,main:{signedIn:false,closed:false},
  outs:[{code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,urls:[URLS.signin],reason:'startup_surface',out:true,ageMin:0}],
  code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,urls:[URLS.signin],reason:'startup_surface',errorCode:'WORKER_REVIEW_REQUIRED',authFailed:false};

// Near the incident: the recorded windows with the facts most likely to vary on real pages varied.
const signinUrls=fc.constantFrom([URLS.signin],[URLS.microsoft],[URLS.blank],[]);
const incidentOut=fc.record({code:fc.constant('WORKER_REVIEW_REQUIRED'),failure:fc.oneof(fc.constant(INCIDENT_FAILURE),failureArb),urls:fc.oneof(signinUrls,urlsArb),reason:fc.constant('startup_surface'),out:fc.constant(true),ageMin:fc.integer({min:0,max:60})});
const nearArb=fc.record({limit:fc.integer({min:2,max:4}),autoClose:bool,policy:fc.record({worker_hold_window_minutes:fc.constantFrom(5,30,240)}),pause:fc.constantFrom(null,'sign_in','report_review'),
  main:fc.record({signedIn:bool,closed:fc.constant(false)}),outs:fc.array(incidentOut,{minLength:1,maxLength:2}),code:fc.constant('WORKER_REVIEW_REQUIRED'),failure:fc.oneof(fc.constant(INCIDENT_FAILURE),failureArb),
  urls:fc.oneof(signinUrls,urlsArb),reason:fc.constant('startup_surface'),errorCode:fc.constant('WORKER_REVIEW_REQUIRED'),authFailed:fc.constant(false)});
const anyArb=fc.oneof({weight:2,arbitrary:scenarioArb},{weight:1,arbitrary:nearArb});

// Every run happens at one frozen instant: building the outs, the decision and any evidence record all read the same Date.now,
// so an out exactly on the window's edge is decided the same way on a loaded machine (Dec 6 2026: a run with
// worker_hold_window_minutes 5 and an out 5 minutes old flipped when a few real milliseconds passed). Only Date is frozen;
// setImmediate and setTimeout stay real.
export const FROZEN_NOW=Date.parse('2026-12-05T18:00:21.000Z');
async function run(fn,s,opts){
  mock.timers.enable({apis:['Date'],now:FROZEN_NOW});
  try{const log=[];const x=build(s,log,opts);await fn(x.queue,x.j,x.key,x.error);for(let i=0;i<5;i++)await tick();return {log,out:outcome(x)};}
  finally{mock.timers.reset();}
}
// The switch is set only the way the service sets it: configureSigninCluster(config.json). Restored to the default after.
const withSwitch=async(on,fn)=>{assert.equal(configureSigninCluster(on?{signin_cluster_recovery:true}:{}),on);try{return await fn();}finally{configureSigninCluster({});}};
// Every config.json shape that must leave the rule off: key absent, false, and any value other than exactly true.
const offConfigArb=fc.oneof(fc.constant(undefined),fc.constant(null),fc.constant({}),fc.constant('true'),fc.constant([true]),
  fc.record({signin_cluster_recovery:fc.oneof(fc.constantFrom(false,'true','TRUE',1,0,null,'yes','on',[true],{value:true}),fc.anything().filter(v=>v!==true))}),
  fc.record({signin_cluster_recovery:fc.constant(false),other:fc.anything()}));

test('Dec 5 2026 stall | signinStartupWindow | TESTED: the recorded surface passes; each single contradiction fails',()=>{
  const popups={signin:1,blank:0,pcnx:0,other:0};
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,popups}),true);
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,popups:{signin:0,blank:1,pcnx:0,other:0}}),true);
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE}),true,'replay of saved records (popups unknown): upper bound');
  for(const [k,v] of [['logout_visible',true],['discard_visible',true],['form_return_visible',true],['report_control_count',1],['modal_count',2],['owned_popup_count',2],['owned_popup_count_capped',true],
    ['read_failures',1],['page_closed',true],['origin_class','report_viewer'],['route_class','form'],['read_state','partial']])
    assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:{...INCIDENT_FAILURE,surface:{...INCIDENT_SURFACE,[k]:v}},popups}),false,k);
  for(const code of ['UNEXPECTED_OPEN_FORM','REPORT_DATE_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED','SIGN_IN_REQUIRED',undefined])assert.equal(signinStartupWindow({code,failure:INCIDENT_FAILURE,popups}),false);
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:{...INCIDENT_FAILURE,primary_stage:'report_search'},popups}),false);
  for(const p of [{signin:0,blank:0,pcnx:1,other:0},{signin:0,blank:0,pcnx:0,other:1},{signin:1,blank:1,pcnx:0,other:0},{signin:0,blank:0,pcnx:0,other:0},null])
    assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,popups:p}),false,JSON.stringify(p));
  // No popup and no PCNX sign-in control: a dialog alone is not sign-in evidence.
  const noPopup={...INCIDENT_FAILURE,surface:{...INCIDENT_SURFACE,owned_popup_count:0}};
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:noPopup,popups:{signin:0,blank:0,pcnx:0,other:0}}),false);
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:{...noPopup,surface:{...noPopup.surface,enterprise_login_visible:true,modal_count:0}},popups:{signin:0,blank:0,pcnx:0,other:0}}),true);
  // The Enterprise button does not excuse a popup that is not a sign-in page.
  const enterprise={...INCIDENT_FAILURE,surface:{...INCIDENT_SURFACE,enterprise_login_visible:true}};
  for(const p of [{signin:0,blank:0,pcnx:1,other:0},{signin:0,blank:0,pcnx:0,other:1}])assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:enterprise,popups:p}),false,JSON.stringify(p));
  assert.equal(signinStartupWindow({code:'WORKER_REVIEW_REQUIRED',failure:enterprise,popups:{signin:1,blank:0,pcnx:0,other:0}}),true);
  assert.deepEqual(Object.values(URLS).map(popupClass),['signin','signin','blank','pcnx','other','other']);
});

test('Dec 5 2026 stall | the incident, switch OFF (default) | PINNED: the global review hold, exactly as before',async()=>{
  assert.equal(SIGNIN_CLUSTER.enabled,false);
  const a=await run(frozenSettleWorkerHold,INCIDENT),b=await run(settleWorkerHold,INCIDENT);
  assert.deepEqual(b,a);
  assert.deepEqual(b.out,{paused:true,pause:'report_review',global:true,outs:['out0'],held:['job','out0'],auto_closed:0});
  assert.ok(!b.log.includes('main:read'));
});

test('Dec 5 2026 stall | the incident, switch ON (test only) | TESTED: sign-in out + sign-in pause; both windows kept open',async()=>{
  const b=await withSwitch(true,()=>run(settleWorkerHold,INCIDENT));
  assert.deepEqual(b.out,{paused:true,pause:'sign_in',global:false,outs:['job','out0'],held:['job','out0'],auto_closed:0});
  assert.ok(b.log.includes('invalidateAuth'));assert.ok(!b.log.some(e=>typeof e==='string'&&e.startsWith('close:')));
  assert.deepEqual(b.log.filter(e=>e[0]==='startHold'),[['startHold','sign_in','SIGN_IN_REQUIRED','job',false,null]]);
});

test('Dec 5 2026 stall | guard: config signin_cluster_recovery absent, false or not exactly true; evidence OFF | PROVED-BOUNDED: every effect equals the frozen settleWorkerHold',async t=>{
  let fired=0;
  try{
    await fc.assert(fc.asyncProperty(anyArb,offConfigArb,fc.boolean(),async(s,cfg,earlierOn)=>{
      // An earlier service (or test) in this process may have turned it on: configuring again must not inherit that.
      if(earlierOn)configureSigninCluster({signin_cluster_recovery:true});
      assert.equal(configureSigninCluster(cfg),false);assert.equal(SIGNIN_CLUSTER.enabled,false);
      const a=await run(frozenSettleWorkerHold,s),b=await run(settleWorkerHold,s);
      assert.deepEqual(b,a);
      assert.ok(!b.log.some(e=>typeof e==='string'&&e.startsWith('main:')),'no main page read with evidence off');
      if(a.log.some(e=>e[0]==='save'&&e[1].includes('second_worker_within_window')))fired++;
    }),{numRuns:1500});
  }finally{configureSigninCluster({});}
  t.diagnostic(`1500 runs; cluster rule reached ${fired} times`);assert.ok(fired>50,`cluster rule reached ${fired} times`);
});

test('Dec 5 2026 stall | configureSigninCluster | TESTED: on only for exactly true; every call sets it afresh',()=>{
  try{
    assert.equal(configureSigninCluster({signin_cluster_recovery:true}),true);assert.equal(SIGNIN_CLUSTER.enabled,true);
    for(const cfg of [undefined,null,{},{signin_cluster_recovery:false},{signin_cluster_recovery:'true'},{signin_cluster_recovery:1},'x',42]){
      configureSigninCluster({signin_cluster_recovery:true});
      assert.equal(configureSigninCluster(cfg),false,JSON.stringify(cfg));assert.equal(SIGNIN_CLUSTER.enabled,false);
    }
    const hostile={get signin_cluster_recovery(){throw new Error('x');}};
    configureSigninCluster({signin_cluster_recovery:true});assert.equal(configureSigninCluster(hostile),false);
  }finally{configureSigninCluster({});}
  assert.equal(SIGNIN_CLUSTER.enabled,false);
});

test('Dec 5 2026 stall | service status | TESTED: hold_policy.signin_cluster_recovery is the effective switch, last in the block; a new service resets it from config.json',async()=>{
  const {createTestServer}=await import('./test-vault.mjs');
  const root=await mkdtemp(path.join(os.tmpdir(),'signin-cluster-svc-'));
  // An earlier setting in this process (as a previous service or test could leave it) is not inherited by a new service.
  configureSigninCluster({signin_cluster_recovery:true});
  const app=await createTestServer({port:0,stateDir:path.join(root,'state'),downloads:path.join(root,'downloads'),runner:{status:async()=>({state:'ready'}),close:async()=>{}},alertWebhook:'',browserWorkers:1});
  try{
    const status=async()=>(await fetch(app.base+'/api/status',{headers:{'X-PCNX-Token':app.token}})).json();
    let st=await status();
    // The repository's config.json has no signin_cluster_recovery key: off.
    assert.equal(st.hold_policy.signin_cluster_recovery,false);assert.equal(SIGNIN_CLUSTER.enabled,false);
    assert.equal(Object.keys(st.hold_policy).at(-1),'signin_cluster_recovery');
    configureSigninCluster({signin_cluster_recovery:true});
    st=await status();assert.equal(st.hold_policy.signin_cluster_recovery,true);
  }finally{configureSigninCluster({});await app.close().catch(()=>{});}
});

test('Dec 5 2026 stall | guard: evidence ON vs OFF (switch OFF) | PROVED-BOUNDED: same effects; one main read and one record per cluster firing',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'signin-cluster-ev-')),stop=configureSwitchEvidence({dir,enabled:true});
  t.after(()=>stop());
  let firings=0,withVerdict=0;
  await fc.assert(fc.asyncProperty(anyArb,async s=>{
    const on=await run(settleWorkerHold,s);
    const fired=on.log.some(e=>e[0]==='save'&&e[1].includes('second_worker_within_window'));
    // Effects without the main page's reads must equal the oracle's.
    const a=await run(frozenSettleWorkerHold,s);
    assert.deepEqual({log:on.log.filter(e=>!(typeof e==='string'&&e.startsWith('main:'))),out:on.out},a);
    const reads=on.log.filter(e=>typeof e==='string'&&e.startsWith('main:'));
    if(!fired)assert.equal(reads.length,0);
    else{firings++;if(!s.main.closed){assert.ok(reads.length>0);withVerdict++;}}
    assert.ok(reads.every(e=>['main:read','main:url'].includes(e)),'reads only (no evaluate, no action)');
  }),{numRuns:600});
  await flushSwitchEvidence();await stop();
  const lines=(await readFile(path.join(dir,SWITCH_EVIDENCE_FILE),'utf8').catch(()=>'')).split('\n').filter(Boolean);
  const sum=summarizeSwitchEvidence(lines);
  assert.equal(sum.bad,0);assert.equal(sum.kinds.signin_cluster?.n??0,firings,'exactly one record per firing');
  t.diagnostic(`600 runs; ${firings} firings, ${withVerdict} with a main read, ${sum.kinds.signin_cluster?.distinct.length} distinct records`);assert.ok(firings>20&&withVerdict>10);
  for(const d of sum.kinds.signin_cluster.distinct)assert.deepEqual(sanitizeSwitchEvidence('signin_cluster',d.facts).facts,d.facts);
});

// Independent model of the documented window test (written apart from hold-policy.mjs, from its comment), over the
// scenario's plain data: the window's code, its saved failure and its extra pages' URLs.
function modelWindow(code,failure,urls){
  const s=failure?.surface??{},kinds=urls.map(u=>u==='about:blank'?'blank':/^https:\/\/(auth\.netsmartcloud\.com|login\.microsoftonline\.com)\//.test(u)?'signin':'not_signin');
  const clean=code==='WORKER_REVIEW_REQUIRED'&&failure?.primary_stage==='report_setup'&&s.read_state==='complete'&&s.page_closed===false&&s.origin_class==='pcnx'&&s.route_class==='home'&&
    s.read_failures===0&&s.logout_visible===false&&s.discard_visible===false&&s.form_return_visible===false&&s.report_control_count===0&&
    [0,1].includes(s.modal_count)&&[0,1].includes(s.owned_popup_count)&&s.owned_popup_count_capped!==true;
  if(!clean||kinds.includes('not_signin')||kinds.length!==s.owned_popup_count)return false;
  return s.enterprise_login_visible===true||s.system_chooser_visible===true||kinds.length===1;
}
function modelApplies(s,fired){
  if(!fired)return false;
  const limit=holdPolicy(s.policy).worker_hold_window_minutes;
  const others=s.outs.filter(o=>o.out&&o.ageMin<=limit);
  return modelWindow(s.code,s.failure,s.urls)&&others.length>0&&others.every(o=>modelWindow(o.code,o.failure,o.urls));
}
test('Dec 5 2026 stall | switch ON | PROVED-BOUNDED: differs from the oracle exactly where every clustered window passes, and only as documented',async t=>{
  let applied=0;
  await withSwitch(true,()=>fc.assert(fc.asyncProperty(anyArb,async s=>{
    const a=await run(frozenSettleWorkerHold,s),b=await run(settleWorkerHold,s);
    assert.ok(!b.log.some(e=>typeof e==='string'&&e.startsWith('close:')),'never closes a window');
    const fired=a.log.some(e=>e[0]==='save'&&e[1].includes('second_worker_within_window'));
    assert.equal(JSON.stringify(a)!==JSON.stringify(b),modelApplies(s,fired),'applies exactly where the model says');
    if(JSON.stringify(a)===JSON.stringify(b))return;
    applied++;
    // Only the cluster rule's firing changes, and only to the sign-in out.
    assert.ok(a.log.some(e=>e[0]==='save'&&e[1].includes('second_worker_within_window')));
    assert.equal(b.out.global,false);assert.ok(b.out.outs.includes('job'));
    assert.ok(b.log.some(e=>e[0]==='startHold'&&e[1]==='sign_in'&&e[2]==='SIGN_IN_REQUIRED'));
    assert.ok(!b.log.some(e=>e[0]==='startHold'&&e[1]==='report_review'));
    assert.ok(b.log.includes('invalidateAuth'));
    assert.equal(s.code,'WORKER_REVIEW_REQUIRED');
  }),{numRuns:1500}));
  t.diagnostic(`1500 runs; switched rule applied ${applied} times`);assert.ok(applied>10,`switched rule applied ${applied} times`);
});

test('Dec 5 2026 stall | evidence facts | TESTED: the incident record is count-only and says would_sign_in',()=>{
  const facts=signinClusterFacts({mine:{code:'WORKER_REVIEW_REQUIRED',failure:INCIDENT_FAILURE,popups:{signin:1,blank:0,pcnx:0,other:0}},outs:1,outs_ok:1,this_ok:true,would_sign_in:true,applied:false,
    main:{...INCIDENT_SURFACE,enterprise_login_visible:true,modal_count:0,owned_popup_count:undefined},mainRead:'ok'});
  const clean=sanitizeSwitchEvidence('signin_cluster',{...facts,url:'https://x',job_id:'abc'}).facts;
  assert.deepEqual(clean,{code:'WORKER_REVIEW_REQUIRED',stage:'report_setup',read_state:'complete',origin_class:'pcnx',route_class:'home',logout:false,enterprise:false,chooser:false,discard:false,form_return:false,
    modals:1,report_controls:0,owned_popups:1,read_failures:0,popups_signin:1,popups_blank:0,popups_pcnx:0,popups_other:0,inventory:'ok',outs:1,outs_ok:1,this_ok:true,would_sign_in:true,applied:false,
    main_read:'ok',main_logout:false,main_enterprise:true,main_modals:0,main_route:'home'});
});

// The window's edge, with the clock frozen. The product rule (BrowserWorkers.recentOuts: now - since <= window) counts an out
// exactly worker_hold_window_minutes old; one millisecond older it no longer counts.
test('Dec 5 2026 stall | window edge, clock frozen | TESTED: an out exactly on the edge or 1 ms inside counts; 1 ms outside does not',async()=>{
  const at=ms=>({...INCIDENT,policy:{worker_hold_window_minutes:5},outs:[{...INCIDENT.outs[0],ageMs:ms}]});
  for(const [ms,counts] of [[300000-1,true],[300000,true],[300000+1,false]]){
    const a=await run(frozenSettleWorkerHold,at(ms)),off=await run(settleWorkerHold,at(ms));
    assert.deepEqual(off,a,`off = frozen copy at ${ms} ms`);
    assert.deepEqual(off.out,counts?{paused:true,pause:'report_review',global:true,outs:['out0'],held:['job','out0'],auto_closed:0}
      :{paused:false,pause:null,global:false,outs:['job','out0'],held:['job','out0'],auto_closed:0},`off at ${ms} ms`);
    const on=await withSwitch(true,()=>run(settleWorkerHold,at(ms)));
    assert.deepEqual(on.out,counts?{paused:true,pause:'sign_in',global:false,outs:['job','out0'],held:['job','out0'],auto_closed:0}:off.out,`on at ${ms} ms`);
  }
});
