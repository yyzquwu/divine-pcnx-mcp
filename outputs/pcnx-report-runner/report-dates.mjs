// Report-filter dates use keyboard events so the PCNX widget commits its model.
export async function enterReportDates(page,spec,request,{confirmation,dateText,mismatch}){
 for(const [name,value] of [[spec.start,request.start_date],[spec.end,request.end_date]]){
  const field=page.getByRole('textbox',{name,exact:true});
  if(await field.count()!==1||!await field.isVisible())mismatch();
  await confirmation.perform(()=>field.press('ControlOrMeta+A'));
  await confirmation.perform(()=>field.pressSequentially(dateText(value)));
  await confirmation.perform(()=>field.press('Tab'));
  if(confirmation.eligible)await confirmation.check();
  if(await field.inputValue()!==dateText(value))mismatch();
 }
}

export async function verifyReportDates(page,spec,request,{dateText,mismatch}){
 for(const [name,value] of [[spec.start,request.start_date],[spec.end,request.end_date]]){
  const field=page.getByRole('textbox',{name,exact:true,includeHidden:true});
  if(await field.count()!==1||!await field.isVisible()||await field.inputValue()!==dateText(value))mismatch();
 }
 if(spec.patient){const patient=page.getByRole('textbox',{name:spec.patient,exact:true,includeHidden:true});if(await patient.count()!==1||!await patient.isVisible()||await patient.inputValue()!=='')mismatch();}
 if(spec.date_bases){
  const basis=page.locator('.p-dropdown').filter({has:page.getByRole('combobox',{name:'Date Selector',exact:true,includeHidden:true})});
  if((await basis.locator('.p-dropdown-label').innerText()).trim()!==spec.date_bases[request.date_basis])mismatch();
 }
}
