#requires -Version 5.1
<#
.SYNOPSIS
    Stop ONE AI home sandbox (default "aihome-ai") and optionally purge its world.

.DESCRIPTION
    Stops the container gracefully (the entrypoint flushes and detaches the ext4
    loop world), removes the container and detaches any stale loop device left
    behind. The world image stays in .\world\<agent>\world.img, so the AI's home
    persists across stop/start - that is the point of a house.

    -Purge additionally DELETES the world image: next start.ps1 creates a fresh,
    blank 1 GiB world (this is the "reset to clean state" switch).

    If Docker Desktop is not running, no container can exist; the world images
    on the host disk are kept and can be used again when Docker is back.

.PARAMETER AgentName
    Logical AI name; container = "aihome-<AgentName>".
.PARAMETER All
    Stop every container whose name starts with "aihome-".
.PARAMETER Purge
    Also delete the world image(s) -> full reset to blank.
.PARAMETER TimeoutSec
    Graceful stop timeout before SIGKILL (default 10 s).

.EXAMPLE
    .\stop.ps1
    .\stop.ps1 -AgentName alice
    .\stop.ps1 -All
    .\stop.ps1 -AgentName ai -Purge      # stop + wipe world
#>
[CmdletBinding()]
param(
    [string] $AgentName = 'ai',
    [switch] $All,
    [switch] $Purge,
    [int]    $TimeoutSec = 10
)

$ErrorActionPreference = 'Stop'

$here      = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$worldRoot = Join-Path $here 'world'
$image     = 'alpine:latest'

function Write-Step([string] $msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok([string] $msg)   { Write-Host "[ok] $msg" -ForegroundColor Green }
function Write-Warn2([string] $msg){ Write-Host "[warn] $msg" -ForegroundColor Yellow }

function Test-DockerDaemon {
    try {
        & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}
function Test-ContainerExists([string] $name) {
    & docker container inspect $name 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}
function Get-HostDiskFreeGB([string] $drive) {
    try { return [math]::Round((Get-PSDrive -Name $drive -ErrorAction Stop).Free / 1GB, 3) }
    catch { return $null }
}
function Clear-StaleLoops([string] $agent) {
    if (-not $agent) { return }
    $probe = @(
        'set -u'
        ('for l in $(losetup -a 2>/dev/null | grep -F "/world/' + $agent + '/world.img" | cut -d: -f1); do losetup -d "$l"; done')
        'losetup -a 2>/dev/null || true'
    ) -join "`n"
    & docker run --rm --privileged $image sh -c $probe 2>$null | Out-Null
}

if (-not (Test-DockerDaemon)) {
    Write-Host 'Docker daemon is not running.'
    Write-Host 'No sandbox container can exist without it. World images on disk are kept:'
    Get-ChildItem -Path $worldRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $img = Join-Path $_.FullName 'world.img'
        if (Test-Path -LiteralPath $img) {
            Write-Host ('  kept: ' + $img + '  (' + [math]::Round((Get-Item -LiteralPath $img).Length / 1GB, 3) + ' GiB)')
        }
    }
    if (-not $Purge) {
        Write-Host 'Run start.ps1 (it will start Docker Desktop) to bring the house back.'
        exit 0
    }
    Write-Warn2 'Docker is down, but -Purge can still delete the world images on disk.'
}

# ---------------------------------------------------------------- targets ----
$targets = New-Object System.Collections.ArrayList
if ($All) {
    if (Test-DockerDaemon) {
        $names = & docker ps -a --format '{{.Names}}' 2>&1
        foreach ($n in @($names)) {
            if ($n -match '^aihome-(.+)$') { [void]$targets.Add($Matches[1]) }
        }
    }
    if ($targets.Count -eq 0 -and (Test-Path -LiteralPath $worldRoot)) {
        foreach ($d in @(Get-ChildItem -Path $worldRoot -Directory -ErrorAction SilentlyContinue)) {
            [void]$targets.Add($d.Name)
        }
    }
} else {
    [void]$targets.Add($AgentName)
}

$removed = 0
$purged = 0
foreach ($name in $targets) {
    if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,30}$') { continue }
    $containerName = "aihome-$name"
    if ((Test-DockerDaemon) -and (Test-ContainerExists $containerName)) {
        $state = (& docker inspect --format '{{.State.Status}}' $containerName 2>&1 | Out-String).Trim()
        if ($state -eq 'running') {
            Write-Step "stopping $containerName (grace ${TimeoutSec}s, world gets flushed)"
            & docker stop -t $TimeoutSec $containerName 2>&1 | ForEach-Object { Write-Host "    $_" }
        }
        Write-Step "removing $containerName"
        & docker rm -f $containerName 2>&1 | ForEach-Object { Write-Host "    $_" }
        if ($LASTEXITCODE -eq 0) { Write-Ok "removed $containerName"; $removed++ }
        else { Write-Warn2 "docker rm '$containerName' failed (exit $LASTEXITCODE)" }
    } else {
        Write-Host "container not found: $containerName (already absent)"
    }

    if (Test-DockerDaemon) { Clear-StaleLoops $name }

    if ($Purge) {
        $wdir = Join-Path (Join-Path $worldRoot $name) 'world.img'
        $resolvedRoot = [System.IO.Path]::GetFullPath($worldRoot).TrimEnd('\')
        $resolvedImg  = [System.IO.Path]::GetFullPath($wdir)
        if ($resolvedImg.StartsWith($resolvedRoot + '\', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolvedImg)) {
            Remove-Item -LiteralPath $resolvedImg -Force
            Write-Ok "purged world image: $resolvedImg"
            $purged++
            $dir = Split-Path -Parent $resolvedImg
            if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) {
                Remove-Item -LiteralPath $dir -Force
            }
        }
    }
}

# ------------------------------------------------------------------ report --
if ($All -and (Test-DockerDaemon)) {
    $left = @(& docker ps -a --format '{{.Names}}' 2>&1 | Where-Object { $_ -match '^aihome-' })
    if ($left.Count -gt 0) { Write-Warn2 ("still present: " + ($left -join ', ')) }
    else { Write-Ok 'no aihome-* containers left' }
}

Write-Host ''
Write-Host ('containers removed : {0}' -f $removed)
Write-Host ('worlds purged      : {0}' -f $purged)
if (-not $Purge) {
    Write-Host 'world images kept  : yes (AI home persists; use -Purge for a clean reset)'
    Get-ChildItem -Path $worldRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $img = Join-Path $_.FullName 'world.img'
        if (Test-Path -LiteralPath $img) {
            Write-Host ('  ' + $img + '  (' + [math]::Round((Get-Item -LiteralPath $img).Length / 1GB, 3) + ' GiB)')
        }
    }
}
Write-Host ('host disk free     : C={0} GB  D={1} GB' -f (Get-HostDiskFreeGB 'C'), (Get-HostDiskFreeGB 'D'))
exit 0
