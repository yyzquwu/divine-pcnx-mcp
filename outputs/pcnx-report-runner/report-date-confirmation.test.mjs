import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {reportDateConfirmation,futureAuthorizationEnd,waitReportPopup} from './report-date-confirmation.mjs';
import {Runner,ReportError,origin,dateText,headerMatches,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {jobsRead} from './jobs-read.mjs';

const request={report:'authorization-status',date_basis:'authorization-end',start_date:'2026-10-20',end_date:'2026-11-19',programs:['ALL'],format:'csv'},spec=reportById(request.report),privateText='PRIVATE_PATIENT_TOKEN';
const warning=(text='Future date entered',buttons='<button onclick="window.ack=(window.ack||0)+1;this.parentNode.remove()">Okay</button><button onclick="window.cancelled=true">Cancel</button>')=>`<div role="alertdialog"><p>${text}</p>${buttons}</div>`;
const decorated=()=>`<div role="dialog"><div role="alertdialog"><span>?</span><hr><p>Future date entered.</p><button id="nx-ok-cancel-dialog-ok-button" onclick="window.ack=(window.ack||0)+1;this.closest('[role=dialog]').remove()">OK</button><button id="nx-ok-cancel-dialog-cancel-button" onclick="window.cancelled=true">Cancel</button></div></div>`;
const form=()=>`<input aria-label="${spec.start}" value="10/20/2026"><input aria-label="${spec.end}" value="11/19/2026"><input aria-label="${spec.patient}" value=""><div class="p-dropdown"><input role="combobox" aria-label="Date Selector"><span class="p-dropdown-label">End Date of Auth</span></div><div role="option" class="ui-state-highlight">${provider}</div><div role="option" class="ui-state-highlight">${programs[0]}</div><button id="nxSubmitButton_${spec.form_id}">Process</button>`;
const completion=()=>`<div role="alertdialog" aria-label="Form Return"><h2>Form Return</h2><p>${spec.form} has completed. Do you wish to return to form?</p><button onclick="window.yes=(window.yes||0)+1">Yes</button><button onclick="window.no=(window.no||0)+1">No</button></div>`;
async function fixture(t,html=form()+warning(),url=origin+'/#/form/report'){
 const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());const ctx=await browser.newContext(),page=await ctx.newPage();await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:html}));await page.goto(url);
 const runner={ctx,page},review=()=>new ReportError('REPORT_DATE_REVIEW_REQUIRED','Known report date confirmation requires review.',409);
 const make=(v=request,s=spec)=>reportDateConfirmation({runner,page,spec:s,request:v,origin,dateText,provider,review,today:'2026-10-20'});
 return {page,runner,make};
}
function beforeActivation(page,action){const evaluate=page.evaluate.bind(page);page.evaluate=async(fn,arg)=>{if(arg?.start)await action(arg);return evaluate(fn,arg);};}

test('exact future authorization-end warning is acknowledged once with retained dates and basis',async t=>{
 const f=await fixture(t),gate=f.make();assert.equal(gate.eligible,true);assert.equal(await gate.check(),true);assert.equal(await f.page.evaluate(()=>window.ack),1);assert.equal(await f.page.evaluate(()=>window.cancelled),undefined);
 assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true}).inputValue(),'11/19/2026');assert.equal(await gate.check(),false);
 await f.page.locator('body').evaluate((b,html)=>b.insertAdjacentHTML('beforeend',html),warning());await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack),1);
 assert.equal(headerMatches('Date Range: 10/20/2026 - 11/19/2026 End Date of Auth',request),true);assert.equal(headerMatches('Date Range: 10/20/2026 - 10/20/2026 End Date of Auth',request),false);
});
test('unknown, ambiguous and editable confirmations remain untouched with no source strings in errors',async t=>{
 const f=await fixture(t);
 for(const html of [warning(privateText),warning('Future date entered '+privateText),warning()+warning(),warning('Future date entered','<button>Okay</button><button>Cancel</button><button>Delete</button>'),warning('Future date entered','<input aria-label="Patient"><button>Okay</button><button>Cancel</button>'),...['','plaintext-only'].map(v=>warning('Future date entered',`<div contenteditable="${v}"></div><button>Okay</button><button>Cancel</button>`)),warning('Future date entered','<button>Yes</button><button>No</button>')]){
  await f.page.setContent(form()+html);await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&!JSON.stringify({message:e.message,...e}).includes(privateText));assert.equal(await f.page.evaluate(()=>window.ack||0),0);assert.equal(await f.page.locator('[role="alertdialog"]').count()>0,true);
 }
});
test('wrong source, clinical or multiple form, changed dates, basis and ownership cannot acknowledge',async t=>{
 const f=await fixture(t);
 const cases=[form().replace(spec.form_id,'clinical'),form()+'<button id="nxSubmitButton_clinical">Save</button>',form().replace('11/19/2026','11/18/2026'),form().replace('End Date of Auth','Begin Date of Auth')];
 for(const html of cases){await f.page.setContent(html+warning());await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
 await f.page.setContent(form()+warning());const gate=f.make();f.runner.ctx={};await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');f.runner.ctx=f.page.context();f.runner.page={};await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');
 const foreign=await fixture(t,form()+warning(),'https://foreign.example/#/form/report');await assert.rejects(foreign.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await foreign.page.evaluate(()=>window.ack||0),0);
});
test('historical dates and other report date bases do not authorize this acknowledgement',async t=>{
 const f=await fixture(t);
 for(const v of [{...request,end_date:'2026-10-20'},{...request,date_basis:'authorization-start'},{...request,date_basis:'authorization-entry'},{...request,report:'census'}]){assert.equal(f.make(v).eligible,false);await assert.rejects(f.make(v).check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');}
 assert.equal(futureAuthorizationEnd(request,'2026-11-19'),false);assert.equal(await f.page.evaluate(()=>window.ack||0),0);
});
test('a dialog replaced after validation cannot redirect acknowledgement to another Okay button',async t=>{
 const f=await fixture(t),get=f.page.getByRole.bind(f.page);let replaced=false;
 f.page.getByRole=(role,opts)=>{const control=get(role,opts);if(role==='textbox'&&opts?.name===spec.end){const read=control.inputValue.bind(control);control.inputValue=async(...args)=>{const value=await read(...args);if(!replaced){replaced=true;await f.page.locator('[role="alertdialog"]').evaluate((d,html)=>d.outerHTML=html,warning(privateText));}return value;};}return control;};
 await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack||0),0);assert.equal(await f.page.getByText(privateText,{exact:true}).count(),1);
});
test('hidden retained date controls cannot authorize a newly rendered changed date',async t=>{
 const f=await fixture(t),evaluate=f.page.evaluate.bind(f.page);let changed=false;
 beforeActivation(f.page,async arg=>{if(!changed){changed=true;await evaluate(({start})=>{const next=start.cloneNode();next.value='10/21/2026';start.style.display='none';start.after(next);},{start:arg.start});}});
 await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack||0),0);
});
test('one nested framework modal is accepted but independent dialogs or nested extra content are held',async t=>{
 const nested=`<div role="dialog">${warning('Future date entered','<button onclick="window.ack=1;this.closest(\'[role=dialog]\').remove()">Okay</button><button>Cancel</button>')}</div>`,f=await fixture(t,form()+nested);
 assert.equal(await f.make().check(),true);assert.equal(await f.page.evaluate(()=>window.ack),1);
 for(const html of [nested+warning(),nested.replace('</p>',' '+privateText+'</p>'),nested.replace('</p>','</p><button>Delete</button>')]){await f.page.setContent(form()+html);await f.page.evaluate(()=>window.ack=0);await assert.rejects(f.make().check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack),0);}
});
test('popup completion during a hung probe cannot later request preservation or review',async()=>{
 let reviews=0;const page={url:()=>origin+'/#/form/report',isClosed:()=>false,locator:()=>({count:()=>new Promise(()=>{})})},runner={ctx:{},page};
 const gate=reportDateConfirmation({runner,page,spec,request,origin,dateText,review:()=>{reviews++;return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);},today:'2026-10-20'}),viewer={verified:true};
 assert.equal(await waitReportPopup(new Promise(resolve=>setTimeout(()=>resolve(viewer),150)),gate),viewer);assert.equal(reviews,0);gate.dispose();
});
test('a probe rejected after popup completion cannot produce a late manual-review hold',async()=>{
 let reviews=0;const page={url:()=>origin+'/#/form/report',isClosed:()=>false,locator:()=>({count:async()=>1,evaluateAll:()=>new Promise((_,reject)=>setTimeout(()=>reject(Error(privateText)),150))})},runner={ctx:{},page};
 const gate=reportDateConfirmation({runner,page,spec,request,origin,dateText,review:()=>{reviews++;return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);},today:'2026-10-20'}),viewer={verified:true};
 assert.equal(await waitReportPopup(new Promise(resolve=>setTimeout(()=>resolve(viewer),150)),gate),viewer);assert.equal(reviews,0);gate.dispose();
});
test('a native browser prompt is held without accepting or dismissing any message',async t=>{
 const f=await fixture(t,form()+'<button onclick="window.nativeResult=confirm(\'PRIVATE_PATIENT_TOKEN\')">Trigger</button>'),gate=f.make();let dialog;f.page.on('dialog',d=>{dialog=d;});
 await assert.rejects(gate.perform(()=>f.page.getByRole('button',{name:'Trigger',exact:true}).click()),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&!JSON.stringify(e).includes(privateText));assert.ok(dialog);assert.equal(dialog.type(),'confirm');
 // Only this synthetic fixture dismisses its own prompt so assertions can run.
 await dialog.dismiss();assert.equal(await f.page.evaluate(()=>window.nativeResult),false);assert.equal(await f.page.evaluate(()=>window.ack||0),0);gate.dispose();
});
test('submission monitor handles a delayed exact DOM warning and stops observing once popup arrives',async t=>{
 const f=await fixture(t,form());await f.page.evaluate(html=>setTimeout(()=>document.body.insertAdjacentHTML('beforeend',html),50),warning('Future date entered','<button onclick="window.ack=1;this.parentNode.remove();window.open(\'about:blank\')">OK</button><button>Cancel</button>'));
 const popup=await waitReportPopup(f.page.waitForEvent('popup',{timeout:3000}),f.make());assert.ok(popup);assert.equal(await f.page.evaluate(()=>window.ack),1);await popup.close();
 let calls=0;const resolved={viewer:true};assert.equal(await waitReportPopup(Promise.resolve(resolved),{eligible:true,check:async()=>{calls++;}}),resolved);assert.equal(calls,0);
 const failure=Object.assign(Error('timeout'),{name:'TimeoutError'});await assert.rejects(waitReportPopup(Promise.reject(failure),f.make()),e=>e===failure);
});
test('review-required submission pauses without retry or cleanup clicks and persists only safe provenance',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-date-warning-'));
 const s=new Store(':memory:'),state={runs:0,release:null},r=new Runner(dir);
 t.after(async()=>{s.close();await rm(dir,{recursive:true,force:true});});
 const html='<div>AVPM | DIVI | Synthetic</div><button>Logout</button><input aria-label="What can I help you find?"><div role="row"><button>Undock '+spec.form+'</button><span>'+spec.form+'</span></div>';
 const {page:p}=await fixture(t,html,origin+'/#/home'),ctx=p.context();
 const selector='<button aria-label="dropdown trigger" onclick="this.nextElementSibling.hidden=false">Open</button>'
   +'<div role="option" hidden onclick="this.hidden=true">End Date of Auth</div>';
 const controls=form().replace('<span class="p-dropdown-label">',selector+'<span class="p-dropdown-label">')
   +'<button>Discard</button><button>'+spec.provider+' Clear</button><button>'+spec.program+' Clear</button><button>'+spec.program+' All</button>';
 await p.evaluate(({controls,dialog})=>{
   document.querySelector('[role=row] span').onclick=()=>{
     location.hash='/form/report';
     document.body.innerHTML=controls;
     document.querySelector('input').onclick=()=>document.body.insertAdjacentHTML('beforeend',dialog);
     document.querySelector('[id^=nxSubmitButton_]').onclick=()=>{window.processed=true;};
     [...document.querySelectorAll('button')].find(b=>b.textContent==='Discard').onclick=()=>{window.discarded=true;};
   };
 },{controls,dialog:warning(privateText)});
 Object.assign(r,{ctx,page:p,isAuthenticated:async()=>true,status:async()=>({state:'ready'}),acquireReportPage:async()=>({page:p,ownedPopupCount:()=>0,release:async opts=>{state.release=opts;}})});
 const run=r.run.bind(r);r.run=(...args)=>{state.runs++;return run(...args);};
 const q=new Queue(s,r,dir);t.after(()=>{q.closing=true;});
 const j=await q.wait(q.submit({...request,start_date:'2099-01-01',end_date:'2099-01-31'}).id);
 assert.deepEqual([j.state,j.code,q.paused,state.runs,state.release.preserveSurface],['failed','REPORT_DATE_REVIEW_REQUIRED',true,1,true]);
 assert.equal(j.report_failure.primary_stage,'report_date_confirmation');
 assert.equal(j.report_failure.interrupted_stage,'report_filters');
 assert.equal(j.report_failure.confirmation_reason,'unknown_dialog');
 assert.equal(j.report_failure.primary_code,'REPORT_DATE_REVIEW_REQUIRED');
 assert.deepEqual(jobsRead(s,{ids:[j.id]}).jobs[0].report_failure,j.report_failure);
 assert.ok(!JSON.stringify(j).includes(privateText));
 assert.deepEqual(await p.evaluate(()=>[!!window.processed,!!window.discarded,!!window.ack,!!window.cancelled]),[false,false,false,false]);
 assert.equal(await p.getByRole('alertdialog').count(),1);
});

test('normal completion before a delayed viewer response is observed without clicking or holding',async t=>{
 const f=await fixture(t,form()),url='https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?synthetic',gate=f.make();
 await f.page.context().route(url,async r=>{await new Promise(resolve=>setTimeout(resolve,900));await r.fulfill({contentType:'text/html',body:'<h1>Synthetic report viewer</h1>'});});
 await f.page.getByRole('button',{name:'Process',exact:true}).evaluate((b,{html,url})=>b.onclick=()=>{window.open(url);document.body.insertAdjacentHTML('beforeend',html);},{html:`<div role="dialog">${completion()}</div>`,url});
 const popup=f.page.waitForEvent('popup',{timeout:5000});popup.catch(()=>{});await gate.perform(()=>f.page.getByRole('button',{name:'Process',exact:true}).click());
 const viewer=await waitReportPopup(popup,gate);assert.equal(viewer.url(),url);assert.equal(await f.page.getByRole('alertdialog',{name:'Form Return',exact:true}).count(),1);
 assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);assert.equal(headerMatches('Date Range: 10/20/2026 - 11/19/2026 End Date of Auth',request),true);await viewer.close();
});

test('viewer-first completion does not restart monitoring or click the later return dialog',async t=>{
 const f=await fixture(t,form()),gate=f.make(),check=gate.check;let probes=0;gate.check=(...args)=>{probes++;return check(...args);};
 const popup=f.page.waitForEvent('popup',{timeout:3000});await f.page.evaluate(html=>{window.open('about:blank');setTimeout(()=>document.body.insertAdjacentHTML('beforeend',html),400);},completion());
 const viewer=await waitReportPopup(popup,gate),before=probes;await f.page.waitForTimeout(550);assert.equal(probes,before);assert.equal(await f.page.getByRole('alertdialog',{name:'Form Return',exact:true}).count(),1);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);await viewer.close();
});

test('normal completion is held during date setup and is still allowed after the one exact warning',async t=>{
 const f=await fixture(t,form()+completion()),gate=f.make();await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();
 await f.page.setContent(form()+warning());const next=f.make();assert.equal(await next.check(),true);await f.page.locator('body').evaluate((b,html)=>b.insertAdjacentHTML('beforeend',html),completion());assert.equal(await next.check(()=>true,true),false);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,1]);next.dispose();
});

test('completion never permits wrong body, title, controls, scope, report or ownership',async t=>{
 const f=await fixture(t,form()+completion()),modal=completion();
 const bad=[modal.replace(spec.form,'Another Report'),modal.replace('has completed.',`has completed. ${privateText}`),modal.replaceAll('Form Return','Other Form'),modal.replace('>No<','>Cancel<'),modal.replace('</p>','</p><input aria-label="Patient">'),modal.replace('</p>','</p><button>Delete</button>'),modal.replace('</p>','</p><a href="/other">Continue</a>'),modal.replace('>Yes<',' disabled>Yes<'),modal+warning(),modal+modal];
 for(const html of bad){await f.page.setContent(form()+html);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&!JSON.stringify(e).includes(privateText));gate.dispose();assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);}
 for(const html of [form().replace('11/19/2026','11/18/2026'),form().replace('End Date of Auth','Begin Date of Auth'),form().replace(spec.form_id,'clinical'),form()+'<button id="nxSubmitButton_clinical">Save</button>']){await f.page.setContent(html+modal);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();}
 await f.page.setContent(form()+modal);const wrong=f.make({...request,report:'census'});await assert.rejects(wrong.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');wrong.dispose();
 const lost=f.make();f.runner.ctx={};await assert.rejects(lost.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');lost.dispose();
 const foreign=await fixture(t,form()+modal,'https://foreign.example/#/form/report'),gate=foreign.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();
});

test('completion replaced during a scope read or changed ownership/selection is rechecked before returning',async t=>{
 const f=await fixture(t,form()+completion()),get=f.page.getByRole.bind(f.page);let mode='dialog',changed=false;const context=f.runner.ctx;
 f.page.getByRole=(role,opts)=>{const control=get(role,opts);if(role==='textbox'&&opts?.name===spec.end){const read=control.inputValue.bind(control);control.inputValue=async(...args)=>{const value=await read(...args);if(!changed){changed=true;if(mode==='dialog')await f.page.getByRole('alertdialog').evaluate(d=>d.querySelector('p').textContent='Unknown warning');else if(mode==='selection')await f.page.getByRole('option',{name:provider,exact:true}).evaluate(e=>e.className='');else f.runner.ctx={};}return value;};}return control;};
 for(mode of ['dialog','ownership','selection']){changed=false;f.runner.ctx=context;await f.page.setContent(form()+completion());const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);}
});

test('completion retains the exact provider/site selection for ALL, explicit sites and all-blank reports',async t=>{
 const f=await fixture(t,form()+completion());
 for(const html of [form().replace(provider,'OTHER PROVIDER'),form().replace(`class="ui-state-highlight">${provider}`,`class="">${provider}`),form().replace(`class="ui-state-highlight">${programs[0]}`,`class="">${programs[0]}`),form().replace(`<div role="option" class="ui-state-highlight">${programs[0]}</div>`,''),form()+`<div role="option" class="ui-state-highlight">Unexpected selection</div>`,form()+`<div role="option" class="ui-state-highlight">${programs[0]}</div>`,form()+`<div role="option">${programs[0]}</div>`]){await f.page.setContent(html+completion());const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();}
 await f.page.setContent(form()+`<div role="option">${programs[1]}</div>`+completion());const selected=f.make({...request,programs:[programs[0]]});assert.equal(await selected.check(()=>true,true),false);selected.dispose();const mismatch=f.make({...request,programs:[programs[1]]});await assert.rejects(mismatch.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');mismatch.dispose();
 await f.page.setContent(form().replace(`class="ui-state-highlight">${programs[0]}`,`class="">${programs[0]}`)+completion());const blank=f.make(request,{...spec,all_blank:true});assert.equal(await blank.check(()=>true,true),false);blank.dispose();assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);
});

test('completion changing to an unknown modal while waiting still holds, and absent popup still times out',async t=>{
 const f=await fixture(t,form()+completion());await f.page.evaluate(()=>setTimeout(()=>document.querySelector('[role="alertdialog"] p').textContent='Unknown warning',250));
 let timer;const pending=new Promise(resolve=>{timer=setTimeout(()=>resolve({viewer:true}),1000);});try{await assert.rejects(waitReportPopup(pending,f.make(),{deadline:Date.now()+1200}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');}finally{clearTimeout(timer);}
 await f.page.setContent(form()+completion());const failure=Object.assign(Error('timeout'),{name:'TimeoutError'});await assert.rejects(waitReportPopup(new Promise((_,reject)=>setTimeout(()=>reject(failure),250)),f.make()),e=>e===failure);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);
});

test('a native prompt during completion remains held and untouched',async t=>{
 const f=await fixture(t,form()+completion()),gate=f.make();let dialog,timer;f.page.on('dialog',d=>{dialog=d;});await f.page.evaluate(()=>setTimeout(()=>window.nativeResult=confirm('PRIVATE_PATIENT_TOKEN'),150));
 try{await assert.rejects(waitReportPopup(new Promise(resolve=>{timer=setTimeout(()=>resolve({viewer:true}),1000);}),gate),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&!JSON.stringify(e).includes(privateText));assert.ok(dialog);assert.equal(dialog.type(),'confirm');}finally{clearTimeout(timer);await dialog?.dismiss();gate.dispose();}
 assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.nativeResult]),[0,0,false]);
});

test('the exact observed isolated question warning acknowledges once without changing its dates',async t=>{
 const f=await fixture(t,form()+decorated()),gate=f.make();assert.equal(await gate.check(),true);assert.deepEqual(await f.page.evaluate(()=>[window.ack||0,window.cancelled||false]),[1,false]);assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true}).inputValue(),'11/19/2026');assert.equal(await gate.check(),false);
 await f.page.locator('body').evaluate((b,html)=>b.insertAdjacentHTML('beforeend',html),decorated());await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack),1);gate.dispose();
});

test('question decoration requires exact isolated copy, nested roles and stable enabled controls',async t=>{
 const f=await fixture(t,form()+decorated()),html=decorated();
 const bad=[html.replace('<span>?</span>','<span>??</span>'),html.replace('<span>?</span>','<span>!</span>'),html.replace('<span>?</span><hr><p>Future date entered.</p>','<p>?Future date entered.</p>'),html.replace('<span>?</span>','<span>?</span><span>?</span>'),html.replace('Future date entered.',`Future date entered. ${privateText}`),html.replace('Future date entered.','Future date entered!'),html.replace('nx-ok-cancel-dialog-ok-button','other-ok'),html.replace('nx-ok-cancel-dialog-cancel-button','other-cancel'),html.replace('>OK<','>Okay<'),html.replace('>Cancel<',' disabled>Cancel<'),html.replace('role="alertdialog"','role="dialog"'),html.replace('role="dialog"','role="region"'),html+warning(),html.replace('<hr>','<hr><input aria-label="Patient">'),html.replace('<hr>','<hr><button>Delete</button>'),html.replace('<hr>','<hr><a href="/other"></a>')];
 for(const modal of bad){await f.page.setContent(form()+modal);const gate=f.make();await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED'&&!JSON.stringify(e).includes(privateText));gate.dispose();assert.deepEqual(await f.page.evaluate(()=>[window.ack||0,window.cancelled||false]),[0,false]);}
 for(const fields of [form().replace('11/19/2026','11/18/2026'),form().replace('End Date of Auth','Begin Date of Auth'),form().replace(spec.form_id,'clinical'),form()+'<button id="nxSubmitButton_clinical">Save</button>']){await f.page.setContent(fields+html);const gate=f.make();await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();}
 const foreign=await fixture(t,form()+html,'https://foreign.example/#/form/report'),gate=foreign.make();await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();
});

test('decorated warning copy, controls and retained scope are reread in the atomic activation turn',async t=>{
 const f=await fixture(t,form()+decorated()),evaluate=f.page.evaluate.bind(f.page);let change=()=>{},changed=false;
 beforeActivation(f.page,async arg=>{if(!changed){changed=true;await evaluate(change,{end:arg.end});}});
 const changes=[()=>document.querySelector('[role="alertdialog"] span').textContent='??',()=>document.getElementById('nx-ok-cancel-dialog-ok-button').id='other-ok',()=>document.querySelector('[role="alertdialog"]').setAttribute('role','dialog'),()=>document.querySelector('[role="alertdialog"] p').textContent='Unknown warning',({end})=>end.value='11/18/2026'];
 for(change of changes){changed=false;await f.page.setContent(form()+decorated());const gate=f.make();await assert.rejects(gate.check(),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
});

test('the exact decorated submission warning can precede an untouched completion and delayed viewer',async t=>{
 const f=await fixture(t,form()+decorated()),url='https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?decorated';await f.page.context().route(url,async r=>{await new Promise(resolve=>setTimeout(resolve,650));await r.fulfill({contentType:'text/html',body:'<h1>Synthetic report viewer</h1>'});});
 await f.page.locator('#nx-ok-cancel-dialog-ok-button').evaluate((b,{html,url})=>b.onclick=()=>{window.ack=(window.ack||0)+1;b.closest('[role=dialog]').remove();document.body.insertAdjacentHTML('beforeend',html);window.open(url);},{html:completion(),url});
 const viewer=await waitReportPopup(f.page.waitForEvent('popup',{timeout:4000}),f.make());assert.equal(viewer.url(),url);assert.deepEqual(await f.page.evaluate(()=>[window.ack||0,window.yes||0,window.no||0,window.cancelled||false]),[1,0,0,false]);await viewer.close();
});

test('CSS-visible aria-hidden retained dates support the exact decorated warning and untouched completion',async t=>{
 const f=await fixture(t,`<main aria-hidden="true">${form()}</main>${decorated()}`),gate=f.make();
 assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true}).count(),0);assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true,includeHidden:true}).count(),1);assert.equal(await f.page.locator('main input').first().isVisible(),true);
 assert.equal(await gate.check(()=>true,true),true);assert.deepEqual(await f.page.evaluate(()=>[window.ack||0,window.cancelled||false]),[1,false]);assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true,includeHidden:true}).inputValue(),'11/19/2026');
 await f.page.locator('body').evaluate((b,html)=>b.insertAdjacentHTML('beforeend',html),completion());assert.equal(await gate.check(()=>true,true),false);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0]),[0,0]);gate.dispose();
});

test('aria-hidden date matching rejects duplicate hidden inputs, CSS-hidden controls and wrong retained dates or basis',async t=>{
 const f=await fixture(t),cases=[form()+`<input style="display:none" aria-label="${spec.end}" value="11/19/2026">`,form()+`<input aria-label="${spec.end}" value="11/19/2026">`,form().replace('<input','<input style="display:none"'),form().replace('11/19/2026','10/20/2026'),form().replace('10/20/2026','10/21/2026'),form().replace('End Date of Auth','Begin Date of Auth')];
 for(const fields of cases){await f.page.setContent(`<main aria-hidden="true">${fields}</main>${decorated()}`);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.deepEqual(await f.page.evaluate(()=>[window.ack||0,window.cancelled||false]),[0,false]);}
});

test('submission warning retains hidden provider and program scope while date-blur behavior stays unchanged',async t=>{
 const f=await fixture(t),cases=[form().replace(provider,'OTHER PROVIDER'),form().replace(`class="ui-state-highlight">${programs[0]}`,`class="">${programs[0]}`),form()+`<div role="option" class="ui-state-highlight">Unexpected selection</div>`];
 for(const fields of cases){await f.page.setContent(`<main aria-hidden="true">${fields}</main>${decorated()}`);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
 await f.page.setContent(`<main aria-hidden="true">${form().replace(provider,'OTHER PROVIDER')}</main>${decorated()}`);const blur=f.make();assert.equal(await blur.check(),true);assert.equal(await f.page.evaluate(()=>window.ack||0),1);blur.dispose();
});

test('hidden scope and duplicate dates introduced during awaited verification cannot authorize the warning',async t=>{
 const f=await fixture(t),get=f.page.getByRole.bind(f.page);let mode,changed=false;
 f.page.getByRole=(role,opts)=>{const control=get(role,opts);if(role==='textbox'&&opts?.name===spec.end){const read=control.inputValue.bind(control);control.inputValue=async(...args)=>{const value=await read(...args);if(!changed){changed=true;await f.page.evaluate(mode=>{if(mode==='scope')document.querySelector('[role="option"]').className='';else{const e=document.querySelector('main input:nth-child(2)').cloneNode();e.style.display='none';document.querySelector('main').append(e);}},mode);}return value;};}return control;};
 for(mode of ['scope','duplicate']){changed=false;await f.page.setContent(`<main aria-hidden="true">${form()}</main>${decorated()}`);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
});

test('a wrong retained date stays held even when an Okay handler would commit the requested date afterward',async t=>{
 const f=await fixture(t,`<main aria-hidden="true">${form().replace('11/19/2026','10/20/2026')}</main>${decorated()}`);
 await f.page.locator('#nx-ok-cancel-dialog-ok-button').evaluate((b,name)=>b.onclick=()=>{document.querySelector(`input[aria-label="${name}"]`).value='11/19/2026';window.ack=1;b.closest('[role=dialog]').remove();},spec.end);
 const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(await f.page.evaluate(()=>window.ack||0),0);assert.equal(await f.page.getByRole('textbox',{name:spec.end,exact:true,includeHidden:true}).inputValue(),'10/20/2026');gate.dispose();
});

test('ALL patient scope requires one CSS-visible blank patient control before warning acknowledgement',async t=>{
 const f=await fixture(t),input=`<input aria-label="${spec.patient}" value="">`,cases=[form().replace(input,`<input aria-label="${spec.patient}" value="SYNTHETIC_SELECTED_PATIENT">`),form()+input.replace('<input','<input style="display:none"'),form().replace(input,input.replace('<input','<input style="display:none"')),form().replace(input,'')];
 for(const fields of cases){await f.page.setContent(`<main aria-hidden="true">${fields}</main>${decorated()}`);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
});

test('late date or patient clones, relabeling and patient drift are held after pinned handles but before atomic click',async t=>{
 const f=await fixture(t),evaluate=f.page.evaluate.bind(f.page);let change,changed=false;beforeActivation(f.page,async arg=>{if(!changed){changed=true;await evaluate(change,{end:arg.end,patient:arg.patient});}});
 const changes=[({end})=>{const e=end.cloneNode();e.style.display='none';end.after(e);},({patient})=>{const e=patient.cloneNode();e.style.display='none';patient.after(e);},({patient})=>patient.value='SYNTHETIC_SELECTED_PATIENT',({patient})=>patient.style.display='none',({patient})=>patient.replaceWith(patient.cloneNode()),({end})=>end.setAttribute('aria-label','Changed date label'),()=>document.getElementById('untargeted').title='End Date date',({patient})=>patient.id='Rebound-patient-control'];
 for(change of changes){changed=false;await f.page.setContent(`<main aria-hidden="true">${form()}<input id="untargeted" title="Unrelated report control"></main>${decorated()}`);const gate=f.make();await assert.rejects(gate.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');gate.dispose();assert.equal(changed,true);assert.equal(await f.page.evaluate(()=>window.ack||0),0);}
});


test('submission observes a partial completion until the owned delayed viewer responds without any dialog click',async t=>{
 const f=await fixture(t,form()),url='https://lasapcnx.netsmartcloud.com/AvatarNX-ReportViewer/View.aspx?transition';
 await f.page.context().route(url,async r=>{await new Promise(resolve=>setTimeout(resolve,900));await r.fulfill({contentType:'text/html',body:'<h1>Synthetic report viewer</h1>'});});
 await f.page.getByRole('button',{name:'Process',exact:true}).evaluate((b,{html,url})=>b.onclick=()=>{window.open(url);document.body.insertAdjacentHTML('beforeend','<div role="alertdialog" id="transition">Processing</div>');setTimeout(()=>document.getElementById('transition').outerHTML=html,350);},{html:completion(),url});
 let resolved=false;const popup=f.page.waitForEvent('popup',{timeout:4000}).then(p=>{resolved=true;return p;}),gate=f.make(),check=gate.check;let observed=false;gate.check=async(...args)=>{const result=await check(...args);if(gate.pending()){observed=true;assert.equal(resolved,false);}return result;};
 popup.catch(()=>{});await gate.perform(()=>f.page.getByRole('button',{name:'Process',exact:true}).click());const viewer=await waitReportPopup(popup,gate);assert.equal(observed,true);assert.equal(viewer.url(),url);assert.equal(await f.page.getByRole('alertdialog',{name:'Form Return',exact:true}).count(),1);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);await viewer.close();
});

test('an observed unknown submission cannot be bypassed by an early viewer and settling is bounded',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Unknown warning</div>'),gate=f.make();let resolved=false;
 const start=Date.now(),viewer={synthetic:true};await assert.rejects(waitReportPopup(new Promise(resolve=>setTimeout(()=>{resolved=true;resolve(viewer);},300)),gate,{deadline:Date.now()+1000}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(resolved,true);assert.ok(Date.now()-start>=1000);assert.ok(Date.now()-start<3000);assert.equal(await f.page.getByRole('alertdialog').count(),1);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
});

test('submission settling does not extend direct-check policy or bypass retained scope and ownership',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Processing</div>'),context=f.runner.ctx;
 const direct=f.make();await assert.rejects(direct.check(()=>true,true),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(direct.pending(),false);direct.dispose();
 for(const mode of ['date','scope','patient','owner','multiple']){
  f.runner.ctx=context;await f.page.setContent(form()+'<div role="alertdialog">Processing</div>');const gate=f.make();let timer;
  await f.page.evaluate(({html,mode})=>setTimeout(()=>{document.querySelector('[role="alertdialog"]').outerHTML=html;if(mode==='date')document.querySelectorAll('input')[1].value='11/18/2026';if(mode==='scope')document.querySelector('[role="option"]').className='';if(mode==='patient')document.querySelectorAll('input')[2].value='SYNTHETIC_SELECTED_PATIENT';if(mode==='multiple')document.body.insertAdjacentHTML('beforeend',html);},300),{html:completion(),mode});
  const check=gate.check;gate.check=async(...args)=>{if(mode==='owner'&&gate.pending())f.runner.ctx={};return check(...args);};
  try{await assert.rejects(waitReportPopup(new Promise(resolve=>{timer=setTimeout(()=>resolve({viewer:true}),700);}),gate,{deadline:Date.now()+1000}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');}finally{clearTimeout(timer);gate.dispose();}
  assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
 }
});

test('an observed transition resolving after the popup is rechecked, while disappeared dialogs require no action',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Processing</div>');
 for(const mode of ['completion','disappeared']){
  await f.page.setContent(form()+'<div role="alertdialog">Processing</div>');await f.page.evaluate(({html,mode})=>setTimeout(()=>{const d=document.querySelector('[role="alertdialog"]');if(mode==='completion')d.outerHTML=html;else d.remove();},1400),{html:completion(),mode});const viewer={synthetic:true};assert.equal(await waitReportPopup(new Promise(resolve=>setTimeout(()=>resolve(viewer),250)),f.make()),viewer);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
 }
});


test('popup arrival during verification of a previously unknown completion cannot bypass changed dates or scope',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Processing</div>'),get=f.page.getByRole.bind(f.page);let mode,changed=false,resolvePopup;
 f.page.getByRole=(role,options)=>{const field=get(role,options);if(role==='textbox'&&options?.name===spec.end){const read=field.inputValue.bind(field);field.inputValue=async(...args)=>{const value=await read(...args);if(!changed){changed=true;await f.page.evaluate(mode=>{if(mode==='date')document.querySelectorAll('input')[1].value='11/18/2026';else document.querySelector('[role="option"]').className='';},mode);resolvePopup({synthetic:true});await new Promise(r=>setTimeout(r,150));}return value;};}return field;};
 for(mode of ['date','scope']){
  changed=false;await f.page.setContent(form()+'<div role="alertdialog">Processing</div>');const gate=f.make();await f.page.evaluate(html=>setTimeout(()=>document.querySelector('[role="alertdialog"]').outerHTML=html,300),completion());
  await assert.rejects(waitReportPopup(new Promise(resolve=>{resolvePopup=resolve;}),gate),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.equal(changed,true);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
 }
});


test('confirmation review reasons are fixed enums for unknown, repeated, ownership, verification, native and timeout failures',async t=>{
 const f=await fixture(t),context=f.runner.ctx,reasons=[],review=reason=>{reasons.push(reason);return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);},make=()=>reportDateConfirmation({runner:f.runner,page:f.page,spec,request,origin,dateText,provider,review,today:'2026-10-20'});
 await f.page.setContent(form()+warning(privateText));let gate=make();await assert.rejects(gate.check());assert.equal(reasons.pop(),'unknown_dialog');gate.dispose();
 await f.page.setContent(form()+warning());gate=make();assert.equal(await gate.check(),true);await f.page.locator('body').evaluate((b,html)=>b.insertAdjacentHTML('beforeend',html),warning());await assert.rejects(gate.check());assert.equal(reasons.pop(),'repeated_warning');gate.dispose();
 await f.page.setContent(form()+warning());gate=make();f.runner.ctx={};await assert.rejects(gate.check());assert.equal(reasons.pop(),'ownership_changed');f.runner.ctx=context;gate.dispose();
 await f.page.setContent(form().replace('11/19/2026','11/18/2026')+warning());gate=make();await assert.rejects(gate.check());assert.equal(reasons.pop(),'verification_failed');gate.dispose();
 await f.page.setContent(form()+'<button onclick="window.nativeResult=confirm(\'PRIVATE_PATIENT_TOKEN\')">Trigger</button>');gate=make();let dialog;f.page.on('dialog',d=>{dialog=d;});try{await assert.rejects(gate.perform(()=>f.page.getByRole('button',{name:'Trigger',exact:true}).click()));assert.equal(reasons.pop(),'native_prompt');}finally{await dialog?.dismiss();gate.dispose();}
 const page={url:()=>origin+'/#/form/report',isClosed:()=>false,locator:()=>({count:()=>new Promise(()=>{})})},runner={ctx:{},page};gate=reportDateConfirmation({runner,page,spec,request,origin,dateText,provider,review,today:'2026-10-20'});await assert.rejects(gate.check());assert.equal(reasons.pop(),'probe_timeout');gate.dispose();assert.deepEqual(reasons,[]);
});

test('persistent observed unknown reports its reason at the popup deadline and never at an earlier arbitrary interval',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Unknown warning</div>'),reasons=[],gate=reportDateConfirmation({runner:f.runner,page:f.page,spec,request,origin,dateText,provider,today:'2026-10-20',review:reason=>{reasons.push(reason);return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);}});
 await assert.rejects(waitReportPopup(new Promise(resolve=>setTimeout(()=>resolve({viewer:true}),250)),gate,{deadline:Date.now()+1500}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.deepEqual(reasons,['unknown_dialog']);await f.page.waitForTimeout(150);assert.deepEqual(reasons,['unknown_dialog']);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
});


test('popup rejection at the original deadline preserves an already observed unknown with one review and no action',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Unknown warning</div>'),reasons=[],gate=reportDateConfirmation({runner:f.runner,page:f.page,spec,request,origin,dateText,provider,today:'2026-10-20',review:reason=>{reasons.push(reason);return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);}}),failure=Object.assign(Error('timeout'),{name:'TimeoutError'}),deadline=Date.now()+1000;
 await assert.rejects(waitReportPopup(new Promise((_,reject)=>setTimeout(()=>reject(failure),1000)),gate,{deadline}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.deepEqual(reasons,['unknown_dialog']);await f.page.waitForTimeout(150);assert.deepEqual(reasons,['unknown_dialog']);assert.equal(await f.page.getByRole('alertdialog').count(),1);assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
});

test('a later popup rejection cannot repeat review after an observed unknown already reached its deadline',async t=>{
 const f=await fixture(t,form()+'<div role="alertdialog">Unknown warning</div>'),reasons=[],gate=reportDateConfirmation({runner:f.runner,page:f.page,spec,request,origin,dateText,provider,today:'2026-10-20',review:reason=>{reasons.push(reason);return new ReportError('REPORT_DATE_REVIEW_REQUIRED','Review',409);}}),failure=Object.assign(Error('timeout'),{name:'TimeoutError'});
 await assert.rejects(waitReportPopup(new Promise((_,reject)=>setTimeout(()=>reject(failure),1200)),gate,{deadline:Date.now()+700}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');await f.page.waitForTimeout(650);assert.deepEqual(reasons,['unknown_dialog']);
});

test('disappearance of an observed unknown cannot bypass changed retained date, patient or program scope',async t=>{
 const f=await fixture(t,form());
 for(const mode of ['date','patient','scope']){
  await f.page.setContent(form()+'<div role="alertdialog">Processing</div>');await f.page.evaluate(mode=>setTimeout(()=>{document.querySelector('[role="alertdialog"]').remove();if(mode==='date')document.querySelectorAll('input')[1].value='11/18/2026';else if(mode==='patient')document.querySelectorAll('input')[2].value='SYNTHETIC_SELECTED_PATIENT';else document.querySelector('[role="option"]').className='';},350),mode);
  await assert.rejects(waitReportPopup(new Promise(resolve=>setTimeout(()=>resolve({viewer:true}),250)),f.make()),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');assert.deepEqual(await f.page.evaluate(()=>[window.yes||0,window.no||0,window.ack||0]),[0,0,0]);
 }
});

