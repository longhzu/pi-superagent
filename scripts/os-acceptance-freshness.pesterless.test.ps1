$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'os-acceptance-freshness.ps1')
$node = (Get-Command node.exe -ErrorAction Stop).Source
$warningJson = Invoke-OsProbeNativeJson -Node $node -Arguments @('-e', "process.stderr.write('(node) ExperimentalWarning: test warning' + String.fromCharCode(10)); process.stdout.write(JSON.stringify({status:'PASS'}))")
if ($warningJson.ExitCode -ne 0 -or $warningJson.Value.status -ne 'PASS' -or $warningJson.Stderr -notmatch 'ExperimentalWarning') { throw 'native stderr warning contaminated or prevented stdout JSON parsing' }
$failed = Invoke-OsProbeNativeJson -Node $node -Arguments @('-e', "process.stderr.write('warning' + String.fromCharCode(10)); process.stdout.write(JSON.stringify({status:'PASS'})); process.exitCode=7")
if ($failed.ExitCode -ne 7 -or $null -ne $failed.Value) { throw 'nonzero native exit incorrectly produced an accepted JSON value' }
$pass = [pscustomobject]@{ status = 'PASS' }
$fail = [pscustomobject]@{ status = 'FAIL' }
if ((Get-OsProbeGrade -Fresh $false -Probe $null -ExitCode $null -AllGatesPass $false) -ne 'NOT_RUN') { throw 'quarantined old PASS without new output must be NOT_RUN' }
if ((Get-OsProbeGrade -Fresh $true -Probe ([pscustomobject]@{ status = 'NOT_RUN' }) -ExitCode 0 -AllGatesPass $false) -ne 'NOT_RUN') { throw 'probe-produced NOT_RUN remains NOT_RUN' }
if ((Get-OsProbeGrade -Fresh $true -Probe $fail -ExitCode 0 -AllGatesPass $false) -ne 'FAIL') { throw 'fresh FAIL must remain FAIL' }
if ((Get-OsProbeGrade -Fresh $true -Probe $pass -ExitCode 0 -AllGatesPass $true) -ne 'PASS') { throw 'fresh complete PASS must pass' }
if ((Get-OsProbeGrade -Fresh $false -Probe $pass -ExitCode 0 -AllGatesPass $true) -ne 'NOT_RUN') { throw 'stale body/sidecar/hash must not pass' }
if ((Get-OsProbeGrade -Fresh $true -Probe $pass -ExitCode 7 -AllGatesPass $true) -ne 'FAIL') { throw 'nonzero exit must fail even with PASS body' }
Write-Output 'PowerShell native probe wrapper and driver grading: PASS'
