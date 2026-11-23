import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const run=promisify(execFile),root=fileURLToPath(new URL('../../',import.meta.url));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const source=`import http from 'node:http';import fs from 'node:fs';import path from 'node:path';
const dir=process.env.PCNX_STATE_DIR,privateDir=path.join(dir,'private'),version=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url))).version;
const server=http.createServer((q,r)=>{r.setHeader('Content-Type','application/json');
if(q.url==='/api/health')r.end(JSON.stringify({version}));
else if(q.url==='/api/status')r.end(JSON.stringify({version,state:'closed',queued:process.env.SYNTHETIC_GATE==='busy'?1:0}));
else if(q.url==='/api/workflows/status')r.end('{"pending":0}');
else if(q.url==='/admin/shutdown'){r.end('{"stopping":true}');fs.appendFileSync(path.join(dir,'events'),'stop '+import.meta.dirname+'\\n');server.close(()=>{fs.appendFileSync(path.join(dir,'events'),'exit '+import.meta.dirname+'\\n');process.exit(0);});server.closeIdleConnections();}
else{r.writeHead(404);r.end('{}');}});
server.listen(0,'127.0.0.1',()=>{fs.appendFileSync(path.join(dir,'events'),'start '+import.meta.dirname+'\\n');fs.writeFileSync(path.join(privateDir,'connection.json'),JSON.stringify({base:'http://127.0.0.1:'+server.address().port,token:'synthetic',pid:process.pid}));});`;

for(const [target,gate] of [['0.15.4-8f6fe595782f','clean'],['0.15.3-51484d7c82da','clean'],['0.15.4-8f6fe595782f','busy'],['0.15.4-8f6fe595782f','dirty_lock'],['0.15.4-8f6fe595782f','dirty_owner']])test('r11 full manual rollback '+target+' / '+gate,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'r11-rollback-')),releases=path.join(dir,'releases'),state=path.join(dir,'state'),downloads=path.join(dir,'downloads');
  const ids=['0.15.4-22de4d3650d8',target],apps=[];
  await mkdir(path.join(state,'private'),{recursive:true});await mkdir(downloads,{recursive:true});
  await writeFile(path.join(state,'private','billing-lifetime.json'),JSON.stringify({version:1,owners:gate==='dirty_owner'?[{marker:'synthetic-unresolved'}]:[]}));await writeFile(path.join(state,'connector-instance.lock'),gate==='dirty_lock'?'SYNTHETIC_UNACKNOWLEDGED':'');
  const connection=async()=>JSON.parse(await readFile(path.join(state,'private','connection.json'),'utf8'));
  let child;
  t.after(async()=>{
    const c=await connection().catch(()=>null);if(c&&(c.pid!==child?.pid||child?.exitCode===null))await Promise.resolve().then(()=>fetch(c.base+'/admin/shutdown',{method:'POST'})).catch(()=>{});
    if(child&&child.exitCode===null)await new Promise(r=>child.once('exit',r));
    await sleep(200);await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  for(const id of ids){
    const app=path.join(releases,id,'outputs','pcnx-report-runner');apps.push(app);await mkdir(app,{recursive:true});
    await writeFile(path.join(app,'package.json'),JSON.stringify({version:id.split('-')[0]}));await writeFile(path.join(app,'mcp.mjs'),'// synthetic');await writeFile(path.join(app,'server.mjs'),source);
    await mkdir(path.join(releases,id,'python','Scripts'),{recursive:true});await writeFile(path.join(releases,id,'python','Scripts','python.exe'),'SYNTHETIC');
    await writeFile(path.join(app,'Start.ps1'),`param([switch]$NoOpen)\nStart-Process -FilePath $env:PCNX_NODE -ArgumentList ('"'+(Join-Path $PSScriptRoot 'server.mjs')+'"') -WindowStyle Hidden\n`);
  }
  const cfg=path.join(dir,'claude.json'),codex=path.join(dir,'config.toml'),env={PCNX_PYTHON:process.execPath,PCNX_STATE_DIR:state,PCNX_DOWNLOADS_DIR:downloads,PCNX_TOOLSET:'compact'};
  await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:[path.join(apps[0],'mcp.mjs')],env}}}));
  const q=v=>'"'+v.replaceAll('\\','\\\\')+'"';await writeFile(codex,'[mcp_servers.divine-pcnx]\ncommand = '+q(process.execPath)+'\nargs = ['+q(path.join(apps[0],'mcp.mjs'))+']\nenv = { '+Object.entries(env).map(([k,v])=>k+' = '+q(v)).join(', ')+' }\n');
  child=spawn(process.execPath,[path.join(apps[0],'server.mjs')],{windowsHide:true,env:{...process.env,...env,SYNTHETIC_GATE:gate},stdio:'ignore'});
  for(let i=0;i<100&&!await connection().catch(()=>null);i++)await sleep(50);
  const execute=()=>run(process.env.PCNX_POWERSHELL||'powershell.exe',['-NoProfile','-File',path.join(root,'Rollback-PCNX.ps1'),'-To',target,'-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codex,'-WaitSeconds','15'],{windowsHide:true,timeout:60000,env:{...process.env,PCNX_NODE:process.execPath}});
  if(gate!=='clean'){
    const before=[await readFile(cfg,'utf8'),await readFile(codex,'utf8')];
    await assert.rejects(execute,e=>new RegExp(gate==='busy'?'idle Home':gate==='dirty_lock'?'Guardian did not acknowledge':'ownership is unresolved').test(e.stderr));
    assert.deepEqual([await readFile(cfg,'utf8'),await readFile(codex,'utf8')],before);
    const events=await readFile(path.join(state,'events'),'utf8');assert.equal(events.includes('start '+apps[1]),false);
    assert.equal(events.includes('stop '+apps[0]),gate==='dirty_lock');return;
  }
  const {stdout}=await execute();
  assert.match(stdout,/Service handover: stopped/);assert.match(stdout,/running with verified release identity/);assert.notEqual(child.exitCode,null);
  const reg=JSON.parse(await readFile(cfg,'utf8')).mcpServers['divine-pcnx'],c=await connection(),events=await readFile(path.join(state,'events'),'utf8');
  assert.equal(reg.args[0],path.join(apps[1],'mcp.mjs'));assert.equal(reg.env.PCNX_STATE_DIR,state);assert.equal(reg.env.PCNX_DOWNLOADS_DIR,downloads);
  assert.ok((await readFile(codex,'utf8')).includes(q(path.join(apps[1],'mcp.mjs'))));assert.notEqual(c.pid,child.pid);
  assert.equal((await(await fetch(c.base+'/api/health')).json()).version,target.split('-')[0]);
  assert.ok(events.indexOf('exit '+apps[0])<events.indexOf('start '+apps[1]));
});
