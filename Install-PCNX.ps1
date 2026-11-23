param([string]$ConfigPath, [string]$ClaudeConfigPath, [string]$StateDir, [string]$DownloadsDir, [switch]$NoRegister, [switch]$SkipClaude, [switch]$SkipCodex, [switch]$SkipDependencies)
$ErrorActionPreference = 'Stop'
$app = Join-Path $PSScriptRoot 'outputs\pcnx-report-runner'
. (Join-Path $app 'PCNX-Common.ps1')
if (!$ConfigPath) { $ConfigPath = if ($env:CODEX_HOME) { Join-Path $env:CODEX_HOME 'config.toml' } else { Join-Path $env:USERPROFILE '.codex\config.toml' } }
if (!$ClaudeConfigPath) { $ClaudeConfigPath = Join-Path $env:USERPROFILE '.claude.json' }
# Preflight: nothing below (folders, dependencies, config writes) runs unless both registrations can be read and rewritten.
Assert-PCNXRegistrationsSupported -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $ConfigPath
$state = Join-Path $PSScriptRoot 'work'
New-Item -ItemType Directory -Force -Path $state | Out-Null
# Existing registrations keep their data folders unless -StateDir / -DownloadsDir say otherwise. Refuses if Claude Code and Codex disagree.
$current = Get-PCNXCurrentLocations -ClaudeConfigPath $ClaudeConfigPath -CodexConfigPath $ConfigPath -IgnoreState:([bool]$StateDir) -IgnoreDownloads:([bool]$DownloadsDir)
# State location shared by both registrations. Default for a fresh install: this release's work\pcnx-runner.
if ($StateDir) { $stateFrom = '-StateDir' }
elseif ($current.StateDir) { $StateDir = $current.StateDir; $stateFrom = 'kept from the existing registration' }
else { $StateDir = Join-Path $state 'pcnx-runner'; $stateFrom = 'default' }
$StateDir = [IO.Path]::GetFullPath($StateDir)
Write-Output "PCNX state folder: $StateDir ($stateFrom)"
if ($DownloadsDir) { $DownloadsDir = [IO.Path]::GetFullPath($DownloadsDir) }
elseif ($current.DownloadsDir) { $DownloadsDir = $current.DownloadsDir; Write-Output "PCNX downloads folder kept from the existing registration: $DownloadsDir" }
$node = Resolve-PCNXNode
& $node.Path --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; new DatabaseSync(':memory:').close()"
if ($LASTEXITCODE) { throw 'Node.js 22.13 or newer is required (Node 24 LTS recommended).' }
Write-Output "Node runtime: $($node.Path) [$($node.Source)]"
$base = Resolve-PCNXBasePython
Write-Output "Python base for the PDF environment: $($base.Path) [$($base.Source)]"
# The venv lives inside this release. Its base interpreter is the stable runtime above, not a Codex path.
$venv = Join-Path $PSScriptRoot 'python'
$pdfPy = Join-Path $venv 'Scripts\python.exe'
if (!$SkipDependencies) {
    # Refuse to run npm ci over a link: it could clear the target project's real node_modules.
    if (Test-PCNXReparse (Join-Path $app 'node_modules')) { throw "$app\node_modules is a link. Remove the link itself (not its target), then rerun setup." }
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    Push-Location $app
    try {
        if ($npm) { & $npm.Source ci --no-audit --no-fund }
        else {
            $npmDir = Join-Path $state 'npm'
            $npmCli = Join-Path $npmDir 'package\bin\npm-cli.js'
            if (!(Test-Path -LiteralPath $npmCli)) {
                New-Item -ItemType Directory -Force -Path $npmDir | Out-Null
                $meta = Invoke-RestMethod 'https://registry.npmjs.org/npm/11.6.2' -TimeoutSec 60
                $tgz = Join-Path $npmDir 'npm.tgz'
                Invoke-WebRequest $meta.dist.tarball -OutFile $tgz -UseBasicParsing -TimeoutSec 120
                $sha = [Security.Cryptography.SHA512]::Create()
                $sum = [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($tgz)))
                $sha.Dispose()
                if ("sha512-$sum" -ne $meta.dist.integrity) { throw 'npm download integrity check failed.' }
                & tar.exe -xzf $tgz -C $npmDir
                if ($LASTEXITCODE) { throw 'Could not extract npm.' }
            }
            & $node.Path $npmCli ci --no-audit --no-fund
        }
        if ($LASTEXITCODE) { throw 'Node dependency installation failed.' }
    } finally { Pop-Location }
    if (Test-PCNXReparse $venv) { throw "$venv is a link. Remove the link itself, then rerun setup." }
    if (!(Test-Path -LiteralPath $pdfPy)) {
        & $base.Path -m venv $venv
        if ($LASTEXITCODE) { throw 'Could not create the PDF Python environment.' }
    }
    & $pdfPy -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot 'requirements.txt')
    if ($LASTEXITCODE) { throw 'PDF dependency installation failed.' }
}
if (!(Test-Path -LiteralPath $pdfPy)) { $pdfPy = $base.Path }
$mcp = Join-Path $app 'mcp.mjs'
$block = New-PCNXCodexBlock -NodePath $node.Path -McpPath $mcp -PythonPath $pdfPy -StateDir $StateDir -DownloadsDir $DownloadsDir
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'mcp-config.toml'), $block, [Text.UTF8Encoding]::new($false))
# Both registrations change together or not at all: if Claude Code fails after Codex was rewritten, Codex is put back.
$priorCodex = $null
$codexWritten = $false
if (!$NoRegister -and !$SkipCodex) {
    $priorCodex = Get-PCNXCodexEntry -ConfigPath $ConfigPath
    $null = Set-PCNXCodexRegistration -ConfigPath $ConfigPath -NodePath $node.Path -McpPath $mcp -PythonPath $pdfPy -StateDir $StateDir -DownloadsDir $DownloadsDir
    $codexWritten = $true
    Write-Output 'PCNX MCP registered in Codex. Reopen Codex to load it.'
}
if (!$NoRegister -and !$SkipClaude) {
    try {
        $result = Set-PCNXClaudeRegistration -ConfigPath $ClaudeConfigPath -NodePath $node.Path -McpPath $mcp -PythonPath $pdfPy -StateDir $StateDir -DownloadsDir $DownloadsDir -ScriptPath (Join-Path $app 'claude-config.mjs')
    } catch {
        $why = $_.Exception.Message
        if ($codexWritten -and $priorCodex) {
            $fix = Restore-PCNXRegistrations -CodexConfigPath $ConfigPath -ClaudeConfigPath $ClaudeConfigPath -OldCodex $priorCodex -OldClaude $null -ClaudeScriptPath (Join-Path $app 'claude-config.mjs')
            if ($fix.Ok) { throw "Claude Code registration failed, so the Codex registration was put back as it was. $why" }
            throw "Claude Code registration failed AND the Codex registration could not be put back ($($fix.Problems -join ' ')). Check $ConfigPath. $why"
        }
        throw
    }
    $backupText = if ($result.backup) { $result.backup } else { '(new file, no backup)' }
    Write-Output "PCNX MCP registered in Claude Code ($ClaudeConfigPath). Backup: $backupText"
}
Write-Output 'Setup complete. Open Start PCNX.cmd and use Connect PCNX for this machine first.'
