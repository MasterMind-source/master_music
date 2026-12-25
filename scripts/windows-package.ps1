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

$MasterMusicUninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MasterMusic.Desktop_is1'

function Get-MasterMusicWindowsPackage(
    [string]$Root, [string]$SetupPath, [string]$ManifestPath, [string]$ExpectedSha256
) {
    $desktop = Join-Path $Root 'music_desktop'
    $version = (Get-Content -LiteralPath (Join-Path $desktop 'package.json') -Raw | ConvertFrom-Json).version
    if ($version -cne '0.3.0') { throw 'Unexpected desktop release version.' }
    if ($SetupPath) {
        $arch = 'x64'
        if ($ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Supply the locked CI installer SHA-256.' }
    } else {
        if ($ManifestPath -or $ExpectedSha256) { throw 'Specify the downloaded SetupPath.' }
        $arch = & node.exe -p 'process.arch'
        if ($LASTEXITCODE -ne 0 -or $arch -notmatch '^(x64|arm64)$') { throw 'Unknown architecture.' }
        $SetupPath = Join-Path $desktop "out\make\windows\$arch\Master-Music-$version-win-$arch-Setup.exe"
    }
    $setup = Get-Item -LiteralPath $SetupPath -ErrorAction Stop
    if (!$ManifestPath) { $ManifestPath = Join-Path $setup.DirectoryName 'windows-manifest.json' }
    $meta = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $digest = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash
    if ($meta -is [array] -or $meta.version -cne $version -or $meta.architecture -cne $arch -or
        $meta.appId -cne 'MasterMusic.Desktop' -or $meta.installer -cne $setup.Name -or
        $setup.Name -cne "Master-Music-$version-win-$arch-Setup.exe" -or
        $digest -ne $meta.sha256 -or ($ExpectedSha256 -and $digest -ne $ExpectedSha256) -or
        $meta.runtimeManifestSha256 -notmatch '^[a-f0-9]{64}$') { throw 'Windows artifact verification failed.' }
    return [pscustomobject]@{
        Setup = $setup.FullName
        Sha256 = $digest
        Version = $version
        Architecture = $arch
        RuntimeSha256 = $meta.runtimeManifestSha256
        Application = $null
        Uninstaller = $null
    }
}

function Install-MasterMusicWindowsPackage($Package, [string]$InstallDirectory) {
    if ((Get-FileHash -LiteralPath $Package.Setup -Algorithm SHA256).Hash -ne $Package.Sha256) {
        throw 'Setup digest changed before installation.'
    }
    $arguments = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    if ($InstallDirectory) {
        $InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory)
        $arguments += " /DIR=`"$InstallDirectory`""
    }
    $process = Start-Process -FilePath $Package.Setup -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Windows installer exited with $($process.ExitCode)" }

    $installed = Get-ItemProperty -LiteralPath $MasterMusicUninstallKey
    if ($installed.DisplayVersion -cne $Package.Version) { throw 'Wrong installed AppId or version.' }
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
    if ($Package.RuntimeSha256 -and
        (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -ne $Package.RuntimeSha256) {
        throw 'Installed runtime differs from the companion manifest.'
    }
    # Inspect the installed Electron payload. Inno's bootstrapper can have a different machine type.
    $exe = Get-Item -LiteralPath $Package.Application
    $info = $exe.VersionInfo
    if ("$($info.ProductMajorPart).$($info.ProductMinorPart).$($info.ProductBuildPart)" -cne $Package.Version -or
        $info.ProductPrivatePart -ne 0) { throw 'Wrong packaged application version.' }
    $reader = [IO.BinaryReader]::new($exe.OpenRead())
    try {
        $reader.BaseStream.Position = 0x3c
        $reader.BaseStream.Position = $reader.ReadUInt32()
        $machine = if ($Package.Architecture -eq 'x64') { 0x8664 } else { 0xaa64 }
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne $machine) {
            throw 'Wrong installed PE architecture.'
        }
    } finally { $reader.Dispose() }
    Write-Host "Installed: $($Package.Application)"
}
