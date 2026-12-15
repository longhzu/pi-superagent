param(
  # Measured on 2026-12-01: PowerShell 5.1 binds a -File call against a plain param() block WITHOUT rejecting
  # unknown names. An old staged copy of this script was handed -WorkerLogonType S4U, ignored it silently, ran
  # its then-default branch and rotated the shared pi-worker password. A switch that can be dropped on the floor
  # is not a safety control, so unbound arguments become a hard failure (see the $args guard below).
  [string[]] $ApprovedHosts = $null,
  [string] $WorkerSid = '',
  [string] $NodePath = '',
  [string] $GitPath = '',
  # Added 2026-11-30 for the second, isolated deployment on a host that already runs a legacy one. Every
  # default is today's literal, so an unparameterised run behaves exactly as it did before; the M3 run passes
  # an explicit root, task root, ports, pipe and credential file. The reason each one had to become a
  # parameter is that two planes on one machine collide on all four: same task names would stop the legacy
  # tasks, same ports would fail to bind, same pipe would attach a worker to the wrong plane.
  [string] $InstallRoot = 'C:\PiSuperAgent',
  [string] $TaskRoot = '\PiSuperAgent\',
  [int] $ControlPort = 4317,
  [int] $BrokerPort = 4318,
  [string] $WorkerPipe = 'pi-superagent-worker',
  # When supplied, the password rotation below is skipped entirely and this file is the credential source.
  # The operator ruled that pi-worker is shared with the running legacy deployment and must not be re-keyed.
  [string] $WorkerPasswordFile = '',
  # Passwordless registration for the Worker task. S4U requires SeTcbPrivilege, which the target grants to no
  # account (measured 2026-12-01: TOKEN_HAS_SeTcbPrivilege=False, registration refused with 0x80070005 even for
  # a full admin token and with the task folder already present), so Password stays the default. When an
  # operator opens that right for an install window, S4U means no credential is read, written or generated
  # anywhere. There is deliberately no fallback between the two modes: dropping from a refused S4U into
  # rotation would silently re-key an account the operator forbade touching.
  [ValidateSet('Password','S4U')][string] $WorkerLogonType = 'Password',
  # Rotation is no longer the implicit fallback. It changes the password of an account that another running
  # task authenticates with, so it must be named explicitly on the command line.
  [switch] $AllowWorkerPasswordRotation
)
$ErrorActionPreference = 'Stop'
# Belt and braces against the binding behaviour above: a parameter this version does not declare lands in $args
# rather than raising an error, which means a caller can hand a stale script a safety switch and it will proceed
# as though the switch had never been typed.
if (@($args).Count -gt 0) {
  throw "Unrecognised arguments to workstation-deploy.ps1: $($args -join ' '). Refusing to continue rather than guessing what was meant."
}
. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator privileges are required.' }
Add-Type -AssemblyName System.Security

$root = $InstallRoot
$app = "$root\app"
$package = "$root\staging\pi-superagent-mvp.zip"
# Resolved rather than baked. These three literals named one machine's D: drive, so an identical deployment on
# the renamed host could never start: the order is an explicit parameter, then a PI_SUPERAGENT_* override, then
# Get-Command, and a tool that cannot be located is an error that names it rather than a silent fallback.
function Resolve-DeploymentTool {
  param(
    [string]$Explicit,
    [string]$EnvName,
    [string]$CommandName
  )
  # A dynamic name under $env: is not valid PowerShell; read it out of the environment provider instead.
  $candidate = if ($Explicit) { $Explicit } else { [Environment]::GetEnvironmentVariable($EnvName) }
  if (-not $candidate) {
    $found = Get-Command $CommandName -ErrorAction SilentlyContinue
    if ($found) { $candidate = $found.Source }
  }
  if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) {
    throw "Cannot locate $CommandName. Pass the matching -NodePath/-GitPath parameter or set $EnvName."
  }
  return (Resolve-Path -LiteralPath $candidate).Path
}
$node = Resolve-DeploymentTool -Explicit $NodePath -EnvName 'PI_SUPERAGENT_NODE_PATH' -CommandName 'node.exe'
$git = Resolve-DeploymentTool -Explicit $GitPath -EnvName 'PI_SUPERAGENT_GIT_PATH' -CommandName 'git.exe'
# npm ships beside node as npm.cmd, not as a command on PATH for a non-interactive shell.
$npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
if (-not (Test-Path -LiteralPath $npm)) { throw "npm.cmd is not beside the resolved node at $node" }
$workerHome = "$root\worker-home"
$worker = Get-LocalUser -Name 'pi-worker' -ErrorAction Stop
# Measured twice on the target, most recently 2026-11-30 under a full administrator token: registering a
# scheduled task for pi-worker with LogonType S4U is refused with "access denied", so a task for that account
# can only be registered with its password. That is why this block rotates. On a host where pi-worker is
# shared with a deployment that must not be re-keyed, -WorkerPasswordFile supplies the existing credential
# instead and the account is left completely untouched.

if ($WorkerLogonType -eq 'S4U') {
  # Nothing is read, generated or changed: $taskPassword stays absent and the registration below uses a
  # principal object instead of a password.
  $taskPassword = $null
  Write-Output 'WORKER_CREDENTIAL=s4u no-credential-read account-untouched'
} elseif ($WorkerPasswordFile) {
  if (-not (Test-Path -LiteralPath $WorkerPasswordFile)) { throw "Worker password file is missing: $WorkerPasswordFile" }
  $taskPassword = Get-SuperAgentWorkerTaskPassword -Path $WorkerPasswordFile
  # A refusal here is an operator answer, not something to work around: the script never rotates.
  Write-Output 'WORKER_CREDENTIAL=from-file rotation-skipped account-untouched'
} elseif ($AllowWorkerPasswordRotation) {
  # Explicitly opted in. Until 2026-12-01 this was the default path, and a run that believed it was using S4U
  # landed here because the older staged script did not know the switch and PowerShell did not object.
  $passwordBytes = New-Object byte[] 48
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $random.GetBytes($passwordBytes)
    $taskPassword = [Convert]::ToBase64String($passwordBytes)
    $securePassword = ConvertTo-SecureString $taskPassword -AsPlainText -Force
    Set-LocalUser -Name 'pi-worker' -Password $securePassword -PasswordNeverExpires $true
    & net.exe user pi-worker /passwordreq:yes | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to require a password for pi-worker: exit code $LASTEXITCODE" }
  } finally {
    $random.Dispose()
    if ($securePassword) { $securePassword.Dispose() }
    [Array]::Clear($passwordBytes, 0, $passwordBytes.Length)
  }
}
else {
  throw 'No worker credential available and rotation not authorised. Pass -WorkerPasswordFile <path>, or -WorkerLogonType S4U (needs SeTcbPrivilege), or -AllowWorkerPasswordRotation if changing the account password is what was actually intended.'
}
$worker = Get-LocalUser -Name 'pi-worker' -ErrorAction Stop
if (-not $worker.PasswordRequired) { throw 'pi-worker still permits a blank password.' }
$users = Get-LocalGroup -Name 'Users' -ErrorAction Stop
# Compared through [string] for the same reason as the guard below: `.Value` is not reliable on a degraded
# object, and a null-equals-null comparison here would silently report the account as already a member.
$workerSidText = [string]$worker.SID
if ($workerSidText -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { throw "pi-worker returned no usable SID (got '$workerSidText')." }
$isUser = @(Get-LocalGroupMember -Group 'Users' -ErrorAction Stop | Where-Object { ([string]$_.SID) -eq $workerSidText }).Count -gt 0
if (-not $isUser) { Add-LocalGroupMember -Group 'Users' -Member $workerSidText }
# PowerShell variable names are case-insensitive, so `$workerSid = ...` here was silently overwriting the
# -WorkerSid parameter that the next line reads. The comparison therefore became "the account's own SID against
# the account's own SID": a fence that can never fail. Renamed to make operator-supplied and observed distinct.
#
# The SID is normalised through [string] rather than `.Value` because an elevated child of a foreign session can
# hand back a degraded object whose .Value is null, which is what made this guard report "got " (empty) on
# 2026-11-29 instead of either matching or failing with a real comparison.
# Reuse the single validated string above instead of re-reading the property, so the guard and the ACL rules
# below are all working from one value that has already been shape-checked.
$actualWorkerSid = $workerSidText
if ($actualWorkerSid -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') {
  throw "Could not read a well-formed SID for pi-worker (got '$actualWorkerSid'); refusing to compare against an expectation."
}
$expectedSid = Get-SuperAgentWorkerSid -WorkerSid $WorkerSid
if ($actualWorkerSid -ne $expectedSid) {
  throw "Unexpected pi-worker SID: got $actualWorkerSid, expected $expectedSid. Supply -WorkerSid or PI_SUPERAGENT_EXPECTED_WORKER_SID for a host other than the origin."
}
if (-not (Test-Path -LiteralPath $package)) { throw "Deployment package is missing: $package" }
if (-not (Test-Path -LiteralPath "$root\control\agent\auth.json")) { throw "Administrator-only model credential is missing under $root." }

function Set-DeploymentAcl {
  param(
    [string]$Path,
    [ValidateSet('AdminOnly','Traverse','ReadExecute','Modify','ReadFile')][string]$WorkerAccess = 'AdminOnly'
  )
  $item = Get-Item -LiteralPath $Path -Force
  $isDirectory = $item.PSIsContainer
  $acl = $(if ($isDirectory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() })
  $acl.SetAccessRuleProtection($true, $false)
  $principalInherit = $(if ($isDirectory) { [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None })
  $workerInherit = $(if ($isDirectory -and $WorkerAccess -ne 'Traverse') { $principalInherit } else { [Security.AccessControl.InheritanceFlags]::None })
  $propagation = [Security.AccessControl.PropagationFlags]::None
  $allow = [Security.AccessControl.AccessControlType]::Allow
  $admin = [Security.Principal.SecurityIdentifier]'S-1-5-32-544'
  $system = [Security.Principal.SecurityIdentifier]'S-1-5-18'
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($admin, [Security.AccessControl.FileSystemRights]::FullControl, $principalInherit, $propagation, $allow))
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($system, [Security.AccessControl.FileSystemRights]::FullControl, $principalInherit, $propagation, $allow))
  if ($WorkerAccess -ne 'AdminOnly') {
    $rights = switch ($WorkerAccess) {
      'ReadFile' { [Security.AccessControl.FileSystemRights]::Read }
      'ReadExecute' { [Security.AccessControl.FileSystemRights]::ReadAndExecute }
      'Modify' { [Security.AccessControl.FileSystemRights]::Modify }
      'Traverse' { [Security.AccessControl.FileSystemRights]::ReadAndExecute }
    }
    # Built from the verified actual SID. The previous `$workerSid` name was the one the guard clobbered, so
    # after the rename this would have passed $null and either thrown or, worse, silently mis-granted.
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$actualWorkerSid, ($rights -bor [Security.AccessControl.FileSystemRights]::Synchronize), $workerInherit, $propagation, $allow))
  }
  Set-Acl -LiteralPath $item.FullName -AclObject $acl
}

# Every task below is addressed through $TaskRoot. This matters more than it looks: an unparameterised run
# would have stopped the legacy plane's own tasks before starting a second one, which is exactly the
# production write this deployment is forbidden to make.
$controlTask = Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'ControlPlane' -ErrorAction SilentlyContinue
$workerTask = Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' -ErrorAction SilentlyContinue
if ($controlTask -and $controlTask.State -eq 'Running') { Stop-ScheduledTask -TaskPath $TaskRoot -TaskName 'ControlPlane' }
if ($workerTask -and $workerTask.State -eq 'Running') { Stop-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' }
# Forced task termination cannot release the 15-second database lease. Preserve single-instance fencing by waiting it out.
$controlLeaseSafeAt = (Get-Date).AddSeconds(16)
for ($attempt = 0; $attempt -lt 50; $attempt++) {
  $oldListener = Get-NetTCPConnection -State Listen -LocalPort $ControlPort -ErrorAction SilentlyContinue
  if (-not $oldListener) { break }
  Start-Sleep -Milliseconds 100
}
if (Get-NetTCPConnection -State Listen -LocalPort $ControlPort -ErrorAction SilentlyContinue) { throw "The previous ControlPlane listener did not stop on port $ControlPort." }

New-Item -ItemType Directory -Path $app -Force | Out-Null
$productionProjects = "$root\control\projects.yaml"
$legacyProjects = "$app\config\projects.yaml"
if (-not (Test-Path -LiteralPath $productionProjects) -and (Test-Path -LiteralPath $legacyProjects)) {
  Copy-Item -LiteralPath $legacyProjects -Destination $productionProjects
}
Expand-Archive -LiteralPath $package -DestinationPath $app -Force
if (-not (Test-Path -LiteralPath $productionProjects)) {
  Copy-Item -LiteralPath "$app\config\projects.yaml" -Destination $productionProjects
}
$database = "$root\data\control.db"
$databaseBackup = $null
if (Test-Path -LiteralPath $database) {
  $backupDirectory = "$root\data\backups"
  New-Item -ItemType Directory -Path $backupDirectory -Force | Out-Null
  $backupPath = "$backupDirectory\control-$((Get-Date).ToString('yyyyMMdd-HHmmss')).db"
  $backupOutput = & $node "$app\scripts\sqlite-backup.mjs" $database $backupPath
  if ($LASTEXITCODE -ne 0) { throw "Consistent database backup failed with exit code $LASTEXITCODE" }
  $databaseBackup = $backupOutput | ConvertFrom-Json
  if ($databaseBackup.status -ne 'PASS' -or -not (Test-Path -LiteralPath $backupPath)) {
    throw 'Consistent database backup did not produce a verified snapshot.'
  }
}
Set-Location -LiteralPath $app
# Derived from the resolved tools above rather than from one machine's drive letter.
$env:PATH = "$(Split-Path -Parent $node);$(Split-Path -Parent $git);C:\Windows\System32;C:\Windows"
& $npm ci --omit=dev --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }

# $root\runtime was missing from this list while line 172 below applies an ACL to it, so the driver aborted on
# any host that did not already happen to have the directory. On the origin box it existed from earlier manual
# setup, which is why the omission never surfaced there; a fresh target exposed it immediately.
foreach ($directory in @($workerHome, "$workerHome\agent", "$workerHome\sessions", "$workerHome\tmp", "$workerHome\AppData\Local", "$workerHome\AppData\Roaming", "$root\data", "$root\work", "$root\runtime", "$root\projects")) {
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
}
Copy-Item -LiteralPath "$app\deployment\worker-models.json" -Destination "$workerHome\agent\models.json" -Force
Copy-Item -LiteralPath "$app\deployment\worker-settings.json" -Destination "$workerHome\agent\settings.json" -Force
# worker-models.json ships with the default broker port baked into each provider baseUrl. A second plane on
# the same host runs elsewhere, and a Worker pointed at the legacy broker would talk to the wrong ControlPlane
# while appearing healthy, so the port is rewritten here rather than left to be discovered later.
if ($BrokerPort -ne 4318) {
  $modelsPath = "$workerHome\agent\models.json"
  $models = Get-Content -Raw -LiteralPath $modelsPath | ConvertFrom-Json
  $rewritten = 0
  # "providers" is an object keyed by provider name, not an array. Enumerating it directly hands back one
  # PSCustomObject rather than its members, which is the kind of thing that would silently rewrite nothing and
  # leave a Worker pointed at another plane's broker, so the property names are read explicitly.
  foreach ($name in @($models.providers.PSObject.Properties.Name)) {
    $provider = $models.providers.$name
    if ($provider.baseUrl -and [string]$provider.baseUrl -match '^http://127\.0\.0\.1:4318') {
      $provider.baseUrl = [string]$provider.baseUrl -replace '127\.0\.0\.1:4318', "127.0.0.1:$BrokerPort"
      $rewritten += 1
    }
  }
  if ($rewritten -eq 0) { throw "No broker baseUrl pointing at 127.0.0.1:4318 was found in $modelsPath; refusing to deploy a Worker that cannot reach its own plane." }
  [IO.File]::WriteAllText($modelsPath, ($models | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
}

Set-DeploymentAcl -Path $root -WorkerAccess Traverse
Set-DeploymentAcl -Path $app -WorkerAccess ReadExecute
Set-DeploymentAcl -Path "$root\control" -WorkerAccess AdminOnly
Set-DeploymentAcl -Path "$root\data" -WorkerAccess AdminOnly
Set-DeploymentAcl -Path "$root\work" -WorkerAccess Traverse
Set-DeploymentAcl -Path "$root\runtime" -WorkerAccess ReadExecute
Set-DeploymentAcl -Path "$root\projects" -WorkerAccess AdminOnly
Set-DeploymentAcl -Path $workerHome -WorkerAccess Modify
Set-DeploymentAcl -Path "$workerHome\agent" -WorkerAccess Modify
Set-DeploymentAcl -Path "$workerHome\sessions" -WorkerAccess Modify
Set-DeploymentAcl -Path "$workerHome\tmp" -WorkerAccess Modify
Set-DeploymentAcl -Path "$workerHome\agent\models.json" -WorkerAccess ReadFile
Set-DeploymentAcl -Path "$workerHome\agent\settings.json" -WorkerAccess ReadFile

# The plane is started through the same parameters the deploy run was given, so a second deployment cannot
# quietly fall back to the first one's root, ports or pipe.
#
# -NodePath and -GitPath are passed explicitly because the ControlPlane task runs as SYSTEM, and SYSTEM's PATH
# does not contain the toolchain on this host. Removing the old baked D:\CodexTools literal without carrying the
# resolved paths into the task action made the plane unstartable on the target while working perfectly from an
# interactive administrator shell - measured twice on 2026-12-01 (deploy-s4u.log, deploy-r1b.log).
#
# -TaskRoot is deliberately NOT passed. Its value ends in a backslash, and inside the quoted cmd /c string that
# backslash escapes the closing quote (Windows argument parsing), which shifted every following parameter and
# produced the third identical "No Node runtime resolved" failure today. control-plane.ps1 never reads the task
# root, so passing it bought nothing and cost the whole command line.
$planeArguments = "-InstallRoot `"$root`" -ControlPort $ControlPort -BrokerPort $BrokerPort -WorkerPipe `"$WorkerPipe`" -WorkerSid `"$actualWorkerSid`" -NodePath `"$node`" -GitPath `"$git`""
$controlArguments = "/d /c `"`"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\deployment\control-plane.ps1`" $planeArguments 1>`"$root\data\control-plane.out.log`" 2>`"$root\data\control-plane.err.log`"`""
$controlAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument $controlArguments
$controlSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$controlTrigger = New-ScheduledTaskTrigger -AtStartup
Register-ScheduledTask -TaskPath $TaskRoot -TaskName 'ControlPlane' -Action $controlAction -Settings $controlSettings -Trigger $controlTrigger -User 'SYSTEM' -RunLevel 'Highest' -Force | Out-Null

$workerAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\apps\worker-agent\scripts\worker-host.ps1`" -NodePath `"$node`" -ServicePath `"$app\apps\worker-agent\dist\agent-service.js`" -WorkerHome `"$workerHome`" -PipeName `"$WorkerPipe`""
$workerSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$workerTrigger = New-ScheduledTaskTrigger -Once -At ([DateTime]'2099-01-01T00:00:00')
if (Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' -Confirm:$false
}
if ($WorkerLogonType -eq 'S4U') {
  $workerPrincipal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\pi-worker" -LogonType S4U -RunLevel Limited
  Register-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' -Action $workerAction -Settings $workerSettings -Trigger $workerTrigger -Principal $workerPrincipal -Force -ErrorAction Stop | Out-Null
} else {
  Register-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent' -Action $workerAction -Settings $workerSettings -Trigger $workerTrigger -User "$env:COMPUTERNAME\pi-worker" -Password $taskPassword -RunLevel Limited -Force -ErrorAction Stop | Out-Null
}
# -ErrorAction Stop belongs on both registrations. A probe run without it reported OK for a task that had
# been refused, because Register-ScheduledTask surfaces a refusal as a non-terminating error.
$taskPassword = $null

$leaseWaitMs = [Math]::Ceiling(($controlLeaseSafeAt - (Get-Date)).TotalMilliseconds)
if ($leaseWaitMs -gt 0) { Start-Sleep -Milliseconds $leaseWaitMs }
Start-ScheduledTask -TaskPath $TaskRoot -TaskName 'ControlPlane'
$healthy = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$ControlPort/api/health" -TimeoutSec 2
    if ($health.status -eq 'ok') { $healthy = $true; break }
  } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $healthy) {
  $stderrPath = "$root\data\control-plane.err.log"
  $stderrTail = $(if (Test-Path -LiteralPath $stderrPath) { [IO.File]::ReadAllText($stderrPath).Substring([Math]::Max(0, [IO.File]::ReadAllText($stderrPath).Length - 4000)) } else { 'No ControlPlane stderr log was produced.' })
  throw "Control plane did not become healthy on 127.0.0.1:$ControlPort. $stderrTail"
}
Start-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent'
$pipePassed = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  # Backslashes are literal in PowerShell; the server expects the pipe path as \\.\pipe\<name>.
  $env:PI_SUPERAGENT_WORKER_PIPE = "\\.\pipe\$WorkerPipe"
  $pipeResult = & $node "$app\deployment\pipe-smoke.mjs" 2>$null
  if ($LASTEXITCODE -eq 0) { $pipePassed = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $pipePassed) { throw 'Worker named pipe did not become available to the Administrator client.' }

$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -in @($ControlPort,$BrokerPort) } | ForEach-Object {
  [ordered]@{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess }
})
if (@($listeners | Where-Object { $_.address -ne '127.0.0.1' }).Count) { throw 'A SuperAgent listener is exposed beyond loopback.' }
$result = [ordered]@{
  collectedAt = (Get-Date).ToString('o')
  host = $env:COMPUTERNAME
  installRoot = $root
  taskRoot = $TaskRoot
  controlPort = $ControlPort
  brokerPort = $BrokerPort
  workerPipe = $WorkerPipe
  # Only the mode is recorded. The credential value is never read into this object, and the file it came from
  # is never copied, hashed or logged by this script.
  workerCredential = $(if ($WorkerPasswordFile) { 'from-file' } else { 'rotated' })
  controlTask = [string](Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'ControlPlane').State
  workerTask = [string](Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent').State
  workerUser = (Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent').Principal.UserId
  workerLogonType = [string](Get-ScheduledTask -TaskPath $TaskRoot -TaskName 'WorkerAgent').Principal.LogonType
  workerLogonTypeRequested = $WorkerLogonType
  pipe = 'PASS'
  listeners = $listeners
  deployedNodeModules = Test-Path -LiteralPath "$app\node_modules\fastify"
  databaseBackup = $databaseBackup
}
[IO.File]::WriteAllText("$root\data\deployment.json", ($result | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
$result | ConvertTo-Json -Depth 6
