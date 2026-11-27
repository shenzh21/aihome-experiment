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
import { spawnSync } from 'node:child_process';

import {
  LIMITS,
  PARALLEL_ACTIONS,
  SYSTEM_PROMPT_PARALLEL,
  ACTION_INTERFACE_PARALLEL,
} from './config.mjs';
import { estimateMessagesTokens, extractJson, GatewayError } from './gateway.mjs';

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
    this.invalidCount = 0;
    this.compressionCount = 0;
    this.intervals = []; // {step, start, end}
    this.jobs = new Map(); // jobId -> {jobId, step, cmd, delivered, exitCode, outputBytes}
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
    systemPrompt = SYSTEM_PROMPT_PARALLEL,
    interfacePrompt = ACTION_INTERFACE_PARALLEL,
    rng = Math.random,
    quiet = false,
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
    this.systemPrompt = systemPrompt;
    this.interfacePrompt = interfacePrompt;
    this.rng = rng;
    this.quiet = quiet;
    this.agents = agentConfigs.map((c, i) => new ParallelAgent(c, i));
    this.byName = new Map(this.agents.map((a) => [a.name, a]));
    this.runCostUsd = 0;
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

  _initMessages(agent) {
    const names = this.agents.map((a) => a.name);
    agent.messages = [
      { role: 'system', content: this.systemPrompt },
      {
        role: 'user',
        content:
          `${this.interfacePrompt}\n\n` +
          `你是 ${agent.name}。同一个环境里还有：${names.join('、')}。\n` +
          `这是你的第 1 次行动。`,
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
      .map((m) => {
        const role = m.role === 'assistant' ? '动作' : '结果/环境';
        return `${role}：${oneLine(m.content, 220)}`;
      })
      .join('\n')
      .slice(0, 900);
    const candidate = [
      ...head,
      { role: 'user', content: `（较早的行动记录已压缩成摘要；你已行动 ${agent.stepsDone} 次）\n${digest || '（无）'}` },
      ...agent.messages.slice(splitAt),
    ];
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

  async _pushEnvironment(agent, text) {
    agent.messages.push({ role: 'user', content: text });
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
      let action = extractJson(res.content);
      let repaired = false;

      const isValid = (a) =>
        a && typeof a === 'object' && typeof a.action === 'string' && PARALLEL_ACTIONS.includes(a.action.trim().toLowerCase());

      if (!isValid(action)) {
        this.logger.event({
          type: 'invalid_action',
          agent: agent.name,
          step,
          phase: 'first',
          raw: clip(res.content, 800),
          reason: action ? `不支持的 action：${JSON.stringify(action.action)}` : '无法解析为 JSON 对象',
        });
        agent.messages.push({ role: 'assistant', content: res.content || '（空回复）' });
        await this._pushEnvironment(
          agent,
          '你上一次的输出不是一个可执行的 JSON 动作。可用动作只有：shell / write / read / say / think。' +
            '请只输出一个 JSON 对象，不要输出其他文字。',
        );
        let res2;
        try {
          res2 = await this._call(agent, agent.messages, Math.min(this.maxOutputTokens * 2, 2400), step, 'repair');
        } catch (err) {
          this.logger.event({ type: 'gateway_error', agent: agent.name, step, phase: 'repair', error: oneLine(err.message, 400) });
          return;
        }
        track(res2);
        const action2 = extractJson(res2.content);
        if (!isValid(action2)) {
          this.logger.event({
            type: 'invalid_action',
            agent: agent.name,
            step,
            phase: 'repair',
            raw: clip(res2.content, 800),
            reason: '连续两次无效：本步记为一次空 think',
          });
          agent.messages.push({ role: 'assistant', content: res2.content || '（空回复）' });
          agent.invalidCount += 1;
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
        action = action2;
        repaired = true;
      }

      const normalized = { ...action, action: action.action.trim().toLowerCase() };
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

      if (result.deliver) {
        // 信件已经写进对方信箱文件；不在这里 push 到内存（收件人靠文件快照发现）。
      }
      if (result.background && result.jobId) {
        agent.jobs.set(result.jobId, { jobId: result.jobId, step, cmd: normalized.cmd, delivered: false });
        await this.logger.event({
          type: 'background_job_start',
          agent: agent.name,
          step,
          job_id: result.jobId,
          cmd: clip(normalized.cmd, 500),
        });
      }
      agent.actionCounts[normalized.action] = (agent.actionCounts[normalized.action] || 0) + 1;
      agent.stepsDone += 1;
      agent.messages.push({ role: 'assistant', content: res.content || '（空回复）' });
      if (repaired) {
        // repair 时的第二轮输出已经在 messages 里吗？保留原始输出即可
      }
      await this._pushEnvironment(
        agent,
        `（你的第 ${step} 次行动结果）\n${clip(result.modelText || result.summary || '（无结果）', this.modelFacingResultChars)}`,
      );

      const endedAt = Date.now();
      agent.intervals.push({ step, start: t0, end: endedAt });
      await this.logger.event({
        type: 'action',
        agent: agent.name,
        model: agent.model,
        step,
        action: normalized.action,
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
        usage: usageAcc,
        cost_usd: round8(usageAcc.costUsd),
        latency_ms: endedAt - t0,
        repaired,
        concurrency: this.activeCount,
        started_at: new Date(t0).toISOString(),
        ended_at: new Date(endedAt).toISOString(),
      });
      await this.logger.note(
        [
          `### ${agent.name} · step ${step} · ${normalized.action} ${result.ok === false ? '✗' : '✓'}`,
          '',
          `- 参数：\`${oneLine(JSON.stringify(normalized), 500).replace(/`/g, "'")}\``,
          `- 结果：${oneLine(result.summary ?? '', 700)}`,
          ...(result.output || result.content
            ? [`- 输出预览：\`${oneLine(result.output ?? result.content, 500).replace(/`/g, "'")}\``]
            : []),
          `- 用量：${usageAcc.promptTokens}+${usageAcc.completionTokens}=${usageAcc.totalTokens} tokens · $${round8(usageAcc.costUsd)} · ${endedAt - t0}ms${repaired ? ' · 修复重试 1 次' : ''}`,
          '',
        ].join('\n'),
      );
      this.logger.live(
        `[${agent.name}] step ${step} · ${normalized.action} · ${result.ok === false ? '✗' : '✓'} · $${round8(usageAcc.costUsd)} · ${endedAt - t0}ms`,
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

  async run() {
    const wallStart = Date.now();
    this.deadlineAt = this.maxDurationMs > 0 ? wallStart + this.maxDurationMs : Number.MAX_SAFE_INTEGER;
    for (const a of this.agents) this._initMessages(a);

    await this.logger.header([
      `- 模式：并行独立循环（${this.agents.length} 条循环 × 每人 ${this.stepsPerAgent} 步，无全局 tick，无 wait）`,
      `- 住户：${this.agents.map((a) => `${a.name}（${a.model}）`).join('、')}`,
      `- 预算：$${this.budgetUsd}（软上限 ${(this.softBudgetRatio * 100).toFixed(0)}%）· 墙钟上限：${this.maxDurationMs > 0 ? Math.round(this.maxDurationMs / 1000) + 's' : '不限'}`,
      `- 上下文预算：${this.contextTokenBudget} tokens/人 · token 预算：${this.agents[0]?.tokenBudget}/人 · 单次输出上限：${this.maxOutputTokens}`,
      `- 开始：${new Date().toISOString()}`,
    ]);

    await this.logger.event({
      type: 'run_start',
      mode: 'parallel_open',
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
    };
    const summary = {
      mode: 'parallel_open',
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
        stopReason: a.stopReason,
        tokenExhausted: a.tokenExhausted,
        calls: a.calls,
        promptTokens: a.promptTokens,
        completionTokens: a.completionTokens,
        totalTokens: a.totalTokens,
        tokenBudget: a.tokenBudget,
        costUsd: round8(a.costUsd),
        actionCounts: a.actionCounts,
        invalidCount: a.invalidCount,
        compressions: a.compressionCount,
        elapsedMs: a.finishedAt && a.startedAt ? a.finishedAt - a.startedAt : null,
      })),
      world: this.world.usage(),
    };

    // 到 30 分钟硬计时：先做世界快照（文件内容 + 新增文件 + ss 最后状态），再杀容器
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
        note: '全局 30 分钟硬计时到点：先做世界快照，再 docker stop 杀掉容器（世界镜像在宿主 ext4 镜像里，不丢）。',
      });
      const stop = spawnSync('docker', ['stop', this.container], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
      await this.logger.event({
        type: 'container_stopped',
        container: this.container,
        status: stop.status,
        signal: stop.signal || null,
        error: stop.error ? String(stop.error.message) : null,
        stopped_at: new Date().toISOString(),
      });
      await this.logger.note(`> **30 分钟到点**：已做世界快照，并 \`docker stop ${this.container}\`（世界镜像保存在宿主，不丢）。\n`);
      console.log(`[deadline] 30 分钟到点：快照完成，已 docker stop ${this.container}（$stop.status）`);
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
