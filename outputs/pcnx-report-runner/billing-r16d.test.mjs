import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import dgram from 'node:dgram';
import {authTelemetry} from './billing-auth.mjs';
import {fixture} from './billing-fixture.mjs';
import {acquireBillingPage} from './billing-session.mjs';
import {verifyBillingWebRTC,startupDeadlineMiss} from './billing-webrtc.mjs';

for(const mode of ['negative-normal','negative-opaque','error-normal','error-opaque'])test('review composed native negative plus other-realm deadline: '+mode,async t=>{
 const create=dgram.createSocket;let reject,neg=false,closed=0;
 const udp=new EventEmitter();udp.bind=(_p,_h,cb)=>cb();udp.address=()=>({port:12345});udp.close=cb=>cb();
 dgram.createSocket=()=>udp;
 const negative=async()=>{neg=true;if(mode.startsWith('error'))throw Error('SYNTHETIC_ERROR');return false;},stall=()=>new Promise((_,j)=>{reject=j;});
 const ctx={close:async()=>{closed++;reject?.(Error('SYNTHETIC_CLOSED'));},newPage:async()=>({on:()=>{},setContent:async()=>{},locator:()=>({elementHandle:async()=>({contentFrame:async()=>({evaluate:mode.endsWith('opaque')?negative:stall})})}),evaluate:mode.endsWith('normal')?negative:stall})};
 try{await assert.rejects(verifyBillingWebRTC({newContext:async()=>ctx}),e=>{t.diagnostic(JSON.stringify({mode,negative_observed:neg,closed,retryable:startupDeadlineMiss(e)}));assert.equal(neg,true);assert.equal(startupDeadlineMiss(e),false,'observed negative must prohibit retry');return true;});}
 finally{dgram.createSocket=create;}
});

for(const [code,subtype]of [['EPERM','permission_denied'],['SYNTHETIC_SECRET','unexpected_error']])test('r16d fixed routing wrapper: '+subtype,async t=>{
 const f=await fixture(t);f.r.isAuthenticated=async()=>{throw Object.assign(Error('SYNTHETIC_SECRET'),{code});};
 await assert.rejects(acquireBillingPage(f.r),e=>{assert.equal(e.code,'BILLING_SESSION_FAILED');assert.equal(e.auth_telemetry.session_failure,subtype);assert.equal(e.auth_telemetry.failure_stage,'routing');assert.equal(JSON.stringify(e.auth_telemetry).includes('SYNTHETIC_SECRET'),false);return true;});await f.clean();
});
test('r16d failure diagnostics reject hostile values',()=>{
 for(const v of ['SYNTHETIC_SECRET',{},true,1,null]){const out=authTelemetry({session_failure:v,failure_stage:v});assert.equal('session_failure' in out,false);assert.equal('failure_stage' in out,false);}
});
