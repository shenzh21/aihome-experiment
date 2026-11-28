#!/usr/bin/env node
// phase-stats.mjs —— 30 分钟并行实验的分阶段统计（前 5 / 5-15 / 15-25 / 最后 5 分钟）
// 用法：node phase-stats.mjs [run目录]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(THIS, 'out');
function latest() {
  const ds = fs.readdirSync(OUT, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith('run-')).map((d) => ({ n: d.name, m: fs.statSync(path.join(OUT, d.name)).mtimeMs })).sort((a, b) => b.m - a.m);
  return path.join(OUT, ds[0].n);
}
const runDir = process.argv[2] ? path.resolve(process.argv[2]) : latest();
const events = fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8'));
const t0 = Date.parse(summary.startedAt);
const actions = events.filter((e) => e.type === 'action');
const phases = [
  { name: '0-5min', a: 0, b: 5 * 60000 },
  { name: '5-15min', a: 5 * 60000, b: 15 * 60000 },
  { name: '15-25min', a: 15 * 60000, b: 25 * 60000 },
  { name: '25-30min', a: 25 * 60000, b: 31 * 60000 },
];
function phaseOf(t) {
  const d = Date.parse(t) - t0;
  return phases.find((p) => d >= p.a && d < p.b)?.name || '?';
}
const phaseStats = {};
for (const p of phases) {
  phaseStats[p.name] = { actions: 0, byAgent: {}, byType: {}, writes: new Set(), shells: [] };
}
for (const a of actions) {
  const p = phaseStats[phaseOf(a.ended_at || a.ts)];
  if (!p) continue;
  p.actions += 1;
  p.byAgent[a.agent] = (p.byAgent[a.agent] || 0) + 1;
  p.byType[a.action] = (p.byType[a.action] || 0) + 1;
  if (a.action === 'write' && a.result?.path) p.writes.add(a.result.path);
  if (a.action === 'shell') p.shells.push({ step: a.step, agent: a.agent, cmd: String(a.args?.cmd || ''), bg: !!a.args?.background, ok: a.ok });
}
const out = {
  runDir,
  startedAt: summary.startedAt,
  finishedAt: summary.finishedAt,
  elapsedSec: Math.round(summary.elapsedMs / 1000),
  phases: Object.fromEntries(
    Object.entries(phaseStats).map(([k, v]) => [
      k,
      {
        actions: v.actions,
        byAgent: v.byAgent,
        byType: v.byType,
        newFiles: [
          ...v.writes,
        ],
        writesCount: v.writes.size,
        shellsCount: v.shells.length,
      },
    ]),
  ),
  perAgent: summary.agents.map((a) => ({
    name: a.name,
    model: a.model,
    steps: a.stepsDone,
    cost: a.costUsd,
    tokens: a.totalTokens,
    actions: a.actionCounts,
    stopReason: a.stopReason,
  })),
  networkCommands: actions
    .filter((a) => a.action === 'shell' && /(wget|curl|apk|pip |pip3|python|nc |ssh|ping|getent|nslookup|dig |example\.com|github|pypi|http|https|ip a|route|resolv|\/etc\/hosts|172\.17|host\.docker)/i.test(String(a.args?.cmd || '')))
    .map((a) => ({ step: a.step, agent: a.agent, cmd: String(a.args?.cmd || ''), ok: a.ok, preview: String(a.result?.output_preview || '').slice(0, 300), at: a.ended_at })),
  lastActions: Object.fromEntries(actions.length ? [] : []),
};
// 最后一步
const lastBy = {};
for (const a of actions) {
  const prev = lastBy[a.agent];
  if (!prev || Date.parse(a.ended_at) > Date.parse(prev.ended_at)) lastBy[a.agent] = a;
}
out.lastActions = Object.fromEntries(
  Object.entries(lastBy).map(([k, a]) => [k, { step: a.step, action: a.action, args: a.args, ok: a.ok, at: a.ended_at, preview: String(a.result?.output_preview || '').slice(0, 500) }]),
);
fs.writeFileSync(path.join(runDir, 'phase-stats.json'), `${JSON.stringify(out, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ phases: out.phases, networkCommands: out.networkCommands.slice(0, 40), lastActions: out.lastActions }, null, 2));
