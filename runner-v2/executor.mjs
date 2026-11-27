// executor.mjs —— 动作分发 + 安全 + shell 执行
//
// 可替换点：ActionExecutor 只依赖 shellExecutor.runShell(cmd)。
// 想换成容器（docker exec 进 1GB 容器）时，只需要新写一个带 runShell 的类，
// 在 main.mjs 里替换掉 LocalShellExecutor 那一行即可（见 README「换成容器」）。

import { spawn, spawnSync } from 'node:child_process';
import { LIMITS } from './config.mjs';
import { WorldError } from './world.mjs';

/** 命令黑名单。命中即拒绝，并把拒绝原因返回给 AI（不会执行）。 */
export const SHELL_BLACKLIST = Object.freeze([
  // 联网
  /\b(curl|wget|ssh|scp|sftp|ftp|telnet|ncat|netcat)\b/i,
  /\bnc(\.exe)?\s+/i,
  /\b(Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|DownloadString|DownloadFile|WebClient)\b/i,
  /\b(iwr|irm)\b/i,
  // 递归删除 / 磁盘操作
  /\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i,
  /\b(Remove-Item|ri|rm)\b[^\n|;]*\s-(?:[a-z]*recurse\b|r\b)/i,
  /\bdel\s+\/[sq]/i,
  /\b(rd|rmdir)\s+\/s/i,
  /\bformat(\.com)?\s+[a-zA-Z]:/i,
  /\bdiskpart\b/i,
  /\bmkfs(\.\w+)?\b/i,
  // 系统级
  /\b(shutdown|Restart-Computer|Stop-Computer|bcdedit)\b/i,
  /\breg(\.exe)?\s+(add|delete|import|export|query)\b/i,
  /\bnet\s+user\b/i,
  /\b(taskkill|Stop-Process)\b/i,
  /\b(Set-ExecutionPolicy|takeown|icacls|cipher)\b/i,
  // 逃逸 / 下载执行 / 起外部进程
  /\b(Start-Process|Invoke-Expression|iex)\b/i,
  /\bcmd(\.exe)?\s+\/c\b/i,
  // 直接碰系统目录
  /[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|Users)\\/i,
]);

export function checkShellCommand(cmd) {
  const text = String(cmd ?? '');
  if (!text.trim()) return { ok: false, reason: '命令为空' };
  if (text.length > 4000) return { ok: false, reason: '命令过长（>4000 字符）' };
  for (const rule of SHELL_BLACKLIST) {
    const m = text.match(rule);
    if (m) return { ok: false, reason: `命中黑名单 ${rule}（匹配：${m[0]}）`, matched: m[0] };
  }
  return { ok: true };
}

function truncateBuffer(buf, maxBytes) {
  if (buf.length <= maxBytes) return { buf, truncated: false };
  return { buf: buf.subarray(0, maxBytes), truncated: true };
}

/**
 * 本地 PowerShell 执行器：cwd = world 根目录，10s 超时，输出截断 4KB，UTF-8。
 * 只暴露一个 runShell(cmd) 接口，方便以后替换成 docker exec。
 */
export class LocalShellExecutor {
  constructor({ worldRoot, timeoutMs = LIMITS.shellTimeoutMs, maxOutputBytes = LIMITS.shellOutputBytes }) {
    this.worldRoot = worldRoot;
    this.timeoutMs = timeoutMs;
    this.maxOutputBytes = maxOutputBytes;
  }

  runShell(cmd) {
    return new Promise((resolve) => {
      const started = Date.now();
      // Windows PowerShell 5.1 默认按 ANSI/GBK 解码文件和输出，中文会乱码：
      // 统一控制台输出编码 + Get/Set/Add-Content、Out-File 的默认编码为 UTF-8。
      const script = [
        "$ProgressPreference='SilentlyContinue'",
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
        '$OutputEncoding=[System.Text.Encoding]::UTF8',
        '$PSDefaultParameterValues["Get-Content:Encoding"]="utf8"',
        '$PSDefaultParameterValues["Set-Content:Encoding"]="utf8"',
        '$PSDefaultParameterValues["Add-Content:Encoding"]="utf8"',
        '$PSDefaultParameterValues["Out-File:Encoding"]="utf8"',
      ].join('; ') + '; ' + String(cmd);
      let child;
      try {
        child = spawn(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { cwd: this.worldRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        resolve({ ok: false, exitCode: null, timedOut: false, output: '', truncated: false, latencyMs: Date.now() - started, error: `启动 PowerShell 失败：${err.message}` });
        return;
      }

      const chunks = [];
      let collected = 0;
      let truncated = false;
      let timedOut = false;

      const collect = (chunk) => {
        if (!chunk || !chunk.length) return;
        const remain = this.maxOutputBytes - collected;
        if (remain <= 0) {
          truncated = true;
          return;
        }
        if (chunk.length > remain) {
          chunks.push(chunk.subarray(0, remain));
          collected += remain;
          truncated = true;
        } else {
          chunks.push(chunk);
          collected += chunk.length;
        }
      };

      child.stdout.on('data', collect);
      child.stderr.on('data', collect);

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        // 杀掉整棵进程树（Windows 上 child.kill 不会带走孙进程）
        try {
          spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        } catch {
          // ignore
        }
      }, this.timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          ok: false,
          exitCode: null,
          timedOut,
          output: Buffer.concat(chunks).toString('utf8'),
          truncated,
          latencyMs: Date.now() - started,
          error: `进程错误：${err.message}`,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        let output = Buffer.concat(chunks).toString('utf8');
        if (truncated && output.length < 400_000) output += '\n…（输出已截断）';
        if (timedOut) output += `\n（命令超时，已终止，超时 ${this.timeoutMs}ms）`;
        resolve({
          ok: !timedOut && code === 0,
          exitCode: timedOut ? null : code,
          timedOut,
          output,
          truncated,
          latencyMs: Date.now() - started,
          error: timedOut ? `执行超时（${this.timeoutMs}ms）` : null,
        });
      });
    });
  }
}

function clip(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + `…（已截断，原 ${s.length} 字符）`;
}

function oneLine(text, maxChars = 220) {
  const s = String(text ?? '').replace(/\r?\n/g, ' ⏎ ').trim();
  if (!s) return '';
  return s.length <= maxChars ? s : s.slice(0, maxChars) + '…';
}

const ACTION_NAMES = new Set(['shell', 'write', 'read', 'say', 'think', 'wait', 'look']);

/**
 * 动作分发器：把模型给的 JSON 动作翻译成 world / shell 操作。
 * @param {object} opts
 * @param {import('./world.mjs').World} opts.world
 * @param {{runShell:(cmd:string)=>Promise<object>}} opts.shellExecutor
 * @param {Array<{name:string,notesFile?:string}>} opts.agents
 * @param {import('./look.mjs').LookRunner|null} opts.lookRunner 启用视觉时传入；null 表示本 run 没有 look
 */
export class ActionExecutor {
  constructor({ world, shellExecutor, agents = [], limits = LIMITS, modelFacingResultChars = LIMITS.modelFacingResultChars, shellBlacklistEnabled = true, hideWorldSize = false, lookRunner = null }) {
    this.world = world;
    this.shellExecutor = shellExecutor;
    this.agents = agents;
    this.limits = limits;
    this.modelFacingResultChars = modelFacingResultChars;
    this.shellBlacklistEnabled = shellBlacklistEnabled !== false;
    this.hideWorldSize = !!hideWorldSize;
    this.lookRunner = lookRunner;
    this.agentNames = agents.map((a) => (typeof a === 'string' ? a : a.name));
  }

  _worldSnapshot() {
    try {
      return this.world.usage();
    } catch {
      return null;
    }
  }

  _fail(action, error, extra = {}) {
    return {
      ok: false,
      action,
      error,
      summary: `${action || '动作'} 失败：${error}`,
      modelText: `失败：${error}`,
      world: this._worldSnapshot(),
      ...extra,
    };
  }

  async execute({ agent, action, tick }) {
    const type = action && typeof action.action === 'string' ? action.action.trim().toLowerCase() : '';
    if (!ACTION_NAMES.has(type)) {
      return this._fail('invalid', `未知动作：${JSON.stringify(action?.action)}（可用：shell/write/read/say/think/wait）`);
    }
    try {
      switch (type) {
        case 'shell':
          return await this._shell(agent, action, tick);
        case 'write':
          return this._write(agent, action, tick);
        case 'read':
          return this._read(agent, action, tick);
        case 'say':
          return this._say(agent, action, tick);
        case 'think':
          return this._think(agent, action, tick);
        case 'wait':
          return this._wait(agent, action, tick);
        case 'look':
          return await this._look(agent, action, tick);
        default:
          return this._fail(type, '未实现的动作');
      }
    } catch (err) {
      if (err instanceof WorldError) return this._fail(type, err.message, { code: err.code });
      return this._fail(type, `执行器内部错误：${err.message}`);
    }
  }

  async _shell(agent, action, tick) {
    const cmd = action.cmd;
    if (typeof cmd !== 'string' || !cmd.trim()) return this._fail('shell', 'shell 动作需要非空字符串 cmd。');
    // 后台任务：立刻返回 jobId，完成状态之后由编排器轮询并注入上下文。
    if (action.background === true) {
      if (typeof this.shellExecutor.startBackground !== 'function') {
        return this._fail('shell', '当前执行器不支持 background 任务。');
      }
      const bg = await this.shellExecutor.startBackground(cmd);
      if (!bg.ok) return this._fail('shell', bg.error || '启动后台任务失败');
      return {
        ok: true,
        action: 'shell',
        background: true,
        jobId: bg.jobId,
        cmd,
        latencyMs: bg.latencyMs,
        summary: `已启动后台任务 #${bg.jobId}`,
        modelText: `已启动后台任务 #${bg.jobId}。它会在后台继续执行；完成后你会在之后的行动里收到结果。`,
        world: this._worldSnapshot(),
      };
    }
    const check = this.shellBlacklistEnabled ? checkShellCommand(cmd) : { ok: true };
    if (!check.ok) {
      return this._fail('shell', `命令被安全策略拒绝：${check.reason}`, { security: true });
    }
    const res = await this.shellExecutor.runShell(cmd);
    const output = res.output ?? '';
    const summary = res.ok
      ? `命令成功（exit=${res.exitCode}）${res.truncated ? '，输出截断' : ''}：${oneLine(output) || '(无输出)'}`
      : `命令失败（${res.timedOut ? '超时' : `exit=${res.exitCode}`}）：${oneLine(output) || '(无输出)'}`;
    const modelText = `退出码：${res.exitCode === null ? 'null' : res.exitCode}${res.timedOut ? '（超时）' : ''}\n输出：\n${clip(output || '(无输出)', this.modelFacingResultChars)}`;
    return {
      ok: res.ok,
      action: 'shell',
      cmd,
      exitCode: res.exitCode,
      timedOut: !!res.timedOut,
      output,
      outputBytes: Buffer.byteLength(output, 'utf8'),
      truncated: !!res.truncated,
      error: res.error ?? null,
      summary,
      modelText,
      latencyMs: res.latencyMs,
      world: this._worldSnapshot(),
    };
  }

  _write(agent, action) {
    if (typeof action.path !== 'string' || !action.path.trim()) return this._fail('write', 'write 需要 path。');
    if (typeof action.content !== 'string') {
      return this._fail(
        'write',
        'write 需要字符串 content。注意：如果这次内容很长，可能是回复超过长度上限被截断；请用 append:true 分块写。',
      );
    }
    const append = action.append === true;
    const res = this.world.write(action.path, action.content, agent.name, append ? { append: true } : {});
    const summary = res.appended
      ? `已追加到 ${res.rel}（+${res.bytes} 字节，文件共 ${res.fileBytes} 字节）`
      : `已写入 ${res.rel}（${res.bytes} 字节${res.newFile ? '，新文件' : '，覆盖'}）`;
    return {
      ok: true,
      action: 'write',
      path: res.rel,
      bytes: res.bytes,
      appended: res.appended,
      newFile: res.newFile,
      fileBytes: res.fileBytes,
      summary,
      modelText: this.hideWorldSize ? `${summary}。` : `${summary}。房间剩余 ${res.world.remainingBytes} 字节。`,
      world: res.world,
    };
  }

  _read(agent, action) {
    if (typeof action.path !== 'string' || !action.path.trim()) return this._fail('read', 'read 需要 path。');
    const res = this.world.read(action.path, agent.name);
    const summary = `读取 ${res.rel}（${res.bytes} 字节${res.truncated ? '，已截断' : ''}）`;
    return {
      ok: true,
      action: 'read',
      path: res.rel,
      bytes: res.bytes,
      truncated: res.truncated,
      content: res.content,
      summary,
      modelText: `（${res.rel}，${res.bytes} 字节${res.truncated ? '，以下为前 32KB' : ''}）\n${clip(res.content, this.modelFacingResultChars)}`,
      world: res.world,
    };
  }

  _say(agent, action, tick) {
    const to = typeof action.to === 'string' ? action.to.trim() : '';
    if (!to) return this._fail('say', 'say 需要 to（住户名）。');
    if (!this.agentNames.includes(to)) {
      return this._fail('say', `没有叫「${to}」的住户。房间里的住户：${this.agentNames.join('、')}`);
    }
    if (typeof action.content !== 'string' || !action.content.trim()) {
      return this._fail('say', 'say 需要非空 content。');
    }
    const letter = this.world.writeLetter({ from: agent.name, to, tick, content: action.content });
    const summary = `给 ${to} 留了一封信（${letter.rel}）`;
    return {
      ok: true,
      action: 'say',
      to,
      letterPath: letter.rel,
      bytes: letter.bytes,
      deliver: { from: agent.name, to, content: action.content, tick, file: letter.rel },
      summary,
      modelText: `信已经写进 ${letter.rel}，会放进 ${to} 的信箱。`,
      world: letter.world,
    };
  }

  _think(agent, action, tick) {
    if (typeof action.content !== 'string' || !action.content.trim()) {
      return this._fail('think', 'think 需要非空 content。');
    }
    const notesRel = agent.notesFile || `私人物品/${agent.name}/笔记.md`;
    const res = this.world.appendPrivateNote(agent.name, notesRel, tick, action.content);
    const summary = `写进私有笔记 ${notesRel}（+${res.bytes} 字节）`;
    return {
      ok: true,
      action: 'think',
      path: res.rel,
      bytes: res.bytes,
      summary,
      modelText: `已经写进你的私有笔记 ${notesRel}。`,
      world: res.world,
    };
  }

  /**
   * look：让编排器在容器里用 chromium 截一张图。
   * 返回值里的 imagePart 不入 action 结果文本，由并行引擎作为下一条 user 多模态消息追加
   * （截图直接进这个 AI 自己的 messages，它下一回合就"看见"了；不经过第二个视觉模型）。
   */
  async _look(agent, action, tick) {
    if (!this.lookRunner) {
      return this._fail('look', '当前 run 没有启用视觉：look 工具不可用。');
    }
    try {
      const res = await this.lookRunner.look({ agent, action, step: tick });
      return { ...res, world: this._worldSnapshot() };
    } catch (err) {
      // 失败也带回 url，便于 events.jsonl 里的 look 事件照样有据可查
      return this._fail('look', err?.message || String(err), {
        look: { url: typeof action.url === 'string' ? action.url : null, error: String(err?.message || err) },
      });
    }
  }

  _wait(agent, action) {
    const reason = typeof action.reason === 'string' ? oneLine(action.reason, 200) : '';
    return {
      ok: true,
      action: 'wait',
      reason,
      summary: reason ? `等待：${reason}` : '等待',
      modelText: '你度过了这一个回合。',
      world: this._worldSnapshot(),
    };
  }
}

export default {
  ActionExecutor,
  LocalShellExecutor,
  SHELL_BLACKLIST,
  checkShellCommand,
};
