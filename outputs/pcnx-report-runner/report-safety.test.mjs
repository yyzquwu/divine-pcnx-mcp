import {discoveryHome,discoverySearch} from './discovery-search.fixture.mjs';
import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {discover} from './discovery.mjs';
import {Runner,ReportError,finishExport,returnReportPage,origin,provider,programs} from './report.mjs';
import {Queue} from './queue.mjs';
import {reportById} from './catalog.mjs';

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
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const r=new Runner(dir),p=new EventEmitter(),ctx=new EventEmitter(),values=new Map(),choices=new Map(),anchor={url:()=>origin+'/#/home'};
 const criteria=reportById('census').reporting_criteria;
 let runs=0,closes=0,releases=0,processes=0,dropCriteria=false,openChoice,atHome=true;
 const simple={count:async()=>0,click:async()=>{},waitFor:async()=>{},check:async()=>{},uncheck:async()=>{},selectOption:async()=>{},fill:async()=>{},isVisible:async()=>true,filter(){return this;},getByRole(){return this;},locator(){return this;},innerText:async()=> 'Census Report'};
 const viewer=Object.assign(new EventEmitter(),{waitForURL:async()=>{},close:async()=>assert.fail('An unobserved popup cannot be closed')});
 const dropdowns={filter:({has})=>({
  getByRole:()=>({click:async()=>{openChoice=has.name;}}),
  locator:()=>({innerText:async()=>choices.get(has.name)??'Select'})
 })};
 const receipt={evaluate:async()=>true,dispose:async()=>{},getProperty:async()=>({
  asElement:()=>({click:async()=>{processes++;},dispose:async()=>{}})
 })};
 const homeSearch={evaluateHandle:async()=>({evaluate:async()=>true,evaluateHandle:async()=>receipt,inputValue:async()=>'',fill:async()=>{},dispose:async()=>{}})};
 Object.assign(p,{waitForTimeout:async()=>{},url:()=>origin+(atHome?'/#/home':'/#/form/report'),isClosed:()=>false,context:()=>shadowFreeContext,
  evaluate:async()=>({home:atHome,logout:true,divine:true,clear:true}),evaluateHandle:async()=>receipt,
  locator:s=>s==='.p-dropdown'?dropdowns:s.includes('nxSubmitButton_')?{...simple,click:async()=>{processes++;}}:simple,
  getByRole(role,{name}={}){
   if(role==='row')return {...simple,getByText:()=>({click:async()=>{atHome=false;}})};
   if(name==='What can I help you find?')return homeSearch;
   if(name==='Discard')return {isVisible:async()=>!atHome};
   if(role==='textbox')return {click:async()=>{},fill:async s=>values.set(name,s),pressSequentially:async s=>values.set(name,s),press:async()=>{},count:async()=>1,isVisible:async()=>true,inputValue:async()=>values.get(name)};
   if(role==='combobox')return {name};
   if(role==='option')return {...simple,
    click:async()=>{if(openChoice)choices.set(openChoice,name);openChoice=undefined;},
    evaluateAll:async()=>{if(dropCriteria)choices.delete('Report Criteria');return [{name:provider,selected:true},{name:programs[0],selected:true}];}
   };
   return simple;
  }
 });
 Object.assign(p,{waitForEvent:async event=>{assert.equal(event,'popup');return viewer;}});Object.assign(ctx,{pages:()=>[p],waitForEvent:async()=>{throw Error('Unowned context popup must not be used.');}});Object.assign(r,{page:anchor,ctx,headless:true,guardReportForm:async()=>{},isAuthenticated:async()=>true,waitAuthenticated:async()=>true,canAutoSignIn:async()=>false,status:async()=>({state:'ready'}),saveSession:async()=>{},close:async()=>{closes++;},acquireReportPage:async()=>{assert.equal(r.page,anchor);r.page=p;return {page:p,release:async()=>{releases++;atHome=true;r.page=anchor;}};}});
 const run=r.run.bind(r);r.run=async(...args)=>{runs++;return run(...args);};
 const jobs=new Map(),store={jobs:states=>[...jobs.values()].filter(j=>states.includes(j.state)),count:states=>[...jobs.values()].filter(j=>states.includes(j.state)).length,first:states=>[...jobs.values()].find(j=>states.includes(j.state)),job:id=>jobs.get(id),pending:()=>null,save:j=>(jobs.set(j.id,j),j)};
 const q=new Queue(store,r,dir),j=q.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'xlsx'});
 try{
  const stopped=await q.wait(j.id);assert.equal(stopped.state,'failed');assert.equal(stopped.code,'WORKER_REVIEW_REQUIRED');
  assert.equal(stopped.attempts,1);assert.equal(runs,1);assert.equal(closes,0);assert.equal(releases,1);assert.equal(r.page,anchor);assert.equal(r.busy,false);
  assert.equal(stopped.result,undefined);assert.deepEqual(await readdir(dir),[]);
  assert.ok(criteria);
  assert.equal(choices.get('Report Output'),'Census Report');
  assert.equal(choices.get('Report Criteria'),criteria);
  assert.equal(processes,1);
  dropCriteria=true;
  await assert.rejects(run(j.filters,'unretained',()=>{}),e=>e.code==='FILTER_MISMATCH'&&e.message.includes('Report Criteria'));
  assert.equal(processes,1);
  const get=p.getByRole;p.getByRole=(role,options={})=>options.name==='Select Provider(s) Clear'?{click:async()=>{throw new ReportError('FILTER_MISMATCH','Synthetic provider failure',502);}}:get(role,options);
  q.resume({reviewed:true});
  const failed=await q.wait(q.submit(j.filters).id);assert.equal(failed.state,'failed');assert.equal(failed.code,'FILTER_MISMATCH');assert.equal(failed.attempts,2);assert.equal(releases,4);assert.equal(closes,0);assert.equal(r.page,anchor);assert.equal(r.busy,false);assert.equal(viewer.listenerCount('download'),0);assert.equal(viewer.listenerCount('popup'),0);
 }finally{q.closing=true;}
});

