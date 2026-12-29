# PowerShell 7. Only use a fresh, disposable Windows runner.
param([string] $Tag = '')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true') { throw 'Use an isolated Windows Actions runner.' }
$repo = Split-Path $PSScriptRoot
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -notin @('x64', 'arm64')) { throw "Unsupported OS architecture $arch" }
$manifest = Get-Content -Raw -LiteralPath "$repo\scripts\windows.json" | ConvertFrom-Json
$zip = "ANY-MIXING-Windows-$arch.zip"
$test = Join-Path $env:RUNNER_TEMP "Микс & тест (2026)! $([Guid]::NewGuid().ToString('N').Substring(0,8))"
$dir = Join-Path $test 'any@mixing'
New-Item -ItemType Directory -Path $test | Out-Null
Write-Host "Testing $zip under $([Environment]::OSVersion) on $arch"
# Only the source-tree tests and packager need npm. The extracted app runs
# separately with the restricted PATH below, outside the checkout.
& npm.cmd ci --prefix $repo --omit=dev --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Source test dependency installation failed' }
function Check-Hash([string]$File, [string]$Expected) {
    if (!$Expected -or (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Expected) {
        throw "Unexpected SHA-256 for $File"
    }
}
if ($Tag) {
    if ($Tag -notmatch '^v\d+\.\d+\.\d+(-[a-z0-9.-]+)?$') { throw 'Invalid release tag' }
    $release = Invoke-RestMethod "https://api.github.com/repos/$env:GITHUB_REPOSITORY/releases/tags/$Tag"
    $asset = $release.assets | Where-Object name -eq $zip
    if (!$asset -or $asset.digest -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Missing release or digest' }
    $archive = Join-Path $test $zip
    Invoke-WebRequest "https://github.com/$env:GITHUB_REPOSITORY/releases/download/$Tag/$zip" -OutFile $archive -MaximumRetryCount 2
    Check-Hash $archive $asset.digest.Substring(7)
    Write-Host "Verified GitHub release $Tag / $zip / $($asset.digest)"
} else {
    if (!(Test-Path "$repo\dist\index.html")) { throw 'Specify a release tag, or use a branch with prebuilt dist.' }
    & python "$repo\scripts\windows.py" --arch $arch
    if ($LASTEXITCODE) { throw 'ZIP build failed' }
    $archive = "$repo\release\$zip"
}
Expand-Archive -LiteralPath $archive -DestinationPath $test
$node = "$dir\runtime\node.exe"
$ytdlp = "$dir\yt-dlp\yt-dlp.exe"
$cmd = "$dir\ANY@MIXING.cmd"
Check-Hash $node $manifest.$arch.nodeHash
Check-Hash $ytdlp $manifest.$arch.ytHash
Check-Hash "$dir\runtime\LICENSE" $manifest.licenseHash
$system = [Environment]::SystemDirectory
$env:PATH = $system
$env:TEMP = $env:TMP = (New-Item -ItemType Directory -Path "$test\Временные !").FullName
if (Get-Command node,python,npm,yt-dlp -ErrorAction SilentlyContinue) { throw 'Found system software in PATH' }
if ((& $node -p "process.arch + '-' + process.versions.node") -ne "$arch-$($manifest.node)") { throw 'Wrong Node build' }
if ((& $ytdlp --ignore-config --version) -ne $manifest.ytDlp) { throw 'Wrong yt-dlp build' }
Write-Host "PASS portable Node $($manifest.node) and yt-dlp $($manifest.ytDlp) on $arch with only System32 in PATH"
& $node --test "$repo/tests/*.test.mjs"
if ($LASTEXITCODE) { throw 'Unit test failure' }

function Start-Mixer([string]$Label) {
    $options = @{
        FilePath = "$system\cmd.exe"
        ArgumentList = '/d /s /c ""' + $cmd + '""'
        WorkingDirectory = $env:RUNNER_TEMP
        WindowStyle = 'Hidden'
        RedirectStandardOutput = "$test\$Label.log"
        RedirectStandardError = "$test\$Label.err"
    }
    Start-Process @options -PassThru
}
function Stop-Mixer($Process) {
    if ($Process -and !$Process.HasExited) { $Process.Kill($true); $Process.WaitForExit(10000) | Out-Null }
}
Push-Location -LiteralPath $dir
try {
    $launcher = Start-Mixer 'first'
    for ($i=0; $i -lt 100; $i++) {
        $log = Get-Content -Raw -LiteralPath "$test\first.log"
        if ($log -match 'http://127\.0\.0\.1:\d+/') { $env:BASE = $Matches[0]; break }
        if ($launcher.HasExited) { throw 'Launcher exited before starting the server' }
        Start-Sleep -Milliseconds 200
    }
    if (!$env:BASE) { throw 'No local server address' }
    Write-Host "PASS ANY@MIXING.cmd from a different working directory at $env:BASE"
    # Check the window the CMD itself opened before any headless tests run.
    # A browser process alone can still be parked on its welcome screen.
    $deadline = [DateTime]::UtcNow.AddSeconds(35)
    do {
        $mixerWindow = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowTitle -like '*ANY@MIXING*' } | Select-Object -First 1
        if ($mixerWindow) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (!$mixerWindow) { throw 'No mixer tab opened by the launcher' }
    Write-Host "PASS automatic browser launch in $($mixerWindow.ProcessName)"
    $second = Start-Mixer 'second'
    if (!$second.WaitForExit(20000) -or $second.ExitCode -ne 0) { throw 'Repeat launch failed' }
    if (!(Select-String -Quiet -SimpleMatch -Pattern $env:BASE -LiteralPath "$test\second.log")) { throw 'Wrong second URL' }
    Write-Host 'PASS repeat launch reused the same port'
    & $node "$repo\tests\server.mjs"
    if ($LASTEXITCODE) { throw 'Server tests failed' }
    & $node "$repo\tests\portable.mjs"
    if ($LASTEXITCODE) { throw 'Portable integration test failure' }
    $browsers = @{
        'chrome' = 'Google\Chrome\Application\chrome.exe'
        'edge' = 'Microsoft\Edge\Application\msedge.exe'
    }
    $roots = @($env:ProgramFiles, [Environment]::GetFolderPath('ProgramFilesX86'), $env:LOCALAPPDATA)
    $tested = 0
    Write-Host "Physical or virtual sound devices reported by Windows: $(@(Get-CimInstance Win32_SoundDevice).Count)"
    foreach ($name in $browsers.Keys) {
        $exe = $roots | Where-Object { $_ } | ForEach-Object { Join-Path $_ $browsers[$name] } |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        if (!$exe) { continue }
        & $node "$repo\tests\browser\portable.mjs" $exe $name
        if ($LASTEXITCODE) { throw "$name tests failed" }
        $tested++
    }
    if (!$tested) { throw 'Chrome or Edge required' }
    Stop-Mixer $launcher
    if ($env:BASE -eq 'http://127.0.0.1:4174/') {
        $occupant = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 4174)
        $occupant.Start()
        try {
            $fallback = Start-Mixer 'fallback'
            for ($i=0; $i -lt 100; $i++) {
                $log = Get-Content -Raw -LiteralPath "$test\fallback.log"
                if ($log -match 'http://127\.0\.0\.1:417[5-9]/') {
                    $other = $Matches[0]
                    break
                }
                Start-Sleep -Milliseconds 200
            }
            if (!$other -or (Invoke-WebRequest -Method Head -Uri $other).Headers['X-Any-Mixing'][0] -ne 'local-v1') {
                throw 'No fallback server'
            }
            Write-Host "PASS occupied port fallback to $other"
        } finally {
            $occupant.Stop()
            Stop-Mixer $fallback
        }
    }
} finally {
    Stop-Mixer $second
    Stop-Mixer $launcher
    Pop-Location
    if (Test-Path -LiteralPath "$dir\test-output\windows") {
        New-Item -ItemType Directory -Force -Path "$repo\test-output" | Out-Null
        Copy-Item -LiteralPath "$dir\test-output\windows" -Destination "$repo\test-output" -Recurse
    }
    Get-ChildItem -LiteralPath $test -File | Where-Object Extension -in '.log','.err' | ForEach-Object { Get-Content -LiteralPath $_.FullName }
}
