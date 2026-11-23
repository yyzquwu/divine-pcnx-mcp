import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {openDocumentChart,waitChartSelection} from './chart-navigation.mjs';
import {waitChartReady} from './chart-ready.mjs';

const identity={patid:'123',name:'ALPHA EXAMPLE'},cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
async function fixture(kind='direct'){
 const browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage();
 const views=['myDay','All Doc/Chart','Appointment and Referral Disposition','Documents in Draft and for Co_signature','ROIs','SBAT','KPI Dashboards','PCNX Training Videos'];
 const items=views.map(n=>`<li role="menuitem"><a href="#" onclick="${n==='All Doc/Chart'?'openChart()':'window.wrong=true'};return false">${n}</a></li>`).join('');
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:`<header><a href="#" aria-label="Client Name" id="patient">ALPHA EXAMPLE (000123)</a><select aria-label="Header Episode" id="episode"><option selected>All Episodes</option><option>Episode # 1 Admit: 01/01/2026 Discharge: None Program: EXAMPLE</option></select><div role="tablist" id="tabs">${kind==='direct'?'<button role="tab" onclick="openChart()">All Doc/Chart</button>':''}</div><div id="dropdown"><button id="toggle" aria-expanded="false" aria-label="Menu List Dropdown Toggle" onclick="choices.hidden=false;this.setAttribute('aria-expanded','true')">Views</button></div></header><ul role="menu" id="choices" hidden>${items}</ul><ul aria-label="Selected Client"><li>ALPHA EXAMPLE ID#: 123</li></ul><main id="chart"></main><script>window.clicks=0;function openChart(){window.clicks++;choices.hidden=true;chart.innerHTML='<div role="tablist">${cats.map((c,i)=>`<button role="tab" aria-selected="${i===0}">${c}</button>`).join('')}</div><section role="tabpanel" aria-label="Patient Information">0 of 0 rows</section>';}</script>`}));
 await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');return {browser,p};
}

test('same-patient All Episodes options settle before the first navigation click',async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(()=>{setTimeout(()=>{episode.options[1].textContent='Episode # 2 Admit: 02/01/2026 Discharge: None Program: EXAMPLE';},750);});
  const at=Date.now();await openDocumentChart(p,identity);assert.ok(Date.now()-at>=1200);assert.equal(await p.evaluate(()=>clicks),1);assert.equal((await waitChartReady(p,identity)).chart_ready,true);
 }finally{await browser.close();}
});

for(const kind of ['missing','empty'])test(`a ${kind} Selected Client panel must appear and verify before navigation`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{const s=document.querySelector('[aria-label="Selected Client"]'),html=s.outerHTML;if(kind==='missing')s.remove();else{s.innerHTML='';s.style.minHeight='30px';}setTimeout(()=>{if(kind==='missing')document.body.insertAdjacentHTML('beforeend',html);else s.innerHTML='<li>ALPHA EXAMPLE ID#: 123</li>';},750);},kind);
  if(kind==='empty')assert.equal(await p.getByRole('list',{name:'Selected Client',exact:true}).filter({visible:true}).count(),1);
  const at=Date.now();await openDocumentChart(p,identity);assert.ok(Date.now()-at>=1200);assert.equal(await p.evaluate(()=>clicks),1);assert.equal((await waitChartReady(p,identity)).chart_ready,true);
 }finally{await browser.close();}
});

for(const kind of ['missing','empty'])test(`a permanently ${kind} Selected Client panel reaches the deadline without navigation`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{const s=document.querySelector('[aria-label="Selected Client"]');if(kind==='missing')s.remove();else{s.innerHTML='';s.style.minHeight='30px';}},kind);
  if(kind==='empty')assert.equal(await p.getByRole('list',{name:'Selected Client',exact:true}).filter({visible:true}).count(),1);
  const at=Date.now();await assert.rejects(waitChartSelection(p,identity,{timeout:1800}),e=>e.code==='CHART_SELECTION_NOT_READY');assert.ok(Date.now()-at>=1700);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

test('chart activation waits for a replaced Selected Client panel before acceptance',async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(()=>{choices.children[1].firstElementChild.onclick=()=>{openChart();window.activatedAt=Date.now();const s=document.querySelector('[aria-label="Selected Client"]'),html=s.outerHTML;s.remove();setTimeout(()=>document.body.insertAdjacentHTML('beforeend',html),750);return false;};});
  await openDocumentChart(p,identity);assert.ok(await p.evaluate(()=>Date.now()-activatedAt)>=1200);assert.equal(await p.evaluate(()=>clicks),1);assert.equal((await waitChartReady(p,identity)).chart_ready,true);
 }finally{await browser.close();}
});

for(const kind of ['wrong','duplicate'])test(`a ${kind} Selected Client arriving during readiness is rejected immediately`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{const s=document.querySelector('[aria-label="Selected Client"]');s.remove();setTimeout(()=>{document.body.insertAdjacentHTML('beforeend',kind==='wrong'?'<ul aria-label="Selected Client"><li>OTHER PERSON ID#: 124</li></ul>':s.outerHTML+s.outerHTML);},200);},kind);
  await assert.rejects(openDocumentChart(p,identity),e=>e.code===(kind==='wrong'?'IDENTITY_MISMATCH':'CHART_NAVIGATION_REVIEW'));assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

test('continuously changing same-context options reach a bounded hold without navigation',async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(()=>{let n=0;setInterval(()=>{episode.options[1].textContent='Episode # 2 Admit: 02/01/2026 Discharge: None Program: EXAMPLE '+(++n);},30);});
  const at=Date.now();await assert.rejects(waitChartSelection(p,identity,{timeout:1800}),e=>e.code==='CHART_SELECTION_NOT_READY');assert.ok(Date.now()-at>=1700);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

test('a control disappearing after the counts uses the selection deadline, not the page timeout',async()=>{
 const {browser,p}=await fixture('overflow');try{
  p.setDefaultTimeout(3000);let removed=false;
  const wrap=(l,name)=>new Proxy(l,{get(t,k){if(k==='filter')return (...a)=>wrap(t.filter(...a),name);if(k==='count')return async()=>{const n=await t.count();if(name==='Header Episode'&&!removed){removed=true;await p.locator('#patient').evaluate(e=>e.remove());}return n;};const v=t[k];return typeof v==='function'?v.bind(t):v;}});
  const q=new Proxy(p,{get(t,k){if(k==='getByRole')return (r,o)=>wrap(t.getByRole(r,o),o?.name);const v=t[k];return typeof v==='function'?v.bind(t):v;}}),at=Date.now();
  await assert.rejects(waitChartSelection(q,identity,{timeout:250}),e=>e.code==='CHART_SELECTION_NOT_READY');assert.ok(Date.now()-at<1500);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

for(const kind of ['identity','scope','form','dialog'])test(`${kind} during selection settling rejects immediately without navigation`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{setTimeout(()=>{if(kind==='identity')patient.textContent='OTHER PERSON (000124)';if(kind==='scope')episode.selectedIndex=1;if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');if(kind==='dialog')document.body.insertAdjacentHTML('beforeend','<div role="dialog">Verification</div>');},200);},kind);
  await assert.rejects(openDocumentChart(p,identity),e=>e.code===({identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN',dialog:'REVIEW_REQUIRED'})[kind]);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

for(const kind of ['direct','overflow'])test(`${kind} route reaches the fully verified eight-category chart`,async()=>{
 const {browser,p}=await fixture(kind);try{await openDocumentChart(p,identity);assert.equal(await p.evaluate(()=>clicks),1);assert.equal((await waitChartReady(p,identity)).chart_ready,true);}finally{await browser.close();}
});

test('overflow accepts only the exact view inside the observed popup menu',async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(()=>{document.body.insertAdjacentHTML('beforeend','<a href="#" onclick="window.wrong=true">All Doc/Chart</a><div role="menu"><a href="#" onclick="window.wrong=true">All Doc/Chart Settings</a></div>');});
  await openDocumentChart(p,identity);assert.equal(await p.evaluate(()=>clicks),1);assert.equal(await p.evaluate(()=>window.wrong),undefined);
 }finally{await browser.close();}
});

for(const kind of ['identity','scope','form','dialog','origin','duplicate-header','duplicate-tab','disabled-tab','duplicate-toggle','disabled-toggle','duplicate-item','disabled-item','disabled-link','missing-toggle','missing-item','duplicate-menu','unexpanded','unknown-view'])test(`${kind} stops without a chart click`,async()=>{
 const {browser,p}=await fixture(['duplicate-tab','disabled-tab'].includes(kind)?'direct':'overflow');try{
  await p.evaluate(kind=>{
   if(kind==='identity')patient.textContent='OTHER PERSON (000124)';
   if(kind==='scope')episode.selectedIndex=1;
   if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');
   if(kind==='dialog')document.body.insertAdjacentHTML('beforeend','<div role="dialog">Human verification required</div>');
   if(kind==='duplicate-header')document.body.append(document.querySelector('header').cloneNode(true));
   if(kind==='duplicate-tab')tabs.append(tabs.firstElementChild.cloneNode(true));
   if(kind==='disabled-tab')tabs.firstElementChild.disabled=true;
   if(kind==='duplicate-toggle')toggle.after(toggle.cloneNode(true));
   if(kind==='disabled-toggle')toggle.disabled=true;
   if(kind==='duplicate-item')choices.append(choices.children[1].cloneNode(true));
   if(kind==='disabled-item')choices.children[1].setAttribute('aria-disabled','true');
   if(kind==='disabled-link')choices.children[1].firstElementChild.setAttribute('aria-disabled','true');
   if(kind==='missing-toggle')toggle.remove();
   if(kind==='missing-item')choices.children[1].remove();
   if(kind==='duplicate-menu'){const m=choices.cloneNode(true);m.id='duplicate';choices.after(m);toggle.onclick=()=>{choices.hidden=false;m.hidden=false;toggle.setAttribute('aria-expanded','true');};}
   if(kind==='unexpanded')toggle.onclick=()=>{choices.hidden=false;};
   if(kind==='unknown-view')choices.lastElementChild.textContent='Unknown View';
  },kind);
  const target=kind==='origin'?new Proxy(p,{get(t,k){if(k==='url')return ()=>'https://unapproved.example/';const v=t[k];return typeof v==='function'?v.bind(t):v;}}):p;
  const code={identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN',dialog:'REVIEW_REQUIRED',origin:'UNVERIFIED_ORIGIN'}[kind]||'CHART_NAVIGATION_REVIEW';
  await assert.rejects(openDocumentChart(target,identity),e=>e.code===code);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

for(const kind of ['identity','scope','form','dialog'])test(`a ${kind} change while opening overflow stops before choosing a view`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{toggle.onclick=()=>{choices.hidden=false;toggle.setAttribute('aria-expanded','true');if(kind==='identity')patient.textContent='OTHER PERSON (000124)';if(kind==='scope')episode.selectedIndex=1;if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');if(kind==='dialog')document.body.insertAdjacentHTML('beforeend','<div role="dialog">Review</div>');};},kind);
  await assert.rejects(openDocumentChart(p,identity),e=>e.code===({identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN',dialog:'REVIEW_REQUIRED'})[kind]);assert.equal(await p.evaluate(()=>clicks),0);
 }finally{await browser.close();}
});

test('an already expanded verified menu is used without toggling it closed',async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(()=>{choices.hidden=false;toggle.setAttribute('aria-expanded','true');toggle.onclick=()=>{throw Error('must not toggle');};});
  await openDocumentChart(p,identity);assert.equal(await p.evaluate(()=>clicks),1);
 }finally{await browser.close();}
});

for(const kind of ['identity','scope','form','dialog'])test(`a ${kind} change after the final chart click rejects acceptance`,async()=>{
 const {browser,p}=await fixture('overflow');try{
  await p.evaluate(kind=>{choices.children[1].firstElementChild.onclick=()=>{clicks++;if(kind==='identity')patient.textContent='OTHER PERSON (000124)';if(kind==='scope')episode.selectedIndex=1;if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');if(kind==='dialog')document.body.insertAdjacentHTML('beforeend','<div role="dialog">Review</div>');return false;};},kind);
  await assert.rejects(openDocumentChart(p,identity),e=>e.code===({identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN',dialog:'REVIEW_REQUIRED'})[kind]);assert.equal(await p.evaluate(()=>clicks),1);
 }finally{await browser.close();}
});
