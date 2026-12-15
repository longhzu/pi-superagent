param(
  [Parameter(Mandatory=$true)][string]$NodePath,
  [Parameter(Mandatory=$true)][string]$RunnerPath,
  [Parameter(Mandatory=$true)][string]$RequestPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'job-common.ps1')
# Node writes these records as UTF-8 without BOM; PS 5.1 Get-Content would
# otherwise decode them with the ANSI code page and corrupt CJK content.
$request = Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$job = [IntPtr]::Zero
$timedOut = $false
try {
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $NodePath
  $start.Arguments = '"' + $RunnerPath.Replace('"', '\"') + '" "' + $RequestPath.Replace('"', '\"') + '"'
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Failed to start low-privilege verification runner.' }
  $job = New-SuperAgentJob
  if (-not [SuperAgentJob]::AssignProcessToJobObject($job, $process.Handle)) { throw 'AssignProcessToJobObject failed for verification.' }
  $timeoutMs = [Math]::Min([Math]::Max([int]$request.timeoutMs, 1000), 300000)
  if (-not $process.WaitForExit($timeoutMs)) { $timedOut = $true }
} finally {
  if ($job -ne [IntPtr]::Zero) { Stop-SuperAgentJob $job }
  if ($process) { $process.Dispose() }
}

if (Test-Path -LiteralPath $request.responsePath) {
  $result = Get-Content -LiteralPath $request.responsePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $json = [ordered]@{ exitCode = $result.exitCode; output = [string]$result.output; endedAt = $result.endedAt; timedOut = $timedOut } | ConvertTo-Json -Compress
} else {
  $json = [ordered]@{ exitCode = $(if ($timedOut) { 124 } else { $null }); output = $(if ($timedOut) { 'Verification timed out; Job Object terminated.' } else { 'Verification produced no result record.' }); endedAt = (Get-Date).ToString('o'); timedOut = $timedOut } | ConvertTo-Json -Compress
}
# Emit UTF-8 bytes on the raw stdout stream so the engine's UTF-8 reader gets
# the exact payload regardless of the console output code page.
$responseBytes = [Text.Encoding]::UTF8.GetBytes($json + "`n")
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($responseBytes, 0, $responseBytes.Length)
$stdout.Flush()
