# Run in an isolated Windows x64 test account with permission to create symbolic links.
[CmdletBinding()]
param([switch]$Prepared)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    if (!$env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = '2' }
    if (!$env:RUST_TEST_THREADS) { $env:RUST_TEST_THREADS = '1' }
    if (!$env:RAYON_NUM_THREADS) { $env:RAYON_NUM_THREADS = '2' }
    if (!$env:OPENBLAS_NUM_THREADS) { $env:OPENBLAS_NUM_THREADS = '1' }
    if (!$env:OMP_NUM_THREADS) { $env:OMP_NUM_THREADS = '1' }
    if (!$Prepared) {
        $env:CARGO_NET_OFFLINE = 'true'
        $env:npm_config_offline = 'true'
        & "$PSScriptRoot\setup.ps1" -SkipInstallDeps -NoDownload -Package
    }
    $env:HME_BINARY = (Resolve-Path -LiteralPath 'music_engine\target\release\music-engine.exe').Path
    $env:HME_TEST_SF2 = (Resolve-Path -LiteralPath 'music_desktop\build\runtime\FluidR3_GM.sf2').Path
    $env:HME_FLUIDR3_GM_SF2 = $env:HME_TEST_SF2
    $env:Path = (Resolve-Path 'music_desktop\build\runtime\decoders').Path + ';' + $env:Path
    $env:TEMP = $env:TMP = (Resolve-Path (Join-Path $env:LOCALAPPDATA 'Temp')).Path
    foreach ($tool in @('ffmpeg.exe', 'ffprobe.exe')) {
        $version = & "music_desktop\build\runtime\decoders\$tool" -version
        if ($LASTEXITCODE -ne 0 -or ($Prepared -and $version[0] -notmatch ' version 9\.1-essentials_build-www\.gyan\.dev ')) {
            throw "Unexpected release decoder: $tool"
        }
    }
    if ((Get-FileHash $env:HME_BINARY).Hash -ne (Get-FileHash 'music_desktop\build\runtime\music-engine.exe').Hash) {
        throw 'Stale runtime engine.'
    }
    & node.exe scripts/test-windows.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Windows 10A failed.' }
} finally { Pop-Location }
