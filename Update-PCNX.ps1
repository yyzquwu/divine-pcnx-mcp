param([string]$Repo, [string]$ConfigPath, [switch]$SkipDependencies)
$ErrorActionPreference = 'Stop'
$cur = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
if (!$Repo) { $Repo = $cur.repository }
if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw 'Provide the private repository as -Repo OWNER/REPO.' }
$gh = Get-Command gh.exe -ErrorAction SilentlyContinue
if (!$gh) { throw 'Install GitHub CLI from https://cli.github.com, then run gh auth login once.' }
$app = Join-Path $PSScriptRoot 'outputs\pcnx-report-runner'
$busy = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains($app) -and $_.CommandLine -match '(mcp|server)\.mjs' }
if ($busy) { throw 'Close Codex and stop this PCNX service while idle before updating.' }
$conn = Join-Path $PSScriptRoot 'work\pcnx-runner\private\connection.json'
if (Test-Path -LiteralPath $conn) {
    $c = Get-Content -LiteralPath $conn -Raw | ConvertFrom-Json
    if ($c.base -match '^http://127\.0\.0\.1:\d+$') {
        $active = $false
        try { $null = Invoke-RestMethod "$($c.base)/api/health" -Headers @{'X-PCNX-Token'=$c.token} -TimeoutSec 2; $active = $true } catch {}
        if ($active) { throw 'The PCNX service is still running. Stop it while idle before updating.' }
    }
}
$tmp = Join-Path $PSScriptRoot ('work\update-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
& $gh.Source release download --repo $Repo --pattern 'pcnx-mcp-windows.zip' --pattern 'SHA256SUMS.txt' --dir $tmp
if ($LASTEXITCODE) { throw 'Release download failed. Verify gh auth status and private repository access.' }
$zip = Join-Path $tmp 'pcnx-mcp-windows.zip'
$expected = ((Get-Content -LiteralPath (Join-Path $tmp 'SHA256SUMS.txt')) | Where-Object { $_ -match '  pcnx-mcp-windows\.zip$' }) -replace '  .*$', ''
if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Release checksum failed.' }
$pkg = Join-Path $tmp 'package'
Expand-Archive -LiteralPath $zip -DestinationPath $pkg
$new = Get-Content -LiteralPath (Join-Path $pkg 'manifest.json') -Raw | ConvertFrom-Json
if ($new.repository -ne $Repo) { throw 'Release repository does not match.' }
$prefix = [IO.Path]::GetFullPath($pkg) + '\'
foreach ($f in $new.files) {
    $path = [IO.Path]::GetFullPath((Join-Path $pkg $f.path))
    if (!$path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $f.path -match '(^|/)(work|downloads|node_modules)/|\.(sqlite|dpapi|csv|pdf|png|xlsx)|connection\.json') { throw 'Unexpected release file path.' }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $f.sha256) { throw "File checksum failed: $($f.path)" }
}
$backup = Join-Path $tmp 'previous-software'
New-Item -ItemType Directory -Force -Path $backup | Out-Null
$paths = @($new.files.path) + 'manifest.json'
foreach ($rel in $paths) {
    $dst = Join-Path $PSScriptRoot $rel
    if (Test-Path -LiteralPath $dst) {
        $bak = Join-Path $backup $rel
        New-Item -ItemType Directory -Force -Path (Split-Path $bak) | Out-Null
        Copy-Item -LiteralPath $dst -Destination $bak
    }
    if ($rel -eq 'outputs/pcnx-report-runner/config.json' -and (Test-Path -LiteralPath $dst)) { continue }
    New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
    Copy-Item -LiteralPath (Join-Path $pkg $rel) -Destination $dst -Force
}
& (Join-Path $PSScriptRoot 'Install-PCNX.ps1') -ConfigPath $ConfigPath -SkipDependencies:$SkipDependencies
Write-Output "Updated to PCNX MCP $($new.version). Previous software is saved at $backup."
