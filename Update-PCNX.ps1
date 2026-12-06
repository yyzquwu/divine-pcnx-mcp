param([string]$Repo, [string]$ConfigPath, [string]$ClaudeConfigPath, [string]$StateDir, [string]$DownloadsDir, [switch]$SkipDependencies)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'outputs\pcnx-report-runner\PCNX-Common.ps1')
$cur = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
if (!$Repo) { $Repo = $cur.repository }
if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw 'Provide the private repository as -Repo OWNER/REPO.' }
# Keep the data where the registrations already put it. Checked before any download: a conflict refuses with nothing changed.
$claudeCfg = if ($ClaudeConfigPath) { $ClaudeConfigPath } else { Join-Path $env:USERPROFILE '.claude.json' }
$codexCfg = if ($ConfigPath) { $ConfigPath } elseif ($env:CODEX_HOME) { Join-Path $env:CODEX_HOME 'config.toml' } else { Join-Path $env:USERPROFILE '.codex\config.toml' }
# Preflight before the download, the file copies and the Install call: an unsupported registration stops the update here.
Assert-PCNXRegistrationsSupported -ClaudeConfigPath $claudeCfg -CodexConfigPath $codexCfg

# A manifest path must be a plain relative path as Build-PCNX writes it: names separated by '/', no backslash, drive, colon or
# leading '/', no empty, '.' or '..' name, no name ending in '.' or ' ' (Windows drops those, so 'config.json.' would be
# config.json), no '~' (8.3 short-name aliases), no character Windows forbids in a file name and no device name (CON, NUL, COM1...).
# Every path Build-PCNX emits is such a path. This check runs after Verify-PCNXPackage.ps1 (below), as a second line of defence.
function Test-PCNXUpdatePath($Path) {
    if ($Path -isnot [string] -or !$Path) { return $false }
    $bad = [IO.Path]::GetInvalidFileNameChars()
    foreach ($name in $Path.Split('/')) {
        if (!$name -or $name -eq '.' -or $name -eq '..' -or $name.EndsWith('.') -or $name.EndsWith(' ') -or $name.Contains('~') -or $name.IndexOfAny($bad) -ge 0) { return $false }
        if ($name -match '^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)') { return $false }
    }
    return $true
}

$loc = Get-PCNXCurrentLocations -ClaudeConfigPath $claudeCfg -CodexConfigPath $codexCfg -IgnoreState:([bool]$StateDir) -IgnoreDownloads:([bool]$DownloadsDir)
if (!$StateDir) { $StateDir = $loc.StateDir }
if (!$DownloadsDir) { $DownloadsDir = $loc.DownloadsDir }
Write-Output "Data folders for the update: state $(if ($StateDir) { $StateDir } else { '(new default)' })$(if ($DownloadsDir) { ", downloads $DownloadsDir" })"
# PCNX_GH names a GitHub CLI other than gh.exe on PATH (same override style as PCNX_NODE and PCNX_PYTHON).
$ghSource = if ($env:PCNX_GH) { $env:PCNX_GH } else { (Get-Command gh.exe -ErrorAction SilentlyContinue).Source }
if (!$ghSource) { throw 'Install GitHub CLI from https://cli.github.com, then run gh auth login once.' }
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
$verifier = Join-Path $PSScriptRoot 'Verify-PCNXPackage.ps1'
if (!(Test-Path -LiteralPath $verifier -PathType Leaf)) { throw 'Verify-PCNXPackage.ps1 is missing from this release, so a download could not be checked. Nothing was changed.' }
$work = Join-Path $PSScriptRoot 'work'
$madeWork = !(Test-Path -LiteralPath $work)
$tmp = Join-Path $PSScriptRoot ('work\update-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
& $ghSource release download --repo $Repo --pattern 'pcnx-mcp-windows.zip' --pattern 'SHA256SUMS.txt' --dir $tmp
if ($LASTEXITCODE) { throw 'Release download failed. Verify gh auth status and private repository access.' }
$zip = Join-Path $tmp 'pcnx-mcp-windows.zip'
# The package and its checksum file pass Verify-PCNXPackage.ps1 (this release's copy, run by this same PowerShell) before anything
# is backed up or replaced. If they do not, the download folder is removed again and the release is exactly as it was.
try { $null = & $verifier -PackagePath $zip -ChecksumPath (Join-Path $tmp 'SHA256SUMS.txt') }
catch {
    $why = $_.Exception.Message
    # A JSON reader's own error can quote a whole damaged file; the reason is kept to its first 300 characters.
    if ($why.Length -gt 300) { $why = $why.Substring(0, 300) + ' ...' }
    $msg = "The downloaded release did not pass verification, so the update stopped and nothing was changed: $why"
    try {
        Remove-Item -LiteralPath $tmp -Recurse -Force
        if ($madeWork -and !(Get-ChildItem -LiteralPath $work -Force | Select-Object -First 1)) { Remove-Item -LiteralPath $work }
    } catch { $msg = "The downloaded release did not pass verification, so the update stopped before any software file was replaced: $why The downloaded files could not be removed from $tmp." }
    throw $msg
}
$expected = ((Get-Content -LiteralPath (Join-Path $tmp 'SHA256SUMS.txt')) | Where-Object { $_ -match '  pcnx-mcp-windows\.zip$' }) -replace '  .*$', ''
if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Release checksum failed.' }
$pkg = Join-Path $tmp 'package'
Expand-Archive -LiteralPath $zip -DestinationPath $pkg
$new = Get-Content -LiteralPath (Join-Path $pkg 'manifest.json') -Raw | ConvertFrom-Json
if ($new.repository -ne $Repo) { throw 'Release repository does not match.' }
$prefix = [IO.Path]::GetFullPath($pkg) + '\'
# Every destination must resolve inside this release; the local config is recognised by its resolved path, not one spelling.
$releaseRoot = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
$localConfig = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'outputs\pcnx-report-runner\config.json'))
foreach ($f in $new.files) {
    if (!(Test-PCNXUpdatePath $f.path)) { throw 'Unexpected release file path.' }
    $path = [IO.Path]::GetFullPath((Join-Path $pkg $f.path))
    if (!$path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $f.path -match '(^|/)(work|downloads|node_modules)/|\.(sqlite|dpapi|csv|pdf|png|xlsx)|connection\.json') { throw 'Unexpected release file path.' }
    $target = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot $f.path))
    if (!$target.StartsWith($releaseRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected release file path.' }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $f.sha256) { throw "File checksum failed: $($f.path)" }
}
$backup = Join-Path $tmp 'previous-software'
New-Item -ItemType Directory -Force -Path $backup | Out-Null
$paths = @($new.files.path) + 'manifest.json'
# 1. Back up every file that will be replaced before replacing any, so a failure here leaves the release unchanged. A destination
# named twice (another spelling of the same file) is backed up and copied once: copying it again would only repeat the same bytes.
$plan = New-Object System.Collections.ArrayList
$planned = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
try {
    foreach ($rel in $paths) {
        $dst = Join-Path $PSScriptRoot $rel
        if (!$planned.Add([IO.Path]::GetFullPath($dst))) { continue }
        $had = Test-Path -LiteralPath $dst
        $bak = Join-Path $backup $rel
        if ($had) {
            New-Item -ItemType Directory -Force -Path (Split-Path $bak) | Out-Null
            Copy-Item -LiteralPath $dst -Destination $bak
        }
        $keep = $had -and [string]::Equals([IO.Path]::GetFullPath($dst), $localConfig, [StringComparison]::OrdinalIgnoreCase)
        $null = $plan.Add([pscustomobject]@{ Rel = $rel; Dst = $dst; Bak = $bak; Had = $had; Keep = $keep })
    }
} catch { throw "Update stopped before any software file was replaced: $($_.Exception.Message) This release is unchanged. Backup folder (partial): $backup" }
# 2. Replace the files, then run the packaged Install. On any failure the replaced files are put back from the backup (files the
# update added are removed, with folders it created when empty) and the message says where the backup is.
$touched = New-Object System.Collections.ArrayList
$createdDirs = New-Object System.Collections.ArrayList
try {
    foreach ($p in $plan) {
        if ($p.Keep) { continue }
        $null = $touched.Add($p)
        $missing = @(); $d = Split-Path $p.Dst
        while ($d -and !(Test-Path -LiteralPath $d)) { $missing = @($d) + $missing; $d = Split-Path $d }
        foreach ($m in $missing) { $null = $createdDirs.Add($m) }
        New-Item -ItemType Directory -Force -Path (Split-Path $p.Dst) | Out-Null
        Copy-Item -LiteralPath (Join-Path $pkg $p.Rel) -Destination $p.Dst -Force
    }
    & (Join-Path $PSScriptRoot 'Install-PCNX.ps1') -ConfigPath $ConfigPath -ClaudeConfigPath $ClaudeConfigPath -StateDir $StateDir -DownloadsDir $DownloadsDir -SkipDependencies:$SkipDependencies
} catch {
    $why = $_.Exception.Message
    $problems = New-Object System.Collections.ArrayList
    foreach ($p in $touched) {
        try {
            if ($p.Had) {
                if (!(Test-Path -LiteralPath $p.Dst) -or (Get-FileHash -LiteralPath $p.Dst -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $p.Bak -Algorithm SHA256).Hash) { Copy-Item -LiteralPath $p.Bak -Destination $p.Dst -Force }
            } elseif (Test-Path -LiteralPath $p.Dst) { Remove-Item -LiteralPath $p.Dst -Force }
        } catch { $null = $problems.Add("$($p.Rel): $($_.Exception.Message)") }
    }
    for ($i = $createdDirs.Count - 1; $i -ge 0; $i--) {
        $d = $createdDirs[$i]
        if ((Test-Path -LiteralPath $d) -and !(Get-ChildItem -LiteralPath $d -Force | Select-Object -First 1)) { try { Remove-Item -LiteralPath $d } catch {} }
    }
    if (!$problems.Count) { throw "Update to PCNX MCP $($new.version) failed, so the previous software files were put back. Previous software is saved at $backup. $why" }
    throw "Update to PCNX MCP $($new.version) failed AND these files could not be put back: $($problems -join '; '). Copy them from $backup. $why"
}
Write-Output "Updated to PCNX MCP $($new.version). Previous software is saved at $backup."
