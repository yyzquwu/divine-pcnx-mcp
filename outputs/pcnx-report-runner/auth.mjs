import { localVault } from './vault.mjs';
import {sessionState,sessionOrigin} from './session.mjs';
import {ENTERPRISE, DIVINE} from './billing-auth.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {AsyncResource} from 'node:async_hooks';
import {gateRoute,routingAttempt,routingScope,guardFor,routingExempt,noteRoutingFailure} from './auto-reconnect.mjs';
import {DIALOG_SELECTOR,ReportError} from './report.mjs';
import {switchEvidenceOn,recordSwitchEvidence} from './switch-evidence.mjs';

export const credentialOrigin = url => {
  try { return new URL(url).origin === 'https://login.microsoftonline.com'; } catch { return false; }
};
const visible = loc => loc.isVisible().catch(() => false);
const originClass = s => s === 'https://lasapcpcnx.netsmartcloud.com' ? 'pcnx' : s === 'https://auth.netsmartcloud.com' ? 'netsmart' : s === 'https://login.microsoftonline.com' ? 'microsoft' : 'other';
const pause = () => new Promise(r => setTimeout(r, 100));
// 0.18.45 (h2): Okta / Netsmart verification wording added (Okta Verify, push notifications, security questions).
const MFA_TEXT = /Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator|Okta Verify|push notification|Send push|Push sent|verify it.?s you|Verify with |security question|one.time (pass)?code/i;
// 0.18.45 (H): after an Enterprise click, the system chooser waits this long for the sign-in popup to appear.
export const ENTERPRISE_SETTLE_MS = 1500;

// Locked Home renders both login and unlock controls with the same accessible
// name. Select the observed unlock ID only when the name is ambiguous.
async function enterpriseButton(page) {
  const named=page.getByRole('button',{name:ENTERPRISE,exact:true});
  if(await visible(named))return named;
  const unlock=page.locator('#app-login-niam-unlock-button').filter({hasText:/^Login with Enterprise Credentials$/});
  return await visible(unlock)?unlock:named;
}

export async function prepareAuth() {
  const { cfg, vault } = await localVault();
  const saved = cfg.auto_sign_in && await vault.exists('login');
  let session=null,session_error=false;
  try {if(cfg.reuse_session){const raw=await vault.load('session');session=sessionState(raw);session_error=!!raw&&!session;}} catch {session_error=true;}
  return { cfg, vault, saved, session,session_error };
}

// Runs in the page, in one DOM task. Returns true when the PCNX surface is safe to route on. With an element it also arms
// a one-shot capture listener, so the same check runs in the click's own task: a form or dialog that appeared after this
// call blocks the click. PCNX's own non-interactive waiting dialog and the system chooser are part of sign-in, not review.
function surfaceFence(el,action) {
  const vis=e=>{
    if(!e||!e.isConnected||!e.getClientRects().length)return false;
    const v=getComputedStyle(e).visibility;
    if(!['visible','hidden','collapse'].includes(v))throw Error('Unknown visibility');
    return v!=='hidden';
  };
  // Match Playwright's supported subtree, including every recursively open root. Use this same classification for
  // preparation, the capture event's DOM task and final proof; a positive piercing match must never be waived shallowly.
  const all=(root,selector)=>{
    const found=[...root.querySelectorAll(selector)];
    for(const host of [root,...root.querySelectorAll('*')])if(host.shadowRoot)found.push(...all(host.shadowRoot,selector));
    return found;
  };
  const text=node=>node.nodeType===Node.TEXT_NODE?node.textContent:[...(node.shadowRoot||node).childNodes].map(text).join('');
  const waiting=/^(?:Waiting\s+)?(?:Logging you in|Enterprise authentication in progress)(?:\.{3}|…)\s*$/i;
  // A waiting exception supports static HTML only, not an extensible widget blacklist. Check the root and every
  // light/open-shadow descendant, including hidden content. Explicit/fallback roles, native widgets, focusability,
  // editability (also inherited), ARIA state/value semantics and unsupported markup conservatively require a person.
  // The dialog's own exact role/open attribute is structural; the independently permitted system chooser is unchanged.
  // Chromium CSS editing can be native even when isContentEditable is false. Require a known computed read-only
  // value on each node and its light/open-root ancestry, including hosts; never infer safety from missing APIs.
  const readOnly=n=>{
    try{
      for(;n;n=n.parentElement||n.getRootNode().host){
        if(n.isContentEditable||getComputedStyle(n).getPropertyValue('-webkit-user-modify')!=='read-only')return false;
      }
      return true;
    }catch{return false;}
  };
  const staticWaiting=d=>[d,...all(d,'*')].every(n=>
    n.namespaceURI==='http://www.w3.org/1999/xhtml'&&n.matches(n===d?'div,dialog':'div,span,p,b,strong,i,em,small,br')&&
    readOnly(n)&&n.tabIndex<0&&[...n.attributes].every(a=>
      ['id','class','style','aria-hidden'].includes(a.name)||(n===d&&
        ((a.name==='role'&&/^(dialog|alertdialog)$/.test(a.value))||(a.name==='open'&&n.localName==='dialog')))));
  // 0.18.49 (m-signin): PCNX's real sign-in waiting overlay is Angular Material, not static HTML (Nov 13: the main page
  // showed it while the owned popup waited at the pinned Netsmart ID step, and the fence refused Next). Accepted only as:
  // root mat-dialog-container[aria-label="Waiting"] with role dialog or none, exactly one app-waiting-dialog, whole text
  // (hidden text included) exactly one of the two sign-in phrases, and nothing interactive, focusable or editable on any
  // light/open-shadow descendant. Non-interactive structure (wrappers, a progressbar spinner, svg, Angular attributes) is
  // tolerated; every node must be XHTML or SVG. Any throw refuses (safe() catches). Other dialogs are unchanged.
  // m-signin follow-up: the ring spinner may be a plain XHTML <img> (gif/svg file). Allowed only without usemap/ismap or an
  // on* attribute, outside any link (light/open-shadow ancestry, also above the dialog) and with tabIndex < 0; src is
  // exempt from the attribute blacklist on that img only. Its alt text is not DOM text, so the phrase check is unchanged.
  // The rules exist once, as matRefusal: the first refusing rule as a fixed enum ('none' = accepted). Safety uses
  // matRefusal(d)==='none'; diagnostics read the same enum through surfaceFence('mat_waiting_refusal').
  const MAT_ROLES=['progressbar','presentation','none','img','status'];
  const inLink=n=>{for(let p=n;p;p=p.parentElement||p.getRootNode().host)if(p.localName==='a'||p.localName==='area')return true;return false;};
  const matRefusal=d=>{
    if(d.localName!=='mat-dialog-container'||d.namespaceURI!=='http://www.w3.org/1999/xhtml')return 'tag';
    if(d.getAttribute('aria-label')!=='Waiting')return 'label';
    if(d.hasAttribute('role')&&d.getAttribute('role')!=='dialog')return 'role';
    if(all(d,'app-waiting-dialog').length!==1)return 'hosts';
    if(!waiting.test(text(d).replace(/\s+/g,' ').trim()))return 'text';
    for(const n of [d,...all(d,'*')]){
      const ns=n.namespaceURI;
      if(ns!=='http://www.w3.org/1999/xhtml'&&ns!=='http://www.w3.org/2000/svg')return 'namespace';
      if(!readOnly(n))return 'editable';
      if(n!==d&&!(n.tabIndex<0))return 'tabindex';
      const tag=n.localName,img=tag==='img'&&ns==='http://www.w3.org/1999/xhtml';
      // 0.18.49 review: fencedframe and portal (embedded browsing contexts) are refused too.
      if(['a','area','button','input','select','textarea','option','optgroup','datalist','form','label','fieldset','legend','details','summary','dialog','iframe','frame','frameset','fencedframe','portal','object','embed','audio','video','slot','template','script','style','link','meta','menu','output','progress','meter','canvas','picture','map','foreignobject','foreignObject','use'].includes(tag)||(tag==='img'&&!img))return 'tag';
      if(img&&inLink(n))return 'tag';
      for(const a of n.attributes){
        const name=a.name.toLowerCase();
        if(/^on/.test(name))return 'attribute';
        // 0.18.49 review: any attribute whose local name is href, whatever its namespace prefix (xlink:href, foo:href).
        if(String(a.localName).toLowerCase()==='href'||/(?:^|:)href$/.test(name))return 'attribute';
        if(img&&(name==='usemap'||name==='ismap'))return 'attribute';
        if(img&&['src','alt','width','height','loading','decoding'].includes(name))continue;
        if(['href','xlink:href','src','srcdoc','action','formaction','contenteditable','draggable','autofocus','accesskey','popover','popovertarget','commandfor','command','inert','open','disabled','aria-owns','aria-controls','aria-activedescendant','aria-haspopup','aria-expanded','aria-pressed','aria-checked','aria-selected'].includes(name))return 'attribute';
      }
      if(n===d)continue;
      const roles=(n.getAttribute('role')||'').trim().split(/\s+/).filter(Boolean);
      if(!roles.every(r=>MAT_ROLES.includes(r)))return 'descendant_role';
    }
    return 'none';
  };
  const matWaiting=d=>matRefusal(d)==='none';
  const benign=d=>all(d,'#niam-system-code-header').length>0||(waiting.test(text(d).trim())&&staticWaiting(d))||matWaiting(d);
  const normalize=s=>s.replace(/[\u200b\u00ad]/g,'').trim().replace(/\s+/g,' ');
  // A deliberately bounded accessible-name classifier, not a complete accname implementation. Resolve IDREFs in
  // their own document/open-root scope, in order, before aria-label/value/content. Unsupported or ambiguous naming
  // refuses routing even when its eventual name might be benign. The actual Home role selector remains unchanged.
  const content=(node,referenced=false)=>{
    if(node.nodeType===Node.TEXT_NODE)return node.textContent;
    if(!(node instanceof Element))return '';
    if(node.getAttribute('aria-hidden')==='true'||getComputedStyle(node).display==='none'||getComputedStyle(node).visibility==='hidden')return referenced?null:'';
    if(node.namespaceURI!=='http://www.w3.org/1999/xhtml'||node.matches('slot,img,svg,input,select,textarea,br')||['aria-labelledby','aria-label','aria-owns','role','title'].some(a=>node.hasAttribute(a)))return null;
    for(const pseudo of ['::before','::after'])if(!['none','normal','""'].includes(getComputedStyle(node,pseudo).content))return null;
    const parts=[...(node.shadowRoot||node).childNodes].map(n=>content(n,referenced));
    if(parts.includes(null))return null;
    const s=parts.join('');return getComputedStyle(node).display==='inline'?s:' '+s+' ';
  };
  const name=(b,referenced=false)=>{
    // Referenced controls use embedded-control value rules before ordinary name/content rules. Only plain text
    // containers are supported here: refuse native implicit roles, every explicit role (including fallback tokens),
    // inherited editability and ARIA value/state semantics on the ROOT, not just its descendants. This deliberately
    // sacrifices availability for complex benign labels; it is not an implementation of the full accname algorithm.
    if(referenced&&(!b.matches('a,abbr,address,article,aside,b,bdi,bdo,blockquote,cite,code,dd,del,dfn,div,dl,dt,em,figcaption,figure,footer,h1,h2,h3,h4,h5,h6,header,i,ins,kbd,label,legend,li,main,mark,nav,ol,p,pre,q,s,samp,section,small,span,strong,sub,sup,time,u,ul,var')||b.isContentEditable||b.hasAttribute('contenteditable')||b.hasAttribute('role')||[...b.attributes].some(a=>/^aria-(?:value|checked|selected)/.test(a.name))))return null;
    if(b.hasAttribute('aria-owns'))return null;
    const refs=b.getAttribute('aria-labelledby');
    if(refs?.trim()){
      if(referenced)return null;
      const root=b.getRootNode(),parts=[];
      for(const id of new Set(refs.trim().split(/\s+/))){
        const matches=[...root.querySelectorAll('[id]')].filter(e=>e.id===id);
        if(matches.length!==1||matches[0]===b)return null;
        const s=name(matches[0],true);if(s===null)return null;parts.push(s);
      }
      return normalize(parts.join(' '));
    }
    const label=b.getAttribute('aria-label');if(label?.trim())return normalize(label);
    if(b.labels?.length)return null; // Native label associations require the full naming algorithm.
    if(b.matches('input'))return /^(button|submit|reset)$/.test(b.type)?normalize(b.value||(b.type==='submit'?'Submit':b.type==='reset'?'Reset':b.title||'')):null;
    // Root role/label attributes have already been handled; descendants with naming semantics are unsupported.
    if(b.namespaceURI!=='http://www.w3.org/1999/xhtml'||b.matches('summary')||b.shadowRoot||b.querySelector('slot,img,svg,input,select,textarea,br,[role],[aria-label],[aria-labelledby],[aria-owns],[title]'))return null;
    for(const pseudo of ['::before','::after'])if(!['none','normal','""'].includes(getComputedStyle(b,pseudo).content))return null;
    const parts=[...b.childNodes].map(n=>content(n,referenced));
    return parts.includes(null)?null:(normalize(parts.join(''))||normalize(b.title||''));
  };
  const unsafeButton=b=>{
    if(!vis(b)||!(b.matches('button,summary,input[type="button" i],input[type="submit" i],input[type="reset" i],input[type="image" i]')||(b.getAttribute('role')||'').split(/\s+/).includes('button')))return false;
    const n=name(b);return !n||n==='Discard'; // Empty names have ambiguous fallback semantics: refuse conservatively.
  };
  const visibleDialogs=()=>all(document,'[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').filter(d=>d.matches('dialog[open]')||vis(d));
  // Diagnostics only (never a safety decision, never page text): for the first three visible top-level dialogs, in the
  // same order dialogShape lists them, matRefusal's enum when the root is a mat-dialog-container, otherwise null.
  if(el==='mat_waiting_refusal'){
    try{
      const found=visibleDialogs(),top=found.filter(d=>!found.some(o=>o!==d&&o.contains(d)));
      return top.slice(0,3).map(d=>{try{return d.localName==='mat-dialog-container'?matRefusal(d):null;}catch{return null;}});
    }catch{return null;}
  }
  // 0.18.49 review (restartOwnSignIn): which sign-in waiting phrase the visible top-level dialogs show, as a fixed enum:
  // 'none' (no visible dialog), 'enterprise' (every one is "Enterprise authentication in progress..."), 'login' (every
  // one is "Logging you in..."), otherwise 'other'. Not a safety decision by itself: the caller also requires safe().
  const safe=()=>{try{
    const dialogs=visibleDialogs();
    if(dialogs.some(d=>!benign(d)))return false;
    if(all(document,'[id^="nxSubmitButton_"]').some(vis))return false;
    return !all(document,'button,input,summary,[role]').some(unsafeButton);
  }catch{return false;}};
  if(el==='waiting_phrase'||el?.probe==='opening_overlay'){
    try{
      if(el?.probe==='opening_overlay'){
        if(!safe()||location.href!=='https://lasapcpcnx.netsmartcloud.com/#/home')return 'other';
        const neutralHomeInput=n=>n.matches('input#homeviewSearchText[type="text"]')&&!n.value&&
          n.getAttribute('aria-label')==='What can I help you find?'&&n.placeholder==='What can I help you find?'||
          n.matches('input#customizeToggle[type="checkbox"]')&&!n.checked&&n.parentElement?.id==='customizeToggleSwitch';
        if(all(document,'form,input,textarea,select,iframe,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]').some(n=>vis(n)&&!neutralHomeInput(n)))return 'other';
        if(all(document,'button,input,summary,[role="button"]').some(n=>vis(n)&&['Save','Submit','Form Return'].includes(name(n))))return 'other';
        if(new RegExp(el.mfa,'i').test(document.body.innerText))return 'other';
      }
      const found=visibleDialogs(),top=found.filter(d=>!found.some(o=>o!==d&&o.contains(d)));
      if(!top.length)return 'none';
      const kinds=new Set(top.map(d=>{const t=text(d).replace(/\s+/g,' ').trim();return !waiting.test(t)?'other':/Enterprise authentication in progress/i.test(t)?'enterprise':'login';}));
      return kinds.size===1?[...kinds][0]:'other';
    }catch{return 'other';}
  }
  if(el instanceof Element){
    if(!action||!safe())return {safe:false};
    // The document token cannot be erased/reassigned by an ordinary marker replacement. A new document gets a new
    // token even at the exact same URL. State and element/document identity live in this closure, not writable flags.
    if(!Object.hasOwn(globalThis,'__pcnxRoutingDocument')){
      let current;
      Object.defineProperty(globalThis,'__pcnxRoutingDocument',{value:Object.freeze({id:crypto.randomUUID(),arm:marker=>{current=marker;},read:()=>current?.read(),retire:id=>{
        if(current?.read().id!==id)return;
        current.disarm();if(globalThis.__pcnxRoutingAction===current)delete globalThis.__pcnxRoutingAction;current=undefined;
      }})});
    }
    const doc=document,documentId=globalThis.__pcnxRoutingDocument.id;
    let state='armed';
    const read=()=>({id:action.id,control:action.control,documentId,state:globalThis.__pcnxRoutingAction===marker&&document===doc?state:'unknown'});
    const marker=Object.freeze({read,unsent:()=>{if(state==='armed')state='not_sent';return read();},disarm:()=>removeEventListener('click',guard,true)});
    globalThis.__pcnxRoutingAction=marker;
    globalThis.__pcnxRoutingDocument.arm(marker);
    globalThis.__pcnxRoutingBlocked=false;globalThis.__pcnxRoutingRevoked=false;
    const guard=e=>{
      // Matching and the entire classifier are fallible. Unknown is blocked, including failures before readOnly.
      // Cancel before retirement, state publication or the bridge: diagnostics must never release the native click.
      let blocked=true;
      try{
        if(!e.composedPath().includes(el))return;
        blocked=read().state!=='armed'||globalThis.__pcnxRoutingRevoked===true||!safe();
      }catch{}
      const cancel=()=>{e.preventDefault();e.stopImmediatePropagation();state='blocked';globalThis.__pcnxRoutingBlocked=true;};
      if(blocked)cancel();
      try{removeEventListener('click',guard,true);}catch{blocked=true;cancel();}
      state=blocked?'blocked':'delivered';
      // Send in the capture task, before application handlers can navigate. Node retains only this action's verdict;
      // if the bridge/context is lost before acknowledgement, the shared post-dispatch path fails closed.
      const receipt={id:action.id,control:action.control,documentId,state};
      try{Promise.resolve(globalThis[action.channel](receipt)).catch(()=>{});}catch{cancel();}
    };
    addEventListener('click',guard,true);
    return {safe:true,documentId};
  }
  return safe();
}

// An existing signed-in Home may still be painting its Enterprise transition when a request arrives.
// Observe the same owned page. Two verified Home reads settle it without starting another sign-in.
export async function settleOpeningOverlay(r,held,{restoredPopups,allowedPages=[],canContinue=()=>true}={}){
  const codes=['UNEXPECTED_OPEN_FORM','SIGN_IN_REQUIRED'];
  if(restoredPopups)codes.push('WORKER_REVIEW_REQUIRED');
  if(!codes.includes(held?.code))return held;
  const page=r.page,ctx=r.ctx;
  if(!page||!ctx||typeof page.url!=='function')return held;
  let popup=null;
  if(restoredPopups)try{
    const initial=ctx.pages().filter(p=>p!==page&&!allowedPages.includes(p)&&!p.isClosed());
    if(initial.length===1&&restoredPopups.includes(initial[0])&&r.ownedPages?.has(initial[0]))popup=initial[0];
  }catch{return held;}
  const owns=()=>{
    if(!canContinue()||r.page!==page||r.ctx!==ctx||page.isClosed()||r.authPending||r.passwordSubmission||page.url()!=='https://lasapcpcnx.netsmartcloud.com/#/home')return false;
    const pages=ctx.pages();
    return pages.includes(page)&&allowedPages.every(p=>pages.includes(p)&&!p.isClosed())&&
      pages.every(p=>p===page||p===popup||allowedPages.includes(p));
  };
  const popupClear=async()=>{
    if(!popup||popup.isClosed())return true;
    try{
      if(await popup.opener()!==page)return popup.isClosed();
      const url=popup.url();
      if(url!=='about:blank'&&!IDP_ORIGINS.includes(sessionOrigin(url)))return false;
      const prompt=await idpPrompt(popup)||await popup.locator('form:visible,[role="dialog"]:visible,[role="alertdialog"]:visible,dialog[open]').count();
      return !prompt&&(popup.isClosed()||popup.url()===url);
    }catch{return popup.isClosed();}
  };
  const read=()=>page.evaluate(surfaceFence,{probe:'opening_overlay',mfa:MFA_TEXT.source});
  const waiting=phrase=>phrase==='enterprise'||phrase==='login';
  const changed=()=>new ReportError('UNEXPECTED_OPEN_FORM','The dedicated PCNX window changed during sign-in. Review the window before continuing.',409);
  let active=true,timer,last=held;
  const observe=async()=>{
    if(!owns())return last;
    const first=await read();
    if(!waiting(first)&&!(popup&&first==='none'))return last;
    let clean=0;
    while(active){
      if(!owns()||!await popupClear())return changed();
      await new Promise(resolve=>setTimeout(resolve,r.openingOverlayPollMs??250));
      if(!active)return last;
      if(!owns())return changed();
      const modal=await r.modalError(page);
      if(modal)last=modal;
      if(!active||(modal&&!codes.includes(modal.code)))return last;
      if(!owns())return changed();
      const phrase=await read();
      if(waiting(phrase)){clean=0;continue;}
      if(phrase!=='none')return modal?.code==='UNEXPECTED_OPEN_FORM'?modal:changed();
      if(modal||!active)return last;
      if(popup&&!popup.isClosed()){clean=0;continue;}
      if(!owns())return changed();
      if(!await r.reportReviewResolved(allowedPages.length?{allowedPages:[page,...allowedPages]}:undefined)){clean=0;continue;}
      if(++clean>=2&&active&&owns()){
        const final=await read();
        if(active&&owns()&&final==='none')return null;
        if(!waiting(final))return changed();
        clean=0;
      }
    }
    return last;
  };
  try{
    return await Promise.race([observe(),new Promise(resolve=>{timer=setTimeout(()=>resolve(last),r.openingOverlayWaitMs??8000);})]);
  }catch{return last;}finally{active=false;clearTimeout(timer);}
}

// 0.18.49 (m-signin): runs in the page. A value-free shape of the visible dialogs, for diagnostics only (never a safety
// decision): fixed enums and small capped counts, never page text. Node re-sanitizes the result (dialogShapeRecord).
// The tag/role vocabularies are passed in from SHAPE_VOCAB, so the page and the Node sanitizer use the same lists.
function dialogShape(vocab) {
  const TAGS=vocab.tags,ROLES=vocab.roles;
  const distinct=(list,max)=>[...new Set(list)].slice(0,max);
  const all=(root,selector)=>{
    const found=[...root.querySelectorAll(selector)];
    for(const host of [root,...root.querySelectorAll('*')])if(host.shadowRoot)found.push(...all(host.shadowRoot,selector));
    return found;
  };
  const vis=e=>!!e&&e.isConnected&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const cap=(n,max=9)=>Math.min(max,n);
  const text=node=>node.nodeType===Node.TEXT_NODE?node.textContent:[...(node.shadowRoot||node).childNodes].map(text).join('');
  const found=all(document,'[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').filter(d=>d.matches('dialog[open]')||vis(d));
  const top=found.filter(d=>!found.some(o=>o!==d&&o.contains(d)));
  const shape=d=>{
    const t=text(d).replace(/\s+/g,' ').trim();
    const tag=d.localName;
    const role=d.getAttribute('role');
    return {
      root:['mat-dialog-container','div','dialog'].includes(tag)?tag:'other',
      role:role===null?'none':['dialog','alertdialog'].includes(role)?role:'other',
      waiting_label:d.getAttribute('aria-label')==='Waiting',
      waiting_hosts:cap(all(d,'app-waiting-dialog').length),
      controls:cap(all(d,'button,input,select,textarea,a,iframe,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="combobox"],[role="menuitem"],[contenteditable]').length),
      buttons:cap(all(d,'button,[role="button"]').length),
      focusable:cap(all(d,'*').filter(n=>n.tabIndex>=0).length),
      nodes:cap(all(d,'*').length,99),
      shadow_roots:cap([d,...all(d,'*')].filter(n=>n.shadowRoot).length),
      text:!t?'empty':/^(?:Waiting\s+)?(?:Logging you in|Enterprise authentication in progress)(?:\.{3}|…)$/i.test(t)?'waiting':/Enterprise Login Error/i.test(t)?'signin_error':'other',
      // Descendant tag names and role tokens, mapped onto the fixed vocabularies (never the raw names).
      tags:distinct(all(d,'*').map(n=>{const g=n.localName;return TAGS.includes(g)?g:g.includes('-')?'custom':'other';}),12),
      roles:distinct(all(d,'[role]').flatMap(n=>(n.getAttribute('role')||'').trim().toLowerCase().split(/\s+/).filter(Boolean)).map(r=>ROLES.includes(r)?r:'other'),6),
    };
  };
  return {dialogs:cap(top.length),first:top.slice(0,3).map(shape)};
}
const SHAPE_VOCAB=Object.freeze({
  tags:['div','span','p','b','strong','i','em','small','br','h1','h2','h3','h4','h5','h6','svg','circle','path','g','img','button','input','a','label','style','mat-spinner','mat-progress-spinner','mat-icon','app-waiting-dialog','mat-dialog-container','mat-dialog-content','mat-dialog-actions'],
  roles:['progressbar','presentation','none','img','status','button','heading','document','alert','dialog','alertdialog'],
});
const SHAPE_ENUMS={root:['mat-dialog-container','div','dialog','other'],role:['dialog','alertdialog','none','other'],text:['empty','waiting','signin_error','other'],
  mat_waiting_refusal:['label','role','hosts','text','namespace','editable','tabindex','tag','attribute','descendant_role','none']};
const capCount=(v,max)=>Number.isInteger(v)&&v>=0?Math.min(max,v):-1;
const vocabList=(v,allowed,max)=>Array.isArray(v)?[...new Set(v.filter(x=>typeof x==='string'&&(allowed.includes(x)||x==='custom'||x==='other')))].slice(0,max):[];
// Node-side sanitizer: whatever the page returned, only fixed enums, booleans, capped integers and fixed-vocabulary
// lists leave this function. `refusals` is surfaceFence('mat_waiting_refusal'), index-aligned with raw.first; a refusal
// is kept only for a mat-dialog-container root, otherwise (or when unknown) mat_waiting_refusal is null.
export function dialogShapeRecord(raw,refusals){
  if(!raw||typeof raw!=='object'||!Array.isArray(raw.first))return {dialogs:-1,first:[]};
  return {dialogs:capCount(raw.dialogs,9),first:raw.first.slice(0,3).map((s,i)=>{
    const root=SHAPE_ENUMS.root.includes(s?.root)?s.root:'other',ref=Array.isArray(refusals)?refusals[i]:undefined;
    return {
      root,role:SHAPE_ENUMS.role.includes(s?.role)?s.role:'other',
      waiting_label:s?.waiting_label===true,waiting_hosts:capCount(s?.waiting_hosts,9),controls:capCount(s?.controls,9),
      buttons:capCount(s?.buttons,9),focusable:capCount(s?.focusable,9),nodes:capCount(s?.nodes,99),shadow_roots:capCount(s?.shadow_roots,9),
      text:SHAPE_ENUMS.text.includes(s?.text)?s.text:'other',
      tags:vocabList(s?.tags,SHAPE_VOCAB.tags,12),roles:vocabList(s?.roles,SHAPE_VOCAB.roles,6),
      mat_waiting_refusal:root==='mat-dialog-container'&&SHAPE_ENUMS.mat_waiting_refusal.includes(ref)?ref:null};
  })};
}
// Two evaluations (shape, then the fence's own refusal enum); either failing degrades only the diagnostic.
const readDialogShape=async p=>{
  let raw;
  try{raw=await p.evaluate(dialogShape,{tags:[...SHAPE_VOCAB.tags],roles:[...SHAPE_VOCAB.roles]});}catch{return null;}
  const refusals=await Promise.resolve().then(()=>p.evaluate(surfaceFence,'mat_waiting_refusal')).catch(()=>null);
  return dialogShapeRecord(raw,refusals);
};

// 0.18.49 (m-signin): runs in the page. Classifies PCNX's sign-in error modal on the signed-out main page (Nov 13: after
// the popup sat unanswered, PCNX replaced its waiting overlay with "Enterprise Login Error / Login session has expired. /
// OK" and every retry was refused for 5 hours). By visible text and controls only, never tag names. Returns 'expired'
// only for: exactly one top-level visible dialog; its visible text is an optional single icon token, the exact title
// "Enterprise Login Error", a message of at most 120 characters matching the strict expiry/cancel grammar below, then
// the button; exactly one control, a button (or input[type=button|submit]) named exactly "OK"; nothing else interactive,
// focusable or editable; no shadow root. 'other' for any other dialog under that exact title; null for anything else
// (including any throw). Nothing is clicked: the caller only reloads the signed-out page.
function signinErrorDialog() {
  try{
    const all=(root,selector)=>{
      const found=[...root.querySelectorAll(selector)];
      for(const host of [root,...root.querySelectorAll('*')])if(host.shadowRoot)found.push(...all(host.shadowRoot,selector));
      return found;
    };
    const vis=e=>!!e&&e.isConnected&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
    const norm=s=>String(s||'').replace(/[​­]/g,'').replace(/\s+/g,' ').trim();
    const found=all(document,'[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').filter(d=>d.matches('dialog[open]')||vis(d));
    const top=found.filter(d=>!found.some(o=>o!==d&&o.contains(d)));
    if(top.length!==1)return null;
    const d=top[0];
    const full=norm(d.innerText);
    // An icon element next to the title can render with or without a space ("!Enterprise", "error Enterprise").
    const titled=/^(?:\S{1,24}\s+|[!❕❗⚠️]{1,3}\s*)?Enterprise Login Error(?:\s|$)/.test(full);
    if(!titled)return null;
    const nodes=[d,...all(d,'*')];
    if(nodes.some(n=>n.shadowRoot))return 'other';
    const controls=all(d,'button,input,select,textarea,a,area,iframe,frame,object,embed,summary,details,label,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="option"],[role="menuitem"],[role="tab"],[role="slider"],[role="spinbutton"],[contenteditable]:not([contenteditable="false"])');
    if(controls.length!==1)return 'other';
    const ok=controls[0];
    // m-signin follow-up: the single control is a button whose descendants are only non-interactive, non-focusable
    // XHTML span/div/mat-icon/i/b/strong (a legacy Material button's wrapper, ripple and focus overlay) with visible
    // text exactly "OK", or an input[type=button|submit] whose value is exactly "OK" (its value is not innerText).
    const input=ok.matches('input');
    if(input){
      if(!['button','submit'].includes(ok.type)||norm(ok.value)!=='OK')return 'other';
    }else{
      if(!ok.matches('button'))return 'other';
      if(all(ok,'*').some(n=>n.namespaceURI!=='http://www.w3.org/1999/xhtml'||!n.matches('span,div,mat-icon,i,b,strong')||n.tabIndex>=0||n.isContentEditable||
        (n.getAttribute('role')||'').trim().split(/\s+/).filter(Boolean).some(r=>!['presentation','none','img'].includes(r))))return 'other';
      if(norm(ok.innerText)!=='OK')return 'other';
    }
    const label=ok.getAttribute('aria-label');
    if((label!==null&&norm(label)!=='OK')||ok.hasAttribute('aria-labelledby'))return 'other';
    if(nodes.some(n=>n!==ok&&n!==d&&n.tabIndex>=0)||nodes.some(n=>n.isContentEditable))return 'other';
    if(!input&&!full.endsWith(' OK'))return 'other';
    const m=/^(?:([!❕❗⚠️]{1,3})\s*|(\S{1,24})\s+)?Enterprise Login Error (.+)$/.exec((input?full:full.slice(0,-3)).trim());
    if(!m)return 'other';
    if(m[2]!==undefined&&!/^[a-z][a-z_]{0,23}$/.test(m[2]))return 'other';
    const message=m[3].trim();
    if(!message||message.length>120)return 'other';
    // 0.18.49 review: a strict grammar for the whole message, not a whitelist/blacklist of words. Exactly "Login session
    // has expired." or: subject, optional noun, optional auxiliary, an end verb, optional "by (the) user", optional
    // period. Anything else under the title (an account, a licence, MFA, extra sentences) is left for a person.
    if(/^Login session has expired\.?$/i.test(message))return 'expired';
    if(/^(?:Login|Sign-in|Sign in|Enterprise login|Authentication)(?: (?:session|attempt|request|window|popup))?(?: (?:has been|has|was))? (?:expired|timed out|cancelled|canceled|closed)(?: by (?:the )?user)?\.?$/i.test(message))return 'expired';
    return 'other';
  }catch{return null;}
}

// One bridge per Page, with only in-flight actions retained. Bindings survive navigation; action/document tokens and
// the main-frame identity prevent stale receipts, another action, or a child frame from acknowledging this dispatch.
const captureChannels=new WeakMap();
async function captureChannel(page){
  if(!captureChannels.has(page))captureChannels.set(page,(async()=>{
    const channel='__pcnxCapture_'+randomUUID().replaceAll('-',''),pending=new Map();
    await page.exposeBinding(channel,({frame},receipt)=>{
      const action=pending.get(receipt?.id);
      if(!action?.issued||frame!==page.mainFrame()||receipt.documentId!==action.documentId||receipt.control!==action.control||!['blocked','delivered'].includes(receipt.state))return;
      if(!action.receipt||receipt.state==='blocked')action.receipt=receipt;
      if(receipt.state==='blocked')action.block();
    });
    return {channel,pending};
  })());
  return captureChannels.get(page);
}

// A new tab may need PCNX's Enterprise/DIVI routing even when its context's
// session is valid. This deliberately has no vault or credential interface.
// Private: only the gated bootstrapTaskSession below may reach it, and it cannot act without a capability from the gate.
async function routeTaskSession(page,ready,{timeout=45000,identifierHash='',canContinue=()=>true,capability,allowedPages=[],deliveryProofMs=6000,signinHosts=EXTRA_SIGNIN_HOSTS}={}) {
  const owned=new Set([page]),listeners=new Map(),clicked=new Set(),chosen=new Set(),expanded=new Set(),enterpriseAt=new Map();
  const continued=new Set();
  const navRetries=new Map();
  const transient=(p,e,reading=false)=>{
    if(p===page)return false;
    if(p.isClosed())return true;
    // The owned SSO popup can cross a tenant proxy while a read is in flight.
    // Retry observation only; every action below still checks its exact origin.
    if(!(reading&&e?.name==='TimeoutError')&&!/Execution context was destroyed|Cannot find context with specified id|Frame was detached/i.test(String(e?.message)))return false;
    const n=(navRetries.get(p)||0)+1;navRetries.set(p,n);return n<=5;
  };
  const track=p=>{if(owned.has(p)&&listeners.has(p))return;owned.add(p);const listener=q=>track(q);listeners.set(p,listener);p.on('popup',listener);};
  track(page);
  const result={ready:false,reason:'timeout',popups:[],diagnostics:{origin:'unknown',enterprise_visible:false,system_chooser_visible:false,logout_visible:false,owned_popups:0,enterprise_actions:0,provider_actions:0}};
  const until=Date.now()+timeout;
  // The action-time fence: every page in the context is owned or explicitly allowed, and no owned PCNX page shows a form.
  // 0.18.45 (h2): value-free record of which fence check refused (fixed enums only), read by surfaceNote below.
  let fenceWhy=null;
  const fenceClear=async(final=false)=>{
    fenceWhy=null;
    // A popup can be in context.pages() before its popup event arrives; the opener chain makes it owned, not foreign.
    for(let depth=0;depth<8;depth++){
      let added=false;
      for(const q of page.context().pages()){
        if(owned.has(q)||allowedPages.includes(q)||q.isClosed())continue;
        const parent=await Promise.resolve().then(()=>q.opener()).catch(()=>null);
        if(parent&&owned.has(parent)){track(q);added=true;}
      }
      if(!added)break;
    }
    if(page.context().pages().some(q=>!q.isClosed()&&!owned.has(q)&&!allowedPages.includes(q))){fenceWhy={check:'foreign_page',page:'other'};return false;}
    // An allowed page may coexist, but that exempts its presence only: a form or dialog on it stops routing like any other.
    for(const q of new Set([...owned,...allowedPages])){
      if(q.isClosed()||sessionOrigin(q.url())!=='https://lasapcpcnx.netsmartcloud.com')continue;
      // Forms are never sign-in UI. Dialog exceptions use the same recursive subtree as the piercing selector.
      const where=q===page?'main':owned.has(q)?'popup':'allowed';
      if(await q.locator('[id^="nxSubmitButton_"]:visible').count()){fenceWhy={check:'form',page:where};return false;}
      if(await q.locator(DIALOG_SELECTOR).count()&&(final||await q.evaluate(surfaceFence)!==true)){
        // 0.18.49 (m-signin): value-free shape of the refused dialog, so the next refusal says how the live DOM differs.
        const shape=await readDialogShape(q);
        fenceWhy={check:final?'dialog_final':'dialog',page:where,...(shape?{dialog:shape}:{})};
        if(final&&!result.diagnostics.surface)result.diagnostics.surface={step:'final',page:where==='main'?'main':'popup',check:'dialog_final',check_page:where,...(shape?{dialog:shape}:{})};
        return false;
      }
      if(await q.getByRole('button',{name:'Discard',exact:true}).isVisible()){fenceWhy={check:'discard',page:where};return false;}
    }
    return true;
  };
  // Every Enterprise, DIVI and Next action passes here. Null means it was not dispatched; result.reason says why.
  // Awaited checks come first. From the last await to the dispatch there is none, so nothing can land between the final
  // validity check and the action being issued. dispatch records its own bookkeeping and starts the action.
  let deliveryError=null,lastKind=null;
  // 0.18.45: value-free record of where a pass became bootstrap_unavailable (fixed enums and a count only), so the
  // next failure says which check, on which control, and whether an owned popup was still open at that action.
  const KINDS=['Enterprise','DIVI','dropdown','Next'];
  const unavailable=(step,kind)=>{result.diagnostics.unavailable={step,control:KINDS.includes(kind)?kind:'other',popups_open:Math.min(10,[...owned].filter(q=>q!==page&&!q.isClosed()).length)};};
  const surfaceNote=(step,kind,p)=>{result.diagnostics.surface={step,control:KINDS.includes(kind)?kind:'other',page:p===page?'main':'popup',...(fenceWhy?{check:fenceWhy.check,check_page:fenceWhy.page,...(fenceWhy.dialog?{dialog:fenceWhy.dialog}:{})}:{})};};
  const act=async(p,control,dispatch,kind)=>{
    lastKind=kind;result.diagnostics.actions=[...(result.diagnostics.actions||[]),KINDS.includes(kind)?kind:'other'].slice(-8);
    const stop=reason=>{result.reason=reason;return null;};
    if(!canContinue())return stop('ownership_changed');
    if(capability.fenced&&!await fenceClear()){surfaceNote('fence_before',kind,p);return stop('surface_changed');}
    const refused=await capability.prepare();
    if(refused)return stop(refused);
    if(capability.fenced&&!await fenceClear()){surfaceNote('fence_after',kind,p);return stop('surface_changed');}
    let channel,action;
    let navigated=false;
    const navigation=frame=>{if(frame===p.mainFrame())navigated=true;};
    try{
    if(capability.fenced){
      channel=await captureChannel(p);
      if(channel.pending.size){unavailable('pending_action',kind);return stop('bootstrap_unavailable');} // Never re-arm this page over an unresolved action.
      action={id:randomUUID(),control:kind,channel:channel.channel};
      channel.pending.set(action.id,action);
      const armed=await control.evaluate(surfaceFence,action);
      if(armed?.safe!==true||typeof armed.documentId!=='string'){fenceWhy=null;surfaceNote('arm',kind,p);return stop('surface_changed');}
      action.documentId=armed.documentId;
    }
    if(!canContinue())return stop('ownership_changed');
    const invalid=capability.validate();
    if(invalid)return stop(invalid);
    capability.issued();
    if(action){action.issued=true;action.block=AsyncResource.bind(()=>noteRoutingFailure('surface_changed'));}
    let value,error;
    if(action)p.on('framenavigated',navigation);
    try{value=await dispatch(action);}catch(e){error=e;}
    // Mandatory for every dispatch, including false returns and thrown delivery results. A captured negative wins
    // before any next-page inspection or re-arm; record it now to revoke nested/concurrent routes immediately.
    if(capability.fenced){
      const matches=r=>r&&r.id===action.id&&r.control===action.control&&r.documentId===action.documentId;
      const inline=value&&typeof value==='object'&&Object.hasOwn(value,'routingReceipt');
      let receipt,unreadable=false;
      try{
        if(inline)receipt=value.routingReceipt;
        else{
          const observed=await p.evaluate(()=>({documentId:globalThis.__pcnxRoutingDocument?.id,receipt:globalThis.__pcnxRoutingDocument?.read(),blocked:globalThis.__pcnxRoutingBlocked}));
          if(observed.documentId===action.documentId){receipt=observed.receipt;if(observed.blocked===true&&matches(receipt))receipt={...receipt,state:'blocked'};}
          else if(navigated)receipt=action.receipt;
        }
      }catch(e){
        if(navigated&&/Execution context was destroyed|Cannot find context with specified id/.test(String(e?.message)))receipt=action.receipt;
        else unreadable=true;
      }
      if(p.isClosed())unreadable=true;
      if(unreadable){unavailable(p.isClosed()?'page_closed':'receipt_unreadable',kind);noteRoutingFailure('bootstrap_unavailable');return stop('bootstrap_unavailable');}
      if(action.receipt?.state==='blocked'||(matches(receipt)&&receipt.state==='blocked')){fenceWhy=null;surfaceNote('receipt_blocked',kind,p);noteRoutingFailure('surface_changed');return stop('surface_changed');}
      if(!matches(receipt)||!['delivered',...(kind==='Next'?['not_sent']:[])].includes(receipt.state)){
        unavailable(!receipt?'receipt_missing':!matches(receipt)?'receipt_mismatch':'receipt_'+(['armed','not_sent','blocked'].includes(receipt.state)?receipt.state:'other'),kind);
        noteRoutingFailure('bootstrap_unavailable');return stop('bootstrap_unavailable');
      }
      if(inline)value=value.sent;
    }
    if(error){deliveryError=error;throw error;}
    return {value};
    }finally{
      if(action){
        // dispatch has settled (or was never issued): an old listener must not cancel the next attended pass.
        // Keep the pending slot until retirement completes. While dispatch is outstanding, revocation still leaves
        // its guard armed. Retire through the original document closure even if the public marker was replaced.
        try{await p.evaluate(id=>globalThis.__pcnxRoutingDocument?.retire(id),action.id).catch(()=>{});}
        finally{p.off('framenavigated',navigation);channel.pending.delete(action.id);}
      }
    }
  };
  // A stop or a recorded failure cancels an action already dispatched but not yet delivered: the armed listener sees this.
  const offRevoke=capability.onRevoke(()=>{for(const p of [...owned])if(!p.isClosed())Promise.resolve().then(()=>p.evaluate(()=>{globalThis.__pcnxRoutingRevoked=true;})).catch(()=>{});});
  const challengeOn=async p=>{
    const source=sessionOrigin(p.url());
    if(source!=='https://auth.netsmartcloud.com'&&source!=='https://login.microsoftonline.com')return null;
    const body=await p.locator('body').innerText({timeout:1000});
    if(MFA_TEXT.test(body))return 'mfa_required';
    if(source==='https://auth.netsmartcloud.com'){
      if(await p.locator('input[type="password"]:visible,input[autocomplete="one-time-code"]:visible').count())return 'credentials_required';
      return await visible(p.getByRole('textbox',{name:'Netsmart ID',exact:false}))?'identifier_required':null;
    }
    if(await p.locator('input[type="email"]:visible,input[type="password"]:visible').count())return 'credentials_required';
    return /Pick an account|Choose an account|Stay signed in\?/i.test(body)?'account_prompt':null;
  };
  // An action whose delivery ended in a transport error has an unknown outcome. It counts as success only on fresh proof, in
  // a short bound: no challenge on any owned page, no owned popup unresolved, owned exact clean Home. No further action is
  // taken here, and a challenge, a lost owner or a recorded failure ends it at once. Otherwise the caller's failure stands.
  const provenAfterDeliveryError=async()=>{
    const end=Date.now()+deliveryProofMs;
    for(;;){
      if(!canContinue()){result.reason='ownership_changed';return false;}
      const invalid=capability.validate();if(invalid){result.reason=invalid;return false;}
      if(page.isClosed()){result.reason='task_closed';return false;}
      try{
        const open=()=>[...owned].filter(p=>!p.isClosed());
        for(const p of open()){const challenge=await challengeOn(p).catch(()=>null);if(challenge){result.reason=challenge;return false;}}
        // Known unsafe is terminal even if a later retry would paint Home or remove the surface.
        if(!await fenceClear(true)){result.reason='surface_changed';return false;}
        if(await ready()&&page.url()==='https://lasapcpcnx.netsmartcloud.com/#/home'&&open().length===1&&capability.validate()===null)return true;
      }catch{/* An unreadable page is unproven: keep observing until the bound. */}
      if(Date.now()>=end)return false;
      await pause();
    }
  };
  try{
    // Includes an owned popup opened during the initial Home navigation, but
    // never uses another context tab as authentication evidence.
    for(let depth=0;depth<8;depth++){
      let added=false;for(const p of page.context().pages())if(!owned.has(p)&&owned.has(await p.opener().catch(()=>null))){track(p);added=true;}
      if(!added)break;
    }
    routing: do{
      if(!canContinue()){result.reason='ownership_changed';break;}
      if(page.isClosed()){result.reason='task_closed';break;}
      if(owned.size>10){result.reason='popup_limit';break;}
      const pages=[...owned].filter(p=>!p.isClosed());let challenge=null;const continuations=[];
      for(const p of pages){
        try{
        const source=sessionOrigin(p.url());
        if(source==='https://auth.netsmartcloud.com'){
          const body=await p.locator('body').innerText({timeout:1000});
          if(MFA_TEXT.test(body))challenge='mfa_required';
          else if(await p.locator('input[type="password"]:visible,input[autocomplete="one-time-code"]:visible').count())challenge='credentials_required';
          else if(await visible(p.getByRole('textbox',{name:'Netsmart ID',exact:false}))){
            const id=p.locator('#idp-discovery-username'),value=await id.inputValue({timeout:1000});
            if(!/^[a-f0-9]{64}$/.test(identifierHash)||!value.trim()||createHash('sha256').update(value.trim().toLowerCase()).digest('hex')!==identifierHash)challenge='identifier_required';
            else if(!continued.has(p))continuations.push([p,value]);
          }
        }
        if(source==='https://login.microsoftonline.com'){
          const body=await p.locator('body').innerText({timeout:1000});
          if(MFA_TEXT.test(body))challenge='mfa_required';
          else if(await p.locator('input[type="email"]:visible,input[type="password"]:visible').count())challenge='credentials_required';
          else if(/Pick an account|Choose an account|Stay signed in\?/i.test(body))challenge='account_prompt';
        }
        }catch(e){if(transient(p,e,true)){await pause();continue routing;}throw e;}
      }
      if(challenge){result.reason=challenge;break;}
      for(const [p,value]of continuations){
        let sent;
        try{const next=p.locator('#idp-discovery-submit');const out=await act(p,next,action=>{continued.add(p);return next.evaluate((next,{value,action})=>{
          const all=(root,selector)=>[...root.querySelectorAll(selector),...[...root.querySelectorAll('*')].flatMap(e=>e.shadowRoot?all(e.shadowRoot,selector):[])];
          const ids=all(document,'#idp-discovery-username'),id=ids.length===1?ids[0]:null;
          const visible=e=>e&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
          const marker=globalThis.__pcnxRoutingAction,receipt=marker?.read?.();
          if(action&&(receipt?.id!==action.id||receipt.documentId!==action.documentId||receipt.control!==action.control||receipt.state!=='armed'))return {sent:false,routingReceipt:receipt};
          if(location.origin!=='https://auth.netsmartcloud.com'||!visible(id)||id.value!==value||!visible(next)||next.disabled||next.getAttribute('aria-disabled')==='true'||(next.textContent||next.value||'').trim()!=='Next'||/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator/i.test(document.body.innerText)||all(document,'input[type="password"],input[autocomplete="one-time-code"]').some(visible))return action?{sent:false,routingReceipt:marker.unsent()}:false;
          next.click();return action?{sent:true,routingReceipt:marker.read()}:true;
        },{value,action:action?{id:action.id,documentId:action.documentId,control:action.control}:null});},'Next');if(!out)return result;sent=out.value;}catch(e){if(transient(p,e)){await pause();continue routing;}throw e;}
        if(!sent){result.reason='identifier_changed';return result;}
        result.diagnostics.identifier_continuations=(result.diagnostics.identifier_continuations||0)+1;
      }
      if(await ready()){
        // SSO can paint Home before its popup's close event reaches Playwright.
        // Keep observing the owned popup, including challenges, until it closes.
        if(pages.some(p=>p!==page&&!p.isClosed())){await pause();continue;}
        result.ready=true;result.reason='authenticated';
        // After a routing action, success also needs a clean owned Home; a caller's later review flow is unchanged.
        if(capability.fenced&&capability.actions>0)result.clean=page.url()==='https://lasapcpcnx.netsmartcloud.com/#/home'&&await fenceClear(true);
        break;
      }
      const external=pages.some(p=>!p.isClosed()&&['https://auth.netsmartcloud.com','https://login.microsoftonline.com'].includes(sessionOrigin(p.url())));
      // 0.18.45 (H): an owned popup that is not a PCNX page (identity provider, or still blank) is a sign-in that has not
      // resolved yet. Like the Enterprise step, the system choice waits for it (Nov 12 00:30Z: one Enterprise and one DIVI
      // action, popup still open, receipt lost, bootstrap_unavailable). Checked fresh right before the chooser step, because
      // an Enterprise click earlier in this same pass opens the popup after the pass's first scan; and for
      // ENTERPRISE_SETTLE_MS after that click, so a popup that is still opening is not missed. Bounded by this pass's timeout.
      const popupOpen=async()=>{
        for(const q of page.context().pages()){
          if(owned.has(q)||q.isClosed()||allowedPages.includes(q))continue;
          if(owned.has(await Promise.resolve().then(()=>q.opener()).catch(()=>null)))track(q);
        }
        return [...owned].some(q=>q!==page&&!q.isClosed()&&sessionOrigin(q.url())!=='https://lasapcpcnx.netsmartcloud.com');
      };
      const chooserWait=async p=>external||(enterpriseAt.has(p)&&Date.now()-enterpriseAt.get(p)<ENTERPRISE_SETTLE_MS)||await popupOpen();
      for(const p of pages){
        try{
        if(p.isClosed())continue;
        if(sessionOrigin(p.url())!=='https://lasapcpcnx.netsmartcloud.com')continue;
        const enterprise=await enterpriseButton(p);
        if(!external&&!clicked.has(p)&&await visible(enterprise)&&await enterprise.isEnabled()){
          if(!await act(p,enterprise,()=>{clicked.add(p);enterpriseAt.set(p,Date.now());result.diagnostics.enterprise_actions++;return enterprise.click({timeout:2000});},'Enterprise'))break routing;
        }
        }catch(e){if(transient(p,e)){await pause();continue routing;}throw e;}
        if(p.isClosed())continue;
        if(sessionOrigin(p.url())==='https://lasapcpcnx.netsmartcloud.com'&&!chosen.has(p)&&await visible(p.locator('#niam-system-code-header'))){
          if(await chooserWait(p)){result.diagnostics.provider_waits=Math.min(100000,(result.diagnostics.provider_waits||0)+1);continue;}
          const choice=p.getByText(DIVINE).last();
          if(!expanded.has(p)&&!await visible(choice)){
            const dropdown=p.getByRole('button',{name:'dropdown trigger',exact:true});
            if(await visible(dropdown)&&await dropdown.isEnabled()){if(!await act(p,dropdown,()=>{expanded.add(p);return dropdown.click({timeout:2000});},'dropdown'))break routing;}
          }
          if(await visible(choice)){if(!await act(p,choice,()=>{chosen.add(p);result.diagnostics.provider_actions++;return choice.click({timeout:2000});},'DIVI'))break routing;}
        }
      }
      if(Date.now()<until)await new Promise(r=>setTimeout(r,100));
    }while(Date.now()<until);
    // 0.18.45 (h2): Next was sent on the pinned identifier and the pass then ran out of time with its own popup still on a
    // sign-in origin showing nothing this router recognizes (Nov 12 11:15Z). That page may be a verification step in wording
    // not matched above; another pass would reach Next again and could send another prompt. It is a person-only,
    // watch-only state, not an ordinary timeout.
    const hostCheck=result.reason==='timeout'&&(result.diagnostics.identifier_continuations||0)>0;
    if(hostCheck&&[...owned].some(q=>q!==page&&!q.isClosed()&&signinOriginFor(q.url(),'identity_unresolved',signinHosts)))result.reason='identity_unresolved';
    // Dec 5 2026 (switch evidence, DEFECT-AUTH-03): the host class of each own open popup at this check and what it decided.
    if(hostCheck&&switchEvidenceOn())noteSigninHosts([...owned].filter(q=>q!==page),'identity_unresolved',result.reason);
  }catch(e){result.reason='bootstrap_unavailable';if(!result.diagnostics.unavailable)unavailable(e===deliveryError?'delivery_error':'exception',e===deliveryError?lastKind:null);result.diagnostics.failure=/Timeout/i.test(e?.name)?'timeout':/strict mode/i.test(e?.message)?'ambiguous_control':/closed/i.test(e?.message)?'closed':/Execution context|Cannot find context|Frame was detached/i.test(e?.message)?'navigation':'other';
    if(e===deliveryError&&capability.fenced&&capability.actions>0&&await provenAfterDeliveryError()){result.ready=true;result.reason='authenticated';result.clean=true;result.diagnostics.delivery_error_recovered=true;}
  }
  finally{
    offRevoke();
    for(const [p,listener] of listeners)p.off('popup',listener);
    result.popups=[...owned].filter(p=>p!==page);
    const source=page.isClosed()?null:sessionOrigin(page.url());
    Object.assign(result.diagnostics,{reason:result.reason,origin:page.isClosed()?'closed':source==='https://lasapcpcnx.netsmartcloud.com'?'pcnx':source==='https://auth.netsmartcloud.com'?'netsmart':source==='https://login.microsoftonline.com'?'microsoft':'other',owned_popups:result.popups.length,open_popups:result.popups.filter(q=>!q.isClosed()).length,
      enterprise_visible:!page.isClosed()&&await visible(page.getByRole('button',{name:ENTERPRISE,exact:true})),system_chooser_visible:!page.isClosed()&&await visible(page.locator('#niam-system-code-header')),logout_visible:!page.isClosed()&&await visible(page.getByRole('button',{name:'Logout',exact:true}))});
  }
  return result;
}
// The public routing entry. It enforces the gate itself, so a direct caller cannot route around the latch.
export function bootstrapTaskSession(page,ready,{runner,...options}={}){
  return gateRoute(runner,{propagate:options.propagate===true,instrumented:true},capability=>routeTaskSession(page,ready,{...options,capability}));
}
bootstrapTaskSession.__routesWithCapability=true;

// 0.18.45 (H): a failed automatic pass can leave its own identity-provider popup open (Nov 12 00:30Z: one owned popup
// still open). An extra page makes every later unattended attempt refuse before routing, so the retries would never run.
// Before a retry, close only a popup that (1) the connector's own failed pass opened (runner.signInPopups), (2) is still
// open in the dedicated context, (3) is on the Netsmart or Microsoft sign-in origin or blank, and (4) shows no prompt:
// no verification text, no password, email, one-time-code or Netsmart ID box, no account picker. A prompt is left
// alone for a person. Closing is not a click inside PCNX and enters nothing. Returns the number closed.
// Sign-in origins an own popup may be left on. 0.18.45 (h2) also listed four other Microsoft sign-in hosts here, but every
// use compares sessionOrigin(), which knows only these two, so those hosts never had an effect (DEFECT-AUTH-03). They are
// now in EXTRA_SIGNIN_HOSTS below, switched off.
const IDP_ORIGINS=['https://auth.netsmartcloud.com','https://login.microsoftonline.com'];
// 0.19 (DEFECT-AUTH-03): the other Microsoft sign-in hosts, one entry each, with one switch per effect, all off, so the
// connector acts on them exactly as before. Nothing records yet whether this agency's sign-in ever shows these hosts, or
// for how long (autologon is usually a brief automatic hop); turn an effect on for a host only when a count of sign-in
// pages per host shows it is needed.
//   popup_cleanup: closeStaleSignInPopups may close an own popup there that shows no person prompt (a new close).
//   identity_unresolved: after Next on the pinned ID, a pass that runs out of time with an own popup there ends as
//     identity_unresolved (watch-only: waits for a person or a verified Home) instead of a retryable timeout.
export const EXTRA_SIGNIN_HOSTS=Object.freeze({
  'https://login.microsoft.com':Object.freeze({popup_cleanup:false,identity_unresolved:false}),
  'https://login.live.com':Object.freeze({popup_cleanup:false,identity_unresolved:false}),
  'https://autologon.microsoftazuread-sso.com':Object.freeze({popup_cleanup:false,identity_unresolved:false}),
  'https://device.login.microsoftonline.com':Object.freeze({popup_cleanup:false,identity_unresolved:false}),
});
// Pure. True when `url` is on a sign-in origin for `effect` ('popup_cleanup' or 'identity_unresolved'): always on the
// Netsmart and login.microsoftonline.com origins; on an extra host only when its switch for that effect is on.
export function signinOriginFor(url,effect,hosts=EXTRA_SIGNIN_HOSTS){
  if(IDP_ORIGINS.includes(sessionOrigin(url)))return true;
  let origin;try{origin=new URL(url).origin;}catch{return false;}
  return !!hosts&&Object.hasOwn(hosts,origin)&&hosts[origin]?.[effect]===true;
}
// Dec 5 2026 (switch evidence, DEFECT-AUTH-03). Pure: the class of a popup URL for the sign-in host checks: 'accepted_today'
// (the Netsmart or login.microsoftonline.com origin), the key of the matching EXTRA_SIGNIN_HOSTS entry, 'blank', or 'other'
// (never the name of an unlisted host).
export function signinHostClass(url){
  try{
    if(url==='about:blank')return 'blank';
    if(IDP_ORIGINS.includes(sessionOrigin(url)))return 'accepted_today';
    const o=new URL(url).origin;return Object.hasOwn(EXTRA_SIGNIN_HOSTS,o)?o:'other';
  }catch{return 'other';}
}
// Records one signin_host line per URL (or open popup); reads nothing from a page. Never throws.
function noteSigninHosts(items,effect,today){
  try{for(const q of items){const url=typeof q==='string'?q:q.isClosed()?null:q.url();if(url!==null)recordSwitchEvidence('signin_host',{effect,host_class:signinHostClass(url),today});}}catch{/* evidence never reaches sign-in */}
}
// 0.18.45 (h2): true when the popup shows something only a person may answer: a verification prompt, a password, email
// or one-time-code box, an account picker or "Stay signed in?", a rejection, or a Netsmart ID box that is empty or holds
// anything but the pinned identifier. The pinned, already-filled Netsmart ID page (routing's own Next step) is not a
// person prompt (Nov 12 11:06Z: first launch, pass 1 left its popup at that step; 0.18.45 treated it as a prompt, never
// closed it, and every retry was refused UNEXPECTED_OPEN_FORM for the connector's own popup).
async function idpPrompt(p,identifierHash=''){
  const body=await p.locator('body').innerText({timeout:1000});
  if(MFA_TEXT.test(body)||/Pick an account|Choose an account|Stay signed in\?|password is incorrect|incorrect password|account.*locked|too many.*attempts/i.test(body))return true;
  if(await p.locator('input[type="password"]:visible,input[type="email"]:visible,input[autocomplete="one-time-code"]:visible').count())return true;
  const ids=p.locator('#idp-discovery-username:visible'),n=await ids.count();
  if(n>1)return true;
  if(n===1){
    const value=(await ids.inputValue({timeout:1000})).trim().toLowerCase();
    return !(/^[a-f0-9]{64}$/.test(identifierHash)&&value&&createHash('sha256').update(value).digest('hex')===identifierHash);
  }
  if(await visible(p.getByRole('textbox',{name:'Netsmart ID',exact:false})))return true;
  // 0.18.46 (integration review): a page that is not positively identified is left for a person. Apart from the pinned-ID
  // step above, an own popup is closable only when it shows no interactive control at all (a redirect, spinner or plain
  // message). Any visible field, button, picker, editable area or embedded frame on a page whose wording is not recognized
  // above (for example a new verification or "More information required" step) counts as a prompt.
  return (await p.locator('input:visible,button:visible,select:visible,textarea:visible,[role="button"]:visible,[contenteditable="true"]:visible,iframe:visible').count())>0;
}
export function staleSignInPopups(runner){
  const list=Array.isArray(runner?.signInPopups)?runner.signInPopups:[],pages=runner?.ctx?.pages?.()||[];
  return list.filter(p=>p&&p!==runner.page&&!p.isClosed()&&pages.includes(p));
}
// Closes the connector's own stale sign-in popups that show no person prompt. Returns {closed, left}: left counts own
// popups kept open because they show a person prompt, are on another origin, or cannot be read.
export async function closeStaleSignInPopups(runner,{detail=false,signinHosts=EXTRA_SIGNIN_HOSTS}={}){
  const out={closed:0,left:0};
  if(!runner||runner.busy||runner.authPending||runner.passwordSubmission)return detail?{...out,left:staleSignInPopups(runner).length}:0;
  const hash=runner.auth?.cfg?.session_identifier_sha256||'';
  for(const p of staleSignInPopups(runner)){
    let url;try{url=p.url();}catch{out.left++;continue;}
    const signin=url==='about:blank'||signinOriginFor(url,'popup_cleanup',signinHosts);
    if(url!=='about:blank'&&switchEvidenceOn())noteSigninHosts([url],'popup_cleanup',signin?'examine_prompt':'leave_open');
    if(!signin){out.left++;continue;}
    try{if(url!=='about:blank'&&await idpPrompt(p,hash)){out.left++;continue;}}catch{out.left++;continue;} // unreadable is left alone
    try{await p.close();if(p.isClosed())out.closed++;else out.left++;}catch{out.left++;/* left open; the next retry refuses again */}
  }
  runner.signInPopups=(runner.signInPopups||[]).filter(p=>!p.isClosed());
  if(out.closed&&runner.authStats)runner.authStats.stale_signin_popups_closed=(runner.authStats.stale_signin_popups_closed||0)+out.closed;
  return detail?out:out.closed;
}
// 0.18.45 (h2): before an automatic retry (after a failure, at or after its backoff time, so an in-flight popup sign-in has
// had at least the backoff to finish by itself and Home observation has run all along), put the connector's own sign-in
// back into a state routing can start from: close its own stale sign-in popups that show no person prompt, then, only
// when no other page is open, reload its own main page if that page is exact PCNX Home, not authenticated, has no form,
// Discard or Enterprise control, no system chooser, and shows nothing but PCNX's own static sign-in waiting dialog (the
// routing fence's benign classification) or no dialog at all. A page signed in, a form, any other dialog, a page the
// connector did not open, or a person prompt is left exactly as it is. Nothing is typed or clicked.
// 0.18.49 (m-signin): the real Material waiting overlay counts as benign (surfaceFence), and PCNX's own sign-in error modal
// ("Enterprise Login Error" / an expiry or cancel message / one OK button, signinErrorDialog) is reset by the same reload,
// counted in authStats.signin_error_resets; OK is never clicked. Any other message under that title returns
// 'signin_error_other' with nothing changed.
// 0.18.49 review: (a) reloads are rate-limited: none within SIGNIN_RESET_GAP_MS (monotonic, runner.lastSignInReloadAt) of the
// previous one; 'reset_wait' then changes nothing. (b) Only the "Enterprise authentication in progress..." overlay is
// reloaded. "Logging you in..." means a sign-in (possibly a person's) is completing: the first sighting returns
// 'login_transition' and remembers the time (runner.loginTransitionSeen); only the same state on the same page seen again
// at least LOGIN_TRANSITION_STUCK_MS later is reloaded (still rate-limited). (c) Immediately before the reload the full
// ownership check, not-authenticated and the dialog classification are repeated; any difference returns 'changed'.
// 0.19 (DEFECT-AUTH-07): after that re-classification the form and Discard check ('form') and not-authenticated
// ('signed_in_or_unknown') are read once more, sign-in last, and the ownership check is repeated with no await between
// it and the reload ('changed'). These can only stop a reload.
// (d) isAuthenticated() is deliberately false on a main page that taskAuthInvalid marks (report.mjs), and that page may
// be signed in behind a dialog: there the error modal or any non-benign dialog is never reloaded ('dialog').
// (e) runner.lastSignInRestart is recorded for every outcome, the early returns included.
// Returns {closed, left, reloaded, outcome[, dialog]}. `now` (monotonic ms): by default the auto-reconnect guard's own
// monotonic clock (performance.now() in production), so the reset gap and the backoff share one clock; injectable.
export const SIGNIN_RESET_GAP_MS=5*60000;
export const LOGIN_TRANSITION_STUCK_MS=2*60000;
const PCNX_HOME='https://lasapcpcnx.netsmartcloud.com/#/home';
const restartClock=runner=>()=>{const g=guardFor(runner);return typeof g?.monotonic==='function'?g.monotonic():performance.now();};
export async function restartOwnSignIn(runner,{now=restartClock(runner)}={}){
  const out={closed:0,left:0,reloaded:false,outcome:null};
  let keepTransition=false;
  try{
    if(!runner?.page||runner.page.isClosed?.()||!runner.ctx){out.outcome='no_page';return out;}
    if(runner.busy||runner.authPending||runner.passwordSubmission){out.outcome='auth_in_progress';return out;}
    Object.assign(out,await closeStaleSignInPopups(runner,{detail:true}));
    const p=runner.page,ctx=runner.ctx;
    // Synchronous ownership: no other page, same runner page and context, nothing in progress, exact Home, page open.
    const owned=()=>!ctx.pages().some(q=>q!==p&&!q.isClosed())&&runner.page===p&&runner.ctx===ctx&&!runner.busy&&!runner.authPending&&!runner.passwordSubmission&&!p.isClosed()&&p.url()===PCNX_HOME;
    const invalid=()=>runner.taskAuthInvalid?.context===runner.ctx&&runner.taskAuthInvalid?.anchor===p;
    // One fixed classification of the page's sign-in surface, used for the decision and again right before the reload.
    // 0.18.49 (m-signin): dialogs are classified before the routable check. While any PCNX modal is open the rest of the
    // page is hidden from role queries, and a CSS-visible Enterprise or chooser control behind a dialog is not routable
    // (unattendedSurfaceClear refuses any dialog), so "routable" there left the page stuck.
    const classify=async()=>{
      if(await p.locator(DIALOG_SELECTOR).count()){
        if(await p.evaluate(surfaceFence)===true){
          // PCNX's own waiting overlay (static or the real Material one) or the system chooser: part of sign-in.
          if(await visible(p.locator('#niam-system-code-header')))return 'routable';
          const phrase=await p.evaluate(surfaceFence,'waiting_phrase');
          if(phrase==='enterprise')return 'enterprise_wait';
          if(phrase==='login')return 'login_wait';
          if(phrase!=='none')return 'benign_other';
        }else{
          // PCNX's sign-in error modal on the signed-out page: reload, never click OK. Anything else stays for a person.
          const kind=await p.evaluate(signinErrorDialog).catch(()=>null);
          return kind==='expired'?'error_expired':kind==='other'?'error_other':'dialog';
        }
      }
      if(await visible(await enterpriseButton(p))||await visible(p.locator('#niam-system-code-header')))return 'routable';
      return 'blank';
    };
    try{
      if(ctx.pages().some(q=>q!==p&&!q.isClosed())){out.outcome='other_page';return out;}
      if(p.url()!==PCNX_HOME){out.outcome='not_home_route';return out;}
      if(await runner.isAuthenticated?.().catch(()=>true)!==false){out.outcome='signed_in_or_unknown';return out;}
      if(await p.locator('[id^="nxSubmitButton_"]:visible').count()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()){out.outcome='form';return out;}
      const kind=await classify();
      if(kind==='routable'){out.outcome='routable';return out;}
      // Left for a person: any non-benign dialog, a benign dialog that is not a waiting phrase, any error message other
      // than the resettable one, and on a taskAuthInvalid-marked page (possibly signed in) the error modal too.
      if(['dialog','error_other','benign_other'].includes(kind)||(kind==='error_expired'&&invalid())){
        const held=kind==='error_other'&&!invalid();
        out.outcome=held?'signin_error_other':'dialog';
        if(held&&runner.authStats)runner.authStats.signin_error_held=(runner.authStats.signin_error_held||0)+1;
        const shape=await readDialogShape(p);if(shape)out.dialog=shape;
        return out;
      }
      if(kind==='login_wait'){
        const seen=runner.loginTransitionSeen;
        keepTransition=true;
        if(!seen||seen.page!==p||!Number.isFinite(seen.at)){runner.loginTransitionSeen={page:p,at:now()};out.outcome='login_transition';return out;}
        if(now()-seen.at<LOGIN_TRANSITION_STUCK_MS){out.outcome='login_transition';return out;}
        // The same "Logging you in..." state two minutes later: a stuck transition, reset like the Enterprise overlay.
      }
      const last=runner.lastSignInReloadAt;
      if(Number.isFinite(last)&&now()-last<SIGNIN_RESET_GAP_MS){out.outcome='reset_wait';return out;}
      // The last check, immediately before the reload: ownership, NOT authenticated, and the same classification.
      if(!owned()){out.outcome='changed';return out;}
      if(await runner.isAuthenticated?.().catch(()=>true)!==false){out.outcome='signed_in_or_unknown';return out;}
      if(!owned()){out.outcome='changed';return out;}
      const again=await classify().catch(()=>null);
      if(again!==kind||!owned()||(kind==='error_expired'&&invalid())){out.outcome='changed';return out;}
      if(await p.locator('[id^="nxSubmitButton_"]:visible').count()||await p.getByRole('button',{name:'Discard',exact:true}).isVisible()){out.outcome='form';return out;}
      if(await runner.isAuthenticated?.().catch(()=>true)!==false){out.outcome='signed_in_or_unknown';return out;}
      // Nothing is awaited from here to the reload.
      if(!owned()||(kind==='error_expired'&&invalid())){out.outcome='changed';return out;}
      runner.lastSignInReloadAt=now();keepTransition=false;
      await p.reload({waitUntil:'domcontentloaded',timeout:15000});
      out.reloaded=true;out.outcome='reloaded';
      if(runner.authStats){
        runner.authStats.signin_page_resets=(runner.authStats.signin_page_resets||0)+1;
        if(kind==='error_expired')runner.authStats.signin_error_resets=(runner.authStats.signin_error_resets||0)+1;
      }
    }catch{out.outcome=out.reloaded?'reloaded':'unavailable';}
  }finally{
    if(runner){
      out.outcome??='unavailable';
      // A "Logging you in..." sighting is remembered only while that state is still what this call saw.
      if(!keepTransition)runner.loginTransitionSeen=null;
      // Value-free (fixed outcome enum, sanitized shape), surfaced by Runner.status as auth_session.last_restart.
      runner.lastSignInRestart={outcome:out.outcome,reloaded:out.reloaded,closed:out.closed,left:out.left,...(out.dialog?{dialog:out.dialog}:{})};
    }
  }
  return out;
}

export async function autoSignIn(runner,options={}) {
  const auth = runner.auth;
  // With saved-session routing, pending MFA or an unknown credential outcome means no routing at all: not an attempt.
  if(auth?.cfg?.session_identifier_sha256&&(runner.passwordSubmission||runner.authPending))return;
  // 0.18.43: a call outside a routing scope (no caller reserved it) is its own unattended attempt: budgeted,
  // latched on anything but verified authentication. Runner.signIn calls this inside a scope.
  if(routingScope())return signInRouted(runner,options);
  return routingAttempt(runner,{source:'auto_sign_in',verify:async()=>!!(await runner.isAuthenticated?.())},()=>signInRouted(runner,options));
}
async function signInRouted(runner,options) {
  const {timeout=45000}=options;
  const auth = runner.auth;

  if(auth?.cfg?.session_identifier_sha256){
    const result=await gateRoute(runner,{instrumented:true},capability=>routeTaskSession(runner.page,()=>runner.isAuthenticated(),{timeout,identifierHash:auth.cfg.session_identifier_sha256,capability,signinHosts:options.signinHosts}));
    runner.taskAuthDiagnostics=result.diagnostics;
    // 0.18.45 (H): the sign-in popups this pass opened itself, so a later retry can tell them from anything else.
    runner.signInPopups=result.ready?[]:result.popups.filter(p=>!p.isClosed());
    if(result.ready){runner.authPending=false;runner.authMessage='';}
    else{runner.authPending=result.reason==='mfa_required'||result.reason==='identity_unresolved';runner.authMessage=`Saved-session routing stopped (${result.reason}). No password was entered.`;}
    return;
  }
  // The legacy credential loop has no per-action capability. Production refuses it before
  // any page action or vault access; hash-pinned saved-session routing is a deployment prerequisite.
  if (guardFor(runner) || !routingExempt()) {
    runner.authMessage='Saved-session routing requires session_identifier_sha256. Configure the verified identifier pin before unattended operation; sign in manually and use Connect PCNX for attended recovery.';
    throw Object.assign(new Error(runner.authMessage), { code:'SESSION_IDENTIFIER_REQUIRED' });
  }
  // Where an unexpected exception stopped: a step name and origin class only, read by Runner.signIn for its sanitized log line.
  const t=runner.authTrace={step:'ready_check',origin:'none'};
  const ready=async()=>runner.isAuthenticated?runner.isAuthenticated():((await runner.status()).state==='ready');
  if(await ready()){runner.authPending=false;runner.authMessage='';return;}
  let creds;
  const credential=async()=>{
    if(!auth.saved)return null;
    if(!creds){t.step='credential_load';creds=await auth.vault.load('login');if(!creds||typeof creds.username!=='string'||typeof creds.password!=='string')throw new Error('Invalid saved login.');runner.noteAuth?.('credential_fallback');}
    return creds;
  };
  let netsmartSent = false, emailSent = false, passwordSent = false, systemChosen = false;
  const owned=new Set([runner.page]),listeners=new Map(),enterprise=new Map();
  const track=p=>{if(listeners.has(p))return;owned.add(p);const listener=q=>track(q);listeners.set(p,listener);p.on('popup',listener);};
  track(runner.page);
  const bump=key=>{if(runner.authStats)runner.authStats[key]=(runner.authStats[key]||0)+1;};
  // A saved password that may already have been submitted (set before it is typed, cleared only by a verified sign-in or a
  // person's Connect PCNX) is never typed again by an automatic attempt, whatever happened after the click. Routing and
  // verification detection stay available; every credential step stops here instead.
  const outcomeUnknown=()=>{
    if(!runner.passwordSubmission)return false;
    runner.authMessage='A saved login was already submitted and its outcome is unknown. No credential is sent again automatically; check the PCNX window or use Connect PCNX.';
    return true;
  };
  const needLogin=()=>{runner.authMessage='Saved credentials are unavailable. Complete normal verification in the PCNX sign-in window.';};
  runner.authMessage = 'Signing in with the encrypted local configuration...';
  try {
    const until = Date.now() + timeout;
    while (Date.now() < until && runner.ctx && !runner.page.isClosed()) {
      t.step='ready_check';
      if (await ready()) { runner.authPending=false;runner.authMessage = ''; return; }
      t.step='find_pages';
      for(let depth=0;depth<8;depth++){
        let added=false;for(const p of runner.ctx.pages())if(!owned.has(p)&&owned.has(await p.opener().catch(()=>null))){track(p);added=true;}if(!added)break;
      }
      if(owned.size>10){runner.authMessage='Sign-in opened too many pages. Review the dedicated PCNX session.';return;}
      const pages=[...owned].filter(p=>!p.isClosed()),external=pages.filter(p=>['https://auth.netsmartcloud.com','https://login.microsoftonline.com'].includes(sessionOrigin(p.url())));
      for (const p of [...external,...pages.filter(p=>!external.includes(p))]) {
        try {
        const url = p.url();
        const source=sessionOrigin(url);
        t.origin=originClass(source);t.step='page_scan';
        if (source==='https://lasapcpcnx.netsmartcloud.com'||source==='https://auth.netsmartcloud.com') {
          if (!systemChosen && await visible(p.locator('#niam-system-code-header'))) {
            t.step='provider_select';
            const choice = p.getByText(DIVINE).last();
            if (!(await visible(choice))) await p.getByRole('button', { name: 'dropdown trigger', exact: true }).click();
            await choice.waitFor({ state: 'visible', timeout: 10000 });
            systemChosen = true;bump('provider_actions');await choice.click();
          }
        }
        if (source==='https://lasapcpcnx.netsmartcloud.com') {
          const button = await enterpriseButton(p),prior=enterprise.get(p)||{count:0,at:0};
          if (!external.length&&!(p===runner.page&&pages.some(q=>q!==p))&&prior.count<2&&Date.now()-prior.at>=1500&&await visible(button)&&await button.isEnabled()) {
            t.step='enterprise_click';enterprise.set(p,{count:prior.count+1,at:Date.now()});
            await button.click({timeout:5000});
            bump('enterprise_actions');
          }
          continue;
        }
        // Netsmart's account-discovery step receives only the identifier, never the password.
        if (sessionOrigin(url) === 'https://auth.netsmartcloud.com') {
          const id = p.getByRole('textbox', { name: 'Netsmart ID', exact: false });
          if (!netsmartSent && await visible(id)) {
            if(outcomeUnknown())return;
            if(!await credential()){needLogin();return;}
            t.step='netsmart_id';await id.fill(creds.username); netsmartSent = true;
            await p.getByRole('button', { name: 'Next', exact: true }).click();
          }
          continue;
        }
        // Only Microsoft's exact HTTPS sign-in origin can receive the saved credential.
        if (!credentialOrigin(url)) continue;
        t.step='microsoft_page';
        const body = await p.locator('body').innerText();
        if (/password is incorrect|incorrect password|account.*locked|too many.*attempts/i.test(body)) {
          runner.authMessage = 'Microsoft rejected the saved login. Update it using Configure-Login.ps1; no automatic retry was made.'; return;
        }
        if (/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator/i.test(body)) {
          if(!runner.authPending)runner.noteAuth?.('mfa_required');runner.authPending=true;
          runner.authMessage = 'Microsoft verification is required. Use Connect PCNX to show the verification window; completion resumes work automatically.'; return;
        }
        const email = p.locator('input[type="email"]:visible');
        const password = p.locator('input[type="password"]:visible');
        if (!emailSent && await email.count() === 1) {
          if(outcomeUnknown())return;
          if(!await credential()){needLogin();return;}
          t.step='microsoft_email';await email.fill(creds.username);
          emailSent = true;
          await p.getByRole('button', { name: 'Next', exact: true }).click();
          continue;
        }
        if (!passwordSent && await password.count() === 1) {
          if(outcomeUnknown())return;
          if(!await credential()){needLogin();return;}
          runner.passwordSubmission={at:Date.now()};
          t.step='microsoft_password';await password.fill(creds.password);
          passwordSent = true;
          await p.getByRole('button', { name: 'Sign in', exact: true }).click();
          continue;
        }
        if (/Stay signed in\?/i.test(body)) {
          const yes = p.getByRole('button', { name: 'Yes', exact: true });
          if (await visible(yes)) { t.step='stay_signed_in';await yes.click(); continue; }
        }
        t.step='account_pick';
        if (!creds&&auth.saved&&await p.getByRole('button').count()&&/Pick an account|Choose an account/i.test(body))await credential();
        if (creds&&!runner.passwordSubmission&&await visible(p.getByRole('button', { name: creds.username, exact: true }))) {
          t.step='account_pick';await p.getByRole('button', { name: creds.username, exact: true }).click(); continue;
        }
        }catch(e){if(p!==runner.page&&p.isClosed())continue;throw e;}
      }
      await pause();
    }
    runner.authMessage = 'Automatic sign-in needs verification. Use Connect PCNX to show the sign-in window; completion resumes queued work automatically.';
  } catch (e) {
    // Never leave a pending sign-in message behind when sign-in exits by exception; Runner.signIn turns this into a sign-in hold.
    runner.authMessage = 'Automatic sign-in stopped unexpectedly; it will retry automatically.';throw e;
  } finally { creds = null;for(const [p,listener]of listeners)p.off('popup',listener); }
}
