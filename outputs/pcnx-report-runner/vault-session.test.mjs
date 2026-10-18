import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Vault} from './vault.mjs';

async function fixture(t){
 const base=path.resolve(tmpdir()),dir=await mkdtemp(path.join(base,'pcnx-vault-session-'));
 t.after(async()=>{assert.equal(path.dirname(path.resolve(dir)),base);assert(path.basename(dir).startsWith('pcnx-vault-session-'));await rm(dir,{recursive:true,force:true});});
 return new Vault(path.join(dir,'private'));
}
async function lock(file){
 const script="$ErrorActionPreference='Stop';$s=[IO.File]::Open($env:PCNX_VAULT_TEST_FILE,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);try{[Console]::Out.WriteLine('locked');$null=[Console]::In.ReadLine()}finally{$s.Dispose()}";
 const helper=path.join(path.dirname(file),'lock-test.ps1');await writeFile(helper,script);
 const p=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',helper],{windowsHide:true,env:{...process.env,PCNX_VAULT_TEST_FILE:file},stdio:['pipe','pipe','pipe']});p.stderr.resume();
 const closed=new Promise(resolve=>p.once('close',resolve));
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{p.kill();reject(Error('Synthetic lock helper timed out'));},10000);p.stdout.once('data',()=>{clearTimeout(timer);resolve();});p.once('error',()=>{clearTimeout(timer);reject(Error('Synthetic lock helper failed'));});p.once('close',()=>{clearTimeout(timer);reject(Error('Synthetic lock helper exited early'));});});
 return async()=>{p.stdin.end('\n');await closed;};
}

test('vault atomic replacement retains the prior encrypted session when publication fails',{skip:process.platform!=='win32'},async t=>{
 const v=await fixture(t),old={cookies:[{name:'synthetic',value:'old-synthetic-token'}],origins:[]},next={cookies:[{name:'synthetic',value:'new-synthetic-token'}],origins:[]};
 await v.save('session',old);const before=await readFile(v.file('session')),release=await lock(v.file('session'));
 try{await assert.rejects(v.save('session',next),/Cannot access encrypted configuration/);}finally{await release();}
 assert.deepEqual(await readFile(v.file('session')),before);assert.deepEqual(await v.load('session'),old);assert.equal((await readdir(v.dir)).some(n=>n.endsWith('.tmp')),false);
 await v.save('session',next);assert.deepEqual(await v.load('session'),next);const bytes=await readFile(v.file('session'));assert.equal(bytes.includes(Buffer.from(next.cookies[0].value)),false);assert.equal((await readdir(v.dir)).some(n=>n.endsWith('.tmp')),false);
});

test('concurrent vault readers see complete encrypted snapshots during atomic replacement',{skip:process.platform!=='win32'},async t=>{
 const v=await fixture(t),old={version:1,token:'synthetic-old'},next={version:2,token:'synthetic-new'};await v.save('session',old);
 const results=await Promise.all([v.load('session'),v.save('session',next),v.load('session')]);
 for(const value of [results[0],results[2]])assert([1,2].includes(value.version));assert.deepEqual(await v.load('session'),next);
});

test('vault saves serialize per entry across instances and recover after a failed save',async()=>{
 const a=new Vault('synthetic-only-vault'),b=new Vault('synthetic-only-vault');let active=0,peak=0;const calls=[];
 for(const v of [a,b])v.run=async(mode,name,value)=>{active++;peak=Math.max(peak,active);calls.push(value);await new Promise(r=>setTimeout(r,5));active--;if(value===1)throw Error('Synthetic failure');return {saved:true};};
 const results=await Promise.allSettled([a.save('session',1),b.save('session',2),a.save('session',3)]);assert.equal(peak,1);assert.deepEqual(calls,[1,2,3]);assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled','fulfilled']);
 await b.save('session',4);assert.equal(calls.at(-1),4);
});

test('vault rejects unserializable input before starting the credential helper',async()=>{
 const v=new Vault('synthetic-only-vault'),data={};data.self=data;
 await assert.rejects(v.run('save','session',data),/Invalid data for encrypted configuration/);
});
