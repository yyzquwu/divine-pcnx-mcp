import { DIALOG_SELECTOR,ReportError,dateText,origin } from './report.mjs';
import { createHash } from 'node:crypto';
import { writeFile,mkdir,readFile } from 'node:fs/promises';
import path from 'node:path';
import { todayPacific } from './catalog-plans-drafts.mjs';

const iso=s=>/^\d{4}-\d{2}-\d{2}$/.test(s)?s:s.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/,'$3-$1-$2');
// Dec 3 2026 (DEFECT-DATAIN-07): the window is decided on Pacific calendar dates. A month is accepted once its first day has begun in
// Pacific time, and while that first day is after the same Pacific date one year ago (Feb 29 rolls to Mar 1). Before, the first
// day was taken as UTC midnight against the local clock, so from 4 PM (5 PM PDT) on a month's last day the next month counted.
export function dates(month,now=new Date()){
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))throw Error('Invalid month');
 const [y,m]=month.split('-').map(Number),a=month+'-01',z=month+'-'+new Date(y,m,0).getDate();
 const today=todayPacific(now),[ty,tm,td]=today.split('-').map(Number),yearAgo=new Date(Date.UTC(ty-1,tm-1,td)).toISOString().slice(0,10);
 if(a>today||a<=yearAgo)throw Error('Month outside supported historical year');
 return {a,z};
}
export function episode(options,a,z){
 const v=options.filter(s=>/Program\s*:\s*DIVINE HEALTHCARE SERVICES, INC\.$/.test(s)).map(label=>{const m=label.match(/Episode #\s*(\d+)\s+Admit\s*:\s*(\d{2}\/\d{2}\/\d{4})\s+Discharge\s*:\s*(None|\d{2}\/\d{2}\/\d{4})/);return m?{label,number:m[1],start:iso(m[2]),end:m[3]==='None'?null:iso(m[3])}:null;}).filter(Boolean);
 let hit=v.filter(x=>x.start<=z&&(!x.end||x.end>=z));if(!hit.length)hit=v.filter(x=>x.start<=z&&x.end>=a);
 if(hit.length!==1)throw Error('Agency episode needs review; no unique matching month');return hit[0];
}
export function response(raw,dob){
 const got=raw.match(/Date Of Birth:\s*([^\r\n]+)/i)?.[1]?.trim();if(!got||iso(got)!==iso(dob))throw Error('Response DOB does not match selected patient');
 const blocks=raw.split(/Eligibility or Benefit Information\s*\d*\s*:/i).slice(1),mc=blocks.filter(s=>/Insurance Type:\s*Medicaid\b/i.test(s)&&/Service Type:\s*Health Benefit Plan Coverage\b/i.test(s));
 const active=mc.some(s=>/^\s*Active Coverage \(1\)/i.test(s)),inactive=mc.some(s=>/^\s*Inactive(?: Coverage)? \(6\)/i.test(s));
 return {identity_verified:true,coverage:active&&!inactive?'Active Medicaid':inactive&&!active?'Inactive Medicaid':'Review response',other_payer:blocks.some(s=>/^\s*Other or Additional Payor \(R\)/i.test(s)),county_code:raw.match(/^County Code:[ \t]*([^\r\n]*)/m)?.[1]?.trim()||null,aid_code:raw.match(/^Primary Aid Code:[ \t]*([^\r\n]*)/m)?.[1]?.trim()||null,response_sha256:createHash('sha256').update(raw).digest('hex')};
}
export const scope=(events,pre)=>pre&&events.some(x=>x.endpoint.endsWith('/handleComponentEvent')&&x.from_date_sent)&&events.some(x=>x.endpoint.endsWith('/handleComponentEvent')&&x.through_date_sent);
export async function setInquiryDates(p,start,end,a,z,{settleMs=600,pollMs=75,timeoutMs=2500}={}){
 if(![settleMs,pollMs,timeoutMs].every(v=>Number.isFinite(v)&&v>0)||timeoutMs<settleMs)throw Error('Invalid date stabilization timing');
 const wanted=[dateText(a),dateText(z)],tokens=[a,z,...wanted,a.replaceAll('-',''),z.replaceAll('-','')],pending=new Set();
 let activity=performance.now(),failed=false;
 const requested=q=>{
  // Only date-change traffic can delay field settling; background requests are irrelevant.
  try{if(!new URL(q.url()).pathname.endsWith('/handleComponentEvent'))return;const body=q.postData()||'';if(!tokens.some(d=>body.includes(d)))return;}catch{return;}
  pending.add(q);activity=performance.now();
 },finished=q=>{if(pending.delete(q))activity=performance.now();};
 const rejected=q=>{if(pending.has(q)){failed=true;finished(q);}},listeners=[['request',requested],['requestfinished',finished],['requestfailed',rejected]];
 for(const [event,fn]of listeners)p.on?.(event,fn);
 try{
  for(let n=0;n<3;n++){
   failed=false;
   for(const [el,d]of[[start,wanted[0]],[end,wanted[1]]]){await el.fill(d);await el.press('Tab');}
   const deadline=performance.now()+timeoutMs;let previous=[],changed=performance.now();
   while(performance.now()<deadline){
    const values=await Promise.all([start.inputValue({timeout:Math.max(1,deadline-performance.now())}),end.inputValue({timeout:Math.max(1,deadline-performance.now())})]),now=performance.now();
    if(values.some((v,i)=>v!==previous[i])){previous=values;changed=now;}
    if(!pending.size&&now-Math.max(changed,activity)>=settleMs){
     if(failed||values.some((v,i)=>v!==wanted[i]))break;
     const before=activity,final=await Promise.all([start.inputValue({timeout:Math.max(1,deadline-performance.now())}),end.inputValue({timeout:Math.max(1,deadline-performance.now())})]);
     if(!pending.size&&!failed&&activity===before&&performance.now()<deadline&&final.every((v,i)=>v===wanted[i]))return;
     previous=final;changed=performance.now();
    }
    await new Promise(resolve=>setTimeout(resolve,Math.min(pollMs,Math.max(1,deadline-performance.now()))));
   }
   // Do not issue new date changes while an earlier change is still unresolved.
   if(pending.size)break;
  }
  throw Error('Inquiry date not retained after bounded stabilization');
 }finally{for(const [event,fn]of listeners)p.off?.(event,fn);}
}
// Waits on the Generic radio and the date fields it unlocks rather than page-wide network idle, which PCNX background
// traffic can hold off for the whole timeout. The click is retried once if the controls never become ready.
export async function selectGeneric(p,start,end,{attempts=2,timeoutMs=5000,pollMs=50}={}){
 if(![attempts,timeoutMs,pollMs].every(v=>Number.isFinite(v)&&v>0))throw Error('Invalid Generic readiness timing');
 const radio=p.getByRole('radio'),generic=p.getByText('Generic',{exact:true});
 const probe=async(check,deadline)=>{try{return await check({timeout:Math.max(1,deadline-performance.now())});}catch(err){if(err?.name==='TimeoutError')return false;throw err;}};
 for(let n=0;n<attempts;n++){
  await generic.click();
  const deadline=performance.now()+timeoutMs;
  for(;;){
   if(await probe(o=>radio.isChecked(o),deadline)&&await probe(o=>start.isEditable(o),deadline)&&await probe(o=>end.isEditable(o),deadline))return;
   if(performance.now()>=deadline)break;
   await new Promise(resolve=>setTimeout(resolve,Math.min(pollMs,Math.max(1,deadline-performance.now()))));
  }
 }
 throw Error(await probe(o=>radio.isChecked(o),performance.now()+pollMs)?'Inquiry date fields not ready':'Generic inquiry type missing');
}
const home=`${origin}/#/home`;
const CLEANUP_DIALOG_CSS='[role="dialog"],[role="alertdialog"],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show';
const submitSelector='[id^="nxSubmitButton_"]:visible';
const foreignPage=(context,anchor,page)=>context.pages().some(p=>p!==anchor&&p!==page&&!p.isClosed());

export async function inquire({PATID,month},r,dir){
 if(!/^\d+$/.test(PATID))throw Error('Invalid PATID');const {a,z}=dates(month);await mkdir(dir,{recursive:true});
 const file=path.join(dir,`${month}_${PATID}.json`),evidence={PATID,month,from_date:a,through_date:z,posted:false,request_submitted:false,started_at:new Date().toISOString()};
 const cached=await readFile(file,'utf8').then(JSON.parse).catch(()=>null);if(cached?.status!=='Needs review'&&cached?.request_scope_verified&&cached?.identity_verified&&cached?.coverage!=='Review response'&&cached.response_sha256===createHash('sha256').update(cached.raw_response||'').digest('hex'))return {...cached,cached:true};
 const anchor=r.page,context=r.ctx;
 let task,ownedForm,submittedForm,cleanupProbe,trace;
 const noteError=err=>Object.assign(evidence,{status:'Needs review',error:String(err.message).split('\n')[0],error_detail:String(err.message),completed_at:new Date().toISOString()});
 try {
  task=await r.acquireTaskPage({reuseOnly:true});r.busy=true;
  const p=task.page,dialogs=p.locator(DIALOG_SELECTOR),submits=p.locator(submitSelector);
  const discard=p.getByRole('button',{name:'Discard',exact:true}).and(p.locator(':visible'));
  const client=p.getByRole('textbox',{name:'Client ID search',exact:true});
  const field=p.getByRole('textbox',{name:'271 Eligibility Benefit Response Data textarea',exact:true});
  const ownedPage=()=>r.page===p&&r.ctx===context&&!foreignPage(context,anchor,p);
  await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).fill('Real Time');
  const form=p.getByRole('row').filter({hasText:'Real Time Inquiry (270) Request'});await form.waitFor({timeout:15000});
  if(!ownedPage()||p.url()!==home||await dialogs.count()||await submits.count()||await discard.count())throw Error('Inquiry search left clean Home');
  await form.getByText('Real Time Inquiry (270) Request',{exact:true}).click();
  await discard.waitFor();await client.waitFor();
  if(!ownedPage()||new URL(p.url()).origin!==origin||await dialogs.count()||await submits.count()>1)throw Error('The 270 form could not be verified');
  const formUrl=p.url(),discardHandle=await discard.elementHandle(),clientHandle=await client.elementHandle();
  const formControls=discard.or(client).or(submits),pinned=await formControls.elementHandles();
  // Recheck the opened form and, during cleanup, click its pinned Discard in one browser evaluation.
  ownedForm=async(click=false)=>ownedPage()&&p.url()===formUrl&&await formControls.or(dialogs).evaluateAll((nodes,{url,expected,button,search,click})=>{
   if(location.href!==url||nodes.length!==expected.length||nodes.some(el=>!expected.includes(el))||!nodes.includes(search)||!nodes.includes(button))return false;
   if(click){
    if(button.matches(':disabled,[aria-disabled="true"]'))return false;
    button.click();
   }
   return true;
  },{url:formUrl,expected:pinned,button:discardHandle,search:clientHandle,click});
  if(!await ownedForm())throw Error('The 270 form controls changed');
  // 0.18.57: after Process Request -> OK, PCNX re-renders the 270 form (new elements, cleared values), so the pinned
  // controls above no longer match and the strict check cannot pass again.
  // 0.18.58: the 0.18.57 post-submission check also required one Client ID search box and one 271 textarea and split
  // the controls by tag; on live PCNX (Dec 4 7:17 PM) it still declined, so Discard was never clicked. The click now
  // rests only on what proves ownership: the inquiry's own task page, the 270 form URL this tab opened, no visible
  // dialog, at most one visible submit button and exactly one visible, enabled Discard outside any dialog. The checks
  // and the click run in one browser evaluation. Any mismatch leaves the page for review, as before.
  submittedForm=async()=>ownedPage()&&p.url()===formUrl&&await discard.evaluateAll((nodes,{url,dialogCss,submitCss})=>{
   const shown=n=>{const b=n.getBoundingClientRect();return b.width>0&&b.height>0&&getComputedStyle(n).visibility!=='hidden';};
   if(location.href!==url||nodes.length!==1)return false;
   if(document.querySelector('dialog[open]')||[...document.querySelectorAll(dialogCss)].some(shown))return false;
   if([...document.querySelectorAll(submitCss)].filter(shown).length>1)return false;
   const [button]=nodes;
   if(!button.isConnected||!shown(button)||button.matches(':disabled,[aria-disabled="true"]')||button.closest(dialogCss+',dialog'))return false;
   button.click();return true;
  },{url:formUrl,dialogCss:CLEANUP_DIALOG_CSS,submitCss:'[id^="nxSubmitButton_"]'});
  // 0.18.58: counts-only picture of the form at cleanup (no text values, no patient data), saved to the evidence file
  // whether or not Discard is clicked, so the real post-response shape can be read without seeing the page.
  cleanupProbe=async()=>{
   const n=l=>l.count().then(c=>Math.min(64,c)).catch(()=>-1);
   const probe={url_equals_formUrl:p.url()===formUrl,owned_page:ownedPage(),discard_visible_count:await n(discard),client_search_count:await n(client),textarea_271_count:await n(field),submit_count:await n(submits),dialog_count:await n(dialogs)};
   Object.assign(probe,await discard.evaluateAll((nodes,dialogCss)=>({discard_enabled:nodes.length>0&&nodes.every(x=>!x.matches(':disabled,[aria-disabled="true"]')),discard_in_dialog:nodes.some(x=>!!x.closest(dialogCss+',dialog')),discard_is_submit:nodes.some(x=>/^nxSubmitButton_/.test(x.id||''))}),CLEANUP_DIALOG_CSS).catch(()=>({discard_enabled:null,discard_in_dialog:null,discard_is_submit:null})));
   probe.union_by_tag_role=await discard.or(client).or(field).or(submits).or(dialogs).evaluateAll(nodes=>{const c={};for(const x of nodes){const role=(x.getAttribute('role')||'').toLowerCase().replace(/[^a-z]/g,'').slice(0,20),k=x.tagName.toLowerCase().replace(/[^a-z0-9-]/g,'').slice(0,20)+(role?'/'+role:'');c[k]=Math.min(64,(c[k]||0)+1);}return c;}).catch(()=>null);
   return probe;
  };
  const transport=[];trace=q=>{const b=q.postData()||'',match=d=>[d,dateText(d),d.replaceAll('-','')].some(s=>b.includes(s));if(match(a)||match(z))transport.push({endpoint:new URL(q.url()).pathname,from_date_sent:match(a),through_date_sent:match(z),patient_id_sent:b.includes(PATID)});};p.on('request',trace);
  await client.fill(PATID);
  const hit=p.getByRole('row').filter({hasText:`(${PATID})`});await hit.waitFor({timeout:15000});if(await hit.count()!==1)throw Error('Ambiguous patient match');
  const row=await hit.innerText(),dob=row.match(/\b\d{2}\/\d{2}\/\d{4}\b/)?.[0];if(!dob)throw Error('Patient DOB missing from search');evidence.selected_patient_dob=dob;
  await hit.click();await p.getByRole('row').filter({hasText:'Client Name'}).waitFor({state:'hidden'});
  await p.waitForFunction(()=>Array.from(document.querySelectorAll('[role="combobox"]')).some(e=>!e.disabled),null,{timeout:20000});
  const dropdown=name=>p.locator('.p-dropdown').filter({has:p.getByRole('combobox',{name:new RegExp(name)})});
  await dropdown('Episode Number').getByRole('button',{name:'dropdown trigger',exact:true}).click();await p.getByRole('option').first().waitFor();
  const eps=(await p.getByRole('option').allTextContents()).map(s=>s.replace(/\s+/g,' ').trim());evidence.agency_episode_options=eps;const ep=episode(eps,a,z);evidence.episode=ep;evidence.agency_episode_covers_month_end=!ep.end||ep.end>z;
  await p.getByRole('option',{name:ep.label,exact:true}).click();
  await p.getByRole('option',{name:ep.label,exact:true}).waitFor({state:'hidden'});
  await dropdown('Guarantor').getByRole('button',{name:'dropdown trigger',exact:true}).click();await p.getByRole('option').first().waitFor();evidence.guarantor_options=(await p.getByRole('option').allTextContents()).map(s=>s.replace(/\s+/g,' ').trim());const dmc=p.getByRole('option',{name:/\(1\)DMC Medi-Cal$/});if(await dmc.count()!==1)throw Error('DMC guarantor not uniquely available');await dmc.click();
  const start=p.getByRole('textbox',{name:/^From Date/}),end=p.getByRole('textbox',{name:/Through Date/});
  await selectGeneric(p,start,end);
  await setInquiryDates(p,start,end,a,z);
  if((await field.inputValue()).trim())throw Error('Stale response exists before request');
  if(!(await client.inputValue()).includes(`(${PATID})`))throw Error('Patient changed before request');
  evidence.guarantor=(await dropdown('Guarantor').innerText()).trim();evidence.pre_submission_fields={patient_matches:(await client.inputValue()).includes(`(${PATID})`),from:await start.inputValue(),through:await end.inputValue()};evidence.request_fields_verified_before_submission=evidence.pre_submission_fields.patient_matches&&evidence.pre_submission_fields.from===dateText(a)&&evidence.pre_submission_fields.through===dateText(z);if(!evidence.request_fields_verified_before_submission)throw Error('Patient or dates changed before request');await writeFile(file,JSON.stringify(evidence,null,2));
  const go=p.getByRole('button').filter({hasText:/^\s*Process Request\s*$/});if(await go.count()!==1||!await ownedForm())throw Error('Request action ambiguous');await go.click();evidence.request_submitted=true;
  const ok=p.getByRole('button',{name:'OK',exact:true}),complete=p.getByText('Compile complete.',{exact:true}).and(p.locator(':visible'));
  await ok.waitFor({timeout:60000});
  if(!ownedPage()||p.url()!==formUrl||!await dialogs.or(ok).or(complete).evaluateAll((nodes,url)=>{
   const buttons=nodes.filter(n=>n.matches('button,[role="button"]')),messages=nodes.filter(n=>n.textContent.trim()==='Compile complete.'&&!n.matches('button,[role="button"]'));
   if(location.href!==url||buttons.length!==1||messages.length!==1||nodes.length<3)return false;
   const [button]=buttons,[message]=messages;
   if(button.matches(':disabled,[aria-disabled="true"]')||!nodes.filter(n=>n!==button&&n!==message).every(n=>n.contains(button)&&n.contains(message)))return false;
   button.click();return true;
  },formUrl))throw Error('Unexpected inquiry message; inspect source');
  await p.waitForFunction(()=>Array.from(document.querySelectorAll('textarea')).some(e=>e.getAttribute('aria-label')==='271 Eligibility Benefit Response Data textarea'&&e.value.trim()),null,{timeout:60000});
  evidence.raw_response=await field.inputValue();evidence.response_request_values={patient_matches:(await client.inputValue()).includes(`(${PATID})`),from:await start.inputValue(),through:await end.inputValue()};
  evidence.request_fields_verified_after_response=evidence.response_request_values.patient_matches&&evidence.response_request_values.from===dateText(a)&&evidence.response_request_values.through===dateText(z);
  evidence.request_transport_scope=transport;evidence.request_scope_verified=scope(transport,evidence.request_fields_verified_before_submission);evidence.scope_evidence='Patient and dates read immediately before submission; both date-change events sent to PCNX; response DOB matched. PCNX clears form values after response.';
  if(!evidence.request_scope_verified)throw Error('Request date scope not confirmed in transport');
  Object.assign(evidence,response(evidence.raw_response,dob),{completed_at:new Date().toISOString(),status:'Response captured and identity/date checked'});
 } catch(err){noteError(err);if(!task)throw err;}
 finally {
  try{
   if(task){
    if(trace)task.page.off('request',trace);
    try{
     const probe=evidence.request_submitted&&cleanupProbe?await cleanupProbe().catch(()=>null):null;
     const path=await ownedForm?.(true)?'strict':evidence.request_submitted&&await submittedForm?.()?'post_submission':'declined';
     if(probe)evidence.cleanup_probe={...probe,decision:path};
     if(path!=='declined'){
      // Live Dec 4: PCNX goes straight back to Home after Discard, with no confirmation. Any dialog after the click is
      // unexpected and is left for review without being clicked.
      const tp=task.page,box=tp.getByRole('textbox',{name:'What can I help you find?',exact:true}),until=Date.now()+15000;
      for(;;){
       if(await tp.locator(DIALOG_SELECTOR).count())throw Error('A dialog appeared after Discard; it was left for review');
       if(tp.url()===home&&await box.isVisible())break;
       if(Date.now()>until)throw Error('Discard did not return to Home');
       await tp.waitForTimeout(100);
      }
     }else if(evidence.identity_verified){
      throw new ReportError('INQUIRY_REVIEW_REQUIRED','The verified inquiry could not confirm cleanup of its 270 form.',422);
     }
    }
    finally{await task.release({requiredHome:true});}
   }
  }catch(err){
   // 0.18.57: a verified response stays a verified result, so a retry in this job's folder reuses it from cache. The
   // cleanup failure is recorded separately and the job still stops for review.
   if(evidence.identity_verified&&evidence.request_scope_verified&&evidence.status!=='Needs review')Object.assign(evidence,{cleanup_status:'Needs review',cleanup_error:String(err.message).split('\n')[0],cleanup_failed_at:new Date().toISOString()});
   else noteError(err);
   if(err instanceof ReportError)throw err;
   throw new ReportError('INQUIRY_REVIEW_REQUIRED','The 270 inquiry did not complete cleanup. Private evidence is retained.',422);
  }finally{
   if(task)r.busy=false;
   await writeFile(file,JSON.stringify(evidence,null,2));
  }
 }
 return evidence;
}
