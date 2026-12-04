# Lists installed PCNX releases, or re-points Claude Code and Codex to one of them.
#   .\Rollback-PCNX.ps1                 list releases (default, changes nothing)
#   .\Rollback-PCNX.ps1 -To 0.14.6-07c36cfddd5e -WhatIf   show the plan only
#   .\Rollback-PCNX.ps1 -To 0.14.6-07c36cfddd5e           re-point, then hand over gracefully
# A pre-0.15 target ignores PCNX_STATE_DIR and PCNX_DOWNLOADS_DIR, so it would use its own folders. That is refused unless -AllowStateSwitch is given.
# Claude Code and Codex must agree on both folders; if they do not, -StateDir / -DownloadsDir choose the folder explicitly.
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$To,
    [string]$ReleasesRoot = (Split-Path $PSScriptRoot -Parent),
    [string]$ClaudeConfigPath = (Join-Path $env:USERPROFILE '.claude.json'),
    [string]$CodexConfigPath = $(if ($env:CODEX_HOME) { Join-Path $env:CODEX_HOME 'config.toml' } else { Join-Path $env:USERPROFILE '.codex\config.toml' }),
    [int]$WaitSeconds = 30,
    [string]$StateDir,
    [string]$DownloadsDir,
    [switch]$AllowStateSwitch
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'outputs\pcnx-report-runner\PCNX-Common.ps1')

function Same-Path($a, $b) {
    if (!$a -or !$b) { return $false }
    return [string]::Equals((Get-PCNXCanonicalPath $a).TrimEnd('\'), (Get-PCNXCanonicalPath $b).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)
}

# Preflight: an unsupported Claude Code or Codex registration stops here, before any output, shutdown or config write.
Assert-PCNXRegistrationsSupported -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath

# Same helpers as in Install-PCNX.ps1 (defined after the preflight): exact config bytes, put back only while the file still holds
# what this run wrote, and a plain statement of which release each client is on.
function Get-PCNXBytesKey($Bytes) { if ($null -eq $Bytes) { return '<absent>' } return [Convert]::ToBase64String([byte[]]$Bytes) }
function Read-PCNXConfigBytesKey([string]$Path) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return '<absent>' }
    return [Convert]::ToBase64String([IO.File]::ReadAllBytes($Path))
}
function Restore-PCNXConfigBytes($Saved, [string]$WrittenKey) {
    try {
        $now = Read-PCNXConfigBytesKey $Saved.Path
        if ($now -ceq (Get-PCNXBytesKey $Saved.Bytes)) { return $null }
        if ($now -cne $WrittenKey) { return "$($Saved.Path) changed after this run wrote it, so it was not overwritten." }
        if ($Saved.Existed) {
            $tmp = "$($Saved.Path).pcnx-restore-$([guid]::NewGuid().ToString('N')).tmp"
            try { [IO.File]::WriteAllBytes($tmp, [byte[]]$Saved.Bytes); [IO.File]::Replace($tmp, $Saved.Path, [NullString]::Value) }
            finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } }
        } else { [IO.File]::Delete($Saved.Path) }
        if ((Read-PCNXConfigBytesKey $Saved.Path) -cne (Get-PCNXBytesKey $Saved.Bytes)) { return "$($Saved.Path) did not read back as it was." }
        return $null
    } catch { return "$($Saved.Path) could not be put back: $($_.Exception.Message)" }
}
function Get-PCNXRegistrationState([string]$CodexConfigPath, [string]$ClaudeConfigPath) {
    $codexNow = '(no divine-pcnx registration)'
    try { $e = Get-PCNXCodexEntry -ConfigPath $CodexConfigPath; if ($e -and $e.Mcp) { $codexNow = Get-PCNXReleaseRootFromMcp $e.Mcp } } catch { $codexNow = "(unreadable: $($_.Exception.Message))" }
    $claudeNow = '(no divine-pcnx registration)'
    try { $e = Get-PCNXClaudeEntry -ConfigPath $ClaudeConfigPath; if ($e -and $e.args) { $claudeNow = Get-PCNXReleaseRootFromMcp (@($e.args)[0]) } } catch { $claudeNow = "(unreadable: $($_.Exception.Message))" }
    return "Codex is now on $codexNow; Claude Code is now on $claudeNow."
}

$releases = Get-PCNXReleases -ReleasesRoot $ReleasesRoot
$claude = Get-PCNXClaudeEntry -ConfigPath $ClaudeConfigPath
$codex = Get-PCNXCodexEntry -ConfigPath $CodexConfigPath
$claudeRoot = if ($claude -and $claude.args) { Get-PCNXReleaseRootFromMcp ($claude.args | Select-Object -First 1) } else { $null }
$codexRoot = if ($codex -and $codex.Mcp) { Get-PCNXReleaseRootFromMcp $codex.Mcp } else { $null }
if ($To -and $claudeRoot -and $codexRoot -and !(Same-Path $claudeRoot $codexRoot)) { throw 'Registrations name different source releases; reconcile them before rollback.' }

if (!$To) {
    if (!$releases) { Write-Output "No release folders (x.y.z-hash) found under $ReleasesRoot."; return }
    $rows = foreach ($r in $releases) {
        [pscustomobject]@{
            Release = $r.Name
            Version = $r.Version
            Date = $r.Modified.ToString('yyyy-MM-dd HH:mm')
            Claude = if (Same-Path $claudeRoot $r.Path) { 'registered' } else { '' }
            Codex = if (Same-Path $codexRoot $r.Path) { 'registered' } else { '' }
        }
    }
    $rows | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
    Write-Output "Claude Code points to: $(if ($claudeRoot) { $claudeRoot } else { '(not registered)' })"
    Write-Output "Codex points to:       $(if ($codexRoot) { $codexRoot } else { '(not registered)' })"
    Write-Output 'List only. To switch: .\Rollback-PCNX.ps1 -To <Release> (add -WhatIf to preview).'
    return
}

$target = $releases | Where-Object { $_.Name -eq $To } | Select-Object -First 1
if (!$target) { throw "No release named $To under $ReleasesRoot. Run without -To to list releases." }
if (Test-PCNXReparse $target.Path) { throw "$To is a link, not a release folder. Roll back to the real folder." }
$targetApp = Join-Path $target.Path 'outputs\pcnx-report-runner'
$mcp = Join-Path $targetApp 'mcp.mjs'
if (!(Test-Path -LiteralPath $mcp -PathType Leaf)) { throw "$To has no mcp.mjs; it cannot be used as a rollback target." }
# Every check runs before the early return, any output, the shutdown and any config write.
# Current folders from both registrations; throws if Claude Code and Codex disagree. A folder passed explicitly is not compared.
$loc = Get-PCNXCurrentLocations -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath -IgnoreState:([bool]$StateDir) -IgnoreDownloads:([bool]$DownloadsDir)
# Keep the data locations the registrations already use; a rollback must never move data.
# Legacy registrations carry no PCNX_STATE_DIR or PCNX_DOWNLOADS_DIR, so the release they point to supplies the defaults.
$currentRoot = if ($claudeRoot) { $claudeRoot } elseif ($codexRoot) { $codexRoot } else { $PSScriptRoot }
$curState = if ($StateDir) { [IO.Path]::GetFullPath($StateDir) }
    elseif ($loc.StateDir) { $loc.StateDir }
    else { Get-PCNXStateDir -AppDir (Join-Path $PSScriptRoot 'outputs\pcnx-report-runner') }
$curDownloads = if ($DownloadsDir) { [IO.Path]::GetFullPath($DownloadsDir) }
    elseif ($loc.DownloadsDir) { $loc.DownloadsDir }
    else { Join-Path $currentRoot 'outputs\pcnx-report-runner\downloads' }
# The target must keep the same state and downloads folders the registrations use (a pre-0.15 target ignores both env vars).
$targetState = Get-PCNXReleaseStateDir -ReleaseDir $target.Path -Version $target.Version -SelectedStateDir $curState
$targetDownloads = Get-PCNXReleaseDownloadsDir -ReleaseDir $target.Path -Version $target.Version -SelectedDownloadsDir $curDownloads
$stateSwitch = !(Same-Path $targetState $curState)
$downloadsSwitch = !(Same-Path $targetDownloads $curDownloads)
$switches = @()
if ($stateSwitch) { $switches += "it keeps its state in $targetState, not $curState" }
if ($downloadsSwitch) { $switches += "it keeps its downloads in $targetDownloads, not $curDownloads" }
if ($switches -and !$AllowStateSwitch) {
    throw "Refusing to roll back to $($To): $($switches -join '; '). Releases before 0.15 ignore PCNX_STATE_DIR and PCNX_DOWNLOADS_DIR. Nothing was changed. Re-run with -AllowStateSwitch only if you deliberately want that data location."
}
# Registration equality alone is not evidence that the intended build is serving.
$py = Get-PCNXReleasePython -ReleaseDir $target.Path
if (!$py) {
    $py = (Resolve-PCNXBasePython).Path
    Write-Output "Note: $To has no venv; PCNX_PYTHON will use the base interpreter $py."
}
$node = Resolve-PCNXNode
# Only 0.15+ targets are given PCNX_DOWNLOADS_DIR; a pre-0.15 target ignores it and its own folder is already the one in use.
$writeDownloads = if (Test-PCNXReleaseHonoursDataEnv $target.Version) { $curDownloads } else { $null }
$stateNote = if ($stateSwitch) { "$To will use its own state $targetState, not $curState (-AllowStateSwitch)" } else { "state stays at $curState" }
$downloadsNote = if ($downloadsSwitch) { "$To will use its own downloads $targetDownloads, not $curDownloads (-AllowStateSwitch)" } else { "downloads stay at $curDownloads" }
$plan = "Re-point Claude Code and Codex to $To ($($target.Version)); $stateNote; $downloadsNote; stop any other running PCNX service gracefully."
if (!$PSCmdlet.ShouldProcess($To, $plan)) { Write-Output "WhatIf: $plan"; return }
if ($stateSwitch) { Write-Warning $stateNote }
if ($downloadsSwitch) { Write-Warning $downloadsNote }

# 1. Graceful handover first. A busy (409) or old service throws here, before any config is touched.
$handover = Invoke-PCNXHandover -StateDir $curState -TargetVersion $target.Version -TargetApp $targetApp -SourceApp (Join-Path $currentRoot 'outputs\pcnx-report-runner') -WaitSeconds $WaitSeconds
Write-Output "Service handover: $handover."

# 2. Re-point registrations that exist. Each write keeps a backup. Both change or neither: if the Codex write fails after Claude Code
# was re-pointed, the Claude Code file is put back to the exact bytes claude-config.mjs replaced (its backup), or, if Claude Code
# changed the file since, its saved entry is put back. The lines below are printed only after both writes, in the same order.
$claudeScript = Join-Path $PSScriptRoot 'outputs\pcnx-report-runner\claude-config.mjs'
if ($claude) {
    # The running release's claude-config.mjs writes the registration; the older target may not ship one.
    $res = Set-PCNXClaudeRegistration -ConfigPath $ClaudeConfigPath -NodePath $node.Path -McpPath $mcp -PythonPath $py -StateDir $curState -DownloadsDir $writeDownloads -ScriptPath $claudeScript -Version $target.Version
    # What this run wrote; unreadable here = unknown, so a later restore puts the saved entry back instead of bytes.
    $claudeWrittenKey = $null
    try { $claudeWrittenKey = Read-PCNXConfigBytesKey $ClaudeConfigPath } catch {}
}
if ($codex) {
    try {
        $null = Set-PCNXCodexRegistration -ConfigPath $CodexConfigPath -NodePath $node.Path -McpPath $mcp -PythonPath $py -StateDir $curState -DownloadsDir $writeDownloads
    } catch {
        $why = $_.Exception.Message
        if (!$claude) { throw }
        $service = if ($handover -eq 'stopped') { 'The running PCNX service was stopped for the handover and was not started again.' } else { "Service handover: $handover; no service was started." }
        $problem = $null
        try {
            $bytes = $null
            if ($res.backup) { $bytes = [IO.File]::ReadAllBytes($res.backup) }
            $problem = Restore-PCNXConfigBytes ([pscustomobject]@{ Path = $ClaudeConfigPath; Existed = [bool]$res.backup; Bytes = $bytes }) $claudeWrittenKey
        } catch { $problem = "The Claude Code backup $($res.backup) could not be read: $($_.Exception.Message)" }
        if ($problem) {
            $fix = Restore-PCNXRegistrations -CodexConfigPath $CodexConfigPath -ClaudeConfigPath $ClaudeConfigPath -OldCodex $null -OldClaude $claude -ClaudeScriptPath $claudeScript
            $problem = if ($fix.Ok) { $null } else { "$problem $($fix.Problems -join ' ')" }
        }
        if (!$problem) { throw "Codex registration failed, so Claude Code was put back on $claudeRoot as it was; neither client was re-pointed to $To. $service $why" }
        throw "Codex registration failed AND Claude Code could not be put back ($problem). $(Get-PCNXRegistrationState $CodexConfigPath $ClaudeConfigPath) $service Check $ClaudeConfigPath and $CodexConfigPath. $why"
    }
}
if ($claude) { Write-Output "Claude Code re-pointed to $To. Backup: $($res.backup)" } else { Write-Output 'Claude Code: divine-pcnx is not registered; skipped.' }
if ($codex) { Write-Output "Codex re-pointed to $To. Reopen Codex to load it." } else { Write-Output 'Codex: divine-pcnx is not registered; skipped.' }
$env:PCNX_NODE=$node.Path;$env:PCNX_PYTHON=$py;$env:PCNX_DOWNLOADS_DIR=$targetDownloads
Start-PCNXVerified -App $targetApp -Version $target.Version -StateDir $targetState -WaitSeconds $WaitSeconds
Write-Output "Done. $To is running with verified release identity and clean billing ownership."
