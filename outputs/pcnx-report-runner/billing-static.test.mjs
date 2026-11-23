// Socket-free regressions. Native proxy/wire validation is separately required before release.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp,copyFile,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';
import {billingStatic,verifyBillingStatic,BILLING_JQUERY_URL as jq,BILLING_FONT_URL as font,BILLING_JQUERY_SHA256 as sha,BILLING_JQUERY_SRI as sri} from './billing-static.mjs';
import {installCredentialGuard} from './billing-credential-guard.mjs';
import {BILLING_MONITOR_URLS as monitoring,BILLING_MONITOR_EMPTY_NAMESPACE} from './billing-static.mjs';
const origin='https://lasapcpcnx.netsmartcloud.com',asset=readFileSync(new URL('./billing-jquery-3.5.0.min.js',import.meta.url));
function fixture(){
  let handler,blocked;const ctx={on(){},exposeBinding:async(_n,fn)=>{blocked=fn;},addInitScript:async()=>{},route:async(_p,fn)=>{handler=fn;},cookies:async()=>[],pages:()=>[]};
  const page={context:()=>ctx,isClosed:()=>false,mainFrame:()=>frame};
  const frame={page:()=>page,url:()=>origin+'/#/home',isDetached:()=>false,parentFrame:()=>null};
  const request=(v={})=>({method:()=>v.method??'GET',url:()=>v.url??jq,resourceType:()=>v.type??'script',frame:()=>v.frame??frame,allHeaders:v.allHeaders??(async()=>v.headers??{accept:'*/*'}),postData:()=>v.body??'',headers:()=>v.headers??{accept:'*/*'}});
  const invoke=async v=>{const calls=[],req=request(v);await handler({request:()=>req,abort:async code=>calls.push(['abort',code]),fallback:async()=>calls.push(['fallback']),fulfill:async response=>calls.push(['fulfill',response])});return calls;};
  return {ctx,page,frame,request,invoke,block:()=>blocked()};
}
test('billing static: shipped jQuery bytes match public HTML SRI and preserve vendor notice',()=>{
  verifyBillingStatic(asset);assert.equal(asset.length,89493);assert.equal(createHash('sha256').update(asset).digest('hex'),sha);
  assert.equal('sha256-'+createHash('sha256').update(asset).digest('base64'),sri);
  assert.match(asset.toString('utf8',0,100),/^\/\*! jQuery v3\.5\.0 \| \(c\) JS Foundation and other contributors \| jquery\.org\/license \*\//);
});
test('billing static: corrupt, truncated and wrong-type assets fail closed',()=>{
  const changed=Buffer.from(asset);changed[100]^=1;
  for(const bytes of [changed,asset.subarray(1),Buffer.concat([asset,Buffer.from('\n')]),asset.toString()])assert.throws(()=>verifyBillingStatic(bytes),/BILLING_STATIC_ASSET_INVALID/);
});
test('billing static: a corrupt packaged asset prevents credential guard installation',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'billing-static-corrupt-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const file of ['billing-static.mjs','billing-credential-guard.mjs'])await copyFile(new URL('./'+file,import.meta.url),path.join(dir,file));
  const changed=Buffer.from(asset);changed[100]^=1;await writeFile(path.join(dir,'billing-jquery-3.5.0.min.js'),changed);
  const {installCredentialGuard:install}=await import(pathToFileURL(path.join(dir,'billing-credential-guard.mjs')).href);
  let installed=false;const ctx={on(){installed=true;},route:async()=>{installed=true;}};
  await assert.rejects(install(ctx,()=>assert.fail('no page/request exists')),/BILLING_STATIC_ASSET_INVALID/);assert.equal(installed,false);
});
test('billing static: exact owned script receives isolated copies of pinned bytes',()=>{
  const f=fixture(),local=billingStatic(f.ctx),first=local(f.request());
  assert.deepEqual(first.body,asset);assert.equal(first.status,200);assert.equal(first.contentType,'application/javascript; charset=utf-8');
  assert.deepEqual(first.headers,{'access-control-allow-origin':origin,'cache-control':'no-store','x-content-type-options':'nosniff'});
  first.body[0]^=1;assert.deepEqual(local(f.request()).body,asset);
});
test('billing static: only the exact Roboto stylesheet receives fixed empty CSS',()=>{
  const f=fixture(),r=billingStatic(f.ctx)(f.request({url:font,type:'stylesheet'}));
  assert.equal(r.body,'');assert.equal(r.status,200);assert.equal(r.contentType,'text/css; charset=utf-8');
  assert.deepEqual(r.headers,{'access-control-allow-origin':origin,'cache-control':'no-store','x-content-type-options':'nosniff'});
});
test('billing static: URL near misses never receive local bytes',()=>{
  const f=fixture(),local=billingStatic(f.ctx);
  for(const url of [jq+'?x=1',jq+'#x',jq.replace('https:','http:'),jq.replace('code.jquery.com','code.jquery.com.evil.invalid'),jq.replace('code.jquery.com','u:p@code.jquery.com'),jq.replace('.com/','.com:444/'),jq.replace('/jquery','/%6aquery'),jq.replace('3.5.0','3.5.1'),font+'&display=swap',font.replace('400,500','500,400'),font.replace('Roboto','roboto'),font.replace('fonts.googleapis.com','fonts.gstatic.com')])assert.equal(local(f.request({url,type:url.includes('fonts.')?'stylesheet':'script'})),null,url);
});
test('billing static: methods and resource types are exact',()=>{
  const f=fixture(),local=billingStatic(f.ctx);
  for(const method of ['HEAD','POST','PUT','OPTIONS'])assert.equal(local(f.request({method})),null);
  for(const type of ['fetch','xhr','document','stylesheet','image','other'])assert.equal(local(f.request({type})),null);
  for(const type of ['script','fetch','document'])assert.equal(local(f.request({url:font,type})),null);
});
test('billing static: foreign context, frame ancestry, worker and detached owners fall through',()=>{
  const f=fixture(),local=billingStatic(f.ctx),base=f.frame;
  for(const frame of [{...base,url:()=> 'https://foreign.invalid/'},{...base,isDetached:()=>true},{...base,page:()=>({...f.page,context:()=>({})})},{...base,page:()=>({...f.page,isClosed:()=>true})},{...base,parentFrame:()=>({...base,url:()=> 'https://foreign.invalid/'})},{...base,url:()=> 'about:srcdoc'}])assert.equal(local(f.request({frame})),null);
  assert.equal(local({...f.request(),frame:()=>{throw Error('worker');}}),null);
});
test('billing static: same-context PCNX ancestry permits its exact subresource',()=>{
  const f=fixture(),child={...f.frame,parentFrame:()=>f.frame};
  assert.deepEqual(billingStatic(f.ctx)(f.request({frame:child})).body,asset);
});
test('billing static: credential guard validates before fulfillment and preserves unmatched fallback',async()=>{
  const f=fixture(),failures=[];await installCredentialGuard(f.ctx,r=>failures.push(r));
  assert.equal((await f.invoke({}))[0][0],'fulfill');
  assert.deepEqual(await f.invoke({url:jq+'?version=1'}),[['fallback']]);
  assert.deepEqual(failures,[]);
  assert.deepEqual(await f.invoke({headers:{accept:'*/*',authorization:'Bearer SYNTHETIC'}}),[['abort','blockedbyclient']]);
  assert.deepEqual(await f.invoke({} ),[['abort','blockedbyclient']]);
  assert.deepEqual(failures,['credential_request','credential_request']);
});
test('billing static: method, body, cookie and credential-query violations never fulfill',async()=>{
  for(const request of [{method:'POST'},{body:'SYNTHETIC'},{headers:{accept:'*/*',cookie:'password=SYNTHETIC'}},{url:jq+'?password=SYNTHETIC'},{headers:{accept:'SYNTHETIC'}}]){
    const f=fixture(),failures=[];await installCredentialGuard(f.ctx,r=>failures.push(r));
    assert.equal((await f.invoke(request))[0][0],'abort');assert.equal(failures.length,1);
  }
});
test('billing static: concurrent credential latch wins after asynchronous header validation',async()=>{
  const f=fixture(),failures=[];await installCredentialGuard(f.ctx,r=>failures.push(r));
  let release,entered;const waiting=new Promise(r=>{entered=r;});
  const pending=f.invoke({allHeaders:()=>{entered();return new Promise(r=>{release=r;});}});
  await waiting;f.block();release({accept:'*/*'});
  assert.deepEqual(await pending,[['abort','blockedbyclient']]);assert.deepEqual(failures,['credential_submission','credential_request']);
});
test('billing static: EXPORT exact URLs use original fallback, never local fulfillment',async()=>{
  const f=fixture(),failures=[],guard=await installCredentialGuard(f.ctx,r=>failures.push(r));assert.equal(await guard.endAuth(),true);
  assert.deepEqual(await f.invoke({}),[['fallback']]);assert.deepEqual(await f.invoke({url:font,type:'stylesheet'}),[['fallback']]);assert.deepEqual(failures,[]);
});
test('billing static: nine exact monitoring scripts expose only an inert empty namespace',()=>{
  const f=fixture(),local=billingStatic(f.ctx),realm=vm.createContext({});
  assert.deepEqual(monitoring,['observer','boomerang','guardiant','rt','navtiming','errors','auto-xhr','spa','history'].map(n=>origin+'/assets/js/vendor/'+n+'.js'));
  assert.equal(Object.isFrozen(monitoring),true);
  for(const url of monitoring){const r=local(f.request({url}));assert.equal(r.status,200);assert.equal(r.contentType,'application/javascript; charset=utf-8');assert.equal(r.body,url.endsWith('/boomerang.js')?BILLING_MONITOR_EMPTY_NAMESPACE:'');vm.runInContext(r.body,realm);}
  assert.equal(vm.runInContext('Object.keys(BOOMR).length',realm),0);assert.equal(vm.runInContext('Object.isFrozen(BOOMR)',realm),true);
  assert.deepEqual(Object.keys(realm),['BOOMR']);
});
test('billing static: monitoring near misses and non-script methods fall through',()=>{
  const f=fixture(),local=billingStatic(f.ctx);
  for(const url of monitoring){
    for(const changed of [url+'?v=1',url+'#x',url.replace('https:','http:'),url.replace('/assets/','/ASSETS/'),url.replace('/vendor/','/vendor/%2e/'),url.replace('.js','.JS'),url.replace('netsmartcloud.com','netsmartcloud.com.evil.invalid'),url.replace('https://','https://u:p@'),url.replace('.com/','.com:444/')])assert.equal(local(f.request({url:changed})),null);
    for(const method of ['HEAD','POST','PUT','OPTIONS'])assert.equal(local(f.request({url,method})),null);
    for(const type of ['document','fetch','xhr','stylesheet','worker','other'])assert.equal(local(f.request({url,type})),null);
  }
});
test('billing static: monitoring requires the same owned PCNX frame ancestry',()=>{
  const f=fixture(),local=billingStatic(f.ctx);
  for(const url of monitoring)for(const frame of [{...f.frame,url:()=> 'https://foreign.invalid/'},{...f.frame,isDetached:()=>true},{...f.frame,page:()=>({...f.page,context:()=>({})})},{...f.frame,parentFrame:()=>({...f.frame,url:()=> 'https://foreign.invalid/'})}])assert.equal(local(f.request({url,frame})),null);
});
test('billing static: monitoring never precedes credential header body or cookie refusal',async()=>{
  for(const url of monitoring)for(const request of [{headers:{accept:'*/*',authorization:'SYNTHETIC'}},{body:'SYNTHETIC'},{headers:{accept:'*/*',cookie:'password=SYNTHETIC'}}]){const f=fixture(),failures=[];await installCredentialGuard(f.ctx,r=>failures.push(r));assert.deepEqual(await f.invoke({url,...request}),[['abort','blockedbyclient']]);assert.equal(failures.length,1);}
});
test('billing static: a concurrent latch defeats every monitoring response',async()=>{
  for(const url of monitoring){const f=fixture();await installCredentialGuard(f.ctx,()=>{});let release,entered;const waiting=new Promise(r=>{entered=r;});const pending=f.invoke({url,allHeaders:()=>{entered();return new Promise(r=>{release=r;});}});await waiting;f.block();release({accept:'*/*'});assert.deepEqual(await pending,[['abort','blockedbyclient']]);}
});
test('billing static: all monitoring URLs retain EXPORT fallback',async()=>{
  const f=fixture(),failures=[],guard=await installCredentialGuard(f.ctx,r=>failures.push(r));assert.equal(await guard.endAuth(),true);
  for(const url of monitoring)assert.deepEqual(await f.invoke({url}),[['fallback']]);assert.deepEqual(failures,[]);
});
