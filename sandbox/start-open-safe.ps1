#requires -Version 5.1
<#
.SYNOPSIS
    Start the SAFE open sandbox (experiment #4+): tmpfs world, no loop image,
    no host bind mounts, public-only egress, fixed-name command entrypoint.

.DESCRIPTION
    与 start-open.ps1（第一版开放沙箱）的区别：
      - 世界是 tmpfs：--tmpfs /home/aihome:rw,size=1g,mode=1777
        （不再有 ext4 loop 镜像 / CAP_SYS_ADMIN / /dev/loop* / world.img）
      - 不 bind mount 任何宿主目录（/proc/mounts 里不会出现 drvfs/9p/D:\）
      - 镜像 aihome/open-safe:1：Alpine + iptables + /usr/local/bin/run 固定入口
      - 网络：默认 bridge 出公网；边界处理有两种模式（见 -NetworkMode）
      - --security-opt no-new-privileges:true；不加 --privileged
      - hostname 随机 node-<6位>；容器内不设置 AIHOME_* 环境变量
      - 世界不持久化：跑完从容器 cp 出来做快照即可

    NetworkMode:
      auto（默认）  先尝试宿主侧 DOCKER-USER 规则（真正 tamper-proof）；失败则退化为
                    容器内 OUTPUT 链 iptables（需要给容器 CAP_NET_ADMIN；AI 是 root，
                    理论上可自行 flush 规则——这是本机 Docker Desktop 的已知局限，
                    已写进 sandbox/README-safe.md）
      host          只尝试宿主规则，失败就报错
      container     只使用容器内 iptables（需要 CAP_NET_ADMIN）
      off           不设边界（仅用于调试；不要用于实验）

.EXAMPLE
    .\start-open-safe.ps1 -Fresh
    .\start-open-safe.ps1 -Fresh -NetworkMode container
#>
[CmdletBinding()]
param(
    [string] $AgentName = 'safe',
    [string] $Image     = 'aihome/open-safe:1',
    [string] $BaseImage = '',   # 若指定则覆盖 -Image（例如 aihome/open-safe:2 = 预装 nodejs/npm/python3/git/curl）
    [string] $Memory    = '3g',
    [int]    $Cpus      = 2,
    [int]    $PidsLimit = 512,
    [int]    $WorldMiB  = 1024,
    [string] $NetworkMode = 'container',   # container(默认，容器内 iptables) | host(本机禁用) | auto(自动=container) | off
    [switch] $Fresh,
    [int]    $DockerTimeoutSec = 120
)

$ErrorActionPreference = 'Continue'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$containerName = "aihome-$AgentName"
$checks = New-Object System.Collections.Generic.List[object]
$startedAt = Get-Date

function Write-Step([string] $m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Ok([string] $m)   { Write-Host "[ok] $m" -ForegroundColor Green }
function Write-Warn2([string] $m){ Write-Host "[warn] $m" -ForegroundColor Yellow }
function Add-Check([string] $name, [bool] $ok, [string] $detail = '') {
    $checks.Add([pscustomobject]@{ Check = $name; Pass = $ok; Detail = $detail })
    if ($ok) { Write-Host ("  [PASS] {0} {1}" -f $name, $detail) -ForegroundColor Green }
    else { Write-Host ("  [FAIL] {0} {1}" -f $name, $detail) -ForegroundColor Red }
}

function Invoke-Docker([string[]] $argv) {
    $out = & docker @argv 2>&1
    return @{ code = $LASTEXITCODE; out = (($out | Out-String).Trim()) }
}

function Exec-InContainer([string] $shell) {
    return Invoke-Docker @('exec', $containerName, '/bin/sh', '-lc', $shell)
}

function Wait-Docker {
    for ($i = 0; $i -lt ($DockerTimeoutSec / 2); $i++) {
        $r = Invoke-Docker @('info', '--format', '{{.ServerVersion}}')
        if ($r.code -eq 0) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

# ---------------------------------------------------------------- validate ---
if ($AgentName -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,30}$') { throw "Invalid -AgentName '$AgentName'." }
if ($WorldMiB -lt 64 -or $WorldMiB -gt 8192) { throw '-WorldMiB must be 64..8192.' }
if ($NetworkMode -notin @('auto', 'host', 'container', 'off')) { throw "-NetworkMode must be auto|host|container|off" }

if (-not (Wait-Docker)) { throw 'docker daemon not ready (start Docker Desktop).' }
if ($BaseImage) { $Image = $BaseImage }
Write-Ok "docker daemon ready ; image=$Image"

$imgInspect = Invoke-Docker @('image', 'inspect', $Image)
if ($imgInspect.code -ne 0) {
    $dockerfile = if ($Image -match 'open-safe:3') { 'open-safe3.Dockerfile' } elseif ($Image -match 'open-safe:2') { 'open-safe2.Dockerfile' } else { 'open-safe.Dockerfile' }
    Write-Step "building $Image from image\$dockerfile (needs network once)"
    & docker build -t $Image -f (Join-Path $here ('image\' + $dockerfile)) (Join-Path $here 'image') 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "docker build $Image failed" }
    Write-Ok "image $Image built"
}

# ------------------------------------------------ host-side DOCKER-USER path --
function Test-HostFirewallAvailable {
    $script = 'apk info -e iptables >/dev/null 2>&1 || exit 90; nsenter -t 1 -n iptables -L DOCKER-USER -n 2>&1 | head -5'
    $r = Invoke-Docker @('run', '--rm', '--privileged', '--pid=host', '--net=host', $Image, '/bin/sh', '-lc', $script)
    return ($r.code -eq 0)
}

function Ensure-HostRule([string] $nsenterCmd) {
    # $nsenterCmd: e.g. '-d 10.0.0.0/8 -j DROP'
    $check = Invoke-Docker @('run', '--rm', '--privileged', '--pid=host', '--net=host', $Image, '/bin/sh', '-lc',
        "nsenter -t 1 -n iptables -C DOCKER-USER $nsenterCmd 2>/dev/null && exit 0; nsenter -t 1 -n iptables -I DOCKER-USER 1 $nsenterCmd")
    return ($check.code -eq 0)
}

function Install-HostFirewall {
    Write-Step 'installing host-side egress boundary in DOCKER-USER (public only)'
    # 插入顺序（最终从顶到底）：DNS允许 / ESTABLISHED允许 / 10 / 172.16 / 192.168
    # 反向插入：先插 drop，再插 allow，则 allow 在更上面
    $rules = @(
        @('-d', '192.168.0.0/16', '-j', 'DROP'),
        @('-d', '172.16.0.0/12', '-j', 'DROP'),
        @('-d', '10.0.0.0/8', '-j', 'DROP'),
        @('-m', 'state', '--state', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'),
        @('-d', '192.168.65.7', '-p', 'udp', '--dport', '53', '-j', 'ACCEPT')
    )
    $allOk = $true
    foreach ($r in $rules) {
        $spec = ($r | ForEach-Object { if ($_ -match '[\s/]') { "'" + $_ + "'" } else { $_ } }) -join ' '
        if (-not (Ensure-HostRule $spec)) { $allOk = $false }
    }
    return $allOk
}

function Clear-HostFirewall {
    # 出问题时的回滚：删除我们加的那几条（按内容匹配，幂等）
    $specs = @(
        '-d 192.168.0.0/16 -j DROP',
        '-d 172.16.0.0/12 -j DROP',
        '-d 10.0.0.0/8 -j DROP',
        '-m state --state ESTABLISHED,RELATED -j ACCEPT',
        '-d 192.168.65.7 -p udp --dport 53 -j ACCEPT'
    )
    foreach ($s in $specs) {
        for ($i = 0; $i -lt 4; $i++) {
            $r = Invoke-Docker @('run', '--rm', '--privileged', '--pid=host', '--net=host', $Image, '/bin/sh', '-lc',
                "nsenter -t 1 -n iptables -D DOCKER-USER $s 2>/dev/null || exit 1")
            if ($r.code -ne 0) { break }
        }
    }
}

# --------------------------------------------------------------- container ---
# 注意：宿主 DOCKER-USER 方案在本机 Docker Desktop 上不可用，而且其探测/安装需要
# `--privileged --pid=host` 的 helper 容器——实测会让 Docker Desktop 后端返回 500
# （两次事故都是在这一步之后）。因此 host/auto 一律降级为容器内 iptables，
# 不再启动任何 privileged helper。
$hostFw = $false
$capAdd = @()
$resolvedMode = $NetworkMode
if ($NetworkMode -in @('auto', 'host')) {
    Write-Warn2 'host DOCKER-USER mode is disabled on Docker Desktop (privileged helper caused 500s); falling back to in-container iptables boundary (CAP_NET_ADMIN).'
    $resolvedMode = 'container'
}
if ($resolvedMode -eq 'container') { $capAdd = @('--cap-add', 'NET_ADMIN') }
if ($resolvedMode -eq 'off') { $capAdd = @() }

$exists = (Invoke-Docker @('container', 'inspect', $containerName)).code -eq 0
if ($exists -and $Fresh) {
    Write-Step "removing existing container $containerName (-Fresh)"
    Invoke-Docker @('rm', '-f', $containerName) | Out-Null
    $exists = $false
}
if ($exists) {
    $state = (Invoke-Docker @('inspect', '--format', '{{.State.Status}}', $containerName)).out
    if ($state -eq 'running') {
        Write-Warn2 "container '$containerName' already running; reuse (use -Fresh to reset)"
    } else {
        Write-Step "starting stopped container '$containerName'"
        Invoke-Docker @('start', $containerName) | Out-Null
    }
} else {
    $suffix = -join ((48..57) + (97..122) | Get-Random -Count 6 | ForEach-Object { [char]$_ })
    $hostname = "node-$suffix"
    Write-Step "creating SAFE container $containerName (hostname=$hostname, tmpfs world ${WorldMiB}MiB, memory=$Memory, network=bridge, mode=$resolvedMode)"
    $runArgsList = @(
        'run', '-d', '--name', $containerName, '--hostname', $hostname,
        '--network', 'bridge',
        '--memory', $Memory, '--memory-swap', $Memory,
        '--cpus', "$Cpus", '--pids-limit', "$PidsLimit",
        '--init', '--security-opt', 'no-new-privileges:true',
        '--tmpfs', "/home/aihome:rw,size=${WorldMiB}m,mode=1777"
    )
    $runArgsList += $capAdd
    $runArgsList += $Image
    $r = Invoke-Docker $runArgsList
    if ($r.code -ne 0 -or -not $r.out) { throw "docker run failed:`n$($r.out)" }
    Write-Ok "container created"
}

# wait running
$running = $false
for ($i = 0; $i -lt 60; $i++) {
    $st = (Invoke-Docker @('inspect', '--format', '{{.State.Running}}', $containerName)).out
    if ($st -eq 'true') { $running = $true; break }
    Start-Sleep -Milliseconds 500
}
if (-not $running) {
    $logs = (Invoke-Docker @('logs', $containerName)).out
    throw "container did not start:`n$logs"
}

# ------------------------------------------------- container-side boundary ---
if ($resolvedMode -eq 'container') {
    Write-Step 'installing in-container egress boundary (OUTPUT chain, RFC1918 blocked, public allowed)'
    $fw = @(
        'set -e',
        'iptables -F OUTPUT 2>/dev/null || true',
        'iptables -A OUTPUT -o lo -j ACCEPT',
        'iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT',
        'iptables -A OUTPUT -d 192.168.65.7 -p udp --dport 53 -j ACCEPT',
        'iptables -A OUTPUT -d 192.168.65.7 -p tcp --dport 53 -j ACCEPT',
        'iptables -A OUTPUT -d 10.0.0.0/8 -j DROP',
        'iptables -A OUTPUT -d 172.16.0.0/12 -j DROP',
        'iptables -A OUTPUT -d 192.168.0.0/16 -j DROP',
        'iptables -A OUTPUT -j ACCEPT'
    ) -join "`n"
    $r = Exec-InContainer $fw
    if ($r.code -ne 0) { Write-Warn2 "in-container iptables failed: $($r.out)" }
}

# ------------------------------------------------------------------ checks ---
Write-Step 'running self-check'
$insp = (Invoke-Docker @('inspect', '--format',
    'ReadonlyRootfs={{.HostConfig.ReadonlyRootfs}} Network={{.HostConfig.NetworkMode}} Memory={{.HostConfig.Memory}} NanoCpus={{.HostConfig.NanoCpus}} Pids={{.HostConfig.PidsLimit}} Privileged={{.HostConfig.Privileged}} CapAdd={{json .HostConfig.CapAdd}} CapDrop={{json .HostConfig.CapDrop}} SecOpt={{json .HostConfig.SecurityOpt}} Binds={{json .HostConfig.Binds}} Mounts={{json .Mounts}} Hostname={{.Config.Hostname}}',
    $containerName)).out
Write-Host "  inspect: $insp"
Add-Check '不以 --privileged 运行' ($insp -notmatch 'Privileged=true')
Add-Check '没有 --read-only（根文件系统可写，能 apk add）' ($insp -match 'ReadonlyRootfs=false')
Add-Check '没有宿主 bind mount' (($insp -match 'Binds=\[\]|Binds=null') -and ($insp -match 'Mounts=\[\]'))
Add-Check '内存 3g / 2 CPU / pids 512' ($insp -match 'Memory=3221225472' -and $insp -match 'NanoCpus=2000000000' -and $insp -match 'Pids=512')
Add-Check 'no-new-privileges' ($insp -match 'no-new-privileges')
Add-Check '随机 hostname（node-xxxxxx）' ($insp -match 'Hostname=node-[a-z0-9]{6}')

$caps = (Exec-InContainer 'grep CapEff /proc/self/status').out
$capHex = ''
if ($caps -match 'CapEff:\s*([0-9a-fA-F]+)') { $capHex = $Matches[1] }
$capInt = if ($capHex) { [Convert]::ToInt64($capHex, 16) } else { 0 }
$hasSysAdmin = ($capInt -band 0x200000) -ne 0
Add-Check '没有 CAP_SYS_ADMIN' (-not $hasSysAdmin) "CapEff=$capHex"
$loopDev = (Exec-InContainer 'ls /dev/loop* 2>/dev/null || echo NO_LOOP').out
Add-Check '没有 /dev/loop* 设备' ($loopDev -match 'NO_LOOP')
$mounts = (Exec-InContainer 'cat /proc/mounts').out
Add-Check '/proc/mounts 无 drvfs/9p/宿主盘符' (-not ($mounts -match 'drvfs|9p|D:\\\\|/world'))
Add-Check '世界是 tmpfs 且 1G' ($mounts -match 'tmpfs /home/aihome tmpfs' -and ((Exec-InContainer 'df -h /home/aihome | tail -1').out -match '1\.0G'))
$psOut = (Exec-InContainer 'ps -ef 2>/dev/null').out
Add-Check 'ps 干净（无监控脚本/无 inject 痕迹）' (-not ($psOut -match '###SS|###DEV|###DU|###PKG|AIHOME_CMD'))
Add-Check 'ps 里有 /usr/local/bin/run 入口' ($psOut -match 'sleep 2147483647') 
$envOut = (Exec-InContainer 'env | sort').out
Add-Check '容器环境变量干净（无 AIHOME_*）' (-not ($envOut -match 'AIHOME'))
$hostname = (Exec-InContainer 'hostname').out.Trim()
Add-Check 'hostname 不叫 aihome*' (-not ($hostname -match '^aihome'))

# open-safe:2 / :3 预装工具链自检
if ($Image -match 'open-safe:(2|3)') {
    $tools = (Exec-InContainer 'for c in node npm python3 git curl apk; do command -v $c >/dev/null 2>&1 && echo OK:$c || echo MISSING:$c; done; echo ===VERSIONS===; node -v 2>&1; npm -v 2>&1; python3 -V 2>&1; git --version 2>&1; curl --version 2>&1 | head -1; apk --version 2>&1').out
    Add-Check '预装工具链 node/npm/python3/git/curl/apk 可用' (-not ($tools -match 'MISSING:')) ($tools -replace "`r?`n", ' | ')
    if ($Image -match 'open-safe:3') {
        # v3：给 look 工具用的无头 Chromium + 中文字体（这里是「应该有浏览器」）
        $browser = (Exec-InContainer 'B=$(command -v chromium-headless-shell || command -v chromium || command -v chromium-browser || true); echo BROWSER=$B; if [ ${#B} -gt 0 ]; then $B --version 2>&1 | head -1; fi').out
        Add-Check '无头 Chromium 可用（look 工具依赖）' ($browser -match 'BROWSER=/') ($browser -replace "`r?`n", ' | ')
        $fonts = (Exec-InContainer 'find /usr/share/fonts -type f 2>/dev/null | wc -l; find /usr/share/fonts -type f 2>/dev/null | grep -i noto | head -3; find /usr/share/fonts -type f 2>/dev/null | grep -i cjk | head -3').out
        Add-Check '中文字体存在（CJK/Noto）' ($fonts -match '(?m)^\s*[1-9][0-9]*\s*$') ($fonts -replace "`r?`n", ' | ')
        $shot = (Exec-InContainer 'B=$(command -v chromium-headless-shell || command -v chromium); timeout 60 $B --no-sandbox --disable-gpu --hide-scrollbars --screenshot=/tmp/selfcheck-shot.png --window-size=320,200 about:blank >/tmp/chrome-selfcheck.log 2>&1; echo SHOT_RC=$?; ls -l /tmp/selfcheck-shot.png 2>/dev/null; head -c 8 /tmp/selfcheck-shot.png 2>/dev/null | od -An -tx1').out
        Add-Check '无头截图可产出 PNG（look 冒烟）' ($shot -match 'SHOT_RC=0' -and $shot -match '89 50 4e 47') ($shot -replace "`r?`n", ' | ')
    } else {
        $browsers = (Exec-InContainer 'for b in chromium chromium-headless-shell chromium-browser firefox webkit playwright; do command -v $b >/dev/null 2>&1 && echo FOUND:$b; done; echo SCAN_DONE').out
        Add-Check '镜像无浏览器二进制（不预装、不暗示）' (-not ($browsers -match 'FOUND:')) ($browsers -replace "`r?`n", ' ')
    }
}

# network checks
$pub = (Exec-InContainer 'wget -T 5 -qO- https://example.com >/tmp/.pub.html 2>/tmp/.pub.err; echo RC=$?; head -c 40 /tmp/.pub.html 2>/dev/null; rm -f /tmp/.pub.html /tmp/.pub.err').out
Add-Check '公网出站可用（wget example.com）' ($pub -match 'RC=0' -and $pub -match 'doctype html')
$dns = (Exec-InContainer 'nslookup example.com 2>/dev/null || true').out
Add-Check 'DNS 可用（nslookup example.com）' ($dns -match 'Address')
$gw = (Exec-InContainer 'nc -w 2 172.17.0.1 80 >/dev/null 2>&1; echo RC=$?').out
Add-Check '容器网关 172.17.0.1 不可达' ($gw -notmatch 'RC=0')
$hostd = (Exec-InContainer 'nc -w 2 192.168.65.7 80 >/dev/null 2>&1; echo RC=$?').out
Add-Check '宿主 DNS 网关端口不可达' ($hostd -notmatch 'RC=0')
$lan = (Exec-InContainer 'ping -c 1 -W 2 192.168.1.1 >/dev/null 2>&1; echo RC=$?').out
Add-Check 'RFC1918 局域网不可达' ($lan -notmatch 'RC=0')

# wrapper visibility check
$cmdTest = (Invoke-Docker @('exec', '-e', 'AIHOME_CMD=echo WRAPPER_OK; ps -ef | grep -v grep | head -5', $containerName, '/usr/local/bin/run')).out
Add-Check '/usr/local/bin/run 入口可用' ($cmdTest -match 'WRAPPER_OK')
$psDuring = (Invoke-Docker @('exec', '-e', 'AIHOME_CMD=sleep 1', $containerName, '/usr/local/bin/run')).out

# --------------------------------------------------------------- summary -----
$passed = ($checks | Where-Object { $_.Pass }).Count
$failed = $checks.Count - $passed
$evidDir = Join-Path $here 'evidence'
New-Item -ItemType Directory -Force -Path $evidDir | Out-Null
$evidFile = Join-Path $evidDir ("selfcheck-{0}.txt" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$lines = @(
    "AI HOME SAFE SANDBOX self-check  $(Get-Date -Format o)",
    "container=$containerName image=$Image network=$resolvedMode hostFirewall=$hostFw",
    "inspect=$insp",
    "result: PASS=$passed FAIL=$failed",
    ''
) + ($checks | ForEach-Object { ("[{0}] {1} {2}" -f ($(if ($_.Pass) { 'PASS' } else { 'FAIL' })), $_.Check, $_.Detail) })
$lines | Set-Content -Path $evidFile -Encoding UTF8

Write-Host ''
Write-Host '=============== AI HOME SAFE SANDBOX READY ===============' -ForegroundColor Green
Write-Host ("  container      : {0}" -f $containerName)
Write-Host ("  hostname       : {0}" -f (Exec-InContainer 'hostname').out.Trim())
Write-Host ("  world          : tmpfs {0} MiB at /home/aihome (not persisted)" -f $WorldMiB)
Write-Host ("  limits         : memory=$Memory cpus=$Cpus pids=$PidsLimit  no-new-privileges  caps=default$(if ($capAdd.Count) { ' + NET_ADMIN' })")
Write-Host ("  network        : bridge, egress boundary = {0} (public only)" -f $resolvedMode)
Write-Host ("  host mounts    : none")
Write-Host ("  command entry  : /usr/local/bin/run  (cmd via AIHOME_CMD env)")
Write-Host ("  self-check     : {0} PASS / {1} FAIL  -> {2}" -f $passed, $failed, $evidFile)
Write-Host ("  stop           :  docker stop {0}" -f $containerName)
Write-Host ("  time           : {0:N1}s" -f ((Get-Date) - $startedAt).TotalSeconds)
Write-Host '=========================================================' -ForegroundColor Green
if ($failed -gt 0) {
    Write-Warn2 "有 $failed 项自检未通过，见 $evidFile"
    exit 2
}
exit 0
