# Verify a Windows x64 release locally

Run `verify-release.ps1` from an elevated 64-bit PowerShell 7 session on the Windows desktop. Python 3.11 or later must be available to the temporary standard user. Use installers you trust and checksum files obtained independently of the copies being tested. The checksum format is the one published with the releases, with one SHA-256 and its filename per line. A single checksum file may list several assets.

Pass the full build commit for the candidate and for the installed baseline.

```powershell
$release = @{
    Commit = '<40-character candidate commit>'
    PreviousCommit = '<40-character previous commit>'
    Zip = 'D:\packages\candidate-portable.zip'
    ZipChecksum = 'D:\packages\candidate-portable.zip.sha256'
    Installer = 'D:\packages\candidate-setup.exe'
    InstallerChecksum = 'D:\packages\candidate-setup.exe.sha256'
    PreviousInstaller = 'D:\packages\previous-setup.exe'
    PreviousChecksum = 'D:\packages\previous-setup.exe.sha256'
    OutputDirectory = 'D:\verification\windows'
}
.\Meta\Windows\verify-release.ps1 @release
```

The verifier checks the three SHA-256 values and reads the embedded commit from the x64 `Ladybird.exe` and `lagom-webview.dll` in the portable ZIP. It verifies the previous installer's embedded commit after installation, then updates that installation in place. Every file in the candidate ZIP must match its installed counterpart.

The test creates a disposable Windows account and serves a fixture on `127.0.0.1`. It opens a named browser profile with a synthetic bookmark and settings, records a history entry, and verifies that a persistent cookie and `localStorage` survive a restart on the old version. It compares profile files before and immediately after installation, then checks that the new browser launches and reads the same data. The verifier uses the existing installers and runs locally.

The command returns exit code 1 when a check fails. Each run saves `verification.json` under `<OutputDirectory>/<Commit>/<run-id>/` with the exact commits, artifact hashes, and the upgrade verdict. The ZIP inventory and test logs from that run are kept alongside the JSON. The temporary Windows account and its profile are removed when the test ends.
