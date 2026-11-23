import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import vm from 'node:vm';
import {BillingLifetime} from './billing-lifetime.mjs';
import {routeBillingSignIn} from './billing-auth.mjs';

const win=process.platform==='win32';
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'billing-journal-'));
 const opts={owner:{instance:'synthetic'},valid:()=>true,kernel:{}};
 const life=new BillingLifetime(dir,opts);life.save();
 const old=fs.readFileSync(life.file,'utf8'),rename=fs.renameSync,write=fs.writeFileSync;
 let attempts=0,writes=0,fail=()=>false;
 fs.renameSync=(src,dst)=>{
  if(dst===life.file){attempts++;assert.equal(src,life.file+'.tmp');if(fail(attempts)){
   assert.equal(fs.readFileSync(life.file,'utf8'),old,'prior journal must remain authoritative');
   throw Object.assign(Error('SYNTHETIC_LOCK'),{code:fail.code});
  }}
  return rename(src,dst);
 };
 fs.writeFileSync=(p,...args)=>{if(p===life.file+'.tmp')writes++;return write(p,...args);};
 syncBuiltinESMExports();
 t.after(()=>{fs.renameSync=rename;fs.writeFileSync=write;syncBuiltinESMExports();fs.rmSync(dir,{recursive:true,force:true});});
 return {life,opts,old,rename,write,fail(fn,code){fail=fn;fail.code=code;},get attempts(){return attempts;},get writes(){return writes;}};
}
function router(f){
 let ready=false,clicks=0;
 const page=new EventEmitter();page.isClosed=()=>false;
 page.evaluate=async(_fn,args)=>{
  if(args.action){if(Date.now()>=args.deadline)return {outcome:'stopped'};assert.equal(JSON.parse(fs.readFileSync(f.life.file,'utf8')).signinHold,1);clicks++;ready=true;return {outcome:'clicked'};}
  return {route:ready?'pcnx_home':'pcnx_locked',locked:!ready,enterprise:!ready,reason:null};
 };
 return {r:{page,ctx:{pages:()=>[page]},isAuthenticated:async()=>ready},get clicks(){return clicks;}};
}

for(const code of ['EPERM','EACCES','EBUSY'])test('journal transient atomic rename '+code,async t=>{
 const f=fixture(t),r=router(f);f.fail(n=>n===1,code);
 const run=()=>routeBillingSignIn(r.r,{beforeEnterprise:()=>f.life.signin()});
 if(!win){await assert.rejects(run(),{code});assert.equal(r.clicks,0);return;}
 await run();assert.equal(r.clicks,1);assert.equal(r.r.authRoutingReady,true);
 assert.equal(f.attempts,2);assert.equal(f.writes,1);
 const saved=JSON.parse(fs.readFileSync(f.life.file,'utf8'));assert.equal(saved.signinHold,1);assert.equal(saved.signins.length,1);
});

test('journal persistent rename refusal holds before routing and preserves prior bytes',async t=>{
 const f=fixture(t),r=router(f);f.fail(()=>true,'EPERM');const at=performance.now();
 await assert.rejects(routeBillingSignIn(r.r,{beforeEnterprise:()=>f.life.signin()}),{code:'EPERM'});
 assert.equal(r.clicks,0);assert.equal(r.r.authRoutingReady,false);assert.equal(f.writes,1);
 assert.ok(f.attempts<=26);assert.ok(performance.now()-at<1500,'journal retry must remain bounded');
 assert.equal(fs.readFileSync(f.life.file,'utf8'),f.old);assert.equal(new BillingLifetime(path.dirname(f.life.file),f.opts).state.signins.length,0);
});

test('journal nontransient rename failure is not retried',async t=>{
 const f=fixture(t),r=router(f);f.fail(()=>true,'EIO');
 await assert.rejects(routeBillingSignIn(r.r,{beforeEnterprise:()=>f.life.signin()}),{code:'EIO'});
 assert.equal(f.attempts,1);assert.equal(r.clicks,0);assert.equal(fs.readFileSync(f.life.file,'utf8'),f.old);
});

test('journal temporary write failure never reaches rename or routing',async t=>{
 const f=fixture(t),r=router(f);
 fs.writeFileSync=(p,...args)=>{if(p===f.life.file+'.tmp')throw Object.assign(Error('SYNTHETIC_WRITE'),{code:'EACCES'});return f.write(p,...args);};syncBuiltinESMExports();
 await assert.rejects(routeBillingSignIn(r.r,{beforeEnterprise:()=>f.life.signin()}),{code:'EACCES'});
 assert.equal(f.attempts,0);assert.equal(r.clicks,0);assert.equal(fs.readFileSync(f.life.file,'utf8'),f.old);
});

test('journal retry cannot route after the authentication deadline',async t=>{
 const f=fixture(t),r=router(f);f.fail(n=>n<4,'EPERM');
 const run=()=>routeBillingSignIn(r.r,{timeout:25,beforeEnterprise:()=>f.life.signin()});
 if(!win){await assert.rejects(run(),{code:'EPERM'});return;}
 await run();assert.equal(r.clicks,0);assert.equal(r.r.authRoutingReady,false);assert.equal(r.r.authReason,'stopped');
 assert.equal(JSON.parse(fs.readFileSync(f.life.file,'utf8')).signinHold,1);
});

test('journal transient replacement preserves quota exactly across restart',t=>{
 const f=fixture(t);f.fail(n=>n===1,'EPERM');
 if(!win){assert.throws(()=>f.life.signin(),{code:'EPERM'});return;}
 for(let i=0;i<3;i++)assert.equal(f.life.signin(),true);
 assert.equal(f.life.signin(),false);assert.equal(f.attempts,4);assert.equal(f.writes,3);
 const next=new BillingLifetime(path.dirname(f.life.file),f.opts);assert.equal(next.state.signins.length,3);assert.equal(next.state.signinHold,3);assert.equal(next.signin(),false);
});

test('journal owner publication retries storage without launching a browser',t=>{
 const f=fixture(t);f.fail(n=>n===1,'EPERM');
 if(!win){assert.throws(()=>f.life.begin('synthetic'),{code:'EPERM'});return;}
 const row=f.life.begin('synthetic'),saved=JSON.parse(fs.readFileSync(f.life.file,'utf8'));
 assert.equal(f.attempts,2);assert.equal(f.writes,1);assert.equal(saved.owners.length,1);assert.equal(saved.owners[0].marker,row.marker);assert.equal(saved.launches.length,1);
});

for(const kind of ['CSS dialog','native prompt'])test('journal delay rechecks '+kind+' before routing',async t=>{
 const f=fixture(t),r=router(f);let review=false;
 f.fail(n=>{review=true;return n===1;},'EPERM');
 await assert.rejects(routeBillingSignIn(r.r,{check:()=>{if(review)throw Object.assign(Error('SYNTHETIC_REVIEW'),{code:'REPORT_DATE_REVIEW_REQUIRED',authReason:kind==='native prompt'?'native_prompt':'home_review'});},beforeEnterprise:()=>f.life.signin()}),{code:win?'REPORT_DATE_REVIEW_REQUIRED':'EPERM'});
 assert.equal(r.clicks,0);assert.equal(r.r.authRoutingReady,false);
});

test('atomic routing rejects late visible dialogs, Process forms and Discard controls',async()=>{
 for(const marker of ['[role="dialog"]','[role="alertdialog"]','dialog[open]','.p-dialog','.p-dialog-mask','.p-confirm-dialog','.modal.show','[id^="nxSubmitButton_"]','Discard','hidden dialog[open]']){
  let late=false,clicks=0;
  const el={isConnected:true,getClientRects:()=>[{}],getAttribute:()=>null};
  const reviewEl=marker==='hidden dialog[open]'?{...el,getClientRects:()=>[]}:el;
  const btn={...el,innerText:'Login with Enterprise Credentials',click:()=>clicks++},heading={...el,innerText:'Locked'};
  const document={body:{innerText:'Locked'},querySelector:s=>s==='dialog[open]'&&late&&marker.endsWith('dialog[open]')?reviewEl:null,querySelectorAll:s=>s==='button,[role="button"]'?[btn,...(late&&marker==='Discard'?[{...el,innerText:'Discard'}]:[])]:s==='h1,h2,h3,h4,h5,h6,[role="heading"]'?[heading]:late&&marker!=='Discard'&&s.includes(marker)?[reviewEl]:[]};
  const realm=vm.createContext({document,location:{origin:'https://lasapcpcnx.netsmartcloud.com',hash:'#/home'},Date,getComputedStyle:()=>({visibility:'visible'}),__pcnxBilling:{valid:()=>true}});
  const page=new EventEmitter();page.isClosed=()=>false;page.evaluate=async(fn,args)=>{late||=!!args.action;realm.args=args;return vm.runInContext('('+fn.toString()+')(args)',realm);};
  const r={page,ctx:{pages:()=>[page]},isAuthenticated:async()=>false};
  let error;try{await routeBillingSignIn(r,{timeout:300,beforeEnterprise:()=>true});}catch(e){error=e;}
  assert.equal(clicks,0,marker);assert.equal(error,undefined,marker);assert.equal(r.authReason,'home_review',marker);assert.equal(r.authRoutingReady,false,marker);
 }
});
