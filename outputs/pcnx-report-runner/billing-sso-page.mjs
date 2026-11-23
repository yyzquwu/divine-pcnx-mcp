// Serialized inside the credential guard's single init script, before public application code.
// Native handles and the binding token never become properties of a public socket or event.
export function installBillingSSOPage(config,control) {
 'use strict';
 const {binding,delivery,token}=config,{auth,attempted,valid,stop}=control;
 const G=globalThis,Native=G.WebSocket,Target=G.EventTarget,EventC=G.Event,MessageC=G.MessageEvent,CloseC=G.CloseEvent;
 const apply=Reflect.apply,construct=Reflect.construct,define=Object.defineProperty,create=Object.create,stringify=JSON.stringify,microtask=queueMicrotask;
 const add=Target?.prototype.addEventListener,dispatch=Target?.prototype.dispatchEvent,send=Native?.prototype.send,close=Native?.prototype.close;
 const wm=new WeakMap(),get=WeakMap.prototype.get,set=WeakMap.prototype.set,live=new Set(),setAdd=Set.prototype.add,setDelete=Set.prototype.delete,forEach=Set.prototype.forEach;
 const push=Array.prototype.push,shift=Array.prototype.shift,pending=new Map(),mapGet=Map.prototype.get,mapSet=Map.prototype.set,mapDelete=Map.prototype.delete,mapClear=Map.prototype.clear;
 if(typeof Native!=='function'||typeof Target!=='function'||typeof G[binding]!=='function')return null;
 const descriptor=Object.getOwnPropertyDescriptor,dataGet=descriptor(MessageC.prototype,'data').get,cleanGet=descriptor(CloseC.prototype,'wasClean').get;
 const nativeGet=Object.fromEntries(['protocol','extensions','bufferedAmount','binaryType'].map(k=>[k,descriptor(Native.prototype,k)]));
 const call=G[binding],refused=()=>new DOMException('Refused during isolated billing sign-in','SecurityError');
 let dead=false,next=0,sequence=0;
 if(typeof Native!=='function'||typeof Target!=='function'||typeof call!=='function')return null;
 const state=o=>{const s=apply(get,wm,[o]);if(!s)throw new TypeError('Illegal invocation');return s;};
 const lifetime=()=>{try{return typeof valid!=='function'||valid()===true;}catch{return false;}};
 const usable=s=>{if(!lifetime()){revoke();return false;}return !dead&&!attempted()&&!s.closed;};
 const notify=(op,s,extra,ok)=>{
  if(!usable(s))return;
  const seq=++sequence,msg=create(null);msg.token=token;msg.op=op;msg.id=s.id;msg.seq=seq;
  for(const k of ['url','data'])if(typeof extra[k]==='string')msg[k]=extra[k];
  if(op==='socket_open')msg.protocols_empty=true;
  apply(mapSet,pending,[seq,{s,ok}]);
  try{apply(call,G,[stringify(msg)]);}catch{apply(mapDelete,pending,[seq]);deny();}
 };
 const emit=(s,e)=>{try{apply(dispatch,s.facade,[e]);}catch{/* DOM listeners do not grant network authority. */}};
 const finish=s=>{if(s.closed)return;s.closed=true;s.ready=3;s.queue.length=0;s.queued=0;apply(setDelete,live,[s]);if(s.native)try{apply(close,s.native,[1000]);}catch{};};
 const revoke=()=>{if(dead)return;dead=true;apply(mapClear,pending,[]);apply(forEach,live,[finish]);};
 const deny=()=>{revoke();stop();};
 const drain=s=>{
  if(!usable(s)||s.sending||!s.queue.length)return;
  const data=s.queue[0];s.sending=true;
  const forward=normalized=>{if(!usable(s)||s.ready!==1)return;try{apply(send,s.native,[typeof normalized==='string'?normalized:data]);}catch{deny();return;}apply(shift,s.queue,[]);s.queued-=data.length;s.sending=false;drain(s);};
  if(auth())notify('socket_send',s,{data},forward);else forward();
 };
 const open=s=>{
  if(!usable(s))return;
  try{
   s.native=construct(Native,s.protocols.length?[s.url,s.protocols]:[s.url]);
   apply(add,s.native,['open',()=>{if(!usable(s))return;s.ready=1;emit(s,new EventC('open'));}]);
   apply(add,s.native,['error',()=>{if(usable(s))emit(s,new EventC('error'));}]);
   apply(add,s.native,['close',e=>{if(s.closeEmitted||dead)return;s.closeEmitted=true;const clean=apply(cleanGet,e,[])===true;finish(s);emit(s,new CloseC('close',{code:1000,reason:'',wasClean:clean}));}]);
   apply(add,s.native,['message',e=>{
    if(!usable(s))return;
    const data=apply(dataGet,e,[]);
    if(auth()){
     if(typeof data!=='string'||data.length>65536||++s.receiving>16){deny();return;}
     notify('socket_receive',s,{data},normalized=>{s.receiving--;emit(s,new MessageC('message',{data:typeof normalized==='string'?normalized:data}));});
    }else emit(s,new MessageC('message',{data}));
   }]);
  }catch{deny();}
 };
 class BillingSocket extends Target {
  constructor(url,protocols){
   super();
   if(!lifetime()){revoke();throw refused();}
   if(dead||attempted()){deny();throw refused();}
   // Do not invoke a page-controlled coercion or iterator on the AUTH network boundary.
   if(auth()&&(typeof url!=='string'||protocols!==undefined)){deny();throw refused();}
   const s={facade:this,id:++next,url,protocols:protocols===undefined?[]:protocols,native:null,ready:0,closed:false,closeEmitted:false,queue:[],queued:0,sending:false,receiving:0,handlers:create(null)};
   apply(set,wm,[this,s]);apply(setAdd,live,[s]);
   if(auth())notify('socket_open',s,{url,protocols:[]},()=>open(s));else open(s);
  }
  get readyState(){return state(this).ready;}
  get url(){return state(this).url;}
  get protocol(){const s=state(this);return s.native?apply(nativeGet.protocol.get,s.native,[]):'';}
  get extensions(){const s=state(this);return s.native?apply(nativeGet.extensions.get,s.native,[]):'';}
  get bufferedAmount(){const s=state(this);return s.queued+(s.native?apply(nativeGet.bufferedAmount.get,s.native,[]):0);}
  get binaryType(){const s=state(this);return s.native?apply(nativeGet.binaryType.get,s.native,[]):'blob';}
  set binaryType(v){const s=state(this);if(v!=='blob'&&v!=='arraybuffer')return;if(s.native)apply(nativeGet.binaryType.set,s.native,[v]);}
  send(data){
   const s=state(this);
   if(!lifetime()){revoke();throw refused();}
   if(!usable(s)){deny();throw refused();}
   if(s.ready===0)throw new DOMException('Still in CONNECTING state','InvalidStateError');
   if(s.ready!==1)return;
   if(!auth()){apply(send,s.native,[data]);return;}
   if(typeof data!=='string'||data.length>65536||s.queue.length>=32||s.queued+data.length>65536){deny();throw refused();}
   apply(push,s.queue,[data]);s.queued+=data.length;drain(s);
  }
  close(){const s=state(this);if(s.closed)return;finish(s);if(!s.native)microtask(()=>{if(!s.closeEmitted){s.closeEmitted=true;emit(s,new CloseC('close',{code:1000,reason:'',wasClean:false}));}});try{if(!auth()||dead)return;const msg=create(null);msg.token=token;msg.op='socket_close';msg.id=s.id;msg.seq=++sequence;apply(call,G,[stringify(msg)]);}catch{};}
 }
 for(const [key,value]of [['CONNECTING',0],['OPEN',1],['CLOSING',2],['CLOSED',3]]){define(BillingSocket,key,{value});define(BillingSocket.prototype,key,{value});}
 for(const type of ['open','message','error','close'])define(BillingSocket.prototype,'on'+type,{configurable:true,get(){return state(this).handlers[type]||null;},set(fn){const s=state(this);if(!s.handlers[type+'Installed']){s.handlers[type+'Installed']=true;apply(add,this,[type,e=>{const f=s.handlers[type];if(typeof f==='function')apply(f,this,[e]);}]);}s.handlers[type]=typeof fn==='function'?fn:null;}});
 // This constructor has only EventTarget ancestry; neither static nor instance prototypes expose Native.
 define(G,delivery,{value:function(key,seq,allowed,normalized){if(key!==token||dead)return;if(seq===0&&allowed===false){revoke();return;}if(seq===-1&&allowed===false){deny();return;}if(!Number.isSafeInteger(seq))return;const row=apply(mapGet,pending,[seq]);if(!row)return;apply(mapDelete,pending,[seq]);if(!usable(row.s))return;if(allowed===true&&(normalized===undefined||typeof normalized==='string'&&normalized.length<=65536))row.ok(normalized);else deny();},writable:false,configurable:false});
 define(G,'WebSocket',{value:BillingSocket,writable:false,configurable:false});
 return Object.freeze({revoke,endAuth(){apply(mapClear,pending,[]);apply(forEach,live,[s=>{if(!s.native)finish(s);else{s.sending=false;drain(s);}}]);}});
}
