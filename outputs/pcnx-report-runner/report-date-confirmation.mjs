// A report request can acknowledge this one observed warning, never a generic
// confirmation. All source text stays in the browser; callers see fixed states.
export const futureAuthorizationEnd=(v,today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()))=>v.report==='authorization-status'&&v.date_basis==='authorization-end'&&v.end_date>today;
// 0.18.45: a report the catalog marks future_dates (problem-list-reminder) may acknowledge the same exact prompt once per requested
// future-dated field it types; every other report keeps the single authorization-end acknowledgement or none.
export const futureDateFields=(spec,v,today=pacificToday())=>spec?.future_dates&&v.report===spec.id?[[spec.start,v.start_date],[spec.end,v.end_date]].filter(([name,d])=>name&&d>today).length:0;
const pacificToday=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export function reportDateConfirmation({runner,page,spec,request,origin,dateText,provider,review,today}){
 const context=runner.ctx,authorizationEnd=spec.id===request.report&&futureAuthorizationEnd(request,today),futureFields=authorizationEnd?0:futureDateFields(spec,request,today??pacificToday()),eligible=authorizationEnd||futureFields>0,allowed=authorizationEnd?1:futureFields;let accepted=0,unknownSince=null;
 const hold=(reason='verification_failed')=>{throw review(reason);};
 let nativeSeen=false,rejectNative;const interrupted=new Promise((_,reject)=>{rejectNative=reject;});interrupted.catch(()=>{});
 const native=()=>{nativeSeen=true;rejectNative(review('native_prompt'));};
 if(eligible)page.on?.('dialog',native); // Observe and hold; never read/accept/dismiss a native prompt.
 const inspect=async(active,deadline,submission,settle)=>{
  // Inspection has no review side effects: only an active caller can hold the
  // run after an awaited probe. A popup may win while any browser read settles.
  const hold=(reason='verification_failed')=>{throw Object.assign(new Error('REPORT_DATE_GUARD_REJECTED'),{guardReason:reason});};
  if(!active())return false;
  let same=false;try{same=runner.ctx===context&&runner.page===page&&!page.isClosed()&&new URL(page.url()).origin===origin;}catch{}
  if(!same)hold('ownership_changed');
  const dialogs=page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible');
  const count=await dialogs.count();if(!active())return false;if(!count&&unknownSince===null)return false;
  // Inspect only the owned DOM dialog, without returning its text or controls.
  const known=count?await dialogs.evaluateAll((es,{submission,form})=>{
   const roots=es.filter(e=>!es.some(parent=>parent!==e&&parent.contains(e)));if(roots.length!==1)return false;
   const e=roots[0],visible=n=>!!n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden';
   const bs=[...e.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]')].filter(visible);
   if(bs.length!==2||e.querySelector('input:not([type="button"]):not([type="submit"]),textarea,select,[contenteditable]:not([contenteditable="false"])'))return false;
   const labels=bs.map(b=>(b.innerText||b.value||'').trim().toLowerCase());
   const copy=e.cloneNode(true);for(const b of copy.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]'))b.remove();
   if(labels.filter(s=>/^(ok|okay)$/.test(s)).length===1&&labels.filter(s=>s==='cancel').length===1&&/^future date entered[.!]?$/.test(copy.textContent.replace(/\s+/g,' ').trim().toLowerCase()))return 'warning';
   // The observed PCNX question decorator is allowed only with its exact
   // nested dialog, stable controls and two isolated nonbutton text nodes.
   const inner=es.length===2?es.find(n=>n!==e):null,text=[],walk=document.createTreeWalker(copy,NodeFilter.SHOW_TEXT);
   while(walk.nextNode()){const s=walk.currentNode.textContent.replace(/\s+/g,' ').trim();if(s)text.push(s);}
   if(e.getAttribute('role')==='dialog'&&inner?.getAttribute('role')==='alertdialog'&&text.length===2&&text[0]==='?'&&text[1]==='Future date entered.'&&bs.every(b=>inner.contains(b)&&!b.disabled&&b.getAttribute('aria-disabled')!=='true')&&bs.some(b=>b.id==='nx-ok-cancel-dialog-ok-button'&&(b.innerText||b.value||'').trim()==='OK')&&bs.some(b=>b.id==='nx-ok-cancel-dialog-cancel-button'&&(b.innerText||b.value||'').trim()==='Cancel')&&!e.querySelector('a[href],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"]'))return 'warning';
   if(!submission||labels.filter(s=>s==='yes').length!==1||labels.filter(s=>s==='no').length!==1||bs.some(b=>b.disabled||b.getAttribute('aria-disabled')==='true')||e.querySelector('a[href],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"]'))return false;
   const named=[e,...e.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(n=>n.getAttribute('aria-label')==='Form Return'||(n.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>document.getElementById(id)?.textContent.trim()||'').join(' ')==='Form Return');
   const titles=[...copy.querySelectorAll('[id],h1,h2,h3,h4,h5,h6,[role="heading"]')].filter(n=>n.textContent.trim()==='Form Return');
   if(!named&&!titles.length)return false;for(const n of titles)n.remove();
   return copy.textContent.replace(/\s+/g,' ').trim()===`${form} has completed. Do you wish to return to form?`?'completion':false;
  },{submission,form:spec.form}):'absent';
  if(!eligible)hold();if(known==='warning'&&accepted>=allowed)hold('repeated_warning');
  if(!known){
   // Submission can expose a partially rendered completion before its viewer
   // response. Observe without acting only within the existing popup deadline.
   if(submission&&settle){unknownSince??=Date.now();if(Date.now()<settle)return false;}
   hold('unknown_dialog');
  }
  // Bind acknowledgement to the current owned context, exact catalog form and
  // retained requested dates/basis. A clinical or second form cannot qualify.
  if(await page.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`).count()!==1||await page.locator('[id^="nxSubmitButton_"]:visible').count()!==1)hold();
  const selector='input:not([type="button"]):not([type="submit"]),textarea,[role="textbox"]';
  const controls=await page.evaluateHandle(selector=>{const es=[...document.querySelectorAll(selector)];return es.length>512?null:es.map(e=>[e,...['id','type','role','aria-label','aria-labelledby','title'].map(a=>e.getAttribute(a)),[...(e.labels||[])].map(l=>l.textContent).join('\n'),(e.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join('\n')]);},selector);
  try{
  for(const [name,value] of [[spec.start,request.start_date],[spec.end,request.end_date]].filter(([name])=>name)){const field=page.getByRole('textbox',{name,exact:true,includeHidden:true});if(await field.count()!==1||await field.inputValue({timeout:500})!==dateText(value))hold();}
  const patient=spec.patient?page.getByRole('textbox',{name:spec.patient,exact:true,includeHidden:true}):null;
  if(patient&&(await patient.count()!==1||!await patient.isVisible()||await patient.inputValue()!==''))hold();
  const patientField=patient?await patient.elementHandle({timeout:500}):null;
  const basis=page.locator('.p-dropdown').filter({has:page.getByRole('combobox',{name:spec.basis_label??'Date Selector',exact:true,includeHidden:true})});
  if((await basis.locator('.p-dropdown-label').innerText({timeout:500})).trim()!==spec.date_bases[request.date_basis])hold();
  const start=await page.getByRole('textbox',{name:spec.start,exact:true,includeHidden:true}).elementHandle({timeout:500}),end=await page.getByRole('textbox',{name:spec.end,exact:true,includeHidden:true}).elementHandle({timeout:500}),basisLabel=await basis.locator('.p-dropdown-label').elementHandle({timeout:500});
  if(!active())return false;
  if(runner.ctx!==context||runner.page!==page||page.isClosed())hold('ownership_changed');
  if(known==='warning')accepted++; // One acknowledgement per allowed future field across date blur and Process submission.
  try{
   // Verify and activate in one browser turn: an awaited locator must never
   // rematch a different Okay/Cancel confirmation after the prior checks.
   const clicked=await page.evaluate(({controls,selector,start,end,patient,basisLabel,formId,form,startValue,endValue,basisValue,expectedOrigin,deadline,known,submission,provider,scope,hasProgram,allBlank})=>{
    const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden',buttons='button,input[type="button"],input[type="submit"],[role="button"]';
    const live=[...document.querySelectorAll(selector)];
    if(!controls||live.length!==controls.length||live.some((e,i)=>{const sig=[e,...['id','type','role','aria-label','aria-labelledby','title'].map(a=>e.getAttribute(a)),[...(e.labels||[])].map(l=>l.textContent).join('\n'),(e.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join('\n')];return sig.some((v,k)=>v!==controls[i][k]);}))return false;
    const fields=[start,end,...(patient?[patient]:[])];if(patient&&patient.value!=='')return false;
    if(Date.now()>=deadline||location.origin!==expectedOrigin||![...fields,basisLabel].every(e=>e?.isConnected&&visible(e))||start.value!==startValue||end.value!==endValue||basisLabel.innerText.trim()!==basisValue)return false;
    const forms=[...document.querySelectorAll('[id^="nxSubmitButton_"]')].filter(visible);
    if(forms.length!==1||forms[0].id!==`nxSubmitButton_${formId}`)return false;
    if(known==='completion'||submission){
     const opts=[...document.querySelectorAll('[role="option"]')].filter(visible).map(e=>({name:e.textContent.trim(),selected:e.classList.contains('ui-state-highlight')})),live=opts.filter(x=>x.name.startsWith('DIVI ')).map(x=>x.name),picked=opts.filter(x=>x.selected).map(x=>x.name),all=scope?.length===1&&scope[0]==='ALL';
     if(typeof provider!=='string'||!provider||!Array.isArray(scope)||!scope.length||scope.includes('ALL')&&!all||opts.some(x=>!x.name)||new Set(live).size!==live.length||new Set(picked).size!==picked.length||hasProgram&&!live.length)return false;
     const expected=hasProgram&&!(all&&allBlank)?[provider,...(all?live:scope)]:[provider];
     if(new Set(expected).size!==expected.length||picked.length!==expected.length||!expected.every(p=>picked.includes(p)))return false;
    }
    const ds=[...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible);if(known==='absent')return ds.length===0;const roots=ds.filter(e=>!ds.some(parent=>parent!==e&&parent.contains(e)));if(roots.length!==1)return false;
    const d=roots[0],bs=[...d.querySelectorAll(buttons)].filter(visible),labels=bs.map(b=>(b.innerText||b.value||'').trim().toLowerCase());
    if(bs.length!==2||d.querySelector('input:not([type="button"]):not([type="submit"]),textarea,select,[contenteditable]:not([contenteditable="false"])'))return false;
    const copy=d.cloneNode(true);for(const b of copy.querySelectorAll(buttons))b.remove();
    if(known==='completion'){
     if(!submission||labels.filter(s=>s==='yes').length!==1||labels.filter(s=>s==='no').length!==1||bs.some(b=>b.disabled||b.getAttribute('aria-disabled')==='true')||d.querySelector('a[href],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"]'))return false;
     const named=[d,...d.querySelectorAll('[role="dialog"],[role="alertdialog"]')].some(n=>n.getAttribute('aria-label')==='Form Return'||(n.getAttribute('aria-labelledby')||'').split(/\s+/).map(id=>document.getElementById(id)?.textContent.trim()||'').join(' ')==='Form Return');
     const titles=[...copy.querySelectorAll('[id],h1,h2,h3,h4,h5,h6,[role="heading"]')].filter(n=>n.textContent.trim()==='Form Return');
     if(!named&&!titles.length)return false;for(const n of titles)n.remove();
     return copy.textContent.replace(/\s+/g,' ').trim()===`${form} has completed. Do you wish to return to form?`;
    }
    if(labels.filter(s=>/^(ok|okay)$/.test(s)).length!==1||labels.filter(s=>s==='cancel').length!==1)return false;
    if(!/^future date entered[.!]?$/.test(copy.textContent.replace(/\s+/g,' ').trim().toLowerCase())){
     const inner=ds.length===2?ds.find(n=>n!==d):null,text=[],walk=document.createTreeWalker(copy,NodeFilter.SHOW_TEXT);
     while(walk.nextNode()){const s=walk.currentNode.textContent.replace(/\s+/g,' ').trim();if(s)text.push(s);}
     if(d.getAttribute('role')!=='dialog'||inner?.getAttribute('role')!=='alertdialog'||text.length!==2||text[0]!=='?'||text[1]!=='Future date entered.'||!bs.every(b=>inner.contains(b)&&!b.disabled&&b.getAttribute('aria-disabled')!=='true')||!bs.some(b=>b.id==='nx-ok-cancel-dialog-ok-button'&&(b.innerText||b.value||'').trim()==='OK')||!bs.some(b=>b.id==='nx-ok-cancel-dialog-cancel-button'&&(b.innerText||b.value||'').trim()==='Cancel')||d.querySelector('a[href],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"]'))return false;
    }
    const button=bs[labels.findIndex(s=>/^(ok|okay)$/.test(s))];if(button.disabled||button.getAttribute('aria-disabled')==='true')return false;
    button.click();return true;
   },{controls,selector,start,end,patient:patientField,basisLabel,formId:spec.form_id,form:spec.form,startValue:dateText(request.start_date),endValue:dateText(request.end_date),basisValue:spec.date_bases[request.date_basis],expectedOrigin:origin,deadline,known,submission,provider,scope:request.programs,hasProgram:!!spec.program,allBlank:!!spec.all_blank});
   if(!clicked)hold();
   if(known==='completion'||known==='absent'){unknownSince=null;return false;} // Observe only; cleanup owns Yes after a validated export.
   await dialogs.first().waitFor({state:'hidden',timeout:1000});
  }catch{hold();}
  unknownSince=null;return true;
  }finally{await controls.dispose();}
 };
 const check=async(active=()=>true,submission=false,settle=0)=>{
  let expired=false,timer;const deadline=Math.min(Date.now()+2500,settle||Infinity);
  try{
   if(Date.now()>=deadline)throw Object.assign(new Error('REPORT_DATE_GUARD_REJECTED'),{guardReason:unknownSince!==null?'unknown_dialog':'probe_timeout'});
   return await Promise.race([inspect(()=>!expired&&active(),deadline,submission,settle),new Promise((resolve,reject)=>{timer=setTimeout(()=>{expired=true;active()?reject(Object.assign(new Error('REPORT_DATE_GUARD_REJECTED'),{guardReason:settle&&Date.now()>=settle&&unknownSince!==null?'unknown_dialog':'probe_timeout'})):resolve(false);},Math.max(0,deadline-Date.now()));})]);
  }catch(error){if(!active())return false;throw review(['unknown_dialog','repeated_warning','ownership_changed','verification_failed','native_prompt','probe_timeout'].includes(error.guardReason)?error.guardReason:'verification_failed');}
  finally{expired=true;clearTimeout(timer);}
 };
 return {eligible,check,interrupted,pending:()=>unknownSince!==null,reviewPending:()=>review('unknown_dialog'),perform:async action=>{if(nativeSeen)hold('native_prompt');return eligible?Promise.race([Promise.resolve().then(action),interrupted]):action();},dispose:()=>{if(eligible)page.off?.('dialog',native);}};
}

// 0.18.45: read-only recognition of exactly the observed future-date warning (either of the two shapes accepted above:
// a single OK/Cancel dialog reading "Future date entered.", or PCNX's "?" decorator with its nested alertdialog and
// fixed button ids). Used only by harmless-close.mjs to identify the warning on a job's own form; it never clicks,
// reads values out of the page or accepts anything.
export async function futureDateWarningShape(page){
 try{
  const dialogs=page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible');
  if(!await dialogs.count())return false;
  return await dialogs.evaluateAll(es=>{
   const roots=es.filter(e=>!es.some(parent=>parent!==e&&parent.contains(e)));if(roots.length!==1)return false;
   const e=roots[0],visible=n=>!!n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden';
   const bs=[...e.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]')].filter(visible);
   if(bs.length!==2||e.querySelector('input:not([type="button"]):not([type="submit"]),textarea,select,[contenteditable]:not([contenteditable="false"])')||e.querySelector('a[href],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"]'))return false;
   const labels=bs.map(b=>(b.innerText||b.value||'').trim().toLowerCase());
   const copy=e.cloneNode(true);for(const b of copy.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]'))b.remove();
   if(labels.filter(s=>/^(ok|okay)$/.test(s)).length===1&&labels.filter(s=>s==='cancel').length===1&&/^future date entered[.!]?$/.test(copy.textContent.replace(/\s+/g,' ').trim().toLowerCase()))return true;
   const inner=es.length===2?es.find(n=>n!==e):null,text=[],walk=document.createTreeWalker(copy,NodeFilter.SHOW_TEXT);
   while(walk.nextNode()){const s=walk.currentNode.textContent.replace(/\s+/g,' ').trim();if(s)text.push(s);}
   return e.getAttribute('role')==='dialog'&&inner?.getAttribute('role')==='alertdialog'&&text.length===2&&text[0]==='?'&&text[1]==='Future date entered.'&&bs.every(b=>inner.contains(b))&&bs.some(b=>b.id==='nx-ok-cancel-dialog-ok-button'&&(b.innerText||b.value||'').trim()==='OK')&&bs.some(b=>b.id==='nx-ok-cancel-dialog-cancel-button'&&(b.innerText||b.value||'').trim()==='Cancel');
  });
 }catch{return false;}
}

export async function waitReportPopup(popup,confirmation,{deadline=Date.now()+180000,validation}={}){
 if(!confirmation.eligible&&!validation)return popup;
 let active=true,probing;
 const sleep=()=>new Promise(r=>setTimeout(r,100));
 const probe=()=>probing??=Promise.resolve().then(async()=>{if(validation)await validation(()=>active);if(active&&confirmation.eligible)await confirmation.check(()=>active,true,deadline);}).finally(()=>{probing=null;});
 const result=popup.then(async viewer=>{
  // Once an unknown dialog was observed, an early viewer cannot bypass it.
  // Only a current exact completion/warning or its disappearance ends settling.
  while(active&&confirmation.pending?.()){await probe();if(confirmation.pending?.())await sleep();}
  active=false;return viewer;
 },error=>{if(active&&confirmation.pending?.())throw confirmation.reviewPending();active=false;throw error;});
 const monitor=(async()=>{while(active){await sleep();if(active)await probe();}})();
 try{return await Promise.race([result,monitor.then(()=>new Promise(()=>{})),confirmation.interrupted??new Promise(()=>{})]);}finally{active=false;confirmation.dispose?.();await monitor.catch(()=>{});}
}
