import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {startEgress,deniedNetsmartHost,EGRESS_HOSTS} from './billing-egress.mjs';
import {authTelemetry} from './billing-auth.mjs';

const host='synthetic-missing.netsmartcloud.com';
const webnow='lasapcwebnow.netsmartcloud.com',payload='SYNTHETIC_WEBNOW_WIRE';
async function bounded(p){let timer;try{return await Promise.race([p,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('SYNTHETIC_WIRE_TIMEOUT')),3000))]);}finally{clearTimeout(timer);}}
async function webnowProxy(){
 const sockets=new Set(),resolved=[],denied=[],wire=[];let delivered,accepts=0;
 const received=new Promise(r=>delivered=r),server=net.createServer(s=>{accepts++;sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));s.on('data',b=>{wire.push(b);if(Buffer.concat(wire).length>=payload.length)delivered();});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const proxy=await startEgress({diagnoseNetsmartHost:true,onDeny:(category,detail)=>denied.push({category,detail}),resolve:h=>{resolved.push(h);return {host:'127.0.0.1',port:server.address().port};}});proxy.sessionPhase();
 return {proxy,resolved,denied,wire,received,accepts:()=>accepts,async open(h){
  const socket=net.connect(+new URL(proxy.url).port,'127.0.0.1');socket.on('error',()=>{});
  const reply=await new Promise((resolve,reject)=>{socket.setTimeout(3000,()=>{socket.destroy();reject(Error('SYNTHETIC_TUNNEL_TIMEOUT'));});socket.once('error',reject);socket.once('data',b=>{socket.setTimeout(0);resolve(b.toString());});socket.write(`CONNECT ${h}:443 HTTP/1.1\r\nHost: synthetic\r\n\r\n`);});
  return {socket,reply};
 },async close(){await proxy.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}};
}

test('webnow exact observed host delivers through SIGN_IN loopback proxy only',async()=>{
 const f=await webnowProxy();try{
  const {socket,reply}=await f.open(webnow);assert.match(reply,/^HTTP\/1\.1 200 /);socket.write(payload);await bounded(f.received);
  assert.deepEqual(f.resolved,[webnow]);assert.equal(f.accepts(),1);assert.equal(Buffer.concat(f.wire).toString(),payload);assert.deepEqual(f.denied,[]);
  assert.deepEqual(EGRESS_HOSTS.EXPORT,['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com']);
 }finally{await f.close();}
});

test('webnow sibling refusal retains first diagnostic and denies allowed-host cascades',async()=>{
 const f=await webnowProxy(),sibling='lasapcwebnow2.netsmartcloud.com';try{
  for(const h of [sibling,webnow,'lasapcpcnx.netsmartcloud.com']){const {socket,reply}=await f.open(h);assert.match(reply,/^HTTP\/1\.1 403 /);socket.destroy();}
  assert.deepEqual(f.resolved,[]);assert.equal(f.accepts(),0);assert.equal(f.wire.length,0);
  assert.deepEqual(f.denied.map(r=>r.category),['non_allowlisted','policy_host_refused','policy_host_refused']);
  assert.deepEqual(f.denied.map(r=>r.detail.denied_netsmart_host),[sibling,undefined,undefined]);
  assert.deepEqual(f.denied.map(r=>r.detail.destination),['netsmart_other_subdomain','netsmart_other_subdomain','application_host']);
  assert.ok(f.denied.every(r=>r.detail.phase==='sign_in'&&r.detail.source==='unattributed'));assert.throws(()=>f.proxy.exportPhase(),{code:'EGRESS_DENIED'});
 }finally{await f.close();}
});

test('webnow EXPORT closes sign-in tunnel and refuses reconnect before resolution',async()=>{
 const f=await webnowProxy();try{
  const first=await f.open(webnow);assert.match(first.reply,/^HTTP\/1\.1 200 /);first.socket.write(payload);await bounded(f.received);
  const closed=new Promise(r=>first.socket.once('close',r));f.proxy.exportPhase();await bounded(closed);
  const next=await f.open(webnow);assert.match(next.reply,/^HTTP\/1\.1 403 /);next.socket.destroy();
  assert.deepEqual(f.resolved,[webnow]);assert.equal(f.accepts(),1);assert.equal(Buffer.concat(f.wire).toString(),payload);
  assert.deepEqual(f.denied,[{category:'sign_in_host_in_export',detail:{phase:'export',source:'unattributed',destination:'netsmart_other_subdomain'}}]);
  assert.deepEqual(EGRESS_HOSTS.EXPORT,['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com']);
 }finally{await f.close();}
});
const invalid=['example.com','netsmartcloud.com','a.b.netsmartcloud.com','a.netsmartcloud.com.example','%61.netsmartcloud.com','xn--e1afmkfd.netsmartcloud.com','a%2eb.netsmartcloud.com','127.0.0.1','[::1]','2130706433','a'.repeat(64)+'.netsmartcloud.com','a'.repeat(300)+'.netsmartcloud.com','a.netsmartcloud.com.','A.netsmartcloud.com','-a.netsmartcloud.com','a-.netsmartcloud.com','a_n.netsmartcloud.com','a.netsmartcloud.com/path?SECRET','https://a.netsmartcloud.com','user@a.netsmartcloud.com','a.netsmartcloud.com\n',null,{},['a.netsmartcloud.com']];
const connect=async(p,authority,method='CONNECT')=>{
  const s=net.connect(+new URL(p.url).port,'127.0.0.1');
  try{return await new Promise((resolve,reject)=>{s.setTimeout(3000,()=>reject(Error('SYNTHETIC_TIMEOUT')));s.once('error',reject);s.once('data',b=>resolve(b.toString()));s.write(`${method} ${authority} HTTP/1.1\r\nHost: synthetic\r\n\r\n`);});}
  finally{s.destroy();}
};

test('hostname diagnostic projection is exact, bounded, canonical and string-only',()=>{
  for(const h of [host,'a.netsmartcloud.com','a'.repeat(63)+'.netsmartcloud.com']){
    assert.equal(deniedNetsmartHost(h),h);
    assert.deepEqual(authTelemetry({denied_netsmart_host:h,denied_hosts:[h],arbitrary:h}),{denied_netsmart_host:h,events:[]});
  }
  for(const h of invalid){assert.equal(deniedNetsmartHost(h),undefined);assert.deepEqual(authTelemetry({denied_netsmart_host:h}),{events:[]});}
});

test('diagnostic never changes destination sets or first-denial cascade classification',async()=>{
  assert.deepEqual(EGRESS_HOSTS.SIGN_IN,['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com','auth.netsmartcloud.com','login.microsoftonline.com','lasapcwebnow.netsmartcloud.com']);
  assert.deepEqual(EGRESS_HOSTS.EXPORT,EGRESS_HOSTS.SIGN_IN.slice(0,2));
  const denied=[],p=await startEgress({diagnoseNetsmartHost:true,onDeny:(category,detail)=>denied.push({category,detail}),resolve:()=>assert.fail('DENIED_HOST_RESOLVED')});
  try{
    p.sessionPhase();assert.match(await connect(p,host+':443'),/403/);
    assert.match(await connect(p,'lasapcpcnx.netsmartcloud.com:443'),/403/);
    assert.match(await connect(p,'sibling.netsmartcloud.com:443'),/403/);
    assert.deepEqual(denied.map(x=>x.category),['non_allowlisted','policy_host_refused','non_allowlisted']);
    assert.deepEqual(denied.map(x=>x.detail.denied_netsmart_host),[host,undefined,undefined]);
    assert.equal(denied[1].detail.destination,'application_host');assert.throws(()=>p.exportPhase(),{code:'EGRESS_DENIED'});
  }finally{await p.close();}
});

test('only explicitly opted-in first sign-in HTTPS CONNECT denial can emit a name',async()=>{
  const cases=[...invalid.filter(h=>typeof h==='string'&&!h.includes('\n')).map(h=>({authority:h+':443'})),
    ...[false,undefined,'true',1].map(opt=>({opt,authority:host+':443'})),
    ...['startup','export'].map(stage=>({stage,authority:host+':443'})),
    {authority:host+':80'},{authority:host+':0443'},{authority:'http://'+host+'/SECRET?secret=value',method:'GET'},
    {authority:host+':443',first:'blocked.example:443'}];
  for(const c of cases){
    const denied=[],p=await startEgress({diagnoseNetsmartHost:Object.hasOwn(c,'opt')?c.opt:true,onDeny:(_,d)=>denied.push(d),resolve:()=>assert.fail('DENIED_HOST_RESOLVED')});
    try{
      if(c.stage!=='startup')p.sessionPhase();if(c.stage==='export')p.exportPhase();
      if(c.first)assert.match(await connect(p,c.first),/403/);
      assert.match(await connect(p,c.authority,c.method),/403/);
      assert.ok(denied.length);assert.equal(denied.some(d=>Object.hasOwn(d,'denied_netsmart_host')),false,JSON.stringify(c));
    }finally{await p.close();}
  }
});
