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
$buildsRoot = Join-Path $evolutionRoot "builds"

function Test-WithinPath {
    param([string]$Path, [string]$Root)
    return $Path -eq $Root -or $Path.StartsWith($Root + "\", [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-NamespaceKey {
    # The desktop names a program's dependency-snapshot namespace by the SHA-256 of its resources path.
    param([string]$Resources)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Resources)) }
    finally { $sha.Dispose() }
    return (-join ($digest | ForEach-Object { $_.ToString("x2") })).Substring(0, 24)
}

# The runtimes root is shared by both release channels and by script installations elsewhere (#141).
# Without -PurgeData, remove only what provably belongs to the programs this uninstall removes: the runtime
# their runtime-plan.json digests to, the runtimes the launch registry records for their locations, and their
# dependency snapshots, unless another installation that still exists uses the same runtime. Anything else,
# including runtimes of unknown ownership and everything when the registry is missing or corrupt, stays.
$runtimeRemovals = @()
$preservedRuntimes = @()
if ($PurgeData) {
    $runtimeRemovals = @($runtimesRoot)
} elseif (Test-Path -LiteralPath $runtimesRoot -PathType Container) {
    $onlineRoot = Join-Path $runtimesRoot "online"
    $leaving = @(Join-Path $InstallRoot "resources")
    if (Test-Path -LiteralPath $buildsRoot -PathType Container) {
        foreach ($build in Get-ChildItem -LiteralPath $buildsRoot -Directory -Force) {
            $leaving += Join-Path $build.FullName "Cleo\resources"
        }
    }
    $ownedKeys = @()
    $otherKeys = @()
    $namespaces = @()
    foreach ($resources in $leaving) {
        $namespaces += Get-NamespaceKey $resources
        $plan = Join-Path $resources "runtime-plan.json"
        if (Test-Path -LiteralPath $plan -PathType Leaf) {
            $ownedKeys += (Get-FileHash -LiteralPath $plan -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    $registryPath = Join-Path $onlineRoot "installations.json"
    $registry = $null
    if (Test-Path -LiteralPath $registryPath -PathType Leaf) {
        try { $registry = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { $registry = $null }
    }
    if ($registry -and $registry.schema -eq 1 -and $registry.installations) {
        foreach ($property in $registry.installations.PSObject.Properties) {
            try { $location = [System.IO.Path]::GetFullPath($property.Name).TrimEnd("\") } catch { continue }
            $keys = @([string]$property.Value.key) + @($property.Value.history | ForEach-Object { [string]$_.key })
            $keys = @($keys | Where-Object { $_ -match '^[a-f0-9]{64}$' })
            $removing = $false
            foreach ($root in @($InstallRoot, $buildsRoot)) {
                if (Test-WithinPath $location $root) { $removing = $true }
            }
            if ($removing) {
                $ownedKeys += $keys
                $namespaces += Get-NamespaceKey $property.Name
            } elseif (Test-Path -LiteralPath $location -PathType Container) {
                $otherKeys += [string]$property.Value.key
            }
        }
    }
    foreach ($key in @($ownedKeys | Select-Object -Unique)) {
        $path = Join-Path $onlineRoot $key
        if (-not (Test-Path -LiteralPath $path)) { continue }
        if ($otherKeys -contains $key) { $preservedRuntimes += $path } else { $runtimeRemovals += $path }
    }
    foreach ($namespace in @($namespaces | Select-Object -Unique)) {
        $path = Join-Path $runtimesRoot $namespace
        if (Test-Path -LiteralPath $path -PathType Container) { $runtimeRemovals += $path }
    }
    # With nothing of anyone else's left, the shared root and its rebuildable caches go as well.
    $bookkeeping = @("installations.json", "pip-cache", "npm-cache", "downloads")
    $remaining = @(Get-ChildItem -LiteralPath $runtimesRoot -Force | Where-Object {
        $_.Name -ne "online" -and $runtimeRemovals -notcontains $_.FullName })
    if (Test-Path -LiteralPath $onlineRoot -PathType Container) {
        $remaining += @(Get-ChildItem -LiteralPath $onlineRoot -Force | Where-Object {
            $bookkeeping -notcontains $_.Name -and -not $_.Name.StartsWith(".install-") -and $runtimeRemovals -notcontains $_.FullName })
    }
    if (-not $remaining.Count) { $runtimeRemovals = @($runtimesRoot) }
    else { $preservedRuntimes += @($remaining | ForEach-Object { $_.FullName }) }
}
# Only processes running from what is removed are stopped; another installation's backend keeps running.
$programRoots = @($InstallRoot, $buildsRoot) + $runtimeRemovals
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
    @((Join-Path $evolutionRoot "state.json"), (Join-Path $evolutionRoot "downloads"), $InstallRoot, $buildsRoot) + $runtimeRemovals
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
    foreach ($preserved in $preservedRuntimes) {
        if (Test-Path -LiteralPath $preserved) { Write-Host "Preserved runtime storage not proven to be this installation's: $preserved" }
    }
    foreach ($dataRoot in $dataRoots) {
        if (Test-Path -LiteralPath $dataRoot) { Write-Host "Preserved Cleo user data: $dataRoot" }
    }
}
