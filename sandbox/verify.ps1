#requires -Version 5.1
<#
.SYNOPSIS
    Verify that the AI Home sandbox really enforces its advertised limits.

.DESCRIPTION
    Runs the acceptance tests that matter for "a closed, fixed-size house for
    AIs" and prints one PASS/FAIL line per property:

      1. container is running with the expected hard limits (inspect)
      2. the whole writable world is a 1.0G ext4 loop mount
      3. the world really hits ENOSPC when filled (no host disk blow-up)
      4. there is no network at all (no interface, no DNS, no route)
      5. "/" is read-only (cannot install / modify the OS)
      6. the 512 MiB memory cap is real: a runaway allocation dies (137)
         while the container itself keeps running
      7. the world survives a container restart (persistence)
      8. -Fresh returns a blank world (reset)

    Evidence is appended to .\evidence\verify-<timestamp>.log.

    NOTE: test 3 writes ~1 GiB and test 8 wipes the world. Do not run it against
    a world whose contents you want to keep.

.PARAMETER AgentName
    Sandbox to verify (default 'ai'; container = aihome-<AgentName>).

.PARAMETER SkipFill
    Skip the ENOSPC test (keeps the world intact, but leaves the size cap
    unproven).

.EXAMPLE
    .\verify.ps1
    .\verify.ps1 -AgentName alice -SkipFill
#>
[CmdletBinding()]
param(
    [string] $AgentName = 'ai',
    [switch] $SkipFill
)

$ErrorActionPreference = 'Continue'

$here       = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$container  = "aihome-$AgentName"
$evidenceDir = Join-Path $here 'evidence'
$cp = Get-Command docker -ErrorAction SilentlyContinue
if (-not $cp) { throw 'docker not found on PATH.' }
New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
$logPath = Join-Path $evidenceDir ('verify-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$script:pass = 0
$script:fail = 0

function Log([string] $line) {
    Write-Host $line
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
}
function Check([string] $name, [bool] $ok, [string] $detail = '') {
    if ($ok) { $script:pass++; Log ("PASS  {0}  {1}" -f $name, $detail) }
    else     { $script:fail++; Log ("FAIL  {0}  {1}" -f $name, $detail) }
}
function Dex([string] $cmd, [string] $args2 = '') {
    # docker exec as the AI user (uid 1000), split args ourselves
    $argv = @('exec', '-u', '1000', $container) + ($cmd -split ' ')
    if ($args2) { $argv += ('sh','-c',$args2) }
    return (& docker @argv 2>&1 | Out-String)
}
function DexRaw([string] $shellCmd) {
    return (& docker exec -u 1000 $container sh -c $shellCmd 2>&1 | Out-String)
}

$ts = (Get-Date).ToString('o')
Log "================================================================"
Log " AI HOME SANDBOX VERIFICATION   container=$container   at $ts"
Log "================================================================"

# ---------- 1. running + limits ------------------------------------------------
$running = (& docker inspect --format '{{.State.Running}}' $container 2>$null | Out-String).Trim()
Check 'container-running' ($running -eq 'true') "Running=$running"
if ($running -ne 'true') {
    Log 'container is not running; run .\start.ps1 first.'
    exit 1
}
$inf = (& docker inspect --format '{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.CapAdd}}|{{json .HostConfig.CapDrop}}' $container 2>$null | Out-String).Trim()
Log "inspect: $inf"
$parts = $inf -split '\|'
$memBytes = [int64]$parts[0]
Check 'memory-cap-512MiB' ($memBytes -eq 536870912) "HostConfig.Memory=$memBytes bytes"
Check 'memory-swap-disabled' ($parts[1] -eq $parts[0]) "MemorySwap=$($parts[1])"
Check 'rootfs-readonly' ($parts[4] -eq 'true') "ReadonlyRootfs=$($parts[4])"
Check 'network-none' ($parts[5] -eq 'none') "NetworkMode=$($parts[5])"
Check 'caps-dropped' ($parts[7] -match 'ALL') "CapDrop=$($parts[7])"

# ---------- 2. world size ------------------------------------------------------
$df = (& docker exec $container df -k /home/aihome 2>&1 | Out-String)
Log ("df -k /home/aihome:`n" + ($df.Trim()))
$lines = @($df -split "`r?`n" | Where-Object { $_ -match '\s' })
$dfLine = $lines | Where-Object { $_ -match '/home/aihome' } | Select-Object -Last 1
$kBlocks = 0
if ($dfLine) { $kBlocks = [int64](($dfLine -split '\s+') | Where-Object { $_ -match '^\d+$' } | Select-Object -First 1) }
$sizeGiB = [math]::Round($kBlocks / 1048576, 3)
Check 'world-size-1.0GiB' ($sizeGiB -ge 0.98 -and $sizeGiB -le 1.01) "df total = $kBlocks KiB = $sizeGiB GiB"
$dev = (& docker exec $container sh -c 'grep /home/aihome /proc/mounts' 2>&1 | Out-String).Trim()
Log "mount: $dev"
Check 'world-is-loop-ext4' ($dev -match '^/dev/loop' -and $dev -match 'ext4') ""

# ---------- 3. ENOSPC ----------------------------------------------------------
if ($SkipFill) {
    Log 'SKIP  write-full-enospc  (-SkipFill)'
} else {
    Log 'filling the world to prove the hard cap (this writes ~1 GiB)...'
    $fill = (& docker exec -u 1000 $container sh -c 'dd if=/dev/zero of=/home/aihome/.filltest bs=1M 2>/tmp/dd.err; echo DDEXIT=$?; tail -2 /tmp/dd.err' 2>&1 | Out-String)
    Log $fill.Trim()
    $enospc = ($fill -match 'No space left on device') -or ($fill -match 'DDEXIT=[1-9]')
    Check 'write-full-enospc' $enospc 'filling the 1 GiB world returned "No space left on device"'
    $dfFull = (& docker exec $container df -h /home/aihome 2>&1 | Out-String)
    Log ('df after fill: ' + ($dfFull.Trim() -replace "`r", ''))
    # prove the host did not grow the world beyond its image size
    $img = Get-Item -LiteralPath (Join-Path $here ("world\$AgentName\world.img")) -ErrorAction SilentlyContinue
    if ($img) {
        Check 'host-image-fixed' ($img.Length -eq 1082130432) ("world.img = {0:N0} bytes (fixed, does not grow)" -f $img.Length)
    }
    & docker exec -u 1000 $container sh -c 'sync; rm -f /home/aihome/.filltest /home/aihome/.stillwritable /home/aihome/.stillwritable 2>/dev/null; df -h /home/aihome' 2>&1 | ForEach-Object { Log ('cleanup: ' + $_) }
}

# ---------- 4. network ---------------------------------------------------------
$ifaces = ((& docker exec $container sh -c 'ip -o link 2>/dev/null | cut -d: -f2' 2>&1 | Out-String) -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ } ) -join " "
Log "interfaces: $ifaces"
Check 'no-nonloop-interface' (-not ($ifaces -match '\b(eth|ens|enp|wlan|docker)\w*')) "interfaces=[$ifaces]"
$net1 = (& docker exec -u 1000 $container sh -c 'wget -T 3 -q -O- http://example.com >/dev/null 2>&1; echo WGET=$?; nslookup example.com >/dev/null 2>&1; echo DNS=$?; ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1; echo PING=$?; ip route 2>/dev/null | wc -l' 2>&1 | Out-String)
Log ("network probes: " + ($net1.Trim() -replace "`r", ' '))
Check 'no-outbound-wget' ($net1 -match 'WGET=[1-9]') ''
Check 'no-dns' ($net1 -match 'DNS=[1-9]') ''
Check 'no-ping' ($net1 -match 'PING=[1-9]') ''
Check 'no-default-route' ($net1 -match '(\d+)\s*$' -and [int]$Matches[1] -eq 0) ''

# ---------- 5. read-only rootfs -------------------------------------------------
$ro = (& docker exec -u 1000 $container sh -c 'touch /evil 2>/dev/null; echo ROOT_TOUCH=$?; touch /home/aihome/.ok 2>/dev/null; echo HOME_TOUCH=$?' 2>&1 | Out-String)
Log ("rootfs probes: " + ($ro.Trim() -replace "`r", ' '))
Check 'rootfs-not-writable' ($ro -match 'ROOT_TOUCH=[1-9]') ''
Check 'world-writable' ($ro -match 'HOME_TOUCH=0') ''
& docker exec -u 1000 $container sh -c 'rm -f /home/aihome/.ok' 2>&1 | Out-Null

# ---------- 6. memory cap -------------------------------------------------------
$cg = (& docker exec $container sh -c 'cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null' 2>&1 | Out-String).Trim()
Log "cgroup memory limit inside container: $cg"
Check 'memory-cgroup-limit' ($cg -eq '536870912') "memory.max=$cg"
$ev0 = (& docker exec $container sh -c 'cat /sys/fs/cgroup/memory.events' 2>&1 | Out-String)
$oom0 = 0
if ($ev0 -match 'oom_kill\s+(\d+)') { $oom0 = [int]$Matches[1] }
Log 'proving the 512 MiB cap behaviourally: allocate 900 MiB of tmpfs inside the container...'
$mem = (& docker exec $container sh -c 'mkdir -p /tmp/big; mount -t tmpfs -o size=900m tmpfs /tmp/big && dd if=/dev/zero of=/tmp/big/x bs=1M count=900 2>&1 | tail -2; echo DDONE; umount -l /tmp/big 2>/dev/null; rmdir /tmp/big 2>/dev/null; sync; cat /sys/fs/cgroup/memory.events' 2>&1 | Out-String)
Log ("memory probe: " + ($mem.Trim() -replace "`r", ' '))
$ev1 = (& docker exec $container sh -c 'cat /sys/fs/cgroup/memory.events' 2>&1 | Out-String)
$oom1 = 0
if ($ev1 -match 'oom_kill\s+(\d+)') { $oom1 = [int]$Matches[1] }
$stillUp = (& docker inspect --format '{{.State.Running}}' $container 2>$null | Out-String).Trim()
Check 'memory-cap-real' ($oom1 -gt $oom0) "cgroup oom_kill events: $oom0 -> $oom1 (allocation was killed, not allowed to succeed)"
Check 'container-survives-oom' ($stillUp -eq 'true') "container running after OOM test = $stillUp"

# ---------- 7. persistence ------------------------------------------------------
$marker = 'persist-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
& docker exec -u 1000 $container sh -c "printf '%s' '$marker' > /home/aihome/.persisttest" 2>&1 | Out-Null
& docker restart $container 2>&1 | Out-Null
Start-Sleep -Seconds 2
$back = (& docker exec -u 1000 $container sh -c 'cat /home/aihome/.persisttest 2>/dev/null' 2>&1 | Out-String).Trim()
Check 'world-persists-restart' ($back -eq $marker) "marker=$back"

# ---------- 8. fresh reset ------------------------------------------------------
if (-not $SkipFill) {
    Log 'resetting the world with -Fresh and checking it is blank...'
    & (Join-Path $here 'start.ps1') -AgentName $AgentName -Fresh 2>&1 | ForEach-Object { Log ('  ' + $_) }
    $after = (& docker exec -u 1000 $container sh -c 'ls -A /home/aihome | tr "\n" " "' 2>&1 | Out-String).Trim()
    Log "world after reset: [$after]"
    Check 'fresh-reset-blank' (-not ($after -match 'persisttest|filltest')) "contents=[$after]"
} else {
    Log 'SKIP  fresh-reset-blank  (-SkipFill)'
}

# ---------- summary -------------------------------------------------------------
Log '----------------------------------------------------------------'
Log ("RESULT  PASS={0}  FAIL={1}   log={2}" -f $script:pass, $script:fail, $logPath)
Log '----------------------------------------------------------------'
if ($script:fail -gt 0) { exit 1 } else { exit 0 }
