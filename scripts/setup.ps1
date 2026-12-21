[CmdletBinding()]
param(
    [switch]$SkipInstallDeps,
    [switch]$SkipDesktop,
    [switch]$Force,
    [switch]$NoDownload,
    [switch]$Package,
    [switch]$Start,
    [switch]$InstallApp,
    [string]$InstallDirectory,
    [switch]$CheckCxx,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'windows-package.ps1')
if ($Help) {
    @'
Usage: powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 [options]
  -SkipInstallDeps  Use the installed toolchain and decoder files.
  -SkipDesktop      Prepare the engine and integration layer only.
  -Force            Reinstall npm dependencies.
  -NoDownload       Use an existing FluidR3 GM soundfont.
  -Package          Build the Windows installer.
  -InstallApp       Build and silently install the Windows installer.
  -InstallDirectory Choose where -InstallApp installs the program on first install.
  -Start            Launch the installed app with -InstallApp, or start from source.
  -CheckCxx         Check the x64 MSVC C++17 compiler and exit.
  -Help             Show this help.
'@
    return
}
if ($SkipDesktop -and ($Package -or $InstallApp -or $Start)) {
    throw '-SkipDesktop cannot be used with -Package, -InstallApp or -Start.'
}
if ($InstallDirectory -and !$InstallApp) {
    throw '-InstallDirectory requires -InstallApp.'
}

function Update-SessionPath {
    $paths = @(
        (Join-Path $env:ProgramFiles 'nodejs')
        (Join-Path $env:USERPROFILE '.cargo\bin')
        ([Environment]::GetEnvironmentVariable('Path', 'Machine'))
        ([Environment]::GetEnvironmentVariable('Path', 'User'))
    )
    $env:Path = (($env:Path -split ';') + $paths | Where-Object { $_ } | Select-Object -Unique) -join ';'
}

function Find-MsvcCompiler {
    $compiler = Get-Command cl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($compiler) { return $compiler.Source }
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
            -find 'VC\Tools\MSVC\**\bin\Hostx64\x64\cl.exe' | Select-Object -First 1
    }
}

function Confirm-MsvcCxx17 {
    $hint = 'Install the Desktop development with C++ workload in Visual Studio Build Tools, including the x64 MSVC toolset and Windows SDK.'
    $compiler = Find-MsvcCompiler
    if (!$compiler) { throw "C++17 compiler cl.exe was not found. $hint" }
    $source = Join-Path ([IO.Path]::GetTempPath()) ('MasterMusic-Cxx-' + [guid]::NewGuid() + '.cpp')
    try {
        # Syntax-only probe that also works outside a Visual Studio developer shell.
        Set-Content -LiteralPath $source -Encoding ASCII -Value 'static_assert(_MSVC_LANG >= 201703L, "C++17 is required");'
        & $compiler /nologo /std:c++17 /Zs $source
        if ($LASTEXITCODE -ne 0) { throw "MSVC cl.exe failed the C++17 check. $hint" }
        Write-Host "C++17: $compiler"
    } finally {
        if (Test-Path -LiteralPath $source) { Remove-Item -LiteralPath $source }
    }
}

function Test-Node {
    if (!(Get-Command node.exe -ErrorAction SilentlyContinue)) { return $false }
    $version = & node.exe --version
    return ($LASTEXITCODE -eq 0 -and $version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24)
}

function Test-GnuTools($Directory) {
    return (Test-Path -LiteralPath (Join-Path $Directory 'dlltool.exe') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $Directory 'as.exe') -PathType Leaf)
}

function Add-RustToolsToPath($Temp, $GnuTools) {
    if (!(Get-Command rustc.exe -ErrorAction SilentlyContinue)) { return }
    $targetLib = & rustc.exe --print target-libdir
    if ($LASTEXITCODE -ne 0 -or !$targetLib) { return }
    $tools = Join-Path (Split-Path $targetLib) 'bin\self-contained'
    if (!(Test-Path -LiteralPath (Join-Path $tools 'dlltool.exe'))) { return }
    if (Test-GnuTools $tools) {
        $env:Path = "$tools;$env:Path"
        return
    }
    $existing = Get-Command dlltool.exe -ErrorAction SilentlyContinue
    if ($existing -and (Test-GnuTools (Split-Path $existing.Source))) { return }

    if (!(Test-GnuTools $GnuTools) -and !$SkipInstallDeps) {
        # GNU dlltool resolves its assembler alongside its own executable.
        $archive = Join-Path $Temp 'w64devkit.7z.exe'
        Get-Download 'https://github.com/skeeto/w64devkit/releases/download/v2.12.0/w64devkit-x64-2.12.0.7z.exe' $archive
        $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
        if ($hash -ne '1d4842404cc394b15e49978707e8995c8ba29da366bcd2c34561381ddd556d5e') {
            throw 'The GNU binutils archive failed SHA-256 verification.'
        }
        Invoke-CheckedProcess $archive "-y -o`"$Temp`""
        New-Item -ItemType Directory -Path $GnuTools -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $Temp 'w64devkit\bin\as.exe'), (Join-Path $Temp 'w64devkit\bin\dlltool.exe') -Destination $GnuTools -Force
    }
    if (Test-GnuTools $GnuTools) { $env:Path = "$GnuTools;$env:Path" }
}

function Invoke-CheckedProcess($File, $Arguments) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$File exited with $($process.ExitCode)" }
}

function Get-Download($Url, $Destination) {
    Write-Host "Downloading $Url"
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        & curl.exe --fail --location --silent --show-error --connect-timeout 30 --max-time 600 --output $Destination $Url
        if ($LASTEXITCODE -eq 0) { return }
        if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
    }
    throw "Download failed: $Url"
}

function Install-InstallerCompiler($Temp) {
    $installer = Join-Path $Temp 'innosetup-7.1.1-x64.exe'
    Get-Download 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe' $installer
    if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne
        '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0') {
        throw 'The Inno Setup installer failed SHA-256 verification.'
    }
    $directory = Join-Path $env:LOCALAPPDATA 'MasterMusic\toolchains\Inno Setup 7'
    Invoke-CheckedProcess $installer "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /NOICONS /DIR=`"$directory`""
}

function Install-Node($Temp) {
    if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
        # Winget's source may be unavailable, especially in a fresh SSH session.
        try {
            $winget = Start-Process winget.exe -ArgumentList @(
                'install', '--id', 'OpenJS.NodeJS.LTS', '--exact', '--source', 'winget',
                '--scope', 'machine', '--silent', '--disable-interactivity',
                '--accept-package-agreements', '--accept-source-agreements'
            ) -PassThru
            if (!$winget.WaitForExit(120000)) {
                Write-Host "Winget timed out. Trying the official Node.js MSI."
                & taskkill.exe /PID $winget.Id /T /F | Out-Null
            } elseif ($winget.ExitCode -ne 0) {
                Write-Host "Winget exited with $($winget.ExitCode). Trying the official Node.js MSI."
            }
        } catch {
            Write-Host "Winget unavailable: $($_.Exception.Message)"
        }
        Update-SessionPath
        if (Test-Node) { return }
    }

    $index = Join-Path $Temp 'node-index.json'
    Get-Download 'https://nodejs.org/dist/index.json' $index
    $release = (Get-Content -Raw $index | ConvertFrom-Json) |
        Where-Object { $_.version -like 'v24.*' -and $_.lts -and $_.files -contains 'win-x64-msi' } |
        Select-Object -First 1
    if (!$release) { throw 'Node.js 24 LTS x64 MSI was not found.' }
    $msi = Join-Path $Temp 'node.msi'
    Get-Download "https://nodejs.org/dist/$($release.version)/node-$($release.version)-x64.msi" $msi
    $log = Join-Path $Temp 'node-msi.log'
    $installer = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart /L*v `"$log`"" -Wait -PassThru
    if ($installer.ExitCode -notin @(0, 3010)) {
        Get-Content $log -Tail 30
        throw "Node.js MSI exited with $($installer.ExitCode)"
    }
    Update-SessionPath
}

function Install-Rust($Temp) {
    $msvc = [bool](Find-MsvcCompiler)
    $hostTriple = if ($msvc) { 'x86_64-pc-windows-msvc' } else { 'x86_64-pc-windows-gnu' }
    $installer = Join-Path $Temp 'rustup-init.exe'
    Get-Download 'https://win.rustup.rs/x86_64' $installer
    Write-Host "Installing Rust stable ($hostTriple)"
    & $installer -y --default-host $hostTriple --default-toolchain "stable-$hostTriple"
    if ($LASTEXITCODE -ne 0) { throw "rustup-init exited with $LASTEXITCODE" }
    Update-SessionPath
}

function Test-DecoderDirectory($Directory) {
    if (!$Directory) { return $false }
    foreach ($file in @('ffmpeg.exe', 'ffprobe.exe', 'LICENSE.txt')) {
        if (!(Test-Path -LiteralPath (Join-Path $Directory $file) -PathType Leaf)) { return $false }
    }
    return $true
}

function Install-Decoders($Temp, $Directory) {
    $zip = Join-Path $Temp 'ffmpeg.zip'
    if ($env:GITHUB_ACTIONS -eq 'true') {
        # Keep the CI payload tied to the sources disclosed in docs/PACKAGE_SOURCES.md.
        $release = Invoke-RestMethod 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/tags/autobuild-2026-12-10-15-30'
        $assets = @($release.assets | Where-Object { $_.name -match '^ffmpeg-(N-129786-g3166f4523b.*|master-latest)-win64-gpl\.zip$' })
        if ($assets.Count -ne 1 -or $assets[0].digest -notmatch '^sha256:[0-9a-f]{64}$') {
            throw 'Expected one checksummed FFmpeg build matching PACKAGE_SOURCES.'
        }
        Get-Download ($assets[0].browser_download_url) $zip
        if ("sha256:$((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash)" -ne $assets[0].digest) {
            throw 'FFmpeg archive digest mismatch.'
        }
    } else {
        try {
            Get-Download 'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip' $zip
        } catch {
            Get-Download 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' $zip
        }
    }
    $expanded = Join-Path $Temp 'ffmpeg'
    Expand-Archive -LiteralPath $zip -DestinationPath $expanded
    $release = Get-ChildItem -LiteralPath $expanded -Directory | Select-Object -First 1
    $stage = Join-Path $Temp 'decoders'
    New-Item -ItemType Directory -Path $stage | Out-Null
    Copy-Item -LiteralPath (Join-Path $release.FullName 'bin\ffmpeg.exe'), (Join-Path $release.FullName 'bin\ffprobe.exe') -Destination $stage
    $license = Get-ChildItem -LiteralPath $release.FullName -File |
        Where-Object { $_.Name -in @('LICENSE', 'LICENSE.txt') } | Select-Object -First 1
    if (!$license) { throw 'The FFmpeg archive does not contain its license.' }
    Copy-Item -LiteralPath $license.FullName -Destination (Join-Path $stage 'LICENSE.txt')
    New-Item -ItemType Directory -Path $Directory -Force | Out-Null
    Copy-Item -Path (Join-Path $stage '*') -Destination $Directory -Force
}

function Invoke-NodeScript([string[]]$Arguments) {
    & node.exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "node $($Arguments[0]) exited with $LASTEXITCODE" }
}

Update-SessionPath
if ($CheckCxx) {
    Confirm-MsvcCxx17
    return
}
$cache = Join-Path $env:LOCALAPPDATA 'MasterMusic\decoders'
$gnuTools = Join-Path $env:LOCALAPPDATA 'MasterMusic\toolchains\gnu'
Push-Location (Join-Path $PSScriptRoot '..')
$temp = Join-Path ([IO.Path]::GetTempPath()) ('MasterMusic-' + [guid]::NewGuid())
try {
    if (!$SkipInstallDeps) {
        New-Item -ItemType Directory -Path $temp | Out-Null
        if (!(Test-Node)) { Install-Node $temp }
        if (!(Get-Command rustc.exe -ErrorAction SilentlyContinue) -or !(Get-Command cargo.exe -ErrorAction SilentlyContinue)) {
            Install-Rust $temp
        }
        if (!$SkipDesktop -and !(Test-DecoderDirectory $env:MUSIC_DECODER_DIR) -and !(Test-DecoderDirectory $cache)) {
            Install-Decoders $temp $cache
        }
        if (($Package -or $InstallApp) -and !(Find-MasterMusicInstallerCompiler)) {
            Install-InstallerCompiler $temp
        }
    }
    Add-RustToolsToPath $temp $gnuTools
    if (Test-DecoderDirectory $env:MUSIC_DECODER_DIR) {
        $env:Path = (Resolve-Path -LiteralPath $env:MUSIC_DECODER_DIR).Path + ';' + $env:Path
    } elseif (Test-DecoderDirectory $cache) {
        $env:MUSIC_DECODER_DIR = $cache
        $env:Path = "$cache;$env:Path"
    }

    if ($Package -or $InstallApp) {
        $arguments = @('scripts/package.mjs')
    } elseif ($Start) {
        $arguments = @('scripts/desktop.mjs')
    } else {
        $arguments = @('scripts/setup.mjs')
        if ($SkipDesktop) { $arguments += '--skip-desktop' }
    }
    if ($Force) { $arguments += '--force' }
    if ($NoDownload) { $arguments += '--no-download' }
    Invoke-NodeScript $arguments
    if ($InstallApp) {
        $installed = Get-MasterMusicWindowsPackage (Get-Location).Path
        Install-MasterMusicWindowsPackage $installed $InstallDirectory
    }
    if ($Start) {
        if ($InstallApp) { Start-Process -FilePath $installed.Application }
        elseif ($Package) {
            $launch = @('scripts/desktop.mjs')
            if ($NoDownload) { $launch += '--no-download' }
            Invoke-NodeScript $launch
        }
    }
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
