Add-Type -AssemblyName System.Security
$u = [Text.Encoding]::Unicode.GetBytes('x' + [char]0)
try {
  $b = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($u, $null, 'CurrentUser'))
  "OK len=$($b.Length)"
} catch {
  "FAIL: $($_.Exception.Message)"
}
