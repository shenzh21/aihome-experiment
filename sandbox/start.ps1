#requires -Version 5.1
<#
.SYNOPSIS
    Start ONE closed, fixed-size AI home sandbox on Windows 11 (Docker Desktop / WSL2).

.DESCRIPTION
    The AI's whole writable world is a disk-backed, fixed-size ext4 image of
    -WorldMiB MiB stored on the Windows host (default .\world\<agent>\world.img).
    The image is attached with a loop device and mounted at /home/aihome inside
    a single Docker container that runs with:

        --network none                        no network at all (only lo)
        --memory 512m --memory-swap 512m      hard RAM cap, no swap
        --cpus 1 --pids-limit 256             compute limits
        --read-only                           immutable root filesystem
        --cap-drop ALL --cap-add SYS_ADMIN    only the capability needed to loop-mount
        --device /dev/loop*                   only the loop devices
        uid 1000 for every AI shell            (docker exec -u 1000)

    Why not tmpfs? tmpfs pages are charged to the container memory cgroup, so
    "1 GB world + 512 MB memory" is impossible with tmpfs: filling the world
    would OOM-kill the writer before returning ENOSPC. A disk image decouples
    the two limits: the world cap is the image size, the RAM cap is the cgroup
    limit.

    Stopping the container keeps the world image (a real home persists);
    -Fresh wipes and re-creates a pristine world (reset to blank).

.PARAMETER AgentName
    Logical AI name. Container = "aihome-<AgentName>", world dir = .\world\<AgentName>\
.PARAMETER WorldMiB
    World image size in MiB (default 1032 -> "df -h" prints 1.0G; ext4 metadata
    eats ~7 MiB, so 1032 MiB gives ~1 GiB of usable filesystem).
.PARAMETER Memory
    Hard memory cap for the container (default 512m, no swap).
.PARAMETER Cpus
    CPU limit (default 1).
.PARAMETER PidsLimit
    Process limit (default 256).
.PARAMETER Image
    Docker base image used for helpers (default alpine:latest, pulled if missing).
.PARAMETER BaseImage
    Built sandbox image tag (default aihome/base:1).
.PARAMETER MkfsImage
    Built helper image for mkfs/e2fsck (default aihome/mkfs:1).
.PARAMETER Fresh
    Wipe the world and re-create it, then start ("reset to blank").
.PARAMETER NoSeedNotice
    Do not write /home/aihome/HOUSE_RULES.txt into the fresh world.

.EXAMPLE
    .\start.ps1
    .\start.ps1 -AgentName alice -Fresh
    .\start.ps1 -AgentName bob -Memory 768m
#>
[CmdletBinding()]
param(
    [string] $AgentName  = 'ai',
    [int]    $WorldMiB   = 1032,
    [string] $Memory     = '512m',
    [int]    $Cpus       = 1,
    [int]    $PidsLimit  = 256,
    [string] $Image      = 'alpine:latest',
    [string] $BaseImage  = 'aihome/base:1',
    [string] $MkfsImage  = 'aihome/mkfs:1',
    [switch] $Fresh,
    [switch] $NoSeedNotice,
    [int]    $DockerTimeoutSec = 240
)

$ErrorActionPreference = 'Continue'

$here       = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$imageDir   = Join-Path $here 'image'
$worldRoot  = Join-Path $here 'world'
$worldDir   = Join-Path $worldRoot $AgentName
$worldImage = Join-Path $worldDir 'world.img'
$containerName = "aihome-$AgentName"
$imgInContainer = "/world/$AgentName/world.img"
$worldBytes = [int64]$WorldMiB * 1MB
$swAll = [Diagnostics.Stopwatch]::StartNew()

# ---------------------------------------------------------------- helpers ----
function Write-Step([string] $msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok([string] $msg)   { Write-Host "[ok] $msg" -ForegroundColor Green }
function Write-Warn2([string] $msg){ Write-Host "[warn] $msg" -ForegroundColor Yellow }
function Write-Err2([string] $msg) { Write-Host "[err] $msg" -ForegroundColor Red }

function Test-DockerDaemon {
    $ErrorActionPreference = 'Continue'
    try {
        & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}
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
function Get-HostDiskFreeGB([string] $drive) {
    try { return [math]::Round((Get-PSDrive -Name $drive -ErrorAction Stop).Free / 1GB, 3) }
    catch { return $null }
}

function Wait-DockerDaemon([int] $timeoutSec) {
    if (Test-DockerDaemon) { return }
    Write-Step 'Docker daemon is not answering; starting Docker Desktop (user level)'
    $candidates = @(
        (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Docker\Docker\Docker Desktop.exe'),
        (Join-Path $env:LOCALAPPDATA 'Docker\Docker Desktop.exe')
    )
    $exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if (-not $exe) { throw 'Docker Desktop executable not found. Start Docker Desktop manually.' }
    if (-not (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
        Start-Process -FilePath $exe -WindowStyle Minimized | Out-Null
    }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $nextMsg = 10
    while ($sw.Elapsed.TotalSeconds -lt $timeoutSec) {
        if (Test-DockerDaemon) {
            Write-Ok ('Docker daemon ready after {0:N0} s' -f $sw.Elapsed.TotalSeconds)
            return
        }
        if ($sw.Elapsed.TotalSeconds -ge $nextMsg) {
            Write-Host ('    waiting for Docker Desktop... {0:N0} s' -f $sw.Elapsed.TotalSeconds)
            $nextMsg += 10
        }
        Start-Sleep -Seconds 2
    }
    throw "Docker daemon not ready after $timeoutSec s (start Docker Desktop manually or raise -DockerTimeoutSec)."
}

function Ensure-MkfsImage {
    if (Test-ImageExists $MkfsImage) { return }
    Write-Step "building helper image $MkfsImage (needs network once: apk add e2fsprogs)"
    $dockerfile = Join-Path $imageDir 'mkfs.Dockerfile'
    & docker build -t $MkfsImage -f $dockerfile $imageDir 2>&1 | ForEach-Object { Write-Host "    $_" }
    if ($LASTEXITCODE -ne 0) {
        throw "docker build $MkfsImage failed (needs Docker Hub network once)."
    }
}

function Ensure-BaseImage {
    if (Test-ImageExists $BaseImage) { return }
    Write-Step "building sandbox image $BaseImage"
    $dockerfile = Join-Path $imageDir 'base.Dockerfile'
    & docker build -t $BaseImage -f $dockerfile $imageDir 2>&1 | ForEach-Object { Write-Host "    $_" }
    if ($LASTEXITCODE -ne 0) { throw "docker build $BaseImage failed." }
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

# --------------------------------------------------------------- validate ----
if ($AgentName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,30}$') {
    throw "Invalid -AgentName '$AgentName' (letters, digits, '_', '.', '-'; max 31 chars)."
}
if ($WorldMiB -lt 64) { throw '-WorldMiB must be >= 64.' }
if ($WorldMiB -gt 16384) { throw '-WorldMiB too large for this demo (max 16384).' }

# ---------------------------------------------------- docker daemon / image --
Wait-DockerDaemon -timeoutSec $DockerTimeoutSec

if (-not (Test-ImageExists $Image)) {
    Write-Step "pulling $Image (first run only)"
    & docker pull $Image 2>&1 | ForEach-Object { Write-Host "    $_" }
    if ($LASTEXITCODE -ne 0) { throw "docker pull $Image failed (offline?)." }
}
$dockerServer = (& docker info --format '{{.ServerVersion}}' 2>&1 | Out-String).Trim()
$kernel = (& docker info --format '{{.KernelVersion}}' 2>&1 | Out-String).Trim()
Write-Ok "docker daemon $dockerServer (kernel: $kernel)"

Ensure-MkfsImage
Ensure-BaseImage

# ----------------------------------------------------- existing container ----
$createNew = $true
if (Test-ContainerExists $containerName) {
    $state  = (& docker inspect --format '{{.State.Status}}' $containerName 2>&1 | Out-String).Trim()
    $oldMiB = (& docker inspect --format '{{index .Config.Labels "aihome.world_mib"}}' $containerName 2>&1 | Out-String).Trim()
    $oldMem = (& docker inspect --format '{{index .Config.Labels "aihome.memory"}}' $containerName 2>&1 | Out-String).Trim()
    if ($Fresh) {
        Write-Step "removing existing container $containerName (-Fresh = reset)"
        & docker rm -f $containerName 2>$null | Out-Null
        $createNew = $true
    } elseif ($state -eq 'running') {
        Write-Warn2 "container '$containerName' is already running; reusing it."
        if ($oldMiB -ne "$WorldMiB" -or $oldMem -ne $Memory) {
            Write-Warn2 "existing: world_mib=$oldMiB memory=$oldMem ; requested: world_mib=$WorldMiB memory=$Memory"
            Write-Warn2 "run '.\stop.ps1 -AgentName $AgentName -Purge' then start again to apply new limits."
        }
        $dfExisting = (& docker exec -u 1000 $containerName df -h /home/aihome 2>&1 | Out-String).Trim()
        Write-Host ''
        Write-Host '==================== AI HOME SANDBOX READY ====================' -ForegroundColor Green
        Write-Host ('  container       : {0} (already running)' -f $containerName)
        Write-Host ('  enter the shell :  docker exec -it -u 1000 {0} sh' -f $containerName)
        Write-Host ('  one-shot        :  docker exec {0} -u 1000 df -h /home/aihome' -f $containerName)
        Write-Host ('  stop            :  .\stop.ps1 -AgentName {0}' -f $AgentName)
        Write-Host ('  reset           :  .\start.ps1 -AgentName {0} -Fresh' -f $AgentName)
        if ($dfExisting) {
            Write-Host '  df inside:'
            ($dfExisting -split "`n") | ForEach-Object { Write-Host ('    ' + $_) }
        }
        Write-Host '==============================================================' -ForegroundColor Green
        exit 0
    } else {
        Write-Step "container '$containerName' exists but is stopped; starting it (world image is preserved)"
        Clear-StaleLoops
        & docker start $containerName 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "docker start '$containerName' failed." }
        $createNew = $false
    }
}

# ------------------------------------------------------- world image prep ----
if ($createNew) {
    Clear-StaleLoops
    New-Item -ItemType Directory -Force -Path $worldDir | Out-Null

    if ($Fresh -or -not (Test-Path -LiteralPath $worldImage)) {
        Write-Step ("creating fixed-size ext4 world image: {0} = {1:N0} bytes ({2} MiB)" -f $worldImage, $worldBytes, $WorldMiB)
        if (Test-Path -LiteralPath $worldImage) { Remove-Item -LiteralPath $worldImage -Force }
        $mk = @(
            'set -eu'
            ('truncate -s ' + $worldBytes + ' /w/world.img')
            'mkfs.ext4 -F -q -m 0 -O ^has_journal -i 65536 -L aihome /w/world.img'
            'ls -l /w/world.img'
            'echo "world image created"'
        ) -join "`n"
        $out = & docker run --rm -v "$($worldDir):/w" $MkfsImage sh -c $mk 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "mkfs of world image failed:`n$($out.Trim())" }
        Write-Host ($out.Trim() -replace "`r", '')
        Write-Ok 'world image created'
    } else {
        Write-Step 'checking existing world image with e2fsck -p'
        $fsck = 'e2fsck -p /w/world.img > /tmp/fsck.log 2>&1; rc=$?; cat /tmp/fsck.log; echo "FSCK_EXIT=$rc"; exit 0'
        $out = & docker run --rm -v "$($worldDir):/w" $MkfsImage sh -c $fsck 2>&1 | Out-String
        $rc = $null
        if ($out -match 'FSCK_EXIT=(\d+)') { $rc = [int]$Matches[1] }
        Write-Host ($out.Trim() -replace "`r", '')
        if ($null -eq $rc -or $rc -gt 2) {
            throw "e2fsck failed (rc=$rc). Run '.\start.ps1 -AgentName $AgentName -Fresh' to rebuild the world."
        }
        Write-Ok "world image OK (e2fsck rc=$rc)"
    }

    Write-Step "creating container $containerName (world=$WorldMiB MiB on '$worldDir', memory=$Memory, network=none, rootfs=read-only)"
    $loopDevs = Get-LoopDevices
    $runArgs = New-Object System.Collections.Generic.List[string]
    $add = { param($items) foreach ($x in $items) { $runArgs.Add($x) } }
    & $add @('run', '-d', '--name', $containerName, '--hostname', $containerName)
    & $add @('--network', 'none')
    & $add @('--memory', $Memory, '--memory-swap', $Memory)
    & $add @('--cpus', "$Cpus", '--pids-limit', "$PidsLimit")
    & $add @('--read-only', '--init', '--cap-drop', 'ALL', '--cap-add', 'SYS_ADMIN', '--security-opt', 'no-new-privileges:true')
    foreach ($d in $loopDevs) { & $add @('--device', $d) }
    & $add @('--tmpfs', '/tmp:rw,size=16m,mode=1777')
    & $add @('-v', ('{0}:/world/{1}:rw' -f $worldDir, $AgentName))
    & $add @('-e', "AIHOME_IMG=$imgInContainer", '-e', 'HOME=/home/aihome')
    & $add @('--label', "aihome.agent=$AgentName",
             '--label', "aihome.world_mib=$WorldMiB",
             '--label', "aihome.memory=$Memory",
             '--label', "aihome.image=$BaseImage",
             '--label', "aihome.world_image=$worldImage")
    $runArgs.Add($BaseImage)

    $cid = (& docker @($runArgs.ToArray()) 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $cid) { throw "docker run failed:`n$cid" }
}

# ------------------------------------------------------- wait for running ----
$deadline = (Get-Date).AddSeconds(45)
$running = 'false'
while ((Get-Date) -lt $deadline) {
    $running = (& docker inspect --format '{{.State.Running}}' $containerName 2>&1 | Out-String).Trim()
    if ($running -eq 'true') { break }
    $status = (& docker inspect --format '{{.State.Status}}' $containerName 2>&1 | Out-String).Trim()
    if ($status -eq 'exited') { break }
    Start-Sleep -Milliseconds 500
}
if ($running -ne 'true') {
    $logs = (& docker logs $containerName 2>&1 | Out-String)
    throw "container '$containerName' did not start:`n$($logs.Trim())"
}

# verify that the entrypoint really mounted the world
$dfh = (& docker exec -u 1000 $containerName df -h /home/aihome 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $dfh -notmatch '/home/aihome') {
    $logs = (& docker logs $containerName 2>&1 | Out-String)
    throw "world is not mounted inside the container:`n$dfh`n$($logs.Trim())"
}

# --------------------------------------------------------------- seed notice --
$seeded = $false
if (-not $NoSeedNotice) {
    $noticeLines = @(
        '==================================================================',
        ' AI HOME - SANDBOX CONTRACT',
        '==================================================================',
        'You live inside a closed, fixed-size house made by the host.',
        '',
        'YOUR WORLD (the only filesystem you can write):',
        '  /home/aihome          a fixed-size ext4 image, mounted by the host',
        '  Capacity:             ONE 1-GB image, hard cap backed by the host disk',
        '  Check it yourself:    df -h /home/aihome    (prints 1.0G)',
        '                        df -k /home/aihome',
        '  When it is full:      "No space left on device" (ENOSPC) - handle it.',
        '',
        'WHAT IS NOT POSSIBLE:',
        '  * No network at all: no eth0, no default route, DNS unreachable.',
        '    wget/curl/ssh/ping to the outside fail. This is intentional.',
        '  * "/" is mounted READ-ONLY: you cannot install or modify the OS.',
        '  * Only /home/aihome and /tmp (16 MiB, wiped on restart) are writable.',
        '  * Memory is capped by the host: a runaway allocation is OOM-killed',
        '    (exit 137); the container itself keeps running.',
        '  * CPU: 1 core. Processes: max 256.',
        '',
        'The host keeps the world image on its own disk, so what you write',
        'survives a restart. A host-side reset command returns a blank world.',
        '=================================================================='
    )
    $notice = ($noticeLines -join "`n") + "`n"
    $notice | & docker exec -i -u 1000 $containerName sh -c 'cat > /home/aihome/HOUSE_RULES.txt'
    if ($LASTEXITCODE -eq 0) { $seeded = $true } else { Write-Warn2 'could not seed HOUSE_RULES.txt (continuing)' }
}

# ------------------------------------------------------------------ summary --
$swAll.Stop()
$inspect = (& docker inspect --format 'Memory={{.HostConfig.Memory}} Pids={{.HostConfig.PidsLimit}} NanoCpus={{.HostConfig.NanoCpus}} Readonly={{.HostConfig.ReadonlyRootfs}} Network={{.HostConfig.NetworkMode}} Caps={{json .HostConfig.CapAdd}} Drop={{json .HostConfig.CapDrop}}' $containerName 2>&1 | Out-String).Trim()
$imgStat = Get-Item -LiteralPath $worldImage -ErrorAction SilentlyContinue
$imgLen = if ($imgStat) { $imgStat.Length } else { 0 }
$worldOnDisk = [math]::Round($imgLen / 1GB, 3)

Write-Host ''
Write-Host '==================== AI HOME SANDBOX READY ====================' -ForegroundColor Green
Write-Host ('  container    : {0}' -f $containerName)
Write-Host ('  world image  : {0}' -f $worldImage)
Write-Host ('                 {0:N0} bytes ({1} MiB = {2} GiB) fixed size, on the Windows host' -f $imgLen, $WorldMiB, $worldOnDisk)
Write-Host ('  mount        : /home/aihome = ext4 loop of that image (writable by uid 1000)')
Write-Host ('  limits       : {0}' -f $inspect)
Write-Host ('  rootfs       : read-only, cap-drop=ALL + only SYS_ADMIN, no-new-privileges')
Write-Host ('  network      : none (no interface except lo)')
Write-Host ('  host disk    : C={0} GB free  D={1} GB free' -f (Get-HostDiskFreeGB 'C'), (Get-HostDiskFreeGB 'D'))
Write-Host ('  seeded       : HOUSE_RULES.txt = {0}' -f $seeded)
Write-Host ''
Write-Host '  df inside:'
($dfh -split "`n") | ForEach-Object { Write-Host ('    ' + $_) }
Write-Host ''
Write-Host ('  enter the shell :  docker exec -it -u 1000 {0} sh' -f $containerName)
Write-Host ('  one-shot        :  docker exec {0} -u 1000 df -h /home/aihome' -f $containerName)
Write-Host ('  verify all      :  .\verify.ps1 -AgentName {0}' -f $AgentName)
Write-Host ('  stop (keep)     :  .\stop.ps1 -AgentName {0}' -f $AgentName)
Write-Host ('  reset (wipe)    :  .\start.ps1 -AgentName {0} -Fresh' -f $AgentName)
Write-Host ('  startup time    :  {0:N1} s' -f $swAll.Elapsed.TotalSeconds)
Write-Host '==============================================================' -ForegroundColor Green
exit 0
