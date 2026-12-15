param(
  [Parameter(Mandatory=$true)][string]$NodePath,
  [Parameter(Mandatory=$true)][string]$CliPath,
  [Parameter(Mandatory=$true)][string]$Workspace,
  [Parameter(Mandatory=$true)][string]$ArgumentJson
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'job-common.ps1')

function Quote-WindowsArg([string]$Value) {
  if ($Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\+)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + ($escaped -replace '"', '\"') + '"'
}

$job = [IntPtr]::Zero
try {
  $arguments = @((Quote-WindowsArg $CliPath))
  foreach ($argument in (ConvertFrom-Json $ArgumentJson)) { $arguments += Quote-WindowsArg ([string]$argument) }
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $NodePath
  $start.Arguments = $arguments -join ' '
  $start.WorkingDirectory = $Workspace
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Failed to start pinned Pi RPC.' }
  $job = New-SuperAgentJob
  if (-not [SuperAgentJob]::AssignProcessToJobObject($job, $process.Handle)) { throw 'AssignProcessToJobObject failed for Pi RPC.' }

  $standardInput = [Console]::OpenStandardInput()
  $standardOutput = [Console]::OpenStandardOutput()
  $standardError = [Console]::OpenStandardError()
  $outputTask = $process.StandardOutput.BaseStream.CopyToAsync($standardOutput)
  $errorTask = $process.StandardError.BaseStream.CopyToAsync($standardError)
  $inputBuffer = [byte[]]::new(65536)
  $readTask = $standardInput.ReadAsync($inputBuffer, 0, $inputBuffer.Length)
  while (-not $process.HasExited) {
    if (-not $readTask.Wait(100)) { continue }
    $read = $readTask.Result
    if ($read -eq 0) {
      $process.StandardInput.Close()
      break
    }
    $process.StandardInput.BaseStream.Write($inputBuffer, 0, $read)
    $process.StandardInput.BaseStream.Flush()
    $readTask = $standardInput.ReadAsync($inputBuffer, 0, $inputBuffer.Length)
  }
  if (-not $process.HasExited) { Stop-SuperAgentJob $job; $job = [IntPtr]::Zero }
  $process.WaitForExit()
  [void]$outputTask.Wait(5000)
  [void]$errorTask.Wait(5000)
} finally {
  if ($job -ne [IntPtr]::Zero) { Stop-SuperAgentJob $job }
  if ($process) { $process.Dispose() }
}
