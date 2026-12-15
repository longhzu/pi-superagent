# Shared host fence for the deployment drivers. Re-anchored rather than loosened: the guards were
# single hardcoded names, so an identical run on a renamed or rebuilt target could never start.
# Defaults preserve today's behaviour, an operator approves hosts explicitly through -ApprovedHosts
# or PI_SUPERAGENT_TARGET_HOSTS, and an empty approved list is a hard failure.
#
# "Supplied" and "empty" are different things, and conflating them was a real defect found on 2026-11-29 while
# updating the default host name: PowerShell evaluates @() and @('') as falsy, so a caller that explicitly
# passed an empty approved list fell straight through to the built-in default instead of being refused. The
# comment above promised a hard failure that the code did not deliver. $null now means "the caller said nothing"
# and any non-null array means "the caller spoke", in which case nothing usable inside it is an error rather
# than a silent fallback. The same reasoning is why the drivers' own parameters default to $null.

function Get-SuperAgentApprovedHosts {
  param([string[]] $ApprovedHosts = $null)

  $candidates = if ($null -ne $ApprovedHosts) {
    $ApprovedHosts
  } elseif ($env:PI_SUPERAGENT_TARGET_HOSTS) {
    $env:PI_SUPERAGENT_TARGET_HOSTS -split ','
  } else {
    # CORRECTED 2026-11-29. A previous version of this file pointed the default at WORKSTATION-NODE on the
    # belief that the acceptance target had been renamed. That belief was false, and the operator proved it on site:
    # acceptance-node-01 (Tailscale 100.64.0.56) is the acceptance target, while WORKSTATION-NODE
    # (mesh 10.20.30.11) is only the Windows workstation this session runs on. They are different machines.
    # Acting on the wrong identity installed onto the workstation, which is why the original literal is right
    # and is restored here.
    #
    # The fence must therefore refuse the machine it happens to be running on unless an operator approves it.
    # That refusal is the point of the gate, not an obstacle in it. Identity is decided by mesh address plus
    # hardware fingerprint, never by a display name and never by "which host is this shell on".
    @('ACCEPTANCE-NODE-01')
  }

  $normalized = @($candidates |
    ForEach-Object { if ($null -ne $_) { $_.Trim().ToLowerInvariant() } } |
    Where-Object { $_ -and $_ -ne 'unknown' } |
    Select-Object -Unique)

  if ($normalized.Count -eq 0) {
    throw 'A target host must be approved through -ApprovedHosts or PI_SUPERAGENT_TARGET_HOSTS.'
  }
  return $normalized
}

function Get-SuperAgentCurrentHost {
  # $env:COMPUTERNAME is not guaranteed: a service, a scheduled task or a stripped shell can start
  # without it, which on 2026-11-26 made the fence read an empty hostname and refuse its own machine.
  # MachineName is the authoritative Windows value, so the resolution order is environment, then the
  # runtime, then POSIX equivalents, and an undeterminable host is reported as such rather than being
  # silently treated as just another unapproved name.
  $candidates = @($env:COMPUTERNAME, $env:NODENAME, $env:HOSTNAME)
  foreach ($candidate in $candidates) {
    if ($candidate) { return ([string]$candidate).Trim().ToLowerInvariant() }
  }
  try {
    $machine = [System.Environment]::MachineName
    if ($machine) { return ([string]$machine).Trim().ToLowerInvariant() }
  } catch { }
  foreach ($command in @('hostname.exe', 'hostname')) {
    try {
      $value = & $command 2>$null
      if ($LASTEXITCODE -eq 0 -and $value) { return ([string]$value).Trim().ToLowerInvariant() }
    } catch { }
  }
  return ''
}

function Assert-SuperAgentApprovedHost {
  param([string[]] $ApprovedHosts = $null)

  $approved = @(Get-SuperAgentApprovedHosts -ApprovedHosts $ApprovedHosts)
  $current = Get-SuperAgentCurrentHost
  if (-not $current) {
    throw 'The current host name cannot be determined; refusing to assume it is approved.'
  }
  if ($current -notin $approved) {
    throw "Host $current is not in the approved host list ($($approved -join ', '))"
  }
}

function Get-SuperAgentWorkerSid {
  # Same fence shape as the host list, for the value that blocked it. A local account SID is derived from the
  # machine SID, so the literal that served the origin host cannot match any other machine, and every driver
  # that compared against it aborted on a fresh target. Resolution order is explicit parameter, then the probe
  # variable, then the runtime variable, then the origin default, so today's behaviour is preserved until an
  # operator says otherwise. The format is validated rather than trusted: an empty or malformed value fails
  # loudly instead of becoming a comparison that can never be true.
  param([string] $WorkerSid = '')

  # The array must be re-wrapped after the filter. PowerShell collapses a one-element pipeline output to a
  # scalar string, and indexing a string yields a character: this resolver was observed returning 'S' for the
  # SID, which then failed its own format check and would have broken every driver that calls it.
  $candidates = @( @(
    $WorkerSid,
    $env:PI_SUPERAGENT_EXPECTED_WORKER_SID,
    $env:PI_SUPERAGENT_WORKER_SID,
    'S-1-5-21-1000000000-2000000000-3000000000-1004'
  ) | Where-Object { $_ } )
  if ($candidates.Count -eq 0) {
    throw 'A pi-worker SID must be supplied through -WorkerSid, PI_SUPERAGENT_EXPECTED_WORKER_SID or PI_SUPERAGENT_WORKER_SID.'
  }
  $value = ([string]$candidates[0]).Trim().ToUpperInvariant()
  if ($value -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') {
    throw "The pi-worker SID '$value' is not a well-formed machine-local account SID."
  }
  return $value
}


function Get-SuperAgentWorkerTaskPassword {
  # Reads a task credential from a file the operator placed and returns it for Register-ScheduledTask. The
  # value is never written to a log, file or artifact by any caller, nothing here copies the file, and this
  # function never rotates a password and never falls back to a generated one. A caller that cannot read it
  # must fail loudly: silently generating a new password would strand the legacy task that shares the account.
  #
  # Implementation note measured on 2026-11-30: the obvious route is ConvertTo-SecureString, but in a fresh
  # non-interactive host the Microsoft.PowerShell.Security module can fail to load, and the cmdlet then exists
  # yet throws. The DPAPI primitive underneath it, ProtectedData, loads from System.Security and works. The
  # credential was written by ConvertFrom-SecureString, which is base64 of a DPAPI blob holding UTF-16 text
  # with a trailing NUL, so that is what is unwrapped here.
  param([string]$Path)

  if (-not $Path) { throw 'No worker password file was supplied.' }
  if (-not (Test-Path -LiteralPath $Path)) { throw "Worker password file is missing: $Path" }
  $text = ([IO.File]::ReadAllText($Path)).Trim()
  if (-not $text) { throw "Worker password file is empty: $Path" }
  if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { Add-Type -AssemblyName System.Security }
  $blob = $null
  # Base64 is often wrapped at 76 characters, and ConvertTo-SecureString's own output has been seen both
  # wrapped and single-line. Whitespace is stripped for the decode attempt only; a literal password keeps its
  # own characters, because the value returned on the non-DPAPI path is $text, not this.
  $candidate = $text -replace '\s', ''
  try { $blob = [Convert]::FromBase64String($candidate) } catch { $blob = $null }
  # Two headers are accepted because both are DPAPI. 01 00 00 00 0D 03 00 00 is what CryptProtectData writes
  # and what ConvertFrom-SecureString surfaces; 01 00 00 00 D0 8C 9D DF is the .NET ProtectedData provider
  # GUID prefix, measured on 2026-11-30 when a blob produced by the .NET call was rejected by a check that
  # only knew the first form and then fell through to being returned as if it were the literal password.
  # Deciding on shape rather than on whether a try/catch fired matters: a file that IS a protected blob but
  # cannot be unwrapped here (wrong user, corrupt bytes) must fail loudly, not pass base64 through as a
  # password, which would produce a refused registration with nothing to explain it.
  $looksDpapi = $null -ne $blob -and $blob.Length -gt 20 -and $blob[0] -eq 1 -and $blob[1] -eq 0 -and $blob[2] -eq 0 -and $blob[3] -eq 0 -and (
    ($blob[4] -eq 13 -and $blob[5] -eq 3) -or ($blob[4] -eq 208 -and $blob[5] -eq 140 -and $blob[6] -eq 157 -and $blob[7] -eq 223)
  )
  if ($looksDpapi) {
    $plain = $null
    try {
      $plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      $value = [Text.Encoding]::Unicode.GetString($plain).TrimEnd([char]0)
      if (-not $value) { throw 'unwrapped to nothing' }
      return $value
    } catch {
      throw 'Worker password file is a DPAPI blob that this account cannot unwrap; the credential is unusable here.'
    } finally {
      if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
    }
  }
  return $text
}
