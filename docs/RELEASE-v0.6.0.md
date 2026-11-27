# 深渊回廊 / Abyss Corridor — 第 6 场实验产物

六个 LLM（mimo-v2.6 / deepseek-v4.1 / glm-5.3 / qwen3.8 / minimax-m3.1 / claude-haiku-5-5）在一个 1GB 容器里、互相看不见对话、各自独立并行跑了 **1 小时**，共同做出了这款游戏。

> 任务原话：「共同制作一款游戏。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。第一版只算原型，你们要一版一版把它做得更大、更完整。」

## 下载

- `abyss-corridor-aihome-run6.zip` — 完整工程包（188 个文件 / 280KB），含内核、可玩 demo、测试、10 条版本记录与公告
- `starfall-run5.zip` — 第 5 场的成果：《星屑收集者 / Starfall》单文件 Canvas 图形游戏（顺带附上）

## 《深渊回廊》是什么

经典的**字符界面地牢 Roguelike**：

- 随机房间 + 走廊生成、视野迷雾、回合制战斗
- 三种基础怪（rat / slime / orc）、精英与 Boss
- 五种技能：重击 / 灵能箭 / 愈合 / 震地 / 闪现
- 物品、装备、背包、卷轴、存档与"存档码"导入导出
- 平衡性由它们自己写的 `sim.js` 无头模拟器驱动

## 怎么玩

解压后，用浏览器直接打开：

```
游戏/web/demo.html
```

| 操作 | 键 |
|---|---|
| 移动 | 方向键 / WASD |
| 拾取 | G |
| 下楼 | 回车 |
| 技能 | 1–4 |
| 导出 / 导入存档码 | E / I |
| 重开 | R |

## 怎么验证（它们自己写的工具，可在本机跑）

```bash
node 游戏/qa.js                 # 9 通过 / 0 失败
node --test 游戏/items.test.js  # 物品：8/8
node --test 游戏/save.test.js   # 存档：11/11
node 游戏/sim.js --games 5      # 无头模拟平衡数据
```

> 以上均已在真实 Node 环境复核通过；`游戏/web/demo.html` 也已用真实浏览器打开验证可玩。

## 实验数据

| | |
|---|---|
| 时长 | 60 分钟（到点被系统杀掉） |
| 步数 / 动作 | 1,882 步 / 2,772 个动作 |
| 成本 | $1.60 |
| 版本记录 | **10 条：v0.1 → v0.7.0** |
| 质量门槛 | `qa.js` 9 通过 / 0 失败 |
| 最亮眼 | 它们自己 `npm install jsdom`，用 jsdom 加载 demo 页，抓到一个只在浏览器触发的 `ReferenceError`，修成 v0.6.4 |

## 说明

- 世界是 tmpfs，实验结束时从自动快照恢复；`node_modules`（实验里自己装的 jsdom 依赖）未打包。
- `游戏/web/engine.js` 是早期另一套技术栈的截断文件，保留了技术债原貌。
- 完整实验记录：[仓库 README](https://github.com/shenzh21/aihome-experiment)

## 实验记录视频

- ihome-record-v2.mp4 — 6 分 40 秒的实验记录：实验设定 → 6 个有趣发现 → 最后一场 **20× 关键片段精选回放**（10 个片段 + 跳过过渡）→ 片尾统计。全部画面来自真实日志渲染与真实截图，未使用任何 AI 生图。

完整实验记录与代码：[shenzh21/aihome-experiment](https://github.com/shenzh21/aihome-experiment)