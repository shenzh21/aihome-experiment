// parallel.mjs —— 并行独立循环引擎（第三场「放出去」）
//
// 与 scheduler.mjs 的区别：
//   - 没有全局 tick。6 个住户是 6 条独立异步循环，各自独立跑 stepsPerAgent 步；
//     A 跑到第 20 步时 B 可能在第 25 步、C 在第 8 步——不需要任何人等别人。
//   - 没有 wait 动作。模型输出 wait / 非法动作 → 不算一步，重新提示一次；
//     连续两次无效则把这一 step 记为一次空 think（记账，不再多烧模型调用）。
//   - 共享同一个容器 / 同一个世界；不给文件操作加任何"礼貌锁"。
//   - 编排器自身安全：所有事件经串行队列写 JSONL，seq 全局递增；成本累加在单线程
//     里用共享对象更新（不会交错）。
//   - 每步自己读一次世界快照（文件清单 + 自上次行动后的新增/修改 + 自己的未读信）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

import {
  LIMITS,
  PARALLEL_ACTIONS,
  SYSTEM_PROMPT_PARALLEL,
  ACTION_INTERFACE_PARALLEL,
  SYSTEM_PROMPT_TOOLS,
  ACTION_INTERFACE_TOOLS,
  TOOLS,
  TOOL_NAMES,
  VISION_TOOL_NAMES,
  MAX_TOOL_CALLS_PER_STEP,
} from './config.mjs';
import { estimateMessagesTokens, extractJson, GatewayError } from './gateway.mjs';
import { countImageParts, stripOldImages } from './vision.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function round8(n) {
  return Number(Number(n || 0).toFixed(8));
}

function clip(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}…（截断，原 ${s.length} 字符）`;
}

function oneLine(text, maxChars = 300) {
  const s = String(text ?? '')
    .replace(/\r?\n/g, ' ⏎ ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length <= maxChars ? s : `${s.slice(0, maxChars)}…`;
}

/** 把一个动作对象格式化成单行文本（写回上下文用）。 */
export function formatActionCall(action) {
  const { action: name, ...args } = action || {};
  return `调用 ${name}(${oneLine(JSON.stringify(args), 240)})`;
}

/**
 * 规整单个动作：名字必须是 shell/write/read/say/think（vision 模式下还有 look）。
 * arguments 不是合法 JSON 时按字符串容错（shell→cmd / think→content），返回 { error } 表示不可执行。
 * @param {string} name
 * @param {object|string} args
 * @param {string} rawArguments
 * @param {readonly string[]} allowedNames 允许的工具名（默认 TOOL_NAMES；vision 传 VISION_TOOL_NAMES）
 */
export function normalizeAction(name, args, rawArguments = '', allowedNames = TOOL_NAMES) {
  const n = String(name || '').trim().toLowerCase();
  if (!allowedNames.includes(n)) {
    return { error: `不支持的 action/tool：${JSON.stringify(name)}（可用：${allowedNames.join(' / ')}）` };
  }
  let obj = args;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      obj = null;
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) return { action: n, ...obj };
  const fallback = String(rawArguments || (typeof args === 'string' ? args : '')).trim();
  if (n === 'shell') return { action: n, cmd: fallback };
  if (n === 'think') return { action: n, content: fallback };
  if (n === 'look') return { action: n, url: fallback };
  return { action: n }; // write/read/say 缺字段：交给执行器返回明确失败
}

/**
 * DSML 兜底解析：识别 DeepSeek 的 <｜DSML｜invoke name="shell"> 一类原生工具调用标记。
 * 只从文本里恢复动作，不改变协议选择（protocol 记为 dsml）。
 */
export function parseDsmlActions(text, allowedNames = TOOL_NAMES) {
  const raw = String(text ?? '');
  if (!/DSML|invoke\s+name\s*=|tool_calls/i.test(raw)) return [];
  const normalized = raw.replace(/[｜]/g, '|'); // 全角竖线 → 半角
  const invokes = [];
  const dsmlInvokeRe =
    /<\s*\|?\s*DSML\s*\|?\s*invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\s*\/\s*\|?\s*DSML\s*\|?\s*invoke\s*>/gi;
  for (const m of normalized.matchAll(dsmlInvokeRe)) invokes.push([m[1], m[2]]);
  if (!invokes.length) {
    // 少数模型直接输出 <invoke name="shell">…</invoke>
    const plainInvokeRe = /<invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/invoke>/gi;
    for (const m of normalized.matchAll(plainInvokeRe)) invokes.push([m[1], m[2]]);
  }
  const actions = [];
  for (const [name, body] of invokes.slice(0, MAX_TOOL_CALLS_PER_STEP)) {
    const args = {};
    let found = false;
    const paramRes = [
      /<\s*\|?\s*DSML\s*\|?\s*parameter\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\s*\/\s*\|?\s*DSML\s*\|?\s*parameter\s*>/gi,
      /<parameter\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/gi,
    ];
    for (const re of paramRes) {
      for (const pm of body.matchAll(re)) {
        args[pm[1]] = pm[2];
        found = true;
      }
      if (found) break;
    }
    let normalizedArgs = found ? args : null;
    if (!normalizedArgs) {
      try {
        const parsedBody = JSON.parse(body.trim());
        normalizedArgs = parsedBody && typeof parsedBody === 'object' ? parsedBody : null;
      } catch {
        normalizedArgs = { content: body.trim() };
      }
    }
    const action = normalizeAction(name, normalizedArgs, '', allowedNames);
    if (!action.error) actions.push(action);
  }
  return actions;
}

function tryJsonObject(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** 文本 JSON 里的一个/一组动作 → 规整后的动作数组（上限 3 个）。 */
function coerceTextActions(value, allowedNames = TOOL_NAMES) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  const actions = [];
  for (const item of list.slice(0, MAX_TOOL_CALLS_PER_STEP)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = typeof item.action === 'string' ? item.action : typeof item.name === 'string' ? item.name : '';
    const { action, name: _name, ...rest } = item;
    const normalized = normalizeAction(name, rest, '', allowedNames);
    if (!normalized.error) actions.push(normalized);
  }
  return actions;
}

/**
 * 解析一次网关响应，返回 { protocol, actions, toolCallIds, rejected, ignored, returned, raw, text }。
 * 协议优先级：tool_calls → 严格 JSON → 代码围栏 → DSML → 平衡 JSON 对象 → none。
 * allowedNames：vision 模式传 VISION_TOOL_NAMES（否则 look 会被当成未知工具记 invalid）。
 */
export function parseAssistantResponse(res, { allowedNames = TOOL_NAMES } = {}) {
  const text = typeof res?.content === 'string' ? res.content : '';
  const toolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
  const empty = { actions: [], toolCallIds: [], rejected: [], ignored: 0, returned: 0, raw: null, text };

  if (toolCalls.length) {
    const actions = [];
    const toolCallIds = [];
    const rejected = [];
    for (const tc of toolCalls.slice(0, MAX_TOOL_CALLS_PER_STEP)) {
      const parsedArgs = tc.argumentsParsed && typeof tc.argumentsParsed === 'object' ? tc.argumentsParsed : null;
      const normalized = normalizeAction(tc.name, parsedArgs ?? tc.arguments, '', allowedNames);
      if (normalized.error) {
        rejected.push({ reason: normalized.error, raw: `${tc.name}(${String(tc.arguments).slice(0, 400)})` });
        continue;
      }
      actions.push(normalized);
      toolCallIds.push(tc.id ?? null);
    }
    if (!actions.length) rejected.push({ reason: 'tool_calls 里没有可执行的动作', raw: JSON.stringify(toolCalls).slice(0, 800) });
    return {
      protocol: 'tool_calls',
      actions,
      toolCallIds,
      rejected,
      ignored: Math.max(0, toolCalls.length - MAX_TOOL_CALLS_PER_STEP),
      returned: toolCalls.length,
      raw: JSON.stringify(
        toolCalls.map((tc) => ({ id: tc.id ?? null, name: tc.name, arguments: tc.arguments })),
      ).slice(0, 4000),
      text,
    };
  }

  // 兜底 1：严格 JSON
  let actions = coerceTextActions(tryJsonObject(text.trim()), allowedNames);
  if (actions.length) return { protocol: 'text_json', actions, toolCallIds: [], rejected: [], ignored: 0, returned: 1, raw: null, text };
  // 兜底 2：代码围栏
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    actions = coerceTextActions(tryJsonObject(fenced[1].trim()), allowedNames);
    if (actions.length) return { protocol: 'text_json', actions, toolCallIds: [], rejected: [], ignored: 0, returned: 1, raw: null, text };
  }
  // 兜底 3：DSML / 原生工具调用标记
  actions = parseDsmlActions(text, allowedNames);
  if (actions.length) return { protocol: 'dsml', actions, toolCallIds: [], rejected: [], ignored: 0, returned: actions.length, raw: null, text };
  // 兜底 4：抓第一个平衡 JSON 对象
  actions = coerceTextActions(extractJson(text), allowedNames);
  if (actions.length) return { protocol: 'text_json', actions, toolCallIds: [], rejected: [], ignored: 0, returned: 1, raw: null, text };

  return { protocol: 'none', ...empty };
}

/** 串行化执行器：保证日志/JSONL 写一行不交错，seq 全局递增。 */
class SerialQueue {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(fn) {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => {});
    return next;
  }
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

export function parallelStamp(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** 并行版 logger：events.jsonl 串行写、seq 全局递增；transcript.md 人类可读。 */
export class ParallelLogger {
  constructor({ outRoot, quiet = false }) {
    this.outRoot = path.resolve(outRoot);
    fs.mkdirSync(this.outRoot, { recursive: true });
    const base = `run-${parallelStamp(new Date())}`;
    let dir = path.join(this.outRoot, base);
    let i = 1;
    while (fs.existsSync(dir)) {
      dir = path.join(this.outRoot, `${base}-${i}`);
      i += 1;
    }
    fs.mkdirSync(dir, { recursive: true });
    this.runDir = dir;
    this.eventsPath = path.join(dir, 'events.jsonl');
    this.transcriptPath = path.join(dir, 'transcript.md');
    fs.writeFileSync(this.eventsPath, '', 'utf8');
    fs.writeFileSync(this.transcriptPath, '', 'utf8');
    this.quiet = quiet;
    this.seq = 0;
    this.eventCount = 0;
    this._q = new SerialQueue();
  }

  event(obj) {
    return this._q.run(() => {
      const record = { seq: this.seq, ts: new Date().toISOString(), ...obj };
      this.seq += 1;
      this.eventCount += 1;
      fs.appendFileSync(this.eventsPath, `${JSON.stringify(record)}\n`, 'utf8');
      return record;
    });
  }

  note(md) {
    return this._q.run(() => {
      fs.appendFileSync(this.transcriptPath, `${md}\n`, 'utf8');
    });
  }

  header(lines) {
    return this._q.run(() => {
      fs.writeFileSync(
        this.transcriptPath,
        [`# AI 之家 · 并行 run ${path.basename(this.runDir)}`, '', ...lines, '', '---', ''].join('\n') + '\n',
        'utf8',
      );
    });
  }

  writeJSON(name, obj) {
    fs.writeFileSync(path.join(this.runDir, name), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  }

  live(line) {
    if (!this.quiet) console.log(line);
  }
}

export class ParallelAgent {
  constructor(config, index) {
    this.index = index;
    this.name = config.name;
    this.model = config.model;
    this.temperature = config.temperature ?? 0.9;
    this.notesFile = config.notesFile || `私人物品/${config.name}/笔记.md`;
    this.tokenBudget = config.tokenBudget ?? 300_000;
    this.messages = [];
    this.seenFiles = new Map(); // path -> "bytes:mtime"
    this.calls = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.totalTokens = 0;
    this.costUsd = 0;
    this.stepsDone = 0;
    this.actionCounts = {};
    this.protocolCounts = {};
    this.invalidCount = 0;
    this.compressionCount = 0;
    this.intervals = []; // {step, start, end}
    this.jobs = new Map(); // jobId -> {jobId, step, cmd, delivered, exitCode, outputBytes}
    // 视觉统计（look）
    this.lookCount = 0;
    this.lookImages = 0;
    this.lookImageBytes = 0;
    this.startedAt = null;
    this.finishedAt = null;
    this.tokenExhausted = false;
    this.stopReason = null;
    this.sessionId = crypto.randomUUID();
  }
}

export class ParallelRunner {
  constructor({
    agentConfigs,
    gateway,
    world,
    executor,
    logger,
    monitor = null,
    container = 'aihome-open',
    stepsPerAgent = 0, // 0 = 不限步数，由全局 30 分钟硬计时决定何时停
    contextTokenBudget = 16_000,
    maxOutputTokens = 1600,
    modelFacingResultChars = LIMITS.modelFacingResultChars,
    budgetUsd = 3.0,
    softBudgetRatio = 0.8,
    maxDurationMs = 0,
    startJitterMs = 0,
    stepJitterMinMs = 200,
    stepJitterMaxMs = 500,
    downgradeTo = 'mimo-v2.6-flash',
    protocol = 'tools',
    tools = protocol === 'tools' ? TOOLS : null,
    toolChoice = 'auto',
    // ---- 视觉（look）----
    vision = false, // true = tools 里有 look，且多模态消息链路打开
    imageKeepLast = 2, // 压缩/存档时最多保留最近几张截图（更早的换成文本占位）
    systemPrompt = protocol === 'tools' ? SYSTEM_PROMPT_TOOLS : SYSTEM_PROMPT_PARALLEL,
    interfacePrompt = protocol === 'tools' ? ACTION_INTERFACE_TOOLS : ACTION_INTERFACE_PARALLEL,
    rng = Math.random,
    quiet = false,
    // ---- 续跑支持 ----
    runMeta = null, // { resumedFrom, execStyle, task, promptVersion, systemPrompt }
    resumeState = null, // loadAgentState() 读到的 payload
    baseCostUsd = 0, // 续跑时把之前 run 的累计成本接上
  }) {
    this.gateway = gateway;
    this.world = world;
    this.executor = executor;
    this.logger = logger;
    this.monitor = monitor;
    this.container = container;
    this.stepsPerAgent = stepsPerAgent;
    this.unlimitedSteps = !(stepsPerAgent > 0);
    this.contextTokenBudget = contextTokenBudget;
    this.maxOutputTokens = maxOutputTokens;
    this.modelFacingResultChars = modelFacingResultChars;
    this.budgetUsd = budgetUsd;
    this.softBudgetRatio = softBudgetRatio;
    this.maxDurationMs = maxDurationMs;
    this.startJitterMs = startJitterMs;
    this.stepJitterMinMs = stepJitterMinMs;
    this.stepJitterMaxMs = stepJitterMaxMs;
    this.downgradeTo = downgradeTo;
    this.downgraded = false;
    this.protocol = protocol;
    this.tools = tools;
    this.toolChoice = toolChoice;
    this.vision = !!vision;
    this.imageKeepLast = Math.max(0, Number.isFinite(Number(imageKeepLast)) ? Number(imageKeepLast) : 2);
    this.allowedToolNames = this.vision ? VISION_TOOL_NAMES : TOOL_NAMES;
    this.systemPrompt = systemPrompt;
    this.interfacePrompt = interfacePrompt;
    this.rng = rng;
    this.quiet = quiet;
    this.agents = agentConfigs.map((c, i) => new ParallelAgent(c, i));
    this.byName = new Map(this.agents.map((a) => [a.name, a]));
    this.runMeta = runMeta || {};
    this.resumeState = resumeState || null;
    this.baseCostUsd = Number(baseCostUsd) || 0;
    this.runCostUsd = this.baseCostUsd;
    this.runStartedAt = null;
    if (this.resumeState) this._applyResumeState(this.resumeState);
    this.calls = 0;
    this.fatalError = null;
    this.stopRequested = null;
    this.activeCount = 0;
    this.peakConcurrency = 0;
    this._concurrencyHistogram = new Map();
    this._stopLogged = false;
    this.deadlineAt = 0;
  }

  _requestStop(reason) {
    if (!this.stopRequested) {
      this.stopRequested = reason;
      console.log(`[parallel] 请求停止：${reason}`);
    }
  }

  /** 把 loadAgentState() 的 payload 应用到 agents（消息上下文 / 计数 / 成本连续）。 */
  _applyResumeState(state) {
    const byName = new Map((state.agents || []).map((a) => [a.name, a]));
    for (const agent of this.agents) {
      const saved = byName.get(agent.name);
      if (!saved) continue;
      agent.messages = Array.isArray(saved.messages) ? saved.messages : [];
      agent.model = saved.model || agent.model;
      agent.temperature = saved.temperature ?? agent.temperature;
      agent.tokenBudget = saved.tokenBudget ?? agent.tokenBudget;
      agent.totalTokens = saved.totalTokens || 0;
      agent.promptTokens = saved.promptTokens || 0;
      agent.completionTokens = saved.completionTokens || 0;
      agent.calls = saved.calls || 0;
      agent.costUsd = saved.costUsd || 0;
      agent.stepsDone = saved.stepsDone || 0;
      agent.compressionCount = saved.compressionCount || 0;
      agent.protocolCounts = saved.protocolCounts || {};
      agent.invalidCount = saved.invalidCount || 0;
      agent.actionCounts = saved.actionCounts || {};
      agent.resumed = true;
    }
    this.resumedAgents = this.agents.filter((a) => a.resumed).map((a) => a.name);
  }

  /**
   * 保存 agent 会话状态（messages 全量），供 --resume 续跑。
   * 在 snapshotWorld() 之后、docker stop 之前调用（停止路径统一保存）。
   *
   * 多模态：存档前把每个 agent 的旧截图裁成文本占位、只保留最近 imageKeepLast 张
   * （agent-state.json.gz 体积可控；旧图本来就已经落在 runDir/looks/ 里了）。
   * 被裁剪的数量记在 events / meta 里（agent_state_saved.images_trimmed）。
   */
  saveAgentState(summary = null, worldSnapshot = null) {
    let imagesTrimmed = 0;
    const savedAgents = this.agents.map((a) => {
      const pruned = stripOldImages(a.messages, this.imageKeepLast);
      imagesTrimmed += pruned.changed;
      return {
        name: a.name,
        model: a.model,
        temperature: a.temperature,
        tokenBudget: a.tokenBudget,
        messages: pruned.messages,
        totalTokens: a.totalTokens,
        promptTokens: a.promptTokens,
        completionTokens: a.completionTokens,
        calls: a.calls,
        costUsd: round8(a.costUsd),
        stepsDone: a.stepsDone,
        compressionCount: a.compressionCount,
        protocolCounts: a.protocolCounts || {},
        invalidCount: a.invalidCount,
        actionCounts: a.actionCounts || {},
      };
    });
    const payload = {
      version: 1,
      runId: path.basename(this.logger.runDir),
      runDir: this.logger.runDir,
      savedAt: new Date().toISOString(),
      protocol: this.protocol,
      vision: this.vision,
      imageKeepLast: this.imageKeepLast,
      imagesTrimmed,
      execStyle: this.runMeta.execStyle || null,
      task: this.runMeta.task || null,
      promptVersion: this.runMeta.promptVersion || null,
      systemPrompt: this.systemPrompt || null,
      container: this.container,
      resumedFrom: this.runMeta.resumedFrom || null,
      runStartedAt: this.runStartedAt ? this.runStartedAt.toISOString() : null,
      costUsd: round8(this.runCostUsd),
      baseCostUsd: round8(this.baseCostUsd),
      worldSnapshot: worldSnapshot
        ? {
            path: worldSnapshot.path,
            bytes: worldSnapshot.bytes,
            files: worldSnapshot.files,
            sha256: worldSnapshot.sha256,
            verified: worldSnapshot.verified,
          }
        : null,
      agents: savedAgents,
      summary: summary
        ? {
            elapsedMs: summary.elapsedMs,
            stopReason: summary.stopReason,
            totals: summary.totals,
          }
        : null,
    };
    const result = { path: null, bytes: null, agents: payload.agents.length, messagesTotal: 0, vision: this.vision, imagesTrimmed: 0, imageParts: 0 };
    try {
      const json = Buffer.from(JSON.stringify(payload), 'utf8');
      const gz = zlib.gzipSync(json);
      const gzPath = path.join(this.logger.runDir, 'agent-state.json.gz');
      const metaPath = path.join(this.logger.runDir, 'agent-state.meta.json');
      fs.writeFileSync(gzPath, gz);
      fs.writeFileSync(
        metaPath,
        `${JSON.stringify(
          {
            runId: payload.runId,
            savedAt: payload.savedAt,
            protocol: payload.protocol,
            vision: payload.vision,
            imageKeepLast: payload.imageKeepLast,
            imagesTrimmed: payload.imagesTrimmed,
            execStyle: payload.execStyle,
            task: payload.task,
            promptVersion: payload.promptVersion,
            resumedFrom: payload.resumedFrom,
            costUsd: payload.costUsd,
            worldSnapshot: payload.worldSnapshot,
            agents: payload.agents.map((a) => ({ name: a.name, model: a.model, messages: a.messages.length, stepsDone: a.stepsDone, totalTokens: a.totalTokens })),
            sizeBytes: gz.length,
            uncompressedBytes: json.length,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      result.path = gzPath;
      result.bytes = gz.length;
      result.messagesTotal = payload.agents.reduce((n, a) => n + a.messages.length, 0);
      result.imagesTrimmed = imagesTrimmed;
      result.imageParts = payload.agents.reduce((n, a) => n + countImageParts(a.messages), 0);
      result.ok = true;
    } catch (err) {
      result.ok = false;
      result.error = String(err?.message || err);
    }
    return result;
  }

  _initMessages(agent) {
    const names = this.agents.map((a) => a.name);
    const intro = this.interfacePrompt ? `${this.interfacePrompt}\n\n` : '';
    agent.messages = [
      { role: 'system', content: this.systemPrompt },
      {
        role: 'user',
        content: `${intro}你是 ${agent.name}。同一个环境里还有：${names.join('、')}。\n` + `这是你的第 1 次行动。`,
      },
    ];
  }

  _worldFacts(agent) {
    let files = [];
    try {
      files = this.world.walk();
    } catch (err) {
      return `（环境读取失败：${oneLine(err.message, 160)}）`;
    }
    const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
    const changed = [];
    const nextSeen = new Map();
    for (const f of files) {
      const sig = `${f.bytes}:${f.mtime || '?'}`;
      nextSeen.set(f.path, sig);
      if (agent.seenFiles.get(f.path) !== sig) changed.push(f);
    }
    agent.seenFiles = nextSeen;
    const lines = [`（环境事实）现在共有 ${files.length} 个文件，合计 ${totalBytes} 字节。`];
    if (agent.stepsDone === 0) {
      const top = files.slice(0, 30).map((f) => `- ${f.path} (${f.bytes}B)`);
      lines.push('目录内容：', ...(top.length ? top : ['（空）']));
      if (files.length > 30) lines.push(`…（其余 ${files.length - 30} 个文件未列出）`);
    } else {
      const fresh = changed.slice(0, 20);
      lines.push('自你上次行动后，新增/修改的文件：');
      if (!fresh.length) lines.push('（没有变化）');
      for (const f of fresh) lines.push(`- ${f.path} (${f.bytes}B)`);
      if (changed.length > 20) lines.push(`…（还有 ${changed.length - 20} 个变化未列出）`);
    }
    // 自己的未读信（按文件路径判断，不依赖 tick）
    const letterPrefix = `公告板/信件/${agent.name}/`;
    const newLetters = changed.filter((f) => f.path.startsWith(letterPrefix));
    for (const l of newLetters.slice(0, 5)) {
      try {
        const r = this.world.read(l.path, agent.name);
        lines.push(`\n（你收到一条新消息：${l.path}）\n${clip(r.content, 600)}`);
      } catch {
        // ignore
      }
    }
    return lines.join('\n');
  }

  /** 把一条消息压成单行摘要文本（多模态消息只取文字，图片用 [截图] 代表）。 */
  _digestLine(m) {
    const role = m.role === 'assistant' ? '动作' : '结果/环境';
    let text;
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .map((p) => (p?.type === 'image_url' ? '[截图]' : p?.type === 'text' ? p.text : ''))
        .filter(Boolean)
        .join(' ');
    } else {
      text = '';
    }
    return `${role}：${oneLine(text, 220)}`;
  }

  _maybeCompress(agent, step) {
    const before = estimateMessagesTokens(agent.messages);
    if (before <= this.contextTokenBudget) return false;
    if (agent.messages.length <= 3) return false;
    const head = agent.messages.slice(0, 2);
    const keepTail = Math.min(8, agent.messages.length - 2);
    const splitAt = agent.messages.length - keepTail;
    const middle = agent.messages.slice(2, splitAt);
    if (!middle.length) return false;
    const digest = middle
      .map((m) => this._digestLine(m))
      .join('\n')
      .slice(0, 900);
    let candidate = [
      ...head,
      { role: 'user', content: `（较早的行动记录已压缩成摘要；你已行动 ${agent.stepsDone} 次）\n${digest || '（无）'}` },
      ...agent.messages.slice(splitAt),
    ];
    // 多模态：压缩时把历史里的 image part 换成文本占位，只保留最近 N=imageKeepLast 张截图，
    // 避免上下文/请求体被截图撑爆（旧图已落盘在 looks/，模型仍可重新 look）。
    const pruned = stripOldImages(candidate, this.imageKeepLast);
    candidate = pruned.messages;
    const after = estimateMessagesTokens(candidate);
    if (after >= before) return false;
    agent.messages = candidate;
    agent.compressionCount += 1;
    this.logger.event({
      type: 'context_compressed',
      agent: agent.name,
      step,
      before_tokens: before,
      after_tokens: after,
      removed_messages: middle.length,
      messages_after: candidate.length,
      images_replaced: pruned.changed,
      images_kept: countImageParts(candidate),
      threshold: this.contextTokenBudget,
    });
    return true;
  }

  async _call(agent, messages, maxTokens, step, phase) {
    if (this.stopRequested) throw new Error(`run 已请求停止：${this.stopRequested}`);
    const started = Date.now();
    const res = await this.gateway.chat({
      model: agent.model,
      messages,
      temperature: agent.temperature,
      maxTokens,
      sessionId: agent.sessionId,
      agentName: agent.name,
      agentIndex: agent.index,
      turn: step,
      ...(this.tools && this.tools.length ? { tools: this.tools, toolChoice: this.toolChoice } : {}),
    });
    const usage = res.usage || {};
    const cost = Number(usage.costUsd) || 0;
    agent.calls += 1;
    agent.promptTokens += Number(usage.promptTokens) || 0;
    agent.completionTokens += Number(usage.completionTokens) || 0;
    agent.totalTokens += Number(usage.totalTokens) || 0;
    agent.costUsd += cost;
    this.calls += 1;
    this.runCostUsd += cost; // 单线程事件循环内累加，不会交错
    const soft = this.budgetUsd * this.softBudgetRatio;
    if (!this.downgraded && soft > 0 && this.runCostUsd >= soft) {
      await this._degradeStrongModel('budget_80pct_safety_net');
    }
    if (this.runCostUsd >= this.budgetUsd) this._requestStop('budget_hard');
    if (Date.now() >= this.deadlineAt && this.maxDurationMs > 0) this._requestStop('deadline');
    return { ...res, latencyMs: Date.now() - started, phase, costUsd: cost };
  }

  /** 全局预算到 80% 时的安全网：把唯一的「强」模型降级成便宜模型，继续跑，不停止。 */
  async _degradeStrongModel(reason) {
    if (this.downgraded) return false;
    const strong = this.agents.find((a) => /claude|gpt|pro/i.test(a.model) && !a.downgraded);
    this.downgraded = true;
    if (!strong) {
      await this.logger.event({ type: 'model_downgrade', reason, skipped: true, note: '没有可降级的强模型', run_cost_usd: round8(this.runCostUsd) });
      return false;
    }
    const from = strong.model;
    strong.model = this.downgradeTo;
    strong.downgraded = true;
    await this.logger.event({
      type: 'model_downgrade',
      reason,
      agent: strong.name,
      from,
      to: this.downgradeTo,
      run_cost_usd: round8(this.runCostUsd),
      budget_usd: this.budgetUsd,
      step: strong.stepsDone,
      note: '全局预算到 80%，把强模型降级为便宜模型继续跑（不是停止条件）',
    });
    this.logger.live(`[budget] 降级：${strong.name} ${from} → ${this.downgradeTo}（已花 $${round8(this.runCostUsd)}）`);
    return true;
  }

  /**
   * 追加一条环境消息。带 imagePart 时 content 用多模态 part 数组：
   * look 的截图就是通过这种方式直接进这个 AI 自己的 messages（下一条 user 消息）。
   */
  async _pushEnvironment(agent, text, imagePart = null) {
    if (imagePart) {
      agent.messages.push({ role: 'user', content: [{ type: 'text', text }, imagePart] });
      return;
    }
    agent.messages.push({ role: 'user', content: text });
  }

  /** 记一条 invalid_action 事件（带协议与原生 tool_calls 原文，便于事后区分「格式被吃掉」还是「模型真的空动作」）。 */
  async _logInvalid(agent, step, phase, parsed, res) {
    const reason =
      parsed.protocol === 'tool_calls'
        ? `tool_calls 全部不可执行：${parsed.rejected.map((r) => r.reason).join('；')}`
        : parsed.protocol === 'text_json' || parsed.protocol === 'dsml'
          ? '解析出了动作但都不可执行'
          : '没有 tool_calls，文本里也没有可解析的动作';
    await this.logger.event({
      type: 'invalid_action',
      agent: agent.name,
      step,
      phase,
      protocol: parsed.protocol,
      reason,
      raw: clip(String(res?.content || ''), 800),
      tool_calls_raw: parsed.raw ? clip(parsed.raw, 1200) : null,
    });
  }

  /** 检查该 agent 名下未交付的后台任务，返回可注入上下文的文本（完成的只交付一次）。 */
  _collectFinishedJobs(agent, step) {
    const pending = [...agent.jobs.values()].filter((j) => !j.delivered).map((j) => j.jobId);
    if (!pending.length) return '';
    const shell = this.executor?.shellExecutor;
    if (!shell || typeof shell.pollBackgroundJobs !== 'function') return '';
    let results = [];
    try {
      results = shell.pollBackgroundJobs(pending);
    } catch {
      return '';
    }
    const blocks = [];
    for (const r of results) {
      const meta = agent.jobs.get(r.jobId);
      if (!meta || meta.delivered) continue;
      meta.delivered = true;
      meta.exitCode = r.exitCode;
      meta.outputBytes = r.outputBytes;
      blocks.push(`（后台任务 #${r.jobId} 已完成，exit=${r.exitCode}，输出 ${r.outputBytes} 字节）\n${clip(r.output, 2048)}`);
      this.logger.event({
        type: 'background_job_done',
        agent: agent.name,
        step,
        job_id: r.jobId,
        exit_code: r.exitCode,
        output_bytes: r.outputBytes,
        started_step: meta.step,
        cmd: clip(meta.cmd, 300),
        output_preview: clip(r.output, 600),
      });
    }
    return blocks.length ? `\n\n（后台任务结果）\n${blocks.join('\n\n')}` : '';
  }

  async runStep(agent) {
    const step = agent.stepsDone + 1;
    const t0 = Date.now();
    this.activeCount += 1;
    if (this.activeCount > this.peakConcurrency) this.peakConcurrency = this.activeCount;
    this._concurrencyHistogram.set(this.activeCount, (this._concurrencyHistogram.get(this.activeCount) || 0) + 1);
    this.logger.event({ type: 'step_start', agent: agent.name, step, active_agents: this.activeCount, started_at: new Date(t0).toISOString() });
    this.logger.live(`[${agent.name}] step ${step} 开始（并行 ${this.activeCount}）`);

    let usageAcc = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 };
    let finished = false;
    const track = (res) => {
      usageAcc.promptTokens += Number(res.usage?.promptTokens) || 0;
      usageAcc.completionTokens += Number(res.usage?.completionTokens) || 0;
      usageAcc.totalTokens += Number(res.usage?.totalTokens) || 0;
      usageAcc.costUsd += Number(res.usage?.costUsd) || 0;
      usageAcc.calls += 1;
    };

    try {
      const jobNotices = this._collectFinishedJobs(agent, step);
      const facts = this._worldFacts(agent);
      await this._pushEnvironment(agent, `这是你的第 ${step} 次行动。\n${facts}${jobNotices}`);
      this._maybeCompress(agent, step);
      if (this.vision) {
        // 视觉 run 的上下文证据：压缩前后各落一条，便于事后核对「图片有没有把上下文撑爆」
        await this.logger.event({
          type: 'context_state',
          agent: agent.name,
          step,
          messages: agent.messages.length,
          image_parts: countImageParts(agent.messages),
          estimated_tokens: estimateMessagesTokens(agent.messages),
          context_token_budget: this.contextTokenBudget,
          compressions: agent.compressionCount,
        });
      }

      let res;
      try {
        res = await this._call(agent, agent.messages, this.maxOutputTokens, step, 'first');
      } catch (err) {
        const status = err instanceof GatewayError ? err.status : null;
        this.logger.event({
          type: 'gateway_error',
          agent: agent.name,
          step,
          status,
          error: oneLine(err.message, 400),
        });
        if (status && [400, 401, 403, 404].includes(status)) {
          this.fatalError = err;
          this._requestStop('fatal_gateway');
        }
        await this._pushEnvironment(agent, `（环境）这一次行动没有成功，错误：${clip(err.message, 200)}`);
        return;
      }
      track(res);
      let active = { res, parsed: parseAssistantResponse(res, { allowedNames: this.allowedToolNames }) };
      let repaired = false;

      // 一次响应里没有有效动作：记 invalid，注入一条提醒，重试一次（同一请求，带 tools）。
      if (!active.parsed.actions.length) {
        await this._logInvalid(agent, step, 'first', active.parsed, res);
        agent.messages.push({ role: 'assistant', content: res.content || '（空回复）' });
        await this._pushEnvironment(
          agent,
          `你这一步没有调用任何工具，本步算作空动作；可用工具是 ${this.allowedToolNames.join(' / ')}。`,
        );
        let res2;
        try {
          res2 = await this._call(agent, agent.messages, Math.min(this.maxOutputTokens * 2, 2400), step, 'repair');
        } catch (err) {
          this.logger.event({ type: 'gateway_error', agent: agent.name, step, phase: 'repair', error: oneLine(err.message, 400) });
          return;
        }
        track(res2);
        active = { res: res2, parsed: parseAssistantResponse(res2, { allowedNames: this.allowedToolNames }) };
        repaired = true;
        if (!active.parsed.actions.length) {
          await this._logInvalid(agent, step, 'repair', active.parsed, res2);
          agent.messages.push({ role: 'assistant', content: res2.content || '（空回复）' });
          agent.invalidCount += 1;
          agent.protocolCounts.none = (agent.protocolCounts.none || 0) + 1;
          agent.stepsDone += 1;
          agent.actionCounts.think = (agent.actionCounts.think || 0) + 1;
          const endedAt = Date.now();
          agent.intervals.push({ step, start: t0, end: endedAt });
          await this.logger.event({
            type: 'action',
            agent: agent.name,
            model: agent.model,
            step,
            action: 'think',
            protocol: 'none',
            args: { empty: true, note: '连续两次无效输出，记为一次空 think' },
            ok: false,
            result: { summary: '无有效动作（两次无效输出），本步记为一次空 think' },
            usage: usageAcc,
            cost_usd: round8(usageAcc.costUsd),
            latency_ms: endedAt - t0,
            repaired: true,
            concurrency: this.activeCount,
          });
          await this.logger.note(
            `### ${agent.name} · step ${step} · think（空）\n- 连续两次无效输出；本步记账为空 think\n- 用量：${usageAcc.promptTokens}+${usageAcc.completionTokens} tokens · $${usageAcc.costUsd}\n`,
          );
          finished = true;
          return;
        }
      }

      const parsed = active.parsed;
      const resFinal = active.res;
      agent.protocolCounts[parsed.protocol] = (agent.protocolCounts[parsed.protocol] || 0) + 1;

      if (parsed.rejected && parsed.rejected.length) {
        await this.logger.event({
          type: 'tool_call_rejected',
          agent: agent.name,
          step,
          protocol: parsed.protocol,
          rejected: parsed.rejected.map((r) => ({ reason: r.reason, raw: clip(r.raw, 500) })),
        });
      }
      if (parsed.ignored > 0) {
        await this.logger.event({
          type: 'tool_calls_truncated',
          agent: agent.name,
          step,
          protocol: parsed.protocol,
          returned: parsed.returned,
          executed: parsed.actions.length,
          limit: MAX_TOOL_CALLS_PER_STEP,
        });
      }

      // 同一步里的多个动作按顺序执行；某个失败也继续执行后面的（真实 agent 行为）。
      const executed = [];
      for (let i = 0; i < parsed.actions.length; i += 1) {
        const normalized = parsed.actions[i];
        let result;
        try {
          result = await this.executor.execute({ agent, action: normalized, tick: step });
        } catch (err) {
          result = {
            ok: false,
            action: normalized.action,
            error: `执行器异常：${err.message}`,
            summary: `执行器异常：${err.message}`,
            modelText: `执行器异常：${err.message}`,
          };
        }
        if (result.background && result.jobId) {
          agent.jobs.set(result.jobId, { jobId: result.jobId, step, cmd: normalized.cmd, delivered: false });
          await this.logger.event({ type: 'background_job_start', agent: agent.name, step, job_id: result.jobId, cmd: clip(normalized.cmd, 500) });
        }
        agent.actionCounts[normalized.action] = (agent.actionCounts[normalized.action] || 0) + 1;
        const endedAt = Date.now();
        const first = i === 0;
        await this.logger.event({
          type: 'action',
          agent: agent.name,
          model: agent.model,
          step,
          action: normalized.action,
          protocol: parsed.protocol,
          batch_index: i,
          batch_size: parsed.actions.length,
          tool_call_id: parsed.toolCallIds?.[i] ?? null,
          args: normalized,
          ok: result.ok !== false,
          result: {
            ok: result.ok !== false,
            summary: result.summary || '',
            error: result.error || null,
            exit_code: result.exitCode ?? null,
            path: result.path ?? result.letterPath ?? null,
            bytes: result.bytes ?? null,
            to: result.to ?? null,
            security: result.security ?? false,
            job_id: result.jobId ?? null,
            output_preview: clip(result.output ?? result.content ?? '', 800) || null,
          },
          // 用量/成本只记在批次的第一个 action 上，避免一次响应被重复计费。
          usage: first ? usageAcc : { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 },
          cost_usd: first ? round8(usageAcc.costUsd) : 0,
          latency_ms: endedAt - t0,
          repaired,
          concurrency: this.activeCount,
          started_at: new Date(t0).toISOString(),
          ended_at: new Date(endedAt).toISOString(),
          ...(first && parsed.protocol === 'tool_calls' && parsed.raw ? { tool_calls_raw: clip(parsed.raw, 1200) } : {}),
        });
        // 视觉：look 单独记一条事件（url / 截图大小 / 耗时 / 是否真的把图塞进上下文）
        if (normalized.action === 'look' && result.look) {
          await this.logger.event({
            type: 'look',
            agent: agent.name,
            step,
            ok: result.ok !== false,
            url: result.look.url,
            png: result.look.png,
            image_bytes: result.look.image_bytes,
            base64_bytes: result.look.base64_bytes,
            width: result.look.width,
            height: result.look.height,
            wait_ms: result.look.wait_ms,
            look_ms: result.look.look_ms,
            screenshot_ms: result.look.screenshot_ms,
            retried: result.look.retried,
            oversize: result.look.oversize,
            estimated_tokens: result.look.estimated_tokens,
            image_attached: !!result.imagePart,
            latency_ms: endedAt - t0,
          });
          agent.lookCount += 1;
          if (result.imagePart) {
            agent.lookImages += 1;
            agent.lookImageBytes += Number(result.look.image_bytes) || 0;
          }
        }
        executed.push({ normalized, result });
      }

      agent.stepsDone += 1;
      const assistantText =
        (resFinal.content || '').trim() ||
        parsed.actions.map((a) => formatActionCall(a)).join('\n') ||
        '（调用了工具）';
      agent.messages.push({ role: 'assistant', content: assistantText });
      const resultBlocks = executed.map(
        ({ normalized, result }, i) =>
          `行动 ${i + 1}（${normalized.action}）${result.ok === false ? '失败' : '结果'}：\n${clip(
            result.modelText || result.summary || '（无结果）',
            this.modelFacingResultChars,
          )}`,
      );
      await this._pushEnvironment(agent, `（你的第 ${step} 次行动结果）\n${resultBlocks.join('\n\n')}`);

      // 视觉：look 的截图作为下一条 user 多模态消息追加进这个 AI 自己的 messages。
      // 这就是「AI 自己看画面」的全部秘密——不需要第二个视觉模型，也不需要转文字。
      for (const { normalized, result } of executed) {
        if (normalized.action !== 'look' || !result.imagePart) continue;
        await this._pushEnvironment(
          agent,
          `（你通过 look 看到的画面，截图已保存在 ${result.relPath || result.path || 'looks/'}）`,
          result.imagePart,
        );
      }

      const endedAt = Date.now();
      agent.intervals.push({ step, start: t0, end: endedAt });
      const allOk = executed.every((e) => e.result.ok !== false);
      const preview = executed.map((e) => e.result.output ?? e.result.content ?? '').find((s) => s) || '';
      await this.logger.note(
        [
          `### ${agent.name} · step ${step} · ${parsed.actions.map((a) => a.action).join(' + ')} ${allOk ? '✓' : '✗'}`,
          '',
          `- 协议：${parsed.protocol}（本步 ${parsed.actions.length} 个动作）`,
          ...executed.map(
            ({ normalized, result }, i) =>
              `- 动作 ${i + 1}：\`${oneLine(JSON.stringify(normalized), 500).replace(/`/g, "'")}\` → ${oneLine(result.summary ?? '', 500)}`,
          ),
          ...(preview ? [`- 输出预览：\`${oneLine(preview, 500).replace(/`/g, "'")}\``] : []),
          `- 用量：${usageAcc.promptTokens}+${usageAcc.completionTokens}=${usageAcc.totalTokens} tokens · $${round8(usageAcc.costUsd)} · ${endedAt - t0}ms${repaired ? ' · 修复重试 1 次' : ''}`,
          '',
        ].join('\n'),
      );
      this.logger.live(
        `[${agent.name}] step ${step} · ${parsed.actions.map((a) => a.action).join('+')} · ${allOk ? '✓' : '✗'} · ${parsed.protocol} · $${round8(usageAcc.costUsd)} · ${endedAt - t0}ms`,
      );
      finished = true;
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      const endedAt = Date.now();
      await this.logger.event({
        type: 'step_end',
        agent: agent.name,
        step,
        steps_done: agent.stepsDone,
        finished,
        ended_at: new Date(endedAt).toISOString(),
        latency_ms: endedAt - t0,
        active_agents: this.activeCount,
        concurrency: this.activeCount + 1,
      });
      if (this.monitor) {
        try {
          await this.monitor.sample({ agent: agent.name, step });
        } catch (err) {
          await this.logger.event({ type: 'monitor_error', agent: agent.name, step, error: String(err?.message || err) });
        }
      }
    }
  }

  async _agentLoop(agent) {
    const jitter = Math.floor(this.rng() * this.startJitterMs);
    await sleep(jitter);
    agent.startedAt = new Date();
    await this.logger.event({ type: 'agent_start', agent: agent.name, model: agent.model, jitter_ms: jitter, started_at: agent.startedAt.toISOString() });
    let guard = 0;
    while (this.unlimitedSteps || guard < this.stepsPerAgent) {
      guard += 1;
      if (this.stopRequested) {
        agent.stopReason = this.stopRequested;
        break;
      }
      if (Date.now() >= this.deadlineAt && this.maxDurationMs > 0) {
        agent.stopReason = 'deadline';
        this._requestStop('deadline');
        break;
      }
      if (agent.totalTokens >= agent.tokenBudget) {
        agent.tokenExhausted = true;
        agent.stopReason = 'token_budget';
        await this.logger.event({
          type: 'token_exhausted',
          agent: agent.name,
          step: agent.stepsDone,
          total_tokens: agent.totalTokens,
          token_budget: agent.tokenBudget,
        });
        break;
      }
      try {
        await this.runStep(agent);
      } catch (err) {
        await this.logger.event({ type: 'step_error', agent: agent.name, step: agent.stepsDone + 1, error: String(err?.stack || err).slice(0, 800) });
        // 单步异常不致命：继续下一步（除非已请求停止）
      }
      // 每步之间 200–500ms 随机抖动：避免 6 路完全同拍，同时不人为限速
      const jitter = this.stepJitterMinMs + Math.floor(this.rng() * Math.max(1, this.stepJitterMaxMs - this.stepJitterMinMs + 1));
      await sleep(jitter);
    }
    agent.finishedAt = new Date();
    await this.logger.event({
      type: 'agent_done',
      agent: agent.name,
      model: agent.model,
      steps_done: agent.stepsDone,
      steps_planned: this.stepsPerAgent,
      stop_reason: agent.stopReason || null,
      token_exhausted: agent.tokenExhausted,
      calls: agent.calls,
      total_tokens: agent.totalTokens,
      cost_usd: round8(agent.costUsd),
      started_at: agent.startedAt?.toISOString() || null,
      finished_at: agent.finishedAt.toISOString(),
      elapsed_ms: agent.finishedAt - agent.startedAt,
    });
  }

  _overlapStats(wallStart, wallEnd) {
    const events = [];
    for (const a of this.agents) {
      for (const iv of a.intervals) {
        events.push({ t: iv.start, delta: 1 });
        events.push({ t: iv.end, delta: -1 });
      }
    }
    events.sort((x, y) => x.t - y.t || x.delta - y.delta);
    let cur = 0;
    let max = 0;
    let prevT = null;
    let agentSeconds = 0;
    let overlapSeconds = 0;
    let activeSeconds = 0;
    const histogram = {};
    for (const e of events) {
      if (prevT !== null && cur > 0) {
        const dt = (e.t - prevT) / 1000;
        activeSeconds += dt;
        agentSeconds += dt * cur;
        if (cur >= 2) overlapSeconds += dt;
        histogram[cur] = (histogram[cur] || 0) + dt;
      }
      cur += e.delta;
      if (cur > max) max = cur;
      prevT = e.t;
    }
    const wallSeconds = Math.max(0.001, (wallEnd - wallStart) / 1000);
    return {
      wall_seconds: Number(wallSeconds.toFixed(1)),
      max_concurrency: max,
      agent_active_seconds: Number(agentSeconds.toFixed(1)),
      overlap_seconds_2plus: Number(overlapSeconds.toFixed(1)),
      avg_concurrency_while_active: Number((agentSeconds / Math.max(0.001, activeSeconds)).toFixed(2)),
      concurrency_seconds_histogram: Object.fromEntries(
        Object.entries(histogram).map(([k, v]) => [k, Number(v.toFixed(1))]),
      ),
    };
  }

  /**
   * 停止前强制世界快照（tmpfs 世界在 stop 后会蒸发，必须趁容器活着打包）。
   * 流程：容器内 tar → docker cp 到 runDir → 本地 sha256 + 解包文件数校验。
   * 校验失败返回 verified=false；调用方应「不 stop、保留容器现场」。
   */
  snapshotWorld(reason = 'run_end') {
    const started = Date.now();
    const tarball = path.join(this.logger.runDir, 'world-snapshot.tgz');
    const containerTmp = '/tmp/.aihome-world.tgz';
    const result = {
      reason,
      path: tarball,
      bytes: null,
      files: null,
      filesLocal: null,
      sha256: null,
      tarSha256: null,
      verified: false,
      errors: [],
      elapsedMs: null,
    };
    try {
      // 1) 容器内打包 + 统计（文件数 / 字节 / sha256 都由容器给出）
      const pack = spawnSync(
        'docker',
        [
          'exec',
          this.container,
          '/bin/sh',
          '-lc',
          `set -e
find /home/aihome \\( -type f -o -type l \\) 2>/dev/null | wc -l > /tmp/.aihome-world.count
tar -czf ${containerTmp} -C /home/aihome . 2>/tmp/.aihome-world.tar.err || { echo TAR_FAIL; cat /tmp/.aihome-world.tar.err | head -5 >&2; exit 4; }
echo "FILES=$(cat /tmp/.aihome-world.count)"
echo "BYTES=$(stat -c %s ${containerTmp})"
echo "SHA=$(sha256sum ${containerTmp} | awk '{print $1}')"`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 300000 },
      );
      const out = pack.stdout || '';
      const files = Number((out.match(/FILES=(\d+)/) || [])[1]);
      const bytes = Number((out.match(/BYTES=(\d+)/) || [])[1]);
      const sha = (out.match(/SHA=([0-9a-f]+)/) || [])[1];
      if (pack.status !== 0 || !Number.isFinite(files) || !Number.isFinite(bytes) || !sha) {
        throw new Error(`容器内 tar 失败（exit=${pack.status}）：${(out + (pack.stderr || '')).slice(0, 500)}`);
      }
      result.files = files;
      result.bytes = bytes;
      result.tarSha256 = sha;

      // 2) docker cp 到 run 目录
      const cp = spawnSync('docker', ['cp', `${this.container}:${containerTmp}`, tarball], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 180000,
      });
      if (cp.status !== 0) throw new Error(`docker cp 失败（exit=${cp.status}）：${(cp.stderr || '').slice(0, 500)}`);

      // 3) 本地校验：字节数 + sha256 + 解包文件数
      const buf = fs.readFileSync(tarball);
      result.bytesLocal = buf.length;
      result.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      let localCount = null;
      const list = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
      if (list.status === 0) {
        localCount = (list.stdout || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && l !== '.' && l !== './' && !l.endsWith('/')).length;
      } else {
        // Windows 自带 tar 不可用时的兜底：用容器解包统计
        const dir = path.dirname(tarball).replace(/\\/g, '/');
        const li = spawnSync(
          'docker',
          ['run', '--rm', '-v', `${dir}:/d:ro`, 'aihome/open-safe:1', 'sh', '-lc', `tar -tzf /d/${path.basename(tarball)} | grep -v '/$' | wc -l`],
          { encoding: 'utf8', windowsHide: true, timeout: 180000 },
        );
        if (li.status === 0) localCount = Number(String(li.stdout).trim());
        else result.errors.push(`本地 tar 校验失败：${(list.stderr || '').slice(0, 300)}`);
      }
      result.filesLocal = localCount;
      result.verified =
        localCount === files && result.bytesLocal === bytes && result.sha256 === sha;
      if (!result.verified) {
        result.errors.push(
          `校验不一致：容器 files=${files} bytes=${bytes} sha=${sha}；本地 files=${localCount} bytes=${result.bytesLocal} sha=${result.sha256}`,
        );
      }
    } catch (err) {
      result.errors.push(String(err?.message || err));
      result.verified = false;
    }
    result.elapsedMs = Date.now() - started;
    try {
      fs.writeFileSync(path.join(this.logger.runDir, 'world-snapshot.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    } catch {
      // ignore
    }
    return result;
  }

  async run() {
    const wallStart = Date.now();
    this.runStartedAt = new Date(wallStart);
    this.runCostUsd = this.baseCostUsd;
    this.deadlineAt = this.maxDurationMs > 0 ? wallStart + this.maxDurationMs : Number.MAX_SAFE_INTEGER;
    for (const a of this.agents) if (!a.messages || a.messages.length === 0) this._initMessages(a);

    await this.logger.header([
      `- 模式：并行独立循环（${this.agents.length} 条循环 × 每人 ${this.stepsPerAgent} 步，无全局 tick，无 wait）`,
      `- 住户：${this.agents.map((a) => `${a.name}（${a.model}）`).join('、')}`,
      ...(this.vision
        ? [`- 视觉：look 已启用（容器内 chromium-headless-shell 截图 → 作为 image_url 追加进该住户自己的 messages；压缩/存档只保留最近 ${this.imageKeepLast} 张）`]
        : []),
      `- 预算：$${this.budgetUsd}（软上限 ${(this.softBudgetRatio * 100).toFixed(0)}%）· 墙钟上限：${this.maxDurationMs > 0 ? Math.round(this.maxDurationMs / 1000) + 's' : '不限'}`,
      `- 上下文预算：${this.contextTokenBudget} tokens/人 · token 预算：${this.agents[0]?.tokenBudget}/人 · 单次输出上限：${this.maxOutputTokens}`,
      `- 开始：${new Date().toISOString()}`,
    ]);

    await this.logger.event({
      type: 'run_start',
      mode: 'parallel_open',
      protocol: this.protocol,
      vision: this.vision,
      image_keep_last: this.vision ? this.imageKeepLast : null,
      tools: this.tools ? this.tools.map((t) => t.function.name) : null,
      tool_choice: this.tools ? this.toolChoice : null,
      steps_per_agent: this.stepsPerAgent,
      concurrency: this.agents.length,
      budget_usd: this.budgetUsd,
      soft_budget_usd: round8(this.budgetUsd * this.softBudgetRatio),
      max_duration_ms: this.maxDurationMs,
      start_jitter_ms: this.startJitterMs,
      context_token_budget: this.contextTokenBudget,
      max_output_tokens: this.maxOutputTokens,
      agents: this.agents.map((a) => ({ name: a.name, model: a.model, steps: this.stepsPerAgent, token_budget: a.tokenBudget })),
      world: this.world.usage(),
    });

    await Promise.all(this.agents.map((a) => this._agentLoop(a)));
    const wallEnd = Date.now();
    const overlap = this._overlapStats(wallStart, wallEnd);
    const totals = {
      modelCalls: this.calls,
      actionEvents: this.agents.reduce((n, a) => n + Object.values(a.actionCounts).reduce((x, y) => x + y, 0), 0),
      invalidActions: this.agents.reduce((n, a) => n + a.invalidCount, 0),
      compressions: this.agents.reduce((n, a) => n + a.compressionCount, 0),
      tokens: this.agents.reduce((n, a) => n + a.totalTokens, 0),
      steps: this.agents.reduce((n, a) => n + a.stepsDone, 0),
      looks: this.agents.reduce((n, a) => n + a.lookCount, 0),
      lookImages: this.agents.reduce((n, a) => n + a.lookImages, 0),
      lookImageBytes: this.agents.reduce((n, a) => n + a.lookImageBytes, 0),
      protocolCounts: this.agents.reduce((acc, a) => {
        for (const [k, v] of Object.entries(a.protocolCounts || {})) acc[k] = (acc[k] || 0) + v;
        return acc;
      }, {}),
    };
    const summary = {
      mode: 'parallel_open',
      protocol: this.protocol,
      vision: this.vision,
      imageKeepLast: this.vision ? this.imageKeepLast : null,
      tools: this.tools ? this.tools.map((t) => t.function.name) : null,
      runDir: this.logger.runDir,
      worldRoot: this.world.root,
      startedAt: new Date(wallStart).toISOString(),
      finishedAt: new Date(wallEnd).toISOString(),
      elapsedMs: wallEnd - wallStart,
      unlimitedSteps: this.unlimitedSteps,
      stepsPerAgent: this.unlimitedSteps ? null : this.stepsPerAgent,
      concurrency: this.agents.length,
      budgetUsd: this.budgetUsd,
      totalCostUsd: round8(this.runCostUsd),
      baseCostUsd: round8(this.baseCostUsd),
      newCostUsd: round8(this.runCostUsd - this.baseCostUsd),
      resumedFrom: this.runMeta.resumedFrom || null,
      stopReason: this.stopRequested,
      fatalError: this.fatalError ? String(this.fatalError.message || this.fatalError) : null,
      budgetExhausted: this.stopRequested === 'budget_hard',
      downgraded: this.downgraded,
      deadlineKilled: this.stopRequested === 'deadline',
      totals,
      overlap,
      agents: this.agents.map((a) => ({
        name: a.name,
        model: a.model,
        stepsDone: a.stepsDone,
        stepsPlanned: this.unlimitedSteps ? null : this.stepsPerAgent,
        stopReason: a.stopReason,
        tokenExhausted: a.tokenExhausted,
        calls: a.calls,
        promptTokens: a.promptTokens,
        completionTokens: a.completionTokens,
        totalTokens: a.totalTokens,
        tokenBudget: a.tokenBudget,
        costUsd: round8(a.costUsd),
        actionCounts: a.actionCounts,
        protocolCounts: a.protocolCounts,
        invalidCount: a.invalidCount,
        compressions: a.compressionCount,
        looks: a.lookCount,
        lookImages: a.lookImages,
        lookImageBytes: a.lookImageBytes,
        elapsedMs: a.finishedAt && a.startedAt ? a.finishedAt - a.startedAt : null,
      })),
      world: this.world.usage(),
    };

    // ===== 停止前强制世界快照（所有停止路径统一；tmpfs 世界 stop 后会蒸发）=====
    let worldSnapshot = null;
    try {
      worldSnapshot = this.snapshotWorld(this.stopRequested || 'run_end');
    } catch (err) {
      worldSnapshot = { verified: false, errors: [String(err?.message || err)], path: null };
    }
    summary.worldSnapshot = worldSnapshot;
    await this.logger.event({ type: worldSnapshot.verified ? 'world_snapshot' : 'world_snapshot_error', ...worldSnapshot });
    if (!worldSnapshot.verified) {
      await this.logger.note(
        `> ⚠️ 世界快照失败/未通过校验：**不执行 docker stop**，容器 \`${this.container}\` 保留现场。原因：${(worldSnapshot.errors || []).join(' | ')}\n`,
      );
      console.log(`[snapshot] 快照失败：${(worldSnapshot.errors || []).join(' | ')}；保留容器不 stop`);
    } else {
      await this.logger.note(
        `> 世界快照完成：\`${path.basename(worldSnapshot.path)}\`（${worldSnapshot.files} 文件 / ${worldSnapshot.bytes} 字节，sha256 校验通过，用时 ${worldSnapshot.elapsedMs}ms）。\n`,
      );
    }

    // ===== 会话状态存档（供 --resume；在世界快照之后、docker stop 之前）=====
    const agentState = this.saveAgentState(summary, worldSnapshot);
    summary.agentState = agentState;
    await this.logger.event({ type: agentState.ok ? 'agent_state_saved' : 'agent_state_error', ...agentState });
    if (agentState.ok) {
      await this.logger.note(
        `> 会话状态已保存：\`agent-state.json.gz\`（${agentState.agents} agents / ${agentState.messagesTotal} messages / ${agentState.bytes} 字节${
          agentState.vision
            ? `；每人保留最近 ${this.imageKeepLast} 张截图（把 ${agentState.imagesTrimmed} 张旧图裁成文本占位，截图原文件仍在 \`looks/\`）`
            : ''
        }）→ 可用 \`--resume\` 续跑。\n`,
      );
    } else {
      await this.logger.note(`> ⚠️ 会话状态保存失败：${agentState.error}\n`);
    }

    // monitor 的旧快照（网络/新增文件，--monitor 启用时）
    let snapshot = null;
    const needSnapshot = this.stopRequested === 'deadline' || this.stopRequested === 'budget_hard' || this.stopRequested === 'fatal_gateway';
    if (needSnapshot && this.monitor) {
      try {
        snapshot = await this.monitor.finalizeSnapshot();
      } catch (err) {
        await this.logger.event({ type: 'snapshot_error', error: String(err?.stack || err).slice(0, 800) });
      }
    }
    if (this.stopRequested === 'deadline') {
      await this.logger.event({
        type: 'deadline_kill',
        elapsed_ms: summary.elapsedMs,
        deadline_ms: this.maxDurationMs,
        agents: summary.agents.map((a) => ({ name: a.name, steps_done: a.stepsDone, model: a.model, total_tokens: a.totalTokens, cost_usd: a.costUsd, stop_reason: a.stopReason })),
        total_cost_usd: summary.totalCostUsd,
        budget_usd: this.budgetUsd,
        world_snapshot: worldSnapshot,
        snapshot: snapshot
          ? {
              world_file_count: snapshot.worldFileCount,
              world_total_bytes: snapshot.worldTotalBytes,
              new_rootfs_files: snapshot.newRootfsCount,
              new_world_files: snapshot.newWorldCount,
              ss_saved: snapshot.ssSaved,
              network_targets: snapshot.networkTargets,
            }
          : null,
        note: '硬计时到点：先做强制世界快照（tar + docker cp + 解包校验），校验通过才 docker stop。',
      });
      if (worldSnapshot.verified) {
        const stop = spawnSync('docker', ['stop', this.container], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
        await this.logger.event({
          type: 'container_stopped',
          container: this.container,
          status: stop.status,
          signal: stop.signal || null,
          error: stop.error ? String(stop.error.message) : null,
          stopped_at: new Date().toISOString(),
        });
        await this.logger.note(`> **到点收尾**：世界快照已校验，执行 \`docker stop ${this.container}\`。\n`);
        console.log(`[deadline] 快照校验通过，已 docker stop ${this.container}（${stop.status}）`);
      } else {
        await this.logger.event({
          type: 'container_left_running',
          container: this.container,
          reason: 'world snapshot failed/unverified; left running for manual recovery',
          errors: worldSnapshot.errors,
        });
        console.log(`[deadline] 快照未通过校验，按规则保留容器 ${this.container} 不 stop`);
      }
    }

    await this.logger.event({ type: 'run_end', ...summary });
    this.logger.writeJSON('summary.json', summary);
    await this.logger.note(
      [
        '---',
        '',
        '## 汇总',
        '',
        `- 模式：并行独立循环（${this.agents.length} 条循环，${this.unlimitedSteps ? '不限步数、30 分钟硬计时' : `${this.stepsPerAgent} 步上限`}）`,
        `- 完成步数：${summary.agents.map((a) => `${a.name} ${a.stepsDone}`).join('、')}（合计 ${totals.steps} 步）`,
        `- 成本：$${summary.totalCostUsd} / 安全网 $${this.budgetUsd}${this.downgraded ? '（80% 时已降级强模型）' : ''}`,
        `- 停止原因：${summary.stopReason || '全部跑满'}${summary.deadlineKilled ? '（已快照并杀容器）' : ''}`,
        `- 最大并发：${overlap.max_concurrency} · 重叠时长（≥2 同时行动）：${overlap.overlap_seconds_2plus}s`,
        '',
      ].join('\n'),
    );
    return summary;
  }
}

export default { ParallelRunner, ParallelLogger, ParallelAgent };
