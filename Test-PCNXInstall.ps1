#requires -Version 7.2
param([Parameter(Mandatory)][string]$PackagePath, [int]$ExpectedTools=32)
$ErrorActionPreference = 'Stop'
$state = Join-Path $PSScriptRoot 'work'
$test = Join-Path $state ('install-check-' + [guid]::NewGuid().ToString('N'))
$clean = Join-Path $test 'clean'
New-Item -ItemType Directory -Force -Path $clean | Out-Null
Expand-Archive -LiteralPath $PackagePath -DestinationPath $clean
$config = Join-Path $test 'codex-config.toml'
$claudeConfig = Join-Path $test 'claude.json'
$unrelated = "[mcp_servers.unrelated]`ncommand = `"unrelated-sentinel`"`n`n[unrelated_settings]`nmarker = `"keep-exactly`"`n"
[IO.File]::WriteAllText($config,$unrelated)
# Never let the verifier write the real ~/.claude.json: point Claude registration at a fixture.
& (Join-Path $clean 'Install-PCNX.ps1') -ConfigPath $config -ClaudeConfigPath $claudeConfig
$claudeRegistered = (Get-Content -LiteralPath $claudeConfig -Raw | ConvertFrom-Json).mcpServers.'divine-pcnx'
if ($claudeRegistered.type -ne 'stdio' -or $claudeRegistered.env.PCNX_TOOLSET -ne 'compact') { throw 'Claude Code registration fixture was not written.' }
$registered = [IO.File]::ReadAllText($config)
if (!$registered.StartsWith($unrelated.TrimEnd()) -or ([regex]::Matches($registered,'(?m)^\[mcp_servers\.divine-pcnx\]')).Count -ne 1) { throw 'Clean install damaged unrelated Codex configuration.' }
$app = Join-Path $clean 'outputs\pcnx-report-runner'
$protected = [ordered]@{}
foreach ($rel in @('work/pcnx-runner/private/reports.sqlite','work/pcnx-runner/private/session.dpapi','work/pcnx-runner/private/login.dpapi','work/pcnx-runner/private/archive-worker.json','work/pcnx-runner/private/workflow-bridge.json','outputs/pcnx-report-runner/config.json')) {
    $file = Join-Path $clean $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $file) | Out-Null
    [IO.File]::WriteAllText($file,'{"synthetic":"private-preservation-sentinel"}')
    $protected[$rel] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
}
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$node = if ($nodeCommand) { $nodeCommand.Source } else { Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' }
$preserveProbe = Join-Path $test 'private-store-preservation.mjs'
$preserveCode = @'
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {pathToFileURL} from 'node:url';
const app=process.argv[2],file=path.join(app,'../../work/pcnx-runner/private/reports.sqlite'),{Store}=await import(pathToFileURL(path.join(app,'store.mjs')).href);
if(process.argv[3]==='prepare')fs.unlinkSync(file);
const s=new Store(file);try{
 if(process.argv[3]==='prepare'){s.save({id:'preserved-private-job',filters:{report:'census',programs:['ALL']},state:'failed',code:'REPORT_DATE_REVIEW_REQUIRED',private_sentinel:'keep-exactly'});s.queueReview(true);}
 assert.equal(s.queueReview(),true);assert.equal(s.job('preserved-private-job').private_sentinel,'keep-exactly');assert.equal(s.job('preserved-private-job').code,'REPORT_DATE_REVIEW_REQUIRED');
}finally{s.close();}
'@
[IO.File]::WriteAllText($preserveProbe,$preserveCode)
& $node $preserveProbe $app prepare
if ($LASTEXITCODE) { throw 'Private SQLite preservation fixture could not be prepared.' }
$protected['work/pcnx-runner/private/reports.sqlite'] = (Get-FileHash -LiteralPath (Join-Path $clean 'work/pcnx-runner/private/reports.sqlite') -Algorithm SHA256).Hash
[IO.File]::WriteAllText((Join-Path $app 'mcp.mjs'),'old software synthetic sentinel')
$fakeBin = Join-Path $test 'fake-bin'; New-Item -ItemType Directory -Force -Path $fakeBin | Out-Null
Copy-Item -LiteralPath $node -Destination (Join-Path $fakeBin 'gh.exe')
$fixture = Join-Path $test 'fake-gh.mjs'
$fixtureCode = @'
import fs from 'node:fs';import path from 'node:path';
if(path.basename(process.execPath).toLowerCase()==='gh.exe'){
 const a=process.argv.slice(1),i=a.indexOf('--dir');if(path.basename(a[0])!=='release'||a[1]!=='download'||i<0)throw Error('Unexpected fake gh call');
 for(const f of ['pcnx-mcp-windows.zip','SHA256SUMS.txt'])fs.copyFileSync(path.join(process.env.PCNX_RELEASE_FIXTURE,f),path.join(a[i+1],f));
 process.exit(0);
}
'@
[IO.File]::WriteAllText($fixture,$fixtureCode)
$oldPath=$env:PATH; $oldOptions=$env:NODE_OPTIONS; $oldFixture=$env:PCNX_RELEASE_FIXTURE
try {
    $env:PATH=$fakeBin+';'+$oldPath
    $env:NODE_OPTIONS='--import='+([Uri]$fixture).AbsoluteUri
    $env:PCNX_RELEASE_FIXTURE=Split-Path ([IO.Path]::GetFullPath($PackagePath))
    & (Join-Path $clean 'Update-PCNX.ps1') -ConfigPath $config -ClaudeConfigPath $claudeConfig -SkipDependencies
} finally { $env:PATH=$oldPath; $env:NODE_OPTIONS=$oldOptions; $env:PCNX_RELEASE_FIXTURE=$oldFixture }
foreach ($rel in $protected.Keys) { if ((Get-FileHash -LiteralPath (Join-Path $clean $rel) -Algorithm SHA256).Hash -ne $protected[$rel]) { throw "Update damaged private state: $rel" } }
& $node $preserveProbe $app verify
if ($LASTEXITCODE) { throw 'Update lost the durable report-review hold or prior private job fields.' }
$registered = [IO.File]::ReadAllText($config)
$backups = @(Get-ChildItem -LiteralPath $test -Filter 'codex-config.toml.pcnx-*.bak' | Sort-Object Name)
if (!$registered.StartsWith($unrelated.TrimEnd()) -or ([regex]::Matches($registered,'(?m)^\[mcp_servers\.divine-pcnx\]')).Count -ne 1 -or $backups.Count -lt 2 -or [IO.File]::ReadAllText($backups[-1].FullName) -notmatch '(?m)^\[mcp_servers\.divine-pcnx\]') { throw 'Update damaged Codex registration or omitted its backup.' }
$manifest = Get-Content -LiteralPath (Join-Path $clean 'manifest.json') -Raw | ConvertFrom-Json
$mcpHash = ($manifest.files | Where-Object path -eq 'outputs/pcnx-report-runner/mcp.mjs').sha256
if ((Get-FileHash -LiteralPath (Join-Path $app 'mcp.mjs') -Algorithm SHA256).Hash -ne $mcpHash) { throw 'Update did not replace old software.' }
$probe = Join-Path $test 'installed-probe.mjs'
$probeCode = @'
import assert from 'node:assert/strict';import path from 'node:path';import {pathToFileURL} from 'node:url';
import {mkdtemp,writeFile} from 'node:fs/promises';
const app=process.argv[2],load=p=>import(pathToFileURL(path.join(app,p)).href);
const {Client}=await load('node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'),{StdioClientTransport}=await load('node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'),{createServer}=await load('server.mjs'),{key}=await load('store.mjs');
const stateDir=await mkdtemp(path.join(app,'../../work/synthetic-installed-probe-')),server=await createServer({port:0,stateDir,runner:{status:async()=>({state:'ready'}),close:async()=>{},run:()=>{throw Error('Unexpected live browser work');}}}),client=new Client({name:'package-verification',version:'1'});server.queue.paused=true;
try{
 const {provider,programs}=await load('report.mjs');
 const site=programs[0],filters={report:'census',programs:[site],start_date:'2026-01-01',end_date:'2026-10-20',format:'csv'};
 for(const [id,status] of [['before','Active'],['after','Discharged']]){
   const name=id+'.csv', file=path.join(stateDir,name);
   const csv=['Census Report','Provider Site Admission Dates: 01/01/2026 - 10/20/2026','"Provider: '+provider+'"','Program(s): '+site,
     'Patient ID,Program,Patient Status,Site Admission Date,Date of Discharge',['00123',site,status,'01/02/2026',id==='after'?'10/20/2026':''].join(',')].join('\r\n');
   await writeFile(file,csv);
   await writeFile(file+'.json',JSON.stringify({...filters,provider,records:1,generated_at:new Date().toISOString()}));
   await server.store.ingest({id,filters,result:{name,format:'csv',records:1}},stateDir);
 }
 const legacy={...server.store.batch('before'),id:'legacy'};
 delete legacy.attachment_date_proof;
 server.store.db.prepare('INSERT INTO batches VALUES (?,?,?,?,?)').run(legacy.id,legacy.report,key(filters),legacy.generated_at,JSON.stringify(legacy));
 await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(app,'mcp.mjs')],env:{...process.env,PCNX_CONNECTION_FILE:path.join(stateDir,'private/connection.json')},stderr:'pipe'}));
 assert.equal(client.getServerVersion().version,process.argv[3]);assert.equal((await client.listTools()).tools.length,+process.argv[4]);
 const compare=before=>client.callTool({name:'pcnx_snapshot_changes',arguments:{domain:'admissions',before_snapshot_id:before,after_snapshot_id:'after'}});
 const body=q=>q.structuredContent??JSON.parse(q.content[0].text);
 const q=await compare('before');assert.ok(!q.isError,JSON.stringify(q));assert.equal(body(q).totals.changed_patients,1);assert.equal(body(q).patients[0].patid,'00123');
 const held=await compare('legacy');assert.ok(held.isError);assert.equal(body(held).code,'ATTACHMENT_DATE_REVIEW_REQUIRED');
 console.log(JSON.stringify({version:client.getServerVersion().version,tools:+process.argv[4],worker_comparison:true,live_browser_calls:0}));
}finally{await client.close();await server.close();}
'@
[IO.File]::WriteAllText($probe,$probeCode)
& $node $probe $app $manifest.version $ExpectedTools
if ($LASTEXITCODE) { throw 'Installed MCP handshake/read-only worker verification failed.' }
$pdfPy = Join-Path $clean 'python\Scripts\python.exe'
$pdfCode = @'
import sys,json,subprocess,pymupdf as f
d=f.open()
for s in ['SYNTHETIC PACKAGE PDF PAGE ONE','SYNTHETIC PAGE TWO']: d.new_page().insert_text((72,72),s)
d.save(sys.argv[2]);o=subprocess.check_output([sys.executable,sys.argv[1],sys.argv[2]],text=True);p=json.loads(o.split('PCNX_PDF_JSON=',1)[1]);assert len(p)==2 and 'PAGE TWO' in p[1]['text']
print(json.dumps({'pdf_pages':len(p),'pymupdf':f.__version__,'verified':True}))
'@
& $pdfPy -c $pdfCode (Join-Path $app 'pdf_text.py') (Join-Path $test 'synthetic.pdf')
if ($LASTEXITCODE) { throw 'Installed PDF extraction failed.' }
$npmCli = Join-Path $clean 'work\npm\package\bin\npm-cli.js'
$npmVersion = if (Test-Path -LiteralPath $npmCli) { & $node $npmCli --version } else { & (Get-Command npm.cmd).Source --version }
$result = [ordered]@{package_sha256=(Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash.ToLowerInvariant();version=$manifest.version;clean_install=$true;dependencies='fresh npm ci and pinned PyMuPDF install';node_version=(& $node --version);npm_version=$npmVersion;npm_fallback_used=(Test-Path -LiteralPath $npmCli);pymupdf_version=(& $pdfPy -c 'import pymupdf;print(pymupdf.__version__)');fake_release_update=$true;private_files_preserved=$protected.Count;durable_report_review_preserved=$true;prior_job_private_fields_preserved=$true;codex_unrelated_preserved=$true;codex_section_count=1;codex_backup_verified=$true;installed_mcp_tools=$ExpectedTools;installed_mcp_version=$manifest.version;worker_comparison_verified=$true;synthetic_pdf_pages=2;live_registration_changed=$false;live_service_changed=$false;fixture=$test}
$result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $state 'install-verification.json') -Encoding utf8
$result | ConvertTo-Json -Depth 5
