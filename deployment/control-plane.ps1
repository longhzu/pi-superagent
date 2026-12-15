param(
  [string[]] $ApprovedHosts = $null,
  [string] $WorkerSid = '',
  [string] $NodePath = '',
  [string] $GitPath = '',
  # Mirrors workstation-deploy.ps1. The scheduled task passes these explicitly, so a second plane on the same
  # host starts its own root, ports and pipe instead of joining the first one. Defaults are the old literals.
  [string] $InstallRoot = 'C:\PiSuperAgent',
  [string] $TaskRoot = '\PiSuperAgent\',
  [int] $ControlPort = 4317,
  [int] $BrokerPort = 4318,
  [string] $WorkerPipe = 'pi-superagent-worker'
)
$ErrorActionPreference = 'Stop'
# Unknown -File parameters are collected into $args instead of failing (measured 2026-12-01), so a mistyped or
# unsupported switch here would leave the plane listening on a port nobody asked for. Refuse instead.
if (@($args).Count -gt 0) {
  throw "Unrecognised arguments to control-plane.ps1: $($args -join ' '). Refusing to start a plane on defaults the caller did not ask for."
}
. "$PSScriptRoot\target-host.ps1"
Assert-SuperAgentApprovedHost -ApprovedHosts $ApprovedHosts
$root = $InstallRoot
$env:PI_SUPERAGENT_HOME = $root
$env:PI_SUPERAGENT_PROJECTS = "$root\control\projects.yaml"
$env:PI_SUPERAGENT_WORKER_HOME = "$root\worker-home"
$env:PI_SUPERAGENT_WORKER_SID = Get-SuperAgentWorkerSid -WorkerSid $WorkerSid
$env:PI_SUPERAGENT_PORT = [string]$ControlPort
$env:PI_SUPERAGENT_BROKER_PORT = [string]$BrokerPort
# PowerShell does not treat a backslash as an escape character, so the pipe path is written exactly as the
# server expects to see it: \\.\pipe\<name>. config.ts rejects anything else, which is the fail-closed path.
$env:PI_SUPERAGENT_WORKER_PIPE = "\\.\pipe\$WorkerPipe"
# Toolchain paths were literals pointing at one machine's D: drive. They now fall back to whatever the shell
# already has, so the same script can start the plane on a target that installed its tools elsewhere, and an
# operator can pin them explicitly with -NodePath / -GitPath or the environment.
$env:PI_SUPERAGENT_NODE = if ($NodePath) { $NodePath } elseif ($env:PI_SUPERAGENT_NODE) { $env:PI_SUPERAGENT_NODE } else { (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
$env:PI_SUPERAGENT_GIT = if ($GitPath) { $GitPath } elseif ($env:PI_SUPERAGENT_GIT) { $env:PI_SUPERAGENT_GIT } else { (Get-Command git.exe -ErrorAction SilentlyContinue).Source }
if (-not $env:PI_SUPERAGENT_NODE) { throw 'No Node runtime resolved; pass -NodePath or set PI_SUPERAGENT_NODE.' }
if (-not $env:PI_SUPERAGENT_GIT) { throw 'No git executable resolved; pass -GitPath or set PI_SUPERAGENT_GIT.' }
$env:PI_SUPERAGENT_POWERSHELL = "$PSHOME\powershell.exe"
# This one line had survived the parameterization above and still named one machine's D: drive, so a target
# without that drive got a PATH pointing at tools that do not exist there while the resolved variables two
# lines above were correct. PATH is now derived from the same resolved tools.
$env:PATH = "$(Split-Path -Parent $env:PI_SUPERAGENT_NODE);$(Split-Path -Parent $env:PI_SUPERAGENT_GIT);C:\Windows\System32;C:\Windows"
Set-Location -LiteralPath "$root\app"
New-Item -ItemType Directory -Path "$root\data" -Force | Out-Null
& $env:PI_SUPERAGENT_NODE "$root\app\apps\server\dist\index.js"
exit $LASTEXITCODE
