param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('Route', 'Approve', 'ApproveReadAction', 'Wait', 'Status')]
  [string]$Phase,
  [ValidatePattern('^[a-z0-9][a-z0-9-]{0,40}$')]
  [string]$RunId = 'deepseek-20261119',
  [string[]] $ApprovedHosts = $null
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator privileges are required.' }

$root = 'C:\PiSuperAgent'
$base = 'http://127.0.0.1:4317'
$projectId = "demo-hello-$RunId"
$repository = "$root\projects\$projectId"
$acceptanceDir = "$root\data\acceptance"
$statePath = "$acceptanceDir\demo-e2e-state-$RunId.json"
$resultPath = "$acceptanceDir\demo-e2e-result-$RunId.json"
$git = 'D:\CodexTools\git\cmd\git.exe'
$script:panelSession = $null
$script:csrf = $null

function Save-Json([string]$Path, $Value) {
  New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
  [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
}

function Connect-Panel {
  $secret = [IO.File]::ReadAllText("$root\control\panel\bootstrap.secret").Trim()
  try {
    $login = Invoke-RestMethod -Method Post -Uri "$base/api/auth/login" -SessionVariable panelSession `
      -Headers @{ Origin = $base } -ContentType 'application/json' -Body (@{ secret = $secret } | ConvertTo-Json -Compress) -TimeoutSec 30
    $script:panelSession = $panelSession
    $script:csrf = $login.csrf
  } finally {
    $secret = $null
  }
}

function Invoke-Api([string]$Method, [string]$Path, $Body = $null) {
  $headers = @{}
  if ($Method -notin @('GET', 'HEAD', 'OPTIONS')) {
    $headers.Origin = $base
    $headers.'x-csrf-token' = $script:csrf
    $headers.'x-superagent-protocol' = '0.2'
  }
  $parameters = @{
    Method = $Method
    Uri = "$base$Path"
    WebSession = $script:panelSession
    Headers = $headers
    TimeoutSec = 30
  }
  if ($null -ne $Body) {
    $parameters.ContentType = 'application/json'
    $parameters.Body = $Body | ConvertTo-Json -Depth 30 -Compress
  }
  return Invoke-RestMethod @parameters
}

function Disconnect-Panel {
  if ($script:panelSession -and $script:csrf) {
    try { Invoke-Api -Method Post -Path '/api/auth/logout' -Body @{} | Out-Null } catch { }
  }
  $script:csrf = $null
  $script:panelSession = $null
}

function Get-Detail([string]$TicketId) {
  return Invoke-Api -Method Get -Path "/api/tasks/$TicketId"
}

function Assert-GitSuccess {
  if ($LASTEXITCODE -ne 0) { throw "Git command failed with exit code $LASTEXITCODE" }
}

try {
  Connect-Panel
  if ($Phase -eq 'Route') {
    if (Test-Path -LiteralPath $statePath) { throw 'The demo E2E has already been routed.' }
    if (Test-Path -LiteralPath $repository) { throw "Demo repository already exists: $repository" }
    New-Item -ItemType Directory -Path "$repository\src", "$repository\scripts" -Force | Out-Null
    [IO.File]::WriteAllText("$repository\src\message.txt", "pending`n", [Text.UTF8Encoding]::new($false))
    $verify = @'
const fs = require("node:fs");
const path = require("node:path");
const actual = fs.readFileSync(path.join(__dirname, "..", "src", "message.txt"), "utf8").trim();
if (actual !== "hello-superagent") {
  console.error(JSON.stringify({ check: "verify-message", status: "FAIL", actual }));
  process.exit(1);
}
console.log(JSON.stringify({ check: "verify-message", status: "PASS", actual }));
'@
    [IO.File]::WriteAllText("$repository\scripts\verify.js", "$verify`n", [Text.UTF8Encoding]::new($false))
    & $git init --initial-branch=main $repository | Out-Null
    Assert-GitSuccess
    & $git -C $repository config user.name 'SuperAgent Acceptance'
    Assert-GitSuccess
    & $git -C $repository config user.email 'superagent-acceptance@localhost'
    Assert-GitSuccess
    & $git -C $repository config core.hooksPath NUL
    Assert-GitSuccess
    & $git -C $repository add -- src/message.txt scripts/verify.js
    Assert-GitSuccess
    & $git -C $repository commit --no-verify -m 'Initial isolated acceptance fixture' | Out-Null
    Assert-GitSuccess
    $baseCommit = (& $git -C $repository rev-parse HEAD).Trim()
    Assert-GitSuccess

    $registration = Invoke-Api -Method Post -Path '/api/settings/projects' -Body @{
      id = $projectId
      name = 'Isolated SuperAgent Hello Acceptance'
      sourcePath = $repository
      policyVersion = 'demo-v1'
      allowedRoots = @('src')
      commands = @(@{
        id = 'verify-message'
        label = 'Verify the exact delivered message'
        executable = 'D:\CodexTools\node-v24.14.1-win-x64\node.exe'
        args = @('scripts/verify.js')
        timeoutMs = 30000
      })
      activeMinutes = 20
      repairRounds = 2
      tokenLimit = 200000
    }
    $submitted = Invoke-Api -Method Post -Path '/api/tasks' -Body @{
      projectId = $projectId
      requestText = 'Edit only src/message.txt so its entire trimmed content is exactly hello-superagent. Do not edit scripts/verify.js. Run the registered verify-message command. Do not commit, push, deploy, access credentials, or access any production system.'
    }
    $ticketId = $submitted.ticket.id
    Save-Json -Path $statePath -Value @{
      schemaVersion = '0.1'
      host = $env:COMPUTERNAME
      runId = $RunId
      project = $registration.project
      ticketId = $ticketId
      baseCommit = $baseCommit
      expectedContent = 'hello-superagent'
      routedAt = (Get-Date).ToString('o')
    }
    $deadline = (Get-Date).AddMinutes(5)
    do {
      Start-Sleep -Seconds 2
      $detail = Get-Detail -TicketId $ticketId
      if ($detail.ticket.state -eq 'NEEDS_CLARIFICATION') { throw 'Router requested clarification for an intentionally unambiguous fixture.' }
      if ($detail.ticket.state -in @('FAILED', 'CANCELLED')) { throw "Router failed: $($detail.ticket.failureReason)" }
    } until ($detail.ticket.state -eq 'AWAITING_CONFIRMATION' -or (Get-Date) -ge $deadline)
    if ($detail.ticket.state -ne 'AWAITING_CONFIRMATION') { throw "Router did not finish before the deadline; state=$($detail.ticket.state)" }
    [ordered]@{
      phase = 'ROUTE_COMPLETED'
      ticketId = $ticketId
      baseCommit = $baseCommit
      proposal = $detail.ticket.proposal
      usage = $detail.usageRecords
    } | ConvertTo-Json -Depth 20
    return
  }

  if (-not (Test-Path -LiteralPath $statePath)) { throw 'Route must complete before this phase.' }
  $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $ticketId = $state.ticketId
  if ($Phase -eq 'Approve') {
    $detail = Get-Detail -TicketId $ticketId
    if ($detail.ticket.state -ne 'AWAITING_CONFIRMATION') { throw "Ticket is not awaiting confirmation: $($detail.ticket.state)" }
    $proposal = $detail.ticket.proposal
    if (@($proposal.ambiguities).Count -ne 0) { throw 'Proposal still has ambiguities.' }
    if (@($proposal.commandIds).Count -ne 1 -or $proposal.commandIds[0] -ne 'verify-message') { throw 'Proposal did not select exactly verify-message.' }
    if (@($proposal.allowedRoots).Count -ne 1 -or $proposal.allowedRoots[0] -ne 'src') { throw 'Proposal did not select exactly the src root.' }
    $approved = Invoke-Api -Method Post -Path "/api/tasks/$ticketId/approve" -Body $proposal
    $state | Add-Member -NotePropertyName approvedAt -NotePropertyValue (Get-Date).ToString('o') -Force
    $state | Add-Member -NotePropertyName approvalHash -NotePropertyValue $approved.ticket.approvalHash -Force
    Save-Json -Path $statePath -Value $state
    [ordered]@{ phase = 'APPROVAL_COMPLETED'; ticket = $approved.ticket } | ConvertTo-Json -Depth 20
    return
  }

  if ($Phase -eq 'ApproveReadAction') {
    $detail = Get-Detail -TicketId $ticketId
    $actions = @($detail.pendingActions | Where-Object { $_.state -eq 'PENDING' })
    if ($actions.Count -ne 1) { throw "Expected exactly one PendingAction, found $($actions.Count)." }
    $action = $actions[0]
    $expectedSummary = "cd `"C:/PiSuperAgent/work/$ticketId/workspace`" && ls -la && echo `"--- message ---`" && cat -A src/message.txt"
    if ($action.toolName -ne 'bash' -or $action.summary -ne $expectedSummary) { throw "PendingAction differs from the reviewed read-only fixture command: $($action.summary)" }
    $answered = Invoke-Api -Method Post -Path "/api/pending-actions/$($action.id)" -Body @{ decision = 'APPROVED' }
    [ordered]@{ phase = 'READ_ACTION_APPROVED'; action = $answered.action } | ConvertTo-Json -Depth 20
    return
  }

  $detail = Get-Detail -TicketId $ticketId
  if ($Phase -eq 'Wait') {
    $deadline = (Get-Date).AddMinutes(20)
    while ($detail.ticket.state -notin @('DELIVERED', 'PARTIAL', 'FAILED', 'CANCELLED', 'BUDGET_EXHAUSTED', 'BUDGET_UNMETERED', 'INTERRUPTED') -and (Get-Date) -lt $deadline) {
      if ($detail.ticket.state -eq 'WAITING_USER') { throw 'Worker requested an unexpected PendingAction; explicit review is required.' }
      Start-Sleep -Seconds 3
      $detail = Get-Detail -TicketId $ticketId
    }
  }
  $finalContent = $null
  $finalPath = "$root\control\final\$ticketId\src\message.txt"
  if (Test-Path -LiteralPath $finalPath) { $finalContent = [IO.File]::ReadAllText($finalPath).Trim() }
  $result = [ordered]@{
    schemaVersion = '0.1'
    collectedAt = (Get-Date).ToString('o')
    host = $env:COMPUTERNAME
    runId = $RunId
    phase = $Phase
    ticketId = $ticketId
    baseCommit = $state.baseCommit
    approvalHash = $state.approvalHash
    finalContent = $finalContent
    # Self-binding expectation: the A39 gate reads this instead of pinning one run's
    # fixture string, so the assertion checks the delivery rather than the constant.
    expectedContent = $state.expectedContent
    detail = $detail
  }
  Save-Json -Path $resultPath -Value $result
  $result | ConvertTo-Json -Depth 30
} finally {
  Disconnect-Panel
}
