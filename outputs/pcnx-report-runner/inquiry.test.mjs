import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {dates,episode,inquire,response,scope,setInquiryDates} from './inquiry.mjs';
import {origin} from './report.mjs';
assert.deepEqual(dates('2026-07'),{a:'2026-07-01',z:'2026-07-31'});
assert.throws(()=>dates('2026-13'));assert.throws(()=>dates('2020-07'));
const ep='Episode # 2 Admit : 07/01/2026 Discharge : None Program : DIVINE HEALTHCARE SERVICES, INC.';
assert.equal(episode([ep],'2026-07-01','2026-07-31').number,'2');assert.throws(()=>episode([ep,ep],'2026-07-01','2026-07-31'));
assert.throws(()=>episode([ep.replace('DIVINE HEALTHCARE SERVICES, INC.','OTHER AGENCY')],'2026-07-01','2026-07-31'));
const raw='Date Of Birth: 1990-01-02\nEligibility or Benefit Information 2: Active Coverage (1)\nService Type: Health Benefit Plan Coverage\nInsurance Type: Medicaid\nEligibility or Benefit Information 4: Other or Additional Payor (R)\nService Type: Medical Care';
assert.equal(response(raw,'01/02/1990').coverage,'Active Medicaid');assert.equal(response(raw,'01/02/1990').other_payer,true);assert.throws(()=>response(raw,'01/03/1990'));assert.equal(response(raw.replace('Medicaid','Medicare'),'01/02/1990').coverage,'Review response');
assert.equal(response(raw.replace('Active Coverage (1)','Inactive (6)'),'01/02/1990').coverage,'Inactive Medicaid');
assert.equal(scope([{endpoint:'/getDateFromCache',from_date_sent:true,through_date_sent:true}],true),false);
assert.equal(scope([{endpoint:'/handleComponentEvent',from_date_sent:true}],true),false);
assert.equal(scope([{endpoint:'/handleComponentEvent',from_date_sent:true},{endpoint:'/handleComponentEvent',through_date_sent:true}],true),true);
console.log('14 checks passed: month scope, agency and ambiguous episodes, normalized identity, active/inactive Medicaid versus Medicare, other-payer coexistence and actual date-change transport');
const timing={settleMs:30,pollMs:5,timeoutMs:250},a='2026-07-01',z='2026-07-31';
const field=()=>({v:'',fills:0,async fill(v){this.v=v;this.fills++;},async press(){},async inputValue(){return this.v;}});
const page=()=>Object.assign(new EventEmitter(),{async waitForLoadState(){assert.fail('Date setup must not wait for global network idle');}});
const request=(body=a,url='https://example.invalid/handleComponentEvent')=>({url:()=>url,postData:()=>body});
const clean=p=>{for(const event of ['request','requestfinished','requestfailed'])assert.equal(p.listenerCount(event),0);};

for(const [discharge,covers] of [['02/27/2026',false],['02/28/2026',true],['03/01/2026',true],['None',true]]){
 test('inquiry month-end evidence for discharge '+discharge,async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-03-15T12:00:00Z')});
  const dir=await mkdtemp(path.join(tmpdir(),'pcnx-inquiry-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const home=origin+'/#/home',label=ep.replace('07/01/2026 Discharge : None','02/01/2026 Discharge : '+discharge);
  const stop='Fixture stops before selecting the episode';
  let url=home;
  const control={
   and(){return this;},or(){return this;},filter(){return this;},first(){return this;},
   getByRole:()=>({click:async()=>{}}),
   fill:async()=>{},waitFor:async()=>{},count:async()=>0,isVisible:async()=>true,
   elementHandle:async()=>({}),elementHandles:async()=>[],
   async evaluateAll(_fn,{click}){if(click)url=home;return true;}
  };
  const p=Object.assign(page(),{
   url:()=>url,locator:()=>control,waitForFunction:async()=>{},
   getByRole(role,{name}={}){
    if(role==='row')return {...control,count:async()=>1,innerText:async()=>'Synthetic (123) 01/02/1990',click:async()=>{},
     getByText:()=>({click:async()=>{url=origin+'/#/inquiry';}})};
    if(role==='option')return {...control,allTextContents:async()=>[label],click:async()=>{
     assert.equal(name,label);throw Error(stop);
    }};
    return control;
   }
  });
  const runner={page:p,ctx:{pages:()=>[p]},acquireTaskPage:async()=>({page:p,release:async()=>{}})};
  const result=await inquire({PATID:'123',month:'2026-02'},runner,dir);
  assert.equal(result.error,stop);
  assert.equal(result.agency_episode_covers_month_end,covers);
 });
}

test('date setup ignores continuously active unrelated network traffic',async()=>{
 const p=page(),start=field(),end=field(),began=performance.now();
 end.press=async()=>{p.emit('request',request('unrelated component'));p.emit('request',request(a,'https://example.invalid/background'));};
 const traffic=setInterval(()=>p.emit('request',request('unrelated component')),5);
 try{await setInquiryDates(p,start,end,a,z,timing);}finally{clearInterval(traffic);}
 assert.ok(performance.now()-began<1000);assert.equal(start.fills,1);assert.equal(start.v,'07/01/2026');assert.equal(end.v,'07/31/2026');clean(p);
});

test('an asynchronous field reset forces a second fill and retention check',async()=>{
 const p=page(),start=field(),end=field();
 end.press=async()=>{if(end.fills===1)setTimeout(()=>{end.v='';},10);};
 await setInquiryDates(p,start,end,a,z,timing);
 assert.equal(start.fills,2);assert.equal(end.fills,2);assert.equal(end.v,'07/31/2026');clean(p);
});

test('persistent asynchronous resets stop after three attempts',async()=>{
 const p=page(),start=field(),end=field();end.press=async()=>{const q=request();p.emit('request',q);setTimeout(()=>{end.v='';p.emit('requestfinished',q);},10);};
 await assert.rejects(setInquiryDates(p,start,end,a,z,timing),/not retained/);
 assert.equal(start.fills,3);assert.equal(end.fills,3);clean(p);
});

test('a relevant date request must finish before the stable field window starts',async()=>{
 const p=page(),start=field(),end=field();let completed;
 end.press=async()=>{const q=request('20260731');p.emit('request',q);setTimeout(()=>{completed=performance.now();p.emit('requestfinished',q);},70);};
 await setInquiryDates(p,start,end,a,z,timing);
 assert.ok(completed);assert.ok(performance.now()-completed>=timing.settleMs);assert.equal(end.fills,1);clean(p);
});

test('a delayed response resetting dates cannot be accepted as retained',async()=>{
 const p=page(),start=field(),end=field();
 end.press=async()=>{if(end.fills!==1)return;const q=request('07/01/2026');p.emit('request',q);setTimeout(()=>{end.v='';p.emit('requestfinished',q);},70);};
 await setInquiryDates(p,start,end,a,z,timing);
 assert.equal(end.fills,2);assert.equal(end.v,'07/31/2026');clean(p);
});

test('an unresolved date request fails within its bound without overlapping retries',async()=>{
 const p=page(),start=field(),end=field(),began=performance.now();end.press=async()=>p.emit('request',request());
 await assert.rejects(setInquiryDates(p,start,end,a,z,{...timing,timeoutMs:80}),/not retained/);
 assert.equal(end.fills,1);assert.ok(performance.now()-began<1000);clean(p);
});

test('a failed date-change request retries instead of accepting displayed dates',async()=>{
 const p=page(),start=field(),end=field();
 end.press=async()=>{if(end.fills!==1)return;const q=request();p.emit('request',q);setTimeout(()=>p.emit('requestfailed',q),10);};
 await setInquiryDates(p,start,end,a,z,timing);assert.equal(end.fills,2);clean(p);
});

test('the independent final read catches a late field change',async()=>{
 const p=page(),start=field(),end=field();let reads=0;
 // With a polling interval greater than the settle window, reads 1 and 2 establish
 // stable values; the third is the independent final read immediately before return.
 end.inputValue=async()=>{if(++reads===3)end.v='';return end.v;};
 await setInquiryDates(p,start,end,a,z,{...timing,pollMs:40});
 assert.equal(end.fills,2);assert.equal(end.v,'07/31/2026');clean(p);
});

test('field errors remove only the date setup listeners',async()=>{
 const p=page(),start=field(),end=field(),existing=()=>{};p.on('request',existing);start.fill=async()=>{throw Error('detached field');};
 await assert.rejects(setInquiryDates(p,start,end,a,z,timing),/detached field/);
 assert.deepEqual(p.listeners('request'),[existing]);p.off('request',existing);clean(p);
});
