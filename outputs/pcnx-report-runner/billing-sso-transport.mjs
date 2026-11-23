// A native CDP binding, not Playwright's page-visible binding controller, carries sealed-page requests.
// Neither a public Promise resolution nor a page-supplied frame identifier authorizes a socket.
const ORIGIN='https://lasapcpcnx.netsmartcloud.com';
export async function ssoTransport(context,page,config,{handle,block,current,read}) {
 let session,closed=false,rootFrame=null,ownerContext=null,epoch=0;
 const contexts=new Map();
 const fail=()=>{try{block('credential_submission');}catch{}};
 const cleanup=async promise=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('SSO_CLEANUP_TIMEOUT')),750);})]);}finally{clearTimeout(timer);}};
 const close=async()=>{if(closed)return;closed=true;epoch++;contexts.clear();if(session)await cleanup(session.detach());};
 try {
  session=await read(context.newCDPSession(page));
  session.on('Runtime.executionContextCreated',({context:c})=>{if(c?.auxData?.isDefault===true)contexts.set(c.id,{frame:c.auxData.frameId,origin:c.origin});});
  session.on('Runtime.executionContextDestroyed',({executionContextId:id})=>{contexts.delete(id);if(id===ownerContext&&!closed&&current()){epoch++;fail();}});
  session.on('Runtime.executionContextsCleared',()=>{contexts.clear();if(ownerContext!==null&&!closed&&current()){epoch++;fail();}});
  session.on('Runtime.bindingCalled',event=>{
   if(event.name!==config.binding||closed||!current())return;
   const at=epoch,meta=contexts.get(event.executionContextId);
   const work=async()=>{
    if(!current()||page.context()!==context||page.isClosed()||!meta||meta.frame!==rootFrame||meta.origin!==ORIGIN||typeof event.payload!=='string'||event.payload.length>70000)throw Error('SSO_BINDING');
    const message=JSON.parse(event.payload);
    if(!message||Object.getPrototypeOf(message)!==Object.prototype||message.token!==config.token||!Number.isSafeInteger(message.seq)||message.seq<1||!Number.isSafeInteger(message.id)||message.id<1)throw Error('SSO_MESSAGE');
    if(ownerContext===null)ownerContext=event.executionContextId;
    if(ownerContext!==event.executionContextId)throw Error('SSO_REALM');
    const decision=await handle(message),normalized=decision&&Object.getPrototypeOf(decision)===Object.prototype&&Object.keys(decision).sort().join(',')==='approved,data'&&decision.approved===true&&typeof decision.data==='string'&&decision.data.length<=65536?decision.data:undefined;
    const approved=decision===true||normalized!==undefined;
    if(closed||at!==epoch||!current()||!contexts.has(ownerContext))return;
    // callFunctionOn supplies the actual native realm global as `this`; mutable window/globalThis
    // properties and Playwright's public callback map are never the approval delivery address.
    await read(session.send('Runtime.callFunctionOn',{
     functionDeclaration:'function(k,s,v,d){this['+JSON.stringify(config.delivery)+'](k,s,v,d);}',
     executionContextId:ownerContext,arguments:[{value:config.token},{value:message.seq},{value:approved===true},normalized===undefined?{}:{value:normalized}],returnByValue:true
    }));
   };
   void work().catch(()=>{if(!closed&&at===epoch)fail();});
  });
  await read(session.send('Runtime.enable'));
  const tree=await read(session.send('Page.getFrameTree'));rootFrame=tree?.frameTree?.frame?.id;
  if(typeof rootFrame!=='string'||!rootFrame||page.mainFrame().parentFrame()!==null||page.url()!=='about:blank')throw Error('SSO_OWNER');
  await read(session.send('Runtime.addBinding',{name:config.binding}));
  context.on('close',()=>{void close().catch(()=>{});});page.on('close',()=>{void close().catch(()=>{});});
  return {close,async revoke(fatal=false){if(closed||ownerContext===null)return;await cleanup(session.send('Runtime.callFunctionOn',{functionDeclaration:'function(k,s){this['+JSON.stringify(config.delivery)+'](k,s,false);}',executionContextId:ownerContext,arguments:[{value:config.token},{value:fatal?-1:0}],returnByValue:true}));}};
 } catch(error) {try{await close();}catch{}throw error;}
}
