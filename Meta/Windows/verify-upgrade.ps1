# Runs under the disposable standard Windows account created by verify-release.ps1.
param([Parameter(Mandatory)][string]$AccountSid)

$ErrorActionPreference = 'Stop'
$state = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'inputs.json') | ConvertFrom-Json
$helper = Join-Path $PSScriptRoot 'verify_release.py'
$logs = Join-Path $PSScriptRoot 'logs'
$installKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E8C3B4E-2B2F-4F29-9A63-1D6B688E2B01}_is1'
$profileName = 'release-verification'
$report = [ordered]@{ status = 'failed'; browser = [ordered]@{} }
$browser = $null
$server = $null

function Invoke-Installer([string]$Stage, [string]$ExpectedHash) {
    $installer = Join-Path $PSScriptRoot "$Stage.exe"
    if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ine $ExpectedHash) {
        throw "The staged $Stage installer SHA-256 changed."
    }
    $log = Join-Path $logs "$Stage-setup.log"
    $arguments = @('/CURRENTUSER', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/LANG=english',
        '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS', '/TASKS=', ('/LOG="{0}"' -f $log))
    $setup = Start-Process -FilePath $installer -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    $report["$($Stage)_installer_exit_code"] = $setup.ExitCode
    if ($setup.ExitCode -ne 0 -or !(Select-String -LiteralPath $log -SimpleMatch '64-bit install mode: Yes')) {
        throw "The $Stage installer did not complete in x64 mode."
    }
    return Get-ItemProperty -LiteralPath $installKey
}

function Get-ProfileFiles {
    $files = [ordered]@{}
    foreach ($root in @('config', 'data')) {
        $directory = if ($root -eq 'config') { $config } else { $data }
        foreach ($file in (Get-ChildItem -LiteralPath $directory -File -Recurse -Force | Sort-Object FullName)) {
            $relative = $file.FullName.Substring($directory.Length + 1).Replace('\', '/')
            $files["$root/$relative"] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    return $files
}

function Assert-ProfileMetadata {
    $settings = Get-Content -LiteralPath (Join-Path $config 'Settings.json') -Raw | ConvertFrom-Json
    if ($settings.firstRunComplete -ne $true -or $settings.appearance.showMenuBar -ne $true -or
        $settings.backgroundNetworking.enabled -ne $false) { throw 'The synthetic settings are missing.' }
    $bookmarks = Get-Content -LiteralPath (Join-Path $config 'Bookmarks.json') -Raw | ConvertFrom-Json
    $items = @($bookmarks.items | Where-Object id -eq 'release-verification-bookmark')
    if ($items.Count -ne 1 -or $items[0].title -cne 'Synthetic upgrade bookmark' -or $items[0].url -cne "$origin/seed") {
        throw 'The synthetic bookmark is missing.'
    }
}

function Get-OldVisit {
    $entry = & $state.python -I $helper history (Join-Path $data 'History.db') "$origin/seed"
    if ($LASTEXITCODE -ne 0) { throw 'The old history visit could not be read.' }
    return ($entry | ConvertFrom-Json)
}

function Test-Browser([string]$Stage) {
    $options = @{
        FilePath = $exe
        ArgumentList = @("--profile=$profileName", "$origin/$Stage")
        WorkingDirectory = Split-Path $exe
        PassThru = $true
        RedirectStandardOutput = Join-Path $logs "$Stage-browser.log"
        RedirectStandardError = Join-Path $logs "$Stage-browser-errors.log"
    }
    $proc = Start-Process @options
    $script:browser = $proc
    $deadline = [datetime]::UtcNow.AddSeconds(45)
    $proofPath = Join-Path $logs "$Stage-browser.json"
    $proof = $null
    do {
        Start-Sleep -Milliseconds 250
        $proc.Refresh()
        if ($proc.HasExited) { throw "$Stage browser exited during startup with $($proc.ExitCode)." }
        $title = $proc.MainWindowTitle
        if ($title -like "*Upgrade check $Stage PASS*" -and (Test-Path -LiteralPath $proofPath)) {
            $proof = Get-Content -LiteralPath $proofPath -Raw | ConvertFrom-Json
            break
        }
    } until ($title -like "*Upgrade check $Stage FAIL*" -or [datetime]::UtcNow -ge $deadline)
    $report.browser[$Stage] = [ordered]@{ title = $title; data = $proof }
    if ($Stage -eq 'updated' -and $null -ne $proof) {
        $forwardLog = Join-Path $logs 'updated-reopen.log'
        $forwarding = @{
            FilePath = $exe
            ArgumentList = @("--profile=$profileName", 'about:blank')
            WorkingDirectory = Split-Path $exe
            WindowStyle = 'Hidden'
            PassThru = $true
            RedirectStandardOutput = $forwardLog
            RedirectStandardError = Join-Path $logs 'updated-reopen-errors.log'
        }
        $duplicate = Start-Process @forwarding
        try {
            if (!$duplicate.WaitForExit(15000) -or $duplicate.ExitCode -ne 0 -or
                !(Select-String -LiteralPath $forwardLog -SimpleMatch 'Opening in existing process') -or $proc.HasExited) {
                throw 'The updated browser did not forward a second launch to the existing window.'
            }
            $report.browser[$Stage].forwarded_second_launch = $true
        } finally {
            if (!$duplicate.HasExited) { $duplicate.Kill() }
        }
    }
    if (!$proc.CloseMainWindow() -or !$proc.WaitForExit(15000)) { throw "$Stage browser did not close normally." }
    $report.browser[$Stage].exit_code = $proc.ExitCode
    if ($proc.ExitCode -ne 0 -or !$proof.cookie -or !$proof.storage -or ($Stage -ne 'seed' -and !$proof.sentCookie)) {
        throw "$Stage browser did not render the fixture and read the expected data."
    }
}

try {
    if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $AccountSid) { throw 'Unexpected Windows account.' }
    $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$AccountSid"
    $env:USERPROFILE = (Get-ItemProperty -LiteralPath $profileKey).ProfileImagePath
    $env:USERNAME = Split-Path -Leaf $env:USERPROFILE
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
    $env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'
    $env:TMP = $env:TEMP
    if (!(Test-Path -LiteralPath $env:USERPROFILE -PathType Container) -or (Test-Path -LiteralPath $installKey)) {
        throw 'The disposable Windows account is not clean.'
    }
    New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null

    $previous = Invoke-Installer 'previous' $state.previous_hash
    $installation = $previous.InstallLocation.TrimEnd('\')
    if ($installation -ine (Join-Path $env:LOCALAPPDATA 'Programs\Ladybird Agentic')) {
        throw 'The previous installer did not use the disposable account.'
    }
    $exe = Join-Path $installation 'bin\Ladybird.exe'
    & $state.python -I $helper runtime $installation $state.previous_commit
    if ($LASTEXITCODE -ne 0) { throw "The previous installer payload did not match commit $($state.previous_commit)." }
    $report.previous_embedded_commit = $state.previous_commit

    $server = Start-Process -FilePath $state.python -ArgumentList @('-I', ('"{0}"' -f $helper), 'fixture', ('"{0}"' -f $logs)) -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $logs 'loopback.log')
    $portPath = Join-Path $logs 'port.txt'
    $deadline = [datetime]::UtcNow.AddSeconds(20)
    while (!(Test-Path -LiteralPath $portPath) -and !$server.HasExited -and [datetime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 200 }
    $port = Get-Content -LiteralPath $portPath -Raw
    if ($port -notmatch '^\d+$') { throw 'The loopback fixture did not report its port.' }
    $origin = "http://127.0.0.1:$port"
    $health = Invoke-WebRequest -Uri "$origin/ready" -NoProxy -TimeoutSec 5
    if ($health.StatusCode -ne 204) { throw 'The loopback fixture did not respond.' }

    $config = Join-Path $env:APPDATA "Ladybird\Profiles\$profileName"
    $data = Join-Path $env:LOCALAPPDATA "Ladybird\Profiles\$profileName"
    New-Item -ItemType Directory -Path $config | Out-Null
    '{"firstRunComplete":true,"appearance":{"showMenuBar":true},"backgroundNetworking":{"enabled":false}}' |
        Set-Content -LiteralPath (Join-Path $config 'Settings.json') -Encoding ascii
    @{ items = @(@{ type = 'bookmark'; id = 'release-verification-bookmark'; title = 'Synthetic upgrade bookmark'; url = "$origin/seed" }) } |
        ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $config 'Bookmarks.json') -Encoding ascii

    Test-Browser 'seed'
    Test-Browser 'baseline'
    $oldVisit = Get-OldVisit
    Assert-ProfileMetadata
    $before = Get-ProfileFiles
    $report.profile_files = $before.Count

    $current = Invoke-Installer 'current' $state.installer_hash
    $report.same_installation = ($current.InstallLocation -ieq $previous.InstallLocation -and $current.UninstallString -ieq $previous.UninstallString)
    if (!$report.same_installation) { throw 'The installer did not update the same installation in place.' }
    $after = Get-ProfileFiles
    $report.changed_or_removed_profile_files = @($before.Keys | Where-Object { !$after.Contains($_) -or $before[$_] -cne $after[$_] })
    $report.added_profile_files = @($after.Keys | Where-Object { !$before.Contains($_) })
    if ($report.changed_or_removed_profile_files.Count -or $report.added_profile_files.Count) {
        throw 'The installer modified the synthetic profile.'
    }

    $count = & $state.python -I $helper runtime $installation $state.commit --inventory (Join-Path $PSScriptRoot 'zip-payload.json')
    if ($LASTEXITCODE -ne 0) { throw "The installed payload did not match commit $($state.commit) and the portable ZIP." }
    $report.installer_embedded_commit = $state.commit
    $report.installed_files_matching_zip = [int]$count

    Test-Browser 'updated'
    Assert-ProfileMetadata
    $report.settings_preserved = $true
    $report.bookmark_preserved = $true
    $report.history_preserved = (ConvertTo-Json -InputObject $oldVisit -Compress) -ceq (ConvertTo-Json -InputObject (Get-OldVisit) -Compress)
    if (!$report.history_preserved) { throw 'The original history entry changed.' }
    $report.status = 'passed'
} catch {
    $report.error = $_.Exception.Message
} finally {
    if ($browser -and !$browser.HasExited) { $browser.Kill($true); $browser.WaitForExit() }
    if ($server -and !$server.HasExited) { $server.Kill($true); $server.WaitForExit() }
    $report | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath (Join-Path $logs 'upgrade.json') -Encoding utf8
}

if ($report.status -ne 'passed') { exit 1 }
