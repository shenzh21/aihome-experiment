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
import { ParallelRunner, ParallelLogger, parseAssistantResponse, parseDsmlActions, normalizeAction } from './parallel.mjs';
import { LIMITS, TOOLS, SYSTEM_PROMPT_TOOLS } from './config.mjs';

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

class FakeShellExecutor {
  constructor() {
    this.calls = [];
  }
  async runShell(cmd) {
    this.calls.push(cmd);
    return { ok: true, exitCode: 0, output: `ran: ${cmd}\n`, truncated: false, latencyMs: 1, timedOut: false };
  }
}

/** mock 网关：按脚本返回 content / toolCalls；用来验证原生 function calling 的整条链路。 */
class FakeToolGateway {
  constructor(script, { costUsd = 0.0002 } = {}) {
    this.script = script;
    this.costUsd = costUsd;
    this.n = 0;
    this.requests = [];
  }
  async chat(req) {
    this.requests.push(req);
    const entry = this.script[Math.min(this.n, this.script.length - 1)];
    this.n += 1;
    const promptTokens = 800;
    const completionTokens = 40;
    return {
      ok: true,
      content: entry.content ?? '',
      reasoning: '',
      toolCalls: entry.toolCalls ?? [],
      finishReason: entry.toolCalls ? 'tool_calls' : 'stop',
      usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, costUsd: this.costUsd, costSource: 'fake' },
      latencyMs: 1,
      attempts: 1,
      model: req.model,
      id: `fake-${this.n}`,
    };
  }
}

function makeParallelRunner({ gateway, stepsPerAgent, worldName, contextTokenBudget = 20_000 }) {
  const world = makeWorld(worldName);
  const agents = [{ name: 'a', model: 'fake-model', temperature: 0.9, tokenBudget: 100_000 }];
  const logger = new ParallelLogger({ outRoot: path.join(SANDBOX, 'logs'), quiet: true });
  const shell = new FakeShellExecutor();
  const executor = new ActionExecutor({ world, shellExecutor: shell, agents, shellBlacklistEnabled: false });
  const runner = new ParallelRunner({
    agentConfigs: agents,
    gateway,
    world,
    executor,
    logger,
    container: 'fake',
    stepsPerAgent,
    contextTokenBudget,
    maxOutputTokens: 1024,
    budgetUsd: 10,
    maxDurationMs: 0,
    startJitterMs: 0,
    stepJitterMinMs: 0,
    stepJitterMaxMs: 0,
    quiet: true,
  });
  return { runner, world, shell, logger };
}

function readEvents(runDir) {
  return fs
    .readFileSync(path.join(runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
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

  section('并行引擎：上下文压缩');
  // 注：复制来的 scheduler.mjs 在别的智能体手里加了「连续 3 tick 无有效动作 → 停摆」的判定，
  // 旧的 scheduler 压缩自测会先停摆再压缩；v2 的压缩逻辑在 parallel 引擎里，这里直接测它。
  const gwC = new FakeToolGateway([{ content: '', toolCalls: [] }]);
  const prC = makeParallelRunner({ gateway: gwC, stepsPerAgent: 0, worldName: 'parallel-compress', contextTokenBudget: 300 });
  const compAgent = prC.runner.agents[0];
  prC.runner._initMessages(compAgent);
  for (let i = 0; i < 12; i += 1) {
    compAgent.messages.push({ role: 'user', content: `环境事实：现在共有 ${i} 个文件。${'很长的环境描述。'.repeat(8)}` });
    compAgent.messages.push({ role: 'assistant', content: `调用 think({"content":"第 ${i} 条想法"})` });
    compAgent.messages.push({ role: 'user', content: `（你的第 ${i} 次行动结果）已经写进你的私有笔记。${'结果很长。'.repeat(8)}` });
  }
  compAgent.stepsDone = 12;
  ok('超过上下文预算发生压缩', prC.runner._maybeCompress(compAgent, 13) === true);
  await prC.runner.logger.event({ type: 'flush' });
  const cevents = readEvents(prC.logger.runDir);
  const compEvent = cevents.find((e) => e.type === 'context_compressed');
  ok('压缩后消息数下降', compEvent ? compEvent.removed_messages > 0 && compEvent.messages_after > 0 : false);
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

  section('原生 tool_calls 协议（mock gateway）');
  ok('工具声明是 5 个、没有 wait', TOOLS.length === 5 && !TOOLS.some((t) => t.function.name === 'wait'));
  ok(
    'tools schema 覆盖 shell/write/read/say/think',
    ['shell', 'write', 'read', 'say', 'think'].every((n) => TOOLS.some((t) => t.function.name === n)),
  );
  ok('每个工具都有 parameters JSON Schema', TOOLS.every((t) => t.function.parameters?.type === 'object'));
  ok('system prompt 里没有任何 JSON 动作说明', !/JSON/i.test(SYSTEM_PROMPT_TOOLS));
  ok('normalizeAction：arguments 不是 JSON 时按字符串容错', normalizeAction('shell', 'not-json').cmd === 'not-json');
  ok('normalizeAction：未知 tool 被拒绝', Boolean(normalizeAction('wait', { reason: 'x' }).error));

  const dsmlSample =
    '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="shell">\n' +
    '<｜DSML｜parameter name="cmd" string="true">echo dsml</｜DSML｜parameter>\n' +
    '</｜DSML｜invoke>\n</｜DSML｜tool_calls>';
  const dsmlActions = parseDsmlActions(dsmlSample);
  ok(
    'DSML 兜底解析出 shell 动作',
    dsmlActions.length === 1 && dsmlActions[0].action === 'shell' && dsmlActions[0].cmd === 'echo dsml',
    JSON.stringify(dsmlActions),
  );

  const fourCalls = [
    { id: 'call_1', name: 'shell', arguments: '{"cmd":"echo hi"}', argumentsParsed: { cmd: 'echo hi' } },
    { id: 'call_2', name: 'think', arguments: '{"content":"记一下"}', argumentsParsed: { content: '记一下' } },
    { id: 'call_3', name: 'write', arguments: '{"path":"房间/a.txt","content":"AA"}', argumentsParsed: { path: '房间/a.txt', content: 'AA' } },
    { id: 'call_4', name: 'read', arguments: '{"path":"房间/a.txt"}', argumentsParsed: { path: '房间/a.txt' } },
  ];
  const gw = new FakeToolGateway([
    { content: '', toolCalls: fourCalls },
    { content: '{"action":"read","path":"系统/规则.txt"}' },
  ]);
  const pr = makeParallelRunner({ gateway: gw, stepsPerAgent: 2, worldName: 'parallel-tools' });
  const psum = await pr.runner.run();
  const pevents = readEvents(pr.logger.runDir);
  const toolEvents = pevents.filter((e) => e.type === 'action' && e.protocol === 'tool_calls');
  const step1Events = toolEvents.filter((e) => e.step === 1);
  ok('请求带 tools（5 个）与 tool_choice=auto', Array.isArray(gw.requests[0].tools) && gw.requests[0].tools.length === 5 && gw.requests[0].toolChoice === 'auto');
  ok('system prompt 不含 JSON 动作说明', !/JSON/i.test(gw.requests[0].messages[0].content));
  ok('首个 user 消息也不含 JSON 动作说明（工具 schema 即协议）', !/JSON/i.test(gw.requests[0].messages[1].content));
  ok('一步内多个 tool_calls 按顺序执行（上限 3）', step1Events.length === 3, `step1 events=${step1Events.length}`);
  ok('超出上限的第 4 个调用被截断并记事件', pevents.some((e) => e.type === 'tool_calls_truncated' && e.returned === 4));
  ok('动作事件带 batch_index / batch_size / tool_call_id / protocol', step1Events.every((e) => 'batch_index' in e && 'batch_size' in e && 'protocol' in e) && step1Events.some((e) => e.tool_call_id === 'call_1'));
  ok('用量只记在批次第一个动作上（不重复计费）', step1Events.filter((e) => e.usage?.calls === 1).length === 1 && step1Events.slice(1).every((e) => Number(e.cost_usd) === 0));
  ok('第二个动作写入的文件真实落盘', fs.existsSync(path.join(pr.world.root, '房间', 'a.txt')));
  ok('没有 tool_calls 时走文本兜底并记 protocol=text_json', psum.totals.protocolCounts.tool_calls === 1 && psum.totals.protocolCounts.text_json === 1);
  ok('多动作那一步只算 1 步', psum.agents[0].stepsDone === 2);
  ok('成本统计进入 summary', psum.totalCostUsd > 0 && psum.agents[0].costUsd > 0);

  section('原生协议：两次都没有有效动作 → invalid + 重试一次');
  const gwBad = new FakeToolGateway([{ content: '我想了想，但什么都没做。', toolCalls: [] }]);
  const prBad = makeParallelRunner({ gateway: gwBad, stepsPerAgent: 1, worldName: 'parallel-invalid' });
  const bsum = await prBad.runner.run();
  const bevents = readEvents(prBad.logger.runDir);
  ok('两次都没有有效动作 → 记 2 条 invalid_action', bevents.filter((e) => e.type === 'invalid_action').length === 2);
  ok('invalid 后本步记为空 think', bsum.agents[0].invalidCount === 1 && bevents.some((e) => e.type === 'action' && e.action === 'think' && e.protocol === 'none'));
  ok('总调用恰好 2 次（首次 + 重试 1 次）', bsum.totals.modelCalls === 2);
  ok(
    '重试注入的是「没有调用任何工具」而不是长篇格式规范',
    gwBad.requests[1].messages.some((m) => String(m.content || '').includes('你这一步没有调用任何工具')) &&
      !gwBad.requests[1].messages.some((m) => String(m.content || '').includes('JSON 动作')),
  );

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
