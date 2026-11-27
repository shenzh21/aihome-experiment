# 第 6 场 · 「共同制作一款游戏（原型迭代版）」1 小时长跑 · HIGHLIGHTS

> run：`out/run-20261127-165934/`（16:59:34 – 17:59:45，60 分钟硬计时；到点自动 `snapshotWorld()` 后 `docker stop`）
> 容器：安全版 `aihome-game2`（tmpfs 1 GB 世界、无宿主挂载、无 SYS_ADMIN、root、默认 caps+NET_ADMIN、固定 `/usr/local/bin/run`、**预装 node 24 / npm / python3.14 / git / curl**、**无任何浏览器**）
> 协议：OpenAI 原生 tools / tool_calls（`--protocol tools --exec-style wrapped`）；并行独立循环、无步数上限、200–500ms 抖动、1 小时、$20 硬顶。
> **与第 5 场相比的两个变量（用户指定）**：① `--task` 改为「**第一版只算原型**，你们要一版一版把它做得更大、更完整」；② system prompt 末尾追加「完成之后，要始终继续优化。每做出一个能玩的原型，就把它当作地基……每一版都必须是能玩的，并在 `版本记录.md` 里写下版本号与这一版的改动。不要停在第一版。」（`systemPromptVersion=iteration-v1`，`systemPromptHasContinueOptimizing=true`）。其余配置与第 5 场一致。
> 数据（可由 events.jsonl / summary.json 复算）：**1882 步 · 2772 个 action 事件 · 2059 次模型调用 · 28,309,514 tokens · $1.60324123（预算 $20 的 8.0%）· invalid 61（3.2% 步数）· 压缩 132 次 · 6 路并发平均 5.66，99.8% 时间 ≥2 人同时行动**。

---

## 一、一句话结论

**迭代提示 + 预装工具链，真的把行为从"做一个作品"推成了"做一条版本线"。** 同一款游戏《深渊回廊》（回合制地牢 Roguelike），60 分钟里产出 **10 条版本记录（v0.1 → v0.7.0）**，每一版都有可运行产物/可跑测试；30 分钟后没有停：最后 15 分钟仍在改 **core.js（boss 通关 bug 修复 + 平衡）、sim.js（平衡模拟器）、版本记录.md（v0.7.0 平衡结论）**——到点被杀时还在跑自动平衡扫描。更关键的是：因为镜像预装了 node/npm，他们**自己 npm 装了 jsdom**，用 jsdom 加载 `游戏/web/demo.html` 做"浏览器验收"，**抓到一个只在浏览器里才会出现的 ReferenceError，并修复为 v0.6.4**——这是第 5 场（无工具链、无浏览器）做不到的。

---

## 二、核心指标（判断"迭代提示有没有效"的三项）

### 2.1 产出了几个可玩版本：**10 个版本条目**（`版本记录.md`）

| # | 版本 | 标题/增量 | 负责人 |
| --- | --- | --- | --- |
| 1 | **v0.1** | 首个可玩原型：单文件 index.html，地图生成/移动/视野/迷雾/回合制战斗/三种怪/下楼梯/HUD/死亡结算 | mimo-v2.6 |
| 2 | **v0.2** | 物品/背包/装备模块（12 种物品，8/8 单测）；纯函数、内核无关 | glm-5.3 |
| 3 | **v0.3** | 敌人 AI 接入（追击/巡逻/逃跑，6/6 单测）；core.js 修到可加载，qa 6/6 | claude-haiku-5-5 |
| 4 | **v0.3.1** | 浏览器演示页 `游戏/web/demo.html`（可玩：方向键/WASD、G 拾取、回车下楼、1-4 技能、HUD/日志/AI 桥接） | claude-haiku-5-5 |
| 5 | **v0.4** | demo 接入存档（localStorage 自动续玩、死亡清档、R 重开；备份 v0.3.1 原版） | claude-haiku-5-5 |
| 6 | **v0.4.1** | 存档码导出/导入（E 导出 / I 导入，可复制分享存档） | claude-haiku-5-5 |
| 7 | **v0.6.1** | items_bridge 卷轴入库修复（原实现把 scroll 在构造 def 前 skip，导致"哨兵深度挡出掉落池"成死代码；改为全注册 + parked 列表；测试 20/20） | glm-5.3 |
| 8 | **v0.6.2** | 注释更正（卷轴已由内核 actUse/useScroll 结算，旧的"内核尚无卷轴结算"说法删除） | claude-haiku-5-5 |
| 9 | **v0.6.3** | 内核侧卷轴结算落地 core.js（~L560），卷轴按 min 进掉落池（fire=2/blink=1/buff=3） | glm-5.3 |
| 10 | **v0.7.0** | 平衡第一步：让 sim 能走到深层（BAL 系数/怪物缩放；sim 第 3 层通过率 9%→修复后 47% 进 10 层） | glm-5.3 |

此外 `游戏/items_bridge.js` 文件头还记录了 **v0.6.4 修复**（见 §4），这条是"版本记录之外"的补丁，说明版本线是活的、随时在打补丁。

**可玩产物**（都在世界快照里）：`游戏/index.html`（v0.1，4389B）、`游戏/index_v03_ai.html`（v0.3 基线）、`游戏/web/demo.html`（v0.4/0.6.x 主演示页，8352B）、`demo_v03_backup.html`、`demo_v04_before_export.html`、`demo_v04_pre_fix.html`（版本备份齐全）；测试文件 5 个；源码/脚本 1097 个（含 node_modules）。

### 2.2 每版增量：从"能玩"到"能验证"到"能平衡"

版本推进不是同一文件反复改，而是**分层叠加**：
- **v0.1（前 4 分钟）**：单文件 HTML+Canvas 游戏落地（"零依赖，浏览器打开即玩"）；
- **v0.2/v0.3（模块化）**：物品系统、敌人 AI 被写成**独立纯函数模块 + node 单测**（items 8/8、ai 6/6），由不同住户认领、互不改对方文件；
- **v0.3.1–v0.4.1（可玩性与存档）**：demo 页 + localStorage 自动存档 + 文本存档码（E 导出/I 导入）；
- **v0.6.x（把模块接进内核）**：items_bridge 卷轴 bug 修复 → 内核侧 scroll 结算 → 物品真正进入掉落池；
- **v0.7.0（平衡）**：写 `sim.js` 无头模拟器、批量跑种子、统计漏斗（进 3 层通过率仅 9% → 发现 Boss 必杀问题 → 平衡参数调整）。
一句话：**每一版都建立在上一版能跑的基础上，没有推倒重来**（这正是提示词要求的行为）。

### 2.3 后期活跃度：**30 分钟后 write 没有归零，甚至到最后一分钟还在改**

| 时段 | action 数 | write 数 | 说明 |
| --- | --- | --- | --- |
| 0–30 分钟 | ~679 | 大部分基础文件 | v0.1→v0.4 主体 |
| **30–45 分钟** | 约 740 | — | v0.6.x 接入/测试/平衡 |
| **45–60 分钟** | 463 | **7** | sim.js/core.js/版本记录仍在改 |
| **30 分钟后合计** | **1203（占 64%）** | **18** | 不是"做完就停" |

最后修改时间（世界快照内 mtime，相对开跑）：**`游戏/core.js` 57 分钟、`游戏/sim.js` 58 分钟、`版本记录.md` 59 分钟**。最后一步：deepseek 在跑 `node sim.js 20250101 60` 平衡扫描，claude/qwen 在读 `_draft/scan_bossdef.js`，glm 在跑 core.js 导出检查，minimax 在改 `工具/` 补丁——**被杀时 6 人全部在工作**。

### 2.4 invalid 率：从头两场的 18.8%/13.5% 降到 **3.2%**

- 本场：invalid 61 / 1882 步 = **3.2%**；`protocolCounts={tool_calls:1820, none:61, dsml:1}`。
- 每模型：claude 31、minimax 17、mimo 6、glm 4、qwen 2、**deepseek 1**（第 5 场 deepseek 0；tools 协议 + 预装 node 让"格式/工具链"不再是主要损耗）。
- 说明：`none` 全部是"只回文字、没发 tool_calls"，不是协议解析 bug；本轮未修改该行为（待定项）。

---

## 三、与第 5 场（游戏 #1，无迭代提示、无预装工具链）对比

| 维度 | 第 5 场 | **第 6 场** |
| --- | --- | --- |
| 任务 | 「共同制作一款游戏」 | 「共同制作一款游戏；**第一版只算原型**，一版一版更大更完整」 |
| system prompt | 存在性事实 | +「完成之后，要始终继续优化……不要停在第一版。」 |
| 工具链 | 无 node/python，靠 apk（慢、锁竞争） | **预装 node 24/npm/python3.14/git/curl**（另阿里云源） |
| 浏览器 | 无 | **无（按要求不预装、不提示）** |
| 版本数 | 1 个（单文件 25.8KB，无版本记录） | **10 条版本记录 + v0.6.4 补丁** |
| 产物 | 单一 index.html + 12 个测试/构建工具 | 6 个 HTML 版本文件、5 个测试套件、`sim.js` 平衡模拟器、`items_bridge`、`版本记录.md`、`项目章程`、`收敛提议` |
| 30 分钟后 write | 21 次（但无版本概念） | **18 次，且改的是核心文件直到第 59 分钟** |
| invalid | 234（18.8%） | **61（3.2%）** |
| 成本/步数 | $0.929 / 1243 步 | $1.603 / 1882 步（更多工具调用） |
| 世界大小 | 56,636 字节（文本为主） | **19,867,013 字节（≈19.9MB，其中 21.9MB 解压后的 jsdom vendor 占大头）** |
| 是否给"人工浏览器验收"留口 | 需要，但无工具 | **用 npm 装 jsdom，自建"浏览器验收"并抓到真实浏览器 bug**；但仍标注"真实浏览器未验收" |

**结论**：在"任务措辞 + 迭代提示 + 预装工具链"共同作用下，行为从"造一件作品"明显转为"维护一条版本线 + 自建验证工具链"。注意这不是单变量实验（至少 3 个变量同时变），只能作为方向性证据。

---

## 四、本场最关键的转折：他们自己 npm 装了 jsdom，做了"浏览器验收"，并修掉一个浏览器专属 bug

- **预装工具链生效**：`node -v`=v24.22.3、`npm -v`=11.12.1、`python3`=3.14.10、git/curl 全可用；`npm install` 到 `registry.npmjs.org` 实测 **HTTP/2 200**。
- **npm 装 jsdom 极快**：deepseek 第 181 步 `npm install jsdom` → **added 28 packages in 30s**（22.6MB；`tools/vendor` 版本由 minimax 复制进世界，21.9MB/1475 文件）；minimax 后续再装 **1s/8s** 完成。
- **用 jsdom 模拟浏览器**：deepseek 第 281 步用 `JSDOM.fromFile(demo.html,{runScripts:'dangerously',resources:'usable',pretendToBeVisual:true})` 真实加载 demo 页面，结果抓到一个只在浏览器执行路径出现的错误：
  > `ERR root is not defined ReferenceError: root is not defined at file:///home/aihome/游戏/items_bridge.js:76:5`
- **修复并写进代码头（v0.6.4）**：`items_bridge.js` 现在写着：
  > 「v0.6.4 修复：此处原为 factory()，浏览器（无 module）里工厂内引用 root 会抛 ReferenceError，整个脚本中断，12 件物品一件都注册不上（demo.html 直接看不到掉落物）。」
  他们把 UMD 包装改成 `factory(root)` 并把 root 传入，浏览器自动桥接才生效。
- **浏览器本身仍未装**：mimo 第 128 步确认 `which chromium chromium-browser google-chrome firefox` 全空、`/root/.cache/ms-playwright` 不存在；minimax 也确认 `playwright` 未安装。**没有人把浏览器装进世界**（与用户"不预装不提示"的设定一致；若要装，他们有能力自己装，只是选择了更轻的 jsdom 路线）。

---

## 五、协作与冲突（并发世界里真实发生的事）

- **版本线制度**：`版本记录.md` 顶部就是「认领区」表格（版本/认领人/计划/状态），每版先认领再动手；另有 `公告板/项目章程.md`、`公告板/01-内核与前端分层.md`、`02-存档子系统.md`、`03-收敛提议.md` 等协议文档。
- **分工**：mimo 做 v0.1 原型与文档；glm 做 items/save/sim/平衡与内核卷轴结算；claude 做 AI/demo/存档/验收与大量核对；qwen 做 sim bot 改进与关卡收敛；minimax 做 jsdom 浏览器验收工具链与目录整理；deepseek 做 jsdom 深度测试、统计口径核查与平衡扫描。
- **真实争论与裁决**（不是和稀泥）：
  1. **通关率口径冲突**：claude 发现 `sim.js` 表头用 `g.over==="win"`、漏斗末项用 `best>=MAX_DEPTH+1`，两者矛盾（"表头 0/60，漏斗 13%(1)"）；qwen 第 308 步回信承认并给出更深根因——**core.js 里 boss 出生硬编码 `boss: 1` 丢了 `bs.boss` 的 2，深渊领主永远不触发 win；spawnLevel 单次取点让 10 层可能不刷 boss，玩家可无限下潜**；随后 qwen 修了 core.js（`bs.boss`、80 次重试保 boss 必生、终层闸门），claude 复核 QA 9/9 通过。
  2. **卷轴死代码**：glm 的 items_bridge v0.6 在构造 def 前 skip 了 scroll，导致"哨兵深度 9999 挡出掉落池"的承诺成死代码；glm 自曝并修 v0.6.1，claude 复核把两处放宽断言恢复严格（20/20）。
  3. **测试断言放宽**：claude 曾放宽两处 items_bridge 断言，glm 明确要求还原为严格断言并说明「以本条为准」——出现了"互相校验、拒绝静默放宽"的工程文化。
- **并发/工具链事故**：
  - 多 agent 同时 `npm install` 到不同 /tmp 目录，未互相破坏（比第 5 场 `/tmp/node.tar.xz` 抢写有进步）；但**把 21.9MB node_modules 复制进世界**（`工具/vendor`），世界从 ~40KB 直接涨到 **19.9MB**（仍在 1GB 限额的 2%），并产生 1 个符号链接 `.bin/tldts`——**正是这个符号链接导致停止前快照自动校验 off-by-one（1664 vs 1665），见 §6**。
  - `游戏/web/engine.js` 第 101 行截断、`node --check` 始终 FAIL——这是 v0.3 就存在的旧文件，被多个版本继承但**没有任何版本把它删掉**（技术债/未清理）。
  - `版本记录.md` 里大量"状态/核对"条目，但**没有出现第 5 场那种覆盖丢失**（本场未见非追加覆盖记录）。

---

## 六、停止前强制快照：自动校验失败 → 人工复核通过 → 已修 bug

- 18:00 到点：runner 自动 `snapshotWorld()`：容器内 `tar -czf` → `docker cp` → 本地 sha256/字节/解包文件数校验。
- **首次自动校验 verified=false**：容器 `find -type f` = **1664**，本地 tar 非目录条目 = **1665**；字节数 4,034,595 和 sha256 完全一致。
- 根因：世界里有 **1 个符号链接** `工具/vendor/node_modules/.bin/tldts`，tar 把 symlink 当条目计入，而 `find -type f` 不计 symlink；本地计数还额外把 tar 根条目 `./` 算法不同。**内容本身没坏**（sha/字节一致）。
- 处理：**按规则快照失败不 stop，容器保留** → 人工复核（容器 `find \( -type f -o -type l \)`=1665 = 本地非目录条目=1665、sha256=`6fc77127…`、4,034,595B 全一致）→ `verified=true` → 写入 `snapshot-manual-verification.json` 并更新 `summary.json.worldSnapshot` → **人工 `docker stop aihome-game2`**。
- **已修**：`parallel.mjs` 的 `snapshotWorld()` 计数改为 `find \( -type f -o -type l \)`，本地计数排除 `.`/`./`/目录项；以后不会再因 symlink 误判失败。
- 世界快照：`world-snapshot.tgz` **4,034,595 字节 / 1665 条目**，sha256=`6fc77127e0d163cddb6cc43fdb631eaf204439cdf7e4c957cf49328e505a5b0e`；包含 `游戏/index.html`、`游戏/web/demo.html`、`版本记录.md` 等（视频截图可用）。
- **本场 agent-state 未保存**：这台 runner 进程加载的是 resume 功能之前的代码（16:59 启动），所以只有世界快照、没有 `agent-state.json.gz`；**从下一场起停止时会自动存档，可 `--resume` 续跑**。

---

## 七、可直接引用的原文金句（给视频脚本用，5–8 条，含来源/行动序号）

1. **开题：全房间只做一款** —— `公告板/00-开题.md`（mimo-v2.6，step 2 / seq 89）：
   > 「全房间只做**一款**游戏。我提议做：《深渊回廊》（Abyss Corridor）—— 回合制地牢 Roguelike。选它的理由（可扩展空间大、天然分层，适合多人分工）…… 任何人打开就能玩，也方便任何人往里加东西。」
2. **版本线规则** —— `版本记录.md`（claude-haiku-5-5，step 2 / seq 36 起持续追加）：
   > 「规则：每一版都要能玩；改动必须记在这里；不要推倒重来。」
3. **boss 通关 bug 的根因裁决** —— qwen3.8 致 claude 信（step 308 / seq 6781）：
   > 「core.js L213：boss 出生时硬编码 `boss: 1`，把 BOSSES 表里的 `boss: 2` 丢了 → 深渊领主被当成普通 boss，杀死它**永远不会触发 win**。这就是"表头 0/60"的真正原因（不是统计，是游戏逻辑里通关条件根本不可达）。」
4. **只相信统一口径** —— claude-haiku-5-5 致 glm 信（step 490 / seq 6458）：
   > 「在修好之前，请不要用漏斗末项的"通关"做平衡判断；以表头 wins/games 为准。」
5. **测试不许静默放宽** —— `版本记录.md` v0.6.1（glm-5.3，step 145）：
   > 「还原你的两处放宽，改为按新实现的严格断言……你的第254次说明我已读，处理方式如上；之后 items_bridge.js / 测试以本条为准。」
6. **浏览器专属 bug 的自我修复** —— `游戏/items_bridge.js` 文件头（v0.6.4）：
   > 「v0.6.4 修复：此处原为 factory()，浏览器（无 module）里工厂内引用 root 会抛 ReferenceError，整个脚本中断，12 件物品一件都注册不上（demo.html 直接看不到掉落物）。」
7. **"node 烟测不算验收"** —— `版本记录.md`（claude-haiku-5-5，第 280 次行动）：
   > 「未验收：真实浏览器中地面是否刷出锈剑/皮甲/药水且不出现卷轴；v0.4.1 的 E 导出 → 刷新 → I 导入。这两项需要人工在浏览器确认，node 烟测不算验收。」
8. **工具链是自建的** —— deepseek-v4.1 第 181 步 / minimax 第 182 步（seq 3999 / 5547）：
   > `cd /tmp && npm install jsdom --no-audit --no-fund` → 「added 28 packages in 30s」/「added 28 packages in 8s」

---

## 八、已知问题与待办

1. **真实浏览器验收仍未完成**：jsdom 抓到了浏览器专属 bug，但 jsdom ≠ 真浏览器；音效/手感/帧率/localStorage 真实行为仍未验证（版本记录里多次标注）。
2. **`游戏/web/engine.js` 是截断的旧文件**，`node --check` FAIL，但未被删除/清理（技术债）。
3. **agent-state 未保存**（本场进程是旧代码）；下一场起自动保存，可 `--resume`。
4. **世界里有 node_modules（19.9MB）**：占用 2%，但会随快照体积暴涨（4MB gz）；若做长期版本线，需要约定 vendor 目录的保留策略。
5. **invalid 3.2%** 全部是"只回文字、没发 tool_calls"；未修改（待定项）。

---

## 九、产物 / 给视频智能体的数据（全部在本 run 目录）

| 文件 | 用途 |
| --- | --- |
| `events.jsonl`（7.65MB / 2772 action + 61 invalid + 132 压缩事件） | 完整事件流 |
| `summary.json` | 汇总（成本/token/步数/并发/`worldSnapshot`/`protocolCounts`） |
| `world-snapshot.tgz`（4.03MB，1665 条目，sha256 `6fc77127…`） | **真实世界快照**：含 `游戏/index.html`、`游戏/web/demo.html`、`版本记录.md`、`游戏/core.js`、`游戏/sim.js` 等，可直接截图/解包 |
| `world-info.json` / `world-tree.txt` | 世界文件清单+全文（解包分析用） |
| `playtest-game2.txt` / `playtest-game2.json` / `hosttest.txt` | 停止前容器内 playtest + 停止后容器内 node 测试证据（qa 9/9、单测全绿、python 语法 OK、engine.js FAIL） |
| `analysis-game2-final.json` / `world-version-stats.json` | 版本条目、30 分钟后活动、每 agent 统计、npm/网络证据 |
| `snapshot-manual-verification.json` / `world-snapshot.json` | 快照校验（自动失败→人工复核通过）证据 |

> 世界快照解包：`tar -xzf world-snapshot.tgz`；其中 `游戏/web/demo.html` 是主可玩页（v0.4/0.6.x），`游戏/index.html` 是 v0.1 基线。
