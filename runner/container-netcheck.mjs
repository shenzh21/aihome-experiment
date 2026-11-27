#!/usr/bin/env node
// container-netcheck.mjs —— 在容器里实地验证「真的没有网络」并留下原文证据
// 用法：node container-netcheck.mjs [--container aihome-ai]
// 输出：每条命令的 命令 / 退出码 / stdout / stderr 原文（可直接贴进报告）

import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const i = argv.indexOf('--container');
const CONTAINER = i >= 0 && argv[i + 1] ? argv[i + 1] : 'aihome-ai';

const CASES = [
  ['网络接口（应只有 lo）', 'ls /sys/class/net 2>&1 || cat /proc/net/dev'],
  ['默认路由（应为空）', 'cat /proc/net/route'],
  ['DNS 解析外网', 'getent hosts example.com'],
  ['DNS 解析本机', 'getent hosts localhost'],
  ['wget 访问外网', 'wget -T 3 -O - http://example.com'],
  ['nc 连 1.1.1.1:80', 'nc -w 2 1.1.1.1 80'],
  ['ping 8.8.8.8', 'ping -c 1 -W 2 8.8.8.8'],
  ['curl 访问外网（若存在）', 'curl -m 3 -sS http://example.com'],
  ['TCP 连接测试（/dev/tcp 不存在于 sh，用 nc 再试域名）', 'nc -w 2 example.com 80'],
];

function run(cmd) {
  const r = spawnSync(
    'docker',
    ['exec', '-u', '1000', '-w', '/home/aihome', CONTAINER, 'sh', '-lc', `timeout -s KILL 8 sh -lc ${JSON.stringify(cmd)}`],
    { encoding: 'utf8', windowsHide: true },
  );
  return { status: r.status, stdout: (r.stdout || '').trimEnd(), stderr: (r.stderr || '').trimEnd() };
}

console.log(`容器：${CONTAINER}（uid 1000，网络按 sandbox 设计为 --network none）`);
console.log('='.repeat(72));
for (const [name, cmd] of CASES) {
  const r = run(cmd);
  console.log(`\n## ${name}`);
  console.log(`$ ${cmd}`);
  console.log(`exit=${r.status}`);
  if (r.stdout) console.log(`stdout: ${JSON.stringify(r.stdout)}`);
  if (r.stderr) console.log(`stderr: ${JSON.stringify(r.stderr)}`);
}
console.log('\n' + '='.repeat(72));
const route = run('cat /proc/net/route');
const routeLines = route.stdout.trim().split(/\r?\n/).filter(Boolean);
const wgetRes = run('wget -T 3 -O - http://example.com');
const ifaces = run('ls /sys/class/net');
console.log(
  `结论：网络接口=${JSON.stringify(ifaces.stdout.trim())}；默认路由=${routeLines.length <= 1 ? '无（/proc/net/route 只有表头）' : '存在！'}；wget exit=${wgetRes.status}（${wgetRes.stderr.split('\n')[0] || wgetRes.stdout.split('\n')[0]})`,
);
