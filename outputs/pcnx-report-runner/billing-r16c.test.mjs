import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import dgram from 'node:dgram';
import {verifyBillingWebRTC,startupDeadlineMiss,STARTUP_VERIFY_MS} from './billing-webrtc.mjs';
import {authTelemetry} from './billing-auth.mjs';

test('r16f removed retry telemetry is never projected',()=>{
  for(const v of [0,1,2,-1,'1','SYNTHETIC',Infinity])assert.equal('startup_retries' in authTelemetry({startup_retries:v}),false);
  assert.equal(startupDeadlineMiss({code:'EGRESS_DENIED',egressFailure:'policy_unverified',message:'TimeoutError'}),false);
});

// Fake only the transport to exercise the five-second timer and late delivery/error
// ordering deterministically. Native controls separately exercise actual UDP containment.
for(const mode of ['zero','late-bytes','socket-error','negative-result','late-context','late-context-close-error','udp-close-error'])test('r16c deadline classification: '+mode,async()=>{
  const create=dgram.createSocket,at=Date.now();let reject,closed=0,created=0,ctx;
  const udp=new EventEmitter();udp.bind=(_p,_h,cb)=>cb();udp.address=()=>({port:12345});udp.close=cb=>{if(mode==='udp-close-error')throw Error('SYNTHETIC_CLOSE_FAILED');if(mode==='late-bytes')udp.emit('message',Buffer.alloc(1));if(mode==='socket-error')udp.emit('error',Error('SYNTHETIC'));cb();};
  dgram.createSocket=()=>udp;
  ctx={close:async()=>{closed++;if(mode==='late-context-close-error'&&closed===1)throw Error('SYNTHETIC_CLOSE_FAILED');reject?.(Error('SYNTHETIC_CLOSED'));},newPage:async()=>{
    created++;return {on:()=>{},setContent:()=>mode==='negative-result'?Promise.resolve():new Promise((_,j)=>{reject=j;}),locator:()=>({elementHandle:async()=>({contentFrame:async()=>({evaluate:async()=>false})})}),evaluate:async()=>false};
  }};
  try{await assert.rejects(verifyBillingWebRTC({newContext:async()=>{if(mode.startsWith('late-context'))await new Promise(r=>setTimeout(r,STARTUP_VERIFY_MS+100));return ctx;}}),e=>e.code==='EGRESS_DENIED'&&startupDeadlineMiss(e)===false);assert.ok(closed);if(mode!=='negative-result')assert.ok(Date.now()-at>=4900);if(mode.startsWith('late-context'))assert.equal(created,0);}
  finally{dgram.createSocket=create;}
});
