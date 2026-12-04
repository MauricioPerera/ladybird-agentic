param(
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{40}$')][string]$Commit,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{40}$')][string]$PreviousCommit,
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][string]$ZipChecksum,
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$InstallerChecksum,
    [Parameter(Mandatory)][string]$PreviousInstaller,
    [Parameter(Mandatory)][string]$PreviousChecksum,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$Python = 'python.exe'
)

$ErrorActionPreference = 'Stop'
$Commit = $Commit.ToLowerInvariant()
$PreviousCommit = $PreviousCommit.ToLowerInvariant()
$runId = [guid]::NewGuid().ToString('N')
$run = (New-Item -ItemType Directory -Path (Join-Path $OutputDirectory "$Commit\$runId") -Force).FullName
$resultPath = Join-Path $run 'verification.json'
$inventory = Join-Path $run 'zip-payload.json'
$result = [ordered]@{
    schema_version = 1
    commit = $Commit
    previous_commit = $PreviousCommit
    run_id = $runId
    started_at = [datetime]::UtcNow.ToString('o')
    status = 'failed'
    upgrade = @{ status = 'not_run' }
}
$account = $null
$staging = $null
$launcher = $null

try {
    if (!$IsWindows -or ![Environment]::Is64BitProcess -or !(Get-Process -Id $PID).SessionId) {
        throw 'Run with 64-bit PowerShell 7 in an interactive Windows desktop session.'
    }
    $identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run from an elevated PowerShell session to create the temporary standard account.'
    }
    if ($Commit -ceq $PreviousCommit) { throw 'Use two distinct compiled revisions to test an upgrade.' }
    $pythonPath = Get-Command $Python -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $files = @($Zip, $ZipChecksum, $Installer, $InstallerChecksum, $PreviousInstaller, $PreviousChecksum) |
        ForEach-Object { (Get-Item -LiteralPath $_).FullName }
    $helper = Join-Path $PSScriptRoot 'verify_release.py'
    $proof = & $pythonPath -I $helper packages $Commit @files $inventory
    $code = $LASTEXITCODE
    if ($proof) { $result.packages = $proof | ConvertFrom-Json }
    if ($code -ne 0 -or $result.packages.status -ne 'passed') {
        throw "Package verification failed. $($result.packages.error)"
    }

    $stagingRoot = (Resolve-Path -LiteralPath $env:ProgramData).Path
    $stageName = "LadybirdReleaseVerify-$runId"
    $staging = (New-Item -ItemType Directory -Path (Join-Path $stagingRoot $stageName)).FullName
    $logs = (New-Item -ItemType Directory -Path (Join-Path $staging 'logs')).FullName
    Copy-Item -LiteralPath $files[2] -Destination (Join-Path $staging 'current.exe')
    Copy-Item -LiteralPath $files[4] -Destination (Join-Path $staging 'previous.exe')
    foreach ($file in @($helper, (Join-Path $PSScriptRoot 'verify-upgrade.ps1'), $inventory)) {
        Copy-Item -LiteralPath $file -Destination $staging
    }
    [ordered]@{
        commit = $Commit
        previous_commit = $PreviousCommit
        installer_hash = $result.packages.artifacts.installer.sha256
        previous_hash = $result.packages.artifacts.previous_installer.sha256
        python = $pythonPath
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $staging 'inputs.json') -Encoding utf8

    $name = 'LBRelease' + $runId.Substring(0, 10)
    $password = ConvertTo-SecureString ('A9!-' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $account = New-LocalUser -Name $name -Password $password -Description 'Temporary Ladybird release verification'
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    if (!(Get-LocalGroupMember -Group $users | Where-Object SID -eq $account.SID)) {
        Add-LocalGroupMember -Group $users -Member $account
    }
    & icacls.exe $staging /grant ("*{0}:(OI)(CI)(RX)" -f $account.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the test account access to the staging directory.' }
    & icacls.exe $logs /grant ("*{0}:(OI)(CI)(M)" -f $account.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the test account access to its logs.' }

    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $worker = Join-Path $staging 'verify-upgrade.ps1'
    $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', ('"{0}"' -f $worker),
        '-AccountSid', $account.SID.Value)
    $options = @{
        FilePath = (Get-Process -Id $PID).Path
        Credential = $credential
        LoadUserProfile = $true
        WorkingDirectory = $staging
        ArgumentList = $arguments
        WindowStyle = 'Hidden'
        PassThru = $true
        RedirectStandardOutput = Join-Path $logs 'worker.log'
        RedirectStandardError = Join-Path $logs 'worker-errors.log'
    }
    $result.upgrade = @{ status = 'failed' }
    $launcher = Start-Process @options
    if (!$launcher.WaitForExit(360000)) { throw 'The upgrade test exceeded its six-minute deadline.' }
    $upgradePath = Join-Path $logs 'upgrade.json'
    if (Test-Path -LiteralPath $upgradePath) { $result.upgrade = Get-Content -LiteralPath $upgradePath -Raw | ConvertFrom-Json }
    if ($launcher.ExitCode -ne 0 -or $result.upgrade.status -ne 'passed') {
        throw "The isolated upgrade verification failed. $($result.upgrade.error)"
    }
    $result.status = 'passed'
} catch {
    $result.error = $_.Exception.Message
} finally {
    $cleanupErrors = @()
    try {
        if ($launcher -and !$launcher.HasExited) { $launcher.Kill($true); $launcher.WaitForExit() }
        if ($logs) {
            $runLogs = (New-Item -ItemType Directory -Path (Join-Path $run 'logs')).FullName
            Get-ChildItem -LiteralPath $logs -File | Where-Object { !$_.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) } |
                Copy-Item -Destination $runLogs
        }
    } catch {
        $cleanupErrors += $_.Exception.Message
    }
    if ($account) {
        try {
            if ($profile = Get-CimInstance Win32_UserProfile -Filter ("SID='{0}'" -f $account.SID.Value)) {
                $profilesRoot = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList').ProfilesDirectory
                $expected = Join-Path $profilesRoot $name
                if ($profile.Loaded -or $profile.Special -or [IO.Path]::GetFullPath($profile.LocalPath) -ine [IO.Path]::GetFullPath($expected)) {
                    throw 'Could not safely remove the temporary account profile.'
                }
                Remove-CimInstance -InputObject $profile
            }
        } catch {
            $cleanupErrors += $_.Exception.Message
        }
        try { Remove-LocalUser -SID $account.SID } catch { $cleanupErrors += $_.Exception.Message }
    }
    if ($staging) {
        try {
            $resolved = (Resolve-Path -LiteralPath $staging).Path
            if ((Split-Path -Parent $resolved) -ine $stagingRoot -or (Split-Path -Leaf $resolved) -cne $stageName) {
                throw 'Unexpected staging directory.'
            }
            Remove-Item -LiteralPath $resolved -Recurse -Force
        } catch {
            $cleanupErrors += $_.Exception.Message
        }
    }
    if ($cleanupErrors.Count) {
        $result.cleanup_errors = $cleanupErrors
        $result.status = 'failed'
    }
    $result.finished_at = [datetime]::UtcNow.ToString('o')
    $result | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $resultPath -Encoding utf8
}

Write-Output "$($result.status): $resultPath"
if ($result.status -ne 'passed') { exit 1 }
