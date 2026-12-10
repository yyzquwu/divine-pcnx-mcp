param([switch]$NoOpen)
$ErrorActionPreference = 'Stop'
if ($env:PCNX_SIMULATOR -ceq '1') { throw 'Start the offline simulator directly with npm start to keep the installed service separate.' }
. (Join-Path $PSScriptRoot 'PCNX-Common.ps1')
$appDir = $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $appDir 'package.json') -Raw | ConvertFrom-Json).version
$stateDir = Get-PCNXStateDir -AppDir $appDir
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$env:PCNX_STATE_DIR = $stateDir
$node = Resolve-PCNXNode
$python = Resolve-PCNXPython -AppDir $appDir
$env:PCNX_PYTHON = $python.Path
Write-Output "PCNX $version runtime: node $($node.Path) [$($node.Source)]"
Write-Output "PCNX $version runtime: python $($python.Path) [$($python.Source)]"
$rtDir = Get-PCNXCodexRuntime
if (Test-Path -LiteralPath (Join-Path $rtDir 'node_modules\playwright')) { $env:PCNX_NODE_MODULES = Join-Path $rtDir 'node_modules' }

# A different release may hold port 4127. Ask it to stop gracefully (busy -> clear exit; never force-kill).
$handover = Invoke-PCNXHandover -StateDir $stateDir -TargetVersion $version -TargetApp $appDir
if ($handover -eq 'stopped') { Write-Output 'Stopped the previous PCNX service after a graceful shutdown.' }
$ready = $handover -eq 'current'
if (!$ready) {
    $proc = Start-Process -FilePath $node.Path -ArgumentList ('"{0}"' -f (Join-Path $appDir 'server.mjs')) -WorkingDirectory $appDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $stateDir 'server.log') -RedirectStandardError (Join-Path $stateDir 'server-error.log') -PassThru
    $readyBy = (Get-Date).AddSeconds(45)
    while ((Get-Date) -lt $readyBy) {
        Start-Sleep -Milliseconds 200
        $h = Get-PCNXHealth $stateDir
        if (Test-PCNXServiceIdentity $h $appDir $version) { $ready = $true; break }
        if ($proc.HasExited) { throw "Runner could not start. See $stateDir\server-error.log" }
    }
}
if (!$ready) { throw 'Runner did not become available. Check that local port 4127 is free.' }
$conn = Get-PCNXConnection $stateDir
if (!$NoOpen) { Start-Process "$($conn.base)/#token=$($conn.token)" }
Write-Output 'PCNX Report Runner is ready on this computer (port 4127).'
