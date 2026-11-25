const pending=new WeakMap();
const limits={nodes:25000,hosts:4096,attributeChars:262144,ms:1200};
const html='http://www.w3.org/1999/xhtml';

// Run in an isolated Chromium world. Return only eligible, opaque author hosts to the
// native serializer. Its zero DOM depth includes the root mode even for an empty
// declarative root, and excludes all descendants, field contents and markup.
function candidates({href,alt,limits,html}){
  // alt: the writer's URL a script-written frame reports after document.open().
  if(location.href!==href&&!(alt&&location.href===alt)||!document.documentElement)return null;
  const roots=[document],hosts=[];
  const standard=new Set('article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(' '));
  let nodes=0,chars=0;
  for(const root of roots){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);
    for(let el;el=walker.nextNode();){
      if(++nodes>limits.nodes)return null;
      if(el.shadowRoot){roots.push(el.shadowRoot);continue;}
      if(el.namespaceURI!==html||!standard.has(el.localName)&&!el.localName.includes('-'))continue;
      if(hosts.length>=limits.hosts)return null;
      // CDP includes host attributes even at depth zero. Bound that incidental
      // transfer before returning handles. The caller uses only root metadata.
      for(const a of el.attributes){
        chars+=a.name.length+a.value.length;
        if(chars>limits.attributeChars)return null;
      }
      hosts.push(el);
    }
  }
  const control=document.createElement('div');
  control.attachShadow({mode:'closed'});
  return [control,...hosts];
}

function clear(result,loaderId){
  const serialized=result?.deepSerializedValue;
  if(serialized?.type!=='array'||!Array.isArray(serialized.value)||serialized.value.length>limits.hosts+1)return false;
  const [control,...hosts]=serialized.value;
  const element=node=>node?.type==='node'&&node.value?.nodeType===1&&node.value.loaderId===loaderId;
  const shadow=control?.value?.shadowRoot;
  return element(control)&&shadow?.type==='node'&&shadow.value?.nodeType===11&&shadow.value.mode==='closed'&&shadow.value.loaderId===loaderId&&
    hosts.every(node=>element(node)&&node.value.shadowRoot===null);
}

// A short, read-only proof over Playwright's existing private connection. At most
// one scan can be in flight per page, even if its caller has already timed out.
export async function opaqueShadowClear(page,{frameUrls,frameProbe,frameInputs,onFail}={}){
  const fail=code=>{try{onFail?.(code);}catch{}return false;};
  let ctx,href;
  try{
    if(!page||page.isClosed())return false;
    ctx=page.context?.();href=page.url();
  }catch{return false;}
  if(typeof ctx?.newCDPSession!=='function')return false;
  let session,timer,expired=false;
  const started=performance.now();
  const current=()=>!expired&&performance.now()-started<limits.ms&&!page.isClosed()&&page.url()===href;
  const scan=async()=>{
    try{
      session=await ctx.newCDPSession(page);
      if(!current())return false;
      const {frameTree}=await session.send('Page.getFrameTree');
      const frames=[];
      function collect(tree){
        if(!tree?.frame||frames.length>=(frameUrls?.length??1))return false;
        frames.push(tree.frame);
        return !frameUrls||(!tree.childFrames||tree.childFrames.every(collect));
      }
      if(!current())return fail('expired');
      if(!collect(frameTree)||frameUrls&&frames.length!==frameUrls.length)return fail('tree');
      // A script-written frame may carry its writer's URL in the browser's frame tree.
      const writer=i=>frameInputs?.[i]?.written?frameInputs[i].writerHref:null;
      const bad=frameUrls?frames.findIndex((f,i)=>{const u=f.url+(f.urlFragment??'');return u!==frameUrls[i]&&!(writer(i)&&u===writer(i));}):-1;
      if(bad>=0)return fail('frame_url_'+bad);
      const scans=await Promise.all(frames.map(async(frame,i)=>{
        if(!frame.id||!frame.loaderId)return false;
        const {executionContextId}=await session.send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'pcnx-opaque-shadow'});
        if(!current()||!Number.isSafeInteger(executionContextId))return false;
        const scan=`(${candidates})(${JSON.stringify({href:frameUrls?.[i]??href,alt:frameInputs?.[i]?.writerHref&&frameInputs[i].written?frameInputs[i].writerHref:null,limits,html})})`;
        // The optional viewer probe and its closed-shadow scan share one renderer turn per frame.
        const expression=frameProbe?`(()=>{const hosts=${scan};return hosts&&(${frameProbe})(${JSON.stringify(frameInputs[i])})?hosts:null;})()`:scan;
        const {result,exceptionDetails}=await session.send('Runtime.evaluate',{
          expression,contextId:executionContextId,
          silent:true,timeout:limits.ms,serializationOptions:{serialization:'deep',maxDepth:1,additionalParameters:{maxNodeDepth:0,includeShadowTree:'none'}}
        });
        if(!current())return fail('expired');
        if(exceptionDetails)return fail('exception');
        if(result?.subtype==='null'||result?.type==='object'&&result?.deepSerializedValue?.type==='null')return fail('probe_or_limits_'+i);
        return clear(result,frame.loaderId)||fail('serialized_'+i);
      }));
      return scans.every(Boolean);
    }catch{return fail('error');}
  };
  const timeout=new Promise(resolve=>{timer=setTimeout(()=>{expired=true;fail('time_budget');resolve(false);},limits.ms);});
  try{
    for(let active; (active=pending.get(page));){
      await Promise.race([active,timeout]);
      if(!current())return false;
    }
    const work=scan().finally(async()=>{
      try{await session?.detach();}catch{}
      finally{pending.delete(page);}
    });
    pending.set(page,work);
    const ok=await Promise.race([work,timeout]);
    return ok===true&&current();
  }finally{clearTimeout(timer);}
}
