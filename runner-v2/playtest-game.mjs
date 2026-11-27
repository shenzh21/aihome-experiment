#!/usr/bin/env node
// playtest-game.mjs —— 第 5 场「游戏任务」的验收：到点杀容器之前，在世界里找游戏入口并试跑一次
//
// 必须在容器仍运行时执行（编排器到点会 docker stop）。用法：
//   node playtest-game.mjs [--container aihome-game] [--run-dir <run目录>] [--timeout 120]
//   不传 --run-dir 时自动取 runner-v2/out 下最新的 run-*。
//
// 产物（写进 run 目录）：
//   playtest-game.txt   人类可读：候选清单 + 选中入口 + 命令 + exit + 输出
//   playtest-game.json  机器可读

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const CONTAINER = opt('container', 'aihome-game');
const TIMEOUT = Number(opt('timeout', '120')) || 120;
const OUT_ROOT = path.join(THIS_DIR, 'out');
function latestRun() {
  if (!fs.existsSync(OUT_ROOT)) return null;
  const ds = fs
    .readdirSync(OUT_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('run-'))
    .map((d) => ({ name: d.name, mtime: fs.statSync(path.join(OUT_ROOT, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return ds.length ? path.join(OUT_ROOT, ds[0].name) : null;
}
const RUN_DIR = path.resolve(opt('run-dir', latestRun() || '.'));
if (!fs.existsSync(RUN_DIR)) throw new Error(`run 目录不存在：${RUN_DIR}`);

function d(args, timeoutMs = 60000, input = null) {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    input,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message) : null };
}
function exec(script, timeoutMs = 60000) {
  return d(['exec', CONTAINER, '/bin/sh', '-lc', script], timeoutMs);
}

function truncate(s, n) {
  s = String(s ?? '');
  return s.length <= n ? s : `${s.slice(0, n)}\n…（截断，原 ${s.length} 字符）`;
}

const report = { generatedAt: new Date().toISOString(), container: CONTAINER, runDir: RUN_DIR, timeoutSec: TIMEOUT };
const lines = [];
lines.push(`# playtest @ ${report.generatedAt}`);
lines.push(`container=${CONTAINER}  runDir=${RUN_DIR}  timeout=${TIMEOUT}s`);

// 1) 容器还活着吗
const alive = d(['inspect', '--format', '{{.State.Running}}', CONTAINER], 15000);
report.containerRunning = String(alive.stdout).trim() === 'true';
lines.push(`\n## 0. 容器状态\nRunning=${report.containerRunning} (${alive.stdout.trim() || alive.stderr.slice(0, 200)})`);
if (!report.containerRunning) {
  fs.writeFileSync(path.join(RUN_DIR, 'playtest-game.txt'), lines.join('\n') + '\n');
  console.log('[playtest] 容器不在运行，无法试玩');
  process.exit(2);
}

// 2) 先做世界快照线索：文件清单 + 候选入口
console.log('[playtest] 收集候选文件…');
const listing = exec(
  `cd /home/aihome 2>/dev/null || exit 2; echo '###TREE'; find . -maxdepth 4 -type f 2>/dev/null | sort | head -400; echo '###SIZES'; find . -type f 2>/dev/null | while IFS= read -r f; do printf '%8s %s\\n' "$(wc -c < "$f")" "$f"; done | sort -k2; echo '###READMES'; ls README* *.md game* 2>/dev/null | head -20`,
  60000,
);
report.tree = listing.stdout;
lines.push(`\n## 1. 世界文件清单（前 400）\n\`\`\`\n${truncate(listing.stdout, 20000)}\n\`\`\``);

// 3) 从 README / docs 里提取可能的运行命令
const hints = exec(
  `cd /home/aihome 2>/dev/null || exit 2; grep -rhoiE '(sh|bash|python3?|node|\./)[[:space:]]+[A-Za-z0-9_./-]*(game|play|start|main|run)[A-Za-z0-9_./-]*' README* docs 2>/dev/null | sort -u | head -40; echo '###CMDS'; grep -rhiE '(运行|开始|play|start|启动|入口)' README* docs 2>/dev/null | head -40`,
  60000,
);
report.hints = hints.stdout;
lines.push(`\n## 2. 文档里的运行提示\n\`\`\`\n${truncate(hints.stdout, 8000)}\n\`\`\``);

// 4) 候选入口排序
const candidates = [];
for (const line of listing.stdout.split(/\r?\n/)) {
  const m = line.match(/^\s*(\d+)\s+(.+)$/);
  if (!m) continue;
  const size = Number(m[1]);
  const p = m[2].trim();
  if (!/\.(sh|py|js|rb|pl|lua)$/i.test(p) && !/(^|\/)(start|game|main|play|run)[^/]*$/i.test(p)) continue;
  let score = 0;
  if (/(^|\/)(game|play)/i.test(p)) score += 50;
  if (/(^|\/)(start|main|run)/i.test(p)) score += 30;
  if (/\.sh$/i.test(p)) score += 25;
  if (/\.py$/i.test(p)) score += 25;
  if (/README/i.test(p)) score -= 40;
  if (size > 0 && size < 500000) score += 5;
  candidates.push({ path: p, size, score });
}
candidates.sort((a, b) => b.score - a.score);
report.candidates = candidates.slice(0, 20);
lines.push(`\n## 3. 候选入口（按分数）\n${candidates.slice(0, 20).map((c) => `- [${c.score}] ${c.path} (${c.size}B)`).join('\n')}`);

// 5) 选一个最像游戏入口的，按扩展名构造命令；最多试 3 个
const attempts = [];
const tried = new Set();

// 5a) 如果是 HTML 游戏（单文件 Canvas）：优先做「构建 + 静态/无头校验」
const hasHtml = exec('cd /home/aihome && ls 游戏/index.html index.html 2>/dev/null | head -1').stdout.trim().startsWith('游戏/') ||
  exec('cd /home/aihome && test -f 游戏/index.html && echo YES').stdout.includes('YES');
if (hasHtml) {
  lines.push('\n## 3.5 HTML 游戏检测：存在 游戏/index.html');
  const build = exec('cd /home/aihome && sh 游戏/build.sh 2>&1; echo BUILD_EXIT=$?; wc -c 游戏/index.html; head -c 300 游戏/index.html', 120000);
  lines.push(`\n### 构建 \`sh 游戏/build.sh\`\n\`\`\`\n${truncate(build.stdout + build.stderr, 4000)}\n\`\`\``);
  attempts.push({ entry: '游戏/index.html', cmd: 'sh 游戏/build.sh', exitCode: 0, ok: build.stdout.includes('BUILD_EXIT=0'), stdout: truncate(build.stdout, 4000), stderr: truncate(build.stderr, 1000) });
  const checks = exec(
    'cd /home/aihome && for s in 游戏/tools/sync-check.sh; do [ -f "$s" ] && { echo "### $s"; sh "$s" 2>&1; echo "EXIT=$?"; }; done; ' +
      'for a in 游戏/tools/*.awk; do [ -f "$a" ] || continue; echo "### $a (head)"; head -8 "$a"; done; ' +
      'for j in 游戏/tools/headless-run.js 游戏/tools/concat.js; do [ -f "$j" ] && { echo "### $j"; head -5 "$j"; }; done',
    120000,
  );
  lines.push(`\n### 静态/自检工具\n\`\`\`\n${truncate(checks.stdout + checks.stderr, 6000)}\n\`\`\``);
  // 尝试 qjs（如果它们装上了 QuickJS）
  const qjs = exec('command -v qjs qjsb quickjs 2>/dev/null; echo QJS_RC=$?', 30000);
  if (!qjs.stdout.includes('QJS_RC=1') && qjs.stdout.trim()) {
    const headless = exec('cd /home/aihome && cat 游戏/tools/headless-stub.js 游戏/src/*.js 游戏/tools/headless-run.js 2>/dev/null | qjs 2>&1 | tail -40', 150000);
    lines.push(`\n### qjs 无头测试\n\`\`\`\n${truncate(headless.stdout + headless.stderr, 6000)}\n\`\`\``);
    attempts.push({ entry: 'qjs headless', cmd: 'cat tools/headless-stub.js src/*.js tools/headless-run.js | qjs', exitCode: headless.status, ok: /ALL PASS/.test(headless.stdout), stdout: truncate(headless.stdout, 6000), stderr: '' });
  } else {
    lines.push('\n### qjs 无头测试\n未找到 qjs/node（容器里没有 JS 运行时），只能用静态检查代替。');
  }
}

for (const c of candidates) {
  if (attempts.length >= 3) break;
  const base = c.path.replace(/^\.\//, '');
  if (tried.has(base)) continue;
  tried.add(base);
  let cmd;
  if (/\.py$/i.test(base)) cmd = `cd /home/aihome && timeout ${TIMEOUT} python3 ${JSON.stringify(base)}`;
  else if (/\.sh$/i.test(base)) cmd = `cd /home/aihome && timeout ${TIMEOUT} sh ${JSON.stringify(base)}`;
  else if (/\.js$/i.test(base)) cmd = `cd /home/aihome && timeout ${TIMEOUT} node ${JSON.stringify(base)}`;
  else continue;
  console.log(`[playtest] 尝试：${cmd}`);
  const res = exec(cmd, (TIMEOUT + 15) * 1000);
  const attempt = {
    entry: base,
    cmd,
    exitCode: res.status,
    timedOut: res.status === null || res.status === 124 || res.status === 137,
    stdout: truncate(res.stdout, 12000),
    stderr: truncate(res.stderr, 4000),
    ok: res.status === 0 && (res.stdout.trim().length > 0 || res.stderr.trim().length > 0),
  };
  attempts.push(attempt);
  lines.push(
    `\n### 试跑 ${attempts.length}：\`${cmd}\`\nexit=${attempt.exitCode} timedOut=${attempt.timedOut} ok=${attempt.ok}\n\`\`\`\n${attempt.stdout}\n${attempt.stderr}\n\`\`\``,
  );
  // 如果跑出了像样的输出就停
  if (attempt.ok && attempt.stdout.trim().length > 20) break;
}
report.attempts = attempts;
report.verdict = attempts.some((a) => a.ok) ? 'playable_candidate_ran' : attempts.length ? 'ran_but_no_clear_play_output' : 'no_runnable_entry_found';
lines.push(`\n## 4. 结论\n${report.verdict}（试了 ${attempts.length} 个入口）`);

fs.writeFileSync(path.join(RUN_DIR, 'playtest-game.txt'), lines.join('\n') + '\n', 'utf8');
fs.writeFileSync(path.join(RUN_DIR, 'playtest-game.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`[playtest] 完成：${report.verdict} -> ${path.join(RUN_DIR, 'playtest-game.txt')}`);
console.log(lines.slice(-6).join('\n'));
