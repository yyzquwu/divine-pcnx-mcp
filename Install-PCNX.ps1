param([string]$ConfigPath, [switch]$NoRegister, [switch]$SkipDependencies)
$ErrorActionPreference = 'Stop'
$app = Join-Path $PSScriptRoot 'outputs\pcnx-report-runner'
$state = Join-Path $PSScriptRoot 'work'
$rt = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies'
New-Item -ItemType Directory -Force -Path $state | Out-Null
function Find-Exe($name, $fallback) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -notlike '*\WindowsApps\*') { return $cmd.Source }
    if (Test-Path -LiteralPath $fallback) { return $fallback }
    throw "$name is required. Install it from its official vendor, then rerun setup."
}
$node = Find-Exe node.exe (Join-Path $rt 'node\bin\node.exe')
& $node --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; new DatabaseSync(':memory:').close()"
if ($LASTEXITCODE) { throw 'Node.js 22.13 or newer is required (Node 24 LTS recommended).' }
$py = Find-Exe python.exe (Join-Path $rt 'python\python.exe')
$pdfPy = Join-Path $state 'python\Scripts\python.exe'
if (!$SkipDependencies) {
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
            & $node $npmCli ci --no-audit --no-fund
        }
        if ($LASTEXITCODE) { throw 'Node dependency installation failed.' }
    } finally { Pop-Location }
    if (!(Test-Path -LiteralPath $pdfPy)) {
        & $py -m venv (Join-Path $state 'python')
        if ($LASTEXITCODE) { throw 'Could not create the PDF Python environment.' }
    }
    & $pdfPy -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot 'requirements.txt')
    if ($LASTEXITCODE) { throw 'PDF dependency installation failed.' }
}
if (!(Test-Path -LiteralPath $pdfPy)) { $pdfPy = $py }
$q = { param($s) '"' + $s.Replace('\', '\\').Replace('"', '\"') + '"' }
$block = "[mcp_servers.divine-pcnx]`ncommand = $(& $q $node)`nargs = [$(& $q (Join-Path $app 'mcp.mjs'))]`nenv = { PCNX_PYTHON = $(& $q $pdfPy) }`n"
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'mcp-config.toml'), $block, [Text.UTF8Encoding]::new($false))
if (!$NoRegister) {
    if (!$ConfigPath) {
        $cfgDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
        $ConfigPath = Join-Path $cfgDir 'config.toml'
    }
    New-Item -ItemType Directory -Force -Path (Split-Path $ConfigPath) | Out-Null
    $txt = if (Test-Path -LiteralPath $ConfigPath) { [IO.File]::ReadAllText($ConfigPath) } else { '' }
    $rx = [regex]'(?ms)^\[mcp_servers\.divine-pcnx\][ \t]*\r?\n.*?(?=^\[|\z)'
    if ($txt -match '(?m)^\[mcp_servers\.divine-pcnx\.') { throw 'Existing PCNX subtables need manual review; use mcp-config.toml.' }
    if ($rx.Matches($txt).Count -gt 1) { throw 'Duplicate PCNX MCP sections need manual review.' }
    $next = if ($rx.IsMatch($txt)) { $rx.Replace($txt, [Text.RegularExpressions.MatchEvaluator]{ param($m) $block + "`n" }) } else { $txt.TrimEnd() + "`n`n" + $block }
    if (Test-Path -LiteralPath $ConfigPath) { Copy-Item -LiteralPath $ConfigPath -Destination ($ConfigPath + '.pcnx-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.bak') }
    [IO.File]::WriteAllText($ConfigPath, $next, [Text.UTF8Encoding]::new($false))
    Write-Output 'PCNX MCP registered. Reopen Codex to load it.'
}
Write-Output 'Setup complete. Open Start PCNX.cmd and use Connect PCNX for this machine first.'
