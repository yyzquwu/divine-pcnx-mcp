import {bootstrapBoundary} from './billing-bootstrap.mjs';
import {protocolRecorder,protocolEndpoint,protocolHeader,NO_PROTOCOL_DIAGNOSTIC} from './billing-protocol-diagnostic.mjs';
import {ssoBoundary} from './billing-sso.mjs';
import {installBillingSSOPage} from './billing-sso-page.mjs';
import {installBillingSSOEntropy} from './billing-sso-entropy.mjs';
import {ssoTransport} from './billing-sso-transport.mjs';
import { randomUUID } from 'node:crypto';
import {billingStatic} from './billing-static.mjs';
// Playwright's context routing installs CDP Fetch interception before any page navigates,
// including a popup's first request. Values never leave these predicates or enter telemetry.
//
// Round 13: two phases.
//  - AUTH (Locked -> Enterprise -> IdP -> chooser -> Home, and the whole auth-only probe) is an
//    ALLOWLIST boundary: anything outside authRequestAllowed() fails closed (probe fails, durable hold,
//    request aborted before transmission). Script cookie writes, sockets, WebRTC and workers are refused.
//  - EXPORT (after verified private Home of a report pass) keeps the round-12 credential-name screens,
//    extended to header and cookie names, because the PCNX application itself issues JSON API traffic.
export const CREDENTIAL_NAMES = 'password|passwd|passcode|credential|secret|pwd|(^|[_-])(pw|pass|username|user_name|email|loginfmt|otp)([_-]|$)';
export const CREDENTIAL_REASONS = ['credential_submission','credential_post','credential_request'];
const credentialName = k => new RegExp(CREDENTIAL_NAMES, 'i').test(k);

// ---- AUTH-phase allowlist -------------------------------------------------------------------
// Request header NAMES the browser itself emits for navigations/subresources. Anything else
// (including any custom or credential-named header) fails closed.
export const AUTH_HEADER_NAMES = ['accept','accept-encoding','accept-language','cache-control','connection','content-length','content-type','cookie','host','origin','pragma','priority','purpose','range','referer','upgrade-insecure-requests','user-agent'];
// Values of the allowed names that a page script can also set are constrained to browser-default shapes.
// Accept is a list over this fixed media-type vocabulary with only q= / v=b3 parameters, so it cannot carry data.
export const ACCEPT_TYPES = ['*/*','text/html','application/xhtml+xml','application/xml','image/jxl','image/avif','image/webp','image/apng','image/svg+xml','image/*','application/signed-exchange','text/css','application/json','text/plain','text/javascript','application/javascript'];
const headerValueOk = (k, v, method) => {
  if (k.startsWith('sec-') || k.startsWith(':')) return true;
  if (!AUTH_HEADER_NAMES.includes(k)) return false;
  switch (k) {
    case 'accept': return v.length <= 256 && v.split(',').every(part => { const [type, ...params] = part.trim().split(/\s*;\s*/); return ACCEPT_TYPES.includes(type) && params.every(p => /^(q=(0(\.\d{1,3})?|1(\.0{1,3})?)|v=b3)$/.test(p)); });
    case 'accept-language': return v.length <= 64 && /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*(;q=[01](\.\d{1,3})?)?(\s*,\s*[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*(;q=[01](\.\d{1,3})?)?)*$/.test(v);
    case 'cache-control': case 'pragma': return ['no-cache','max-age=0','no-store'].includes(v);
    case 'content-type': return method === 'POST' && /^application\/x-www-form-urlencoded(\s*;\s*charset=utf-8)?$/i.test(v);
    case 'upgrade-insecure-requests': return v === '1';
    case 'priority': return /^(u=[0-7](, ?i)?|i)$/.test(v);
    case 'purpose': return v === 'prefetch';
    case 'range': return /^bytes=\d*-\d*$/.test(v);
    default: return true; // connection, content-length, cookie, host, origin, referer, user-agent: browser-controlled.
  }
};
// The only bodies permitted during authentication: an IdP-originated form_post navigation back to
// the Netsmart/PCNX callback carrying exactly these protocol fields.
export const FORM_POST_FIELDS = ['code','state','id_token','session_state','SAMLResponse','RelayState'];
export const IDP_ORIGINS = ['https://login.microsoftonline.com','https://auth.netsmartcloud.com'];
export const CALLBACK_ORIGINS = ['https://auth.netsmartcloud.com','https://lasapcpcnx.netsmartcloud.com'];
export const AUTH_METHODS = ['GET','HEAD','POST'];

export function formPostAllowed({ method, resourceType, url, headers, body }) {
  if (method !== 'POST' || resourceType !== 'document' || !body) return false;
  if (!IDP_ORIGINS.includes(headers.origin) || !CALLBACK_ORIGINS.includes(new URL(url).origin)) return false;
  if (!/^application\/x-www-form-urlencoded(\s*;\s*charset=utf-8)?$/i.test(headers['content-type'] || '')) return false;
  const keys = [...new URLSearchParams(body).keys()];
  return keys.length > 0 && keys.every(k => FORM_POST_FIELDS.includes(k)) && new Set(keys).size === keys.length;
}
const cookiePairs = header => (header || '').split(/;\s*/).filter(Boolean);
// Pure classifier for a request snapshot. `cookieKnown(pair)` decides jar/Set-Cookie provenance.
export async function authRequestAllowed(snap, cookieKnown = async () => false, d=NO_PROTOCOL_DIAGNOSTIC) {
  d.at('request_parse');const url = new URL(snap.url);
  if (d.bad('url_shape',!['https:','http:'].includes(url.protocol)) || d.bad('url_credentials',url.username) || d.bad('url_credentials',url.password)) return false;
  if (d.bad('query_credential',[...url.searchParams.keys()].some(credentialName))) return false;
  if (d.bad('method',!AUTH_METHODS.includes(snap.method))) return false;
  d.at('request_headers');for (const [k, v] of Object.entries(snap.headers)) if (d.bad(protocolHeader(k),!headerValueOk(k, String(v), snap.method))) return false;
  d.at('cookie_provenance');for (const pair of cookiePairs(snap.headers.cookie)) if (d.bad('cookie_known',!await cookieKnown(pair))) return false;
  d.at('request_body');if (snap.method === 'POST') return d.ck('form_post',formPostAllowed(snap));
  return d.ck('empty_body',!snap.body);
}

// ---- EXPORT-phase screens (round 12, plus header/cookie names) ------------------------------
export function jsonCredential(value) {
  const named = (v, keyed) => v === null || typeof v !== 'object' ? keyed
    : Array.isArray(v) ? v.every(x => named(x, keyed))
    : Object.entries(v).every(([k, x]) => !credentialName(k) && named(x, true));
  return !named(value, false);
}
export function credentialRequest(req) {
  try {
    const url = new URL(req.url());
    if (url.username || url.password || [...url.searchParams.keys()].some(credentialName)) return true;
    const body = req.postData() || '', type = req.headers()['content-type'] || '';
    if (!body) return false;
    if (/json/i.test(type)) return jsonCredential(JSON.parse(body));
    if (/multipart/i.test(type)) {
      const names=[...body.matchAll(/\bname\s*=\s*(?:"([^"]*)"|([^;\s]+))/gi)].map(m=>m[1]??m[2]);
      return !names.length || names.some(credentialName);
    }
    if (/x-www-form-urlencoded/i.test(type)) return [...new URLSearchParams(body).keys()].some(credentialName);
  } catch { return true; }
  return true; // Unknown nonempty encodings cannot prove absence of credentials.
}
export const credentialPost = credentialRequest;
export const exportHeadersBlocked = headers => Object.keys(headers).some(credentialName) || cookiePairs(headers.cookie).some(p => credentialName(p.split('=')[0]));

// ---- Page-side guard (serialized; no imports) -----------------------------------------------
// Runs in every frame/popup document before page scripts. One closure latch per realm: once any
// attempt is seen, this realm's fetch/XHR/sendBeacon refuse synchronously, so a follow-up script
// request cannot race the asynchronous Node-side latch. Until the matching secret ends the auth
// phase, script cookie writes and unsupported channels (sockets, WebTransport, WebRTC, workers)
// are refused synchronously. Only the exact public storage probe throws without latching; all other attempts latch.
export function guardBillingPage(config,installSocket,installEntropy) {
  'use strict';
  const {names,secret,sso}=config,realm=globalThis;
  if (globalThis.__pcnxAuthPhaseEnd) return; // already guarded realm
  let auth = true, attempted = false, cookieDocument = null, cookieOrigin = null, socketBridge=null, entropyBridge=null;
  // Capture authority before page scripts; later global/document changes cannot grant it.
  try { cookieDocument = globalThis.document; cookieOrigin = globalThis.location?.origin; }
  catch { cookieDocument = null; cookieOrigin = null; }
  const re = new RegExp(names, 'i'), report = globalThis.__pcnxCredentialBlocked;
  const refused = () => new DOMException('Refused during isolated billing sign-in', 'SecurityError');
  const stop = () => { attempted = true; socketBridge?.revoke(); entropyBridge?.revoke(); globalThis.__pcnxCredentialAttempt = true; report?.().catch(() => {}); };
  Object.defineProperty(globalThis, '__pcnxAuthPhaseEnd', { value: s => { if (s === secret) {auth = false;socketBridge?.endAuth();} } });
  if(sso&&typeof installSocket==='function'){socketBridge=installSocket(sso,{auth:()=>auth,attempted:()=>attempted,valid:()=>{try{return realm.__pcnxBillingRevoked!==true&&realm.__pcnxBilling?.valid()!==false;}catch{return false;}},stop});if(socketBridge&&typeof installEntropy==='function')entropyBridge=installEntropy({bytes:sso.bytes},{auth:()=>auth,attempted:()=>attempted,stop});}
  const credential = e => e.type === 'password' || e.type === 'email' || re.test(e.name || '');
  const unsafe = form => [...(form?.elements || [])].some(credential);
  if (typeof addEventListener === 'function') addEventListener('submit', e => { if (attempted || unsafe(e.target)) { e.preventDefault(); e.stopImmediatePropagation(); stop(); } }, true);
  if (typeof HTMLFormElement !== 'undefined') for (const name of ['submit','requestSubmit']) {
    const original = HTMLFormElement.prototype[name];
    HTMLFormElement.prototype[name] = function(...args) { if (attempted || unsafe(this)) { stop(); return; } return original.apply(this,args); };
  }
  // Script population of a credential field (no input event) is itself an attempted credential use.
  if (typeof HTMLInputElement !== 'undefined') {
    const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (value?.set) Object.defineProperty(HTMLInputElement.prototype, 'value', { ...value, set(v) { if (credential(this) && String(v ?? '') !== '') stop(); return value.set.call(this, v); } });
  }
  if (typeof fetch === 'function') { const f = fetch; globalThis.fetch = function(...a) { return attempted ? Promise.reject(refused()) : f.apply(this, a); }; }
  if (typeof XMLHttpRequest !== 'undefined') { const s = XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.send = function(...a) { if (attempted) throw refused(); return s.apply(this, a); }; }
  if (typeof Navigator !== 'undefined' && Navigator.prototype.sendBeacon) { const b = Navigator.prototype.sendBeacon; Navigator.prototype.sendBeacon = function(...a) { return attempted ? false : b.apply(this, a); }; }
  if (typeof Document !== 'undefined') {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (d?.set) Object.defineProperty(Document.prototype, 'cookie', { ...d, set(v) {
      if (attempted) { stop(); return; }
      if (auth) {
        // The public Login storage probe handles refusal. Never write its cookie or fake a getter.
        if (this === cookieDocument && cookieOrigin === 'https://lasapcpcnx.netsmartcloud.com' && v === 'cookietest=1; SameSite=Strict') throw refused();
        stop(); return;
      }
      return d.set.call(this, v);
    } });
  }
  if (typeof CookieStore !== 'undefined') for (const k of ['set','delete']) {
    const o = CookieStore.prototype[k];
    if (o) CookieStore.prototype[k] = function(...a) { if (auth || attempted) { stop(); return Promise.reject(refused()); } return o.apply(this, a); };
  }
  const wrapped = new Map();
  for (const name of ['WebSocket','WebTransport','RTCPeerConnection','webkitRTCPeerConnection','Worker','SharedWorker']) {
    if(name==='WebSocket'&&socketBridge)continue;
    const C = globalThis[name];
    if (typeof C !== 'function') continue;
    // webkitRTCPeerConnection aliases RTCPeerConnection; reuse one wrapper per constructor.
    const P = wrapped.get(C) || new Proxy(C, { construct(t, a, n) { if (auth || attempted) { stop(); throw refused(); } return Reflect.construct(t, a, n === P ? t : n); } });
    wrapped.set(C, P);
    try { if (C.prototype) Object.defineProperty(C.prototype, 'constructor', { value: P, writable: true, configurable: true }); } catch {}
    try { Object.defineProperty(globalThis, name, { value: P, writable: true, configurable: true }); } catch { try { globalThis[name] = P; } catch {} }
    // If the global still exposes the native constructor, refuse the channel outright for this realm.
    if (globalThis[name] !== P) try { Object.defineProperty(globalThis, name, { get() { stop(); throw refused(); }, configurable: false }); } catch {}
  }
}

export async function installCredentialGuard(context, fail, { jar = [], diagnoseAuthSurface=false, protocolDiagnostic=()=>{} } = {}) {
  const localStatic=billingStatic(context),diagnostic=protocolRecorder(diagnoseAuthSurface,protocolDiagnostic);
  // After any attempt, every later request in the context is refused, whatever its shape.
  let latched = false, closing=false, phase = 'auth', bootstrap, sso, transport;
  const secret = randomUUID(),ssoConfig={binding:'__pcnx_sso_'+randomUUID().replaceAll('-',''),delivery:'__pcnx_sso_reply_'+randomUUID().replaceAll('-',''),token:randomUUID()};
  const block = (reason,d) => { if(latched)return;latched = true;diagnostic.publish(d); bootstrap?.clear();sso?.clear();void transport?.revoke(true).catch(()=>{});fail(reason); };
  // Provenance of cookies the browser may send: the restored jar and server Set-Cookie responses.
  const known = new Set(jar.map(c => c.name + '=' + c.value));
  context.on('response', res => { res.headerValues('set-cookie').then(vs => { for (const v of vs) for (const line of v.split('\n')) { const pair = line.split(';')[0].trim(); if (pair) known.add(pair); } }).catch(() => {}); });
  const cookieKnown = async pair => {
    for (let i = 0; i < 10 && !known.has(pair); i++) await new Promise(r => setTimeout(r, 50));
    if (known.has(pair)) return true;
    // Script-created cookies can never be HttpOnly; a server cookie whose response event lagged can be.
    for (const c of await context.cookies().catch(() => [])) if (c.httpOnly) known.add(c.name + '=' + c.value);
    return known.has(pair);
  };
  bootstrap=bootstrapBoundary(context,{current:()=>!latched&&!closing&&phase==='auth',block,headersAllowed:authRequestAllowed,diagnostic});
  sso=ssoBoundary(context,bootstrap,{current:()=>!latched&&!closing&&phase==='auth',block,headersAllowed:authRequestAllowed,diagnostic});
  await context.exposeBinding('__pcnxCredentialBlocked', () => block('credential_submission'));
  await context.addInitScript({content:"'use strict';("+guardBillingPage.toString()+')('+JSON.stringify({names:CREDENTIAL_NAMES,secret,sso:{...ssoConfig,bytes:sso.entropy()}})+','+installBillingSSOPage.toString()+','+installBillingSSOEntropy.toString()+');'});
  await context.route('**/*', async route => {
    if(closing){await route.abort('blockedbyclient').catch(()=>{});return;}
    const req = route.request();
    let bad = latched,d=diagnostic.scope('auth_request','unknown',phase);
    try {
      if (!bad) {
        const headers = await req.allHeaders();
        if(phase==='auth'){
          const snap={method:req.method(),resourceType:req.resourceType(),url:req.url(),headers,body:req.postData()||''};
          diagnostic.destination(req,snap.url,()=>bootstrap.diagnosticBase());
          d=diagnostic.scope('auth_request',protocolEndpoint(snap.url),phase,req);
          const protocol=await sso.inspect(req,snap,cookieKnown);
          bad=protocol===null?!await authRequestAllowed(snap,cookieKnown,d):!protocol;
          if(!bad&&!latched&&phase==='auth')bootstrap.noteDocument(req,snap);
          if(bad&&!latched)bad=!await bootstrap.allow(req,snap,cookieKnown);
        }else bad=credentialRequest(req)||exportHeadersBlocked(headers);
      }
    } catch { bad = true; }
    // AUTH validation can await cookie provenance; a concurrent refusal must win over local fulfillment.
    if(closing){await route.abort('blockedbyclient').catch(()=>{});return;}
    if(phase==='auth'&&latched)bad=true;
    if (bad) { block(req.method() === 'POST' ? 'credential_post' : 'credential_request',diagnostic.request(req,d)); await route.abort('blockedbyclient').catch(() => {}); }
    else if(phase==='auth'){
      const response=sso.optionalScript(req)||localStatic(req);
      if(response)await route.fulfill(response);else await route.fallback();
    }else await route.fallback();
  });
  return {
    phase: () => phase,
    bindBootstrap: (page,metadata) => {const ok=bootstrap.bind(page,metadata);if(ok)sso.bind(page);return ok;},
    async bindSSO(page,read){if(typeof context.newCDPSession!=='function')return false;transport=await ssoTransport(context,page,ssoConfig,{handle:message=>sso.socket(message),block,current:()=>!latched&&!closing&&phase==='auth',read});return true;},
    beginEnterprise:()=>sso.begin(),
    progress:()=>sso.progress(),
    async close(){closing=true;sso.clear();if(transport){try{await transport.revoke();}finally{await transport.close();}}},
    // Called only after verified private Home of a report pass; never for the auth-only probe.
    async endAuth() {
      if (latched) return false;
      bootstrap.clear();sso.clear();
      phase = 'export';
      await context.addInitScript(s => globalThis.__pcnxAuthPhaseEnd?.(s), secret);
      await Promise.all(context.pages().flatMap(p => p.frames().map(f => f.evaluate(s => globalThis.__pcnxAuthPhaseEnd?.(s), secret).catch(() => {}))));
      return true;
    }
  };
}
