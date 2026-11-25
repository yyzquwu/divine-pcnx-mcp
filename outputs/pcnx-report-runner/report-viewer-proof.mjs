import {createHash} from 'node:crypto';
import {opaqueShadowClear} from './opaque-shadow.mjs';

export const viewerOrigin='https://lasapcnx.netsmartcloud.com';
export const viewerUrl=`${viewerOrigin}/AvatarNX-ReportViewer/View.aspx?**`;
export const VIEWER_URL=/^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx\?/;
const observed=new WeakSet(),registered=new WeakMap();
// One isolated job uses this context. Retention must still see a Page after
// Chromium removes it from its live inventory, including during shutdown.
const workerViewers=new WeakMap();
const noViewerPages=new Set();
export const originalViewerPages=(r,ctx)=>workerViewers.get(r)?.get(ctx)?.pages??noViewerPages;
export function settleOriginalViewerPages(r,ctx){
  const contexts=workerViewers.get(r),entry=contexts?.get(ctx);
  if(!entry)return;
  for(const stop of entry.watchers)stop();
  contexts.delete(ctx);
}
export const wasReportViewer=p=>observed.has(p);
export function reportViewerClear(p,kind){const proof=registered.get(p);return proof?.kind===kind&&proof.clear();}
export const reportViewerCurrent=p=>!!registered.get(p)?.current();
const samePages=(a,b)=>a.length===b.length&&a.every(p=>b.includes(p)&&!p.isClosed());
const blank=url=>url===''||url==='about:blank';
const approved=url=>URL.canParse(url)&&url.startsWith('https://')&&new URL(url).origin===viewerOrigin;
const maxPostProofBytes=2*1024*1024;
const bounded=async action=>{
  let timer;
  try{return await Promise.race([action(),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2500);})]);}
  catch{return false;}finally{clearTimeout(timer);}
};

// Inspect each document without transferring values, report text or URLs from the DOM.
function clearDocument({href,child,control,blockers,xlsx,format,target,hidden=false,expectOrigin=null,written=false,writerHref=null,diag=false}){
  // diag: return a fixed failure code instead of false (structure only, never page text).
  const F=code=>diag?code:false;
  // A script-written content frame (written) may still be open for writing.
  // document.open() gives a written document its writer's URL; accept exactly the control frame's.
  if(location.href!==href&&!(written&&writerHref&&location.href===writerHref))return F('c1h');
  if(document.readyState==='loading'&&!written)return F('c1r');
  if(document.contentType!=='text/html')return F('c1t');
  // A secondary frame the parent proves invisible cannot present a prompt; the parent rechecks it on every probe.
  if(hidden)return true;
  if(href==='about:blank'&&expectOrigin&&self.origin!==expectOrigin)return F('c1o');
  const roots=[document];
  for(const root of roots)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
  const all=selector=>roots.flatMap(root=>[...root.querySelectorAll(selector)]);
  const label=(e,fallback)=> (e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent||'').join(' ')||e.getAttribute('aria-label')||fallback||e.labels?.[0]?.innerText||e.innerText||e.value||'').trim().replace(/\s+/g,' ');
  const visible=e=>e.checkVisibility({visibilityProperty:true})||getComputedStyle(e).display==='contents'&&[...e.children].some(visible);
  const q=selector=>all(selector).filter(visible);
  const frames=all(blockers.embedded);
  // Exactly one visible primary frame. Live PCNX also places secondary frames in the control
  // frame; each must be pinned by its address, invisible and without inline or sandboxed content.
  const primary=child?frames.filter(f=>f.matches(child.selector)):[];
  if(!child&&frames.length)return F('c2');
  const pinned=f=>f.src===child.href||(child.href==='about:blank'&&['','about:blank'].includes(f.getAttribute('src')??''));
  if(child&&(primary.length!==1||!pinned(primary[0])||primary[0].hasAttribute('srcdoc')||primary[0].hasAttribute('sandbox')||!visible(primary[0])))return F('c2');
  const secondary=frames.filter(f=>!primary.includes(f)),extras=[...(child?.extras??[])];
  if(child&&secondary.length!==extras.length)return F('c2n');
  if(child&&secondary.some(f=>visible(f)||f.hasAttribute('srcdoc')||!(extras.includes(f.src)||f.src===''&&extras.includes('about:blank'))))return F('c2x');
  if(all('dialog[open]').length||q(`${blockers.dialogs},${blockers.auth},${blockers.login},[role="alert"],.ui-dialog,.modal,[aria-live="assertive"],fencedframe,[id^="nxSubmitButton_"]`).length)return F('c3');
  const forms=q('form,[role="form"]');
  const buttons=q('button,[role="button"],input[type="button"],input[type="submit"],input[type="image"],a[href]');
  const exports=buttons.filter(e=>label(e)==='Export');
  if(control&&exports.length!==1)return F('c4');
  // One form at most, holding the export control (control frame) or the viewer frame (page).
  // The ASP.NET postback form is required only where the OK receipt relies on it.
  if(forms.length>1)return F('c5n');
  // In the control frame that form must hold the Export control; the OK receipt checks its own form.
  if(forms.length&&control&&!forms[0].contains(exports[0]))return F('c5c');
  const choices=q('select#FormatOptions');
  const options=control&&choices.length===1;
  if(options&&(all('#FormatOptions').length!==1||choices[0].multiple||choices[0].getRootNode()!==document))return F('c6');
  const widths=q('select#Widths');
  const width=widths[0];
  if(width&&(!xlsx||!options||all('#Widths').length!==1||width.multiple||width.getRootNode()!==document||width.form!==choices[0].form||
    [...width.options].filter(o=>o.label==='Page Header').length!==1))return F('c7');
  const editors=q('input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="checkbox"],[role="radio"],[role="switch"],[role="spinbutton"],[role="slider"]');
  const allowed=new Set(options?[choices[0],width]:[]);
  // The live viewer toolbar (page number, zoom, search) has benign fields outside the export panel.
  // Credential-like or free-form fields are never benign.
  const benign=e=>control&&(e.matches('select:not([multiple])')||e.matches('input')&&['text','number','search','checkbox'].includes(e.type)&&
    !/password|one-time-code|username|email/i.test(e.getAttribute('autocomplete')??''));
  const sections={report:['Report and Page Sections','Isolate Page/Report Sections'],group:['Group Sections','Isolate Group Sections']};
  const targets=new Map();
  if(options){
    const excel=format==='xlsx',csv=format==='csv';
    const oks=buttons.filter(e=>/^ok$/i.test(label(e)));
    let panel=choices[0].parentElement;
    while(panel&&oks.length===1&&!panel.contains(oks[0]))panel=panel.parentElement;
    if(oks.length!==1||!panel||panel===document.body||panel===document.documentElement||panel.contains(exports[0])||!editors.every(e=>panel.contains(e)||benign(e)))return F('c8');
    for(const e of editors){
      if(csv&&e.matches('input')&&e.type==='text'&&/^(Delimiter|Separator)$/.test(e.id)&&all('#'+e.id).length===1)allowed.add(e);
      if(e.matches('input[type="checkbox"]')&&(csv&&/^Preserve (Date|Number) Formatting$/i.test(label(e))||
        excel&&/^(Export Object Formatting|Export Images|Maintain Relative Object Position|Maintain Column Alignment|Export Page Header and Page Footer|Simplify Page Headers)$/i.test(label(e))))allowed.add(e);
    }
    const checks=editors.filter(e=>e.matches('input[type="checkbox"]')).map(e=>label(e).toLowerCase());
    if(new Set(checks).size!==checks.length)return F('c9');
    if(csv){
      const groups=q('fieldset,[role="group"],table,tr').filter(e=>panel.contains(e));
      const groupName=e=>e.hasAttribute('aria-label')||e.hasAttribute('aria-labelledby')?label(e):
        e.querySelector(':scope > legend,:scope > caption,:scope > [role="heading"],:scope > h2,:scope > h3')?.innerText.trim()||
        (e.matches('tr')&&e.cells.length===2&&!e.cells[0].querySelector('input,button,select,textarea,[role]')?e.cells[0].innerText.trim():null);
      const candidates=editors.filter(e=>e.matches('input[type="radio"]'));
      const grouped=groups.some(e=>Object.values(sections).some(([name])=>groupName(e)===name));
      for(const [key,[name,isolate]] of Object.entries(sections)){
        // Live PCNX: each section is one radio group named ReportPageSections or GroupSections with
        // exactly Export, the Isolate option and "Do not export" (any case), in one form.
        const named=candidates.filter(e=>e.name===(key==='report'?'ReportPageSections':'GroupSections'));
        if(named.length){
          const lower=e=>label(e).toLowerCase();
          const yes=named.find(e=>lower(e)==='export'),no=named.find(e=>lower(e)==='do not export'),iso=named.find(e=>lower(e)===isolate.toLowerCase());
          if(!yes||!no||named.length!==(iso?3:2)||new Set(named.map(lower)).size!==named.length||named.some(e=>e.form!==yes.form))return F('c11n');
          for(const member of named)allowed.add(member);
          targets.set(key,iso??yes);
          continue;
        }
        const section=groups.filter(e=>groupName(e)===name);
        if(section.length>1)return F('c10');
        const legacy=candidates.filter(e=>label(e)===isolate);
        if(section.length===0){
          if(!grouped&&legacy.length===1&&!candidates.some(e=>e!==legacy[0]&&e.name&&e.name===legacy[0].name&&e.form===legacy[0].form)){
            allowed.add(legacy[0]);targets.set(key,legacy[0]);
          }
          continue;
        }
        const members=candidates.filter(e=>section[0].contains(e));
        const yes=members.find(e=>label(e)==='Export'),no=members.find(e=>label(e)==='Do Not Export');
        const isolated=members.find(e=>label(e)===isolate);
        if(!yes||!no||members.length!==(isolated?3:2)||legacy.some(e=>e!==isolated)||!yes.name||
          members.some(e=>e.name!==yes.name||e.form!==yes.form)||candidates.some(e=>!members.includes(e)&&e.name===yes.name&&e.form===yes.form))return F('c11');
        for(const member of members)allowed.add(member);
        targets.set(key,isolated??yes);
        const isolateCheck=editors.filter(e=>e.matches('input[type="checkbox"]')&&label(e)===isolate);
        if(isolateCheck.length===1&&!isolated&&section[0].contains(isolateCheck[0])){
          allowed.add(isolateCheck[0]);targets.set(key+'-isolate',isolateCheck[0]);
        }
      }
    }
    if(editors.some(e=>!allowed.has(e)&&(panel.contains(e)||!benign(e))))return F('c12');
    targets.set('ok',oks[0]);
  }else if(editors.some(e=>!benign(e)))return F('c13');
  const attention=/^(?:(?:sign|log)\s*(?:in|on)|(?:verify|confirm) (?:your )?(?:identity|account)|verification(?: required| code)?|enter (?:your )?(?:security |verification |access )?code|authentication required|access denied|session expired|continue to sign in|(?:save|submit|discard|finali[sz]e)\b)/i;
  const notice=/^(?:report (?:warning|error)|verification required|authentication required|session (?:has )?expired|access denied)[.!]?$/i;
  const clean=!buttons.some(e=>attention.test(label(e)))&&!q('h1,h2,h3,[role="heading"]').some(e=>attention.test(label(e)))&&
    !q('div,p,span').some(e=>!e.childElementCount&&notice.test(e.textContent.trim()));
  if(diag&&!clean)return buttons.some(e=>attention.test(label(e)))?'attention_button':q('h1,h2,h3,[role="heading"]').some(e=>attention.test(label(e)))?'attention_heading':'notice_text';
  return clean&&(target?targets.get(target)??F('no_target'):true);
}

// Live PCNX does not open the viewer inside the Process handler. The trusted click sends
// formPresubmit; its load callback sends getReportDataOnSubmit, whose load callback sends
// createReportSessionToken, whose load callback opens a blank popup and navigates it to
// View.aspx?baseUrl&statelessGuid&reportTokenID. That chain is admitted only when the
// presubmit is sent while the accepted click is still dispatching, it is the only chain this
// page sends from guard creation to viewer admission, every step comes from the opener's
// main frame and document, the token request names this report form and no other, and the
// viewer's reportTokenID is a value the chain's own token response returned. The printed
// scope of the attachment is then required, as for any blank popup.
const CHAIN=['formPresubmit','getReportDataOnSubmit','createReportSessionToken'];
export const CLICK_CHAIN_MS=1000;
const chainStep=url=>{
  if(!URL.canParse(url))return null;
  const name=new URL(url).pathname.split('/').pop();
  return CHAIN.includes(name)?name:null;
};
const leaves=(value,out=new Set(),depth=0)=>{
  if(depth>8||out.size>256)return out;
  if(typeof value==='string'){
    if(value.length>=8&&value.length<=4096)out.add(value);
    if(/^[[{]/.test(value.trim()))try{leaves(JSON.parse(value),out,depth+1);}catch{/* plain text */}
  }else if(value&&typeof value==='object')for(const v of Object.values(value))leaves(v,out,depth+1);
  return out;
};
const parsed=text=>{try{return JSON.parse(text);}catch{return undefined;}};
const formPattern=/(?:\[MSO\])?USER_Report\d+/g;
// The sent urlencoded body as the same field-wise proof the page computes from NavigateEvent.formData.
export function formBodyProof(body,list=false){
  const sha=t=>createHash('sha256').update(t).digest('hex');
  const decode=t=>{
    const bytes=[];
    for(let i=0;i<t.length;i++){
      if(t[i]==='+')bytes.push(32);
      else if(t[i]==='%'&&/^[0-9a-fA-F]{2}$/.test(t.slice(i+1,i+3))){bytes.push(parseInt(t.slice(i+1,i+3),16));i+=2;}
      else bytes.push(t.charCodeAt(i)&0xff);
    }
    return bytes.every(b=>b<0x80)?sha(Buffer.from(bytes).toString('latin1')):'non-ascii';
  };
  const text=Buffer.from(body).toString('latin1');
  const proof=text===''?[]:text.split('&').map(pair=>{const k=pair.indexOf('=');return k<0?[decode(pair),decode('')]:[decode(pair.slice(0,k)),decode(pair.slice(k+1))];});
  return list?proof:sha(JSON.stringify(proof));
}
export function formBodyFields(body){
  const sha=t=>createHash('sha256').update(t).digest('hex');
  const text=Buffer.from(body).toString('latin1');
  return text===''?[]:text.split('&').map(pair=>{const k=pair.indexOf('=');const raw=k<0?pair:pair.slice(0,k);
    let name;try{name=decodeURIComponent(raw.replace(/\+/g,' '));}catch{name='other';}
    return /^[\w$.:\[\]-]{1,60}$/.test(name)?name:'other';});
}
export function namesForm(body,formId){
  if(typeof body!=='string'||!formId)return false;
  const found=body.match(formPattern)??[];
  return found.length>0&&found.every(f=>f===formId||f.replace('[MSO]','')===formId.replace('[MSO]',''));
}
const dateForms=iso=>{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(iso??''))return [];
  const [y,m,d]=iso.split('-');
  return [iso,`${m}/${d}/${y}`,`${+m}/${+d}/${y}`,`${y}${m}${d}`,String(Date.parse(iso+'T00:00:00Z')),String(Date.parse(iso+'T08:00:00Z')),String(Date.parse(iso+'T07:00:00Z'))];
};

// A Process submission may open one popup with the task page as its direct opener.
// Keep this observation through cleanup so a replacement page or frame cannot inherit the proof.
export function watchReportViewer(r,opener,kind,blockers,{format='pdf',xlsx=format==='xlsx',formId=null,request=null}={}){
  const ctx=r.ctx,baseline=ctx.pages(),opened=new Set();
  const formOrigin=URL.canParse(opener.url())?new URL(opener.url()).origin:null;
  // Steps of the asynchronous Process chain, in arrival order on the opener's CDP session.
  const chain={before:0,steps:[],inClick:false,outside:false,foreign:false,order:false,
    bodies:new Map(),responses:new Map()};
  let asyncOpen=false,postbackWindow=false,postbackRequests=0;
  // Which admission sub-check held the viewer (diagnostics only).
  const attemptCheck={viewer_requests:0};
  let contexts=workerViewers.get(r);
  if(!contexts)workerViewers.set(r,contexts=new WeakMap());
  if(!contexts.has(ctx))contexts.set(ctx,{pages:new Set(),watchers:new Set()});
  const {pages:pending,watchers}=contexts.get(ctx);
  let viewer,href,control,controlHref,frames,urls,changed=false,blocked=false,closing=false,closedDuringCleanup=false,stopped=false,reject,reason;
  let dispatched=false,session,processMarker,processDispatched=false,opening=false,openedUrl,blankDestination,openingSeen=false,returnedPopup=false,pageObserved;
  let openerTarget,openerFrame,priorTargets,boundPopup,scopeAccepted=false,dispatchEvidence;
  let viewerRequest,receiptCurrent,stopReceipt;
  const mainWorlds=new Map();
  const preControlRequests=new WeakMap();
  const firstPage=new Promise(resolve=>{pageObserved=resolve;});
  const selects=[],csvSections=[];
  const interrupted=new Promise((_,no)=>{reject=no;});interrupted.catch(()=>{});
  const invalidate=()=>{reason??='viewer_ownership_changed';changed=true;reject(new Error('The report viewer requires review.'));};
  const refuse=code=>{reason??=code;invalidate();};
  const processDispatch=event=>{
    if(event.type!=='debug'||event.args.length!==2||!processMarker||event.args[0].value!==processMarker)return;
    if(mainWorlds.get(event.executionContextId)!==openerFrame?.id){refuse('viewer_process_unverified');return;}
    const phase=event.args[1].value;
    if(phase==='presubmit'||phase==='presubmit_outside'){
      if(phase==='presubmit'&&formId&&processDispatched&&!chain.inClick&&!openingSeen&&!changed)chain.inClick=true;
      else{chain.outside=true;refuse(phase==='presubmit'?'viewer_attempt_unverified':'viewer_process_unverified');}
      return;
    }
    if(phase==='click'&&!processDispatched&&!openingSeen&&!changed)processDispatched=true;
    else if(phase==='open'&&processDispatched&&!opening&&!openingSeen&&!changed)opening=true;
    else if(phase==='returned'&&opening&&openedUrl!==undefined&&!changed){opening=false;returnedPopup=true;}
    else refuse('viewer_process_unverified');
  };
  const windowOpen=event=>{
    openingSeen=true;
    if(!processDispatched){refuse('viewer_before_process');return;}
    if(!opening&&formId&&openedUrl===undefined){
      // The live listener chain: the popup comes from the token response's callback.
      if(chain.outside||!chain.inClick&&!dispatchEvidence){refuse('viewer_process_unverified');return;}
      if(chain.steps.length!==CHAIN.length||chain.foreign||chain.order){refuse('viewer_attempt_unverified');return;}
      if(!blank(event.url)&&!VIEWER_URL.test(event.url)){refuse('viewer_ownership_changed');return;}
      openedUrl=event.url;asyncOpen=true;returnedPopup=true;
      return;
    }
    if(!opening||openedUrl!==undefined||!event.userGesture){refuse('viewer_process_unverified');return;}
    if(!blank(event.url)&&!VIEWER_URL.test(event.url)){refuse('viewer_ownership_changed');return;}
    openedUrl=event.url;
  };
  const earlyRequest=req=>{
    if(dispatched||!req.isNavigationRequest())return;
    // The first popup request can arrive before Playwright creates its frame.
    // An extra root viewer request before control admission makes it ambiguous.
    if(!frames&&!req.redirectedFrom()&&VIEWER_URL.test(req.url())){
      attemptCheck.viewer_requests++;
      if(viewerRequest)refuse('viewer_attempt_unverified');
      else viewerRequest=req;
    }
    try{
      const frame=req.frame();
      if(frames&&postbackWindow&&frame!==viewer.mainFrame()){
        // Our Export click re-renders the control frame by a viewer-origin postback.
        if(frame===control?++postbackRequests>2||!approved(req.url()):!approved(req.url())&&!blank(req.url()))refuse('download_before_ok');
        return;
      }
      if(frames){
        // Diagnostics only: which admitted frame navigated before OK, and how.
        const i=frames.indexOf(frame);
        if((attemptCheck.early_navs??=[]).length<4)attemptCheck.early_navs.push({role:i<0?'unknown':roles[i],method:req.method()==='POST'?'post':req.method()==='GET'?'get':'other',
          same_url:i>=0&&req.url()===urls[i],viewer_origin:approved(req.url()),stage:stopReceipt?'receipt':'before_ok',step:attemptCheck.step??'none'});
        if(frame===control)refuse('download_before_ok');
        if(frame===viewer.mainFrame())invalidate();
        return;
      }
      if(!req.redirectedFrom())preControlRequests.set(frame,(preControlRequests.get(frame)??0)+1);
    }catch{/* The popup's first request may precede its Playwright frame. */}
  };
  const earlyDownload=()=>{if(!dispatched){reason??='download_before_ok';invalidate();}};
  const navigation=frame=>{
    const url=frame.url();
    if(frames){if(!postbackWindow||frame===viewer.mainFrame())invalidate();return;}
    if(frame===viewer.mainFrame()){
      if(href||!blank(url)&&!VIEWER_URL.test(url))invalidate();
      else if(VIEWER_URL.test(url))href=url;
    }else if(frame===control){
      if(controlHref&&controlHref!==url||!blank(url)&&!approved(url))invalidate();
      else if(!blank(url))controlHref=url;
    }
  };
  const detached=frame=>{if(frame===control||frames&&!postbackWindow)invalidate();};
  const attached=()=>{if(frames&&!postbackWindow)invalidate();};
  const closed=p=>{
    if(closing&&p===viewer)closedDuringCleanup=true;
    else invalidate();
  };
  const watchPage=p=>{
    if(baseline.includes(p)||opened.has(p))return;
    observed.add(p);opened.add(p);pending.add(p);
    pageObserved(true);
    p.on('close',closed);
    if(!processDispatched)refuse('viewer_before_process');
    else if(openedUrl===undefined||opened.size>1||p.isClosed())invalidate();
    else void p.opener().then(source=>{if(source!==opener)invalidate();},invalidate);
  };
  const popup=p=>{
    watchPage(p);
    if(viewer){if(viewer!==p)invalidate();return;}
    viewer=p;
    viewer.on('framenavigated',navigation);viewer.on('frameattached',attached);viewer.on('framedetached',detached);
    viewer.on('crash',invalidate);
    viewer.on('download',earlyDownload);
    if(viewer.isClosed())invalidate();else navigation(viewer.mainFrame());
  };
  const native=d=>{if(d.page()===opener||!baseline.includes(d.page()))invalidate();};
  const openerNavigation=frame=>{if(processMarker&&frame===opener.mainFrame())invalidate();};
  const contextClosed=()=>{invalidate();stop();};
  function stop(){
    if(stopped)return;stopped=true;
    watchers.delete(stop);
    ctx.off('page',watchPage);ctx.off('request',earlyRequest);ctx.off('dialog',native);ctx.off('close',contextClosed);
    opener.off('popup',popup);opener.off('framenavigated',openerNavigation);
    for(const p of baseline){p.off('close',invalidate);p.off('crash',invalidate);}
    for(const p of opened)p.off('close',closed);
    viewer?.off('framenavigated',navigation);viewer?.off('frameattached',attached);viewer?.off('framedetached',detached);
    viewer?.off('crash',invalidate);viewer?.off('download',earlyDownload);
    stopReceipt?.();
    for(const {element} of csvSections)void element.dispose().catch(()=>{});
    void session?.detach().catch(()=>{});
  }
  watchers.add(stop);
  ctx.on('page',watchPage);ctx.on('request',earlyRequest);ctx.on('dialog',native);ctx.on('close',contextClosed);
  opener.on('popup',popup);opener.on('framenavigated',openerNavigation);
  for(const p of baseline){p.on('close',invalidate);p.on('crash',invalidate);}

  const inventory=(withViewer=false)=>r.ctx===ctx&&samePages(withViewer?[...baseline,viewer]:baseline,ctx.pages());
  const listening=bounded(async()=>{
    session=await ctx.newCDPSession(opener);
    if(stopped){await session.detach();return false;}
    session.on('Runtime.consoleAPICalled',processDispatch);session.on('Page.windowOpen',windowOpen);
    session.on('Runtime.executionContextCreated',({context})=>{
      if(context.auxData?.isDefault)mainWorlds.set(context.id,context.auxData.frameId);
    });
    session.on('Runtime.executionContextDestroyed',({executionContextId})=>mainWorlds.delete(executionContextId));
    session.on('Runtime.executionContextsCleared',()=>mainWorlds.clear());
    if(formId){
      session.on('Network.requestWillBeSent',chainRequest);
      session.on('Network.loadingFinished',chainFinished);
    }
    await Promise.all([session.send('Runtime.enable'),session.send('Page.enable'),
      ...(formId?[session.send('Network.enable',{maxPostDataSize:262144})]:[])]);
    return !stopped&&!changed;
  });
  function chainRequest({requestId,request,frameId,loaderId,redirectResponse}){
    const step=formOrigin&&URL.canParse(request.url)&&new URL(request.url).origin===formOrigin?chainStep(request.url):null;
    if(!step||frames||stopped)return;
    if(!processDispatched){chain.before++;refuse('viewer_attempt_unverified');return;}
    if(redirectResponse||frameId!==openerFrame?.id||loaderId!==openerFrame?.loaderId)chain.foreign=true;
    if(chain.steps.length>=CHAIN.length||CHAIN[chain.steps.length]!==step)chain.order=true;
    chain.steps.push({step,requestId});
    if(chain.foreign||chain.order){refuse('viewer_attempt_unverified');return;}
    chain.bodies.set(step,typeof request.postData==='string'?Promise.resolve(request.postData):
      request.hasPostData?session.send('Network.getRequestPostData',{requestId}).then(x=>x.postData,()=>null):Promise.resolve(null));
  }
  function chainFinished({requestId}){
    const entry=chain.steps.find(s=>s.requestId===requestId);
    if(!entry||chain.responses.has(entry.step))return;
    chain.responses.set(entry.step,session.send('Network.getResponseBody',{requestId})
      .then(({body,base64Encoded})=>base64Encoded?Buffer.from(body,'base64').toString('utf8'):body,()=>null));
  }
  // Causal proof of the presubmit: the page marker (sent while the click dispatches), or
  // exactly one presubmit whose resource-timing start lies at or after the accepted click and
  // within CLICK_CHAIN_MS of the end of its dispatch. Live PCNX sends it about 70 ms after a
  // 13 ms dispatch; a later chain is not attributed to the click and is refused.
  // resource-timing start lies inside the accepted click's dispatch window.
  const readEvidence=()=>bounded(async()=>dispatchEvidence?await dispatchEvidence.evaluate(f=>f()):null);
  const timedInClick=ev=>!!ev&&typeof ev.t0==='number'&&typeof ev.t1==='number'&&ev.starts.length===1&&
    ev.starts[0]>=ev.t0&&ev.starts[0]<=ev.t1+CLICK_CHAIN_MS&&ev.matched<=1;
  const dispatchProven=async()=>!chain.outside&&(chain.inClick||timedInClick(await readEvidence()));
  // The viewer must carry the token that this click's own chain returned.
  const tokenBound=url=>bounded(async()=>{
    if(!asyncOpen||!VIEWER_URL.test(url)||chain.steps.length!==CHAIN.length||chain.foreign||chain.order||!await dispatchProven())return false;
    const query=new URL(url).searchParams,token=query.get('reportTokenID'),guid=query.get('statelessGuid');
    const [bodies,responses]=await Promise.all([Promise.all(CHAIN.map(s=>chain.bodies.get(s))),Promise.all(CHAIN.map(s=>chain.responses.get(s)))]);
    const response=responses[2];
    if(!token||typeof response!=='string'||!namesForm(bodies[2],formId))return false;
    const issued=leaves(parsed(response)??response);
    if(!issued.has(token))return false;
    // The token request names the viewer's form session, and each step is tied to the one before.
    const tokenGuid=parsed(bodies[2])?.statelessGuid;
    if(tokenGuid!==undefined&&tokenGuid!==guid)return false;
    return chainLinks(bodies,responses).every(Boolean);
  });
  // A step is tied to its predecessor when it reuses the predecessor's statelessGuid, uses a
  // statelessGuid the predecessor's response issued, or its body carries a value that response returned.
  function chainLinks(bodies,responses){
    return [1,2].map(i=>{
      const body=bodies[i],prev=responses[i-1];
      if(typeof body!=='string')return false;
      const g=parsed(body)?.statelessGuid,pg=parsed(bodies[i-1])?.statelessGuid;
      const prevLeaves=typeof prev==='string'?leaves(parsed(prev)??prev):new Set();
      return g!==undefined&&(g===pg||prevLeaves.has(g))||[...prevLeaves].some(v=>v.length>=12&&body.includes(v));
    });
  }
  const chainShape=async()=>{
    const out={before:chain.before,steps:chain.steps.length,in_click:chain.inClick,outside:chain.outside,foreign:chain.foreign,
      order:chain.order,async_open:asyncOpen,blank_open:openedUrl!==undefined&&blank(openedUrl),admission:{...attemptCheck}};
    try{
      const ev=await readEvidence();
      if(ev&&typeof ev==='object'){
        const n=x=>Number.isSafeInteger(x)?x:0,ms=x=>Number.isFinite(x)?Math.round(x):null;
        out.page={opens:n(ev.opens),sends:n(ev.sends),fetches:n(ev.fetches),matched:n(ev.matched),wrapped:ev.wrapped===true,
          observer:ev.observer===true,t1_bubble:ev.t1_bubble===true,starts:Array.isArray(ev.starts)?ev.starts.length:0,
          dispatch_ms:ms(ev.t1-ev.t0),start_offset_ms:Array.isArray(ev.starts)&&ev.starts.length?ms(ev.starts[0]-ev.t0):null,
          timed_in_window:timedInClick(ev)};
      }
    }catch{/* diagnostics only */}
    try{
      const bodies=await bounded(()=>Promise.all(CHAIN.map(s=>chain.bodies.get(s)??null)));
      const responses=await bounded(()=>Promise.all(CHAIN.map(s=>chain.responses.get(s)??null)));
      if(!Array.isArray(bodies)||!Array.isArray(responses))return out;
      const dates=[...dateForms(request?.start_date),...dateForms(request?.end_date)];
      CHAIN.forEach((s,i)=>{
        const body=bodies[i],json=parsed(body);
        out[s]={body:typeof body==='string',json:json!==undefined,
          keys:json&&typeof json==='object'?Object.keys(json).slice(0,12).map(k=>k.replace(/[^\w]/g,'').slice(0,40)):[],
          names_form:namesForm(body,formId),names_date:typeof body==='string'&&dates.some(d=>body.includes(d)),
          names_program:typeof body==='string'&&(request?.programs??[]).some(p=>p&&body.includes(p)),
          response:typeof responses[i]==='string',
          response_keys:(j=>j&&typeof j==='object'?Object.keys(j).slice(0,12).map(k=>k.replace(/[^\w]/g,'').slice(0,40)):[])(parsed(responses[i]))};
        if(i>0&&typeof responses[i-1]==='string'&&typeof body==='string')
          out[s].carries_previous_response=[...leaves(parsed(responses[i-1])??responses[i-1])].some(v=>v.length>=12&&body.includes(v));
      });
      if(href){
        const q=new URL(href).searchParams;
        out.viewer_params=[...q.keys()].slice(0,8).map(k=>k.replace(/[^\w]/g,'').slice(0,40));
        out.viewer_token_issued=typeof responses[2]==='string'&&leaves(parsed(responses[2])??responses[2]).has(q.get('reportTokenID')??'');
        out.viewer_guid_in_chain=bodies.some(b=>parsed(b)?.statelessGuid===q.get('statelessGuid'));
        const g=bodies.map(b=>parsed(b)?.statelessGuid);
        out.step_guid_matches_viewer=g.map(x=>x===undefined?null:x===q.get('statelessGuid'));
        out.step_guid_matches_previous=g.map((x,i)=>i===0||x===undefined?null:x===g[i-1]);
        out.step_guid_issued_by_previous=g.map((x,i)=>i===0||x===undefined||typeof responses[i-1]!=='string'?null:leaves(parsed(responses[i-1])??responses[i-1]).has(x));
        out.chain_links=chainLinks(bodies,responses);
        out.viewer_guid_every_step=bodies.map(b=>parsed(b)?.statelessGuid).filter(g=>g!==undefined).every(g=>g===q.get('statelessGuid'));
      }
    }catch{/* diagnostics only */}
    return out;
  };
  async function process(element,verify=null){
    if(!element||!await listening||r.page!==opener||!inventory()||processMarker||changed){refuse('viewer_process_unverified');return false;}
    processMarker=crypto.randomUUID();
    let activation,click,allowNamed=false;
    try{
      const noPendingPopup=await bounded(async()=>{
        if(await element.ownerFrame()!==opener.mainFrame())return false;
        const {targetInfo}=await session.send('Target.getTargetInfo'),{frameTree}=await session.send('Page.getFrameTree');
        const {targetInfos}=await session.send('Target.getTargets');
        openerTarget=targetInfo;openerFrame=frameTree.frame;priorTargets=new Set(targetInfos.map(t=>t.targetId));
        allowNamed=baseline.length===1&&targetInfos.filter(t=>t.type==='page'&&t.browserContextId===targetInfo.browserContextId).length===1;
        return openerTarget.type==='page'&&openerTarget.browserContextId&&openerFrame.id&&openerFrame.loaderId&&priorTargets.has(openerTarget.targetId)&&
          !targetInfos.some(t=>t.type==='page'&&t.openerId===openerTarget.targetId);
      });
      if(!noPendingPopup){
        for(const p of baseline)if(p!==opener&&await p.opener()===opener){observed.add(p);pending.add(p);}
        openingSeen=true;refuse('viewer_before_process');return false;
      }
      activation=await element.evaluateHandle((el,{href,marker,verify,allowNamed,viewerPattern,chainProof})=>{
        const originalDocument=document,formId=el.id;
        const name=e=>(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent).join(' ')||
          e.getAttribute('aria-label')||e.innerText||e.value||'').trim();
        const matching=()=>[...document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]')]
          .filter(e=>e.checkVisibility({visibilityProperty:true})&&name(e)==='Process');
        const fields=()=>[...document.querySelectorAll('input:not([type="hidden"],[type="button"],[type="submit"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="option"]')]
          .filter(e=>e.checkVisibility({visibilityProperty:true})).map(e=>[e,e.value,e.checked,e.selectedIndex,e.textContent,e.classList.contains('ui-state-highlight')]);
        const initial=verify?null:fields();
        const sameFields=()=>{
          const live=fields(),buttons=matching();
          return buttons.length===1&&buttons[0]===el&&live.length===initial.length&&live.every((row,i)=>row.every((v,j)=>v===initial[i][j]));
        };
        const valid=()=>location.href===href&&el.ownerDocument===originalDocument&&el.isConnected&&el.id===formId&&
          el.checkVisibility({visibilityProperty:true})&&!el.matches(':disabled')&&!el.closest('[aria-disabled="true"],[inert]')&&
          name(el)==='Process'&&(verify||sameFields());
        const handler=el.onclick,descriptor=Object.getOwnPropertyDescriptor(window,'open'),nativeOpen=descriptor?.value;
        if(typeof nativeOpen!=='function'||!descriptor.writable||
          !/^function open\(\) \{ \[native code\] \}$/.test(Function.prototype.toString.call(nativeOpen)))return null;
        let armed=true,clicked=false,accepted,handling=false,opened=false,blankPopup,blankName,destination;
        const emit=console.debug.bind(console);
        // Keep a JavaScript frame on the stack around the existing IDL handler.
        // A Promise or timer completion cannot run inside this synchronous scope,
        // even in Chromium when window.event still exposes the trusted click.
        const wrappedHandler=function(event){
          if(!armed||event!==accepted||event.currentTarget!==el||this!==el)return Reflect.apply(handler,this,arguments);
          handling=true;
          try{return Reflect.apply(handler,this,arguments);}
          finally{handling=false;}
        };
        const wrappedOpen=function(){
          const inClick=armed&&accepted&&window.event===accepted&&accepted.eventPhase!==0;
          if(!inClick||!handling)return Reflect.apply(nativeOpen,this,arguments);
          const target=arguments[1];
          const newTarget=target===undefined||target===''||typeof target==='string'&&target.toLowerCase()==='_blank';
          if(!newTarget&&!(allowNamed&&typeof target==='string'&&/^[a-zA-Z][\w.-]{0,63}$/.test(target)&&target!==window.name)){
            emit(marker,'target_unverified');return null;
          }
          if(opened){
            // A synchronous reopen into the exact WindowProxy supplies a destination
            // for an otherwise blank popup. A later callback cannot supply this proof.
            const url=arguments[0];
            if(blankPopup&&target===blankName&&!destination&&arguments.length===2&&
              typeof url==='string'&&new RegExp(viewerPattern).test(url)){
              const popup=Reflect.apply(nativeOpen,this,arguments);
              if(popup===blankPopup&&!popup.closed){destination=url;return popup;}
              emit(marker,'multiple');return popup;
            }
            emit(marker,'multiple');return Reflect.apply(nativeOpen,this,arguments);
          }
          opened=true;emit(marker,'open');
          const popup=Reflect.apply(nativeOpen,this,arguments);
          if(!newTarget&&popup&&!popup.closed&&(arguments[0]===''||arguments[0]==='about:blank')){
            blankName=target;blankPopup=popup;
          }
          emit(marker,popup&&!popup.closed?'returned':'unreturned');
          return popup;
        };
        // Live PCNX sends formPresubmit from its Process listener while the click is still
        // dispatching (eventPhase is not NONE). A timer or an earlier task cannot run then.
        const proto=XMLHttpRequest.prototype,xOpen=proto.open,xSend=proto.send,nativeFetch=window.fetch;
        const urls=new WeakMap();
        const presubmit=url=>{
          try{const u=new URL(url,location.href);return u.origin===location.origin&&u.pathname.split('/').pop()==='formPresubmit';}
          catch{return false;}
        };
        // Counters and the dispatch window are diagnostics plus a second in-click signal:
        // the presubmit's resource-timing start must fall inside the accepted click's dispatch.
        const seen={opens:0,sends:0,fetches:0,matched:0,t0:null,t1:null,t1_bubble:false,starts:[],observer:false,wrapped:false};
        if(chainProof&&typeof PerformanceObserver==='function')try{
          new PerformanceObserver(list=>{for(const e of list.getEntries())if(seen.t0!==null&&presubmit(e.name)&&seen.starts.length<8)seen.starts.push(e.startTime);})
            .observe({type:'resource'});
          seen.observer=true;
        }catch{/* no resource timing */}
        const ended=()=>{if(seen.t0!==null&&seen.t1===null)seen.t1=performance.now();};
        const bubbleEnd=event=>{if(event===accepted&&seen.t1===null){seen.t1=performance.now();seen.t1_bubble=true;}};
        const note=url=>{
          if(armed&&chainProof&&clicked&&presubmit(url))seen.matched++;
          if(!armed||!chainProof||!clicked||!presubmit(url))return;
          // After the dispatch, the timing window decides; only an in-dispatch send is marked.
          if(accepted&&accepted.eventPhase!==0)emit(marker,'presubmit');
        };
        const wrappedXOpen=function(method,url){seen.opens++;urls.set(this,String(url));return Reflect.apply(xOpen,this,arguments);};
        const wrappedXSend=function(){seen.sends++;note(urls.get(this));return Reflect.apply(xSend,this,arguments);};
        const wrappedFetch=function(input){
          seen.fetches++;
          note(typeof Request==='function'&&input instanceof Request?input.url:String(input));
          return Reflect.apply(nativeFetch,this,arguments);
        };
        if(chainProof){
          proto.open=wrappedXOpen;proto.send=wrappedXSend;
          if(typeof nativeFetch==='function')window.fetch=wrappedFetch;
          seen.wrapped=proto.open===wrappedXOpen&&proto.send===wrappedXSend;
          window.addEventListener('click',bubbleEnd,false);
        }
        const restore=()=>{
          armed=false;
          if(handler&&el.onclick===wrappedHandler)el.onclick=handler;
          if(window.open===wrappedOpen)Object.defineProperty(window,'open',descriptor);
          if(proto.open===wrappedXOpen)proto.open=xOpen;
          if(proto.send===wrappedXSend)proto.send=xSend;
          if(window.fetch===wrappedFetch)window.fetch=nativeFetch;
          window.removeEventListener('click',bubbleEnd,false);
          window.removeEventListener('click',observe,true);
        };
        const observe=event=>{
          const path=event.composedPath(),original=path.includes(el);
          if(!original&&!path.some(e=>e instanceof Element&&(formId&&e.id===formId||
            e.matches('button,[role="button"],input[type="button"],input[type="submit"]')&&name(e)==='Process')))return;
          if(!original||!armed||clicked||!event.isTrusted||event.button!==0||event.detail!==1||!valid()||
            el.onclick!==(handler?wrappedHandler:null)||window.open!==wrappedOpen||verify&&!verify.arm()){
            event.preventDefault();event.stopImmediatePropagation();return;
          }
          clicked=true;accepted=event;seen.t0=event.timeStamp;setTimeout(ended,0);emit(marker,'click');
        };
        if(handler)el.onclick=wrappedHandler;
        window.open=wrappedOpen;
        window.addEventListener('click',observe,true);
        return {proof:()=>({clicked,destination}),evidence:()=>({...seen,starts:[...seen.starts]}),revoke:()=>{armed=false;},restore};
      },{href:opener.url(),marker:processMarker,verify,allowNamed,viewerPattern:VIEWER_URL.source,chainProof:!!formId});
      if(!await activation.evaluate(a=>!!a)||changed||r.page!==opener||!inventory()){
        refuse('viewer_process_unverified');return false;
      }
      click=element.click({timeout:5000});
      await wait(click);
      const {clicked,destination}=await activation.evaluate(a=>a.proof());
      if(formId)dispatchEvidence=await activation.evaluateHandle(a=>a.evidence);
      if(blank(openedUrl)&&VIEWER_URL.test(destination??''))blankDestination=destination;
      if(!clicked)refuse('viewer_process_unverified');
      return clicked&&processDispatched&&!changed;
    }catch{
      if(!changed)refuse('viewer_process_unverified');
      return false;
    }finally{
      if(activation){
        await bounded(()=>activation.evaluate(a=>a?.revoke()));
        await bounded(async()=>{
          await Promise.resolve(click).catch(()=>{});
          await activation.evaluate(a=>a?.restore()).catch(()=>{});
          await activation.dispose().catch(()=>{});
        });
      }
    }
  }
  const current=()=>!blocked&&!changed&&!stopped&&r.page===opener&&viewer&&!viewer.isClosed()&&viewer.url()===href&&inventory(true)&&
    boundPopup===viewer&&frames&&samePagesForFrames();
  function samePagesForFrames(){
    const live=viewer.frames();
    return live.length===frames.length&&frames.every((f,i)=>live.includes(f)&&!f.isDetached()&&f.url()===urls[i]);
  }
  // roles: main page, control frame (#Viewer), report content frame, invisible secondary frames.
  // controlSrc: the #Viewer element's address at first admission; a postback inside the frame keeps it.
  let roles=[],writtenOrigin=false,controlSrc=null;
  const frameInput=(href,i)=>({href,control:roles[i]==='control',blockers,xlsx,format,hidden:roles[i]==='secondary',expectOrigin:viewerOrigin,written:roles[i]==='content'&&writtenOrigin,writerHref:urls[roles.indexOf('control')]??null,
    child:roles[i]==='main'?{href:controlSrc??urls[roles.indexOf('control')],selector:'iframe#Viewer',extras:[]}:
      roles[i]==='control'&&roles.includes('content')?{href:urls[roles.indexOf('content')],selector:'iframe[id$="_iframe"]',extras:urls.filter((u,j)=>roles[j]==='secondary')}:null});
  const probe=()=>bounded(async()=>{
    if(!current()||await viewer.opener()!==opener)return false;
    return await opaqueShadowClear(viewer,{frameUrls:urls,frameProbe:clearDocument,frameInputs:urls.map(frameInput)})&&
      (await Promise.all([...selects.map(verifySelect),...csvSections.map(verifySection)])).every(Boolean)&&!!current();
  });
  const clear=async()=>{
    const ok=await probe();
    if(!ok){
      if(!attemptCheck.surface&&frames)attemptCheck.surface={current:!!current(),opener:await bounded(async()=>await viewer.opener()===opener),
        frames:await Promise.all(frames.map((f,i)=>bounded(()=>f.evaluate(clearDocument,{...frameInput(urls[i],i),diag:true})).then(v=>v===true?'clear':typeof v==='string'?v:'unreadable',()=>'unreadable'))),
        // Export-panel field inventory: element kind and the vendor's UI label only.
        panel_fields:await bounded(()=>control.evaluate(()=>{
          const vis=e=>e.checkVisibility({visibilityProperty:true});
          const label=e=>(e.getAttribute('aria-label')||e.labels?.[0]?.innerText||e.closest('label')?.innerText||e.parentElement?.innerText||'').trim().replace(/\s+/g,' ').replace(/\d/g,'9').slice(0,40);
          return [...document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="checkbox"],[role="radio"]')]
            .filter(vis).slice(0,24).map(e=>({tag:e.localName,type:e.type||e.getAttribute('role')||'',id:(e.id||'').replace(/\d/g,'9').slice(0,40),name:(e.name||'').replace(/\d/g,'9').slice(0,40),label:label(e)}));
        })),
        selects:selects.length,sections:csvSections.length,live_frames:viewer.frames().length,known_frames:frames.length,frames_same:samePagesForFrames(),
        shadow:await bounded(()=>opaqueShadowClear(viewer,{frameUrls:urls,frameProbe:()=>true,frameInputs:urls.map(frameInput),onFail:code=>{attemptCheck.shadow_fail??=code;}})),
        probe_shadow:await bounded(()=>opaqueShadowClear(viewer,{frameUrls:urls,frameProbe:clearDocument,frameInputs:urls.map(frameInput),onFail:code=>{attemptCheck.probe_shadow_fail??=code;}}))};
      reason??='viewer_surface_unverified';blocked=true;
    }
    return ok;
  };
  const wait=promise=>Promise.race([promise,interrupted]);
  const popupCurrent=p=>!changed&&!stopped&&p===viewer&&r.page===opener&&inventory(true);
  async function bindPopup(p){
    if(boundPopup===p)return popupCurrent(p);
    const proven=await bounded(async()=>{
      if(!popupCurrent(p)||!returnedPopup||await p.opener()!==opener)return false;
      const cdp=await ctx.newCDPSession(p);
      try{
        const {targetInfo}=await cdp.send('Target.getTargetInfo');
        const {targetInfos}=await session.send('Target.getTargets');
        const {frameTree}=await session.send('Page.getFrameTree');
        const matches=t=>t.type==='page'&&t.openerId===openerTarget.targetId&&t.openerFrameId===openerFrame.id&&
          t.browserContextId===openerTarget.browserContextId&&!priorTargets.has(t.targetId);
        const created=targetInfos.filter(t=>t.type==='page'&&t.browserContextId===openerTarget.browserContextId&&!priorTargets.has(t.targetId));
        return matches(targetInfo)&&created.length===1&&created[0].targetId===targetInfo.targetId&&
          frameTree.frame.id===openerFrame.id&&frameTree.frame.loaderId===openerFrame.loaderId;
      }finally{await cdp.detach().catch(()=>{});}
    });
    if(proven&&popupCurrent(p)){boundPopup=p;return true;}
    refuse('viewer_ownership_unverified');return false;
  }
  const requiresResultScope=()=>asyncOpen||blank(openedUrl);
  const resultScopeClear=()=>!requiresResultScope()||scopeAccepted;
  // Pin the frames under the admitted control frame by role (admission and owned postback re-admission).
  async function admitFrames(main,remaining){
    const children=control.childFrames();
    // The report content frame is the one whose element id ends in _iframe; others are secondary.
    const ids=await Promise.all(children.map(f=>bounded(async()=>{const el=await f.frameElement();try{return await el.getAttribute('id');}finally{await el.dispose();}})));
    const contentIndex=ids.filter(id=>typeof id==='string'&&id.endsWith('_iframe')).length===1?ids.findIndex(id=>typeof id==='string'&&id.endsWith('_iframe')):children.length===1?0:-1;
    if(children.length&&contentIndex<0){attemptCheck.controls='content_unidentified';return false;}
    const content=children[contentIndex],secondary=children.filter((f,i)=>i!==contentIndex);
    attemptCheck.children=children.map((f,i)=>({content:i===contentIndex,id:typeof ids[i]!=='string'?'none':ids[i].endsWith('_iframe')?'iframe_suffix':'other',url:(u=>u===''||u==='about:blank'?'blank':URL.canParse(u)&&new URL(u).origin===viewerOrigin?'viewer':'other')(f.url())}));
    attemptCheck.controls='parent_check';attemptCheck.control_parent_main=control.parentFrame()===main;attemptCheck.control_parent_null=control.parentFrame()===null;
    attemptCheck.viewer_frames=viewer.frames().length;attemptCheck.control_children=control.childFrames().length;
    if(control.parentFrame()!==main)return false;
    attemptCheck.controls='past_parent';
    attemptCheck.controls='content_load';
    // Live PCNX writes the report into an about:blank content frame that inherits the viewer
    // origin from its creator; it never navigates. Wait briefly for a navigation, then admit a
    // blank content frame only when its document has the viewer origin.
    let writtenContent=false;writtenOrigin=false;
    if(content&&blank(content.url())){
      await wait(content.waitForURL(url=>url.origin===viewerOrigin,{waitUntil:'domcontentloaded',timeout:Math.min(5000,remaining())})).catch(error=>{if(error?.name!=='TimeoutError')throw error;});
      if(blank(content.url())){
        const origin=await bounded(()=>content.evaluate(()=>self.origin));
        attemptCheck.content_origin=origin===viewerOrigin?'viewer':typeof origin==='string'?'other':'unreadable';
        if(origin!==viewerOrigin){attemptCheck.controls='content_origin';return false;}
        writtenContent=true;writtenOrigin=true;
      }
    }
    if(content&&!writtenContent)await wait(content.waitForLoadState('domcontentloaded',{timeout:remaining()}));
    frames=[main,control,...children];urls=frames.map(f=>f.url());
    controlSrc??=urls[1];
    await repinSelects();
    roles=['main','control',...children.map(f=>f===content?'content':'secondary')];
    attemptCheck.secondary_frames=secondary.length;
    attemptCheck.controls='requests';
    if(frames.some(f=>(preControlRequests.get(f)??0)>1)){refuse('download_before_ok');return false;}
    attemptCheck.controls='surface';
    attemptCheck.frame_urls=urls.map(u=>approved(u)?'viewer':blank(u)?'blank':!URL.canParse(u)?'unparsable':new URL(u).origin===formOrigin?'pcnx':new URL(u).protocol==='https:'?'other_https':'other');
    attemptCheck.content_frame=!!content;attemptCheck.control_children=control.childFrames().length;
    if(!urls.every((u,i)=>approved(u)||(roles[i]==='secondary'||roles[i]==='content'&&writtenContent)&&blank(u))||!await clear()){blocked=true;return false;}
    return true;
  }
  const waitForControls=async(p,timeout)=>{
    try{return await admitControls(p,timeout);}
    catch(error){attemptCheck.controls_error=error?.name==='TimeoutError'?'timeout':error?.message==='The report viewer requires review.'?'interrupted':'other';throw error;}
    finally{attemptCheck.reason_at_exit=reason??null;}
  };
  const admitControls=async(p,timeout)=>{
    attemptCheck.controls='bind';
    if(!await bindPopup(p)||!href||p.url()!==href){
      refuse('viewer_ownership_unverified');return null;
    }
    if(asyncOpen&&!await dispatchProven()){refuse('viewer_process_unverified');return null;}
    const destined=asyncOpen?(blank(openedUrl)||openedUrl===href)&&await tokenBound(href):
      blank(openedUrl)?blankDestination===href:openedUrl===href;
    const requestFrame=await bounded(async()=>viewerRequest.frame()===p.mainFrame()),requestAnswered=await bounded(async()=>!!await viewerRequest.response());
    Object.assign(attemptCheck,{request_present:!!viewerRequest,request_url_matches:viewerRequest?.url()===href,destined,
      request_main_frame:requestFrame,request_answered:requestAnswered,popup_current:popupCurrent(p),
      href_token_issued:asyncOpen?await tokenBound(href):null});
    if(viewerRequest?.url()!==href||!destined||!requestFrame||!requestAnswered||!popupCurrent(p)){
      refuse('viewer_attempt_unverified');return null;
    }
    attemptCheck.controls='selector';
    const start=performance.now(),holder=await wait(p.waitForSelector('iframe#Viewer',{state:'visible',timeout}));
    attemptCheck.controls='content_frame';
    try{control=await holder.contentFrame();if(!control){attemptCheck.controls='no_control_frame';return null;}navigation(control);}
    finally{await holder.dispose();}
    const remaining=()=>Math.max(1,timeout-(performance.now()-start));
    attemptCheck.controls='export_button';
    await wait(control.getByRole('button',{name:'Export',exact:true}).waitFor({state:'visible',timeout:remaining()}));
    if(!await admitFrames(p.mainFrame(),remaining))return null;
    registered.set(viewer,{kind,clear:()=>resultScopeClear()&&clear(),current:()=>resultScopeClear()&&current()});
    return control;
  };
  const verifySelect=({element,pin,selector,label,selected})=>element.evaluate((el,{pin,selector,label,selected})=>{
    const {option,value}=pin;
    return el.isConnected&&el===document.querySelector(selector)&&document.querySelectorAll(selector).length===1&&
      el.checkVisibility({visibilityProperty:true})&&!el.multiple&&!el.matches(':disabled')&&
      option?.closest('select')===el&&!option.matches(':disabled')&&option.label===label&&option.value===value&&
      [...el.options].filter(o=>o.label===label||o.value===value).length===1&&
      (!selected||el.selectedOptions.length===1&&el.selectedOptions[0]===option);
  },{pin,selector,label,selected});
  // Run one action (the Export click) that may re-render the admitted control frame by a
  // viewer-origin postback, then re-admit the same popup, page and #Viewer frame from scratch.
  async function ownedPostback(action,timeout=60000){
    if(!frames||stopped||changed)return false;
    postbackWindow=true;postbackRequests=0;
    const start=performance.now(),remaining=()=>Math.max(1,timeout-(performance.now()-start));
    // The control frame's next committed navigation, armed before the action.
    let onCommit;const committed=new Promise(resolve=>{onCommit=f=>{if(f===control)resolve();};viewer.on('framenavigated',onCommit);});
    try{
      await wait(action());
      // A change handler's postback can start just after the action returns.
      for(const until=performance.now()+1500;!postbackRequests&&performance.now()<until&&!changed;)await new Promise(r=>setTimeout(r,50));
      if(postbackRequests){
        await wait(Promise.race([committed,new Promise((_,no)=>setTimeout(()=>no(Object.assign(new Error('Postback did not commit.'),{name:'TimeoutError'})),remaining()))]));
        await wait(control.waitForLoadState('load',{timeout:remaining()}));
      }
    }finally{postbackWindow=false;viewer.off('framenavigated',onCommit);}
    attemptCheck.postbacks=postbackRequests;
    const main=viewer.mainFrame();
    if(changed||viewer.isClosed()||viewer.url()!==href||control.isDetached()||control.parentFrame()!==main||
      main.childFrames().length!==1||main.childFrames()[0]!==control){invalidate();return false;}
    if(!postbackRequests)return await clear();
    controlHref=control.url();
    if(!approved(controlHref)){invalidate();return false;}
    return await admitFrames(main,remaining);
  }
  // A postback replaces the pinned select; pin its successor by the same selector and option label.
  async function repinSelects(){
    for(const b of selects){
      if(await bounded(()=>b.element.evaluate(e=>e.isConnected))===true)continue;
      const element=await control.locator(b.selector).elementHandle({timeout:2500});
      const pin=await element.evaluateHandle((el,label)=>{const option=[...el.options].find(o=>o.label===label);return {option,value:option?.value};},b.label);
      Object.assign(b,{element,pin});
    }
  }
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
        // The live format list posts back on change; the selection is then re-proved on the new document.
        if(!await ownedPostback(()=>element.selectOption(option.asElement(),{timeout:2500})))return false;
      }finally{await option.dispose();}
      bound.selected=true;
      return await clear();
    }catch{blocked=true;return false;}
  }

  const targetHandle=target=>control.evaluateHandle(clearDocument,{...frameInput(controlHref,1),target});
  async function verifySection({element,target}){
    const current=await targetHandle(target);
    try{return await element.evaluate((el,live)=>el===live&&el.checked,current);}
    finally{await current.dispose();}
  }
  async function configureCsvSections(){
    for(const target of ['report','report-isolate','group','group-isolate']){
      if(!await clear())return false;
      const handle=await targetHandle(target);
      let pinned=false;
      try{
        const radio=handle.asElement();
        if(!radio){if(target.endsWith('-isolate'))continue;return false;}
        await wait(radio.check({timeout:2500}));
        csvSections.push({element:radio,target});
        pinned=true;
      }finally{if(!pinned)await handle.dispose();}
    }
    return await clear();
  }

  // Require a navigation emitted inside the pinned OK handler or a browser
  // default action attributed to that exact element by Chromium.
  async function receive(timeout){
    if(stopReceipt||!await clear())return null;
    const start=performance.now(),requests=new Set();
    const marker=crypto.randomUUID();
    let timer,deliver,deliveries=0,received=false,ok,activation,click,destination;
    const inTime=()=>performance.now()-start<timeout;
    const dispatch=m=>{
      if(m.type()!=='debug'||m.text()!==marker)return;
      if(dispatched||!current()||!inTime())invalidate();
      else dispatched=true;
    };
    const rc=attemptCheck.receipt={navs:[],fail:null};
    const request=req=>{
      try{
        if(dispatched&&req.isNavigationRequest()&&rc.navs.length<6){const i=frames.indexOf(req.frame());
          rc.navs.push({role:i<0?'unknown':roles[i],method:req.method()==='POST'?'post':req.method()==='GET'?'get':'other',viewer_origin:approved(req.url()),redirect:!!req.redirectedFrom(),
            type:(req.headers()['content-type']??'').split(';',1)[0].replace(/[^a-z/-]/g,'').slice(0,40)});}
        if(dispatched&&req.isNavigationRequest()&&req.frame()===control){
          if(!approved(req.url())||requests.size===16){reason??='download_origin_unverified';invalidate();}
          else requests.add(req);
        }
      }catch{/* An unbound request cannot prove receipt. */}
    };
    const failed=req=>{
      if(requests.has(req)&&req.failure()?.errorText!=='net::ERR_ABORTED')refuse('download_origin_unverified');
    };
    const arrival=new Promise(resolve=>{deliver=resolve;});
    const download=dl=>{deliveries++;deliver(dl);};
    const provenance=dl=>{
      const no=code=>{rc.fail??=code;return false;};
      if(!destination)return no('no_destination');
      if(!dispatched)return no('not_dispatched');
      if(dl.page()!==viewer)return no('other_page');
      if(!approved(dl.url()))return no('download_origin');
      if(deliveries!==1)return no('deliveries');
      const matching=[...requests].filter(req=>req.url()===dl.url());
      rc.control_requests=requests.size;rc.matching=matching.length;rc.download_is_destination=dl.url()===destination.url;
      if(matching.length!==1)return no('unmatched_download');
      let count=0,root;
      for(let req=matching[0];req;req=req.redirectedFrom()){
        if(!requests.has(req))return no('chain_outside');
        root=req;count++;
      }
      if(count!==requests.size)return no('extra_requests');
      if(root.url()!==destination.url)return no('root_url');
      if(root.method()!==destination.method)return no('root_method');
      if(destination.method==='GET')return true;
      const body=root.postDataBuffer();
      if(root.headers()['content-type']?.split(';',1)[0]!=='application/x-www-form-urlencoded')return no('post_type');
      if(!body||body.length>maxPostProofBytes)return no('post_body');
      if(formBodyProof(body)===destination.bodyHash)return true;
      // Otherwise the sent body must be the navigation's form data plus exactly the OK element itself.
      const sentList=formBodyProof(body,true),sub=destination.submitter;
      const sha=t=>createHash('sha256').update(t).digest('hex');
      if(Array.isArray(sub)&&sentList.filter(f=>f[0]===sub[0]&&f[1]===sub[1]).length===1&&
        sha(JSON.stringify(sentList.filter(f=>!(f[0]===sub[0]&&f[1]===sub[1]))))===destination.bodyHash)return true;
      rc.sent_names=formBodyFields(body);
      const sent=formBodyProof(body,true),page=rc.page_proof??[];
      rc.value_differs=rc.page_fields?.filter((n,i)=>n===rc.sent_names[i]&&page[i]?.[1]!==sent[i]?.[1]).slice(0,12)??null;
      return no('post_hash');
    };
    ctx.on('request',request);ctx.on('requestfailed',failed);viewer.on('download',download);viewer.on('console',dispatch);
    stopReceipt=()=>{
      receiptCurrent=null;
      ctx.off('request',request);ctx.off('requestfailed',failed);viewer.off('download',download);viewer.off('console',dispatch);
    };
    try{
      ok=await targetHandle('ok');
      if(!ok.asElement()||!await clear()){reason??='export_ok_unverified';return null;}
      activation=await ok.evaluateHandle((el,{href,marker,maxPostProofBytes})=>{
        const nav=window.navigation,handler=el.onclick;
        if(!nav)return null;
        const form=el.closest('form#form1,form#aspnetForm'),nativeSubmit=HTMLFormElement.prototype.submit;
        const pinSubmit=handler&&form&&form.submit===nativeSubmit&&!Object.hasOwn(form,'submit')&&
          /^function submit\(\) \{ \[native code\] \}$/.test(Function.prototype.toString.call(nativeSubmit));
        const values=()=>[...document.querySelectorAll('select,input:not([type="hidden"])')].filter(e=>e.checkVisibility({visibilityProperty:true})).map(e=>[e,e.value,e.checked,e.selectedIndex]);
        const state=values(),originalLabel=(el.getAttribute('aria-label')||el.innerText||el.value||'').trim();
        let armed=true,accepted,handling=false,destination,postback,ambiguous=false,fieldProof=null;
        const emit=console.debug.bind(console);
        const wrapped=function(event){
          if(!armed||event!==accepted||event.currentTarget!==el||this!==el)return Reflect.apply(handler,this,arguments);
          handling=true;
          try{return Reflect.apply(handler,this,arguments);}
          finally{handling=false;}
        };
        const selfPost=()=>form.isConnected&&form.contains(el)&&form.submit===wrappedSubmit&&form.method==='post'&&
          form.enctype==='application/x-www-form-urlencoded'&&
          ['', '_self'].includes(form.target||document.querySelector('base[target]')?.target||'');
        const wrappedSubmit=function(){
          if(armed){
            if(handling&&this===form&&!postback&&!destination&&selfPost())postback=form.action;
            else ambiguous=true;
          }
          try{return Reflect.apply(nativeSubmit,this,arguments);}
          finally{if(postback&&!selfPost())ambiguous=true;}
        };
        async function bodyHash(formData){
          const pairs=[];
          const lines=s=>s.replace(/\r\n?|\n/g,'\r\n');
          let size=0;
          for(const [name,value] of formData){
            if(typeof value!=='string'||(size+=name.length+value.length)>maxPostProofBytes)return null;
            pairs.push([lines(name),lines(value)]);
          }
          // Field-wise proof, independent of the browser's serializer and the form charset:
          // each ASCII name and value by digest, a non-ASCII one by position.
          const hex=async t=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t))),b=>b.toString(16).padStart(2,'0')).join('');
          const ascii=t=>/^[\x00-\x7f]*$/.test(t);
          const proof=[];
          for(const [name,value] of pairs)proof.push([ascii(name)?await hex(name):'non-ascii',ascii(value)?await hex(value):'non-ascii']);
          // The browser adds the accepted OK element itself as the submitter; NavigateEvent.formData omits it.
          const submitter=el.name?[ascii(el.name)?await hex(el.name):'non-ascii',ascii(String(el.value??''))?await hex(String(el.value??'')):'non-ascii']:null;
          fieldProof={proof,submitter,names:pairs.map(([n])=>/^[\w$.:\[\]-]{1,60}$/.test(n)?n:'other')};
          return await hex(JSON.stringify(proof));
        }
        const navigate=event=>{
          if(!armed||!event.isTrusted||event.destination.sameDocument)return;
          const nativeAction=accepted&&event.userInitiated&&event.sourceElement===el;
          const url=event.destination.url,formData=event.formData;
          // Chromium sends the postback navigation after the handler returns,
          // with the actual form and submitted data as its native source.
          const formAction=postback&&event.sourceElement===form&&url===postback&&selfPost()&&form.action===postback&&formData;
          if(destination||postback&&!formAction||!(handling||nativeAction||formAction)){ambiguous=true;return;}
          destination={url,method:formData?'POST':'GET',hash:formData?bodyHash(formData):null};
        };
        const observe=event=>{
          if(!event.composedPath().includes(el))return;
          const live=values();
          if(!armed||accepted||!event.isTrusted||event.button!==0||event.detail!==1||location.href!==href||!el.isConnected||el.onclick!==(handler?wrapped:null)||
            pinSubmit&&form.submit!==wrappedSubmit||!el.checkVisibility({visibilityProperty:true})||el.matches(':disabled')||el.closest('[aria-disabled="true"],[inert]')||
            (el.getAttribute('aria-label')||el.innerText||el.value||'').trim()!==originalLabel||
            live.length!==state.length||live.some((row,i)=>row.some((x,j)=>x!==state[i][j]))){
            event.preventDefault();event.stopImmediatePropagation();return;
          }
          accepted=event;emit(marker);
        };
        if(handler)el.onclick=wrapped;
        if(pinSubmit)Object.defineProperty(form,'submit',{value:wrappedSubmit,writable:true,configurable:true});
        nav.addEventListener('navigate',navigate,true);
        window.addEventListener('click',observe,true);
        return {
          fields:()=>fieldProof,
          state:()=>({accepted:!!accepted,ambiguous,destination:!!destination,postback:!!postback,pin_submit:!!pinSubmit,handler:!!handler,form:!!form}),
          async destination(){
            if(!accepted||ambiguous||!destination)return null;
            const hash=await destination.hash;
            if(ambiguous||destination.method==='POST'&&!hash)return null;
            return {url:destination.url,method:destination.method,bodyHash:hash,submitter:fieldProof?.submitter??null};
          },
          revoke:()=>{armed=false;},
          dispose:()=>{
            if(handler&&el.onclick===wrapped)el.onclick=handler;
            if(pinSubmit&&form.submit===wrappedSubmit)delete form.submit;
            nav.removeEventListener('navigate',navigate,true);
            window.removeEventListener('click',observe,true);
          }
        };
      },{href:controlHref,marker,maxPostProofBytes});
      if(!await activation.evaluate(a=>!!a)||!await clear())return null;
      const expired=new Promise((_,reject)=>{timer=setTimeout(()=>{
        const e=new Error('The report did not produce a verified browser download.');e.name='TimeoutError';reject(e);
      },Math.max(1,timeout-(performance.now()-start)));});
      click=ok.asElement().click({timeout:Math.min(timeout,5000)});
      const receipt=async()=>{
        await click;
        // Native form navigation can arrive after the click command returns.
        // Only inspect the candidate attachment after Chromium delivers it.
        const dl=await arrival;
        destination=await activation.evaluate(a=>a.destination());
        rc.state=await activation.evaluate(a=>a.state()).catch(()=>null);rc.page_fields=await activation.evaluate(a=>a.fields()?.names??null).catch(()=>null);rc.page_proof=await activation.evaluate(a=>a.fields()?.proof??null).catch(()=>null);rc.destination=destination?destination.method.toLowerCase():'none';
        if(!destination||!approved(destination.url)){rc.fail??=destination?'destination_origin':'no_destination';return null;}
        if(!provenance(dl)||!await clear()||await dl.failure())return null;
        const latest=await activation.evaluate(a=>a.destination());
        if(!latest||latest.url!==destination.url||latest.method!==destination.method||latest.bodyHash!==destination.bodyHash)return null;
        return await clear()&&provenance(dl)?dl:null;
      };
      const dl=await Promise.race([wait(receipt()),expired]);
      received=!!dl&&inTime();
      if(received)receiptCurrent=()=>!!current()&&provenance(dl);
      return received?dl:null;
    }catch(error){
      if(!changed&&error.name==='TimeoutError'&&dispatched)throw error;
      reason??='export_ok_unverified';return null;
    }finally{
      if(!received){reason??='download_origin_unverified';blocked=true;}
      clearTimeout(timer);
      if(!received)stopReceipt();
      if(activation){
        await bounded(()=>activation.evaluate(a=>a.revoke()));
        void Promise.resolve(click).catch(()=>{}).then(async()=>{
          try{await activation.evaluate(a=>a.dispose());}catch{/* The old document may be gone. */}
          await activation.dispose().catch(()=>{});
        });
      }
      await ok?.dispose().catch(()=>{});
    }
  }
  return {
    process,
    bindPopup,
    wait,
    waitForControls,
    clear,
    refusal:()=>reason,
    postback:(action,timeout)=>ownedPostback(action,timeout),
    step:name=>{attemptCheck.step=name;},
    chainDiagnostics:()=>formId?chainShape():Promise.resolve(null),
    retain:code=>{reason??=code;blocked=true;},
    selectFormat:label=>select('select#FormatOptions',label),
    selectPageHeader:()=>xlsx&&select('select#Widths','Page Header'),
    configureCsvSections,
    receive,
    receiptCurrent:()=>receiptCurrent?.()===true,
    requiresResultScope,
    acceptResultScope:()=>{
      if(!receiptCurrent?.())return false;
      scopeAccepted=true;
      return true;
    },
    finishWhy:()=>attemptCheck.finish??null,
    async finish({preserve=false}={}){
      const no=code=>{attemptCheck.finish??=code;blocked=true;return false;};
      try{
        if(openingSeen&&!opened.size&&!pending.size)await bounded(()=>firstPage);
        if(!processDispatched&&!opened.size&&!openingSeen&&inventory())return !changed;
        if(!resultScopeClear())return no('scope');
        if(!await clear())return no('surface_'+String(reason??'none').replace(/[^a-z_]/g,'').slice(0,30));
        if(!current())return no('current');
        if(preserve)return true;
        closing=true;await viewer.close();
        const closed=closedDuringCleanup&&viewer.isClosed();
        if(closed)pending.delete(viewer);
        if(!closed)return no('close');if(changed)return no('changed');if(!inventory())return no('inventory');
        return true;
      }catch{return no('error');}
      finally{if(!processDispatched&&!opened.size&&!openingSeen||!changed&&closedDuringCleanup)stop();}
    }
  };
}
