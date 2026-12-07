param([Parameter(Mandatory)][string]$PackagePath, [string]$ChecksumPath, [string]$SourceRoot)
# Runs under Windows PowerShell 5.1 (Update PCNX.cmd) and PowerShell 7 (Build-PCNX.ps1) with the same verdicts and messages.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
# JSON as PowerShell 7's ConvertFrom-Json reads it. On 5.1 ConvertFrom-Json hands a top-level array over whole, so its elements
# are passed on one by one, as PowerShell 7 does. -Table gives keys compared exactly and allows the empty key package-lock.json
# uses for the root package (PowerShell 7: -AsHashtable; 5.1, whose ConvertFrom-Json refuses an empty key: the .NET Framework
# JSON reader, its objects copied into ordered tables with exact keys, where a missing key reads as $null as in PowerShell 7).
function Read-Json([string]$Text, [switch]$Table) {
    if ($PSVersionTable.PSVersion.Major -ge 6) { if ($Table) { return $Text | ConvertFrom-Json -AsHashtable } else { return $Text | ConvertFrom-Json } }
    if ($Table) {
        Add-Type -AssemblyName System.Web.Extensions
        $reader = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        $reader.MaxJsonLength = [int]::MaxValue; $reader.RecursionLimit = 1024
        $value = Copy-JsonTable $reader.DeserializeObject($Text)
    } else { $value = $Text | ConvertFrom-Json }
    if ($value -is [array]) { foreach ($item in $value) { , $item } } else { , $value }
}
function Copy-JsonTable($Value) {
    if ($Value -is [Collections.Generic.IDictionary[string,object]]) {
        $table = New-Object System.Collections.Specialized.OrderedDictionary ([StringComparer]::Ordinal)
        foreach ($key in $Value.Keys) { $table[$key] = Copy-JsonTable $Value[$key] }
        return , $table
    }
    if ($Value -is [array]) { $list = New-Object 'object[]' $Value.Count; for ($i = 0; $i -lt $Value.Count; $i++) { $list[$i] = Copy-JsonTable $Value[$i] }; return , $list }
    return $Value
}
$helpers = @('.gitignore','README.md','Install-PCNX.ps1','Install PCNX.cmd','Start PCNX.cmd','Update-PCNX.ps1','Update PCNX.cmd','requirements.txt','Build-PCNX.ps1','Verify-PCNXPackage.ps1','Test-PCNXInstall.ps1','Rollback-PCNX.ps1','Prune-PCNXReleases.ps1')
if (!$ChecksumPath) { $ChecksumPath = Join-Path (Split-Path $PackagePath) 'SHA256SUMS.txt' }
$expected = @((Get-Content -LiteralPath $ChecksumPath) | Where-Object { $_ -match '^[a-fA-F0-9]{64}  pcnx-mcp-windows\.zip$' })
if ($expected.Count -ne 1 -or (Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash -ne $expected[0].Substring(0,64)) { throw 'Release checksum failed.' }
$zip = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($PackagePath))
try {
    $files = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $zip.Entries) {
        $rel = $entry.FullName
        if ($rel.Contains('\') -or $rel.StartsWith('/') -or $rel -match '(^|/)\.{1,2}(/|$)|:|(^|/)(work|downloads|node_modules|private|sessions?)/|\.(sqlite(?:-wal|-shm)?|db|dpapi|csv|pdf|png|xlsx|log|zip)$|(^|/)(connection|credentials?|session|login|archive-worker|workflow-bridge)\.json$') { throw 'Unexpected release file path.' }
        $allowed = $rel -in @($helpers + 'manifest.json') -or $rel -match '^outputs/pcnx-report-runner/[^/]+\.(mjs|js|ps1|cmd|css|html|py)$' -or $rel -in @('outputs/pcnx-report-runner/README.md','outputs/pcnx-report-runner/package.json','outputs/pcnx-report-runner/package-lock.json','outputs/pcnx-report-runner/config.json','outputs/pcnx-report-runner/requirements-pdf.txt')
        if (!$allowed -or $files.ContainsKey($rel)) { throw 'Unexpected or duplicate release file.' }
        $files.Add($rel, $entry)
    }
    function Read-Entry($entry) { $reader = [IO.StreamReader]::new($entry.Open(),[Text.Encoding]::UTF8); try { $reader.ReadToEnd() } finally { $reader.Dispose() } }
    if (!$files.ContainsKey('manifest.json')) { throw 'Release manifest is missing.' }
    $manifest = Read-Json (Read-Entry $files['manifest.json'])
    $declared = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $manifest.files) {
        if (!$declared.Add($item.path) -or !$files.ContainsKey($item.path) -or $item.path -eq 'manifest.json' -or $item.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid manifest entry.' }
        $stream = $files[$item.path].Open(); $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose(); $sha.Dispose() }
        if ($hash -ne $item.sha256) { throw "Manifest hash failed: $($item.path)" }
        if ($SourceRoot -and (Get-FileHash -LiteralPath (Join-Path $SourceRoot $item.path) -Algorithm SHA256).Hash -ne $hash) { throw "Packaged source differs: $($item.path)" }
    }
    if ($files.Count -ne $declared.Count + 1) { throw 'Release contains undeclared files.' }
    foreach ($rel in $helpers) { if (!$declared.Contains($rel)) { throw "Required helper missing: $rel" } }
    if ($SourceRoot) { foreach ($file in Get-ChildItem -LiteralPath (Join-Path $SourceRoot 'outputs\pcnx-report-runner') -Filter '*.mjs' -File) { if (!$declared.Contains('outputs/pcnx-report-runner/' + $file.Name)) { throw 'An MCP source module is missing from the release.' } } }
    $package = Read-Json (Read-Entry $files['outputs/pcnx-report-runner/package.json'])
    $lock = Read-Json (Read-Entry $files['outputs/pcnx-report-runner/package-lock.json']) -Table
    if ($manifest.version -ne $package.version -or $lock.version -ne $package.version -or $lock['packages']['']['version'] -ne $package.version) { throw 'Release versions do not match.' }
    $public = Read-Json (Read-Entry $files['outputs/pcnx-report-runner/config.json'])
    if (@($public.PSObject.Properties).Count -ne 6 -or $public.private_directory -cne '../../work/pcnx-runner/private' -or $public.credential_file -cne 'login.dpapi' -or $public.session_file -cne 'session.dpapi' -or $public.auto_sign_in -ne $true -or $public.reuse_session -ne $true -or $public.headless -ne $true) { throw 'Release config is not the generic public template.' }
    [pscustomobject]@{version=$manifest.version;files=$declared.Count;sha256=(Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash.ToLowerInvariant();verified=$true} | ConvertTo-Json -Compress
} finally { $zip.Dispose() }
