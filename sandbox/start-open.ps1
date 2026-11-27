#requires -Version 5.1
<#
.SYNOPSIS
    Start the OPEN "AI home" sandbox: same fixed-size ext4 world image, but the
    container is a full-root, writable, networked machine.

.DESCRIPTION
    This is the "放出去" variant used by experiment #3:
        - network: bridge (default Docker NAT, DNS via 127.0.0.11)   -- can reach the Internet
        - root filesystem: writable (no --read-only)                 -- apk add works
        - AI commands run as root (docker exec without -u)           -- full permissions inside
        - capabilities: Docker defaults + SYS_ADMIN (needed for the loop mount);
          NO --cap-drop ALL, NO --privileged
        - memory 2g, cpus 2, pids 512
        - world: still a 1032 MiB ext4 image loop-mounted at /home/aihome
          (same "house size" as the closed sandbox; entrypoint hides the raw image)
        - NOTHING is seeded into the world: only ext4's lost+found.
        - Only the world directory is bind-mounted; no host dirs, no keys, no env secrets.

    The closed sandbox (start.ps1, --network none, read-only root, uid 1000) is
    untouched; this script creates a separate container "aihome-open" and a
    separate world image under .\world\open\.

.EXAMPLE
    .\start-open.ps1 -Fresh
#>
[CmdletBinding()]
param(
    [string] $AgentName  = 'open',
    [int]    $WorldMiB   = 1032,
    [string] $Memory     = '2g',
    [int]    $Cpus       = 2,
    [int]    $PidsLimit  = 512,
    [string] $Image      = 'alpine:latest',
    [string] $BaseImage  = 'aihome/base:1',
    [string] $MkfsImage  = 'aihome/mkfs:1',
    [switch] $Fresh,
    [int]    $DockerTimeoutSec = 240
)

$ErrorActionPreference = 'Continue'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$worldRoot  = Join-Path $here 'world'
$worldDir   = Join-Path $worldRoot $AgentName
$worldImage = Join-Path $worldDir 'world.img'
$containerName = "aihome-$AgentName"
$imgInContainer = "/world/$AgentName/world.img"
$worldBytes = [int64]$WorldMiB * 1MB
$swAll = [Diagnostics.Stopwatch]::StartNew()

function Write-Step([string] $msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok([string] $msg)   { Write-Host "[ok] $msg" -ForegroundColor Green }
function Write-Warn2([string] $msg){ Write-Host "[warn] $msg" -ForegroundColor Yellow }
function Test-ContainerExists([string] $name) {
    $ErrorActionPreference = 'Continue'
    & docker container inspect $name 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}
function Test-ImageExists([string] $tag) {
    $ErrorActionPreference = 'Continue'
    & docker image inspect $tag 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}
function Clear-StaleLoops {
    $probe = @(
        'set -u'
        ('for l in $(losetup -a 2>/dev/null | grep -F "/world/' + $AgentName + '/world.img" | cut -d: -f1); do losetup -d "$l"; done')
        'losetup -a 2>/dev/null || true'
    ) -join "`n"
    $out = & docker run --rm --privileged $Image sh -c $probe 2>&1 | Out-String
    if ($out -match [regex]::Escape("/world/$AgentName/world.img")) {
        Write-Warn2 "a loop device is still attached to this world:`n$($out.Trim())"
    }
}
function Get-LoopDevices {
    $out = & docker run --rm --privileged $Image sh -c 'ls -1 /dev/loop-control /dev/loop[0-9]* 2>/dev/null' 2>&1 | Out-String
    $devs = @($out -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^/dev/loop' } | Select-Object -Unique)
    if ($devs.Count -eq 0) {
        $devs = @('/dev/loop-control') + @(0..7 | ForEach-Object { "/dev/loop$_" })
    }
    return $devs
}

if ($AgentName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,30}$') {
    throw "Invalid -AgentName '$AgentName'."
}

# docker daemon
$daemonOk = $false
for ($i = 0; $i -lt 60; $i++) {
    & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $daemonOk = $true; break }
    Start-Sleep -Seconds 2
}
if (-not $daemonOk) { throw 'docker daemon not ready (start Docker Desktop).' }
Write-Ok "docker daemon okay"

if (-not (Test-ImageExists $Image)) { & docker pull $Image 2>&1 | Out-Host }
if (-not (Test-ImageExists $BaseImage)) {
    Write-Step "building $BaseImage"
    & docker build -t $BaseImage -f (Join-Path $here 'image\base.Dockerfile') (Join-Path $here 'image') 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "build $BaseImage failed" }
}
if (-not (Test-ImageExists $MkfsImage)) {
    Write-Step "building $MkfsImage"
    & docker build -t $MkfsImage -f (Join-Path $here 'image\mkfs.Dockerfile') (Join-Path $here 'image') 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "build $MkfsImage failed" }
}

$createNew = $true
if (Test-ContainerExists $containerName) {
    $state = (& docker inspect --format '{{.State.Status}}' $containerName 2>&1 | Out-String).Trim()
    if ($Fresh) {
        Write-Step "removing existing container $containerName (-Fresh)"
        Clear-StaleLoops
        & docker rm -f $containerName 2>$null | Out-Null
        $createNew = $true
    } elseif ($state -eq 'running') {
        Write-Warn2 "container '$containerName' already running; reusing it (use -Fresh to reset)"
        $dfExisting = (& docker exec $containerName /bin/sh -lc 'id; df -h /home/aihome' 2>&1 | Out-String).Trim()
        Write-Host $dfExisting
        exit 0
    } else {
        Write-Step "starting stopped container '$containerName'"
        Clear-StaleLoops
        & docker start $containerName 2>$null | Out-Null
        $createNew = $false
    }
}

if ($createNew) {
    Clear-StaleLoops
    New-Item -ItemType Directory -Force -Path $worldDir | Out-Null

    if ($Fresh -or -not (Test-Path -LiteralPath $worldImage)) {
        Write-Step ("creating fixed-size ext4 world image: {0} = {1:N0} bytes ({2} MiB)" -f $worldImage, $worldBytes, $WorldMiB)
        if (Test-Path -LiteralPath $worldImage) { Remove-Item -LiteralPath $worldImage -Force }
        $mk = @(
            'set -eu',
            ('truncate -s ' + $worldBytes + ' /w/world.img'),
            'mkfs.ext4 -F -q -m 0 -O ^has_journal -i 65536 -L aihome /w/world.img',
            'ls -l /w/world.img',
            'echo "world image created"'
        ) -join "`n"
        $out = & docker run --rm -v "$($worldDir):/w" $MkfsImage sh -c $mk 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "mkfs failed:`n$($out.Trim())" }
        Write-Ok 'world image created (blank ext4, only lost+found)'
    } else {
        Write-Step 'reusing existing world image (use -Fresh to wipe)'
    }

    Write-Step "creating OPEN container $containerName (network=bridge, writable rootfs, root AI, memory=$Memory cpus=$Cpus pids=$PidsLimit)"
    $loopDevs = Get-LoopDevices
    $runArgs = New-Object System.Collections.Generic.List[string]
    $add = { param($items) foreach ($x in $items) { $runArgs.Add($x) } }
    & $add @('run', '-d', '--name', $containerName, '--hostname', $containerName)
    & $add @('--network', 'bridge')                                  # 出网
    & $add @('--memory', $Memory, '--memory-swap', $Memory)
    & $add @('--cpus', "$Cpus", '--pids-limit', "$PidsLimit")
    # writable rootfs (no --read-only), default caps + SYS_ADMIN for the loop mount,
    # no --privileged. NOTHING from the host is mounted except the world directory.
    & $add @('--init', '--cap-add', 'SYS_ADMIN')
    foreach ($d in $loopDevs) { & $add @('--device', $d) }
    & $add @('-v', ('{0}:/world/{1}:rw' -f $worldDir, $AgentName))
    & $add @('-e', "AIHOME_IMG=$imgInContainer", '-e', 'HOME=/root')
    & $add @('--label', "aihome.agent=$AgentName",
             '--label', "aihome.mode=open",
             '--label', "aihome.world_mib=$WorldMiB",
             '--label', "aihome.memory=$Memory",
             '--label', "aihome.network=bridge",
             '--label', "aihome.world_image=$worldImage")
    $runArgs.Add($BaseImage)
    $cid = (& docker @($runArgs.ToArray()) 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $cid) { throw "docker run failed:`n$cid" }
}

# wait until running
$deadline = (Get-Date).AddSeconds(60)
$running = 'false'
while ((Get-Date) -lt $deadline) {
    $running = (& docker inspect --format '{{.State.Running}}' $containerName 2>&1 | Out-String).Trim()
    if ($running -eq 'true') { break }
    Start-Sleep -Milliseconds 500
}
if ($running -ne 'true') {
    $logs = (& docker logs $containerName 2>&1 | Out-String)
    throw "container '$containerName' did not start:`n$($logs.Trim())"
}

# verify world mount + root + network route
$dfh = (& docker exec $containerName /bin/sh -lc 'id; df -h /home/aihome; cat /proc/net/route' 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $dfh -notmatch '/home/aihome') {
    $logs = (& docker logs $containerName 2>&1 | Out-String)
    throw "world not mounted inside container:`n$dfh`n$($logs.Trim())"
}

$swAll.Stop()
$inspect = (& docker inspect --format 'Memory={{.HostConfig.Memory}} Pids={{.HostConfig.PidsLimit}} NanoCpus={{.HostConfig.NanoCpus}} Readonly={{.HostConfig.ReadonlyRootfs}} Network={{.HostConfig.NetworkMode}} CapAdd={{json .HostConfig.CapAdd}} CapDrop={{json .HostConfig.CapDrop}} Privileged={{.HostConfig.Privileged}} Binds={{json .HostConfig.Binds}}' $containerName 2>&1 | Out-String).Trim()
Write-Host ''
Write-Host '=============== AI HOME OPEN SANDBOX READY ===============' -ForegroundColor Green
Write-Host ('  container    : {0}  (mode=open: network + writable rootfs + root)' -f $containerName)
Write-Host ('  world image  : {0} ({1:N0} bytes fixed ext4)' -f $worldImage, $worldBytes)
Write-Host ('  inspect      : {0}' -f $inspect)
Write-Host '  seed         : none (world starts empty except lost+found)'
Write-Host '  df / route inside:'
($dfh -split "`n") | ForEach-Object { Write-Host ('    ' + $_) }
Write-Host ''
Write-Host ('  enter shell :  docker exec -it {0} sh' -f $containerName)
Write-Host ('  reset       :  .\start-open.ps1 -Fresh')
Write-Host ('  stop        :  .\stop.ps1 -AgentName {0}' -f $AgentName)
Write-Host '==========================================================' -ForegroundColor Green
exit 0
