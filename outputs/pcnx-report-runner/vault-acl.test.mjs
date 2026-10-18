import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {Vault,closeVaultWorkers} from './vault.mjs';

test('every save rechecks directory permissions and repairs unexpected access before publishing',{skip:process.platform!=='win32'},async t=>{
  const base=path.resolve(tmpdir()),dir=await mkdtemp(path.join(base,'pcnx-vault-acl-')),v=new Vault(path.join(dir,'private')),script=path.join(dir,'acl-test.ps1');
  t.after(async()=>{closeVaultWorkers();assert.equal(path.dirname(path.resolve(dir)),base);assert(path.basename(dir).startsWith('pcnx-vault-acl-'));await rm(dir,{recursive:true,force:true});});
  await writeFile(script,`param([string]$Mode,[string]$Dir)
$ErrorActionPreference='Stop'
$acl=[IO.Directory]::GetAccessControl($Dir)
if($Mode -eq 'alter'){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','ContainerInherit,ObjectInherit','None','Allow'));[IO.Directory]::SetAccessControl($Dir,$acl)}
$acl=[IO.Directory]::GetAccessControl($Dir)
$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$file=[IO.File]::GetAccessControl((Join-Path $Dir 'test.dpapi'))
$extra=@($file.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.IdentityReference.Value -notin @($user,'S-1-5-18')})
@{protected=$acl.AreAccessRulesProtected;owned=($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $user);rules=$rules.Count;extra_file_rules=$extra.Count;everyone=@($rules | Where-Object {$_.IdentityReference.Value -eq 'S-1-1-0'}).Count} | ConvertTo-Json -Compress
`);
  const acl=mode=>new Promise((resolve,reject)=>{const p=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-Mode',mode,'-Dir',v.dir],{windowsHide:true,stdio:['ignore','pipe','pipe']});let out='';p.stdout.setEncoding('utf8');p.stdout.on('data',s=>out+=s);p.stderr.resume();p.on('error',reject);p.on('close',code=>code?reject(Error('ACL fixture failed')):resolve(JSON.parse(out)));});
  await v.save('test',{n:1});assert.deepEqual(await acl('read'),{everyone:0,protected:true,owned:true,extra_file_rules:0,rules:2});
  assert.equal((await acl('alter')).everyone,1);await v.save('test',{n:2});assert.deepEqual(await v.load('test'),{n:2});
  assert.deepEqual(await acl('read'),{everyone:0,protected:true,owned:true,extra_file_rules:0,rules:2});
  await v.save('test',{n:3});assert.deepEqual(await v.load('test'),{n:3});assert.deepEqual(await acl('read'),{everyone:0,protected:true,owned:true,extra_file_rules:0,rules:2});
});
