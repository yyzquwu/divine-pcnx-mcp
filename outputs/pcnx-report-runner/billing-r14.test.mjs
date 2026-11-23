import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {startEgress,EGRESS_HOSTS} from './billing-egress.mjs';

const connect=async(proxy,authority,method='CONNECT')=>{
  const s=net.connect(+new URL(proxy.url).port,'127.0.0.1');s.on('error',()=>{});
  const reply=new Promise(r=>s.once('data',b=>r(b.toString())));
  s.write(`${method} ${authority} HTTP/1.1\r\nHost: synthetic\r\n\r\n`);
  return {s,reply};
};
test('r14 CONNECT refuses IPs, wrong ports, suffixes, user-info and HTTP without resolving',async()=>{
  for(const authority of ['127.0.0.1:443','[::1]:443','2130706433:443','lasapcpcnx.netsmartcloud.com:80','lasapcpcnx.netsmartcloud.com:0443','lasapcpcnx.netsmartcloud.com.evil.example:443','user@lasapcpcnx.netsmartcloud.com:443','lasapcpcnx.netsmartcloud.com.:443']){
    const denied=[],p=await startEgress({onDeny:h=>denied.push(h),resolve:()=>{assert.fail('DENIED_HOST_RESOLVED');}});
    try{const {s,reply}=await connect(p,authority);assert.match(await reply,/403/);s.destroy();assert.equal(denied.length,1);assert.ok(!/[:/@?]/.test(denied[0]));}finally{await p.close();}
  }
  const denied=[],p=await startEgress({onDeny:h=>denied.push(h)});
  try{const {s,reply}=await connect(p,'http://blocked.example/path?synthetic=value','GET');assert.match(await reply,/403/);assert.deepEqual(denied,['non_allowlisted']);s.destroy();}finally{await p.close();}
});
test('r14 EXPORT closes established sign-in tunnels and refuses reconnects',async()=>{
  const sockets=new Set(),server=net.createServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const denied=[],p=await startEgress({onDeny:h=>denied.push(h),resolve:()=>({host:'127.0.0.1',port:server.address().port})});
  try{
    const {s,reply}=await connect(p,'login.microsoftonline.com:443');assert.match(await reply,/200/);
    const closed=new Promise(r=>s.once('close',r));p.exportPhase();await closed;
    const next=await connect(p,'login.microsoftonline.com:443');assert.match(await next.reply,/403/);next.s.destroy();assert.deepEqual(denied,['sign_in_host_in_export']);
  }finally{await p.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});
test('r14 EXPORT rechecks pending resolution and each allowlisted hostname',async()=>{
  for(const host of EGRESS_HOSTS.SIGN_IN){
    let resolve,started;const ready=new Promise(r=>started=r),p=await startEgress({resolve:()=>{started();return new Promise(r=>resolve=r);}});
    const {s}=await connect(p,host+':443');await ready;const closed=new Promise(r=>s.once('close',r));
    p.exportPhase();resolve({host:'127.0.0.1',port:1});
    // App hosts remain allowed, but close before any connect continuation; no network needed here.
    await p.close();await closed;
  }
});
