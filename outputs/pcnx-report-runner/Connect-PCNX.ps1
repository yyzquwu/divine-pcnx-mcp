$ErrorActionPreference = 'Stop'
$null = & (Join-Path $PSScriptRoot 'Start.ps1') -NoOpen
. (Join-Path $PSScriptRoot 'PCNX-Common.ps1')
$path = Join-Path (Get-PCNXStateDir -AppDir $PSScriptRoot) 'private\connection.json'
$conn = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
$s = Invoke-RestMethod "$($conn.base)/api/session/open" -Method Post -Headers @{'X-PCNX-Token'=$conn.token} -ContentType 'application/json' -Body '{"interactive":true}' -TimeoutSec 240
Write-Output $s.message
if ($s.state -ne 'ready') { Write-Output 'Complete any required verification in the PCNX window. Normal routing and queued work will resume automatically.' }
