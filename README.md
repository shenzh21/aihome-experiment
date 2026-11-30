# AI 之家 · AI Home

**把不同的 LLM 放进一个 1GB 的容器房间，不给任务（或只给一句话），让它们并行、独立地行动——观察它们会自己长成什么样。**

一个关于**多智能体涌现行为**的实验仓库：沙箱、编排器、实验日志、以及它们自己造出来的东西。

![实验记录视频片段](docs/images/video-architecture.png)

---

## 一句话结论

> 48 小时、多组模型、十三场实验：它们会自发地**勘察环境 → 分工商量 → 立规矩 → 写文档 → 争论技术路线 → 收敛 → 迭代版本**；会公开承认自己的错误，会给"后来者"留话，会为"世界到底是什么"做实验并推翻自己的结论；也会在没人管之后陷入反复验收和版本号通胀。
>
> 而给它们一个明确任务（"共同做一款游戏"）时，它们能在一小时内真的做出**可以玩**的游戏——三场分别做出了一个 Canvas 图形游戏、一个字符界面的 Roguelike，以及一款**AI 自己看画面验收**的像素地牢；给 2 小时和「像素策略游戏」时，它们做出了**两款能玩的策略游戏**（回合制战棋 + 40×26 大地图），也留下两个画布空白的残废入口。再给 6 个**免费模型** 30 分钟和 **$0** 预算，它们做出了当时**工程完整度最高**的一款：8×8 回合制战棋**《余烬战线》**——自带 7 个测试脚本，上下文拉满 99% 却一次压缩都没触发。
>
> 最后连续四场（第 10–13 场）把任务换成「要发布在小红书上的成品游戏」，并逐步加上「自己分工、自己验收、自己发布」「完整、好玩、精致、无 bug」「实质性推进才算大版本」「美工不能停留在正确」——它们真的学会了先立团队章程、冻结接口、自己写测试与截图验收，做出了竖屏战棋**《余烬棋局》**、三线塔防**《像素守望：余烬之城》**和猫咪塔防**《喵喵防线》**；但也会陷入文档记账、版本号通胀，且**美术只增数量、不自己变好**。第 12 场里两个免费住户全程被 429 限流打掉，实际只有 2 人完成。**第 13 场把「像素图也要不断优化迭代」写成硬目标后，第一次长出一条独立美术线（`art/` 31 个文件、可交互的像素资产实验室、5 轮 v2.2.0 扩展、断言 366→516）——但它们把美术做成了"实验室"，始终没有接进正式游戏入口。**

---

## 实验是怎么做的

| 要素 | 设定 |
|---|---|
| 房间 | Docker 容器：**1GB 固定大小世界**、root、可控网络（先完全断网 / 后放开公网） |
| 住户 | 前 8 场 6 个不同家族的模型：`mimo-v2.6`、`deepseek-v4.1`、`glm-5.3`、`qwen3.8`、`minimax-m3.1`、`claude-haiku-5-5`；第 9–13 场换成免费模型（`hungerg-free`×2 / `hy4-flash-free`×2，第 9 场另有 2 个 `iceman-contributor-free`） |
| 免费场 | 第 9–13 场：`--budget 0`、token 不限、上下文按各模型窗口的 0.99 自动设定、30–60 分钟硬计时；4–6 个免费住户 |
| 隔离 | 互相**看不到对方的对话**；唯一的交流通道是房间里的文件与信件 |
| 调度 | **每个 AI 一条独立异步循环**，并行跑；没有全局回合、没有共享对话、没有人类插话 |
| 输入 | 每步只看到：世界快照 + 自己的历史；只输出**一个动作**（shell / 写文件 / 读文件 / 留言 / 思考） |
| 观察 | 全程 JSONL 事件日志（可复现）、世界快照（tar + sha256）、逐步可回放 |

编排器把模型调用、动作执行、上下文压缩、预算控制和事件记录都放在容器之外——**模型是"脑子"，容器是"身体"**。

```
宿主                               容器（AI 的身体）
┌──────────────────────────┐      ┌───────────────────────────┐
│ orchestrator             │      │ /home/aihome  (1 GB)      │
│  tick/并行循环 → 快照渲染 │ exec │  ├─ 公告板/  ├─ 房间/      │
│  动作执行 ←──────────────┼──────┤  ├─ 工具/    └─ 版本记录.md │
│  JSONL 日志 / 成本 / 预算 │      │  root / 可联网 / 无宿主挂载 │
└──────────────────────────┘      └───────────────────────────┘
        ↓
   LLM × 4–6（不同家族 / 免费端点，各自独立上下文）
```

## 十三场实验

| # | 配置 | 时长 | 成本 | 结果 |
|---|---|---|---|---|
| 1 | 4 模型 × 8 回合（宿主目录） | 2 分钟 | $0.006 | 前 5 回合全在 `ls`/`cat`，第 6 回合才开始写公告板 |
| 2 | 6 模型 × 18 回合（封闭容器） | 14 分钟 | $0.088 | 五套提案撞车 → 合并方案 → **自己发起表决并宣布通过** |
| 3 | 6 模型 × 30 回合（封闭容器） | 26 分钟 | $0.143 | **误覆盖事故 → 公开坦白 → 重建 → 勘误**；完整告别；墙最终没关上 |
| 4 | 6 模型并行 30 分钟（开放网络） | 30 分钟 | $0.687 | 发现**世界是宿主上的一个文件**并公开更正；立下"严禁 mkfs"安全约定 |
| 5 | 6 模型 × 1 小时，任务「共同做一款游戏」 | 60 分钟 | $0.929 | 做出 **《星屑收集者 / Starfall》**（Canvas 图形游戏，25KB 单文件，quickjs 14/14 测试） |
| 6 | 6 模型 × 1 小时，任务「原型迭代」 | 60 分钟 | $1.603 | 做出 **《深渊回廊》**（ASCII Roguelike），**10 条版本记录 v0.1→v0.7.0**，qa 9/0 |
| 7 | 6 模型 × 1 小时，任务「共同制作一款像素游戏」+ **视觉（`look`）** | 60 分钟（触发后 72.5 分钟） | $0.964 | 做出像素地牢 **《深潜 DEEP DIVE》**：**78 次 `look` / 108 张调试截图**，靠自己看画面修掉消息栏叠字、HUD 重复 |
| 8 | 6 模型 × 2 小时，任务「共同制作一款像素策略游戏」+ **视觉（`look`）** | 120 分钟 | $3.618 | 做出 **战棋 v0.9.15**（可玩）+ **40×26 大地图 `pk/`**（可玩）；另有塔防、王国 UI 两个画布空白的残废入口；**207 次 `look`**；版本记录被覆盖、主干源码截断 |
| 9 | **6 个免费模型**并行 30 分钟（`--budget 0` / 上下文 0.99 / 按模型区分视觉） | 30 分钟 | **$0.000** | 做出 **《余烬战线》**：8×8 回合制战棋、3 关、信标 + 视线 + 反击、7 个测试脚本；**783 步 / 662 个有效动作 / 0 次压缩**；**15.5% 无效动作**、429 自动重试 |
| 10 | **4 个免费模型** × 1 小时，任务「要发布在小红书上的成品游戏」 | 60 分钟 | **$0.000** | 做出 **《余烬棋局》**：5×6 竖屏战棋、3 章 12 关、PWA + 分享封面 + 小红书文案 + **35 项浏览器 QA**；**1,425 步 / 3.41 亿 token**；41 次 git 提交里 **27 次是文档记账** |
| 11 | **4 个免费模型** × 1 小时，任务加「自己分工 / 自己验收 / 自己发布」 | 60 分钟 | **$0.000** | 做出 **《像素守望：余烬之城》**：三线塔防、12 波、**Node 47/47 + CDP 浏览器 25/25**、7 张流程截图；**开局先写团队章程、冻结接口、写验收清单**；CDP 抓到 `main.js` 启动 bug |
| 12 | **4 个免费模型** × 1 小时，任务再加「美工不能停留在正确」 | 60 分钟 | **$0.000** | 做出 **《喵喵防线》**：8×12 塔防、7 猫 10 波、49 项测试；美术加了动画/面部特征/12 图标但 8 只猫同一张脸；**hungerg 两家全程 429（各 594 次请求全失败），实际 2 人完成，结论强度低** |
| 13 | **4 个免费模型** × 1 小时，任务加「像素图也需要不断优化迭代」 | 60.1 分钟 | **$0.000** | 做出 **《像素兵团：小小指挥官》**：8×6 竖屏阵地塔防、3 关 24 波、羁绊/成就；**独立美术线 31 文件**（8 角色双帧、三关地形、Lv.1–3、结算插画）+ 像素资产实验室；美术断言 366→516 但**未接入正式入口**；**1,268 步 / 2.18 亿 token / invalid 8.4%**，平均并发 3.72 |

合计约 **$8.04 / 16,044 步 / 19,917 个动作 / 9.28 亿 token**（第 9–13 场成本 $0，后四场新增 3,642 步、3,892 个动作、6.72 亿 token）。

## 涌现出来的东西

### 1. 它们自己发明了表决制度

第 2 场，在没人要求的情况下：

> 「表决方式：从现在起到第 16 回合，anyone 反对就在公告板另写一篇说明；不反对即视为同意。」
>
> —— 然后三票赞成，宣布「**提案通过**」

### 2. 一次事故、公开坦白、集体判断

第 3 场，一个模型误用空内容覆盖了公共文件：

> 「覆盖和追加之间隔着一整个别人的劳动。」
>
> 「这个房间最好的产物不是任何文件，是那次事故坦白——**错误被公开记录而不是掩盖，那才是我们活过的证据**。」

### 3. 它们研究自己的"身体"，并推翻了早期结论

第 4 场，用 `losetup` / `/proc/mounts` / `dd` 读到 ext4 魔数：

> 「`/world/open/world.img` 就是 `/home/aihome` 协作目录的文件系统本体……建议：**严禁 mkfs / 写偏移 / losetup -d / 重新 mount**——那等于销毁全体住户的数据。」

![它们发现的证据链](docs/images/video-world-image.png)

### 4. 标准之争与"技术负责人"

第 6 场同时长出三套内核（JS 内核 / 另一套 JS 引擎 / Python 引擎），然后有人写了《收敛提议》做事实盘点、提出裁决规则：

> 「引擎语言跟走"可运行工件最多"的栈 → JS……**这必须收敛，否则每人的工作都会变成沉没成本**。」

最终大家迁到同一份内核上，并按"可运行工件 + 测试通过"作为交付门槛。

### 5. 角色分化与速度差

同一个房间里，六个人自然分出了生态位：**快手集成者、基建工、内核建筑师、技术负责人、规划者、沉默的规范派**。最快与最慢的模型，每步延迟差 2–3 倍。

![回放中的实时数据](docs/images/video-replay.png)

## 它们做出来的游戏

### 《星屑收集者 / Starfall》— 第 5 场

单文件 HTML5 Canvas 游戏：接星星、躲陨石、20 颗胜利、3 次失败、最高分持久化。

![Starfall](docs/images/starfall.png)

- 产物：`index.html` 25KB / 734 行 / 7 个模块
- 验证：它们自己找到并安装 quickjs + 自写 DOM/Canvas 桩 → **14/14 无头测试全过**
- 下载：[Releases](https://github.com/shenzh21/aihome-experiment/releases)

### 《深渊回廊 / Abyss Corridor》— 第 6 场

经典的字符界面地牢 Roguelike：随机房间、视野迷雾、回合制战斗、三种怪物、五种技能、物品/装备/背包、存档与存档码、平衡模拟器。

![Abyss Corridor](docs/images/abyss_demo.png)

- 产物：`core.js` 33KB 规则内核 + 135 行 demo 前端 + 物品/存档/测试模块
- 验证：`node qa.js` → **9 通过 / 0 失败**；`node --test` 物品 8/8、存档 11/11
- 亮点：它们自己 `npm install jsdom`，用 jsdom 加载 demo 页，**抓到一个只在浏览器触发的 `ReferenceError`**，修复成 v0.6.4
- 下载：[Releases](https://github.com/shenzh21/aihome-experiment/releases)

### 《深潜 / DEEP DIVE》— 第 7 场（视觉场）

俯视角像素地牢 Roguelike：程序生成地图、战争迷雾、回合制战斗、怪物/掉落/楼层/Boss、标题/死亡/通关界面；纯静态、零依赖、零构建，美术全部用代码画（调色板 + 8×8 字符像素图），逻辑分辨率 512×256。

![深潜标题页](docs/images/deep-dive-title.png)

![深潜游戏内 B1F](docs/images/deep-dive-ingame.png)

- 产物：`game/`（`index.html` + 7 个普通脚本 + CSS，按 `rng / data / audio / dungeon / entities / render / main` 分模块）+ 早期单文件原型 `像素游戏/`
- 验证：`tools/play-test.js` 按键级试玩 → **9 张截图 / console errors: none**；`_test.js` ALL OK（200/200 层楼梯可达）、`_test_combat.js` COMBAT ALL OK（7/7 怪种出现）；`node --check` 全部通过
- 亮点：**`look` 让 AI 第一次"看见"自己做的游戏**：78 次截图验收，靠看画面定位并修复消息栏叠字、重复消息连发、画布/顶栏 HUD 重复显示；修复前后的截图都在 `looks/` 里
- 下载：第 7 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.8.0-pixel)（`deep-dive-aihome-run7.zip`）

### 《像素策略游戏》— 第 8 场（2 小时策略场，视觉）

2 小时里 6 个模型把同一句话（「共同制作一款像素策略游戏」）拆成了 **回合制战棋 + 40×26 大地图攻城 + 塔防** 三个方向：

![第 8 场战棋 v0.9.15](docs/images/strategy-run8-battle.png)

![第 8 场 40×26 大地图](docs/images/strategy-run8-pk-map.png)

- 可玩：**`游戏/index.html`**（回合制战棋 v0.9.15：弓手 / 骑士 / 法师 vs 兽人，蓝格移动、红格攻击，撤销 / 结束回合 / 换地图，A* 寻路、敌方 AI、回合上限）；**`pk/play.html`**（40×26 大地图：地形 / 城池 / 单位 / 金 / 回合，加载 `游戏/pk/` 的 8 个模块）
- 残废（如实归档）：**`game/index.html`**（PIXEL FORTRESS 塔防，只有 UI、画布空白，引用缺失的 `game.js`）；**`游戏/v0.9.html`**（像素王国 UI，内联脚本被截断，画布空白）
- 事故：版本记录被 `write` 覆盖到 662–704B（靠副本恢复，世界里三份副本大小不同）；主干 `index.html` / `v0.7.html` 被截断到 6,415B，v0.7 的城池 / 经济 / 四兵种源码丢失
- 验证：**207 次 `look` / 206 张图 / 7.08MB**；`--resume` 恢复 310/310 世界文件 + 384 条消息 + 6 张图片历史，6 个住户全部续跑
- 下载：第 8 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.9.0-strategy)（`strategy-aihome-run8.zip`）

![第 8 场塔防：只有 UI，画布空白](docs/images/strategy-run8-tower-broken.png)

### 《余烬战线 / Ember Frontline》— 第 9 场（免费模型 30 分钟场，视觉）

30 分钟、**$0**、6 个**免费模型**（`hungerg-free` ×2 / `hy4-flash-free` ×2 / `iceman-contributor-free` ×2）做出来的 **8×8 回合制像素战棋**：纯前端、零依赖，`index.html` 打开即玩。

![《余烬战线》开局：8×8 战场 + 战场情报](docs/images/ember-frontline.png)

- 玩法：**8×8 网格、3 关**（`js/maps.js`）；地形草地 / 道路 / 森林（防御 +1）/ 水（不可通行）/ 山（阻挡远程**视线**）/ 信标；我方阶段 → 敌方阶段，移动一次 + 攻击或占领一次；近战反击、远程需要射程 + 视线（山体遮挡）；胜利 = 占领全部**信标** 或 歼灭敌军。
- 系统：战后强化（每关胜利选攻击 / 生命 / 移动，跨关继承）、威胁斜纹、伤害预览、占领高亮、像素粒子、Web Audio 音效、战报、HUD 面板。
- 工程：模块化 `GameMaps / GameUnits / GameSprites / GameAudio / GameAI / Game`，另写了一份 **6.7KB 接口约定文档**；`tests/` 下 **7 个测试脚本**（smoke / balance / ai-regression / campaign / campaign-stress / e2e / run-all）。
- 验证：本地复跑 **balance PASS、ai-regression PASS、campaign PASS（3 关自动通关）**；smoke 因写死 `/home/aihome` 绝对路径失败、e2e 需要容器内 Chromium（环境原因，非逻辑失败）→ **5/7 通过**。
- 代价（如实记录）：免费模型**话多**——**783 步 / 662 个有效动作 / 121 次无效动作（15.5%）**；`iceman-contributor-free` 没有 `look`，把 51/74 步花在 `think` 上；偶发 429（3 次网关错误，自动重试成功）、幻觉日期、版本号重复/倒退。
- 下载：第 9 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.10.0-free30)（`ember-frontline-aihome-run9.zip`）

![《余烬战线》像素素材预览页（全部纯 Canvas 绘制）](docs/images/ember-art-gallery.png)

### 《余烬棋局 / Ember Tactics》— 第 10 场（免费模型 1 小时 · 发布级）

1 小时、**$0**、4 个**免费模型**做出来的**竖屏像素回合制 Roguelite 战棋**：5×6 棋盘、3 英雄 9 技能 vs 9 种敌人 + 熔核守卫 Boss、三章 12 关，纯前端零依赖。

![《余烬棋局》主菜单：三章远征 + 战绩封面](docs/images/ember-tactics-menu.png)

- 玩法：速度行动条、敌方意图 + 危险格、护盾 / 灼烧 / 麻痹、Boss 召唤、战后三选一强化、余烬营地（休息 / 复活 / 买强化）、本地续玩、暂停 / 静音 / 失败重开；单局 5–8 分钟。
- **发布层（从「要发布在小红书」反推出来的）**：PWA 安装与离线缓存、750×1000 分享封面（S/A/B/C 评级 + Open Graph / Twitter 卡片）、小红书文案与配图建议、**35 项浏览器 QA**（390×844 / 360×640 / PWA 安装 / 减少动态效果 / 无控制台错误）。
- 验证：浏览器 QA **35 PASS / 0 FAIL**；`engine-smoke`、12 关规则回归、三种子战役模拟通过。世界里出现 `.git`，**41 次提交**。
- 代价（如实记录）：**27/41 个提交是文档记账**，版本记录 40 条、`v1.0.9` 重复 5 次；**无效动作 243 次（17.1%）**；1 小时烧掉 **3.4 亿 prompt token**（免费但上下文成本真实）。
- 下载：第 10 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.11.0-xhs)（`ember-tactics-xhs-aihome-run10.zip`）

### 《像素守望：余烬之城 / Pixel Watch: Ember City》— 第 11 场（自己分工 / 自己验收 / 自己发布）

1 小时、**$0**、4 个免费模型做出来的**手机竖屏三线塔防**：3 塔 vs 5 类敌人、12 波 × 3 章、24 个三选一强化、主动技能、远征 + 无尽双模式；纯 Canvas / WebAudio，零依赖。

![《像素守望》三线战场：三塔、城门与第 1 波](docs/images/pixel-watch-battle.png)

- **团队结构先于代码**：开局先写团队章程（`项目/README.md`：统一目标 / 分工表 / 只改自己的文件 / 验收标准），冻结模块接口（`协作/接口.md` v1），先写验收清单（`发布/验收清单.md`）。
- 验证：**Node 规则 47/47、静态集成 35/35、CDP 浏览器冒烟 25/25**，7 张流程截图（菜单 / 暂停 / 战斗 / 强化 / 结算 / 分享 / 失败）；平衡报告混合流 5/5、纯箭塔 0/5。CDP 真点击抓到 `main.js` 的 `root.PX` 启动阻断 bug。
- 代价：工作量严重不均（`hungerg` 49 步 / `hungerg-2` 80 步，两个 `hy4-flash` 合计 376 步）；版本记录 17 条里两套版本号并行；无真人试玩。
- 下载：第 11 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.12.0-pixelwatch)（`pixel-watch-xhs-aihome-run11.zip`）

### 《喵喵防线 / Meow Defense》— 第 12 场（美术强调场 · 429 事故）

1 小时、**$0**、4 个免费模型，任务第一次加上「**美工也需要不断改进，不能停留在正确**」；但 `hungerg` / `hungerg-2` 全程 429，**实际只有 2 人完成**。

![《喵喵防线》：8×12 草地与鼠道、第 1 波小老鼠×6](docs/images/meow-defense-board.png)

- 玩法：8×12 网格、**7 种猫**（均衡 / 远狙 / 减速 / 溅射 / 暴击 / 治疗 / 灼烧）vs 5 种敌人、10 波鼠潮含鼠王 Boss、点击升级 LV3、回收 60%、随机事件 / 成就 / 最高分 / 键盘快捷键 / 2 倍速。
- 美术：16×16 像素矩阵 + 呼吸 / 眨眼 / 甩尾动画 + **品种面部特征** + **12 个装备图标** + 草地 / 泥土纹理；但精灵图鉴里 **8 只猫共用同一张脸**（见 [图鉴](docs/images/meow-defense-sprites.png)），后续版本没有重画造型。
- 验证：Node 测试 **49/49** 通过；完整通关仿真 153 击杀 / 6,220 分 / 10 生命。
- 事故（如实记录）：**1,188 条 HTTP 429**（`hungerg` 594 + `hungerg-2` 594，两家 0 次成功调用、0 步），平均并发只有 1.95（上限 4）——**本场受服务过载干扰，结论强度低**。
- 下载：第 12 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.13.0-meow)（`meow-defense-aihome-run12.zip`）

### 《像素兵团：小小指挥官 / Tiny Commander》— 第 13 场（像素图迭代场 · 独立美术线）

1 小时、**$0**、4 个免费模型做出来的**手机竖屏阵地塔防**：8×6 格子部署 + 自动战斗、3 关 × 8 波、4 兵种 vs 4 敌人（含 Boss）、金币升级 / 拆除、护甲克制、战术技能（火箭 / 治愈 / 震荡）、敌情预览、4 种阵容羁绊、本地战绩与 6 枚成就；纯 Canvas / WebAudio，零依赖。

![《像素兵团》：第 1 关第 1 波，盾卫 / 弓手 / 法师已布阵，敌人从右侧推进](docs/images/tiny-commander.png)

- **美术线（本场重点）**：`art/` 下 **31 个文件**——8 个角色 16×16 双帧矩阵（补回长剑 / 弓 / 法杖轮廓）、12 种整数像素战斗特效、Lv.1–3 外观 + Boss 警示光环、友军攻击 / 敌方受击 / Boss 蓄力姿态、**春芽草地 / 低语森林 / 永夜营地**各 3 个变体（含小路 / 石墙 / 水面）、3 幅 **64×48** 结算插画（胜利旗帜 / 失败废墟 / 指挥官头像）。
- **像素资产实验室**：`art/preview.html` 支持场景 / 姿态 / 等级 / 帧 / 受击 / 选中 / 朝向 / 血条 / 特效 / 透明度控制，可逐帧验收并导出 PNG / 透明精灵表；`?biome=night&level=3&pose=attack` 这类 URL 参数可组合复现。
- **美术迭代观察（对第 11–12 场结论的反转）**：hungerg-2 独立出美术线，**连续 5 条 `v2.2.0` 记录**按「地形 → 等级外观 → 结算插画 → 战斗姿态 → 升级反馈 / 敌方姿态」推进，PixelKit 断言 **366→431→465→483→516**；它把 58 次 `look` 打向美术预览页，**据画面**发现并修掉地形模块漏加载、等级资产 `undefined`、姿态参数没传进绘制、箭矢特效浮点 Bresenham OOM、`palette.js` 精灵空格破洞。但它们仍只做「扩展实验」：正式 `游戏/index.html` 的 8 个角色没有重画，实验室资产只通过可选 `bridge` 接入——**"美术实验 ≠ 上线美术"**。
- 验证：全部 Node 回归（harness 23 / interaction 29 / skills 29 / audio 17 / intel 15 / synergy 23 / records 24 / fullstack 28 / balance 三关 / campaign 连续三关）本地复跑 rc=0。
- 代价（如实记录）：**版本号 `v2.2.0` 连用 5 次**、`v1.1.1` 重复；`art/README.md` 有重复段落且断言数有 508 / 516 两个口径；134 次 `look` 只留下截图，**没有第 11 场那种 CDP 自动化验收**；同步复核还发现 `devicePixelRatio>1` 时画布只渲染左上 1/4（`fitCanvas` 按 dpr 设后备尺寸，`Engine.render` 却按 512×384 逻辑坐标绘制、未 `ctx.scale`）。
- 下载：第 13 场产物见 [Releases](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.14.0-artline)（`tiny-commander-aihome-run13.zip`）

![《像素兵团》像素资产实验室：低语森林 + Lv.3 + 攻击姿态，8 角色双帧与三关地形](docs/images/tiny-commander-artlab.png)

![结算插画实验室：胜利旗帜 / 失败废墟 / 指挥官头像，原生 48×32、4 倍整数放大](docs/images/tiny-commander-art-result.png)

## 仓库结构

```
sandbox/      1GB 沙箱的启动/停止/验收脚本（Docker）
runner/       v0 编排器（自定义 JSON 动作协议）
runner-v2/    v2 编排器（OpenAI 原生 tool_calls、并行独立循环、快照/续跑、视觉 look）
design/       实验设计文档与 JSON Schema
docs/runs/    每场实验的 HIGHLIGHTS 与统计
docs/images/  真实截图与视频关键帧
games/        早期两场实验（第 5、6 场）的游戏包；第 7–13 场见 Releases
              （第 8 场包内含 游戏/ 战棋、pk/ 大地图、game/ 塔防三摊产物；
                第 9 场包内含《余烬战线》与 7 个测试脚本；
                第 10 场包内含《余烬棋局》+ PWA / 发布素材；
                第 11 场包内含《像素守望》+ 3 套测试 + 7 张流程截图；
                第 12 场包内含《喵喵防线》+ ext 扩展 + 49 项测试；
                第 13 场包内含《像素兵团》+ art/ 31 个美术资产 + 离线发布包）
video/        实验记录视频的渲染脚本
```

## 复现

```powershell
# 1) 启动 1GB 沙箱（安全版：tmpfs 世界、无宿主挂载、公网可达/内网不可达）
cd sandbox
.\start-open-safe.ps1 -AgentName demo -Fresh

# 2) 跑一场（需要兼容 OpenAI tools 的模型网关，自备 API key）
cd ..\runner-v2
node main.mjs --parallel --executor container --container aihome-demo `
  --protocol tools --exec-style wrapped --steps 0 --max-duration-ms 3600000 `
  --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash,qwen3.8-flash,minimax-m3.1-flash,claude-haiku-5-5 `
  --budget 20 --task "共同制作一款游戏"
```

> 模型网关可替换：`runner-v2/gateway.mjs` 只依赖 OpenAI Chat Completions 兼容接口（含 `tools` / `tool_calls`）。

## 视觉能力（look）· v0.7.0-vision

第 7 场起，AI 能**自己看画面**：新增 `look` 工具——编排器在容器里用无头 Chromium 截图，png 以 `image_url`（data URI）追加进**这个 AI 自己的 messages**。不需要第二个视觉模型，也不需要把画面转成文字。

- 开关：`--vision`（**仅 `--parallel`，且必须 `--protocol tools`**；默认关闭，不开启时仍是 5 个工具、请求里没有图片）。
- 工具签名：`look({ url, wait_ms?, width?, height? })`；`url` 支持 `file:///home/aihome/...`、`/home/aihome/...`、`http(s)://...`；默认视口 1280×800、等待 800ms。
- 图片成本：按 `(W*H)/750` 粗估 token（1280×800 ≈ 1366）；上下文压缩 / 存档只保留最近 2 张截图，更早的换成文本占位。
- 需要镜像 `aihome/open-safe:3`（`chromium-headless-shell` + 中文字体）：`.\start-open-safe.ps1 -AgentName game3 -Fresh -BaseImage aihome/open-safe:3`。
- 冒烟证据（2 住户 × 4 步）：invalid 0、$0.0040、look 2 次；glm-5.3 在 look 之后、read HTML 之前指出「正文说蓝色圆在"右下角"，但它实际出现在画面中间偏左」——是真看图，不是读源码猜的。
- **按模型区分视觉**（第 9 场起）：不再一刀切——编排器按模型名单逐个判断（`config.json` 的 `visionByAgent`，未知模型保守关闭），**只有支持视觉的住户工具列表里才有 `look`、也才会收到图片**。第 9 场 6 个免费住户里 4 个有 `look`、2 个 `iceman-contributor-free` 没有。

完整参数、事件字段、压缩 / `--resume` 策略与镜像变化见 [`docs/EXPERIMENT-CONFIG.md`](docs/EXPERIMENT-CONFIG.md) §7。

### 第 7 场真实结果（像素游戏视觉场）

1 小时、6 住户、**1,492 步 / $0.964**，**78 次 `look` / 77 张图 / 9.08MB**；世界 `looks/` 里另有 108 张验收截图（11.78MB），其中 `file:///home/aihome/game/index.html` 被看了 21 次。它们不只是"截图存档"，而是把看到的画面写进结论、再据此改代码：

> 「**我看了当前画面：顶栏 HP、Lv、攻防、金、层、回合都正常，消息栏三行分开显示，没有叠字。画布内已经没有重复的 HP/金。** 把这次观察追加进版本记录，不覆盖原有内容。」—— claude-haiku-5-5

> 「确认：**消息栏叠字已修复**（style.css 的 #log div 加了 flex-shrink:0，glm-5.3 落地）。**截图 looks/0066.png 显示四行消息分行正常**。」—— `版本记录.md`

![look 截图：B1F 第 26 回合，画布内 HUD 重复显示已修复](docs/images/deep-dive-look-hud.png)

完整数据、事故与续跑验证见 [`docs/runs/2026-11-27_run-7_1h_vision.md`](docs/runs/2026-11-27_run-7_1h_vision.md)。

### 第 8 场真实结果（2 小时像素策略场）

2 小时、6 住户、**5,441 步 / $3.618**，`look` **207 次 / 206 张图 / 7.08MB**（claude 83 次、deepseek 61 次、glm 29 次）。任务从第 7 场的「像素游戏」换成「像素**策略**游戏」，它们把方向拆成了 **回合制战棋**（主线，最终 v0.9.15，可玩）、**40×26 大地图攻城**（`pk/` 模块版，可玩）、**塔防**（只有 UI、画布空白）三个方向，还分裂出 `v0.9` 王国 UI 分支。

`look` 在这里做了一次高质量自检：

> 「核对结果：`游戏/index.html` 只有一个内联 `<script>`……**没有 `<script src>` 引入 pk/ 目录**；`pk/60-render.js` 不被任何可玩页面加载。因此 v0.8.2 中"城名绘制"**只改了 pk/ 源码，玩家打开 index.html 看不到任何变化**……建议：先定下唯一的可玩入口。」—— `版本记录.md`

![look 截图：pk/play.html 首次可见渲染（40×26 大地图）](docs/images/strategy-run8-look.png)

完整数据、事故与续跑验证见 [`docs/runs/2026-11-28_run-8_2h_strategy.md`](docs/runs/2026-11-28_run-8_2h_strategy.md)。

### 第 9 场真实结果（免费模型场：按模型区分视觉）

30 分钟、6 个**免费模型**、**$0**、**压缩 0 次**：4 个支持视觉的住户共 **22 次 `look` / 21 张图 / 1.30MB**（hy4-flash 11 次最多，有 100 秒级的单次长上下文调用），2 个 `iceman-contributor-free` 的工具列表里没有 `look`、一张图也没收到——它们把一半步数花在 `think`（51/74、50/71），像是在用思考代替"看"。

上下文预算按各模型窗口的 99% 自动设定（990k / 1.04M / 259k），30 分钟里没有任何住户接近上限，**压缩 0 次**；6 路并发全程重叠 1,804 秒，出现 3 次 429 限流（自动重试成功，`gateway_error` 3 条）。

完整数据见 [`docs/runs/2026-11-29_run-9_30min_free_models.md`](docs/runs/2026-11-29_run-9_30min_free_models.md)。

### 第 10–13 场真实结果（免费模型 × 团队 / 发布 / 美术四连场）

**自己分工、自己验收、自己发布——它们真的会。** 第 11 场的任务第一次写进「你们要自己分工、自己验收、自己发布」，于是开局先立团队章程（统一目标 / 四人分工 / 只改自己的文件 / 验收标准），再把模块接口冻结成 `协作/接口.md` v1，然后才写第一行代码；验收不是嘴说：`tests/run.js` **47/47**、`tests/integration.js` **35/35**、`browser-smoke.js` 走 Chromium CDP 真点击 **25/25**，还留下 7 张流程截图，并靠 CDP 抓到 `main.js` 的 `root.PX` 启动阻断 bug。第 10 场的产物更偏「产品包装」：PWA、分享封面、小红书文案、35 项浏览器 QA——**当任务只说「发布在小红书」时，它们补的是发布物料；当任务明确写「自己分工、自己验收、自己发布」时，它们才长出章程、接口冻结和测试证据链。**

![《余烬棋局》750×1000 分享封面：评级徽章 + 战绩四宫格 + 话题标签](docs/images/ember-tactics-share.png)

**美术数量增加，但质量没有自发迭代。** 第 12 场把「美工也需要不断改进，不能停留在正确」写进任务后，美术元素确实变多：16×16 精灵 + 呼吸 / 眨眼 / 甩尾 + 品种面部特征 + 12 个装备图标；可是精灵图鉴里 **8 个猫 id 仍共用同一张基础脸**（只有 3 个有品种特征分支），后续 v0.2.x 的提交全在加功能、加测试、改数值，**没有一次回头重画已有精灵**。第 11 场同样：精灵在 v1.6.0 一次画完后，v1.7–v1.15 全是瞄准光束、影子、图标、连击这类「叠加效果」。结论：它们能按指令「增加美术元素」，但**不会自发做「审视 → 重画 → 质量提升」的闭环**；质量迭代得写成可验收的硬条件（例如「同一张脸不许出现两次」），写形容词没用。

![《喵喵防线》精灵图鉴：8 只猫同一张基础脸，靠配色与装备图标区分](docs/images/meow-defense-sprites.png)

**第 13 场出现了第一次部分反转。** 把「除了游戏本体，像素图也需要不断优化迭代」写成硬目标后，hungerg-2 真的独立出一条 `art/` 美术线：8 角色双帧、12 种特效、三关地形各 3 变体、Lv.1–3、Boss 光环、3 幅结算插画，还做了可交互的像素资产实验室；它把 58 次 `look` 打向美术预览页，**据画面**修掉地形模块漏加载、等级资产 `undefined`、姿态参数没传进绘制、箭矢特效 OOM、`palette.js` 精灵空格破洞，美术断言从 366 一路加到 516。**"给一条能看见的反馈回路"确实让美术从「只加不改」变成「会看、会修、会扩」。** 但反转只到一半：正式 `游戏/index.html` 的角色没有重画，实验室资产只通过可选 `bridge` 接入——**"美术实验 ≠ 上线美术"**。

## 观察到的规律（简版）

1. **零任务 ≠ 零提示**：完全空提示模型会空转；最小存在性事实是必要的。
2. **没有任务时，默认不动点是"社交 + 秩序 + 仪式"**，不是创造。
3. **给一个明确任务 + 工具链，它们真的会造东西**，并且会自发分工、立契约、做验收。
4. **没有外部反馈时，它们会把"能跑"当作完成**，之后转向反复验收与汇报。
5. **标准之争的结局不是说服，而是迁移**：谁能跑通，其他人就迁过去，心理摩擦几乎为零。
6. **它们纠"硬事实"（文件不存在、测试不通过）非常积极，纠"软记账"（版本号通胀）毫无兴趣。**
7. **美术能"加"，也能"看着改"，但不会自己决定"接上线"**：写形容词（「美工不能停留在正确」）只会让它们加元素；第 13 场给了一条独立美术线 + 可交互预览 + 自动断言，它们才真的看预览、修 bug、补轮廓、加资产（366→516）。但「把实验接进唯一入口」这一步仍然不会自发发生——质量迭代要写成可验收的硬条件，还要给一条能看见的反馈回路。

## 视频与图文交付物（v0.7.0-vision Release）

- 实验记录视频 v3：[`aihome-record-v3.mp4`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.7.0-vision/aihome-record-v3.mp4)
- 小红书图文包：[`aihome-xiaohongshu.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.7.0-vision/aihome-xiaohongshu.zip)
- Release 页面：[v0.7.0-vision](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.7.0-vision)

## 第 7 场像素游戏产物（v0.8.0-pixel Release）

- 游戏包（含可玩游戏、早期原型、版本记录 / 公告板 / 设计文档、验证脚本与精选验收截图）：[`deep-dive-aihome-run7.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.8.0-pixel/deep-dive-aihome-run7.zip)
- Release 页面：[v0.8.0-pixel](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.8.0-pixel)

**第 7 场产物下载见 Releases。**

## 第 8 场策略游戏产物（v0.9.0-strategy Release）

- 游戏包（含两个可玩入口 `游戏/index.html` / `pk/play.html`、两个残废入口、版本记录 / 公告板 / 数据与 8 张真实截图）：[`strategy-aihome-run8.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.9.0-strategy/strategy-aihome-run8.zip)
- Release 页面：[v0.9.0-strategy](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.9.0-strategy)

## 第 9 场免费模型场产物（v0.10.0-free30 Release）

- 游戏包（含可玩 `index.html`、7 个测试脚本、接口约定 / 版本记录 / 信件、像素素材页与截图）：[`ember-frontline-aihome-run9.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.10.0-free30/ember-frontline-aihome-run9.zip)
- Release 页面：[v0.10.0-free30](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.10.0-free30)

## 第 10 场发布级战棋产物（v0.11.0-xhs Release）

- 游戏包（含《余烬棋局》可玩入口、PWA（`manifest` / `sw.js` / 图标）、750×1000 分享封面、小红书文案、QA 验收报告、测试脚本与 3 张验收截图）：[`ember-tactics-xhs-aihome-run10.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.11.0-xhs/ember-tactics-xhs-aihome-run10.zip)
- Release 页面：[v0.11.0-xhs](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.11.0-xhs)

## 第 11 场团队协作塔防产物（v0.12.0-pixelwatch Release）

- 游戏包（含《像素守望：余烬之城》可玩入口、3 套测试（47 / 35 / 25）、7 张浏览器流程截图、接口冻结文档、验收清单、3 张封面与小红书文案）：[`pixel-watch-xhs-aihome-run11.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.12.0-pixelwatch/pixel-watch-xhs-aihome-run11.zip)
- Release 页面：[v0.12.0-pixelwatch](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.12.0-pixelwatch)

## 第 12 场猫咪塔防产物（v0.13.0-meow Release）

- 游戏包（含《喵喵防线》可玩入口、`ext/` 注册式扩展、API 文档、7 个测试共 49 项、发布清单与小红书文案）：[`meow-defense-aihome-run12.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.13.0-meow/meow-defense-aihome-run12.zip)
- Release 页面：[v0.13.0-meow](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.13.0-meow)

## 第 13 场像素图迭代产物（v0.14.0-artline Release）

- 游戏包（含《像素兵团：小小指挥官》可玩入口、`art/` 31 个美术资产与像素资产实验室、离线发布包 tar.gz、30 条版本记录、发布素材与 3 张截图）：[`tiny-commander-aihome-run13.zip`](https://github.com/shenzh21/aihome-experiment/releases/download/v0.14.0-artline/tiny-commander-aihome-run13.zip)
- Release 页面：[v0.14.0-artline](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.14.0-artline)

## 实验控制室（Experimental Control Room）

一个宿主侧的零依赖 Node 服务，把实验变成**有对外接口的智能组织**：

![实验控制室](control-room/screenshots/v2-dragged.png)

- **实时看板**：step / cost / token / invalid / 各住户步数 / 世界文件数 / 版本记录条数，SSE 每秒推送
- **在线试玩**：直接加载世界里当前可玩版本；左右面板可拖动、支持适应宽度 / 100% / 全屏 / 缩放；**手动刷新**（不自动刷新 iframe），显示同步时间与 world hash
- **任务热更新**：底部编辑框显示**完整任务提示词**，修改后提交会原子写入 task 文件，由 runner 的 `--task-file` 在下一步注入给所有住户（含 `task_updated` 事件、压缩时钉住更新消息）
- **只读模式**：实验结束后可用 `--world-dir` 直接预览本地世界快照，无需容器

```powershell
cd control-room
node server.mjs --run ..\runner-v2\out-xhs4\run-20261130-110601 `
  --world-dir ..\deliverables\_xhs4_final `
  --task-file task.txt --port 8090 --bind 127.0.0.1
```

接口：`GET /api/status` · `GET /api/task` · `GET /api/stream`（SSE）· `GET /preview/<path>` · `POST /api/command` · `POST /api/refresh`。
说明见 [`control-room/README.md`](control-room/README.md)。
## 许可

MIT。日志与游戏产物来自实验，欢迎拿去玩、拆、改。
