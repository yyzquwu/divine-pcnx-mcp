import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {startEgress} from './billing-egress.mjs';

const request=(p,url=p.checkUrl,method='GET',headers='')=>new Promise((resolve,reject)=>{
  const s=net.connect(+new URL(p.url).port,'127.0.0.1');let text='';
  s.on('error',reject);s.on('data',b=>text+=b);s.on('end',()=>resolve(text));
  s.write(`${method} ${url} HTTP/1.1\r\nHost: pcnx-egress-check.invalid\r\nConnection: close\r\n${headers}\r\n`);
});

test('r16b exact startup check is idempotent and locally answered across every phase',async()=>{
  const denied=[],p=await startEgress({resolve:()=>assert.fail('CHECK_RESOLVED'),onDeny:(...v)=>denied.push(v)});
  try{
    assert.equal(p.checked(),false);
    for(const phase of [()=>{},()=>p.sessionPhase(),()=>p.exportPhase()]){
      phase();
      for(const reply of await Promise.all(Array.from({length:8},()=>request(p)))){
        assert.match(reply,/HTTP\/1\.1 200 OK/);assert.match(reply,/Cache-Control: no-store/i);
        assert.ok(reply.endsWith('<body>'+p.token+'</body>'));
      }
      assert.equal(p.checked(),true);assert.deepEqual(denied,[]);
    }
  }finally{await p.close();}
});

test('r16b near-miss startup requests still refuse without resolution and latch failure',async()=>{
  for(const variant of [p=>[p.checkUrl+'?retry=1'],p=>[p.checkUrl+'/'],p=>[p.checkUrl.replace(p.token,'wrong')],p=>[p.checkUrl.replace('.invalid/','.invalid:80/')],p=>[p.checkUrl.replace('http:','https:')],p=>[p.checkUrl.replace('.invalid/','.invalid.evil.example/')],p=>[p.checkUrl,'HEAD'],p=>[p.checkUrl,'POST'],()=>['pcnx-egress-check.invalid:443','CONNECT'],p=>[p.checkUrl,'GET','Upgrade: websocket\r\nConnection: Upgrade\r\n']]){
    const denied=[],p=await startEgress({resolve:()=>assert.fail('REFUSAL_RESOLVED'),onDeny:(...v)=>denied.push(v)});
    try{
      assert.match(await request(p),/200 OK/);
      assert.match(await request(p,...variant(p)),/403 Forbidden/);
      assert.equal(denied.length,1);assert.equal(p.checked(),false);
      assert.match(await request(p),/403 Forbidden/);assert.equal(p.checked(),false);
      assert.throws(()=>p.exportPhase(),{code:'EGRESS_DENIED'});
    }finally{await p.close();}
  }
});

test('r16b repeat checks never mask a real destination refusal in any phase',async()=>{
  for(const phase of ['startup','sign_in','export']){
    const denied=[],p=await startEgress({resolve:()=>assert.fail('DENIED_RESOLVED'),onDeny:(category,detail)=>denied.push({category,detail})});
    try{
      if(phase!=='startup')p.sessionPhase();if(phase==='export')p.exportPhase();
      assert.match(await request(p),/200 OK/);assert.match(await request(p),/200 OK/);
      assert.match(await request(p,'blocked.example:443','CONNECT'),/403 Forbidden/);
      assert.deepEqual(denied,[{category:'non_allowlisted',detail:{phase,source:phase==='startup'?'browser_startup':'unattributed',destination:'other'}}]);
      assert.equal(p.checked(),false);assert.match(await request(p),/403 Forbidden/);
      assert.throws(()=>p.exportPhase(),{code:'EGRESS_DENIED'});
    }finally{await p.close();}
  }
});
