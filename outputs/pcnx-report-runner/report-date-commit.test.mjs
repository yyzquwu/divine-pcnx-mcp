import test from 'node:test';
import assert from 'node:assert/strict';
import {browserLease} from './browser-fixture.mjs';
import {enterReportDates,verifyReportDates,rejectedReportDates,checkRejectedReportDates} from './report-dates.mjs';
import {waitReportPopup} from './report-date-confirmation.mjs';
import {reportById} from './catalog.mjs';
import {origin,dateText,ReportError} from './report.mjs';
const spec=reportById('census'),request={start_date:'2000-01-01',end_date:'2026-10-22'},confirmation={eligible:false,perform:f=>f(),dispose(){},pending:()=>false},mismatch=()=>{throw Error('dates changed');};
const form=`<input id="a" aria-label="${spec.start}" value="01/01/2000"><input id="b" aria-label="${spec.end}" value="10/22/2026"><input aria-label="${spec.patient}" value=""><button id="nxSubmitButton_${spec.form_id}">Process</button>`;
async function fixture(t,html){const b=await browserLease({channel:'chrome',headless:true});t.after(()=>b.close());const p=await b.newPage();await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}));await p.goto(origin+'/#/form/test');return p;}
test('dates already displayed still commit both delayed click-initialized models before Process',async t=>{
 const p=await fixture(t,form+`<script>window.model={};for(const id of ['a','b']){const e=document.getElementById(id);let ready=false,timer;e.onclick=()=>setTimeout(()=>ready=true,100);e.oninput=()=>{if(ready){clearTimeout(timer);timer=setTimeout(()=>window.model[id]=e.value,200);}};}document.querySelector('button').onclick=()=>window.valid=window.model.a==='01/01/2000'&&window.model.b==='10/22/2026';</script>`);
 const a=p.getByRole('textbox',{name:spec.start,exact:true});await a.press('ControlOrMeta+A');await a.pressSequentially('01/01/2000');await a.press('Tab');assert.equal(await a.inputValue(),'01/01/2000');assert.equal(await p.evaluate(()=>window.model.a),undefined);
 await enterReportDates(p,spec,request,{confirmation,dateText,mismatch});await verifyReportDates(p,spec,request,{dateText,mismatch});await p.locator('button').click();assert.deepEqual(await p.evaluate(()=>[window.model,window.valid]),[{a:'01/01/2000',b:'10/22/2026'},true]);
});
const modal=fields=>`<div role="dialog"><div role="alertdialog"><span>!</span><h2>Processing Report</h2><p>The following fields are missing:</p><p>${fields}</p><button id="nx-error-dialog-ok-button" onclick="window.dismissed=true">OK</button></div></div>`;
test('ordinary census missing Start/End dates stop immediately as review, never sign-in or a resubmission',async t=>{
 const p=await fixture(t,form);for(const field of ['Start Date','End Date','Start Date End Date']){await p.setContent(form+modal(field));assert.equal(await rejectedReportDates(p,spec),true);const popup=new Promise(()=>{});await assert.rejects(waitReportPopup(popup,confirmation,{validation:async active=>{if(await rejectedReportDates(p,spec)&&active())throw new ReportError('REPORT_DATE_REVIEW_REQUIRED','Date registration failed',409);}}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await p.evaluate(()=>window.dismissed),undefined);}
});
test('missing-date recognition refuses other fields, extra text, editable/ambiguous or clinical forms',async t=>{
 const p=await fixture(t,form);for(const html of [form+modal('Patient'),form+modal('Start Date PRIVATE_TEXT'),form+modal('Start Date').replace('</p><button','</p><input></input><button'),form+modal('Start Date')+modal('End Date'),form.replace(spec.form_id,'CLINICAL')+modal('Start Date')]){await p.setContent(html);assert.equal(await rejectedReportDates(p,spec),false);assert.equal(await p.evaluate(()=>window.dismissed),undefined);}
});
test('a viewer wins a late missing-date probe without a retrospective review or click',async()=>{
 let release,checked=false;const popup=new Promise(r=>release=r),p=waitReportPopup(popup,confirmation,{validation:async active=>{await new Promise(r=>setTimeout(r,100));if(active())checked=true;}});setTimeout(()=>release('viewer'),120);assert.equal(await p,'viewer');assert.equal(checked,false);
});
test('an unresponsive validation probe is bounded and cannot replace the winner with a late review',async()=>{
 const page={locator:()=>({count:()=>new Promise(()=>{})})},reasons=[],review=r=>{reasons.push(r);return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Date review',409);};
 await assert.rejects(checkRejectedReportDates(page,spec,()=>true,review,20),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.deepEqual(reasons,['probe_timeout']);
 reasons.length=0;let active=true;const p=checkRejectedReportDates(page,spec,()=>active,review,30);active=false;await p;assert.deepEqual(reasons,[]);
});
