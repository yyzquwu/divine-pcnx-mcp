import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {discover} from './discovery.mjs';
import {Runner,ReportError,finishExport,returnReportPage,origin,provider,programs} from './report.mjs';
import {Queue} from './queue.mjs';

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
 const process={waitFor:async()=>{},count:async()=>change&&opened?0:+opened};
 const row={filter(){return this;},getByText:()=>({click:async()=>{opened=true;}})};
 const p={isClosed:()=>false,url:()=>origin+(opened?'/#/form/report':'/#/home'),waitForURL:async()=>{},getByRole:(role,{name}={})=>role==='row'?row:role==='main'?{ariaSnapshot:async()=> 'Fictional discovery controls'}:name==='Discard'?{count:async()=>+opened,click:async()=>{discards++;opened=false;}}:name==='What can I help you find?'?{fill:async()=>{}}:{},locator:s=>s.startsWith('[id="nxSubmitButton_')?process:s==='[id^="nxSubmitButton_"]:visible'?{count:async()=>+opened}:s==='.p-dropdown'?{all:async()=>[]}:{evaluateAll:async()=>[]}};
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

test('a verified export completes once when its viewer cleanup fails',async()=>{
 const dir=await mkdtemp(path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../work/pcnx-runner/report-safety-'));
 const r=new Runner(dir),p=new EventEmitter(),ctx=new EventEmitter(),values=new Map(),anchor={url:()=>origin+'/#/home'};let runs=0,closes=0,releases=0;
 const simple={count:async()=>0,click:async()=>{},waitFor:async()=>{},check:async()=>{},uncheck:async()=>{},selectOption:async()=>{},fill:async()=>{},isVisible:async()=>true,filter(){return this;},getByRole(){return this;},locator(){return this;},innerText:async()=> 'Census Report'};
 const heading={first(){return this;},waitFor:async()=>{},innerText:async()=> 'Provider Site Admission Dates: 10/01/2026 - 10/02/2026'};
 const dl={failure:async()=>null,saveAs:async file=>writeFile(file,Buffer.from('PK'+ '[Content_Types].xml xl/workbook.xml '.padEnd(200,'x')))};
 const frame={frameLocator:()=>({getByText:s=>typeof s==='string'?{count:async()=>0}:heading}),locator:()=>simple,getByRole:(role,{name}={})=>name==='Ok'?{click:async()=>viewer.emit('download',dl)}:role==='combobox'?{nth:()=>simple}:simple};
 const viewer=Object.assign(new EventEmitter(),{waitForURL:async()=>{},frameLocator:()=>frame,close:async()=>{assert.equal(r.page,p);assert.equal(r.busy,true);throw Error('viewer already disconnected');}});
 Object.assign(p,{locator:()=>simple,getByRole:(role,{name}={})=>role==='textbox'?{fill:async s=>values.set(name,s),pressSequentially:async s=>values.set(name,s),press:async()=>{},count:async()=>1,isVisible:async()=>true,inputValue:async()=>values.get(name)}:role==='option'?{...simple,evaluateAll:async()=>[{name:provider,selected:true},{name:programs[0],selected:true}]}:simple});
 Object.assign(p,{waitForEvent:async event=>{assert.equal(event,'popup');return viewer;}});Object.assign(ctx,{pages:()=>[p],waitForEvent:async()=>{throw Error('Unowned context popup must not be used.');}});Object.assign(r,{page:anchor,ctx,headless:true,guardReportForm:async()=>{},waitAuthenticated:async()=>true,canAutoSignIn:async()=>false,status:async()=>({state:'ready'}),saveSession:async()=>{},close:async()=>{closes++;},acquireReportPage:async()=>{assert.equal(r.page,anchor);r.page=p;return {page:p,release:async()=>{releases++;r.page=anchor;}};}});
 const run=r.run.bind(r);r.run=async(...args)=>{runs++;return run(...args);};
 const jobs=new Map(),store={jobs:states=>[...jobs.values()].filter(j=>states.includes(j.state)),count:states=>[...jobs.values()].filter(j=>states.includes(j.state)).length,first:states=>[...jobs.values()].find(j=>states.includes(j.state)),job:id=>jobs.get(id),pending:()=>null,save:j=>(jobs.set(j.id,j),j)};
 const q=new Queue(store,r,dir),j=q.submit({report:'census',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format:'xlsx'});
 try{
  const completed=await q.wait(j.id);assert.equal(completed.state,'complete');assert.equal(completed.attempts,1);assert.equal(runs,1);assert.equal(closes,0);assert.equal(releases,1);assert.equal(r.page,anchor);assert.equal(r.busy,false);assert.match(completed.result.cleanup_warning,/verified report was saved/i);
  const meta=JSON.parse(await readFile(path.join(dir,completed.result.name+'.json'),'utf8'));assert.equal(meta.report,'census');assert.equal(meta.records,undefined);assert((await readFile(path.join(dir,completed.result.name))).length>100);
  const get=p.getByRole;p.getByRole=(role,options={})=>options.name==='Select Provider(s) Clear'?{click:async()=>{throw new ReportError('FILTER_MISMATCH','Synthetic provider failure',502);}}:get(role,options);
  const failed=await q.wait(q.submit(j.filters).id);assert.equal(failed.state,'failed');assert.equal(failed.code,'FILTER_MISMATCH');assert.equal(failed.attempts,1);assert.equal(releases,2);assert.equal(closes,0);assert.equal(r.page,anchor);assert.equal(r.busy,false);assert.equal(viewer.listenerCount('download'),0);assert.equal(viewer.listenerCount('popup'),0);
 }finally{q.closing=true;}
});
