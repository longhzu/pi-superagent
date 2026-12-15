param(
  [string]$OutputPath = ""
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$artifacts = [IO.Path]::GetFullPath((Join-Path $root 'artifacts'))
if (-not $OutputPath) { $OutputPath = Join-Path $artifacts 'pi-superagent-mvp-workstation.zip' }
$output = [IO.Path]::GetFullPath($OutputPath)
$artifactPrefix = $artifacts.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if (-not $output.StartsWith($artifactPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw "Package output must stay under $artifacts"
}
$stage = [IO.Path]::GetFullPath((Join-Path $artifacts '.package-stage'))
if (-not $stage.StartsWith($artifactPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Package stage escaped the artifacts directory.'
}

function Copy-PackageFile {
  param([string]$RelativePath)
  $source = Join-Path $root $RelativePath
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Package input is missing: $RelativePath" }
  $destination = Join-Path $stage $RelativePath
  New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
  Copy-Item -LiteralPath $source -Destination $destination -Force
}

function Copy-PackageTree {
  param([string]$RelativePath)
  $source = Join-Path $root $RelativePath
  if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Package input directory is missing: $RelativePath" }
  $destination = Join-Path $stage $RelativePath
  New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
  Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
}

New-Item -ItemType Directory -Path $artifacts -Force | Out-Null
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null

try {
  foreach ($file in @(
    'package.json',
    'package-lock.json',
    'README.md',
    'tsconfig.base.json',
    'apps/server/package.json',
    'apps/server/tsconfig.json',
    'apps/server/tsconfig.build.json',
    'apps/web/package.json',
    'apps/web/tsconfig.json',
    'apps/web/vite.config.ts',
    'apps/worker-agent/package.json',
    'apps/worker-agent/tsconfig.json',
    'apps/worker-agent/tsconfig.build.json',
    'packages/contracts/package.json',
    'packages/contracts/tsconfig.json'
  )) {
    Copy-PackageFile $file
  }
  foreach ($directory in @(
    'apps/server/dist',
    'apps/web/dist',
    'apps/worker-agent/dist',
    'apps/worker-agent/scripts',
    'packages/contracts/dist',
    'config',
    'deployment',
    'scripts'
  )) {
    Copy-PackageTree $directory
  }

  foreach ($retired in @(
    (Join-Path $stage 'artifacts'),
    (Join-Path $stage 'node_modules'),
    (Join-Path $stage '.package-stage')
  )) {
    if (Test-Path -LiteralPath $retired) { Remove-Item -LiteralPath $retired -Recurse -Force }
  }

  foreach ($path in @($output, "$output.sha256", "$output.manifest.json")) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
  }
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $output -CompressionLevel Optimal -Force
  $stream = [IO.File]::OpenRead($output)
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
    $stream.Dispose()
  }
  [IO.File]::WriteAllText("$output.sha256", "$hash`n", [Text.UTF8Encoding]::new($false))
  $entries = @(Get-ChildItem -LiteralPath $stage -Recurse -File)
  $manifest = [ordered]@{
    schemaVersion = 1
    generatedAt = (Get-Date).ToString('o')
    package = [IO.Path]::GetFileName($output)
    sha256 = $hash
    fileCount = $entries.Count
    uncompressedBytes = [long](($entries | Measure-Object -Property Length -Sum).Sum)
    packageBytes = (Get-Item -LiteralPath $output).Length
  }
  [IO.File]::WriteAllText("$output.manifest.json", ($manifest | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
  $manifest | ConvertTo-Json -Depth 4
} finally {
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
