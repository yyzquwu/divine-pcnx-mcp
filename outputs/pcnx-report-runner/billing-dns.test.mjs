import test from 'node:test';
import assert from 'node:assert/strict';
import {BILLING_LOCAL_STATE,billingResolverFlag,verifyBillingResolver,verifyBillingLocalState,verifyBillingDNS} from './billing-dns.mjs';

test('DNS Local State requires explicit off and an empty template',()=>{
  verifyBillingLocalState(BILLING_LOCAL_STATE);
  for(const state of [null,{}, {dns_over_https:{}}, {dns_over_https:{mode:'off'}}, {dns_over_https:{mode:'off',templates:'https://127.0.0.1/dns-query'}}, ...['automatic','secure','OFF','',null].map(mode=>({dns_over_https:{mode,templates:''}}))])assert.throws(()=>verifyBillingLocalState(state),{code:'EGRESS_DENIED'});
});
test('DNS resolver rules bind exactly one flag to the owned proxy socket',()=>{
  const url='http://127.0.0.1:54321',flag=billingResolverFlag(url);
  verifyBillingResolver([flag],url);
  for(const args of [[],null,[flag,flag],[flag,'--host-resolver-rules'],['--host-resolver-rules=MAP * ~NOTFOUND'],[flag.replace('54321','54322')],[flag.replace('MAP *','MAP blocked.example 127.0.0.1, MAP *')],[flag+', EXCLUDE localhost'],[flag+', EXCLUDE 127.0.0.1'],['--host-resolver-rules=EXCLUDE *, MAP * ~NOTFOUND']])assert.throws(()=>verifyBillingResolver(args,url),{code:'EGRESS_DENIED'});
  for(const url of ['http://localhost:54321','https://127.0.0.1:54321','http://127.0.0.1','http://u:p@127.0.0.1:54321','http://127.0.0.1:54321/path'])assert.throws(()=>billingResolverFlag(url));
});
test('DNS effective configuration check requires a strict affirmative read and closes its page',async()=>{
  for(const result of [true,false,null,undefined,{},'off']){
    let closed=0,navigated=0;
    const browser={contexts:()=>[{newPage:async()=>({goto:async(url,options)=>{assert.equal(url,'chrome://settings/security');assert.equal(options.timeout,15000);navigated++;},evaluate:async()=>result,close:async()=>{closed++;}})}]};
    if(result===true)await verifyBillingDNS(browser);else await assert.rejects(verifyBillingDNS(browser),{code:'EGRESS_DENIED'});
    assert.equal(navigated,1);assert.equal(closed,1);
  }
});
test('DNS effective configuration read failure is terminal and closes its page',async()=>{
  let closed=0;
  const browser={contexts:()=>[{newPage:async()=>({goto:async()=>{},evaluate:async()=>{throw Error('unavailable');},close:async()=>{closed++;}})}]};
  await assert.rejects(verifyBillingDNS(browser),{code:'EGRESS_DENIED'});assert.equal(closed,1);
});
test('DNS deadline closes a late page without navigating or retrying',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let resolve,created=0,closed=0,navigated=0;
  const browser={contexts:()=>[{newPage:()=>{created++;return new Promise(r=>{resolve=r;});}}]};
  const result=assert.rejects(verifyBillingDNS(browser),{code:'EGRESS_DENIED'});
  t.mock.timers.tick(15000);await result;
  resolve({goto:async()=>{navigated++;},close:async()=>{closed++;}});
  await Promise.resolve();await Promise.resolve();assert.equal(created,1);assert.equal(closed,1);assert.equal(navigated,0);
});
