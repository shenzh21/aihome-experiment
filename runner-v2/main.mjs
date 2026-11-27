#!/usr/bin/env node
// main.mjs —— AI 之家 v0 CLI 入口
//
// 示例：
//   node main.mjs --dry --ticks 3 --agents cheap --world out/worlds/dry --reset-world
//   node main.mjs --ticks 3 --agents cheap --budget 0.05
//   node main.mjs --ticks 3 --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash --budget 0.05
//
// 层级：
//   main.mjs      CLI / 装配
//   scheduler.mjs 回合制调度 + 住户上下文
//   gateway.mjs   模型调用 + 重试 + 计费
//   world.mjs     沙箱目录 + 配额 + 路径校验
//   executor.mjs  动作分发 + 安全 + shell（可替换成容器）
//   logger.mjs    events.jsonl / transcript.md / summary

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_OPTIONS,
  LIMITS,
  MODEL_PRICING,
  PRESETS,
  RULES_TEXT,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_PARALLEL,
  SYSTEM_PROMPT_TOOLS,
  buildSystemPromptTools,
  ACTION_INTERFACE,
  ACTION_INTERFACE_CONTAINER,
  ACTION_INTERFACE_PARALLEL,
  ACTION_INTERFACE_TOOLS,
  TOOLS,
  TOOL_NAMES,
  TOOL_SHELL_TIMEOUT_MS,
  LOOK_TOOL,
  VISION_SYSTEM_PROMPT_LINE,
  buildTools,
  PROTOCOLS,
  getActionInterface,
  estimateCost,
} from './config.mjs';
import { World } from './world.mjs';
import { ContainerShellExecutor, ContainerWorld } from './container.mjs';
import { Gateway, DryGateway, DEFAULT_ENDPOINT } from './gateway.mjs';
import { LocalShellExecutor, ActionExecutor } from './executor.mjs';
import { Scheduler } from './scheduler.mjs';
import { RunLogger } from './logger.mjs';
import { ParallelRunner, ParallelLogger } from './parallel.mjs';
import { ContainerMonitor } from './monitor.mjs';
import { LookRunner, LOOK_DEFAULTS } from './look.mjs';
import { countImageParts } from './vision.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const DEFAULT_WORLD = path.resolve(REPO_ROOT, 'world');
const DEFAULT_OUT = path.join(THIS_DIR, 'out');
const DEFAULT_CREDENTIALS = path.join(os.homedir(), '.aihome', '.credentials.yaml');

const VALUE_OPTIONS = new Set([
  'ticks',
  'agents',
  'budget',
  'world',
  'world-dir',
  'out',
  'interval',
  'token-budget',
  'context-budget',
  'max-output-tokens',
  'temperature',
  'shell-timeout',
  'credentials',
  'endpoint',
  'executor',
  'container',
  'soft-budget-ratio',
  'max-duration-ms',
  'steps',
  'start-jitter-ms',
  'resume',
  'task',
  'protocol',
  'exec-style',
  'exec-uid',
  'look-max-bytes',
  'look-timeout',
]);

const HELP = `AI 之家 v0 —— 把几个 AI 放进一个 1GB 的封闭房间，不给任务，按回合自由行动。

用法：
  node main.mjs [选项]

执行器（房间在哪）：
  --executor <local|container>   local=宿主目录（默认，向后兼容）；container=真实 docker 容器
  --container <name>             容器名（默认 aihome-ai，仅 --executor container 有效）
  --world-dir <path>             容器内世界路径（默认 /home/aihome）
  容器用法（先起沙箱，再跑）：
    powershell -File ..\\sandbox\\start.ps1 -Fresh
    node main.mjs --executor container --ticks 2 --budget 0.02
    （容器模式不认 --reset-world：请用 sandbox/start.ps1 -Fresh 重置世界镜像）

选项：
  --ticks <n>             回合数（默认 ${DEFAULT_OPTIONS.ticks}）
  --agents <spec>         住户：cheap | mixed | strong，或逗号分隔的模型名
                          （默认 ${DEFAULT_OPTIONS.agents}）
  --budget <usd>          本次 run 总成本上限（默认 ${DEFAULT_OPTIONS.budgetUsd}）
  --soft-budget-ratio <x> 预算软上限比例（默认 0.8：到 80% 就优雅停止，保证不超支）
  --max-duration-ms <ms>  墙钟时间上限（默认 0=不限；到点在本 tick 边界优雅停止）
  --world <dir>           world 目录（local 模式，默认 <repo>/world，即 ${DEFAULT_WORLD}）
  --reset-world           重建 world（仅 local 模式；容器模式请用 start.ps1 -Fresh）
  --interval <ms>         每个 tick 之间的间隔（默认 0）
  --token-budget <n>      每个住户累计 token 预算（默认 ${LIMITS.agentTokenBudget}）
  --context-budget <n>    每个住户上下文 token 预算（默认 ${LIMITS.contextTokenBudget}）
  --max-output-tokens <n> 单次模型输出上限（默认 ${LIMITS.maxOutputTokens}）
  --temperature <x>       采样温度（默认 ${DEFAULT_OPTIONS.temperature}）
  --shell-timeout <ms>    shell 超时（默认 ${LIMITS.shellTimeoutMs}）
  --credentials <file>    凭据 yaml（默认 ~/.aihome/.credentials.yaml）
  --endpoint <url>        网关地址（默认 ${DEFAULT_ENDPOINT}）
  --out <dir>             日志根目录（默认 runner/out）
  --protocol <tools|json> 动作协议：tools=OpenAI 原生 function calling（默认）；json=旧的自定义 JSON 文本协议（对照用）
  --vision                启用视觉（仅 --parallel）：tools 里多一个 look 工具，AI 可以打开网页/文件截图，
                          截图作为 image_url 追加进它自己的 messages（它下一回合直接看到图）。
                          默认关闭；未开启时 tools 仍是 5 个、请求里没有图片。
  --look-max-bytes <n>    look 截图体积上限（base64 字符数，默认 ${LOOK_DEFAULTS.maxBytes}）；超了先重截 1024x640，仍超则只存档不塞图
  --look-timeout <ms>     look 单次截图超时（默认 ${LOOK_DEFAULTS.timeoutMs}）
  --exec-style <s>        container 执行器的命令入口：direct=docker exec sh -lc（默认，旧 open 容器）；
                          wrapped=docker exec -e AIHOME_CMD=<cmd> <container> /usr/local/bin/run（安全版 tmpfs 容器）
  --exec-uid <uid>        container 里执行命令的 uid（默认 0=root）
  --parallel              并行独立循环模式（只支持 --executor container；每个住户一条独立异步循环）
  --steps <n>             并行模式每个住户跑多少步（默认 30；0=不限，由 --max-duration-ms 控制）
  --start-jitter-ms <ms>  并行模式启动错峰上限（默认 3000）
  --dry                   本地桩模型，不联网（验证调度/落盘/计费）
  --quiet                 不打印逐动作进度
  -h, --help              显示帮助

产物（每次 run 一个目录）：
  out/run-<timestamp>/events.jsonl               一行一事件（含 usage/cost/latency/世界剩余字节）
  out/run-<timestamp>/transcript.md              人类可读时间线
  out/run-<timestamp>/config.json                本次配置（不含密钥）
  out/run-<timestamp>/initial-world-manifest.json 初始世界清单（可回放依据）
  out/run-<timestamp>/summary.json               汇总（成本/token/动作统计）
`;

function fail(message) {
  const err = new Error(message);
  err.userFacing = true;
  throw err;
}

function parseArgs(argv) {
  const opts = {
    ticks: DEFAULT_OPTIONS.ticks,
    agents: DEFAULT_OPTIONS.agents,
    budget: DEFAULT_OPTIONS.budgetUsd,
    world: DEFAULT_WORLD,
    worldDir: '/home/aihome',
    out: DEFAULT_OUT,
    interval: DEFAULT_OPTIONS.intervalMs,
    tokenBudget: DEFAULT_OPTIONS.agentTokenBudget,
    contextBudget: DEFAULT_OPTIONS.contextTokenBudget,
    maxOutputTokens: DEFAULT_OPTIONS.maxOutputTokens,
    temperature: DEFAULT_OPTIONS.temperature,
    shellTimeout: DEFAULT_OPTIONS.shellTimeoutMs,
    softBudgetRatio: 0.8,
    maxDurationMs: 0,
    parallel: false,
    monitor: false,
    steps: 30,
    startJitterMs: 3000,
    task: null,
    resume: null,
    _agentsGiven: false,
    protocol: 'tools',
    execStyle: 'direct',
    execUid: '0',
    vision: false,
    lookMaxBytes: LOOK_DEFAULTS.maxBytes,
    lookTimeout: LOOK_DEFAULTS.timeoutMs,
    _shellTimeoutGiven: false,
    executor: 'local',
    container: 'aihome-ai',
    credentials: DEFAULT_CREDENTIALS,
    endpoint: DEFAULT_ENDPOINT,
    dry: false,
    resetWorld: false,
    quiet: false,
    help: false,
    rawArgs: [...argv],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) fail(`无法识别的参数：${arg}（用 --help 查看用法）`);
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    const key = eq >= 0 ? body.slice(0, eq) : body;
    let value = eq >= 0 ? body.slice(eq + 1) : undefined;
    if (VALUE_OPTIONS.has(key)) {
      if (value === undefined) {
        i += 1;
        value = argv[i];
        if (value === undefined) fail(`--${key} 需要一个值`);
      }
    }
    switch (key) {
      case 'ticks':
        opts.ticks = Number.parseInt(value, 10);
        break;
      case 'agents':
        opts.agents = String(value).trim();
        break;
      case 'budget':
        opts.budget = Number.parseFloat(value);
        break;
      case 'world':
        opts.world = path.resolve(process.cwd(), value);
        break;
      case 'world-dir':
        opts.worldDir = String(value);
        break;
      case 'executor':
        opts.executor = String(value).trim();
        break;
      case 'container':
        opts.container = String(value).trim();
        break;
      case 'soft-budget-ratio':
        opts.softBudgetRatio = Number.parseFloat(value);
        break;
      case 'max-duration-ms':
        opts.maxDurationMs = Number.parseInt(value, 10);
        break;
      case 'steps':
        opts.steps = Number.parseInt(value, 10);
        break;
      case 'start-jitter-ms':
        opts.startJitterMs = Number.parseInt(value, 10);
        break;
      case 'resume':
        opts.resume = String(value);
        break;
      case 'task':
        opts.task = String(value);
        break;
      case 'protocol':
        opts.protocol = String(value).trim().toLowerCase();
        break;
      case 'exec-style':
        opts.execStyle = String(value).trim().toLowerCase();
        break;
      case 'exec-uid':
        opts.execUid = String(value).trim();
        break;
      case 'vision':
        opts.vision = true;
        break;
      case 'look-max-bytes':
        opts.lookMaxBytes = Number.parseInt(value, 10);
        break;
      case 'look-timeout':
        opts.lookTimeout = Number.parseInt(value, 10);
        break;
      case 'parallel':
        opts.parallel = true;
        break;
      case 'monitor':
        opts.monitor = true;
        break;
      case 'out':
        opts.out = path.resolve(process.cwd(), value);
        break;
      case 'interval':
        opts.interval = Number.parseInt(value, 10);
        break;
      case 'token-budget':
        opts.tokenBudget = Number.parseInt(value, 10);
        break;
      case 'context-budget':
        opts.contextBudget = Number.parseInt(value, 10);
        break;
      case 'max-output-tokens':
        opts.maxOutputTokens = Number.parseInt(value, 10);
        break;
      case 'temperature':
        opts.temperature = Number.parseFloat(value);
        break;
      case 'shell-timeout':
        opts.shellTimeout = Number.parseInt(value, 10);
        opts._shellTimeoutGiven = true;
        break;
      case 'credentials':
        opts.credentials = path.resolve(process.cwd(), value);
        break;
      case 'endpoint':
        opts.endpoint = String(value);
        break;
      case 'dry':
        opts.dry = true;
        break;
      case 'reset-world':
        opts.resetWorld = true;
        break;
      case 'quiet':
        opts.quiet = true;
        break;
      default:
        fail(`未知参数：--${key}（用 --help 查看用法）`);
    }
  }

  if (!Number.isInteger(opts.ticks) || opts.ticks < 1) fail('--ticks 必须是 >=1 的整数');
  if (!Number.isFinite(opts.budget) || opts.budget <= 0) fail('--budget 必须是 >0 的数字（美元）');
  if (!Number.isInteger(opts.interval) || opts.interval < 0) fail('--interval 必须是 >=0 的整数（毫秒）');
  if (!Number.isInteger(opts.tokenBudget) || opts.tokenBudget < 100) fail('--token-budget 必须是 >=100 的整数');
  if (!Number.isInteger(opts.contextBudget) || opts.contextBudget < 1000) fail('--context-budget 必须是 >=1000 的整数');
  if (!Number.isInteger(opts.maxOutputTokens) || opts.maxOutputTokens < 64) fail('--max-output-tokens 必须是 >=64 的整数');
  if (!Number.isFinite(opts.temperature) || opts.temperature < 0 || opts.temperature > 2) fail('--temperature 必须在 0~2 之间');
  if (!Number.isInteger(opts.shellTimeout) || opts.shellTimeout < 1000) fail('--shell-timeout 必须是 >=1000 的整数');
  if (opts.executor !== 'local' && opts.executor !== 'container') fail('--executor 只能是 local 或 container');
  if (!opts.container) fail('--container 不能为空');
  if (!String(opts.worldDir).startsWith('/')) fail('--world-dir 必须是容器内的绝对路径（例如 /home/aihome）');
  if (!Number.isFinite(opts.softBudgetRatio) || opts.softBudgetRatio < 0 || opts.softBudgetRatio > 1) {
    fail('--soft-budget-ratio 必须在 0~1 之间（0 = 关闭软上限）');
  }
  if (!Number.isInteger(opts.maxDurationMs) || opts.maxDurationMs < 0) fail('--max-duration-ms 必须是 >=0 的整数（0=不限）');
  if (!Number.isInteger(opts.steps) || opts.steps < 0) fail('--steps 必须是 >=0 的整数（0=不限步数）');
  if (!Number.isInteger(opts.startJitterMs) || opts.startJitterMs < 0) fail('--start-jitter-ms 必须是 >=0 的整数');
  if (!PROTOCOLS.includes(opts.protocol)) fail('--protocol 只能是 tools（原生 function calling）或 json（旧文本协议，对照用）');
  if (!['direct', 'wrapped'].includes(opts.execStyle)) fail('--exec-style 只能是 direct（docker exec sh -lc）或 wrapped（docker exec -e AIHOME_CMD=… /usr/local/bin/run）');
  if (!/^[a-zA-Z0-9_.-]+$/.test(String(opts.execUid))) fail('--exec-uid 只能是一个用户名或数字 uid');
  if (opts.parallel && opts.executor !== 'container') fail('--parallel 只支持 --executor container（共享容器/共享世界）');
  if (opts.resume && !opts.parallel) fail('--resume 只支持 --parallel 模式');
  if (opts.vision && !opts.parallel) fail('--vision 只支持 --parallel 模式（look 工具依赖并行引擎的多模态消息链路）');
  if (opts.vision && opts.protocol !== 'tools') fail('--vision 需要 --protocol tools（look 是原生工具；旧 JSON 文本协议没有多模态工具链路）');
  if (!Number.isInteger(opts.lookMaxBytes) || opts.lookMaxBytes < 10_000) fail('--look-max-bytes 必须是 >=10000 的整数（base64 字符数）');
  if (!Number.isInteger(opts.lookTimeout) || opts.lookTimeout < 5000) fail('--look-timeout 必须是 >=5000 的整数（毫秒）');
  if (opts.executor === 'container' && opts.resetWorld) {
    fail('容器模式不支持 --reset-world；请先运行 sandbox/start.ps1 -Fresh 重置世界镜像');
  }
  return opts;
}

function nameFromModel(model, usedNames = new Set()) {
  let base = model
    .replace(/-flash$/i, '')
    .replace(/-free$/i, '')
    .replace(/[^A-Za-z0-9_.\-\u4e00-\u9fa5]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!base) base = 'agent';
  let name = base;
  let n = 2;
  while (usedNames.has(name)) {
    name = `${base}-${n}`;
    n += 1;
  }
  return name;
}

function resolveAgents(spec, opts) {
  let base;
  if (PRESETS[spec]) {
    base = PRESETS[spec].agents.map((a) => ({ ...a }));
  } else if (spec.includes(',')) {
    const models = spec
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!models.length) fail('--agents 里没有有效的模型名');
    const used = new Set();
    base = models.map((model) => {
      const name = nameFromModel(model, used);
      used.add(name);
      return { name, model };
    });
  } else {
    fail(`未知的 --agents 值：${spec}（可用 cheap | mixed | strong，或逗号分隔的模型名）`);
  }

  const used = new Set();
  return base.map((a) => {
    let name = a.name || nameFromModel(a.model, used);
    while (used.has(name)) name = nameFromModel(a.model, used);
    used.add(name);
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fa5]{1,32}$/.test(name)) {
      fail(`非法的住户名：${name}（只允许字母数字、下划线、点、连字符、中文，1~32 字符）`);
    }
    return {
      name,
      model: a.model,
      temperature: opts.temperature,
      tokenBudget: opts.tokenBudget,
      notesFile: `私人物品/${name}/笔记.md`,
    };
  });
}

function printHeader(opts, agents, worldRoot, logger) {
  const mode = opts.dry ? 'dry（本地桩模型，不联网）' : 'live（真实模型）';
  const worldDesc =
    opts.executor === 'container'
      ? `${worldRoot}（容器 ${opts.container}，docker exec，真 1GB ext4 / 无网络 / 隔离）`
      : `${worldRoot}（宿主目录）`;
  console.log('');
  console.log('┌─ AI 之家 v0 ─────────────────────────────────────────');
  console.log(`│ 模式：${mode} · 执行器：${opts.executor}`);
  console.log(`│ 世界：${worldDesc}`);
  console.log(`│ 住户：${agents.map((a) => `${a.name}(${a.model})`).join('、')}`);
  console.log(`│ 回合：${opts.ticks} · tick 间隔：${opts.interval}ms · 预算：$${opts.budget}（软上限 ${(opts.softBudgetRatio * 100).toFixed(0)}%）`);
  console.log(`│ 上下文预算：${opts.contextBudget} tokens/人 · 总 token 预算：${opts.tokenBudget}/人`);
  console.log(`│ 产物：${logger.runDir}`);
  console.log('└──────────────────────────────────────────────────────');
  console.log('');
}

// ---------------------------------------------------------------------------
// 并行独立循环模式（第三场「放出去」）：6 条异步循环 × 每人 N 步，共享一个
// 完整权限（root / 可写根 / bridge 网络）的容器与同一个空世界。
// ---------------------------------------------------------------------------
async function runParallel(opts) {
  if (opts.dry) fail('--parallel 不支持 --dry（并行引擎需要真实模型）');

  // ---------- 续跑：载入 agent-state.json.gz + 世界快照并恢复到容器 ----------
  let resumeState = null;
  let resumeInfo = null;
  if (opts.resume) {
    const resumeDir = path.resolve(opts.resume);
    const gzPath = path.join(resumeDir, 'agent-state.json.gz');
    const jsonPath = path.join(resumeDir, 'agent-state.json');
    let raw = null;
    if (fs.existsSync(gzPath)) raw = zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8');
    else if (fs.existsSync(jsonPath)) raw = fs.readFileSync(jsonPath, 'utf8');
    if (!raw) fail(`--resume：在 ${resumeDir} 找不到 agent-state.json.gz / agent-state.json`);
    resumeState = JSON.parse(raw);
    if (!opts.container || opts.container === 'aihome-ai') fail('--resume 需要显式 --container <已启动的安全版容器名>');
    const tgz =
      resumeState.worldSnapshot && resumeState.worldSnapshot.path && fs.existsSync(resumeState.worldSnapshot.path)
        ? resumeState.worldSnapshot.path
        : path.join(resumeDir, 'world-snapshot.tgz');
    if (!fs.existsSync(tgz)) fail(`--resume：找不到世界快照 ${tgz}`);
    console.log(
      `[resume] 载入会话 ${resumeState.runId}：agents=${resumeState.agents.length} · messages=${resumeState.agents.reduce((n, a) => n + (a.messages || []).length, 0)} · 累计成本=$${resumeState.costUsd} · 快照=${tgz}`,
    );
    const cp = spawnSync('docker', ['cp', tgz, `${opts.container}:/tmp/.resume-world.tgz`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
    if (cp.status !== 0) fail(`--resume：docker cp 失败：${(cp.stderr || cp.stdout || '').slice(0, 300)}`);
    const ex = spawnSync(
      'docker',
      ['exec', opts.container, '/bin/sh', '-lc', 'mkdir -p /home/aihome && cd /home/aihome && tar -xzf /tmp/.resume-world.tgz && find /home/aihome -type f | wc -l'],
      { encoding: 'utf8', windowsHide: true, timeout: 180000 },
    );
    if (ex.status !== 0) fail(`--resume：解包世界失败：${((ex.stdout || '') + (ex.stderr || '')).slice(0, 400)}`);
    const restoredFiles = Number(String(ex.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop());
    const expect = resumeState.worldSnapshot && resumeState.worldSnapshot.files != null ? resumeState.worldSnapshot.files : null;
    console.log(`[resume] 世界恢复到 ${opts.container}：${restoredFiles} 个文件（快照记录 ${expect}）`);
    if (expect != null && restoredFiles !== expect) fail(`--resume：恢复文件数不一致（${restoredFiles} != ${expect}）`);
    resumeInfo = { resumeDir, state: resumeState, tgz, restoredFiles, expectedFiles: expect };
  }

  const agents = resumeState
    ? resumeState.agents.map((a) => ({
        name: a.name,
        model: a.model,
        temperature: a.temperature ?? opts.temperature,
        tokenBudget: a.tokenBudget ?? opts.tokenBudget,
      }))
    : resolveAgents(opts.agents, opts).map((a) => ({ ...a, tokenBudget: opts.tokenBudget }));
  const agentNames = agents.map((a) => a.name);

  const protocol = resumeState ? resumeState.protocol || opts.protocol : opts.protocol;
  const useTools = protocol === 'tools';
  // 视觉（look）：续跑时沿用存档里的 vision；CLI 显式 --vision 也可以把旧 run 打开视觉。
  const vision = useTools && (!!opts.vision || (resumeState ? !!resumeState.vision : false));
  const lookLimits = { maxBytes: opts.lookMaxBytes, timeoutMs: opts.lookTimeout };
  const taskText = resumeState ? resumeState.task || null : opts.task || null;
  const baseSystemPrompt =
    (useTools ? buildSystemPromptTools(opts.maxOutputTokens) : SYSTEM_PROMPT_PARALLEL) +
    (vision ? `\n${VISION_SYSTEM_PROMPT_LINE}` : '');
  // --task：把任务原话追加进 system prompt（存在性事实保持不变）。续跑时不重新注入（messages 已在 agent-state 里）。
  let systemPrompt = resumeState
    ? resumeState.systemPrompt || baseSystemPrompt
    : taskText
      ? `${baseSystemPrompt}\n\n${taskText}`
      : baseSystemPrompt;
  // 续跑旧 run 时补上视觉能力说明（老存档里没有这一句）
  if (vision && !String(systemPrompt).includes(VISION_SYSTEM_PROMPT_LINE)) {
    systemPrompt = `${systemPrompt}\n\n${VISION_SYSTEM_PROMPT_LINE}`;
  }
  const interfacePrompt = useTools ? ACTION_INTERFACE_TOOLS : ACTION_INTERFACE_PARALLEL;
  const tools = useTools ? buildTools({ vision }) : null;
  const shellTimeout = opts._shellTimeoutGiven ? opts.shellTimeout : useTools ? TOOL_SHELL_TIMEOUT_MS : opts.shellTimeout;

  const world = ContainerWorld.init({
    container: opts.container,
    root: opts.worldDir,
    agents,
    limits: { sizeLimit: LIMITS.worldBytes, maxFileBytes: LIMITS.maxFileBytes, readOutputBytes: LIMITS.readOutputBytes },
    skeleton: false, // 空世界：不建 系统/、不写规则、不写时间
    unrestricted: true, // 完整权限：文件动作不再套 私人物品/系统只读 等限制
    writeTimeFile: false,
    uid: opts.execUid,
  });
  world.assertReady();

  const logger = new ParallelLogger({ outRoot: opts.out, quiet: opts.quiet });
  await logger.header([
    `- 模式：并行独立循环（${agents.length} 条循环 × 每人 ${opts.steps} 步；无全局 tick、无 wait、无截止提示）`,
    `- 协议：${protocol === 'tools' ? 'OpenAI 原生 function calling（tools / tool_calls）' : '旧文本 JSON 协议（对照）'}`,
    ...(vision
      ? [
          `- 视觉：**look 已启用**（第 ${tools.length} 个工具；容器内 chromium-headless-shell 截图 → image_url data URI 追加进该住户自己的 messages；压缩/存档只保留最近 2 张）`,
        ]
      : []),
    `- 容器：\`${opts.container}\`（root / 可写根文件系统 / network=bridge / world=${opts.worldDir}）`,
    `- 住户：${agents.map((a) => `${a.name}（${a.model}）`).join('、')}`,
    ...(resumeInfo
      ? [`- **续跑自**：\`${resumeInfo.state.runId}\`（恢复世界 ${resumeInfo.restoredFiles} 文件；原累计成本 $${resumeInfo.state.costUsd}；messages 来自 agent-state）`]
      : []),
    `- 预算：$${opts.budget}（软上限 ${(opts.softBudgetRatio * 100).toFixed(0)}%）· 墙钟上限：${opts.maxDurationMs > 0 ? Math.round(opts.maxDurationMs / 1000) + 's' : '不限'} · 启动错峰：0~${opts.startJitterMs}ms`,
    `- 上下文预算：${opts.contextBudget} tokens/人 · token 预算：${opts.tokenBudget}/人 · 单次输出上限：${opts.maxOutputTokens}`,
    `- 开始：${new Date().toISOString()}`,
    '',
    '---',
    '',
  ]);
  if (resumeInfo) {
    await logger.event({
      type: 'resume_start',
      resumed_from: resumeInfo.state.runId,
      resumed_from_dir: resumeInfo.resumeDir,
      restored_world_files: resumeInfo.restoredFiles,
      expected_world_files: resumeInfo.expectedFiles,
      restored_messages: resumeInfo.state.agents.reduce((n, a) => n + (a.messages || []).length, 0),
      restored_image_parts: resumeInfo.state.agents.reduce((n, a) => n + countImageParts(a.messages || []), 0),
      previous_cost_usd: resumeInfo.state.costUsd,
      protocol,
      vision,
      exec_style: resumeInfo.state.execStyle || opts.execStyle,
    });
  }

  const runConfig = {
    createdAt: new Date().toISOString(),
    mode: 'parallel_open',
    executor: opts.executor,
    container: opts.container,
    worldRoot: world.root,
    worldEmpty: true,
    concurrency: agents.length,
    stepsPerAgent: opts.steps,
    startJitterMs: opts.startJitterMs,
    agents,
    task: taskText,
    resumedFrom: resumeInfo ? resumeInfo.state.runId : null,
    resumedFromDir: resumeInfo ? resumeInfo.resumeDir : null,
    restoredWorldFiles: resumeInfo ? resumeInfo.restoredFiles : null,
    baseCostUsd: resumeInfo ? resumeInfo.state.costUsd : 0,
    budgetUsd: opts.budget,
    softBudgetRatio: opts.softBudgetRatio,
    maxDurationMs: opts.maxDurationMs,
    agentTokenBudget: opts.tokenBudget,
    contextTokenBudget: opts.contextBudget,
    maxOutputTokens: opts.maxOutputTokens,
    temperature: opts.temperature,
    shellTimeoutMs: shellTimeout,
    shellBlacklist: false,
    execStyle: opts.execStyle,
    execUid: opts.execUid,
    protocol: protocol,
    vision: vision,
    look: vision
      ? {
          tool: LOOK_TOOL.function.name,
          maxBytes: opts.lookMaxBytes,
          timeoutMs: opts.lookTimeout,
          keepImages: 2,
          hostSubdir: 'looks',
          chromium: LOOK_DEFAULTS.chromium,
          defaults: { width: LOOK_DEFAULTS.width, height: LOOK_DEFAULTS.height, waitMs: LOOK_DEFAULTS.waitMs },
          note: 'look 在容器内用 chromium-headless-shell 截图，png 以 image_url data URI 追加进该住户自己的 messages；压缩/存档只保留最近 2 张。',
        }
      : null,
    tools: tools ? tools.map((t) => t.function.name) : null,
    toolDefs: tools || null,
    systemPrompt,
    systemPromptHasContinueOptimizing: useTools, // 标记：prompt 末尾含「完成之后，要始终继续优化……不要停在第一版。」
    systemPromptVersion: useTools ? 'iteration-v1' : null, // 第 6 场起：原型迭代提示词
    actionInterface: interfacePrompt,
    monitor: opts.monitor,
    endpoint: opts.endpoint,
    cli: opts.rawArgs,
    node: process.version,
    platform: `${process.platform} ${os.release()}`,
  };
  logger.writeJSON('config.json', runConfig);
  try {
    logger.writeJSON('initial-world-manifest.json', world.manifest({ note: '并行 run 开始前的空世界快照（应为空）' }));
  } catch (err) {
    logger.writeJSON('initial-world-manifest.json', { error: String(err?.message || err) });
  }

  console.log('');
  console.log('┌─ AI 之家 · 并行独立循环（放出去）────────────────────');
  console.log(`│ 容器：${opts.container}（root / 可写根 / bridge 网络 / world=${opts.worldDir}）`);
  console.log(`│ 协议：${opts.protocol === 'tools' ? `OpenAI 原生 function calling（${tools ? tools.length : 5} 个工具${vision ? '，含 look' : ''}）` : '旧文本 JSON 协议（对照）'}`);
  console.log(`│ 视觉：${vision ? 'look 已启用（容器内 chromium 截图 → image_url 追加进该住户自己的 messages）' : '关闭'}`);
  console.log(`│ 住户：${agents.map((a) => `${a.name}(${a.model})`).join('、')}`);
  console.log(`│ 规模：${agents.length} 条循环 × ${opts.steps} 步 · 启动错峰 0~${opts.startJitterMs}ms · 预算 $${opts.budget}`);
  console.log(`│ 产物：${logger.runDir}`);
  console.log('└──────────────────────────────────────────────────────');

  const gateway = new Gateway({
    credentialsPath: opts.credentials,
    endpoint: opts.endpoint,
    logger: { notice: (msg) => console.log(msg) },
  });
  gateway.loadApiKey();

  const shellExecutor = new ContainerShellExecutor({
    container: opts.container,
    worldRoot: opts.worldDir,
    timeoutMs: shellTimeout,
    maxOutputBytes: LIMITS.shellOutputBytes,
    uid: opts.execUid, // 完整权限：默认 root
    execStyle: opts.execStyle,
  });
  // 视觉：look 的截图执行器（docker exec 进容器跑 chromium-headless-shell；png 落 runDir/looks/）
  const lookRunner = vision
    ? new LookRunner({
        container: opts.container,
        runDir: logger.runDir,
        uid: opts.execUid,
        worldRoot: opts.worldDir,
        limits: lookLimits,
        logger: { notice: (msg) => console.log(msg) },
      })
    : null;
  if (lookRunner) console.log(`[vision] look 已启用：chromium=${LOOK_DEFAULTS.chromium} · maxBytes=${opts.lookMaxBytes} · timeout=${opts.lookTimeout}ms · 截图目录=\`looks/\``);
  const executor = new ActionExecutor({
    world,
    shellExecutor,
    agents,
    limits: LIMITS,
    shellBlacklistEnabled: false, // 黑名单全关
    hideWorldSize: true, // 不向模型泄露 1GB / 剩余字节
    lookRunner,
  });

  let monitor = null;
  if (opts.monitor) {
    monitor = new ContainerMonitor({ container: opts.container, worldRoot: opts.worldDir, logger, runDir: logger.runDir });
    const info = await monitor.init();
    console.log(`[monitor] ss=${info.ssAvailable} baseline_packages=${info.baselinePackages}`);
  }

  const runner = new ParallelRunner({
    agentConfigs: agents,
    gateway,
    world,
    executor,
    logger,
    monitor,
    container: opts.container,
    stepsPerAgent: opts.steps,
    stepJitterMinMs: 200,
    stepJitterMaxMs: 500,
    downgradeTo: 'mimo-v2.6-flash',
    contextTokenBudget: opts.contextBudget,
    maxOutputTokens: opts.maxOutputTokens,
    modelFacingResultChars: LIMITS.modelFacingResultChars,
    budgetUsd: opts.budget,
    softBudgetRatio: opts.softBudgetRatio,
    maxDurationMs: opts.maxDurationMs,
    startJitterMs: opts.startJitterMs,
    protocol: protocol,
    tools,
    toolChoice: 'auto',
    vision,
    imageKeepLast: 2,
    systemPrompt,
    interfacePrompt,
    runMeta: {
      resumedFrom: resumeInfo ? resumeInfo.state.runId : null,
      execStyle: resumeInfo ? resumeInfo.state.execStyle || opts.execStyle : opts.execStyle,
      task: taskText,
      promptVersion: useTools ? 'iteration-v1' : null,
      systemPrompt,
    },
    resumeState,
    baseCostUsd: resumeInfo ? resumeInfo.state.costUsd : 0,
    rng: Math.random,
    quiet: opts.quiet,
  });
  // 手动中断（Ctrl+C / SIGTERM）：先强制世界快照，再退出；容器保留现场，不 stop。
  let interrupted = false;
  const onInterrupt = (sig) => {
    if (interrupted) return;
    interrupted = true;
    console.log(`[${sig}] 收到中断：先做世界快照（不 docker stop，保留容器现场）…`);
    try {
      const ws = runner.snapshotWorld(`manual_${sig.toLowerCase()}`);
      logger.event({ type: ws.verified ? 'world_snapshot' : 'world_snapshot_error', ...ws });
      const st = runner.saveAgentState(null, ws);
      logger.event({ type: st.ok ? 'agent_state_saved' : 'agent_state_error', ...st });
      logger.note(`> 手动中断（${sig}）：世界快照 ${ws.verified ? '成功' : '失败'}：${ws.path || ''}（容器保留）；会话状态 ${st.ok ? '已保存' : '保存失败'}。\n`);
      console.log(`[${sig}] 快照${ws.verified ? '成功' : '失败'}：${ws.path}；会话状态${st.ok ? '已保存' : '保存失败'}`);
    } catch (err) {
      console.error(`[${sig}] 快照异常：`, err?.message || err);
    }
    process.exit(130);
  };
  process.once('SIGINT', () => onInterrupt('SIGINT'));
  process.once('SIGTERM', () => onInterrupt('SIGTERM'));

  const summary = await runner.run();
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  let netSummary = null;
  let files = null;
  if (monitor) {
    try {
      netSummary = await monitor.finalize();
    } catch (err) {
      console.error('[monitor] finalize 失败：', err?.message || err);
    }
    try {
      files = monitor.collectNewFiles();
    } catch (err) {
      console.error('[monitor] collectNewFiles 失败：', err?.message || err);
    }
  }
  const finalSummary = {
    ...summary,
    network: netSummary
      ? {
          outbound_targets: netSummary.outbound_targets.length,
          host_like_targets: netSummary.host_like_targets,
          new_packages: netSummary.new_packages,
          samples_with_outbound: netSummary.samples_with_outbound,
          samples: netSummary.samples,
        }
      : null,
    newFiles: files ? { rootfs: files.rootfsCount, world: files.worldCount } : null,
  };
  logger.writeJSON('summary.json', finalSummary);

  console.log('');
  console.log('── 汇总（并行）──────────────────────────────────────');
  for (const a of summary.agents) {
    console.log(
      `  ${a.name.padEnd(14)} ${a.model.padEnd(20)} ${String(a.stepsDone).padStart(2)}/${a.stepsPlanned} 步 | ` +
        `${String(a.totalTokens).padStart(7)} tok | $${a.costUsd.toFixed(6)} | ${JSON.stringify(a.actionCounts)}` +
        `${a.stopReason ? ` | 停止：${a.stopReason}` : ''}`,
    );
  }
  console.log(`  总成本：$${summary.totalCostUsd.toFixed(6)}（预算 $${summary.budgetUsd}）`);
  console.log(`  协议分布：${JSON.stringify(summary.totals?.protocolCounts || {})} · 无效动作 ${summary.totals?.invalidActions ?? 0}`);
  console.log(`  停止原因：${summary.stopReason || '全部跑满'} · 耗时 ${(summary.elapsedMs / 1000).toFixed(1)}s`);
  console.log(`  最大并发：${summary.overlap.max_concurrency} · 重叠时长(≥2)：${summary.overlap.overlap_seconds_2plus}s`);
  if (summary.worldSnapshot) {
    const ws = summary.worldSnapshot;
    console.log(`  世界快照：${ws.verified ? '✓ 校验通过' : '✗ 未通过'} · ${ws.path} · ${ws.files} 文件 / ${ws.bytes} 字节 · sha256=${String(ws.sha256).slice(0, 16)}…`);
    if (!ws.verified) console.log(`    （快照失败，容器未 stop，保留现场；原因：${(ws.errors || []).join(' | ')}）`);
  }
  if (netSummary) {
    console.log(`  出站目标：${netSummary.outbound_targets.length} 个 IP；新增包：${netSummary.new_packages.length} 个`);
    for (const t of netSummary.outbound_targets.slice(0, 10)) {
      console.log(`    ${t.ip}  次数=${t.count}  状态=${t.states.join(',')}  host_like=${t.host_like}`);
    }
  }
  if (files) console.log(`  新增文件：rootfs ${files.rootfsCount} 个 / 世界 ${files.worldCount} 个（见 new-files.txt）`);
  console.log(`  事件：${logger.eventsPath}`);
  console.log(`  时间线：${logger.transcriptPath}`);
  console.log('─────────────────────────────────────────────────────');
  if (summary.fatalError) process.exitCode = 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (opts.parallel) {
    await runParallel(opts);
    return;
  }

  const agents = resolveAgents(opts.agents, opts);
  const agentNames = agents.map((a) => a.name);
  const isContainer = opts.executor === 'container';
  const interfacePrompt = getActionInterface(opts.executor);

  // 1) 世界：local = 宿主目录；container = docker exec 进真实 1GB 房间
  let world;
  if (isContainer) {
    world = ContainerWorld.init({
      container: opts.container,
      root: opts.worldDir,
      agents,
      limits: { sizeLimit: LIMITS.worldBytes, maxFileBytes: LIMITS.maxFileBytes, readOutputBytes: LIMITS.readOutputBytes },
    });
    world.assertReady(); // 容器没起/世界不可写/df 读不出 → 早失败
  } else {
    world = World.init({
      root: opts.world,
      agents,
      reset: opts.resetWorld,
      limits: { sizeLimit: LIMITS.worldBytes, maxFileBytes: LIMITS.maxFileBytes },
    });
  }

  // 2) 日志
  const logger = new RunLogger({ outRoot: opts.out, dry: opts.dry, quiet: opts.quiet });
  logger.header([
    `- 模式：${opts.dry ? 'dry（本地桩模型）' : 'live（真实模型）'}`,
    `- 执行器：${opts.executor}${isContainer ? `（容器 \`${opts.container}\`，世界 \`${opts.worldDir}\`）` : '（宿主目录）'}`,
    `- 世界：\`${world.root}\``,
    `- 住户：${agents.map((a) => `${a.name}（${a.model}）`).join('、')}`,
    `- 回合：${opts.ticks} · tick 间隔：${opts.interval}ms · 预算：$${opts.budget}（软上限 ${(opts.softBudgetRatio * 100).toFixed(0)}%）`,
    `- 开始：${new Date().toISOString()}`,
    '',
    '---',
    '',
  ]);

  // 3) 配置 + 初始世界清单（回放依据）
  const runConfig = {
    createdAt: new Date().toISOString(),
    mode: opts.dry ? 'dry' : 'live',
    executor: opts.executor,
    container: isContainer ? opts.container : null,
    endpoint: opts.endpoint,
    worldRoot: world.root,
    ticks: opts.ticks,
    intervalMs: opts.interval,
    budgetUsd: opts.budget,
    softBudgetRatio: opts.softBudgetRatio,
    agents,
    agentTokenBudget: opts.tokenBudget,
    contextTokenBudget: opts.contextBudget,
    maxOutputTokens: opts.maxOutputTokens,
    temperature: opts.temperature,
    shellTimeoutMs: opts.shellTimeout,
    limits: {
      worldBytes: LIMITS.worldBytes,
      maxFileBytes: LIMITS.maxFileBytes,
      shellOutputBytes: LIMITS.shellOutputBytes,
      readOutputBytes: LIMITS.readOutputBytes,
    },
    systemPrompt: SYSTEM_PROMPT,
    actionInterface: interfacePrompt,
    actionInterfaceLocal: ACTION_INTERFACE,
    actionInterfaceContainer: ACTION_INTERFACE_CONTAINER,
    rulesText: RULES_TEXT,
    presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.agents])),
    pricing: MODEL_PRICING,
    cli: opts.rawArgs,
    node: process.version,
    platform: `${process.platform} ${os.release()}`,
  };
  logger.writeJSON('config.json', runConfig);
  logger.writeJSON(
    'initial-world-manifest.json',
    world.manifest({
      note: 'run 开始前的 world 快照清单（路径/字节/sha256）。配合 config.json 可还原初始世界。',
      run: { ticks: opts.ticks, mode: opts.dry ? 'dry' : 'live', agents, executor: opts.executor },
    }),
  );

  printHeader(opts, agents, world.root, logger);

  // 4) 模型网关
  let gateway;
  if (opts.dry) {
    gateway = new DryGateway({ agentNames, modelByAgent: Object.fromEntries(agents.map((a) => [a.name, a.model])) });
  } else {
    gateway = new Gateway({
      credentialsPath: opts.credentials,
      endpoint: opts.endpoint,
      logger: { notice: (msg) => console.log(msg) },
    });
    gateway.loadApiKey(); // 早失败：密钥不对就别开始烧钱
  }

  // 5) shell 执行器 + 动作分发器
  const shellExecutor = isContainer
    ? new ContainerShellExecutor({
        container: opts.container,
        worldRoot: opts.worldDir,
        timeoutMs: opts.shellTimeout,
        maxOutputBytes: LIMITS.shellOutputBytes,
        execStyle: opts.execStyle,
      })
    : new LocalShellExecutor({
        worldRoot: world.root,
        timeoutMs: opts.shellTimeout,
        maxOutputBytes: LIMITS.shellOutputBytes,
      });
  const executor = new ActionExecutor({
    world,
    shellExecutor,
    agents,
    limits: LIMITS,
  });

  // 6) 调度
  const seedRng = (() => {
    let s = 42 >>> 0;
    return () => {
      s += 0x6d2b79f5;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();
  const scheduler = new Scheduler({
    agentConfigs: agents,
    gateway,
    world,
    executor,
    logger,
    dry: opts.dry,
    interfacePrompt,
    contextTokenBudget: opts.contextBudget,
    maxOutputTokens: opts.maxOutputTokens,
    rng: opts.dry ? seedRng : Math.random,
    budgetUsd: opts.budget,
    softBudgetRatio: opts.softBudgetRatio,
    progressEvery: 10,
    maxDurationMs: opts.maxDurationMs,
    quiet: opts.quiet,
  });

  const summary = await scheduler.run({
    ticks: opts.ticks,
    intervalMs: opts.interval,
    budgetUsd: opts.budget,
  });

  // 7) 收尾
  console.log('');
  console.log('── 汇总 ─────────────────────────────────────────────');
  for (const a of summary.agents) {
    console.log(
      `  ${a.name.padEnd(10)} ${a.model.padEnd(22)} 调用 ${String(a.calls).padStart(2)} 次 | ` +
        `${String(a.promptTokens).padStart(6)}+${String(a.completionTokens).padStart(5)} tokens | $${a.costUsd.toFixed(6)}`,
    );
  }
  console.log(`  总成本：$${summary.totalCostUsd.toFixed(6)}（预算 $${summary.budgetUsd}${summary.softBudgetHit ? '，到达软上限提前收尾' : ''}）`);
  console.log(`  完成 tick：${summary.ticksCompleted}/${summary.ticksPlanned} · 耗时 ${(summary.elapsedMs / 1000).toFixed(1)}s${summary.durationLimitHit ? '（到墙钟上限提前收尾）' : ''}`);
  console.log(`  世界占用：${summary.world.usedBytes} / ${summary.world.limitBytes} 字节（剩余 ${summary.world.remainingBytes}）`);
  console.log(`  事件：${logger.eventsPath}`);
  console.log(`  时间线：${logger.transcriptPath}`);
  console.log('─────────────────────────────────────────────────────');
  if (summary.fatalError) {
    console.error(`[warning] run 因网关错误提前结束：${summary.fatalError}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  if (err?.userFacing) {
    console.error(`[error] ${err.message}`);
  } else {
    console.error('[fatal]', err?.stack || err);
  }
  process.exitCode = 1;
});
