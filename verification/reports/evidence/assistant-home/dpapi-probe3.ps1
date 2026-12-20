try {
  $s = 'secret' | ConvertTo-SecureString -AsPlainText -Force
  $e = ConvertFrom-SecureString $s
  $d = ConvertFrom-SecureString -SecureString $e 2>$null
  "securestring-protected len=$($e.Length)"
} catch {
  "securestring FAIL: $($_.Exception.Message)"
}
try {
  $cred = New-Object System.Management.Automation.PSCredential('u', (ConvertTo-SecureString 'p' -AsPlainText -Force))
  "cred ok"
} catch {
  "cred FAIL: $($_.Exception.Message)"
}
# Check profile load state
"ProfilePath: $([Environment]::GetFolderPath('ApplicationData'))"
"TempPath: $([IO.Path]::GetTempPath())"
