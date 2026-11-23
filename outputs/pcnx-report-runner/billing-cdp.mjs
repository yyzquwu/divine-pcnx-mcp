import net from 'node:net';
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Chromium exposes only inherited pipes. The sole TCP endpoint has no discovery
// routes and requires a fresh 256-bit job token, including WebSocket upgrades.
export async function billingCDP() {
  const {wsServer} = require('playwright-core/lib/utilsBundle');
  const token=randomBytes(32).toString('hex'), sockets=new Set(), servers=[], waiting=[];
  let client, input, output, buffer=Buffer.alloc(0), closed=false;
  const close=async()=>{
    closed=true;client?.terminate();for(const s of sockets)s.destroy();
    await Promise.all(servers.map(s=>new Promise(r=>s.close(()=>r()))));
  };
  try {
    for(const direction of ['input','output']) {
      const name='\\\\.\\pipe\\pcnx-billing-'+randomBytes(32).toString('hex');
      let accept;const ready=new Promise(r=>accept=r);waiting.push(ready);
      const server=net.createServer(s=>{
        if(closed||(direction==='input'?input:output)){s.destroy();return;}
        sockets.add(s);s.on('error',()=>client?.terminate());s.on('close',()=>sockets.delete(s));
        if(direction==='input')input=s;
        else {output=s;s.on('data',b=>{
          buffer=Buffer.concat([buffer,b]);if(buffer.length>64*1024*1024){client?.terminate();s.destroy();return;}
          let i;while((i=buffer.indexOf(0))>=0){if(client?.readyState===1)client.send(buffer.subarray(0,i).toString());buffer=buffer.subarray(i+1);}
        });}
        accept();
      });
      servers.push(server);await new Promise((r,j)=>{server.once('error',j);server.listen(name,r);});server.pipeName=name;
    }
    const httpServer=http.createServer((_q,r)=>{r.writeHead(404);r.end();}), wss=new wsServer({noServer:true,maxPayload:64*1024*1024});
    httpServer.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));s.on('error',()=>{});s.setTimeout(5000,()=>s.destroy());});
    httpServer.on('upgrade',(req,socket,head)=>{
      const supplied=Buffer.from(req.headers['x-pcnx-job-token']||'');
      if(closed||client||req.url!=='/cdp'||supplied.length!==token.length||!timingSafeEqual(supplied,Buffer.from(token))){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
      socket.setTimeout(0);
      wss.handleUpgrade(req,socket,head,c=>{client=c;c.on('error',()=>{});c.on('message',m=>{if(input&&!closed)input.write(Buffer.concat([m,Buffer.from([0])]));else c.terminate();});});
    });
    servers.push(httpServer);await new Promise((r,j)=>{httpServer.once('error',j);httpServer.listen(0,'127.0.0.1',r);});
    return {pipes:servers.slice(0,2).map(s=>s.pipeName),ready:Promise.all(waiting),url:'ws://127.0.0.1:'+httpServer.address().port+'/cdp',headers:{'X-PCNX-Job-Token':token},close};
  } catch(e) {await close();throw e;}
}
