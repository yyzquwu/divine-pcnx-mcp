// Round 25 live PCNX filter-form shapes, driven straight through the form-edit proof:
// - a chosen dropdown's portal overlay (options + its one empty search box) stays mounted until a later step,
//   then leaves whole; the next overlay's search box may be an identical re-mount of the old one;
// - the program checklist is virtually scrolled: a program click re-uses an off-screen row for another program.
// Each accepted shape has a refused twin that changes something the shape does not cover.
import './test-routing-exemption.mjs';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {catalogBrowser} from './catalog-browser.fixture.mjs';
import {catalogFormProof} from './catalog-form-proof.mjs';
import {HOME_BLOCKERS} from './report.mjs';

const provider='FICTIONAL PROVIDER',program='Select Program(s)';
const spec={form_id:'USER_Test1',form:'Test Form',program};
const dropdown=label=>`<div class="p-dropdown"><input role="combobox" aria-label="${label}"><span class="p-dropdown-label">Select</span><button aria-label="dropdown trigger">v</button></div>`;
const page0=`<div>AVPM | DIVI | Fictional</div><button>Logout</button><button>Discard</button><button id="nxSubmitButton_USER_Test1">Process</button>
  <input aria-label="Client search"><input aria-label="Start Date date">${dropdown('Output')}${dropdown('Criteria')}
  <div class="nx-checklist-container"><button>${program} Clear</button><ul role="listbox">
  ${['DIVI 1 Alpha St','DIVI 2 Beta Ave','DIVI 3 Gamma Rd'].map((n,i)=>`<li role="option"${i===0?' class="ui-state-highlight"':''}>${n}</li>`).join('')}</ul></div>`;

let browser;
after(async()=>{if(browser)await (await browser).close();});
async function proofPage(t){
  const ctx=await (await (browser??=catalogBrowser())).newContext();
  t.after(()=>ctx.close());
  const page=await ctx.newPage();
  await page.setContent(page0);
  const proof=await catalogFormProof(page,spec,HOME_BLOCKERS,provider);
  assert.ok(proof,'form proof pinned');
  t.after(()=>proof.dispose());
  return {page,proof};
}
// A portal overlay for one dropdown, as live PrimeNG mounts it on open.
const openPanel=(page,label,values)=>page.evaluate(({label,values})=>{
  const old=document.querySelector('.p-dropdown-panel .p-dropdown-filter');
  if(window.__remount&&old)old.remove();
  document.body.insertAdjacentHTML('beforeend',`<div class="p-dropdown-panel" data-for="${label}"><input class="p-dropdown-filter" type="text">`+
    `<ul role="listbox">${values.map(v=>`<li role="option" aria-selected="false">${v}</li>`).join('')}</ul></div>`);
},{label,values});
const choose=(page,label,value,extra)=>page.evaluate(({label,value,extra})=>{
  const li=[...document.querySelectorAll(`.p-dropdown-panel[data-for="${label}"] li`)].find(e=>e.textContent===value);
  li.id='p-highlighted-option';li.setAttribute('aria-selected','true');
  const input=[...document.querySelectorAll('input[role="combobox"]')].find(e=>e.ariaLabel===label);
  input.parentElement.querySelector('.p-dropdown-label').textContent=value;
  for(const p of document.querySelectorAll('.p-dropdown-panel'))if(p.dataset.for!==label)p.remove();
  if(extra==='remove-field')[...document.querySelectorAll('input')].find(e=>e.ariaLabel==='Client search').remove();
  if(extra==='typed-filter')document.querySelector('.p-dropdown-panel').querySelector('.p-dropdown-filter').value='x';
},{label,value,extra});
const trigger=(page,label)=>page.locator('.p-dropdown').filter({has:page.getByRole('combobox',{name:label,exact:true,includeHidden:true})}).getByRole('button',{name:'dropdown trigger',exact:true});

async function dropdownSequence(t,{remount=false,extra}={}){
  const {page,proof}=await proofPage(t);
  if(remount)await page.evaluate(()=>{window.__remount=true;});
  const steps=[];
  const step=async(op,locator,action)=>{const ok=await proof.edit(locator,op,action);steps.push([op.kind,ok,ok?null:await proof.why()]);return ok;};
  await step({kind:'open',label:'Output',expected:'O1'},trigger(page,'Output'),()=>openPanel(page,'Output',['O1','O2']));
  await step({kind:'choose',label:'Output',expected:'O1'},page.getByRole('option',{name:'O1',exact:true}),()=>choose(page,'Output','O1'));
  await step({kind:'open',label:'Criteria',expected:'C1'},trigger(page,'Criteria'),()=>openPanel(page,'Criteria',['C1','C2']));
  await step({kind:'choose',label:'Criteria',expected:'C1'},page.getByRole('option',{name:'C1',exact:true}),()=>choose(page,'Criteria','C1',extra));
  // The live text step is where the last overlay leaves.
  if(steps.every(([,ok])=>ok))await step({kind:'text',label:'Start Date date',expected:'11/10/2026'},page.getByRole('textbox',{name:'Start Date date',exact:true}),
    async el=>{await page.evaluate(()=>document.querySelectorAll('.p-dropdown-panel').forEach(p=>p.remove()));await el.fill('11/10/2026');});
  return steps;
}

test('a chosen dropdown overlay may leave whole at a later step, its re-mounted search box included', {timeout:60000}, async t=>{
  for(const remount of [false,true])await t.test(remount?'re-mounted search box':'separate search boxes',async t=>{
    const steps=await dropdownSequence(t,{remount});
    assert.deepEqual(steps.map(([k,ok])=>[k,ok]),[['open',true],['choose',true],['open',true],['choose',true],['text',true]],JSON.stringify(steps));
  });
});

test('a field outside the overlay may not leave with it, and a search box with text is a change', {timeout:60000}, async t=>{
  for(const [extra,why] of [['remove-field','end_changed_input_choose'],['typed-filter','end_changed_input_choose']])await t.test(extra,async t=>{
    const steps=await dropdownSequence(t,{extra});
    assert.deepEqual(steps.at(-1),['choose',false,why],JSON.stringify(steps));
  });
});

// Program pick: the click re-uses one off-screen row for another program (live: one row's site name changes).
const programPick=async(t,recycle)=>{
  const {page,proof}=await proofPage(t);
  const ok=await proof.edit(page.getByRole('option',{name:'DIVI 2 Beta Ave',exact:true}),{kind:'program',label:'DIVI 2 Beta Ave'},async el=>{
    await el.click();
    await page.evaluate(recycle=>{
      const [a,b]=document.querySelectorAll('.nx-checklist-container li');
      b.classList.add('ui-state-highlight');
      if(recycle==='unselected')document.querySelectorAll('.nx-checklist-container li')[2].textContent='DIVI 9 Omega Way';
      if(recycle==='selected')a.textContent='DIVI 9 Omega Way';
      if(recycle==='not-a-site')document.querySelectorAll('.nx-checklist-container li')[2].textContent='Other text';
      if(recycle==='other-attribute'){const c=document.querySelectorAll('.nx-checklist-container li')[2];c.textContent='DIVI 9 Omega Way';c.setAttribute('aria-selected','true');}
    },recycle);
  });
  return [ok,ok?null:await proof.why()];
};

test('a program pick may re-use an unselected checklist row for another program', {timeout:60000}, async t=>{
  for(const mode of [null,'unselected'])await t.test(mode??'no recycle',async t=>assert.deepEqual(await programPick(t,mode),[true,null]));
});

test('a re-used row that was selected, stops naming a program, or moves anything else is refused', {timeout:60000}, async t=>{
  for(const mode of ['selected','not-a-site','other-attribute'])await t.test(mode,async t=>{
    const [ok,why]=await programPick(t,mode);
    assert.equal(ok,false);assert.match(why,/^end_changed_option_/);
  });
});
