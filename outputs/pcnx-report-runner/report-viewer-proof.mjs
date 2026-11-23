import {opaqueShadowClear} from './opaque-shadow.mjs';

export const viewerOrigin='https://lasapcnx.netsmartcloud.com';
export const viewerUrl=`${viewerOrigin}/AvatarNX-ReportViewer/View.aspx?**`;
export const VIEWER_URL=/^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx\?/;
const observed=new WeakSet(),registered=new WeakMap();
export const wasReportViewer=p=>observed.has(p);
export function reportViewerClear(p,kind){const proof=registered.get(p);return proof?.kind===kind&&proof.clear();}
export const reportViewerCurrent=p=>!!registered.get(p)?.current();
const samePages=(a,b)=>a.length===b.length&&a.every(p=>b.includes(p)&&!p.isClosed());
const blank=url=>url===''||url==='about:blank';
const bounded=async action=>{
  let timer;
  try{return await Promise.race([action(),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2500);})]);}
  catch{return false;}finally{clearTimeout(timer);}
};

// Inspect each document without transferring values, report text or URLs from the DOM.
function clearDocument({href,child,control,blockers}){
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
  const settings=/^(Isolate (Page\/Report|Group) Sections|Preserve (Date|Number) Formatting|Export Object Formatting|Maintain Relative Object Position|Maintain Column Alignment|Export Page Header and Page Footer|Simplify Page Headers)$/i;
  if(q('input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]').some(e=>
    !options||!(e===choices[0]||e.matches('input#Delimiter,input#Separator')||e.matches('input[type="radio"],input[type="checkbox"]')&&settings.test(label(e)))))return false;
  const attention=/^(?:(?:sign|log)\s*(?:in|on)|(?:verify|confirm) (?:your )?(?:identity|account)|verification(?: required| code)?|enter (?:your )?(?:security |verification |access )?code|authentication required|access denied|session expired|continue to sign in|(?:save|submit|discard|finali[sz]e)\b)/i;
  const notice=/^(?:report (?:warning|error)|verification required|authentication required|session (?:has )?expired|access denied)[.!]?$/i;
  return !buttons.some(e=>attention.test(label(e)))&&!q('h1,h2,h3,[role="heading"]').some(e=>attention.test(label(e)))&&
    !q('div,p,span').some(e=>!e.childElementCount&&notice.test(e.textContent.trim()));
}

// A Process submission may open one popup with the task page as its direct opener.
// Keep this observation through cleanup so a replacement page or frame cannot inherit the proof.
export function watchReportViewer(r,opener,kind,blockers){
  const ctx=r.ctx,baseline=ctx.pages(),opened=new Set();
  let viewer,href,control,controlHref,frames,urls,changed=false,blocked=false,closing=false,stopped=false,reject;
  const interrupted=new Promise((_,no)=>{reject=no;});interrupted.catch(()=>{});
  const invalidate=()=>{changed=true;reject(new Error('The report viewer requires review.'));};
  const navigation=frame=>{
    const url=frame.url();
    if(frames){invalidate();return;}
    if(frame===viewer.mainFrame()){
      if(href&&href!==url||!blank(url)&&!VIEWER_URL.test(url))invalidate();
      else if(VIEWER_URL.test(url))href=url;
    }else if(frame===control){
      if(controlHref&&controlHref!==url||!blank(url)&&(!URL.canParse(url)||new URL(url).origin!==viewerOrigin))invalidate();
      else if(!blank(url))controlHref=url;
    }
  };
  const detached=frame=>{if(frames||frame===control)invalidate();};
  const attached=()=>{if(frames)invalidate();};
  const closed=()=>{if(!closing)invalidate();stop();};
  const watchPage=p=>{if(!baseline.includes(p)){observed.add(p);opened.add(p);if(opened.size>1)invalidate();}};
  const popup=p=>{
    watchPage(p);
    if(viewer){if(viewer!==p)invalidate();return;}
    viewer=p;
    viewer.on('framenavigated',navigation);viewer.on('frameattached',attached);viewer.on('framedetached',detached);
    viewer.on('crash',invalidate);viewer.on('close',closed);
    navigation(viewer.mainFrame());
  };
  const native=d=>{if(d.page()===opener||!baseline.includes(d.page()))invalidate();};
  function stop(){
    if(stopped)return;stopped=true;
    ctx.off('page',watchPage);ctx.off('dialog',native);ctx.off('close',stop);opener.off('popup',popup);
    viewer?.off('framenavigated',navigation);viewer?.off('frameattached',attached);viewer?.off('framedetached',detached);
    viewer?.off('crash',invalidate);viewer?.off('close',closed);
  }
  ctx.on('page',watchPage);ctx.on('dialog',native);ctx.on('close',stop);opener.on('popup',popup);

  const inventory=(withViewer=false)=>r.ctx===ctx&&samePages(withViewer?[...baseline,viewer]:baseline,ctx.pages());
  const current=()=>!blocked&&!changed&&!stopped&&viewer&&!viewer.isClosed()&&viewer.url()===href&&inventory(true)&&
    frames&&samePagesForFrames();
  function samePagesForFrames(){
    const live=viewer.frames();
    return live.length===frames.length&&frames.every((f,i)=>live.includes(f)&&!f.isDetached()&&f.url()===urls[i]);
  }
  const probe=()=>bounded(async()=>{
    if(!current()||await viewer.opener()!==opener)return false;
    const frameInputs=urls.map((href,i)=>({href,control:i===1,blockers,
      child:urls[i+1]?{href:urls[i+1],selector:i===0?'iframe#Viewer':'iframe[id$="_iframe"]'}:null}));
    return await opaqueShadowClear(viewer,{frameUrls:urls,frameProbe:clearDocument,frameInputs})&&!!current();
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
    if(!urls.every(url=>URL.canParse(url)&&new URL(url).origin===viewerOrigin)||!await clear()){blocked=true;return null;}
    registered.set(viewer,{kind,clear,current});return control;
  };
  return {
    wait,
    waitForControls,
    clear,
    async finish({preserve=false}={}){
      try{
        if(!opened.size&&!changed&&inventory())return true;
        if(!await clear()||r.page!==opener){blocked=true;return false;}
        if(preserve)return true;
        closing=true;await viewer.close();
        return viewer.isClosed()&&!changed&&inventory();
      }catch{blocked=true;return false;}
      finally{if(!viewer||viewer.isClosed())stop();}
    }
  };
}
