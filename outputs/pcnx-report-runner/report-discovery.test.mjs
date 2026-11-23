import {discoveryHome,discoverySearch} from './discovery-search.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {watchDiscoveryExit,openForm} from './discovery.mjs';

test('discovery pins Discard and blocks edits up to its final click',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const p=await browser.newPage();
  await p.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | Synthetic</div><button>Logout</button><input aria-label="What can I help you find?">'}));
  await p.goto(origin+'/#/home');
  const search=p.getByRole('textbox',{name:'What can I help you find?'});
  await search.fill('Existing synthetic query');
  await assert.rejects(openForm(p,'Synthetic report',{discovery:true}),e=>e.code==='REPORT_DATE_REVIEW_REQUIRED');
  assert.equal(await search.inputValue(),'Existing synthetic query');
  await search.fill('');
  await p.evaluate(()=>{document.querySelector('input').addEventListener('input',()=>setTimeout(()=>{document.querySelector('input').value='Another synthetic query';},0),{once:true});});
  await assert.rejects(openForm(p,'Synthetic report',{discovery:true}),e=>e.code==='REPORT_NOT_FOUND');
  assert.equal(await search.inputValue(),'Another synthetic query');
  for(const change of ['unchanged','replaced','before','after-arm','select-after-arm','text-after-arm','textarea-after-arm','empty-after-arm','shadow-after-arm','default-after-arm','already-dirty']){
    await p.setContent('<input aria-label="Draft" value="Initial default"><textarea aria-label="Notes">Initial note</textarea><select><option>One</option><option>Two</option></select><button id="process">Process</button><button id="discard" onclick="document.body.dataset.clicked=1">Discard</button>');
    const discard=p.locator('#discard'),submit=await p.locator('#process').elementHandle(),button=await discard.elementHandle();
    if(change==='already-dirty')await p.getByLabel('Draft').evaluate(e=>{e.value='Previously edited';});
    if(change==='shadow-after-arm')await p.evaluate(()=>document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'}).appendChild(document.createElement('textarea')).id='shadow-note');
    const proof=await button.evaluateHandle(watchDiscoveryExit,submit);
    try{
      if(change==='replaced')await button.evaluate(e=>e.replaceWith(e.cloneNode(true)));
      if(change==='before')await p.getByLabel('Draft').fill('Existing synthetic edit');
      const armed=await discard.evaluate((e,s)=>s.arm(e),proof);
      assert.equal(armed,change==='unchanged'||change.endsWith('after-arm'),change);
      if(change==='after-arm')await p.getByLabel('Draft').fill('Late synthetic edit');
      if(change==='select-after-arm')await p.locator('select').evaluate(e=>{e.selectedIndex=1;});
      if(change==='text-after-arm')await p.getByLabel('Draft').evaluate(e=>{e.value='Programmatic draft';});
      if(change==='textarea-after-arm')await p.getByLabel('Notes').evaluate(e=>{e.value='Programmatic note';});
      if(change==='empty-after-arm')await p.getByLabel('Draft').evaluate(e=>{e.value='';});
      if(change==='shadow-after-arm')await p.locator('#shadow-note').evaluate(e=>{e.value='Edited in component';});
      if(change==='default-after-arm')await p.getByLabel('Notes').evaluate(e=>{e.defaultValue='Changed by widget';});
      if(armed)await button.click();
      assert.equal(await proof.evaluate(s=>s.sent()),change==='unchanged');
      assert.equal(await p.locator('body').getAttribute('data-clicked'),change==='unchanged'?'1':null);
    }finally{await proof.evaluate(s=>s.dispose());await proof.dispose();await button.dispose();await submit.dispose();}
  }
});
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {buildServer} from './mcp-server.mjs';
import {createServer} from './server.mjs';
import {discover,settleHome,discoveryFilters,validReportTitle,billingForms,historyForms,discoveryTargetIds,readForm,readOptions,readDropdownNames} from './discovery.mjs';
import {EXPECTED,BUTTONS,normalize,expectedFor,allowedOptions,PROVIDER_LABELS} from './discovery-expected.mjs';
import {origin,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';

const SUBMIT = 'nxSubmitButton_USER_Report999';
test('discovery releases a pristine form and preserves a widget edit without reading it',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const context=await browser.newContext(),page=await context.newPage();
  await context.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<div>AVPM | DIVI | Synthetic</div><button>Logout</button><input aria-label="What can I help you find?"><div role="row"><button>Undock Synthetic Report</button><span>Synthetic Report</span></div><main></main>'}));
  let saves=0;
  const runner={page,ctx:context,open:async()=>{},status:async()=>({state:'ready'}),isAuthenticated:async()=>true,saveSession:async()=>{saves++;}};
  for(const edit of [false,true]){
    await page.goto(origin+'/#/home');await page.reload();
    await page.evaluate(edit=>{
      document.querySelector('span').onclick=()=>{
        location.hash='/form/report';
        document.querySelector('main').innerHTML='<input id="parameter" value="Initial"><button id="nxSubmitButton_USER_Report999">Process</button><button id="exit">Discard</button>';
        const field=document.querySelector('#parameter');
        if(edit)field.value='Synthetic widget edit';
        const read=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').get;
        window.parameterReads=0;
        Object.defineProperty(field,'value',{get(){window.parameterReads++;return read.call(this);}});
        document.querySelector('#exit').onclick=()=>{window.discarded=true;document.querySelector('main').replaceChildren();location.hash='/home';};
      };
    },edit);
    if(edit){
      await assert.rejects(discover(runner,'title','Synthetic Report'),{code:'REPORT_DATE_REVIEW_REQUIRED'});
      assert.equal(await page.evaluate(()=>window.parameterReads),0);
      assert.equal(await page.locator('#parameter').inputValue(),'Synthetic widget edit');
      assert.equal(await page.evaluate(()=>window.discarded===true),false);
    }else{
      assert.equal((await discover(runner,'title','Synthetic Report')).exported,false);
      assert.equal(await page.evaluate(()=>window.parameterReads),0);
      assert.equal(await page.evaluate(()=>window.discarded===true),true);
    }
    assert.equal(saves,1);
  }
  await context.close();
});
const PLANTED = 'SYNTHETIC PATIENT 123456';
// Names built only from ordinary words (months, "Bill", "Day"), plain names, apostrophes, hyphens: none can be recognized by a pattern.
const NAMES = ['SYNTHETIC PERSON', 'Jane Doe', 'DOE JANE', 'Smith', "O'Brien", 'Mary-Jane Watson', 'Xiaoming', "D'Angelo Jones-Smith", 'Maria de la Cruz', 'April May', 'May June', 'Bill Day', 'Will Sunday', 'All', 'Detail', 'Closed Summary', 'Provider Jones'];

// A minimal fake DOM, so the real in-page extraction functions run. Reading .value, .selectedOptions or a raw outline fails the test.
const labelEl = (text, { holder = false, holderChild = false, cls = '' } = {}) => ({ textContent: text, matches: sel => !!cls && sel.split(',').some(s => s.trim() === '.' + cls), closest: () => (holder ? {} : null), querySelector: () => (holderChild ? {} : null) });
const control = ({ tag = 'INPUT', id = '', type = 'text', aria = null, required = false, disabled = false, labels = [], holder = false, text = '' } = {}) => ({
  tagName: tag, id, type, name: 'n', required, disabled, labels, textContent: text,
  getAttribute: k => (k === 'aria-label' ? aria : null), closest: () => (holder ? {} : null), matches: () => false,
  get value() { throw new Error('a control value must never be read'); }, get selectedOptions() { throw new Error('a selection must never be read'); }
});

// A synthetic PCNX Home page. Every click is recorded, so a Process/Submit/Export click would be visible.
// A dropdown is { aria, own, ownEl, options }: aria is the combobox aria-label, own the text of its associated <label> (or ownEl for a custom element).
function fixture({matches = 1, exact = 1, submitCount = 1, dropdowns = [], fields = [], labels = [], readFault = false, openForm = true, dialog = false, dialogAfterDiscard = false, rawOutline = null, baselineOptions = 0, slowClose = 0, dialogLingerMs = 0, neverClose = false, swapAfterRead = false, dialogAfterRead = false} = {}) {
  let opened = false, discards = 0, connections = 0, closedOnce = false, listOpen = false, routeHome = false, discardedAt = 0, generation = 0, readDone = false;
  const clicks = [], filled = [], touched = { textContent: 0, raw: 0 };
  let current = [];
  const row = {
    filter() { return this; },
    first() { return { waitFor: async () => {} }; },
    count: async () => matches,
    getByText: () => ({ count: async () => exact, click: async () => { clicks.push('row'); opened = openForm; generation++; } })
  };
  // The Process control's identity: a handle taken at open is only the same element while no new form instance has been opened.
  const submitButton = { waitFor: async () => {}, count: async () => (opened ? submitCount : 0), click: async () => { clicks.push('SUBMIT'); }, elementHandle: async () => { const h = { gen: generation, evaluate: async () => h.gen === generation }; return h; }, evaluate: async (fn, h) => h.gen === generation };
  const anySubmit = { count: async () => (opened ? submitCount : 0), first: () => ({ waitFor: async () => { if (!opened) throw new Error('timeout'); }, getAttribute: async () => SUBMIT }) };
  const ddEls = dropdowns.map(d => { const cb = control({ aria: d.aria ?? null, labels: d.ownEl ? [d.ownEl] : d.own ? [labelEl(d.own)] : [] }); return { querySelector: () => cb }; });
  const dd = (d, i) => ({
    getByRole: (role) => role === 'combobox'
      ? { press: async key => { clicks.push('key:' + key); listOpen = false; } }
      : { click: async () => { clicks.push('dropdown:' + i); if (d.options === 'broken') throw new Error('not clickable'); current = d.options; listOpen = true; } }
  });
  const optionEls = () => (listOpen ? current : Array.from({ length: baselineOptions }, () => 'x')).map(s => ({ get textContent() { touched.textContent++; return s; } }));
  const root = { querySelectorAll: sel => (sel === 'label' ? labels.map(l => (typeof l === 'string' ? labelEl(l) : l)) : fields) };
  const page = {
    ...discoveryHome,
    isClosed: () => false,
    url: () => origin + (opened && !routeHome ? '/#/form/report' : '/#/home'),
    waitForURL: async () => {},
    getByRole: (role, o = {}) => {
      if (role === 'textbox') return discoverySearch(v=>filled.push(v));
      if (role === 'row') return row;
      if (role === 'main') return { ariaSnapshot: async () => { touched.raw++; return rawOutline ?? PLANTED; } };
      if (role === 'option') return { count: async () => optionEls().length, allTextContents: async () => { touched.raw++; return current; }, evaluateAll: async (fn, max) => fn(optionEls(), max) };
      if (role === 'button' && o.name === 'Discard') return {
        count: async () => +opened,
        evaluate: async (_fn,proof) => opened && generation===proof.generation,
        async elementHandle(){
          const source=this,gen=generation;
          return {click:()=>source.click(),evaluateHandle:async()=>({generation:gen,evaluate:async fn=>fn({sent:()=>closedOnce,dispose(){}}),dispose:async()=>{}})};
        },
        click: async () => { clicks.push('discard'); discards++; closedOnce = true; discardedAt = Date.now(); if (neverClose) { routeHome = true; return; } if (slowClose) { routeHome = true; setTimeout(() => { opened = false; }, slowClose); } else opened = false; }
      };
      return {};
    },
    locator: s => {
      if (s === '[id^="nxSubmitButton_"]:visible') return anySubmit;
      if (s.startsWith('[id="nxSubmitButton_')) return submitButton;
      if (s.startsWith('[role="dialog"]')) return { count: async () => +(dialog || (dialogAfterDiscard && closedOnce) || (dialogLingerMs && closedOnce && Date.now() - discardedAt < dialogLingerMs) || (dialogAfterRead && readDone)) };
      if (s === '.p-dropdown') return { evaluateAll: async (fn, max) => fn(ddEls, max), nth: i => dd(dropdowns[i], i) };
      if (s === 'main') return { evaluate: async (fn, max) => { if (readFault) throw new Error('read failed'); const out = fn(root, max); readDone = true; if (swapAfterRead) generation++; return out; }, innerText: async () => { touched.raw++; return PLANTED; } };
      return { count: async () => 0, evaluateAll: async () => { touched.raw++; return []; } };
    }
  };
  const r = { page, ctx: {}, open: async () => { connections++; }, status: async () => ({ state: 'ready' }), isAuthenticated: async () => true, saveSession: async () => {}, close: async () => {} };
  return { r, clicks, filled, touched, counts: () => ({ discards, connections }) };
}
const noSubmitClick = clicks => assert.equal(clicks.includes('SUBMIT'), false, 'Process/Submit/Export must never be clicked');
const submitField = () => control({ tag: 'BUTTON', id: SUBMIT, type: 'submit', text: 'Process' });

// The form a target is expected to show, with `noise` planted in every place text can come from.
function expectedForm(key, noise = 'April May') {
  const fields = [], dropdowns = [];
  for (const grp of EXPECTED[key]) {
    if (grp.policy === 'field') { fields.push(control({ id: 'f' + fields.length, required: true, labels: [labelEl(grp.name + ' *')] })); continue; }
    const options = Array.isArray(grp.policy) ? [...grp.policy, noise] : grp.policy === 'provider' ? [provider, noise] : grp.policy === 'program' ? [provider, programs[0], noise] : grp.policy === 'count' ? ['one', 'two', noise] : Array.from({ length: 500 }, (_, i) => 'Number ' + i);
    dropdowns.push({ aria: noise, own: grp.name, options });
    fields.push(control({ id: 'c' + dropdowns.length, holder: true, aria: noise, labels: [labelEl(noise)] }));
  }
  return { fields: [...fields, submitField()], dropdowns };
}

test('every discovery target maps to its exact title, reports expected labels, and never clicks Process', async () => {
  assert.deepEqual(billingForms, {
    'batch-status': 'Batch Status Report', 'check-eft': 'Check/EFT Number Report', 'eob-summary': 'EOB Summary by Date Export',
    'eob-remittance': 'Provider EOB Remittance Advice', 'provider-services-summary': 'Provider Services Summary Report',
    'billing-by-procedure': 'Billing by Procedure Code Report', 'billing-by-license-loc': 'Billing by License Type and LOC Report', 'contract-performance-2023': 'FY2023+ Contract Performance Report',
    'contract-performance-2020': 'FY2020+ Contract Performance Report', 'cost-of-service-by-client': 'Cost of Service by Client Report', 'services-denied': 'Services Denied in MSO'
  });
  for (const [id, title] of Object.entries({ ...billingForms, ...historyForms })) {
    const f = fixture(expectedForm(id));
    const out = await discover(f.r, id);
    assert.equal(out.report, id); assert.equal(out.form, title); assert.equal(out.exported, false); assert.equal(out.submit_id, historyForms[id] ? 'nxSubmitButton_' + reportById(id).form_id : SUBMIT);
    const names = EXPECTED[id].map(x => x.name);
    assert.deepEqual(out.expected_labels, { found: names, missing: [] }, id);
    assert.deepEqual(out.labels, names);
    assert.equal(out.fields.at(-1).label, 'Process'); assert.equal(out.fields.at(-1).label_source, 'button');
    assert.equal(f.filled[0], title); assert.equal('controls' in out, false);
    noSubmitClick(f.clicks);
    for (const never of EXPECTED[id].filter(x => x.policy === 'never' || x.policy === 'field')) assert.equal(JSON.stringify(out.choices).includes(never.name), false);
    assert.deepEqual(f.counts(), { discards: 1, connections: 1 }); assert.equal(f.r.busy, false);
  }
});

test('lists return only exact approved options: fixed choices, the agency, and the connector program list; the rest is counted', async () => {
  const f = fixture(expectedForm('provider-services-summary', 'Bill Day'));
  const out = await discover(f.r, 'provider-services-summary');
  assert.deepEqual(out.choices['Submitted/Closed?'], ['Submitted', 'Closed']); assert.deepEqual(out.choices['Filter By'], ['Bill Submission Date', 'Date of Service']);
  assert.deepEqual(out.choices['Select Provider(s)'], [provider]); assert.deepEqual(out.choices['Select Program(s)'], [provider, programs[0]]);
  assert.deepEqual(out.choices_redacted, { 'Submitted/Closed?': 1, 'Filter By': 1, 'Select Provider(s)': 1, 'Select Program(s)': 1 });
  assert.equal(JSON.stringify(out).includes('Bill Day'), false);
  const eft = fixture(expectedForm('check-eft', 'All Doe'));
  const o2 = await discover(eft.r, 'check-eft');
  assert.deepEqual(o2.choices['All of Date Range?'], ['All', 'Date Range']); assert.deepEqual(o2.choices_redacted, { 'All of Date Range?': 1, 'Provider(s)': 1 });
  assert.deepEqual(o2.choices_withheld, [{ index: 2, kind: 'dropdown', reason: 'never_open' }]);
  assert.equal(eft.clicks.filter(c => c.startsWith('dropdown:')).length, 2, 'the Check/EFT number picker was never opened');
  const batch = fixture({ ...expectedForm('batch-status', 'April May'), baselineOptions: 1 });
  const o3 = await discover(batch.r, 'batch-status');
  assert.deepEqual(o3.choices_count, { 'Batch Number': 2 }); assert.equal('Batch Number' in o3.choices, false);
  assert.equal(JSON.stringify(o3).includes('April'), false); assert.equal(JSON.stringify(o3).includes('"one"'), false);
});

test('the reviewer reproductions: names made of ordinary words, in labels, options and holder-associated labels, never come back', async () => {
  for (const name of NAMES) {
    const f = fixture({
      fields: [
        control({ id: 'a', labels: [labelEl(name)] }), control({ id: 'b', aria: name }), control({ id: 'c', holder: true, aria: name, labels: [labelEl(name, { holder: true })] }),
        control({ id: 'd', labels: [labelEl(name + ' Batch Number')] }), submitField()
      ],
      labels: [name, labelEl(name, { cls: 'p-dropdown-label' }), name + ' *'],
      dropdowns: [
        { aria: name, own: name, options: [name] },
        { aria: 'Batch Number', ownEl: labelEl('Batch Number ' + name, { holder: true }), options: [name, 'x'] },
        { aria: 'Provider(s)', own: 'Provider(s)', options: [name, provider] },
        { aria: 'Check/EFT Number', own: 'Check/EFT Number', options: [name] }
      ],
      rawOutline: name
    });
    const out = await discover(f.r, 'check-eft');
    assertOnlyAllowed(out, name);
    if (['April May', 'May June', 'Bill Day', 'Jane Doe', 'Provider Jones'].includes(name)) assert.equal(JSON.stringify(out).includes(name), false, name);
    assert.equal(f.touched.raw, 0);
    assert.ok(out.fields.slice(0, 4).every(x => x.label_source === 'generic' || x.label_source === 'expected_phrase'));
    assert.deepEqual(out.choices['Provider(s)'], [provider]);
    assert.equal(f.clicks.filter(c => c === 'dropdown:3').length, 0, 'the Check/EFT picker stays closed');
  }
});

test('an associated label nested in, or containing, a value holder never names a control or counts as found', async () => {
  const f = fixture({
    fields: [
      control({ id: 'a', holder: true, labels: [labelEl('Provider(s)', { holder: true })] }),                // nested in a value holder
      control({ id: 'b', labels: [labelEl('Begin Date', { holderChild: true })] }),                          // contains a holder or input
      control({ id: 'c', labels: [labelEl('End Date', { cls: 'p-dropdown-label' })] }),                      // a value label
      control({ id: 'd', labels: [labelEl('End Date')] }), submitField()
    ],
    dropdowns: [{ aria: null, ownEl: labelEl('Provider(s)', { holder: true }), options: [provider] }]
  });
  const out = await discover(f.r, 'check-eft');
  assert.deepEqual(out.fields.map(x => x.label), ['control 1', 'control 2', 'control 3', 'End Date', 'Process']);
  assert.deepEqual(out.expected_labels.found, ['End Date']);
  assert.deepEqual(out.choices_withheld, [{ index: 0, kind: 'dropdown', reason: 'unrecognized' }]); assert.deepEqual(out.choices, {});
  assert.equal(f.clicks.some(c => c.startsWith('dropdown:')), false);
});

test('title mode returns no labels unless the title equals a known target', async () => {
  const unknown = fixture({ ...expectedForm('check-eft', 'April May') });
  const out = await discover(unknown.r, 'title', 'Units Billing Report');
  assert.equal(out.expected_labels, null); assert.deepEqual(out.labels, []);
  assert.ok(out.fields.slice(0, -1).every(x => x.label_source === 'generic' && /^control \d+$/.test(x.label)));
  assert.equal(unknown.clicks.some(c => c.startsWith('dropdown:')), false, 'no dropdown is opened for an unknown title');
  assert.deepEqual(out.choices_withheld.map(x => x.reason), ['unrecognized', 'unrecognized', 'unrecognized']);
  const known = fixture(expectedForm('check-eft'));
  const o2 = await discover(known.r, 'title', 'Check/EFT Number Report');
  assert.deepEqual(o2.expected_labels.missing, []); assert.equal(o2.report, 'title'); assert.equal(o2.title, 'Check/EFT Number Report');
});

test('expected labels tolerate only case, a trailing asterisk, a trailing required marker and whitespace', async () => {
  const forms = [['BEGIN   date *', true], ['begin date (Required)', true], ['  Begin Date  ', true], ['Begin Date (Optional) *', true], ['Begin Date:', true], ['Begin Date: *', true], ['Begin Date *:', true], ['Begin: Date', false], [': Begin Date', false], ['Begin Dates', false], ['Begin  Date 2', false], ['Begin (Required) Date', false], ['Start Date', false]];
  for (const [text, ok] of forms) {
    const f = fixture({ fields: [control({ labels: [labelEl(text)] }), submitField()] });
    const out = await discover(f.r, 'check-eft');
    assert.equal(out.fields[0].label === 'Begin Date', ok, text); assert.equal(out.expected_labels.found.includes('Begin Date'), ok, text);
  }
  const partial = fixture({ fields: [control({ labels: [labelEl('Begin Date')] }), control({ labels: [labelEl('Provider(s)')] }), submitField()] });
  const out = await discover(partial.r, 'check-eft');
  assert.deepEqual(out.expected_labels, { found: ['Begin Date', 'Provider(s)'], missing: ['All of Date Range?', 'End Date', 'Check/EFT Number'] });
});

test('0.18.1 the three agency groups share one provider label union, keep their names, and still allow only the agency', async () => {
  const base = ['Provider', 'Provider(s)', 'Providers', 'Select Provider', 'Select Provider(s)', 'Select Providers', 'Select Providers(s)', 'Service Provider', 'Service Provider(s)', 'Service Providers', 'Select Service Provider(s)', 'Agency', 'Select Agency'];
  assert.deepEqual(PROVIDER_LABELS, base.flatMap(v => [v, v + ' [Leave Blank to Select All]', v + ' [Leave blank for all]']));
  for (const [key, name] of [['check-eft', 'Provider(s)'], ['batch-status', 'Provider(s)'], ['eob-summary', 'Select Provider(s)'], ['provider-services-summary', 'Select Provider(s)'], ['contract-performance-2023', 'Service Provider(s)'], ['contract-performance-2020', 'Service Provider(s)']]) {
    const grp = EXPECTED[key].find(x => x.policy === 'provider');
    assert.equal(grp.name, name, key); assert.deepEqual(new Set(grp.variants), new Set(PROVIDER_LABELS), key);
    for (const text of ['Agency:', 'Service Provider(s) [Leave blank for all] *', 'select providers(s):', 'Provider [Leave Blank to Select All]']) {
      const f = fixture({ fields: [control({ labels: [labelEl(text)] }), submitField()], dropdowns: [{ aria: null, own: text, options: [provider, 'OTHER FICTIONAL AGENCY'] }] });
      const out = await discover(f.r, key);
      assert.equal(out.fields[0].label, name, key + ' ' + text); assert.ok(out.expected_labels.found.includes(name));
      assert.deepEqual(out.choices[name], [provider]); assert.equal(JSON.stringify(out).includes('OTHER FICTIONAL'), false);
    }
  }
});

test('0.18.3+ the proximity binding block is identical in both in-page readers', () => {
  const block = fn => { const s = fn.toString(), a = s.indexOf('/* BIND-BLOCK '), b = s.indexOf('/* BIND-BLOCK-END */'); assert.ok(a > 0 && b > a, fn.name); return s.slice(a, b); };
  assert.equal(block(readForm), block(readDropdownNames));
});

test('0.18.2 the Check/EFT mode group matches the live "All or Date Range?" label under its guide name', async () => {
  assert.deepEqual(EXPECTED['check-eft'][0].variants, ['All of Date Range?', 'All or Date Range?', 'All or Date Range', 'All of Date Range']);
  for (const text of ['All or Date Range?', 'All or Date Range *', 'All of Date Range:']) {
    const f = fixture({ fields: [control({ labels: [labelEl(text)] }), submitField()], dropdowns: [{ aria: null, own: text, options: ['All', 'Date Range', 'Other'] }] });
    const out = await discover(f.r, 'check-eft');
    assert.equal(out.fields[0].label, 'All of Date Range?', text); assert.deepEqual(out.choices['All of Date Range?'], ['All', 'Date Range']);
  }
});

test('0.18.1 diagnose_labels is opt-in: bounded unmatched and holder-nested parameter labels, never value labels, never by default', async () => {
  assert.deepEqual(discoveryFilters({ report: 'contract-performance-2023' }), { report: 'report-discovery', target: 'contract-performance-2023', programs: ['ALL'], format: 'json' });
  assert.deepEqual(discoveryFilters({ report: 'contract-performance-2023', diagnose_labels: false }), discoveryFilters({ report: 'contract-performance-2023' }));
  assert.equal(discoveryFilters({ title: 'Units Billing Report', diagnose_labels: true }).diagnose_labels, true);
  for (const bad of [{ report: 'eob-summary', diagnose_labels: 'true' }, { report: 'eob-summary', diagnose_labels: 1 }, { diagnose_labels: true }]) assert.throws(() => discoveryFilters(bad), e => e.code === 'INVALID_REQUEST');
  const long = 'Servicing Agency Selection ' + 'x'.repeat(80);
  const form = () => fixture({
    fields: [control({ id: 'a', labels: [labelEl('Prov Site *:')] }), control({ id: 'b', holder: true, aria: 'Detail Or Summary Choice', labels: [labelEl('Inner Holder Label', { holder: true })] }),
      control({ id: 'c', labels: [labelEl('SELECTED VALUE TEXT', { cls: 'p-dropdown-label' })] }), control({ id: 'd', labels: [labelEl('Service Begin Date')] }), submitField()],
    labels: [long, ...Array.from({ length: 20 }, (_, i) => 'Unmatched ' + i), labelEl('Nested Free Label', { holder: true }), labelEl('SELECTED VALUE TEXT', { cls: 'p-dropdown-label' })]
  });
  const plain = await discover(form().r, 'contract-performance-2023');
  assert.equal('unmatched_labels' in plain, false); assert.equal('nested_labels' in plain, false);
  const out = await discover(form().r, 'contract-performance-2023', undefined, { diagnoseLabels: true });
  assert.equal(out.unmatched_labels.length, 12); assert.ok(out.unmatched_labels.every(s => typeof s === 'string' && s.length <= 60));
  // 0.18.15: a control inside a holder contributes no aria-label text, and nested labels are structure only, never text.
  assert.deepEqual(out.unmatched_labels.slice(0, 2), ['prov site', long.toLowerCase().slice(0, 60)]);
  assert.deepEqual(out.nested_labels, [{ holder: 'other', in_selection: true }, { holder: 'other', in_selection: true }]);
  assert.equal(JSON.stringify(out).toLowerCase().includes('inner holder label'), false); assert.equal(JSON.stringify(out).toLowerCase().includes('detail or summary choice'), false);
  assert.equal(JSON.stringify(out).toLowerCase().includes('selected value text'), false, 'value labels are never read');
  assert.ok(!out.unmatched_labels.includes('service begin date'));
  const billing = readForm({ querySelectorAll: sel => (sel === 'label' ? [labelEl('Prov Site')] : [control({ labels: [labelEl('Prov Site')] })]) }, { fields: 150, labels: 80, phrases: [], buttons: [] });
  assert.equal('unmatched_labels' in billing, false, 'export scans never carry label text');
});

test('the in-page matcher normalizes exactly like the Node side, and the in-page readers return only numbers and flags', () => {
  const { phrases } = expectedFor('check-eft');
  const rnd = seeded(7);
  const samples = [...phrases, ...phrases.map(p => p.toUpperCase() + ' *'), ...phrases.map(p => '  ' + p + ' (Required)'), 'x', '', '*', ...Array.from({ length: 300 }, () => randomText(rnd))];
  for (const s of samples) {
    const root = { querySelectorAll: sel => (sel === 'label' ? [] : [control({ labels: [labelEl(s)] })]) };
    const got = readForm(root, { fields: 150, labels: 80, phrases, buttons: BUTTONS.map(normalize) }).fields[0].phrase;
    assert.equal(got, phrases.indexOf(normalize(s)), JSON.stringify(s));
  }
  const dd = readDropdownNames([{ querySelector: () => control({ aria: 'April May' }) }], { dropdowns: 30, phrases });
  assert.deepEqual(dd, [{ index: 0, phrase: -1, named: true }]);
  const opt = readOptions(['All', 'April May', 'date range', 'All'].map(t => ({ textContent: t })), { scan: 10, allowed: ['all', 'date range'] });
  assert.deepEqual(opt, { total: 4, hits: [0, 1], other: 1 });
});

// Property test: whatever text the page holds, every string in the result is one of our constants or a fixed structural value.
function seeded(seed) { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
const WORDS = ['April', 'May', 'June', 'Bill', 'Day', 'Will', 'Sunday', 'Jones', 'Provider', 'Detail', 'Summary', 'All', 'Closed', 'Batch', 'Number', 'Date', 'Begin', 'End', 'Process', 'Jane', 'Doe', 'Smith', "O'Brien", 'Mary-Jane', 'DIVINE', 'HEALTHCARE', 'x', '1', '12345', '*', '(Required)'];
function randomText(rnd) {
  const kind = rnd();
  if (kind < 0.6) return Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(rnd() < 0.2 ? '  ' : ' ');
  if (kind < 0.8) return Array.from({ length: Math.floor(rnd() * 30) }, () => String.fromCharCode(32 + Math.floor(rnd() * 95))).join('');
  return Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => String.fromCharCode(0x4e00 + Math.floor(rnd() * 200))).join('');
}
function constantsFor() {
  const set = new Set([provider, ...programs, ...BUTTONS, 'title', 'dropdown', 'input', 'combobox', 'submit', 'select', 'textarea', 'text', 'other', 'generic', 'expected_phrase', 'button', 'unrecognized', 'unnamed', 'never_open', 'not_a_list']);
  for (const list of Object.values(EXPECTED)) for (const grp of list) { set.add(grp.name); if (Array.isArray(grp.policy)) for (const o of grp.policy) set.add(o); }
  return set;
}
const TYPES = ['text', 'number', 'date', 'checkbox', 'radio', 'hidden', 'search', 'select-one', 'select-multiple', 'textarea', 'submit', 'button', 'password', 'email', 'tel', 'other'];
const NOTE = 'The viewer Export format list appears only after the report is processed, which discovery never does. Confirm CSV/XLS versus PDF once, on a first real run.';
const ENUMS = new Set([...TYPES, 'dropdown', 'input', 'combobox', 'submit', 'select', 'textarea', 'button', 'generic', 'expected_phrase', 'unrecognized', 'unnamed', 'never_open', 'not_a_list', 'title']);
// Every string VALUE in the result, plus the keys of the maps whose keys are group names.
function resultStrings(out) {
  const vals = [];
  const walk = (v, key) => {
    if (typeof v === 'string') vals.push([key, v]);
    else if (Array.isArray(v)) v.forEach(x => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (['choices', 'choices_redacted', 'choices_count', 'choices_truncated'].includes(key)) vals.push([key + '#key', k]); walk(x, ['choices', 'choices_redacted', 'choices_count', 'choices_truncated'].includes(key) ? key + '#v' : k); }
  };
  walk(out, 'root');
  return vals;
}
function assertOnlyAllowed(out, label) {
  const constants = constantsFor();
  for (const [key, s] of resultStrings(out)) {
    const ok = constants.has(s) || ENUMS.has(s) || /^control \d+$/.test(s) || /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s) || (key === 'submit_id' && (s === SUBMIT || /^nxSubmitButton_USER_Report\d{1,4}$/.test(s))) || s === NOTE
      || (key.endsWith('#key') && constants.has(s.replace(/ #\d+$/, ''))) || ((key === 'form' || key === 'title') && s === out[key]) || (key === 'report' && (s === 'title' || discoveryTargetIds.includes(s)))
      || (key === 'provider' && s === provider);
    assert.ok(ok, `unexpected string in result (${label}): ${key}=${JSON.stringify(s)}`);
  }
}
test('property: with random text planted in every place the page can supply it, only allowlisted strings appear in the result', async () => {
  const rnd = seeded(20261022);
  const ids = Object.keys(EXPECTED);
  for (let i = 0; i < 160; i++) {
    const id = ids[Math.floor(rnd() * ids.length)], noise = () => randomText(rnd);
    const base = expectedForm(id, noise());
    const fields = [...base.fields.slice(0, -1), ...Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => control({ aria: noise(), type: noise(), holder: rnd() < 0.5, labels: rnd() < 0.7 ? [labelEl(noise(), { holder: rnd() < 0.3, holderChild: rnd() < 0.2 })] : [] })), submitField()];
    const dropdowns = [...base.dropdowns.map(d => ({ ...d, options: Array.isArray(d.options) ? [...d.options, noise(), noise()] : d.options })), ...Array.from({ length: Math.floor(rnd() * 3) }, () => ({ aria: noise(), own: rnd() < 0.5 ? noise() : null, options: [noise(), noise(), provider] }))];
    const f = fixture({ fields, dropdowns, labels: Array.from({ length: Math.floor(rnd() * 5) }, () => noise()), rawOutline: noise() });
    const out = await discover(f.r, i % 5 === 0 ? 'title' : id, i % 5 === 0 ? noise().replace(/[^A-Za-z0-9 ]/g, '').trim().padEnd(3, 'x').slice(0, 40) || 'Zed Report' : undefined).catch(e => ({ __rejected: e.code }));
    if (out.__rejected) continue;
    assertOnlyAllowed(out, id);
    assert.equal(f.touched.raw, 0);
  }
});

test('a read failure after the form is verified still closes only that form, then reports the failure', async () => {
  const f = fixture({ readFault: true });
  await assert.rejects(discover(f.r, 'batch-status'), e => e.code === 'DISCOVERY_READ_FAILED' && !/read failed/.test(e.message));
  assert.deepEqual(f.counts(), { discards: 1, connections: 1 }); noSubmitClick(f.clicks); assert.equal(f.r.busy, false);
});

test('a pre-existing Home dialog stops discovery before connecting, searching or clicking anything', async () => {
  for (const name of ['batch-status', 'medication-history']) {
    const f = fixture({ dialog: true });
    await assert.rejects(discover(f.r, name), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED' && /dialog is open/.test(e.message));
    assert.deepEqual(f.clicks, []); assert.deepEqual(f.filled, []); assert.deepEqual(f.counts(), { discards: 0, connections: 0 }); assert.equal(f.r.busy, undefined);
  }
});

test('discovery saves and returns only after verifying the same authenticated, clean Home; otherwise the page is preserved', async () => {
  let saved = 0;
  const dirty = fixture({ dialogAfterDiscard: true }); dirty.r.saveSession = async () => { saved++; };
  await assert.rejects(discover(dirty.r, 'check-eft', undefined, { settleMs: 80, pollMs: 10 }), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED' && /Home could not be verified/.test(e.message));
  assert.equal(saved, 0); assert.equal(dirty.counts().discards, 1); assert.equal(dirty.r.busy, false);
  const lost = fixture(); lost.r.isAuthenticated = async () => false; lost.r.saveSession = async () => { saved++; };
  await assert.rejects(discover(lost.r, 'check-eft', undefined, { settleMs: 80, pollMs: 10 }), e => e.code === 'UNEXPECTED_OPEN_FORM'); assert.equal(saved, 0);
  const swapped = fixture(); const original = swapped.r.page; swapped.r.saveSession = async () => { saved++; };
  const realRole = original.getByRole;
  original.getByRole = (role, o) => { const b = realRole(role, o); return role === 'button' && o?.name === 'Discard' ? { ...b, click: async () => { await b.click(); swapped.r.page = { ...original }; } } : b; };
  await assert.rejects(discover(swapped.r, 'check-eft'), e => e.code === 'UNEXPECTED_OPEN_FORM'); assert.equal(saved, 0);
  const clean = fixture(); clean.r.saveSession = async () => { saved++; };
  assert.equal((await discover(clean.r, 'check-eft')).exported, false); assert.equal(saved, 1);
});

// Regression for 0.15.3: PCNX closes the discovery form asynchronously, and the route already reads /home while the form is still on
// screen. The old check ran once, immediately after Discard, and failed twice on the live FY2023+ report. It now polls (bounded),
// clicking nothing while it waits.
test('Home is verified by a bounded wait after Discard: a form or dialog that is still closing does not fail discovery', async () => {
  for (const opts of [{ slowClose: 120 }, { dialogLingerMs: 120 }, { slowClose: 90, dialogLingerMs: 150 }]) {
    let saved = 0;
    const f = fixture({ ...opts, dropdowns: [] }); f.r.saveSession = async () => { saved++; };
    const out = await discover(f.r, 'contract-performance-2023', undefined, { settleMs: 2000, pollMs: 10 });
    assert.equal(out.exported, false); assert.equal(saved, 1, JSON.stringify(opts));
    assert.equal(f.clicks.filter(c => c === 'discard').length, 1); assert.equal(f.clicks.at(-1), 'discard', 'nothing is clicked while waiting for Home');
    noSubmitClick(f.clicks); assert.deepEqual(f.counts(), { discards: 1, connections: 1 }); assert.equal(f.r.busy, false);
  }
});

test('a form that never closes after Discard is preserved: bounded wait, one Discard click in total, no save, no further clicks', async () => {
  let saved = 0;
  const f = fixture({ neverClose: true }); f.r.saveSession = async () => { saved++; };
  const started = Date.now();
  await assert.rejects(discover(f.r, 'contract-performance-2023', undefined, { settleMs: 150, pollMs: 10 }), e => e.code === 'UNEXPECTED_OPEN_FORM' && /Home could not be verified/.test(e.message) && /form still open/.test(e.message));
  assert.ok(Date.now() - started < 3000); assert.equal(saved, 0);
  assert.equal(f.clicks.filter(c => c === 'discard').length, 1); assert.equal(f.clicks.at(-1), 'discard'); noSubmitClick(f.clicks); assert.equal(f.r.busy, false);
  const dialog = fixture({ dialogAfterDiscard: true }); dialog.r.saveSession = async () => { saved++; };
  await assert.rejects(discover(dialog.r, 'contract-performance-2023', undefined, { settleMs: 100, pollMs: 10 }), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED' && /dialog open/.test(e.message));
  assert.equal(saved, 0); assert.equal(dialog.clicks.filter(c => c === 'discard').length, 1);
});

test('discard is only ever clicked on the form this run opened: a pre-existing form is refused before any click', async () => {
  for (const state of [{ url: origin + '/#/home', discard: true, submit: 1 }, { url: origin + '/#/form/clinical', discard: true, submit: 1 }]) {
    const clicks = [], r = { page: { isClosed: () => false, url: () => state.url, getByRole: () => ({ count: async () => +state.discard, click: async () => clicks.push('discard') }), locator: () => ({ count: async () => state.submit }) }, open: async () => clicks.push('open') };
    await assert.rejects(discover(r, 'contract-performance-2023'), e => e.code === 'UNEXPECTED_OPEN_FORM'); assert.deepEqual(clicks, []);
  }
});
// Review blockers (Astra B1/B2, F2) for discovery.
test('a replacement form with the same id is never discarded: ownership is bound to the instance opened, and the page is held', async () => {
  const f = fixture({ swapAfterRead: true });
  await assert.rejects(discover(f.r, 'check-eft'), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED' && /no longer the one this run opened/.test(e.message));
  assert.equal(f.clicks.includes('discard'), false); assert.equal(f.counts().discards, 0); noSubmitClick(f.clicks); assert.equal(f.r.busy, false);
});

test('a dialog that appears over the discovery form is held, and the form is not discarded around it', async () => {
  const f = fixture({ dialogAfterRead: true });
  await assert.rejects(discover(f.r, 'contract-performance-2023'), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED' && /dialog is open over the discovery form/.test(e.message));
  assert.equal(f.counts().discards, 0); noSubmitClick(f.clicks);
});

test('a browser read that never settles cannot outlast the Home deadline', async () => {
  const f = fixture();
  f.r.isAuthenticated = () => new Promise(() => {});
  const started = Date.now();
  const left = await settleHome(f.r, f.r.page, f.r.ctx, { count: async () => 0 }, { count: async () => 0 }, { settleMs: 60, pollMs: 5 });
  assert.equal(left, 'read timed out'); assert.ok(Date.now() - started < 1500);
});

test('the form scan reports every control it saw, so a caller can refuse a larger form', () => {
  const many = Array.from({ length: 160 }, () => control({}));
  const out = readForm({ querySelectorAll: s => (s === 'label' ? [] : many) }, { fields: 150, labels: 80, phrases: [], buttons: [], types: [] });
  assert.equal(out.fields.length, 150); assert.equal(out.total, 160);
});
test('a billing target preserves every pre-existing form, an ambiguous or missing result and an unrecognizable form', async () => {
  for (const state of [{ url: origin + '/#/form/clinical', discard: true, submit: 1 }, { url: origin + '/#/home', discard: true, submit: 0 }, { url: origin + '/#/home', discard: false, submit: 1 }, { url: 'https://other.example/', discard: false, submit: 0 }]) {
    const touched = [], r = { page: { isClosed: () => false, url: () => state.url, getByRole: () => ({ count: async () => +state.discard }), locator: () => ({ count: async () => state.submit }) }, open: async () => touched.push('open'), close: async () => touched.push('close') };
    await assert.rejects(discover(r, 'eob-summary'), e => e.code === 'UNEXPECTED_OPEN_FORM'); assert.deepEqual(touched, []);
  }
  for (const [opts, code] of [[{ matches: 2 }, 'REPORT_TITLE_AMBIGUOUS'], [{ matches: 1, exact: 2 }, 'REPORT_TITLE_AMBIGUOUS'], [{ matches: 0 }, 'REPORT_NOT_FOUND']]) {
    const f = fixture(opts);
    await assert.rejects(discover(f.r, 'eob-remittance'), e => e.code === code);
    assert.deepEqual(f.clicks, []); assert.deepEqual(f.counts(), { discards: 0, connections: 1 }); assert.equal(f.r.busy, false);
  }
  for (const opts of [{ openForm: false }, { submitCount: 2 }, { submitCount: 0 }]) {
    const f = fixture(opts);
    await assert.rejects(discover(f.r, 'provider-services-summary'), e => e.code === 'UNEXPECTED_OPEN_FORM');
    assert.equal(f.counts().discards, 0); noSubmitClick(f.clicks);
  }
});

test('title mode accepts only a constrained exact title and must match exactly one search result', async () => {
  for (const ok of ['Check/EFT Number Report', 'CPR (Units) & Payments - 2.0', 'ABC', 'Documents Requiring Co_Signature']) assert.equal(validReportTitle(ok), true, ok);
  const bad = ['', 'AB', 'a'.repeat(81), ' Leading', 'Trailing ', 'Double  space', '123', 'Quote"Report', "Apos'trophe", 'Semi;colon', 'Back\\slash', 'Star*', '<b>Report</b>', 'Report\nName', 'Rapport éxact', 5, null, undefined, {}, ['Check/EFT Number Report']];
  for (const t of bad) {
    assert.equal(validReportTitle(t), false, String(t));
    assert.throws(() => discoveryFilters({ title: t }), e => e.code === 'INVALID_REQUEST');
    const f = fixture();
    await assert.rejects(discover(f.r, 'title', t), e => e.code === 'INVALID_REPORT');
    assert.deepEqual(f.filled, []); assert.deepEqual(f.counts(), { discards: 0, connections: 0 });
  }
  const f = fixture({ dropdowns: [] });
  const out = await discover(f.r, 'title', 'Units Billing Report');
  assert.equal(out.report, 'title'); assert.equal(out.title, 'Units Billing Report'); assert.equal(out.form, 'Units Billing Report'); assert.equal(out.exported, false);
  assert.deepEqual(f.filled, ['Units Billing Report']); noSubmitClick(f.clicks); assert.equal(f.counts().discards, 1);
  for (const [opts, code] of [[{ matches: 2 }, 'REPORT_TITLE_AMBIGUOUS'], [{ matches: 0 }, 'REPORT_NOT_FOUND']]) {
    const g = fixture(opts);
    await assert.rejects(discover(g.r, 'title', 'Units Billing Report'), e => e.code === code);
    assert.deepEqual(g.clicks, []); assert.equal(g.counts().discards, 0);
  }
  await assert.rejects(discover(fixture().r, 'check-eft', 'Check/EFT Number Report'), e => e.code === 'INVALID_REPORT');
  await assert.rejects(discover(fixture().r, 'not-a-report'), e => e.code === 'INVALID_REPORT');
});

test('discovery request bodies take exactly one stable id or one validated title', () => {
  assert.equal(discoveryTargetIds.length, 13);
  for (const id of discoveryTargetIds) assert.deepEqual(discoveryFilters({ report: id }), { report: 'report-discovery', target: id, programs: ['ALL'], format: 'json' });
  assert.deepEqual(discoveryFilters({ title: 'Units Billing Report' }), { report: 'report-discovery', target: 'title', title: 'Units Billing Report', programs: ['ALL'], format: 'json' });
  for (const body of [null, [], 'x', {}, { report: 'nope' }, { report: 'title' }, { title: 'x' }, { report: 'check-eft', title: 'Check/EFT Number Report' }, { report: 'check-eft', extra: 1 }, { target: 'check-eft' }, { title: 'bad;title' }])
    assert.throws(() => discoveryFilters(body), e => e.code === 'INVALID_REQUEST', JSON.stringify(body));
});

test('the discovery endpoint queues a billing and a title job through the queue and never exports', async () => {
  const f = fixture({ dropdowns: [{ label: 'Check Number', options: ['1001'] }] });
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-discovery-'));
  const app = await createServer({ port: 0, stateDir, runner: f.r, alertWebhook: '' });
  const post = body => fetch(`${app.base}/api/reports/discover`, { method: 'POST', headers: { 'X-PCNX-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const body of [{}, { report: 'nope' }, { report: 'census' }, { title: 'bad;title' }, { report: 'check-eft', title: 'x y z' }]) {
      const res = await post(body); assert.equal(res.status, 400, JSON.stringify(body)); assert.equal((await res.json()).code, 'INVALID_REQUEST');
    }
    assert.deepEqual(f.counts(), { discards: 0, connections: 0 });
    let res = await post({ report: 'check-eft' }); assert.equal(res.status, 202);
    let job = await res.json(); assert.equal(job.filters.target, 'check-eft');
    let done = await app.queue.wait(job.id); assert.equal(done.state, 'complete'); assert.equal(done.result.form, 'Check/EFT Number Report'); assert.equal(done.result.exported, false);
    res = await post({ title: 'Units Billing Report' }); assert.equal(res.status, 202);
    job = await res.json(); assert.equal(job.filters.title, 'Units Billing Report');
    done = await app.queue.wait(job.id); assert.equal(done.state, 'complete'); assert.equal(done.result.title, 'Units Billing Report');
    noSubmitClick(f.clicks); assert.equal(f.counts().discards, 2);
  } finally { await app.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('both MCP toolsets expose the same discovery inputs and pass them through unchanged', async () => {
  for (const toolset of ['compact', 'legacy']) {
    const calls = [], api = async (url, body) => { calls.push({ url, body }); return { id: '22222222-2222-4222-8222-222222222222', state: 'queued' }; };
    const server = buildServer({ api, readFile: async () => Buffer.alloc(0), toolset });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
    const client = new Client({ name: 'discovery-test', version: '1' }); await client.connect(ct);
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'pcnx_discover_report');
      assert.deepEqual(tool.inputSchema.properties.report.enum, discoveryTargetIds, toolset);
      assert.equal(tool.inputSchema.properties.title.type, 'string'); assert.equal(tool.inputSchema.required, undefined);
      assert.match(tool.description, /Read-only/);
      for (const args of [{ report: 'check-eft' }, { title: 'Units Billing Report' }]) {
        const r = await client.callTool({ name: 'pcnx_discover_report', arguments: args });
        assert.ok(!r.isError, toolset); assert.deepEqual(calls.at(-1), { url: '/api/reports/discover', body: args });
      }
      const before = calls.length;
      for (const args of [{ report: 'census' }, { title: 'bad;title' }, { title: 'ab' }, { title: 'a'.repeat(81) }]) {
        const r = await client.callTool({ name: 'pcnx_discover_report', arguments: args }); assert.equal(r.isError, true, `${toolset} ${JSON.stringify(args)}`);
      }
      assert.equal(calls.length, before);
    } finally { await client.close(); }
  }
});
