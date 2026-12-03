import {protocolDiagnostic} from './billing-protocol-diagnostic.mjs';
import {egressCounts,egressDetails,deniedNetsmartHost} from './billing-egress.mjs';
// Credential outcomes (moved unchanged from the retired billing-credential-guard.mjs).
const CREDENTIAL_REASONS = ['credential_submission','credential_post','credential_request'];
// DOM telemetry is enums/booleans/counts only; the opt-in proxy diagnostic is a bounded hostname.
export const ENTERPRISE = 'Login with Enterprise Credentials';
export const DIVINE = /^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/;
export const AUTH_MS = 120000;
export const AUTH_STEP_MS = 10000;
export const AUTH_REASONS = ['egress_denied','authenticated','timeout','step_timeout','job_timeout','credential_submission','credential_post','credential_request','missing_state','state_load_failed','context_failed','navigation_failed','native_prompt','home_review','rejected','verification','credentials','account_prompt','password_outcome_unknown','popup_limit','unexpected_origin','task_closed','limit','stopped','popup','teardown_failed'];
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
