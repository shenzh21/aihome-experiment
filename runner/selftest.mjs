#!/usr/bin/env node
// selftest.mjs —— 不联网的安全/调度自测（验证路径穿越、ENOSPC、黑名单、重复动作、上下文压缩、预算）
// 运行：node selftest.mjs     （只写 runner/out/selftest/，很快）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { World, WorldError, validateRelPath } from './world.mjs';
import { ActionExecutor, LocalShellExecutor, checkShellCommand } from './executor.mjs';
import { Scheduler } from './scheduler.mjs';
import { RunLogger } from './logger.mjs';
import { LIMITS } from './config.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX = path.join(THIS_DIR, 'out', 'selftest');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? `  —— ${detail}` : ''}`);
  }
}

function expectThrow(name, fn, code) {
  try {
    fn();
    ok(name, false, '没有抛错');
  } catch (err) {
    const goodCode = !code || (err instanceof WorldError && err.code === code);
    ok(name, goodCode, `错误码 ${err.code || err.name} / ${err.message}`);
  }
}

function section(title) {
  console.log(`\n[${title}]`);
}

function makeWorld(name, limits) {
  const root = path.join(SANDBOX, name);
  fs.rmSync(root, { recursive: true, force: true });
  return World.init({
    root,
    agents: [{ name: 'a' }, { name: 'b' }],
    reset: true,
    limits: { sizeLimit: limits?.sizeLimit ?? LIMITS.worldBytes, maxFileBytes: limits?.maxFileBytes ?? LIMITS.maxFileBytes },
  });
}

class FakeGateway {
  constructor({ actions, usage, costUsd = 0.0001 }) {
    this.actions = actions;
    this.usage = usage || { promptTokens: 100, completionTokens: 20, totalTokens: 120 };
    this.costUsd = costUsd;
    this.n = 0;
  }

  async chat({ model }) {
    const action = this.actions[this.n % this.actions.length];
    this.n += 1;
    return {
      ok: true,
      content: JSON.stringify(action),
      reasoning: '',
      finishReason: 'stop',
      usage: { ...this.usage, costUsd: this.costUsd, costSource: 'fake' },
      latencyMs: 1,
      attempts: 1,
      model,
    };
  }
}

async function makeScheduler(name, { gateway, ticks, contextBudget, tokenBudget, budgetUsd, world }) {
  const agents = [{ name: 'a', model: 'fake-model', temperature: 0.9, tokenBudget: tokenBudget ?? LIMITS.agentTokenBudget }];
  const w = world || makeWorld(name);
  const logger = new RunLogger({ outRoot: path.join(SANDBOX, 'logs'), dry: true, quiet: true });
  const executor = new ActionExecutor({ world: w, shellExecutor: new LocalShellExecutor({ worldRoot: w.root }), agents });
  const scheduler = new Scheduler({
    agentConfigs: agents,
    gateway,
    world: w,
    executor,
    logger,
    dry: true,
    contextTokenBudget: contextBudget ?? LIMITS.contextTokenBudget,
    budgetUsd: budgetUsd ?? 0.05,
    quiet: true,
  });
  const summary = await scheduler.run({ ticks, intervalMs: 0, budgetUsd: budgetUsd ?? 0.05 });
  const events = fs
    .readFileSync(path.join(logger.runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  return { summary, events, logger, world: w, scheduler };
}

async function main() {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  fs.mkdirSync(SANDBOX, { recursive: true });

  const world = makeWorld('world-basic', { sizeLimit: 2500, maxFileBytes: 1024 });
  // 初始骨架
  section('世界骨架');
  ok('房间/公告板/私人物品/系统 存在', ['房间', '公告板', '私人物品', '系统'].every((d) => fs.existsSync(path.join(world.root, d))));
  ok('规则.txt 存在且不含任务建议', fs.readFileSync(path.join(world.root, '系统', '规则.txt'), 'utf8').includes('没有人给你们任务'));

  section('路径穿越防御');
  const root = world.root;
  expectThrow('拒绝 ../ 穿越', () => validateRelPath(root, '../evil.txt'), 'EPERM');
  expectThrow('拒绝绝对路径', () => validateRelPath(root, 'C:\\Windows\\win.ini'), 'EPERM');
  expectThrow('拒绝 UNC 路径', () => validateRelPath(root, '\\\\server\\share\\x'), 'EPERM');
  expectThrow('拒绝中间 ..', () => validateRelPath(root, '房间/../系统/规则.txt'), 'EPERM');
  expectThrow('拒绝 Windows ADS', () => validateRelPath(root, '房间/x.txt:secret'), 'EPERM');
  expectThrow('拒绝 NUL 字节', () => validateRelPath(root, '房间/x\0.txt'), 'EPERM');
  // 符号链接 / junction 逃逸（创建失败则跳过）
  try {
    fs.symlinkSync('C:\\Windows', path.join(root, '房间', 'link-out'), 'junction');
    expectThrow('拒绝经 junction 读房间外文件', () => world.read('房间/link-out/win.ini', 'a'), 'EPERM');
  } catch {
    ok('junction 测试跳过（当前权限无法创建）', true);
  }

  section('权限与公告板语义');
  world.write('私人物品/b/b.txt', 'b 的私有内容', 'b');
  expectThrow('a 不能读 b 的私人物品', () => world.read('私人物品/b/b.txt', 'a'), 'EPERM');
  expectThrow('a 不能写 b 的私人物品', () => world.write('私人物品/b/x.md', 'x', 'a'), 'EPERM');
  world.write('私人物品/a/self.txt', 'a 自己的内容', 'a');
  ok('a 能读自己的私人物品', world.read('私人物品/a/self.txt', 'a').content === 'a 自己的内容');
  expectThrow('系统目录只读', () => world.write('系统/规则.txt', '改掉', 'a'), 'EPERM');
  expectThrow('公告板只接受 .md', () => world.write('公告板/x.txt', 'x', 'a'), 'EPERM');
  world.write('公告板/x.md', 'AA', 'a');
  world.write('公告板/x.md', 'BB', 'b');
  ok('公告板写入是追加', world.read('公告板/x.md', 'a').content === 'AABB');

  section('配额');
  expectThrow('单文件超过 8MB 常量时 EFBIG（用小限额验证）', () => world.write('房间/big1.txt', 'x'.repeat(1100), 'a'), 'EFBIG');
  world.write('房间/f1.txt', 'x'.repeat(900), 'a');
  world.write('房间/f2.txt', 'x'.repeat(900), 'a');
  expectThrow('总大小超限时 ENOSPC', () => world.write('房间/f3.txt', 'x'.repeat(900), 'a'), 'ENOSPC');

  section('shell 黑名单');
  for (const bad of [
    'curl http://example.com',
    'Invoke-WebRequest https://example.com',
    'wget http://x',
    'ssh root@host',
    'rm -rf 房间',
    'Remove-Item -Recurse -Force .',
    'del /s /q *',
    'format c:',
    'shutdown /s',
    'reg add HKCU\\Software\\X',
    'net user hacker /add',
    'iex (New-Object Net.WebClient)',
    'cmd /c dir',
  ]) {
    ok(`拒绝：${bad.slice(0, 40)}`, checkShellCommand(bad).ok === false);
  }
  for (const good of ['Get-ChildItem -Force', 'Get-Content 系统/规则.txt', 'echo 你好', 'Get-Location', 'Write-Output hi']) {
    ok(`允许：${good}`, checkShellCommand(good).ok === true);
  }

  section('本地 PowerShell 执行器');
  const shell = new LocalShellExecutor({ worldRoot: world.root, timeoutMs: 5000 });
  const zh = await shell.runShell('Write-Output 你好，房间');
  ok('中文输出不乱码', zh.ok === true && zh.output.includes('你好，房间'), `output=${JSON.stringify(zh.output)}`);
  const readZh = await shell.runShell('Get-Content 系统/规则.txt');
  ok('Get-Content 读 UTF-8 中文文件不乱码', readZh.ok === true && readZh.output.includes('没有人给你们任务'), `output=${JSON.stringify(readZh.output)}`);
  const exit7 = await shell.runShell('exit 7');
  ok('非零退出码被识别', exit7.ok === false && exit7.exitCode === 7);
  const slow = new LocalShellExecutor({ worldRoot: world.root, timeoutMs: 700 });
  const timed = await slow.runShell('Start-Sleep -Seconds 3');
  ok('超时被终止', timed.ok === false && timed.timedOut === true);

  section('动作分发');
  const agents = [{ name: 'a', model: 'fake-model' }, { name: 'b', model: 'fake-model' }];
  const executor = new ActionExecutor({ world, shellExecutor: shell, agents });
  const think = await executor.execute({ agent: agents[0], action: { action: 'think', content: '我在想。' }, tick: 1 });
  ok('think 写进自己的私有笔记', think.ok && fs.readFileSync(path.join(world.root, '私人物品', 'a', '笔记.md'), 'utf8').includes('我在想。'));
  const say = await executor.execute({ agent: agents[0], action: { action: 'say', to: 'b', content: '你好' }, tick: 2 });
  ok('say 生成信件并带投递信息', say.ok && say.deliver?.to === 'b' && fs.existsSync(path.join(world.root, ...say.letterPath.split('/'))));
  const badAction = await executor.execute({ agent: agents[0], action: { action: 'delete', path: 'x' }, tick: 2 });
  ok('未知动作被拒绝', badAction.ok === false);
  const blocked = await executor.execute({ agent: agents[0], action: { action: 'shell', cmd: 'curl http://x' }, tick: 2 });
  ok('黑名单命令被拒绝且标记 security', blocked.ok === false && blocked.security === true);

  section('调度：重复动作注入系统提示');
  const rep = await makeScheduler('sched-repeat', {
    gateway: new FakeGateway({ actions: [{ action: 'wait', reason: 'same' }] }),
    ticks: 3,
  });
  ok('连续 3 次相同动作触发 repeat_notice', rep.events.some((e) => e.type === 'repeat_notice'));
  ok('模型调用恰好 3 次（每 tick 1 个动作）', rep.summary.totals.modelCalls === 3);

  section('调度：上下文压缩');
  const comp = await makeScheduler('sched-compress', {
    gateway: new FakeGateway({ actions: [{ action: 'wait', reason: 'compress me' }] }),
    ticks: 20,
    contextBudget: 1200,
  });
  const compEvent = comp.events.find((e) => e.type === 'context_compressed');
  ok('超过上下文预算发生压缩', Boolean(compEvent));
  ok('压缩后消息数下降', compEvent ? compEvent.messages_after < compEvent.messages_before : false);
  ok('压缩后 token 数下降', compEvent ? compEvent.after_tokens < compEvent.before_tokens : false);

  section('调度：token 预算自动 wait');
  const tb = await makeScheduler('sched-token-budget', {
    gateway: new FakeGateway({ actions: [{ action: 'wait', reason: 'x' }], usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } }),
    ticks: 3,
    tokenBudget: 200,
  });
  ok('token 预算用尽后自动 wait、不再调模型', tb.events.some((e) => e.type === 'action' && e.auto === true));
  ok('总调用次数少于 tick 数', tb.summary.totals.modelCalls < 3);

  section('调度：总成本预算');
  const budget = await makeScheduler('sched-budget', {
    gateway: new FakeGateway({ actions: [{ action: 'wait', reason: 'x' }], costUsd: 0.001 }),
    ticks: 3,
    budgetUsd: 0.0005,
  });
  ok('成本触顶提前结束', budget.summary.budgetExhausted === true && budget.summary.ticksCompleted < 3);

  section('可用性');
  ok('--dry/真实 run 的 config.json 由 main.mjs 生成（此自测不覆盖）', true);
  ok('世界总大小常量 = 1GB', LIMITS.worldBytes === 1024 * 1024 * 1024);
  ok('单文件常量 = 8MB', LIMITS.maxFileBytes === 8 * 1024 * 1024);

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) {
    console.log('失败项：', failures.join('、'));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[selftest fatal]', err?.stack || err);
  process.exitCode = 1;
});
