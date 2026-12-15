$script:SuperAgentJobSource = @'
using System;
using System.Runtime.InteropServices;
public static class SuperAgentJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct BasicLimit {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IoCounters {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct ExtendedLimit {
    public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
}
'@
Add-Type -TypeDefinition $script:SuperAgentJobSource -Language CSharp

function New-SuperAgentJob {
  $job = [SuperAgentJob]::CreateJobObject([IntPtr]::Zero, $null)
  if ($job -eq [IntPtr]::Zero) { throw "CreateJobObject failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  $limit = [SuperAgentJob+ExtendedLimit]::new()
  $limit.Basic.LimitFlags = 0x2000
  if (-not [SuperAgentJob]::SetInformationJobObject($job, 9, [ref]$limit, [Runtime.InteropServices.Marshal]::SizeOf($limit))) {
    [SuperAgentJob]::CloseHandle($job) | Out-Null
    throw 'SetInformationJobObject failed.'
  }
  return $job
}

function Stop-SuperAgentJob([IntPtr]$Job) {
  if ($Job -ne [IntPtr]::Zero) {
    if (-not [SuperAgentJob]::TerminateJobObject($Job, 1)) { throw 'TerminateJobObject failed.' }
    if (-not [SuperAgentJob]::CloseHandle($Job)) { throw 'CloseHandle failed.' }
  }
}
