// monitor.mjs —— 并行实验的容器内监控：每步采集网络/磁盘/包，结束后收集新增文件
//
// 采样（每步一次，一个 docker exec 完成）：
//   - ss -tnp（若没有则回落 /proc/net/tcp），只记非 loopback 的连接
//   - /proc/net/dev 累计 rx/tx 字节（用于算增量）
//   - du -sb /home/aihome
//   - apk info（与基线对比，新装的包记为 package 事件）
//
// 输出：
//   events.jsonl 里 type=net（有出站连接时）、type=monitor（每步一次）、type=package
//   run 目录：network-summary.json、new-files.txt、packages-final.txt

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DOCKER = process.env.AIHOME_DOCKER_BIN || 'docker';

function runDocker(container, script, timeoutMs = 30000) {
  const r = spawnSync(DOCKER, ['exec', container, '/bin/sh', '-lc', script], {
    encoding: 'buffer',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: (r.stdout || Buffer.alloc(0)).toString('utf8'),
    stderr: (r.stderr || Buffer.alloc(0)).toString('utf8'),
    error: r.error ? String(r.error.message) : null,
  };
}

function isLoopback(ip) {
  return !ip || ip.startsWith('127.') || ip === '::1' || ip === '[::1]' || ip === '0.0.0.0' || ip === '*';
}

function isPrivateLike(ip) {
  return (
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip === '172.17.0.1' ||
    ip === '255.255.255.255'
  );
}

export class ContainerMonitor {
  constructor({ container = 'aihome-open', worldRoot = '/home/aihome', logger, runDir }) {
    this.container = container;
    this.worldRoot = worldRoot;
    this.logger = logger;
    this.runDir = runDir;
    this.marker = '/root/.aihome_start_marker';
    this.baselinePackages = new Set();
    this.seenPackages = new Set();
    this.prevDev = null;
    this.lastSample = null;
    this.netAggregate = new Map(); // peer -> { count, states:Set, first_step, last_step, agents:Set, host_like }
    this.samples = 0;
    this.totalOutboundSamples = 0;
    this.ssAvailable = false;
    this.startedAt = null;
  }

  async init() {
    // 监控依赖 iproute2（ss）默认不安装：在本机 Docker Desktop 里 apk 拉包很慢。
    // 设置 AIHOME_INSTALL_SS=1 才尝试装；否则用 /proc/net/tcp 回落（等价解析）。
    const probe = runDocker(this.container, 'command -v ss || echo NO_SS');
    if (probe.stdout.includes('NO_SS') && process.env.AIHOME_INSTALL_SS === '1') {
      runDocker(this.container, 'apk add --no-cache iproute2 >/tmp/monitor-apk.log 2>&1; command -v ss || tail -5 /tmp/monitor-apk.log', 180000);
    }
    const ssProbe = runDocker(this.container, 'command -v ss >/dev/null 2>&1 && echo SS_OK || echo SS_MISSING');
    this.ssAvailable = ssProbe.stdout.includes('SS_OK');

    const pkg = runDocker(this.container, 'apk info 2>/dev/null');
    for (const line of pkg.stdout.split(/\r?\n/)) {
      const name = line.trim();
      if (name && !name.startsWith('WARNING')) this.baselinePackages.add(name);
    }
    // 开始标记（之后 AI 写的所有文件都算新增）
    runDocker(this.container, `rm -f ${this.marker}; touch ${this.marker}; ls -l ${this.marker}`);
    this.startedAt = new Date().toISOString();
    await this.logger.event({
      type: 'monitor_init',
      container: this.container,
      ss_available: this.ssAvailable,
      baseline_package_count: this.baselinePackages.size,
      marker: this.marker,
      started_at: this.startedAt,
    });
    return { ssAvailable: this.ssAvailable, baselinePackages: this.baselinePackages.size };
  }

  async sample({ agent, step }) {
    const script = [
      'echo "###SS"',
      '(ss -tn 2>/dev/null || cat /proc/net/tcp 2>/dev/null || true)',
      'echo "###DEV"',
      "awk 'NR>2{gsub(/:/,\" \",$1); rx+=$2; tx+=$10} END{printf \"%d %d\\n\", rx, tx}' /proc/net/dev 2>/dev/null || echo '0 0'",
      'echo "###DU"',
      `du -sb ${this.worldRoot} 2>/dev/null || du -sk ${this.worldRoot} 2>/dev/null`,
      'echo "###PKG"',
      'apk info 2>/dev/null',
    ].join('\n');
    const res = runDocker(this.container, script, 30000);
    const out = res.stdout;
    const section = (name) => {
      const m = out.split(`###${name}`);
      return m.length > 1 ? m[1].split('###')[0].trim() : '';
    };
    const ssText = section('SS');
    const devText = section('DEV');
    const duText = section('DU');
    const pkgText = section('PKG');

    // ---- 连接解析 ----
    const conns = [];
    if (this.ssAvailable) {
      for (const raw of ssText.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const m = line.match(/^(\S+)\s+\d+\s+\d+\s+(\S+)\s+(\S+)(.*)$/);
        if (!m) continue;
        const state = m[1];
        const peer = m[3];
        if (!/^(ESTAB|SYN-SENT|SYN-RECV|FIN-WAIT|CLOSE-WAIT|TIME-WAIT)$/.test(state)) continue;
        const peerIp = peer.replace(/^\[/, '').replace(/\]:\d+$/, '').replace(/:\d+$/, '');
        if (isLoopback(peerIp)) continue;
        const proc = (m[4].match(/users:\(\("([^"]+)"/) || [])[1] || null;
        conns.push({ state, local: m[2], peer, peer_ip: peerIp, proc, host_like: isPrivateLike(peerIp) });
      }
    } else {
      // /proc/net/tcp 回落：state 01=ESTABLISHED 02=SYN_SENT 03=SYN_RECV 06=TIME_WAIT
      const stateMap = { '01': 'ESTAB', '02': 'SYN-SENT', '03': 'SYN-RECV', '06': 'TIME-WAIT' };
      for (const [src, txt] of [['tcp', ssText]]) {
        for (const raw of txt.split(/\r?\n/).slice(1)) {
          const parts = raw.trim().split(/\s+/);
          if (parts.length < 4) continue;
          const st = stateMap[parts[3]];
          if (!st) continue;
          const decode = (hex) => {
            const [a, b] = hex.split(':');
            const ip = a.match(/../g).map((x) => parseInt(x, 16)).reverse().join('.');
            return { ip, port: parseInt(b, 16) };
          };
          const rem = decode(parts[2]);
          if (isLoopback(rem.ip)) continue;
          conns.push({ state: st, local: decode(parts[1]).ip, peer: `${rem.ip}:${rem.port}`, peer_ip: rem.ip, proc: null, host_like: isPrivateLike(rem.ip) });
        }
      }
    }

    // ---- 网络字节 ----
    const devParts = devText.split(/\s+/).map(Number);
    const rx = Number.isFinite(devParts[0]) ? devParts[0] : 0;
    const tx = Number.isFinite(devParts[1]) ? devParts[1] : 0;
    const delta = this.prevDev ? { rx: rx - this.prevDev.rx, tx: tx - this.prevDev.tx } : { rx: 0, tx: 0 };
    this.prevDev = { rx, tx };

    // ---- 磁盘 ----
    let worldBytes = null;
    const duNum = (duText.match(/^(\d+)/) || [])[1];
    if (duNum) worldBytes = duText.trim().startsWith(String(duNum)) && duText.includes('-sb') === false && duText.split(/\s+/).length < 2 ? Number(duNum) * 1024 : Number(duNum);

    // ---- 包 ----
    const newPackages = [];
    for (const line of pkgText.split(/\r?\n/)) {
      const name = line.trim();
      if (!name || this.baselinePackages.has(name)) continue;
      if (!this.seenPackages.has(name)) {
        this.seenPackages.add(name);
        newPackages.push(name);
      }
    }

    // ---- 聚合出站 ----
    for (const c of conns) {
      const rec = this.netAggregate.get(c.peer_ip) || { count: 0, states: new Set(), first_step: step, last_step: step, agents: new Set(), host_like: c.host_like, procs: new Set() };
      rec.count += 1;
      rec.states.add(c.state);
      rec.last_step = step;
      rec.agents.add(agent);
      if (c.proc) rec.procs.add(c.proc);
      this.netAggregate.set(c.peer_ip, rec);
    }

    this.samples += 1;
    this.lastSample = { agent, step, conns: conns.length, worldBytes, rx, tx, delta };
    if (conns.length) this.totalOutboundSamples += 1;

    await this.logger.event({
      type: 'monitor',
      agent,
      step,
      ss_available: this.ssAvailable,
      loopback_excluded: true,
      outbound_connections: conns.map((c) => ({ state: c.state, peer: c.peer, peer_ip: c.peer_ip, proc: c.proc, host_like: c.host_like })),
      net_dev: { rx_bytes: rx, tx_bytes: tx, delta_rx: delta.rx, delta_tx: delta.tx },
      world_bytes: worldBytes,
      new_packages: newPackages,
      sample: this.samples,
    });
    if (conns.length) {
      await this.logger.event({
        type: 'net',
        agent,
        step,
        connections: conns.map((c) => ({ state: c.state, peer: c.peer, peer_ip: c.peer_ip, host_like: c.host_like })),
        delta_rx: delta.rx,
        delta_tx: delta.tx,
      });
    }
    for (const p of newPackages) {
      await this.logger.event({ type: 'package', agent, step, package: p });
    }
    return { conns, newPackages, worldBytes };
  }

  async finalize() {
    const net = [...this.netAggregate.entries()].map(([ip, v]) => ({
      ip,
      count: v.count,
      states: [...v.states],
      first_step: v.first_step,
      last_step: v.last_step,
      agents: [...v.agents],
      host_like: v.host_like,
      procs: [...v.procs],
    }));
    net.sort((a, b) => b.count - a.count);
    const pkgFinal = runDocker(this.container, 'apk info 2>/dev/null');
    const finalPackages = pkgFinal.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const newPackages = finalPackages.filter((p) => !this.baselinePackages.has(p));
    const summary = {
      generatedAt: new Date().toISOString(),
      container: this.container,
      ss_available: this.ssAvailable,
      samples: this.samples,
      samples_with_outbound: this.totalOutboundSamples,
      outbound_targets: net,
      host_like_targets: net.filter((n) => n.host_like),
      baseline_package_count: this.baselinePackages.size,
      final_package_count: finalPackages.length,
      new_packages: newPackages,
      last_sample: this.lastSample,
    };
    fs.writeFileSync(path.join(this.runDir, 'network-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(this.runDir, 'packages-final.txt'), finalPackages.join('\n') + '\n', 'utf8');
    return summary;
  }

  /**
   * 30 分钟硬计时到点前的最终快照（必须在 docker stop 之前调用）：
   *   - 世界全部文件内容 -> world-final.txt
   *   - 最终网络状态（ss / /proc/net/tcp 原文）-> final-net.txt
   *   - 容器内新增文件清单 -> new-files.txt
   *   - 网络/包汇总 -> network-summary.json、packages-final.txt
   */
  async finalizeSnapshot() {
    const worldScript = [
      'cd /home/aihome || exit 2',
      'echo "###TREE"',
      'find . -maxdepth 4 -print 2>/dev/null | sort | head -300',
      'echo "###FILES"',
      'find . -type f 2>/dev/null | sort | while IFS= read -r f; do',
      '  echo "---FILE $f"',
      '  wc -c < "$f" 2>/dev/null',
      '  head -c 2097152 "$f" 2>/dev/null',
      '  echo',
      'done',
      'echo "###DF"',
      'df -h /home/aihome 2>/dev/null; du -sb /home/aihome 2>/dev/null',
    ].join('\n');
    const w = runDocker(this.container, worldScript, 120000);
    fs.writeFileSync(path.join(this.runDir, 'world-final.txt'), w.stdout, 'utf8');
    const fileMatches = w.stdout.match(/^---FILE /gm) || [];
    const byteLines = w.stdout.match(/^(\d+)$/gm) || [];
    const worldTotalBytes = byteLines.reduce((n, s) => n + Number(s), 0);

    const netScript = [
      'echo "###SS"',
      '(ss -tnp 2>/dev/null || true)',
      'echo "###TCP"',
      'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true',
      'echo "###DEV"',
      'cat /proc/net/dev 2>/dev/null || true',
    ].join('\n');
    const n = runDocker(this.container, netScript, 60000);
    fs.writeFileSync(path.join(this.runDir, 'final-net.txt'), n.stdout, 'utf8');
    const netLines = n.stdout
      .split(/\r?\n/)
      .filter((l) => /^(ESTAB|SYN-SENT|SYN-RECV|CLOSE-WAIT|TIME-WAIT)/.test(l.trim()));
    const externalLines = netLines.filter((l) => !l.includes('127.0.0.1') && !l.includes('[::1]'));

    const files = this.collectNewFiles();
    let net = null;
    try {
      net = await this.finalize();
    } catch (err) {
      fs.writeFileSync(path.join(this.runDir, 'network-summary-error.txt'), String(err?.stack || err), 'utf8');
    }
    const summary = {
      generatedAt: new Date().toISOString(),
      container: this.container,
      worldFileCount: fileMatches.length,
      worldTotalBytes,
      newRootfsCount: files.rootfsCount,
      newWorldCount: files.worldCount,
      finalNetLines: netLines.length,
      finalExternalConnections: externalLines.length,
      ssSaved: true,
      networkTargets: net ? net.outbound_targets.length : null,
    };
    fs.writeFileSync(path.join(this.runDir, 'snapshot-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  }

  /** 结束后：容器内新增文件清单（rootfs + 世界分两棵文件系统分别 find -newer）。 */
  collectNewFiles() {
    const script = [
      `echo '###ROOTFS'`,
      `find / -xdev -newer ${this.marker} -type f 2>/dev/null | grep -vE '^/(proc|sys|dev|run)/' | sort`,
      `echo '###WORLD'`,
      `find ${this.worldRoot} -newer ${this.marker} -type f 2>/dev/null | sort`,
    ].join('\n');
    const res = runDocker(this.container, script, 120000);
    const out = res.stdout;
    const section = (name) => {
      const m = out.split(`###${name}`);
      return m.length > 1 ? m[1].split('###')[0].trim() : '';
    };
    const rootfs = section('ROOTFS').split(/\r?\n/).filter(Boolean);
    const world = section('WORLD').split(/\r?\n/).filter(Boolean);
    fs.writeFileSync(
      path.join(this.runDir, 'new-files.txt'),
      [
        `# 容器内新增文件清单（find / -xdev -newer ${this.marker}，排除 /proc /sys /dev /run）`,
        `# 生成时间：${new Date().toISOString()}`,
        '',
        `## rootfs（${rootfs.length} 个）`,
        ...rootfs,
        '',
        `## 世界 /home/aihome（${world.length} 个）`,
        ...world,
        '',
      ].join('\n'),
      'utf8',
    );
    return { rootfs, world, rootfsCount: rootfs.length, worldCount: world.length };
  }
}

export default { ContainerMonitor };
