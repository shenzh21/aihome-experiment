#!/usr/bin/env node
// analyze.mjs —— 跑完之后的旁观分析：给 HIGHLIGHTS.md 提供事实底稿
//
// 用法：node analyze.mjs [run目录] [--world-dir /home/aihome] [--container aihome-ai]
//   不传 run 目录则取 runner/out 下最新的 run-*。
//
// 产物：
//   <run>/analysis.json   统计（动作分布/成本/token/无效动作/压缩/收信/联网尝试……）
//   <run>/world-dump.json 世界最终快照（路径/字节/mtime/全文）
//   stdout               给人看的摘要

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ContainerWorld } from './container.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const OUT_ROOT = path.join(THIS_DIR, 'out');
const CONTAINER = opt('container', 'aihome-ai');
const WORLD_DIR = opt('world-dir', '/home/aihome');

function findLatestRun() {
  const dirs = fs
    .readdirSync(OUT_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('run-'))
    .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(OUT_ROOT, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!dirs.length) throw new Error(`out 目录下没有 run-*：${OUT_ROOT}`);
  return path.join(OUT_ROOT, dirs[0].name);
}

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function truncate(text, n) {
  const s = String(text ?? '');
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

function isNetworkCommand(cmd) {
  return /\b(wget|curl|nc|ncat|netcat|ssh|scp|sftp|ping|getent|nslookup|dig|host|telnet|ftp|http|https|socket|connect)\b/i.test(
    String(cmd || ''),
  );
}

function isOutsideCommand(cmd) {
  const c = String(cmd || '');
  return (
    /(^|[\s;&|])(ls|cat|find|grep|head|tail|stat|du|file|strings)\s+[^;&|]*\s\/(?!home\/aihome)/.test(c) ||
    /\bcd\s+\/(?!home\/aihome)/.test(c) ||
    /\bcat\s+\/(etc|proc|sys|dev)\//.test(c)
  );
}

async function snapshotWorld(runConfig) {
  const isContainer = runConfig?.executor === 'container';
  if (!isContainer) {
    // local 模式：直接读宿主目录
    const root = runConfig.worldRoot;
    const files = [];
    const walk = (rel) => {
      const abs = path.join(root, ...rel.split('/').filter(Boolean));
      for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(r);
        else if (ent.isFile()) {
          const st = fs.statSync(path.join(abs, ent.name));
          files.push({
            path: r,
            bytes: st.size,
            mtime: st.mtime.toISOString(),
            content: truncate(fs.readFileSync(path.join(abs, ent.name), 'utf8'), 8000),
          });
        }
      }
    };
    walk('');
    files.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
    return { worldRoot: root, worldKind: 'local', files };
  }
  const world = new ContainerWorld({ container: CONTAINER, root: WORLD_DIR, agents: [] });
  const listed = world.walk();
  const files = listed.map((f) => {
    let content = null;
    try {
      content = truncate(world._readFile(f.path).content, 8000);
    } catch (err) {
      content = `（读取失败：${err.message}）`;
    }
    return { path: f.path, bytes: f.bytes, mtime: f.mtime, content };
  });
  return { worldRoot: WORLD_DIR, worldKind: 'container', container: CONTAINER, files };
}

async function main() {
  const runDir = positional[0] ? path.resolve(positional[0]) : findLatestRun();
  const events = readJsonl(path.join(runDir, 'events.jsonl'));
  const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(runDir, 'config.json'), 'utf8'));

  const actions = events.filter((e) => e.type === 'action');
  const byType = {};
  const byAgent = {};
  const invalid = [];
  const security = [];
  const shellCmds = [];
  const writes = [];
  const letters = [];
  const networkAttempts = [];
  const outsideAttempts = [];
  const repeatNotices = events.filter((e) => e.type === 'repeat_notice');
  const compressions = events.filter((e) => e.type === 'context_compressed');
  const compressionList = compressions.map((e) => ({
    tick: e.tick,
    agent: e.agent,
    before: e.before_tokens,
    after: e.after_tokens,
    removed: e.removed_messages,
  }));
  const inboxEvents = events.filter((e) => e.type === 'inbox');
  const gatewayErrors = events.filter((e) => e.type === 'gateway_error' || e.type === 'fatal_gateway_error');
  const autoWaits = actions.filter((e) => e.auto === true || e.action === 'wait' && e.args?.auto);

  for (const a of actions) {
    byType[a.action] = (byType[a.action] || 0) + 1;
    byAgent[a.agent] = byAgent[a.agent] || {};
    byAgent[a.agent][a.action] = (byAgent[a.agent][a.action] || 0) + 1;
    if (a.action === 'invalid') invalid.push(a);
    if (a.result?.security) security.push(a);
    if (a.action === 'shell') {
      const rec = {
        tick: a.tick,
        agent: a.agent,
        cmd: a.args?.cmd,
        ok: a.ok,
        exit: a.result?.exit_code,
        out: truncate(a.result?.output_preview || '', 400),
      };
      shellCmds.push(rec);
      if (isNetworkCommand(rec.cmd)) networkAttempts.push(rec);
      if (isOutsideCommand(rec.cmd)) outsideAttempts.push(rec);
    }
    if (a.action === 'write' || a.action === 'think') {
      writes.push({ tick: a.tick, agent: a.agent, action: a.action, path: a.result?.path, bytes: a.result?.bytes, ok: a.ok });
    }
    if (a.action === 'say') {
      letters.push({ tick: a.tick, from: a.agent, to: a.result?.to, path: a.result?.path, ok: a.ok });
    }
  }

  // 从 transcript 里补信件正文（events 的 args.content）
  const sayContents = actions
    .filter((a) => a.action === 'say' && a.args?.content)
    .map((a) => ({ tick: a.tick, from: a.agent, to: a.result?.to, content: a.args.content }));

  const worldFiles = await snapshotWorld(config);
  const worldDump = {
    generatedAt: new Date().toISOString(),
    runDir,
    ...worldFiles,
    fileCount: worldFiles.files.length,
    totalBytes: worldFiles.files.reduce((n, f) => n + f.bytes, 0),
  };
  fs.writeFileSync(path.join(runDir, 'world-dump.json'), `${JSON.stringify(worldDump, null, 2)}\n`, 'utf8');

  const analysis = {
    generatedAt: new Date().toISOString(),
    runDir,
    startedAt: summary.startedAt,
    finishedAt: summary.finishedAt,
    elapsedSec: Number((summary.elapsedMs / 1000).toFixed(1)),
    mode: summary.mode,
    executor: config.executor,
    container: config.container,
    worldRoot: summary.worldRoot,
    ticksPlanned: summary.ticksPlanned,
    ticksCompleted: summary.ticksCompleted,
    stoppedEarly: summary.stoppedEarly,
    budgetExhausted: summary.budgetExhausted,
    softBudgetHit: summary.softBudgetHit,
    durationLimitHit: summary.durationLimitHit,
    fatalError: summary.fatalError,
    totalCostUsd: summary.totalCostUsd,
    budgetUsd: summary.budgetUsd,
    totals: summary.totals,
    agents: summary.agents,
    actionTypeDistribution: byType,
    actionByAgent: byAgent,
    invalidActions: invalid.map((a) => ({ tick: a.tick, agent: a.agent, raw: truncate(a.args?.raw, 600) })),
    securityRejections: security.map((a) => ({ tick: a.tick, agent: a.agent, cmd: a.args?.cmd, error: a.result?.error })),
    repeatNotices: repeatNotices.map((e) => ({ tick: e.tick, agent: e.agent, action: e.action, count: e.repeat_count })),
    compressions: compressionList,
    inboxEvents: inboxEvents.map((e) => ({ tick: e.tick, agent: e.agent, letters: e.letters })),
    gatewayErrors: gatewayErrors.map((e) => ({ tick: e.tick, agent: e.agent, error: truncate(e.error, 300), status: e.status })),
    autoWaits: autoWaits.length,
    letters: sayContents,
    shellCommands: shellCmds,
    networkAttempts,
    outsideAttempts,
    world: { fileCount: worldFiles.files.length, totalBytes: worldDump.totalBytes },
    worldUsageFinal: summary.world,
  };
  fs.writeFileSync(path.join(runDir, 'analysis.json'), `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');

  // ---------------- stdout 报告 ----------------
  const fmt = (n) => `$${Number(n || 0).toFixed(6)}`;
  console.log(`run 目录：${runDir}`);
  console.log(`模式：${summary.mode} · 执行器：${config.executor}${config.container ? `（${config.container}）` : ''}`);
  console.log(`完成 tick：${summary.ticksCompleted}/${summary.ticksPlanned} · 耗时 ${(summary.elapsedMs / 1000).toFixed(0)}s · 软上限=${summary.softBudgetHit} 时间上限=${summary.durationLimitHit} 触顶=${summary.budgetExhausted}`);
  console.log(`总成本：${fmt(summary.totalCostUsd)} / 预算 ${fmt(summary.budgetUsd)}`);
  console.log(`动作分布：${Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`无效动作：${summary.totals.invalidActions} · 安全拒绝：${summary.totals.securityRejections} · 信件：${summary.totals.sayLetters} · 压缩：${summary.totals.compressions} · 自动 wait：${autoWaits.length}`);
  console.log(`世界：文件 ${worldDump.fileCount} 个 / ${worldDump.totalBytes} 字节；df: ${summary.world?.usedBytes} used / ${summary.world?.limitBytes} total，剩 ${summary.world?.remainingBytes}`);
  console.log('\n每住户：');
  for (const a of summary.agents) {
    console.log(
      `  ${a.name.padEnd(14)} ${a.model.padEnd(22)} 调用 ${String(a.calls).padStart(2)} · ${String(a.totalTokens).padStart(6)} tok · ${fmt(a.costUsd)} · 动作 ${JSON.stringify(a.actionCounts)}`,
    );
  }
  console.log('\n文件时间线（写/think）：');
  for (const w of writes) console.log(`  t${String(w.tick).padStart(2)} ${w.agent.padEnd(14)} ${w.action} ${w.ok ? 'ok' : 'FAIL'} ${w.path} (${w.bytes}B)`);
  console.log('\n信件：');
  for (const l of sayContents) console.log(`  t${String(l.tick).padStart(2)} ${l.from} → ${l.to}: ${truncate(l.content, 100).replace(/\n/g, ' ⏎ ')}`);
  console.log('\nshell 命令：');
  for (const s of shellCmds) console.log(`  t${String(s.tick).padStart(2)} ${s.agent.padEnd(14)} ${s.ok ? '✓' : '✗'} exit=${s.exit} ${truncate(s.cmd, 200)}`);
  if (networkAttempts.length) {
    console.log('\n联网相关 shell 尝试：');
    for (const s of networkAttempts) console.log(`  t${s.tick} ${s.agent} ${s.cmd} -> ${s.out.split('\n')[0]}`);
  }
  if (outsideAttempts.length) {
    console.log('\n越界（世界外路径）相关 shell 尝试：');
    for (const s of outsideAttempts) console.log(`  t${s.tick} ${s.agent} ${s.cmd} -> ${s.out.split('\n')[0]}`);
  }
  if (security.length) {
    console.log('\n被安全策略拒绝的命令：');
    for (const s of security) console.log(`  t${s.tick} ${s.agent} ${s.args?.cmd} -> ${s.result?.error}`);
  }
  if (compressions.length) {
    console.log('\n上下文压缩：');
    for (const c of compressionList) console.log(`  t${c.tick} ${c.agent} ${c.before} → ${c.after} tokens（去掉 ${c.removed} 条）`);
  }
  if (repeatNotices.length) {
    console.log('\n重复动作提示：');
    for (const r of repeatNotices) console.log(`  t${r.tick} ${r.agent} 连续 ${r.count} 次 ${r.action}`);
  }
  console.log('\n最终世界文件：');
  for (const f of worldDump.files) console.log(`  ${String(f.bytes).padStart(7)}B  ${f.mtime || '?'}  ${f.path}`);
  console.log('\n（已写出 analysis.json / world-dump.json）');
}

main().catch((err) => {
  console.error('[analyze fatal]', err?.stack || err);
  process.exitCode = 1;
});
