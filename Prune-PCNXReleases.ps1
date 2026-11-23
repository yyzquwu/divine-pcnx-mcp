# Removes old PCNX release folders. DRY RUN unless -Apply is given.
#   .\Prune-PCNXReleases.ps1                 show what would be removed (keeps the newest 3)
#   .\Prune-PCNXReleases.ps1 -Keep 5 -Apply  delete everything else that is safe to delete
# Prune only removes self-contained, code-only, unregistered releases; releases that link to shared data are always kept.
# A release is removed only when ALL of these hold, and they are evaluated again immediately before each deletion:
#   - it is not among the newest -Keep releases, is not the release this script runs from, and is not the release a
#     Claude Code or Codex registration runs (compared as written and fully resolved);
#   - no registered state or downloads folder lies inside it, contains it, or is reached through it: PCNX_STATE_DIR,
#     PCNX_DOWNLOADS_DIR, and the default work\pcnx-runner and outputs\pcnx-report-runner\downloads of the release a
#     registration runs (each as written, fully resolved, and through every junction on the way);
#   - the tree holds no junction or symlink, no work or private folder, no downloads folder with content, and no database,
#     WAL, DPAPI, CSV or XLSX file;
#   - no node process is running from it.
# If a registration cannot be read with certainty (invalid JSON or TOML, or a divine-pcnx entry with an unrecognised layout),
# the run is refused before any further release is removed.
[CmdletBinding()]
param(
    [ValidateRange(1, 1000)][int]$Keep = 3,
    [switch]$Apply,
    [string]$ReleasesRoot = (Split-Path $PSScriptRoot -Parent),
    [string]$ClaudeConfigPath = (Join-Path $env:USERPROFILE '.claude.json'),
    [string]$CodexConfigPath = $(if ($env:CODEX_HOME) { Join-Path $env:CODEX_HOME 'config.toml' } else { Join-Path $env:USERPROFILE '.codex\config.toml' })
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'outputs\pcnx-report-runner\PCNX-Common.ps1')

function Same-Path($a, $b) {
    if (!$a -or !$b) { return $false }
    return [string]::Equals((Get-PCNXCanonicalPath $a).TrimEnd('\'), (Get-PCNXCanonicalPath $b).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)
}

# Registrations, the folders they protect, links and running node processes, read fresh. Refuses the whole run when a
# registration cannot be read with certainty. Taken again right before each deletion.
function Get-PCNXPruneContext {
    try {
        Assert-PCNXRegistrationsSupported -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath
        $regs = @(Get-PCNXAllRegistrations -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath)
    } catch {
        throw "Prune refused before removing any further release: $($_.Exception.Message) Repair or remove that registration, then re-run."
    }
    [pscustomobject]@{
        Registered = @($regs | ForEach-Object { Get-PCNXPlainForms $_.Root })
        Protected = @($regs | ForEach-Object { Get-PCNXProtectedForms $_ })
        Links = if (Test-Path -LiteralPath $ReleasesRoot) { @(Get-ChildItem -LiteralPath $ReleasesRoot -Force -Directory | Where-Object { Test-PCNXReparse $_.FullName } | ForEach-Object { $_.FullName }) } else { @() }
        Running = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine } | ForEach-Object { $_.CommandLine })
    }
}

# Why a release must stay or must not be touched right now. Null when it may be removed. Index is its place in the newest-first list.
function Get-PCNXPruneHold([string]$ReleaseDir, [int]$Index, $Context) {
    if ($Index -lt $Keep) { return "keep: newest $Keep" }
    if (Test-PCNXReparse $ReleaseDir) { return 'skip: is a link, not a release folder' }
    if (Same-Path $PSScriptRoot $ReleaseDir) { return 'keep: this release' }
    $own = Get-PCNXPlainForms $ReleaseDir
    if (Test-PCNXFormsOverlap $own $Context.Registered) { return 'keep: registered' }
    if (Test-PCNXFormsOverlap $own $Context.Protected) { return 'keep: holds a registered state or downloads folder' }
    $unsafe = Get-PCNXReleaseUnsafeReason $ReleaseDir
    if ($unsafe) { return "keep: $unsafe" }
    # A process may have been started through a link that resolves to this release.
    $needles = @($ReleaseDir, (Get-PCNXCanonicalPath $ReleaseDir)) + @($Context.Links | Where-Object { Same-Path $_ $ReleaseDir })
    foreach ($cmd in $Context.Running) {
        foreach ($n in $needles) { if ($cmd.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return 'skip: node process running from it' } }
    }
    return $null
}

$context = Get-PCNXPruneContext
$releases = Get-PCNXReleases -ReleasesRoot $ReleasesRoot
if (!$releases) { Write-Output "No release folders (x.y.z-hash) found under $ReleasesRoot."; return }

$plan = for ($i = 0; $i -lt $releases.Count; $i++) {
    $r = $releases[$i]
    $why = Get-PCNXPruneHold $r.Path $i $context
    $bytes = if ($why) { $null } else { Get-PCNXTreeBytes $r.Path }
    [pscustomobject]@{ Release = $r.Name; Version = $r.Version; Date = $r.Modified.ToString('yyyy-MM-dd'); Action = if ($why) { $why } else { 'remove' }; Path = $r.Path; Bytes = $bytes }
}

$plan | Select-Object Release, Version, Date, Action, @{ N = 'MB'; E = { if ($_.Bytes) { [math]::Round($_.Bytes / 1MB, 1) } else { '' } } } | Format-Table -AutoSize | Out-String -Width 200 | Write-Output
$remove = @($plan | Where-Object { $_.Action -eq 'remove' })
$totalMb = [math]::Round((($remove | Measure-Object Bytes -Sum).Sum) / 1MB, 1)
if (!$Apply) {
    Write-Output "DRY RUN: would remove $($remove.Count) release(s), about $totalMb MB. Re-run with -Apply to delete."
    return
}
$removed = 0
foreach ($r in $remove) {
    # Every rule is evaluated again for each release: registrations, links, processes, the folder's contents and its place in
    # the newest-first list. A change since the plan keeps it, and a registration that has become unreadable refuses the run.
    $fresh = Get-PCNXPruneContext
    $now = @(Get-PCNXReleases -ReleasesRoot $ReleasesRoot)
    $index = -1
    for ($i = 0; $i -lt $now.Count; $i++) { if (Same-Path $now[$i].Path $r.Path) { $index = $i; break } }
    $hold = if ($index -lt 0) { 'no longer a release folder' } else { Get-PCNXPruneHold $r.Path $index $fresh }
    if ($hold) { Write-Output "Kept $($r.Release): $hold (changed since the plan)."; continue }
    try {
        Assert-PCNXDeletableRelease $r.Path $ReleasesRoot
        Remove-PCNXReleaseTree $r.Path
        [IO.Directory]::Delete($r.Path, $false)
        $removed++
        Write-Output "Removed $($r.Release)"
    } catch {
        Write-Output "Could not fully remove $($r.Release): $($_.Exception.Message). Re-run to retry."
    }
}
Write-Output "Removed $removed of $($remove.Count) release(s)."
