function Test-MasterMusicInstallerCompiler([string]$Compiler) {
    return (Test-Path -LiteralPath $Compiler -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $Compiler) 'Languages\ChineseSimplified.isl') -PathType Leaf)
}

function Find-MasterMusicInstallerCompiler {
    if ($env:MUSIC_INNO_ISCC) {
        return (Get-Item -LiteralPath $env:MUSIC_INNO_ISCC).FullName
    }
    foreach ($directory in @(
        (Join-Path $env:LOCALAPPDATA 'MasterMusic\toolchains\Inno Setup 7')
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 7')
        (Join-Path $env:ProgramFiles 'Inno Setup 7')
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 7')
    )) {
        $compiler = Join-Path $directory 'ISCC.exe'
        if (Test-MasterMusicInstallerCompiler $compiler) { return $compiler }
    }
    $onPath = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($onPath -and (Test-MasterMusicInstallerCompiler $onPath.Source)) { return $onPath.Source }
}

function Get-MasterMusicWindowsPackage([string]$Root) {
    $desktop = Join-Path $Root 'music_desktop'
    $package = Get-Content -LiteralPath (Join-Path $desktop 'package.json') -Raw | ConvertFrom-Json
    $arch = & node.exe -p 'process.arch'
    if ($LASTEXITCODE -ne 0 -or $arch -notmatch '^(x64|arm64)$') {
        throw 'Could not determine the Windows installer architecture.'
    }
    $out = Join-Path $desktop "out\make\windows\$arch"
    $setup = Join-Path $out "Master-Music-$($package.version)-win-$arch-Setup.exe"
    $builtManifest = Join-Path $desktop 'build\runtime\runtime-manifest.json'
    foreach ($file in @($setup, $builtManifest)) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing Windows artifact: $file" }
    }
    return [pscustomobject]@{
        Setup = $setup
        BuiltManifest = $builtManifest
        Application = $null
        Uninstaller = $null
    }
}

function Install-MasterMusicWindowsPackage($Package, [string]$InstallDirectory) {
    $arguments = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    if ($InstallDirectory) {
        $InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory)
        $arguments += " /DIR=`"$InstallDirectory`""
    }
    $process = Start-Process -FilePath $Package.Setup -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Windows installer exited with $($process.ExitCode)" }

    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MasterMusic.Desktop_is1'
    $installed = Get-ItemProperty -LiteralPath $key
    $directory = $installed.InstallLocation.TrimEnd('\')
    if ($InstallDirectory -and $directory -ne $InstallDirectory.TrimEnd('\')) {
        throw "Expected Master Music in $InstallDirectory but found it in $directory"
    }
    $Package.Application = Join-Path $directory 'master-music-desktop.exe'
    $Package.Uninstaller = $installed.UninstallString.Trim('"')
    if (!(Test-Path -LiteralPath $Package.Application -PathType Leaf) -or
        !(Test-Path -LiteralPath $Package.Uninstaller -PathType Leaf) -or
        (Split-Path -Parent $Package.Uninstaller) -ne $directory -or
        (Split-Path -Leaf $Package.Uninstaller) -notmatch '^unins\d+\.exe$') {
        throw "Windows did not register a complete Master Music install in $directory"
    }
    $manifest = Join-Path $directory 'resources\runtime\runtime-manifest.json'
    $builtHash = (Get-FileHash -LiteralPath $Package.BuiltManifest -Algorithm SHA256).Hash
    $installedHash = (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash
    if ($builtHash -ne $installedHash) { throw 'Installed runtime differs from the current build.' }
    Write-Host "Installed: $($Package.Application)"
}
