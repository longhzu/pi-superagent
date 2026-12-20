$d = 'C:\ProgramData\Microsoft\Crypto\RSA\MachineKeys'
$f = Get-ChildItem $d | Select-Object -First 1
try {
  $bytes = [IO.File]::ReadAllBytes($f.FullName)
  "machine-key read ok len=$($bytes.Length)"
} catch {
  "machine-key read FAIL: $($_.Exception.Message)"
}
# Try a fresh CurrentUser protect via .NET directly with a new entropy.
Add-Type -AssemblyName System.Security
$u = [Text.Encoding]::Unicode.GetBytes('y' + [char]0)
try {
  $b = [Security.Cryptography.ProtectedData]::Protect($u, $null, 'CurrentUser')
  "protect ok len=$($b.Length)"
} catch {
  "protect FAIL: $($_.Exception.Message)"
}
# List what DPAPI thinks: check the user keyset directory again.
$dir = "$env:APPDATA\Microsoft\Crypto\RSA\S-1-5-21-1142977468-2025548376-1190716657-500"
"dir exists: $(Test-Path $dir)"
"dir files: $((Get-ChildItem $dir -ErrorAction SilentlyContinue | Measure-Object).Count)"
