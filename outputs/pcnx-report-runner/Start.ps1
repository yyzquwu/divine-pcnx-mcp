param([switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$appDir = $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $appDir 'package.json') -Raw | ConvertFrom-Json).version
$stateDir = [IO.Path]::GetFullPath((Join-Path $appDir '..\..\work\pcnx-runner'))
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$rtDir = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $rtDir 'bin\node.exe' }
if (!(Test-Path -LiteralPath $nodeExe)) { throw 'Node.js is required. Install Node.js LTS, then run this launcher again.' }
if (Test-Path -LiteralPath (Join-Path $rtDir 'node_modules\playwright')) { $env:PCNX_NODE_MODULES = Join-Path $rtDir 'node_modules' }
$connFile = Join-Path $stateDir 'private\connection.json'
$ready = $false
if (Test-Path -LiteralPath $connFile) {
    $conn = Get-Content -LiteralPath $connFile -Raw | ConvertFrom-Json
    try { $s = Invoke-RestMethod "$($conn.base)/api/health" -Headers @{'X-PCNX-Token'=$conn.token} -TimeoutSec 3; $ready = $s.version -eq $version } catch {}
}
if (!$ready) {
    $proc = Start-Process -FilePath $nodeExe -ArgumentList ('"{0}"' -f (Join-Path $appDir 'server.mjs')) -WorkingDirectory $appDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $stateDir 'server.log') -RedirectStandardError (Join-Path $stateDir 'server-error.log') -PassThru
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 200
        if (Test-Path -LiteralPath $connFile) {
            $conn = Get-Content -LiteralPath $connFile -Raw | ConvertFrom-Json
            try { $s = Invoke-RestMethod "$($conn.base)/api/health" -Headers @{'X-PCNX-Token'=$conn.token} -TimeoutSec 2; $ready = $s.version -eq $version; if($ready){break} } catch {}
        }
        if ($proc.HasExited) { throw "Runner could not start. See $stateDir\server-error.log" }
    }
}
if (!$ready) { throw 'Runner did not become available. Check that local port 4127 is free.' }
if (!$NoOpen) { Start-Process "$($conn.base)/#token=$($conn.token)" }
Write-Output 'PCNX Report Runner is ready on this computer (port 4127).'
