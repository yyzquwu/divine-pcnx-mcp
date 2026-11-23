import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {routeBillingSignIn} from './billing-auth.mjs';
import {acquireBillingPage} from './billing-session.mjs';

// Defensive verification: timers fire independently of the frozen wall clock; no browser or sockets.
const bounds=[['job',5000,30,'job_timeout'],['auth',30,5000,'timeout'],['step',20000,30000,'step_timeout'],['job-auth tie',30,30,'job_timeout'],['auth-step tie',10000,20000,'timeout'],['job-step tie',20000,10000,'job_timeout']];
for(const mode of ['acquisition','routing'])for(const [name,budget,job,reason]of bounds)for(const late of [false,true])test(`r16h ${mode} ${name}: ${late?'late':'early'} timer clock`,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-r16h-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=1000,timer,armed=0,cleared=0,launches=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',(fn,ms)=>{assert.equal(++armed,1);timer={fn,ms};return timer;});
  t.mock.method(globalThis,'clearTimeout',id=>{assert.equal(id,timer);cleared++;});
  const pending=()=>new Promise(()=>{}),p=new EventEmitter();p.isClosed=()=>false;
  const r=mode==='acquisition'?{billingStateDir:dir,billingOwnership:{kernel:{launch(){launches++;}},owner:{},valid:()=>true},localVault:pending}:{page:p,ctx:{pages:()=>[p]}};
  const op=mode==='acquisition'?acquireBillingPage(r,{bootstrapMs:budget,deadline:1000+job}):routeBillingSignIn(r,{timeout:budget,deadline:1000+job,check:pending});
  const checked=assert.rejects(op,e=>{
    assert.equal(e.code,reason==='job_timeout'?'JOB_TIME_BUDGET':'SIGN_IN_REQUIRED');assert.equal(e.authReason,reason);assert.equal(e.review_required,true);
    if(mode==='acquisition'){assert.equal(e.auth_telemetry.reason,reason);assert.equal(e.auth_telemetry.stage,'failed');}else assert.equal(r.authReason,reason);
    return true;
  });
  assert.equal(timer.ms,Math.min(budget,job,10000));
  now=late?1001+Math.max(budget,job,10000):1000+timer.ms-1;
  timer.fn();await checked;assert.equal(cleared,1);assert.equal(launches,0);
});

for(const job of [false,true])test(`r16h routing loop expiry: ${job?'job':'auth'} bound`,async t=>{
  let reads=0;t.mock.method(Date,'now',()=>++reads<=2?1000:7000);
  const p=new EventEmitter(),r={page:p,ctx:{pages:()=>[p]}};
  await assert.rejects(routeBillingSignIn(r,{timeout:job?5000:30,deadline:1000+(job?30:5000)}),e=>e.authReason===(job?'job_timeout':'timeout')&&e.code===(job?'JOB_TIME_BUDGET':'SIGN_IN_REQUIRED'));
});
test('r16h acquisition explicit expired job check',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'pcnx-r16h-'));t.after(()=>rm(dir,{recursive:true,force:true}));t.mock.method(Date,'now',()=>1000);
  const r={billingStateDir:dir,billingOwnership:{kernel:{},owner:{},valid:()=>true},localVault(){assert.fail('Expired job must not read state');}};
  await assert.rejects(acquireBillingPage(r,{deadline:999}),e=>e.code==='JOB_TIME_BUDGET'&&e.authReason==='job_timeout'&&e.auth_telemetry.reason==='job_timeout'&&e.auth_telemetry.stage==='failed'&&e.review_required);
});
