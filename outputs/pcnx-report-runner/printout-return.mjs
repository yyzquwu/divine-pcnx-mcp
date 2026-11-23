// Only the owned completed-printout prompt may be acknowledged. Proof and click share one DOM task.
export async function returnOwnedPrintout(page,selector,origin,{form,submitId,diagnostic}={}){
  if(!submitId||!['Progress Note Printout','Patient Medications Printout'].includes(form))return false;
  let proof;
  try{proof=await page.locator(selector).evaluateAll((dialogs,{origin,form,submitId})=>{
    const limit={},unsupportedName={},cap=n=>Math.min(64,n),shape={modal_count:cap(dialogs.length),same_origin:location.origin===origin},fail=reason=>({acknowledged:false,reason,...shape});
    try{
      let visits=0,names=0;if(dialogs.length>64)throw limit;
      const scan=(root,visit,{composed=false,skip=new Set()}={})=>{const stack=[[root,0]],seen=new Set();let shadows=0;while(stack.length){const [n,depth]=stack.pop();if(seen.has(n)||skip.has(n))continue;seen.add(n);if(++visits>500000||seen.size>50000||depth>128||n.host&&++shadows>64)throw limit;visit(n);const assigned=n.tagName==='SLOT'?n.assignedNodes({flatten:true}):[];const children=composed?(n.shadowRoot?[n.shadowRoot]:assigned.length?assigned:[...n.childNodes]):[...n.childNodes,...(n.shadowRoot?[n.shadowRoot]:[]),...assigned];for(let i=children.length-1;i>=0;i--)stack.push([children[i],depth+1]);}return shadows;};
      const query=(root,sel)=>{const out=[];scan(root,n=>{if(n!==root&&n.nodeType===Node.ELEMENT_NODE&&n.matches(sel))out.push(n);});return out;};
      const parent=n=>n.assignedSlot||n.parentNode||n.host||null,contains=(a,b)=>{let depth=0;for(let n=b;n;n=parent(n)){if(++visits>500000||++depth>128)throw limit;if(n===a)return true;}return false;};
      const text=(root,skip=new Set())=>{const ts=[];scan(root,n=>{if(n.nodeType===Node.TEXT_NODE)ts.push(n.textContent);},{composed:true,skip});return ts.join(' ').replace(/\s+/g,' ').trim();};
      const block=e=>e.nodeType===Node.ELEMENT_NODE&&!['inline','contents','none'].includes(getComputedStyle(e).display);
      const buttonText=root=>{const ts=[],guardHidden=root.tagName==='BUTTON'&&!!root.getClientRects().length&&getComputedStyle(root).visibility!=='hidden';let prior;scan(root,n=>{if(n.nodeType===Node.ELEMENT_NODE&&(n.tagName==='BR'||n!==root&&block(n)))ts.push(' ');if(n.nodeType!==Node.TEXT_NODE)return;let group=root,depth=0;for(let p=parent(n);p&&p!==root;p=parent(p)){if(++visits>500000||++depth>128)throw limit;if(p.nodeType===Node.ELEMENT_NODE){const css=getComputedStyle(p);if(guardHidden&&n.textContent.trim()&&(p.matches('[aria-hidden="true"],[hidden],[inert]')||css.display==='none'||css.visibility==='hidden'))throw unsupportedName;if(group===root&&block(p))group=p;}}if(prior&&prior!==group)ts.push(' ');ts.push(n.textContent);prior=group;},{composed:true});return ts.join('').replace(/\s+/g,' ').trim();};
      const label=(e,useText=false,depth=0,path=new Set())=>{if(++names>512)throw limit;if(depth>16||path.has(e))throw unsupportedName;const next=new Set(path).add(e),root=e.getRootNode(),refs=e.ariaLabelledByElements,ids=(e.getAttribute('aria-labelledby')||'').split(/\s+/).filter(Boolean);if(refs?.length>64||ids.length>64)throw limit;const targets=refs?.length?[...refs]:ids.map(id=>root.getElementById?.(id)).filter(Boolean);let value;if(targets.length)value=targets.map(n=>label(n,true,depth+1,next)).join(' ');else if(e.hasAttribute('aria-label'))value=e.getAttribute('aria-label');else if(useText){if(query(e,'[aria-label],[aria-labelledby],img[alt]:not([alt=""])').length)throw unsupportedName;value=buttonText(e);}else value=e.getAttribute('title')||'';return value.replace(/\s+/g,' ').trim();};
      const shown=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden',visible=e=>{if(!shown(e))return false;let depth=0;for(let n=e;n;n=parent(n)){if(++visits>500000||++depth>128)throw limit;if(n.nodeType===Node.ELEMENT_NODE&&n.matches('[aria-hidden="true"],[hidden],[inert]'))return false;}return true;};
      shape.open_shadow_roots=cap(scan(document,()=>{}));const submits=query(document,'[id^="nxSubmitButton_"]').filter(shown);shape.submit_count=cap(submits.length);
      if(!shape.same_origin)return fail('foreign_origin');if(submits.length!==1)return fail('submit_count');if(submits[0].id!==submitId)return fail('submit_owner');
      const alerts=dialogs.filter(e=>e.getAttribute('role')==='alertdialog'&&label(e)==='Form Return');shape.return_alert_count=cap(alerts.length);if(alerts.length!==1)return fail('return_alert_count');
      const alert=alerts[0];if(!visible(alert))return fail('return_alert_hidden');
      const controls='button,input,select,textarea,a[href],summary,[role="button"],[role="textbox"],[role="combobox"],[role="checkbox"],[role="switch"],[role="link"],[role="radio"],[role="slider"],[role="spinbutton"],[tabindex]:not([tabindex="-1"]),[contenteditable]:not([contenteditable="false"])',buttons=query(alert,'button'),interactive=query(alert,controls);shape.button_count=cap(buttons.length);shape.control_count=cap(interactive.length);
      if(buttons.length!==2||interactive.length!==2)return fail('return_controls');
      const checks=buttons.map(b=>({visible:visible(b),enabled:!b.matches(':disabled')&&b.getAttribute('aria-disabled')!=='true',text:buttonText(b),name:label(b,true)})),count=fn=>checks.filter(fn).length;
      Object.assign(shape,{visible_button_count:count(b=>b.visible),enabled_button_count:count(b=>b.enabled),button_name_match_count:count(b=>b.name===b.text),yes_text_count:count(b=>b.text==='Yes'),no_text_count:count(b=>b.text==='No'),yes_name_count:count(b=>b.name==='Yes'),no_name_count:count(b=>b.name==='No')});
      if(shape.visible_button_count!==2||shape.enabled_button_count!==2||shape.button_name_match_count!==2||shape.yes_text_count!==1||shape.no_text_count!==1||shape.yes_name_count!==1||shape.no_name_count!==1)return fail('return_controls');
      const message=`${form} has completed. Do you wish to return to form?`,body=text(alert,new Set(buttons));if(![message,`Form Return ${message}`,`? Form Return ${message}`].includes(body))return fail('return_text');
      for(const e of dialogs)if(e!==alert){
        if(!contains(e,alert))return fail('unrelated_modal');
        if(!(e.getAttribute('role')==='dialog'&&label(e)==='Form Return'||!e.getAttribute('role')&&e.classList.contains('p-dialog-mask')))return fail('unknown_wrapper');
        if(query(e,controls).some(c=>!contains(alert,c)))return fail('wrapper_controls');
        if(!['','Form Return'].includes(text(e,new Set([alert]))))return fail('wrapper_text');
      }
      buttons.find(b=>buttonText(b)==='Yes').click();return{acknowledged:true,reason:'acknowledged',...shape};
    }catch(e){return fail(e===limit?'inspection_limit':e===unsupportedName?'unsupported_name':'inspection_failed');}
  },{origin,form,submitId});}catch{proof={acknowledged:false,reason:'inspection_failed'};}
  if(!proof.acknowledged){const event={event:'owned_printout_return_held',...proof};try{if(diagnostic)diagnostic(event);else console.error(JSON.stringify(event));}catch{}}
  return proof.acknowledged;
}
