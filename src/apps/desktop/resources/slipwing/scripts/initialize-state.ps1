$ErrorActionPreference = 'Stop'
$path = if ($env:AGENT_DESKTOP_HOME) { $env:AGENT_DESKTOP_HOME } else { Join-Path $env:USERPROFILE '.agent-desktop' }
if ([IO.Path]::GetPathRoot($path).Length -lt 3) { throw 'AGENT_DESKTOP_HOME needs an absolute directory path.' }
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($account, [System.Security.Principal.SecurityIdentifier]'S-1-5-18', [System.Security.Principal.SecurityIdentifier]'S-1-5-32-544')
$allowedValues = @($allowed | ForEach-Object { $_.Value })
if (Test-Path -LiteralPath $path -PathType Container) {
    $directory = [IO.DirectoryInfo]::new($path)
    $acl = $directory.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
    $hasUntrusted = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        if ($allowedValues -notcontains $rule.IdentityReference.Value) {
            $hasUntrusted = $true
            break
        }
    }
    if ($acl.AreAccessRulesProtected -and -not $hasUntrusted) { return }
    $security = New-Object System.Security.AccessControl.DirectorySecurity
    $security.SetAccessRuleProtection($true, $false)
    foreach ($sid in $allowed) {
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
        $security.AddAccessRule($rule)
    }
    $directory.SetAccessControl($security)
    return
}
$security = New-Object System.Security.AccessControl.DirectorySecurity
$security.SetAccessRuleProtection($true, $false)
foreach ($sid in $allowed) {
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
}
$directory = [IO.DirectoryInfo]::new($path)
$directory.Create($security)
