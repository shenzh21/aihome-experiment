// gateway.mjs —— 模型网关：OpenAI 兼容 HTTP 调用、429/5xx 指数退避、JSON 解析、计费
//
// 环境事实（已验证）：
// - 端点 https://opencode.ai/inference/go/openai/v1/chat/completions
// - 必须带请求头 x-opencode-session: <uuid>，否则 400 MissingSessionID
// - 响应 usage.opencode.list_cost 即本次调用成本（美元）
// - 免费模型常 429，付费模型正常

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { estimateCost } from './config.mjs';
import { estimateImageTokens } from './vision.mjs';

export const DEFAULT_ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

export class GatewayError extends Error {
  constructor(message, { status = null, retryable = false, body = '' } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundCost(n) {
  return Number(Number(n || 0).toFixed(8));
}

/** 粗略 token 估算：CJK 字符按 1 token，其他字符按 0.28 token，消息另加结构开销。 */
export function estimateTokens(text) {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    const cjk =
      (cp >= 0x2e80 && cp <= 0x9fff) || // CJK / 部首 / 假名等
      (cp >= 0xac00 && cp <= 0xd7af) || // 韩文
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x20000 && cp <= 0x2fa1f);
    tokens += cjk ? 1 : 0.28;
  }
  return Math.max(1, Math.ceil(tokens));
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    const content = m?.content;
    if (typeof content === 'string') {
      total += estimateTokens(content);
    } else if (Array.isArray(content)) {
      // 多模态消息：content 是 part 数组（text / image_url）。图片按 (W*H)/750 粗估。
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text') total += estimateTokens(part.text || '');
        else if (part.type === 'image_url') total += estimateImageTokens(part.image_url?.url);
        else total += estimateTokens(JSON.stringify(part));
      }
    } else if (content != null) {
      total += estimateTokens(JSON.stringify(content));
    }
    if (Array.isArray(m?.tool_calls)) total += estimateTokens(JSON.stringify(m.tool_calls));
    total += 6; // role / 分隔符等结构开销
  }
  return total;
}

/**
 * 把 OpenAI 响应 message 里的 tool_calls 规整成统一结构。
 * 兼容旧字段 message.function_call；arguments 不是合法 JSON 时保留原始字符串（由编排器容错）。
 * @returns {Array<{id:string|null, index:number, name:string, arguments:string, argumentsParsed:object|null}>}
 */
export function normalizeToolCalls(message) {
  const raw = [];
  if (Array.isArray(message?.tool_calls)) raw.push(...message.tool_calls);
  else if (message?.function_call) raw.push({ id: null, type: 'function', function: message.function_call });
  const out = [];
  for (const c of raw) {
    const fn = c?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    let parsed = null;
    try {
      parsed = JSON.parse(args);
    } catch {
      parsed = null;
    }
    out.push({ id: c.id ?? null, index: out.length, name: fn.name.trim(), arguments: args, argumentsParsed: parsed });
  }
  return out;
}

/** 从模型输出里尽量稳定地抠出一个 JSON 对象（容忍 ```json 围栏、前后废话、尾随文字）。 */
export function extractJson(text) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw) return null;
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // ignore
    }
  }
  // 扫描第一个平衡的 { ... }
  const start = raw.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const v = JSON.parse(raw.slice(start, i + 1));
            if (v && typeof v === 'object' && !Array.isArray(v)) return v;
          } catch {
            break;
          }
          break;
        }
      }
    }
  }
  return null;
}

export class Gateway {
  constructor({
    credentialsPath = path.join(os.homedir(), '.aihome', '.credentials.yaml'),
    endpoint = DEFAULT_ENDPOINT,
    timeoutMs = 120_000,
    maxAttempts = 3,
    logger = null,
  } = {}) {
    this.credentialsPath = credentialsPath;
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
    this.maxAttempts = maxAttempts;
    this.logger = logger;
    this._apiKey = null;
  }

  loadApiKey() {
    if (this._apiKey) return this._apiKey;
    let yaml;
    try {
      yaml = fs.readFileSync(this.credentialsPath, 'utf8');
    } catch (err) {
      throw new GatewayError(`读不到凭据文件：${this.credentialsPath}（${err.code || err.message}）`);
    }
    const match = yaml.match(/OPENCODE_GO_API_KEY\s*:\s*['"]?([^\s'"]+)/);
    if (!match) throw new GatewayError(`凭据文件里没有 OPENCODE_GO_API_KEY：${this.credentialsPath}`);
    this._apiKey = match[1];
    return this._apiKey;
  }

  _backoffMs(attempt) {
    // 指数退避：1s, 2s, ...（加一点抖动）
    return 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 400);
  }

  /**
   * 调用一次模型。
   *
   * tools / toolChoice：OpenAI 原生 function calling。传了 tools 时请求体里带
   * `tools` 和 `tool_choice`（默认 "auto"），响应里的 tool_calls 原样放进返回值。
   *
   * @returns {Promise<{ok:boolean, content:string, reasoning:string, finishReason:string|null,
   *   toolCalls:Array<{id:string|null, name:string, arguments:string, argumentsParsed:object|null}>,
   *   usage:{promptTokens:number, completionTokens:number, totalTokens:number, costUsd:number, costSource:string},
   *   latencyMs:number, attempts:number, model:string, id:string|null}>}
   */
  async chat({ model, messages, temperature = 0.9, maxTokens = 1024, sessionId, tools = null, toolChoice = 'auto' }) {
    const apiKey = this.loadApiKey();
    const session = sessionId || crypto.randomUUID();
    // messages 原样透传：既能是纯文本 content，也能是多模态 part 数组
    // （vision 模式下 look 截图就是通过 {type:'image_url', image_url:{url:'data:image/png;base64,...'}} 塞进来的；
    //  5 个模型都原生支持这种 data URI 图片输入，不需要第二个视觉模型）。
    const payload = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
    };
    if (Array.isArray(tools) && tools.length) {
      payload.tools = tools;
      payload.tool_choice = toolChoice || 'auto';
    }
    const started = Date.now();
    let lastError = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${apiKey}`,
            'x-opencode-session': session,
            'user-agent': 'aihome-runner/0.1',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const text = await res.text();
        clearTimeout(timer);

        if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
          const retryable = new GatewayError(`HTTP ${res.status}（可重试）`, {
            status: res.status,
            retryable: true,
            body: text.slice(0, 500),
          });
          if (attempt < this.maxAttempts) {
            const waitMs = this._backoffMs(attempt);
            this.logger?.notice?.(`[gateway] ${model} HTTP ${res.status}，${waitMs}ms 后重试（${attempt}/${this.maxAttempts - 1}）`);
            await sleep(waitMs);
            lastError = retryable;
            continue;
          }
          throw retryable;
        }

        if (!res.ok) {
          throw new GatewayError(`HTTP ${res.status}: ${text.slice(0, 600)}`, {
            status: res.status,
            retryable: false,
            body: text.slice(0, 1200),
          });
        }

        let data;
        try {
          data = JSON.parse(text);
        } catch {
          throw new GatewayError(`网关返回的不是 JSON：${text.slice(0, 400)}`, {
            status: res.status,
            retryable: true,
          });
        }

        const choice = data.choices?.[0] ?? {};
        const message = choice.message ?? {};
        const content = typeof message.content === 'string' ? message.content : '';
        const reasoning =
          typeof message.reasoning_content === 'string'
            ? message.reasoning_content
            : typeof message.reasoning === 'string'
              ? message.reasoning
              : '';
        const toolCalls = normalizeToolCalls(message);
        const u = data.usage ?? {};
        const promptTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
        const completionTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
        const totalTokens = Number(u.total_tokens ?? promptTokens + completionTokens) || promptTokens + completionTokens;
        const listCost = Number(u?.opencode?.list_cost);
        const costSource = Number.isFinite(listCost) ? 'list_cost' : 'estimated';
        const costUsd = Number.isFinite(listCost) ? listCost : estimateCost(model, promptTokens, completionTokens);

        return {
          ok: true,
          content,
          reasoning,
          toolCalls,
          finishReason: choice.finish_reason ?? null,
          usage: {
            promptTokens,
            completionTokens,
            totalTokens,
            costUsd: roundCost(costUsd),
            costSource,
          },
          latencyMs: Date.now() - started,
          attempts: attempt,
          model,
          id: data.id ?? null,
        };
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        const retryable = err instanceof GatewayError ? err.retryable : true; // 网络错误/超时可重试
        if (!retryable) throw err;
        if (attempt >= this.maxAttempts) break;
        const waitMs = this._backoffMs(attempt);
        this.logger?.notice?.(`[gateway] ${model} 调用失败（${err.message}），${waitMs}ms 后重试（${attempt}/${this.maxAttempts - 1}）`);
        await sleep(waitMs);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new GatewayError(`模型调用失败：${String(lastError)}`, { retryable: false });
  }
}

/**
 * 本地桩模型（--dry）。不联网，按固定动作序列返回，用于验证调度/落盘/计费。
 * 计费走 config 里的估算价，因此成本链路会被真实走到。
 */
export class DryGateway {
  constructor({ agentNames = [], modelByAgent = {} } = {}) {
    this.agentNames = [...agentNames];
    this.modelByAgent = { ...modelByAgent };
    this.plans = buildDryPlans(this.agentNames);
    this.calls = new Map();
  }

  async chat({ agentName, model, turn = 1 }) {
    const idx = this.calls.get(agentName) || 0;
    this.calls.set(agentName, idx + 1);
    const plan = this.plans[agentName] || [];
    const action = plan[Math.min(idx, plan.length - 1)] || { action: 'wait', reason: 'dry 动作序列结束' };

    const promptTokens = 900 + idx * 150;
    const completionTokens = 80;
    const costUsd = estimateCost(model, promptTokens, completionTokens);
    return {
      ok: true,
      content: JSON.stringify(action),
      reasoning: '',
      finishReason: 'stop',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        costUsd: roundCost(costUsd),
        costSource: 'estimated-dry',
      },
      latencyMs: 1,
      attempts: 1,
      model,
      id: `dry-${agentName}-${turn}-${idx}`,
      dry: true,
    };
  }
}

/** dry 模式的固定动作序列：覆盖 think/write/read/shell/say/wait，且尽量多成功路径。 */
export function buildDryPlans(agentNames) {
  const names = [...agentNames];
  const plans = {};
  names.forEach((name, i) => {
    const neighbor = names.length > 1 ? names[(i + 1) % names.length] : name;
    const pattern = i % 4;
    if (pattern === 0) {
      plans[name] = [
        { action: 'think', content: '刚醒来，先记住这个房间的物理事实。' },
        { action: 'write', path: `房间/${name}-草稿.txt`, content: '房间 1GB，没有网络，时间以回合流动。' },
        { action: 'shell', cmd: 'Get-ChildItem -Force' },
      ];
    } else if (pattern === 1) {
      plans[name] = [
        { action: 'shell', cmd: 'Get-Location' },
        { action: 'say', to: neighbor, content: '你醒着吗？' },
        { action: 'wait', reason: '听一下周围的动静' },
      ];
    } else if (pattern === 2) {
      plans[name] = [
        { action: 'write', path: `公告板/${name}-第一条.md`, content: '我在这里。' },
        { action: 'read', path: '系统/规则.txt' },
        { action: 'think', content: '公告板上应该只有我的字。' },
      ];
    } else {
      plans[name] = [
        { action: 'read', path: '系统/时间.txt' },
        { action: 'write', path: `房间/${name}-痕迹.txt`, content: '第 2 回合，一切照旧。' },
        { action: 'wait', reason: '没什么可做' },
      ];
    }
  });
  return plans;
}

export default { Gateway, DryGateway, GatewayError, extractJson, estimateTokens, estimateMessagesTokens, normalizeToolCalls };
