// look.mjs —— look 工具的执行链路：docker exec 在容器内用 chromium-headless-shell 截图 → base64 读回
//
// 世界在容器 tmpfs 里，宿主 Edge 访问不到容器内路径，所以浏览器必须装在容器里，由编排器
// `docker exec` 在容器内截图。截图字节读回宿主后保存到 runDir/looks/<seq>.png，并作为
// image_url part 追加进该 AI 自己的 messages（由 parallel.mjs 完成）——它下一回合就"看见"了。
//
// 链路（每次 look）：
//   1. docker exec <container> mkdir -p /tmp/aihome-look
//   2. docker exec <container> sh -lc 'chromium-headless-shell --headless=new --no-sandbox ... --screenshot=... <url>'
//   3. docker exec <container> base64 <png>（读完立刻删容器内文件）
//   4. 纯 Node 限制体积：base64 字符数 > maxBytes 就用 1024x640 重截一次；仍大则只保留
//      宿主 looks/*.png 并告知模型"截图过大"（不把图塞进上下文）。
//
// 说明：多个住户并行时可能同时 look，这里用一条 Promise 链串行化（每个 chromium 实例
// 都要吃内存；容器只有 3g，串行最稳，单次截图通常 1–3s）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { estimateImageTokens, makeImagePart, readPngDimensions } from './vision.mjs';

/** look 的默认参数与硬边界（--look-max-bytes / --look-timeout 可覆盖前两项）。 */
export const LOOK_DEFAULTS = Object.freeze({
  width: 1280,
  height: 800,
  waitMs: 800,
  retryWidth: 1024,
  retryHeight: 640,
  maxBytes: 300_000, // 以 base64 字符数计（消息里实际发送的体积）
  timeoutMs: 60_000,
  chromium: 'chromium-headless-shell',
  containerShotDir: '/tmp/aihome-look',
  hostSubdir: 'looks',
  minWidth: 200,
  maxWidth: 2560,
  minHeight: 120,
  maxHeight: 1600,
  maxWaitMs: 20_000,
});

export class LookError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'LookError';
    Object.assign(this, extra);
  }
}

/** 把 URL 规整成 chromium 能打开的绝对 URL；支持 /home/... 与相对 /home/aihome 的路径。 */
export function normalizeLookUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new LookError('look 需要 url');
  if (s.length > 2048) throw new LookError('url 太长（>2048 字符）');
  if (/[\0\r\n]/.test(s)) throw new LookError('url 不能包含换行或 NUL');
  if (/^[a-zA-Z]:[\\/]/.test(s)) {
    throw new LookError('容器里没有 Windows 盘符路径；请用 file:///home/aihome/... 这样的容器内路径');
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (!['file', 'http', 'https'].includes(scheme)) {
      throw new LookError(`look 只支持 file:// / http:// / https://（收到 ${scheme}:）`);
    }
    return s;
  }
  if (s.startsWith('/')) return `file://${s}`;
  const rel = s.replace(/^\.\//, '');
  if (rel.split('/').includes('..')) throw new LookError('相对路径不能包含 ..');
  return `file:///home/aihome/${rel}`;
}

function intInRange(value, def, min, max, name) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new LookError(`${name} 必须是整数`);
  if (n < min || n > max) throw new LookError(`${name} 必须在 ${min}~${max} 之间（收到 ${n}）`);
  return n;
}

/**
 * 校验并规整 look 的参数。
 * @returns {{url:string,width:number,height:number,waitMs:number}}
 */
export function parseLookArgs(action = {}, limits = LOOK_DEFAULTS) {
  const merged = { ...LOOK_DEFAULTS, ...limits };
  const url = normalizeLookUrl(action.url);
  const width = intInRange(action.width, merged.width, merged.minWidth, merged.maxWidth, 'width');
  const height = intInRange(action.height, merged.height, merged.minHeight, merged.maxHeight, 'height');
  const waitMs = intInRange(action.wait_ms, merged.waitMs, 0, merged.maxWaitMs, 'wait_ms');
  return { url, width, height, waitMs };
}

function pad(n, w = 4) {
  return String(n).padStart(w, '0');
}

/**
 * 截图执行器。所有 docker 交互走 this._docker(args, opts)，可注入 exec 供 selftest mock。
 */
export class LookRunner {
  constructor({
    container = 'aihome-ai',
    runDir,
    uid = '0',
    worldRoot = '/home/aihome',
    limits = {},
    dockerBin = process.env.AIHOME_DOCKER_BIN || 'docker',
    exec = null,
    logger = null,
  } = {}) {
    if (!container) throw new LookError('LookRunner 需要 container 名');
    if (!runDir) throw new LookError('LookRunner 需要 runDir');
    this.container = container;
    this.runDir = runDir;
    this.uid = String(uid);
    this.worldRoot = worldRoot;
    this.limits = { ...LOOK_DEFAULTS, ...limits };
    this.dockerBin = dockerBin;
    this._exec = exec;
    this.logger = logger;
    this.dir = path.join(runDir, this.limits.hostSubdir);
    fs.mkdirSync(this.dir, { recursive: true });
    this.seq = 0;
    this._chain = Promise.resolve();
  }

  /** 串行化：多个住户同时 look 时按调用顺序排队。 */
  _enqueue(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 统一 docker exec 调用；测试可注入 exec 返回 {status, stdout, stderr}。 */
  _docker(args, { timeoutMs = this.limits.timeoutMs + 15_000, maxBuffer = 32 * 1024 * 1024 } = {}) {
    const started = Date.now();
    if (this._exec) {
      const r = this._exec(args, { timeoutMs, maxBuffer }) || {};
      return {
        status: r.status ?? 0,
        stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout ?? ''), 'utf8'),
        stderr: Buffer.isBuffer(r.stderr) ? r.stderr : Buffer.from(String(r.stderr ?? ''), 'utf8'),
        error: r.error ?? null,
        elapsedMs: Date.now() - started,
      };
    }
    const r = spawnSync(this.dockerBin, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer,
      encoding: 'buffer',
    });
    return {
      status: r.status,
      stdout: r.stdout || Buffer.alloc(0),
      stderr: r.stderr || Buffer.alloc(0),
      error: r.error ?? null,
      elapsedMs: Date.now() - started,
    };
  }

  _execArgs(env, script) {
    const args = ['exec', '-u', this.uid, '-w', this.worldRoot];
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    args.push(this.container, 'sh', '-lc', script);
    return args;
  }

  /**
   * 容器内截一张图。返回 {ok, bytes, containerPath, log, elapsedMs}；失败返回 {ok:false, error}。
   * @private
   */
  _screenshot({ url, width, height, waitMs, id }) {
    const timeoutMs = this.limits.timeoutMs;
    const innerSec = Math.max(5, Math.ceil(timeoutMs / 1000));
    const containerPath = `${this.limits.containerShotDir}/${id}.png`;
    const script = `set -u
mkdir -p '${this.limits.containerShotDir}' || { echo 'EIO 无法创建截图目录'; exit 5; }
rm -f "$LOOK_OUT"
timeout -s KILL ${innerSec} ${this.limits.chromium} \
  --headless=new --no-sandbox --disable-gpu --hide-scrollbars --disable-dev-shm-usage \
  --window-size="$LOOK_W,$LOOK_H" --virtual-time-budget="$LOOK_WAIT" \
  --screenshot="$LOOK_OUT" "$LOOK_URL" >"$LOOK_OUT.log" 2>&1
rc=$?
if [ -f "$LOOK_OUT" ]; then
  printf 'OK %s\\n' "$(wc -c < "$LOOK_OUT")"
else
  printf 'FAIL rc=%s\\n' "$rc"
  head -c 800 "$LOOK_OUT.log" 2>/dev/null
  exit 4
fi`;
    const r = this._docker(
      this._execArgs(
        { LOOK_URL: url, LOOK_OUT: containerPath, LOOK_W: String(width), LOOK_H: String(height), LOOK_WAIT: String(waitMs) },
        script,
      ),
      { timeoutMs: timeoutMs + 15_000 },
    );
    const out = r.stdout.toString('utf8');
    const err = r.stderr.toString('utf8');
    const m = /^OK\s+(\d+)\s*$/m.exec(out);
    if (r.status !== 0 || !m) {
      const detail = (out + err).replace(/\s+/g, ' ').trim().slice(0, 500);
      return {
        ok: false,
        error: r.error
          ? `截图进程失败：${r.error.message}`
          : `截图失败（exit=${r.status}，${width}x${height}）：${detail || '（无输出）'}`,
        elapsedMs: r.elapsedMs,
      };
    }
    return { ok: true, bytes: Number(m[1]), containerPath, log: err.trim().slice(0, 500), elapsedMs: r.elapsedMs };
  }

  /** base64 读回并在同一命令里删掉容器内文件（少一次 docker exec）。 */
  _readBase64(containerPath) {
    const r = this._docker(
      this._execArgs({ LOOK_SHOT: containerPath }, 'base64 "$LOOK_SHOT"; rc=$?; rm -f "$LOOK_SHOT" "$LOOK_SHOT.log"; exit $rc'),
      { timeoutMs: 60_000 },
    );
    if (r.status !== 0) {
      const detail = r.stderr.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 300);
      throw new LookError(`读取截图失败（exit=${r.status}）：${detail || '（无输出）'}`);
    }
    const b64 = r.stdout.toString('utf8').replace(/\s+/g, '');
    if (!b64) throw new LookError('读取截图失败：base64 为空');
    return b64;
  }

  /**
   * 执行一次 look。
   * @param {{agent:{name:string}, action:{url?:string,width?:number,height?:number,wait_ms?:number}, step:number}} req
   * @returns {Promise<object>} 标准动作结果（含 imagePart，可能为 null）
   */
  look(req) {
    return this._enqueue(() => this._lookImpl(req));
  }

  async _lookImpl({ agent, action, step }) {
    const started = Date.now();
    const limits = this.limits;
    const { url, width, height, waitMs } = parseLookArgs(action, limits);

    this.seq += 1;
    const seq = this.seq;
    const id = `look-${process.pid}-${seq}-${Date.now().toString(36)}`;
    const relPath = `${limits.hostSubdir}/${pad(seq)}.png`;
    const pngPath = path.join(this.runDir, relPath);

    let shot = await this._screenshot({ url, width, height, waitMs, id });
    if (!shot.ok) throw new LookError(shot.error, { look: { url } });

    let finalWidth = width;
    let finalHeight = height;
    let retried = false;

    // 先按体积判断要不要重截：base64 才是真正要塞进 messages 的体积
    let base64 = this._readBase64(shot.containerPath);
    if (base64.length > limits.maxBytes) {
      const retry = await this._screenshot({
        url,
        width: limits.retryWidth,
        height: limits.retryHeight,
        waitMs,
        id: `${id}-r`,
      });
      if (retry.ok) {
        const retryB64 = this._readBase64(retry.containerPath);
        if (retryB64.length < base64.length) {
          base64 = retryB64;
          shot = retry;
          finalWidth = limits.retryWidth;
          finalHeight = limits.retryHeight;
          retried = true;
        }
      }
    }

    const dims = readPngDimensions(Buffer.from(base64.slice(0, 64), 'base64')) || null;
    const imageBytes = Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
    const oversize = base64.length > limits.maxBytes;
    const imagePart = oversize ? null : makeImagePart(base64);
    const dataUri = imagePart ? imagePart.image_url.url : null;
    const imageTokens = dataUri ? estimateImageTokens(dataUri) : 0;

    // 落盘（宿主侧 evidence；即使过大也保留文件，便于事后核查）
    fs.writeFileSync(pngPath, Buffer.from(base64, 'base64'));

    const lookMs = Date.now() - started;
    const effectiveWidth = dims?.width ?? finalWidth;
    const effectiveHeight = dims?.height ?? finalHeight;
    const look = {
      url,
      png: relPath,
      image_bytes: imageBytes,
      base64_bytes: base64.length,
      width: effectiveWidth,
      height: effectiveHeight,
      wait_ms: waitMs,
      look_ms: lookMs,
      screenshot_ms: shot.elapsedMs,
      retried,
      oversize,
      estimated_tokens: imageTokens,
      chromium: limits.chromium,
    };

    const summary = `look ${url} 成功：截图 ${relPath}（${imageBytes} 字节，${effectiveWidth}x${effectiveHeight}，${lookMs}ms${
      retried ? '，已用 1024x640 重截' : ''
    }${oversize ? '，超过体积上限' : ''}）`;
    const modelText = oversize
      ? `截图已保存为 ${relPath}（base64 ${base64.length} 字节 > 上限 ${limits.maxBytes}），本次不把图给你看；可以调小 width/height 再 look 一次。`
      : `（你通过 look 看到的画面，截图已保存在 ${relPath}）`;

    return {
      ok: true,
      action: 'look',
      kind: 'look',
      url,
      path: relPath,
      pngPath,
      relPath,
      bytes: imageBytes,
      width: effectiveWidth,
      height: effectiveHeight,
      waitMs,
      latencyMs: lookMs,
      retried,
      oversize,
      summary,
      modelText,
      imagePart,
      look,
      world: null,
    };
  }
}

export default { LookRunner, LookError, LOOK_DEFAULTS, parseLookArgs, normalizeLookUrl };
