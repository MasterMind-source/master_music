function Get-MasterMusicWindowsPackage([string]$Root) {
    $desktop = Join-Path $Root 'music_desktop'
    $package = Get-Content -LiteralPath (Join-Path $desktop 'package.json') -Raw | ConvertFrom-Json
    $arch = & node.exe -p 'process.arch'
    if ($LASTEXITCODE -ne 0 -or $arch -notmatch '^(x64|arm64|ia32)$') {
        throw 'Could not determine the Windows installer architecture.'
    }
    $out = Join-Path $desktop "out\make\squirrel.windows\$arch"
    $setup = Join-Path $out "$($package.productName)-$($package.version) Setup.exe"
    $releases = Join-Path $out 'RELEASES'
    foreach ($file in @($setup, $releases)) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing Windows artifact: $file" }
    }
    $full = @(Get-Content -LiteralPath $releases | ForEach-Object {
        if ($_ -match '^([a-fA-F0-9]{40})\s+(master_music-[^\s/\\]+-full\.nupkg)\s+([0-9]+)\s*$') {
            [pscustomobject]@{ Hash = $Matches[1]; File = $Matches[2]; Bytes = [long]$Matches[3] }
        }
    })
    if ($full.Count -ne 1) { throw "Expected one full package in $releases" }
    $nupkg = Get-Item -LiteralPath (Join-Path $out $full[0].File)
    if ($nupkg.Length -ne $full[0].Bytes -or (Get-FileHash -LiteralPath $nupkg.FullName -Algorithm SHA1).Hash -ne $full[0].Hash) {
        throw 'Windows package does not match RELEASES.'
    }
    $install = Join-Path $env:LOCALAPPDATA 'master_music'
    $app = Join-Path $install "app-$($package.version)"
    return [pscustomobject]@{
        Setup = $setup
        Application = (Join-Path $app 'master-music-desktop.exe')
        Update = (Join-Path $install 'Update.exe')
        BuiltManifest = (Join-Path $desktop 'build\runtime\runtime-manifest.json')
        InstalledManifest = (Join-Path $app 'resources\runtime\runtime-manifest.json')
    }
}

function Install-MasterMusicWindowsPackage($Package) {
    $process = Start-Process -FilePath $Package.Setup -ArgumentList '--silent' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Windows installer exited with $($process.ExitCode)" }
    if (!(Test-Path -LiteralPath $Package.Application -PathType Leaf)) {
        throw "Installed executable missing: $($Package.Application)"
    }
    $builtHash = (Get-FileHash -LiteralPath $Package.BuiltManifest -Algorithm SHA256).Hash
    $installedHash = (Get-FileHash -LiteralPath $Package.InstalledManifest -Algorithm SHA256).Hash
    if ($builtHash -ne $installedHash) { throw 'Installed runtime differs from the current build.' }
    Write-Host "Installed: $($Package.Application)"
}
