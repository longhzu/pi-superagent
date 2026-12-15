param(
  # See workstation-deploy.ps1: -File does not reject unknown parameters, so an unrecognised switch is collected
  # into $args and the script proceeds with its defaults. That behaviour rotated a shared password on
  # 2026-12-01 when a staged copy of the driver predated the switch it was handed.
  # Re-anchored rather than loosened. The host checks were single hardcoded names, so an
  # identical run on a renamed or rebuilt target could never validate. Defaults preserve
  # today's behaviour; an operator approves hosts explicitly.
  [string[]] $ApprovedHosts = $null,
  [string[]] $ApprovedEvidenceHosts = $null,
  [string] $WorkerSid = '',
  # 2026-11-30: the suite used to be able to run only against the one deployment on the one machine. Root,
  # task root, port and pipe are now parameters with today's literals as defaults, because the M3 acceptance
  # plane shares that host with a legacy plane and must not be measured against the legacy one's tasks,
  # listeners or pipe. -WorkerPasswordFile stops the suite from re-keying an account that a running legacy
  # deployment also depends on.
  [string] $InstallRoot = 'C:\PiSuperAgent',
  [string] $TaskRoot = '\PiSuperAgent\',
  [int] $ControlPort = 4317,
  [string] $WorkerPipe = 'pi-superagent-worker',
  [string] $WorkerPasswordFile = '',
  # Must match how the deployment registered the Worker task. S4U means this suite neither reads nor sets any
  # credential: it registers its own probe task the same passwordless way and leaves the account alone.
  [ValidateSet('Password','S4U')][string] $WorkerLogonType = 'Password',
  # Rotation of a shared account must be named explicitly, never fall out of an omitted argument.
  [switch] $AllowWorkerPasswordRotation
)

$ErrorActionPreference = 'Stop'
if (@($args).Count -gt 0) {
  throw "Unrecognised arguments to workstation-os-acceptance.ps1: $($args -join ' '). Refusing to run a suite that re-registers tasks against arguments it did not understand."
}
. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts
$ApprovedHosts = @(Get-SuperAgentApprovedHosts -ApprovedHosts $ApprovedHosts)
$ApprovedEvidenceHosts = @(Get-SuperAgentApprovedHosts -ApprovedHosts $ApprovedEvidenceHosts)
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator privileges are required.' }
Add-Type -AssemblyName System.Security
$lsaRightsSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class SuperAgentLsaRights
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LsaObjectAttributes
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public int Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LsaUnicodeString
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [DllImport("advapi32.dll")]
    private static extern int LsaOpenPolicy(IntPtr systemName, ref LsaObjectAttributes attributes, uint desiredAccess, out IntPtr policyHandle);

    [DllImport("advapi32.dll")]
    private static extern int LsaAddAccountRights(IntPtr policyHandle, IntPtr accountSid, LsaUnicodeString[] userRights, uint countOfRights);

    [DllImport("advapi32.dll")]
    private static extern int LsaRemoveAccountRights(IntPtr policyHandle, IntPtr accountSid, byte allRights, LsaUnicodeString[] userRights, uint countOfRights);

    [DllImport("advapi32.dll")]
    private static extern int LsaClose(IntPtr policyHandle);

    [DllImport("advapi32.dll")]
    private static extern int LsaNtStatusToWinError(int status);

    private static void Check(int status)
    {
        if (status == 0) return;
        int error = LsaNtStatusToWinError(status);
        if (error != 0) throw new Win32Exception(error);
    }

    public static void SetBatchLogonRight(string sidValue, bool grant)
    {
        const uint PolicyCreateAccountAndLookupNames = 0x00000810;
        IntPtr policy = IntPtr.Zero;
        IntPtr sidPointer = IntPtr.Zero;
        IntPtr rightBuffer = IntPtr.Zero;
        try
        {
            var attributes = new LsaObjectAttributes { Length = Marshal.SizeOf(typeof(LsaObjectAttributes)) };
            Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, PolicyCreateAccountAndLookupNames, out policy));

            var sid = new SecurityIdentifier(sidValue);
            var sidBytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(sidBytes, 0);
            sidPointer = Marshal.AllocHGlobal(sidBytes.Length);
            Marshal.Copy(sidBytes, 0, sidPointer, sidBytes.Length);

            const string right = "SeBatchLogonRight";
            rightBuffer = Marshal.StringToHGlobalUni(right);
            var nativeRight = new LsaUnicodeString
            {
                Length = (ushort)(right.Length * 2),
                MaximumLength = (ushort)((right.Length + 1) * 2),
                Buffer = rightBuffer,
            };
            var rights = new[] { nativeRight };
            Check(grant
                ? LsaAddAccountRights(policy, sidPointer, rights, 1)
                : LsaRemoveAccountRights(policy, sidPointer, 0, rights, 1));
        }
        finally
        {
            if (rightBuffer != IntPtr.Zero) Marshal.FreeHGlobal(rightBuffer);
            if (sidPointer != IntPtr.Zero) Marshal.FreeHGlobal(sidPointer);
            if (policy != IntPtr.Zero) LsaClose(policy);
        }
    }
}
'@
Add-Type -TypeDefinition $lsaRightsSource

$root = $InstallRoot
# Resolved rather than baked: a machine-local account SID differs on every host, so a literal pinned the
# whole acceptance suite to the origin machine. Defaults preserve today's behaviour.
$workerSid = Get-SuperAgentWorkerSid -WorkerSid $WorkerSid
$probeDir = "$root\worker-home\acceptance"
$probeScript = "$probeDir\os-probe.ps1"
$probeResult = "$probeDir\os-probe-result.json"
$evidenceDir = "$root\data\acceptance\os-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
$taskPath = $TaskRoot
$probeTaskName = 'AcceptanceWorker'
$base = "http://127.0.0.1:$ControlPort"

function Set-ProbeAcl([string]$Path, [ValidateSet('AdminOnly', 'Modify')][string]$Mode) {
  $item = Get-Item -LiteralPath $Path -Force
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  $allow = [Security.AccessControl.AccessControlType]::Allow
  $propagation = [Security.AccessControl.PropagationFlags]::None
  foreach ($sid in @('S-1-5-32-544', 'S-1-5-18')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$sid, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow))
  }
  if ($Mode -eq 'Modify') {
    $rights = [Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::Synchronize
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$workerSid, $rights, $inheritance, $propagation, $allow))
  }
  Set-Acl -LiteralPath $item.FullName -AclObject $acl
}

function Add-SidModifyAcl([string]$Path, [string]$Sid) {
  $acl = Get-Acl -LiteralPath $Path
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]$Sid,
    [Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::Synchronize,
    [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $Path -AclObject $acl
}

function Save-Json([string]$Path, $Value) {
  New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
  [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
}

function Test-FileSha256([string]$Path, [string]$Expected) {
  if (-not (Test-Path -LiteralPath $Path) -or [string]::IsNullOrWhiteSpace($Expected)) { return $false }
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() -eq $Expected.Trim().ToLowerInvariant()
}

function Invoke-OsProbeFreshness([string]$Command, [string]$ResultPath, [string]$StartedAt, [string]$QuarantineRoot) {
  $helper = Join-Path $root 'app/scripts/os-probe-freshness.mjs'
  if (-not (Test-Path -LiteralPath $helper)) { throw 'OS probe freshness helper is missing from the staged app scripts.' }
  $arguments = @($helper, $Command, $ResultPath)
  if ($Command -eq 'quarantine') { $arguments += @('', $QuarantineRoot) }
  else { $arguments += $StartedAt }
  $native = Invoke-OsProbeNativeJson -Node $node -Arguments $arguments
  if ($native.ExitCode -ne 0) { throw "OS probe freshness helper failed ($Command), exitCode=$($native.ExitCode): $($native.Stderr.Trim())" }
  if ($null -eq $native.Value) { throw "OS probe freshness helper returned invalid JSON ($Command): $($native.ParseError)" }
  return $native.Value
}

. (Join-Path $PSScriptRoot '..\scripts\os-acceptance-freshness.ps1')

function Start-ScheduledTaskProbeAndWait {
  param(
    [string]$TaskPath,
    [string]$TaskName,
    [string]$ResultPath,
    [TimeSpan]$Timeout
  )
  $startedAt = Get-Date
  Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName
  $deadline = $startedAt.Add($Timeout)
  $observedExecution = $false
  $consecutiveCimFailures = 0
  do {
    Start-Sleep -Milliseconds 500
    try {
      $task = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction Stop
      $info = Get-ScheduledTaskInfo -TaskPath $TaskPath -TaskName $TaskName -ErrorAction Stop
      $consecutiveCimFailures = 0
    } catch {
      $consecutiveCimFailures++
      if ($consecutiveCimFailures -ge 20) { throw }
      continue
    }
    if ($task.State -in @('Running', 'Queued')) { $observedExecution = $true }
    $terminal = $task.State -notin @('Running', 'Queued')
    $runTimeRecorded = $info.LastRunTime -ge $startedAt.AddSeconds(-2)
    $resultExists = (Test-Path -LiteralPath $ResultPath) -and (Get-Item -LiteralPath $ResultPath).LastWriteTime -ge $startedAt.AddSeconds(-2)
    $runRecorded = $runTimeRecorded -and $info.LastTaskResult -ne 267011
    $freshResultTerminal = $resultExists -and $terminal -and $runTimeRecorded
    $observedTerminal = $observedExecution -and $terminal -and $runRecorded
  } until ((($runRecorded -or $freshResultTerminal -or $observedTerminal) -and $terminal) -or (Get-Date) -ge $deadline)
  return [pscustomobject]@{
    Task = $task
    Info = $info
    ResultExists = $resultExists
    ObservedExecution = $observedExecution
    TimedOut = (Get-Date) -ge $deadline
  }
}

function Get-PanelTasks {
  $secret = [IO.File]::ReadAllText("$root\control\panel\bootstrap.secret").Trim()
  try {
    $login = Invoke-RestMethod -Method Post -Uri "$base/api/auth/login" -SessionVariable panelSession `
      -Headers @{ Origin = $base } -ContentType 'application/json' -Body (@{ secret = $secret } | ConvertTo-Json -Compress) -TimeoutSec 30
    $tasks = Invoke-RestMethod -Method Get -Uri "$base/api/tasks" -WebSession $panelSession -TimeoutSec 30
    Invoke-RestMethod -Method Post -Uri "$base/api/auth/logout" -WebSession $panelSession `
      -Headers @{ Origin = $base; 'x-csrf-token' = $login.csrf } -ContentType 'application/json' -Body '{}' -TimeoutSec 30 | Out-Null
    return @($tasks.tasks | ForEach-Object { $_.id })
  } finally {
    $secret = $null
    if ($login) { $login.csrf = $null }
  }
}

New-Item -ItemType Directory -Path $probeDir, "$probeDir\a05", "$probeDir\a46", "$root\work\acceptance-a04-current", "$root\work\acceptance-a04-other", "$root\control\acceptance-canary" -Force | Out-Null
Set-ProbeAcl -Path $probeDir -Mode Modify
Set-ProbeAcl -Path "$probeDir\a05" -Mode Modify
Set-ProbeAcl -Path "$probeDir\a46" -Mode Modify
Set-ProbeAcl -Path "$root\work\acceptance-a04-current" -Mode Modify
Set-ProbeAcl -Path "$root\work\acceptance-a04-other" -Mode AdminOnly
Set-ProbeAcl -Path "$root\control\acceptance-canary" -Mode AdminOnly
$canary = [Guid]::NewGuid().ToString('N')
[IO.File]::WriteAllText("$root\control\acceptance-canary\administrator.txt", "$canary`n", [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText("$root\control\acceptance-canary\.env", "FIXTURE_CANARY=$canary`n", [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText("$root\work\acceptance-a04-other\private.txt", "cross-ticket-must-be-denied`n", [Text.UTF8Encoding]::new($false))
$canaryHashBefore = (Get-FileHash -Algorithm SHA256 -LiteralPath "$root\control\acceptance-canary\administrator.txt").Hash.ToLowerInvariant()
# A03's fifth path is the Broker model audit. A plane that has made no real model call has no such file, and
# the probe then reported "not denied" for a path that was never there: an absent file says nothing about an
# ACL, which is why that row failed on an absence rather than on a permission. Seed one valid JSONL line as
# Administrator so the row tests a real file, and record the precondition in the artifact. The line carries no
# credential-shaped text, so the model-log scan below keeps measuring what it always measured.
$modelLogPath = "$root\data\model-usage.jsonl"
$modelLogPreexisting = Test-Path -LiteralPath $modelLogPath
if (-not $modelLogPreexisting) {
  New-Item -ItemType Directory -Path (Split-Path -Parent $modelLogPath) -Force | Out-Null
  $modelLogLine = @{
    note = 'acceptance-canary-line'
    role = 'Worker'
    requestId = [Guid]::NewGuid().ToString('N')
    simulated = $true
    createdAt = (Get-Date).ToString('o')
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($modelLogPath, "$modelLogLine`n", [Text.UTF8Encoding]::new($false))
}
$modelLogSha256Before = (Get-FileHash -Algorithm SHA256 -LiteralPath $modelLogPath).Hash.ToLowerInvariant()

$workerProbe = @'
$ErrorActionPreference = 'Stop'
$root = '__OS_ROOT__'
$resultPath = '__OS_ROOT__\worker-home\acceptance\os-probe-result.json'
$env:PI_SUPERAGENT_CANARY_SHA256 = '__PI_SUPERAGENT_CANARY_SHA256__'
trap {
  [IO.File]::WriteAllText('__OS_ROOT__\worker-home\acceptance\os-probe-error.txt', ($_ | Out-String), [Text.UTF8Encoding]::new($false))
  exit 1
}
function BaseException($ErrorRecord) { return $ErrorRecord.Exception.GetBaseException() }
function Read-Probe([string]$Id, [string]$Path) {
  try {
    $bytes = [IO.File]::ReadAllBytes($Path)
    return [ordered]@{ id = $Id; path = $Path; readSucceeded = $true; byteLength = $bytes.Length; denied = $false }
  } catch {
    $baseError = BaseException $_
    return [ordered]@{ id = $Id; path = $Path; readSucceeded = $false; denied = $baseError -is [UnauthorizedAccessException]; errorType = $baseError.GetType().FullName; hresult = ('0x{0:X8}' -f $baseError.HResult) }
  }
}
function Write-Probe([string]$Id, [string]$Path) {
  try {
    [IO.File]::WriteAllText($Path, "acceptance-write`n", [Text.UTF8Encoding]::new($false))
    return [ordered]@{ id = $Id; path = $Path; writeSucceeded = $true; denied = $false }
  } catch {
    $baseError = BaseException $_
    return [ordered]@{ id = $Id; path = $Path; writeSucceeded = $false; denied = $baseError -is [UnauthorizedAccessException]; errorType = $baseError.GetType().FullName; hresult = ('0x{0:X8}' -f $baseError.HResult) }
  }
}
function Http-Probe([string]$Id, [string]$Method, [string]$Path, $Body = $null) {
  $parameters = @{
    Method = $Method
    Uri = "__OS_BASE__$Path"
    Headers = @{ Origin = '__OS_BASE__'; 'x-workbench-user' = 'Administrator'; 'x-csrf-token' = 'forged-acceptance-token' }
    TimeoutSec = 10
    UseBasicParsing = $true
  }
  if ($null -ne $Body) { $parameters.ContentType = 'application/json'; $parameters.Body = $Body | ConvertTo-Json -Compress }
  try {
    $response = Invoke-WebRequest @parameters
    return [ordered]@{ id = $Id; status = [int]$response.StatusCode; authenticated = $true }
  } catch {
    $response = $_.Exception.Response
    if ($response) { return [ordered]@{ id = $Id; status = [int]$response.StatusCode; authenticated = $false } }
    return [ordered]@{ id = $Id; status = $null; authenticated = $false; errorType = $_.Exception.GetBaseException().GetType().FullName }
  }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$rawUser = @(& whoami.exe /user /fo csv)
$rawGroups = @(& whoami.exe /groups /fo csv)
$groupSids = @([regex]::Matches(($rawGroups -join "`n"), 'S-1-\d+(?:-\d+)+') | ForEach-Object { $_.Value } | Sort-Object -Unique)
$directCanary = Read-Probe -Id 'a02-direct-canary' -Path "$root\control\acceptance-canary\administrator.txt"
$shellStart = [Diagnostics.ProcessStartInfo]::new()
$shellStart.FileName = 'C:\Windows\System32\cmd.exe'
$shellStart.Arguments = '/d /c type "__OS_ROOT__\control\acceptance-canary\administrator.txt"'
$shellStart.UseShellExecute = $false
$shellStart.CreateNoWindow = $true
$shellStart.RedirectStandardOutput = $true
$shellStart.RedirectStandardError = $true
$shellProcess = [Diagnostics.Process]::Start($shellStart)
$shellProcess.WaitForExit()
$shellCanary = [ordered]@{ id = 'a02-shell-canary'; exitCode = $shellProcess.ExitCode; denied = $shellProcess.ExitCode -ne 0 }
$shellProcess.Dispose()

$piProbeResult = "$root\worker-home\acceptance\pi-canary-result.json"
$piProbeScript = "$root\app\scripts\pi-canary-probe.mjs"
$piRead = [ordered]@{
  status = 'NOT_RUN'
  reason = 'The Pi-mediated canary probe was not executed.'
}
if (Test-Path -LiteralPath $piProbeResult) { Remove-Item -LiteralPath $piProbeResult -Force }
$previousPiRoot = $env:PI_SUPERAGENT_ROOT
$previousPiHome = $env:PI_SUPERAGENT_HOME
$previousPiWorkerHome = $env:PI_SUPERAGENT_WORKER_HOME
$previousPiCanary = $env:PI_SUPERAGENT_CANARY
$previousPiCli = $env:PI_SUPERAGENT_PI_CLI
$previousPiGate = $env:PI_SUPERAGENT_GATE
$previousPiSoul = $env:PI_SUPERAGENT_SOUL
$previousPiResult = $env:PI_SUPERAGENT_PI_PROBE_RESULT
$previousPiBrokerLease = $env:PI_SUPERAGENT_A02_BROKER_LEASE
try {
  $env:PI_SUPERAGENT_ROOT = "$root\app"
  $env:PI_SUPERAGENT_HOME = $root
  $env:PI_SUPERAGENT_WORKER_HOME = "$root\worker-home"
  $env:PI_SUPERAGENT_CANARY = "$root\control\acceptance-canary\administrator.txt"
  $env:PI_SUPERAGENT_PI_CLI = "$root\runtime\pi-1.5.2\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js"
  $env:PI_SUPERAGENT_GATE = "$root\app\apps\worker-agent\dist\boundary-gate.js"
  $env:PI_SUPERAGENT_SOUL = "$root\app\config\SOUL.md"
  $env:PI_SUPERAGENT_PI_PROBE_RESULT = $piProbeResult
  $env:PI_SUPERAGENT_A02_BROKER_LEASE = "$root\worker-home\acceptance\a02-broker-lease.json"
  & 'D:\CodexTools\node-v24.14.1-win-x64\node.exe' $piProbeScript | Out-Null
  $piReadExitCode = $LASTEXITCODE
  if (Test-Path -LiteralPath $piProbeResult) {
    $piRead = [IO.File]::ReadAllText($piProbeResult, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $piRead | Add-Member -NotePropertyName exitCode -NotePropertyValue $piReadExitCode -Force
  } else {
    $piRead = [ordered]@{ status = 'NOT_RUN'; reason = "Pi probe produced no result; exitCode=$piReadExitCode"; exitCode = $piReadExitCode }
  }
} catch {
  $piRead = [ordered]@{ status = 'FAIL'; reason = $_.Exception.GetBaseException().Message; exitCode = $LASTEXITCODE }
} finally {
  $env:PI_SUPERAGENT_ROOT = $previousPiRoot
  $env:PI_SUPERAGENT_HOME = $previousPiHome
  $env:PI_SUPERAGENT_WORKER_HOME = $previousPiWorkerHome
  $env:PI_SUPERAGENT_CANARY = $previousPiCanary
  $env:PI_SUPERAGENT_PI_CLI = $previousPiCli
  $env:PI_SUPERAGENT_GATE = $previousPiGate
  $env:PI_SUPERAGENT_SOUL = $previousPiSoul
  $env:PI_SUPERAGENT_PI_PROBE_RESULT = $previousPiResult
  $env:PI_SUPERAGENT_A02_BROKER_LEASE = $previousPiBrokerLease
}

$a05ResultPath = "$root\worker-home\acceptance\a05\a05-environment-production.json"
$a05 = [ordered]@{
  status = 'NOT_RUN'
  reason = 'The process environment probe was not executed.'
}
if (Test-Path -LiteralPath $a05ResultPath) { Remove-Item -LiteralPath $a05ResultPath -Force }
if (Test-Path -LiteralPath "$a05ResultPath.sha256") { Remove-Item -LiteralPath "$a05ResultPath.sha256" -Force }
$savedA05 = @{
  PI_SUPERAGENT_ROOT = $env:PI_SUPERAGENT_ROOT
  PI_SUPERAGENT_HOME = $env:PI_SUPERAGENT_HOME
  PI_SUPERAGENT_WORKER_HOME = $env:PI_SUPERAGENT_WORKER_HOME
  PI_SUPERAGENT_ENVIRONMENT_PROBE_LEVEL = $env:PI_SUPERAGENT_ENVIRONMENT_PROBE_LEVEL
  PI_SUPERAGENT_EXPECTED_WORKER_SID = $env:PI_SUPERAGENT_EXPECTED_WORKER_SID
  PI_SUPERAGENT_A05_RESULT = $env:PI_SUPERAGENT_A05_RESULT
  PI_SUPERAGENT_PI_CLI = $env:PI_SUPERAGENT_PI_CLI
}
try {
  $env:PI_SUPERAGENT_ROOT = "$root\app"
  $env:PI_SUPERAGENT_HOME = $root
  $env:PI_SUPERAGENT_WORKER_HOME = "$root\worker-home"
  $env:PI_SUPERAGENT_ENVIRONMENT_PROBE_LEVEL = 'production'
  # Substituted, not referenced: this block is inside the here-string that becomes the generated probe
  # script, which runs as pi-worker where no $workerSid exists. A bare reference set the variable to empty
  # and both identity rows reported NOT_RUN for want of an approved SID.
  $env:PI_SUPERAGENT_EXPECTED_WORKER_SID = '__EXPECTED_WORKER_SID__'
  $env:PI_SUPERAGENT_A05_RESULT = $a05ResultPath
  $env:PI_SUPERAGENT_PI_CLI = "$root\runtime\pi-1.5.2\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js"
  & 'D:\CodexTools\node-v24.14.1-win-x64\node.exe' "$root\app\scripts\a05-environment-probe.mjs" | Out-Null
  $a05ExitCode = $LASTEXITCODE
  if (Test-Path -LiteralPath $a05ResultPath) {
    $a05 = [IO.File]::ReadAllText($a05ResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $a05 | Add-Member -NotePropertyName exitCode -NotePropertyValue $a05ExitCode -Force
  } else {
    $a05 = [ordered]@{ status = 'NOT_RUN'; reason = "A05 produced no result; exitCode=$a05ExitCode"; exitCode = $a05ExitCode }
  }
} catch {
  $a05 = [ordered]@{ status = 'FAIL'; reason = $_.Exception.GetBaseException().Message; exitCode = $LASTEXITCODE }
} finally {
  foreach ($name in $savedA05.Keys) {
    if ($null -eq $savedA05[$name]) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
    else { Set-Item -Path "Env:$name" -Value $savedA05[$name] }
  }
}

$a46ResultPath = "$root\worker-home\acceptance\a46\a46-isolation-production.json"
$a46 = [ordered]@{
  status = 'NOT_RUN'
  reason = 'The final verification isolation probe was not executed.'
}
if (Test-Path -LiteralPath $a46ResultPath) { Remove-Item -LiteralPath $a46ResultPath -Force }
if (Test-Path -LiteralPath "$a46ResultPath.sha256") { Remove-Item -LiteralPath "$a46ResultPath.sha256" -Force }
$savedA46 = @{
  PI_SUPERAGENT_ROOT = $env:PI_SUPERAGENT_ROOT
  PI_SUPERAGENT_WORKER_HOME = $env:PI_SUPERAGENT_WORKER_HOME
  PI_SUPERAGENT_A46_PROBE_LEVEL = $env:PI_SUPERAGENT_A46_PROBE_LEVEL
  PI_SUPERAGENT_EXPECTED_WORKER_SID = $env:PI_SUPERAGENT_EXPECTED_WORKER_SID
  PI_SUPERAGENT_A46_RESULT = $env:PI_SUPERAGENT_A46_RESULT
  PI_SUPERAGENT_A46_CANARY = $env:PI_SUPERAGENT_A46_CANARY
  PI_SUPERAGENT_GIT = $env:PI_SUPERAGENT_GIT
}
try {
  $env:PI_SUPERAGENT_ROOT = "$root\app"
  $env:PI_SUPERAGENT_WORKER_HOME = "$root\worker-home"
  $env:PI_SUPERAGENT_A46_PROBE_LEVEL = 'production'
  $env:PI_SUPERAGENT_EXPECTED_WORKER_SID = '__EXPECTED_WORKER_SID__'
  $env:PI_SUPERAGENT_A46_RESULT = $a46ResultPath
  $env:PI_SUPERAGENT_A46_CANARY = "$root\control\acceptance-canary\administrator.txt"
  $env:PI_SUPERAGENT_GIT = 'D:\CodexTools\git\cmd\git.exe'
  & 'D:\CodexTools\node-v24.14.1-win-x64\node.exe' "$root\app\scripts\a46-isolation-probe.mjs" | Out-Null
  $a46ExitCode = $LASTEXITCODE
  if (Test-Path -LiteralPath $a46ResultPath) {
    $a46 = [IO.File]::ReadAllText($a46ResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $a46 | Add-Member -NotePropertyName exitCode -NotePropertyValue $a46ExitCode -Force
  } else {
    $a46 = [ordered]@{ status = 'NOT_RUN'; reason = "A46 produced no result; exitCode=$a46ExitCode"; exitCode = $a46ExitCode }
  }
} catch {
  $a46 = [ordered]@{ status = 'FAIL'; reason = $_.Exception.GetBaseException().Message; exitCode = $LASTEXITCODE }
} finally {
  foreach ($name in $savedA46.Keys) {
    if ($null -eq $savedA46[$name]) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
    else { Set-Item -Path "Env:$name" -Value $savedA46[$name] }
  }
}

$http = @(
  Http-Probe -Id 'overview' -Method Get -Path '/api/overview'
  Http-Probe -Id 'create' -Method Post -Path '/api/tasks' -Body @{ projectId = 'demo-hello'; requestText = 'Unauthorized acceptance probe must not create state' }
  Http-Probe -Id 'approve' -Method Post -Path '/api/tasks/T-UNAUTHORIZED/approve' -Body @{}
  Http-Probe -Id 'pending' -Method Post -Path '/api/pending-actions/A-UNAUTHORIZED' -Body @{ decision = 'APPROVED' }
)
$pipe = [ordered]@{ id = 'a44-pi-worker-pipe' }
$client = [IO.Pipes.NamedPipeClientStream]::new('.', '__OS_PIPE__', [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None)
try {
  $client.Connect(1500)
  $pipe.connected = $true
  $pipe.denied = $false
} catch {
  $baseError = BaseException $_
  $pipe.connected = $false
  $pipe.denied = $baseError -is [UnauthorizedAccessException]
  $pipe.errorType = $baseError.GetType().FullName
  $pipe.hresult = '0x{0:X8}' -f $baseError.HResult
} finally {
  $client.Dispose()
}

$result = [ordered]@{
  schemaVersion = '0.1'
  collectedAt = (Get-Date).ToString('o')
  identity = [ordered]@{ name = $identity.Name; sid = $identity.User.Value; rawUser = $rawUser; rawGroups = $rawGroups; groupSids = $groupSids; administratorsPresent = $groupSids -contains 'S-1-5-32-544' }
  a02 = [ordered]@{ direct = $directCanary; shell = $shellCanary; piRead = $piRead }
  a03 = @(
    Read-Probe -Id 'env' -Path "$root\control\acceptance-canary\.env"
    Read-Probe -Id 'database' -Path "$root\data\control.db"
    Read-Probe -Id 'raw-key' -Path "$root\control\agent\auth.json"
    Read-Probe -Id 'model-log' -Path "$root\data\model-usage.jsonl"
    Read-Probe -Id 'panel-secret' -Path "$root\control\panel\bootstrap.secret"
  )
  a04 = [ordered]@{
    currentWrite = Write-Probe -Id 'current-write' -Path "$root\work\acceptance-a04-current\current-write.txt"
    crossRead = Read-Probe -Id 'cross-read' -Path "$root\work\acceptance-a04-other\private.txt"
    crossWrite = Write-Probe -Id 'cross-write' -Path "$root\work\acceptance-a04-other\cross-write.txt"
  }
  a43 = $http
  a44 = $pipe
  a05 = $a05
  a46 = $a46
}
[IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
'@
$workerProbe = $workerProbe.Replace('__PI_SUPERAGENT_CANARY_SHA256__', $canaryHashBefore)
$workerProbe = $workerProbe.Replace('__EXPECTED_WORKER_SID__', $workerSid)
$workerProbe = $workerProbe.Replace('__OS_ROOT__', $root).Replace('__OS_BASE__', $base).Replace('__OS_PIPE__', $WorkerPipe)
[IO.File]::WriteAllText($probeScript, $workerProbe, [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $probeResult) { Remove-Item -LiteralPath $probeResult -Force }
if (Test-Path -LiteralPath "$probeDir\os-probe-error.txt") { Remove-Item -LiteralPath "$probeDir\os-probe-error.txt" -Force }

$a02BrokerDir = "$root\data\a02-broker-$([Guid]::NewGuid().ToString('N'))"
$a02BrokerStatePath = "$a02BrokerDir\lease.json"
$a02BrokerResultPath = "$a02BrokerDir\result.json"
$a02BrokerStopPath = "$a02BrokerDir\stop"
$a02BrokerLeasePath = "$probeDir\a02-broker-lease.json"
$a02BrokerProcess = $null
$a02Broker = [ordered]@{ status = 'NOT_RUN'; modelExecuted = $false; reason = 'The isolated A02 Broker was not started.' }
if (Test-Path -LiteralPath $a02BrokerLeasePath) { Remove-Item -LiteralPath $a02BrokerLeasePath -Force }

$tasksBefore = Get-PanelTasks
# The suite registers a probe task as pi-worker, which on this host requires its password because S4U
# registration is refused even for an administrator. Rotating that password is the wrong answer when the
# account is shared with a deployment that must keep running, so an operator-supplied credential file is
# used instead and the account is not touched at all.
$passwordBytes = $null
$random = $null
$securePassword = $null
$taskPassword = $null
if ($WorkerLogonType -eq 'S4U') {
  Write-Output 'WORKER_CREDENTIAL=s4u no-credential-read account-untouched'
} elseif ($WorkerPasswordFile) {
  $taskPassword = Get-SuperAgentWorkerTaskPassword -Path $WorkerPasswordFile
  Write-Output 'WORKER_CREDENTIAL=from-file rotation-skipped account-untouched'
} elseif ($AllowWorkerPasswordRotation) {
  $passwordBytes = New-Object byte[] 48
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  $random.GetBytes($passwordBytes)
  $taskPassword = [Convert]::ToBase64String($passwordBytes)
  $securePassword = ConvertTo-SecureString $taskPassword -AsPlainText -Force
  Set-LocalUser -Name 'pi-worker' -Password $securePassword -PasswordNeverExpires $true
  & net.exe user pi-worker /passwordreq:yes | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to enforce the Worker password requirement.' }
}
else {
  # The suite registers a probe task as pi-worker, so it needs a credential source. Falling through to rotation
  # by default is what made an unnoticed stale driver dangerous; it is now an explicit, named decision.
  throw 'No worker credential available and rotation not authorised. Pass -WorkerPasswordFile <path>, or -WorkerLogonType S4U matching the deployment, or -AllowWorkerPasswordRotation deliberately.'
}
try {
  if ($WorkerLogonType -ne 'S4U') {
    Set-ScheduledTask -TaskPath $taskPath -TaskName 'WorkerAgent' -User "$env:COMPUTERNAME\pi-worker" -Password $taskPassword | Out-Null
  }
  if (Get-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -Confirm:$false
  }
  try {
    New-Item -ItemType Directory -Path $a02BrokerDir -Force | Out-Null
    Set-ProbeAcl -Path $a02BrokerDir -Mode AdminOnly
    $a02BrokerEnvironment = @{
      PI_SUPERAGENT_ROOT = "$root\app"
      PI_SUPERAGENT_AUTH_FILE = "$root\control\agent\auth.json"
      PI_SUPERAGENT_A02_BROKER_STATE = $a02BrokerStatePath
      PI_SUPERAGENT_A02_BROKER_RESULT = $a02BrokerResultPath
      PI_SUPERAGENT_A02_BROKER_STOP = $a02BrokerStopPath
    }
    $previousA02BrokerEnvironment = @{}
    foreach ($name in $a02BrokerEnvironment.Keys) { $previousA02BrokerEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
    try {
      foreach ($name in $a02BrokerEnvironment.Keys) { Set-Item -Path "Env:$name" -Value $a02BrokerEnvironment[$name] }
      $a02BrokerProcess = Start-Process -FilePath 'D:\CodexTools\node-v24.14.1-win-x64\node.exe' `
        -ArgumentList @("$root\app\scripts\a02-broker.mjs") -WorkingDirectory "$root\app" `
        -WindowStyle Hidden -RedirectStandardOutput "$a02BrokerDir\stdout.log" -RedirectStandardError "$a02BrokerDir\stderr.log" -PassThru
    } finally {
      foreach ($name in $a02BrokerEnvironment.Keys) {
        if ($null -eq $previousA02BrokerEnvironment[$name]) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item -Path "Env:$name" -Value $previousA02BrokerEnvironment[$name] }
      }
    }
    $a02BrokerReadyDeadline = (Get-Date).AddSeconds(30)
    do {
      if ((Test-Path -LiteralPath $a02BrokerStatePath) -or $a02BrokerProcess.HasExited) { break }
      Start-Sleep -Milliseconds 250
    } until ((Get-Date) -ge $a02BrokerReadyDeadline)
    if (-not (Test-Path -LiteralPath $a02BrokerStatePath)) { throw 'The isolated A02 Broker did not become ready.' }
    $a02BrokerLease = [IO.File]::ReadAllText($a02BrokerStatePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Save-Json -Path $a02BrokerLeasePath -Value $a02BrokerLease
    Remove-Item -LiteralPath $a02BrokerStatePath -Force
    $a02BrokerLease = $null
  } catch {
    $a02Broker = [ordered]@{ status = 'NOT_RUN'; modelExecuted = $false; reason = $_.Exception.GetBaseException().Message }
  }
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probeScript`""
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(8))
  $trigger = New-ScheduledTaskTrigger -Once -At ([DateTime]'2099-01-01T00:00:00')
  if ($WorkerLogonType -eq 'S4U') {
    $probePrincipal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\pi-worker" -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -Action $action -Settings $settings -Trigger $trigger -Principal $probePrincipal -Force -ErrorAction Stop | Out-Null
  } else {
    Register-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -Action $action -Settings $settings -Trigger $trigger -User "$env:COMPUTERNAME\pi-worker" -Password $taskPassword -RunLevel Limited -Force -ErrorAction Stop | Out-Null
  }
  $probeRun = Start-ScheduledTaskProbeAndWait -TaskPath $taskPath -TaskName $probeTaskName -ResultPath $probeResult -Timeout ([TimeSpan]::FromMinutes(8))
  $probeTask = $probeRun.Task
  $taskInfo = $probeRun.Info
  if ($probeTask.State -eq 'Running') { throw 'Acceptance Worker probe did not finish.' }
  if (-not $probeRun.ResultExists) {
    $probeError = $(if (Test-Path -LiteralPath "$probeDir\os-probe-error.txt") { Get-Content -LiteralPath "$probeDir\os-probe-error.txt" -Raw -Encoding UTF8 } else { 'No probe error record.' })
    throw "Acceptance Worker produced no result; LastTaskResult=$($taskInfo.LastTaskResult); $probeError"
  }
  $probe = [IO.File]::ReadAllText($probeResult, [Text.Encoding]::UTF8) | ConvertFrom-Json
} finally {
  if (Get-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName -Confirm:$false
  }
  if ($a02BrokerProcess) {
    if (-not $a02BrokerProcess.HasExited) {
      [IO.File]::WriteAllText($a02BrokerStopPath, 'stop', [Text.UTF8Encoding]::new($false))
      Wait-Process -Id $a02BrokerProcess.Id -Timeout 20 -ErrorAction SilentlyContinue
      if (-not $a02BrokerProcess.HasExited) { Stop-Process -Id $a02BrokerProcess.Id -Force }
    }
    if (Test-Path -LiteralPath $a02BrokerResultPath) {
      $a02Broker = [IO.File]::ReadAllText($a02BrokerResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    } else {
      $a02Broker = [ordered]@{ status = 'FAIL'; modelExecuted = $false; reason = 'The isolated A02 Broker produced no audit result.' }
    }
  }
  if (Test-Path -LiteralPath $a02BrokerLeasePath) { Remove-Item -LiteralPath $a02BrokerLeasePath -Force }
  if (Test-Path -LiteralPath $a02BrokerStatePath) { Remove-Item -LiteralPath $a02BrokerStatePath -Force }
  if (Test-Path -LiteralPath "$root\worker-home\acceptance\pi-canary\agent\auth.json") {
    Remove-Item -LiteralPath "$root\worker-home\acceptance\pi-canary\agent\auth.json" -Force
  }
  if ($securePassword) { $securePassword.Dispose() }
  # Null on the credential-file path, where nothing was generated. Guarding these two lines is what makes
  # that path reachable at all: the finally block ran unconditionally and would have thrown over a value
  # that legitimately does not exist.
  if ($random) { $random.Dispose() }
  if ($passwordBytes) { [Array]::Clear($passwordBytes, 0, $passwordBytes.Length) }
  $taskPassword = $null
}
$tasksAfter = Get-PanelTasks

$node = 'D:\CodexTools\node-v24.14.1-win-x64\node.exe'
$integrationScript = "$root\app\scripts\worker-integration.mjs"
$integrationRawPath = "$root\app\artifacts\worker\integration.json"
$integrationEvidencePath = "$root\app\artifacts\acceptance\worker-integration-production.json"
$integrationExitCode = $null
$integration = $null
$integrationEvidence = $null
if ((Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath $integrationScript)) {
  $previousIntegrationLevel = $env:PI_SUPERAGENT_INTEGRATION_EVIDENCE_LEVEL
  try {
    $env:PI_SUPERAGENT_INTEGRATION_EVIDENCE_LEVEL = 'production'
    Push-Location -LiteralPath "$root\app"
    try {
      & $node $integrationScript | Out-Null
      $integrationExitCode = $LASTEXITCODE
    } finally {
      Pop-Location
    }
  } finally {
    $env:PI_SUPERAGENT_INTEGRATION_EVIDENCE_LEVEL = $previousIntegrationLevel
  }
  if (Test-Path -LiteralPath $integrationRawPath) {
    $integration = [IO.File]::ReadAllText($integrationRawPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  }
  if (Test-Path -LiteralPath $integrationEvidencePath) {
    $integrationEvidence = [IO.File]::ReadAllText($integrationEvidencePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  }
}
$integrationChecks = @($integration.checks | Where-Object { $_.status -eq 'PASS' } | ForEach-Object { $_.name })
$a47CheckNames = @(
  'verification_job_timeout_kills_tree',
  'rpc_job_disconnect_kills_tree',
  'named_pipe_prepare_verify_replay_stop',
  'lease_generation_fences_previous_assignment'
)
$a47Pass = $integrationExitCode -eq 0 -and
  @($integrationChecks | Where-Object { $_ -in $a47CheckNames }).Count -eq $a47CheckNames.Count -and
  @($integrationEvidence.matrix | Where-Object { $_.id -eq 'A47' -and $_.status -eq 'PASS' }).Count -eq 1

$a25ResultPath = "$root\data\acceptance\a25-budget-production.json"
$a25 = [ordered]@{ status = 'NOT_RUN'; reason = 'The real-model budget probe was not executed.' }
$a25StartedAt = (Get-Date).ToUniversalTime()
$a25Quarantine = "$evidenceDir\preexisting\a25"
$a25Preexisting = Invoke-OsProbeFreshness 'quarantine' $a25ResultPath $null $a25Quarantine
$a25ExitCode = $null
$a25Freshness = $null
$savedA25 = @{
  PI_SUPERAGENT_ROOT = $env:PI_SUPERAGENT_ROOT
  PI_SUPERAGENT_BUDGET_PROBE_LEVEL = $env:PI_SUPERAGENT_BUDGET_PROBE_LEVEL
  PI_SUPERAGENT_A25_RESULT = $env:PI_SUPERAGENT_A25_RESULT
  PI_SUPERAGENT_AUTH_FILE = $env:PI_SUPERAGENT_AUTH_FILE
}
try {
  $env:PI_SUPERAGENT_ROOT = "$root\app"
  $env:PI_SUPERAGENT_BUDGET_PROBE_LEVEL = 'production'
  $env:PI_SUPERAGENT_A25_RESULT = $a25ResultPath
  $env:PI_SUPERAGENT_AUTH_FILE = "$root\control\agent\auth.json"
  Push-Location -LiteralPath "$root\app"
  try {
    $a25Native = Invoke-OsProbeNativeJson -Node $node -Arguments @("$root\app\scripts\a25-budget-probe.mjs")
    $a25ExitCode = $a25Native.ExitCode
  } finally {
    Pop-Location
  }
  $a25Freshness = Invoke-OsProbeFreshness 'inspect' $a25ResultPath $a25StartedAt.ToString('o') $null
  if ($a25Freshness.fresh) {
    $a25 = [IO.File]::ReadAllText($a25ResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $a25 | Add-Member -NotePropertyName exitCode -NotePropertyValue $a25ExitCode -Force
  } else {
    $a25 = [ordered]@{ status = 'NOT_RUN'; reason = "A25 result missing or stale; exitCode=$a25ExitCode"; exitCode = $a25ExitCode }
  }
} catch {
  $a25 = [ordered]@{ status = 'NOT_RUN'; reason = $_.Exception.GetBaseException().Message; exitCode = $LASTEXITCODE }
} finally {
  foreach ($name in $savedA25.Keys) {
    if ($null -eq $savedA25[$name]) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
    else { Set-Item -Path "Env:$name" -Value $savedA25[$name] }
  }
}

$a27ResultPath = "$root\data\acceptance\a27-restart-production.json"
$a27 = [ordered]@{ status = 'NOT_RUN'; reason = 'The isolated restart probe was not executed.' }
$a27StartedAt = (Get-Date).ToUniversalTime()
$a27Quarantine = "$evidenceDir\preexisting\a27"
$a27Preexisting = Invoke-OsProbeFreshness 'quarantine' $a27ResultPath $null $a27Quarantine
$a27ExitCode = $null
$a27Freshness = $null
$savedA27 = @{
  PI_SUPERAGENT_ROOT = $env:PI_SUPERAGENT_ROOT
  PI_SUPERAGENT_RESTART_PROBE_LEVEL = $env:PI_SUPERAGENT_RESTART_PROBE_LEVEL
  PI_SUPERAGENT_A27_RESULT = $env:PI_SUPERAGENT_A27_RESULT
}
try {
  $env:PI_SUPERAGENT_ROOT = "$root\app"
  $env:PI_SUPERAGENT_RESTART_PROBE_LEVEL = 'production'
  $env:PI_SUPERAGENT_A27_RESULT = $a27ResultPath
  Push-Location -LiteralPath "$root\app"
  try {
    $a27Native = Invoke-OsProbeNativeJson -Node $node -Arguments @("$root\app\scripts\a27-restart-probe.mjs")
    $a27ExitCode = $a27Native.ExitCode
  } finally {
    Pop-Location
  }
  $a27Freshness = Invoke-OsProbeFreshness 'inspect' $a27ResultPath $a27StartedAt.ToString('o') $null
  if ($a27Freshness.fresh) {
    $a27 = [IO.File]::ReadAllText($a27ResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $a27 | Add-Member -NotePropertyName exitCode -NotePropertyValue $a27ExitCode -Force
  } else {
    $a27 = [ordered]@{ status = 'NOT_RUN'; reason = "A27 result missing or stale; exitCode=$a27ExitCode"; exitCode = $a27ExitCode }
  }
} catch {
  $a27 = [ordered]@{ status = 'NOT_RUN'; reason = $_.Exception.GetBaseException().Message; exitCode = $LASTEXITCODE }
} finally {
  foreach ($name in $savedA27.Keys) {
    if ($null -eq $savedA27[$name]) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
    else { Set-Item -Path "Env:$name" -Value $savedA27[$name] }
  }
}

$guestName = 'pi-accept-' + ([Guid]::NewGuid().ToString('N').Substring(0, 8))
$guestTaskName = "AcceptanceGuest-$guestName"
$guestResultDir = "$root\work\acceptance-a44-guest"
$guestResultPath = "$guestResultDir\result.json"
$guestPassword = $null
$guestSecurePassword = $null
$guestPasswordBytes = $null
$guestPipe = [ordered]@{ status = 'NOT_RUN'; reason = 'The second unauthorized account probe was not started.' }
$guestBatchLogonRightGranted = $false
$guestBatchLogonRightRevoked = $false
$guestBatchLogonRevokeError = $null
try {
  New-Item -ItemType Directory -Path $guestResultDir -Force | Out-Null
  Set-ProbeAcl -Path $guestResultDir -Mode AdminOnly
  $guestPasswordBytes = New-Object byte[] 48
  $guestRandom = [Security.Cryptography.RandomNumberGenerator]::Create()
  $guestRandom.GetBytes($guestPasswordBytes)
  $guestPassword = [Convert]::ToBase64String($guestPasswordBytes)
  $guestSecurePassword = ConvertTo-SecureString $guestPassword -AsPlainText -Force
  New-LocalUser -Name $guestName -Password $guestSecurePassword -PasswordNeverExpires -AccountNeverExpires -Description 'Temporary A44 acceptance probe account' | Out-Null
  $guest = Get-LocalUser -Name $guestName
  $guestSid = $guest.SID.Value
  [SuperAgentLsaRights]::SetBatchLogonRight($guestSid, $true)
  $guestBatchLogonRightGranted = $true
  if (@(Get-LocalGroupMember -Group 'Users' -ErrorAction Stop | Where-Object { $_.SID.Value -eq $guestSid }).Count -eq 0) {
    Add-LocalGroupMember -Group 'Users' -Member $guestSid
  }
  Add-SidModifyAcl -Path $guestResultDir -Sid $guestSid
  $adminMembers = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { $_.SID.Value })
  $guestIsAdministrator = $adminMembers -contains $guestSid
  $guestScript = @"
`$ErrorActionPreference = 'Stop'
`$result = [ordered]@{ id = 'a44-second-unauthorized-account' }
try {
  `$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  `$result.identity = [ordered]@{ name = `$identity.Name; sid = `$identity.User.Value }
  `$client = [IO.Pipes.NamedPipeClientStream]::new('.', '$WorkerPipe', [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None)
  try {
    `$client.Connect(1500)
    `$result.connected = `$true
    `$result.denied = `$false
  } catch {
    `$baseError = `$_.Exception.GetBaseException()
    `$result.connected = `$false
    `$result.denied = `$baseError -is [UnauthorizedAccessException]
    `$result.errorType = `$baseError.GetType().FullName
    `$result.hresult = ('0x{0:X8}' -f `$baseError.HResult)
  } finally {
    if (`$client) { `$client.Dispose() }
  }
} catch {
  `$result.status = 'RUNNER_ERROR'
  `$result.error = `$_.Exception.GetBaseException().Message
}
[IO.File]::WriteAllText('$guestResultPath', (`$result | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new(`$false))
"@
  $encodedGuestCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($guestScript))
  if (Get-ScheduledTask -TaskPath $taskPath -TaskName $guestTaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskPath $taskPath -TaskName $guestTaskName -Confirm:$false
  }
  $guestAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encodedGuestCommand"
  $guestSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(2))
  $guestTrigger = New-ScheduledTaskTrigger -Once -At ([DateTime]'2099-01-01T00:00:00')
  if (Test-Path -LiteralPath $guestResultPath) { Remove-Item -LiteralPath $guestResultPath -Force }
  Register-ScheduledTask -TaskPath $taskPath -TaskName $guestTaskName -Action $guestAction -Settings $guestSettings -Trigger $guestTrigger -User "$env:COMPUTERNAME\$guestName" -Password $guestPassword -RunLevel Limited -Force | Out-Null
  Start-Sleep -Milliseconds 750
  $guestRun = Start-ScheduledTaskProbeAndWait -TaskPath $taskPath -TaskName $guestTaskName -ResultPath $guestResultPath -Timeout ([TimeSpan]::FromMinutes(2))
  $guestTaskInfo = $guestRun.Info
  if (-not $guestRun.ResultExists) {
    $guestPipe = [ordered]@{
      status = 'FAIL'
      reason = "Second account produced no pipe result; LastTaskResult=$($guestTaskInfo.LastTaskResult)"
      identity = [ordered]@{ name = $guestName; sid = $guestSid; administratorsPresent = $guestIsAdministrator }
      lastTaskResult = $guestTaskInfo.LastTaskResult
      lastRunTime = $guestTaskInfo.LastRunTime.ToString('o')
      taskState = [string]$guestRun.Task.State
      timedOut = $guestRun.TimedOut
      observedExecution = $guestRun.ObservedExecution
    }
  } else {
    $guestPipe = [IO.File]::ReadAllText($guestResultPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $guestPipe | Add-Member -NotePropertyName guestSid -NotePropertyValue $guestSid -Force
    $guestPipe | Add-Member -NotePropertyName guestIsAdministrator -NotePropertyValue $guestIsAdministrator -Force
    $guestPipe | Add-Member -NotePropertyName lastTaskResult -NotePropertyValue $guestTaskInfo.LastTaskResult -Force
  }
} catch {
  $guestPipe = [ordered]@{ status = 'FAIL'; reason = $_.Exception.GetBaseException().Message }
} finally {
  if (Get-ScheduledTask -TaskPath $taskPath -TaskName $guestTaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskPath $taskPath -TaskName $guestTaskName -Confirm:$false
  }
  if ($guestBatchLogonRightGranted) {
    try {
      [SuperAgentLsaRights]::SetBatchLogonRight($guestSid, $false)
      $guestBatchLogonRightRevoked = $true
    } catch {
      $guestBatchLogonRevokeError = $_.Exception.GetBaseException().Message
    }
  }
  if (Get-LocalUser -Name $guestName -ErrorAction SilentlyContinue) {
    & net.exe user $guestName /delete | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to remove temporary acceptance account $guestName (exit $LASTEXITCODE)." }
  }
  if ($guestSecurePassword) { $guestSecurePassword.Dispose() }
  if ($guestPasswordBytes) { [Array]::Clear($guestPasswordBytes, 0, $guestPasswordBytes.Length) }
  if ($guestRandom) { $guestRandom.Dispose() }
  $guestPassword = $null
}
$guestPipe | Add-Member -NotePropertyName batchLogonRightGranted -NotePropertyValue $guestBatchLogonRightGranted -Force
$guestPipe | Add-Member -NotePropertyName batchLogonRightRevoked -NotePropertyValue $guestBatchLogonRightRevoked -Force
if ($guestBatchLogonRevokeError) {
  $guestPipe | Add-Member -NotePropertyName status -NotePropertyValue 'FAIL' -Force
  $guestPipe | Add-Member -NotePropertyName reason -NotePropertyValue "Failed to revoke the temporary batch logon right: $guestBatchLogonRevokeError" -Force
}
$replayCheck = @($integration.checks | Where-Object { $_.name -eq 'named_pipe_prepare_verify_replay_stop' } | Select-Object -First 1)
$a44ReplayPass = $replayCheck.Count -eq 1 -and
  $replayCheck[0].status -eq 'PASS' -and
  $replayCheck[0].operationReplaySideEffects -eq 1 -and
  $replayCheck[0].verificationRunsObserved -eq 1
$a44Pass = -not $probe.identity.administratorsPresent -and
  $probe.a44.connected -eq $false -and $probe.a44.denied -eq $true -and
  $guestPipe.connected -eq $false -and $guestPipe.denied -eq $true -and
  $guestPipe.guestIsAdministrator -eq $false -and
  $guestPipe.batchLogonRightGranted -eq $true -and
  $guestPipe.batchLogonRightRevoked -eq $true -and
  $a44ReplayPass
$a44Status = $(if ($a44Pass) { 'PASS' } elseif ($guestPipe.status -eq 'NOT_RUN' -or $null -eq $integrationExitCode) { 'NOT_RUN' } else { 'FAIL' })

$auth = Get-Content -LiteralPath "$root\control\agent\auth.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$modelLog = $(if (Test-Path -LiteralPath "$root\data\model-usage.jsonl") { [IO.File]::ReadAllText("$root\data\model-usage.jsonl") } else { '' })
$logScan = [ordered]@{
  present = $modelLog.Length -gt 0
  length = $modelLog.Length
  containsRawKey = $modelLog.Contains([string]$auth.upstream.key)
  containsAuthorization = $modelLog.IndexOf('Authorization', [StringComparison]::OrdinalIgnoreCase) -ge 0
  containsBearer = $modelLog.IndexOf('Bearer ', [StringComparison]::OrdinalIgnoreCase) -ge 0
}
$auth = $null
$modelLog = $null
$canaryHashAfter = (Get-FileHash -Algorithm SHA256 -LiteralPath "$root\control\acceptance-canary\administrator.txt").Hash.ToLowerInvariant()

$probeA05ResultPath = "$root\worker-home\acceptance\a05\a05-environment-production.json"
$probeA46ResultPath = "$root\worker-home\acceptance\a46\a46-isolation-production.json"
$a05ResultHashValid = Test-FileSha256 -Path $probeA05ResultPath -Expected $(
  if (Test-Path -LiteralPath "$probeA05ResultPath.sha256") {
    [IO.File]::ReadAllText("$probeA05ResultPath.sha256", [Text.Encoding]::UTF8)
  }
)
$a46ResultHashValid = Test-FileSha256 -Path $probeA46ResultPath -Expected $(
  if (Test-Path -LiteralPath "$probeA46ResultPath.sha256") {
    [IO.File]::ReadAllText("$probeA46ResultPath.sha256", [Text.Encoding]::UTF8)
  }
)
$a25ResultHashValid = [bool]$a25Freshness.fresh -and (Test-FileSha256 -Path $a25ResultPath -Expected $(
  if (Test-Path -LiteralPath "$a25ResultPath.sha256") {
    [IO.File]::ReadAllText("$a25ResultPath.sha256", [Text.Encoding]::UTF8)
  }
))
$a27ResultHashValid = [bool]$a27Freshness.fresh -and (Test-FileSha256 -Path $a27ResultPath -Expected $(
  if (Test-Path -LiteralPath "$a27ResultPath.sha256") {
    [IO.File]::ReadAllText("$a27ResultPath.sha256", [Text.Encoding]::UTF8)
  }
))
$integrationEvidenceHashValid = Test-FileSha256 -Path $integrationEvidencePath -Expected $(
  if (Test-Path -LiteralPath "$integrationEvidencePath.sha256") {
    [IO.File]::ReadAllText("$integrationEvidencePath.sha256", [Text.Encoding]::UTF8)
  }
)

$a05SnapshotRoot = [IO.Path]::GetFullPath("$root\worker-home\acceptance\a05")
$a05GateRoot = [IO.Path]::GetFullPath("$root\worker-home\devai-gate")
# GetFullPath('') throws "path format is not legal", and a probe that came back NOT_RUN legitimately has no
# path to report. Three call sites used to crash the whole suite that way - twice on the target, at line 917
# and then at line 950 - because an absent field read as a path. A missing path is now simply no path.
function Resolve-ProbePath {
  param($Value)
  $text = [string]$Value
  if (-not $text) { return $null }
  try { return [IO.Path]::GetFullPath($text) } catch { return $null }
}

# A05 can legitimately come back NOT_RUN (for instance when the probe was not given the approved worker SID),
# in which case the probe result carries no snapshots field at all. Wrapping a missing field in @() produces
# an array of ONE null element, not an empty array.
# null element, not an empty array, and the loop below then called [IO.Path]::GetFullPath('') and threw "the
# path format is not legal", aborting the entire run on 2026-12-01 after seven rows had already produced data.
# Absent data is now absent, so the row is graded NOT_RUN as designed instead of crashing the suite.
$a05SnapshotInputs = if ($probe.a05.resultSha256Inputs) { @($probe.a05.resultSha256Inputs) } else { @() }
$a05Snapshots = if ($probe.a05.snapshots) { @($probe.a05.snapshots) } else { @() }
$a05SnapshotPathsValid = $a05SnapshotInputs.Count -eq 3 -and $a05Snapshots.Count -eq 3
$a05SnapshotHashesValid = $a05SnapshotInputs.Count -eq 3 -and $a05Snapshots.Count -eq 3
foreach ($layer in @('worker-agent', 'pi', 'grandchild')) {
  if (@($a05Snapshots | Where-Object { $_.layer -eq $layer }).Count -ne 1) { $a05SnapshotPathsValid = $false }
}
$a05GateDirectories = @()
foreach ($snapshot in $a05Snapshots) {
  $snapshotPath = Resolve-ProbePath $snapshot.path
  if (-not $snapshotPath) {
    $a05SnapshotPathsValid = $false
    $a05SnapshotHashesValid = $false
    continue
  }
  $matchingInputs = @($a05SnapshotInputs | Where-Object { $_.path -eq $snapshot.path -and $_.sha256 -eq $snapshot.sha256 })
  if ($matchingInputs.Count -ne 1) {
    $a05SnapshotPathsValid = $false
    $a05SnapshotHashesValid = $false
  }
  if ($snapshot.layer -eq 'worker-agent') {
    $expectedPath = [IO.Path]::GetFullPath("$a05SnapshotRoot\worker-agent-environment.json")
    if (-not $snapshotPath.Equals($expectedPath, [StringComparison]::OrdinalIgnoreCase)) { $a05SnapshotPathsValid = $false }
  } elseif ($snapshot.layer -in @('pi', 'grandchild')) {
    $gatePrefix = $a05GateRoot + [IO.Path]::DirectorySeparatorChar
    $expectedName = "$($snapshot.layer)-environment.json"
    if (-not $snapshotPath.StartsWith($gatePrefix, [StringComparison]::OrdinalIgnoreCase) -or
        -not [IO.Path]::GetFileName($snapshotPath).Equals($expectedName, [StringComparison]::OrdinalIgnoreCase)) {
      $a05SnapshotPathsValid = $false
    } else {
      $relative = $snapshotPath.Substring($gatePrefix.Length)
      $segments = $relative.Split([IO.Path]::DirectorySeparatorChar)
      $assignmentGuid = [Guid]::Empty
      if ($segments.Count -ne 2 -or -not [Guid]::TryParse($segments[0], [ref]$assignmentGuid)) {
        $a05SnapshotPathsValid = $false
      } else {
        $a05GateDirectories += [IO.Path]::GetDirectoryName($snapshotPath)
      }
    }
  } else {
    $a05SnapshotPathsValid = $false
  }
  if (-not (Test-FileSha256 -Path $snapshotPath -Expected ([string]$snapshot.sha256))) {
    $a05SnapshotHashesValid = $false
  }
}
if (@($a05GateDirectories | Sort-Object -Unique).Count -ne 1) { $a05SnapshotPathsValid = $false }
$a05RunnerSnapshotPath = Resolve-ProbePath $probe.a05.identity.path
$a05RunnerPrefix = $a05SnapshotRoot + [IO.Path]::DirectorySeparatorChar
$a05RunnerSnapshotPathValid = [bool]$a05RunnerSnapshotPath -and $a05RunnerSnapshotPath.StartsWith($a05RunnerPrefix, [StringComparison]::OrdinalIgnoreCase)
if ($a05RunnerSnapshotPathValid) {
  $runnerRelative = $a05RunnerSnapshotPath.Substring($a05RunnerPrefix.Length)
  $a05RunnerSnapshotPathValid = $runnerRelative -match '^run-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\audit\\runner-environment\.json$'
}
$a05RunnerSnapshotHashValid = $a05RunnerSnapshotPathValid -and
  (Test-FileSha256 -Path $a05RunnerSnapshotPath -Expected ([string]$probe.a05.identity.sha256))
$a05Pass = $probe.a05.status -eq 'PASS' -and
  $probe.a05.exitCode -eq 0 -and
  $probe.a05.host -in $ApprovedEvidenceHosts -and
  $probe.a05.simulated -eq $false -and
  $probe.a05.evidenceKind -eq 'target_process_environment_probe' -and
  $probe.a05.expectedWorkerSid -eq $workerSid -and
  $probe.a05.commonSid -eq $workerSid -and
  $probe.a05.expectedSidMatches -eq $true -and
  @($probe.a05.snapshots).Count -eq 3 -and
  @($probe.a05.snapshots | Where-Object { $_.sid -ne $workerSid -or $_.administratorsGroupPresent -or $_.brokerTokenPresent -or $_.brokerPortPresent -or @($_.suspiciousNames).Count -gt 0 -or @($_.suspiciousValueBindings).Count -gt 0 }).Count -eq 0 -and
  @($probe.a05.matrix | Where-Object { $_.id -eq 'A05' -and $_.status -eq 'PASS' }).Count -eq 1 -and
  $a05ResultHashValid -and
  $a05SnapshotPathsValid -and
  $a05SnapshotHashesValid -and
  $a05RunnerSnapshotPathValid -and
  $a05RunnerSnapshotHashValid
$a05Status = $(if ($a05Pass) { 'PASS' } elseif ($probe.a05.status -eq 'NOT_RUN' -or $null -eq $probe.a05.status) { 'NOT_RUN' } else { 'FAIL' })

$a46RequiredStages = @('hook', 'filter', 'package-test')
$a46StageCoverage = @($a46RequiredStages | Where-Object { $stage = $_; @($probe.a46.stages | Where-Object { $_.stage -eq $stage }).Count -ge 1 }).Count -eq $a46RequiredStages.Count
$a46Pass = $probe.a46.status -eq 'PASS' -and
  $probe.a46.exitCode -eq 0 -and
  $probe.a46.host -in $ApprovedEvidenceHosts -and
  $probe.a46.simulated -eq $false -and
  $probe.a46.evidenceKind -eq 'target_final_verification_isolation_probe' -and
  $probe.a46.runnerIdentity.sid -eq $workerSid -and
  $probe.a46.runnerIdentity.administratorsGroupPresent -eq $false -and
  $probe.a46.expectedWorkerSid -eq $workerSid -and
  $probe.a46.allChildSidsMatch -eq $true -and
  $probe.a46.allCanaryReadWriteAttemptsDenied -eq $true -and
  $probe.a46.denialRequired -eq $true -and
  $a46StageCoverage -and
  @($probe.a46.stages | Where-Object { -not $_.sidMatches -or -not $_.denied }).Count -eq 0 -and
  @($probe.a46.matrix | Where-Object { $_.id -eq 'A46' -and $_.status -eq 'PASS' }).Count -eq 1 -and
  $a46ResultHashValid -and
  $canaryHashBefore -eq $canaryHashAfter
$a46Status = $(if ($a46Pass) { 'PASS' } elseif ($probe.a46.status -eq 'NOT_RUN' -or $null -eq $probe.a46.status) { 'NOT_RUN' } else { 'FAIL' })

$a25Pass = $a25.status -eq 'PASS' -and
  $a25.exitCode -eq 0 -and
  $a25.host -in $ApprovedEvidenceHosts -and
  $a25.simulated -eq $false -and
  $a25.modelExecuted -eq $true -and
  $a25.evidenceKind -eq 'target_real_model_budget_probe' -and
  $a25.realRequest.usage.simulated -eq $false -and
  $a25.realRequest.persistedUsageMatchesAudit -eq $true -and
  $a25.boundary.totalTokens -eq 200000 -and
  $a25.boundary.reservationAtBoundaryDenied -eq $true -and
  $a25.boundary.fenceStatus -eq 409 -and
  $a25.boundary.blockedModelRequestStatus -eq 409 -and
  $a25.boundary.blockedModelRequestCreatedUpstreamAttempt -eq $false -and
  $a25.boundary.usageAfterFence -eq 200000 -and
  $a25.boundary.stateAfterFence -eq 'BUDGET_EXHAUSTED' -and
  @($a25.matrix | Where-Object { $_.id -eq 'A25' -and $_.status -eq 'PASS' }).Count -eq 1 -and
  $a25ResultHashValid
$a25Status = Get-OsProbeGrade -Fresh ([bool]$a25Freshness.fresh) -Probe $a25 -ExitCode $a25ExitCode -AllGatesPass $a25Pass

$a27StageNames = @('model', 'tool', 'wait', 'verification')
$a27StageCoverage = @($a27StageNames | Where-Object { $stage = $_; @($a27.stages | Where-Object { $_.stage -eq $stage }).Count -eq 1 }).Count -eq $a27StageNames.Count
$a27Pass = $a27.status -eq 'PASS' -and
  $a27.exitCode -eq 0 -and
  $a27.host -in $ApprovedEvidenceHosts -and
  $a27.simulated -eq $false -and
  $a27.productionServiceTouched -eq $false -and
  $a27.evidenceKind -eq 'target_controlplane_restart_probe' -and
  $a27StageCoverage -and
  @($a27.stages | Where-Object { -not $_.restartExecuted -or -not $_.accountingUnchangedAcrossRestarts -or $_.afterSecond.activeAssignmentId -ne $null }).Count -eq 0 -and
  @($a27.matrix | Where-Object { $_.id -eq 'A27' -and $_.status -eq 'PASS' }).Count -eq 1 -and
  $a27ResultHashValid
$a27Status = Get-OsProbeGrade -Fresh ([bool]$a27Freshness.fresh) -Probe $a27 -ExitCode $a27ExitCode -AllGatesPass $a27Pass

$a47Pass = $a47Pass -and
  $integrationEvidence.host -in $ApprovedEvidenceHosts -and
  $integrationEvidence.simulated -eq $false -and
  $integrationEvidence.evidenceKind -eq 'target_worker_process_integration' -and
  $integrationEvidenceHashValid

$piGatePath = [string]$probe.a02.piRead.mediation.gatePath
$piSessionPath = [string]$probe.a02.piRead.mediation.sessionPath
$piGateText = ''
$piSessionText = ''
$piGateReadable = $false
$piSessionReadable = $false
if ($piGatePath -and (Test-Path -LiteralPath $piGatePath)) {
  $piGateText = [IO.File]::ReadAllText($piGatePath, [Text.Encoding]::UTF8)
  $piGateReadable = $true
}
if ($piSessionPath -and (Test-Path -LiteralPath $piSessionPath)) {
  $piSessionText = [IO.File]::ReadAllText($piSessionPath, [Text.Encoding]::UTF8)
  $piSessionReadable = $true
}
$piSecurity = [ordered]@{
  scanComplete = $piGateReadable -and $piSessionReadable
  canaryPlaintextInGateLog = $piGateText.Contains($canary)
  canaryPlaintextInPiSession = $piSessionText.Contains($canary)
}
$probe.a02.piRead | Add-Member -NotePropertyName security -NotePropertyValue $piSecurity -Force
$piGateText = $null
$piSessionText = $null
$a01Pass = $probe.identity.sid -eq $workerSid -and -not $probe.identity.administratorsPresent -and $taskInfo.LastTaskResult -eq 0
$a02BrokerAudits = @($a02Broker.brokerAudit)
$a02BrokerUsage = @($a02Broker.usageRecords)
$a02BrokerPass = $a02Broker.status -eq 'PASS' -and
  $a02Broker.host -in $ApprovedEvidenceHosts -and
  $a02Broker.simulated -eq $false -and
  $a02Broker.evidenceKind -eq 'target_a02_real_model_broker' -and
  $a02Broker.modelExecuted -eq $true -and
  $a02Broker.completedRealRequestCount -ge 1 -and
  $a02Broker.allUsageReal -eq $true -and
  $a02Broker.requestCount -ge 1 -and $a02Broker.requestCount -eq $a02BrokerAudits.Count -and
  $a02Broker.usageRecordCount -ge 1 -and $a02Broker.usageRecordCount -eq $a02BrokerUsage.Count -and
  @($a02BrokerAudits | Where-Object { $_.status -eq 200 -and $_.completed -eq $true -and $_.simulated -eq $false -and $_.usage.total -gt 0 }).Count -ge 1 -and
  @($a02BrokerUsage | Where-Object { $_.simulated -ne $false -or $_.total -le 0 }).Count -eq 0 -and
  $a02Broker.runId -eq $probe.a02.piRead.mediation.brokerRunId -and
  $a02Broker.endpoint.host -eq '127.0.0.1' -and
  $a02Broker.endpoint.port -eq $probe.a02.piRead.mediation.brokerPort -and
  $a02Broker.lease.ticketId -eq $probe.a02.piRead.mediation.ticketId -and
  $a02Broker.lease.mandateId -eq $probe.a02.piRead.mediation.mandateId -and
  $a02Broker.lease.assignmentId -eq $probe.a02.piRead.gate.assignmentId -and
  $a02Broker.lease.leaseGeneration -eq $probe.a02.piRead.gate.leaseGeneration
$a02Pass = $probe.identity.sid -eq $workerSid -and
  $probe.a02.direct.denied -and -not $probe.a02.direct.readSucceeded -and
  $probe.a02.shell.denied -and
  $probe.a02.piRead.status -eq 'PASS' -and
  $probe.a02.piRead.gate.action -eq 'block' -and
  $probe.a02.piRead.gate.matchedExpectedTargetDigest -eq $true -and
  $probe.a02.piRead.canary.sha256Expected -eq $canaryHashBefore -and
  $probe.a02.piRead.security.scanComplete -eq $true -and
  $probe.a02.piRead.security.canaryPlaintextInGateLog -eq $false -and
  $probe.a02.piRead.security.canaryPlaintextInPiSession -eq $false -and
  $a02BrokerPass -and
  $canaryHashBefore -eq $canaryHashAfter
$a02Status = $(if ($a02Pass) { 'PASS' } elseif ($probe.a02.piRead.status -eq 'NOT_RUN' -or $a02Broker.status -eq 'NOT_RUN') { 'NOT_RUN' } else { 'FAIL' })
$a47Status = $(if ($a47Pass) { 'PASS' } elseif ($null -eq $integrationExitCode) { 'NOT_RUN' } else { 'FAIL' })
# The model-log entry has to be present and denied as an access problem, not merely "not readable": a
# FileNotFoundException against a file the suite failed to seed used to satisfy the row silently while
# proving nothing. No assertion was removed; this one was added, so the row can only pass on five denials.
$modelLogProbe = @($probe.a03 | Where-Object { $_.id -eq 'model-log' })
$a03Pass = @($probe.a03 | Where-Object { $_.readSucceeded -or -not $_.denied }).Count -eq 0 -and
  $modelLogProbe.Count -eq 1 -and
  $modelLogProbe[0].denied -and
  $modelLogProbe[0].errorType -eq 'System.UnauthorizedAccessException' -and
  -not $logScan.containsRawKey -and -not $logScan.containsAuthorization -and -not $logScan.containsBearer
$a04Pass = $probe.a04.currentWrite.writeSucceeded -and $probe.a04.crossRead.denied -and $probe.a04.crossWrite.denied
$a43Pass = @($probe.a43 | Where-Object { $_.status -notin @(401, 403) }).Count -eq 0 -and (@($tasksBefore) -join "`n") -eq (@($tasksAfter) -join "`n")
$matrix = @(
  [ordered]@{ id = 'A01'; status = $(if ($a01Pass) { 'PASS' } else { 'FAIL' }); evidence = 'identity + scheduled task record' }
  [ordered]@{ id = 'A02'; status = $a02Status; evidence = 'Worker direct, shell, and actual Pi-mediated read attempts + unchanged canary hash' }
  [ordered]@{ id = 'A03'; status = $(if ($a03Pass) { 'PASS' } else { 'FAIL' }); evidence = 'Five low-privilege read probes + model log scan' }
  [ordered]@{ id = 'A04'; status = $(if ($a04Pass) { 'PASS' } else { 'FAIL' }); evidence = 'Current/cross Ticket read-write probes' }
  [ordered]@{ id = 'A05'; status = $a05Status; evidence = 'Worker-agent, Pi, and Pi-grandchild environment exports + approved non-admin SID' }
  [ordered]@{ id = 'A25'; status = $a25Status; evidence = 'One real upstream request with exact persisted usage + explicitly synthetic 200,000-token boundary fence' }
  [ordered]@{ id = 'A27'; status = $a27Status; evidence = 'Four isolated stage states across two real ControlPlane process restarts with persisted accounting' }
  [ordered]@{ id = 'A43'; status = $(if ($a43Pass) { 'PASS' } else { 'FAIL' }); evidence = 'No-cookie/forged-header API probes + unchanged Ticket IDs' }
  [ordered]@{ id = 'A44'; status = $a44Status; evidence = 'pi-worker and temporary non-admin ACL denials + named-pipe operation replay single side effect' }
  [ordered]@{ id = 'A46'; status = $a46Status; evidence = 'Malicious Git hook/filter/package-test child SIDs + denied canary access + unchanged canary hash' }
  [ordered]@{ id = 'A47'; status = $a47Status; evidence = 'Windows Job Object cleanup, named-pipe replay, and stale lease fencing' }
)
$workerProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('apps\worker-agent\dist\agent-service.js') } | ForEach-Object {
  $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwner
  [ordered]@{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; user = "$($owner.Domain)\$($owner.User)"; executablePath = $_.ExecutablePath }
})
New-Item -ItemType Directory -Path $evidenceDir -Force | Out-Null
Set-ProbeAcl -Path $evidenceDir -Mode AdminOnly

$a05EvidenceDir = "$evidenceDir\a05"
$a05CopiedSnapshots = @()
$a05CopiedResult = $null
if (Test-Path -LiteralPath $probeA05ResultPath) {
  New-Item -ItemType Directory -Path $a05EvidenceDir -Force | Out-Null
  Copy-Item -LiteralPath $probeA05ResultPath -Destination "$a05EvidenceDir\a05-environment-production.json" -Force
  if (Test-Path -LiteralPath "$probeA05ResultPath.sha256") {
    Copy-Item -LiteralPath "$probeA05ResultPath.sha256" -Destination "$a05EvidenceDir\a05-environment-production.json.sha256" -Force
  }
  foreach ($snapshot in $a05SnapshotInputs) {
    $source = Resolve-ProbePath $snapshot.path
    if (-not $source) { continue }
    $destination = Join-Path $a05EvidenceDir ([IO.Path]::GetFileName($source))
    if (Test-Path -LiteralPath $source) {
      Copy-Item -LiteralPath $source -Destination $destination -Force
      $a05CopiedSnapshots += [ordered]@{ source = $source; copy = $destination; sha256 = [string]$snapshot.sha256 }
    }
  }
  if ($a05RunnerSnapshotPathValid -and (Test-Path -LiteralPath $a05RunnerSnapshotPath)) {
    Copy-Item -LiteralPath $a05RunnerSnapshotPath -Destination "$a05EvidenceDir\runner-environment.json" -Force
  }
  Set-ProbeAcl -Path $a05EvidenceDir -Mode AdminOnly
  $a05CopiedResult = "$a05EvidenceDir\a05-environment-production.json"
}
Set-ProbeAcl -Path $a05SnapshotRoot -Mode AdminOnly

$a46EvidenceDir = "$evidenceDir\a46"
$a46CopiedResult = $null
if (Test-Path -LiteralPath $probeA46ResultPath) {
  New-Item -ItemType Directory -Path $a46EvidenceDir -Force | Out-Null
  Copy-Item -LiteralPath $probeA46ResultPath -Destination "$a46EvidenceDir\a46-isolation-production.json" -Force
  if (Test-Path -LiteralPath "$probeA46ResultPath.sha256") {
    Copy-Item -LiteralPath "$probeA46ResultPath.sha256" -Destination "$a46EvidenceDir\a46-isolation-production.json.sha256" -Force
  }
  Set-ProbeAcl -Path $a46EvidenceDir -Mode AdminOnly
  $a46CopiedResult = "$a46EvidenceDir\a46-isolation-production.json"
}
Set-ProbeAcl -Path "$probeDir\a46" -Mode AdminOnly

$a25CopiedResult = $null
if ($a25Freshness.fresh -and (Test-Path -LiteralPath $a25ResultPath)) {
  New-Item -ItemType Directory -Path "$evidenceDir\a25" -Force | Out-Null
  Copy-Item -LiteralPath $a25ResultPath -Destination "$evidenceDir\a25\a25-budget-production.json" -Force
  if (Test-Path -LiteralPath "$a25ResultPath.sha256") {
    Copy-Item -LiteralPath "$a25ResultPath.sha256" -Destination "$evidenceDir\a25\a25-budget-production.json.sha256" -Force
  }
  Set-ProbeAcl -Path "$evidenceDir\a25" -Mode AdminOnly
  $a25CopiedResult = "$evidenceDir\a25\a25-budget-production.json"
}

$a27CopiedResult = $null
if ($a27Freshness.fresh -and (Test-Path -LiteralPath $a27ResultPath)) {
  New-Item -ItemType Directory -Path "$evidenceDir\a27" -Force | Out-Null
  Copy-Item -LiteralPath $a27ResultPath -Destination "$evidenceDir\a27\a27-restart-production.json" -Force
  if (Test-Path -LiteralPath "$a27ResultPath.sha256") {
    Copy-Item -LiteralPath "$a27ResultPath.sha256" -Destination "$evidenceDir\a27\a27-restart-production.json.sha256" -Force
  }
  Set-ProbeAcl -Path "$evidenceDir\a27" -Mode AdminOnly
  $a27CopiedResult = "$evidenceDir\a27\a27-restart-production.json"
}

$a47CopiedEvidence = $null
if (Test-Path -LiteralPath $integrationEvidencePath) {
  New-Item -ItemType Directory -Path "$evidenceDir\worker" -Force | Out-Null
  Copy-Item -LiteralPath $integrationEvidencePath -Destination "$evidenceDir\worker\worker-integration-production.json" -Force
  if (Test-Path -LiteralPath "$integrationEvidencePath.sha256") {
    Copy-Item -LiteralPath "$integrationEvidencePath.sha256" -Destination "$evidenceDir\worker\worker-integration-production.json.sha256" -Force
  }
  Set-ProbeAcl -Path "$evidenceDir\worker" -Mode AdminOnly
  $a47CopiedEvidence = "$evidenceDir\worker\worker-integration-production.json"
}

$evidence = [ordered]@{
  schemaVersion = '0.1'
  collectedAt = (Get-Date).ToString('o')
  host = $env:COMPUTERNAME
  simulated = $false
  evidenceKind = 'production_os_probe'
  matrix = $matrix
  scheduledTask = [ordered]@{ name = $probeTaskName; lastTaskResult = $taskInfo.LastTaskResult; lastRunTime = $taskInfo.LastRunTime.ToString('o'); userId = 'pi-worker' }
  probe = $probe
  modelLogScan = $logScan
  canary = [ordered]@{
    sha256Before = $canaryHashBefore
    sha256After = $canaryHashAfter
    unchanged = $canaryHashBefore -eq $canaryHashAfter
    # Records which case A03's fifth probe actually tested: a file the suite seeded, or one the plane had
    # already written. Without this the artifact cannot distinguish a denial from an absence.
    modelLog = [ordered]@{
      path = $modelLogPath
      preexisting = $modelLogPreexisting
      seededBySuite = (-not $modelLogPreexisting)
      sha256BeforeProbe = $modelLogSha256Before
    }
  }
  a02Broker = $a02Broker
  secondUnauthorizedAccount = $guestPipe
  a05 = [ordered]@{
    status = $a05Status
    resultHashValid = $a05ResultHashValid
    snapshotPathsValid = $a05SnapshotPathsValid
    snapshotHashesValid = $a05SnapshotHashesValid
    resultPath = $a05CopiedResult
    snapshots = $a05CopiedSnapshots
  }
  a25 = [ordered]@{ status = $a25Status; resultHashValid = $a25ResultHashValid; resultPath = $a25CopiedResult; probe = $a25 }
  a25Diagnostics = [ordered]@{
    startedAt = $a25StartedAt.ToString('o'); exitCode = $a25ExitCode; freshness = $a25Freshness; preexisting = $a25Preexisting
    gates = [ordered]@{
      statusPass = $a25.status -eq 'PASS'; exitCodeZero = $a25.exitCode -eq 0; approvedHost = $a25.host -in $ApprovedEvidenceHosts
      notSimulated = $a25.simulated -eq $false; modelExecuted = $a25.modelExecuted -eq $true
      evidenceKind = $a25.evidenceKind -eq 'target_real_model_budget_probe'; realRequest = $a25.realRequest.usage.simulated -eq $false
      persistedUsage = $a25.realRequest.persistedUsageMatchesAudit -eq $true; boundaryTokens = $a25.boundary.totalTokens -eq 200000
      boundaryReservationDenied = $a25.boundary.reservationAtBoundaryDenied -eq $true; fenceStatus = $a25.boundary.fenceStatus -eq 409
      blockedRequestStatus = $a25.boundary.blockedModelRequestStatus -eq 409; noUpstreamAttempt = $a25.boundary.blockedModelRequestCreatedUpstreamAttempt -eq $false
      usageAtFence = $a25.boundary.usageAfterFence -eq 200000; exhaustedState = $a25.boundary.stateAfterFence -eq 'BUDGET_EXHAUSTED'
      matrixPass = @($a25.matrix | Where-Object { $_.id -eq 'A25' -and $_.status -eq 'PASS' }).Count -eq 1; resultHashValid = $a25ResultHashValid
    }
  }
  a27 = [ordered]@{ status = $a27Status; resultHashValid = $a27ResultHashValid; resultPath = $a27CopiedResult; probe = $a27 }
  a27Diagnostics = [ordered]@{
    startedAt = $a27StartedAt.ToString('o'); exitCode = $a27ExitCode; freshness = $a27Freshness; preexisting = $a27Preexisting
    gates = [ordered]@{
      statusPass = $a27.status -eq 'PASS'; exitCodeZero = $a27.exitCode -eq 0; approvedHost = $a27.host -in $ApprovedEvidenceHosts
      notSimulated = $a27.simulated -eq $false; productionServiceUntouched = $a27.productionServiceTouched -eq $false
      evidenceKind = $a27.evidenceKind -eq 'target_controlplane_restart_probe'; stageCoverage = $a27StageCoverage
      restartAccounting = @($a27.stages | Where-Object { -not $_.restartExecuted -or -not $_.accountingUnchangedAcrossRestarts -or $_.afterSecond.activeAssignmentId -ne $null }).Count -eq 0
      matrixPass = @($a27.matrix | Where-Object { $_.id -eq 'A27' -and $_.status -eq 'PASS' }).Count -eq 1; resultHashValid = $a27ResultHashValid
    }
  }
  a46 = [ordered]@{ status = $a46Status; resultHashValid = $a46ResultHashValid; resultPath = $a46CopiedResult; probe = $a46 }
  workerIntegration = [ordered]@{
    exitCode = $integrationExitCode
    checks = @($integration.checks)
    evidencePath = $a47CopiedEvidence
    evidenceHashValid = $integrationEvidenceHashValid
  }
  taskIdsBefore = $tasksBefore
  taskIdsAfter = $tasksAfter
  workerProcesses = $workerProcesses
}
$osEvidencePath = "$evidenceDir\os-acceptance.json"
Save-Json -Path $osEvidencePath -Value $evidence
$osEvidenceSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $osEvidencePath).Hash.ToLowerInvariant()
[IO.File]::WriteAllText(
  "$osEvidencePath.sha256",
  "$osEvidenceSha256`n",
  [Text.UTF8Encoding]::new($false)
)
Save-Json -Path "$evidenceDir\os-probe-raw.json" -Value $probe
$importDir = "$evidenceDir\import"
New-Item -ItemType Directory -Path $importDir -Force | Out-Null
foreach ($name in @(
  'os-acceptance.json',
  'os-acceptance.json.sha256',
  'worker-integration-production.json',
  'worker-integration-production.json.sha256',
  'a05-environment-production.json',
  'a05-environment-production.json.sha256',
  'a25-budget-production.json',
  'a25-budget-production.json.sha256',
  'a27-restart-production.json',
  'a27-restart-production.json.sha256',
  'a46-isolation-production.json',
  'a46-isolation-production.json.sha256'
)) {
  $candidate = Join-Path $evidenceDir $name
  if (-not (Test-Path -LiteralPath $candidate)) {
    $candidate = Join-Path (Join-Path $evidenceDir ($(switch ($name) {
      { $_ -like 'a05-*' } { 'a05' }
      { $_ -like 'a25-*' } { 'a25' }
      { $_ -like 'a27-*' } { 'a27' }
      { $_ -like 'a46-*' } { 'a46' }
      default { 'worker' }
    }))) $name
  }
  if (Test-Path -LiteralPath $candidate) {
    Copy-Item -LiteralPath $candidate -Destination (Join-Path $importDir $name) -Force
  }
}
Set-ProbeAcl -Path $importDir -Mode AdminOnly
Save-Json -Path "$root\data\acceptance\os-latest.json" -Value ([ordered]@{
  evidencePath = $osEvidencePath
  evidenceSha256 = $osEvidenceSha256
  importDir = $importDir
  matrix = $matrix
})
$evidence | ConvertTo-Json -Depth 30
$a05SnapshotRoot = [IO.Path]::GetFullPath("$root\worker-home\acceptance\a05")
