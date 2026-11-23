import {discoveryHome,discoverySearch} from './discovery-search.fixture.mjs';
import {chromium} from 'playwright';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {discover} from './discovery.mjs';
import {Runner,ReportError,finishExport,returnReportPage,origin,provider,programs} from './report.mjs';
import {reportById} from './catalog.mjs';
import {Queue} from './queue.mjs';
import {Store} from './store.mjs';

test('completed-report return verifies the exact owned dialog before restoring authentication',async()=>{
 for(const [count,matched,ready]of[[0,0,true],[2,1,true],[1,0,true],[1,1,false],[1,1,true]]){
  let clicks=0,checks=0;const p={getByRole:(role,opts)=>{assert.equal(role,'alertdialog');assert.equal(opts.name,'Form Return');return {count:async()=>count,getByText:(text,opts)=>{assert.equal(text,'Census Report has completed. Do you wish to return to form?');assert.equal(opts.exact,true);return {count:async()=>matched};},getByRole:(role,opts)=>{assert.equal(role,'button');assert.equal(opts.name,'Yes');assert.equal(opts.exact,true);return {click:async()=>{clicks++;}};}};}},r={waitAuthenticated:async page=>{assert.equal(page,p);checks++;return ready;}};
  if(count&&(!(count===1&&matched===1)||!ready))await assert.rejects(returnReportPage(r,p,{form:'Census Report'}),e=>e.code===(count===1&&matched===1?'SIGN_IN_REQUIRED':'REPORT_RETURN_MISMATCH'));
  else await returnReportPage(r,p,{form:'Census Report'});
  assert.equal(clicks,+(count===1&&matched===1));assert.equal(checks,clicks);
 }
});

test('discovery preserves every pre-existing form before opening or discarding anything',async()=>{
 for(const state of [{url:origin+'/#/form/clinical',discard:true,submit:1},{url:origin+'/#/home',discard:true,submit:0},{url:origin+'/#/home',discard:false,submit:1},{url:'https://other.example/',discard:false,submit:0}]){
  const touched=[],r={page:{isClosed:()=>false,url:()=>state.url,getByRole:()=>({count:async()=>+state.discard}),locator:()=>({count:async()=>state.submit})},open:async()=>touched.push('open'),close:async()=>touched.push('close')};
  await assert.rejects(discover(r,'diagnosis-history'),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(touched,[]);
 }
});

function discoveryFixture(change=false){
 let opened=false,discards=0,connections=0;
 const process={waitFor:async()=>{},count:async()=>change&&opened?0:+opened,elementHandle:async()=>({evaluate:async()=>true}),evaluate:async()=>true};
 const row={filter(){return this;},getByText:()=>({click:async()=>{opened=true;}})};
 const discard={count:async()=>+opened,evaluate:async()=>opened,elementHandle:async()=>({
   click:async()=>{discards++;opened=false;},
   evaluateHandle:async()=>({evaluate:async fn=>fn({sent:()=>discards===1,dispose(){}}),dispose:async()=>{}})
 })};
 const p={...discoveryHome,isClosed:()=>false,url:()=>origin+(opened?'/#/form/report':'/#/home'),waitForURL:async()=>{},getByRole:(role,{name}={})=>role==='row'?row:role==='main'?{ariaSnapshot:async()=> 'Fictional discovery controls'}:name==='Discard'?discard:name==='What can I help you find?'?discoverySearch():{},locator:s=>s.startsWith('[id="nxSubmitButton_')?process:s==='[id^="nxSubmitButton_"]:visible'?{count:async()=>+opened}:s.startsWith('[role="dialog"]')?{count:async()=>0}:s==='.p-dropdown'?{evaluateAll:async()=>[]}:s==='main'?{evaluate:async()=>({fields:[],seen:[],omitted:{fields:0,labels:0}})}:{evaluateAll:async()=>[]}};
 return {r:{page:p,open:async()=>{connections++;},status:async()=>({state:'ready'}),saveSession:async()=>{}},counts:()=>({discards,connections})};
}

test('discovery discards only its own verified report form and refuses a changed form',async()=>{
 const good=discoveryFixture();assert.equal((await discover(good.r,'diagnosis-history')).exported,false);assert.deepEqual(good.counts(),{discards:1,connections:1});assert.equal(good.r.busy,false);
 const changed=discoveryFixture(true);await assert.rejects(discover(changed.r,'diagnosis-history'),e=>e.code==='UNEXPECTED_OPEN_FORM');assert.deepEqual(changed.counts(),{discards:0,connections:1});assert.equal(changed.r.busy,false);
});

test('post-validation cleanup failures retain accepted results with sanitized warnings',async()=>{
 for(const fault of ['viewer','dialog-read','dialog-click']){
  let saves=0;const result={name:'verified.xlsx',bytes:123,warnings:[]};
  const r={page:{getByRole:()=>({isVisible:async()=>{if(fault==='dialog-read')throw Error('private source');return true;},click:async()=>{if(fault==='dialog-click')throw Error('private source');}})},saveSession:async()=>{saves++;}};
  const out=await finishExport(r,{close:async()=>{if(fault==='viewer')throw Error('private source');}},result);
  assert.equal(out,result);assert.match(out.cleanup_warning,/verified report was saved/i);assert(!out.cleanup_warning.includes('private source'));assert.equal(saves,1);assert.deepEqual(out.warnings,[]);
 }
 const out=await finishExport({page:{getByRole:()=>({isVisible:async()=>false})},saveSession:async()=>{throw Error('cache unavailable');}},{close:async()=>{}},{name:'verified.xlsx'});assert.equal(out.cleanup_warning,undefined);
});

test('an unobserved Process popup cannot produce a result and Census criteria stay pinned before Process',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND']});
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-safety-'));t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true});});
 const spec=reportById('census'),criteria=spec.reporting_criteria,filters={report:spec.id,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'xlsx'};
 const auth='<p>AVPM | DIVI | Synthetic</p><button>Logout</button>';
 const home=auth+'<input aria-label="What can I help you find?"><div role="row"><button>Undock '+spec.form+'</button><span onclick="showForm()">'+spec.form+'</span></div>';
 const choice=(id,label,value)=>'<div class="p-dropdown"><span id="'+id+'">'+label+'</span><input role="combobox" aria-labelledby="'+id+'"><span class="p-dropdown-label">Select</span><button aria-label="dropdown trigger" data-choice="'+value+'" onclick="openChoice(this)">Open</button></div>';
 const form=auth+'<button onclick="discards++;showHome()">Discard</button><button id="nxSubmitButton_'+spec.form_id+'" onclick="runReport()">Process</button>'+
  '<button>'+spec.provider+' Clear</button><div role="option" class="ui-state-highlight" id="provider">'+provider+'</div>'+
  '<div role="option" class="ui-state-highlight">'+programs[0]+'</div><input aria-label="'+spec.patient+'"><input aria-label="'+spec.start+'"><input aria-label="'+spec.end+'">'+
  '<button>'+spec.program+' Clear</button><button onclick="if(window.dropCriteria)document.querySelectorAll(\'.p-dropdown-label\')[1].textContent=\'Other\'">'+spec.program+' All</button>'+
  choice('output','Report Output','Census Report')+choice('criteria','Report Criteria',criteria);
 const app='<script>let processes=0,discards=0,picked;function showHome(){location.hash="/home";document.body.innerHTML='+JSON.stringify(home)+'}'+
  'function showForm(){location.hash="/form/census";document.body.innerHTML='+JSON.stringify(form)+';if(window.omitProvider)document.querySelector("#provider").classList.remove("ui-state-highlight");}'+
  'function openChoice(button){const option=document.createElement("div");option.role="option";option.textContent=button.dataset.choice;document.body.append(option);option.onclick=()=>{button.previousElementSibling.textContent=option.textContent;option.remove();};}'+
  'function runReport(){processes++;picked=[...document.querySelectorAll(".p-dropdown-label")].map(e=>e.textContent);}onload=showHome;</script>';
 async function fixture(){
  const ctx=await browser.newContext(),p=await ctx.newPage();t.after(()=>ctx.close());
  await ctx.route('**/*',route=>route.fulfill({contentType:'text/html',body:app}));
  await p.goto(origin+'/#/home');await p.getByRole('button',{name:'Logout',exact:true}).waitFor();
  return Object.assign(new Runner(dir),{page:p,ctx,browser,headless:true,auth:{saved:false,cfg:{reuse_session:false}}});
 }
 const r=await fixture(),p=r.page,wait=p.waitForEvent.bind(p),fake={waitForURL:async()=>{},url:()=> 'https://synthetic.invalid/',close:async()=>assert.fail('Unobserved popup was closed')};
 p.waitForEvent=(event,...args)=>event==='popup'?p.waitForFunction(()=>processes===1).then(()=>fake):wait(event,...args);
 await assert.rejects(r.run(filters,'unobserved',()=>{}),{code:'WORKER_REVIEW_REQUIRED'});
 assert.deepEqual(await p.evaluate(()=>({processes,discards,picked})),{processes:1,discards:0,picked:['Census Report',criteria]});
 assert.equal(p.url(),origin+'/#/form/census');assert.equal(r.busy,false);
 const changed=await fixture();await changed.page.evaluate(()=>{window.dropCriteria=true;});
 await assert.rejects(changed.run(filters,'changed-criteria',()=>{}),{code:'WORKER_REVIEW_REQUIRED',review_reason:'catalog_form_changed'});
 assert.deepEqual(await changed.page.evaluate(()=>[processes,discards]),[0,0]);
 assert.equal(changed.page.url(),origin+'/#/form/census');
 const wrong=await fixture();await wrong.page.evaluate(()=>{window.omitProvider=true;});
 const store=new Store(':memory:'),q=new Queue(store,wrong,dir);
 try{
  const failed=await q.wait(q.submit(filters).id);
  assert.equal(failed.state,'failed');assert.equal(failed.code,'FILTER_MISMATCH');assert.equal(failed.attempts,2);
  assert.deepEqual(await wrong.page.evaluate(()=>[processes,discards]),[0,2]);
  assert.equal(wrong.page.url(),origin+'/#/home');assert.deepEqual(await readdir(dir),[]);
 }finally{q.closing=true;store.close();}
});
