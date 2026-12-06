import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Vault,closeVaultWorkers} from './vault.mjs';
import {VaultWorker} from './vault-worker.mjs';

// The fake answers the start-up probe as Vault.ps1 does ({"ok":false}, an unknown mode; 0.19, DEFECT-AUTH-08) unless the
// test supplies onReady; every other line goes to respond.
function fake(t,respond,timeout=1000,{startupTimeout=1000,onReady=p=>p.stdout.write('{"ok":false}\n')}={}){
  const p=new EventEmitter();Object.assign(p,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){this.emit('exit');}});
  p.stdin.on('data',input=>{const request=JSON.parse(String(input));if(request.mode==='ready')onReady(p);else respond(p,request);});
  const w=new VaultWorker('fixture.ps1','fixture',{timeout,startupTimeout,launch:(_exe,args,opts)=>{assert.equal(opts.windowsHide,true);assert(!args.includes('synthetic-secret'));return p;}});
  t.after(()=>w.close());return w;
}
const input=JSON.stringify({mode:'load',name:'test',raw:''});
test('vault worker handles split UTF-8 replies and serializes concurrent requests',async t=>{
  let n=0;const w=fake(t,p=>{const line=JSON.stringify({ok:true,raw:JSON.stringify({n:++n,text:'Divine — café\nline'})})+'\n';p.stdout.write(line.slice(0,12));setImmediate(()=>p.stdout.write(line.slice(12)));});
  const values=await Promise.all([w.request(input),w.request(input)]);assert.deepEqual(values.map(v=>v.n),[1,2]);assert.equal(values[0].text,'Divine — café\nline');
});
test('vault worker recovers after a rejected operation without logging secrets',async t=>{
  let n=0;const w=fake(t,p=>p.stdout.write(++n===1?'\u007b"ok":false}\n':JSON.stringify({ok:true,raw:'{"saved":true}'})+'\n'));
  await assert.rejects(w.request(input),/Cannot access encrypted configuration/);assert.deepEqual(await w.request(input),{saved:true});
});
test('vault worker rejects pending and queued operations after a process crash',async t=>{
  const w=fake(t,p=>setImmediate(()=>p.emit('exit',1)));
  const results=await Promise.allSettled([w.request(input),w.request(input)]);assert(results.every(r=>r.status==='rejected'));assert.equal(w.closed,true);
});
test('vault worker timeout terminates the helper and returns a bounded error',async t=>{
  const w=fake(t,()=>{},20);await assert.rejects(w.request(input),/operation timed out/);assert.equal(w.closed,true);
});
test('cold startup can exceed an operation deadline and is shared by queued reads (DEFECT-AUTH-08)',async t=>{
  let starts=0;
  const w=fake(t,p=>p.stdout.write('{"ok":true,"raw":"42"}\n'),20,{onReady(p){starts++;setTimeout(()=>p.stdout.write('{"ok":false}\n'),45);}});
  assert.deepEqual(await Promise.all([w.request(input),w.request(input)]),[42,42]);
  assert.equal(starts,1);
});
test('a startup timeout closes the worker before sending vault operations (DEFECT-AUTH-08)',async t=>{
  const w=fake(t,()=>assert.fail('operation before the helper answered the start-up probe'),1000,{startupTimeout:20,onReady(){}});
  await assert.rejects(w.request(input),/worker startup timed out/);
  assert.equal(w.closed,true);
});
test('vault worker rejects malformed or unsolicited protocol output without hanging',async t=>{
  for(const reply of ['invalid\n','{"ok":true,"raw":"{}"}\nextra\n']){
    const w=fake(t,p=>p.stdout.write(reply));await assert.rejects(w.request(input),/Cannot access encrypted configuration/);
  }
});

test('warm Windows helper preserves encryption, Unicode, isolation and legacy compatibility',{skip:process.platform!=='win32'},async t=>{
  const base=path.resolve(tmpdir()),dir=await mkdtemp(path.join(base,'pcnx-worker-')),v=new Vault(path.join(dir,'private')),data={text:'café — 漢字\nsecond line',token:'synthetic-secret'};
  t.after(async()=>{closeVaultWorkers();assert.equal(path.dirname(path.resolve(dir)),base);assert(path.basename(dir).startsWith('pcnx-worker-'));await rm(dir,{recursive:true,force:true});});
  await v.secure();await v.save('test',data);assert.deepEqual(await v.load('test'),data);assert(!(await readFile(v.file('test'))).includes(Buffer.from(data.token)));
  const result=await new Promise((resolve,reject)=>{const p=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',path.resolve('Vault.ps1'),'-Mode','load','-Path',v.file('test')],{windowsHide:true,stdio:['ignore','pipe','pipe']});let out='';p.stdout.setEncoding('utf8');p.stdout.on('data',s=>out+=s);p.stderr.resume();p.on('error',reject);p.on('close',code=>code?reject(Error('Legacy read failed')):resolve(JSON.parse(out)));});
  assert.deepEqual(result,data);closeVaultWorkers();assert.deepEqual(await v.load('test'),data);
  await assert.rejects(v.run('save','../outside',data),/Invalid vault entry/);await assert.rejects(v.run('delete','test'),/Invalid vault operation/);
  assert.deepEqual(await readdir(v.dir),['test.dpapi']);
});
