param([string[]] $ApprovedHosts = @())
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts
$node = 'D:\CodexTools\node-v24.14.1-win-x64\node.exe'
$npm = 'D:\CodexTools\node-v24.14.1-win-x64\npm.cmd'
$git = 'D:\CodexTools\git\cmd\git.exe'
$tasks = @(Get-ScheduledTask -TaskPath '\PiSuperAgent\' -ErrorAction SilentlyContinue | ForEach-Object {
  [ordered]@{
    name = $_.TaskName
    state = [string]$_.State
    userId = $_.Principal.UserId
    actions = @($_.Actions | ForEach-Object { [ordered]@{ execute = $_.Execute; arguments = $_.Arguments } })
  }
})
$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in @(4317,4318) } | ForEach-Object {
  [ordered]@{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess }
})
$worker = Get-LocalUser -Name 'pi-worker' -ErrorAction Stop
[ordered]@{
  host = $env:COMPUTERNAME
  node = [ordered]@{ exists = Test-Path -LiteralPath $node; version = $(if (Test-Path -LiteralPath $node) { & $node --version } else { $null }) }
  npm = [ordered]@{ exists = Test-Path -LiteralPath $npm }
  git = [ordered]@{ exists = Test-Path -LiteralPath $git; version = $(if (Test-Path -LiteralPath $git) { & $git --version } else { $null }) }
  pi = Test-Path -LiteralPath 'C:\PiSuperAgent\runtime\pi-1.5.2\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js'
  administratorCredentialPresent = Test-Path -LiteralPath 'C:\PiSuperAgent\control\agent\auth.json'
  worker = [ordered]@{ sid = $worker.SID.Value; enabled = $worker.Enabled }
  tasks = $tasks
  listeners = $listeners
  appExists = Test-Path -LiteralPath 'C:\PiSuperAgent\app'
} | ConvertTo-Json -Depth 7
