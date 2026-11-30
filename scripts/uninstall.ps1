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

function Get-PlanKey {
    # The desktop keys an online runtime by the SHA-256 of the program's runtime-plan.json.
    param([string]$Resources)
    $plan = Join-Path $Resources "runtime-plan.json"
    if (-not (Test-Path -LiteralPath $plan -PathType Leaf)) { return $null }
    return (Get-FileHash -LiteralPath $plan -Algorithm SHA256).Hash.ToLowerInvariant()
}

# The runtimes root is shared by both release channels and by script installations elsewhere (#141).
# Without -PurgeData, an online runtime is removed only when the launch registry is readable, names one of the
# programs this uninstall removes as its user (or that program's plan digests to it), no other installation that
# still exists uses it (by its registration or by the plan now on its disk), no retained program of the other
# channel plans it, and no installer is working in the shared root. Dependency snapshots of the removed programs
# always go. Everything else stays, including every runtime when the registry is missing or corrupt.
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
        $key = Get-PlanKey $resources
        if ($key) { $ownedKeys += $key }
    }
    $registryPath = Join-Path $onlineRoot "installations.json"
    $registry = $null
    if (Test-Path -LiteralPath $registryPath -PathType Leaf) {
        try { $registry = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { $registry = $null }
    }
    $registryValid = [bool]($registry -and $registry.schema -eq 1 -and $registry.installations)
    if ($registryValid) {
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
                # Both what it launched with and what its files plan now (an in-place upgrade not started yet).
                $otherKeys += [string]$property.Value.key
                $planned = Get-PlanKey $location
                if ($planned) { $otherKeys += $planned }
            }
        }
    } else {
        $ownedKeys = @()
    }
    # Runtimes an installer handed to a program it has not published or started yet (online\pending\*.json),
    # whatever the location; they expire after a day. Unreadable ones keep everything, as no registry does.
    $pendingRoot = Join-Path $onlineRoot "pending"
    if ((Test-Path -LiteralPath $pendingRoot) -and
        ((Get-Item -LiteralPath $pendingRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        # A linked record directory proves nothing: keep every online runtime.
        $ownedKeys = @()
    } elseif (Test-Path -LiteralPath $pendingRoot -PathType Container) {
        foreach ($file in Get-ChildItem -LiteralPath $pendingRoot -Filter "*.json" -File -Force) {
            try {
                $intent = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
                $created = [DateTime]::Parse([string]$intent.createdAt, [Globalization.CultureInfo]::InvariantCulture,
                    [Globalization.DateTimeStyles]::RoundtripKind)
                $published = (Get-PlanKey ([string]$intent.location)) -eq [string]$intent.key
                # Fresh, or published as planned and not started yet (however long ago).
                if ((([DateTime]::UtcNow - $created.ToUniversalTime()).TotalHours -lt 24 -or $published) -and
                    [string]$intent.key -match '^[a-f0-9]{64}$') {
                    $otherKeys += [string]$intent.key
                }
            } catch { $ownedKeys = @() }
        }
    }
    # Retained programs of the other channel use the same root, registered or not.
    $siblingBuilds = Join-Path ([System.IO.Path]::GetFullPath((Join-Path $env:APPDATA "Cleo Alpha"))) "evolution\builds"
    if (Test-Path -LiteralPath $siblingBuilds -PathType Container) {
        foreach ($build in Get-ChildItem -LiteralPath $siblingBuilds -Directory -Force) {
            $planned = Get-PlanKey (Join-Path $build.FullName "Cleo\resources")
            if ($planned) { $otherKeys += $planned }
        }
    }
    $installing = @()
    if (Test-Path -LiteralPath $onlineRoot -PathType Container) {
        # An installer's scratch directory, or the desktop's storage cleanup lock (#141).
        $installing = @(Get-ChildItem -LiteralPath $onlineRoot -Force | Where-Object {
            $_.Name.StartsWith(".install-") -or $_.Name -eq ".cleanup.lock" })
    }
    if ($installing.Count) {
        Write-Host "An installer or storage cleanup is working in $onlineRoot; online runtimes are left in place."
        $ownedKeys = @()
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
    # With nothing of anyone else's left and no installer at work, the shared root and its caches go as well.
    $bookkeeping = @("installations.json", "pip-cache", "npm-cache", "downloads")
    if ($pendingRoot -and (Test-Path -LiteralPath $pendingRoot -PathType Container) -and
        -not @(Get-ChildItem -LiteralPath $pendingRoot -Force).Count) { $bookkeeping += "pending" }
    $remaining = @(Get-ChildItem -LiteralPath $runtimesRoot -Force | Where-Object {
        $_.Name -ne "online" -and $runtimeRemovals -notcontains $_.FullName })
    if (Test-Path -LiteralPath $onlineRoot -PathType Container) {
        $remaining += @(Get-ChildItem -LiteralPath $onlineRoot -Force | Where-Object {
            $bookkeeping -notcontains $_.Name -and $runtimeRemovals -notcontains $_.FullName })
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
