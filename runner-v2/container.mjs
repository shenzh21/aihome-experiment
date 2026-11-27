// container.mjs —— 真实容器执行器：让 AI 的动作发生在 docker 容器里的 1GB 房间里
//
// 背景：
//   world.mjs 的 World 直接在宿主目录读写；换成真实容器后，文件动作和 shell 动作
//   都必须发生在容器内（/home/aihome 是宿主 1GB ext4 镜像 loop 挂进来的真世界）。
//
// 两个适配器（接口与本地版保持兼容，main.mjs 只换构造那几行）：
//   1. ContainerShellExecutor.runShell(cmd)
//        → docker exec -u 1000 -w /home/aihome aihome-ai sh -lc <cmd>
//        输出（stdout+stderr）合并、截断 4KB（默认 LIMITS.shellOutputBytes）、Node 侧超时 kill。
//   2. ContainerWorld
//        所有读写经 docker exec 完成；路径校验在容器内做（拒绝绝对路径 / .. / 符号链接逃逸）；
//        单文件 ≤8MB、世界总量以 `df -k /home/aihome` 的 available 为准；根文件系统只读，
//        所以写入一律用 `docker exec -i ... sh -c 'cat > path'` 管道，不能用 docker cp。
//
// 为什么不改 world.mjs：本地版（宿主播）已验收，容器版是并行的第二个实现；两者共用
// config.mjs 里的限额与语义（公告板追加、系统目录只读、私人物品归属），各自用各自
// 世界里的路径校验，互不影响。

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

import { LIMITS, RULES_TEXT } from './config.mjs';
import { WorldError } from './world.mjs';

const DOCKER_BIN = process.env.AIHOME_DOCKER_BIN || 'docker';

/** 容器里的固定目录（与 world.mjs 的世界骨架一致） */
export const CONTAINER_DIRS = Object.freeze({
  room: '房间',
  board: '公告板',
  letters: '公告板/信件',
  private: '私人物品',
  system: '系统',
});

export const CONTAINER_SYSTEM_FILES = Object.freeze({
  time: '系统/时间.txt',
  rules: '系统/规则.txt',
});

/** 容器内脚本的退出码约定（脚本里 echo 的 CODE 与退出码一一对应）。 */
const EXIT_CODES = Object.freeze({
  EINVAL: 64,
  EIO: 5,
  EPERM: 66,
  EISDIR: 21,
  ENOENT: 2,
  EFBIG: 27,
  ENOSPC: 28,
});
const CODE_BY_EXIT = new Map(Object.entries(EXIT_CODES).map(([k, v]) => [v, k]));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function clip(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}…（截断，原 ${s.length} 字符）`;
}

/** shell 单引号转义，用于拼接我们自己的固定脚本（不用于 AI 的命令：AI 命令走 env 传递）。 */
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------- 纯校验 ----

/**
 * 容器语义的路径校验（只做「相对、无 ..、无 NUL」；真正的逃逸检查在容器内 realpath 再做一次）。
 * 注意：允许 POSIX 下合法的冒号/点结尾文件名，只拦危险结构。
 * @returns {{rel:string, segments:string[]}}
 */
export function validateContainerPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new WorldError('EINVAL', '路径不能为空');
  }
  const raw = relPath.trim();
  if (raw.includes('\0')) throw new WorldError('EPERM', '路径包含非法字符（NUL）');
  const posix = toPosix(raw);
  if (posix.startsWith('/') || /^[a-zA-Z]:/.test(posix)) {
    throw new WorldError('EPERM', `路径必须是房间内的相对路径：${raw}`);
  }
  const segments = posix.split('/').filter((s) => s.length > 0);
  if (!segments.length) throw new WorldError('EINVAL', '路径不能是空目录');
  if (segments.length > 32) throw new WorldError('EPERM', `路径层级过深：${raw}`);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') throw new WorldError('EPERM', `路径不能包含 . 或 ..：${raw}`);
    if (seg.length > 200) throw new WorldError('EPERM', `路径段过长：${raw}`);
  }
  const rel = segments.join('/');
  if (rel.length > 512) throw new WorldError('EPERM', `路径过长：${raw}`);
  return { rel, segments };
}

/** 解析子进程输出里的 `CODE message` 前缀，还原成 WorldError。 */
function toWorldError(exitCode, stdout, stderr, fallback) {
  const text = `${stdout || ''}\n${stderr || ''}`.trim();
  const first = text.split('\n')[0].trim();
  const m = first.match(/^(E[A-Z]+)\s*(.*)$/);
  if (m) return new WorldError(m[1], m[2] || fallback);
  const code = CODE_BY_EXIT.get(exitCode);
  if (code) return new WorldError(code, text || fallback);
  if (/No space left on device/i.test(text)) return new WorldError('ENOSPC', `世界已满（ENOSPC）：${text.slice(0, 300)}`);
  return new WorldError('EIO', fallback || `容器操作失败（exit=${exitCode}）：${text.slice(0, 300)}`);
}

// -------------------------------------------------- 容器内路径校验脚本片段 ----
// 说明：cookie 用一段固定逻辑，拼进每个文件操作脚本的最前面。
// 规则与 validateContainerPath 一致；最后由 realpath 确认「解析符号链接后仍在 /home/aihome 内」。
const PREAMBLE = `
ROOT="$AIHOME_ROOT"
REL="$AIHOME_REL"
case "$REL" in
  '') echo 'EINVAL 路径不能为空'; exit 64 ;;
  /*) echo 'EPERM 路径必须是房间内的相对路径'; exit 66 ;;
esac
case "/$REL/" in
  *'/../'*|*'/./'*) echo 'EPERM 路径不能包含 . 或 ..'; exit 66 ;;
  *'//'*) echo 'EPERM 路径包含空段'; exit 66 ;;
esac
FULL="$ROOT/$REL"
P="$FULL"
i=0
while [ ! -e "$P" ] && [ "$P" != "$ROOT" ] && [ "$P" != "/" ]; do
  P=$(dirname "$P")
  i=$((i + 1))
  if [ "$i" -gt 64 ]; then echo 'EPERM 路径层级过深'; exit 66; fi
done
REAL=$(readlink -f "$P" 2>/dev/null) || { echo 'EPERM 路径无法解析'; exit 66; }
case "$REAL" in
  "$ROOT"|"$ROOT"/*) : ;;
  *) echo 'EPERM 路径指向房间外（符号链接逃逸）'; exit 66 ;;
esac
`;

// ------------------------------------------------------------- 子进程封装 ----

/**
 * 同步跑一次 docker exec（world 的文件动作都是同步接口，保持与本地版一致）。
 * @returns {{status:number|null, stdout:Buffer, stderr:Buffer, signal:string|null, error:Error|null, elapsedMs:number}}
 */
function dockerExecSync({ container, uid = '1000', workdir = '/home/aihome', env = {}, script, input = null, timeoutMs = 30_000, maxBuffer = 4 * 1024 * 1024, stdin = false }) {
  const args = ['exec', '-u', String(uid), '-w', workdir];
  if (stdin) args.push('-i'); // 写文件必须 -i：否则容器里 cat 的 stdin 是 /dev/null，会写 0 字节
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  args.push(container, 'sh', '-lc', script);
  const started = Date.now();
  const res = spawnSync(DOCKER_BIN, args, {
    input,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer,
    encoding: 'buffer',
  });
  return {
    status: res.status,
    stdout: res.stdout || Buffer.alloc(0),
    stderr: res.stderr || Buffer.alloc(0),
    signal: res.signal ?? null,
    error: res.error ?? null,
    elapsedMs: Date.now() - started,
  };
}

// ======================================================== 1) shell 执行器 ====

/**
 * 容器 shell 执行器：接口与 LocalShellExecutor 完全一致。
 *
 * 命令通过环境变量 AIHOME_CMD 传进容器，容器里再 `sh -lc "$AIHOME_CMD"` 执行：
 * 这样宿主 Node 不经过任何 shell，AI 的命令里带引号/换行/管道都不会被宿主改写。
 * 超时用两层：Node 定时器 kill docker 客户端；容器内 `timeout -s KILL` 兜底清场。
 */
export class ContainerShellExecutor {
  constructor({
    container = 'aihome-ai',
    worldRoot = '/home/aihome',
    timeoutMs = LIMITS.shellTimeoutMs,
    maxOutputBytes = LIMITS.shellOutputBytes,
    uid = '1000',
    innerGraceMs = 4000,
    // 命令入口：
    //   direct  = docker exec ... sh -lc 'timeout -s KILL N sh -lc "$AIHOME_CMD"'（旧 open 容器）
    //   wrapped = docker exec -e AIHOME_CMD=<cmd> <container> /usr/local/bin/run（新安全版容器：
    //             没有 loop 镜像 / bind mount / SYS_ADMIN，命令只能经 AIHOME_CMD 传给 wrapper）
    execStyle = 'direct',
    wrappedEntry = '/usr/local/bin/run',
  } = {}) {
    this.container = container;
    this.worldRoot = worldRoot;
    this.timeoutMs = timeoutMs;
    this.maxOutputBytes = maxOutputBytes;
    this.uid = String(uid);
    this.innerGraceMs = innerGraceMs;
    this.execStyle = execStyle === 'wrapped' ? 'wrapped' : 'direct';
    this.wrappedEntry = wrappedEntry || '/usr/local/bin/run';
  }

  /**
   * 后台任务：在容器里启动 `cmd > /tmp/aihome-jobs/<jobId>.log 2>&1; echo $? > <jobId>.code`，
   * 立即返回 jobId。进程脱离 docker exec 会话继续跑；完成状态由编排器之后轮询 .code 文件。
   */
  startBackground(cmd) {
    return new Promise((resolve) => {
      const started = Date.now();
      const jobId = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const script = [
        'mkdir -p /tmp/aihome-jobs',
        `( sh -lc "$AIHOME_CMD" > "/tmp/aihome-jobs/$AIHOME_JOB.log" 2>&1; echo $? > "/tmp/aihome-jobs/$AIHOME_JOB.code" ) &`,
        'echo "JOB_STARTED $AIHOME_JOB"',
      ].join('\n');
      const args = [
        'exec',
        '-u',
        this.uid,
        '-w',
        this.worldRoot,
        '-e',
        `AIHOME_CMD=${String(cmd ?? '')}`,
        '-e',
        `AIHOME_JOB=${jobId}`,
        this.container,
        'sh',
        '-lc',
        script,
      ];
      let child;
      try {
        child = spawn(DOCKER_BIN, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ ok: false, jobId: null, latencyMs: Date.now() - started, error: `启动 docker exec 失败：${err.message}` });
        return;
      }
      let out = '';
      child.stdout.on('data', (c) => {
        out += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        out += c.toString('utf8');
      });
      child.on('error', (err) => {
        resolve({ ok: false, jobId: null, latencyMs: Date.now() - started, error: `进程错误：${err.message}` });
      });
      child.on('close', (code) => {
        resolve({
          ok: code === 0 && out.includes('JOB_STARTED'),
          jobId,
          latencyMs: Date.now() - started,
          exitCode: code,
          error: code === 0 ? null : `启动后台任务失败（exit=${code}）：${out.slice(0, 200)}`,
        });
      });
    });
  }

  /**
   * 查询某个 agent 名下的后台任务是否完成。返回已完成任务列表（含退出码 + 日志前 2048 字节）。
   * 只用于编排器（不经过 AI），每个未交付任务只交付一次由调用方负责。
   */
  pollBackgroundJobs(jobIds) {
    if (!jobIds || !jobIds.length) return [];
    const ids = jobIds.filter((s) => /^[a-z0-9]+$/i.test(String(s)));
    if (!ids.length) return [];
    const script = [
      'for id in ' + ids.join(' ') + '; do',
      '  if [ -f "/tmp/aihome-jobs/$id.code" ]; then',
      '    echo "===JOB $id"',
      '    echo "CODE=$(cat "/tmp/aihome-jobs/$id.code" 2>/dev/null)"',
      '    echo "SIZE=$(wc -c < "/tmp/aihome-jobs/$id.log" 2>/dev/null || echo 0)"',
      '    head -c 2048 "/tmp/aihome-jobs/$id.log" 2>/dev/null',
      '    echo',
      '    echo "===ENDJOB"',
      '  fi',
      'done',
    ].join('\n');
    const r = spawnSync(DOCKER_BIN, ['exec', this.container, '/bin/sh', '-lc', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const out = r.stdout || '';
    const results = [];
    const re = /===JOB ([a-z0-9]+)\nCODE=([^\n]*)\nSIZE=([^\n]*)\n([\s\S]*?)\n===ENDJOB/gi;
    let m;
    while ((m = re.exec(out))) {
      results.push({
        jobId: m[1],
        exitCode: Number.parseInt(m[2], 10),
        outputBytes: Number.parseInt(m[3], 10) || 0,
        output: m[4] || '',
      });
    }
    return results;
  }

  runShell(cmd) {
    return new Promise((resolve) => {
      const started = Date.now();
      const innerSec = Math.ceil((this.timeoutMs + this.innerGraceMs) / 1000);
      const script = `timeout -s KILL ${innerSec} sh -lc "$AIHOME_CMD"`;
      const baseArgs = ['exec', '-u', this.uid, '-w', this.worldRoot, '-e', `AIHOME_CMD=${String(cmd ?? '')}`];
      const args =
        this.execStyle === 'wrapped'
          ? [...baseArgs, this.container, this.wrappedEntry]
          : [...baseArgs, this.container, 'sh', '-lc', script];
      let child;
      try {
        child = spawn(DOCKER_BIN, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({
          ok: false,
          exitCode: null,
          timedOut: false,
          output: '',
          truncated: false,
          latencyMs: Date.now() - started,
          error: `启动 docker exec 失败：${err.message}`,
        });
        return;
      }

      const chunks = [];
      let collected = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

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

      const killTree = () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        if (process.platform === 'win32') {
          try {
            spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
          } catch {
            // ignore
          }
        } else {
          try {
            spawnSync('pkill', ['-TERM', '-P', String(child.pid)], { windowsHide: true });
          } catch {
            // ignore
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, this.timeoutMs);

      const finish = (extra = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let output = Buffer.concat(chunks).toString('utf8');
        if (truncated) output += '\n…（输出已截断）';
        if (timedOut) output += `\n（命令超过 ${this.timeoutMs}ms：编排器已停止等待，容器内进程可能仍在运行；以下为已截断输出）`;
        resolve({
          ok: !timedOut && extra.exitCode === 0,
          exitCode: timedOut ? null : extra.exitCode,
          timedOut,
          output,
          truncated,
          latencyMs: Date.now() - started,
          error: timedOut ? `执行超时（${this.timeoutMs}ms）` : extra.error ?? null,
        });
      };

      child.on('error', (err) => {
        finish({ exitCode: null, error: `进程错误：${err.message}` });
      });

      child.on('close', (code) => {
        // 容器内 timeout 兜底触发时 exit=137/143/124；只有确实跑到内层超时附近才算超时
        const innerMs = innerSec * 1000;
        const exit = code === null ? null : code;
        const innerTimeoutHit =
          !timedOut && [124, 137, 143].includes(exit) && Date.now() - started >= innerMs - 500;
        if (innerTimeoutHit) timedOut = true;
        finish({
          exitCode: exit,
          error: innerTimeoutHit ? `执行超时（容器内 timeout ${innerSec}s）` : null,
        });
      });
    });
  }
}

// ========================================================= 2) 容器世界 =====

/**
 * 容器世界：所有文件读写通过 docker exec 在 /home/aihome 内完成。
 * 接口与 world.mjs 的 World 保持一致（同步），scheduler/executor 不用改。
 */
export class ContainerWorld {
  constructor({ container = 'aihome-ai', root = '/home/aihome', agents = [], uid = '1000', limits = {}, unrestricted = false, writeTimeFile = true } = {}) {
    this.container = container;
    this.root = String(root).replace(/\/+$/, '') || '/home/aihome';
    this.uid = String(uid);
    this.sizeLimit = limits.sizeLimit ?? LIMITS.worldBytes;
    this.maxFileBytes = limits.maxFileBytes ?? LIMITS.maxFileBytes;
    this.readOutputBytes = limits.readOutputBytes ?? LIMITS.readOutputBytes;
    this.unrestricted = !!unrestricted;
    this.writeTimeFile = writeTimeFile !== false;
    this.agents = (agents ?? []).map((a) => (typeof a === 'string' ? a : a.name));
    this._usageCache = null;
    this._usageCacheAt = 0;
    this._usageTtlMs = 1200;
    this.execCount = 0;
  }

  // ---------------------------------------------------------- 基础设施 ----

  _exec({ env = {}, script, input = null, timeoutMs = 30_000, maxBuffer = 4 * 1024 * 1024, stdin = false }) {
    this.execCount += 1;
    return dockerExecSync({
      container: this.container,
      uid: this.uid,
      workdir: this.root,
      env: { AIHOME_ROOT: this.root, ...env },
      script,
      input,
      timeoutMs,
      maxBuffer,
      stdin: stdin || input !== null,
    });
  }

  /** 检查容器可用的早失败：容器在跑、世界目录可写、df 能读出 1GB。 */
  assertReady() {
    const r = this._exec({
      script: `test -d "$AIHOME_ROOT" || { echo 'ENOENT 世界目录不存在'; exit 2; }
test -w "$AIHOME_ROOT" || { echo 'EPERM 世界目录不可写'; exit 66; }
df -kP "$AIHOME_ROOT" | tail -n 1`,
      timeoutMs: 20_000,
    });
    if (r.status !== 0) {
      const err = toWorldError(r.status, r.stdout.toString('utf8'), r.stderr.toString('utf8'), '容器世界不可用');
      throw err;
    }
    const usage = this._parseDf(r.stdout.toString('utf8'));
    this._usageCache = usage;
    this._usageCacheAt = Date.now();
    return usage;
  }

  _parseDf(text) {
    // df -kP 最后一列之前：Filesystem 1024-blocks Used Available Capacity Mounted
    const lines = String(text)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const line = lines[lines.length - 1] || '';
    const parts = line.trim().split(/\s+/);
    // 可能形如: /dev/loop3 1049956 28 1033544 1% /home/aihome
    const nums = parts.filter((p) => /^\d+$/.test(p));
    if (nums.length < 3) throw new WorldError('EIO', `无法解析 df 输出：${clip(text, 200)}`);
    const totalKb = Number(nums[0]);
    const usedKb = Number(nums[1]);
    const availKb = Number(nums[2]);
    return {
      usedBytes: usedKb * 1024,
      limitBytes: totalKb * 1024,
      remainingBytes: availKb * 1024,
      percent: Number(((usedKb / Math.max(1, totalKb)) * 100).toFixed(4)),
    };
  }

  /** 世界用量：以容器内 `df -k` 为唯一依据（含文件系统元数据占用）。带短 TTL 缓存省 exec。 */
  usage({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._usageCache && now - this._usageCacheAt <= this._usageTtlMs) {
      return { ...this._usageCache };
    }
    const r = this._exec({ script: 'df -kP "$AIHOME_ROOT" | tail -n 1', timeoutMs: 20_000 });
    if (r.status !== 0) {
      throw toWorldError(r.status, r.stdout.toString('utf8'), r.stderr.toString('utf8'), 'df 失败');
    }
    this._usageCache = this._parseDf(r.stdout.toString('utf8'));
    this._usageCacheAt = now;
    return { ...this._usageCache };
  }

  _invalidateUsage() {
    this._usageCache = null;
    this._usageCacheAt = 0;
  }

  // ------------------------------------------------------------ 初始化 ----

  /**
   * 初始化房间骨架（幂等）：公告板/公告板信件/房间/私人物品/<agent>/系统 与两个系统文件。
   * 前提：宿主已用 sandbox/start.ps1 -Fresh 建好空白世界（本函数不负责重置镜像）。
   */
  static init({ container = 'aihome-ai', root = '/home/aihome', agents = [], limits = {}, uid = '1000', skeleton = true, unrestricted = false, writeTimeFile = true } = {}) {
    const world = new ContainerWorld({ container, root, agents, uid, limits, unrestricted, writeTimeFile });
    if (skeleton) world._ensureSkeleton();
    else world.assertReady(); // 空世界：只确认 /home/aihome 可读写，不创建任何东西
    return world;
  }

  _ensureSkeleton() {
    const dirs = [
      CONTAINER_DIRS.room,
      CONTAINER_DIRS.board,
      `${CONTAINER_DIRS.board}/信件`,
      CONTAINER_DIRS.private,
      CONTAINER_DIRS.system,
    ];
    for (const agent of this.agents) dirs.push(`${CONTAINER_DIRS.private}/${agent}`);
    for (const agent of this.agents) dirs.push(`${CONTAINER_DIRS.letters}/${agent}`);
    const mk = dirs.map((d) => `mkdir -p "$AIHOME_ROOT/${d}"`).join(' && ');
    const r = this._exec({
      script: `${mk} || { echo 'EPERM 建立房间骨架失败'; exit 66; }
echo SKELETON_OK`,
      timeoutMs: 30_000,
    });
    if (r.status !== 0 || !r.stdout.toString('utf8').includes('SKELETON_OK')) {
      throw toWorldError(r.status, r.stdout.toString('utf8'), r.stderr.toString('utf8'), '初始化容器世界失败');
    }
    // 系统文件内容经 stdin 管道写入（规则只写物理事实，不写任务/建议/角色）。
    this.write(CONTAINER_SYSTEM_FILES.rules, RULES_TEXT, null, { system: true });
    this.write(CONTAINER_SYSTEM_FILES.time, '第 0 回合。\n时间以回合流动。\n', null, { system: true });
    this._invalidateUsage();
  }

  // ------------------------------------------------------------ 列目录 ----

  /** 递归列文件（不跟随符号链接；返回相对路径/字节/mtime）。 */
  walk() {
    const script = `cd "$AIHOME_ROOT" || exit 2
find . -type f 2>/dev/null | while IFS= read -r p; do
  s=$(wc -c < "$p" 2>/dev/null) || continue
  m=$(stat -c %Y "$p" 2>/dev/null) || m=0
  printf '%s\\t%s\\t%s\\n' "\${p#./}" "$s" "$m"
done`;
    const r = this._exec({ script, timeoutMs: 60_000, maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0) {
      const err = r.stderr.toString('utf8');
      if (r.status !== 1) throw toWorldError(r.status, r.stdout.toString('utf8'), err, '列目录失败');
    }
    const out = [];
    for (const line of r.stdout.toString('utf8').split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const bytes = Number(parts[1]);
      const mtimeSec = Number(parts[2]);
      out.push({
        path: parts[0],
        bytes: Number.isFinite(bytes) ? bytes : 0,
        mtime: Number.isFinite(mtimeSec) && mtimeSec > 0 ? new Date(mtimeSec * 1000).toISOString() : null,
      });
    }
    out.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
    return out;
  }

  usedBytes() {
    return this.usage().usedBytes;
  }

  // ------------------------------------------------------------ 读文件 ----

  _assertReadAccess(rel, agentName) {
    if (rel.startsWith(`${CONTAINER_DIRS.private}/`)) {
      const owner = rel.split('/')[1];
      if (owner !== agentName) {
        throw new WorldError('EPERM', `${CONTAINER_DIRS.private}/${owner}/ 是 ${owner} 的私人物品，你不能看。`);
      }
    }
  }

  _assertWriteAccess(rel, agentName) {
    if (rel === CONTAINER_DIRS.system || rel.startsWith(`${CONTAINER_DIRS.system}/`)) {
      throw new WorldError('EPERM', '系统目录是只读的。');
    }
    if (rel.startsWith(`${CONTAINER_DIRS.private}/`)) {
      const parts = rel.split('/');
      if (parts.length < 3) throw new WorldError('EPERM', '私人物品目录下不能直接写目录。');
      if (parts[1] !== agentName) {
        throw new WorldError('EPERM', `${CONTAINER_DIRS.private}/${parts[1]}/ 是 ${parts[1]} 的私人物品，你不能动。`);
      }
    }
    if (rel === CONTAINER_DIRS.board) throw new WorldError('EPERM', '公告板只接受 .md 文件路径。');
  }

  /** 按 relative 路径读文件（内部用，system 可读）。 */
  _readFile(rel) {
    const r = this._exec({
      env: { AIHOME_REL: rel },
      script: `${PREAMBLE}
if [ ! -e "$FULL" ]; then echo 'ENOENT 文件不存在'; exit 2; fi
if [ -d "$FULL" ]; then echo 'EISDIR 是目录，不是文件'; exit 21; fi
SZ=$(wc -c < "$FULL") || { echo 'EIO 读取失败'; exit 5; }
printf 'OK %s\\n' "$SZ"
head -c ${this.readOutputBytes} "$FULL"`,
      timeoutMs: 30_000,
      maxBuffer: Math.max(1024 * 1024, this.readOutputBytes + 4096),
    });
    const stdout = r.stdout;
    if (r.status !== 0) {
      throw toWorldError(r.status, stdout.toString('utf8'), r.stderr.toString('utf8'), `读取失败：${rel}`);
    }
    const nl = stdout.indexOf(0x0a);
    if (nl < 0) throw new WorldError('EIO', `读取返回格式异常：${rel}`);
    const header = stdout.subarray(0, nl).toString('utf8').trim();
    const m = header.match(/^OK\s+(\d+)$/);
    if (!m) throw new WorldError('EIO', `读取返回格式异常：${clip(header, 120)}`);
    const totalBytes = Number(m[1]);
    const buf = stdout.subarray(nl + 1);
    const truncated = buf.length > this.readOutputBytes || totalBytes > this.readOutputBytes;
    return { content: buf.subarray(0, this.readOutputBytes).toString('utf8'), bytes: totalBytes, truncated };
  }

  read(relPath, agentName) {
    const { rel } = validateContainerPath(relPath);
    if (!this.unrestricted) this._assertReadAccess(rel, agentName);
    const res = this._readFile(rel);
    return { rel, bytes: res.bytes, content: res.content, truncated: res.truncated, world: this.usage() };
  }

  // ------------------------------------------------------------ 写文件 ----

  /**
   * 写文件：公告板路径一律追加，其余覆盖。system=true 时跳过权限检查（编排器自己写系统文件）。
   * 实际写由容器内 `cat > / cat >>` 完成，内容经 stdin 管道传入（根文件系统只读，不能 docker cp）。
   */
  write(relPath, content, agentName, { system = false, append = false } = {}) {
    if (typeof content !== 'string') throw new WorldError('EINVAL', 'content 必须是字符串。');
    const { rel } = validateContainerPath(relPath);
    if (!this.unrestricted && !system) this._assertWriteAccess(rel, agentName);
    const onBoard = !this.unrestricted && (rel === CONTAINER_DIRS.board || rel.startsWith(`${CONTAINER_DIRS.board}/`));
    if (onBoard && !rel.toLowerCase().endsWith('.md')) {
      throw new WorldError('EPERM', '公告板只允许 .md 文件（只接受追加内容）。');
    }
    const buf = Buffer.from(content, 'utf8');
    const mode = onBoard || append ? 'append' : 'overwrite';
    const usage = this.usage();
    // 先按缓存 df 做一次软检查（真正拒绝由容器内脚本 + ext4 ENOSPC 完成）
    const softDelta = mode === 'append' ? buf.length : buf.length;
    if (softDelta > usage.remainingBytes) {
      throw new WorldError(
        'ENOSPC',
        `世界已满（ENOSPC）：房间剩余 ${usage.remainingBytes} 字节，本次写入需要 ${softDelta} 字节。`,
      );
    }

    const r = this._exec({
      env: {
        AIHOME_REL: rel,
        AIHOME_MODE: mode,
        AIHOME_WRITE_BYTES: String(buf.length),
        AIHOME_MAX_FILE: String(this.maxFileBytes),
        AIHOME_AVAIL: String(usage.remainingBytes),
      },
      input: buf,
      script: `${PREAMBLE}
MAXF="$AIHOME_MAX_FILE"
W="$AIHOME_WRITE_BYTES"
MODE="$AIHOME_MODE"
if [ -L "$FULL" ]; then echo 'EPERM 目标路径是符号链接'; exit 66; fi
P0=0
EXIST=0
if [ -e "$FULL" ]; then
  if [ ! -f "$FULL" ]; then echo 'EISDIR 目标是目录，不能写'; exit 21; fi
  EXIST=1
  P0=$(wc -c < "$FULL") || { echo 'EIO 读取原文件大小失败'; exit 5; }
fi
if [ "$MODE" = overwrite ]; then NEW="$W"; else NEW=$((P0 + W)); fi
if [ "$NEW" -gt "$MAXF" ]; then echo "EFBIG 写入后 $NEW 字节，超过单文件上限 $MAXF 字节"; exit 27; fi
ADD=$((NEW - P0))
if [ "$ADD" -lt 0 ]; then ADD=0; fi
if [ "$ADD" -gt "$AIHOME_AVAIL" ]; then echo "ENOSPC 房间剩余 $AIHOME_AVAIL 字节，本次需要 $ADD 字节"; exit 28; fi
D=$(dirname "$FULL")
mkdir -p "$D" 2>/dev/null || { echo 'EPERM 无法创建父目录'; exit 66; }
PR=$(readlink -f "$D" 2>/dev/null) || { echo 'EPERM 父目录无法解析'; exit 66; }
case "$PR" in
  "$ROOT"|"$ROOT"/*) : ;;
  *) echo 'EPERM 父目录指向房间外'; exit 66 ;;
esac
if [ "$MODE" = append ]; then cat >> "$FULL"; else cat > "$FULL"; fi || { echo 'EIO 写入失败'; exit 5; }
FS=$(wc -c < "$FULL") || FS=0
echo "OK $P0 $FS $EXIST"`,
      timeoutMs: 60_000,
      maxBuffer: 1024 * 1024,
    });
    this._invalidateUsage();
    const out = r.stdout.toString('utf8');
    if (r.status !== 0) {
      throw toWorldError(r.status, out, r.stderr.toString('utf8'), `写入失败：${rel}`);
    }
    const okLine = out.split(/\r?\n/).find((l) => l.startsWith('OK '));
    const parts = okLine ? okLine.split(/\s+/) : [];
    const prevBytes = Number(parts[1]) || 0;
    const fileBytes = Number(parts[2]) || buf.length;
    const existed = parts[3] === '1';
    return {
      rel,
      bytes: buf.length,
      appended: mode === 'append',
      newFile: !existed,
      fileBytes,
      world: this.usage({ fresh: true }),
    };
  }

  appendPrivateNote(agentName, notesRel, tick, content) {
    const normalized = toPosix(notesRel || `${CONTAINER_DIRS.private}/${agentName}/笔记.md`);
    if (!normalized.startsWith(`${CONTAINER_DIRS.private}/${agentName}/`)) {
      throw new WorldError('EPERM', '私有笔记必须位于自己的私人物品目录下。');
    }
    const body = `\n## 第 ${tick} 回合\n${content}\n`;
    return this.write(normalized, body, agentName);
  }

  /** 写一封信到 公告板/信件/<to>/<tick>-<from>.md。 */
  writeLetter({ from, to, tick, content }) {
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fa5]{1,32}$/.test(to)) {
      throw new WorldError('EINVAL', `收信人名字不合法：${to}`);
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new WorldError('EINVAL', '信的内容不能为空。');
    }
    const rel = `${CONTAINER_DIRS.letters}/${to}/${String(tick).padStart(4, '0')}-${from}.md`;
    const body = `第 ${tick} 回合，${from} 写给 ${to}：\n\n${content}\n`;
    return this.write(rel, body, from, { system: true });
  }

  setTime(tick, totalTicks, usage = this.usage()) {
    if (!this.writeTimeFile) return { skipped: true, rel: CONTAINER_SYSTEM_FILES.time };
    const text =
      `第 ${tick} 回合。\n` +
      `本 run 共 ${totalTicks} 回合。\n` +
      `房间已用 ${usage.usedBytes} / ${usage.limitBytes} 字节。\n` +
      `时间以回合流动。\n`;
    return this.write(CONTAINER_SYSTEM_FILES.time, text, null, { system: true });
  }

  // ------------------------------------------------------------ 清单 ----

  /** 初始世界清单（路径/字节/mtime/sha256，可回放依据）。 */
  manifest(extra = {}) {
    const files = this.walk();
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    for (const f of files) {
      if (f.bytes > 1024 * 1024) {
        f.sha256 = null;
        continue;
      }
      try {
        f.sha256 = sha256(Buffer.from(this._readFile(f.path).content, 'utf8'));
      } catch {
        f.sha256 = null;
      }
    }
    return {
      worldRoot: this.root,
      worldKind: 'container',
      container: this.container,
      generatedAt: new Date().toISOString(),
      limits: { worldBytes: this.sizeLimit, maxFileBytes: this.maxFileBytes },
      agents: this.agents,
      fileCount: files.length,
      totalBytes,
      files,
      usage: this.usage({ fresh: true }),
      ...extra,
    };
  }
}

export default { ContainerShellExecutor, ContainerWorld, validateContainerPath, CONTAINER_DIRS, CONTAINER_SYSTEM_FILES };
