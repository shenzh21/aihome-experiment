#!/usr/bin/env node
// control-room/server.mjs —— 宿主侧「实验控制室」：实时看板 + 在线试玩 + 任务命令下发
//
// 设计约束：
//   * 零依赖，只用 Node 内置模块；不 import runner-v2 里的任何代码（只读它的产物）。
//   * 对实验容器只做只读访问：docker inspect（状态）+ docker exec tar（拉世界）。
//   * 唯一写宿主文件的操作：原子写 --task-file（runner 的热更新输入）与 control-room/commands.jsonl 命令历史。
//
// 用法：node server.mjs [--container <name>] [--run <run dir>] [--world-dir <dir>] [--task-file <path>] [--port 8090] [--bind 127.0.0.1]
//
// 世界来源两种（--world-dir 优先）：
//   * container：docker exec tar -C /home/aihome 拉快照（实验进行中）
//   * dir      ：直接递归读本地目录建同一个 Map<path, Buffer>（实验结束后静态预览）

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RUNNER_DIR = path.join(ROOT, 'runner-v2');
const PAGE_FILE = path.join(__dirname, 'page.html');
const COMMANDS_FILE = path.join(__dirname, 'commands.jsonl');
const VERSION = '2.0.0';

const WORLD_ROOT = '/home/aihome';
const SYNC_MS_DEFAULT = 10_000;
const TAR_TIMEOUT_MS = 120_000;
const MAX_TAR_BYTES = 256 * 1024 * 1024; // 世界上限 1GB；超过 256MB 认为异常，保留旧缓存
const CONTAINER_CHECK_MS = 5_000;
const MAX_TASK_BYTES = 200_000; // 与 runner-v2 的 --task-file 上限一致
const MAX_WORLD_FILE_BYTES = 64 * 1024 * 1024; // --world-dir 模式下单文件上限（超过跳过）
const DIR_SKIP_DIRS = new Set(['node_modules', '.git', 'looks']); // 与 tar 的 --exclude 对齐
const PROCESS_EVENT_TYPES = new Set(['step_start', 'step_end', 'context_state']);

// ------------------------------------------------------------------ helpers ---

function die(msg) {
  console.error(`[control-room] 错误：${msg}`);
  process.exit(1);
}

function oneLine(text, max = 280) {
  const s = String(text ?? '')
    .replace(/[\r\n]+/g, ' ⏎ ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function fmtTokens(n) {
  n = num(n);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDurMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}h${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

function execFileP(file, args, { timeout = 10_000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr || '';
        err.stdout = stdout || '';
        return reject(err);
      }
      resolve(String(stdout || ''));
    });
  });
}

// --------------------------------------------------------------- tar parser ---
// 最小 tar 解析器：512 字节 ustar header，只收普通文件（typeflag 0 / NUL）。
// 额外支持 GNU 'L' 长文件名与 pax 'x'/'g' 头里的 path=，遇到目录/链接/设备跳过。
// 返回 Map<world 相对路径, Buffer>。（不落盘：Windows 中文路径解包会坏，所以全在内存里）

function tarStr(buf, off, len) {
  const slice = buf.subarray(off, off + len);
  let end = slice.length;
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] === 0) {
      end = i;
      break;
    }
  }
  return slice.subarray(0, end).toString('utf8');
}

function tarSize(buf, off, len) {
  const slice = buf.subarray(off, off + len);
  // GNU base-256：首字节最高位为 1，其余字节大端表示
  if (slice.length && (slice[0] & 0x80) !== 0) {
    let n = 0;
    for (let i = 1; i < slice.length; i += 1) n = n * 256 + slice[i];
    return n;
  }
  const s = slice.toString('ascii').replace(/\0/g, '').trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) return 0;
  return Number.parseInt(s, 8) || 0;
}

function parsePax(dataBuf) {
  const out = {};
  const s = dataBuf.toString('utf8');
  let i = 0;
  while (i < s.length) {
    const sp = s.indexOf(' ', i);
    if (sp === -1) break;
    const len = Number.parseInt(s.slice(i, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = s.slice(sp + 1, i + len);
    const eq = rec.indexOf('=');
    if (eq !== -1) {
      const key = rec.slice(0, eq);
      let val = rec.slice(eq + 1);
      if (val.endsWith('\n')) val = val.slice(0, -1);
      out[key] = val;
    }
    i += len;
  }
  return out;
}

function normalizeWorldPath(p) {
  if (typeof p !== 'string') return null;
  let s = p.replace(/\\/g, '/').trim();
  if (!s) return null;
  const segs = s.split('/');
  const out = [];
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null; // 越界
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}

function isZeroBlock(buf, off) {
  const end = Math.min(off + 512, buf.length);
  for (let i = off; i < end; i += 1) if (buf[i] !== 0) return false;
  return true;
}

export function parseTar(buf) {
  const files = new Map();
  let off = 0;
  let pendingLongName = null;
  let pendingPaxPath = null;
  while (off + 512 <= buf.length) {
    if (isZeroBlock(buf, off)) break;
    const name = tarStr(buf, 0 + off, 100);
    const size = tarSize(buf, off + 124, 12);
    const type = String.fromCharCode(buf[off + 156] || 0);
    const prefix = tarStr(buf, off + 345, 155);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) break; // 流被截断：安全放弃剩余内容
    let fullPath = prefix ? `${prefix}/${name}` : name;
    if (pendingLongName != null) {
      fullPath = pendingLongName;
      pendingLongName = null;
    }
    if (pendingPaxPath != null) {
      fullPath = pendingPaxPath;
      pendingPaxPath = null;
    }
    if (type === 'L') {
      pendingLongName = buf.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, '');
    } else if (type === 'x' || type === 'g') {
      const pax = parsePax(buf.subarray(dataStart, dataEnd));
      if (pax.path) pendingPaxPath = pax.path;
    } else if (type === '0' || type === '\0') {
      const norm = normalizeWorldPath(fullPath);
      if (norm) files.set(norm, Buffer.from(buf.subarray(dataStart, dataEnd)));
    }
    // 其余类型（目录 5、符号链接 1/2、设备 3/4、FIFO 6 …）一律跳过
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

function hashFiles(files) {
  const keys = [...files.keys()].sort();
  const h = crypto.createHash('sha256');
  for (const key of keys) {
    const data = files.get(key);
    h.update(key, 'utf8');
    h.update('\0');
    h.update(String(data.length));
    h.update('\0');
    h.update(data);
  }
  return h.digest('hex');
}

// ------------------------------------------------------- world from local dir ---
// --world-dir 模式：递归读本地目录，建出与 parseTar 完全一样的 Map<相对路径, Buffer>，
// 后面的 hash / 入口探测 / /preview/ 服务逻辑全部复用。跳过符号链接、node_modules/.git/looks。

function readWorldDir(root) {
  const files = new Map();
  let totalBytes = 0;
  let skippedDirs = 0;
  const walk = (absDir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = path.join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (DIR_SKIP_DIRS.has(ent.name)) {
          skippedDirs += 1;
          continue;
        }
        walk(abs, rel);
        continue;
      }
      if (!st.isFile() || st.size > MAX_WORLD_FILE_BYTES) continue;
      totalBytes += st.size;
      if (totalBytes > MAX_TAR_BYTES) {
        throw new Error(`世界目录超过 ${Math.round(MAX_TAR_BYTES / 1024 / 1024)}MB 上限，保留旧缓存`);
      }
      let buf;
      try {
        buf = fs.readFileSync(abs);
      } catch {
        continue;
      }
      const norm = normalizeWorldPath(rel);
      if (norm) files.set(norm, buf);
    }
  };
  walk(root, '');
  return { files, totalBytes, skippedDirs };
}

const ENTRY_CANDIDATES = ['发布/index.html', '游戏/index.html', 'game/index.html', 'index.html'];

function detectEntry(files) {
  for (const p of ENTRY_CANDIDATES) if (files.has(p)) return p;
  // 兜底：任意 */index.html 里路径最短的（例如未来实验改成别的发布目录）
  const cands = [...files.keys()].filter((p) => p === 'index.html' || p.toLowerCase().endsWith('/index.html'));
  cands.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return cands[0] || null;
}

function countVersions(files) {
  let best = null;
  for (const p of files.keys()) {
    if (p.split('/').pop() !== '版本记录.md') continue;
    if (!best || p.length < best.length || (p.length === best.length && p < best)) best = p;
  }
  if (!best) return { count: 0, path: null };
  const text = files.get(best).toString('utf8');
  const m = text.match(/^## /gm);
  return { count: m ? m.length : 0, path: best };
}

const MIME = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
};

function contentType(p) {
  const ext = (p.split('.').pop() || '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

function encodeWorldPath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}

// /preview/ 是「入口别名」：直接返回入口 HTML 时，浏览器会以 /preview/ 为基准解析
// 相对路径（css/style.css → /preview/css/style.css，404）。给入口 HTML 注入一个
// <base>，让 /preview/ 也能完整加载世界里的相对资源。已是 /preview/游戏/index.html
// 这类真实路径时不需要注入。
function injectBaseHref(buf, entryPath) {
  const text = buf.toString('utf8');
  if (/<base[\s>]/i.test(text)) return buf; // 世界自己写了 base：尊重它
  const dir = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/') + 1) : '';
  const href =
    '/preview/' +
    dir
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/') +
    (dir ? '/' : '');
  const tag = `<base href="${href}">`;
  const m = text.match(/<head[^>]*>/i);
  const out = m ? text.slice(0, m.index + m[0].length) + tag + text.slice(m.index + m[0].length) : tag + text;
  return Buffer.from(out, 'utf8');
}

// ------------------------------------------------------------------ events ---
// 增量 tail events.jsonl：记住 offset，处理截断/轮转（offset 回退 0），跳过写了一半的行。

class EventsTail {
  constructor(file) {
    this.file = file || null;
    this.offset = 0;
    this.ino = null;
    this.partial = Buffer.alloc(0);
    this.resetCount = 0;
    this.lastError = null;
    this.stats = null;
    this._resetStats();
  }

  _resetStats() {
    this.stats = {
      count: 0,
      lastSeq: null,
      lastTs: null,
      costUsd: 0,
      tokens: 0,
      modelCalls: 0,
      actions: 0,
      invalid: 0,
      looks: 0,
      gatewayErrors: 0,
      taskUpdates: 0,
      taskDeliveries: 0,
      truncations: 0,
      agents: new Map(),
      runStart: null,
      runEnd: null,
      agentDone: new Map(),
      containerStopped: null,
      worldSnapshot: null,
      deadlineKill: null,
      lastTaskUpdate: null,
    };
    this.recent = [];
  }

  _reset() {
    this.offset = 0;
    this.ino = null;
    this.partial = Buffer.alloc(0);
    this._resetStats();
    this.resetCount += 1;
  }

  _agent(name) {
    let a = this.stats.agents.get(name);
    if (!a) {
      a = {
        name,
        model: null,
        steps: 0,
        actions: 0,
        invalid: 0,
        tokens: 0,
        costUsd: 0,
        lastAt: null,
        lastType: null,
        done: false,
        doneAt: null,
      };
      this.stats.agents.set(name, a);
    }
    return a;
  }

  _readChunk(stat) {
    const fd = fs.openSync(this.file, 'r');
    try {
      const len = Math.min(stat.size - this.offset, 64 * 1024 * 1024);
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, this.offset + got);
        if (n <= 0) break;
        got += n;
      }
      this.offset += got;
      this.ino = stat.ino;
      return buf.subarray(0, got);
    } finally {
      fs.closeSync(fd);
    }
  }

  _apply(e) {
    const st = this.stats;
    st.count += 1;
    if (typeof e.seq === 'number') st.lastSeq = e.seq;
    if (e.ts) st.lastTs = e.ts;
    const type = String(e.type || 'unknown');

    // ---- run 级累计 ----
    if (type === 'run_start') st.runStart = e;
    else if (type === 'run_end') {
      st.runEnd = e;
      if (e.totalCostUsd != null) st.costUsd = num(e.totalCostUsd, st.costUsd);
      if (e.totals && e.totals.tokens != null) st.tokens = num(e.totals.tokens, st.tokens);
    } else if (type === 'action') {
      st.actions += 1;
      st.tokens += num(e.usage && e.usage.totalTokens);
      st.costUsd += num(e.cost_usd);
      st.modelCalls += num(e.usage && e.usage.calls, 1);
    } else if (type === 'invalid_action') st.invalid += 1;
    else if (type === 'look') st.looks += 1;
    else if (type === 'gateway_error') st.gatewayErrors += 1;
    else if (type === 'task_updated') {
      st.taskUpdates += 1;
      st.lastTaskUpdate = {
        ts: e.ts,
        version: e.version,
        sha256: e.sha256,
        chars: e.chars,
        step: e.step,
      };
    } else if (type === 'task_update_delivered') st.taskDeliveries += 1;
    else if (type === 'tool_calls_truncated') st.truncations += 1;
    else if (type === 'container_stopped') st.containerStopped = e;
    else if (type === 'world_snapshot') st.worldSnapshot = e;
    else if (type === 'deadline_kill') st.deadlineKill = e;

    // ---- 住户级累计 ----
    if (e.agent) {
      const a = this._agent(String(e.agent));
      if (e.model && !a.model) a.model = e.model;
      if (e.ts) a.lastAt = e.ts;
      a.lastType = type;
      if (typeof e.step === 'number') a.steps = Math.max(a.steps, e.step);
      if (typeof e.steps_done === 'number') a.steps = Math.max(a.steps, e.steps_done);
      if (type === 'action') {
        a.actions += 1;
        a.tokens += num(e.usage && e.usage.totalTokens);
        a.costUsd += num(e.cost_usd);
      } else if (type === 'invalid_action') a.invalid += 1;
      else if (type === 'agent_done') {
        a.done = true;
        a.doneAt = e.ts || null;
        st.agentDone.set(a.name, e);
      }
    }

    // ---- 最近事件环形缓冲（原始事件，status/API 用） ----
    this.recent.push(e);
    if (this.recent.length > 400) this.recent.splice(0, this.recent.length - 400);
  }

  _applyBatch(events) {
    if (events.length && this.stats.lastSeq != null) {
      const firstSeq = events[0].seq;
      if (typeof firstSeq === 'number' && firstSeq < this.stats.lastSeq) {
        // 文件被轮转/重写后变长：回到 0 重新读一遍
        this._reset();
        return { reset: true, applied: 0 };
      }
    }
    for (const e of events) this._apply(e);
    return { reset: false, applied: events.length };
  }

  poll() {
    const out = { events: [], reset: false };
    if (!this.file) {
      this.lastError = '未找到 run 的 events.jsonl';
      return out;
    }
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch {
      this.lastError = 'events.jsonl 不存在或不可读';
      return out;
    }
    if (stat.size < this.offset || (this.ino != null && stat.ino && this.ino !== stat.ino)) {
      this._reset();
      out.reset = true;
    }
    if (stat.size === this.offset) {
      this.lastError = null;
      return out;
    }
    let data;
    try {
      data = this._readChunk(stat);
    } catch (err) {
      this.lastError = `读取 events.jsonl 失败：${oneLine(err.message, 120)}`;
      return out;
    }
    this.lastError = null;
    const full = this.partial.length ? Buffer.concat([this.partial, data]) : data;
    const lastNl = full.lastIndexOf(0x0a);
    if (lastNl === -1) {
      this.partial = Buffer.from(full);
      return out;
    }
    this.partial = Buffer.from(full.subarray(lastNl + 1));
    const text = full.subarray(0, lastNl + 1).toString('utf8');
    const parsed = [];
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        parsed.push(JSON.parse(s));
      } catch {
        // 单行坏掉就跳过（不阻塞后续 tail）
      }
    }
    const result = this._applyBatch(parsed);
    if (result.reset) {
      out.reset = true;
      // 下一 tick 从 0 重新读整个文件
    } else {
      out.events = parsed;
    }
    return out;
  }
}

// ------------------------------------------------------------------- world ---

class WorldCache {
  constructor({ container, syncMs = SYNC_MS_DEFAULT, dir = null }) {
    this.container = container || null;
    this.dir = dir || null; // --world-dir：本地静态世界目录（优先于容器）
    this.source = dir ? 'dir' : 'container';
    this.syncMs = syncMs;
    this.files = new Map();
    this.hash = null;
    this.syncedAt = null;
    this.syncStartedAt = null;
    this.syncDurationMs = null;
    this.syncCount = 0;
    this.lastError = null;
    this.entry = null;
    this.versions = 0;
    this.versionFile = null;
    this.totalBytes = 0;
    this.timer = null;
    this.inflight = null;
    this.firstSync = new Promise((resolve) => {
      this._firstResolve = resolve;
    });
    this._firstResolved = false;
  }

  start() {
    this.sync();
    this.timer = setInterval(() => this.sync(), this.syncMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  _finishFirst() {
    if (this._firstResolved) return;
    this._firstResolved = true;
    this._firstResolve();
  }

  sync() {
    if (this.inflight) return this.inflight;
    this.inflight = this._doSync().finally(() => {
      this.inflight = null;
      this._finishFirst();
    });
    return this.inflight;
  }

  async _doSync() {
    this.syncStartedAt = Date.now();
    if (!this.dir && !this.container) {
      this.lastError = '未指定世界来源（--world-dir，或 --container / run 的 config.json 里没有 container 字段）';
      this.syncDurationMs = Date.now() - this.syncStartedAt;
      return false;
    }
    try {
      let files;
      if (this.dir) {
        const out = readWorldDir(this.dir);
        files = out.files;
      } else {
        const buf = await this._tar();
        files = parseTar(buf);
      }
      // 空世界是合法状态（实验刚开跑、住户还没写文件）；但如果上次有一堆文件、这次
      // 解析出 0 个，更像是 tar 流异常/目录被删空，保留旧缓存更安全。
      if (files.size === 0 && this.files.size > 0) {
        throw new Error('本次同步得到 0 个普通文件，保留旧缓存');
      }
      const hash = hashFiles(files);
      let totalBytes = 0;
      for (const b of files.values()) totalBytes += b.length;
      const v = countVersions(files);
      this.files = files;
      this.hash = hash;
      this.totalBytes = totalBytes;
      this.entry = detectEntry(files);
      this.versions = v.count;
      this.versionFile = v.path;
      this.syncedAt = new Date().toISOString();
      this.lastError = null;
      this.syncCount += 1;
      this.syncDurationMs = Date.now() - this.syncStartedAt;
      return true;
    } catch (err) {
      // 失败时保留旧 Map / 旧 hash：预览继续显示上次缓存
      this.lastError = oneLine(err && err.message ? err.message : String(err), 300);
      this.syncDurationMs = Date.now() - this.syncStartedAt;
      return false;
    }
  }

  _tar() {
    return new Promise((resolve, reject) => {
      const args = [
        'exec',
        this.container,
        'tar',
        '-cf',
        '-',
        '-C',
        WORLD_ROOT,
        '--exclude=looks',
        '--exclude=node_modules',
        '.',
      ];
      let child;
      try {
        child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        return reject(new Error(`启动 docker 失败：${err.message}`));
      }
      const chunks = [];
      let bytes = 0;
      let stderr = '';
      let settled = false;
      const finish = (err, buf) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          reject(err);
        } else {
          resolve(buf);
        }
      };
      const timer = setTimeout(
        () => finish(new Error(`docker exec tar 超时（${Math.round(TAR_TIMEOUT_MS / 1000)}s）`)),
        TAR_TIMEOUT_MS,
      );
      if (timer.unref) timer.unref();
      child.stdout.on('data', (d) => {
        bytes += d.length;
        if (bytes > MAX_TAR_BYTES) {
          return finish(new Error(`世界 tar 超过 ${Math.round(MAX_TAR_BYTES / 1024 / 1024)}MB 上限，保留旧缓存`));
        }
        chunks.push(d);
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < 4000) stderr += d.toString('utf8');
      });
      child.on('error', (err) => finish(new Error(`docker 启动失败：${err.message}`)));
      child.on('close', (code) => {
        if (code !== 0) {
          return finish(
            new Error(`docker exec tar 退出码 ${code}${stderr ? `：${oneLine(stderr, 240)}` : ''}`),
          );
        }
        finish(null, Buffer.concat(chunks, bytes));
      });
    });
  }
}

// ----------------------------------------------------------------- commands ---

class CommandStore {
  constructor(taskFile) {
    this.taskFile = taskFile;
    this.history = [];
    this._loadHistory();
  }

  _loadHistory() {
    try {
      const text = fs.readFileSync(COMMANDS_FILE, 'utf8');
      for (const line of text.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const rec = JSON.parse(s);
          if (rec && typeof rec.text === 'string') this.history.push(rec);
        } catch {
          /* skip */
        }
      }
      if (this.history.length > 200) this.history = this.history.slice(-200);
    } catch {
      /* 还没有历史文件 */
    }
  }

  info() {
    const info = {
      path: this.taskFile,
      exists: false,
      mtime: null,
      mtimeMs: null,
      sha256: null,
      chars: null,
      bytes: null,
      error: null,
    };
    try {
      const st = fs.statSync(this.taskFile);
      if (!st.isFile()) throw new Error('不是普通文件');
      const text = fs.readFileSync(this.taskFile, 'utf8');
      info.exists = true;
      info.mtime = new Date(st.mtimeMs).toISOString();
      info.mtimeMs = st.mtimeMs;
      info.sha256 = sha256(text);
      info.chars = text.length;
      info.bytes = Buffer.byteLength(text, 'utf8');
      const last = this.history[this.history.length - 1];
      info.lastCommand = last || null;
    } catch (err) {
      info.error = oneLine(err.message, 200);
    }
    return info;
  }

  async send(text, source = 'api') {
    if (typeof text !== 'string') throw new Error('text 必须是字符串');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_TASK_BYTES) throw new Error(`任务文本 ${bytes} 字节，超过 runner 上限 ${MAX_TASK_BYTES}`);
    const dir = path.dirname(this.taskFile);
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const tmp = `${this.taskFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, this.taskFile);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw err;
    }
    const st = fs.statSync(this.taskFile);
    const hash = sha256(text);
    const rec = {
      at,
      text,
      chars: text.length,
      bytes,
      sha256: hash,
      source,
      mtime: new Date(st.mtimeMs).toISOString(),
      taskFile: this.taskFile,
    };
    this.history.push(rec);
    if (this.history.length > 200) this.history = this.history.slice(-200);
    try {
      fs.appendFileSync(COMMANDS_FILE, `${JSON.stringify(rec)}\n`, 'utf8');
    } catch (err) {
      rec.historyError = oneLine(err.message, 160);
    }
    return rec;
  }

  recent(limit = 8) {
    return this.history.slice(-limit).reverse();
  }
}

// -------------------------------------------------------------- display map ---

function displayEvent(e) {
  const type = String((e && e.type) || 'unknown');
  const d = {
    seq: typeof e.seq === 'number' ? e.seq : null,
    ts: e.ts || null,
    type,
    agent: e.agent || '',
    ok: typeof e.ok === 'boolean' ? e.ok : null,
    action: '',
    summary: '',
  };
  switch (type) {
    case 'action': {
      d.action = e.action || 'action';
      let sum =
        (e.result && (e.result.summary || e.result.error)) ||
        (e.args && (e.args.cmd || e.args.path || e.args.to || e.args.content)) ||
        '';
      d.summary = oneLine(sum, 300);
      break;
    }
    case 'invalid_action':
      d.action = 'invalid';
      d.summary = oneLine(
        [e.phase ? `phase=${e.phase}` : '', e.reason || '', e.raw ? `raw: ${e.raw}` : '']
          .filter(Boolean)
          .join(' · '),
        300,
      );
      break;
    case 'look':
      d.action = 'look';
      d.summary = oneLine(
        `${e.url || ''} ${e.width || '?'}x${e.height || '?'} ${
          e.image_bytes ? `${e.image_bytes}B` : ''
        }${e.ok ? '' : ' 失败'}`,
        240,
      );
      break;
    case 'gateway_error':
      d.action = 'gateway_error';
      d.ok = false;
      d.summary = oneLine(`HTTP ${e.status || '?'} ${e.error || ''}`, 240);
      break;
    case 'task_updated':
      d.action = 'task_updated';
      d.ok = true;
      d.summary = oneLine(
        `任务更新 v${e.version} · ${e.chars} 字符 · sha ${String(e.sha256 || '').slice(0, 12)} · step ${e.step}`,
        240,
      );
      break;
    case 'task_update_delivered':
      d.action = 'task_delivered';
      d.ok = true;
      d.summary = oneLine(`v${e.version} 已注入 ${e.agent || '?'} · step ${e.step} · messages ${e.messages}`, 220);
      break;
    case 'task_file_error':
      d.action = 'task_file_error';
      d.ok = false;
      d.summary = oneLine(e.error || '', 240);
      break;
    case 'step_start':
      d.action = 'step_start';
      d.summary = `第 ${e.step} 步开始 · 活跃 ${e.active_agents ?? '?'}`;
      break;
    case 'step_end':
      d.action = 'step_end';
      d.summary = `第 ${e.step} 步结束 · ${Math.round(num(e.latency_ms) / 1000)}s · 活跃 ${e.active_agents ?? '?'}`;
      break;
    case 'context_state':
      d.action = 'context';
      d.summary = `${e.messages ?? '?'} 条消息 · ~${fmtTokens(e.estimated_tokens)} tok · 占 ${Math.round(
        num(e.context_ratio) * 100,
      )}% · 压缩 ${e.compressions ?? 0}`;
      break;
    case 'tool_calls_truncated':
      d.action = 'truncated';
      d.ok = false;
      d.summary = `返回 ${e.returned} 个 tool_calls，只执行 ${e.executed} 个（上限 ${e.limit}）`;
      break;
    case 'run_start':
      d.action = 'run_start';
      d.ok = true;
      d.summary = oneLine(`模式 ${e.mode || '?'} · 工具 ${(e.tools || []).join('/')}`, 220);
      break;
    case 'agent_start':
      d.action = 'agent_start';
      d.ok = true;
      d.summary = `${e.model || ''} 启动（jitter ${e.jitter_ms ?? 0}ms）`;
      break;
    case 'agent_done':
      d.action = 'agent_done';
      d.ok = true;
      d.summary = oneLine(`步数 ${e.steps_done ?? '?'} · ${e.stop_reason || ''}`, 220);
      break;
    case 'run_end':
      d.action = 'run_end';
      d.ok = true;
      d.summary = oneLine(
        `结束 · ${e.stopReason || ''} · ${fmtDurMs(e.elapsedMs)} · ${fmtTokens(e.totals && e.totals.tokens)} tok`,
        240,
      );
      break;
    case 'world_snapshot':
      d.action = 'world_snapshot';
      d.ok = e.ok == null ? true : e.ok;
      d.summary = `世界快照 · ${e.files ?? '?'} 文件 · ${e.bytes ?? '?'} 字节`;
      break;
    case 'container_stopped':
      d.action = 'container_stop';
      d.ok = true;
      d.summary = oneLine(`容器 ${e.container || ''} 已停止 · ${e.reason || ''}`, 200);
      break;
    case 'deadline_kill':
      d.action = 'deadline';
      d.ok = false;
      d.summary = `到时限收尾（${fmtDurMs(e.elapsed_ms)}）`;
      break;
    case 'agent_state_saved':
      d.action = 'state_saved';
      d.ok = true;
      d.summary = `agent-state 已保存 · ${e.bytes ?? '?'} 字节 · ${e.messagesTotal ?? '?'} 条消息`;
      break;
    default:
      d.action = type;
      d.summary = oneLine(JSON.stringify(e), 240);
  }
  return d;
}

// --------------------------------------------------------------------- CLI ---

function usage() {
  const text = `
实验控制室 control-room ${VERSION}

用法：
  node server.mjs [options]

选项：
  --container <name>   docker 容器名（默认：读最新 run 的 config.json 里的 container 字段）
  --run <run dir>      run 目录（默认：runner-v2/out*/run-* 里最新且有 events.jsonl 的那个）
  --world-dir <dir>    本地世界目录：容器不可用/实验已结束时用，直接读目录做预览（不碰 docker）
  --task-file <path>   runner --task-file 指向的任务文件（默认：control-room/task.txt）
  --port <n>           监听端口（默认 8090）
  --bind <addr>        绑定地址（默认 127.0.0.1，只给本机用）
  -h, --help           显示本帮助
`.trim();
  console.log(text);
}

function parseCli(argv) {
  const opts = {
    container: null,
    run: null,
    worldDir: null,
    taskFile: null,
    port: 8090,
    bind: '127.0.0.1',
    help: false,
  };
  const need = (i, flag) => {
    if (i >= argv.length) die(`${flag} 缺少值`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let key = arg;
    let val = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      key = arg.slice(0, idx);
      val = arg.slice(idx + 1);
    }
    switch (key) {
      case '--container':
        opts.container = val != null ? val : need((i += 1), key);
        break;
      case '--run':
        opts.run = val != null ? val : need((i += 1), key);
        break;
      case '--world-dir':
        opts.worldDir = val != null ? val : need((i += 1), key);
        break;
      case '--task-file':
        opts.taskFile = val != null ? val : need((i += 1), key);
        break;
      case '--port':
        opts.port = Number.parseInt(val != null ? val : need((i += 1), key), 10);
        break;
      case '--bind':
        opts.bind = val != null ? val : need((i += 1), key);
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        die(`未知参数：${arg}（用 --help 查看用法）`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) die('--port 必须是 1..65535');
  return opts;
}

function existingPath(p) {
  const abs = path.resolve(process.cwd(), p);
  if (fs.existsSync(abs)) return abs;
  const fromRoot = path.resolve(ROOT, p);
  if (fs.existsSync(fromRoot)) return fromRoot;
  return abs;
}

function listRunDirs() {
  const out = [];
  let outDirs = [];
  try {
    outDirs = fs.readdirSync(RUNNER_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith('out'));
  } catch {
    return out;
  }
  for (const d of outDirs) {
    const outPath = path.join(RUNNER_DIR, d.name);
    let children = [];
    try {
      children = fs.readdirSync(outPath, { withFileTypes: true }).filter((c) => c.isDirectory() && c.name.startsWith('run-'));
    } catch {
      continue;
    }
    for (const c of children) {
      const runDir = path.join(outPath, c.name);
      const eventsFile = path.join(runDir, 'events.jsonl');
      try {
        if (fs.statSync(eventsFile).isFile()) {
          out.push({ dir: runDir, eventsFile, mtimeMs: fs.statSync(eventsFile).mtimeMs });
        }
      } catch {
        /* 没有 events.jsonl 的 run 不算 */
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function normalizeRunDir(input) {
  if (!input) return null;
  const abs = existingPath(input);
  const events = path.join(abs, 'events.jsonl');
  try {
    if (fs.statSync(events).isFile()) return abs;
  } catch {
    /* not a run dir */
  }
  // 允许直接指向 out-xxx 目录：取里面最新的 run
  try {
    const children = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((c) => c.isDirectory() && c.name.startsWith('run-'))
      .map((c) => path.join(abs, c.name))
      .filter((dir) => {
        try {
          return fs.statSync(path.join(dir, 'events.jsonl')).isFile();
        } catch {
          return false;
        }
      });
    children.sort((a, b) => fs.statSync(path.join(b, 'events.jsonl')).mtimeMs - fs.statSync(path.join(a, 'events.jsonl')).mtimeMs);
    return children[0] || null;
  } catch {
    return null;
  }
}

function readConfig(runDir) {
  if (!runDir) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- state ---

const opts = parseCli(process.argv.slice(2));
if (opts.help) {
  usage();
  process.exit(0);
}

const resolved = {
  runDir: null,
  runSource: 'auto',
  container: null,
  containerSource: 'auto',
  worldDir: opts.worldDir ? existingPath(opts.worldDir) : null,
  worldSource: opts.worldDir ? 'dir' : 'container',
  taskFile: opts.taskFile ? existingPath(opts.taskFile) : path.join(__dirname, 'task.txt'),
  syncMs: Number.parseInt(process.env.CONTROL_ROOM_SYNC_MS || '', 10) > 0
    ? Number.parseInt(process.env.CONTROL_ROOM_SYNC_MS, 10)
    : SYNC_MS_DEFAULT,
};

if (resolved.worldDir) {
  let st = null;
  try {
    st = fs.statSync(resolved.worldDir);
  } catch {
    /* 下面统一报错 */
  }
  if (!st || !st.isDirectory()) die(`--world-dir 不是已存在的目录：${resolved.worldDir}`);
}

if (opts.run) {
  resolved.runDir = normalizeRunDir(opts.run);
  resolved.runSource = 'cli';
  if (!resolved.runDir) {
    die(`--run 指向的目录里没有 events.jsonl：${existingPath(opts.run)}`);
  }
} else {
  const runs = listRunDirs();
  resolved.runDir = runs[0] ? runs[0].dir : null;
}

const runConfig = readConfig(resolved.runDir);
if (opts.container) {
  resolved.container = opts.container;
  resolved.containerSource = 'cli';
} else if (runConfig && runConfig.container) {
  resolved.container = String(runConfig.container);
  resolved.containerSource = 'config';
}

const state = {
  startedAt: Date.now(),
  tickCount: 0,
  requestCount: 0,
  sseClients: new Set(),
  newEvents: [],
  events: new EventsTail(resolved.runDir ? path.join(resolved.runDir, 'events.jsonl') : null),
  world: new WorldCache({ container: resolved.container, syncMs: resolved.syncMs, dir: resolved.worldDir }),
  commands: new CommandStore(resolved.taskFile),
  container: {
    name: resolved.container || null,
    state: 'unknown',
    image: null,
    startedAt: null,
    checkedAt: null,
    error: null,
  },
  runMeta: {
    config: runConfig,
    mtimeMs: null,
    checkedAt: 0,
  },
  lastContainerCheck: 0,
  lastTickAt: null,
  sseBroadcastCount: 0,
};

function refreshRunConfig(force = false) {
  if (!resolved.runDir) return;
  const cfgPath = path.join(resolved.runDir, 'config.json');
  const now = Date.now();
  if (!force && now - state.runMeta.checkedAt < 5000) return;
  state.runMeta.checkedAt = now;
  try {
    const st = fs.statSync(cfgPath);
    if (!force && state.runMeta.mtimeMs === st.mtimeMs) return;
    state.runMeta.mtimeMs = st.mtimeMs;
    state.runMeta.config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    /* config 还没写完/不存在：保留旧值 */
  }
}

async function checkContainer() {
  const name = state.container.name;
  if (!name) {
    state.container = { name: null, state: 'unknown', image: null, startedAt: null, checkedAt: new Date().toISOString(), error: '未指定容器' };
    return;
  }
  try {
    const out = await execFileP(
      'docker',
      ['inspect', '--format', '{{.State.Status}}|{{.Config.Image}}|{{.State.StartedAt}}', name],
      { timeout: 8000 },
    );
    const [status, image, startedAt] = out.trim().split('|');
    state.container = {
      name,
      state: status || 'unknown',
      image: image || null,
      startedAt: startedAt || null,
      checkedAt: new Date().toISOString(),
      error: null,
    };
  } catch (err) {
    const stderr = String(err.stderr || err.message || '');
    const missing = /no such (object|container)/i.test(stderr) || /No such/i.test(stderr);
    state.container = {
      name,
      state: missing ? 'missing' : 'error',
      image: null,
      startedAt: null,
      checkedAt: new Date().toISOString(),
      error: oneLine(stderr || 'docker inspect 失败', 240),
    };
  }
}

function agentList() {
  const agents = [...state.events.stats.agents.values()].map((a) => ({ ...a }));
  agents.sort((a, b) => b.steps - a.steps || (a.name < b.name ? -1 : 1));
  return agents;
}

// 任务文本：GET /api/task 与看板任务编辑器的数据源。
// 优先级：--task-file 文件内容 → run config.json 的 task 字段（source='run-config'，只读参考）。
// hotUpdate 从 run config 的 taskFile 字段判断（runner 用 --task-file 启动时才有）。
function buildTaskInfo() {
  refreshRunConfig(true);
  const cfg = state.runMeta.config;
  const runTaskFile = cfg && typeof cfg.taskFile === 'string' && cfg.taskFile ? String(cfg.taskFile) : null;
  const hotUpdate = !!runTaskFile;
  const meta = state.commands.info();
  let text = '';
  let source = 'none';
  let sha = null;
  let chars = 0;
  let bytes = 0;
  let mtime = meta.exists ? meta.mtime : null;
  let readError = null;
  if (meta.exists) {
    try {
      text = fs.readFileSync(resolved.taskFile, 'utf8');
      source = 'task-file';
      sha = sha256(text);
      chars = text.length;
      bytes = Buffer.byteLength(text, 'utf8');
    } catch (err) {
      readError = oneLine(err && err.message ? err.message : String(err), 200);
    }
  }
  if (source === 'none' && cfg && typeof cfg.task === 'string' && cfg.task) {
    text = cfg.task;
    source = 'run-config';
    sha = sha256(text);
    chars = text.length;
    bytes = Buffer.byteLength(text, 'utf8');
    mtime = null;
  }
  return {
    ok: true,
    text,
    source,
    path: resolved.taskFile,
    exists: !!meta.exists,
    sha256: sha,
    mtime,
    chars,
    bytes,
    hotUpdate,
    readonly: source === 'run-config',
    warning: hotUpdate ? null : '当前 run 未启用热更新，提交只写文件、不会注入',
    taskFile: {
      path: resolved.taskFile,
      exists: !!meta.exists,
      mtime: meta.mtime,
      sha256: meta.sha256,
      chars: meta.chars,
      bytes: meta.bytes,
      error: meta.error,
      lastCommand: meta.lastCommand,
    },
    run: {
      dir: resolved.runDir,
      configPath: resolved.runDir ? path.join(resolved.runDir, 'config.json') : null,
      taskFile: runTaskFile,
      taskSource: cfg && cfg.taskSource ? cfg.taskSource : null,
    },
    readError,
  };
}

function buildStatus() {
  const ev = state.events.stats;
  const cfg = state.runMeta.config;
  const now = Date.now();
  const runName = resolved.runDir ? path.basename(resolved.runDir) : null;
  const agents = agentList();
  const stepMax = agents.reduce((m, a) => Math.max(m, a.steps), 0);
  const stepTotal = agents.reduce((s, a) => s + a.steps, 0);
  const runEnd = ev.runEnd;
  const runStartTs = (ev.runStart && (ev.runStart.startedAt || ev.runStart.ts)) || (cfg && cfg.createdAt) || null;
  let elapsedSec = null;
  if (runStartTs) {
    const start = Date.parse(runStartTs);
    if (Number.isFinite(start)) elapsedSec = Math.max(0, (now - start) / 1000);
  }
  if (runEnd) {
    if (Number.isFinite(Number(runEnd.elapsedMs)) && Number(runEnd.elapsedMs) > 0) {
      elapsedSec = Number(runEnd.elapsedMs) / 1000;
    } else if (runEnd.finishedAt && runStartTs) {
      const fin = Date.parse(runEnd.finishedAt);
      const start = Date.parse(runStartTs);
      if (Number.isFinite(fin) && Number.isFinite(start)) elapsedSec = Math.max(0, (fin - start) / 1000);
    }
  }
  const tokens = runEnd && runEnd.totals && runEnd.totals.tokens != null ? num(runEnd.totals.tokens) : ev.tokens;
  const costUsd = runEnd && runEnd.totalCostUsd != null ? num(runEnd.totalCostUsd) : ev.costUsd;
  const actions = runEnd && runEnd.totals && runEnd.totals.actionEvents != null ? num(runEnd.totals.actionEvents) : ev.actions;
  const runEnded = !!runEnd;
  const containerOnline = state.container.state === 'running';
  const online = !runEnded && containerOnline;
  let offlineReason = null;
  if (runEnded) offlineReason = `run_end${runEnd.stopReason ? `：${runEnd.stopReason}` : ''}`;
  else if (!state.container.name) offlineReason = '未指定容器';
  else if (!containerOnline) offlineReason = `容器 ${state.container.state}${state.container.error ? `（${state.container.error}）` : ''}`;

  const world = state.world;
  const taskFile = state.commands.info();
  const entry = world.entry;
  const previewUrl = entry ? `/preview/${encodeWorldPath(entry)}` : null;
  const worldSynced = world.syncCount > 0;
  const worldReady = worldSynced && !world.lastError;

  return {
    ok: true,
    version: VERSION,
    now: new Date(now).toISOString(),
    server: {
      uptimeSec: Math.round((now - state.startedAt) / 1000),
      startedAt: new Date(state.startedAt).toISOString(),
      port: opts.port,
      bind: opts.bind,
      tick: state.tickCount,
      sseClients: state.sseClients.size,
      requests: state.requestCount,
      syncMs: resolved.syncMs,
    },
    run: {
      name: runName,
      dir: resolved.runDir,
      source: resolved.runSource,
      configContainer: cfg && cfg.container ? cfg.container : null,
      mode: cfg && cfg.mode ? cfg.mode : null,
      taskSource: cfg && cfg.taskSource ? cfg.taskSource : null,
      runnerTaskFile: cfg && cfg.taskFile ? cfg.taskFile : null,
      taskFileEnabled: !!(cfg && cfg.taskFile),
      startedAt: runStartTs,
      elapsedSec: elapsedSec == null ? null : Math.round(elapsedSec),
      ended: runEnded,
      stopReason: runEnd ? runEnd.stopReason || null : null,
      finishedAt: runEnd ? runEnd.finishedAt || runEnd.ts || null : null,
      deadline: cfg && cfg.maxDurationMs ? cfg.maxDurationMs : null,
    },
    container: {
      name: state.container.name,
      state: state.container.state,
      image: state.container.image,
      startedAt: state.container.startedAt,
      checkedAt: state.container.checkedAt,
      source: resolved.containerSource,
      error: state.container.error,
    },
    online,
    offlineReason,
    step: stepMax,
    steps: { max: stepMax, total: stepTotal, perAgent: Object.fromEntries(agents.map((a) => [a.name, a.steps])) },
    costUsd,
    tokens,
    invalid: ev.invalid,
    actions,
    looks: ev.looks,
    agents,
    events: {
      count: ev.count,
      lastSeq: ev.lastSeq,
      lastTs: ev.lastTs,
      actions: ev.actions,
      invalid: ev.invalid,
      tokens: ev.tokens,
      costUsd: ev.costUsd,
      taskUpdates: ev.taskUpdates,
      taskDeliveries: ev.taskDeliveries,
      gatewayErrors: ev.gatewayErrors,
      looks: ev.looks,
      truncations: ev.truncations,
      lastTaskUpdate: ev.lastTaskUpdate,
      error: state.events.lastError,
      tailResets: state.events.resetCount,
    },
    world: {
      ready: worldReady,
      source: world.source, // container | dir
      dir: world.dir,
      state: world.lastError ? 'error' : worldSynced ? (world.files.size ? 'ready' : 'empty') : 'syncing',
      files: world.files.size,
      bytes: world.totalBytes,
      hash: world.hash,
      entry,
      versions: world.versions,
      versionFile: world.versionFile,
      syncedAt: world.syncedAt,
      syncCount: world.syncCount,
      syncDurationMs: world.syncDurationMs,
      syncMs: resolved.syncMs,
      syncing: !!world.inflight,
      error: world.lastError,
    },
    preview: {
      entry,
      url: previewUrl,
      hash: world.hash,
      files: world.files.size,
      source: world.source,
      query: world.hash ? `?v=${world.hash.slice(0, 16)}` : '',
    },
    taskFile: {
      path: taskFile.path,
      exists: taskFile.exists,
      mtime: taskFile.mtime,
      sha256: taskFile.sha256,
      chars: taskFile.chars,
      bytes: taskFile.bytes,
      error: taskFile.error,
      lastCommand: taskFile.lastCommand,
      source: taskFile.exists ? 'task-file' : cfg && cfg.task ? 'run-config' : 'none',
      hotUpdate: !!(cfg && cfg.taskFile),
      runnerTaskFile: cfg && cfg.taskFile ? String(cfg.taskFile) : null,
      warning: cfg && cfg.taskFile ? null : '当前 run 未启用热更新，提交只写文件、不会注入',
    },
    commands: state.commands.recent(8),
    latestEvents: state.events.recent.slice(-30).map(displayEvent),
  };
}

// --------------------------------------------------------------- SSE / tick --

function sseWrite(res, obj) {
  try {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  } catch {
    /* client gone */
  }
}

function broadcast(obj) {
  for (const res of state.sseClients) sseWrite(res, obj);
}

async function tick() {
  state.tickCount += 1;
  const { events, reset } = state.events.poll();
  if (events.length) {
    state.newEvents.push(...events);
    if (state.newEvents.length > 500) state.newEvents.splice(0, state.newEvents.length - 500);
  }
  const now = Date.now();
  if (now - state.lastContainerCheck >= CONTAINER_CHECK_MS) {
    state.lastContainerCheck = now;
    await checkContainer();
  }
  refreshRunConfig();
  const status = buildStatus();
  const payload = {
    type: 'tick',
    t: now,
    status,
    events: state.newEvents.map(displayEvent),
    reset,
  };
  state.newEvents = [];
  state.lastTickAt = now;
  if (state.sseClients.size) {
    state.sseBroadcastCount += 1;
    broadcast(payload);
  }
}

let ticking = false;
function safeTick() {
  if (ticking) return;
  ticking = true;
  tick()
    .catch((err) => console.error('[control-room] tick 出错：', err && err.message ? err.message : err))
    .finally(() => {
      ticking = false;
    });
}

// ------------------------------------------------------------------- HTTP ---

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(res, code, obj) {
  const body = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
  cors(res);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, code, text, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text, 'utf8');
  cors(res);
  res.writeHead(code, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) {
        reject(new Error(`请求体超过 ${limit} 字节`));
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function worldFileFor(relPath) {
  const world = state.world;
  if (!world.files.size) return null;
  if (relPath == null || relPath === '' || relPath === '/') {
    if (!world.entry) return null;
    return { path: world.entry, buf: world.files.get(world.entry) };
  }
  const p = normalizeWorldPath(relPath);
  if (p == null || p === '') return null; // 越界
  const direct = world.files.get(p);
  if (direct) return { path: p, buf: direct };
  const index = world.files.get(`${p}/index.html`);
  if (index) return { path: `${p}/index.html`, buf: index };
  return null;
}

function previewRelPathFromUrl(pathname) {
  let rel = pathname.slice('/preview'.length);
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* 非法百分号编码：按原文处理 */
  }
  rel = rel.replace(/\\/g, '/');
  if (rel === '' || rel === '/') return '';
  return rel;
}

async function servePreview(req, res) {
  if (state.world.syncCount === 0) {
    // 首次请求等第一次同步（最多 30s），避免刚启动时 404
    await Promise.race([state.world.firstSync, new Promise((r) => setTimeout(r, 30_000))]);
  }
  const urlPath = previewRelPathFromUrl(new URL(req.url, 'http://localhost').pathname);
  const found = worldFileFor(urlPath);
  if (!found) {
    return sendText(
      res,
      404,
      `404 世界文件不存在：${urlPath || state.world.entry || '(entry)'}\n${state.world.lastError || ''}\n`,
    );
  }
  let body = found.buf;
  const isAliasEntry = urlPath === '' && found.path === state.world.entry;
  if (isAliasEntry && /text\/html/i.test(contentType(found.path))) {
    body = injectBaseHref(body, found.path);
  }
  res.writeHead(200, {
    'Content-Type': contentType(found.path),
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-World-Hash': state.world.hash || '',
    'X-World-Path': encodeURIComponent(found.path),
  });
  res.end(body);
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  if (req.method === 'GET' && pathname === '/api/status') {
    state.events.poll();
    return sendJson(res, 200, buildStatus());
  }
  if (req.method === 'GET' && pathname === '/api/task') {
    return sendJson(res, 200, buildTaskInfo());
  }
  if (req.method === 'GET' && pathname === '/api/preview') {
    if (state.world.syncCount === 0) {
      await Promise.race([state.world.firstSync, new Promise((r) => setTimeout(r, 30_000))]);
    }
    const files = [...state.world.files.entries()]
      .map(([p, b]) => ({ path: p, size: b.length }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    return sendJson(res, 200, {
      ok: state.world.syncCount > 0 && !state.world.lastError,
      source: state.world.source,
      dir: state.world.dir,
      entry: state.world.entry,
      url: state.world.entry ? `/preview/${encodeWorldPath(state.world.entry)}` : null,
      hash: state.world.hash,
      files,
      count: files.length,
      bytes: state.world.totalBytes,
      versions: state.world.versions,
      versionFile: state.world.versionFile,
      syncedAt: state.world.syncedAt,
      error: state.world.lastError,
    });
  }
  if (req.method === 'GET' && pathname === '/api/events') {
    const limit = Math.min(1000, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100));
    const recent = state.events.recent.slice(-Math.max(limit, 30));
    return sendJson(res, 200, {
      ok: true,
      events: recent.slice(-limit).map(displayEvent),
      count: state.events.stats.count,
      lastSeq: state.events.stats.lastSeq,
    });
  }
  if (req.method === 'GET' && pathname === '/api/commands') {
    const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20));
    return sendJson(res, 200, { ok: true, taskFile: state.commands.taskFile, commands: state.commands.recent(limit) });
  }
  if (req.method === 'POST' && pathname === '/api/command') {
    let body;
    try {
      const raw = await readBody(req);
      body = raw ? JSON.parse(raw) : {};
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${oneLine(err.message, 120)}` });
    }
    const text = body && typeof body.text === 'string' ? body.text : null;
    if (text == null) return sendJson(res, 400, { ok: false, error: 'body 需要 {"text": "..."}' });
    try {
      const before = buildTaskInfo();
      const rec = await state.commands.send(text, 'api');
      state.events.poll();
      const after = buildTaskInfo();
      return sendJson(res, 200, {
        ok: true,
        sha256: rec.sha256,
        previousSha256: before.sha256,
        changed: !before.sha256 || before.sha256 !== rec.sha256,
        at: rec.at,
        chars: rec.chars,
        bytes: rec.bytes,
        hotUpdate: after.hotUpdate,
        warning: after.warning,
        taskFile: state.commands.taskFile,
        command: rec,
        task: after,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: oneLine(err.message, 240) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/refresh') {
    await state.world.sync();
    state.events.poll();
    const status = buildStatus();
    return sendJson(res, 200, {
      ok: !!status.world.hash,
      status,
      hash: status.world.hash,
      entry: status.world.entry,
      url: status.preview.url,
      error: status.world.error,
    });
  }
  if (req.method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) });
  }
  return sendJson(res, 404, { ok: false, error: `未知接口：${req.method} ${pathname}` });
}

function serveSse(req, res) {
  cors(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.socket) res.socket.setTimeout(0);
  res.write('retry: 2000\n\n');
  state.sseClients.add(res);
  state.events.poll();
  const hello = {
    type: 'hello',
    t: Date.now(),
    status: buildStatus(),
    recentEvents: state.events.recent.slice(-200).map(displayEvent),
  };
  sseWrite(res, hello);
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, 25_000);
  if (ping.unref) ping.unref();
  const cleanup = () => {
    clearInterval(ping);
    state.sseClients.delete(res);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

const server = http.createServer((req, res) => {
  state.requestCount += 1;
  const start = Date.now();
  res.on('finish', () => {
    if (process.env.CONTROL_ROOM_ACCESS_LOG) {
      console.log(`[http] ${req.method} ${req.url} ${res.statusCode} ${Date.now() - start}ms`);
    }
  });
  (async () => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS') {
      cors(res);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(PAGE_FILE);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-store',
        });
        return res.end(html);
      } catch (err) {
        return sendText(res, 500, `读取 page.html 失败：${err.message}`);
      }
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      return serveSse(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) });
    }
    if (url.pathname.startsWith('/api/')) {
      return handleApi(req, res, url);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/preview/')) {
      return servePreview(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/preview') {
      return servePreview(req, res);
    }
    return sendJson(res, 404, { ok: false, error: `404 ${req.method} ${url.pathname}` });
  })().catch((err) => {
    console.error('[control-room] 请求处理失败：', err);
    try {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: oneLine(err.message, 240) });
      else res.end();
    } catch {
      /* ignore */
    }
  });
});

// -------------------------------------------------------------------- boot ---

async function main() {
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────────────────┐');
  console.log('  │  实验控制室 control-room ' + VERSION.padEnd(38) + '│');
  console.log('  └──────────────────────────────────────────────────────────────┘');
  console.log(`  run        : ${resolved.runDir || '（未找到 run，看板将显示 offline）'}`);
  console.log(`  container  : ${resolved.container || '（未知）'}  [来源: ${resolved.containerSource}]`);
  console.log(`  task file  : ${resolved.taskFile}`);
  if (resolved.worldDir) {
    console.log(`  world 来源 : 本地目录 dir  ${resolved.worldDir}（每 ${resolved.syncMs}ms 重扫）`);
  } else {
    console.log(`  world 来源 : 容器 container（每 ${resolved.syncMs}ms docker exec tar -C ${WORLD_ROOT}）`);
  }
  console.log(`  监听       : http://${opts.bind}:${opts.port}/`);

  if (!resolved.worldDir && resolved.container) {
    await checkContainer();
    console.log(`  容器状态   : ${state.container.state}${state.container.error ? `（${state.container.error}）` : ''}`);
  } else if (!resolved.worldDir) {
    console.warn('  [warn] 没有容器名：状态会显示 offline，预览/世界文件为空。可用 --container 或 --world-dir 指定。');
  } else if (resolved.container) {
    await checkContainer();
    console.log(`  容器状态   : ${state.container.state}（仅展示；世界来自 --world-dir）`);
  }

  state.events.poll(); // 先把已有 events.jsonl 全量读进来，/api/status 一启动就准
  console.log(`  事件       : ${state.events.stats.count} 条${state.events.stats.lastSeq != null ? `（lastSeq=${state.events.stats.lastSeq}）` : ''}`);

  state.world.start();

  setInterval(safeTick, 1000);
  safeTick();

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') die(`端口 ${opts.port} 已被占用（换 --port）`);
    die(`HTTP server 出错：${err && err.message ? err.message : err}`);
  });

  server.listen(opts.port, opts.bind, () => {
    console.log('');
    console.log(`  ✔ 控制室已启动： http://${opts.bind}:${opts.port}/`);
    console.log(`    API: /api/status · /api/task · /api/preview · /api/commands · /api/stream(SSE) · POST /api/command · POST /api/refresh`);
    console.log('');
  });

  const shutdown = () => {
    console.log('\n[control-room] 收到退出信号，正在关闭…');
    state.world.stop();
    for (const res of state.sseClients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[control-room] 启动失败：', err);
  process.exit(1);
});
