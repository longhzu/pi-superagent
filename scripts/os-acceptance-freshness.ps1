function Invoke-OsProbeNativeJson {
  param(
    [Parameter(Mandatory)][string]$Node,
    [Parameter(Mandatory)][string[]]$Arguments
  )
  $id = [Guid]::NewGuid().ToString('N')
  $stdoutPath = Join-Path ([IO.Path]::GetTempPath()) ('os-probe-' + $id + '.stdout')
  $stderrPath = Join-Path ([IO.Path]::GetTempPath()) ('os-probe-' + $id + '.stderr')
  try {
    $quoteArgument = {
      param([string]$Value)
      $builder = [Text.StringBuilder]::new()
      [void]$builder.Append('"')
      $slashes = 0
      foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') { $slashes++; continue }
        if ($character -eq '"') {
          [void]$builder.Append('\' * (2 * $slashes + 1))
          [void]$builder.Append('"')
        } else {
          if ($slashes) { [void]$builder.Append('\' * $slashes) }
          [void]$builder.Append($character)
        }
        $slashes = 0
      }
      if ($slashes) { [void]$builder.Append('\' * (2 * $slashes)) }
      [void]$builder.Append('"')
      $builder.ToString()
    }
    $quoted = @($Arguments | ForEach-Object { & $quoteArgument ([string]$_) }) -join ' '
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Node
    $start.Arguments = $quoted
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    if (-not $process.Start()) { throw 'Unable to start native Node process.' }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    [IO.File]::WriteAllText($stdoutPath, $stdoutTask.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText($stderrPath, $stderrTask.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
    $exitCode = $process.ExitCode
    $process.Dispose()
    $stdout = if (Test-Path -LiteralPath $stdoutPath) { [IO.File]::ReadAllText($stdoutPath, [Text.Encoding]::UTF8) } else { '' }
    $stderr = if (Test-Path -LiteralPath $stderrPath) { [IO.File]::ReadAllText($stderrPath, [Text.Encoding]::UTF8) } else { '' }
    $value = $null
    $parseError = $null
    if ($exitCode -eq 0) {
      try { $value = $stdout | ConvertFrom-Json -ErrorAction Stop }
      catch { $parseError = $_.Exception.GetBaseException().Message }
    }
    [pscustomobject]@{ ExitCode = $exitCode; Stdout = $stdout; Stderr = $stderr; Value = $value; ParseError = $parseError }
  } finally {
    Remove-Item -LiteralPath $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
  }
}

function Get-OsProbeGrade {
  param(
    [Parameter(Mandatory)][bool]$Fresh,
    [AllowNull()][object]$Probe,
    [AllowNull()][Nullable[int]]$ExitCode,
    [Parameter(Mandatory)][bool]$AllGatesPass
  )
  if (-not $Fresh -or $null -eq $Probe) { return 'NOT_RUN' }
  if ($Probe.status -eq 'NOT_RUN') { return 'NOT_RUN' }
  if ($ExitCode -ne 0 -or -not $AllGatesPass) { return 'FAIL' }
  return 'PASS'
}
