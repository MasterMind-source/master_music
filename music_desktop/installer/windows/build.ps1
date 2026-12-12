[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PackageDirectory,
    [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Architecture,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\..\scripts\windows-package.ps1')

$compiler = Find-MasterMusicInstallerCompiler
if (!$compiler) {
    throw 'Inno Setup 7 was not found. Run scripts/setup.ps1 -Package or set MUSIC_INNO_ISCC to ISCC.exe.'
}
if (!(Test-Path -LiteralPath (Join-Path $PackageDirectory 'resources\runtime\runtime-manifest.json'))) {
    throw 'The packaged Windows application is missing its runtime manifest.'
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$arguments = @(
    '/Qp',
    "/DAppVersion=$Version",
    "/DAppArchitecture=$Architecture",
    "/DPayloadDir=$PackageDirectory",
    "/O$OutputDirectory"
)
if ($env:MUSIC_WINDOWS_PFX) {
    $signScript = Join-Path $PSScriptRoot 'sign.ps1'
    $arguments += '/DSignInstaller'
    $arguments += ('/SMasterMusic=powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $q' + $signScript + '$q $f')
}

& $compiler @arguments (Join-Path $PSScriptRoot 'master-music.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno Setup exited with $LASTEXITCODE" }
Get-Item -LiteralPath (Join-Path $OutputDirectory "Master-Music-$Version-win-$Architecture-Setup.exe") |
    Select-Object -ExpandProperty FullName
