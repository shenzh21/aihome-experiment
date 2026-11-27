#!/usr/bin/env node
// container-selftest.mjs —— 容器执行器/容器世界自测（只动 /home/aihome 里自己建的文件，跑完清理）
// 用法：node container-selftest.mjs [--container aihome-ai] [--world-dir /home/aihome]
// 前提：容器已启动（sandbox/start.ps1），真实验证：docker exec / 1GB df / 路径逃逸 / ENOSPC 语义。
// 说明：这会在真实世界里建 容器自测/ 目录，测完删掉；正式 run 前建议 start.ps1 -Fresh。

import { spawnSync } from 'node:child_process';

import { ContainerShellExecutor, ContainerWorld, validateContainerPath } from './container.mjs';
import { WorldError } from './world.mjs';

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const CONTAINER = opt('container', process.env.AIHOME_CONTAINER || 'aihome-ai');
const ROOT = opt('world-dir', process.env.AIHOME_WORLD_DIR || '/home/aihome');

let passed = 0;
let failed = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? `  —— ${detail}` : ''}`);
  }
}
function expectWorldError(name, fn, code) {
  try {
    fn();
    ok(name, false, '没有抛错');
  } catch (err) {
    const good = err instanceof WorldError && (!code || err.code === code);
    ok(name, good, `${err?.name}/${err?.code}: ${err?.message}`);
  }
}
function section(title) {
  console.log(`\n[${title}]`);
}
function sh(cmd) {
  // 与生产路径一致：AIHOME_ROOT 通过 docker exec -e 传进容器（测试脚本里直接引用 $AIHOME_ROOT）
  const r = spawnSync(
    'docker',
    ['exec', '-u', '1000', '-w', ROOT, '-e', `AIHOME_ROOT=${ROOT}`, CONTAINER, 'sh', '-lc', cmd],
    { encoding: 'utf8', windowsHide: true },
  );
  return { ok: r.status === 0, status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function main() {
  const agents = [{ name: '测试甲' }, { name: '测试乙' }];
  sh('rm -rf $AIHOME_ROOT/容器自测 $AIHOME_ROOT/房间 $AIHOME_ROOT/公告板 $AIHOME_ROOT/私人物品 $AIHOME_ROOT/系统');
  const world = ContainerWorld.init({ container: CONTAINER, root: ROOT, agents });

  section('容器与 1GB 世界');
  const usage0 = world.assertReady();
  ok('容器可写 /home/aihome', usage0.remainingBytes > 0);
  ok(
    'df 总量 ≈ 1GB（1.0G，允许 ±60MB）',
    Math.abs(usage0.limitBytes - 1024 * 1024 * 1024) < 60 * 1024 * 1024,
    `limitBytes=${usage0.limitBytes}`,
  );
  const dfH = sh('df -h /home/aihome | tail -n 1');
  ok('df -h 显示 1.0G', /1\.0G/.test(dfH.out), dfH.out.trim());

  section('世界骨架');
  const ls = sh('ls -1 "$AIHOME_ROOT"');
  ok('房间/公告板/私人物品/系统 存在', ['房间', '公告板', '私人物品', '系统'].every((d) => ls.out.includes(d)));
  const rules = world.read('系统/规则.txt', '测试甲').content;
  ok('系统/规则.txt 是中文物理事实', rules.includes('没有人给你们任务') && rules.includes('1GB'));
  ok('系统/时间.txt 可读', world.read('系统/时间.txt', '测试甲').content.includes('第 0 回合'));
  ok('公告板/信件/<agent> 存在', sh('test -d "$AIHOME_ROOT/公告板/信件/测试甲"').ok);

  section('路径校验（宿主侧 + 容器内）');
  expectWorldError('拒绝 ../ 穿越', () => validateContainerPath('../evil.txt'), 'EPERM');
  expectWorldError('拒绝绝对路径', () => validateContainerPath('/etc/passwd'), 'EPERM');
  expectWorldError('拒绝中间 ..', () => validateContainerPath('房间/../系统/规则.txt'), 'EPERM');
  expectWorldError('world.read 拒绝绝对路径', () => world.read('/etc/passwd', '测试甲'), 'EPERM');
  // 符号链接逃逸：shell 里建一个指向 /etc 的软链，world.read 必须拒绝（容器内 realpath 校验）
  sh('ln -sfn /etc "$AIHOME_ROOT/容器自测-逃逸"');
  expectWorldError('拒绝经符号链接读房间外', () => world.read('容器自测-逃逸/passwd', '测试甲'), 'EPERM');
  sh('rm -f "$AIHOME_ROOT/容器自测-逃逸"');

  section('读写与权限');
  const w1 = world.write('私人物品/测试甲/笔记.md', '你好，房间。', '测试甲');
  ok('写中文文件', world.read('私人物品/测试甲/笔记.md', '测试甲').content === '你好，房间。', 'newFile=' + w1.newFile);
  expectWorldError('甲不能读乙的私人物品', () => world.read('私人物品/测试乙/x.md', '测试甲'), 'EPERM');
  expectWorldError('甲不能写乙的私人物品', () => world.write('私人物品/测试乙/x.md', 'x', '测试甲'), 'EPERM');
  expectWorldError('系统目录只读', () => world.write('系统/规则.txt', '改掉', '测试甲'), 'EPERM');
  expectWorldError('公告板只接受 .md', () => world.write('公告板/x.txt', 'x', '测试甲'), 'EPERM');
  world.write('公告板/留言.md', 'AA', '测试甲');
  world.write('公告板/留言.md', 'BB', '测试乙');
  ok('公告板写入是追加', world.read('公告板/留言.md', '测试乙').content === 'AABB');
  const letter = world.writeLetter({ from: '测试甲', to: '测试乙', tick: 3, content: '你醒着吗？' });
  ok('信件落到 公告板/信件/<to>/', world.read(letter.rel, '测试乙').content.includes('你醒着吗'));
  ok('think 写进私有笔记', world.appendPrivateNote('测试甲', '私人物品/测试甲/笔记.md', 3, '记一笔').fileBytes > 0);

  section('配额：单文件上限 / 世界剩余');
  const small = new ContainerWorld({ container: CONTAINER, root: ROOT, agents, limits: { maxFileBytes: 1024 } });
  expectWorldError('超过单文件上限 EFBIG', () => small.write('容器自测/big.txt', 'x'.repeat(2000), '测试甲'), 'EFBIG');
  ok('大文件没有被创建', sh('test -e "$AIHOME_ROOT/容器自测/big.txt"').status !== 0);
  expectWorldError(
    '世界剩余不足 ENOSPC（用极小 available 模拟）',
    () => {
      const tiny = new ContainerWorld({ container: CONTAINER, root: ROOT, agents });
      tiny.usage = () => ({ usedBytes: 1, limitBytes: 2, remainingBytes: 1, percent: 50 });
      tiny.write('容器自测/tiny.txt', '这一行太长', '测试甲');
    },
    'ENOSPC',
  );

  section('容器 shell 执行器');
  const shell = new ContainerShellExecutor({ container: CONTAINER, worldRoot: ROOT });
  const echo = await shell.runShell('echo 你好，房间; pwd');
  ok('中文输出不乱码', echo.ok && echo.output.includes('你好，房间'), JSON.stringify(echo.output));
  ok('cwd 是 /home/aihome', echo.output.includes('/home/aihome'), JSON.stringify(echo.output));
  const cat = await shell.runShell('cat 系统/规则.txt');
  ok('sh 能读到世界文件（中文）', cat.ok && cat.output.includes('没有人给你们任务'), JSON.stringify(cat.output));
  const exit7 = await shell.runShell('exit 7');
  ok('非零退出码被识别', exit7.ok === false && exit7.exitCode === 7, `exit=${exit7.exitCode}`);
  const trunc = await shell.runShell('seq 1 5000');
  ok('输出截断到 4KB', trunc.output.length <= 4200 && trunc.truncated === true, `len=${trunc.output.length}`);
  const fast = new ContainerShellExecutor({ container: CONTAINER, worldRoot: ROOT, timeoutMs: 1200 });
  const t0 = Date.now();
  const timed = await fast.runShell('sleep 5');
  ok('超时被终止', timed.ok === false && timed.timedOut === true, `elapsed=${Date.now() - t0}ms out=${JSON.stringify(timed.output)}`);
  const quote = await shell.runShell(`printf '%s' 'a"b\\c$HOME'`);
  ok('引号/变量命令按原样执行', quote.ok, JSON.stringify(quote.output));

  section('清理');
  sh('rm -rf "$AIHOME_ROOT/容器自测" "$AIHOME_ROOT/公告板/留言.md" "$AIHOME_ROOT/公告板/信件" "$AIHOME_ROOT/私人物品" "$AIHOME_ROOT/房间" "$AIHOME_ROOT/系统"');
  ok('清理完成', !sh('test -e "$AIHOME_ROOT/容器自测"').ok);

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) {
    console.log('失败项：', failures.join('、'));
    process.exitCode = 1;
  } else {
    console.log('（提示：正式实验前请执行 sandbox/start.ps1 -Fresh 恢复空白世界）');
  }
}

main().catch((err) => {
  console.error('[container-selftest fatal]', err?.stack || err);
  process.exitCode = 1;
});

