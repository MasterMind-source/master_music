[CmdletBinding()]
param(
    [string]$EvidenceDirectory,
    [string]$InstallDirectory,
    [switch]$VerifyUninstall
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'windows-package.ps1')

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$package = Get-MasterMusicWindowsPackage $root
$ownsFixtures = !$EvidenceDirectory
if ($ownsFixtures) {
    $EvidenceDirectory = Join-Path ([IO.Path]::GetTempPath()) ('MasterMusic-acceptance-' + [guid]::NewGuid())
}
$fixtures = (New-Item -ItemType Directory -Path $EvidenceDirectory).FullName
$previousFixtureParent = $env:MUSIC_SMOKE_FIXTURE_PARENT
$env:MUSIC_SMOKE_FIXTURE_PARENT = $fixtures
try {
    Install-MasterMusicWindowsPackage $package $InstallDirectory
    & node.exe (Join-Path $root 'music_desktop\scripts\smoke-installed.mjs') $package.Application
    if ($LASTEXITCODE -ne 0) { throw "Installed desktop smoke exited with $LASTEXITCODE" }
    if ($VerifyUninstall) {
        $projects = @(Get-ChildItem -LiteralPath $fixtures -Recurse -File -Filter 'project.mproj.json' |
            ForEach-Object { Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256 })
        if (!$projects.Count) { throw 'No test project to verify after reinstall and uninstall.' }
        $originalApplication = $package.Application
        Install-MasterMusicWindowsPackage $package
        if ($package.Application -ne $originalApplication) { throw 'Same-version reinstall changed the installation folder.' }
        foreach ($project in $projects) {
            if ((Get-FileHash -LiteralPath $project.Path -Algorithm SHA256).Hash -ne $project.Hash) {
                throw "Test project changed after reinstall: $($project.Path)"
            }
        }
        $process = Start-Process -FilePath $package.Uninstaller -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Uninstall exited with $($process.ExitCode)" }
        if (Test-Path -LiteralPath $package.Application) { throw 'Installed executable remains after uninstall.' }
        foreach ($project in $projects) {
            if ((Get-FileHash -LiteralPath $project.Path -Algorithm SHA256).Hash -ne $project.Hash) {
                throw "Test project changed after uninstall: $($project.Path)"
            }
        }
        Write-Host 'PASS: same-version reinstall and uninstall preserved the Windows test projects.'
    }
} finally {
    $env:MUSIC_SMOKE_FIXTURE_PARENT = $previousFixtureParent
    if ($ownsFixtures) { Remove-Item -LiteralPath $fixtures -Recurse -Force }
}
