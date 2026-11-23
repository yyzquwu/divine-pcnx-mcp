import {opaqueShadowClear} from './opaque-shadow.mjs';

const unsafeForms=new WeakSet();
export const retainCatalogForm=page=>unsafeForms.add(page);
export const catalogFormRetained=page=>unsafeForms.has(page);

// Hold control identities and values in their original renderer. Only the fixed
// verdict crosses into the report runner.
function pin({formId,title,blockers}){
  const originalUrl=location.href,originalDocument=document;
  const actions='button,[role="button"],input[type="button"],input[type="submit"]';
  const editors='input:not([type="hidden"],[type="button"],[type="submit"],[type="reset"],[type="image"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="searchbox"],[role="combobox"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="spinbutton"],[role="slider"],.p-dropdown-label,.p-multiselect-label,.p-multiselect-token,.p-autocomplete-token';
  const visible=e=>e.checkVisibility({visibilityProperty:true});
  const normalize=t=>String(t??'').trim().replace(/\s+/g,' ');
  const name=e=>normalize(e.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id=>e.getRootNode().getElementById(id)?.textContent).join(' ')||
    e.getAttribute('aria-label')||e.labels?.[0]?.textContent||e.innerText||e.value);
  const value=e=>JSON.stringify([e.value??e.textContent,e.checked,e.files?.length,[...(e.selectedOptions||[])].map(o=>[o.value,o.label])]);
  const read=()=>{
    const roots=[document],controls=[],buttons=[],submits=[],dialogs=[];
    let nodes=0,chars=0;
    for(const root of roots)for(const e of root.querySelectorAll('*')){
      if(++nodes>25000)return null;
      if(e.shadowRoot)roots.push(e.shadowRoot);
      const shown=visible(e);
      if(shown&&e.matches(blockers.embedded+','+blockers.auth+','+blockers.login))return null;
      if(shown&&e.matches(blockers.dialogs))dialogs.push(e);
      if(shown&&e.matches(actions))buttons.push(e);
      if(shown&&e.id.startsWith('nxSubmitButton_'))submits.push(e);
      if(!e.matches(editors))continue;
      if(controls.length>=2048)return null;
      const currentValue=value(e),state=JSON.stringify([e.tagName,e.type,e.id,e.getAttribute('name'),e.getAttribute('role'),name(e),
        shown,e.matches(':disabled'),e.readOnly,e.getAttribute('aria-hidden'),e.getAttribute('aria-expanded'),
        e.getAttribute('aria-selected'),e.getAttribute('aria-checked'),e.classList.contains('ui-state-highlight'),
        currentValue]);
      chars+=state.length;
      if(chars>131072)return null;
      controls.push([e,state,currentValue]);
    }
    return {controls,buttons,submits,dialogs};
  };
  const start=read();
  const single=(rows,n)=>{const matches=rows.filter(e=>name(e)===n);return matches.length===1?matches[0]:null;};
  const process=start?.submits[0],discard=start&&single(start.buttons,'Discard');
  if(!start||start.dialogs.length||start.submits.length!==1||process.id!==`nxSubmitButton_${formId}`||name(process)!=='Process'||!discard)return null;
  const original=new Map(start.controls),changed=()=>{dirty=true;};
  let submitted,dirty=false,returned=false,active=false;
  const inputEvents=['beforeinput','input','change'];
  const watchClick=event=>{
    if(event.composedPath().some(e=>e instanceof Element&&e.matches(editors)))changed();
  };
  const signatureMatches=(live,base,identical)=>live.length===base.length&&live.every(([element,state],i)=>
    (!identical||element===base[i][0])&&state===base[i][1]);
  const enabled=e=>e&&!e.matches(':disabled')&&!e.closest('[aria-disabled="true"],[inert]');
  const formActionsClear=(surface,submit)=>!surface.buttons.some(e=>e!==submit&&/^(save|submit|sign|finali[sz]e)\b/i.test(name(e)));
  const inspect=()=>{
    if(document!==originalDocument||location.origin!==new URL(originalUrl).origin||dirty)return {reason:'catalog_form_changed'};
    const surface=read();
    if(!surface)return {reason:'catalog_form_unverified'};
    const {controls,buttons,submits,dialogs}=surface;
    const liveDiscard=single(buttons,'Discard');
    if(submitted?.some(([e,,v])=>!e.isConnected&&value(e)!==v))return {reason:'catalog_form_changed'};
    if(!dialogs.length&&location.hash==='#/home'&&!submits.length&&!buttons.some(e=>name(e)==='Discard')){
      const searches=controls.filter(([e])=>visible(e)&&e.matches('input')&&name(e)==='What can I help you find?');
      if(searches.length===1&&controls.every(([e])=>e===searches[0][0])&&formActionsClear(surface,null))return {};
      // Home can still be rendering after Discard.
      return {reason:'catalog_form_unverified'};
    }
    if(!dialogs.length&&location.href===originalUrl&&submits.length===1&&submits[0].id===process.id&&name(submits[0])==='Process'&&
      enabled(liveDiscard)&&formActionsClear(surface,submits[0])){
      const exact=submits[0]===process&&liveDiscard===discard&&signatureMatches(controls,submitted??start.controls,true);
      const redraw=returned&&(signatureMatches(controls,start.controls,false)||submitted&&signatureMatches(controls,submitted,false));
      return exact||redraw?{discard:liveDiscard}:{reason:'catalog_form_changed'};
    }
    if(!submitted||returned||!dialogs.length||!formActionsClear(surface,process))return {reason:'catalog_form_unverified'};
    const roots=dialogs.filter(e=>!dialogs.some(parent=>parent!==e&&parent.contains(e)));
    if(roots.length!==1||!dialogs.some(e=>name(e)==='Form Return'))return {reason:'catalog_return_unverified'};
    const dialog=roots[0],choices=buttons.filter(e=>dialog.contains(e)),yes=single(choices,'Yes');
    if(!enabled(yes)||choices.length>2||choices.some(e=>!['Yes','No'].includes(name(e)))||
      dialog.querySelector(editors+',a[href],[role="link"]')||submits.some(e=>e!==process)||
      buttons.some(e=>name(e)==='Discard'&&e!==discard))return {reason:'catalog_return_unverified'};
    const body=dialog.cloneNode(true);
    for(const e of body.querySelectorAll(actions+',h1,h2,h3,[role="heading"]'))if(e.matches(actions)||normalize(e.textContent)==='Form Return')e.remove();
    if(normalize(body.textContent)!==`${title} has completed. Do you wish to return to form?`)return {reason:'catalog_return_unverified'};
    const expected=new Map(submitted);
    if(controls.some(([e,state])=>!expected.has(e)||expected.get(e)!==state))return {reason:'catalog_form_changed'};
    return {yes};
  };
  return {
    process,
    arm:()=>{
      const surface=read();
      if(active||!surface||location.href!==originalUrl||surface.dialogs.length||surface.submits.length!==1||
        surface.submits[0]!==process||single(surface.buttons,'Discard')!==discard||!enabled(process)||!formActionsClear(surface,process))return false;
      // Additional editable fields introduced while configuring filters have no ownership.
      if(surface.controls.some(([e])=>!original.has(e)&&!e.matches('[role="option"]')))return false;
      submitted=surface.controls;active=true;
      for(const event of inputEvents)window.addEventListener(event,changed,true);
      window.addEventListener('click',watchClick,true);
      return true;
    },
    check:(operation,deadline)=>{
      const {reason,yes,discard}=inspect();
      if(reason)return reason;
      if(Date.now()>=deadline)return 'catalog_form_unverified';
      if(operation==='return'&&yes){returned=true;yes.click();return 'returned';}
      if(operation==='discard'){
        if(yes)return 'catalog_return_unverified';
        if(discard){discard.click();return 'discarded';}
      }
      return 'clear';
    },
    dispose:()=>{
      for(const event of inputEvents)window.removeEventListener(event,changed,true);
      window.removeEventListener('click',watchClick,true);
    }
  };
}

export async function catalogFormProof(page,spec,blockers){
  if(!await opaqueShadowClear(page))return null;
  const receipt=await page.evaluateHandle(pin,{formId:spec.form_id,title:spec.form,blockers});
  if(!await receipt.evaluate(r=>!!r)){await receipt.dispose();return null;}
  return {
    async process(){
      if(!await receipt.evaluate(r=>r.arm()))return null;
      const handle=await receipt.getProperty('process');
      return handle.asElement();
    },
    async check(operation){
      if(!await opaqueShadowClear(page))return 'catalog_form_unverified';
      const deadline=Date.now()+2500;
      let timer;
      try{
        return await Promise.race([
          receipt.evaluate((r,{operation,deadline})=>r.check(operation,deadline),{operation,deadline}),
          new Promise(resolve=>{timer=setTimeout(()=>resolve('catalog_form_unverified'),2500);})
        ]);
      }finally{clearTimeout(timer);}
    },
    async dispose(){
      try{await receipt.evaluate(r=>r.dispose());}catch{/* Navigated away. */}
      await receipt.dispose().catch(()=>{});
    }
  };
}
