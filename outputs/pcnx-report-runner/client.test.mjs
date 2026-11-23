import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createClient,connectionFile} from './client.mjs';

const conn = {base:'http://127.0.0.1:4127',token:'fictional-test-token'};
const ABSOLUTE = process.platform === 'win32' ? 'C:\\pcnx\\x' : '/pcnx/x';
// Relative, drive-relative and root-relative values: refused on every platform.
const REFUSED = ['rel\\x', 'rel/x', './x', 'C:rel', 'C:', '\\rel', '\\\\server'];
const json = (res,code,data) => {res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
async function service(t,handle) {
  const s = http.createServer(handle);
  await new Promise(resolve => s.listen(0,'127.0.0.1',resolve));
  const close = async () => {s.closeAllConnections();if(s.listening) await new Promise(resolve => s.close(resolve));};
  t.after(close);
  return {base:`http://127.0.0.1:${s.address().port}`,close};
}

test('hot calls perform one HTTP request each and share a single connection read',async t => {
  const calls=[];let reads=0;
  const s=await service(t,(req,res)=>{calls.push(req.url);assert.equal(req.headers['x-pcnx-token'],conn.token);json(res,200,{ok:true});});
  const api=createClient({read:async()=>{reads++;return JSON.stringify({...conn,base:s.base});},start:()=>assert.fail('unexpected startup')});
  for(let i=0;i<3;i++) assert.deepEqual(await api('/api/status'),{ok:true});
  await Promise.all(Array.from({length:8},()=>api('/api/reports')));
  assert.equal(reads,1);assert.equal(calls.length,11);assert(!calls.includes('/api/health'));
});

test('rotated credentials recover a rejected POST without duplicate acceptance',async t => {
  let token=conn.token,reads=0,requests=0,accepted=0;
  const s=await service(t,(req,res)=>{
    requests++;
    if(req.headers['x-pcnx-token']!==token) return json(res,401,{code:'UNAUTHORIZED',message:'Open the local application.'});
    if(req.method==='POST') accepted++;
    json(res,200,{ok:true});
  });
  const api=createClient({read:async()=>{reads++;return JSON.stringify({base:s.base,token});},start:()=>assert.fail('unexpected startup')});
  await api('/api/status');token='fictional-rotated-token';
  assert.deepEqual(await api('/api/jobs',{report:'fictional'}),{ok:true});
  assert.equal(requests,3);assert.equal(accepted,1);assert.equal(reads,2);
});

test('a stopped service recovers through a newly published connection',async t => {
  const old=await service(t,(_,res)=>json(res,200,{server:'old'}));
  const next=await service(t,(_,res)=>json(res,200,{server:'next'}));
  let current={...conn,base:old.base},reads=0;
  const api=createClient({read:async()=>{reads++;return JSON.stringify(current);},start:()=>assert.fail('unexpected startup')});
  assert.equal((await api('/api/status')).server,'old');
  await old.close();current={...conn,base:next.base,token:'fictional-restarted-token'};
  assert.equal((await api('/api/status')).server,'next');assert.equal(reads,2);
});

test('concurrent calls share missing-connection startup',async()=>{
  let ready=false,starts=0,reads=0,calls=0;
  const api=createClient({read:async()=>{reads++;if(!ready) throw Error('missing');return JSON.stringify(conn);},start:async()=>{starts++;await delay(10);ready=true;},fetch:async()=>{calls++;return Response.json({ok:true});}});
  await Promise.all(Array.from({length:12},()=>api('/api/status')));
  assert.equal(starts,1);assert.equal(reads,2);assert.equal(calls,12);
});

test('concurrent refused POSTs share startup and retry only before delivery',async()=>{
  let ready=false,starts=0,accepted=0,calls=0;
  const api=createClient({read:async()=>JSON.stringify(conn),start:async()=>{starts++;await delay(10);ready=true;},fetch:async()=>{
    calls++;if(!ready) throw new TypeError('fetch failed',{cause:{code:'ECONNREFUSED'}});
    accepted++;return Response.json({ok:true});
  }});
  await Promise.all(Array.from({length:8},()=>api('/api/jobs',{report:'fictional'})));
  assert.equal(starts,1);assert.equal(calls,16);assert.equal(accepted,8);
});

test('a POST accepted before its socket closes is never replayed',async t=>{
  let accepted=0,starts=0;
  const s=await service(t,(req)=>{accepted++;req.socket.destroy();});
  const api=createClient({read:async()=>JSON.stringify({...conn,base:s.base}),start:async()=>{starts++;}});
  await assert.rejects(api('/api/jobs',{report:'fictional'}),e=>e.code==='TRANSPORT_ERROR'&&e.message.includes('may still have been accepted'));
  assert.equal(accepted,1);assert.equal(starts,0);
});

test('known saved-data POST reads recover once after a socket closes without starting browser work',async t=>{
 for(const route of ['/api/patient/cohort','/api/patient/documents/read','/api/jobs/read','/api/data/changes','/api/patient/authorization-review']) {
  let calls=0;const s=await service(t,(req,res)=>{req.resume();if(++calls===1){req.socket.destroy();return;}json(res,200,{ok:true});});
  const api=createClient({read:async()=>JSON.stringify({...conn,base:s.base}),start:()=>assert.fail('Read retry must not launch the service')});assert.deepEqual(await api(route,{snapshot_id:'synthetic'}),{ok:true});assert.equal(calls,2);
 }
});

test('saved-data reads retry a disconnected response body but job submissions are not replayed',async()=>{
 for(const route of ['/api/patient/data','/api/data/refresh']) {
  let calls=0;const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('Unexpected startup'),fetch:async()=>{calls++;if(calls>1)return Response.json({ok:true});return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{'));controller.error(new TypeError('terminated',{cause:{code:'UND_ERR_SOCKET'}}));}}),{status:200});}});
  if(route==='/api/patient/data'){assert.deepEqual(await api(route,{}),{ok:true});assert.equal(calls,2);}else{await assert.rejects(api(route,{}),e=>e.code==='TRANSPORT_ERROR'&&e.message.includes('may still have been accepted'));assert.equal(calls,1);}
 }
});

test('read POST recovery is bounded and its errors do not imply a submitted job',async()=>{
 let calls=0;const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('Unexpected startup'),fetch:async()=>{calls++;throw new TypeError('connection lost',{cause:{code:'ECONNRESET'}});}});
 await assert.rejects(api('/api/patient/activity',{}),e=>e.code==='TRANSPORT_ERROR'&&!e.message.includes('may still have been accepted'));assert.equal(calls,2);
});

test('read POST timeouts keep the original deadline and do not create job-replay guidance',async t=>{
 let calls=0;const s=await service(t,req=>{calls++;req.resume();}),api=createClient({read:async()=>JSON.stringify({...conn,base:s.base}),start:()=>assert.fail('Unexpected startup'),timeout:40});
 await assert.rejects(api('/api/patient/data',{}),e=>e.code==='REQUEST_TIMEOUT'&&!e.message.includes('may still have been accepted'));assert.equal(calls,1);
});

test('ambiguous transport failures hide private causes and do not replay POSTs',async()=>{
  let calls=0;
  const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('unexpected startup'),fetch:async()=>{calls++;throw Error(`private ${conn.token} ${conn.base}`,{cause:{code:'ECONNRESET'}});}});
  await assert.rejects(api('/api/jobs',{}),e=>e.code==='TRANSPORT_ERROR'&&!e.message.includes(conn.token)&&!e.message.includes(conn.base)&&!e.cause);
  assert.equal(calls,1);
});

test('GET recovery retries at most once and never starts on an ambiguous failure',async()=>{
  let calls=0,reads=0;
  const api=createClient({read:async()=>{reads++;return JSON.stringify(conn);},start:()=>assert.fail('unexpected startup'),fetch:async()=>{calls++;throw Error('connection lost',{cause:{code:'ECONNRESET'}});}});
  await assert.rejects(api('/api/status'),e=>e.code==='TRANSPORT_ERROR');
  assert.equal(calls,2);assert.equal(reads,2);
});

test('service validation and server errors keep their status without retry or startup',async()=>{
  for(const status of [422,500]) {
    let calls=0;
    const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('unexpected startup'),fetch:async()=>{calls++;return Response.json({code:'INVALID_REQUEST',message:`Check ${conn.token} at ${conn.base}.`},{status});}});
    await assert.rejects(api('/api/jobs',{}),e=>e.code==='INVALID_REQUEST'&&e.status===status&&e.message==='Check [redacted] at [local service].');
    assert.equal(calls,1);
  }
});

test('unchanged rejected credentials do not trigger restart or replay',async()=>{
  let calls=0;
  const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('unexpected startup'),fetch:async()=>{calls++;return Response.json({code:'UNAUTHORIZED',message:'Open local application.'},{status:401});}});
  await assert.rejects(api('/api/jobs',{}),e=>e.code==='UNAUTHORIZED'&&e.status===401);assert.equal(calls,1);
});

test('POST timeout is bounded and never replays a possibly accepted job',async t=>{
  let accepted=0;
  const s=await service(t,req=>{accepted++;req.resume();});
  const api=createClient({read:async()=>JSON.stringify({...conn,base:s.base}),start:()=>assert.fail('unexpected startup'),timeout:40});
  const before=performance.now();
  await assert.rejects(api('/api/jobs',{}),e=>e.code==='REQUEST_TIMEOUT'&&e.message.includes('may still have been accepted'));
  assert.equal(accepted,1);assert(performance.now()-before<1000);
});

test('timeout covers a stalled response body as well as response headers',async t=>{
  let calls=0;
  const s=await service(t,(_,res)=>{calls++;res.writeHead(200,{'Content-Type':'application/json'});res.write('{');});
  const api=createClient({read:async()=>JSON.stringify({...conn,base:s.base}),start:()=>assert.fail('unexpected startup'),timeout:40});
  await assert.rejects(api('/api/status'),e=>e.code==='REQUEST_TIMEOUT');assert.equal(calls,1);
});

test('invalid JSON never leaks the response body or replays a POST',async()=>{
  let calls=0;
  const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('unexpected startup'),fetch:async()=>{calls++;return new Response(`private ${conn.token}`,{status:200});}});
  await assert.rejects(api('/api/jobs',{}),e=>e.code==='INVALID_RESPONSE'&&!e.message.includes(conn.token));assert.equal(calls,1);
});

test('startup diagnostics are sanitized and the connection stays loopback-only',async()=>{
  let calls=0;
  const api=createClient({read:async()=>JSON.stringify({...conn,base:'https://example.com'}),start:async()=>{throw Error(`private ${conn.token}`);},fetch:async()=>{calls++;}});
  await assert.rejects(api('/api/status'),e=>e.code==='SERVICE_UNAVAILABLE'&&!e.message.includes(conn.token));assert.equal(calls,0);
});

test('fetch redirects are disabled so credentials stay on the local service',async()=>{
  const api=createClient({read:async()=>JSON.stringify(conn),start:()=>assert.fail('unexpected startup'),fetch:async(_,init)=>{assert.equal(init.redirect,'error');return Response.json({ok:true});}});
  await api('/api/status');
});

test('connectionFile: unset or empty env keeps the state-dir default; qualified env paths are used as given', () => {
  const root = path.dirname(fileURLToPath(new URL('./client.mjs', import.meta.url)));
  const fallback = path.resolve(root, '../../work/pcnx-runner', 'private/connection.json');
  assert.equal(connectionFile({}), fallback);
  assert.equal(connectionFile({ PCNX_STATE_DIR: '' }), fallback);
  assert.equal(connectionFile({ PCNX_STATE_DIR: ABSOLUTE }), path.resolve(ABSOLUTE, 'private/connection.json'));
  assert.equal(connectionFile({ PCNX_CONNECTION_FILE: ABSOLUTE }), ABSOLUTE);
});

test('connectionFile: relative, drive-relative or root-relative PCNX_STATE_DIR / PCNX_CONNECTION_FILE throw INVALID_CONFIG', () => {
  for (const v of REFUSED) {
    assert.throws(() => connectionFile({ PCNX_STATE_DIR: v }), e => e.code === 'INVALID_CONFIG' && /PCNX_STATE_DIR/.test(e.message), JSON.stringify(v));
    assert.throws(() => connectionFile({ PCNX_CONNECTION_FILE: v }), e => e.code === 'INVALID_CONFIG' && /PCNX_CONNECTION_FILE/.test(e.message), JSON.stringify(v));
  }
});

test('createClient with a refused PCNX_STATE_DIR fails the call with INVALID_CONFIG and does not start the service', async t => {
  const saved = process.env.PCNX_STATE_DIR;
  t.after(() => { if (saved === undefined) delete process.env.PCNX_STATE_DIR; else process.env.PCNX_STATE_DIR = saved; });
  process.env.PCNX_STATE_DIR = 'rel\\state';
  let started = 0;
  const api = createClient({ start: async () => { started++; }, fetch: () => assert.fail('no request should be sent') });
  await assert.rejects(api('/api/status'), e => e.code === 'INVALID_CONFIG' && /PCNX_STATE_DIR/.test(e.message));
  assert.equal(started, 0);
});
