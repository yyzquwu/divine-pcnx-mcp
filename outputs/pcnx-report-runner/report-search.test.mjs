import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {findReport,homeDomVerified,origin} from './report.mjs';
import {reportById} from './catalog.mjs';
const spec=reportById('progress-note-status');
const row=`<div role="row"><button>Undock ${spec.form}</button><span onclick="window.opens=(window.opens||0)+1">${spec.form}</span></div>`;
async function fixture(t,html){
  const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());const ctx=await browser.newContext(),p=await ctx.newPage();let loads=0,restores=0;
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<p>AVPM | DIVI | Synthetic</p><button>Logout</button>'+html(++loads)}));await p.goto(origin+'/#/home');
  const r={ctx,page:p,authStats:{},isAuthenticated:async()=>true,bootstrapTaskSession:async()=>{restores++;return {ready:true,popups:[]};}};
  return {p,r,loads:()=>loads,restores:()=>restores};
}
test('a retained exact query is reset so PCNX autocomplete can reopen',async t=>{
  const f=await fixture(t,()=>`<input aria-label="What can I help you find?" oninput="if(!this.value)window.cleared=true;results.hidden=!!window.opens&&!window.cleared||!this.value"><div id="results" hidden>${row}</div>`);
  await findReport(f.r,f.p,spec);
  assert.equal(await homeDomVerified(f.p),true);
  await f.p.evaluate(()=>document.getElementById('results').hidden=true);
  await findReport(f.r,f.p,spec);assert.equal(await f.p.evaluate(()=>opens),2);assert.equal(f.loads(),1);assert.equal(f.restores(),0);
});
test('retained catalog text requires the original, unchanged search input',async t=>{
  const f=await fixture(t,()=>`<input aria-label="What can I help you find?">${row}`);
  await findReport(f.r,f.p,spec);assert.equal(await homeDomVerified(f.p),true);
  const input=f.p.getByRole('textbox');
  await input.fill('Unrelated synthetic text');assert.equal(await homeDomVerified(f.p),false);
  await assert.rejects(findReport(f.r,f.p,spec),{code:'UNEXPECTED_OPEN_FORM'});
  assert.equal(await input.inputValue(),'Unrelated synthetic text');
  await input.fill(spec.form);assert.equal(await homeDomVerified(f.p),false);
  await input.fill('');await findReport(f.r,f.p,spec);
  await input.evaluate(e=>{const clone=e.cloneNode();clone.value=e.value;e.replaceWith(clone);});
  assert.equal(await homeDomVerified(f.p),false);
});
test('a stalled Home search reloads only its owned page and routes normal authentication automatically',async t=>{
  const f=await fixture(t,n=>`<input aria-label="What can I help you find?">${n>1?row:''}`),other=await f.r.ctx.newPage();await other.setContent('<p>Unrelated page</p>');
  await f.p.bringToFront();
  await findReport(f.r,f.p,spec,{timeout:1000});assert.equal(f.loads(),2);assert.equal(f.restores(),1);assert.equal(f.r.authStats.report_search_reloads,1);assert.equal(await f.p.evaluate(()=>opens),1);assert.equal(other.isClosed(),false);assert.equal(await other.locator('body').innerText(),'Unrelated page');
});
test('unexpected forms and user-changed queries are preserved during search recovery',async t=>{
  for(const kind of ['form','query']){
    const f=await fixture(t,()=>'<input aria-label="What can I help you find?">');
    await f.p.evaluate(kind=>document.querySelector('input').addEventListener('input',function(){if(this.value)setTimeout(()=>{if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button><button id="nxSubmitButton_clinical">Save</button>');else this.value='User changed query';},20);}),kind);
    await assert.rejects(findReport(f.r,f.p,spec,{timeout:150}),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.equal(f.loads(),1);assert.equal(f.restores(),0);
    if(kind==='form')assert.equal(await f.p.getByRole('button',{name:'Save',exact:true}).count(),1);else assert.equal(await f.p.getByRole('textbox').inputValue(),'User changed query');
  }
});
test('failed authentication after Home recovery pauses without submitting or repeatedly reloading',async t=>{
  const f=await fixture(t,()=>'<input aria-label="What can I help you find?">');f.r.bootstrapTaskSession=async()=>({ready:false,popups:[]});
  await assert.rejects(findReport(f.r,f.p,spec,{timeout:150}),e=>e.code==='SIGN_IN_REQUIRED');assert.equal(f.loads(),2);assert.equal(await f.p.evaluate(()=>window.opens||0),0);
});
test('persistently unavailable reports have one bounded Home recovery',async t=>{
  const f=await fixture(t,()=>'<input aria-label="What can I help you find?">');
  await assert.rejects(findReport(f.r,f.p,spec,{timeout:150}),e=>e.name==='TimeoutError');assert.equal(f.loads(),2);assert.equal(f.restores(),1);
});
