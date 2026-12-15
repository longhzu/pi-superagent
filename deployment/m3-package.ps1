# Build the deployment package for an isolated M3 plane from a frozen candidate.
# Usage: powershell -File deployment/m3-package.ps1 -Repo <path> -Stage <dir> -Zip <file>
# Writes the zip plus a .sha256 sidecar outside the repository, and refuses a dirty worktree so a package can
# never be attributed to a candidate that does not exist.

param(
  [Parameter(Mandatory = $true)][string] $Repo,
  [Parameter(Mandatory = $true)][string] $Stage,
  [Parameter(Mandatory = $true)][string] $Zip
)
$ErrorActionPreference = 'Stop'
# PS 5.1 does not load the zip assembly by default, and [IO.Compression.ZipFile] is how the package is verified
# without trusting Compress-Archive's own report.
Add-Type -AssemblyName System.IO.Compression.FileSystem
# This is the replacement for a .cmd version of the same job. That version deleted seven tracked files at the
# repository root: a batch file is read in the OEM codepage, the workspace path contains Chinese characters,
# and the quote around a %ZIP% expansion was swallowed, so del /q ran against the working directory instead of
# a named file. Nothing here goes near cmd, and every destructive step names a path built from parameters.
if (-not (Test-Path -LiteralPath $Repo)) { throw "Repository not found: $Repo" }
if (Test-Path -LiteralPath $Stage) { Remove-Item -LiteralPath $Stage -Recurse -Force }
New-Item -ItemType Directory -Path $Stage -Force | Out-Null
if (Test-Path -LiteralPath $Zip) { Remove-Item -LiteralPath $Zip -Force }

Push-Location -LiteralPath $Repo
try {
  $head = (git rev-parse HEAD).Trim()
  $tree = (git rev-parse 'HEAD^{tree}').Trim()
  $dirty = @(git status --porcelain).Count
  if ($dirty -ne 0) { throw "Refusing to package a dirty worktree ($dirty entries). Commit or stash-free freeze first." }

  # git writes the zip itself; no shell pipe, no tar, no codepage involvement.
  $srcZip = Join-Path $Stage 'tracked.zip'
  & git archive --format=zip -o $srcZip HEAD
  if ($LASTEXITCODE -ne 0) { throw "git archive failed with $LASTEXITCODE" }
  Expand-Archive -LiteralPath $srcZip -DestinationPath $Stage -Force
  Remove-Item -LiteralPath $srcZip -Force

  # dist/ is gitignored, so the build output is copied in explicitly. Without it the deployed plane has no
  # apps/server/dist/index.js and the scheduled task fails to start, which is how a "successful" install
  # previously produced nothing running.
  foreach ($relative in @('apps\server\dist', 'apps\worker-agent\dist', 'packages\contracts\dist')) {
    $from = Join-Path $Repo $relative
    if (-not (Test-Path -LiteralPath $from)) { throw "Build output missing: $from. Run npm run build first." }
    $to = Join-Path $Stage $relative
    if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }
    Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
  }

  # Compress-Archive on PowerShell 5.1 writes entry names with backslashes, which Expand-Archive on the target
  # and every non-Windows reader mis-handles; a member check against the archive caught it. CreateFromDirectory
  # is the .NET zip writer and uses the portable forward-slash form.
  [IO.Compression.ZipFile]::CreateFromDirectory($Stage, $Zip, [IO.Compression.CompressionLevel]::Optimal, $false)

  $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
  try {
    $names = @($archive.Entries | ForEach-Object { $_.FullName })
    $required = @(
      'package.json', 'package-lock.json',
      'apps/server/dist/index.js', 'apps/worker-agent/dist/agent-service.js',
      'apps/server/dist/source/github-installation-token.js',
      'deployment/workstation-deploy.ps1', 'deployment/control-plane.ps1',
      'deployment/workstation-os-acceptance.ps1', 'deployment/worker-models.json',
      'scripts/m3-run-with-token.mjs', 'packages/contracts/dist/index.js'
    )
    $absent = @()
    foreach ($want in $required) {
      # -endwith is not a PowerShell operator; the archive may root entries at "./", so a suffix match on the
      # requested member is what is meant here.
      $normalised = $names | ForEach-Object { $_ -replace '\\', '/' }
      $hit = @($normalised | Where-Object { $_ -eq $want -or $_ -like ("*/" + $want) -or $_ -like ("./" + $want) }).Count -gt 0
      if (-not $hit) { $absent += $want }
    }
  } finally { $archive.Dispose() }
  if ($absent.Count) { throw "Package is missing required members: $($absent -join ', ')" }

  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash.ToLowerInvariant()
  $bytes = (Get-Item -LiteralPath $Zip).Length
  Write-Output ("CANDIDATE=" + $head)
  Write-Output ("TREE=" + $tree)
  Write-Output ("DIRTY=" + $dirty)
  Write-Output ("ZIP_BYTES=" + $bytes)
  Write-Output ("ZIP_SHA256=" + $hash)
  Write-Output ("ZIP_MEMBERS=" + $names.Count)
  # The digest is written next to the package, outside the repository, so a later run can prove which candidate
  # was installed without trusting the target's filesystem.
  [IO.File]::WriteAllText("$Zip.sha256", "$hash`n", [Text.UTF8Encoding]::new($false))
} finally {
  Pop-Location
}
