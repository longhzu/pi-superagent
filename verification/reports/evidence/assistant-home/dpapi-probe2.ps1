Add-Type -AssemblyName System.Security
$u = [Text.Encoding]::Unicode.GetBytes('x' + [char]0)
foreach ($scope in 'CurrentUser', 'LocalMachine') {
  try {
    $b = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($u, $null, $scope))
    "$scope OK"
  } catch {
    "$scope FAIL: $($_.Exception.Message)"
  }
}
# Try the entropy-free current-user round trip through the registry-backed API directly
try {
  $result = [Security.Cryptography.ProtectedData]::Protect($u, [byte[]]@(1,2,3), 'CurrentUser')
  "entropy OK len=$($result.Length)"
} catch {
  "entropy FAIL: $($_.Exception.Message)"
}
