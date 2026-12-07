#requires -Version 7.0
<#
Only for a new GitHub-hosted Windows runner. Never run on a user's desktop.
Exit codes: 0 = passed, 1 = failed, 2 = window verification incomplete.
No services are configured or started. NSIS is tested before MSI, with uninstall
between them. Same-version reinstall is not a cross-version upgrade test.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $InstallerDirectory,
    [Parameter(Mandatory)][string] $ReportDirectory,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]+$')][string] $SourceRunId,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string] $SourceCommit
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ReportDirectory = [IO.Path]::GetFullPath($ReportDirectory)
New-Item -ItemType Directory -Path $ReportDirectory -Force | Out-Null
$script:results = [Collections.Generic.List[object]]::new()
$script:ownedHub = $null
$script:sentinels = @{}
$report = [ordered]@{
    started_at = [DateTime]::UtcNow.ToString('o')
    source_run_id = $SourceRunId
    source_commit = $SourceCommit
    version = '0.5.2'
    status = 'failed'
    results = $script:results
    boundaries = @('No real services or terminals started.',
        'No cross-version upgrade, interactive installer, tray/icon appearance or human acceptance tested.')
}

function Add-Result([string] $Name, [string] $Status, $Details) {
    $script:results.Add([pscustomobject]@{
        check = $Name; status = $Status; details = $Details
        at = [DateTime]::UtcNow.ToString('o')
    })
    Write-Host "$Status $Name"
}

function Assert-Check([bool] $Condition, [string] $Name, $Details) {
    if (-not $Condition) {
        Add-Result $Name 'failed' $Details
        throw "$Name failed: $($Details | ConvertTo-Json -Depth 5 -Compress)"
    }
    Add-Result $Name 'passed' $Details
}

function Get-HubRegistration {
    foreach ($scope in @('HKCU', 'HKLM')) {
        foreach ($branch in @('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
                'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
            $root = "${scope}:\$branch"
            if (-not (Test-Path -LiteralPath $root)) { continue }
            foreach ($key in Get-ChildItem -LiteralPath $root) {
                $entry = Get-ItemProperty -LiteralPath $key.PSPath
                $name = $entry.PSObject.Properties['DisplayName']
                if ($key.PSChildName -ne 'Local Console Hub' -and
                    (-not $name -or $name.Value -notlike 'Local Console Hub*')) { continue }
                $values = @{}
                foreach ($field in @('DisplayVersion', 'InstallLocation', 'UninstallString', 'WindowsInstaller')) {
                    $property = $entry.PSObject.Properties[$field]
                    $values[$field] = if ($property) { $property.Value } else { $null }
                }
                [pscustomobject]@{
                    scope = $scope; key = $key.Name; id = $key.PSChildName
                    version = $values.DisplayVersion; location = $values.InstallLocation
                    uninstall = $values.UninstallString; windows_installer = $values.WindowsInstaller
                }
            }
        }
    }
}

function Get-HubShortcut {
    foreach ($folder in @('Programs', 'CommonPrograms', 'DesktopDirectory', 'CommonDesktopDirectory')) {
        $root = [Environment]::GetFolderPath([Environment+SpecialFolder]::$folder)
        if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
        Get-ChildItem -LiteralPath $root -Filter '*.lnk' -File -Recurse |
            Where-Object { $_.BaseName -like 'Local Console Hub*' }
    }
}

function Test-Sentinels([string] $Stage) {
    foreach ($path in $script:sentinels.Keys) {
        $same = (Test-Path -LiteralPath $path -PathType Leaf) -and
            [Linq.Enumerable]::SequenceEqual[byte]($script:sentinels[$path], [IO.File]::ReadAllBytes($path))
        Assert-Check $same "$Stage data preserved" $path
    }
}

function Invoke-Installer([string] $File, [string] $Arguments, [string] $Name, [int[]] $AllowedCodes = @(0)) {
    # Start-Process joins ArgumentList with spaces; callers supply one correctly
    # quoted string, including the MSI path and /l*v log path.
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory $ReportDirectory -PassThru
    if (-not $process.WaitForExit(300000)) {
        $process.Kill($true)
        throw "$Name timed out after 300 seconds; its process tree was stopped."
    }
    $process.Refresh()
    Assert-Check ($process.ExitCode -in $AllowedCodes) $Name @{
        executable = $File; arguments = $Arguments; exit_code = $process.ExitCode
        reboot_required = ($process.ExitCode -eq 3010)
    }
}

function Stop-OwnedHub {
    if ($null -eq $script:ownedHub) { return }
    $script:ownedHub.Refresh()
    if (-not $script:ownedHub.HasExited) {
        $script:ownedHub.Kill($true)
        Assert-Check ($script:ownedHub.WaitForExit(15000)) 'owned Hub tree stopped' $script:ownedHub.Id
    }
    $script:ownedHub.Dispose()
    $script:ownedHub = $null
}

function Test-Installed([string] $Kind, [string] $Directory) {
    $exe = Join-Path $Directory 'local-console-hub.exe'
    Assert-Check (Test-Path -LiteralPath $exe -PathType Leaf) "$Kind executable" $exe
    $version = (Get-Item -LiteralPath $exe).VersionInfo
    Assert-Check ($version.ProductName -eq 'Local Console Hub' -and
        $version.FileVersion -match '^0\.4\.1(?:\.0)?$' -and
        $version.ProductVersion -match '^0\.4\.1(?:\.0)?$') "$Kind version resources" @{
        product = $version.ProductName; file_version = $version.FileVersion; product_version = $version.ProductVersion
    }
    $entries = @(Get-HubRegistration)
    $scope = if ($Kind -eq 'NSIS') { 'HKCU' } else { 'HKLM' }
    Assert-Check ($entries.Count -eq 1 -and $entries[0].scope -eq $scope -and
        $entries[0].version -match '^0\.4\.1(?:\.0)?$' -and $entries[0].uninstall) "$Kind registration" $entries
    if ($Kind -eq 'NSIS') {
        Assert-Check ($entries[0].location.Trim('"').TrimEnd('\') -eq $Directory.TrimEnd('\') -and
            $entries[0].uninstall -like '*uninstall.exe*') 'NSIS registered install path' $entries[0]
    } else {
        Assert-Check ($entries[0].windows_installer -eq 1 -and
            $entries[0].id -match '^\{[0-9A-F-]{36}\}$') 'MSI machine registration' $entries[0]
    }
    $links = @(Get-HubShortcut)
    Assert-Check ($links.Count -gt 0) "$Kind shortcuts exist" @($links | ForEach-Object FullName)
    $shell = New-Object -ComObject WScript.Shell
    try {
        foreach ($link in $links) {
            $shortcut = $shell.CreateShortcut($link.FullName)
            Assert-Check ($shortcut.TargetPath -eq $exe -and
                (Test-Path -LiteralPath $shortcut.TargetPath -PathType Leaf)) "$Kind readable shortcut target" @{
                shortcut = $link.FullName; target = $shortcut.TargetPath; working_directory = $shortcut.WorkingDirectory
            }
        }
    } finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null }
    Test-Sentinels "$Kind installed"
}

function Test-HubLaunch([string] $Kind, [string] $Directory) {
    $exe = Join-Path $Directory 'local-console-hub.exe'
    $script:ownedHub = Start-Process -FilePath $exe -WorkingDirectory $Directory -PassThru
    $observed = $false
    $lastWindow = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 500
        $script:ownedHub.Refresh()
        Assert-Check (-not $script:ownedHub.HasExited) "$Kind process alive" @{ pid = $script:ownedHub.Id; executable = $exe }
        $lastWindow = @{
            pid = $script:ownedHub.Id; title = $script:ownedHub.MainWindowTitle
            handle = $script:ownedHub.MainWindowHandle.ToInt64(); responding = $script:ownedHub.Responding
            session_id = $script:ownedHub.SessionId; input_desktop_readable = $script:desktopReadable
        }
        if ($lastWindow.handle -ne 0 -and $lastWindow.title -eq 'Local Console Hub' -and $lastWindow.responding) {
            $observed = $true
            break
        }
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($observed) {
        Start-Sleep -Seconds 5
        $script:ownedHub.Refresh()
        Assert-Check (-not $script:ownedHub.HasExited -and $script:ownedHub.Responding -and
            $script:ownedHub.MainWindowTitle -eq 'Local Console Hub') "$Kind responsive window persisted" $lastWindow
    } elseif (-not $script:desktopReadable -and $lastWindow.handle -eq 0) {
        Add-Result "$Kind window title and Responding" 'unverified' $lastWindow
    } else {
        Assert-Check $false "$Kind window title and Responding" $lastWindow
    }
    Test-Sentinels "$Kind launched"
}

function Wait-Uninstalled([string] $Kind, [string] $Directory) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        $exeExists = Test-Path -LiteralPath (Join-Path $Directory 'local-console-hub.exe')
        $entries = @(Get-HubRegistration)
        $links = @(Get-HubShortcut)
        if (-not $exeExists -and $entries.Count -eq 0 -and $links.Count -eq 0) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    Assert-Check (-not $exeExists -and $entries.Count -eq 0 -and $links.Count -eq 0) "$Kind uninstall removed program, registration and shortcuts" @{
        executable_remains = $exeExists; registration = $entries; shortcuts = @($links | ForEach-Object FullName)
    }
    Test-Sentinels "$Kind uninstalled"
}

try {
    Assert-Check ($IsWindows -and $env:GITHUB_ACTIONS -eq 'true' -and
        $env:RUNNER_ENVIRONMENT -eq 'github-hosted' -and $env:RUNNER_OS -eq 'Windows') 'clean hosted runner only' @{
        runner_environment = $env:RUNNER_ENVIRONMENT; runner_os = $env:RUNNER_OS
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    Assert-Check ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'runner already administrator' $identity.Name
    $userInstall = Join-Path $env:LOCALAPPDATA 'Local Console Hub'
    $machineInstall = Join-Path $env:ProgramFiles 'Local Console Hub'
    $configRoot = Join-Path $env:APPDATA 'LocalConsoleHub'
    $dataRoot = Join-Path $env:LOCALAPPDATA 'LocalConsoleHub'
    $existing = @(Get-HubRegistration)
    $running = @(Get-Process -Name 'local-console-hub' -ErrorAction SilentlyContinue)
    Assert-Check ($existing.Count -eq 0 -and $running.Count -eq 0 -and
        @(Get-HubShortcut).Count -eq 0) 'no existing Hub installation or process' @{
        registration = $existing; processes = @($running | ForEach-Object Id)
    }
    foreach ($path in @($userInstall, $machineInstall, (Join-Path ${env:ProgramFiles(x86)} 'Local Console Hub'),
            $configRoot, $dataRoot, (Join-Path $env:LOCALAPPDATA 'com.localconsolehub.hub'),
            (Join-Path $env:APPDATA 'com.localconsolehub.hub'))) {
        Assert-Check (-not (Test-Path -LiteralPath $path)) 'no existing installation or user data' $path
    }
    $InstallerDirectory = (Resolve-Path -LiteralPath $InstallerDirectory).Path
    $nsis = @(Get-ChildItem -LiteralPath $InstallerDirectory -Recurse -File -Filter '*_0.5.2_x64-setup.exe')
    $msi = @(Get-ChildItem -LiteralPath $InstallerDirectory -Recurse -File -Filter '*_0.5.2_x64_en-US.msi')
    Assert-Check ($nsis.Count -eq 1 -and $msi.Count -eq 1) 'one installer of each type for 0.5.2 x64' @{
        nsis = @($nsis | ForEach-Object FullName); msi = @($msi | ForEach-Object FullName)
    }

    # PowerShell's bundled compiler is sufficient; no Rust or SDK installation.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class InstallerAcceptanceDesktop {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    public static extern bool CloseDesktop(IntPtr desktop);
}
'@
    $desktop = [InstallerAcceptanceDesktop]::OpenInputDesktop(0, $false, 1)
    $script:desktopReadable = $desktop -ne [IntPtr]::Zero -and (Get-Process -Id $PID).SessionId -ne 0
    if ($desktop -ne [IntPtr]::Zero) { [InstallerAcceptanceDesktop]::CloseDesktop($desktop) | Out-Null }
    $month = [DateTime]::Now.ToString('yyyy-MM')
    $script:sentinels[(Join-Path $configRoot 'config.yaml')] = [Text.Encoding]::UTF8.GetBytes("# installer acceptance sentinel`r`nsessions: []`r`n")
    $script:sentinels[(Join-Path $dataRoot "logs\installer-acceptance\$month\sentinel.log")] = [byte[]]@(0, 10, 13, 65, 128, 255)
    $script:sentinels[(Join-Path $dataRoot "metadata\installer-acceptance\$month\sentinel.json")] = [Text.Encoding]::UTF8.GetBytes('{"installer_acceptance_sentinel":true}')
    foreach ($path in $script:sentinels.Keys) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
        [IO.File]::WriteAllBytes($path, $script:sentinels[$path])
    }
    Test-Sentinels 'prepared empty sessions and sentinels'

    foreach ($kind in @('NSIS', 'MSI')) {
        $directory = if ($kind -eq 'NSIS') { $userInstall } else { $machineInstall }
        $attempted = $false
        try {
            Assert-Check (@(Get-HubRegistration).Count -eq 0 -and
                @(Get-Process -Name 'local-console-hub' -ErrorAction SilentlyContinue).Count -eq 0) "$kind starts without previous installation" $directory
            $attempted = $true
            if ($kind -eq 'NSIS') {
                Invoke-Installer $nsis[0].FullName '/S' 'NSIS silent current-user install'
            } else {
                $log = Join-Path $ReportDirectory 'msi-install.log'
                Invoke-Installer (Join-Path $env:WINDIR 'System32\msiexec.exe') "/i `"$($msi[0].FullName)`" ALLUSERS=1 /qn /norestart /l*v `"$log`"" 'MSI silent machine install' @(0, 3010)
                # WiX can reuse the directory remembered by the preceding NSIS install.
                $entries = @(Get-HubRegistration)
                Assert-Check ($entries.Count -eq 1 -and $entries[0].location) 'MSI registered install location' $entries
                $directory = $entries[0].location.Trim('"').TrimEnd('\')
            }
            Test-Installed $kind $directory
            Test-HubLaunch $kind $directory
            Stop-OwnedHub
            if ($kind -eq 'NSIS') {
                Invoke-Installer $nsis[0].FullName '/S' 'NSIS same-version reinstall (not upgrade)'
                Test-Installed $kind $directory
                Test-HubLaunch 'NSIS same-version reinstall' $directory
            }
        } catch {
            Add-Result "$kind acceptance" 'failed' $_.ToString()
        } finally {
            try {
                Stop-OwnedHub
                if ($attempted) {
                    if ($kind -eq 'NSIS') {
                        $uninstaller = Join-Path $directory 'uninstall.exe'
                        if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
                            Invoke-Installer $uninstaller '/S' 'NSIS silent uninstall'
                        }
                    } elseif (@(Get-HubRegistration).Count -gt 0 -or
                        (Test-Path -LiteralPath (Join-Path $directory 'local-console-hub.exe'))) {
                        $log = Join-Path $ReportDirectory 'msi-uninstall.log'
                        Invoke-Installer (Join-Path $env:WINDIR 'System32\msiexec.exe') "/x `"$($msi[0].FullName)`" /qn /norestart /l*v `"$log`"" 'MSI silent uninstall' @(0, 3010)
                    }
                    Wait-Uninstalled $kind $directory
                }
            } catch {
                Add-Result "$kind cleanup" 'failed' $_.ToString()
                # Never layer MSI over an NSIS installation left by a failed cleanup.
                throw
            }
        }
    }
    $failed = @($script:results | Where-Object status -eq 'failed').Count -gt 0
    $unverified = @($script:results | Where-Object status -eq 'unverified').Count -gt 0
    $report.status = if ($failed) { 'failed' } elseif ($unverified) { 'unverified' } else { 'passed' }
} catch {
    Add-Result 'acceptance stopped' 'failed' $_.ToString()
    $report.status = 'failed'
} finally {
    try { Stop-OwnedHub } catch {
        Add-Result 'final owned process cleanup' 'failed' $_.ToString()
        $report.status = 'failed'
    }
    $report['finished_at'] = [DateTime]::UtcNow.ToString('o')
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $ReportDirectory 'report.json') -Encoding utf8
}
if ($report.status -eq 'failed') { exit 1 }
if ($report.status -eq 'unverified') { exit 2 }
exit 0
