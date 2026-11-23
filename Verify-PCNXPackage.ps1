#requires -Version 7.2
param([Parameter(Mandatory)][string]$PackagePath, [string]$ChecksumPath, [string]$SourceRoot)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$helpers = @('.gitignore','README.md','OPTIMIZATION.md','Install-PCNX.ps1','Install PCNX.cmd','Start PCNX.cmd','Update-PCNX.ps1','Update PCNX.cmd','requirements.txt','Build-PCNX.ps1','Verify-PCNXPackage.ps1','Test-PCNXInstall.ps1','Rollback-PCNX.ps1','Prune-PCNXReleases.ps1')
if (!$ChecksumPath) { $ChecksumPath = Join-Path (Split-Path $PackagePath) 'SHA256SUMS.txt' }
$expected = @((Get-Content -LiteralPath $ChecksumPath) | Where-Object { $_ -match '^[a-fA-F0-9]{64}  pcnx-mcp-windows\.zip$' })
if ($expected.Count -ne 1 -or (Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash -ne $expected[0].Substring(0,64)) { throw 'Release checksum failed.' }
$zip = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($PackagePath))
try {
    $files = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $zip.Entries) {
        $rel = $entry.FullName
        if ($rel.Contains('\') -or $rel.StartsWith('/') -or $rel -match '(^|/)\.{1,2}(/|$)|:|(^|/)(work|downloads|node_modules|private|sessions?)/|\.(sqlite(?:-wal|-shm)?|db|dpapi|csv|pdf|png|xlsx|log|zip)$|(^|/)(connection|credentials?|session|login|archive-worker|workflow-bridge)\.json$') { throw 'Unexpected release file path.' }
        $allowed = $rel -in @($helpers + 'manifest.json') -or $rel -match '^outputs/pcnx-report-runner/[^/]+\.(mjs|js|ps1|cmd|css|html|py)$' -or $rel -in @('outputs/pcnx-report-runner/README.md','outputs/pcnx-report-runner/THREAT-MODEL-0154.md','outputs/pcnx-report-runner/package.json','outputs/pcnx-report-runner/package-lock.json','outputs/pcnx-report-runner/config.json','outputs/pcnx-report-runner/requirements-pdf.txt')
        if (!$allowed -or !$files.TryAdd($rel,$entry)) { throw 'Unexpected or duplicate release file.' }
    }
    function Read-Entry($entry) { $reader = [IO.StreamReader]::new($entry.Open(),[Text.Encoding]::UTF8); try { $reader.ReadToEnd() } finally { $reader.Dispose() } }
    if (!$files.ContainsKey('manifest.json')) { throw 'Release manifest is missing.' }
    $manifest = Read-Entry $files['manifest.json'] | ConvertFrom-Json
    $declared = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $manifest.files) {
        if (!$declared.Add($item.path) -or !$files.ContainsKey($item.path) -or $item.path -eq 'manifest.json' -or $item.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid manifest entry.' }
        $stream = $files[$item.path].Open(); $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [Convert]::ToHexString($sha.ComputeHash($stream)).ToLowerInvariant() } finally { $stream.Dispose(); $sha.Dispose() }
        if ($hash -ne $item.sha256) { throw "Manifest hash failed: $($item.path)" }
        if ($SourceRoot -and (Get-FileHash -LiteralPath (Join-Path $SourceRoot $item.path) -Algorithm SHA256).Hash -ne $hash) { throw "Packaged source differs: $($item.path)" }
    }
    if ($files.Count -ne $declared.Count + 1) { throw 'Release contains undeclared files.' }
    foreach ($rel in $helpers) { if (!$declared.Contains($rel)) { throw "Required helper missing: $rel" } }
    if ($SourceRoot) { foreach ($file in Get-ChildItem -LiteralPath (Join-Path $SourceRoot 'outputs\pcnx-report-runner') -Filter '*.mjs' -File) { if (!$declared.Contains('outputs/pcnx-report-runner/' + $file.Name)) { throw 'An MCP source module is missing from the release.' } } }
    $package = Read-Entry $files['outputs/pcnx-report-runner/package.json'] | ConvertFrom-Json
    $lock = Read-Entry $files['outputs/pcnx-report-runner/package-lock.json'] | ConvertFrom-Json -AsHashtable
    if ($manifest.version -ne $package.version -or $lock.version -ne $package.version -or $lock['packages']['']['version'] -ne $package.version) { throw 'Release versions do not match.' }
    $public = Read-Entry $files['outputs/pcnx-report-runner/config.json'] | ConvertFrom-Json
    if (@($public.PSObject.Properties).Count -ne 6 -or $public.private_directory -cne '../../work/pcnx-runner/private' -or $public.credential_file -cne 'login.dpapi' -or $public.session_file -cne 'session.dpapi' -or $public.auto_sign_in -ne $true -or $public.reuse_session -ne $true -or $public.headless -ne $true) { throw 'Release config is not the generic public template.' }
    [pscustomobject]@{version=$manifest.version;files=$declared.Count;sha256=(Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash.ToLowerInvariant();verified=$true} | ConvertTo-Json -Compress
} finally { $zip.Dispose() }
