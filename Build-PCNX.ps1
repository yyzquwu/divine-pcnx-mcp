#requires -Version 7.2
param([string]$OutputDirectory = (Join-Path $PSScriptRoot 'outputs\release'), [long]$SourceDateEpoch = 0)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$app = Join-Path $PSScriptRoot 'outputs\pcnx-report-runner'
$helpers = @('.gitignore','README.md','OPTIMIZATION.md','Install-PCNX.ps1','Install PCNX.cmd','Start PCNX.cmd','Update-PCNX.ps1','Update PCNX.cmd','requirements.txt','Build-PCNX.ps1','Verify-PCNXPackage.ps1','Test-PCNXInstall.ps1','Rollback-PCNX.ps1','Prune-PCNXReleases.ps1')
$source = @(Get-ChildItem -LiteralPath $app -File | Where-Object { $_.Extension -in '.mjs','.js','.ps1','.cmd','.css','.html','.py' -or $_.Name -in 'README.md','THREAT-MODEL-0154.md','package.json','package-lock.json','config.json','requirements-pdf.txt' })
if (!$source -or 'mcp.mjs' -notin $source.Name) { throw 'PCNX source not found.' }
$paths = [string[]](@($helpers) + @($source | ForEach-Object { 'outputs/pcnx-report-runner/' + $_.Name }))
[Array]::Sort($paths, [StringComparer]::Ordinal)
$public = Get-Content -LiteralPath (Join-Path $app 'config.json') -Raw | ConvertFrom-Json
$defaults = [ordered]@{auto_sign_in=$true;reuse_session=$true;headless=$true;private_directory='../../work/pcnx-runner/private';credential_file='login.dpapi';session_file='session.dpapi'}
if (@($public.PSObject.Properties.Name).Count -ne $defaults.Count) { throw 'Only the generic public config template can be packaged.' }
foreach ($name in $defaults.Keys) { if ($public.$name -cne $defaults[$name]) { throw 'Only the generic public config template can be packaged.' } }
foreach ($rel in $paths) {
    $file = Get-Item -LiteralPath (Join-Path $PSScriptRoot $rel)
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Release inputs cannot be links.' }
    if (Select-String -LiteralPath $file.FullName -Quiet -Pattern 'gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}') { throw 'Possible credential found; packaging stopped without displaying its content.' }
}
$package = Get-Content -LiteralPath (Join-Path $app 'package.json') -Raw | ConvertFrom-Json
$lock = Get-Content -LiteralPath (Join-Path $app 'package-lock.json') -Raw | ConvertFrom-Json -AsHashtable
if ($package.version -notmatch '^\d+\.\d+\.\d+$' -or $lock.version -ne $package.version -or $lock['packages']['']['version'] -ne $package.version) { throw 'Package and lock versions must match.' }
$previous = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
if ($previous.repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw 'Manifest repository must be OWNER/REPO.' }
if (!$SourceDateEpoch) {
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.git')) { $SourceDateEpoch = [long](& git -C $PSScriptRoot show -s --format=%ct HEAD); if ($LASTEXITCODE) { throw 'Cannot read source revision date.' } }
    elseif ($previous.source_date_epoch) { $SourceDateEpoch = $previous.source_date_epoch }
}
$entries = @($paths | ForEach-Object { [ordered]@{path=$_;sha256=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $_) -Algorithm SHA256).Hash.ToLowerInvariant()} })
$manifest = [ordered]@{version=$package.version;repository=$previous.repository;built_at=[DateTimeOffset]::FromUnixTimeSeconds($SourceDateEpoch).UtcDateTime.ToString('o');source_date_epoch=$SourceDateEpoch;files=$entries} | ConvertTo-Json -Depth 8
$encoding = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'manifest.json'), $manifest + "`n", $encoding)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$zip = Join-Path ([IO.Path]::GetFullPath($OutputDirectory)) 'pcnx-mcp-windows.zip'
$all = [string[]](@($paths) + 'manifest.json'); [Array]::Sort($all, [StringComparer]::Ordinal)
$fs = [IO.File]::Open($zip,[IO.FileMode]::Create)
$archive = [IO.Compression.ZipArchive]::new($fs,[IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($rel in $all) {
        $entry = $archive.CreateEntry($rel,[IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]::new(1980,1,1,0,0,0,[TimeSpan]::Zero)
        $entry.ExternalAttributes = 0
        $stream = $entry.Open()
        try { $bytes = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $rel)); $stream.Write($bytes,0,$bytes.Length) } finally { $stream.Dispose() }
    }
} finally { $archive.Dispose(); $fs.Dispose() }
$sum = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText((Join-Path $OutputDirectory 'SHA256SUMS.txt'), "$sum  pcnx-mcp-windows.zip`n", $encoding)
& (Join-Path $PSScriptRoot 'Verify-PCNXPackage.ps1') -PackagePath $zip -ChecksumPath (Join-Path $OutputDirectory 'SHA256SUMS.txt') -SourceRoot $PSScriptRoot
Write-Output "Built PCNX MCP $($package.version): $zip"
Write-Output "SHA256: $sum"
