param([ValidateSet('save','load','secure')][string]$Mode, [Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$stage = $null
$bytes = $null
try {
    Add-Type -AssemblyName System.Security
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $entropy = [Text.Encoding]::UTF8.GetBytes('PCNXReportRunner-v1')
    if ($Mode -in @('save','secure')) {
        $dir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
        $null = New-Item -ItemType Directory -Force -Path $dir
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl.SetOwner($sid)
        foreach ($id in @($sid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        }
        [IO.Directory]::SetAccessControl($dir, $acl)
        if ($Mode -eq 'secure') { [Console]::Out.Write('{"secured":true}'); exit 0 }
        $raw = [Console]::In.ReadToEnd()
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
        [Console]::Out.Write('{"saved":true}')
    } else {
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $entropy, $scope)
        [Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
    }
} catch {
    [Console]::Error.Write(('Windows vault error at line {0} ({1}).' -f $_.InvocationInfo.ScriptLineNumber, $_.Exception.GetType().Name))
    exit 1
} finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    $raw = $null
    $sealed = $null
    if ($stage -and [IO.File]::Exists($stage)) { try { [IO.File]::Delete($stage) } catch {} }
}
