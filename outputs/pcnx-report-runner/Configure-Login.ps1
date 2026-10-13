$ErrorActionPreference = 'Stop'
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$cfg = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
$privateDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot $cfg.private_directory))
$cred = Get-Credential -Message 'Save your PCNX enterprise login for this Windows account'
if (!$cred) { exit }
$payload = @{username=$cred.UserName;password=$cred.GetNetworkCredential().Password} | ConvertTo-Json -Compress
$helper = Join-Path $PSScriptRoot 'Vault.ps1'
$file = Join-Path $privateDir $cfg.credential_file
$payload | powershell.exe -NoProfile -NonInteractive -File $helper -Mode save -Path $file | Out-Null
$payload = $null
if ($LASTEXITCODE -ne 0) { throw 'The encrypted login could not be saved.' }
Write-Output 'PCNX login saved with Windows account encryption. Restart the runner to use an updated login.'
