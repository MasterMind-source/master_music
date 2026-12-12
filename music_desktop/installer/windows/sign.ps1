param([Parameter(Mandatory)][string]$File)

$ErrorActionPreference = 'Stop'
$signTool = (Get-Command signtool.exe -ErrorAction SilentlyContinue).Source
if (!$signTool) {
    $signTool = Join-Path $PSScriptRoot '..\..\node_modules\@electron\windows-sign\vendor\signtool.exe'
}
$arguments = @('sign', '/f', $env:MUSIC_WINDOWS_PFX, '/fd', 'SHA256', '/tr', 'https://timestamp.digicert.com', '/td', 'SHA256')
if ($env:MUSIC_WINDOWS_PFX_PASSWORD) { $arguments += @('/p', $env:MUSIC_WINDOWS_PFX_PASSWORD) }
& $signTool @arguments $File
exit $LASTEXITCODE
