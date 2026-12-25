[CmdletBinding()]
param(
    [string]$EvidenceDirectory,
    [string]$InstallDirectory,
    [string]$SetupPath,
    [string]$ManifestPath,
    [string]$ExpectedSha256,
    [string]$PreviewSetupPath,
    [string]$PreviewSha256,
    [string]$LockPath,
    [string[]]$ProjectRoots = @(),
    [switch]$VerifyUninstall
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'windows-package.ps1')
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$package = Get-MasterMusicWindowsPackage $root $SetupPath $ManifestPath $ExpectedSha256
$upgrade = [bool]$PreviewSetupPath
if ($upgrade) {
    if (!$SetupPath -or !$EvidenceDirectory -or !$LockPath -or !$VerifyUninstall -or
        $PreviewSha256 -ne 'ca0900ffce099be910f7f135d324e2d77a04547d50b2470ac04b159450a74e34') {
        throw '10B requires the CI lock, locked Setup, published 0.2.2 SHA-256, a new evidence directory and VerifyUninstall.'
    }
    $lock = Get-Content -LiteralPath $LockPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (@($lock.PSObject.Properties).Count -ne 10 -or $lock.windows_sha256 -ne $package.Sha256) {
        throw '10B requires the ten CI identities for this exact Setup.'
    }
    foreach ($field in @('run_id', 'attempt', 'windows_id', 'macos_id', 'debian_id', 'fedora_id')) {
        if ($lock.$field -isnot [string] -or $lock.$field -notmatch '^[1-9][0-9]*$') { throw "Invalid $field" }
    }
    foreach ($field in @('windows_sha256', 'macos_sha256', 'debian_sha256', 'fedora_sha256')) {
        if ($lock.$field -isnot [string] -or $lock.$field -cnotmatch '^[a-f0-9]{64}$') { throw "Invalid $field" }
    }
    $commit = & git -C $root rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Missing 10B checkout.' }
    $changes = & git -C $root status --porcelain --untracked-files=no
    if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Use the unchanged CI checkout for 10B.' }
}
if (!$upgrade -and ($PreviewSha256 -or $LockPath -or $ProjectRoots.Count)) { throw 'Missing PreviewSetupPath.' }
if (Test-Path -LiteralPath $MasterMusicUninstallKey) { throw 'Use a clean, isolated Windows test account.' }
if (Get-Process -Name master-music-desktop -ErrorAction SilentlyContinue) { throw 'Close Master Music first.' }

function Get-ProjectHashes {
    $roots = @($fixtures) + $ProjectRoots
    $tasks = Join-Path $env:APPDATA 'Master Music\tasks'
    if (Test-Path -LiteralPath $tasks) { $roots += $tasks }
    foreach ($folder in $roots) {
        Get-ChildItem -LiteralPath $folder -Recurse -Force -File |
            Where-Object { $_.Name -like '*.mproj.json' -or $_.Name -eq 'music_invariants.json' } |
            ForEach-Object { Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256 }
    }
}
function Assert-Projects($Projects) {
    foreach ($project in $Projects) {
        if ((Get-FileHash -LiteralPath $project.Path -Algorithm SHA256).Hash -ne $project.Hash) {
            throw "Project changed: $($project.Path)"
        }
    }
}
function Invoke-InstalledSmoke($App, [string[]]$Options = @()) {
    & node.exe (Join-Path $root 'music_desktop\scripts\smoke-installed.mjs') $App @Options
    if ($LASTEXITCODE -ne 0) { throw "Installed desktop smoke exited with $LASTEXITCODE" }
}

function Invoke-DesktopChecks {
    $sample = (Resolve-Path -LiteralPath (Join-Path $root 'music_integration\tests\fixtures\节拍练习.mid')).Path
    $log = Join-Path $fixtures 'desktop-checks.txt'
    "Setup SHA256 $($package.Sha256)" | Set-Content -LiteralPath $log
    Start-Process -FilePath $package.Application
    $start = Get-Date
    foreach ($step in @(
        "Drag $sample from Explorer into the timeline, verify 146 bars and import"
        'Import a sound, rename it, close and reopen the app, verify the name and play it'
        'Change the mix, export a WAV and play the resulting mix'
        'Verify listening with consent, apply a change, undo and redo it, then close the app'
    )) {
        if ((Read-Host "$step [type PASS]") -cne 'PASS') { throw "Unverified: $step" }
        Add-Content -LiteralPath $log -Value "PASS $step"
    }
    $wav = Get-Item -LiteralPath (Read-Host 'Path to the newly exported WAV')
    if ($wav.Extension -ne '.wav' -or $wav.Length -le 44 -or $wav.LastWriteTime -lt $start) {
        throw 'Expected a new, non-empty WAV export.'
    }
    Add-Content -LiteralPath $log -Value (Get-FileHash -LiteralPath $wav.FullName -Algorithm SHA256).Hash
    if (Get-Process -Name master-music-desktop -ErrorAction SilentlyContinue) { throw 'Desktop still running.' }
}

$ownsFixtures = !$EvidenceDirectory
if ($ownsFixtures) {
    $EvidenceDirectory = Join-Path ([IO.Path]::GetTempPath()) ('MasterMusic-acceptance-' + [guid]::NewGuid())
}
$fixtures = (New-Item -ItemType Directory -Path $EvidenceDirectory).FullName
$previousFixtureParent = $env:MUSIC_SMOKE_FIXTURE_PARENT
$env:MUSIC_SMOKE_FIXTURE_PARENT = $fixtures
try {
    if ($upgrade) {
        $old = [pscustomobject]@{
            Setup = (Get-Item -LiteralPath $PreviewSetupPath).FullName
            Sha256 = $PreviewSha256
            Version = '0.2.2'
            Architecture = 'x64'
            RuntimeSha256 = $null
            Application = $null
            Uninstaller = $null
        }
        $existing = @(Get-ProjectHashes)
        Install-MasterMusicWindowsPackage $old $InstallDirectory
        Assert-Projects $existing
        $receipt = Join-Path $fixtures 'preview.json'
        Invoke-InstalledSmoke $old.Application @('--seed-preview', $receipt)
        $before = @(Get-ProjectHashes)
        $seed = Get-Content -LiteralPath $receipt -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($schema in @('1.0', '2.0')) {
            $project = $seed.projects.$schema
            if (!$project -or !($before | Where-Object { $_.Hash -eq $project.sha256 })) {
                throw "Missing baseline project for Schema $schema."
            }
        }
        if (!($before | Where-Object { $_.Hash -eq $seed.invariants.sha256 })) {
            throw 'Missing music_invariants.json baseline.'
        }
        # No /DIR on upgrade: Inno must recover the exact previous folder and AppId.
        Install-MasterMusicWindowsPackage $package
        if ($package.Application -ne $old.Application) { throw 'Upgrade moved the installation.' }
        Assert-Projects $before
        Invoke-InstalledSmoke $package.Application @('--reopen-upgrade', $receipt)
        # MCP rebinds session IDs on open. Node checks the persistent fields and the new checksum.
        Assert-Projects ($before | Where-Object {
            $_.Path -like '*.mproj.json' -or !$_.Path.StartsWith($seed.profile + '\', [StringComparison]::OrdinalIgnoreCase)
        })
        Write-Host "PASS: Upgrade from v0.2.2-beta to v$($package.Version) preserved, reopened and rendered Schema 1.0 and 2.0 projects."
        Invoke-DesktopChecks
    } else {
        Install-MasterMusicWindowsPackage $package $InstallDirectory
        Invoke-InstalledSmoke $package.Application
    }
    if ($VerifyUninstall) {
        $projects = @(Get-ProjectHashes)
        if (!$projects.Count) { throw 'No test project to verify after reinstall and uninstall.' }
        $originalApplication = $package.Application
        Install-MasterMusicWindowsPackage $package
        if ($package.Application -ne $originalApplication) { throw 'Same-version reinstall changed the installation folder.' }
        Assert-Projects $projects
        $process = Start-Process -FilePath $package.Uninstaller -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Uninstall exited with $($process.ExitCode)" }
        if ((Test-Path -LiteralPath $package.Application) -or (Test-Path -LiteralPath $MasterMusicUninstallKey)) {
            throw 'Installation remains after uninstall.'
        }
        Assert-Projects $projects
        Write-Host 'PASS: reinstall and uninstall preserved the Windows test projects.'
        if ($upgrade) {
            $proof = [ordered]@{
                result = 'PASS'
                commit = $commit
                lock = $lock
                preview_sha256 = $PreviewSha256.ToLowerInvariant()
            }
            $proof | ConvertTo-Json -Depth 4 -Compress |
                Set-Content -LiteralPath (Join-Path $fixtures '10b.json') -Encoding Ascii
        }
    }
} finally {
    $env:MUSIC_SMOKE_FIXTURE_PARENT = $previousFixtureParent
    if ($ownsFixtures) { Remove-Item -LiteralPath $fixtures -Recurse -Force }
}
