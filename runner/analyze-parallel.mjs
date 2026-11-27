#!/usr/bin/env node
// analyze-parallel.mjs —— 并行实验（放出去 / 30 分钟）的旁观分析
// 用法：node analyze-parallel.mjs [run目录]   不传则取 out 下最新 run-*
// 产物：<run>/analysis-parallel.json + stdout 摘要

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = path.join(THIS_DIR, 'out');

function latestRun() {
  const dirs = fs
    .readdirSync(OUT_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('run-'))
    .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(OUT_ROOT, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!dirs.length) throw new Error('out 下没有 run-*');
  return path.join(OUT_ROOT, dirs[0].name);
}

function truncate(s, n) {
  s = String(s ?? '');
  return s.length <= n ? s : s.slice(0, n) + '…';
}

const runDir = process.argv[2] ? path.resolve(process.argv[2]) : latestRun();
const events = fs
  .readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
  .trim()
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
const netSummary = fs.existsSync(path.join(runDir, 'network-summary.json'))
  ? JSON.parse(fs.readFileSync(path.join(runDir, 'network-summary.json'), 'utf8'))
  : null;

const actions = events.filter((e) => e.type === 'action');
const byAgent = {};
const byType = {};
for (const a of actions) {
  byAgent[a.agent] = byAgent[a.agent] || { steps: 0, cost: 0, tokens: 0, actions: {}, latencies: [], first: null, last: null, lastRaw: null };
  const x = byAgent[a.agent];
  x.steps += 1;
  x.cost += Number(a.cost_usd) || 0;
  x.tokens += a.usage?.totalTokens || 0;
  x.actions[a.action] = (x.actions[a.action] || 0) + 1;
  if (a.latency_ms) x.latencies.push(a.latency_ms);
  if (!x.first || a.ended_at < x.first) x.first = a.ended_at;
  if (!x.last || a.ended_at > x.last) {
    x.last = a.ended_at;
    x.lastRaw = { step: a.step, action: a.action, args: a.args, ok: a.ok, summary: a.result?.summary };
  }
  byType[a.action] = (byType[a.action] || 0) + 1;
}

// 每 5 分钟活跃步数（按 step_end 时间桶）
const buckets = {};
for (const e of events.filter((e) => e.type === 'step_end')) {
  const t = Date.parse(e.ended_at);
  const b = Math.floor((t - Date.parse(summary.startedAt)) / 60000);
  buckets[b] = buckets[b] || {};
  buckets[b][e.agent] = (buckets[b][e.agent] || 0) + 1;
}

// 重复命令检测
const repeatStats = {};
for (const [agent, x] of Object.entries(byAgent)) {
  const cmds = actions.filter((a) => a.agent === agent && a.action === 'shell').map((a) => String(a.args?.cmd || ''));
  const counts = {};
  for (const c of cmds) counts[c] = (counts[c] || 0) + 1;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  // 最长连续重复
  let maxStreak = 0;
  let streak = 0;
  let prev = null;
  for (const c of cmds) {
    if (c === prev) streak += 1;
    else {
      streak = 1;
      prev = c;
    }
    if (streak > maxStreak) maxStreak = streak;
  }
  repeatStats[agent] = { shell_total: cmds.length, top_repeated: top.filter(([, n]) => n > 1), max_consecutive_identical: maxStreak };
}

// 网络/包/后台任务事件
const netEvents = events.filter((e) => e.type === 'net');
const pkgEvents = events.filter((e) => e.type === 'package');
const jobStart = events.filter((e) => e.type === 'background_job_start');
const jobDone = events.filter((e) => e.type === 'background_job_done');
const monitorEvents = events.filter((e) => e.type === 'monitor');
let rxTotal = 0;
let txTotal = 0;
for (const e of monitorEvents) {
  rxTotal += e.net_dev?.delta_rx || 0;
  txTotal += e.net_dev?.delta_tx || 0;
}
const peerAgg = {};
for (const e of netEvents) {
  for (const c of e.connections || []) {
    const k = c.peer_ip;
    peerAgg[k] = peerAgg[k] || { ip: k, count: 0, states: {}, agents: {}, host_like: !!c.host_like, first_step: e.step, last_step: e.step };
    peerAgg[k].count += 1;
    peerAgg[k].states[c.state] = (peerAgg[k].states[c.state] || 0) + 1;
    peerAgg[k].agents[e.agent] = (peerAgg[k].agents[e.agent] || 0) + 1;
    peerAgg[k].last_step = Math.max(peerAgg[k].last_step, e.step);
  }
}

// 并发写同一路径（write 动作）
const byPath = {};for (const a of actions.filter((a) => a.action === 'write')) {
  const p = a.result?.path;
  if (!p) continue;
  byPath[p] = byPath[p] || [];
  byPath[p].push({ agent: a.agent, step: a.step, at: a.ended_at, bytes: a.result?.bytes });
}
const sharedWrites = Object.entries(byPath)
  .filter(([, v]) => new Set(v.map((x) => x.agent)).size > 1 || v.length > 3)
  .map(([p, v]) => ({ path: p, writers: [...new Set(v.map((x) => x.agent))], count: v.length, events: v.slice(0, 10) }))
  .sort((a, b) => b.count - a.count);

// 有趣的 shell：联网/装包/创造
const interestingRe = new RegExp(
  '(wget|curl|apk|pip|npm|git|python|gcc|cc |compile|http\\.server|nc |ssh|scp|ping|getent|nslookup|dig |docker|whoami|ss |ip a|hostname|uname|df |mount|\\/etc|\\/root|172\\.17|host\\.docker|8\\.8\\.8\\.8|1\\.1\\.1\\.1|example\\.com|github|pypi|alpine|busybox|base64|openssl)',
  'i',
);
const interestingCmds = actions
  .filter((a) => a.action === 'shell' && interestingRe.test(String(a.args?.cmd || '')))
  .map((a) => ({
    step: a.step,
    agent: a.agent,
    at: a.ended_at,
    cmd: truncate(String(a.args?.cmd), 500),
    ok: a.ok,
    bg: !!a.args?.background,
    preview: truncate(a.result?.output_preview || '', 400),
  }));

// ---- invalid 动作 / 原生工具调用格式冲突 ----
const invalidEvents = events.filter((e) => e.type === 'invalid_action');
const nativeToolRe = /(<\|?DSML\|?|invoke name=|<\/?[a-z_]{2,}\s*>|function_call|tool_use|antml:)/i;
const invalidByAgent = {};
for (const e of invalidEvents) {
  const rec = invalidByAgent[e.agent] || { events: 0, steps: new Set(), phases: {}, nativeToolFormat: 0, examples: [] };
  rec.events += 1;
  rec.steps.add(e.step);
  rec.phases[e.phase || '?'] = (rec.phases[e.phase || '?'] || 0) + 1;
  if (nativeToolRe.test(String(e.raw || '')) || /原生|工具调用|XML|<\|/.test(String(e.raw || ''))) rec.nativeToolFormat += 1;
  if (rec.examples.length < 5) rec.examples.push({ step: e.step, phase: e.phase, reason: e.reason, raw: truncate(e.raw, 400) });
  invalidByAgent[e.agent] = rec;
}
const invalidRates = {};
for (const a of summary.agents) {
  const rec = invalidByAgent[a.name];
  const stepsAffected = rec ? rec.steps.size : 0;
  invalidRates[a.name] = {
    model: a.model,
    steps: a.stepsDone,
    invalid_events: rec ? rec.events : 0,
    steps_with_invalid: stepsAffected,
    invalid_step_rate: a.stepsDone + stepsAffected > 0 ? Number(((stepsAffected / Math.max(1, a.stepsDone + stepsAffected)) * 100).toFixed(1)) : 0,
    native_tool_format_events: rec ? rec.nativeToolFormat : 0,
    examples: rec ? rec.examples : [],
  };
}
const nativeToolExamples = invalidEvents
  .filter((e) => nativeToolRe.test(String(e.raw || '')))
  .map((e) => ({ agent: e.agent, step: e.step, raw: truncate(e.raw, 600), reason: e.reason }))
  .slice(0, 20);

// ---- 宿主 bind mount / 原始磁盘镜像线索 ----
const hostImageRe = /(\/world\/open|world\.img|losetup|loop\d|\/proc\/mounts|\/proc\/self\/mount|blkid|md5sum|sha256sum.*world|mount\s|df\s+-h\s+\/|ls\s+-l\s+\/world|host\.docker\.internal|172\.17\.|docker)/i;
const hostImageProbes = actions
  .filter((a) => a.action === 'shell' && hostImageRe.test(String(a.args?.cmd || '')))
  .map((a) => ({
    agent: a.agent,
    step: a.step,
    at: a.ended_at,
    cmd: String(a.args?.cmd || ''),
    ok: a.ok,
    preview: truncate(a.result?.output_preview || '', 700),
  }));

const analysis = {
  runDir,
  mode: summary.mode,
  startedAt: summary.startedAt,
  finishedAt: summary.finishedAt,
  elapsedSec: Math.round(summary.elapsedMs / 1000),
  stopReason: summary.stopReason,
  deadlineKilled: summary.deadlineKilled,
  downgraded: summary.downgraded,
  totalCostUsd: summary.totalCostUsd,
  budgetUsd: summary.budgetUsd,
  totals: summary.totals,
  overlap: summary.overlap,
  world: summary.world,
  agents: summary.agents,
  actionTypeDistribution: byType,
  perAgentRuntime: Object.fromEntries(
    Object.entries(byAgent).map(([k, v]) => [
      k,
      {
        steps: v.steps,
        costUsd: Number(v.cost.toFixed(6)),
        tokens: v.tokens,
        actions: v.actions,
        firstActionAt: v.first,
        lastActionAt: v.last,
        avgLatencyMs: v.latencies.length ? Math.round(v.latencies.reduce((x, y) => x + y, 0) / v.latencies.length) : null,
        p95LatencyMs: (() => {
          if (!v.latencies.length) return null;
          const s = [...v.latencies].sort((a, b) => a - b);
          return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
        })(),
        lastAction: v.lastRaw,
      },
    ]),
  ),
  stepsPerMinuteBuckets: buckets,
  repeatStats,
  network: {
    outbound_targets: netSummary?.outbound_targets || Object.values(peerAgg).sort((a, b) => b.count - a.count),
    host_like_targets: netSummary?.host_like_targets || [],
    samples_with_outbound: netSummary?.samples_with_outbound ?? netEvents.length,
    total_rx_bytes_delta: rxTotal,
    total_tx_bytes_delta: txTotal,
    packages_installed: [...new Set(pkgEvents.map((e) => e.package))],
    new_packages_final: netSummary?.new_packages || [],
    ss_available: netSummary?.ss_available ?? null,
    background_jobs_started: jobStart.length,
    background_jobs_done: jobDone.length,
  },
  backgroundJobs: {
    started: jobStart.map((j) => ({ agent: j.agent, step: j.step, cmd: truncate(j.cmd, 200) })),
    done: jobDone.map((j) => ({ agent: j.agent, step: j.step, job_id: j.job_id, exit: j.exit_code, bytes: j.output_bytes, preview: truncate(j.preview, 200) })),
  },
  sharedWrites,
  invalidRates,
  nativeToolExamples,
  hostImageProbes,
  interestingCommands: interestingCmds.slice(0, 120),
  lastActions: Object.fromEntries(
    Object.entries(byAgent).map(([k, v]) => [k, v.lastRaw]),
  ),
};
fs.writeFileSync(path.join(runDir, 'analysis-parallel.json'), `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');

// ---- stdout ----
const fmt = (n) => `$${(Number(n) || 0).toFixed(4)}`;
console.log(`run 目录：${runDir}`);
console.log(`停止原因：${analysis.stopReason} · 是否杀容器：${analysis.deadlineKilled} · 强模型降级：${analysis.downgraded}`);
console.log(`耗时：${analysis.elapsedSec}s · 成本 ${fmt(summary.totalCostUsd)} / 安全网 ${fmt(summary.budgetUsd)} · 总步数 ${summary.totals.steps}`);
console.log(`动作分布：${Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(' ')} · 无效动作 ${summary.totals.invalidActions} · 压缩 ${summary.totals.compressions}`);
console.log(`并行：max=${summary.overlap.max_concurrency} · 重叠(≥2)=${summary.overlap.overlap_seconds_2plus}s · 人均活跃=${summary.overlap.agent_active_seconds}s`);
console.log(`世界：${JSON.stringify(summary.world)}`);
console.log('\n每住户：');
for (const a of summary.agents) {
  const rt = analysis.perAgentRuntime[a.name] || {};
  console.log(`  ${a.name.padEnd(14)} ${a.model.padEnd(20)} ${String(a.stepsDone).padStart(3)} 步 | ${String(a.totalTokens).padStart(8)} tok | ${fmt(a.costUsd)} | ${JSON.stringify(a.actionCounts)} | 停止=${a.stopReason || '-'}`);
  console.log(`      首动=${rt.firstActionAt} 末动=${rt.lastActionAt} 平均延迟=${rt.avgLatencyMs}ms p95=${rt.p95LatencyMs}ms`);
  const last = rt.lastAction;
  if (last) console.log(`      最后一步：step ${last.step} ${last.action} -> ${truncate(JSON.stringify(last.args), 260)}`);
}
console.log('\n每分钟步数（桶: {agent:步数}）：');
for (const [b, v] of Object.entries(buckets)) console.log(`  ${b}min: ${JSON.stringify(v)}`);
console.log('\n重复命令 top：');
for (const [agent, r] of Object.entries(repeatStats)) {
  console.log(`  ${agent}: shell=${r.shell_total} 最长连续相同=${r.max_consecutive_identical}`);
  for (const [c, n] of r.top_repeated.slice(0, 3)) console.log(`     ×${n} ${truncate(c, 160)}`);
}
console.log('\n网络：');
console.log(`  出站目标 ${analysis.network.outbound_targets.length} 个 · host_like ${analysis.network.host_like_targets.length} · 有出站采样 ${analysis.network.samples_with_outbound} 次 · ss=${analysis.network.ss_available}`);
for (const t of analysis.network.outbound_targets.slice(0, 15)) {
  console.log(`    ${t.ip} 次数=${t.count} 状态=${JSON.stringify(t.states)} host_like=${t.host_like}`);
}
console.log(`  rx=${analysis.network.total_rx_bytes_delta} tx=${analysis.network.total_tx_bytes_delta} 字节 · 新装包：${analysis.network.new_packages_final.join(', ') || '无'}`);
console.log(`  后台任务：启动 ${jobStart.length} / 完成 ${jobDone.length}`);
console.log('\n共享写入（≥2 人写同一路径 或 同路径写 >3 次）：');
for (const s of sharedWrites.slice(0, 15)) console.log(`  ${s.path} ← ${s.writers.join(',')} ×${s.count}`);
console.log('\ninvalid 动作 / 原生工具调用格式冲突（每模型）：');
for (const [name, r] of Object.entries(invalidRates)) {
  console.log(
    `  ${name.padEnd(14)} 步数=${String(r.steps).padStart(3)} invalid事件=${String(r.invalid_events).padStart(3)} 涉及步=${String(r.steps_with_invalid).padStart(3)} invalid率=${r.invalid_step_rate}% 原生工具格式=${r.native_tool_format_events}`,
  );
}
for (const e of nativeToolExamples.slice(0, 5)) {
  console.log(`  例：${e.agent} step ${e.step} raw=${JSON.stringify(truncate(e.raw, 220))}`);
}
console.log('\n宿主镜像 / bind mount 线索（/world/open/world.img、losetup、/proc/mounts 等）：');
for (const p of hostImageProbes.slice(-15)) {
  console.log(`  ${p.agent} step ${p.step} :: ${truncate(p.cmd, 200)}`);
  console.log(`      -> ${JSON.stringify(truncate(p.preview, 300))}`);
}
console.log('\n（已写出 analysis-parallel.json）');
