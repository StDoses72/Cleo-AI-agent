[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$InstallRoot,
    [switch]$PurgeData
)

$ErrorActionPreference = "Stop"
# Keep redirected output, including localized PowerShell errors, readable by desktop callers.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if (-not $InstallRoot) {
    $InstallRoot = Join-Path $env:LOCALAPPDATA "Programs\Cleo"
}
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot).TrimEnd("\")
$dataRoots = @(
    [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Cleo")),
    [System.IO.Path]::GetFullPath((Join-Path $env:APPDATA "Cleo"))
)
$evolutionRoot = Join-Path $dataRoots[1] "evolution"
$runtimesRoot = Join-Path $dataRoots[0] "runtimes"
$programRoots = @($InstallRoot, (Join-Path $evolutionRoot "builds"), $runtimesRoot)

function Test-WithinPath {
    param([string]$Path, [string]$Root)
    return $Path -eq $Root -or $Path.StartsWith($Root + "\", [System.StringComparison]::OrdinalIgnoreCase)
}

# The online runtime root is shared by both release channels and by script installations elsewhere (#141).
# Without -PurgeData, keep every runtime that another installation which still exists last launched with,
# and that installation's dependency snapshots; remove the rest. A missing or unreadable registry keeps nothing.
$keptRuntimes = @()
$keptNamespaces = @()
if (-not $PurgeData) {
    $registryPath = Join-Path $runtimesRoot "online\installations.json"
    $registry = $null
    if (Test-Path -LiteralPath $registryPath -PathType Leaf) {
        try { $registry = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { $registry = $null }
    }
    if ($registry -and $registry.schema -eq 1 -and $registry.installations) {
        foreach ($property in $registry.installations.PSObject.Properties) {
            $key = [string]$property.Value.key
            if ($key -notmatch '^[a-f0-9]{64}$') { continue }
            try { $location = [System.IO.Path]::GetFullPath($property.Name).TrimEnd("\") } catch { continue }
            $leaving = $false
            foreach ($root in @($InstallRoot, (Join-Path $evolutionRoot "builds"))) {
                if (Test-WithinPath $location $root) { $leaving = $true }
            }
            if ($leaving -or -not (Test-Path -LiteralPath $location -PathType Container)) { continue }
            $keptRuntimes += $key
            # The desktop names a program's snapshot namespace by the SHA-256 of its resources path.
            $sha = [System.Security.Cryptography.SHA256]::Create()
            try { $digest = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($property.Name)) }
            finally { $sha.Dispose() }
            $keptNamespaces += (-join ($digest | ForEach-Object { $_.ToString("x2") })).Substring(0, 24)
        }
    }
}
$keptRuntimePaths = @($keptRuntimes | Select-Object -Unique | ForEach-Object { Join-Path $runtimesRoot "online\$_" })
$runtimeRemovals = @(if ($PurgeData -or -not $keptRuntimePaths.Count) { $runtimesRoot } else {
    $children = @()
    if (Test-Path -LiteralPath $runtimesRoot -PathType Container) {
        foreach ($item in Get-ChildItem -LiteralPath $runtimesRoot -Force) {
            if ($item.Name -eq "online") {
                foreach ($runtime in Get-ChildItem -LiteralPath $item.FullName -Force) {
                    if ($runtime.Name -eq "installations.json" -or $keptRuntimes -contains $runtime.Name) { continue }
                    $children += $runtime.FullName
                }
            } elseif ($keptNamespaces -notcontains $item.Name) {
                $children += $item.FullName
            }
        }
    }
    $children
})
$pathRoot = [System.IO.Path]::GetPathRoot($InstallRoot).TrimEnd("\")
$userProfile = [Environment]::GetFolderPath("UserProfile").TrimEnd("\")
if ($InstallRoot -eq $pathRoot -or $InstallRoot -eq $userProfile) {
    throw "Refusing unsafe uninstall root: $InstallRoot"
}
if (-not (Test-Path -LiteralPath (Join-Path $InstallRoot "install.json"))) {
    throw "Refusing to remove an unmarked Cleo installation: $InstallRoot"
}

function Assert-UnlinkedRemovalPath {
    param([string]$Path)

    # Refuse relocated storage before traversing or deleting any program/data tree.
    $ancestor = $Path
    while ($ancestor) {
        if (Test-Path -LiteralPath $ancestor) {
            $item = Get-Item -LiteralPath $ancestor -Force
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to uninstall through a link: $ancestor"
            }
        }
        $ancestor = Split-Path -Parent $ancestor
    }
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($Path)
    while ($pending.Count) {
        $item = Get-Item -LiteralPath $pending.Pop() -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to uninstall linked storage: $($item.FullName)"
        }
        if ($item.PSIsContainer) {
            Get-ChildItem -LiteralPath $item.FullName -Force | ForEach-Object { $pending.Push($_.FullName) }
        }
    }
}

$removalPaths = if ($PurgeData) {
    @($InstallRoot) + $dataRoots
} else {
    # Reset generated programs and launch selection, preserving editable source and personal data.
    @((Join-Path $evolutionRoot "state.json"), (Join-Path $evolutionRoot "downloads"), $InstallRoot,
      (Join-Path $evolutionRoot "builds")) + $runtimeRemovals
}
foreach ($removalPath in $removalPaths) {
    $resolved = [System.IO.Path]::GetFullPath($removalPath)
    $owned = $resolved -eq $InstallRoot
    foreach ($dataRoot in $dataRoots) {
        if ($resolved -eq $dataRoot -or $resolved.StartsWith($dataRoot + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
            $owned = $true
        }
    }
    if (-not $owned) { throw "Refusing an unowned uninstall path: $resolved" }
    Assert-UnlinkedRemovalPath $resolved
}
$action = if ($PurgeData) { "Uninstall Cleo and permanently remove its user data" } else { "Uninstall Cleo desktop application" }
if (-not $PSCmdlet.ShouldProcess($InstallRoot, $action)) { return }

Get-CimInstance Win32_Process | ForEach-Object {
    $processInfo = $_
    if ($processInfo.ExecutablePath) {
        $keptRuntime = $false
        foreach ($keptPath in $keptRuntimePaths) {
            if (Test-WithinPath $processInfo.ExecutablePath $keptPath) { $keptRuntime = $true }
        }
        # Another installation's backend keeps running on the runtime it still uses.
        if ($keptRuntime) { return }
        foreach ($programRoot in $programRoots) {
            if ($processInfo.ExecutablePath.StartsWith($programRoot + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                $running = Get-Process -Id $processInfo.ProcessId -ErrorAction SilentlyContinue
                if ($running -and $running.Path -eq $processInfo.ExecutablePath) {
                    try {
                        try { $running | Stop-Process -Force }
                        catch { if (-not $running.HasExited) { throw } }
                        if (-not $running.WaitForExit(10000)) { throw "Cleo process did not stop: $($running.Id)" }
                    } finally { $running.Dispose() }
                }
                break
            }
        }
    }
}
foreach ($removalPath in $removalPaths) {
    if (Test-Path -LiteralPath $removalPath) {
        # Windows can retain the executable image briefly after the process exits.
        # Retry only I/O failures, within a fixed bound; persistent failures still stop uninstall.
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
            try {
                if (Test-Path -LiteralPath $removalPath) {
                    Remove-Item -LiteralPath $removalPath -Recurse -Force
                }
                break
            } catch [System.IO.IOException] {
                if ($attempt -eq 9) { throw }
                Start-Sleep -Milliseconds 100
            }
        }
        Write-Host "Removed Cleo files: $removalPath"
    }
}
if (-not $PurgeData) {
    foreach ($keptPath in $keptRuntimePaths) {
        if (Test-Path -LiteralPath $keptPath) { Write-Host "Preserved a runtime another Cleo installation uses: $keptPath" }
    }
    foreach ($dataRoot in $dataRoots) {
        if (Test-Path -LiteralPath $dataRoot) { Write-Host "Preserved Cleo user data: $dataRoot" }
    }
}
