// Fixed pre-provider configuration only. No credential entry, generic JSON permission or page capability.
import {protocolRecorder,NO_PROTOCOL_DIAGNOSTIC} from './billing-protocol-diagnostic.mjs';
const ORIGIN='https://lasapcpcnx.netsmartcloud.com',HOST='lasapcpcnx.netsmartcloud.com',ROOT=ORIGIN+'/avatarnx-services/resources/';
const URLS={init:ROOT+'initUserSession',properties:ROOT+'getClientProperties',connections:ROOT+'getConnectionsListProperties',transfer:ROOT+'getCacheDefinedTransferProperties',version:ORIGIN+'/assets/version.txt'};
const RESPONSE_BYTES={init:65536,properties:1048576,connections:65536},TOKEN_BYTES=16384,RESPONSE_MS=5000;
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const own=(v,k)=>Object.hasOwn(v,k)?v[k]:undefined;
const nativeBindings=new WeakSet();

// Matches the supported Windows desktop Chrome branch of the pinned public DeviceDetector/DeviceInfo.
// Public DeviceDetector uses hardware touch count only for MacIntel tablet detection, not this Win32 branch.
// The public touch flag still comes from documentElement; its required false value is unchanged.
// Unsupported platforms, metadata or a CDP/page UA mismatch grant no bootstrap authority.
export function bootstrapNativeMetadata(browserUA,snapshot){
 if(typeof browserUA!=='string'||browserUA.length>1024||!plain(snapshot)||snapshot.userAgent!==browserUA||snapshot.platform!=='Win32'||!Number.isSafeInteger(snapshot.maxTouchPoints)||snapshot.maxTouchPoints<0||snapshot.touch!==false)return null;
 const versions=[...browserUA.matchAll(/\b(?:Chrome|HeadlessChrome)\/(\d{1,5}(?:\.\d{1,5}){3})\b/g)];
 if(!/Windows NT 10\.0/.test(browserUA)||versions.length!==1||/Android|Mobile|iPad|iPhone|Edg\/|OPR\/|Firefox\//i.test(browserUA))return null;
 if(typeof snapshot.shortZone!=='string'||typeof snapshot.longZone!=='string'||!snapshot.shortZone||!snapshot.longZone||snapshot.shortZone.length>80||snapshot.longZone.length>120||/[;\r\n\0]/.test(snapshot.shortZone+snapshot.longZone)||!Number.isInteger(snapshot.offset)||Math.abs(snapshot.offset)>840)return null;
 const minutes=-snapshot.offset,offset=(minutes<0?'-':'+')+String(Math.floor(Math.abs(minutes)/60)).padStart(2,'0')+String(Math.abs(minutes)%60).padStart(2,'0');
 const result=Object.freeze({userAgent:browserUA,device:'default;Windows;windows-10;Chrome;'+versions[0][1]+';false;false;false',timeOffset:snapshot.shortZone+';'+snapshot.longZone+';'+offset});
 nativeBindings.add(result);return result;
}
export async function captureBootstrapNative(browser,page,read){
 let session;
 try{
  if(page.url()!=='about:blank'||page.mainFrame().parentFrame()!==null)return null;
  session=await read(browser.newBrowserCDPSession());
  const version=await read(session.send('Browser.getVersion'));
  // Owned blank document only; no public script has executed and no page values are subsequently trusted.
  const snapshot=await read(page.evaluate(()=>{
   const d=new Date(),zone=kind=>new Intl.DateTimeFormat('en-us',{timeZoneName:kind}).formatToParts(d).find(v=>v.type==='timeZoneName')?.value;
   return {userAgent:navigator.userAgent,platform:navigator.platform,maxTouchPoints:navigator.maxTouchPoints,touch:'ontouchstart' in document.documentElement,shortZone:zone('short'),longZone:zone('long'),offset:d.getTimezoneOffset()};
  }));
  return bootstrapNativeMetadata(version.userAgent,snapshot);
 }catch{return null;}
 finally{if(session)await read(session.detach());}
}
function deferred(){let resolve;const wait={settled:false,ok:false,promise:new Promise(r=>{resolve=r;})};wait.resolve=v=>{if(wait.settled)return;wait.settled=true;wait.ok=v===true;resolve(wait.ok);};return wait;}
async function within(p,until){const operation=Promise.resolve(p);operation.catch(()=>{});let timer;try{if(Date.now()>=until)throw Error('BOOTSTRAP_BOUND');const value=await Promise.race([operation,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('BOOTSTRAP_BOUND')),Math.max(0,until-Date.now())))]);if(Date.now()>=until)throw Error('BOOTSTRAP_BOUND');return value;}finally{clearTimeout(timer);}}
function serverInfoURL(value){
 if(typeof value!=='string'||value.length>512)return null;
 try{const relative=value.startsWith('/')&&!value.startsWith('//'),u=new URL(value,ORIGIN);if(u.href!==(relative?ORIGIN+value:value)||u.origin!==ORIGIN||u.username||u.password||u.search||u.hash||!/^\/avatarnx-services\/(?:[A-Za-z0-9_-]+\/){0,3}$/.test(u.pathname))return null;return u.href+'getServerInfo';}catch{return null;}
}
function documentURL(value){
 if(typeof value!=='string'||value.length>2048||/[\\%]/.test(value))return null;
 try{const u=new URL(value);if(u.href!==value||u.origin!==ORIGIN||u.username||u.password||u.port||u.search||u.hash||u.pathname.split('/').some(p=>p==='.'||p==='..'))return null;return value;}catch{return null;}
}
export function bootstrapBoundary(context,{current,block,headersAllowed,diagnostic=protocolRecorder()}){
 let closed=false,generation=0,page=null,frame=null,native=null,token=null,connection=null,infoURL=null,versionURL=null,properties=null,serviceBase=null,baseState='unavailable';
 let documentStarted=false,documentFrozen=false,documentAnchor=null,documentPrevious=null,documentURI=null,documentHops=0;
 const used=new Set(),pending=new Map(),tickets=new WeakMap();
 const active=epoch=>!closed&&generation===epoch&&current();
 const refuse=(reason,d)=>{diagnostic.publish(d);clear();try{block(reason);}catch{/* The caller's failure hook cannot leave an unhandled response promise. */}};
 const owned=req=>{try{return page&&page.context()===context&&req.frame()===frame&&frame===page.mainFrame()&&frame.page()===page;}catch{return false;}};
 const clear=()=>{closed=true;generation++;token=connection=infoURL=versionURL=properties=native=documentAnchor=documentPrevious=documentURI=serviceBase=null;baseState='unavailable';documentFrozen=true;for(const wait of pending.values())wait.resolve(false);pending.clear();};
 function freezeDocument(){
  if(documentFrozen)return;documentFrozen=true;
  try{
   let req=documentAnchor,url=ORIGIN+'/',hops=0;
   if(!req||!owned(req)||req.method()!=='GET'||req.resourceType()!=='document'||req.url()!==url||req.redirectedFrom()!==null)throw Error('DOCUMENT_ANCHOR');
   // Playwright routes only the first URL. Its Request redirect links are local browser-transport metadata.
   for(let next=req.redirectedTo();next;next=req.redirectedTo()){
    if(++hops>4||next.redirectedFrom()!==req||!owned(next)||next.method()!=='GET'||next.resourceType()!=='document')throw Error('DOCUMENT_CHAIN');
    const value=documentURL(next.url());if(!value)throw Error('DOCUMENT_URL');req=next;url=value;
   }
   documentURI=url;
  }catch{documentAnchor=documentPrevious=documentURI=null;}
 }
 context.on('close',clear);
 async function waitFor(kind,epoch){const wait=pending.get(kind);if(!wait)return false;if(wait.settled)return wait.ok&&active(epoch);try{return await within(wait.promise,wait.until)===true&&active(epoch);}catch{return false;}}
 async function response(res,ticket){
  const {kind,epoch,wait}=ticket,d=diagnostic.scope('bootstrap_response',ticket.kind,'auth',ticket.request);d.at('response_binding');
  try{
   if(d.bad('inactive',!active(epoch))||d.bad('owner',!owned(res.request()))||d.bad('response_identity',res.request()!==ticket.request)||d.bad('response_url',res.url()!==ticket.url)||d.bad('redirect',res.request().redirectedFrom())||d.bad('redirect',res.request().redirectedTo()))throw Error('RESPONSE_BINDING');
   d.at('response_status');const status=res.status();
   // These configuration responses grant no later Node capability; preserve ordinary app failure handling.
   if(['info','version','transfer'].includes(kind)){if(!Number.isInteger(status)||status<200||status>599||status>=300&&status<400)throw Error('CONFIG_REDIRECT');wait.resolve(status<300);return;}
   if(d.bad('response_status',status!==200)||d.bad('deadline',Date.now()>=wait.until))throw Error('RESPONSE_STATUS');
   if(['init','properties','connections'].includes(kind)){
    d.at('response_headers');const headers=await within(res.allHeaders(),wait.until);if(!active(epoch))throw Error('REVOKED');
    if(d.bad('response_type',!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type']||'')))throw Error('RESPONSE_TYPE');
    const length=headers['content-length'];if(d.bad('response_length',length!==undefined&&(!/^\d{1,8}$/.test(length)||Number(length)>RESPONSE_BYTES[kind])))throw Error('RESPONSE_SIZE');
    // body() buffers the trusted-host response; this is a precheck plus actual-byte cap, not a streaming bound.
    d.at('response_body');const bytes=await within(res.body(),wait.until);if(d.bad('inactive',!active(epoch))||d.bad('deadline',Date.now()>=wait.until)||d.bad('response_bytes',bytes.length>RESPONSE_BYTES[kind]))throw Error('RESPONSE_SIZE');
    d.at('response_parse');const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));if(d.bad('inactive',!active(epoch))||d.bad('deadline',Date.now()>=wait.until)||d.bad('response_shape',!plain(data)))throw Error('RESPONSE_SHAPE');d.at('response_learn');
    if(kind==='init'){
     const value=own(data,'jwtToken');if(d.bad('token_shape',typeof value!=='string'||value.length<1||Buffer.byteLength(value)>TOKEN_BYTES||/[\r\n\0]/.test(value)))throw Error('TOKEN_SHAPE');token=value;
    }else if(kind==='properties'){
     properties=data;
     infoURL=serverInfoURL(own(data,'applicationServicesBaseUrl'));serviceBase=infoURL===null?null:infoURL.slice(0,-'getServerInfo'.length);baseState=serviceBase===null?'invalid':'available';
     const version=own(data,'applicationVersionFileURL');versionURL=version===undefined||version===URLS.version||version==='/assets/version.txt'?URLS.version:null;
    }else{
     const keys=Object.keys(data),value=keys.length===1?data[keys[0]]:null;
     connection=typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=2048&&!/[\r\n\0]/.test(value)&&!value.startsWith('%CUSTOM%')?value:null;
    }
   }
   d.at('response_publish');if(d.bad('inactive',!active(epoch))||d.bad('deadline',Date.now()>=wait.until))throw Error('REVOKED');wait.resolve(true);
  }catch{wait.resolve(false);if(active(epoch))refuse(kind==='info'||kind==='version'?'credential_request':'credential_post',d);}
 }
 context.on('response',res=>{try{const ticket=tickets.get(res.request());if(ticket&&!ticket.seen){ticket.seen=true;void response(res,ticket).catch(()=>{if(active(ticket.epoch))refuse('credential_post');});}}catch{if(!closed)refuse('credential_request');}});
 context.on('requestfailed',req=>{const ticket=tickets.get(req);if(ticket&&active(ticket.epoch)){if(['info','version','transfer'].includes(ticket.kind)&&owned(req)&&!req.redirectedFrom()&&!req.redirectedTo()){ticket.wait.resolve(false);return;}refuse(ticket.kind==='info'||ticket.kind==='version'?'credential_request':'credential_post');}});
 return {
  clear,
  // Immutable base is derived by the existing validator from the one owned properties response.
  async ssoBase(){const epoch=generation;return await waitFor('properties',epoch)&&active(epoch)?serviceBase:null;},
  diagnosticBase(){return {state:baseState,base:serviceBase};},
  // Node-only SSO consumer. These values never enter diagnostics or a page capability.
  async session(){const epoch=generation;if(!await waitFor('init',epoch)||!await waitFor('properties',epoch)||!await waitFor('connections',epoch)||!active(epoch)||!native||!connection)return null;freezeDocument();return {native,token,connection,properties,documentURI};},
  owns:owned,
  async ssoHeaders(req,snap,cookieKnown,expectedToken,expectedGuid,d=NO_PROTOCOL_DIAGNOSTIC){
   d.at('request_owner');const epoch=generation;if(d.bad('inactive',!active(epoch))||d.bad('native_unavailable',!native)||d.bad('owner',!owned(req)))return false;freezeDocument();
   d.at('request_headers');const h=snap.headers;if(d.bad('header_shape',!plain(h))||d.bad('header_count',Object.keys(h).length>64)||d.bad('header_credentials',h['access-control-allow-credentials']!=='true')||d.bad('header_guid',h['avatarnx-guid']!==expectedGuid)||d.bad('header_content_type',h['content-type']!=='application/json')||d.bad('header_cache_control',h['cache-control']!=='no-cache')||d.bad('header_pragma',h.pragma!=='no-cache')||d.bad('header_user_agent',h['user-agent']!==native.userAgent)||d.bad('header_referer',h.referer!==ORIGIN+'/'&&h.referer!==documentURI)||d.bad('header_origin',snap.method==='POST'&&h.origin!==ORIGIN)||d.bad('header_authorization',h.authorization!==expectedToken))return false;
   const headers={};let total=0;for(const [k,v]of Object.entries(h)){if(d.bad('header_value',typeof v!=='string')||d.bad('header_name',k!==k.toLowerCase())||d.bad('header_size',v.length>16384)||d.bad('header_size',(total+=k.length+v.length)>32768))return false;if(!['access-control-allow-credentials','avatarnx-guid','content-type','authorization'].includes(k))headers[k]=v;}
   return await headersAllowed({...snap,method:'GET',headers,body:''},cookieKnown,d)&&d.ck('inactive',active(epoch));
  },
  bind(boundPage,metadata){
   if(closed||page||!nativeBindings.has(metadata)||boundPage.context()!==context||boundPage.url()!=='about:blank'||boundPage.mainFrame().parentFrame()!==null)return false;
   page=boundPage;frame=page.mainFrame();native=metadata;page.on('close',clear);return true;
  },
  // Called only after the original AUTH classifier accepts this exact request and its latch is rechecked.
  // redirectedFrom/To are browser transport identities, not mutable document/history/referrer values.
  // One initial root chain, at most four HTTP redirects. Values stay in Node memory and grant no URL permission.
  noteDocument(req,snap){
   if(!active(generation)||!native||!owned(req)||documentFrozen||snap.method!=='GET'||snap.resourceType!=='document')return false;
   try{
    const url=documentURL(snap.url),from=req.redirectedFrom();
    if(!documentStarted){documentStarted=true;if(url===ORIGIN+'/'&&from===null){documentAnchor=documentPrevious=req;documentURI=url;return true;}}
    else if(documentPrevious&&from===documentPrevious&&documentPrevious.redirectedTo()===req&&url&&documentHops<4){documentPrevious=req;documentURI=url;documentHops++;return true;}
   }catch{documentStarted=true;}
   documentAnchor=documentPrevious=documentURI=null;return false;
  },
  async allow(req,snap,cookieKnown){
   const epoch=generation;
   if(!active(epoch)||!native||!owned(req)||snap.resourceType!=='xhr'||typeof snap.body!=='string')return false;
   freezeDocument();
   let kind=Object.keys(URLS).find(k=>snap.url===URLS[k]);
   if(!kind&&snap.method==='GET'&&typeof snap.url==='string'&&snap.url.startsWith(ORIGIN+'/avatarnx-services/')&&snap.url.endsWith('/getServerInfo'))kind='info';
   const d=diagnostic.scope('bootstrap_request',kind||'unknown','auth',kind?req:null);d.at('request_phase');
   if(d.bad('endpoint',!kind)||d.bad('method',snap.method!==(['info','version'].includes(kind)?'GET':'POST'))||d.bad('duplicate',used.has(kind)))return false;
   // Reservation is synchronous, before cookie or response awaits. A duplicate cannot mint another capability.
   used.add(kind);const wait=deferred();wait.until=Date.now()+RESPONSE_MS;pending.set(kind,wait);
   if(kind!=='init'&&!await waitFor('init',epoch))return false;
   if(['connections','info','version'].includes(kind)&&!await waitFor('properties',epoch))return false;
   if(kind==='transfer'&&!await waitFor('connections',epoch))return false;
   if(!active(epoch))return false;
   if(kind==='info'&&snap.url!==infoURL||kind==='version'&&snap.url!==versionURL)return false;
   const expected=kind==='init'?{userDeviceInfo:native.device}:kind==='properties'||kind==='connections'?{url:HOST}:kind==='transfer'&&connection?{conn:connection,url:HOST,timeOffset:native.timeOffset}:null;
   d.at('request_body');if(d.bad('entry',kind==='transfer'&&!connection)||d.body(snap.body,(['info','version'].includes(kind)?'':JSON.stringify(expected))))return false;
   const headers=snap.headers;if(!plain(headers)||Object.keys(headers).length>64)return false;
   if(headers['access-control-allow-credentials']!=='true'||headers['avatarnx-guid']!=='NONE'||headers['content-type']!=='application/json'||headers['cache-control']!=='no-cache'||headers.pragma!=='no-cache'||headers['user-agent']!==native.userAgent||(headers.referer!==ORIGIN+'/'&&headers.referer!==documentURI)||snap.method==='POST'&&headers.origin!==ORIGIN)return false;
   if(kind==='init'?Object.hasOwn(headers,'authorization'):headers.authorization!==token)return false;
   const browserHeaders={};let total=0;
   for(const [name,value]of Object.entries(headers)){
    if(typeof value!=='string'||name!==name.toLowerCase()||value.length>16384||(total+=name.length+value.length)>32768)return false;
    if(!['access-control-allow-credentials','avatarnx-guid','content-type','authorization'].includes(name))browserHeaders[name]=value;
   }
   if(!await headersAllowed({...snap,method:'GET',headers:browserHeaders,body:''},cookieKnown)||!active(epoch))return false;
   tickets.set(req,{request:req,url:snap.url,kind,epoch,wait,seen:false});return true;
  }
 };
}
