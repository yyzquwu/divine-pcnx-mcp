import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,copyFile,rm} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
const run=promisify(execFile),root=fileURLToPath(new URL('../../',import.meta.url)),pwsh=process.env.PCNX_POWERSHELL??path.join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe');
const helpers=['.gitignore','README.md','OPTIMIZATION.md','Install-PCNX.ps1','Install PCNX.cmd','Start PCNX.cmd','Update-PCNX.ps1','Update PCNX.cmd','requirements.txt','Build-PCNX.ps1','Verify-PCNXPackage.ps1','Test-PCNXInstall.ps1','Rollback-PCNX.ps1','Prune-PCNXReleases.ps1'];
const opts={timeout:30000,windowsHide:true,maxBuffer:1024*1024},hash=b=>createHash('sha256').update(b).digest('hex');
test('source package is deterministic, complete and rejects altered manifests, undeclared data and private config',{skip:process.platform!=='win32'},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'pcnx-release-')),app=path.join(dir,'outputs/pcnx-report-runner'),out=path.join(dir,'work/release');t.after(()=>rm(dir,{recursive:true,force:true}));await mkdir(app,{recursive:true});
 for(const f of helpers)await copyFile(path.join(root,f),path.join(dir,f));
 await copyFile(path.join(root,'outputs/pcnx-report-runner/config.json'),path.join(app,'config.json'));
 await writeFile(path.join(app,'mcp.mjs'),'// synthetic source\n');await writeFile(path.join(app,'new-module.mjs'),'// newly added source\n');await writeFile(path.join(app,'README.md'),'Synthetic package fixture\n');
 await writeFile(path.join(app,'THREAT-MODEL-0154.md'),'Synthetic public threat model\n');
 await writeFile(path.join(app,'package.json'),JSON.stringify({version:'1.2.3'}));await writeFile(path.join(app,'package-lock.json'),JSON.stringify({version:'1.2.3',packages:{'':{version:'1.2.3'}}}));await writeFile(path.join(dir,'manifest.json'),JSON.stringify({repository:'fixture/repo'}));
 await mkdir(path.join(app,'downloads'),{recursive:true});for(const f of ['private.json','reports.sqlite','session.dpapi','connection.json','downloads/patient.csv'])await writeFile(path.join(app,f),'SYNTHETIC PRIVATE SENTINEL');
 const build=()=>run(pwsh,['-NoProfile','-File',path.join(dir,'Build-PCNX.ps1'),'-OutputDirectory',out,'-SourceDateEpoch','1000000000'],opts),zip=path.join(out,'pcnx-mcp-windows.zip');
 await build();const first=await readFile(zip);await build();assert.equal(hash(await readFile(zip)),hash(first));
 const manifest=JSON.parse(await readFile(path.join(dir,'manifest.json')));assert.ok(manifest.files.some(f=>f.path.endsWith('/new-module.mjs')));assert.ok(manifest.files.some(f=>f.path.endsWith('/THREAT-MODEL-0154.md')));assert.equal(manifest.files.length,helpers.length+7);assert.ok(manifest.files.every(f=>!/(sqlite|dpapi|private\.json|connection\.json|patient\.csv)$/.test(f.path)));
 const mutate=path.join(dir,'mutate.ps1');await writeFile(mutate,`param($Zip,$Sum,$Mode)\nAdd-Type -AssemblyName System.IO.Compression\n$z=[IO.Compression.ZipFile]::Open($Zip,[IO.Compression.ZipArchiveMode]::Update)\ntry{if($Mode -eq 'hash'){$z.GetEntry('outputs/pcnx-report-runner/mcp.mjs').Delete();$e=$z.CreateEntry('outputs/pcnx-report-runner/mcp.mjs')}elseif($Mode -eq 'traversal'){$e=$z.CreateEntry('../escape.mjs')}else{$e=$z.CreateEntry('outputs/pcnx-report-runner/private.json')};$s=[IO.StreamWriter]::new($e.Open());$s.Write('SYNTHETIC TAMPER');$s.Dispose()}finally{$z.Dispose()}\n[IO.File]::WriteAllText($Sum,(Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLower()+'  pcnx-mcp-windows.zip'+[Environment]::NewLine)\n`);
 const verify=()=>run(pwsh,['-NoProfile','-File',path.join(dir,'Verify-PCNXPackage.ps1'),'-PackagePath',zip],opts);
 for(const mode of ['hash','undeclared','traversal']){await build();await run(pwsh,['-NoProfile','-File',mutate,'-Zip',zip,'-Sum',path.join(out,'SHA256SUMS.txt'),'-Mode',mode],opts);await assert.rejects(verify,e=>/Manifest hash failed|Unexpected or duplicate release file|Unexpected release file path/.test(e.stderr));}
 const config=JSON.parse(await readFile(path.join(app,'config.json')));await writeFile(path.join(app,'config.json'),JSON.stringify({...config,private_directory:'C:/private'}));await assert.rejects(build,e=>/generic public config template/.test(e.stderr));
});
