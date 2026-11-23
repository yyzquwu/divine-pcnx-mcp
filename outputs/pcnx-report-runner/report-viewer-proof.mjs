import {opaqueShadowClear} from './opaque-shadow.mjs';

export const viewerOrigin='https://lasapcnx.netsmartcloud.com';
export const viewerUrl=`${viewerOrigin}/AvatarNX-ReportViewer/View.aspx?**`;
export const VIEWER_URL=/^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx\?/;
const observed=new WeakSet(),registered=new WeakMap();
// One isolated job uses this context. Retention must still see a Page after
// Chromium removes it from its live inventory, including during shutdown.
const workerViewers=new WeakMap();
const noViewerPages=new Set();
export const originalViewerPages=(r,ctx)=>workerViewers.get(r)?.get(ctx)??noViewerPages;
export const wasReportViewer=p=>observed.has(p);
export function reportViewerClear(p,kind){const proof=registered.get(p);return proof?.kind===kind&&proof.clear();}
export const reportViewerCurrent=p=>!!registered.get(p)?.current();
const samePages=(a,b)=>a.length===b.length&&a.every(p=>b.includes(p)&&!p.isClosed());
const blank=url=>url===''||url==='about:blank';
const approved=url=>URL.canParse(url)&&url.startsWith('https://')&&new URL(url).origin===viewerOrigin;
const bounded=async action=>{
  let timer;
  try{return await Promise.race([action(),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2500);})]);}
  catch{return false;}finally{clearTimeout(timer);}
};

// Inspect each document without transferring values, report text or URLs from the DOM.
function clearDocument({href,child,control,blockers,xlsx}){
  if(location.href!==href||document.readyState==='loading'||document.contentType!=='text/html')return false;
  const roots=[document];
  for(const root of roots)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
  const all=selector=>roots.flatMap(root=>[...root.querySelectorAll(selector)]);
  const label=e=>(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||e.labels?.[0]?.innerText||e.innerText||e.value||'').trim().replace(/\s+/g,' ');
  const visible=e=>e.checkVisibility({visibilityProperty:true})||getComputedStyle(e).display==='contents'&&[...e.children].some(visible);
  const q=selector=>all(selector).filter(visible);
  const frames=all(blockers.embedded);
  if(child?frames.length!==1||!frames[0].matches(child.selector)||frames[0].src!==child.href||frames[0].hasAttribute('srcdoc')||frames[0].hasAttribute('sandbox')||!visible(frames[0]):frames.length)return false;
  if(all('dialog[open]').length||q(`${blockers.dialogs},${blockers.auth},${blockers.login},[role="alert"],.ui-dialog,.modal,[aria-live="assertive"],fencedframe,[id^="nxSubmitButton_"]`).length)return false;
  const forms=q('form,[role="form"]');
  const buttons=q('button,[role="button"],input[type="button"],input[type="submit"],input[type="image"],a[href]');
  const exports=buttons.filter(e=>label(e)==='Export');
  if(control&&exports.length!==1)return false;
  if(forms.length&&(forms.length!==1||!forms[0].matches('form#form1,form#aspnetForm')||!forms[0].querySelector('input[type="hidden"][name="__VIEWSTATE"]')||!forms[0].contains(control?exports[0]:frames[0])))return false;
  const choices=q('select#FormatOptions');
  const options=control&&choices.length===1;
  if(options&&(all('#FormatOptions').length!==1||choices[0].multiple||choices[0].getRootNode()!==document))return false;
  const widths=q('select#Widths');
  const width=widths[0];
  if(width&&(!xlsx||!options||all('#Widths').length!==1||width.multiple||width.getRootNode()!==document||width.form!==choices[0].form||
    [...width.options].filter(o=>o.label==='Page Header').length!==1))return false;
  const settings=/^(Isolate (Page\/Report|Group) Sections|Preserve (Date|Number) Formatting|Export Object Formatting|Maintain Relative Object Position|Maintain Column Alignment|Export Page Header and Page Footer|Simplify Page Headers)$/i;
  if(q('input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]').some(e=>
    !options||!(e===choices[0]||e===width||e.matches('input#Delimiter,input#Separator')||e.matches('input[type="radio"],input[type="checkbox"]')&&settings.test(label(e)))))return false;
  const attention=/^(?:(?:sign|log)\s*(?:in|on)|(?:verify|confirm) (?:your )?(?:identity|account)|verification(?: required| code)?|enter (?:your )?(?:security |verification |access )?code|authentication required|access denied|session expired|continue to sign in|(?:save|submit|discard|finali[sz]e)\b)/i;
  const notice=/^(?:report (?:warning|error)|verification required|authentication required|session (?:has )?expired|access denied)[.!]?$/i;
  return !buttons.some(e=>attention.test(label(e)))&&!q('h1,h2,h3,[role="heading"]').some(e=>attention.test(label(e)))&&
    !q('div,p,span').some(e=>!e.childElementCount&&notice.test(e.textContent.trim()));
}

// A Process submission may open one popup with the task page as its direct opener.
// Keep this observation through cleanup so a replacement page or frame cannot inherit the proof.
export function watchReportViewer(r,opener,kind,blockers,{xlsx=false}={}){
  const ctx=r.ctx,baseline=ctx.pages(),opened=new Set();
  let pending;
  if(r.preserveTaskReview){
    let contexts=workerViewers.get(r);
    if(!contexts)workerViewers.set(r,contexts=new WeakMap());
    if(!contexts.has(ctx))contexts.set(ctx,new Set());
    pending=contexts.get(ctx);
  }
  let viewer,href,control,controlHref,frames,urls,changed=false,blocked=false,closing=false,closedDuringCleanup=false,stopped=false,reject;
  const selects=[];
  const interrupted=new Promise((_,no)=>{reject=no;});interrupted.catch(()=>{});
  const invalidate=()=>{changed=true;reject(new Error('The report viewer requires review.'));};
  const navigation=frame=>{
    const url=frame.url();
    if(frames){invalidate();return;}
    if(frame===viewer.mainFrame()){
      if(href&&href!==url||!blank(url)&&!VIEWER_URL.test(url))invalidate();
      else if(VIEWER_URL.test(url))href=url;
    }else if(frame===control){
      if(controlHref&&controlHref!==url||!blank(url)&&!approved(url))invalidate();
      else if(!blank(url))controlHref=url;
    }
  };
  const detached=frame=>{if(frames||frame===control)invalidate();};
  const attached=()=>{if(frames)invalidate();};
  const closed=p=>{
    if(closing&&p===viewer)closedDuringCleanup=true;
    else {invalidate();if(!pending&&p===viewer)stop();}
  };
  const watchPage=p=>{
    if(baseline.includes(p)||opened.has(p))return;
    observed.add(p);opened.add(p);pending?.add(p);
    p.on('close',closed);
    if(opened.size>1||p.isClosed())invalidate();
  };
  const popup=p=>{
    watchPage(p);
    if(viewer){if(viewer!==p)invalidate();return;}
    viewer=p;
    viewer.on('framenavigated',navigation);viewer.on('frameattached',attached);viewer.on('framedetached',detached);
    viewer.on('crash',invalidate);
    if(viewer.isClosed())invalidate();else navigation(viewer.mainFrame());
  };
  const native=d=>{if(d.page()===opener||!baseline.includes(d.page()))invalidate();};
  const contextClosed=()=>{invalidate();stop();};
  function stop(){
    if(stopped)return;stopped=true;
    ctx.off('page',watchPage);ctx.off('dialog',native);ctx.off('close',contextClosed);opener.off('popup',popup);
    for(const p of baseline){p.off('close',invalidate);p.off('crash',invalidate);}
    for(const p of opened)p.off('close',closed);
    viewer?.off('framenavigated',navigation);viewer?.off('frameattached',attached);viewer?.off('framedetached',detached);
    viewer?.off('crash',invalidate);
  }
  ctx.on('page',watchPage);ctx.on('dialog',native);ctx.on('close',contextClosed);opener.on('popup',popup);
  for(const p of baseline){p.on('close',invalidate);p.on('crash',invalidate);}

  const inventory=(withViewer=false)=>r.ctx===ctx&&samePages(withViewer?[...baseline,viewer]:baseline,ctx.pages());
  const current=()=>!blocked&&!changed&&!stopped&&r.page===opener&&viewer&&!viewer.isClosed()&&viewer.url()===href&&inventory(true)&&
    frames&&samePagesForFrames();
  function samePagesForFrames(){
    const live=viewer.frames();
    return live.length===frames.length&&frames.every((f,i)=>live.includes(f)&&!f.isDetached()&&f.url()===urls[i]);
  }
  const probe=()=>bounded(async()=>{
    if(!current()||await viewer.opener()!==opener)return false;
    const frameInputs=urls.map((href,i)=>({href,control:i===1,blockers,xlsx,
      child:urls[i+1]?{href:urls[i+1],selector:i===0?'iframe#Viewer':'iframe[id$="_iframe"]'}:null}));
    return await opaqueShadowClear(viewer,{frameUrls:urls,frameProbe:clearDocument,frameInputs})&&
      (await Promise.all(selects.map(verifySelect))).every(Boolean)&&!!current();
  });
  const clear=async()=>{const ok=await probe();if(!ok)blocked=true;return ok;};
  const wait=promise=>Promise.race([promise,interrupted]);
  const waitForControls=async(p,timeout)=>{
    if(p!==viewer||!href||p.url()!==href||r.page!==opener||!inventory(true))return null;
    const start=performance.now(),holder=await wait(p.waitForSelector('iframe#Viewer',{state:'visible',timeout}));
    try{control=await holder.contentFrame();if(!control)return null;navigation(control);}
    finally{await holder.dispose();}
    const remaining=()=>Math.max(1,timeout-(performance.now()-start));
    await wait(control.getByRole('button',{name:'Export',exact:true}).waitFor({state:'visible',timeout:remaining()}));
    const main=p.mainFrame(),content=control.childFrames()[0];
    if(control.parentFrame()!==main)return null;
    if(content&&blank(content.url()))await wait(content.waitForURL(url=>url.origin===viewerOrigin,{waitUntil:'domcontentloaded',timeout:remaining()}));
    if(content)await wait(content.waitForLoadState('domcontentloaded',{timeout:remaining()}));
    frames=[main,control,...(content?[content]:[])];urls=frames.map(f=>f.url());
    if(!urls.every(approved)||!await clear()){blocked=true;return null;}
    registered.set(viewer,{kind,clear,current});return control;
  };
  const verifySelect=({element,pin,selector,label,selected})=>element.evaluate((el,{pin,selector,label,selected})=>{
    const {option,value}=pin;
    return el.isConnected&&el===document.querySelector(selector)&&document.querySelectorAll(selector).length===1&&
      el.checkVisibility({visibilityProperty:true})&&!el.multiple&&!el.matches(':disabled')&&
      option?.closest('select')===el&&!option.matches(':disabled')&&option.label===label&&option.value===value&&
      [...el.options].filter(o=>o.label===label||o.value===value).length===1&&
      (!selected||el.selectedOptions.length===1&&el.selectedOptions[0]===option);
  },{pin,selector,label,selected});
  async function select(selector,label){
    if(!current())return false;
    try{
      const element=await control.locator(selector).elementHandle({timeout:2500});
      const pin=await element.evaluateHandle((el,label)=>{
        const option=[...el.options].find(o=>o.label===label);
        return {option,value:option?.value};
      },label);
      const bound={element,pin,selector,label,selected:false};
      selects.push(bound);
      const option=await pin.getProperty('option');
      try{
        if(!await clear())return false;
        await wait(element.selectOption(option.asElement(),{timeout:2500}));
      }finally{await option.dispose();}
      bound.selected=true;
      return await clear();
    }catch{blocked=true;return false;}
  }

  // Require an attachment request from the original control frame after OK was
  // armed. A popup's initial download can be attributed to its opener by Chromium.
  // Until that separate-window path has its own proof, it requires review.
  async function receive(timeout,click){
    if(!await clear())return null;
    const start=performance.now(),requests=new Set();
    let timer,deliver,deliveries=0,received=false;
    const inTime=()=>performance.now()-start<timeout;
    const request=req=>{
      try{
        if(inTime()&&req.isNavigationRequest()&&req.frame()===control&&approved(req.url())){
          if(requests.size===16)invalidate();else requests.add(req);
        }
      }catch{/* An unbound request cannot prove receipt. */}
    };
    const arrival=new Promise(resolve=>{deliver=resolve;});
    const download=dl=>{deliveries++;deliver(dl);};
    const provenance=dl=>{
      if(dl.page()!==viewer||!approved(dl.url())||!inTime()||deliveries!==1)return false;
      const matching=[...requests].filter(req=>req.url()===dl.url());
      if(matching.length!==1)return false;
      for(let req=matching[0];req;req=req.redirectedFrom())if(!requests.has(req))return false;
      return true;
    };
    const receipt=async()=>{
      const dl=await arrival;
      if(!provenance(dl)||!await clear()||await dl.failure()||!await clear())return null;
      return dl;
    };
    ctx.on('request',request);viewer.on('download',download);
    try{
      const expired=new Promise((_,reject)=>{timer=setTimeout(()=>{
        const e=new Error('The report did not produce a verified browser download.');e.name='TimeoutError';reject(e);
      },timeout);});
      const [,dl]=await Promise.race([wait(Promise.all([click(),receipt()])),expired]);
      received=!!dl&&!!current()&&provenance(dl);
      return received?dl:null;
    }finally{
      if(!received)blocked=true;
      clearTimeout(timer);ctx.off('request',request);viewer.off('download',download);
    }
  }
  return {
    wait,
    waitForControls,
    clear,
    selectFormat:label=>select('select#FormatOptions',label),
    selectPageHeader:()=>xlsx&&select('select#Widths','Page Header'),
    receive,
    async finish({preserve=false}={}){
      try{
        if(!opened.size&&!changed&&inventory())return true;
        if(!await clear()||!current()){blocked=true;return false;}
        if(preserve)return true;
        closing=true;await viewer.close();
        const closed=closedDuringCleanup&&viewer.isClosed();
        if(closed)pending?.delete(viewer);
        return closed&&!changed&&inventory();
      }catch{blocked=true;return false;}
      finally{if(!pending&&(!viewer||viewer.isClosed()))stop();}
    }
  };
}
