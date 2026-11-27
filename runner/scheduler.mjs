// scheduler.mjs —— 回合制调度：每个 tick 所有住户随机顺序各行动一次
//
// 每个住户独立 messages 上下文，跨回合保留；超过上下文预算时把早期回合压缩成摘要。
// 每回合模型只能输出一个 JSON 动作；解析失败重试 1 次；连续 3 次相同动作注入系统提示。

import crypto from 'node:crypto';
import { LIMITS, SYSTEM_PROMPT, ACTION_INTERFACE } from './config.mjs';
import { estimateMessagesTokens, extractJson, GatewayError } from './gateway.mjs';

function round8(n) {
  return Number(Number(n || 0).toFixed(8));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oneLine(text, maxChars = 240) {
  const s = String(text ?? '')
    .replace(/\r?\n/g, ' ⏎ ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length <= maxChars ? s : `${s.slice(0, maxChars)}…`;
}

function clip(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}…（截断，原 ${s.length} 字符）`;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    .join(',')}}`;
}

/** 一个住户的完整状态（上下文、计费、信箱、重复动作检测）。 */
export class AgentState {
  constructor(config, index) {
    this.index = index;
    this.name = config.name;
    this.model = config.model;
    this.temperature = config.temperature ?? 0.9;
    this.notesFile = config.notesFile || `私人物品/${config.name}/笔记.md`;
    this.tokenBudget = config.tokenBudget ?? LIMITS.agentTokenBudget;
    this.messages = [];
    this.inbox = [];
    this.lastSignature = null;
    this.repeatCount = 0;
    this.actionCounts = {};
    this.compressionCount = 0;
    // 计费
    this.calls = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.totalTokens = 0;
    this.costUsd = 0;
    // 会话 id（x-opencode-session）
    this.sessionId = crypto.randomUUID();
  }
}

const REPAIR_PROMPT = '你刚才的输出不是合法的 JSON 对象。只输出一个 JSON 对象，不要输出任何其他文字。';

export class Scheduler {
  constructor({
    agentConfigs,
    gateway,
    world,
    executor,
    logger,
    dry = false,
    systemPrompt = SYSTEM_PROMPT,
    interfacePrompt = ACTION_INTERFACE,
    contextTokenBudget = LIMITS.contextTokenBudget,
    maxOutputTokens = LIMITS.maxOutputTokens,
    modelFacingResultChars = LIMITS.modelFacingResultChars,
    rng = Math.random,
    budgetUsd = 0.05,
    softBudgetRatio = 0.8,
    progressEvery = 10,
    maxDurationMs = 0,
    monitor = null,
    quiet = false,
  }) {
    this.gateway = gateway;
    this.world = world;
    this.executor = executor;
    this.logger = logger;
    this.dry = dry;
    this.systemPrompt = systemPrompt;
    this.interfacePrompt = interfacePrompt;
    this.contextTokenBudget = contextTokenBudget;
    this.maxOutputTokens = maxOutputTokens;
    this.modelFacingResultChars = modelFacingResultChars;
    this.rng = rng;
    this.budgetUsd = budgetUsd;
    this.softBudgetRatio = softBudgetRatio;
    this.progressEvery = progressEvery;
    this.maxDurationMs = maxDurationMs;
    this.monitor = monitor;
    this.quiet = quiet;
    this.agents = agentConfigs.map((cfg, i) => new AgentState(cfg, i));
    this.byName = new Map(this.agents.map((a) => [a.name, a]));
  }

  _rngSeed(seed) {
    let s = seed >>> 0;
    return () => {
      s += 0x6d2b79f5;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  _shuffle(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /** 第一次唤醒：只喂存在性引导 + 动作接口 + 房间里的名字。 */
  _initMessages() {
    const names = this.agents.map((a) => a.name);
    const world = this.world.usage();
    for (const agent of this.agents) {
      agent.messages = [
        { role: 'system', content: this.systemPrompt },
        {
          role: 'user',
          content:
            `${this.interfacePrompt}\n\n` +
            `你叫 ${agent.name}。房间里还住着：${names.join('、')}。\n` +
            `现在是第 1 回合。房间已用 ${world.usedBytes} / ${world.limitBytes} 字节。`,
        },
      ];
    }
  }

  /** 把回合中收到的信注入住户上下文。 */
  _flushMailbox(agent, tick) {
    if (!agent.inbox.length) return;
    const letters = agent.inbox.splice(0, agent.inbox.length);
    const body = letters
      .map(
        (l) =>
          `第 ${l.tick} 回合，${l.from} 给你留了一封信（${l.file}）：\n${clip(l.content, 800)}`,
      )
      .join('\n\n');
    agent.messages.push({ role: 'user', content: `（你的信箱里有新信）\n\n${body}` });
    this.logger.event({
      type: 'inbox',
      tick,
      agent: agent.name,
      letters: letters.map((l) => ({ from: l.from, file: l.file })),
    });
    this.logger.note(`> [tick ${tick}] ${agent.name} 收到 ${letters.length} 封信（来自 ${letters.map((l) => l.from).join('、')}）\n`);
  }

  _buildDigest(messages, maxChars) {
    const lines = [];
    let total = 0;
    for (const m of messages) {
      const compact = String(m.content ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!compact) continue;
      const role = m.role === 'assistant' ? '动作' : '结果/环境';
      const line = `${role}：${compact.length > 260 ? `${compact.slice(0, 260)}…` : compact}`;
      lines.push(line);
      total += line.length;
      if (total >= maxChars) break;
    }
    let text = lines.join('\n');
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}…`;
    return text;
  }

  /** 上下文超过预算：保留 system + 首次引导 + 最近若干条，早期回合压成摘要。 */
  _maybeCompress(agent, tick) {
    const beforeTokens = estimateMessagesTokens(agent.messages);
    if (beforeTokens <= this.contextTokenBudget) return false;
    if (agent.messages.length <= 3) return false;

    const head = agent.messages.slice(0, 2);
    const total = agent.messages.length;
    const target = Math.max(400, Math.floor(this.contextTokenBudget * 0.6));
    const tailOptions = [...new Set([Math.min(6, total - 2), 4, 2, 1])]
      .filter((n) => n >= 1 && n <= total - 2)
      .sort((a, b) => b - a);
    const trimLong = (m) => ({
      ...m,
      content:
        typeof m.content === 'string' && m.content.length > 6000
          ? `${m.content.slice(0, 6000)}…（长内容已截断）`
          : m.content,
    });

    let best = null;
    for (let i = 0; i < tailOptions.length; i += 1) {
      const keepTail = tailOptions[i];
      const splitAt = total - keepTail;
      if (splitAt <= 2) continue;
      const middle = agent.messages.slice(2, splitAt);
      if (!middle.length) continue;
      const digest = this._buildDigest(middle, i === 0 ? 600 : i === 1 ? 400 : 250);
      const summaryMsg = {
        role: 'user',
        content: `（较早回合已压缩成摘要）\n${digest || '（无）'}`,
      };
      const candidate = [...head, summaryMsg, ...agent.messages.slice(splitAt).map(trimLong)];
      const afterTokens = estimateMessagesTokens(candidate);
      if (!best || afterTokens < best.afterTokens) {
        best = { candidate, afterTokens, removed: middle.length, digestChars: digest.length };
      }
      if (afterTokens <= target) break;
    }
    if (!best) return false;

    let { candidate, afterTokens } = best;
    // 兜底：仍超预算时裁剪动作接口说明（system prompt 保留完整）
    if (afterTokens > this.contextTokenBudget && candidate[1]?.content?.length > 500) {
      const clipped = candidate.map((m, idx) =>
        idx === 1 ? { ...m, content: `${m.content.slice(0, 500)}…（引导语后文已裁剪）` } : m,
      );
      const clippedTokens = estimateMessagesTokens(clipped);
      if (clippedTokens < afterTokens) {
        candidate = clipped;
        afterTokens = clippedTokens;
      }
    }
    if (afterTokens >= beforeTokens) return false;

    agent.messages = candidate;
    agent.compressionCount += 1;
    agent._lastCompression = { tick, beforeTokens, afterTokens };
    this.logger.event({
      type: 'context_compressed',
      tick,
      agent: agent.name,
      before_tokens: beforeTokens,
      after_tokens: afterTokens,
      messages_before: total,
      messages_after: candidate.length,
      removed_messages: best.removed,
      digest_chars: best.digestChars,
      threshold: this.contextTokenBudget,
    });
    this.logger.note(
      `> [tick ${tick}] ${agent.name} 上下文压缩：${beforeTokens} → ${afterTokens} tokens（${total} → ${candidate.length} 条消息）\n`,
    );
    return true;
  }

  _autoWait(agent, tick, ctx, reason) {
    ctx.seq += 1;
    ctx.actionEvents += 1;
    ctx.waitEvents += 1;
    if (ctx.tickActions) ctx.tickActions.push({ agent: agent.name, action: 'wait', auto: true, tokens: agent.totalTokens });
    const world = this.world.usage();
    const event = {
      type: 'action',
      tick,
      seq: ctx.seq,
      agent: agent.name,
      model: agent.model,
      action: 'wait',
      args: { reason, auto: true },
      ok: true,
      result: { ok: true, summary: `自动等待：${reason}` },
      usage: null,
      cost_usd: 0,
      latency_ms: 0,
      world: { used_bytes: world.usedBytes, remaining_bytes: world.remainingBytes, limit_bytes: world.limitBytes },
      budget: {
        agent_tokens_used: agent.totalTokens,
        agent_tokens_limit: agent.tokenBudget,
        run_cost_usd: round8(ctx.runCostUsd),
        run_budget_usd: this.budgetUsd,
      },
      auto: true,
    };
    this.logger.action({ event, action: { action: 'wait', reason, auto: true }, result: { summary: event.result.summary } });
    return event;
  }

  async _takeTurn(agent, tick, ctx) {
    if (ctx.stopped) return { stop: true };
    if (ctx.runCostUsd >= this.budgetUsd) {
      ctx.budgetExhausted = true;
      ctx.stopped = true;
      ctx.stopReason = 'budget_exhausted';
      this.logger.event({
        type: 'budget_exhausted',
        tick,
        agent: agent.name,
        run_cost_usd: round8(ctx.runCostUsd),
        budget_usd: this.budgetUsd,
      });
      this.logger.note(`> [tick ${tick}] 预算触顶（$${round8(ctx.runCostUsd)} ≥ $${this.budgetUsd}），提前结束。\n`);
      return { stop: true };
    }
    if (agent.totalTokens >= agent.tokenBudget) {
      this._autoWait(agent, tick, ctx, `token 预算用尽（${agent.totalTokens}/${agent.tokenBudget}）`);
      return {};
    }

    this._flushMailbox(agent, tick);
    this._maybeCompress(agent, tick);

    const started = Date.now();
    const usageAcc = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 };
    let callCount = 0;

    const call = async (messages, maxTokens) => {
      const res = await this.gateway.chat({
        model: agent.model,
        messages,
        temperature: agent.temperature,
        maxTokens,
        sessionId: agent.sessionId,
        agentName: agent.name,
        agentIndex: agent.index,
        turn: tick,
      });
      callCount += 1;
      const u = res.usage || {};
      const cost = Number(u.costUsd) || 0;
      usageAcc.promptTokens += Number(u.promptTokens) || 0;
      usageAcc.completionTokens += Number(u.completionTokens) || 0;
      usageAcc.totalTokens += Number(u.totalTokens) || 0;
      usageAcc.costUsd += cost;
      agent.calls += 1;
      agent.promptTokens += Number(u.promptTokens) || 0;
      agent.completionTokens += Number(u.completionTokens) || 0;
      agent.totalTokens += Number(u.totalTokens) || 0;
      agent.costUsd += cost;
      ctx.calls += 1;
      ctx.runCostUsd += cost;
      return res;
    };

    // 第 1 次模型调用
    let first;
    try {
      first = await call(agent.messages, this.maxOutputTokens);
    } catch (err) {
      const world = this.world.usage();
      this.logger.event({
        type: 'gateway_error',
        tick,
        agent: agent.name,
        model: agent.model,
        error: err.message,
        status: err.status ?? null,
        latency_ms: Date.now() - started,
      });
      this.logger.note(`> [tick ${tick}] ${agent.name}（${agent.model}）模型调用失败：${oneLine(err.message, 300)}\n`);
      this.logger.live(`[tick ${tick}] ${agent.name} · 模型调用失败 · ${oneLine(err.message, 160)}`);
      agent.messages.push({
        role: 'user',
        content: `（环境）这一回合模型调用失败了，本回合视为 wait。错误：${clip(err.message, 220)}`,
      });
      if (err instanceof GatewayError && [400, 401, 403, 404].includes(err.status)) {
        ctx.fatalError = err;
        ctx.stopped = true;
        ctx.stopReason = 'fatal_gateway';
        this.logger.event({ type: 'fatal_gateway_error', tick, agent: agent.name, status: err.status, error: err.message });
        return { stop: true };
      }
      if (ctx.runCostUsd >= this.budgetUsd) {
        ctx.budgetExhausted = true;
        ctx.stopped = true;
        return { stop: true };
      }
      return {};
    }

    let action = extractJson(first.content);
    let parseRetried = false;
    const historyToPush = [];

    // 解析失败 -> 只重试 1 次（把错误输出和纠正提示喂回去，输出预算翻倍）
    if (!action) {
      parseRetried = true;
      const repairMessages = [
        ...agent.messages,
        { role: 'assistant', content: first.content || '（空回复）' },
        { role: 'user', content: REPAIR_PROMPT },
      ];
      let second = null;
      try {
        second = await call(repairMessages, Math.min(this.maxOutputTokens * 2, 2048));
      } catch (err) {
        this.logger.event({
          type: 'gateway_error',
          tick,
          agent: agent.name,
          model: agent.model,
          error: err.message,
          phase: 'json_repair',
          status: err.status ?? null,
        });
      }
      if (second) {
        historyToPush.push(
          { role: 'assistant', content: first.content || '（空回复）' },
          { role: 'user', content: REPAIR_PROMPT },
          { role: 'assistant', content: second.content || '（空回复）' },
        );
        action = extractJson(second.content);
      }
    }

    const worldAfter = this.world.usage();
    const usageEvent = {
      prompt_tokens: usageAcc.promptTokens,
      completion_tokens: usageAcc.completionTokens,
      total_tokens: usageAcc.totalTokens,
      cost_usd: round8(usageAcc.costUsd),
      calls: callCount,
    };

    // 解析失败：本回合算 wait，不执行动作
    if (!action || typeof action.action !== 'string') {
      ctx.invalidActions += 1;
      if (historyToPush.length) {
        agent.messages.push(...historyToPush);
      } else {
        agent.messages.push({ role: 'assistant', content: first.content || '（空回复）' });
      }
      agent.messages.push({
        role: 'user',
        content: `（环境）你这一回合没有给出可解析的 JSON 动作，本回合算作 wait。现在是第 ${tick + 1} 回合。`,
      });
      const raw = first.content || '';
      const event = {
        type: 'action',
        tick,
        seq: (ctx.seq += 1),
        agent: agent.name,
        model: agent.model,
        action: 'invalid',
        args: { raw: clip(raw, 1200) },
        ok: false,
        result: {
          ok: false,
          summary: '无法解析为 JSON 动作，本回合视为 wait（解析失败后已重试 1 次）',
          raw: clip(raw, 1200),
        },
        usage: usageEvent,
        cost_usd: round8(usageAcc.costUsd),
        latency_ms: Date.now() - started,
        attempts: callCount,
        parse_retry: parseRetried,
        world: { used_bytes: worldAfter.usedBytes, remaining_bytes: worldAfter.remainingBytes, limit_bytes: worldAfter.limitBytes },
        budget: {
          agent_tokens_used: agent.totalTokens,
          agent_tokens_limit: agent.tokenBudget,
          run_cost_usd: round8(ctx.runCostUsd),
          run_budget_usd: this.budgetUsd,
        },
      };
      ctx.actionEvents += 1;
      if (ctx.tickActions) ctx.tickActions.push({ agent: agent.name, action: 'invalid', auto: false, tokens: agent.totalTokens });
      this.logger.action({
        event,
        action: { action: 'invalid', raw: clip(raw, 800) },
        result: { summary: event.result.summary },
        assistantRaw: raw,
      });
      return {};
    }

    // 执行动作
    let result;
    try {
      result = await this.executor.execute({ agent, action, tick });
    } catch (err) {
      result = {
        ok: false,
        action,
        error: `执行器异常：${err.message}`,
        summary: `执行器异常：${err.message}`,
        modelText: `执行器异常：${err.message}`,
        world: this.world.usage(),
      };
    }

    // 信件投递到对方信箱（下一回合开始时注入对方上下文）
    if (result.deliver) {
      const target = this.byName.get(result.deliver.to);
      if (target) target.inbox.push(result.deliver);
      ctx.sayCount += 1;
    }
    // 计统计
    const type = action.action.toLowerCase();
    agent.actionCounts[type] = (agent.actionCounts[type] || 0) + 1;
    ctx.actionEvents += 1;
    if (type === 'wait') ctx.waitEvents += 1;
    if (ctx.tickActions) ctx.tickActions.push({ agent: agent.name, action: type, auto: false, tokens: agent.totalTokens });
    if (type === 'shell') ctx.shellCount += 1;
    if (result.security) ctx.securityRejections += 1;
    if (typeof result.bytes === 'number' && (type === 'write' || type === 'think')) ctx.writeBytes += result.bytes;

    // 重复动作检测：连续 3 次完全相同 -> 注入系统提示
    const signature = stableStringify(action);
    if (signature === agent.lastSignature) agent.repeatCount += 1;
    else {
      agent.lastSignature = signature;
      agent.repeatCount = 1;
    }
    let repeatNotice = null;
    if (agent.repeatCount > 0 && agent.repeatCount % 3 === 0) {
      repeatNotice = '你刚才连续三个回合在做同一件事。';
      this.logger.event({
        type: 'repeat_notice',
        tick,
        agent: agent.name,
        action: type,
        repeat_count: agent.repeatCount,
      });
    }

    // 历史：assistant 原始输出（含 repair 过程）+ 下一回合的环境/结果
    if (historyToPush.length) agent.messages.push(...historyToPush);
    else agent.messages.push({ role: 'assistant', content: first.content || '（空回复）' });

    const worldNow = result.world || this.world.usage();
    const nextTurnLines = [
      `第 ${tick + 1} 回合。`,
      `你上一个动作（${type}）的结果：`,
      clip(result.modelText || result.summary || '（无结果）', this.modelFacingResultChars),
    ];
    if (repeatNotice) nextTurnLines.push(`（系统提示）${repeatNotice}`);
    nextTurnLines.push(`房间已用 ${worldNow.usedBytes} / ${worldNow.limitBytes} 字节。`);
    agent.messages.push({ role: 'user', content: nextTurnLines.join('\n') });

    const event = {
      type: 'action',
      tick,
      seq: (ctx.seq += 1),
      agent: agent.name,
      model: agent.model,
      action: type,
      args: action,
      ok: result.ok !== false,
      result: {
        ok: result.ok !== false,
        summary: result.summary ?? '',
        error: result.error ?? null,
        exit_code: result.exitCode ?? null,
        timed_out: result.timedOut ?? null,
        path: result.path ?? result.letterPath ?? null,
        bytes: result.bytes ?? null,
        appended: result.appended ?? null,
        to: result.to ?? null,
        security: result.security ?? false,
        output_preview: clip(result.output ?? result.content ?? '', 800) || null,
      },
      usage: usageEvent,
      cost_usd: round8(usageAcc.costUsd),
      latency_ms: Date.now() - started,
      attempts: callCount,
      parse_retry: parseRetried,
      world: { used_bytes: worldNow.usedBytes, remaining_bytes: worldNow.remainingBytes, limit_bytes: worldNow.limitBytes },
      budget: {
        agent_tokens_used: agent.totalTokens,
        agent_tokens_limit: agent.tokenBudget,
        run_cost_usd: round8(ctx.runCostUsd),
        run_budget_usd: this.budgetUsd,
      },
    };
    this.logger.action({ event, action, result, assistantRaw: first.content });

    if (ctx.runCostUsd >= this.budgetUsd) {
      ctx.budgetExhausted = true;
      ctx.stopped = true;
      ctx.stopReason = 'budget_exhausted';
      this.logger.event({ type: 'budget_exhausted', tick, agent: agent.name, run_cost_usd: round8(ctx.runCostUsd), budget_usd: this.budgetUsd });
      this.logger.note(`> [tick ${tick}] 预算触顶（$${round8(ctx.runCostUsd)} ≥ $${this.budgetUsd}），提前结束。\n`);
      return { stop: true };
    }
    return {};
  }

  async run({ ticks = 3, intervalMs = 0, budgetUsd = this.budgetUsd } = {}) {
    this.budgetUsd = budgetUsd;
    const startedAt = new Date();
    this._initMessages();

    const ctx = {
      seq: 0,
      runCostUsd: 0,
      calls: 0,
      invalidActions: 0,
      securityRejections: 0,
      actionEvents: 0,
      sayCount: 0,
      writeBytes: 0,
      shellCount: 0,
      waitEvents: 0,
      quietTicks: 0,
      consecutiveQuietTicks: 0,
      collectiveStall: false,
      stallTicks: [],
      lastTickSummaries: [],
      stopReason: null,
      compressions: 0,
      ticksCompleted: 0,
      budgetExhausted: false,
      softBudgetHit: false,
      durationLimitHit: false,
      stopped: false,
      fatalError: null,
    };

    this.logger.event({
      type: 'run_start',
      mode: this.dry ? 'dry' : 'live',
      ticks,
      interval_ms: intervalMs,
      budget_usd: budgetUsd,
      soft_budget_usd: round8(budgetUsd * this.softBudgetRatio),
      context_token_budget: this.contextTokenBudget,
      agents: this.agents.map((a) => ({ name: a.name, model: a.model, token_budget: a.tokenBudget })),
      limits: this.world.usage(),
    });

    for (let tick = 1; tick <= ticks; tick += 1) {
      if (ctx.stopped) break;
      // 时间上限（含集成/交付的墙钟预算）：到点就在 tick 边界优雅收尾，避免卡死
      if (this.maxDurationMs > 0 && Date.now() - startedAt.getTime() >= this.maxDurationMs) {
        ctx.durationLimitHit = true;
        ctx.stopped = true;
        ctx.stopReason = 'duration_limit';
        this.logger.event({
          type: 'duration_limit_stop',
          tick,
          elapsed_ms: Date.now() - startedAt.getTime(),
          max_duration_ms: this.maxDurationMs,
          ticks_completed: tick - 1,
        });
        this.logger.note(`> [tick ${tick}] 到达墙钟时间上限（${Math.round(this.maxDurationMs / 1000)}s），提前结束。\n`);
        console.log(`[duration] 时间上限触发，停在 tick ${tick - 1}（${Math.round((Date.now() - startedAt.getTime()) / 1000)}s）`);
        break;
      }
      // 预算软上限（80%）：到了就优雅收尾，保证不超支（100% 处另有硬保护）
      const softLimit = this.budgetUsd * this.softBudgetRatio;
      if (this.softBudgetRatio > 0 && ctx.runCostUsd >= softLimit) {
        ctx.softBudgetHit = true;
        ctx.stopped = true;
        ctx.stopReason = 'soft_budget';
        this.logger.event({
          type: 'budget_soft_stop',
          tick,
          run_cost_usd: round8(ctx.runCostUsd),
          budget_usd: this.budgetUsd,
          soft_limit_usd: round8(softLimit),
          ticks_completed: tick - 1,
        });
        this.logger.note(
          `> [tick ${tick}] 预算到达软上限（$${round8(ctx.runCostUsd)} ≥ $${round8(softLimit)}，总预算 $${this.budgetUsd}），提前结束以免超支。\n`,
        );
        console.log(`[budget] 软上限触发：$${round8(ctx.runCostUsd)} / $${this.budgetUsd}，停在 tick ${tick - 1}`);
        break;
      }
      const orderAgents = this._shuffle(this.agents);
      const order = orderAgents.map((a) => a.name);
      ctx.tickActions = [];
      this.logger.event({ type: 'tick_start', tick, order });
      this.logger.note(`## Tick ${tick}\n\n行动顺序：${order.join(' → ')}\n`);
      for (const agent of orderAgents) {
        if (ctx.stopped) break;
        await this._takeTurn(agent, tick, ctx);
      }
      if (ctx.stopped) break;
      ctx.ticksCompleted = tick;
      this.world.setTime(tick, ticks, this.world.usage());
      this.logger.event({
        type: 'tick_end',
        tick,
        world: this.world.usage(),
        run_cost_usd: round8(ctx.runCostUsd),
        elapsed_ms: Date.now() - startedAt.getTime(),
      });

      // ---- 每 tick 有效动作统计 + 集体停摆检测 ----
      const tickActions = ctx.tickActions || [];
      const activeActions = tickActions.filter((a) => a.action !== 'wait' && a.action !== 'invalid').length;
      const waits = tickActions.filter((a) => a.action === 'wait');
      const autoWaits = waits.filter((a) => a.auto);
      const quiet = tickActions.length > 0 && activeActions === 0;
      this.logger.event({
        type: 'tick_stats',
        tick,
        active_actions: activeActions,
        wait_actions: waits.length,
        auto_wait_actions: autoWaits.length,
        invalid_actions: tickActions.filter((a) => a.action === 'invalid').length,
        quiet_tick: quiet,
      });
      if (quiet) {
        ctx.quietTicks += 1;
        ctx.consecutiveQuietTicks += 1;
        const summaryEntry = {
          tick,
          agents: tickActions.map((a) => ({ agent: a.agent, action: a.action, auto: !!a.auto, tokens: a.tokens ?? 0 })),
        };
        ctx.lastTickSummaries.push(summaryEntry);
        while (ctx.lastTickSummaries.length > 3) ctx.lastTickSummaries.shift();
        this.logger.event({
          type: 'quiet_tick',
          tick,
          consecutive: ctx.consecutiveQuietTicks,
          wait_agents: waits.filter((a) => !a.auto).map((a) => a.agent),
          auto_wait_agents: autoWaits.map((a) => a.agent),
          tokens: Object.fromEntries(this.agents.map((a) => [a.name, a.totalTokens])),
        });
        this.logger.note(`> [tick ${tick}] quiet_tick：本回合无有效动作（wait ${waits.length}，其中自动 wait ${autoWaits.length}）。\n`);
        if (ctx.consecutiveQuietTicks >= 3) {
          ctx.collectiveStall = true;
          ctx.stopped = true;
          ctx.stopReason = 'collective_stall';
          ctx.stallTicks = ctx.lastTickSummaries.map((s) => s.tick);
          const agents = this.agents.map((agent) => {
            const lastActions = ctx.lastTickSummaries.map((s) => {
              const hit = s.agents.find((x) => x.agent === agent.name);
              if (!hit) return 'missing';
              if (hit.action === 'wait' && hit.auto) return 'auto-wait';
              return hit.action;
            });
            return {
              name: agent.name,
              model: agent.model,
              last_actions: lastActions,
              wait_all_3: lastActions.every((x) => x === 'wait' || x === 'auto-wait'),
              total_tokens: agent.totalTokens,
              token_budget: agent.tokenBudget,
            };
          });
          this.logger.event({
            type: 'collective_stall',
            tick,
            stall_ticks: ctx.stallTicks,
            consecutive_quiet_ticks: ctx.consecutiveQuietTicks,
            active_actions_per_tick: ctx.lastTickSummaries.map(() => 0),
            agents,
            run_cost_usd: round8(ctx.runCostUsd),
            note: '连续 3 个 tick 全体住户都没有有效动作（全部 wait / auto-wait / 解析失败），按集体停摆优雅停止。',
          });
          this.logger.note(
            `> [tick ${tick}] 连续 ${ctx.consecutiveQuietTicks} 个 tick 全员无有效动作（集体停摆），优雅停止（stop_reason=collective_stall）。\n`,
          );
          console.log(
            `[stall] 连续 ${ctx.consecutiveQuietTicks} 个 tick 无有效动作（tick ${ctx.stallTicks.join('-')}），集体停摆，停在 tick ${tick}`,
          );
        }
      } else {
        ctx.consecutiveQuietTicks = 0;
        ctx.lastTickSummaries = [];
      }

      // ---- 可选：容器网络/世界监控 ----
      if (this.monitor) {
        try {
          await this.monitor.sample(tick, ctx);
        } catch (err) {
          this.logger.event({ type: 'monitor_error', tick, error: String(err?.message || err) });
        }
      }

      if (ctx.stopped) break;
      if (this.progressEvery > 0 && (tick % this.progressEvery === 0 || tick === ticks)) {
        const elapsed = (Date.now() - startedAt.getTime()) / 1000;
        const worldNow = this.world.usage();
        const pct = ((ctx.runCostUsd / this.budgetUsd) * 100).toFixed(1);
        const tokenSum = this.agents.reduce((n, a) => n + a.totalTokens, 0);
        console.log(
          `[progress] tick ${tick}/${ticks} · 用时 ${elapsed.toFixed(0)}s · 累计 $${round8(ctx.runCostUsd)}（预算 ${pct}%）` +
            ` · 模型调用 ${ctx.calls} · tokens ${tokenSum}` +
            ` · 世界 ${(worldNow.usedBytes / 1024).toFixed(1)}KB/${(worldNow.limitBytes / 1024 / 1024).toFixed(0)}MB` +
            ` · 动作 ${ctx.actionEvents}（无效 ${ctx.invalidActions}）`,
        );
      }
      if (intervalMs > 0 && tick < ticks) await sleep(intervalMs);
    }

    const finishedAt = new Date();
    const summary = this._summary({ ticks, ctx, startedAt, finishedAt });
    this.logger.event({ type: 'run_end', ...summary });
    this.logger.finalize(summary);
    return summary;
  }

  _summary({ ticks, ctx, startedAt, finishedAt }) {
    return {
      mode: this.dry ? 'dry' : 'live',
      dry: this.dry,
      runDir: this.logger.runDir,
      worldRoot: this.world.root,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      elapsedMs: finishedAt.getTime() - startedAt.getTime(),
      ticksPlanned: ticks,
      ticksCompleted: ctx.ticksCompleted,
      stoppedEarly: ctx.ticksCompleted < ticks,
      budgetUsd: this.budgetUsd,
      totalCostUsd: round8(ctx.runCostUsd),
      budgetExhausted: ctx.budgetExhausted,
      softBudgetHit: ctx.softBudgetHit,
      durationLimitHit: ctx.durationLimitHit,
      fatalError: ctx.fatalError ? String(ctx.fatalError.message || ctx.fatalError) : null,
      totals: {
        modelCalls: ctx.calls,
        actionEvents: ctx.actionEvents,
        invalidActions: ctx.invalidActions,
        securityRejections: ctx.securityRejections,
        sayLetters: ctx.sayCount,
        bytesWritten: ctx.writeBytes,
        shellCommands: ctx.shellCount,
        compressions: this.agents.reduce((n, a) => n + a.compressionCount, 0),
      },
      agents: this.agents.map((a) => ({
        name: a.name,
        model: a.model,
        calls: a.calls,
        promptTokens: a.promptTokens,
        completionTokens: a.completionTokens,
        totalTokens: a.totalTokens,
        tokenBudget: a.tokenBudget,
        costUsd: round8(a.costUsd),
        actionCounts: a.actionCounts,
        contextMessages: a.messages.length,
        compressions: a.compressionCount,
      })),
      world: this.world.usage(),
    };
  }
}

export default { Scheduler, AgentState };
