param(
  [string]$DatabasePath = 'C:\PiSuperAgent\data\control.db',
  [string]$HealthUri = 'http://127.0.0.1:4317/api/health',
  [string]$AppRoot = 'C:\PiSuperAgent\app',
  [string]$OutputPath = 'C:\PiSuperAgent\data\acceptance\m1-restart-production.json',
  [string]$NodePath = 'D:\CodexTools\node-v24.14.1-win-x64\node.exe',
  [string[]] $ApprovedHosts = $null
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Administrator context is required.'
}

$snapshotScript = @'
const { DatabaseSync } = require('node:sqlite');
const databasePath = process.argv[2];
if (!databasePath) throw new Error('Database path is required.');
const db = new DatabaseSync(databasePath, { readOnly: true });
const q = (sql) => db.prepare(sql).all();
const result = {
  taskStates: q('SELECT state,COUNT(*) count FROM tasks GROUP BY state ORDER BY state'),
  nonTerminal: q("SELECT id,state,active_assignment_id FROM tasks WHERE state NOT IN ('DELIVERED','FAILED','CANCELLED','PARTIAL','BUDGET_EXHAUSTED','BUDGET_UNMETERED') OR active_assignment_id IS NOT NULL ORDER BY id"),
  router: q('SELECT id,state,cursor,summary_version FROM router_sessions ORDER BY id'),
  checkpoints: q('SELECT session_id,COUNT(*) count,MAX(sequence) maxSequence FROM router_checkpoints GROUP BY session_id'),
  outboxStates: q('SELECT state,COUNT(*) count FROM outbox_messages GROUP BY state ORDER BY state')
};
db.close();
console.log(JSON.stringify(result));
'@

function Test-PortListening {
  param([int]$Port)
  try {
    return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
  } catch {
    return $false
  }
}

function Get-DatabaseSnapshot {
  $raw = $snapshotScript | & $NodePath --no-warnings - $DatabasePath 2>$null
  if ($LASTEXITCODE -ne 0) {
    throw 'Database snapshot failed.'
  }
  return $raw | ConvertFrom-Json
}

function Get-Health {
  return Invoke-RestMethod -Uri $HealthUri -TimeoutSec 5
}

function Get-Listeners {
  return @(
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalPort -in 4317, 4318 } |
      Sort-Object LocalPort |
      Select-Object LocalAddress, LocalPort, OwningProcess
  )
}

$before = Get-DatabaseSnapshot
if (@($before.nonTerminal).Count -ne 0) {
  throw 'Restart probe refused because a non-terminal Ticket exists.'
}

$beforeHealth = Get-Health
if ($beforeHealth.status -ne 'ok' -or $beforeHealth.protocolVersion -ne '0.2' -or $beforeHealth.schemaVersion -ne '0.2') {
  throw 'Pre-restart health is invalid.'
}

$beforeListeners = Get-Listeners
$beforePid = [int]$beforeHealth.pid
$controlBefore = (Get-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane').State.ToString()
if ($controlBefore -ne 'Running') {
  throw 'ControlPlane is not Running before restart.'
}

$startedAt = [DateTimeOffset]::UtcNow.ToString('o')
$restartAttempted = $false
$result = $null

function Wait-ProcessExit {
  param([int]$ProcessId, [int]$TimeoutMs = 20000)
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return -not [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

try {
  $restartAttempted = $true
  Stop-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane'

  $closed = $false
  for ($i = 0; $i -lt 40; $i += 1) {
    if (-not (Test-PortListening -Port 4317)) {
      $closed = $true
      break
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $closed) {
    throw 'ControlPlane port did not close after stop.'
  }

  # SQLite single-instance fencing needs the old process to fully release its lease;
  # a closed listener alone is not enough before starting the replacement instance.
  if (-not (Wait-ProcessExit -ProcessId $beforePid -TimeoutMs 20000)) {
    throw 'Old ControlPlane process did not exit after stop.'
  }
  Start-Sleep -Seconds 3

  Start-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane'

  $taskRunning = $false
  for ($i = 0; $i -lt 120; $i += 1) {
    $state = (Get-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane').State.ToString()
    if ($state -eq 'Running') {
      $taskRunning = $true
      break
    }
    if ($i -gt 0 -and $i % 16 -eq 0) {
      Start-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane'
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $taskRunning) {
    throw 'ControlPlane scheduled task did not enter Running after restart.'
  }

  $afterHealth = $null
  for ($i = 0; $i -lt 240; $i += 1) {
    try {
      $candidate = Get-Health
      if ($candidate.status -eq 'ok' -and $candidate.protocolVersion -eq '0.2' -and $candidate.schemaVersion -eq '0.2') {
        $afterHealth = $candidate
        break
      }
    } catch {
      # Retry until the restarted process finishes binding its loopback listener.
    }
    Start-Sleep -Seconds 1
  }
  if (-not $afterHealth) {
    throw 'ControlPlane did not become healthy after restart.'
  }

  Start-Sleep -Seconds 2
  $after = Get-DatabaseSnapshot
  $afterListeners = Get-Listeners
  $controlAfter = (Get-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane').State.ToString()
  $pipeOutput = & $NodePath --no-warnings "$AppRoot\deployment\pipe-smoke.mjs" 2>$null
  $pipePass = $LASTEXITCODE -eq 0

  $beforeCore = [pscustomobject]@{
    taskStates = $before.taskStates
    router = $before.router
    checkpoints = $before.checkpoints
    outboxStates = $before.outboxStates
  } | ConvertTo-Json -Depth 8 -Compress
  $afterCore = [pscustomobject]@{
    taskStates = $after.taskStates
    router = $after.router
    checkpoints = $after.checkpoints
    outboxStates = $after.outboxStates
  } | ConvertTo-Json -Depth 8 -Compress

  $listenerValid = (
    @($afterListeners).Count -eq 2 -and
    @($afterListeners | Where-Object { $_.LocalAddress -ne '127.0.0.1' }).Count -eq 0
  )

  $checks = [ordered]@{
    noActiveTicketBefore = (@($before.nonTerminal).Count -eq 0)
    previousPidStopped = ($closed -and [int]$afterHealth.pid -ne $beforePid)
    controlTaskRunning = ($controlAfter -eq 'Running')
    healthProtocol02 = (
      $afterHealth.status -eq 'ok' -and
      $afterHealth.protocolVersion -eq '0.2' -and
      $afterHealth.schemaVersion -eq '0.2'
    )
    routerAndDataPreserved = ($beforeCore -eq $afterCore)
    loopbackListenersOnly = $listenerValid
    namedPipeReachable = $pipePass
  }

  $status = if (@($checks.Values | Where-Object { -not $_ }).Count -eq 0) { 'PASS' } else { 'FAIL' }
  $result = [ordered]@{
    schemaVersion = '1.0'
    milestone = 'M1'
    kind = 'production_control_plane_restart_recovery'
    host = $env:COMPUTERNAME
    startedAt = $startedAt
    completedAt = [DateTimeOffset]::UtcNow.ToString('o')
    status = $status
    checks = $checks
    beforePid = $beforePid
    afterPid = [int]$afterHealth.pid
    beforeHealth = $beforeHealth
    afterHealth = $afterHealth
    beforeListeners = @($beforeListeners)
    afterListeners = @($afterListeners)
    before = $before
    after = $after
  }
} catch {
  $result = [ordered]@{
    schemaVersion = '1.0'
    milestone = 'M1'
    kind = 'production_control_plane_restart_recovery'
    host = $env:COMPUTERNAME
    startedAt = $startedAt
    completedAt = [DateTimeOffset]::UtcNow.ToString('o')
    status = 'FAIL'
    error = $_.Exception.Message
  }
} finally {
  if ($restartAttempted) {
    $state = (Get-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane').State.ToString()
    if ($state -ne 'Running') {
      Stop-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane' -ErrorAction SilentlyContinue
      # Same lease-release grace as the main path before recovery start.
      Start-Sleep -Seconds 16
      Start-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane'
      for ($i = 0; $i -lt 60; $i += 1) {
        $state = (Get-ScheduledTask -TaskPath '\PiSuperAgent\' -TaskName 'ControlPlane').State.ToString()
        if ($state -eq 'Running') { break }
        Start-Sleep -Milliseconds 500
      }
    }
  }
}

$json = $result | ConvertTo-Json -Depth 12
$directory = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Force -Path $directory | Out-Null
[IO.File]::WriteAllText($OutputPath, $json + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
$hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($OutputPath + '.sha256', $hash + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
$json

if ($result.status -ne 'PASS') {
  exit 1
}
