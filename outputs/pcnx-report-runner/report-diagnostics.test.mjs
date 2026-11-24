import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {reportSurface,reportFailure} from './report-diagnostics.mjs';
import {ReportError,origin} from './report.mjs';
import {fixture,filters} from './catalog-browser.fixture.mjs';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {jobsRead} from './jobs-read.mjs';
import {jobData} from './live-data.mjs';

const privateText='PRIVATE_PATIENT_TOKEN_URL_DIALOG';
test('timeout surface reads fixed controls only and keeps modal counts and origin classes without source strings',async()=>{
 const names=[],page={url:()=>origin+'/?token='+privateText+'#/form/'+privateText,isClosed:()=>false,getByRole:(role,o)=>{names.push(o.name);assert.equal(o.exact,true);return {isVisible:async()=>['Logout','Discard'].includes(o.name)};},locator:s=>({isVisible:async()=>false,count:async()=>s.startsWith('[role')?2:1})};
 const d=await reportSurface(page,{ownedPopupCount:100});assert.equal(d.origin_class,'pcnx');assert.equal(d.route_class,'form');assert.equal(d.read_state,'complete');assert.equal(d.logout_visible,true);assert.equal(d.enterprise_login_visible,false);assert.equal(d.modal_count,2);assert.equal(d.owned_popup_count,64);assert.equal(d.owned_popup_count_capped,true);assert.deepEqual(names,['Logout','Login with Enterprise Credentials','Discard','Form Return']);assert.ok(!JSON.stringify(d).includes(privateText));
});

test('surface sampling has a bounded fallback and failed reads cannot leak exception strings',async()=>{
 const hang=()=>new Promise(()=>{}),page={url:()=>{throw Error(privateText);},isClosed:()=>false,getByRole:()=>({isVisible:hang}),locator:()=>({isVisible:hang,count:hang})};
 const at=performance.now(),d=await reportSurface(page,{ownedPopupCount:0,timeoutMs:20});assert.ok(performance.now()-at<500);assert.equal(d.read_state,'timed_out');assert.equal(d.origin_class,'unknown');assert.equal(d.owned_popup_count,0);assert.equal(d.logout_visible,undefined);
 page.getByRole=()=>({isVisible:async()=>{throw Error(privateText);}});page.locator=()=>({isVisible:async()=>false,count:async()=>1});const partial=await reportSurface(page);assert.equal(partial.read_state,'partial');assert.equal(partial.read_failures,4);assert.ok(!JSON.stringify(partial).includes(privateText));
 page.isClosed=()=>true;page.getByRole=()=>{throw Error('closed pages must not be queried');};assert.equal((await reportSurface(page)).read_state,'page_closed');
});

test('diagnostic whitelist rejects arbitrary values and independently sanitizes saved job detail',t=>{
 const raw={primary_stage:'report_date_confirmation',interrupted_stage:'wait_report_popup',confirmation_reason:'unknown_dialog',primary_code:'REPORT_DATE_REVIEW_REQUIRED',cleanup_code:'SIGN_IN_REQUIRED',attempt:1,url:privateText,body:privateText,surface:{read_state:'complete',origin_class:'microsoft',route_class:'login',modal_count:999,owned_popup_count:-1,logout_visible:privateText,dialog_names:[privateText],token:privateText}};
 const expected={primary_stage:'report_date_confirmation',interrupted_stage:'wait_report_popup',confirmation_reason:'unknown_dialog',primary_code:'REPORT_DATE_REVIEW_REQUIRED',cleanup_code:'SIGN_IN_REQUIRED',attempt:1,surface:{modal_count:64,origin_class:'microsoft',route_class:'login',read_state:'complete'}};assert.deepEqual(reportFailure(raw),expected);assert.deepEqual(reportFailure({primary_code:privateText,primary_stage:privateText,interrupted_stage:privateText,confirmation_reason:privateText,surface:{origin_class:privateText}}),{});
 const s=new Store(':memory:');t.after(()=>s.close());const id='11111111-1111-4111-8111-111111111111';s.save({id,filters,state:'waiting_sign_in',report_failure:raw});const compact=jobsRead(s,{ids:[id]});assert.deepEqual(compact.jobs[0].report_failure,expected);assert.ok(!JSON.stringify(compact).includes(privateText));
 for(const code of ['INVALID_DOWNLOAD','REPORT_MISMATCH','IMPORT_INVALID']){
  const failure={primary_stage:'validate_report',primary_code:code,attempt:1};
  s.save({id,filters,state:'failed',code,report_failure:{...failure,source:privateText}});
  assert.deepEqual(jobsRead(s,{ids:[id]}).jobs[0].report_failure,failure);
 }
});

async function reportFixture(t,{hang=false}={}){
 const {r,p}=await fixture(t,{missingPopup:true}),s=new Store(':memory:'),state={runs:0},logs=[];
 t.mock.method(console,'error',v=>logs.push(v));
 const byRole=p.getByRole.bind(p),wait=p.waitForEvent.bind(p),acquire=r.acquireReportPage.bind(r);
 p.waitForEvent=(event,options)=>event!=='popup'?wait(event,options):wait(event,{...options,timeout:2500}).catch(e=>{
  state.timedOutAt=performance.now();
  throw Object.assign(new Error(privateText),{name:e.name});
 });
 if(hang)p.getByRole=(role,options)=>state.timedOutAt&&role==='button'&&options?.name==='Login with Enterprise Credentials'
  ?{isVisible:()=>new Promise(()=>{})}:byRole(role,options);
 r.acquireReportPage=async(...args)=>({
  ...await acquire(...args),
  release:async()=>{
   state.releasedAt=performance.now();
   await p.evaluate(()=>{location.hash='/login';document.body.innerHTML='<button>Login with Enterprise Credentials</button>';});
   throw new ReportError('SIGN_IN_REQUIRED','Synthetic session expired during cleanup.',409);
  }
 });
 const run=r.run.bind(r);r.run=(...a)=>{state.runs++;return run(...a);};
 const q=new Queue(s,r,r.dir);t.after(()=>{q.closing=true;s.close();});
 return {q,s,state,logs};
}

test('missing popup retains pre-cleanup timeout while cleanup auth loss still pauses without retry',{timeout:60000},async t=>{
 const {q,s,state,logs}=await reportFixture(t),id=q.submit(filters).id,j=await q.wait(id,{timeoutMs:45000});
 assert.equal(j.state,'waiting_sign_in');assert.equal(j.code,'SIGN_IN_REQUIRED');assert.equal(j.attempts,1);assert.equal(q.paused,true);assert.equal(state.runs,1);assert.ok(state.releasedAt>=state.timedOutAt);
 assert.equal(j.report_failure.primary_code,'PCNX_TIMEOUT',JSON.stringify({failure:j.report_failure,logs}));assert.equal(j.report_failure.primary_stage,'wait_report_popup');assert.equal(j.report_failure.cleanup_code,'SIGN_IN_REQUIRED');assert.equal(j.report_failure.attempt,1);assert.equal(j.report_failure.surface.origin_class,'pcnx');assert.equal(j.report_failure.surface.route_class,'form');assert.equal(j.report_failure.surface.logout_visible,false);assert.equal(j.report_failure.surface.modal_count,1);assert.equal(j.report_failure.surface.owned_popup_count,0);
 assert.deepEqual(jobsRead(s,{ids:[id]}).jobs[0].report_failure,j.report_failure);assert.deepEqual(jobData(s,id).report_failure,j.report_failure);assert.ok(!JSON.stringify({j,logs}).includes(privateText));await q.pump();assert.equal(state.runs,1);
});

test('unresponsive diagnostic reads cannot replace timeout provenance or the cleanup sign-in pause',{timeout:60000},async t=>{
 const {q,state,logs}=await reportFixture(t,{hang:true}),j=await q.wait(q.submit(filters).id,{timeoutMs:45000});
 assert.ok(state.releasedAt-state.timedOutAt<3000);
 assert.equal(j.state,'waiting_sign_in');assert.equal(state.runs,1);assert.equal(j.report_failure.surface.read_state,'timed_out');assert.equal(j.report_failure.primary_code,'PCNX_TIMEOUT');assert.equal(j.report_failure.cleanup_code,'SIGN_IN_REQUIRED');assert.ok(!JSON.stringify({j,logs}).includes(privateText));
});

test('resuming a job replaces prior attempt diagnostics instead of attributing them to successful work',async t=>{
 const s=new Store(':memory:');let signed=false;const runner={status:async()=>({state:'ready'}),run:async()=>{if(!signed)throw Object.assign(new ReportError('SIGN_IN_REQUIRED','Synthetic sign-in',409),{report_failure:{primary_code:'PCNX_TIMEOUT',primary_stage:'wait_report_popup',cleanup_code:'SIGN_IN_REQUIRED',surface:{origin_class:'pcnx'},token:privateText}});return {synthetic:true};}},q=new Queue(s,runner,'unused');t.after(()=>{q.closing=true;s.close();});
 const id=q.submit({...filters,format:'xlsx'}).id,paused=await q.wait(id);assert.equal(paused.report_failure.attempt,1);signed=true;q.resume();const done=await q.wait(id);assert.equal(done.state,'complete');assert.equal(done.attempts,2);assert.equal(done.report_failure,undefined);assert.ok(!JSON.stringify(paused.report_failure).includes(privateText));
});

test('a filter mismatch before Process is retried within the attempt budget; one after the Process click is not',async t=>{
 const mismatch={field:'end_date',expected:'11/19/2026',observed:'10/20/2026'};
 for(const [stage,fails,state,attempts] of [['report_filters',1,'complete',2],['report_filters',2,'failed',2],['process_click',1,'failed',1],['wait_report_popup',1,'failed',1]]){
  const s=new Store(':memory:');let runs=0;
  const runner={status:async()=>({state:'ready'}),run:async()=>{if(++runs<=fails)throw Object.assign(new ReportError('FILTER_MISMATCH','Synthetic filter mismatch.',502),{report_failure:{primary_code:'FILTER_MISMATCH',primary_stage:stage,mismatch}});return {synthetic:true};}};
  const q=new Queue(s,runner,'unused');t.after(()=>{q.closing=true;s.close();});
  const j=await q.wait(q.submit({...filters,format:'xlsx'}).id);
  assert.equal(j.state,state,stage);assert.equal(j.attempts,attempts,stage);assert.equal(runs,attempts,stage);
  if(state==='failed'){assert.equal(j.code,'FILTER_MISMATCH');assert.equal(j.report_failure.primary_stage,stage);assert.deepEqual(j.report_failure.mismatch,mismatch);assert.deepEqual(jobsRead(s,{ids:[j.id]}).jobs[0].report_failure.mismatch,mismatch);}
  else assert.equal(j.report_failure,undefined);
 }
});

test('filter mismatch diagnostics keep only the two report date fields and MM/DD/YYYY values',()=>{
 const mismatch={field:'end_date',expected:'11/19/2026',observed:'10/20/2026'};
 assert.deepEqual(reportFailure({primary_code:'FILTER_MISMATCH',primary_stage:'report_filters',mismatch}).mismatch,mismatch);
 assert.equal(reportFailure({mismatch:{field:'patient',expected:'11/19/2026',observed:'10/20/2026'}}).mismatch,undefined);
 assert.equal(reportFailure({mismatch:privateText}).mismatch,undefined);
 assert.deepEqual(reportFailure({mismatch:{field:'start_date',expected:'11/19/2026',observed:privateText}}).mismatch,{field:'start_date',expected:'11/19/2026',observed:null});
});


test('the Process chain shape survives being shaped again when the job is stored', () => {
  const raw = { viewer_chain: { steps: 3, async_open: true, admission: { controls: 'surface', destined: true,
    surface: { current: false, frames: ['c4', 'clear', 'Patient text'] }, frame_urls: ['viewer', 'blank', 'https://example.invalid/x'] },
    page: { matched: 1, timed_in_window: true, start_offset_ms: 61 } } };
  const once = reportFailure(raw), twice = reportFailure(once);
  assert.deepEqual(twice.viewer_chain, once.viewer_chain);
  assert.equal(twice.viewer_chain.controls, 'surface');
  assert.deepEqual(twice.viewer_chain.surface.frames, ['c4', 'clear', 'other']);
  assert.deepEqual(twice.viewer_chain.frame_urls, ['viewer', 'blank', 'other']);
  assert.equal(twice.viewer_chain.page.start_offset_ms, 61);
});
