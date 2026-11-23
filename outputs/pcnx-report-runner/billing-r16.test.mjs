import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {startEgress,egressDestination,egressDetails,egressError,EGRESS_HOSTS} from './billing-egress.mjs';
import {authTelemetry} from './billing-auth.mjs';

test('r16 destination classification is fixed and does not widen either allowlist',()=>{
  const cases={
    'android.clients.google.com':'google_service','mtalk.google.com':'google_service','www.gstatic.com':'google_service',
    'aadcdn.msauth.net':'microsoft_static_cdn','aadcdn.msftauth.net':'microsoft_static_cdn','logincdn.msauth.net':'microsoft_static_cdn','logincdn.msftauth.net':'microsoft_static_cdn',
    'login.microsoftonline.com':'microsoft_other','unknown.msauth.net':'microsoft_other','assets.netsmartcloud.com':'netsmart_other_subdomain',
    'lasapcpcnx.netsmartcloud.com':'application_host','127.0.0.1':'ip_literal','[::1]':'ip_literal','2130706433':'ip_literal',
    'user@google.com':'invalid_authority','google.com.':'invalid_authority','':'invalid_authority',
    'evilgoogle.com':'other','google.com.evil.example':'other','evilnetsmartcloud.com':'other','aadcdn.msauth.net.evil.example':'other'
  };
  for(const [host,expected]of Object.entries(cases))assert.equal(egressDestination(host),expected,host);
  assert.deepEqual(EGRESS_HOSTS.SIGN_IN,['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com','auth.netsmartcloud.com','login.microsoftonline.com','lasapcwebnow.netsmartcloud.com']);
  assert.deepEqual(EGRESS_HOSTS.EXPORT,EGRESS_HOSTS.SIGN_IN.slice(0,2));
});

test('r16 diagnostic projection rejects poisoned keys, values and legacy raw fields',()=>{
  const secret='SYNTHETIC_SECRET',key='startup.browser_startup.google_service';
  const value={denied_hosts:[secret],egress_failure:secret,egress_denial_details:{[secret]:1,[key]:999999,'sign_in.page_correlated.microsoft_static_cdn':2,'export.unattributed.other':-1,'startup.unattributed.other':1.5,'startup.browser_startup.other':secret}};
  const expected={[key]:255,'sign_in.page_correlated.microsoft_static_cdn':2};
  assert.deepEqual(egressDetails(value.egress_denial_details),expected);
  assert.deepEqual(authTelemetry(value),{egress_denial_details:expected,events:[]});
  for(const kind of ['policy_unverified','destination_refused','proxy_error'])assert.equal(authTelemetry({egress_failure:kind}).egress_failure,kind);
  assert.match(egressError().message,/policy could not be verified/);
  assert.match(egressError('destination_refused').message,/connection was refused/);
  assert.match(egressError('proxy_error').message,/proxy failed/);
});

for(const stage of ['startup','sign_in','export'])for(const correlated of [false,true])test(`r16 proxy refuses before resolve with ${stage} / page correlation ${correlated}`,async()=>{
  const denied=[],p=await startEgress({resolve:()=>assert.fail('DENIED_DESTINATION_RESOLVED'),onDeny:(category,detail)=>denied.push({category,detail})});
  try{
    if(stage!=='startup')p.sessionPhase();if(stage==='export')p.exportPhase();
    if(correlated)p.notePageRequest('https://aadcdn.msauth.net/synthetic?secret=SYNTHETIC_SECRET');
    const socket=net.connect(+new URL(p.url).port,'127.0.0.1');socket.on('error',()=>{});
    const reply=new Promise(r=>socket.once('data',b=>r(b.toString())));
    socket.write('CONNECT aadcdn.msauth.net:443 HTTP/1.1\r\nHost: synthetic\r\n\r\n');
    assert.match(await reply,/403/);socket.destroy();
    assert.deepEqual(denied,[{category:'non_allowlisted',detail:{phase:stage,source:stage==='startup'?'browser_startup':correlated?'page_correlated':'unattributed',destination:'microsoft_static_cdn'}}]);
    assert.throws(()=>p.exportPhase(),{code:'EGRESS_DENIED'});
  }finally{await p.close();}
});

test('r16 page correlation is bounded and is cleared at export',async()=>{
  for(const mode of ['evict','phase','expired']){
    const denied=[],p=await startEgress({onDeny:(_,d)=>denied.push(d),resolve:()=>assert.fail('RESOLVED')});
    try{
      p.sessionPhase();p.notePageRequest('https://blocked.example/secret');
      if(mode==='evict')for(let i=0;i<128;i++)p.notePageRequest(`https://synthetic${i}.example/`);
      else if(mode==='phase')p.exportPhase();
      else {const now=Date.now;try{Date.now=()=>now()-5001;p.notePageRequest('https://blocked.example/old');}finally{Date.now=now;}}
      const s=net.connect(+new URL(p.url).port,'127.0.0.1');s.on('error',()=>{});const reply=new Promise(r=>s.once('data',r));s.write('CONNECT blocked.example:443 HTTP/1.1\r\n\r\n');await reply;s.destroy();
      assert.equal(denied[0].source,'unattributed');
    }finally{await p.close();}
  }
});
