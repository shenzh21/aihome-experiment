#!/usr/bin/env node
// probe-models.mjs —— 干跑前探测模型是否可用（每个模型一次极小调用，花费可忽略）
// 用法：node probe-models.mjs mimo-v2.6-flash deepseek-v4.1-flash ...
// 输出：每行一个模型的 可用/不可用 + HTTP 状态 + 一句话原因；全部可用时 exit 0。
//
// 存在的意义：长跑里一个 404/400 会让 scheduler 判成 fatal 并提前结束整场 run，
// 所以必须先把不可用的模型换掉。

import { Gateway, GatewayError } from './gateway.mjs';

const models = process.argv.slice(2);
if (!models.length) {
  console.error('用法：node probe-models.mjs <model> [model...]');
  process.exit(2);
}

const gateway = new Gateway({ logger: null });
gateway.loadApiKey();

async function probe(model) {
  const started = Date.now();
  try {
    const res = await gateway.chat({
      model,
      messages: [
        { role: 'system', content: '只回答一个字。' },
        { role: 'user', content: '说「好」' },
      ],
      temperature: 0,
      maxTokens: 32,
      sessionId: 'probe-' + model,
    });
    return {
      model,
      ok: true,
      status: 200,
      latencyMs: Date.now() - started,
      tokens: res.usage.totalTokens,
      costUsd: res.usage.costUsd,
      sample: (res.content || '').replace(/\s+/g, ' ').slice(0, 40),
    };
  } catch (err) {
    return {
      model,
      ok: false,
      status: err instanceof GatewayError ? err.status : null,
      latencyMs: Date.now() - started,
      error: String(err.message || err).slice(0, 200),
    };
  }
}

const results = [];
for (const m of models) {
  // 顺序探测，避免并发时网关偶发 429 混淆结论
  const r = await probe(m);
  results.push(r);
  console.log(
    r.ok
      ? `[可用] ${r.model}  ${r.latencyMs}ms  ${r.tokens}tok  $${r.costUsd}  "样本:${r.sample}"`
      : `[不可用] ${r.model}  HTTP ${r.status}  ${r.error}`,
  );
}

const bad = results.filter((r) => !r.ok);
if (bad.length) {
  console.log(`\n不可用：${bad.map((b) => b.model).join('、')}`);
  process.exitCode = 1;
} else {
  console.log('\n全部可用');
}
