import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,writeFile,readFile,access,rm,mkdir,copyFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {runLauncher} from './client.mjs';

test('launcher uses hidden ignored stdio and resolves on successful exit without waiting for close',async()=>{
 const child=new EventEmitter();let killed=0;child.kill=()=>{killed++;};
 await runLauncher('synthetic',['-NoOpen'],{timeout:20,spawn:(command,args,options)=>{assert.equal(command,'synthetic');assert.deepEqual(args,['-NoOpen']);assert.deepEqual(options,{windowsHide:true,stdio:'ignore'});queueMicrotask(()=>child.emit('exit',0));return child;}});
 await delay(35);assert.equal(killed,0);
});

test('launcher sanitizes thrown, emitted, nonzero and signal failures',async()=>{
 const safe=e=>e.code==='SERVICE_UNAVAILABLE'&&!e.message.includes('PRIVATE_SENTINEL')&&!e.cause;
 await assert.rejects(runLauncher('synthetic',[],{spawn:()=>{throw Error('PRIVATE_SENTINEL');}}),safe);
 for(const [event,args]of [['error',[Error('PRIVATE_SENTINEL')]],['exit',[1]],['exit',[null,'SIGTERM']]]){
  const child=new EventEmitter();await assert.rejects(runLauncher('synthetic',[],{spawn:()=>{queueMicrotask(()=>child.emit(event,...args));return child;}}),safe);
 }
});

test('launcher timeout kills only its helper and ignores late success or error',async()=>{
 const child=new EventEmitter();let killed=0;child.kill=()=>{killed++;child.emit('exit',0);child.emit('error',Error('PRIVATE_SENTINEL'));};
 await assert.rejects(runLauncher('synthetic',[],{timeout:10,spawn:()=>child}),e=>e.code==='SERVICE_UNAVAILABLE'&&e.message==='PCNX service launcher timed out.'&&!e.cause);
 assert.equal(killed,1);
});

test('real Windows Start.ps1 reuses the installed package version without starting PCNX',{skip:process.platform!=='win32'},async t=>{
 const base=path.resolve(tmpdir()),dir=await mkdtemp(path.join(base,'pcnx-version-test-')),app=path.join(dir,'outputs','pcnx-report-runner'),state=path.join(dir,'work','pcnx-runner'),version='90.1.2';let reads=0;
 const server=createServer((req,res)=>{assert.equal(req.url,'/api/health');assert.equal(req.headers['x-pcnx-token'],'synthetic');reads++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({version}));});
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));assert.equal(path.dirname(path.resolve(dir)),base);assert(path.basename(dir).startsWith('pcnx-version-test-'));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));await mkdir(app,{recursive:true});await mkdir(path.join(state,'private'),{recursive:true});
 await copyFile(new URL('./Start.ps1',import.meta.url),path.join(app,'Start.ps1'));await writeFile(path.join(app,'package.json'),JSON.stringify({version}));
 await writeFile(path.join(state,'private','connection.json'),JSON.stringify({base:`http://127.0.0.1:${server.address().port}`,token:'synthetic'}));
 await runLauncher('powershell.exe',['-NoProfile','-NonInteractive','-File',path.join(app,'Start.ps1'),'-NoOpen'],{timeout:15000});
 assert.equal(reads,1);assert.equal(await access(path.join(state,'server.log')).then(()=>true,()=>false),false);
});

test('Windows launcher returns while its background child is still alive',{skip:process.platform!=='win32'},async t=>{
 const base=path.resolve(tmpdir()),dir=await mkdtemp(path.join(base,'pcnx-launcher-test-')),done=path.join(dir,'done'),ready=path.join(dir,'ready'),release=path.join(dir,'release');let started=false;
 const exists=file=>access(file).then(()=>true,()=>false),wait=async(file,timeout)=>{const until=Date.now()+timeout;while(!await exists(file)&&Date.now()<until)await delay(50);return exists(file);};
 t.after(async()=>{assert.equal(path.dirname(path.resolve(dir)),base);assert(path.basename(dir).startsWith('pcnx-launcher-test-'));try{await writeFile(release,'release');if(started)assert(await wait(done,35000),'Synthetic child did not finish after release');}finally{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}});
 await writeFile(path.join(dir,'child.mjs'),`import {writeFile,access} from 'node:fs/promises';import {setTimeout as delay} from 'node:timers/promises';const exists=()=>access(${JSON.stringify(release)}).then(()=>true,()=>false);await writeFile(${JSON.stringify(ready)},'ready');const until=Date.now()+30000;while(!await exists()&&Date.now()<until)await delay(50);await writeFile(${JSON.stringify(done)},await exists()?'released':'timed_out');`);
 const script="$ErrorActionPreference='Stop'\n$null=Start-Process -FilePath '"+process.execPath.replaceAll("'","''")+"' -ArgumentList ('\"{0}\"' -f (Join-Path $PSScriptRoot 'child.mjs')) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $PSScriptRoot 'out.txt') -RedirectStandardError (Join-Path $PSScriptRoot 'err.txt') -PassThru\nWrite-Output 'synthetic ready'";
 const file=path.join(dir,'launch.ps1');await writeFile(file,script);
 started=true;await runLauncher('powershell.exe',['-NoProfile','-NonInteractive','-File',file],{timeout:10000});
 assert(await wait(ready,5000));assert.equal(await exists(done),false);
 await writeFile(release,'release');assert(await wait(done,5000));assert.equal(await readFile(done,'utf8'),'released');
});
