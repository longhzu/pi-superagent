param(
  [Parameter(Mandatory=$true)][string]$Path,
  [Parameter(Mandatory=$true)][string]$WorkerSid,
  [Parameter(Mandatory=$true)][ValidateSet('Private','Read','Modify')][string]$Mode
)
$ErrorActionPreference = 'Stop'
$item = Get-Item -LiteralPath $Path -Force
if (-not $item.PSIsContainer) { throw 'ACL target must be a directory.' }
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'ACL target cannot be a reparse point.' }
$worker = [Security.Principal.SecurityIdentifier]$WorkerSid
$administrators = [Security.Principal.SecurityIdentifier]'S-1-5-32-544'
$system = [Security.Principal.SecurityIdentifier]'S-1-5-18'
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$propagation = [Security.AccessControl.PropagationFlags]::None
$allow = [Security.AccessControl.AccessControlType]::Allow
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($administrators, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow))
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($system, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow))
if ($Mode -ne 'Private') {
  $rights = $(if ($Mode -eq 'Read') { [Security.AccessControl.FileSystemRights]::ReadAndExecute } else { [Security.AccessControl.FileSystemRights]::Modify }) -bor [Security.AccessControl.FileSystemRights]::Synchronize
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($worker, $rights, $inheritance, $propagation, $allow))
}
Set-Acl -LiteralPath $item.FullName -AclObject $acl
