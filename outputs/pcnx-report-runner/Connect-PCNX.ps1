$ErrorActionPreference = 'Stop'
$null = & (Join-Path $PSScriptRoot 'Start.ps1') -NoOpen
$path = Join-Path $PSScriptRoot '..\..\work\pcnx-runner\private\connection.json'
$conn = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
$s = Invoke-RestMethod "$($conn.base)/api/session/open" -Method Post -Headers @{'X-PCNX-Token'=$conn.token} -ContentType 'application/json' -Body '{}' -TimeoutSec 120
Write-Output $s.message
if ($s.state -ne 'ready') { Write-Output 'Complete verification in the PCNX window, then run this command again before exporting.' }
