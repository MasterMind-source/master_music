const { execFileSync } = require("node:child_process");
const windowsPowerShellEnv = require("../../scripts/windows-powershell-env.cjs");

// Resolve SIDs instead of localized account names. Inspect inherited ACEs too.
module.exports = function assertPrivateAcl(file) {
  const env = windowsPowerShellEnv();
  env.MUSIC_ACL_TEST_PATH = file;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $path = $env:MUSIC_ACL_TEST_PATH
    $acl = if ([System.IO.Directory]::Exists($path)) {
      [System.IO.Directory]::GetAccessControl($path)
    } else {
      [System.IO.File]::GetAccessControl($path)
    }
    $found = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -ne 'Allow' -or ($rule.PropagationFlags -band 2)) { continue }
      $sid = $rule.IdentityReference.Value
      if ($sid -notin $trusted) { throw "Unexpected access granted to $sid" }
      if ($sid -eq $user -and ($rule.FileSystemRights -band 3) -eq 3) { $found = $true }
    }
    if (!$found) { throw 'Missing private user read/write access' }
  `], { windowsHide: true, env });
};
