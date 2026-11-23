import {protocolDiagnostic} from './billing-protocol-diagnostic.mjs';
import { ReportError } from './report.mjs';
import { CREDENTIAL_NAMES, CREDENTIAL_REASONS } from './billing-credential-guard.mjs';
import {egressCounts,egressDetails,deniedNetsmartHost} from './billing-egress.mjs';
import {guardFor,routingExempt,CODES as RECONNECT_CODES,refusalError} from './auto-reconnect.mjs';
// DOM telemetry is enums/booleans/counts only; the opt-in proxy diagnostic is a bounded hostname.
export const ENTERPRISE = 'Login with Enterprise Credentials';
export const DIVINE = /^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/;
export const AUTH_MS = 120000;
export const AUTH_STEP_MS = 10000;
export const AUTH_REASONS = ['egress_denied','authenticated','timeout','step_timeout','job_timeout','credential_submission','credential_post','credential_request','missing_state','state_load_failed','context_failed','navigation_failed','native_prompt','home_review','rejected','verification','credentials','account_prompt','password_outcome_unknown','popup_limit','unexpected_origin','task_closed','limit','stopped','popup','teardown_failed'];
export const authTimeout = kind => Object.assign(new ReportError(kind==='job_timeout' ? 'JOB_TIME_BUDGET' : 'SIGN_IN_REQUIRED', 'The bounded job or sign-in step expired. Billing is held; no automatic retry.',409), {review_required:true,authReason:kind});
// Capture one wall-clock sample when arming; equal bounds prefer job, then auth, then step.
export const authTimer = (deadline,until,ms) => {const now=Date.now(),end=Math.min(deadline,until,now+ms);return {ms:Math.max(1,end-now),kind:end===deadline?'job_timeout':end===until?'timeout':'step_timeout'};};
export const AUTH_STAGES = ['started','state_loaded','startup_verified','context_created','state_restored','first_route','locked_seen','idp_redirect_seen','chooser_seen','enterprise_click','provider_expand','provider_select','home_verified','failed','teardown_verified'];
const routes = ['pcnx_home','pcnx_locked','pcnx_other','netsmart','microsoft','blank','other'];
const count = n => Number.isSafeInteger(n) && n >= 0;
// Optional surface diagnostics are untrusted fixed enums, never routing authority.
const SURFACE_STAGES=['routing_scan','routing_action','session_clear','pending_state'];
const SURFACE_FAILURES=["not_reached","qualified","unknown","host","popup_flag","review","attempted","user_type","password_type","user_empty","password_empty","user_autofill","password_autofill","user_label","password_label","credential_count","credential_identity","otp_count","otp_identity","enterprise_type","enterprise_enabled","user_present","user_contained","user_nearest_host","user_visible","user_form_owner","user_form_attribute","password_present","password_contained","password_nearest_host","password_visible","password_form_owner","password_form_attribute","enterprise_present","enterprise_contained","enterprise_nearest_host","enterprise_visible","enterprise_form_owner","enterprise_form_attribute","user_attr_0","user_attr_1","user_attr_2","user_attr_3","user_attr_4","user_attr_5","password_attr_0","password_attr_1","password_attr_2","password_attr_3","password_attr_4","password_attr_5","enterprise_attr_0","enterprise_attr_1"];
const ownValue=(v,k)=>{try{const d=Object.getOwnPropertyDescriptor(v,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;}catch{return undefined;}};
export function surfaceDiagnostic(value,stage){
  try{
    const source=ownValue(value,'verification_source'),failure=ownValue(value,'local_first_failure'),pending=ownValue(value,'pending_state');
    return {stage:SURFACE_STAGES.includes(stage)?stage:'unknown',verification_source:['not_reached','none','mfa_text','otp_input','pending_state'].includes(source)?source:'unknown',local_first_failure:SURFACE_FAILURES.includes(failure)?failure:'unknown',pending_state:pending===true};
  }catch{return {stage:'unknown',verification_source:'unknown',local_first_failure:'unknown',pending_state:false};}
}
export function authTelemetry(v) {
  if (!v || typeof v !== 'object') return {};
  const out = {};
  const protocol=ownValue(v,'protocol_diagnostic');if(protocol!==undefined)out.protocol_diagnostic=protocolDiagnostic(protocol);
  const diagnostic=ownValue(v,'surface_diagnostic');if(diagnostic!==undefined)out.surface_diagnostic=surfaceDiagnostic(diagnostic,ownValue(diagnostic,'stage'));
  const host=deniedNetsmartHost(v.denied_netsmart_host);
  if(host)out.denied_netsmart_host=host;
  if(['permission_denied','operation_timeout','unexpected_error'].includes(v.session_failure))out.session_failure=v.session_failure;
  if(['state_load','context','navigation','routing'].includes(v.failure_stage))out.failure_stage=v.failure_stage;
  if(v.egress_denials)out.egress_denials=egressCounts(v.egress_denials);
  if(v.egress_denial_details)out.egress_denial_details=egressDetails(v.egress_denial_details);
  if(['destination_refused','proxy_error','policy_unverified'].includes(v.egress_failure))out.egress_failure=v.egress_failure;
  for (const k of ['elapsed_ms','budget_ms','step_ms','enterprise_clicks','provider_actions','popup_count','cookies','local_storage','indexed_db','session_storage','pcnx_cookies','netsmart_cookies','microsoft_cookies','other_cookies','pcnx_session_storage','netsmart_session_storage','microsoft_session_storage']) if(count(v[k])) out[k]=v[k];
  for (const k of ['locked_seen','idp_redirect_seen','chooser_seen','home_verified','legacy_state']) if(typeof v[k]==='boolean') out[k]=v[k];
  if(['shared','isolated'].includes(v.session))out.session=v.session;
  if(routes.includes(v.first_route))out.first_route=v.first_route;
  if(AUTH_REASONS.includes(v.reason))out.reason=v.reason;
  if(AUTH_REASONS.includes(v.teardown_reason))out.teardown_reason=v.teardown_reason;
  if(AUTH_STAGES.includes(v.stage))out.stage=v.stage;
  out.events=(Array.isArray(v.events)?v.events:[]).filter(e=>AUTH_STAGES.includes(e?.code)&&count(e?.elapsed_ms)).slice(0,64).map(e=>({code:e.code,elapsed_ms:e.elapsed_ms}));
  return out;
}
export function authTrace(update=()=>{}, timeout=AUTH_MS,{diagnoseAuthSurface=false}={}) {
  const at=Date.now(), data={budget_ms:timeout,step_ms:AUTH_STEP_MS,enterprise_clicks:0,provider_actions:0,popup_count:0,locked_seen:false,idp_redirect_seen:false,chooser_seen:false,home_verified:false,events:[]};
  return {data, protocol(value){if(diagnoseAuthSurface!==true||data.protocol_diagnostic)return;try{data.protocol_diagnostic=protocolDiagnostic(value);}catch{}}, surface(value,stage){if(diagnoseAuthSurface!==true||data.surface_diagnostic)return;try{data.surface_diagnostic=surfaceDiagnostic(ownValue(value,'surface_diagnostic'),stage);}catch{}}, pending(){if(diagnoseAuthSurface!==true||data.surface_diagnostic)return;data.surface_diagnostic={stage:'pending_state',verification_source:'pending_state',local_first_failure:'not_reached',pending_state:true};}, emit(code, values={}){const failed=data.stage==='failed';
    // The first credential-block reason is terminal. A later routing/teardown reason is recorded separately.
    if((CREDENTIAL_REASONS.includes(data.reason)||data.reason==='egress_denied')&&values.reason&&values.reason!==data.reason&&values.reason!=='egress_denied'){const {reason,...rest}=values;if(!data.teardown_reason||reason==='teardown_failed')data.teardown_reason=reason;values=rest;}
Object.assign(data,values,{stage:failed&&code==='teardown_verified'?'failed':code,elapsed_ms:Date.now()-at});if(data.events.length<64&&!(code==='failed'&&data.events.at(-1)?.code==='failed'))data.events.push({code,elapsed_ms:data.elapsed_ms});update(authTelemetry(data));}};
}
export function stateCounts(seed) {
  const c=seed.storage_state.cookies, o=seed.storage_state.origins, s=seed.session_storage;
  const group=d=>/(^|\.)lasapcpcnx\.netsmartcloud\.com$/.test(d)?'pcnx':/(^|\.)auth\.netsmartcloud\.com$/.test(d)?'netsmart':/(^|\.)microsoftonline\.com$/.test(d)?'microsoft':'other';
  const out={cookies:c.length,local_storage:o.reduce((n,x)=>n+x.localStorage.length,0),indexed_db:o.reduce((n,x)=>n+(x.indexedDB?.length||0),0),session_storage:Object.values(s).reduce((n,x)=>n+x.length,0)};
  for(const k of ['pcnx','netsmart','microsoft','other'])out[k+'_cookies']=c.filter(x=>group(x.domain)===k).length;
  for(const [k,origin]of [['pcnx','https://lasapcpcnx.netsmartcloud.com'],['netsmart','https://auth.netsmartcloud.com'],['microsoft','https://login.microsoftonline.com']])out[k+'_session_storage']=s[origin]?.length||0;
  return out;
}

// This runs entirely in one DOM task for both inspection and the final chooser/Enterprise action.
export function authSurface({action=null,deadline=Infinity,names,ssoProgress=false,diagnoseAuthSurface=false}={}) {
  // names is the shared CREDENTIAL_NAMES list; a missing list must not silently weaken the scan.
  if(typeof names!=='string')throw Error('CREDENTIAL_NAMES_REQUIRED');
  const credentialName=new RegExp(names,'i');
  let localFailure='not_reached',verificationSource='not_reached';
  const ck=(tag,value)=>{if(diagnoseAuthSurface===true&&!value&&localFailure==='not_reached')localFailure=tag;return value;};
  const mark=(tag,value)=>{if(diagnoseAuthSurface===true)verificationSource=value?tag:'none';return value;};
  const vis=e=>!!e&&e.isConnected&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const enabled=e=>vis(e)&&!e.disabled&&e.getAttribute('aria-disabled')!=='true';
  const body=document.body?.innerText||'', origin=location.origin, pc=origin==='https://lasapcpcnx.netsmartcloud.com', ns=origin==='https://auth.netsmartcloud.com', ms=origin==='https://login.microsoftonline.com';
  const buttons=[...document.querySelectorAll('button,[role="button"]')];
  const enterprise=buttons.filter(e=>vis(e)&&(e.innerText||'').trim()==='Login with Enterprise Credentials');
  const locked=pc&&[...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')].some(e=>vis(e)&&(e.innerText||'').trim().toLowerCase()==='locked')&&enterprise.length===1;
  const chooser=(pc||ns)&&vis(document.querySelector('#niam-system-code-header'));
  const credentials=[...document.querySelectorAll('input,textarea')].filter(e=>e.type==='password'||e.type==='email'||credentialName.test(e.name||''));
  const reviewNodes=[...document.querySelectorAll('[role="dialog"],[role="alertdialog"],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show,[id^="nxSubmitButton_"]')].filter(vis);
  const waitMessages=ssoProgress==='enterprise'||ssoProgress==='logging_in'||ssoProgress==='transition'?['Enterprise authentication in progress...','Logging you in...']:[];
  // ssoProgress is supplied only for the Node-owned primary page. The popup flag records an opener action, not a popup realm.
  const waits=pc&&waitMessages.length>0&&globalThis.top===globalThis&&globalThis.opener===null&&!globalThis.__pcnxCredentialAttempt?[...document.querySelectorAll('app-waiting-dialog')].filter(vis):[];
  const waitHost=waits.length===1?waits[0]:null,waitDialog=waitHost?.closest('mat-dialog-container[role="dialog"][aria-label="Waiting"]');
  const waitMessage=waitHost?.querySelector('#app-waiting-dialog-message[aria-label="Waiting Message"]');
  const waiting=!!waitDialog&&vis(waitDialog)&&reviewNodes.length===1&&reviewNodes[0]===waitDialog&&
    waitDialog.querySelectorAll('app-waiting-dialog').length===1&&waitHost.closest('.material-dialog')!==null&&
    !waitDialog.querySelector('input,textarea,select,button,a,form,[role="button"],[contenteditable="true"]')&&
    vis(waitMessage)&&waitMessages.includes((waitMessage.innerText||'').trim())&&
    (waitDialog.innerText||'').trim()===(waitMessage.innerText||'').trim();
  const review=!!document.querySelector('dialog[open]')||reviewNodes.some(e=>!(waiting&&e===waitDialog))||buttons.some(e=>vis(e)&&(e.innerText||'').trim()==='Discard');
  // The public app-login local-credential template mislabels its ordinary password
  // autocomplete as one-time-code. Only its exact empty, non-submit NIAM switch
  // may be routed. Field classification is independent of button availability.
  // A visible login component is never Home; a click requires its separate exact button proof.
  const one=selector=>{const xs=[...document.querySelectorAll(selector)];return xs.length===1?xs[0]:null;};
  const hosts=pc?[...document.querySelectorAll('app-login')].filter(vis):[],host=hosts.length===1?hosts[0]:null;
  const user=host?one('#loginUsername'):null,pass=host?one('#loginpassword'):null,back=enterprise.length===1?enterprise[0]:null;
  const label=(id,value)=>{const e=one('#'+id);return host?.contains(e)&&vis(e)&&(e.innerText||'').trim()===value;};
  const local=(e,attrs,role)=>ck(role+'_present',!!e)&&ck(role+'_contained',host.contains(e))&&ck(role+'_nearest_host',e.closest('app-login')===host)&&ck(role+'_visible',vis(e))&&ck(role+'_form_owner',e.form===null)&&ck(role+'_form_attribute',e.getAttribute('form')===null)&&Object.entries(attrs).every(([k,v],i)=>ck(role+'_attr_'+(i===0?'0':i===1?'1':role!=='enterprise'&&i===2?'2':role!=='enterprise'&&i===3?'3':role!=='enterprise'&&i===4?'4':role!=='enterprise'&&i===5?'5':'unknown'),e.getAttribute(k)===v));
  const otp=[...document.querySelectorAll('input[autocomplete="one-time-code"]')];
  const emptyLocalPassword=ck('host',!!host)&&ck('popup_flag',!globalThis.__pcnxBillingAuthPopup)&&ck('review',!review)&&ck('attempted',!globalThis.__pcnxCredentialAttempt)&&
    local(user,{id:'loginUsername',type:'text',name:'uname',autocomplete:'false',placeholder:'Enter Username','aria-labelledby':'loginUserName-header'},'user')&&
    local(pass,{id:'loginpassword',type:'password',name:'psw',autocomplete:'one-time-code',placeholder:'Enter Password','aria-labelledby':'loginpassword-header'},'password')&&
    ck('user_type',user.type==='text')&&ck('password_type',pass.type==='password')&&ck('user_empty',user.value==='')&&ck('password_empty',pass.value==='')&&ck('user_autofill',!user.matches(':autofill'))&&ck('password_autofill',!pass.matches(':autofill'))&&
    ck('user_label',label('loginUserName-header','Username'))&&ck('password_label',label('loginpassword-header','Password'))&&ck('credential_count',credentials.length===1)&&ck('credential_identity',credentials[0]===pass)&&ck('otp_count',otp.length===1)&&ck('otp_identity',otp[0]===pass);
  const emptyLocalSwitch=emptyLocalPassword&&local(back,{id:'app-login-back-to-niam-login-button',type:'button'},'enterprise')&&ck('enterprise_type',back.type==='button')&&ck('enterprise_enabled',enabled(back));
  let reason=globalThis.__pcnxCredentialAttempt?'credential_submission':credentials.some(e=>!!e.value||e.matches?.(':autofill'))?'credentials':review?'home_review':(ms||ns)&&/password is incorrect|incorrect password|account.*locked|too many.*attempts|rejected the saved login/i.test(body)?'rejected':
    mark('mfa_text',/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator/i.test(body))||mark('otp_input',otp.some(e=>vis(e)&&!(emptyLocalPassword&&e===pass)))?'verification':
    /Pick an account|Choose an account|Stay signed in\?/i.test(body)?'account_prompt':
    (!locked&&[...document.querySelectorAll('input[type="email"],input[type="password"]')].some(e=>vis(e)&&!(emptyLocalPassword&&e===pass)))||ns&&/Netsmart ID/i.test(body)?'credentials':null;
  const route=pc?(locked?'pcnx_locked':location.hash==='#/home'?'pcnx_home':'pcnx_other'):ns?'netsmart':ms?'microsoft':location.href==='about:blank'?'blank':'other';
  if(route==='other')reason||='unexpected_origin';
  const result={route,locked,chooser,local_login:hosts.length>0,enterprise:!waiting&&(!(user||pass)||emptyLocalSwitch)&&enabled(enterprise[0]),reason,review,waiting,...(diagnoseAuthSurface===true?{surface_diagnostic:{verification_source:verificationSource,local_first_failure:emptyLocalSwitch?'qualified':localFailure,pending_state:false}}:{})};
  if(!action)return result;
  if(reason)return {...result,outcome:reason};
  if(waiting)return {...result,outcome:'stopped'};
  if(Date.now()>=deadline||!globalThis.__pcnxBilling?.valid()||globalThis.__pcnxBillingAuthStopped)return {...result,outcome:'stopped'};
  let el;
  if(action==='enterprise'){
    if(!pc||globalThis.__pcnxBillingAuthPopup)return {...result,outcome:'popup'};
    if((user||pass)&&!emptyLocalSwitch)return {...result,outcome:'stopped'};
    el=enterprise.length===1?enterprise[0]:null;
    // Native form ownership includes external form= associations. Default button type is submit.
    if(el?.form&&['submit','image'].includes(el.type)&&[...el.form.elements].some(e=>credentials.includes(e)))return {...result,outcome:'credential_submission'};
  } else if(chooser) {
    if(action==='provider_expand')el=buttons.filter(e=>enabled(e)&&e.getAttribute('aria-label')==='dropdown trigger')[0];
    if(action==='provider_select'){
      const matches=[...document.querySelectorAll('*')].filter(e=>vis(e)&&/^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/.test((e.textContent||'').trim())&&!Array.from(e.children).some(c=>/^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/.test((c.textContent||'').trim())));
      if(matches.length===1)el=matches[0];
    }
  }
  if(!enabled(el))return {...result,outcome:'stopped'};
  el.click();return {...result,outcome:globalThis.__pcnxCredentialAttempt?'credential_submission':'clicked'};
}

export async function routeBillingSignIn(r, {timeout=AUTH_MS,deadline=Infinity,beforeEnterprise=()=>true,onRoutingStop=()=>{},trace=authTrace(),check=()=>{},ssoProgress=()=>false,diagnoseAuthSurface=false,stepMs=AUTH_STEP_MS}={}) {
  // 0.18.43: retired with the isolated-billing stack (0.18.0). Its one caller is the isolated session module, which no
  // production module imports; billing exports use the shared session through Runner.open. It has no per-action latch or
  // fence, so it is refused outright. Only legacy tests that opted out of the gate, with no guard installed, may run it.
  if(guardFor(r)||!routingExempt())throw refusalError({code:RECONNECT_CODES.STOPPED});
  r.authRoutingReady=false;
  const until=Date.now()+timeout, owned=new Set([r.page]), listeners=new Map(), chosen=new Set(), expanded=new Set(), clicks=new Map();
  let stopped=false;
  const stop=reason=>{stopped=true;r.authReason=reason;r.authPending=reason==='verification';r.authMessage=reason==='rejected'?'Microsoft rejected the saved login.':'Isolated sign-in stopped: '+reason;onRoutingStop(reason);trace.emit('failed',{reason});};
  const wait=async p=>{let timer;try{return await Promise.race([p,new Promise((_,reject)=>{const bound=authTimer(deadline,until,stepMs);timer=setTimeout(()=>reject(authTimeout(bound.kind)),bound.ms);})]);}finally{clearTimeout(timer);}};
  const track=p=>{if(listeners.has(p))return;owned.add(p);const f=q=>track(q);listeners.set(p,f);p.on('popup',f);};
  const scan=async()=>{
    await wait(Promise.resolve().then(check));
    for(let depth=0;depth<8;depth++){let added=false;for(const p of r.ctx.pages())if(!owned.has(p)&&owned.has(await wait(p.opener()))){track(p);added=true;}if(!added)break;}
    if(r.ctx.pages().some(p=>!p.isClosed()&&!owned.has(p))){stop('popup');return [];}
    if(owned.size>10){stop('popup_limit');return [];}
    const out=[];
    for(const p of owned){
      if(p.isClosed())continue;
      let s;try{s=await wait(p.evaluate(authSurface,{names:CREDENTIAL_NAMES,ssoProgress:p===r.page&&ssoProgress(),diagnoseAuthSurface:diagnoseAuthSurface===true&&p===r.page}));}catch(e){if(p.isClosed())continue;if(/Execution context was destroyed|Cannot find context|most likely because of a navigation/.test(e.message||''))continue;throw e;}
      if(!trace.data.first_route&&p===r.page)trace.emit('first_route',{first_route:s.route});
      if(s.locked&&!trace.data.locked_seen)trace.emit('locked_seen',{locked_seen:true});
      if(['netsmart','microsoft'].includes(s.route)&&!trace.data.idp_redirect_seen)trace.emit('idp_redirect_seen',{idp_redirect_seen:true});
      if(s.chooser&&!trace.data.chooser_seen)trace.emit('chooser_seen',{chooser_seen:true});
      trace.data.popup_count=Math.max(trace.data.popup_count,owned.size-1);
      if(s.reason){if(p===r.page)try{trace.surface?.(s,'routing_scan');}catch{}stop(s.reason);return [];}
      out.push({p,s});
    }
    return out;
  };
  track(r.page);
  try {
    if(r.authPending||r.passwordSubmission||/rejected the saved login/i.test(r.authMessage||'')){const reason=r.authPending?'verification':r.passwordSubmission?'password_outcome_unknown':'rejected';if(reason==='verification')try{trace.pending?.();}catch{}stop(reason);return;}
    while(Date.now()<until&&!stopped){
      if(r.page.isClosed()){stop('task_closed');return;}
      const pages=await scan();if(stopped)return;
      if(pages.length===1&&pages[0].p===r.page&&!pages[0].s.local_login&&r.ctx.pages().every(p=>p===r.page||p.isClosed())&&await wait(r.isAuthenticated())){r.authRoutingReady=true;r.authMessage='';r.authReason='authenticated';return;}
      for(const {p,s}of pages){
        if(stopped||p.isClosed())continue;
        let action;
        if(s.chooser&&!chosen.has(p)){
          const choice=p.getByText(DIVINE).last();
          if(await wait(choice.isVisible()))action='provider_select';
          else if(!expanded.has(p))action='provider_expand';
        }else if(p===r.page&&s.enterprise&&pages.length===1&&!r.ctx.pages().some(q=>q!==p&&!q.isClosed())){
          const prior=clicks.get(p)||{count:0,at:0};
          if(prior.count<2&&Date.now()-prior.at>=1500)action='enterprise';
        }
        if(!action)continue;
        // Recheck every owned page before every routing action. Never answer challenges in an IdP popup.
        await scan();if(stopped)return;
        if(action==='enterprise'){
          if(!await wait(Promise.resolve().then(beforeEnterprise))){stop('limit');return;}
          // Persistence can briefly wait on a Windows file reader. Recheck review/popup
          // state after it settles; authSurface also checks the DOM in the click task.
          await scan();if(stopped)return;
          const prior=clicks.get(p)||{count:0};clicks.set(p,{count:prior.count+1,at:Date.now()});
        }
        let result;
        try{result=await wait(p.evaluate(authSurface,{action,deadline:until,names:CREDENTIAL_NAMES,ssoProgress:p===r.page&&ssoProgress(),diagnoseAuthSurface:diagnoseAuthSurface===true&&p===r.page}));}
        catch(e){
          // A successful chooser can close its popup before the evaluation response returns.
          // Count the attempt, never repeat it, and require the main page's independent Home proof.
          if(action==='provider_select'&&p!==r.page&&p.isClosed()){chosen.add(p);trace.emit(action,{provider_actions:trace.data.provider_actions+1});continue;}
          throw e;
        }
        if(result.outcome!=='clicked'){if(p===r.page)try{trace.surface?.(result,'routing_action');}catch{}stop(result.outcome||'stopped');return;}
        if(action==='enterprise')trace.emit('enterprise_click',{enterprise_clicks:trace.data.enterprise_clicks+1});
        else {if(action==='provider_select')chosen.add(p);else expanded.add(p);trace.emit(action,{provider_actions:trace.data.provider_actions+1});}
      }
      await wait(new Promise(resolve=>setTimeout(resolve,100)));
    }
    if(!stopped)throw authTimeout(deadline<=until?'job_timeout':'timeout');
  }catch(e){stop(e.authReason||'stopped');throw e;}
  finally{for(const [p,f]of listeners)p.off('popup',f);}
}
