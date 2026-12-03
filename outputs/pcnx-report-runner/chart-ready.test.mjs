import test from 'node:test';
import assert from 'node:assert/strict';
import {browserLease} from './browser-fixture.mjs';
import {waitChartReady} from './chart-ready.mjs';
import {jobTiming} from './job-timing.mjs';

const identity={patid:'123',name:'ALPHA EXAMPLE'},cats=['Patient Information','Admission/Intake','CalOMS','Financial Eligibility','Clinical Documentation','Discharge','ROI','Historical Forms'];
async function fixture(){
 const browser=await browserLease({channel:'chrome',headless:true,chromiumSandbox:true}),p=await browser.newPage();
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:`<table><tr><td><a aria-label="Client Name" href="#" id="patient">ALPHA EXAMPLE (000123)</a></td><td id="phone">Phone Number: old</td><td>Communication Pref.: Unknown</td></tr></table><select id="episode" aria-label="Header Episode"><option selected>All Episodes</option><option>Episode # 1 Admit: 01/01/2026 Discharge: None Program: EXAMPLE</option></select><div role="tablist">${cats.map((c,i)=>`<button role="tab" aria-selected="${i===0}">${c}</button>`).join('')}</div><section id="panel" role="tabpanel" aria-label="Patient Information"><div id="rows">0 of 0 rows</div></section>`}));
 await p.goto('https://lasapcpcnx.netsmartcloud.com/#/home');return {browser,p};
}
test('chart readiness uses stable verified controls despite a persistent network request',async()=>{
 const {browser,p}=await fixture();try{
  await p.route('**/background',()=>{});await p.evaluate(()=>{fetch('/background').catch(()=>{});});
  const d=await waitChartReady(p,identity);assert.equal(d.chart_ready,true);assert.equal(d.chart_busy_observed,false);assert.ok(d.chart_navigation_ms>=1000&&d.chart_navigation_ms<5000);assert.ok(d.chart_readiness_polls>1);assert.equal(d.chart_network_idle,undefined);
 }finally{await browser.close();}
});
test('chart readiness waits through delayed grid, demographic and episode updates',async()=>{
 const {browser,p}=await fixture();try{
  await p.evaluate(()=>{panel.insertAdjacentHTML('beforeend','<div class="p-datatable-loading-overlay">Loading</div>');setTimeout(()=>{rows.textContent='1 of 1 rows';phone.textContent='Phone Number: new';episode.options[1].textContent='Episode # 2 Admit: 02/01/2026 Discharge: None Program: EXAMPLE';panel.querySelector('.p-datatable-loading-overlay').remove();},1350);});
  const d=await waitChartReady(p,identity);assert.equal(d.chart_busy_observed,true);assert.ok(d.chart_navigation_ms>=1800);assert.match(await p.locator('#phone').innerText(),/new/);assert.match(await p.locator('#episode').innerText(),/Episode # 2/);
 }finally{await browser.close();}
});
test('chart readiness restarts stabilization when visible patient information changes without a loader',async()=>{
 const {browser,p}=await fixture();try{
  await p.evaluate(()=>{setTimeout(()=>{phone.textContent='Phone Number: updated';},850);});
  const d=await waitChartReady(p,identity);assert.ok(d.chart_navigation_ms>=1300);assert.equal(d.chart_busy_observed,false);
 }finally{await browser.close();}
});
test('chart readiness rejects changed identity, selected scope and editable forms',async()=>{
 for(const kind of ['identity','scope','form']){
  const {browser,p}=await fixture();try{
   await p.evaluate(kind=>{setTimeout(()=>{if(kind==='identity')patient.textContent='OTHER PERSON (000124)';if(kind==='scope')episode.selectedIndex=1;if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');},250);},kind);
   // A change between captureProfile's two reads is rejected before the final mismatch check.
   await assert.rejects(waitChartReady(p,identity),e=>e.code===({identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN'})[kind]||(kind!=='form'&&e.code==='PROFILE_CHANGED'));
  }finally{await browser.close();}
 }
});
test('already changed chart identity, scope and forms produce their exact rejection reasons',async()=>{
 for(const kind of ['identity','scope','form']){
  const {browser,p}=await fixture();try{
   await p.evaluate(kind=>{if(kind==='identity')patient.textContent='OTHER PERSON (000124)';if(kind==='scope')episode.selectedIndex=1;if(kind==='form')document.body.insertAdjacentHTML('beforeend','<button>Discard</button>');},kind);
   await assert.rejects(waitChartReady(p,identity),e=>e.code===({identity:'IDENTITY_MISMATCH',scope:'SCOPE_MISMATCH',form:'FORM_OPEN'})[kind]);
  }finally{await browser.close();}
 }
});
test('unrecognized, ambiguous and continuously loading chart controls fail closed',async()=>{
 for(const kind of ['missing','ambiguous','loading','unselected','range']){
  const {browser,p}=await fixture();try{
   await p.evaluate(kind=>{if(kind==='missing')document.querySelector('[role="tab"]').remove();if(kind==='ambiguous')panel.after(panel.cloneNode(true));if(kind==='loading')panel.setAttribute('aria-busy','true');if(kind==='unselected')document.querySelector('[role="tab"]').setAttribute('aria-selected','false');if(kind==='range')rows.textContent='Loading';},kind);
   await assert.rejects(waitChartReady(p,identity,{timeout:200}),e=>e.code==='CHART_NOT_READY');
  }finally{await browser.close();}
 }
});
test('chart navigation metrics remain bounded and omit patient text',()=>{
 assert.deepEqual(jobTiming({chart_ready:true,chart_busy_observed:false,chart_readiness_polls:4,chart_navigation_ms:1200,header:'PRIVATE',chart_network_idle:false}),{chart_navigation_ms:1200,chart_readiness_polls:4,chart_network_idle:false,chart_ready:true,chart_busy_observed:false});
 assert.deepEqual(jobTiming({chart_ready:'true',chart_busy_observed:1,chart_readiness_polls:-1,header:'PRIVATE'}),{});
});
