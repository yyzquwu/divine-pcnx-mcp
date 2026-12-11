#requires -Version 7.2
# Prepares a Devin Windows session for live read-only PCNX checks. It does not contact PCNX.
#  - Adds session_identifier_sha256 (from the Devin secret PCNX_SESSION_IDENTIFIER_SHA256) to the runner's config.json,
#    then marks config.json skip-worktree so the session copy is never committed. -Restore undoes both.
#  - Saves the "login" vault entry the connector checks for. The connector only tests that the entry exists (it never
#    reads or types it), so the entry holds a routing flag, not a password. Anson signs in himself in the Desktop tab.
param([switch]$Restore)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { Write-Output 'setup-live: not Windows; live PCNX checks run only in Windows sessions. Nothing changed.'; exit 0 }
$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'outputs\pcnx-report-runner'
$configPath = Join-Path $app 'config.json'

if ($Restore) {
    & git -C $repo update-index --no-skip-worktree -- outputs/pcnx-report-runner/config.json
    & git -C $repo checkout -- outputs/pcnx-report-runner/config.json
    Write-Output 'setup-live: config.json restored to the committed template.'
    exit 0
}

$hash = "$env:PCNX_SESSION_IDENTIFIER_SHA256".Trim().ToLowerInvariant()
if ($hash -notmatch '^[0-9a-f]{64}$') {
    Write-Output 'setup-live: the Devin secret PCNX_SESSION_IDENTIFIER_SHA256 is missing or not a 64-character hex hash. Ask Anson to add it. Nothing changed.'
    exit 2
}

$cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -AsHashtable
$cfg['session_identifier_sha256'] = $hash
& git -C $repo update-index --skip-worktree -- outputs/pcnx-report-runner/config.json
[IO.File]::WriteAllText($configPath, ($cfg | ConvertTo-Json) + "`n", [Text.UTF8Encoding]::new($false))

$privateDir = [IO.Path]::GetFullPath((Join-Path $app $cfg['private_directory']))
New-Item -ItemType Directory -Force -Path $privateDir | Out-Null
$loginFile = Join-Path $privateDir $cfg['credential_file']
if (-not (Test-Path -LiteralPath $loginFile)) {
    '{"routing_only":true}' | powershell.exe -NoProfile -NonInteractive -File (Join-Path $app 'Vault.ps1') -Mode save -Path $loginFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'setup-live: the routing flag could not be saved with Windows account encryption.' }
}
Write-Output 'setup-live: ready. Next: run outputs\pcnx-report-runner\Connect-PCNX.ps1 and ask Anson to finish sign-in in the Desktop tab.'
Write-Output 'setup-live: before running Build-PCNX.ps1 in this session, run .devin\setup-live.ps1 -Restore (the build accepts only the generic config template).'
