// PCNX initializes the date editor on click and commits asynchronously after typing/blur.
// A retained date that differs reports only its field and the two MM/DD/YYYY dates. Any other text is withheld.
const shownDate=v=>/^\d{2}\/\d{2}\/\d{4}$/.test(v)?v:null;
const dateMismatch=(field,expected,observed)=>({field,expected:shownDate(expected),observed:shownDate(observed)});
// 0.18.45: a report without an end-date control (spec.end null) enters and verifies only its start date.
export const dateFields=(spec,request)=>[['start_date',spec.start,request.start_date],['end_date',spec.end,request.end_date]].filter(([,name])=>name);
export async function enterReportDates(page,spec,request,{confirmation,dateText,mismatch,edit=(_,locator,action)=>action(locator)}){
 for(const [key,name,value] of dateFields(spec,request)){
  const locator=page.getByRole('textbox',{name,exact:true}),expected=dateText(value);
  if(await locator.count()!==1||!await locator.isVisible())mismatch();
  await edit({kind:'text',label:name,expected},locator,async field=>{
   await confirmation.perform(()=>field.click());
   await confirmation.perform(()=>page.waitForTimeout(150));
   await confirmation.perform(()=>field.press('ControlOrMeta+A'));
   await confirmation.perform(()=>field.press('Backspace'));
   await confirmation.perform(()=>(field.pressSequentially??field.type).call(field,expected,{delay:75}));
   await confirmation.perform(()=>page.waitForTimeout(300));
   await confirmation.perform(()=>field.press('Tab'));
   if(confirmation.eligible)await confirmation.check();
   await confirmation.perform(()=>page.waitForTimeout(300));
   const observed=await field.inputValue();
   if(observed!==expected)mismatch(dateMismatch(key,expected,observed));
  });
 }
}

// Recognize only the owned report's exact missing-date validation. Never dismiss or resubmit it.
export async function rejectedReportDates(page,spec){
 if(await page.locator('[id^="nxSubmitButton_"]:visible').count()!==1||await page.locator(`[id="nxSubmitButton_${spec.form_id}"]:visible`).count()!==1)return false;
 return page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible').evaluateAll((es,names)=>{
  const roots=es.filter(e=>!es.some(p=>p!==e&&p.contains(e)));if(roots.length!==1)return false;
  const e=roots[0],visible=n=>!!n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden',bs=[...e.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]')].filter(visible);
  if(bs.length!==1||bs[0].id!=='nx-error-dialog-ok-button'||!/^OK$/i.test((bs[0].innerText||bs[0].value||'').trim())||e.querySelector('input:not([type="button"]):not([type="submit"]),textarea,select,[contenteditable]'))return false;
  const c=e.cloneNode(true);for(const b of c.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"]'))b.remove();
  const parts=[],walk=document.createTreeWalker(c,NodeFilter.SHOW_TEXT);while(walk.nextNode()){const t=walk.currentNode.textContent.replace(/\s+/g,' ').trim();if(t)parts.push(t);}
  const t=parts.join(' ').replace(/^!\s*/,'');
  return names.some(n=>t===`Processing Report The following fields are missing: ${n}`)||t===`Processing Report The following fields are missing: ${names.join(' ')}`;
 },[spec.start,spec.end].filter(Boolean).map(n=>n.replace(/ date$/i,'')));
}

export async function checkRejectedReportDates(page,spec,active,review,timeoutMs=1500){
 let timer;
 try{
  const rejected=await Promise.race([rejectedReportDates(page,spec),new Promise((resolve,reject)=>{timer=setTimeout(()=>active()?reject(review('probe_timeout')):resolve(false),timeoutMs);})]);
  if(rejected&&active())throw review('date_entry_rejected');
 }catch(e){if(active())throw e?.code==='REPORT_DATE_REVIEW_REQUIRED'?e:review('verification_failed');}
 finally{clearTimeout(timer);}
}

export async function verifyReportDates(page,spec,request,{dateText,mismatch}){
 for(const [key,name,value] of dateFields(spec,request)){
  const field=page.getByRole('textbox',{name,exact:true,includeHidden:true});
  if(await field.count()!==1||!await field.isVisible())mismatch();
  const observed=await field.inputValue(),expected=dateText(value);
  if(observed!==expected)mismatch(dateMismatch(key,expected,observed));
 }
 if(spec.patient){const patient=page.getByRole('textbox',{name:spec.patient,exact:true,includeHidden:true});if(await patient.count()!==1||!await patient.isVisible()||await patient.inputValue()!=='')mismatch();}
 if(spec.date_bases){
  const basis=page.locator('.p-dropdown').filter({has:page.getByRole('combobox',{name:spec.basis_label??'Date Selector',exact:true,includeHidden:true})});
  if((await basis.locator('.p-dropdown-label').innerText()).trim()!==spec.date_bases[request.date_basis])mismatch();
 }
}
