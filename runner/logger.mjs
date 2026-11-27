// logger.mjs —— 旁观与回放：events.jsonl（机器可读）+ transcript.md（人类可读）+ summary.json

import fs from 'node:fs';
import path from 'node:path';

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

/** 本地时间戳：20261126-172615 */
export function localStamp(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export function truncate(text, maxChars, suffix = '…') {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + suffix + `（截断，原 ${s.length} 字符）`;
}

function oneLine(text, maxChars = 400) {
  const s = String(text ?? '').replace(/\r?\n/g, ' ⏎ ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length <= maxChars ? s : `${s.slice(0, maxChars)}…`;
}

function fmtUsd(n) {
  return `$${Number(n || 0).toFixed(6)}`;
}

export class RunLogger {
  constructor({ outRoot, dry = false, quiet = false }) {
    this.outRoot = path.resolve(outRoot);
    fs.mkdirSync(this.outRoot, { recursive: true });
    const base = `run-${localStamp(new Date())}`;
    let dir = path.join(this.outRoot, base);
    let i = 0;
    while (fs.existsSync(dir)) {
      i += 1;
      dir = path.join(this.outRoot, `${base}-${i}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    this.runDir = dir;
    this.eventsPath = path.join(dir, 'events.jsonl');
    this.transcriptPath = path.join(dir, 'transcript.md');
    this.dry = dry;
    this.quiet = quiet;
    this.eventCount = 0;
    this.startedAt = new Date();
    fs.writeFileSync(this.eventsPath, '', 'utf8');
  }

  writeJSON(name, obj) {
    const file = path.join(this.runDir, name);
    fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    return file;
  }

  /** transcript.md 头部 */
  header(lines) {
    const md = [`# AI 之家 · run ${path.basename(this.runDir)}`, '', ...lines, ''].join('\n') + '\n';
    fs.writeFileSync(this.transcriptPath, md, 'utf8');
  }

  event(obj) {
    const record = { ts: new Date().toISOString(), ...obj };
    fs.appendFileSync(this.eventsPath, `${JSON.stringify(record)}\n`, 'utf8');
    this.eventCount += 1;
    return record;
  }

  /** 一条动作事件：同时写 events.jsonl、transcript.md、控制台。 */
  action({ event, action = null, result = null, assistantRaw = null }) {
    const record = this.event({ type: 'action', ...event });
    const argsText = action ? JSON.stringify(action) : '';
    const okMark = event.ok === false ? '✗ 失败' : '✓';
    const lines = [
      `### tick ${event.tick} · [${event.seq}] ${event.agent}（${event.model}）· ${event.action} ${okMark}`,
      '',
      `- 参数：\`${oneLine(argsText, 500).replace(/`/g, "'")}\``,
      `- 结果：${oneLine(result?.summary ?? '', 700)}`,
      ...(result?.output || result?.content
        ? [`- 输出预览：\`${oneLine(result.output ?? result.content, 500).replace(/`/g, "'")}\``]
        : []),
      `- 用量：${
        event.usage
          ? `${event.usage.prompt_tokens}+${event.usage.completion_tokens}=${event.usage.total_tokens} tokens`
          : '无模型调用'
      } · ${fmtUsd(event.cost_usd)} · ${event.latency_ms}ms · 房间剩余 ${event.world?.remaining_bytes ?? '?'} 字节`,
      '',
    ];
    fs.appendFileSync(this.transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    this.live(
      `[tick ${event.tick}] ${String(event.seq).padStart(2)}. ${event.agent} · ${event.action} · ` +
        `${event.ok === false ? '✗' : '✓'} · ${fmtUsd(event.cost_usd)} · ${event.latency_ms}ms · 剩余 ${
          event.world ? Math.round(event.world.remaining_bytes / 1024 / 1024) : '?'
        }MB`,
    );
    if (assistantRaw && event.ok === false && event.action === 'invalid') {
      fs.appendFileSync(
        this.transcriptPath,
        `> 原始输出：\`${oneLine(assistantRaw, 500).replace(/`/g, "'")}\`\n\n`,
        'utf8',
      );
    }
    return record;
  }

  note(md) {
    fs.appendFileSync(this.transcriptPath, `${md}\n`, 'utf8');
  }

  live(line) {
    if (!this.quiet) console.log(line);
  }

  finalize(summary) {
    this.writeJSON('summary.json', summary);
    const md =
      [
        '---',
        '',
        '## 总结',
        '',
        `- 模式：${summary.mode}`,
        `- 计划 tick：${summary.ticksPlanned}，完成 tick：${summary.ticksCompleted}`,
        `- 模型调用：${summary.totals.modelCalls} 次（无效动作 ${summary.totals.invalidActions} 次，安全拒绝 ${summary.totals.securityRejections} 次）`,
        `- 总成本：${fmtUsd(summary.totalCostUsd)}（预算 ${fmtUsd(summary.budgetUsd)}${summary.budgetExhausted ? '，已触顶' : ''}）`,
        `- 世界占用：${summary.world.usedBytes} / ${summary.world.limitBytes} 字节`,
        `- 耗时：${(summary.elapsedMs / 1000).toFixed(1)}s`,
        '',
        '| 住户 | 模型 | 调用 | 输入+输出 tokens | 成本 |',
        '| --- | --- | --- | --- | --- |',
        ...summary.agents.map(
          (a) => `| ${a.name} | ${a.model} | ${a.calls} | ${a.promptTokens}+${a.completionTokens} | ${fmtUsd(a.costUsd)} |`,
        ),
        '',
      ].join('\n');
    this.note(md);
    this.live('');
    this.live(`[run] 目录：${this.runDir}`);
    this.live(`[run] 总成本 ${fmtUsd(summary.totalCostUsd)}，完成 ${summary.ticksCompleted}/${summary.ticksPlanned} tick，世界占用 ${summary.world.usedBytes} 字节`);
    return summary;
  }
}

export default { RunLogger, localStamp, truncate };
