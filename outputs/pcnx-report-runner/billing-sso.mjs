// Normal Netsmart SSO is an exact, response-bound protocol, not a credential-name exception.
// All server credentials, OAuth values, session identifiers and frames remain transient in this closure.
import {randomUUID} from 'node:crypto';
import {makeBillingPKCE} from './billing-sso-entropy.mjs';
import {protocolRecorder,NO_PROTOCOL_DIAGNOSTIC} from './billing-protocol-diagnostic.mjs';
const ORIGIN='https://lasapcpcnx.netsmartcloud.com',HOST='lasapcpcnx.netsmartcloud.com',CALLBACK=ORIGIN+'/assets/silent-refresh.html';
const IDP=['https://auth.netsmartcloud.com','https://login.microsoftonline.com'],SCOPE='openid profile email',MS=5000;
const PATHS={config:'getNIAMConfig',users:'getNIAMUserList',guid:'generateHomeViewSessionID',login:'initHomeViewSession',additional:'getAdditionalProperties',post:'initSessionPost',views:'getAssociatedViews',home:'getHomeViewDataAndLayout',homeData:'getHomeViewData',perceptive:'clientdashboard/getPerceptiveURL'};
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const text=(v,max=16384)=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=max&&!/[\r\n\0]/.test(v);
const own=(v,k)=>plain(v)&&Object.hasOwn(v,k)?v[k]:undefined;
const json=v=>JSON.stringify(v),form=v=>Object.entries(v).map(([k,x])=>encodeURIComponent(k)+'='+encodeURIComponent(x)).join('&');
const endpoint=value=>{try{const u=new URL(value);return text(value,2048)&&IDP.includes(u.origin)&&u.href===value&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash?value:null;}catch{return null;}};
const deferred=()=>{let resolve;const p={done:false,ok:false,promise:new Promise(r=>resolve=r),until:Date.now()+MS};p.resolve=v=>{if(p.done)return;p.done=true;p.ok=v===true;resolve(p.ok);};return p;};
async function bounded(p,until,d=NO_PROTOCOL_DIAGNOSTIC){let timer;const promise=Promise.resolve(p);promise.catch(()=>{});try{if(d.bad('deadline',Date.now()>=until))throw Error('SSO_BOUND');const value=await Promise.race([promise,new Promise((_,reject)=>timer=setTimeout(()=>{d.bad('deadline',true);reject(Error('SSO_BOUND'));},Math.max(0,until-Date.now())))]);if(d.bad('deadline',Date.now()>=until))throw Error('SSO_BOUND');return value;}finally{clearTimeout(timer);}}
export function ssoBoundary(context,bootstrap,{current,block,headersAllowed,diagnostic=protocolRecorder()}) {
 let dead=false,epoch=0,session=null,page=null,frame=null,config=null,discovery=null,tokens=null,entry=null,guid=null,jwt=null,user=null;
 let popup=null,authorizeRequest=null,code=null,socket=null,lastSequence=0,progress=false,progressUntil=0,usersResponseSeen=false;
 const pending=new Map(),tickets=new WeakMap(),used=new Set(),acks=new Map(),sentControls=new Set(),pings=new Map();let pingCount=0;
 const {bytes,verifier,challenge}=makeBillingPKCE();
 const active=e=>!dead&&e===epoch&&current();
 const clear=()=>{if(dead)return;dead=true;epoch++;for(const p of pending.values())p.resolve(false);pending.clear();acks.clear();sentControls.clear();pings.clear();session=config=discovery=tokens=entry=guid=jwt=user=socket=code=authorizeRequest=null;};
 const fail=d=>{if(dead||!current())return;diagnostic.publish(d);clear();try{block('credential_post');}catch{}};
 const main=req=>{try{return page&&page.context()===context&&req.frame()===frame&&frame===page.mainFrame()&&frame.page()===page;}catch{return false;}};
 async function wait(kind,e){const p=pending.get(kind);if(!p)return false;try{return (p.done?p.ok:await bounded(p.promise,p.until))&&active(e);}catch{return false;}}
 async function setup(e,d){if(session)return d.ck('inactive',active(e));d.at('request_wait');session=await bootstrap.session();if(d.bad('inactive',!active(e))||d.bad('config_phase',!session))return false;jwt=session.token;const p=session.properties;if(d.bad('response_shape',!plain(p))||d.bad('config_override',own(p,'login.niam.override.enabled')==='true')||d.bad('config_provider',(own(p,'login.niam.providerId')??'angular-oauth2-oidc')!=='angular-oauth2-oidc'))return false;return true;}
 function claim(req,kind,url,e){const p=deferred();pending.set(kind,p);tickets.set(req,{request:req,kind,url,epoch:e,wait:p,seen:false});return p;}
 function parseConfig(data,d){
  const result=own(data,'result'),key=own(result,'radplus.niam.loginRedirectKey'),raw=own(result,'radplus.niam.loginRedirectURL');
  if(d.bad('response_key',!text(key))||d.bad('response_redirect_url',!text(raw,8192)))throw Error('SSO_CONFIG');
  const u=new URL(raw),base=raw.substring(0,raw.split('/',5).join('/').length),client=u.searchParams.get('client_id'),nonce=u.searchParams.get('nonce');
  if(d.bad('issuer',!endpoint(base))||d.bad('client_shape',!text(client,1024))||d.bad('nonce_shape',!text(nonce,4096))||d.bad('url_credentials',u.username)||d.bad('url_credentials',u.password)||d.bad('url_shape',u.port)||d.bad('url_shape',u.hash)||d.bad('url_shape',new Set(u.searchParams.keys()).size!==[...u.searchParams.keys()].length))throw Error('SSO_CONFIG');
  const custom={},sso=(own(session.properties,'login.niam.ssoEnabled')??'true')==='true',prompt=u.searchParams.get('prompt'),hint=u.searchParams.get('login_hint');
  if(sso){if(prompt)custom.prompt=prompt;if(hint)custom.login_hint=hint;}else{custom.max_age=0;custom.prompt='login';custom.login_hint=hint||'enter user ID';}
  if(d.bad('custom_parameters',Object.values(custom).some(v=>typeof v==='string'&&!text(v,4096))))throw Error('SSO_CONFIG');
  config={key,base,client,nonce,custom,discovery:base.replace(/\/$/,'')+'/.well-known/openid-configuration'};
 }
 function learn(kind,data,d){
  if(kind==='config')parseConfig(data,d);
  else if(kind==='discovery'){
   const authorization=endpoint(own(data,'authorization_endpoint')),token=endpoint(own(data,'token_endpoint')),keys=endpoint(own(data,'jwks_uri'));
   if(d.bad('url_shape',!authorization)||d.bad('url_shape',!token)||d.bad('url_shape',!keys)||d.bad('issuer',own(data,'issuer')!==config.base))throw Error('SSO_DISCOVERY');discovery={authorization,token,keys};
  }else if(kind==='token'){
   const access=own(data,'access_token'),id=own(data,'id_token');if(d.bad('token_shape',!text(access))||d.bad('token_shape',!text(id)))throw Error('SSO_TOKEN');tokens={access,id};
  }else if(kind==='users'){
   const list=own(own(data,'result'),'userList');if(d.bad('users_status',own(data,'status')!==0)||d.bad('users_shape',!Array.isArray(list))||d.bad('users_shape',list.length<1)||d.bad('users_shape',list.length>64))throw Error('SSO_USERS');
   // Public unlocked displayNIAM auto-selects only a total singleton; multiple entries require user selection.
   if(d.bad('user_selection',list.length!==1))throw Error('SSO_SELECTION');
   const value=list[0];if(d.bad('credential_shape',!plain(value))||d.bad('credential_shape',!text(value.sysCode,1024))||d.bad('credential_shape',!text(value.userId,1024))||d.bad('credential_shape',!text(value.password,16384)))throw Error('SSO_CREDENTIAL');entry={sysCode:value.sysCode,userId:value.userId,password:value.password};
  }else if(kind==='guid'){
   const value=own(data,'id');if(d.bad('guid_shape',!text(value,1024))||d.bad('guid_shape',/[/?#\\%]/.test(value))||d.bad('guid_shape',value==='.')||d.bad('guid_shape',value==='..'))throw Error('SSO_GUID');guid=value;
  }else if(kind==='login'){
   const token=own(own(data,'jwtResponse'),'jwtToken'),id=own(data,'user');if(d.bad('login_state',own(data,'loggedIn')!==true)||d.bad('token_shape',!text(token))||d.bad('login_user',!text(id,1024))||d.bad('login_system',own(data,'sysCode')!==entry.sysCode))throw Error('SSO_LOGIN');jwt=token;user=id;entry=null;
  }
 }
 async function response(res,ticket){
  const e=ticket.epoch,p=ticket.wait,kind=ticket.kind,d=diagnostic.scope('sso_response',kind,'auth',ticket.request);d.at('response_binding');
  try{
   if(d.bad('inactive',!active(e))||d.bad('response_identity',res.request()!==ticket.request)||d.bad('response_url',res.url()!==ticket.url)||d.bad('redirect',res.request().redirectedFrom())||d.bad('redirect',res.request().redirectedTo()))throw Error('SSO_RESPONSE');
   if(['additional','post','views','home','homeData','perceptive'].includes(kind)){const status=res.status();if(!Number.isInteger(status)||status<200||status>599||status>=300&&status<400)throw Error('SSO_REDIRECT');p.resolve(status<300);return;}
   d.at('response_status');if(d.bad('response_status',res.status()!==200)||d.bad('deadline',Date.now()>=p.until))throw Error('SSO_RESPONSE');if(kind==='users')usersResponseSeen=true;
   if(['config','discovery','token','users','guid','login'].includes(kind)){
    d.at('response_headers');const cap=['users','login'].includes(kind)?1048576:65536,h=await bounded(res.allHeaders(),p.until,d);
    if(d.bad('inactive',!active(e))||d.bad('response_type',!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type']||'')))throw Error('SSO_RESPONSE');
    if(d.bad('response_length',h['content-length']!==undefined&&(!/^\d{1,8}$/.test(h['content-length'])||Number(h['content-length'])>cap)))throw Error('SSO_SIZE');
    d.at('response_body');const b=await bounded(res.body(),p.until,d);if(d.bad('inactive',!active(e))||d.bad('deadline',Date.now()>=p.until)||d.bad('response_bytes',b.length>cap))throw Error('SSO_SIZE');
    d.at('response_parse');const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));if(d.bad('response_shape',!plain(data))||d.bad('inactive',!active(e))||d.bad('deadline',Date.now()>=p.until))throw Error('SSO_RESPONSE');d.at('response_learn');learn(kind,data,d);
   }
   d.at('response_publish');if(d.bad('inactive',!active(e))||d.bad('deadline',Date.now()>=p.until))throw Error('SSO_REVOKED');p.resolve(true);
  }catch{p.resolve(false);if(active(e))fail(d);}
 }
 async function callback(res,d){
  d.at('callback_binding');
  const e=epoch,req=res.request();if(!authorizeRequest||!popup||req.frame()!==popup.mainFrame()||req.resourceType()!=='document')return;
  let link=req,n=0;while(link&&link!==authorizeRequest&&n++<16)link=link.redirectedFrom();if(link!==authorizeRequest)return;
  const origin=new URL(req.url()).origin;if(!IDP.includes(origin)||![302,303,307,308].includes(res.status()))return;
  d.at('callback_headers');const until=Date.now()+MS,h=await bounded(res.allHeaders(),until,d);if(!active(e)||typeof h.location!=='string')return;
  d.at('callback_parse');const u=new URL(h.location,req.url());if(u.origin+u.pathname!==CALLBACK||u.username||u.password||u.port)return;
  if(d.bad('callback_fields',u.search&&u.hash))throw Error('SSO_CALLBACK');const values=new URLSearchParams(u.search||u.hash.slice(1)),keys=[...values.keys()];
  if(d.bad('callback_fields',keys.length<2)||d.bad('callback_fields',keys.length>3)||d.bad('callback_fields',new Set(keys).size!==keys.length)||d.bad('callback_fields',keys.some(k=>!['code','state','session_state'].includes(k)))||d.bad('callback_state',values.get('state')!==config.nonce)||d.bad('callback_code',!text(values.get('code'))))throw Error('SSO_CALLBACK');
  d.at('callback_publish');if(d.bad('callback_reuse',code!==null))throw Error('SSO_CALLBACK_REUSE');code=values.get('code');pending.get('callback')?.resolve(true);
 }
 context.on('response',res=>{try{const request=res.request(),t=tickets.get(request);if(t&&!t.seen){t.seen=true;void response(res,t).catch(fail);}else if(authorizeRequest){const d=diagnostic.scope('sso_callback','callback','auth',request);void callback(res,d).catch(()=>fail(d));}}catch{if(!dead)fail();}});
 context.on('requestfailed',req=>{const t=tickets.get(req);if(t&&!dead){if(['additional','post','views','home','homeData','perceptive'].includes(t.kind)&&main(req)&&!req.redirectedFrom()&&!req.redirectedTo())t.wait.resolve(false);else{const d=diagnostic.scope('sso_response',t.kind,'auth',t.request);d.at('request_failed');fail(d);}}});context.on('close',clear);
 return {
  clear,entropy:()=>Array.from(bytes),progress:()=>progress&&!dead&&Date.now()<progressUntil?(used.has('login')?'logging_in':usersResponseSeen?'transition':'enterprise'):null,
  bind(p){if(page||dead||p.context()!==context||p.url()!=='about:blank')return false;page=p;frame=p.mainFrame();page.on('close',clear);return true;},
  begin(){if(!dead){progress=true;progressUntil=Date.now()+10000;}},
  optionalScript(req){
   if(dead||!pending.get('login')?.ok||!main(req)||req.method()!=='GET'||req.resourceType()!=='script')return null;
   const accounts=[['gainsight.account.integration','AP-L7MQPWXNSMUO-2-4'],['gainsight.account.testing','AP-L7MQPWXNSMUO-2-2'],['gainsight.account.production','AP-L7MQPWXNSMUO-2']].map(([k,d])=>own(session.properties,k)??d);
   if(!accounts.some(v=>typeof v==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(v)&&req.url()==='https://web-sdk.aptrinsic.com/api/aptrinsic.js?a='+v))return null;
   // The public inline loader already supplies the optional queue; no SDK or identity telemetry leaves Chrome.
   return {status:200,contentType:'application/javascript; charset=utf-8',headers:{'cache-control':'no-store','x-content-type-options':'nosniff'},body:''};
  },
  async inspect(req,snap,cookieKnown){
   const e=epoch;if(!active(e))return null;
   let url;try{url=new URL(snap.url);}catch{return false;}
   if(IDP.includes(url.origin)){if(!config&&pending.has('config')&&!await wait('config',e))return false;if(!discovery&&pending.has('discovery')&&!await wait('discovery',e))return false;}
   // A public operation suffix selects only a bounded wait, never URL authority.
   const serviceKind=url.origin===ORIGIN?Object.keys(PATHS).find(k=>url.pathname.endsWith('/'+PATHS[k])):null;
   const serviceBase=serviceKind?await bootstrap.ssoBase():null;if(serviceKind&&!active(e))return false;
   let kind=serviceBase&&serviceKind&&snap.url===serviceBase+PATHS[serviceKind]?serviceKind:null;
   if(!kind&&config&&snap.url===config.discovery)kind='discovery';
   if(!kind&&discovery&&snap.url===discovery.token)kind='token';
   if(!kind&&discovery&&snap.url.split('?')[0]===discovery.authorization)kind='authorize';
   if(!kind)return null;
   const d=diagnostic.scope('sso_request',kind,'auth',req);d.at('request_phase');
   if(kind==='authorize'){
    if(d.bad('duplicate',used.has(kind))||d.bad('method',snap.method!=='GET')||d.bad('resource_type',snap.resourceType!=='document')||d.bad('empty_body',snap.body)||d.bad('wait_discovery',!await wait('discovery',e)))return false;
    d.at('request_owner');const p=req.frame().page();if(d.bad('owner',p===page)||d.bad('owner',p.context()!==context)||d.bad('owner',req.frame()!==p.mainFrame())||d.bad('owner',await p.opener()!==page)||d.bad('inactive',!active(e)))return false;
    const fields={response_type:'code',client_id:config.client,state:config.nonce,redirect_uri:CALLBACK,scope:SCOPE,code_challenge:challenge,code_challenge_method:'S256',nonce:config.nonce,display:'popup',...config.custom};
    d.at('request_headers');if(d.bad('url_shape',snap.url!==discovery.authorization+'?'+form(fields))||d.bad('header_value',!await headersAllowed(snap,cookieKnown,d))||d.bad('inactive',!active(e)))return false;
    used.add(kind);popup=p;authorizeRequest=req;pending.set('callback',deferred());return true;
   }
   if(d.bad('owner',!main(req))||d.bad('resource_type',snap.resourceType!=='xhr')||d.bad('duplicate',used.has(kind)))return false;
   used.add(kind);if(d.bad('setup',!await setup(e,d)))return false;
   if(kind==='discovery'){
    d.at('request_wait');if(d.bad('wait_config',!await wait('config',e))||d.bad('method',snap.method!=='GET')||d.bad('empty_body',snap.body)||d.bad('header_value',!await headersAllowed(snap,cookieKnown,d))||d.bad('inactive',!active(e)))return false;claim(req,kind,snap.url,e);return true;
   }
   d.at('request_phase');if(d.bad('method',snap.method!=='POST'))return false;
   if(kind==='token'){
    if(d.bad('wait_discovery',!discovery)||d.bad('inactive',!active(e)))return false;if(!code){d.at('request_wait');const p=pending.get('callback');if(d.bad('pending_callback',!p)||d.bad('wait_callback',!await bounded(p.promise,Date.now()+MS,d))||d.bad('inactive',!active(e))||d.bad('callback_code',!code))return false;}
    const expected={grant_type:'authorization_code',code,redirect_uri:CALLBACK,code_verifier:verifier,client_id:config.client,...config.custom};
    d.at('request_body');if(d.bad('body_exact',snap.body!==form(expected))||d.bad('header_content_type',snap.headers['content-type']!=='application/x-www-form-urlencoded')||d.bad('header_authorization',Object.hasOwn(snap.headers,'authorization')))return false;
    const headers={...snap.headers};delete headers['content-type'];d.at('request_headers');if(d.bad('header_value',!await headersAllowed({...snap,method:'GET',body:'',headers},cookieKnown,d))||d.bad('inactive',!active(e)))return false;
    claim(req,kind,snap.url,e);return true;
   }
   let expected,headerGuid='NONE';
   if(kind==='config')expected={statelessGuid:'',conn:session.connection,url:HOST,state:'Login'};
   else if(kind==='users'){
    d.at('request_wait');if(d.bad('wait_token',!await wait('token',e)))return false;expected={statelessGuid:'',conn:session.connection,url:HOST,authCode:'',key:config.key,state:'Login',jsonData:json({scope:SCOPE,id_token:tokens.id,access_token:tokens.access})};
   }else if(kind==='guid'){
    d.at('request_wait');if(d.bad('wait_users',!await wait('users',e)))return false;expected={prefix:'PREFIX'};
   }else if(kind==='login'){
    d.at('request_wait');if(d.bad('wait_guid',!await wait('guid',e))||d.bad('socket',!socket)||d.bad('entry',!entry))return false;headerGuid=guid;expected={homeViewGuid:guid,sysCode:entry.sysCode,uid:entry.userId,pw:entry.password,connection:session.connection,timeOffset:session.native.timeOffset,url:HOST,isNIAM:true,debugMode:false,userDeviceInfo:session.native.device};
   }else{
    d.at('request_wait');if(d.bad('wait_login',!await wait('login',e)))return false;headerGuid=guid;
    expected=kind==='post'?{homeViewGuid:guid,isEmbedded:false}:kind==='views'?{statelessGuid:guid,userID:user,associatedViewsPoolSize:own(session.properties,'associatedViewsPoolSize')??'5',associatedViewsAsyncSupport:own(session.properties,'associatedViewsAsyncSupport')??'true'}:{statelessGuid:guid};
   }
   d.at('request_body');if(d.body(snap.body,json(expected))||d.bad('header_value',!await bootstrap.ssoHeaders(req,snap,cookieKnown,jwt,headerGuid,d))||d.bad('inactive',!active(e)))return false;
   claim(req,kind,snap.url,e);if(kind==='config')progressUntil=Date.now()+120000;return true;
  },
  async socket(message){
   const e=epoch;if(!active(e)||!plain(message)||message.seq!==lastSequence+1||message.id!==1)return false;lastSequence=message.seq;
   const {op}=message,keys=Object.keys(message).sort().join(',');
   if(keys!==(op==='socket_open'?'id,op,protocols_empty,seq,token,url':op==='socket_close'?'id,op,seq,token':'data,id,op,seq,token'))return false;
   if(op==='socket_open'){
    if(socket||message.protocols_empty!==true||!await wait('guid',e)||!active(e))return false;
    const base=own(session.properties,'applicationWebSocketBaseUrl');if(typeof base!=='string')return false;
    const expected=base+'avatarnx-services/datagrid/'+guid;let u;try{u=new URL(expected);}catch{return false;}
    if(u.protocol!=='wss:'||u.hostname!==HOST||u.port||u.username||u.password||u.search||u.hash||u.href!==expected||message.url!==expected)return false;
    socket={url:expected};return true;
   }
   if(!socket)return false;
   if(op==='socket_close'){socket=null;pings.clear();acks.clear();sentControls.clear();return true;}
   if(typeof message.data!=='string'||Buffer.byteLength(message.data)>65536)return false;
   if(op==='socket_receive'){
    if(message.data==='')return true;let v;try{v=JSON.parse(message.data);}catch{return false;}
    if(!plain(v)||json(v)!==message.data||v.toId!==guid||!text(v.trackingId,1024))return false;
    // UI_REQUEST publishes arbitrary application actions; it is never a pre-Home control permission.
    if(v.type==='SERVER_ACK'){
     const p=pings.get(v.trackingId);if(!p)return sentControls.delete(v.trackingId);
     pings.delete(v.trackingId);
     if(p.until<Date.now()||Object.keys(v).some(k=>!['sourceName','trackingId','mode','toId','fromId','type','action','status','params','requestReceipt'].includes(k))||Object.entries(v).some(([k,x])=>k==='params'?(!Array.isArray(x)||x.length!==0):k==='requestReceipt'?x!==true&&x!==false:!text(x,1024)))return false;
     return {approved:true,data:json({...v,trackingId:p.original})};
    }
    // Public processUIRequestTestEvent only deduplicates and sends a fixed receipt; it does not publish the event.
    if(v.type!=='UI_REQUEST_TEST'||!text(v.fromId,1024)||![true,1].includes(v.requestReceipt)||acks.size>=64)return false;
    acks.set(json({sourceName:'UI',trackingId:v.trackingId,mode:'ASYNC',toId:v.fromId,fromId:v.toId,type:'UI_ACK',action:'UI_ACK',status:'0',params:[],requestReceipt:true}),v.trackingId);return true;
   }
   if(op==='socket_send'){
    if(message.data==='')return true;
    if(acks.has(message.data)){sentControls.add(acks.get(message.data));acks.delete(message.data);return true;}
    let v;try{v=JSON.parse(message.data);}catch{return false;}
    if(!plain(v)||!text(v.trackingId,128)||pingCount>=16||!await wait('login',e))return false;
    const expected={sourceName:'UI',trackingId:v.trackingId,mode:'ASYNC',toId:guid,fromId:guid,type:'SERVER_REQUEST',action:'PING',status:'0',params:['PING'],requestReceipt:true};
    if(message.data!==json(expected))return false;
    const id=randomUUID();pingCount++;pings.set(id,{original:v.trackingId,until:Date.now()+120000});
    return {approved:true,data:json({...expected,trackingId:id})};
   }
   return false;
  }
 };
}
