import {releaseService,closeReleaseServices} from './release-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm,rmdir,symlink,lstat,access,readdir,realpath,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile),root=fileURLToPath(new URL('../../',import.meta.url)),common=fileURLToPath(new URL('./PCNX-Common.ps1',import.meta.url));
const pruneScript=path.join(root,'Prune-PCNXReleases.ps1'),rollbackScript=path.join(root,'Rollback-PCNX.ps1'),base=path.resolve(tmpdir());
const ps=(script,args,env)=>run(process.env.PCNX_POWERSHELL||'powershell.exe',['-NoProfile','-NonInteractive','-File',script,...args],{timeout:90000,windowsHide:true,maxBuffer:4*1024*1024,env:env?{...process.env,...env}:process.env});
const fixture=async()=>{const dir=await mkdtemp(path.join(base,'pcnx-release-paths-'));assert.equal(path.dirname(dir),base);assert(path.basename(dir).startsWith('pcnx-release-paths-'));return dir;};
// Links are removed with rmdir (never recursed into) before the recursive delete of the fixture.
const cleanup=async(dir,links=[])=>{await closeReleaseServices(dir);for(const l of links)await rmdir(l).catch(()=>{});await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});};
const makeRelease=async(releases,name,version)=>{const d=path.join(releases,name),app=path.join(d,'outputs','pcnx-report-runner');await mkdir(app,{recursive:true});await writeFile(path.join(app,'package.json'),JSON.stringify({version}));await writeFile(path.join(app,'mcp.mjs'),'// synthetic\n');await releaseService(app);return d;};
const exists=p=>access(p).then(()=>true,()=>false);

test('offline rollback refuses an acquired-worker checkpoint before changing either registration',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()), releases=path.join(dir,'releases'), state=path.join(dir,'state'), downloads=path.join(dir,'exports');
 const cfg=path.join(dir,'claude.json'), codex=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 const current=await makeRelease(releases,'0.18.53-aaaaaaa','0.18.53');
 const target=await makeRelease(releases,'0.18.52-bbbbbbb','0.18.52');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await mkdir(path.dirname(codex),{recursive:true});await mkdir(path.join(state,'private'),{recursive:true});
 const original=[claudeJson(current,{state,downloads}),codexToml(current,{state,downloads})];
 await writeFile(cfg,original[0]);await writeFile(codex,original[1]);
 const {Store}=await import('./store.mjs'),db=path.join(state,'private','reports.sqlite');
 const seed=new Store(db);
 seed.save({id:'catalog',state:'running',attempts:1,filters:{report:'census',programs:['ALL']}});
 seed.beginWorkerHold('marker','catalog',new Date().toISOString());seed.close();
 const rollback=(...extra)=>ps(rollbackScript,['-To',path.basename(target),'-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codex,'-WaitSeconds','15',...extra],{PCNX_NODE:process.execPath});
 await assert.rejects(rollback(),/worker review checkpoint is outstanding/i);
 await assert.rejects(rollback('-StateDir',path.join(dir,'empty-destination')),/worker review checkpoint is outstanding/i);
 assert.deepEqual(await Promise.all([readFile(cfg,'utf8'),readFile(codex,'utf8')]),original);
 const splitClaude=claudeJson(current,{state:path.join(dir,'other-source'),downloads});
 await writeFile(cfg,splitClaude);
 await assert.rejects(rollback('-StateDir',path.join(dir,'empty-destination')),/worker review checkpoint is outstanding/i);
 assert.deepEqual(await Promise.all([readFile(cfg,'utf8'),readFile(codex,'utf8')]),[splitClaude,original[1]]);
 await writeFile(cfg,original[0]);
 assert.equal(await exists(path.join(target,'outputs','pcnx-report-runner','synthetic-connection.json')),false);
 const settled=new Store(db);settled.settleWorkerHolds(settled.workerHolds(),{interrupt:true});settled.close();
 const result=await rollback();
 assert.match(result.stdout,/Claude Code re-pointed to 0\.18\.52-bbbbbbb/);
 assert.match(result.stdout,/Codex re-pointed to 0\.18\.52-bbbbbbb/);
});

test('offline rollback reads legacy state and refuses damaged worker journals without repairing them',async t=>{
 const dir=await fixture();t.after(()=>cleanup(dir));
 const db=path.join(dir,'reports.sqlite'), script=fileURLToPath(new URL('./worker-review-handover.mjs',import.meta.url));
 const {DatabaseSync}=await import('node:sqlite');
 const probe=()=>run(process.execPath,[script,db],{windowsHide:true});
 const legacy=new DatabaseSync(db);legacy.exec('CREATE TABLE jobs(id TEXT)');legacy.close();
 await probe();
 const damaged=new DatabaseSync(db);
 damaged.exec("CREATE TABLE store_migrations(id TEXT); INSERT INTO store_migrations VALUES ('active-worker-holds-v1')");
 damaged.close();
 await assert.rejects(probe(),{code:1});
 const check=new DatabaseSync(db,{readOnly:true});
 try{assert.equal(check.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='active_worker_holds'").get().n,0);}
 finally{check.close();}
});

test('prune keeps the registered release and never deletes through a junction alias to it',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'state'),alias=path.join(releases,'0.14.5-ccccccc'),cfg=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir,[alias]));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const reg=await makeRelease(releases,'0.14.6-bbbbbbb','0.14.6');
 const sentinel=path.join(reg,'outputs','pcnx-report-runner','synthetic-sentinel.txt');await writeFile(sentinel,'SYNTHETIC SENTINEL');
 await symlink(reg,alias,'junction');
 const old=await makeRelease(releases,'0.14.4-ddddddd','0.14.4');
 // The registration goes through the alias: only a canonical comparison keeps the real folder.
 await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:[path.join(alias,'outputs','pcnx-report-runner','mcp.mjs')],env:{PCNX_STATE_DIR:state}}}}));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',path.join(dir,'codex','config.toml')];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.5-ccccccc\s+.*skip: is a link/);
 assert.match(dry,/0\.14\.6-bbbbbbb\s+.*keep: registered/);
 assert.match(dry,/0\.14\.4-ddddddd\s+.*remove/);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.4-ddddddd/);
 assert.equal(await exists(old),false);
 assert.equal((await lstat(alias)).isSymbolicLink(),true);
 assert.equal(await realpath(alias),await realpath(reg));
 assert.equal(await readFile(sentinel,'utf8'),'SYNTHETIC SENTINEL');
});

test('Assert-PCNXDeletableRelease and Remove-PCNXReleaseTree refuse a linked release root and leave its target intact',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),alias=path.join(releases,'0.14.5-ccccccc'),helper=path.join(dir,'helper.ps1');
 t.after(()=>cleanup(dir,[alias]));
 await mkdir(releases,{recursive:true});
 const real=await makeRelease(releases,'0.14.6-bbbbbbb','0.14.6');
 const sentinel=path.join(real,'outputs','pcnx-report-runner','synthetic-sentinel.txt');await writeFile(sentinel,'SYNTHETIC SENTINEL');
 await symlink(real,alias,'junction');
 await writeFile(helper,`param([string]$Common,[string]$Target,[string]$Real,[string]$Releases)
. $Common
$out = @()
try { Assert-PCNXDeletableRelease $Real $Releases; $out += 'real:ALLOWED' } catch { $out += 'real:REFUSED' }
try { Assert-PCNXDeletableRelease $Target $Releases; $out += 'alias-assert:ALLOWED' } catch { $out += 'alias-assert:REFUSED' }
try { Remove-PCNXReleaseTree $Target; $out += 'alias-remove:DELETED' } catch { $out += 'alias-remove:REFUSED' }
$out += 'canonical:' + (Get-PCNXCanonicalPath $Target)
$out
`);
 const out=(await ps(helper,['-Common',common,'-Target',alias,'-Real',real,'-Releases',releases])).stdout.split(/\r?\n/).map(s=>s.trim());
 assert.ok(out.includes('real:ALLOWED'),out.join('\n'));
 assert.ok(out.includes('alias-assert:REFUSED'),out.join('\n'));
 assert.ok(out.includes('alias-remove:REFUSED'),out.join('\n'));
 const canon=out.find(s=>s.startsWith('canonical:')).slice('canonical:'.length);
 assert.equal(canon.toLowerCase(),(await realpath(real)).toLowerCase());
 assert.equal((await lstat(alias)).isSymbolicLink(),true);
 assert.equal(await readFile(sentinel,'utf8'),'SYNTHETIC SENTINEL');
});

test('rollback to a pre-0.15 release uses the running claude-config.mjs, omits PCNX_TOOLSET and PCNX_DOWNLOADS_DIR, and is allowed when its state and downloads junctions match',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'shared','work','pcnx-runner'),downloads=path.join(dir,'shared','downloads'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 const link=path.join(releases,'0.14.7-bbbbbbb','work'),dlLink=path.join(releases,'0.14.7-bbbbbbb','outputs','pcnx-report-runner','downloads');
 t.after(()=>cleanup(dir,[link,dlLink]));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const target=await makeRelease(releases,'0.14.7-bbbbbbb','0.14.7');
 // Older release: no claude-config.mjs, but it has a venv and a mcp.mjs. Its work junction makes its own state the registered one.
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await mkdir(state,{recursive:true});await symlink(path.join(dir,'shared','work'),link,'junction');
 await mkdir(downloads,{recursive:true});await symlink(downloads,dlLink,'junction');
 assert.equal(await exists(path.join(target,'outputs','pcnx-report-runner','claude-config.mjs')),false);
 await writeFile(cfg,JSON.stringify({mcpServers:{other:{type:'stdio',command:'x',args:[]},'divine-pcnx':{type:'stdio',command:process.execPath,args:[path.join(current,'outputs','pcnx-report-runner','mcp.mjs')],env:{PCNX_PYTHON:process.execPath,PCNX_TOOLSET:'compact',PCNX_STATE_DIR:state,PCNX_DOWNLOADS_DIR:downloads}}}}));
 const res=await ps(rollbackScript,['-To','0.14.7-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'],{PCNX_NODE:process.execPath});
 assert.match(res.stdout,/Claude Code re-pointed to 0\.14\.7-bbbbbbb/);
 const doc=JSON.parse(await readFile(cfg,'utf8')),srv=doc.mcpServers['divine-pcnx'];
 // Windows may report the temp folder as an 8.3 short path, so compare resolved paths.
 assert.equal(srv.args.length,1);
 assert.equal(await realpath(srv.args[0]),await realpath(path.join(target,'outputs','pcnx-report-runner','mcp.mjs')));
 assert.equal(srv.command,process.execPath);
 assert.equal(srv.type,'stdio');
 assert.equal(await realpath(srv.env.PCNX_PYTHON),await realpath(path.join(target,'python','Scripts','python.exe')));
 assert.equal(srv.env.PCNX_STATE_DIR,state);
 assert.equal(Object.hasOwn(srv.env,'PCNX_TOOLSET'),false);
 assert.equal(Object.hasOwn(srv.env,'PCNX_DOWNLOADS_DIR'),false);
 assert.deepEqual(doc.mcpServers.other,{type:'stdio',command:'x',args:[]});
 assert.ok((await readdir(dir)).some(n=>n.startsWith('claude.json.bak-')));
});

test('prune keeps a release that contains a junction without following it, and deletes an empty real downloads',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),shared=path.join(dir,'shared-downloads'),linked=path.join(releases,'0.14.4-ddddddd','outputs','pcnx-report-runner','downloads');
 t.after(()=>cleanup(dir,[linked]));
 await mkdir(releases,{recursive:true});await mkdir(shared,{recursive:true});
 const sentinel=path.join(shared,'synthetic-capture.zip');await writeFile(sentinel,'SYNTHETIC CAPTURE');
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const junctioned=await makeRelease(releases,'0.14.4-ddddddd','0.14.4');
 await symlink(shared,linked,'junction');
 const pending=await makeRelease(releases,'0.14.3-eeeeeee','0.14.3');
 const held=path.join(pending,'outputs','pcnx-report-runner','downloads','retry');await mkdir(held,{recursive:true});
 const capture=path.join(held,'synthetic-held.zip');await writeFile(capture,'SYNTHETIC HELD');
 const empty=await makeRelease(releases,'0.14.2-fffffff','0.14.2');await mkdir(path.join(empty,'outputs','pcnx-report-runner','downloads'));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',path.join(dir,'claude.json'),'-CodexConfigPath',path.join(dir,'codex','config.toml')];
 const dry=(await ps(pruneScript,prune)).stdout;
 // Changed: a release holding a junction used to be removed as a link. Links may reach shared data, so such a release is always kept.
 assert.match(dry,/0\.14\.4-ddddddd\s+.*keep: contains a junction/);
 assert.match(dry,/0\.14\.3-eeeeeee\s+.*keep: downloads holds files/);
 assert.match(dry,/0\.14\.2-fffffff\s+.*remove/);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.doesNotMatch(applied,/Removed 0\.14\.4-ddddddd/);assert.match(applied,/Removed 0\.14\.2-fffffff/);
 assert.equal(await exists(junctioned),true);
 assert.equal((await lstat(linked)).isSymbolicLink(),true);
 assert.equal(await exists(empty),false);
 // The junction's target is shared state: it is never touched.
 assert.equal(await readFile(sentinel,'utf8'),'SYNTHETIC CAPTURE');
 assert.equal(await readFile(capture,'utf8'),'SYNTHETIC HELD');
 assert.equal(await exists(pending),true);
});

test('rollback refuses a pre-0.15 target whose state would differ, and -AllowStateSwitch is the deliberate override',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'shared','work','pcnx-runner'),other=path.join(dir,'other','work'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 const link=path.join(releases,'0.14.7-bbbbbbb','work');
 t.after(()=>cleanup(dir,[link]));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const target=await makeRelease(releases,'0.14.7-bbbbbbb','0.14.7');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await mkdir(state,{recursive:true});await mkdir(path.join(other,'pcnx-runner'),{recursive:true});
 await symlink(other,link,'junction');
 await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:[path.join(current,'outputs','pcnx-report-runner','mcp.mjs')],env:{PCNX_PYTHON:process.execPath,PCNX_STATE_DIR:state}}}}));
 const before=await readFile(cfg,'utf8');
 const args=['-To','0.14.7-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'];
 const env={PCNX_NODE:process.execPath};
 const refused=await ps(rollbackScript,args,env).then(()=>null,e=>e);
 assert.ok(refused,'rollback to a different state must be refused');
 assert.match(refused.stderr+refused.stdout,/Refusing to roll back to 0\.14\.7-bbbbbbb/);
 assert.equal(await readFile(cfg,'utf8'),before);
 assert.equal((await readdir(dir)).some(n=>n.startsWith('claude.json.bak-')),false);
 const allowed=await ps(rollbackScript,[...args,'-AllowStateSwitch'],env);
 assert.match(allowed.stdout,/Claude Code re-pointed to 0\.14\.7-bbbbbbb/);
 assert.notEqual(await readFile(cfg,'utf8'),before);
});

test('rollback to a 0.15 release is allowed: its registration carries the current state',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'state'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.14.7-bbbbbbb','0.14.7');
 const own=path.join(current,'work','pcnx-runner');await mkdir(own,{recursive:true});
 const target=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:[path.join(current,'outputs','pcnx-report-runner','mcp.mjs')],env:{PCNX_PYTHON:process.execPath,PCNX_STATE_DIR:state}}}}));
 const res=await ps(rollbackScript,['-To','0.15.0-aaaaaaa','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'],{PCNX_NODE:process.execPath});
 assert.match(res.stdout,/Claude Code re-pointed to 0\.15\.0-aaaaaaa/);
 const srv=JSON.parse(await readFile(cfg,'utf8')).mcpServers['divine-pcnx'];
 // The 0.14.7 registration's PCNX_STATE_DIR is ignored by 0.14.7, which runs from its own work folder: that is the data to carry.
 assert.equal(await realpath(srv.env.PCNX_STATE_DIR),await realpath(own));
 assert.equal(srv.env.PCNX_TOOLSET,'compact');
});

const tomlStr=s=>'"'+s.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"';
const sha=b=>createHash('sha256').update(b).digest('hex');
const appOf=rel=>path.join(rel,'outputs','pcnx-report-runner');
const mcpOf=rel=>path.join(appOf(rel),'mcp.mjs');
const claudeJson=(rel,{state,downloads}={})=>{const env={PCNX_PYTHON:process.execPath};if(state)env.PCNX_STATE_DIR=state;if(downloads)env.PCNX_DOWNLOADS_DIR=downloads;return JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:[mcpOf(rel)],env}}});};
const codexToml=(rel,{state,downloads}={})=>{const env=[`PCNX_PYTHON = ${tomlStr(process.execPath)}`];if(state)env.push(`PCNX_STATE_DIR = ${tomlStr(state)}`);if(downloads)env.push(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`);return `[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(rel))}]\nenv = { ${env.join(', ')} }\n`;};
// A release folder that runs its own Install-PCNX.ps1 and Update-PCNX.ps1: real copies of the scripts, synthetic package.json and mcp.mjs.
const stageRelease=async(rel,version)=>{const app=appOf(rel);await mkdir(app,{recursive:true});await copyFile(common,path.join(app,'PCNX-Common.ps1'));await copyFile(path.join(path.dirname(common),'claude-config.mjs'),path.join(app,'claude-config.mjs'));await writeFile(path.join(app,'package.json'),JSON.stringify({version}));await writeFile(path.join(app,'mcp.mjs'),'// synthetic\n');for(const s of ['Install-PCNX.ps1','Update-PCNX.ps1'])await copyFile(path.join(root,s),path.join(rel,s));await writeFile(path.join(rel,'manifest.json'),JSON.stringify({version,repository:'owner/repo',files:[]}));return rel;};
const fakeRuntime=async dir=>{await mkdir(path.join(dir,'runtime','python'),{recursive:true});await writeFile(path.join(dir,'runtime','python','python.exe'),'SYNTHETIC');};
const installEnv=dir=>({PCNX_NODE:process.execPath,DIVINE_RUNTIME:path.join(dir,'runtime')});
const installArgs=(codex,claude,extra=[])=>['-ConfigPath',codex,'-ClaudeConfigPath',claude,'-SkipDependencies',...extra];
const readSrv=async claude=>JSON.parse(await readFile(claude,'utf8')).mcpServers['divine-pcnx'];
// Local stand-in for `gh release download`: copies a synthetic package and its checksums into --dir. Never touches the network.
const ghStub=async(dir,version)=>{
 const pkg=path.join(dir,'pkg'),bin=path.join(dir,'ghbin');await mkdir(appOf(pkg),{recursive:true});await mkdir(bin,{recursive:true});
 const entries=[];
 for(const [rel,src] of [['Install-PCNX.ps1',path.join(root,'Install-PCNX.ps1')],['outputs/pcnx-report-runner/PCNX-Common.ps1',common],['outputs/pcnx-report-runner/claude-config.mjs',path.join(path.dirname(common),'claude-config.mjs')]]){
  const dst=path.join(pkg,...rel.split('/'));await mkdir(path.dirname(dst),{recursive:true});await copyFile(src,dst);entries.push({path:rel,sha256:sha(await readFile(dst))});
 }
 await writeFile(path.join(pkg,'manifest.json'),JSON.stringify({version,repository:'owner/repo',files:entries}));
 const zip=path.join(bin,'pcnx-mcp-windows.zip');
 await run(process.env.PCNX_POWERSHELL||'powershell.exe',['-NoProfile','-NonInteractive','-Command',`Compress-Archive -Path '${path.join(pkg,'*')}' -DestinationPath '${zip}' -Force`],{timeout:90000,windowsHide:true});
 const sums=path.join(bin,'SHA256SUMS.txt');
 await writeFile(sums,`${sha(await readFile(zip))}  pcnx-mcp-windows.zip\n`);
 // Absolute source paths: %~dp0 is not reliable once the argument loop has shifted.
 const gh=path.join(bin,'gh.cmd');
 await writeFile(gh,['@echo off','set "DIR="',':next','if "%~1"=="" goto done','if "%~1"=="--dir" set "DIR=%~2"','shift','goto next',':done',`copy /y "${zip}" "%DIR%\\" >nul`,`copy /y "${sums}" "%DIR%\\" >nul`,''].join('\r\n'));
 return gh;
};

test('prune keeps an older release that holds a registered PCNX_STATE_DIR or PCNX_DOWNLOADS_DIR, and removes unrelated releases',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const stateHolder=await makeRelease(releases,'0.14.4-bbbbbbb','0.14.4');
 const state=path.join(stateHolder,'shared-state','pcnx-runner');await mkdir(state,{recursive:true});
 const db=path.join(state,'synthetic-db.sqlite');await writeFile(db,'SYNTHETIC STATE');
 const dlHolder=await makeRelease(releases,'0.14.3-ccccccc','0.14.3');
 const downloads=path.join(dlHolder,'shared-downloads');await mkdir(downloads,{recursive:true});
 const capture=path.join(downloads,'synthetic-capture.zip');await writeFile(capture,'SYNTHETIC CAPTURE');
 const unrelated=await makeRelease(releases,'0.14.2-ddddddd','0.14.2');
 await writeFile(cfg,claudeJson(current,{state}));
 await mkdir(path.dirname(codexCfg),{recursive:true});await writeFile(codexCfg,codexToml(current,{state:path.join(dir,'elsewhere'),downloads}));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.4-bbbbbbb\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.3-ccccccc\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.2-ddddddd\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-ddddddd/);
 assert.equal(await exists(unrelated),false);
 assert.equal(await readFile(db,'utf8'),'SYNTHETIC STATE');
 assert.equal(await readFile(capture,'utf8'),'SYNTHETIC CAPTURE');
});

test('install on a fresh machine registers the default state folder in both registrations',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.1'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 const res=await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude),installEnv(dir));
 const def=path.join(rel,'work','pcnx-runner');
 assert.ok(res.stdout.includes(`PCNX state folder: ${def} (default)`),res.stdout);
 const srv=await readSrv(claude);
 assert.equal(srv.env.PCNX_STATE_DIR,def);
 assert.equal(Object.hasOwn(srv.env,'PCNX_DOWNLOADS_DIR'),false);
 assert.ok((await readFile(codex,'utf8')).includes(`PCNX_STATE_DIR = ${tomlStr(def)}`));
});

test('install keeps the state and downloads folders that the existing registrations use',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.1'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 const ext=path.join(dir,'external-state'),extDl=path.join(dir,'external-downloads');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 await writeFile(claude,claudeJson(rel,{state:ext,downloads:extDl}));
 await writeFile(codex,codexToml(rel,{state:ext,downloads:extDl}));
 const res=await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude),installEnv(dir));
 assert.ok(res.stdout.includes(`PCNX state folder: ${ext} (kept from the existing registration)`),res.stdout);
 assert.ok(res.stdout.includes(`PCNX downloads folder kept from the existing registration: ${extDl}`),res.stdout);
 const srv=await readSrv(claude);
 assert.equal(srv.env.PCNX_STATE_DIR,ext);
 assert.equal(srv.env.PCNX_DOWNLOADS_DIR,extDl);
 const toml=await readFile(codex,'utf8');
 assert.ok(toml.includes(`PCNX_STATE_DIR = ${tomlStr(ext)}`));
 assert.ok(toml.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(extDl)}`));
});

test('install refuses when Claude Code and Codex point to different state folders, changing nothing; -StateDir chooses explicitly',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.1'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 await writeFile(claude,claudeJson(rel,{state:path.join(dir,'state-a')}));
 await writeFile(codex,codexToml(rel,{state:path.join(dir,'state-b')}));
 const before=[await readFile(claude,'utf8'),await readFile(codex,'utf8')];
 const refused=await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude),installEnv(dir)).then(()=>null,e=>e);
 assert.ok(refused,'install must refuse a disagreement');
 assert.match(refused.stderr+refused.stdout,/different PCNX state folders/);
 assert.deepEqual([await readFile(claude,'utf8'),await readFile(codex,'utf8')],before);
 assert.equal(await exists(path.join(rel,'mcp-config.toml')),false);
 const chosen=path.join(dir,'state-chosen');
 await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude,['-StateDir',chosen]),installEnv(dir));
 assert.equal((await readSrv(claude)).env.PCNX_STATE_DIR,chosen);
 assert.ok((await readFile(codex,'utf8')).includes(`PCNX_STATE_DIR = ${tomlStr(chosen)}`));
});

test('update keeps the external state and downloads folders in both registrations',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.0'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 const ext=path.join(dir,'external-state'),extDl=path.join(dir,'external-downloads');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 await writeFile(claude,claudeJson(rel,{state:ext,downloads:extDl}));
 await writeFile(codex,codexToml(rel,{state:ext,downloads:extDl}));
 const gh=await ghStub(dir,'0.15.1');
 const res=await ps(path.join(rel,'Update-PCNX.ps1'),['-Repo','owner/repo',...installArgs(codex,claude)],{...installEnv(dir),PCNX_GH:gh});
 assert.match(res.stdout,/Updated to PCNX MCP 0\.15\.1/);
 const srv=await readSrv(claude);
 assert.equal(srv.env.PCNX_STATE_DIR,ext);
 assert.equal(srv.env.PCNX_DOWNLOADS_DIR,extDl);
 const toml=await readFile(codex,'utf8');
 assert.ok(toml.includes(`PCNX_STATE_DIR = ${tomlStr(ext)}`));
 assert.ok(toml.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(extDl)}`));
});

test('update refuses a Claude Code/Codex disagreement before any download, and -StateDir overrides it for both',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.0'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 await writeFile(claude,claudeJson(rel,{state:path.join(dir,'state-a')}));
 await writeFile(codex,codexToml(rel,{state:path.join(dir,'state-b')}));
 const before=[await readFile(claude,'utf8'),await readFile(codex,'utf8')];
 // The GitHub CLI path is missing on purpose: a refusal must come before any download is attempted.
 const refused=await ps(path.join(rel,'Update-PCNX.ps1'),['-Repo','owner/repo',...installArgs(codex,claude)],{...installEnv(dir),PCNX_GH:path.join(dir,'missing-gh.cmd')}).then(()=>null,e=>e);
 assert.ok(refused,'update must refuse a disagreement');
 assert.match(refused.stderr+refused.stdout,/different PCNX state folders/);
 assert.deepEqual([await readFile(claude,'utf8'),await readFile(codex,'utf8')],before);
 const chosen=path.join(dir,'state-chosen');
 const gh=await ghStub(dir,'0.15.1');
 const ok=await ps(path.join(rel,'Update-PCNX.ps1'),['-Repo','owner/repo',...installArgs(codex,claude,['-StateDir',chosen])],{...installEnv(dir),PCNX_GH:gh});
 assert.match(ok.stdout,/Updated to PCNX MCP 0\.15\.1/);
 assert.equal((await readSrv(claude)).env.PCNX_STATE_DIR,chosen);
 assert.ok((await readFile(codex,'utf8')).includes(`PCNX_STATE_DIR = ${tomlStr(chosen)}`));
});

test('update with no existing registration installs with the default state folder',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.0'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 const gh=await ghStub(dir,'0.15.1');
 const res=await ps(path.join(rel,'Update-PCNX.ps1'),['-Repo','owner/repo',...installArgs(codex,claude)],{...installEnv(dir),PCNX_GH:gh});
 assert.match(res.stdout,/Updated to PCNX MCP 0\.15\.1/);
 const def=path.join(rel,'work','pcnx-runner');
 assert.equal((await readSrv(claude)).env.PCNX_STATE_DIR,def);
 assert.ok((await readFile(codex,'utf8')).includes(`PCNX_STATE_DIR = ${tomlStr(def)}`));
});

test('rollback to a 0.15 release keeps the downloads folder in both registrations',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'state'),downloads=path.join(dir,'exports'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.1-aaaaaaa','0.15.1');
 const target=await makeRelease(releases,'0.15.0-bbbbbbb','0.15.0');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await writeFile(cfg,claudeJson(current,{state,downloads}));
 await mkdir(path.dirname(codexCfg),{recursive:true});await writeFile(codexCfg,codexToml(current,{state,downloads}));
 const res=await ps(rollbackScript,['-To','0.15.0-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'],{PCNX_NODE:process.execPath});
 assert.match(res.stdout,/Claude Code re-pointed to 0\.15\.0-bbbbbbb/);
 assert.match(res.stdout,/Codex re-pointed to 0\.15\.0-bbbbbbb/);
 const srv=await readSrv(cfg);
 assert.equal(srv.env.PCNX_DOWNLOADS_DIR,downloads);
 assert.equal(srv.env.PCNX_STATE_DIR,state);
 const toml=await readFile(codexCfg,'utf8');
 assert.ok(toml.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`),toml);
 assert.ok(toml.includes(`PCNX_STATE_DIR = ${tomlStr(state)}`),toml);
});

test('rollback refuses a pre-0.15 target whose downloads folder would differ, even with -WhatIf; -AllowStateSwitch is the deliberate override',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'shared','work','pcnx-runner'),downloads=path.join(dir,'shared','downloads'),other=path.join(dir,'other','downloads'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 const link=path.join(releases,'0.14.7-bbbbbbb','work'),dlLink=path.join(releases,'0.14.7-bbbbbbb','outputs','pcnx-report-runner','downloads');
 t.after(()=>cleanup(dir,[link,dlLink]));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const target=await makeRelease(releases,'0.14.7-bbbbbbb','0.14.7');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await mkdir(state,{recursive:true});await symlink(path.join(dir,'shared','work'),link,'junction');
 await mkdir(downloads,{recursive:true});await mkdir(other,{recursive:true});await symlink(other,dlLink,'junction');
 await writeFile(cfg,claudeJson(current,{state,downloads}));
 const before=await readFile(cfg,'utf8');
 const args=['-To','0.14.7-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'];
 const env={PCNX_NODE:process.execPath};
 const refused=await ps(rollbackScript,args,env).then(()=>null,e=>e);
 assert.ok(refused,'rollback to a different downloads folder must be refused');
 // PS5/PS7 wrap long paths and PS7 adds a gutter. Still compare BOTH exact paths.
 const msg=(refused.stderr+refused.stdout).replace(/\x1b\[[0-9;]*m/g,'').replace(/[\s|]/g,'');
 assert.ok(msg.includes(('Refusing to roll back to 0.14.7-bbbbbbb: it keeps its downloads in '+other+', not '+downloads).replace(/\s/g,'')),msg);
 const preview=await ps(rollbackScript,[...args,'-WhatIf'],env).then(()=>null,e=>e);
 assert.ok(preview,'-WhatIf must be refused too, before any plan is printed');
 assert.doesNotMatch(preview.stderr+preview.stdout,/WhatIf:/);
 assert.equal(await readFile(cfg,'utf8'),before);
 assert.equal((await readdir(dir)).some(n=>n.startsWith('claude.json.bak-')),false);
 const allowed=await ps(rollbackScript,[...args,'-AllowStateSwitch'],env);
 assert.match(allowed.stdout,/Claude Code re-pointed to 0\.14\.7-bbbbbbb/);
 const srv=await readSrv(cfg);
 assert.equal(srv.env.PCNX_STATE_DIR,state);
 assert.equal(Object.hasOwn(srv.env,'PCNX_DOWNLOADS_DIR'),false);
});

test('rollback refuses when Claude Code and Codex disagree on the downloads folder, changing nothing; -DownloadsDir chooses it for both',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'state'),downloads=path.join(dir,'exports'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.1-aaaaaaa','0.15.1');
 const target=await makeRelease(releases,'0.15.0-bbbbbbb','0.15.0');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 await writeFile(cfg,claudeJson(current,{state,downloads}));
 await mkdir(path.dirname(codexCfg),{recursive:true});await writeFile(codexCfg,codexToml(current,{state}));
 const before=[await readFile(cfg,'utf8'),await readFile(codexCfg,'utf8')];
 const args=['-To','0.15.0-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'];
 const env={PCNX_NODE:process.execPath};
 const refused=await ps(rollbackScript,args,env).then(()=>null,e=>e);
 assert.ok(refused,'rollback must refuse a downloads disagreement');
 assert.match(refused.stderr+refused.stdout,/disagree on the PCNX downloads folder/);
 assert.deepEqual([await readFile(cfg,'utf8'),await readFile(codexCfg,'utf8')],before);
 const chosen=path.join(dir,'exports-chosen');
 const ok=await ps(rollbackScript,[...args,'-DownloadsDir',chosen],env);
 assert.match(ok.stdout,/Codex re-pointed to 0\.15\.0-bbbbbbb/);
 assert.equal((await readSrv(cfg)).env.PCNX_DOWNLOADS_DIR,chosen);
 assert.ok((await readFile(codexCfg,'utf8')).includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(chosen)}`));
});

test('prune removes a plain, self-contained, code-only release that nothing registers',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const old=await makeRelease(releases,'0.14.2-bbbbbbb','0.14.2');
 const pkg=path.join(old,'outputs','pcnx-report-runner','node_modules','synthetic-pkg');await mkdir(pkg,{recursive:true});await writeFile(path.join(pkg,'index.mjs'),'export {};\n');
 await writeFile(path.join(old,'README.md'),'synthetic\n');
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',path.join(dir,'claude.json'),'-CodexConfigPath',path.join(dir,'codex','config.toml')];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.2-bbbbbbb\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-bbbbbbb/);
 assert.equal(await exists(old),false);
 assert.equal(await exists(path.join(releases,'0.15.0-aaaaaaa')),true);
});

test('prune keeps a release holding a work folder, a private folder, downloads files, or a database or CSV file',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const work=await makeRelease(releases,'0.14.5-bbbbbbb','0.14.5');await mkdir(path.join(work,'work'),{recursive:true});
 const priv=await makeRelease(releases,'0.14.4-ccccccc','0.14.4');await mkdir(path.join(priv,'private'),{recursive:true});await writeFile(path.join(priv,'private','synthetic.txt'),'SYNTHETIC');
 const db=await makeRelease(releases,'0.14.3-ddddddd','0.14.3');await writeFile(path.join(db,'synthetic.sqlite-wal'),'SYNTHETIC WAL');
 const csv=await makeRelease(releases,'0.14.2-eeeeeee','0.14.2');await writeFile(path.join(csv,'outputs','pcnx-report-runner','synthetic.csv'),'a,b\n');
 const plain=await makeRelease(releases,'0.14.1-fffffff','0.14.1');
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',path.join(dir,'claude.json'),'-CodexConfigPath',path.join(dir,'codex','config.toml')];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.5-bbbbbbb\s+.*keep: has a work folder/,dry);
 assert.match(dry,/0\.14\.4-ccccccc\s+.*keep: has a private folder/,dry);
 assert.match(dry,/0\.14\.3-ddddddd\s+.*keep: holds database, capture or credential files/,dry);
 assert.match(dry,/0\.14\.2-eeeeeee\s+.*keep: holds database, capture or credential files/,dry);
 assert.match(dry,/0\.14\.1-fffffff\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.1-fffffff/);
 assert.equal(await exists(plain),false);
 for(const r of [work,priv,db,csv])assert.equal(await exists(r),true);
});

test('prune reads the Codex env subtable, so the state and downloads folders it registers are kept',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const reg=await makeRelease(releases,'0.14.6-bbbbbbb','0.14.6');
 const stateHolder=await makeRelease(releases,'0.14.4-ccccccc','0.14.4');
 const state=path.join(stateHolder,'shared-state');await mkdir(state,{recursive:true});const stateFile=path.join(state,'synthetic-state.txt');await writeFile(stateFile,'SYNTHETIC STATE');
 const dlHolder=await makeRelease(releases,'0.14.3-ddddddd','0.14.3');
 const downloads=path.join(dlHolder,'shared-downloads');await mkdir(downloads,{recursive:true});const capture=path.join(downloads,'synthetic-capture.txt');await writeFile(capture,'SYNTHETIC CAPTURE');
 const unrelated=await makeRelease(releases,'0.14.2-eeeeeee','0.14.2');
 await mkdir(path.dirname(codexCfg),{recursive:true});
 // Both folders are set only in the [mcp_servers.divine-pcnx.env] subtable, which the old reader stopped at.
 await writeFile(codexCfg,`[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(reg))}]\n\n[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\nPCNX_STATE_DIR = ${tomlStr(state)}\nPCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}\n`);
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.6-bbbbbbb\s+.*keep: registered/,dry);
 assert.match(dry,/0\.14\.4-ccccccc\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.3-ddddddd\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.2-eeeeeee\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-eeeeeee/);
 assert.equal(await exists(unrelated),false);
 assert.equal(await readFile(stateFile,'utf8'),'SYNTHETIC STATE');
 assert.equal(await readFile(capture,'utf8'),'SYNTHETIC CAPTURE');
});

test('prune protects a release reached through the default downloads junction of a registered release (no PCNX_DOWNLOADS_DIR set)',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 const dlLink=path.join(releases,'0.14.6-bbbbbbb','outputs','pcnx-report-runner','downloads');
 t.after(()=>cleanup(dir,[dlLink]));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const reg=await makeRelease(releases,'0.14.6-bbbbbbb','0.14.6');
 const other=await makeRelease(releases,'0.14.4-ccccccc','0.14.4');
 const exported=path.join(other,'exported');await mkdir(exported,{recursive:true});const sentinel=path.join(exported,'synthetic-export.txt');await writeFile(sentinel,'SYNTHETIC EXPORT');
 // The registered release's own default downloads folder is a junction into another release.
 await symlink(exported,dlLink,'junction');
 const unrelated=await makeRelease(releases,'0.14.2-ddddddd','0.14.2');
 await writeFile(cfg,claudeJson(reg));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.4-ccccccc\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.2-ddddddd\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-ddddddd/);
 assert.equal(await exists(unrelated),false);
 assert.equal(await readFile(sentinel,'utf8'),'SYNTHETIC EXPORT');
 assert.equal((await lstat(dlLink)).isSymbolicLink(),true);
});

test('prune keeps a release that a registered folder reaches through a junction inside it, although the folder itself lies outside every release',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),outside=path.join(dir,'outside-work'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 const link=path.join(releases,'0.14.4-bbbbbbb','work');
 t.after(()=>cleanup(dir,[link]));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const holder=await makeRelease(releases,'0.14.4-bbbbbbb','0.14.4');
 const state=path.join(outside,'pcnx-runner');await mkdir(state,{recursive:true});const stateFile=path.join(state,'synthetic-state.txt');await writeFile(stateFile,'SYNTHETIC STATE');
 await symlink(outside,link,'junction');
 const unrelated=await makeRelease(releases,'0.14.2-ccccccc','0.14.2');
 // Lexically the registered state is inside 0.14.4; canonically it is outside every release. Only the lexical spelling protects it.
 await writeFile(cfg,claudeJson(current,{state:path.join(holder,'work','pcnx-runner')}));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.4-bbbbbbb\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.2-ccccccc\s+.*remove/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-ccccccc/);
 assert.equal(await exists(unrelated),false);
 assert.equal(await readFile(stateFile,'utf8'),'SYNTHETIC STATE');
 assert.equal((await lstat(link)).isSymbolicLink(),true);
});

test('prune refuses the whole run, removing nothing, when a registration cannot be read with certainty',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const old=await makeRelease(releases,'0.14.4-bbbbbbb','0.14.4');
 await mkdir(path.dirname(codexCfg),{recursive:true});
 const head=`[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(current))}]\n`;
 const badCodex={
  duplicateTable:`${head}\n${head}`,
  arrayOfTables:`[[mcp_servers.divine-pcnx]]\ncommand = "node"\nargs = [${tomlStr(mcpOf(current))}]\n`,
  unknownSubtable:`${head}\n[mcp_servers.divine-pcnx.tools]\nenabled = true\n`,
  unterminatedString:`[mcp_servers.divine-pcnx]\ncommand = "node\nargs = ["x"]\n`,
  nonStringStateDir:`${head}\n[mcp_servers.divine-pcnx.env]\nPCNX_STATE_DIR = 5\n`,
  noArgs:`[mcp_servers.divine-pcnx]\ncommand = "node"\n`,
  relativeMcpPath:`[mcp_servers.divine-pcnx]\ncommand = "node"\nargs = ["outputs/pcnx-report-runner/mcp.mjs"]\n`,
  quotedHeader:`[mcp_servers."divine-pcnx"]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(current))}]\n`,
  inlineParent:`mcp_servers = { divine-pcnx = { command = ${tomlStr(process.execPath)}, args = [${tomlStr(mcpOf(current))}] } }\n`,
  dottedRootKey:`mcp_servers.divine-pcnx.command = ${tomlStr(process.execPath)}\n`,
  escapedHeader:`[mcp_servers."\\u0064ivine-pcnx"]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(current))}]\n`,
  escapedInlineParent:`mcp_servers = { "divine\\u002dpcnx" = { command = ${tomlStr(process.execPath)}, args = [${tomlStr(mcpOf(current))}] } }\n`,
  commentMention:`# divine-pcnx is managed by hand\n${head}`
 };
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const refusedBy=async(label)=>{
  const refused=await ps(pruneScript,[...prune,'-Apply']).then(()=>null,e=>e);
  assert.ok(refused,`${label}: prune must refuse`);
  assert.match((refused.stderr+refused.stdout).replace(/\s+/g,' '),/Prune refused before removing any further release:/,label);
  assert.equal(await exists(old),true,label);
 };
 for(const [label,text] of Object.entries(badCodex)){await writeFile(codexCfg,text);await refusedBy(`codex ${label}`);}
 await writeFile(codexCfg,'');
 await writeFile(cfg,'{"mcpServers": {"divine-pcnx": ');
 await refusedBy('claude invalid json');
 await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'http',url:'https://example.invalid/mcp'}}}));
 await refusedBy('claude entry without args');
 // Once the registrations are readable again, the same run removes the old release.
 await writeFile(cfg,'{}');
 const ok=await ps(pruneScript,[...prune,'-Apply']);
 assert.match(ok.stdout,/Removed 0\.14\.4-bbbbbbb/);
});

test('prune reads quoted keys and an inline env with literal strings in the canonical Codex entry',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const reg=await makeRelease(releases,'0.14.6-bbbbbbb','0.14.6');
 const holder=await makeRelease(releases,'0.14.4-ccccccc','0.14.4');
 const state=path.join(holder,'shared-state');await mkdir(state,{recursive:true});
 const unrelated=await makeRelease(releases,'0.14.2-ddddddd','0.14.2');
 await mkdir(path.dirname(codexCfg),{recursive:true});
 await writeFile(codexCfg,`[mcp_servers.divine-pcnx]\ncommand = "${process.execPath.replaceAll('\\','\\\\')}"\nargs = [${tomlStr(mcpOf(reg))}]\nenv = { "PCNX_PYTHON" = '${process.execPath}', "PCNX_STATE_DIR" = '${state}' }\n`);
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=(await ps(pruneScript,prune)).stdout;
 assert.match(dry,/0\.14\.4-ccccccc\s+.*keep: holds a registered state or downloads folder/,dry);
 assert.match(dry,/0\.14\.2-ddddddd\s+.*remove/,dry);
 assert.match(dry,/0\.14\.6-bbbbbbb\s+.*keep: registered/,dry);
 const applied=(await ps(pruneScript,[...prune,'-Apply'])).stdout;
 assert.match(applied,/Removed 0\.14\.2-ddddddd/);
 assert.equal(await exists(unrelated),false);
 assert.equal(await exists(state),true);
});

test('prune refuses an inline parent table that registers an older release, and removes nothing',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const reg=await makeRelease(releases,'0.14.4-bbbbbbb','0.14.4');
 const unrelated=await makeRelease(releases,'0.14.2-ccccccc','0.14.2');
 await mkdir(path.dirname(codexCfg),{recursive:true});
 await writeFile(codexCfg,`mcp_servers = { divine-pcnx = { command = ${tomlStr(process.execPath)}, args = [${tomlStr(mcpOf(reg))}] } }\n`);
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',path.join(dir,'claude.json'),'-CodexConfigPath',codexCfg];
 const dry=await ps(pruneScript,prune).then(()=>null,e=>e);
 assert.ok(dry,'the dry run must refuse');
 assert.match((dry.stderr+dry.stdout).replace(/\s+/g,' '),/Prune refused before removing any further release: .*unsupported Codex config layout for divine-pcnx/);
 assert.ok(await ps(pruneScript,[...prune,'-Apply']).then(()=>null,e=>e),'-Apply must refuse');
 assert.equal(await exists(reg),true);
 assert.equal(await exists(unrelated),true);
});

test('the Codex reader accepts only the canonical entry layouts and refuses every other mention of divine-pcnx',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),helper=path.join(dir,'classify.ps1'),casesDir=path.join(dir,'cases');
 t.after(()=>cleanup(dir));
 await mkdir(casesDir,{recursive:true});
 const node=tomlStr(process.execPath),mcp=tomlStr(mcpOf(path.join(dir,'rel'))),state=path.join(dir,'state');
 const head=`[mcp_servers.divine-pcnx]\ncommand = ${node}\nargs = [${mcp}]\n`;
 const inline=`${head}env = { PCNX_PYTHON = ${tomlStr(process.execPath)}, PCNX_STATE_DIR = ${tomlStr(state)} }\n`;
 const table=`${head}\n[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\nPCNX_STATE_DIR = ${tomlStr(state)}\n`;
 const cases={
  'ok-inline':inline,'ok-table':table,'ok-no-env':head,
  'ok-header-comment':`[mcp_servers.divine-pcnx] # PCNX\ncommand = ${node}\nargs = [${mcp}]\n\n[mcp_servers.divine-pcnx.env] # env\nPCNX_PYTHON = '${process.execPath}'\n`,
  'ok-literal-env':`${head}env = { PCNX_PYTHON = '${process.execPath}', PCNX_STATE_DIR = '${state}' }\n`,
  'ok-extra-keys':`${head}startup_timeout_sec = 30\nenv = { PCNX_PYTHON = ${tomlStr(process.execPath)}, EXTRA_FLAG = "1" }\n`,
  'none-absent':'model = "x"\n',
  'bad-quoted-header':`[mcp_servers."divine-pcnx"]\ncommand = ${node}\nargs = [${mcp}]\n`,
  'bad-literal-header':`[mcp_servers.'divine-pcnx']\ncommand = ${node}\nargs = [${mcp}]\n`,
  'bad-escaped-header':`[mcp_servers."\\u0064ivine-pcnx"]\ncommand = ${node}\nargs = [${mcp}]\n`,
  'bad-inline-parent':`mcp_servers = { divine-pcnx = { command = ${node}, args = [${mcp}] } }\n`,
  'bad-dotted-root':`mcp_servers.divine-pcnx.command = ${node}\n`,
  'bad-dotted-env':`${head}env.PCNX_PYTHON = ${tomlStr(process.execPath)}\n`,
  'bad-duplicate-table':`${head}\n${head}`,
  'bad-env-both':`${inline}\n[mcp_servers.divine-pcnx.env]\nEXTRA_FLAG = "1"\n`,
  'bad-env-nonstring':`${head}env = { PCNX_STATE_DIR = 5 }\n`,
  'bad-comment-mention':`# divine-pcnx is managed by hand\n${inline}`,
  'bad-extra-subtable':`${inline}\n[mcp_servers.divine-pcnx.tools]\nenabled = true\n`,
  'bad-array-of-tables':`[[mcp_servers.divine-pcnx]]\ncommand = ${node}\nargs = [${mcp}]\n`,
  'bad-no-main-table':`[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\n`,
  'bad-extends-inline':`mcp_servers = {}\n${inline}`,
  'bad-escaped-inline-parent':`mcp_servers = { "divine\\u002dpcnx" = { command = ${node}, args = [${mcp}] } }\n`,
  'bad-escaped-inline-env-key':`${head}env = { "divine\\u002dpcnx" = "x", PCNX_PYTHON = ${tomlStr(process.execPath)} }\n`,
  'bad-dotted-other-server':`[mcp_servers.other]\ncommand = "x"\nenv.TOKEN = "1"\n`,
  'bad-dotted-root-other':`mcp_servers.other.command = "x"\n`,
  'bad-quoted-root-dotted':`"mcp_servers".other.command = "x"\n`,
  'bad-quoted-mcp-header':`["mcp_servers".other]\ncommand = "x"\n`,
  'bad-deep-subtable':`[mcp_servers.other.extra]\ncommand = "x"\n`,
  'bad-bare-mcp-table':`[mcp_servers]\n${head}`,
  'bad-other-inline-env':`${head}\n[mcp_servers.other]\ncommand = "x"\nenv = { TOKEN = "1" }\n`,
  'ok-other-servers':`${head}\n[mcp_servers.other]\ncommand = "uvx"\nargs = ["x"]\n\n[mcp_servers.other.env]\nTOKEN = "1"\n`
 };
 for(const [name,text] of Object.entries(cases))await writeFile(path.join(casesDir,`${name}.toml`),text);
 await writeFile(helper,`param([string]$Common,[string]$Dir)\n. $Common\nforeach ($f in (Get-ChildItem -LiteralPath $Dir -Filter '*.toml' | Sort-Object Name)) {\n try { if (Get-PCNXCodexEntry -ConfigPath $f.FullName) { $r = 'accepted' } else { $r = 'none' } } catch { $r = 'refused' }\n $f.BaseName + '=' + $r\n}\n`);
 const lines=(await ps(helper,['-Common',common,'-Dir',casesDir])).stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
 const verdict={ok:'accepted',none:'none',bad:'refused'};
 assert.equal(lines.length,Object.keys(cases).length,lines.join('\n'));
 for(const name of Object.keys(cases))assert.ok(lines.includes(`${name}=${verdict[name.split('-')[0]]}`),`${name}: expected ${verdict[name.split('-')[0]]}\n${lines.join('\n')}`);
});

// Canonical entries are rewritten in place by a rollback: everything outside the divine-pcnx table is kept byte for byte.
for(const [label,entry] of [['env subtable',(state,downloads,node,args)=>`[mcp_servers.divine-pcnx]\ncommand = ${node}\n${args}\nstartup_timeout_sec = 30\n\n[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\nPCNX_STATE_DIR = ${tomlStr(state)}\nPCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}\nEXTRA_FLAG = "1"\n`],['inline env',(state,downloads,node,args)=>`[mcp_servers.divine-pcnx]\ncommand = ${node}\n${args}\nstartup_timeout_sec = 30\nenv = { PCNX_PYTHON = ${tomlStr(process.execPath)}, PCNX_STATE_DIR = ${tomlStr(state)}, PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}, EXTRA_FLAG = "1" }\n`]]){
 test(`rollback rewrites a canonical Codex entry with ${label} in place, keeping all other content byte for byte`,{skip:process.platform!=='win32'},async t=>{
  const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),state=path.join(dir,'state'),downloads=path.join(dir,'exports'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
  t.after(()=>cleanup(dir));
  await mkdir(releases,{recursive:true});
  const current=await makeRelease(releases,'0.15.1-aaaaaaa','0.15.1');
  const target=await makeRelease(releases,'0.15.0-bbbbbbb','0.15.0');
  await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
  await mkdir(path.dirname(codexCfg),{recursive:true});
  const head='model = "x"\n# keep-top\n\n',tail='\n# keep-tail\n[profiles.work]\nmodel = "y"\n';
  const before=head+entry(state,downloads,tomlStr(process.execPath),`args = [${tomlStr(mcpOf(current))}]`)+tail;
  await writeFile(cfg,claudeJson(current,{state,downloads}));
  await writeFile(codexCfg,before);
  const res=await ps(rollbackScript,['-To','0.15.0-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'],{PCNX_NODE:process.execPath});
  assert.match(res.stdout,/Codex re-pointed to 0\.15\.0-bbbbbbb/);
  const after=await readFile(codexCfg,'utf8');
  assert.ok(after.startsWith(head),after);
  assert.ok(after.endsWith(tail),after);
  const middle=after.slice(head.length,after.length-tail.length);
  assert.ok(middle.includes(`args = [${tomlStr(mcpOf(target))}]`),middle);
  assert.ok(middle.includes('startup_timeout_sec = 30'),middle);
  assert.ok(middle.includes('EXTRA_FLAG = "1"'),middle);
  assert.ok(middle.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(downloads)}`),middle);
  assert.ok(middle.includes(`PCNX_STATE_DIR = ${tomlStr(state)}`),middle);
  assert.equal(await realpath((await readSrv(cfg)).args[0]),await realpath(mcpOf(target)));
 });
}

test('install rewrites a canonical entry with an env subtable in place, keeping the other content byte for byte',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.1'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 const ext=path.join(dir,'external-state'),extDl=path.join(dir,'external-downloads');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 const head='model = "x"\n# keep-top\n\n',tail='\n# keep-tail\n[profiles.work]\nmodel = "y"\n';
 await writeFile(codex,`${head}[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(rel))}]\nstartup_timeout_sec = 30\n\n[mcp_servers.divine-pcnx.env]\nPCNX_PYTHON = ${tomlStr(process.execPath)}\nPCNX_STATE_DIR = ${tomlStr(ext)}\nPCNX_DOWNLOADS_DIR = ${tomlStr(extDl)}\nEXTRA_FLAG = "1"\n${tail}`);
 await writeFile(claude,claudeJson(rel,{state:ext,downloads:extDl}));
 const res=await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude),installEnv(dir));
 assert.ok(res.stdout.includes('PCNX MCP registered in Codex'),res.stdout);
 const after=await readFile(codex,'utf8');
 assert.ok(after.startsWith(head),after);
 assert.ok(after.endsWith(tail),after);
 const middle=after.slice(head.length,after.length-tail.length);
 assert.ok(middle.includes('[mcp_servers.divine-pcnx.env]'),middle);
 assert.ok(middle.includes(`args = [${tomlStr(mcpOf(rel))}]`),middle);
 assert.ok(middle.includes('startup_timeout_sec = 30'),middle);
 assert.ok(middle.includes('EXTRA_FLAG = "1"'),middle);
 assert.ok(middle.includes(`PCNX_STATE_DIR = ${tomlStr(ext)}`),middle);
 assert.ok(middle.includes(`PCNX_DOWNLOADS_DIR = ${tomlStr(extDl)}`),middle);
 assert.equal((await readdir(path.dirname(codex))).filter(n=>n.startsWith('config.toml.pcnx-')).length,1);
});

test('install refuses a quoted [mcp_servers."divine-pcnx"] header before any effect: no duplicate, backup, Claude change or folder',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),rel=await stageRelease(path.join(dir,'release'),'0.15.1'),codex=path.join(dir,'config.toml'),claude=path.join(dir,'claude.json');
 t.after(()=>cleanup(dir));
 await fakeRuntime(dir);
 await writeFile(codex,`[mcp_servers."divine-pcnx"]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(rel))}]\n`);
 await writeFile(claude,claudeJson(rel));
 const before=[await readFile(claude,'utf8'),await readFile(codex,'utf8')];
 const refused=await ps(path.join(rel,'Install-PCNX.ps1'),installArgs(codex,claude),installEnv(dir)).then(()=>null,e=>e);
 assert.ok(refused,'install must refuse');
 assert.match(refused.stderr+refused.stdout,/unsupported Codex config layout under mcp_servers/);
 assert.deepEqual([await readFile(claude,'utf8'),await readFile(codex,'utf8')],before);
 assert.equal(await exists(path.join(rel,'mcp-config.toml')),false);
 assert.equal(await exists(path.join(rel,'work')),false);
 assert.equal((await readdir(dir)).some(n=>n.includes('.pcnx-')),false);
});

test('rollback refuses an unsupported Codex layout before the handover, leaving Claude Code and Codex untouched',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml'),stage=path.join(dir,'stage'),marker=path.join(dir,'handover-called.txt');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.1-aaaaaaa','0.15.1');
 const target=await makeRelease(releases,'0.15.0-bbbbbbb','0.15.0');
 await mkdir(path.join(target,'python','Scripts'),{recursive:true});await writeFile(path.join(target,'python','Scripts','python.exe'),'SYNTHETIC');
 // The real script and common library, plus a stub handover that records a call instead of stopping a service.
 const app=path.join(stage,'outputs','pcnx-report-runner');await mkdir(app,{recursive:true});
 await copyFile(rollbackScript,path.join(stage,'Rollback-PCNX.ps1'));
 await writeFile(path.join(app,'PCNX-Common.ps1'),`${await readFile(common,'utf8')}\nfunction Invoke-PCNXHandover { [IO.File]::WriteAllText('${marker}', 'called'); throw 'stub handover' }\n`);
 await writeFile(cfg,claudeJson(current));
 await mkdir(path.dirname(codexCfg),{recursive:true});
 await writeFile(codexCfg,`[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(current))}]\n[mcp_servers.divine-pcnx.tools]\nenabled = true\n`);
 const before=[await readFile(cfg,'utf8'),await readFile(codexCfg,'utf8')];
 const refused=await ps(path.join(stage,'Rollback-PCNX.ps1'),['-To','0.15.0-bbbbbbb','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg,'-WaitSeconds','15'],{PCNX_NODE:process.execPath}).then(()=>null,e=>e);
 assert.ok(refused,'rollback must refuse');
 assert.match(refused.stderr+refused.stdout,/unsupported Codex config layout under mcp_servers/);
 assert.equal(await exists(marker),false,'the handover must not run');
 assert.deepEqual([await readFile(cfg,'utf8'),await readFile(codexCfg,'utf8')],before);
 assert.equal((await readdir(dir)).some(n=>n.startsWith('claude.json.bak-')),false);
});

test('a Codex rewrite that does not read back is restored from its backup, byte for byte',{skip:process.platform!=='win32'},async t=>{
 const dir=await realpath(await fixture()),codexCfg=path.join(dir,'codex','config.toml'),helper=path.join(dir,'restore.ps1');
 t.after(()=>cleanup(dir));
 await mkdir(path.dirname(codexCfg),{recursive:true});
 const before=`model = "x"\n\n[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpOf(dir))}]\n`;
 await writeFile(codexCfg,before);
 // A newline in a value breaks the rewritten string, so the read-back fails and the backup must be put back.
 await writeFile(helper,`param([string]$Common,[string]$Config)\n. $Common\ntry { $null = Set-PCNXCodexRegistration -ConfigPath $Config -NodePath ('C:/broken' + [char]10 + 'node.exe') -McpPath 'C:/x/mcp.mjs' -PythonPath 'py' -StateDir 'C:/s' -DownloadsDir ''; 'WROTE' } catch { 'REFUSED ' + $_.Exception.Message }\n`);
 const out=(await ps(helper,['-Common',common,'-Config',codexCfg])).stdout;
 assert.match(out,/REFUSED .*was restored/,out);
 assert.equal(await readFile(codexCfg,'utf8'),before);
});

test('Test-PCNXFullyQualifiedPath accepts drive-absolute, UNC and device paths and refuses drive-relative, root-relative and relative values',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),cases=path.join(dir,'cases.json'),helper=path.join(dir,'matrix.ps1');
 t.after(()=>cleanup(dir));
 const accept=['C:\\runtime\\node.exe','c:/runtime/node.exe','D:\\pcnx-releases\\0.15.0','\\\\server\\share\\pcnx','\\\\?\\C:\\pcnx','\\\\?\\UNC\\server\\share\\pcnx'];
 const refuse=['C:node.exe','C:relative\\mcp.mjs','\\relative\\mcp.mjs','/relative/mcp.mjs','relative\\mcp.mjs','\\\\server','','   ',5];
 await writeFile(cases,JSON.stringify([...accept.map(v=>({v,want:true})),...refuse.map(v=>({v,want:false}))]));
 await writeFile(helper,`param([string]$Common,[string]$Cases)\n. $Common\nforeach ($c in (Get-Content -LiteralPath $Cases -Raw | ConvertFrom-Json)) { "$([bool]$c.want)|$(Test-PCNXFullyQualifiedPath $c.v)|$($c.v)" }\n`);
 const rows=(await ps(helper,['-Common',common,'-Cases',cases])).stdout.split(/\r?\n/).filter(Boolean);
 assert.equal(rows.length,accept.length+refuse.length,rows.join('\n'));
 assert.deepEqual(rows.filter(r=>{const [want,got]=r.split('|');return want!==got;}),[]);
});

test('the registration preflight refuses a partially qualified divine-pcnx mcp.mjs, command, PCNX_PYTHON, state or downloads path (Claude Code and Codex), and accepts drive-absolute and UNC ones',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),rel=path.join(dir,'pcnx-releases','0.15.0-aaaaaaa'),helper=path.join(dir,'preflight.ps1'),manifest=path.join(dir,'manifest.json'),absent=path.join(dir,'codex','absent.toml');
 t.after(()=>cleanup(dir));
 const mcp=p=>path.join(p,'outputs','pcnx-report-runner','mcp.mjs');
 const driveRel=p=>'C:'+p.slice(3),rootRel=p=>p.slice(2);
 const claude=(o={})=>JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:o.command??process.execPath,args:[o.mcp??mcp(rel)],env:{PCNX_PYTHON:o.python??process.execPath,PCNX_STATE_DIR:o.state??path.join(dir,'state'),...(o.downloads===undefined?{}:{PCNX_DOWNLOADS_DIR:o.downloads})}}}});
 const toml=(mcpPath,extra='')=>`[mcp_servers.divine-pcnx]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(mcpPath)}]\n${extra}`;
 const cases=[];let n=0;
 const add=async(label,want,claudeText,codexText)=>{const c=path.join(dir,`claude-${n}.json`),x=path.join(dir,`codex-${n}.toml`);n++;await writeFile(c,claudeText??'{"mcpServers":{}}');if(codexText!==undefined)await writeFile(x,codexText);cases.push({label,want,claude:c,codex:codexText===undefined?absent:x});};
 const share='\\\\server\\share';
 await add('Claude absolute','ACCEPTED',claude());
 await add('Claude UNC','ACCEPTED',claude({mcp:`${share}\\pcnx-releases\\0.15.0-aaaaaaa\\outputs\\pcnx-report-runner\\mcp.mjs`,command:`${share}\\runtime\\node.exe`,python:`${share}\\runtime\\python.exe`,state:`${share}\\pcnx-state`,downloads:`${share}\\downloads`}));
 await add('Claude drive-relative mcp.mjs','REFUSED',claude({mcp:driveRel(mcp(rel))}));
 await add('Claude root-relative mcp.mjs','REFUSED',claude({mcp:rootRel(mcp(rel))}));
 await add('Claude bare node command','REFUSED',claude({command:'node'}));
 await add('Claude relative PCNX_PYTHON','REFUSED',claude({python:'python'}));
 await add('Claude drive-relative PCNX_STATE_DIR','REFUSED',claude({state:driveRel(path.join(dir,'state'))}));
 await add('Claude root-relative PCNX_DOWNLOADS_DIR','REFUSED',claude({downloads:rootRel(path.join(dir,'downloads'))}));
 await add('Codex absolute','ACCEPTED',null,toml(mcp(rel)));
 await add('Codex drive-relative mcp.mjs','REFUSED',null,toml(driveRel(mcp(rel))));
 await add('Codex root-relative PCNX_STATE_DIR','REFUSED',null,toml(mcp(rel),`\n[mcp_servers.divine-pcnx.env]\nPCNX_STATE_DIR = ${tomlStr(rootRel(path.join(dir,'state')))}\n`));
 await writeFile(helper,`param([string]$Common,[string]$Manifest)\n. $Common\nforeach ($c in (Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json)) {\n try { $null = Assert-PCNXRegistrationsSupported -ClaudeConfigPath $c.claude -CodexConfigPath $c.codex; "ACCEPTED|$($c.label)|" }\n catch { "REFUSED|$($c.label)|" + ($_.Exception.Message -replace '\\s+', ' ') }\n}\n`);
 await writeFile(manifest,JSON.stringify(cases));
 const rows=(await ps(helper,['-Common',common,'-Manifest',manifest])).stdout.split(/\r?\n/).filter(Boolean);
 assert.equal(rows.length,cases.length,rows.join('\n'));
 cases.forEach((c,i)=>{const [got,label,msg]=rows[i].split('|');assert.equal(label,c.label,rows[i]);assert.equal(got,c.want,rows[i]);if(c.want==='REFUSED')assert.match(msg,/fully[\s|]+qualified path/,rows[i]);});
});

test('PCNX_STATE_DIR and PCNX_PYTHON set in the environment must be fully qualified',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),helper=path.join(dir,'env-probe.ps1');
 t.after(()=>cleanup(dir));
 await writeFile(helper,`param([string]$Common,[string]$Probe)\n. $Common\nif ($Probe -eq 'state') { try { $null = Get-PCNXStateDir -AppDir $PSScriptRoot; 'ACCEPTED' } catch { 'REFUSED' } }\nelse { try { $null = Resolve-PCNXPython -AppDir $PSScriptRoot; 'ACCEPTED' } catch { 'REFUSED' } }\n`);
 const run=async(probe,env)=>(await ps(helper,['-Common',common,'-Probe',probe],env)).stdout.trim();
 assert.equal(await run('state',{PCNX_STATE_DIR:'C:state'}),'REFUSED');
 assert.equal(await run('state',{PCNX_STATE_DIR:path.join(dir,'state')}),'ACCEPTED');
 assert.equal(await run('python',{PCNX_PYTHON:'python.exe'}),'REFUSED');
 assert.equal(await run('python',{PCNX_PYTHON:process.execPath}),'ACCEPTED');
});

test('prune refuses, removing nothing, when the Claude Code registration names its release by a drive-relative path',{skip:process.platform!=='win32'},async t=>{
 const dir=await fixture(),releases=path.join(dir,'pcnx-releases'),cfg=path.join(dir,'claude.json'),codexCfg=path.join(dir,'codex','config.toml');
 t.after(()=>cleanup(dir));
 await mkdir(releases,{recursive:true});
 const current=await makeRelease(releases,'0.15.0-aaaaaaa','0.15.0');
 const old=await makeRelease(releases,'0.14.4-ddddddd','0.14.4');
 // Drive-relative: it would resolve against the cwd of the maintenance process, so the release it runs would go unrecognised.
 await writeFile(cfg,JSON.stringify({mcpServers:{'divine-pcnx':{type:'stdio',command:process.execPath,args:['C:'+path.join(current,'outputs','pcnx-report-runner','mcp.mjs').slice(3)],env:{PCNX_STATE_DIR:path.join(dir,'state')}}}}));
 const prune=['-Keep','1','-ReleasesRoot',releases,'-ClaudeConfigPath',cfg,'-CodexConfigPath',codexCfg];
 const dry=await ps(pruneScript,prune).then(()=>null,e=>e);
 assert.ok(dry,'the dry run must refuse');
 assert.match(dry.stderr+dry.stdout,/fully[\s|]+qualified path/);
 const applied=await ps(pruneScript,[...prune,'-Apply']).then(()=>null,e=>e);
 assert.ok(applied,'-Apply must refuse');
 assert.equal(await exists(old),true);
 assert.equal(await exists(current),true);
});
