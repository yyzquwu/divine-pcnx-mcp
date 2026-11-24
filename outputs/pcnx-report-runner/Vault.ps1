param([ValidateSet('save','load','secure','worker')][string]$Mode, [Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy = [Text.Encoding]::UTF8.GetBytes('PCNXReportRunner-v1')
function Test-PrivateAcl([string]$dir,[Security.Principal.SecurityIdentifier]$sid) {
    $acl = [IO.Directory]::GetAccessControl($dir)
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { return $false }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne 2 -or @($rules.IdentityReference.Value | Sort-Object -Unique).Count -ne 2) { return $false }
    foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -notin @($sid.Value,'S-1-5-18') -or $rule.IsInherited -or
            $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or
            $rule.InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $rule.PropagationFlags -ne 'None') { return $false }
    }
    return $true
}
function Invoke-Vault([string]$Mode,[string]$Path,[string]$raw) {
  $stage = $null
  $bytes = $null
  try {
    if ($Mode -in @('save','secure')) {
        $dir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
        if (![IO.Directory]::Exists($dir)) { $null = [IO.Directory]::CreateDirectory($dir) }
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        if (!(Test-PrivateAcl $dir $sid)) {
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetAccessRuleProtection($true, $false)
            $acl.SetOwner($sid)
            foreach ($id in @($sid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
            }
            [IO.Directory]::SetAccessControl($dir, $acl)
        }
        if ($Mode -eq 'secure') { return '{"secured":true}' }
        $null = $raw | ConvertFrom-Json
        $bytes = [Text.Encoding]::UTF8.GetBytes($raw)
        $sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
        $target = [IO.Path]::GetFullPath($Path)
        $stage = Join-Path $dir ('.vault-' + [Guid]::NewGuid().ToString('N') + '.tmp')
        $stream = [IO.File]::Open($stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($sealed, 0, $sealed.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        if ([IO.File]::Exists($target)) { [IO.File]::Replace($stage, $target, [NullString]::Value) }
        else { [IO.File]::Move($stage, $target) }
        $stage = $null
        return '{"saved":true}'
    } else {
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $entropy, $scope)
        return [Text.Encoding]::UTF8.GetString($bytes)
    }
  } finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    $raw = $null
    $sealed = $null
    if ($stage -and [IO.File]::Exists($stage)) { try { [IO.File]::Delete($stage) } catch {} }
  }
}
if ($Mode -eq 'worker') {
    $dir = [IO.Path]::GetFullPath($Path)
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if ($line -ceq '{"mode":"ready"}') {
            [Console]::Out.WriteLine('{"ok":true,"raw":"true"}')
            continue
        }
        $request = $null
        $result = $null
        try {
            if ($line.Length -gt 16777216) { throw 'Request too large.' }
            $request = $line | ConvertFrom-Json
            if ($request.mode -notin @('save','load','secure') -or $request.name -notin @('login','session','test')) { throw 'Invalid request.' }
            $target = Join-Path $dir ($request.name + '.dpapi')
            $result = Invoke-Vault $request.mode $target $request.raw
            [Console]::Out.WriteLine((@{ok=$true;raw=$result} | ConvertTo-Json -Compress))
        } catch { [Console]::Out.WriteLine('{"ok":false}') }
        finally { $line=$null; $request=$null; $result=$null }
    }
} else {
    try {
        $raw = if ($Mode -eq 'save') { [Console]::In.ReadToEnd() } else { '' }
        [Console]::Out.Write((Invoke-Vault $Mode $Path $raw))
    } catch {
        [Console]::Error.Write(('Windows vault error at line {0} ({1}).' -f $_.InvocationInfo.ScriptLineNumber, $_.Exception.GetType().Name))
        exit 1
    } finally { $raw=$null }
}
