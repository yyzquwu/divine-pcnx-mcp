import { Runner,dateText } from './report.mjs';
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
export async function inquire({PATID,month},pw,dir){
 if(!/^\d+$/.test(PATID))throw Error('Invalid PATID');const {a,z}=dates(month);await mkdir(dir,{recursive:true});
 const file=path.join(dir,`${month}_${PATID}.json`),r=new Runner(dir,pw),evidence={PATID,month,from_date:a,through_date:z,posted:false,request_submitted:false,started_at:new Date().toISOString()};
 const cached=await readFile(file,'utf8').then(JSON.parse).catch(()=>null);if(cached?.request_scope_verified&&cached?.identity_verified&&cached?.coverage!=='Review response'&&cached.response_sha256===createHash('sha256').update(cached.raw_response||'').digest('hex'))return {...cached,cached:true};
 try {
  if((await r.open({interactive:false})).state!=='ready')throw Error('PCNX sign-in needed');const p=r.page;
  await p.getByRole('textbox',{name:'What can I help you find?',exact:true}).fill('Real Time');
  const form=p.getByRole('row').filter({hasText:'Real Time Inquiry (270) Request'});await form.waitFor({timeout:15000});await form.getByText('Real Time Inquiry (270) Request',{exact:true}).click();await p.getByRole('button',{name:'Discard',exact:true}).waitFor();
  const transport=[];p.on('request',q=>{const b=q.postData()||'',match=d=>[d,dateText(d),d.replaceAll('-','')].some(s=>b.includes(s));if(match(a)||match(z))transport.push({endpoint:new URL(q.url()).pathname,from_date_sent:match(a),through_date_sent:match(z),patient_id_sent:b.includes(PATID)});});
  const client=p.getByRole('textbox',{name:'Client ID search',exact:true});await client.fill(PATID);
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
  for(let n=0;n<2;n++){await p.getByText('Generic',{exact:true}).click();await p.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});if(await p.getByRole('radio').isChecked())break;}
  if(!await p.getByRole('radio').isChecked())throw Error('Generic inquiry type missing');
  const start=p.getByRole('textbox',{name:/^From Date/}),end=p.getByRole('textbox',{name:/Through Date/});
  await setInquiryDates(p,start,end,a,z);
  const field=p.getByRole('textbox',{name:'271 Eligibility Benefit Response Data textarea',exact:true});if((await field.inputValue()).trim())throw Error('Stale response exists before request');
  if(!(await client.inputValue()).includes(`(${PATID})`))throw Error('Patient changed before request');
  evidence.guarantor=(await dropdown('Guarantor').innerText()).trim();evidence.pre_submission_fields={patient_matches:(await client.inputValue()).includes(`(${PATID})`),from:await start.inputValue(),through:await end.inputValue()};evidence.request_fields_verified_before_submission=evidence.pre_submission_fields.patient_matches&&evidence.pre_submission_fields.from===dateText(a)&&evidence.pre_submission_fields.through===dateText(z);if(!evidence.request_fields_verified_before_submission)throw Error('Patient or dates changed before request');await writeFile(file,JSON.stringify(evidence,null,2));
  const go=p.getByRole('button').filter({hasText:/^\s*Process Request\s*$/});if(await go.count()!==1)throw Error('Request action ambiguous');await go.click();evidence.request_submitted=true;
  await p.getByRole('button',{name:'OK',exact:true}).waitFor({timeout:60000});if(!(await p.locator('body').innerText()).includes('Compile complete.'))throw Error('Unexpected inquiry message; inspect source');
  await p.getByRole('button',{name:'OK',exact:true}).click();
  await p.waitForFunction(()=>Array.from(document.querySelectorAll('textarea')).some(e=>e.getAttribute('aria-label')==='271 Eligibility Benefit Response Data textarea'&&e.value.trim()),null,{timeout:60000});
  evidence.raw_response=await field.inputValue();evidence.response_request_values={patient_matches:(await client.inputValue()).includes(`(${PATID})`),from:await start.inputValue(),through:await end.inputValue()};
  evidence.request_fields_verified_after_response=evidence.response_request_values.patient_matches&&evidence.response_request_values.from===dateText(a)&&evidence.response_request_values.through===dateText(z);
  evidence.request_transport_scope=transport;evidence.request_scope_verified=scope(transport,evidence.request_fields_verified_before_submission);evidence.scope_evidence='Patient and dates read immediately before submission; both date-change events sent to PCNX; response DOB matched. PCNX clears form values after response.';
  if(!evidence.request_scope_verified)throw Error('Request date scope not confirmed in transport');
  Object.assign(evidence,response(evidence.raw_response,dob),{completed_at:new Date().toISOString(),status:'Response captured and identity/date checked'});
 } catch(err){Object.assign(evidence,{status:'Needs review',error:String(err.message).split('\n')[0],error_detail:String(err.message),completed_at:new Date().toISOString()});}
 finally {await r.close();await writeFile(file,JSON.stringify(evidence,null,2));}
 return evidence;
}
