param(
  [Parameter(Mandatory=$true)][string]$NodePath,
  [Parameter(Mandatory=$true)][string]$ServicePath,
  [Parameter(Mandatory=$true)][string]$WorkerHome,
  [string]$PipeName = 'pi-superagent-worker'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$security = [IO.Pipes.PipeSecurity]::new()
$security.SetAccessRuleProtection($true, $false)
foreach ($sidText in @('S-1-5-32-544', 'S-1-5-18')) {
  $sid = [Security.Principal.SecurityIdentifier]$sidText
  $security.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, [IO.Pipes.PipeAccessRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
}
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $NodePath
$start.Arguments = '"' + $ServicePath.Replace('"', '\"') + '"'
$start.WorkingDirectory = $WorkerHome
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.EnvironmentVariables['PI_SUPERAGENT_WORKER_HOME'] = $WorkerHome
$service = [Diagnostics.Process]::Start($start)

function Read-Exact([IO.Pipes.NamedPipeServerStream]$Stream, [int]$Count) {
  $buffer = [byte[]]::new($Count)
  $offset = 0
  while ($offset -lt $Count) {
    $read = $Stream.Read($buffer, $offset, $Count - $offset)
    if ($read -eq 0) { throw 'Pipe client disconnected.' }
    $offset += $read
  }
  return $buffer
}

# Byte-level line transport: the node service speaks UTF-8, while redirected
# StandardInput/StandardOutput strings would be transcoded through the console
# code page (GBK on zh-CN), corrupting CJK payloads and even JSON framing.
function Read-ServiceLine([Diagnostics.Process]$Service) {
  $stream = $Service.StandardOutput.BaseStream
  $buffer = [IO.MemoryStream]::new()
  $sawNewline = $false
  while ($true) {
    $byte = $stream.ReadByte()
    if ($byte -lt 0) { break }
    if ($byte -eq 10) { $sawNewline = $true; break }
    $buffer.WriteByte([byte]$byte)
  }
  if (-not $sawNewline -and $buffer.Length -eq 0) { return $null }
  return [Text.Encoding]::UTF8.GetString($buffer.ToArray()).TrimEnd("`r")
}

try {
  while (-not $service.HasExited) {
    $server = [IO.Pipes.NamedPipeServerStream]::new($PipeName, [IO.Pipes.PipeDirection]::InOut, 1, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::None, 65536, 65536, $security)
    $forwarded = $false
    try {
      $server.WaitForConnection()
      $lengthBytes = Read-Exact $server 4
      if ([BitConverter]::IsLittleEndian) { [Array]::Reverse($lengthBytes) }
      $length = [BitConverter]::ToUInt32($lengthBytes, 0)
      if ($length -lt 1 -or $length -gt 2097152) { throw 'Invalid request frame length.' }
      $payload = Read-Exact $server $length
      $line = [Text.Encoding]::UTF8.GetString($payload)
      $requestBytes = [Text.Encoding]::UTF8.GetBytes($line + "`n")
      $service.StandardInput.BaseStream.Write($requestBytes, 0, $requestBytes.Length)
      $service.StandardInput.BaseStream.Flush()
      $forwarded = $true
      $responseLine = Read-ServiceLine $service
      if ($null -eq $responseLine) { throw 'Worker service exited without a response.' }
      $forwarded = $false
      $response = [Text.Encoding]::UTF8.GetBytes($responseLine)
      $responseLength = [BitConverter]::GetBytes([uint32]$response.Length)
      if ([BitConverter]::IsLittleEndian) { [Array]::Reverse($responseLength) }
      $server.Write($responseLength, 0, 4)
      $server.Write($response, 0, $response.Length)
      $server.Flush()
    } catch {
      # A timed-out/disconnected client must not kill the host. The service is
      # still alive and processes requests sequentially, so drain the in-flight
      # response before serving the next connection to keep framing aligned.
      if ($service.HasExited) { throw }
      if ($forwarded) {
        $orphan = Read-ServiceLine $service
        if ($null -eq $orphan) { throw 'Worker service exited without a response.' }
      }
    } finally {
      $server.Dispose()
    }
  }
  throw "Worker service exited with code $($service.ExitCode)."
} finally {
  if (-not $service.HasExited) { $service.Kill() }
  $service.Dispose()
}
