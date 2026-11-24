param([ValidateSet('lease','identity','compile')][string]$Mode)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
# Never enumerate processes or follow ParentProcessId. Job membership is assigned atomically by CreateProcess.
function Initialize-BillingJobType {
if ('BillingKernel' -as [type]) { return }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class BillingKernel {
  [StructLayout(LayoutKind.Sequential)] struct Limits { public long User, Job; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong A,B,C,D,E,F; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits { public Limits Basic; public IO Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup { public int Size; public string Reserved, Desktop, Title; public uint X,Y,W,H,CX,CY,Fill,Flags; public short Show, Count; public IntPtr Reserved2,In,Out,Err; }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup Info; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process,Thread; public uint Pid,Tid; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long A,B,C,D; public uint Faults,Total,Active,Terminated; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public int Size; public IntPtr Descriptor; public int Inherit; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFile(string name,uint access,uint share,ref Security security,uint creation,uint flags,IntPtr template);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObject(uint access,bool inherit,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int type,ref ExtendedLimits info,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int type,out Accounting info,uint size,IntPtr ret);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attr,IntPtr value,IntPtr size,IntPtr prev,IntPtr ret);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string exe,StringBuilder cmd,IntPtr psa,IntPtr tsa,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx si,out ProcessInfo pi);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static IntPtr Start(string name,string exe,string command,string input,string output) {
    IntPtr job=CreateJobObject(IntPtr.Zero,name), list=IntPtr.Zero, value=IntPtr.Zero, handles=IntPtr.Zero, rd=IntPtr.Zero, wr=IntPtr.Zero; ProcessInfo pi=new ProcessInfo(); bool initialized=false,success=false;
    Check(job!=IntPtr.Zero);
    try {
      if(Marshal.GetLastWin32Error()==183) throw new InvalidOperationException("Job already exists");
      ExtendedLimits limits=new ExtendedLimits(); limits.Basic.Flags=0x2000; // KILL_ON_JOB_CLOSE; NO breakaway flags
      Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(limits)));
      Security sa=new Security();sa.Size=Marshal.SizeOf(sa);sa.Inherit=1;
      rd=CreateFile(input,0x80000000,0,ref sa,3,0,IntPtr.Zero);Check(rd!=new IntPtr(-1));
      wr=CreateFile(output,0x40000000,0,ref sa,3,0,IntPtr.Zero);Check(wr!=new IntPtr(-1));
      IntPtr size=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
      list=Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(list,2,0,ref size)); initialized=true;
      value=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(value,job);
      Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x2000D),value,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero)); // JOB_LIST
      handles=Marshal.AllocHGlobal(2*IntPtr.Size);Marshal.WriteIntPtr(handles,rd);Marshal.WriteIntPtr(handles,IntPtr.Size,wr);
      Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20002),handles,new IntPtr(2*IntPtr.Size),IntPtr.Zero,IntPtr.Zero)); // Only the two CDP handles inherit.
      command+=" --remote-debugging-pipe --remote-debugging-io-pipes="+rd.ToInt64()+","+wr.ToInt64();
      StartupEx si=new StartupEx(); si.Info.Size=Marshal.SizeOf(si); si.Attributes=list;
      // Atomic job assignment; HANDLE_LIST excludes the service lock and Job handles.
      Check(CreateProcess(exe,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x08080004,IntPtr.Zero,null,ref si,out pi));
      Check(ResumeThread(pi.Thread)!=0xffffffff); success=true; return job;
    } finally {
      if(pi.Thread!=IntPtr.Zero) CloseHandle(pi.Thread); if(pi.Process!=IntPtr.Zero) CloseHandle(pi.Process);
      if(rd!=IntPtr.Zero&&rd!=new IntPtr(-1))CloseHandle(rd);if(wr!=IntPtr.Zero&&wr!=new IntPtr(-1))CloseHandle(wr);if(handles!=IntPtr.Zero)Marshal.FreeHGlobal(handles);
      if(initialized) DeleteProcThreadAttributeList(list); if(list!=IntPtr.Zero) Marshal.FreeHGlobal(list); if(value!=IntPtr.Zero) Marshal.FreeHGlobal(value);
      if(!success) CloseHandle(job);
    }
  }
  public static uint Inspect(string name,bool terminate) {
    IntPtr job=OpenJobObject(terminate?0x000cU:0x0004U,false,name);
    if(job==IntPtr.Zero) { if(Marshal.GetLastWin32Error()==2) return 0; throw new Win32Exception(Marshal.GetLastWin32Error()); }
    try { if(terminate) Check(TerminateJobObject(job,1)); Accounting info; Check(QueryInformationJobObject(job,1,out info,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero)); return info.Active; }
    finally { CloseHandle(job); }
  }
}
'@
}
if($Mode -eq 'compile'){ Initialize-BillingJobType; 'compiled'; exit }
$v=[Console]::ReadLine()|ConvertFrom-Json
if($Mode -eq 'identity'){
  try{$p=[Diagnostics.Process]::GetProcessById([int]$v.pid);try{@{pid=$p.Id;born=$p.StartTime.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress}finally{$p.Dispose()}}
  catch [ArgumentException]{'null'}
  exit
}
if($Mode -eq 'lease'){
  $f=$null;$jobs=@{};$released=$false
  try{
    $f=[IO.File]::Open($v.file,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::Read)
    if($f.Length -gt 4096){throw 'Oversized instance lock record'}
    if($f.Length){
      $buf=New-Object byte[] ([int]$f.Length);[void]$f.Read($buf,0,$buf.Length);$old=[Text.Encoding]::UTF8.GetString($buf)|ConvertFrom-Json
      if($old.instance -notmatch '^[a-f0-9-]{36}$' -or !$old.pid -or [long]$old.pid -le 0 -or [long]$old.pid -gt 2147483647 -or $old.born -notmatch '^\d{4}-\d\d-\d\dT[\d:.]+Z$'){throw 'Uncertain previous connector identity'}
      $oldDate=[DateTime]::Parse($old.born)
      try{$p=[Diagnostics.Process]::GetProcessById([int]$old.pid);try{if($p.StartTime.ToUniversalTime().ToString('o') -eq $old.born){throw 'Previous connector is still alive'}}finally{$p.Dispose()}}catch [ArgumentException]{}
    }
    # Prove the process identity in the guardian that holds the exclusive file handle.
    $p=[Diagnostics.Process]::GetProcessById([int]$v.owner.pid)
    try{$owner=@{instance=$v.owner.instance;pid=$p.Id;born=$p.StartTime.ToUniversalTime().ToString('o')}}finally{$p.Dispose()}
    $bytes=[Text.Encoding]::UTF8.GetBytes(($owner|ConvertTo-Json -Compress));$f.Position=0;$f.SetLength(0);$f.Write($bytes,0,$bytes.Length);$f.Flush($true)
    @{locked=$true;owner=$owner}|ConvertTo-Json -Compress
    while($null -ne ($line=[Console]::ReadLine())){
      if($line -eq 'release'){$released=$true;break}
      $q=$line|ConvertFrom-Json
      try{
        if($q.marker -notmatch '^[a-f0-9-]{36}$'){throw 'Invalid job marker'}
        $name='Local\PCNX-Billing-'+$q.marker
        if($q.mode -in 'launch','query','terminate','finish'){Initialize-BillingJobType}
        switch($q.mode){
          'launch' {if($jobs.ContainsKey($q.marker) -or $q.pipes.Count -ne 2){throw 'Invalid launch'};foreach($pipe in $q.pipes){if($pipe -notmatch '^\\\\\.\\pipe\\pcnx-billing-[a-f0-9]{64}$'){throw 'Invalid pipe'}};$jobs[$q.marker]=[BillingKernel]::Start($name,$q.exe,$q.command,$q.pipes[0],$q.pipes[1]);@{id=$q.id;contained=$true}|ConvertTo-Json -Compress}
          'query' {@{id=$q.id;active=[BillingKernel]::Inspect($name,$false)}|ConvertTo-Json -Compress}
          'terminate' {@{id=$q.id;active=[BillingKernel]::Inspect($name,$true)}|ConvertTo-Json -Compress}
          'finish' {if([BillingKernel]::Inspect($name,$false) -ne 0){throw 'Job still active'};if($jobs.ContainsKey($q.marker)){[void][BillingKernel]::CloseHandle($jobs[$q.marker]);$jobs.Remove($q.marker)};@{id=$q.id;finished=$true}|ConvertTo-Json -Compress}
          default {throw 'Invalid operation'}
        }
      }catch{@{id=$q.id;error='KERNEL_OWNERSHIP_UNCERTAIN'}|ConvertTo-Json -Compress}
    }
  }finally{
    # The same guardian owns the exclusive service lock AND every job handle. A new starter cannot
    # acquire the lock while an old guardian could still launch a browser, even after connector death.
    foreach($job in $jobs.Values){[void][BillingKernel]::CloseHandle($job)}
    if($f){if($released){$f.SetLength(0);$f.Flush($true)};$f.Dispose()}
  }
  exit
}
