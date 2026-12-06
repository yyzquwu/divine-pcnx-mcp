# Shared helpers for the PCNX launcher, installer, rollback and prune scripts.
# Dot-source this file. It has no side effects beyond defining functions.
# Windows PowerShell 5.1 compatible.

function Get-PCNXRuntimeRoot {
    if ($env:DIVINE_RUNTIME) { return $env:DIVINE_RUNTIME }
    return Join-Path $env:USERPROFILE 'DivineTools\runtime'
}

function Get-PCNXCodexRuntime {
    return Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies'
}

function Find-PCNXPathCommand([string]$Name) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and $cmd.Source -notlike '*\WindowsApps\*') { return $cmd.Source }
    return $null
}

function New-PCNXRuntimeChoice([string]$Path, [string]$Source) {
    [pscustomobject]@{ Path = $Path; Source = $Source }
}

# Node order: PCNX_NODE -> <DIVINE_RUNTIME>\node\bin\node.exe -> PATH node -> Codex bundled node.
function Resolve-PCNXNode {
    if ($env:PCNX_NODE) {
        if (!(Test-Path -LiteralPath $env:PCNX_NODE -PathType Leaf)) { throw "PCNX_NODE is set but is not a file: $env:PCNX_NODE" }
        return New-PCNXRuntimeChoice $env:PCNX_NODE 'PCNX_NODE'
    }
    $stable = Join-Path (Get-PCNXRuntimeRoot) 'node\bin\node.exe'
    if (Test-Path -LiteralPath $stable -PathType Leaf) { return New-PCNXRuntimeChoice $stable 'DivineTools runtime' }
    $onPath = Find-PCNXPathCommand 'node'
    if ($onPath) { return New-PCNXRuntimeChoice $onPath 'PATH' }
    $codex = Join-Path (Get-PCNXCodexRuntime) 'node\bin\node.exe'
    if (Test-Path -LiteralPath $codex -PathType Leaf) { return New-PCNXRuntimeChoice $codex 'Codex runtime fallback' }
    throw 'Node.js is required. Install Node.js LTS (22.13 or newer), or place node.exe at <DivineTools>\runtime\node\bin\node.exe.'
}

# Base interpreter used to create a venv (never a venv itself).
function Resolve-PCNXBasePython {
    $stable = Join-Path (Get-PCNXRuntimeRoot) 'python\python.exe'
    if (Test-Path -LiteralPath $stable -PathType Leaf) { return New-PCNXRuntimeChoice $stable 'DivineTools runtime' }
    $onPath = Find-PCNXPathCommand 'python'
    if ($onPath) { return New-PCNXRuntimeChoice $onPath 'PATH' }
    $codex = Join-Path (Get-PCNXCodexRuntime) 'python\python.exe'
    if (Test-Path -LiteralPath $codex -PathType Leaf) { return New-PCNXRuntimeChoice $codex 'Codex runtime fallback' }
    throw 'Python 3.12 is required. Install it from python.org, or place python.exe at <DivineTools>\runtime\python\python.exe.'
}

# Shared PyMuPDF venv in the stable runtime (<DIVINE_RUNTIME>\pcnx-venv). Used only as a runtime Python, never as a base for venv creation.
function Resolve-PCNXRuntimeVenvPython {
    $p = Join-Path (Get-PCNXRuntimeRoot) 'pcnx-venv\Scripts\python.exe'
    if (Test-Path -LiteralPath $p -PathType Leaf) { return New-PCNXRuntimeChoice $p 'DivineTools pcnx-venv' }
    return $null
}

# Release-local venv locations: current layout (<release>\python) then the legacy junction layout (<release>\work\python).
function Get-PCNXReleasePython([string]$ReleaseDir) {
    foreach ($rel in @('python\Scripts\python.exe', 'work\python\Scripts\python.exe')) {
        $p = Join-Path $ReleaseDir $rel
        if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
    }
    return $null
}

# Runtime Python for the server. PyMuPDF lives in a venv, so venvs outrank the base interpreters:
# PCNX_PYTHON -> release venv -> <DIVINE_RUNTIME>\pcnx-venv -> <DIVINE_RUNTIME>\python -> PATH -> Codex.
function Resolve-PCNXPython([string]$AppDir) {
    if ($env:PCNX_PYTHON) {
        if (!(Test-PCNXFullyQualifiedPath $env:PCNX_PYTHON)) { throw "PCNX_PYTHON must be a fully qualified path (drive letter or UNC): $env:PCNX_PYTHON" }
        if (!(Test-Path -LiteralPath $env:PCNX_PYTHON -PathType Leaf)) { throw "PCNX_PYTHON is set but is not a file: $env:PCNX_PYTHON" }
        return New-PCNXRuntimeChoice $env:PCNX_PYTHON 'PCNX_PYTHON'
    }
    $release = Split-Path (Split-Path $AppDir -Parent) -Parent
    $venv = Get-PCNXReleasePython $release
    if ($venv) { return New-PCNXRuntimeChoice $venv 'release venv' }
    $shared = Resolve-PCNXRuntimeVenvPython
    if ($shared) { return $shared }
    return Resolve-PCNXBasePython
}

function Get-PCNXStateDir([string]$AppDir) {
    $fromEnv = Get-PCNXOptionalPath 'Environment' 'PCNX_STATE_DIR' $env:PCNX_STATE_DIR
    if ($fromEnv) { return $fromEnv }
    return [IO.Path]::GetFullPath((Join-Path $AppDir '..\..\work\pcnx-runner'))
}

# Releases before 0.15 ignore PCNX_STATE_DIR and PCNX_DOWNLOADS_DIR; 0.15+ honour both.
function Test-PCNXReleaseHonoursDataEnv([string]$Version) {
    $v = try { [version]$Version } catch { [version]'0.0.0' }
    return $v -ge [version]'0.15.0'
}

# Where a release really keeps its state once it runs. Releases before 0.15 ignore PCNX_STATE_DIR and use their own
# work\pcnx-runner (work may be a junction, so the path is canonical). 0.15+ honours the PCNX_STATE_DIR that the
# registration writes (Set-PCNXClaudeRegistration and New-PCNXCodexBlock always write it), so that is the answer.
function Get-PCNXReleaseStateDir {
    param([string]$ReleaseDir, [string]$Version, [string]$SelectedStateDir)
    if (Test-PCNXReleaseHonoursDataEnv $Version) { return $SelectedStateDir }
    return Get-PCNXCanonicalPath (Join-Path $ReleaseDir 'work\pcnx-runner')
}

# Same rule for downloads: a pre-0.15 release ignores PCNX_DOWNLOADS_DIR and writes raw exports to its own downloads folder.
function Get-PCNXReleaseDownloadsDir {
    param([string]$ReleaseDir, [string]$Version, [string]$SelectedDownloadsDir)
    if (Test-PCNXReleaseHonoursDataEnv $Version) { return $SelectedDownloadsDir }
    return Get-PCNXCanonicalPath (Join-Path $ReleaseDir 'outputs\pcnx-report-runner\downloads')
}

function Get-PCNXConnection([string]$StateDir) {
    $file = Join-Path $StateDir 'private\connection.json'
    if (!(Test-Path -LiteralPath $file)) { return $null }
    try { return Get-Content -LiteralPath $file -Raw | ConvertFrom-Json } catch { return $null }
}

# State: up (answering with a version), down (no connection file, or it does not answer).
function Get-PCNXHealth([string]$StateDir) {
    $conn = Get-PCNXConnection $StateDir
    if (!$conn -or $conn.base -notmatch '^http://127\.0\.0\.1:\d+$') { return [pscustomobject]@{ State = 'down'; Version = $null; Conn = $conn } }
    try {
        $h = Invoke-RestMethod "$($conn.base)/api/health" -Headers @{ 'X-PCNX-Token' = $conn.token } -TimeoutSec 2
        return [pscustomobject]@{ State = 'up'; Version = [string]$h.version; Conn = $conn }
    } catch {
        return [pscustomobject]@{ State = 'down'; Version = $null; Conn = $conn }
    }
}

function Test-PCNXPortOpen([int]$Port) {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', $Port); return $true } catch { return $false } finally { $client.Close() }
}

function Wait-PCNXPortFree([int]$Port, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (!(Test-PCNXPortOpen $Port)) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return !(Test-PCNXPortOpen $Port)
}

# Graceful handover. Returns 'none' (nothing running), 'current' (already this version) or 'stopped'.
# Throws with an actionable message on busy (409) or an old release without the endpoint (404).
function Invoke-PCNXHandover {
    param([string]$StateDir, [string]$TargetVersion, [int]$WaitSeconds = 30, [string]$TargetApp, [string]$SourceApp)
    $h = Get-PCNXHealth $StateDir
    if ($h.State -ne 'up') {
        if ($SourceApp) {
            if ($h.Conn.pid -and (Get-Process -Id $h.Conn.pid -ErrorAction SilentlyContinue)) { throw 'The recorded service is alive but health is unavailable; no registration change.' }
            Assert-PCNXBillingClean $StateDir -Stopped
        }
        return 'none'
    }
    if ($TargetApp -and (Test-PCNXServiceIdentity $h $TargetApp $TargetVersion)) { return 'current' }
    $conn = $h.Conn
    if ($SourceApp) {
        if (!(Test-PCNXServiceIdentity $h $SourceApp $h.Version)) { throw 'Running service identity differs from the expected source release.' }
        $s = Invoke-RestMethod "$($conn.base)/api/status" -Headers @{ 'X-PCNX-Token' = $conn.token } -TimeoutSec 10
        $wf = Invoke-RestMethod "$($conn.base)/api/workflows/status" -Headers @{ 'X-PCNX-Token' = $conn.token } -TimeoutSec 10
        $surface = $s.state -eq 'closed' -or ($s.state -eq 'ready' -and $s.session_surface.at_home -and !$s.session_surface.discard_visible)
        if (!$surface -or $s.current_job -or $s.queued -ne 0 -or $s.hold -or $s.paused_for_report_review -or $s.paused_for_sign_in -or $wf.pending -ne 0) { throw 'Handover requires idle Home, no hold, an empty queue and no workflow work.' }
        Assert-PCNXBillingClean $StateDir
        $old = Get-Process -Id $conn.pid -ErrorAction Stop
    }
    try {
        $r = Invoke-RestMethod -Method Post -Uri "$($conn.base)/admin/shutdown" -Headers @{ 'X-PCNX-Token' = $conn.token } -TimeoutSec 10
    } catch {
        $code = 0
        if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        if ($code -eq 409) { throw "The running PCNX $($h.Version) is busy (a report job or review hold is active). Let it finish, then run this again. Nothing was changed." }
        if ($code -eq 404) { throw "The running PCNX $($h.Version) predates graceful shutdown. Stop that process once by hand (end its node.exe in Task Manager after closing its Codex/Claude session), then run this again." }
        throw "The running PCNX $($h.Version) did not accept the shutdown request (HTTP $code). Nothing was started."
    }
    if (!$r.stopping) { throw "The running PCNX $($h.Version) did not confirm shutdown." }
    $port = ([Uri]$conn.base).Port
    if (!(Wait-PCNXPortFree $port $WaitSeconds)) { throw "The old PCNX $($h.Version) did not release port $port within $WaitSeconds seconds." }
    if ($SourceApp) {
        if (!$old.WaitForExit($WaitSeconds * 1000)) { throw 'The source process did not exit; registrations were not changed.' }
        Assert-PCNXBillingClean $StateDir -Stopped
    }
    return 'stopped'
}

function Test-PCNXServiceIdentity($Health, [string]$App, [string]$Version) {
    if ($Health.State -ne 'up' -or $Health.Version -ne $Version -or !$Health.Conn.pid) { return $false }
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($Health.Conn.pid)" -ErrorAction Stop
    $server = [IO.Path]::GetFullPath((Join-Path $App 'server.mjs'))
    return $p -and $p.CommandLine -and $p.CommandLine -match ('(?:^|[\s"])' + [regex]::Escape($server) + '(?:"|\s|$)')
}

function Assert-PCNXBillingClean([string]$StateDir, [switch]$Stopped) {
    $private = Join-Path $StateDir 'private'
    $journal = Join-Path $private 'billing-lifetime.json'
    if (Test-Path -LiteralPath $journal) {
        $v = Get-Content -LiteralPath $journal -Raw | ConvertFrom-Json
        if ($v.version -ne 1 -or $null -eq $v.owners -or @($v.owners).Count) { throw 'Billing Job/browser ownership is unresolved; no handover.' }
    }
    if ($Stopped) {
        $lock = Join-Path $StateDir 'connector-instance.lock'
        if (Test-Path -LiteralPath $lock) {
            $f = [IO.File]::Open($lock,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
            try { if ($f.Length -ne 0) { throw 'Guardian did not acknowledge graceful Job cleanup.' } } finally { $f.Dispose() }
        }
    }
}

function Start-PCNXVerified([string]$App, [string]$Version, [string]$StateDir, [int]$WaitSeconds = 45) {
    $env:PCNX_STATE_DIR = $StateDir
    & (Join-Path $App 'Start.ps1') -NoOpen | Out-Null
    $end = (Get-Date).AddSeconds($WaitSeconds)
    do {
        $h = Get-PCNXHealth $StateDir
        if (Test-PCNXServiceIdentity $h $App $Version) { Assert-PCNXBillingClean $StateDir; return }
        Start-Sleep -Milliseconds 200
    } while ((Get-Date) -lt $end)
    throw 'The target service failed version/process identity verification.'
}

# TOML basic string. Backslash and quote are escaped, and so is every character TOML 1.0 forbids raw in a basic string: U+0000 to
# U+001F except tab, and U+007F, each as \uXXXX (the reader, Read-PCNXTomlEscape, reads that back). Any other character is written
# as it is, so a value without those characters is written exactly as before.
function ConvertTo-PCNXTomlString([string]$Value) {
    $text = $Value.Replace('\', '\\').Replace('"', '\"')
    $text = [regex]::Replace($text, '[\x00-\x08\x0A-\x1F\x7F]', { param($m) '\u{0:X4}' -f [int][char]$m.Value })
    return '"' + $text + '"'
}

# The canonical Codex entry (the only layout written): [mcp_servers.divine-pcnx] with command, args and env, where env is an inline
# table or a following [mcp_servers.divine-pcnx.env] table. TopExtras and EnvExtras are other keys found in an existing entry, copied
# back verbatim (-EnvTable selects the subtable form). Empty values are left out of env.
function New-PCNXCodexBlock {
    param([string]$NodePath, [string]$McpPath, [string]$PythonPath, [string]$StateDir, [string]$DownloadsDir,
        [string[]]$TopExtras = @(), [string[]]$EnvExtras = @(), [switch]$EnvTable)
    $envPairs = New-Object System.Collections.ArrayList
    if ($PythonPath) { $null = $envPairs.Add("PCNX_PYTHON = $(ConvertTo-PCNXTomlString $PythonPath)") }
    if ($StateDir) { $null = $envPairs.Add("PCNX_STATE_DIR = $(ConvertTo-PCNXTomlString $StateDir)") }
    if ($DownloadsDir) { $null = $envPairs.Add("PCNX_DOWNLOADS_DIR = $(ConvertTo-PCNXTomlString $DownloadsDir)") }
    $lines = New-Object System.Collections.ArrayList
    $null = $lines.Add('[mcp_servers.divine-pcnx]')
    $null = $lines.Add("command = $(ConvertTo-PCNXTomlString $NodePath)")
    $null = $lines.Add("args = [$(ConvertTo-PCNXTomlString $McpPath)]")
    foreach ($x in $TopExtras) { $null = $lines.Add($x) }
    if ($EnvTable) {
        $null = $lines.Add('')
        $null = $lines.Add('[mcp_servers.divine-pcnx.env]')
        foreach ($x in $envPairs) { $null = $lines.Add($x) }
        foreach ($x in $EnvExtras) { $null = $lines.Add($x) }
    }
    else {
        foreach ($x in $EnvExtras) { $null = $envPairs.Add($x) }
        $null = $lines.Add("env = { $(@($envPairs.ToArray()) -join ', ') }")
    }
    return (($lines.ToArray()) -join "`n") + "`n"
}

function Test-PCNXSameText($A, $B) { return ([string]$A -ceq [string]$B) }

# Layout refusals name the reason; the message always carries the same stable wording.
function Stop-PCNXCodexLayout([string]$ConfigPath, [string]$Reason) {
    throw "Codex config ${ConfigPath}: unsupported Codex config layout for divine-pcnx; edit manually or remove the entry. Reason: $Reason"
}

# Refusals for anything else under mcp_servers (other servers included): the file is left alone, nothing is rewritten.
function Stop-PCNXCodexMcpLayout([string]$ConfigPath, [string]$Reason) {
    throw "Codex config ${ConfigPath}: unsupported Codex config layout under mcp_servers; edit manually. Reason: $Reason"
}

# Start of the physical line holding $Pos. Tables and keys always begin their own line.
function Get-PCNXLineStart([string]$Text, [int]$Pos) {
    if ($Pos -le 0) { return 0 }
    return $Text.LastIndexOf("`n", $Pos - 1) + 1
}

# Config text with the canonical divine-pcnx table (and its env subtable, if any) replaced by a block for these values. Everything
# outside those tables is copied byte for byte; a file without an entry gets the block appended. Pure: nothing is read or written.
function Get-PCNXCodexRewrite {
    param([string]$Text, [string]$ConfigPath, [string]$NodePath, [string]$McpPath, [string]$PythonPath, [string]$StateDir, [string]$DownloadsDir)
    $Text = $Text.TrimStart([char]0xFEFF)
    $nl = if ($Text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $entry = Get-PCNXCodexEntryFromText -Text $Text -ConfigPath $ConfigPath
    $blockArgs = @{ NodePath = $NodePath; McpPath = $McpPath; PythonPath = $PythonPath; StateDir = $StateDir; DownloadsDir = $DownloadsDir }
    if (!$entry) {
        $sep = if (!$Text) { '' } elseif ($Text.EndsWith("`n")) { $nl } else { $nl + $nl }
        return $Text + $sep + ((New-PCNXCodexBlock @blockArgs) -replace '\r?\n', $nl)
    }
    $layout = $entry.Layout
    $raw = New-PCNXCodexBlock @blockArgs -TopExtras $layout.TopExtras -EnvExtras $layout.EnvExtras -EnvTable:($layout.EnvStyle -eq 'table')
    $removals = @($layout.Removals)
    # An env sub-table entry is written as the main table, one blank line, then the env table. When only blank lines lie between
    # the two tables in the file (always so for a file this function wrote), those lines take the place of the block's own blank
    # line and are not copied again after it, so rewriting with the same values gives the same text instead of one more blank line
    # each time. Any other text between the tables (a comment, another table) is kept after the entry as before.
    if ($layout.EnvStyle -eq 'table' -and $removals.Count -eq 2) {
        $gap = $Text.Substring($removals[0].End, $removals[1].Start - $removals[0].End)
        $probe = New-PCNXCodexBlock -NodePath $NodePath -McpPath $McpPath -TopExtras $layout.TopExtras -EnvTable
        $envHeader = "`n[mcp_servers.divine-pcnx.env]`n"
        $main = if ($probe.EndsWith($envHeader, [StringComparison]::Ordinal)) { $probe.Substring(0, $probe.Length - $envHeader.Length) } else { $null }
        if ($null -ne $main -and [regex]::IsMatch($gap, '\A(?:[ \t]*\r?\n)*\z') -and $raw.StartsWith($main + "`n[mcp_servers.divine-pcnx.env]", [StringComparison]::Ordinal)) {
            $envPart = $raw.Substring($main.Length + 1)
            return $Text.Substring(0, $removals[0].Start) + ($main -replace '\r?\n', $nl) + $gap + ($envPart -replace '\r?\n', $nl) + $Text.Substring($removals[1].End)
        }
    }
    $block = $raw -replace '\r?\n', $nl
    $out = New-Object System.Text.StringBuilder
    $pos = 0
    $placed = $false
    foreach ($r in @($layout.Removals)) {
        [void]$out.Append($Text.Substring($pos, $r.Start - $pos))
        if (!$placed) { [void]$out.Append($block); $placed = $true }
        $pos = $r.End
    }
    [void]$out.Append($Text.Substring($pos))
    return $out.ToString()
}

# Writes the divine-pcnx registration: rewrites the canonical table in place (or appends it) after a timestamped backup, then reads
# the file back and checks the entry. A mismatch restores the backup (or removes a file that did not exist) and throws.
# Returns the backup path, or $null for a new file. A UTF-8 byte order mark is kept.
function Set-PCNXCodexRegistration {
    param([string]$ConfigPath, [string]$NodePath, [string]$McpPath, [string]$PythonPath, [string]$StateDir, [string]$DownloadsDir)
    New-Item -ItemType Directory -Force -Path (Split-Path $ConfigPath) | Out-Null
    $exists = Test-Path -LiteralPath $ConfigPath
    $bytes = if ($exists) { [IO.File]::ReadAllBytes($ConfigPath) } else { [byte[]]@() }
    $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    $text = if ($exists) { Read-PCNXCodexConfigText $ConfigPath } else { '' }
    $new = Get-PCNXCodexRewrite -Text $text -ConfigPath $ConfigPath -NodePath $NodePath -McpPath $McpPath -PythonPath $PythonPath -StateDir $StateDir -DownloadsDir $DownloadsDir
    $backup = $null
    if ($exists) {
        $backup = $ConfigPath + '.pcnx-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.bak'
        Copy-Item -LiteralPath $ConfigPath -Destination $backup
    }
    [IO.File]::WriteAllText($ConfigPath, $new, [Text.UTF8Encoding]::new($bom))
    $entry = $null
    $err = ''
    try { $entry = Get-PCNXCodexEntryFromText -Text ([IO.File]::ReadAllText($ConfigPath)) -ConfigPath $ConfigPath } catch { $err = $_.Exception.Message }
    $ok = $entry -and (Test-PCNXSameText $entry.Command $NodePath) -and (Test-PCNXSameText $entry.Mcp $McpPath) -and
        (Test-PCNXSameText $entry.Python $PythonPath) -and (Test-PCNXSameText $entry.StateDir $StateDir) -and (Test-PCNXSameText $entry.DownloadsDir $DownloadsDir)
    if (!$ok) {
        if ($backup) { Copy-Item -LiteralPath $backup -Destination $ConfigPath -Force } else { Remove-Item -LiteralPath $ConfigPath -Force }
        throw "Codex config $ConfigPath was restored: the rewritten divine-pcnx entry did not read back as written. $err"
    }
    return $backup
}

# ---- Codex config: TOML 1.0 read in full ------------------------------------------------------------------------------
# Values are wrappers: K = 'str' | 'arr' | 'tbl' | 'raw' (number, boolean, date) and V = the payload. Anything the reader
# does not understand throws, so no caller acts on a partly read file.

function Get-PCNXTomlChar($s, [int]$Ahead = 0) {
    $i = $s.I + $Ahead
    if ($i -lt $s.T.Length) { return [string]$s.T[$i] }
    return ''
}

function Skip-PCNXTomlSpace($s) {
    while ((Get-PCNXTomlChar $s) -in @(' ', "`t")) { $s.I++ }
}

# Spaces, newlines and comments between items.
function Skip-PCNXTomlBlank($s) {
    while ($true) {
        $c = Get-PCNXTomlChar $s
        if ($c -in @(' ', "`t", "`r", "`n")) { $s.I++ }
        elseif ($c -eq '#') { while ((Get-PCNXTomlChar $s) -notin @('', "`n")) { $s.I++ } }
        else { return }
    }
}

function Expect-PCNXToml($s, [string]$Char) {
    if ((Get-PCNXTomlChar $s) -cne $Char) { throw "expected '$Char' at character $($s.I)" }
    $s.I++
}

# A key/value or table line ends with optional spaces and a comment, then a newline or the end of the text.
function Read-PCNXTomlLineEnd($s) {
    Skip-PCNXTomlSpace $s
    if ((Get-PCNXTomlChar $s) -eq '#') { while ((Get-PCNXTomlChar $s) -notin @('', "`n")) { $s.I++ } }
    $c = Get-PCNXTomlChar $s
    if ($c -eq '') { return }
    if ($c -eq "`r" -and (Get-PCNXTomlChar $s 1) -eq "`n") { $s.I += 2; return }
    if ($c -eq "`n") { $s.I++; return }
    throw "unexpected text at character $($s.I)"
}

# Dotted key: bare, basic-quoted or literal-quoted parts. Returns the unquoted parts.
function Read-PCNXTomlKey($s) {
    $parts = New-Object System.Collections.ArrayList
    while ($true) {
        Skip-PCNXTomlSpace $s
        $c = Get-PCNXTomlChar $s
        if ($c -ceq '"') { $null = $parts.Add((Read-PCNXTomlBasicString $s)) }
        elseif ($c -ceq "'") { $null = $parts.Add((Read-PCNXTomlLiteralString $s)) }
        else {
            $start = $s.I
            while ((Get-PCNXTomlChar $s) -match '^[A-Za-z0-9_-]$') { $s.I++ }
            if ($s.I -eq $start) { throw "expected a key at character $($s.I)" }
            $null = $parts.Add($s.T.Substring($start, $s.I - $start))
        }
        Skip-PCNXTomlSpace $s
        if ((Get-PCNXTomlChar $s) -cne '.') { break }
        $s.I++
    }
    return ,([string[]]$parts.ToArray())
}

function Read-PCNXTomlBasicString($s) {
    if ((Get-PCNXTomlChar $s 1) -ceq '"' -and (Get-PCNXTomlChar $s 2) -ceq '"') { $s.I += 3; return (Read-PCNXTomlMultiline $s $true) }
    $s.I++
    $sb = New-Object System.Text.StringBuilder
    while ($true) {
        $c = Get-PCNXTomlChar $s
        $s.I++
        if ($c -eq '' -or $c -eq "`n" -or $c -eq "`r") { throw "unterminated string at character $($s.I)" }
        if ($c -ceq '"') { return $sb.ToString() }
        if ($c -ceq '\') { [void]$sb.Append((Read-PCNXTomlEscape $s)) } else { [void]$sb.Append($c) }
    }
}

function Read-PCNXTomlLiteralString($s) {
    if ((Get-PCNXTomlChar $s 1) -ceq "'" -and (Get-PCNXTomlChar $s 2) -ceq "'") { $s.I += 3; return (Read-PCNXTomlMultiline $s $false) }
    $s.I++
    $start = $s.I
    while ($true) {
        $c = Get-PCNXTomlChar $s
        if ($c -eq '' -or $c -eq "`n" -or $c -eq "`r") { throw "unterminated string at character $($s.I)" }
        if ($c -ceq "'") { $text = $s.T.Substring($start, $s.I - $start); $s.I++; return $text }
        $s.I++
    }
}

# Escape sequence after a backslash inside a basic string.
function Read-PCNXTomlEscape($s) {
    $c = Get-PCNXTomlChar $s
    $s.I++
    if ($c -ceq 'b') { return "`b" }
    if ($c -ceq 't') { return "`t" }
    if ($c -ceq 'n') { return "`n" }
    if ($c -ceq 'f') { return "`f" }
    if ($c -ceq 'r') { return "`r" }
    if ($c -ceq '"') { return '"' }
    if ($c -ceq '\') { return '\' }
    if ($c -cne 'u' -and $c -cne 'U') { throw "unsupported escape at character $($s.I)" }
    $n = if ($c -ceq 'u') { 4 } else { 8 }
    if (($s.T.Length - $s.I) -lt $n) { throw "short unicode escape at character $($s.I)" }
    $hex = $s.T.Substring($s.I, $n)
    if ($hex -notmatch '^[0-9A-Fa-f]+$') { throw "bad unicode escape at character $($s.I)" }
    $s.I += $n
    $code = [Convert]::ToInt64($hex, 16)
    if ($code -gt 0x10FFFF -or ($code -ge 0xD800 -and $code -le 0xDFFF)) { throw "invalid code point at character $($s.I)" }
    return [char]::ConvertFromUtf32([int]$code)
}

# Body of a """ or ''' string, after the opening delimiter.
function Read-PCNXTomlMultiline($s, [bool]$Basic) {
    $delim = if ($Basic) { '"' } else { "'" }
    if ((Get-PCNXTomlChar $s) -eq "`r" -and (Get-PCNXTomlChar $s 1) -eq "`n") { $s.I += 2 }
    elseif ((Get-PCNXTomlChar $s) -eq "`n") { $s.I++ }
    $sb = New-Object System.Text.StringBuilder
    while ($true) {
        $c = Get-PCNXTomlChar $s
        if ($c -eq '') { throw 'unterminated multi-line string' }
        if ($c -ceq $delim) {
            $run = 0
            while ((Get-PCNXTomlChar $s) -ceq $delim) { $run++; $s.I++ }
            if ($run -ge 3) {
                if ($run -gt 5) { throw 'too many quotes closing a multi-line string' }
                [void]$sb.Append($delim * ($run - 3))
                return $sb.ToString()
            }
            [void]$sb.Append($delim * $run)
        }
        elseif ($Basic -and $c -ceq '\') {
            $s.I++
            $n = 0
            while ((Get-PCNXTomlChar $s $n) -in @(' ', "`t")) { $n++ }
            if ((Get-PCNXTomlChar $s $n) -in @("`r", "`n")) {
                # Line-ending backslash: drops the newline and the whitespace that follows it.
                $s.I += $n
                while ((Get-PCNXTomlChar $s) -in @(' ', "`t", "`r", "`n")) { $s.I++ }
            }
            else { [void]$sb.Append((Read-PCNXTomlEscape $s)) }
        }
        else {
            [void]$sb.Append($c)
            $s.I++
        }
    }
}

function Read-PCNXTomlValue($s) {
    $c = Get-PCNXTomlChar $s
    if ($c -ceq '"') { return [pscustomobject]@{ K = 'str'; V = (Read-PCNXTomlBasicString $s) } }
    if ($c -ceq "'") { return [pscustomobject]@{ K = 'str'; V = (Read-PCNXTomlLiteralString $s) } }
    if ($c -ceq '[') { return (Read-PCNXTomlArray $s) }
    if ($c -ceq '{') { return (Read-PCNXTomlInlineTable $s) }
    $start = $s.I
    while ((Get-PCNXTomlChar $s) -match '^[A-Za-z0-9_+\-.:]$') { $s.I++ }
    if ($s.I -eq $start) { throw "expected a value at character $($s.I)" }
    return [pscustomobject]@{ K = 'raw'; V = $s.T.Substring($start, $s.I - $start) }
}

function Read-PCNXTomlArray($s) {
    $s.I++
    $items = New-Object System.Collections.ArrayList
    while ($true) {
        Skip-PCNXTomlBlank $s
        if ((Get-PCNXTomlChar $s) -ceq ']') { $s.I++; break }
        $null = $items.Add((Read-PCNXTomlValue $s))
        Skip-PCNXTomlBlank $s
        $c = Get-PCNXTomlChar $s
        if ($c -ceq ',') { $s.I++; continue }
        if ($c -ceq ']') { $s.I++; break }
        throw "expected ',' or ']' in an array at character $($s.I)"
    }
    return [pscustomobject]@{ K = 'arr'; V = $items }
}

# Inline table: one line, keys without dots (a dotted key here is refused).
function Read-PCNXTomlInlineTable($s) {
    $s.I++
    $entries = New-Object System.Collections.ArrayList
    Skip-PCNXTomlSpace $s
    if ((Get-PCNXTomlChar $s) -ceq '}') { $s.I++; return [pscustomobject]@{ K = 'tbl'; V = $entries } }
    while ($true) {
        Skip-PCNXTomlSpace $s
        $entryStart = $s.I
        $key = Read-PCNXTomlKey $s
        if ($key.Count -ne 1) { throw 'dotted keys inside an inline table are not supported' }
        Skip-PCNXTomlSpace $s
        Expect-PCNXToml $s '='
        Skip-PCNXTomlSpace $s
        $value = Read-PCNXTomlValue $s
        $null = $entries.Add([pscustomobject]@{ Key = $key[0]; Value = $value; Text = $s.T.Substring($entryStart, $s.I - $entryStart) })
        Skip-PCNXTomlSpace $s
        $c = Get-PCNXTomlChar $s
        if ($c -ceq ',') { $s.I++; continue }
        if ($c -ceq '}') { $s.I++; break }
        throw "expected ',' or '}' in an inline table at character $($s.I)"
    }
    return [pscustomobject]@{ K = 'tbl'; V = $entries }
}

# Whole document: table headers and key/value pairs (each pair's Path includes its table, and Table is the header in force).
# Each item has Start and End, character offsets covering its line including the line end. Duplicates, and any header or key
# that extends an inline table, are errors.
function ConvertFrom-PCNXToml([string]$Text) {
    $s = [pscustomobject]@{ T = $Text.TrimStart([char]0xFEFF); I = 0 }
    $headers = New-Object System.Collections.ArrayList
    $pairs = New-Object System.Collections.ArrayList
    $table = [string[]]@()
    while ($true) {
        Skip-PCNXTomlBlank $s
        if ($s.I -ge $s.T.Length) { break }
        $start = $s.I
        if ((Get-PCNXTomlChar $s) -ceq '[') {
            $s.I++
            $isArray = (Get-PCNXTomlChar $s) -ceq '['
            if ($isArray) { $s.I++ }
            $path = Read-PCNXTomlKey $s
            Skip-PCNXTomlSpace $s
            Expect-PCNXToml $s ']'
            if ($isArray) { Expect-PCNXToml $s ']' }
            $item = [pscustomobject]@{ Path = $path; Array = $isArray; Start = $start; End = 0 }
            $null = $headers.Add($item)
            $table = $path
        }
        else {
            $key = Read-PCNXTomlKey $s
            Skip-PCNXTomlSpace $s
            Expect-PCNXToml $s '='
            Skip-PCNXTomlSpace $s
            $value = Read-PCNXTomlValue $s
            $item = [pscustomobject]@{ Path = [string[]]@($table + $key); Value = $value; Table = $table; Start = $start; End = 0 }
            $null = $pairs.Add($item)
        }
        Read-PCNXTomlLineEnd $s
        $item.End = $s.I
    }
    $sep = [string][char]31
    $tables = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($h in $headers) {
        if ($h.Array) { continue }
        if (!$tables.Add([string]::Join($sep, $h.Path))) { throw "table [$($h.Path -join '.')] is defined twice" }
    }
    $keys = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($p in $pairs) {
        if (!$keys.Add([string]::Join($sep, $p.Path))) { throw "key $($p.Path -join '.') is defined twice" }
    }
    # An inline table is a complete value: no later header or key may extend it.
    foreach ($p in $pairs) {
        if ($p.Value.K -cne 'tbl') { continue }
        foreach ($h in $headers) {
            if (Test-PCNXPathPrefix $h.Path $p.Path) { throw "table [$($h.Path -join '.')] extends the inline table $($p.Path -join '.')" }
        }
        foreach ($q in $pairs) {
            if ($q.Path.Count -gt $p.Path.Count -and (Test-PCNXPathPrefix $q.Path $p.Path)) { throw "key $($q.Path -join '.') extends the inline table $($p.Path -join '.')" }
        }
    }
    return [pscustomobject]@{ Headers = $headers; Pairs = $pairs }
}

function Test-PCNXPathPrefix($Path, [string[]]$Prefix) {
    if ($Path.Count -lt $Prefix.Count) { return $false }
    for ($i = 0; $i -lt $Prefix.Count; $i++) { if ($Path[$i] -cne $Prefix[$i]) { return $false } }
    return $true
}

function Get-PCNXTomlEnvString($Values, [string]$Name, [string]$ConfigPath) {
    if (!$Values.ContainsKey($Name)) { return $null }
    $v = $Values[$Name]
    if ($v.K -cne 'str') { throw "Codex config ${ConfigPath}: $Name must be a string." }
    if ($v.V -eq '') { return $null }
    return $v.V
}

# Reads the divine-pcnx entry of the Codex config file. Null when the file is absent or has no divine-pcnx entry.
function Get-PCNXCodexEntry([string]$ConfigPath) {
    if (!(Test-Path -LiteralPath $ConfigPath)) { return $null }
    return Get-PCNXCodexEntryFromText -Text (Read-PCNXCodexConfigText $ConfigPath) -ConfigPath $ConfigPath
}

# Text of the Codex config file. Codex reads config.toml only as UTF-8, so a file that is not valid UTF-8 is refused here, before
# any caller rewrites it: a byte order mark of UTF-16 or UTF-32, or any byte sequence that UTF-8 does not allow (for example a
# character saved in another code page). Reading it leniently would turn such bytes into U+FFFD and the rewrite would change them.
# A UTF-8 byte order mark is accepted and left out of the text, as [IO.File]::ReadAllText did (Set-PCNXCodexRegistration writes it
# back). For a valid UTF-8 file the text is exactly what ReadAllText returned.
function Read-PCNXCodexConfigText([string]$ConfigPath) {
    $bytes = [IO.File]::ReadAllBytes($ConfigPath)
    $n = $bytes.Length
    if ($n -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $start = 3 }
    else {
        $start = 0
        if (($n -ge 2 -and (($bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) -or ($bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF))) -or
            ($n -ge 4 -and $bytes[0] -eq 0 -and $bytes[1] -eq 0 -and $bytes[2] -eq 0xFE -and $bytes[3] -eq 0xFF)) {
            throw "Codex config ${ConfigPath} is saved as UTF-16 or UTF-32, not UTF-8; Codex reads config.toml only as UTF-8. Nothing was changed. Save the file as UTF-8 and run this again."
        }
    }
    try { return [Text.UTF8Encoding]::new($false, $true).GetString($bytes, $start, $n - $start) }
    catch {
        throw "Codex config ${ConfigPath} is not valid UTF-8 (it holds a byte sequence UTF-8 does not allow, such as a character saved in another code page); Codex reads config.toml only as UTF-8. Nothing was changed. Save the file as UTF-8 and run this again."
    }
}

function Test-PCNXPathEq($Path, [string[]]$Other) {
    if ($Path.Count -ne $Other.Count) { return $false }
    for ($i = 0; $i -lt $Other.Count; $i++) { if ($Path[$i] -cne $Other[$i]) { return $false } }
    return $true
}

# Source text of one pair's line (without its line end).
function Get-PCNXPairText([string]$Text, $Item) {
    $first = Get-PCNXLineStart $Text $Item.Start
    return $Text.Substring($first, $Item.End - $first).TrimEnd("`r", "`n")
}

# True when a value is or holds an inline table, at any depth (arrays included).
function Test-PCNXTomlHasTable($Value) {
    if ($Value.K -ceq 'tbl') { return $true }
    if ($Value.K -ceq 'arr') { foreach ($item in $Value.V) { if (Test-PCNXTomlHasTable $item) { return $true } } }
    return $false
}

# Decoded keys of every inline table in a value, at any depth.
function Get-PCNXTomlInlineKeys($Value) {
    if ($Value.K -ceq 'arr') { foreach ($item in $Value.V) { Get-PCNXTomlInlineKeys $item } }
    elseif ($Value.K -ceq 'tbl') { foreach ($e in $Value.V) { $e.Key; Get-PCNXTomlInlineKeys $e.Value } }
}

# A decoded divine-pcnx segment is allowed only as the server name in [mcp_servers.divine-pcnx] (position 1).
function Assert-PCNXCodexDivinePath($Path, [string]$ConfigPath) {
    for ($i = 0; $i -lt $Path.Count; $i++) {
        if ($Path[$i] -ceq 'divine-pcnx' -and !($i -eq 1 -and $Path[0] -ceq 'mcp_servers')) {
            Stop-PCNXCodexLayout $ConfigPath "divine-pcnx is named by $($Path -join '.'), outside [mcp_servers.divine-pcnx]"
        }
    }
}

# Whole-section allowlist, checked for every file. Each construct that defines anything under mcp_servers must be:
#   [mcp_servers.<bare>] or [mcp_servers.<bare>.env], <bare> matching ^[A-Za-z0-9_-]+$ and written exactly so (a comment may follow),
#   or a key/value line directly inside one of those tables. Values there are simple (strings, arrays, scalars); an inline table is
#   allowed only as the env of [mcp_servers.divine-pcnx], which the canonical checks below read.
# Refused: a top-level mcp_servers assignment, dotted keys under mcp_servers (bare or quoted first segment), quoted or escaped
# segments in an mcp_servers header, array tables, other subtable depths, and an mcp_servers table written on its own.
# Then every decoded key and table path, and every key inside an inline table, is checked for divine-pcnx.
function Assert-PCNXCodexMcpSections($Doc, [string]$Text, [string]$ConfigPath) {
    foreach ($h in $Doc.Headers) {
        if ($h.Path[0] -ceq 'mcp_servers') {
            if ($h.Array) { Stop-PCNXCodexMcpLayout $ConfigPath 'array of tables under mcp_servers' }
            $raw = $Text.Substring($h.Start, $h.End - $h.Start).TrimEnd("`r", "`n")
            if ($raw -cnotmatch '^\[mcp_servers\.[A-Za-z0-9_-]+(\.env)?\][ \t]*(#.*)?$') {
                Stop-PCNXCodexMcpLayout $ConfigPath "table [$($h.Path -join '.')] is not [mcp_servers.<name>] or [mcp_servers.<name>.env] written with bare keys"
            }
        }
        Assert-PCNXCodexDivinePath $h.Path $ConfigPath
    }
    foreach ($p in $Doc.Pairs) {
        Assert-PCNXCodexDivinePath $p.Path $ConfigPath
        if (@(Get-PCNXTomlInlineKeys $p.Value) -ccontains 'divine-pcnx') { Stop-PCNXCodexLayout $ConfigPath 'divine-pcnx is an inline table key' }
        if ($p.Path[0] -cne 'mcp_servers') { continue }
        $name = $p.Path -join '.'
        if ($p.Table.Count -eq 0) { Stop-PCNXCodexMcpLayout $ConfigPath "$name is set outside any table" }
        if ($p.Path.Count -ne $p.Table.Count + 1) { Stop-PCNXCodexMcpLayout $ConfigPath "dotted key $name" }
        if ((Test-PCNXTomlHasTable $p.Value) -and !(Test-PCNXPathEq $p.Path ([string[]]@('mcp_servers', 'divine-pcnx', 'env')))) {
            Stop-PCNXCodexMcpLayout $ConfigPath "$name is an inline table"
        }
    }
}

# The only accepted layout is the one the installer writes (values may use any TOML quoting):
#   [mcp_servers.divine-pcnx]                    exactly this header, optionally followed by a comment
#   command = "..."  and  args = ["..."]         plus other simple keys, which a rewrite copies back unchanged
#   env = { PCNX_PYTHON = "...", ... }           inline, OR
#   [mcp_servers.divine-pcnx.env]                exactly this header, followed by the PCNX_ keys
# Other servers under mcp_servers must follow the same bare-header, simple-value rules (Assert-PCNXCodexMcpSections), so any other
# construct under mcp_servers refuses the whole file. Any other mention of divine-pcnx throws: quoted, escaped or dotted headers and
# keys, inline parent tables, a second table, array tables, other subtables, a mention outside the entry (comments included), and a
# decoded divine-pcnx name anywhere else. The file is never treated as unregistered when it mentions the entry. Returns the values
# and the Layout that the rewrite uses.
function Get-PCNXCodexEntryFromText([string]$Text, [string]$ConfigPath) {
    $Text = $Text.TrimStart([char]0xFEFF)
    $prefix = [string[]]@('mcp_servers', 'divine-pcnx')
    $envPath = [string[]]@('mcp_servers', 'divine-pcnx', 'env')
    $mentioned = [regex]::IsMatch($Text, 'divine-pcnx', 'IgnoreCase')
    try { $doc = ConvertFrom-PCNXToml $Text } catch { throw "Codex config ${ConfigPath}: $($_.Exception.Message)" }
    $heads = @($doc.Headers | Where-Object { Test-PCNXPathPrefix $_.Path $prefix })
    $pairs = @($doc.Pairs | Where-Object { Test-PCNXPathPrefix $_.Path $prefix })
    if ($mentioned) {
        foreach ($m in [regex]::Matches($Text, 'divine-pcnx', 'IgnoreCase')) {
            $inside = $false
            foreach ($item in @($heads) + @($pairs)) {
                if ($m.Index -ge $item.Start -and $m.Index -lt $item.End) { $inside = $true; break }
            }
            if (!$inside) { Stop-PCNXCodexLayout $ConfigPath 'divine-pcnx is mentioned outside its own table (inline parent table, comment or other key)' }
        }
    }
    Assert-PCNXCodexMcpSections -Doc $doc -Text $Text -ConfigPath $ConfigPath
    if (!$heads -and !$pairs -and !$mentioned) { return $null }
    foreach ($h in $heads) {
        if ($h.Array) { Stop-PCNXCodexLayout $ConfigPath 'array of tables' }
        $raw = $Text.Substring($h.Start, $h.End - $h.Start).TrimEnd("`r", "`n")
        if (Test-PCNXPathEq $h.Path $prefix) {
            if ($raw -cnotmatch '^\[mcp_servers\.divine-pcnx\][ \t]*(#.*)?$') { Stop-PCNXCodexLayout $ConfigPath 'the table must be written exactly as [mcp_servers.divine-pcnx]' }
        }
        elseif (Test-PCNXPathEq $h.Path $envPath) {
            if ($raw -cnotmatch '^\[mcp_servers\.divine-pcnx\.env\][ \t]*(#.*)?$') { Stop-PCNXCodexLayout $ConfigPath 'the env table must be written exactly as [mcp_servers.divine-pcnx.env]' }
        }
        else { Stop-PCNXCodexLayout $ConfigPath "table [$($h.Path -join '.')] is not part of the canonical entry" }
    }
    $mainHeads = @($heads | Where-Object { Test-PCNXPathEq $_.Path $prefix })
    $envHeads = @($heads | Where-Object { Test-PCNXPathEq $_.Path $envPath })
    if ($mainHeads.Count -ne 1) { Stop-PCNXCodexLayout $ConfigPath 'the entry needs exactly one [mcp_servers.divine-pcnx] table' }
    $command = $null
    $argList = $null
    $envInline = $false
    $envEntries = New-Object System.Collections.ArrayList
    $topExtras = New-Object System.Collections.ArrayList
    $mainEnd = $mainHeads[0].End
    $envEnd = if ($envHeads.Count) { $envHeads[0].End } else { 0 }
    foreach ($p in $pairs) {
        if (Test-PCNXPathEq $p.Table $prefix) {
            if ($p.Path.Count -ne 3) { Stop-PCNXCodexLayout $ConfigPath 'dotted keys are not part of the canonical entry' }
            $mainEnd = [Math]::Max($mainEnd, $p.End)
            $name = $p.Path[2]
            if ($name -ceq 'command') { $command = $p }
            elseif ($name -ceq 'args') { $argList = $p }
            elseif ($name -ceq 'env') {
                if ($p.Value.K -cne 'tbl') { Stop-PCNXCodexLayout $ConfigPath 'env must be an inline table or a [mcp_servers.divine-pcnx.env] table' }
                $envInline = $true
                foreach ($e in $p.Value.V) { $null = $envEntries.Add([pscustomobject]@{ Key = $e.Key; Value = $e.Value; Text = $e.Text }) }
            }
            elseif ($p.Value.K -ceq 'tbl') { Stop-PCNXCodexLayout $ConfigPath "sub-table $name is not part of the canonical entry" }
            else { $null = $topExtras.Add((Get-PCNXPairText $Text $p)) }
        }
        elseif (Test-PCNXPathEq $p.Table $envPath) {
            if ($p.Path.Count -ne 4) { Stop-PCNXCodexLayout $ConfigPath 'dotted keys are not part of the canonical entry' }
            $envEnd = [Math]::Max($envEnd, $p.End)
            $null = $envEntries.Add([pscustomobject]@{ Key = $p.Path[3]; Value = $p.Value; Text = (Get-PCNXPairText $Text $p) })
        }
        else { Stop-PCNXCodexLayout $ConfigPath 'divine-pcnx keys must sit in [mcp_servers.divine-pcnx] or [mcp_servers.divine-pcnx.env]' }
    }
    $envTable = $envHeads.Count -gt 0
    if ($envInline -and $envTable) { Stop-PCNXCodexLayout $ConfigPath 'env is defined both inline and as a table' }
    if ($null -eq $command -or $command.Value.K -cne 'str') { Stop-PCNXCodexLayout $ConfigPath 'command must be a string' }
    if ($null -eq $argList -or $argList.Value.K -cne 'arr' -or $argList.Value.V.Count -lt 1 -or $argList.Value.V[0].K -cne 'str') { Stop-PCNXCodexLayout $ConfigPath 'args must be an array whose first item is a string' }
    $values = @{}
    foreach ($e in $envEntries) {
        if ($e.Value.K -cne 'str') { Stop-PCNXCodexLayout $ConfigPath "env value $($e.Key) must be a string" }
        if ($values.ContainsKey($e.Key)) { Stop-PCNXCodexLayout $ConfigPath "env sets $($e.Key) twice" }
        $values[$e.Key] = $e.Value
    }
    $known = [string[]]@('PCNX_PYTHON', 'PCNX_STATE_DIR', 'PCNX_DOWNLOADS_DIR')
    $removals = @(
        [pscustomobject]@{ Start = Get-PCNXLineStart $Text $mainHeads[0].Start; End = $mainEnd }
    )
    if ($envTable) { $removals += [pscustomobject]@{ Start = Get-PCNXLineStart $Text $envHeads[0].Start; End = $envEnd } }
    return [pscustomobject]@{
        Command = $command.Value.V
        Mcp = $argList.Value.V[0].V
        Python = Get-PCNXTomlEnvString $values 'PCNX_PYTHON' $ConfigPath
        StateDir = Get-PCNXTomlEnvString $values 'PCNX_STATE_DIR' $ConfigPath
        DownloadsDir = Get-PCNXTomlEnvString $values 'PCNX_DOWNLOADS_DIR' $ConfigPath
        Layout = [pscustomobject]@{
            EnvStyle = if ($envTable) { 'table' } elseif ($envInline) { 'inline' } else { 'none' }
            TopExtras = [string[]]@($topExtras.ToArray())
            EnvExtras = [string[]]@(@($envEntries | Where-Object { $known -notcontains $_.Key } | ForEach-Object { $_.Text }))
            Removals = @($removals | Sort-Object Start)
        }
    }
}

# Claude Code user config (JSON). Null when the file is absent. Throws when the file is empty or is not valid JSON.
function Read-PCNXClaudeConfig([string]$ConfigPath) {
    if (!(Test-Path -LiteralPath $ConfigPath)) { return $null }
    $raw = [IO.File]::ReadAllText($ConfigPath)
    if ([string]::IsNullOrWhiteSpace($raw)) { throw "Claude Code config $ConfigPath is empty." }
    try { return (ConvertFrom-Json -InputObject $raw) } catch { throw "Claude Code config $ConfigPath is not valid JSON." }
}

# Claude Code user config. Only mcpServers["divine-pcnx"] changes (see claude-config.mjs). Returns the top-level entry only;
# prune also reads the entries Claude Code keeps per project (Find-PCNXClaudeEntries).
function Get-PCNXClaudeEntry([string]$ConfigPath) {
    $cfg = Read-PCNXClaudeConfig $ConfigPath
    if ($cfg -and $cfg.mcpServers) {
        $srv = Get-PCNXClaudeServerProperty $cfg.mcpServers
        if ($srv) { return $srv.Value }
    }
    return $null
}

# The divine-pcnx server property of one mcpServers object, or $null. Claude Code's server names are case-sensitive JSON keys,
# so only the exact name counts (ordinal): to Claude Code a server named Divine-PCNX is another server, not this registration.
# (PowerShell's own property lookup, PSObject.Properties['divine-pcnx'], ignores case.) -AnyCase also takes a name that differs
# only in letter case; prune uses it, because Claude Code still runs that server, so the release it names is in use.
function Get-PCNXClaudeServerProperty($Servers, [switch]$AnyCase) {
    if ($null -eq $Servers) { return $null }
    $how = if ($AnyCase) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    foreach ($p in $Servers.PSObject.Properties) { if ([string]::Equals($p.Name, 'divine-pcnx', $how)) { return $p } }
    return $null
}

# ScriptPath must be the claude-config.mjs next to the RUNNING script (an older target may not ship one).
# Version is the target release; PCNX_TOOLSET is written only for 0.15+ (empty = current).
function Set-PCNXClaudeRegistration {
    param([string]$ConfigPath, [string]$NodePath, [string]$McpPath, [string]$PythonPath, [string]$StateDir, [Parameter(Mandatory)][string]$ScriptPath, [string]$Version, [string]$DownloadsDir)
    if (!(Test-Path -LiteralPath $ScriptPath -PathType Leaf)) { throw "claude-config.mjs not found next to the running script: $ScriptPath" }
    $envVars = [ordered]@{ PCNX_PYTHON = $PythonPath }
    if (!$Version -or [version]$Version -ge [version]'0.15.0') { $envVars['PCNX_TOOLSET'] = 'compact' }
    $envVars['PCNX_STATE_DIR'] = $StateDir
    if ($DownloadsDir) { $envVars['PCNX_DOWNLOADS_DIR'] = $DownloadsDir }
    $entry = [ordered]@{
        type = 'stdio'
        command = $NodePath
        args = @($McpPath)
        env = $envVars
    }
    $json = $entry | ConvertTo-Json -Depth 5 -Compress
    $out = $json | & $NodePath $ScriptPath set $ConfigPath
    if ($LASTEXITCODE) { throw "Claude Code registration failed; $ConfigPath was not changed." }
    return ($out | Out-String | ConvertFrom-Json)
}

# Restores both registrations from entries captured before a change (Get-PCNXCodexEntry / Get-PCNXClaudeEntry results). Both are
# always attempted, so a failure of one does not skip the other. The Codex entry is restored with its state and downloads folders,
# the Claude entry through claude-config.mjs (a single-key edit, safe against Claude Code's own writes) with its exit code checked,
# and both files are read back and compared with the saved entries. Returns Ok and the list of problems; it does not throw.
function Get-PCNXClaudeEntryKey($Entry) {
    if (!$Entry) { return '' }
    $envText = if ($Entry.env) { (@($Entry.env.PSObject.Properties | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" })) -join ';' } else { '' }
    return "$($Entry.command)|$(@($Entry.args) -join ',')|$envText"
}
function Restore-PCNXRegistrations {
    param([Parameter(Mandatory)][string]$CodexConfigPath, [Parameter(Mandatory)][string]$ClaudeConfigPath, $OldCodex, $OldClaude, [Parameter(Mandatory)][string]$ClaudeScriptPath)
    $problems = New-Object System.Collections.ArrayList
    if ($OldCodex) {
        try { $null = Set-PCNXCodexRegistration -ConfigPath $CodexConfigPath -NodePath $OldCodex.Command -McpPath $OldCodex.Mcp -PythonPath $OldCodex.Python -StateDir $OldCodex.StateDir -DownloadsDir $OldCodex.DownloadsDir }
        catch { $null = $problems.Add("Codex restore failed: $($_.Exception.Message)") }
    }
    if ($OldClaude) {
        try {
            if (!(Test-Path -LiteralPath $ClaudeScriptPath -PathType Leaf)) { throw "claude-config.mjs not found: $ClaudeScriptPath" }
            $global:LASTEXITCODE = 0
            $null = ($OldClaude | ConvertTo-Json -Depth 8 -Compress) | & $OldClaude.command $ClaudeScriptPath set $ClaudeConfigPath
            if ($LASTEXITCODE) { throw "claude-config.mjs exited with code $LASTEXITCODE" }
        } catch { $null = $problems.Add("Claude restore failed: $($_.Exception.Message)") }
    }
    if ($OldCodex) {
        try {
            $now = Get-PCNXCodexEntry -ConfigPath $CodexConfigPath
            $same = $now -and (Test-PCNXSameText $now.Command $OldCodex.Command) -and (Test-PCNXSameText $now.Mcp $OldCodex.Mcp) -and (Test-PCNXSameText $now.Python $OldCodex.Python) -and
                (Test-PCNXSameText $now.StateDir $OldCodex.StateDir) -and (Test-PCNXSameText $now.DownloadsDir $OldCodex.DownloadsDir)
            if (!$same) { $null = $problems.Add('Codex registration does not read back as the saved entry.') }
        } catch { $null = $problems.Add("Codex read-back failed: $($_.Exception.Message)") }
    }
    if ($OldClaude) {
        try {
            $now = Get-PCNXClaudeEntry -ConfigPath $ClaudeConfigPath
            if (!$now -or !(Test-PCNXSameText (Get-PCNXClaudeEntryKey $now) (Get-PCNXClaudeEntryKey $OldClaude))) { $null = $problems.Add('Claude Code registration does not read back as the saved entry.') }
        } catch { $null = $problems.Add("Claude Code read-back failed: $($_.Exception.Message)") }
    }
    return [pscustomobject]@{ Ok = ($problems.Count -eq 0); Problems = @($problems.ToArray()) }
}

# <release>\outputs\pcnx-report-runner\mcp.mjs -> <release>
function Get-PCNXReleaseRootFromMcp([string]$McpPath) {
    return Split-Path (Split-Path (Split-Path $McpPath -Parent) -Parent) -Parent
}

# True only for a path that names its location without the current drive or directory: X:\... or X:/... (drive-absolute),
# \\server\share\... (UNC) and \\?\... (device) forms. C:foo (drive-relative), \foo and /foo (root-relative), relative and
# empty values are false: they resolve against the working directory of whichever process reads them.
function Test-PCNXFullyQualifiedPath($Value) {
    if ($Value -isnot [string]) { return $false }
    # Dec 3 2026 (DEFECT-STORE-04 = DEFECT-SURFACE-02): the device prefix must be followed by more than separators (paths.mjs DEVICE;
    # \z, not $, because a .NET $ also matches before a final newline and the JS rule does not).
    return [bool]($Value -match '^[A-Za-z]:[\\/]' -or $Value -match '^\\\\\?\\(?![\\/]*\z)' -or $Value -match '^\\\\[^\\/]+[\\/]+[^\\/]+')
}

# A registration is the release a divine-pcnx entry runs (Root, from its mcp.mjs path) and the state and downloads folders it
# names explicitly. Throws when the entry cannot be read with certainty; the callers refuse rather than guess.
function New-PCNXRegistration([string]$Source, $Command, $McpPath, $PythonPath, $StateDir, $DownloadsDir) {
    if (!(Test-PCNXFullyQualifiedPath $Command)) { throw "${Source}: divine-pcnx must name node by a fully qualified path (drive letter or UNC)." }
    if (!(Test-PCNXFullyQualifiedPath $McpPath)) { throw "${Source}: divine-pcnx must name mcp.mjs by a fully qualified path (drive letter or UNC)." }
    $null = Get-PCNXOptionalPath $Source 'PCNX_PYTHON' $PythonPath
    $mcp = [IO.Path]::GetFullPath($McpPath)
    if ($mcp -notmatch '\\outputs\\pcnx-report-runner\\mcp\.mjs$') { throw "${Source}: divine-pcnx runs $mcp, which is not outputs\pcnx-report-runner\mcp.mjs, so its release folder cannot be identified." }
    return [pscustomobject]@{
        Source = $Source
        Root = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($mcp)))
        Mcp = $mcp
        StateDir = Get-PCNXOptionalPath $Source 'PCNX_STATE_DIR' $StateDir
        DownloadsDir = Get-PCNXOptionalPath $Source 'PCNX_DOWNLOADS_DIR' $DownloadsDir
    }
}

# An empty or missing value means "not set", as the server treats it. A set value must be a fully qualified path.
function Get-PCNXOptionalPath([string]$Source, [string]$Name, $Value) {
    if ($null -eq $Value -or $Value -eq '') { return $null }
    if (!(Test-PCNXFullyQualifiedPath $Value)) { throw "${Source}: $Name must be a fully qualified path (drive letter or UNC)." }
    return [IO.Path]::GetFullPath($Value)
}

# Claude Code's top-level divine-pcnx entry as a registration. Null when absent.
function ConvertTo-PCNXClaudeRegistration($Entry) {
    $argList = if ($Entry -is [pscustomobject]) { ,$Entry.args } else { $null }
    if ($argList -isnot [array] -or $argList.Count -lt 1) { throw 'Claude Code: divine-pcnx needs args whose first item is the mcp.mjs path.' }
    $vars = $Entry.env
    $python = if ($vars) { $vars.PCNX_PYTHON } else { $null }
    $state = if ($vars) { $vars.PCNX_STATE_DIR } else { $null }
    $downloads = if ($vars) { $vars.PCNX_DOWNLOADS_DIR } else { $null }
    return New-PCNXRegistration 'Claude Code' $Entry.command $argList[0] $python $state $downloads
}

# Every divine-pcnx entry under any mcpServers object: the top-level one and any per project (Claude Code keeps project-scoped
# servers under "projects"). Entries are collected as found; ConvertTo-PCNXClaudeRegistration validates them. The name must be
# exactly divine-pcnx (Get-PCNXClaudeServerProperty).
function Find-PCNXClaudeEntries($Node, [System.Collections.ArrayList]$Found) {
    Find-PCNXClaudeServerEntries $Node $Found
}

# Find-PCNXClaudeEntries, with -AnyCase also collecting servers whose name differs from divine-pcnx only in letter case (prune).
function Find-PCNXClaudeServerEntries($Node, [System.Collections.ArrayList]$Found, [switch]$AnyCase) {
    if ($Node -is [array]) { foreach ($item in $Node) { Find-PCNXClaudeServerEntries $item $Found -AnyCase:$AnyCase }; return }
    if ($Node -isnot [pscustomobject]) { return }
    foreach ($prop in $Node.PSObject.Properties) {
        if ($prop.Name -ceq 'mcpServers' -and $prop.Value -is [pscustomobject]) {
            $srv = Get-PCNXClaudeServerProperty $prop.Value -AnyCase:$AnyCase
            if ($srv) { $null = $Found.Add($srv.Value) }
        }
        Find-PCNXClaudeServerEntries $prop.Value $Found -AnyCase:$AnyCase
    }
}

# Every registration that prune must respect: each Claude Code entry (see Find-PCNXClaudeEntries) and the Codex entry, plus, for an
# entry whose mcp.mjs is a link into another folder, that folder as well (Get-PCNXLinkedRegistration). A Claude Code server whose
# name differs from divine-pcnx only in letter case is included as well: Claude Code runs it as a server of its own, so prune keeps
# the release it names (and, as before, refuses when that entry cannot be read with certainty).
# Throws when any of them cannot be read with certainty.
function Get-PCNXAllRegistrations([string]$ClaudeConfigPath, [string]$CodexConfigPath) {
    $list = New-Object System.Collections.ArrayList
    $entries = New-Object System.Collections.ArrayList
    Find-PCNXClaudeServerEntries (Read-PCNXClaudeConfig $ClaudeConfigPath) $entries -AnyCase
    foreach ($e in $entries) { $null = $list.Add((ConvertTo-PCNXClaudeRegistration $e)) }
    $codex = Get-PCNXCodexEntry -ConfigPath $CodexConfigPath
    if ($codex) { $null = $list.Add((New-PCNXRegistration 'Codex config' $codex.Command $codex.Mcp $codex.Python $codex.StateDir $codex.DownloadsDir)) }
    foreach ($r in @($list.ToArray())) {
        $real = Get-PCNXLinkedRegistration $r
        if ($real) { $null = $list.Add($real) }
    }
    return $list.ToArray()
}

# Node runs the real file behind the mcp.mjs path it is given (it resolves links in the main module's path), and that file's
# imports come from the folder it really lives in. So a registered mcp.mjs that is a file link into another release runs that
# release's code. Returns a copy of the registration rooted where mcp.mjs really lives (the release, or the folder itself when the
# real file is not at outputs\pcnx-report-runner\mcp.mjs), so prune keeps that release too; $null when mcp.mjs really lives in
# the registered release (no link, or a link that resolves back into it). Without a link the list of registrations is unchanged.
function Get-PCNXLinkedRegistration($Registration) {
    try {
        $real = Get-PCNXCanonicalPath $Registration.Mcp
        $root = if ($real -match '\\outputs\\pcnx-report-runner\\mcp\.mjs$') {
            [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($real)))
        } else { [IO.Path]::GetDirectoryName($real) }
        if (!$root) { return $null }
        $registered = (Get-PCNXCanonicalPath $Registration.Root).TrimEnd('\')
        if ([string]::Equals((Get-PCNXCanonicalPath $root).TrimEnd('\'), $registered, [StringComparison]::OrdinalIgnoreCase)) { return $null }
        return [pscustomobject]@{
            Source = "$($Registration.Source) (mcp.mjs is a link)"
            Root = $root
            Mcp = $real
            StateDir = $Registration.StateDir
            DownloadsDir = $Registration.DownloadsDir
        }
    } catch { return $null }
}

# Preflight for every command that changes or deletes releases or registrations (Install, Update, Rollback, Prune). Reads and
# validates each Claude Code entry and the Codex entry, and dry-runs the Codex rewrite on the text it found: the rewritten text
# must read back with the same entry. Throws before any side effect. Writes nothing. (Claude Code's JSON is rewritten whole by
# claude-config.mjs, so it has no layout to check beyond the reads.)
function Assert-PCNXRegistrationsSupported([string]$ClaudeConfigPath, [string]$CodexConfigPath) {
    $null = Get-PCNXAllRegistrations -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath
    if (!(Test-Path -LiteralPath $CodexConfigPath)) { return }
    $text = Read-PCNXCodexConfigText $CodexConfigPath
    $entry = Get-PCNXCodexEntryFromText -Text $text -ConfigPath $CodexConfigPath
    if (!$entry) { return }
    $rewritten = Get-PCNXCodexRewrite -Text $text -ConfigPath $CodexConfigPath -NodePath $entry.Command -McpPath $entry.Mcp -PythonPath $entry.Python -StateDir $entry.StateDir -DownloadsDir $entry.DownloadsDir
    $again = Get-PCNXCodexEntryFromText -Text $rewritten -ConfigPath $CodexConfigPath
    if (!(Test-PCNXSameText $again.Command $entry.Command) -or !(Test-PCNXSameText $again.Mcp $entry.Mcp) -or !(Test-PCNXSameText $again.Python $entry.Python) -or
        !(Test-PCNXSameText $again.StateDir $entry.StateDir) -or !(Test-PCNXSameText $again.DownloadsDir $entry.DownloadsDir)) {
        throw "Codex config ${CodexConfigPath}: the divine-pcnx entry cannot be rewritten in place. Nothing was changed."
    }
}

# Release root and data folders of each registration (Claude Code top-level, Codex). A missing registration is $null.
function Get-PCNXRegistrations([string]$ClaudeConfigPath, [string]$CodexConfigPath) {
    $claude = Get-PCNXClaudeEntry -ConfigPath $ClaudeConfigPath
    $codex = Get-PCNXCodexEntry -ConfigPath $CodexConfigPath
    $c = if ($claude) { ConvertTo-PCNXClaudeRegistration $claude } else { $null }
    $x = if ($codex) { New-PCNXRegistration 'Codex config' $codex.Command $codex.Mcp $codex.Python $codex.StateDir $codex.DownloadsDir } else { $null }
    [pscustomobject]@{ Claude = $c; Codex = $x }
}

# Version of the release a registration points to (0.0.0 when its package.json is missing or unreadable).
function Get-PCNXRegistrationVersion($Registration) {
    $pkg = Join-Path $Registration.Root 'outputs\pcnx-report-runner\package.json'
    $version = '0.0.0'
    if (Test-Path -LiteralPath $pkg) { try { $version = [string](Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version } catch {} }
    return $version
}

# State folder a registration makes the server use: PCNX_STATE_DIR for 0.15+ (or the release default when unset).
# Older releases ignore PCNX_STATE_DIR and keep their own work\pcnx-runner, so that is the answer for them.
function Get-PCNXRegisteredStateDir($Registration) {
    $selected = if ($Registration.StateDir) { [IO.Path]::GetFullPath($Registration.StateDir) } else { Join-Path $Registration.Root 'work\pcnx-runner' }
    return Get-PCNXReleaseStateDir -ReleaseDir $Registration.Root -Version (Get-PCNXRegistrationVersion $Registration) -SelectedStateDir $selected
}

# Downloads folder a registration makes the server write to: PCNX_DOWNLOADS_DIR for 0.15+ (or the release default when unset).
# Older releases ignore PCNX_DOWNLOADS_DIR and keep their own outputs\pcnx-report-runner\downloads.
function Get-PCNXRegisteredDownloadsDir($Registration) {
    $selected = if ($Registration.DownloadsDir) { [IO.Path]::GetFullPath($Registration.DownloadsDir) } else { Join-Path $Registration.Root 'outputs\pcnx-report-runner\downloads' }
    return Get-PCNXReleaseDownloadsDir -ReleaseDir $Registration.Root -Version (Get-PCNXRegistrationVersion $Registration) -SelectedDownloadsDir $selected
}

# Lexical overlap: the same folder, or one inside the other. Pure string comparison; nothing is read from the disk.
function Test-PCNXPathOverlap([string]$First, [string]$Second) {
    $p = $First.TrimEnd('\')
    $q = $Second.TrimEnd('\')
    return [string]::Equals($p, $q, [StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith("$q\", [StringComparison]::OrdinalIgnoreCase) -or $q.StartsWith("$p\", [StringComparison]::OrdinalIgnoreCase)
}

# Two folder lists overlap when any pair does.
function Test-PCNXFormsOverlap($First, $Second) {
    foreach ($a in $First) { foreach ($b in $Second) { if (Test-PCNXPathOverlap $a $b) { return $true } } }
    return $false
}

# Every spelling of one folder: as written (lexical), fully resolved (canonical), and each junction on the way down, both as
# written and where it points. A link can hide a path from a comparison of one spelling only, so all of them are compared.
function Get-PCNXPathForms([string]$Path) {
    $forms = New-Object System.Collections.Generic.List[string]
    $lexical = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    $forms.Add($lexical)
    $forms.Add((Get-PCNXCanonicalPath $lexical).TrimEnd('\'))
    $dir = [IO.Path]::GetDirectoryName($lexical)
    while ($dir) {
        if (Test-PCNXReparse $dir) { $forms.Add($dir.TrimEnd('\')); $forms.Add((Get-PCNXCanonicalPath $dir).TrimEnd('\')) }
        $dir = [IO.Path]::GetDirectoryName($dir)
    }
    return @($forms | Select-Object -Unique)
}

# The folder itself, as written and resolved (no junction ancestors). Used to recognise a registered release.
function Get-PCNXPlainForms([string]$Path) {
    $lexical = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    return @($lexical, (Get-PCNXCanonicalPath $lexical).TrimEnd('\') | Select-Object -Unique)
}

# Folders a registration makes the server use: its state and downloads folders when set, and the defaults of the release it
# runs (work\pcnx-runner and outputs\pcnx-report-runner\downloads; older releases ignore the environment variables).
function Get-PCNXProtectedForms($Registration) {
    $paths = @(
        (Join-Path $Registration.Root 'work\pcnx-runner'),
        (Join-Path $Registration.Root 'outputs\pcnx-report-runner\downloads')
    )
    if ($Registration.StateDir) { $paths += $Registration.StateDir }
    if ($Registration.DownloadsDir) { $paths += $Registration.DownloadsDir }
    return @($paths | ForEach-Object { Get-PCNXPathForms $_ } | Select-Object -Unique)
}

# The state and downloads folders the existing registrations give the server; $null for a folder no registration sets explicitly.
# Throws when Claude Code and Codex disagree on one (compared as the server would use them, so a pre-0.15 registration's own
# downloads folder counts), so an install, update or rollback never moves data silently. Nothing is written here.
# -IgnoreState / -IgnoreDownloads skip a folder the caller passes explicitly, so only the folders still to be decided are checked.
function Get-PCNXCurrentLocations {
    param([string]$ClaudeConfigPath, [string]$CodexConfigPath, [switch]$IgnoreState, [switch]$IgnoreDownloads)
    $reg = Get-PCNXRegistrations -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $CodexConfigPath
    $regs = @($reg.Claude, $reg.Codex) | Where-Object { $_ }
    $result = [pscustomobject]@{ StateDir = $null; DownloadsDir = $null }
    if (!$regs) { return $result }
    if (!$IgnoreState) {
        $states = @($regs | ForEach-Object { Get-PCNXRegisteredStateDir $_ })
        $canon = @($states | ForEach-Object { (Get-PCNXCanonicalPath $_).TrimEnd('\') })
        if (@($canon | Where-Object { $_ -ne $canon[0] }).Count) {
            throw "Claude Code and Codex point to different PCNX state folders: $($states[0]) and $($states[1]). Nothing was changed. Choose the folder to keep and re-run with -StateDir <folder>."
        }
        $result.StateDir = $states[0]
    }
    if (!$IgnoreDownloads) {
        $dl = @($regs | ForEach-Object { (Get-PCNXCanonicalPath (Get-PCNXRegisteredDownloadsDir $_)).TrimEnd('\') })
        if (@($dl | Where-Object { $_ -ne $dl[0] }).Count) {
            throw 'Claude Code and Codex disagree on the PCNX downloads folder (one sets PCNX_DOWNLOADS_DIR and the other does not, or they differ). Nothing was changed. Choose one with -DownloadsDir <folder> and re-run.'
        }
        $set = $regs | Where-Object { $_.DownloadsDir -and (Test-PCNXReleaseHonoursDataEnv (Get-PCNXRegistrationVersion $_)) } | Select-Object -First 1
        if ($set) { $result.DownloadsDir = [IO.Path]::GetFullPath($set.DownloadsDir) }
    }
    return $result
}

function Get-PCNXReleases([string]$ReleasesRoot) {
    if (!(Test-Path -LiteralPath $ReleasesRoot)) { return @() }
    if (Test-PCNXReparse $ReleasesRoot) { throw "$ReleasesRoot is a link. Refusing to list or change releases through it." }
    $rows = foreach ($d in (Get-ChildItem -LiteralPath $ReleasesRoot -Directory)) {
        if ($d.Name -notmatch '^\d+\.\d+\.\d+-[0-9a-f]+$') { continue }
        $pkg = Join-Path $d.FullName 'outputs\pcnx-report-runner\package.json'
        $ver = '0.0.0'
        if (Test-Path -LiteralPath $pkg) { try { $ver = [string](Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version } catch {} }
        [pscustomobject]@{ Name = $d.Name; Path = $d.FullName; Version = $ver; Modified = $d.LastWriteTime }
    }
    return @($rows | Sort-Object -Property @{ Expression = { try { [version]$_.Version } catch { [version]'0.0.0' } } }, Modified -Descending)
}

function Test-PCNXReparse([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { return $false }
    return [bool]((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
}

# Full path with every junction/symlink resolved (a missing tail is kept as written). Compare canonical paths, never raw ones.
function Get-PCNXCanonicalPath([string]$Path) {
    if (!('PcnxFinalPath' -as [type])) {
        Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class PcnxFinalPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    public static string Get(string path) {
        IntPtr h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (h == new IntPtr(-1)) return null;
        try {
            var sb = new StringBuilder(32768);
            uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
            if (n == 0 || n >= sb.Capacity) return null;
            var s = sb.ToString();
            if (s.StartsWith(@"\\?\UNC\")) return @"\\" + s.Substring(8);
            return s.StartsWith(@"\\?\") ? s.Substring(4) : s;
        } finally { CloseHandle(h); }
    }
}
'@
    }
    $cur = [IO.Path]::GetFullPath($Path)
    $tail = @()
    while ($cur -and !(Test-Path -LiteralPath $cur)) { $tail = @([IO.Path]::GetFileName($cur)) + $tail; $cur = [IO.Path]::GetDirectoryName($cur) }
    if (!$cur) { return [IO.Path]::GetFullPath($Path).TrimEnd('\') }
    $real = [PcnxFinalPath]::Get($cur)
    if (!$real) { $real = $cur }
    return (@($real.TrimEnd('\')) + $tail) -join '\'
}

# Throws unless ReleaseDir is a plain folder directly under ReleasesRoot. A link is never a release and is never deleted through.
function Assert-PCNXDeletableRelease([string]$ReleaseDir, [string]$ReleasesRoot) {
    if (Test-PCNXReparse $ReleasesRoot) { throw "$ReleasesRoot is a link. Refusing to delete from it." }
    if (Test-PCNXReparse $ReleaseDir) { throw "$(Split-Path $ReleaseDir -Leaf) is a link. Remove the link itself by hand, not its target." }
    $parent = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ReleaseDir))
    if ((Get-PCNXCanonicalPath $parent) -ne (Get-PCNXCanonicalPath $ReleasesRoot)) { throw "$ReleaseDir is not directly under $ReleasesRoot." }
}

# Why a release folder is not self-contained and code-only (returned without "keep:"), or $null when it is. The whole tree is
# checked, and links are never followed: any junction or symlink; any folder named work or private; any downloads folder
# that has content; any database, WAL, DPAPI, CSV or XLSX file. A folder that cannot be read is kept too.
function Get-PCNXReleaseUnsafeReason([string]$ReleaseDir) {
    try { return (Find-PCNXUnsafeEntry $ReleaseDir) } catch { return 'could not read the folder' }
}

function Find-PCNXUnsafeEntry([string]$Dir) {
    foreach ($child in ([IO.DirectoryInfo]$Dir).EnumerateFileSystemInfos()) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { return 'contains a junction or symlink' }
        if ($child -is [IO.DirectoryInfo]) {
            if ($child.Name -eq 'work') { return 'has a work folder (state)' }
            if ($child.Name -eq 'private') { return 'has a private folder' }
            if ($child.Name -eq 'downloads' -and @($child.GetFileSystemInfos()).Count) { return 'downloads holds files (run retention first)' }
            $inner = Find-PCNXUnsafeEntry $child.FullName
            if ($inner) { return $inner }
        }
        elseif ($child.Name -match '\.(sqlite3?|db|db-wal|db-shm|sqlite-wal|sqlite-shm|sqlite3-wal|sqlite3-shm|sqlite-journal|wal|shm|dpapi|csv|xlsx)$') {
            return 'holds database, capture or credential files'
        }
    }
    return $null
}

# Sums file bytes without descending into or counting links.
function Get-PCNXTreeBytes([string]$Path) {
    $total = [long]0
    $dir = [IO.DirectoryInfo]$Path
    foreach ($child in $dir.EnumerateFileSystemInfos()) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($child -is [IO.DirectoryInfo]) { $total += Get-PCNXTreeBytes $child.FullName }
        else { $total += $child.Length }
    }
    return $total
}

# Deletes a tree. Links are removed as links (never followed), so a junction's target is never touched.
# The reparse check must come before any attribute change: clearing attributes would turn a link into a plain folder.
# A linked root is refused outright: enumerating it would delete the link target's contents.
function Remove-PCNXReleaseTree([string]$Path) {
    if (Test-PCNXReparse $Path) { throw "Refusing to delete through a link: $Path" }
    $dir = [IO.DirectoryInfo]$Path
    foreach ($child in $dir.EnumerateFileSystemInfos()) {
        $isLink = [bool]($child.Attributes -band [IO.FileAttributes]::ReparsePoint)
        if ($child -is [IO.DirectoryInfo]) {
            if (!$isLink) { Remove-PCNXReleaseTree $child.FullName }
            [IO.Directory]::Delete($child.FullName, $false)
        } else {
            if ($child.Attributes -band [IO.FileAttributes]::ReadOnly) { $child.Attributes = [IO.FileAttributes]::Normal }
            [IO.File]::Delete($child.FullName)
        }
    }
}
