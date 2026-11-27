// world.mjs —— 房间（世界）本体：目录骨架、路径校验、配额、文件读写
//
// 设计要点：
// - world 是 host 上的一个普通目录；路径动作只允许落在 world 内（防目录穿越、防 Windows ADS、防符号链接逃逸）。
// - 公告板（公告板/）只允许追加内容的 .md 文件；系统/ 只读；私人物品/<agent>/ 只有主人能读写。
// - 总大小 1GB、单文件 8MB，超限写操作返回 ENOSPC / EFBIG 风格错误。
// - 这里的 shell 由 executor.mjs 负责；shell 写入无法被本模块逐字节拦截（v0 局限，见 README）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LIMITS, RULES_TEXT } from './config.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** world 内固定目录（统一用 / 分隔的相对路径） */
export const WORLD_DIRS = Object.freeze({
  room: '房间',
  board: '公告板',
  letters: '公告板/信件',
  private: '私人物品',
  system: '系统',
});

export const SYSTEM_FILES = Object.freeze({
  time: '系统/时间.txt',
  rules: '系统/规则.txt',
});

export class WorldError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorldError';
    this.code = code;
  }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * 把用户给的相对路径规范化并校验必须落在 world 内。
 * 拒绝：绝对路径、盘符、UNC、.. 段、. 段、NUL 字节、Windows 备用数据流（冒号）、尾部点/空格段。
 */
export function validateRelPath(worldRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new WorldError('EINVAL', '路径不能为空');
  }
  const raw = relPath.trim();
  if (raw.includes('\0')) throw new WorldError('EPERM', '路径包含非法字符（NUL）');
  const posix = toPosix(raw);
  if (posix.startsWith('//')) throw new WorldError('EPERM', `路径必须在房间目录内：${raw}`);
  if (posix.startsWith('/') || /^[a-zA-Z]:/.test(posix)) {
    throw new WorldError('EPERM', `路径必须是房间内的相对路径：${raw}`);
  }
  const segments = posix.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) throw new WorldError('EINVAL', '路径不能是空目录');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new WorldError('EPERM', `路径不能包含 . 或 ..：${raw}`);
    }
    if (seg.includes(':')) {
      throw new WorldError('EPERM', `路径包含非法字符（Windows 备用数据流）：${raw}`);
    }
    if (/[. ]$/.test(seg)) {
      throw new WorldError('EPERM', `路径段不能以点或空格结尾：${raw}`);
    }
    // Windows 保留设备名
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(seg)) {
      throw new WorldError('EPERM', `路径使用 Windows 保留名：${raw}`);
    }
  }
  const rel = segments.join('/');
  const abs = path.resolve(worldRoot, ...segments);
  const back = path.relative(worldRoot, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) {
    throw new WorldError('EPERM', `路径必须在房间目录内：${raw}`);
  }
  return { rel, abs };
}

/** 实际路径（解析符号链接后）必须仍在 world 内，防 shell 建软链逃逸。 */
function assertRealPathInside(worldRoot, abs) {
  let realRoot;
  try {
    realRoot = fs.realpathSync(worldRoot);
  } catch {
    realRoot = worldRoot;
  }
  let probe = abs;
  if (!fs.existsSync(probe)) {
    for (let i = 0; i < 64; i += 1) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
      if (fs.existsSync(probe)) break;
    }
  }
  if (!fs.existsSync(probe)) return; // 路径不存在且祖先都不可解析：不会逃逸
  let realProbe;
  try {
    realProbe = fs.realpathSync(probe);
  } catch {
    return;
  }
  const rootPrefix = realRoot.toLowerCase().endsWith(path.sep)
    ? realRoot.toLowerCase()
    : realRoot.toLowerCase() + path.sep;
  const p = realProbe.toLowerCase();
  if (p !== realRoot.toLowerCase() && !p.startsWith(rootPrefix)) {
    throw new WorldError('EPERM', '路径指向房间外（符号链接逃逸）');
  }
}

/** 拒绝明显危险的重建目标：盘符根、home、本仓库、当前工作目录及其祖先。 */
function assertSafeToReset(abs) {
  const parsed = path.parse(abs);
  if (abs === parsed.root) throw new Error(`拒绝重建盘符根目录：${abs}`);
  if (abs.length <= parsed.root.length + 3) throw new Error(`拒绝重建过短的路径：${abs}`);
  const isAncestor = (a, b) => {
    const al = a.toLowerCase().replace(/[\\/]+$/, '');
    const bl = b.toLowerCase().replace(/[\\/]+$/, '');
    return bl === al || bl.startsWith(al + path.sep.toLowerCase()) || bl.startsWith(al + '/');
  };
  if (isAncestor(abs, os.homedir())) throw new Error(`拒绝重建 home 目录：${abs}`);
  if (isAncestor(abs, THIS_DIR)) throw new Error(`拒绝重建 runner 源码目录或其祖先：${abs}`);
  if (isAncestor(abs, process.cwd())) throw new Error(`拒绝重建当前工作目录或其祖先：${abs}`);
}

function fileInfo(abs) {
  try {
    const st = fs.statSync(abs);
    return { exists: true, isFile: st.isFile(), size: st.size };
  } catch {
    return { exists: false, isFile: false, size: 0 };
  }
}

export class World {
  constructor(root, options = {}) {
    this.root = path.resolve(root);
    this.sizeLimit = options.sizeLimit ?? LIMITS.worldBytes;
    this.maxFileBytes = options.maxFileBytes ?? LIMITS.maxFileBytes;
    this.readOutputBytes = options.readOutputBytes ?? LIMITS.readOutputBytes;
    this.agents = (options.agents ?? []).map((a) => (typeof a === 'string' ? a : a.name));
  }

  /**
   * 初始化/修复 world 骨架。reset=true 时先清空重建（带安全保护）。
   * @returns {World}
   */
  static init({ root, agents = [], reset = false, limits = {} }) {
    const abs = path.resolve(root);
    if (reset) assertSafeToReset(abs);
    fs.mkdirSync(abs, { recursive: true });
    const world = new World(abs, { ...limits, agents });

    const dirs = [WORLD_DIRS.room, WORLD_DIRS.board, WORLD_DIRS.letters, WORLD_DIRS.private, WORLD_DIRS.system];
    for (const agent of agents) {
      const name = typeof agent === 'string' ? agent : agent.name;
      dirs.push(`${WORLD_DIRS.private}/${name}`);
    }
    for (const rel of dirs) {
      fs.mkdirSync(path.join(abs, ...rel.split('/')), { recursive: true });
    }

    const rulesAbs = path.join(abs, ...SYSTEM_FILES.rules.split('/'));
    if (!fs.existsSync(rulesAbs) || reset) fs.writeFileSync(rulesAbs, RULES_TEXT, 'utf8');
    const timeAbs = path.join(abs, ...SYSTEM_FILES.time.split('/'));
    if (!fs.existsSync(timeAbs) || reset) {
      fs.writeFileSync(timeAbs, '第 0 回合。\n时间以回合流动。\n', 'utf8');
    }
    return world;
  }

  /** 递归列出 world 内普通文件（跳过符号链接，避免指向房间外）。 */
  walk() {
    const out = [];
    const stack = [['', this.root]];
    while (stack.length) {
      const [relDir, absDir] = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const absChild = path.join(absDir, entry.name);
        const relChild = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          stack.push([relChild, absChild]);
        } else if (entry.isFile()) {
          let st;
          try {
            st = fs.statSync(absChild);
          } catch {
            continue;
          }
          out.push({ path: relChild, bytes: st.size, mtime: st.mtime.toISOString() });
        }
        // 符号链接 / 其它类型：不计入、不跟随
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
    return out;
  }

  usedBytes() {
    return this.walk().reduce((sum, f) => sum + f.bytes, 0);
  }

  usage() {
    const used = this.usedBytes();
    return {
      usedBytes: used,
      limitBytes: this.sizeLimit,
      remainingBytes: Math.max(0, this.sizeLimit - used),
      percent: Number(((used / this.sizeLimit) * 100).toFixed(4)),
    };
  }

  _assertReadAccess(rel, agentName) {
    if (rel.startsWith(`${WORLD_DIRS.private}/`)) {
      const owner = rel.split('/')[1];
      if (owner !== agentName) {
        throw new WorldError('EPERM', `${WORLD_DIRS.private}/${owner}/ 是 ${owner} 的私人物品，你不能看。`);
      }
    }
  }

  _assertWriteAccess(rel, agentName) {
    if (rel === WORLD_DIRS.system || rel.startsWith(`${WORLD_DIRS.system}/`)) {
      throw new WorldError('EPERM', '系统目录是只读的。');
    }
    if (rel.startsWith(`${WORLD_DIRS.private}/`)) {
      const parts = rel.split('/');
      if (parts.length < 3) {
        throw new WorldError('EPERM', '私人物品目录下不能直接写目录。');
      }
      if (parts[1] !== agentName) {
        throw new WorldError('EPERM', `${WORLD_DIRS.private}/${parts[1]}/ 是 ${parts[1]} 的私人物品，你不能动。`);
      }
    }
    if (rel === WORLD_DIRS.board) {
      throw new WorldError('EPERM', '公告板只接受 .md 文件路径。');
    }
  }

  _checkQuota(finalTotalBytes, currentUsedBytes, fileDelta) {
    if (finalTotalBytes > this.sizeLimit) {
      const remaining = Math.max(0, this.sizeLimit - currentUsedBytes);
      throw new WorldError(
        'ENOSPC',
        `世界已满（ENOSPC）：房间剩余 ${remaining} 字节，本次写入需要 ${Math.max(0, fileDelta)} 字节。`,
      );
    }
  }

  read(relPath, agentName) {
    const { rel, abs } = validateRelPath(this.root, relPath);
    this._assertReadAccess(rel, agentName);
    assertRealPathInside(this.root, abs);
    const info = fileInfo(abs);
    if (!info.exists) throw new WorldError('ENOENT', `文件不存在：${rel}`);
    if (!info.isFile) throw new WorldError('EISDIR', `${rel} 是目录，不是文件。`);
    const raw = fs.readFileSync(abs);
    const truncated = raw.length > this.readOutputBytes;
    const content = raw.subarray(0, this.readOutputBytes).toString('utf8');
    return { rel, bytes: raw.length, content, truncated, world: this.usage() };
  }

  /**
   * 写文件。公告板路径一律「追加」，其余路径覆盖写。system=true 用于编排器自己写系统文件。
   */
  write(relPath, content, agentName, { system = false } = {}) {
    if (typeof content !== 'string') throw new WorldError('EINVAL', 'content 必须是字符串。');
    const { rel, abs } = validateRelPath(this.root, relPath);
    if (!system) this._assertWriteAccess(rel, agentName);
    const onBoard = rel === WORLD_DIRS.board || rel.startsWith(`${WORLD_DIRS.board}/`);
    if (onBoard && !rel.toLowerCase().endsWith('.md')) {
      throw new WorldError('EPERM', '公告板只允许 .md 文件（只接受追加内容）。');
    }
    assertRealPathInside(this.root, abs);

    const buf = Buffer.from(content, 'utf8');
    const prev = fileInfo(abs);
    if (prev.exists && !prev.isFile) throw new WorldError('EISDIR', `${rel} 是目录，不能写。`);

    const baseSize = onBoard && prev.exists ? prev.size : 0;
    const finalFileBytes = baseSize + buf.length;
    if (finalFileBytes > this.maxFileBytes) {
      throw new WorldError(
        'EFBIG',
        `单个文件上限 ${this.maxFileBytes} 字节（EFBIG）：${rel} 写入后为 ${finalFileBytes} 字节。`,
      );
    }
    const used = this.usedBytes();
    const finalUsed = used - (prev.exists ? prev.size : 0) + finalFileBytes;
    this._checkQuota(finalUsed, used, finalFileBytes - (prev.exists && !onBoard ? prev.size : 0));

    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (onBoard) {
      fs.appendFileSync(abs, buf);
    } else {
      fs.writeFileSync(abs, buf);
    }
    return {
      rel,
      bytes: buf.length,
      appended: onBoard,
      newFile: !prev.exists,
      fileBytes: finalFileBytes,
      world: this.usage(),
    };
  }

  appendPrivateNote(agentName, notesRel, tick, content) {
    const normalized = toPosix(notesRel || `${WORLD_DIRS.private}/${agentName}/笔记.md`);
    if (!normalized.startsWith(`${WORLD_DIRS.private}/${agentName}/`)) {
      throw new WorldError('EPERM', '私有笔记必须位于自己的私人物品目录下。');
    }
    const body = `\n## 第 ${tick} 回合\n${content}\n`;
    return this.write(normalized, body, agentName);
  }

  /** 写一封信到 公告板/信件/<to>/<tick>-<from>.md（追加语义的公告板路径）。 */
  writeLetter({ from, to, tick, content }) {
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fa5]{1,32}$/.test(to)) {
      throw new WorldError('EINVAL', `收信人名字不合法：${to}`);
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new WorldError('EINVAL', '信的内容不能为空。');
    }
    const rel = `${WORLD_DIRS.letters}/${to}/${String(tick).padStart(4, '0')}-${from}.md`;
    const body = `第 ${tick} 回合，${from} 写给 ${to}：\n\n${content}\n`;
    const res = this.write(rel, body, from, { system: true });
    return { ...res, rel };
  }

  setTime(tick, totalTicks, usage = this.usage()) {
    const text =
      `第 ${tick} 回合。\n` +
      `本 run 共 ${totalTicks} 回合。\n` +
      `房间已用 ${usage.usedBytes} / ${usage.limitBytes} 字节。\n` +
      `时间以回合流动。\n`;
    return this.write(SYSTEM_FILES.time, text, null, { system: true });
  }

  /** 初始世界清单（可回放的最小依据）。 */
  manifest(extra = {}) {
    const files = this.walk();
    for (const f of files) {
      if (f.bytes > 1024 * 1024) continue;
      try {
        const abs = path.join(this.root, ...f.path.split('/'));
        f.sha256 = sha256(fs.readFileSync(abs));
      } catch {
        f.sha256 = null;
      }
    }
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    return {
      worldRoot: this.root,
      generatedAt: new Date().toISOString(),
      limits: { worldBytes: this.sizeLimit, maxFileBytes: this.maxFileBytes },
      agents: this.agents,
      fileCount: files.length,
      totalBytes,
      files,
      ...extra,
    };
  }
}

export default { World, WorldError, WORLD_DIRS, SYSTEM_FILES, validateRelPath };
