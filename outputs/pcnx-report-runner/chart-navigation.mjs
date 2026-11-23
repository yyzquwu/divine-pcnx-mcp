import {guard} from './documents.mjs';
import {captureProfile,parseProfile} from './patient-profile.mjs';
import {DIALOG_SELECTOR,ReportError} from './report.mjs';

const fail=(stage='NAVIGATION_LAYOUT')=>{throw new ReportError('CHART_NAVIGATION_REVIEW',`The exact read-only chart navigation is missing, disabled or ambiguous (${stage}); no chart evidence was accepted.`,409);};
const unready=()=>{throw new ReportError('CHART_SELECTION_NOT_READY','The verified patient selection did not settle before navigation; no chart evidence was accepted.',409);};
const visible=l=>l.filter({visible:true});
const views=['myDay','All Doc/Chart','Appointment and Referral Disposition','Documents in Draft and for Co_signature','ROIs','SBAT','KPI Dashboards','PCNX Training Videos'];
async function surface(p){
 guard(p);
 if(await visible(p.getByRole('button',{name:'Discard',exact:true})).count())throw new ReportError('FORM_OPEN','Chart navigation stopped at an editable form.',409);
 if(await p.locator(DIALOG_SELECTOR).count())throw new ReportError('REVIEW_REQUIRED','Chart navigation stopped at a dialog requiring review.',409);
}
export async function waitChartSelection(p,identity,{timeout=5000}={}){
 const start=Date.now();let prev,since=start;
 for(;;){
  await surface(p);
  const controls=[visible(p.getByRole('link',{name:'Client Name',exact:true})),visible(p.getByRole('list',{name:'Selected Client',exact:true})),visible(p.getByRole('combobox',{name:'Header Episode',exact:true}))];
  const counts=[];for(const l of controls)counts.push(await l.count());
  if(counts[0]!==1||counts[2]!==1||counts[1]>1)fail('SELECTION_CONTROLS');
  const handles=[];let raw;
  try{
   for(const [i,l] of controls.entries()){const left=timeout-(Date.now()-start);if(left<=0)unready();handles.push(counts[i]?await l.elementHandle({timeout:left}):null);}
   raw=await p.evaluate(([h,s,e])=>({header:h.isConnected?h.innerText:'',selected_client:s?.isConnected?s.innerText:null,selection_ready:!!s?.isConnected&&!!s.getClientRects().length,episode_options:[...e.options].map(o=>({label:o.textContent.trim(),value:o.value,selected:o.selected}))}),handles);
  }catch(e){if(e.name==='TimeoutError')unready();throw e;}finally{await Promise.allSettled(handles.filter(Boolean).map(h=>h.dispose()));}
  // All three controls are read in one browser turn. Never wait through an
  // observed wrong patient or scope; only same-context rendering may settle.
  const profile=parseProfile(raw,identity);
  if(!profile.identity_verified)throw new ReportError('IDENTITY_MISMATCH','Chart selection does not match the requested patient.',409);
  if(!profile.scope_verified)throw new ReportError('SCOPE_MISMATCH','All Episodes must remain selected before chart navigation.',409);
  await surface(p);const sig=raw.selection_ready&&profile.identity.selected_client_verified===true?JSON.stringify(raw):null,now=Date.now();if(!sig||sig!==prev)since=now;
  if(now-start>=timeout)unready();
  if(sig&&sig===prev&&now-since>=500&&now-start>=1000)return;
  prev=sig;await new Promise(r=>setTimeout(r,100));
 }
}
export async function openDocumentChart(p,identity){
 const check=async()=>{
  await surface(p);
  await captureProfile(p,identity);guard(p);
 };
 await waitChartSelection(p,identity);
 const header=visible(p.getByRole('banner'));if(await header.count()!==1)fail('HEADER');
 const tab=visible(header.getByRole('tab',{name:'All Doc/Chart',exact:true}));
 const click=async(l,stage,settle=false)=>{await check();if(await l.count()!==1||!await l.isEnabled())fail(stage);await l.click({timeout:5000});if(settle)await waitChartSelection(p,identity);await check();};
 await check();
 const count=await tab.count();
 if(count>1)fail('DIRECT_TAB');
 if(count===1){await click(tab,'DIRECT_TAB',true);return;}
 // A long selected-client header can move the view into PCNX's navigation overflow.
 const toggle=visible(header.getByRole('button',{name:'Menu List Dropdown Toggle',exact:true}));
 if(await toggle.count()!==1||!await toggle.isEnabled())fail('MENU_TOGGLE');
 if(await toggle.getAttribute('aria-expanded')!=='true')await click(toggle,'MENU_TOGGLE');
 if(await toggle.getAttribute('aria-expanded')!=='true')fail('MENU_NOT_EXPANDED');
 // PCNX renders this popup outside the banner. Verify its full observed menu,
 // then choose only its exact chart link; other menus and page text are excluded.
 const menu=visible(p.getByRole('menu')).filter({has:p.getByRole('menuitem',{name:'All Doc/Chart',exact:true})});
 await menu.waitFor({state:'visible',timeout:5000}).catch(()=>fail('MENU_POPUP'));
 if(await menu.count()!==1||await menu.getByRole('menuitem').count()!==views.length)fail('MENU_CONTENTS');
 for(const name of views)if(await visible(menu.getByRole('menuitem',{name,exact:true})).count()!==1)fail('MENU_CONTENTS');
 const item=visible(menu.getByRole('menuitem',{name:'All Doc/Chart',exact:true}));if(!await item.isEnabled())fail('MENU_ITEM');
 await click(visible(item.getByRole('link',{name:'All Doc/Chart',exact:true})),'MENU_LINK',true);
}
