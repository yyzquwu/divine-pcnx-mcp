import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {startEgress,EGRESS_HOSTS} from './billing-egress.mjs';
const wait=ms=>new Promise(v=>setTimeout(v,ms));
for(const host of EGRESS_HOSTS.SIGN_IN)test('independent resolve/phase race '+host,async()=>{
 let resolve,ready,accepts=0,bytes=0;const opened=new Promise(v=>ready=v),sockets=new Set();
 const server=net.createServer(s=>{accepts++;sockets.add(s);s.on('data',b=>bytes+=b.length);s.on('close',()=>sockets.delete(s));});await new Promise(v=>server.listen(0,'127.0.0.1',v));
 const denied=[],p=await startEgress({onDeny:h=>denied.push(h),resolve:()=>{ready();return new Promise(v=>resolve=v);}}),s=net.connect(+new URL(p.url).port,'127.0.0.1');s.on('error',()=>{});
 try{
  const reply=new Promise(v=>s.once('data',v));s.write('CONNECT '+host+':443 HTTP/1.1\r\nHost: synthetic\r\n\r\nSYNTHETIC_HEAD');await opened;
  p.exportPhase();resolve({host:'127.0.0.1',port:server.address().port});await wait(150);
  const app=EGRESS_HOSTS.EXPORT.includes(host);assert.equal(accepts,app?1:0);assert.equal(bytes,app?14:0);
  if(app)assert.match((await reply).toString(),/200/);
  assert.deepEqual(denied,[]);
 }finally{s.destroy();await p.close();for(const s of sockets)s.destroy();await new Promise(v=>server.close(v));}
});
