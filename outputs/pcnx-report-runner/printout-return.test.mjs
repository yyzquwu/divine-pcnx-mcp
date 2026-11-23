import './test-routing-exemption.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import {chromium} from 'playwright';
import {Runner,origin,DIALOG_SELECTOR} from './report.mjs';import {returnOwnedPrintout} from './printout-return.mjs';
const form='Progress Note Printout',submitId='nxSubmitButton_123',home='<div>AVPM | DIVI | Synthetic</div><button>Logout</button>',prompt=(f=form)=>`<div role="alertdialog" aria-label="Form Return"><p>${f} has completed. Do you wish to return to form?</p><button onclick="window.countYes();document.querySelector('#return-root').remove()">Yes</button><button onclick="window.countNo()">No</button></div>`,wrap=body=>`<div role="dialog" aria-labelledby="return-title"><h2 id="return-title">Form Return</h2>${body}</div>`;
let fixtureBrowser;
test.after(async()=>{if(fixtureBrowser)await (await fixtureBrowser).close();});
async function fixture(t,body,{extra='',id=submitId}={}){
  fixtureBrowser??=chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  const browser=await fixtureBrowser,ctx=await browser.newContext();t.after(()=>ctx.close());let yes=0,no=0;await ctx.exposeFunction('countYes',()=>{yes++;});await ctx.exposeFunction('countNo',()=>{no++;});
  await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:home}));const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');
  const r=new Runner('unused',null,{bootstrapTaskSession:async()=>({ready:true,popups:[],diagnostics:{reason:'authenticated'}})});Object.assign(r,{browser,ctx,page:anchor,headless:true,preserveTaskReview:true,auth:{saved:false,cfg:{reuse_session:false}}});
  const task=await r.acquireTaskPage(),page=task.page;await page.goto(origin+'/#/form/printout');await page.setContent(`${home}<button>Discard</button><button id="${id}">Process</button><div id="return-root">${body}</div>${extra}`);
  return{r,ctx,anchor,task,page,counts:()=>({yes,no})};
}
test('standalone, titled parent and mask-parent exact owned confirmations complete cleanup',async t=>{
  for(const [name,body] of [['standalone',prompt()],['nested titled dialog',wrap(prompt())],['mask chain',`<div class="p-dialog-mask">${wrap(prompt())}</div>`],['observed question/title variant',wrap(prompt().replace('<p>','<span>?</span><h2>Form Return</h2><p>'))]])await t.test(name,async t=>{const f=await fixture(t,body);assert.ok(await f.page.locator(DIALOG_SELECTOR).count()>=1);await f.task.release({ownedForm:form,ownedSubmitId:submitId});assert.deepEqual(f.counts(),{yes:1,no:0});assert.equal(f.page.isClosed(),true);assert.equal(f.r.page,f.anchor);assert.equal(f.anchor.isClosed(),false);});
});
test('medications uses only its own exact completion prompt',async t=>{const f=await fixture(t,wrap(prompt('Patient Medications Printout')));await f.task.release({ownedForm:'Patient Medications Printout',ownedSubmitId:submitId});assert.deepEqual(f.counts(),{yes:1,no:0});assert.equal(f.page.isClosed(),true);});
test('a failed foreign SSO/MFA bootstrap retains the original task page',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true}),ctx=await browser.newContext();t.after(()=>browser.close());await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:home}));const anchor=await ctx.newPage();await anchor.goto(origin+'/#/home');let foreign;
  const r=new Runner('unused',null,{bootstrapTaskSession:async page=>{foreign=page;await page.goto('https://login.microsoftonline.com/fixture');await page.setContent('<p>Approve sign-in request</p>');return{ready:false,popups:[],diagnostics:{reason:'mfa_required'}};}});Object.assign(r,{browser,ctx,page:anchor,headless:true,preserveTaskReview:true,auth:{saved:false,cfg:{reuse_session:false}}});
  await assert.rejects(r.acquireTaskPage(),{code:'WORKER_REVIEW_REQUIRED',worker_review_required:true});assert.equal(foreign.isClosed(),false);assert.equal(r.page,foreign);assert.equal(anchor.isClosed(),false);
});
test('unknown, unrelated nested, warning and extra controls preserve the original page without clicks',async t=>{
  const cases=[
    ['unrelated sibling',wrap(prompt()),'<div role="dialog" aria-label="Warning">Unknown warning</div>'],
    ['unrelated nested under alert',wrap(prompt().replace('<p>','<div role="alertdialog" aria-label="Warning">Unknown warning</div><p>'))],
    ['unrelated nested sibling',wrap(prompt()+'<div role="dialog" aria-label="Warning">Unknown warning</div>')],
    ['date warning',wrap(prompt().replace('</p>',' Start Date is required.</p>'))],
    ['question variant with date warning',wrap(prompt().replace('<p>','<span>?</span><h2>Form Return</h2><p>').replace('</p>',' Start Date is required.</p>'))],
    ['bare question without known heading',wrap(prompt().replace('<p>','<span>?</span><p>'))],
    ['extra wrapper warning',wrap(prompt()+'<p>Start Date is required.</p>')],
    ['extra wrapper control',wrap(prompt()+'<button>Continue</button>')],
    ['hidden extra input',wrap(prompt().replace('</p>','<input style="display:none"></p>'))],
    ['wrong completion form',wrap(prompt('Clinical Form'))],
    ['wrong wrapper title',wrap(prompt()).replace('<h2 id="return-title">Form Return','<h2 id="return-title">Clinical Form')],
    ['disabled Yes',wrap(prompt().replace('onclick="window.countYes()', 'disabled onclick="window.countYes()'))],
    ['aria-hidden prompt',wrap(prompt().replace('role="alertdialog"','role="alertdialog" aria-hidden="true"'))],
    ['inert wrapper',wrap(prompt()).replace('role="dialog"','role="dialog" inert')],
    ['duplicate prompt',wrap(prompt()+prompt())]
  ];
  for(const [name,body,extra] of cases)await t.test(name,async t=>{const f=await fixture(t,body,{extra});await assert.rejects(f.task.release({ownedForm:form,ownedSubmitId:submitId}),e=>e.worker_review_required===true);assert.deepEqual(f.counts(),{yes:0,no:0});assert.equal(f.page.isClosed(),false);assert.equal(f.r.page,f.page);});
});
test('unknown or changed form ownership and foreign origin cannot acknowledge a prompt',async t=>{
  for(const kind of ['wrong submit','extra form','foreign origin','unsupported form','changed owner','extra popup'])await t.test(kind,async t=>{const f=await fixture(t,wrap(prompt()),{id:kind==='wrong submit'?'nxSubmitButton_other':submitId,extra:kind==='extra form'?'<button id="nxSubmitButton_other">Process Other</button>':''});if(kind==='foreign origin'){await f.page.goto('https://example.test/#/form/printout');await f.page.setContent(`${home}<button id="${submitId}">Process</button><div id="return-root">${wrap(prompt())}</div>`);}if(kind==='changed owner')f.r.page=f.anchor;if(kind==='extra popup')await f.ctx.newPage();
    if(kind==='unsupported form')assert.equal(await returnOwnedPrintout(f.page,DIALOG_SELECTOR,origin,{form:'Clinical Form',submitId}),false);
    else await assert.rejects(f.task.release({ownedForm:form,ownedSubmitId:submitId}),e=>e.worker_review_required===true);
    assert.deepEqual(f.counts(),{yes:0,no:0});assert.equal(f.page.isClosed(),false);
  });
});
