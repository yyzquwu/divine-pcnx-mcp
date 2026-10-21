import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {enterReportDates,verifyReportDates} from './report-dates.mjs';
import {reportDateConfirmation} from './report-date-confirmation.mjs';
import {reportById} from './catalog.mjs';
import {origin,dateText,provider,programs,ReportError} from './report.mjs';
const spec=reportById('authorization-status'),request={report:spec.id,date_basis:'authorization-end',start_date:'2026-10-20',end_date:'2026-11-19',programs:['ALL'],format:'csv'};
const modal=`<div role="dialog"><div role="alertdialog"><span>?</span><hr><p>Future date entered.</p><button id="nx-ok-cancel-dialog-ok-button" onclick="window.ack=(window.ack||0)+1;window.accepted=true;document.querySelector('main').removeAttribute('aria-hidden');this.closest('[role=dialog]').remove()">OK</button><button id="nx-ok-cancel-dialog-cancel-button" onclick="window.cancelled=true">Cancel</button></div></div>`;
const widget=(warning=modal)=>`<main><input id="start" aria-label="${spec.start}" value="10/20/2026"><input id="end" aria-label="${spec.end}" value="10/20/2026"><input aria-label="${spec.patient}" value=""><div class="p-dropdown"><input role="combobox" aria-label="Date Selector"><span class="p-dropdown-label">End Date of Auth</span></div><div role="option" class="ui-state-highlight">${provider}</div><div role="option" class="ui-state-highlight">${programs[0]}</div><button id="scope-clear">Clear</button><button id="scope-all">All</button><button id="nxSubmitButton_${spec.form_id}" onclick="window.processed=true">Process</button></main><script>(()=>{window.model={start:'10/20/2026',end:'10/20/2026'};window.keyups={start:0,end:0};for(const id of ['start','end']){const e=document.getElementById(id);e.onkeyup=k=>{if(!['Tab','Control','Meta'].includes(k.key)){window.keyups[id]++;window.model[id]=e.value;}};e.onblur=()=>{if(id==='end'&&window.model.end==='11/19/2026'&&!window.accepted){document.querySelector('main').setAttribute('aria-hidden','true');document.body.insertAdjacentHTML('beforeend',${JSON.stringify(warning)});}};}for(const id of ['scope-clear','scope-all'])document.getElementById(id).onclick=()=>{for(const key of ['start','end'])document.getElementById(key).value=window.model[key];};})()</script>`;
const mismatch=()=>{throw new ReportError('FILTER_MISMATCH','Requested report dates and basis were not retained.',502);};
async function fixture(t,html=widget()){
 const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());const ctx=await browser.newContext(),page=await ctx.newPage();await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}));await page.goto(origin+'/#/form/report');
 const confirmation=reportDateConfirmation({runner:{ctx,page},page,spec,request,origin,dateText,provider,review:()=>new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review exact report warning.',409),today:'2026-10-20'});t.after(()=>confirmation.dispose());return {page,options:{confirmation,dateText,mismatch}};
}

test('keyboard report entry commits the model through blur confirmation and later scope redraws',async t=>{
 const {page,options}=await fixture(t);await enterReportDates(page,spec,request,options);
 assert.deepEqual(await page.evaluate(()=>window.model),{start:'10/20/2026',end:'11/19/2026'});assert.equal(await page.evaluate(()=>window.ack),1);assert.equal(await page.evaluate(()=>window.cancelled),undefined);assert.ok(await page.evaluate(()=>window.keyups.start>=10&&window.keyups.end>=10));
 await page.locator('#scope-clear').click();await page.locator('#scope-all').click();await verifyReportDates(page,spec,request,options);assert.equal(await page.getByRole('textbox',{name:spec.end,exact:true}).inputValue(),'11/19/2026');assert.equal(await page.evaluate(()=>window.processed),undefined);await page.locator(`[id="nxSubmitButton_${spec.form_id}"]`).click();assert.equal(await page.evaluate(()=>window.processed),true);
});

test('the old fill path can pass an immediate DOM read then fail final verification after model redraw',async t=>{
 const {page,options}=await fixture(t),field=page.getByRole('textbox',{name:spec.end,exact:true});await field.fill('11/19/2026');await field.press('Tab');assert.equal(await field.inputValue(),'11/19/2026');assert.equal(await page.evaluate(()=>window.model.end),'10/20/2026');await page.locator('#scope-clear').click();await page.locator('#scope-all').click();assert.equal(await field.inputValue(),'10/20/2026');await assert.rejects(verifyReportDates(page,spec,request,options),e=>e.code==='FILTER_MISMATCH');assert.deepEqual(await page.evaluate(()=>[window.ack||0,window.processed||false]),[0,false]);
});

test('final pre-Process verification rejects changed dates, basis and duplicate or hidden date controls',async t=>{
 const changes=[()=>document.getElementById('end').value='10/20/2026',()=>document.getElementById('start').value='10/21/2026',()=>document.querySelector('.p-dropdown-label').textContent='Begin Date of Auth',()=>document.getElementById('end').style.display='none',()=>{const e=document.getElementById('end').cloneNode();e.style.display='none';document.querySelector('main').append(e);}];
 for(const change of changes){const {page,options}=await fixture(t);await enterReportDates(page,spec,request,options);await page.evaluate(change);await assert.rejects(verifyReportDates(page,spec,request,options),e=>e.code==='FILTER_MISMATCH');assert.equal(await page.evaluate(()=>window.processed),undefined);await page.context().browser().close();}
});

test('keyboard entry never accepts an unknown blur warning or changes dates to bypass it',async t=>{
 const {page,options}=await fixture(t,widget(modal.replace('Future date entered.','Unknown report confirmation.')));await assert.rejects(enterReportDates(page,spec,request,options),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.deepEqual(await page.evaluate(()=>[window.ack||0,window.processed||false,document.getElementById('end').value]),[0,false,'11/19/2026']);
});

test('blur confirmation precedes retained-value reads and entry has no fill fallback or artificial delay',async()=>{
 const values=new Map(),actions=[];let blocked=false;const page={getByRole:(_,{name})=>({count:async()=>1,isVisible:async()=>true,press:async key=>{actions.push(key);if(key==='Tab')blocked=true;},pressSequentially:async(value,opts)=>{assert.equal(opts,undefined);actions.push('keys:'+value);values.set(name,value);},inputValue:async()=>{assert.equal(blocked,false);actions.push('read');return values.get(name);}})},confirmation={eligible:true,perform:fn=>fn(),check:async()=>{actions.push('confirmation');blocked=false;}};
 await enterReportDates(page,spec,request,{confirmation,dateText,mismatch});assert.deepEqual(actions,['ControlOrMeta+A','keys:10/20/2026','Tab','confirmation','read','ControlOrMeta+A','keys:11/19/2026','Tab','confirmation','read']);
});

test('final pre-Process verification holds repopulated, missing, hidden or duplicate ALL patient filters',async t=>{
 const changes=[e=>e.value='SYNTHETIC_SELECTED_PATIENT',e=>e.remove(),e=>e.style.display='none',e=>{const x=e.cloneNode();x.style.display='none';e.after(x);}];
 for(const change of changes){const {page,options}=await fixture(t);await enterReportDates(page,spec,request,options);const patient=page.getByRole('textbox',{name:spec.patient,exact:true});await patient.evaluate(change);await assert.rejects(verifyReportDates(page,spec,request,options),e=>e.code==='FILTER_MISMATCH');assert.equal(await page.evaluate(()=>window.processed),undefined);await page.context().browser().close();}
});
