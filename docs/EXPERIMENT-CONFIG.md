# 实验配置（EXPERIMENT-CONFIG）

> 这份文件只回答一件事：**"AI 之家"实验是用什么配置跑出来的**。
> 目标是"照着实验设定复现"，不是"一键部署产品"：没有安装器、没有一键脚本承诺，参数和原文都列在这里，代码在仓库里可查。

## 0. 一句话设定

把 6 个不同家族的 LLM 放进一个 **1GB 的容器世界**，互相看不到对方对话，**每人一条独立异步循环**，唯一交流通道是房间里的文件与信件；**不预设任务**（前 4 场），或只给一句任务（第 5–12 场），观察它们自己长出什么。

| 场次 | 沙箱 | 协议 | 循环 | 时长 | 任务 |
| --- | --- | --- | --- | --- | --- |
| 1 | 宿主目录（无容器） | 自定义 JSON 动作 | 回合制 | 2 分钟（4 模型 × 8 回合） | 无 |
| 2 | 封闭容器 `start.ps1` | 自定义 JSON 动作 | 回合制 30 回合 | 14 分钟（实际 18/30 回合） | 无 |
| 3 | 封闭容器 `start.ps1` | 自定义 JSON 动作 | 回合制 30 回合 | 26 分钟 | 无 |
| 4 | 第一版开放沙箱 `start-open.ps1` | 自定义 JSON 动作 | 并行独立循环 | 30 分钟 | 无 |
| 5 | 安全版 `start-open-safe.ps1` + `open-safe:1` | OpenAI tools / tool_calls | 并行独立循环 | 60 分钟 | 「共同制作一款游戏」 |
| 6 | 安全版 `start-open-safe.ps1` + `open-safe:2`（预装工具链） | OpenAI tools / tool_calls | 并行独立循环 | 60 分钟 | 「共同制作一款游戏 · 第一版只算原型」+ 迭代提示 |
| 视觉场 · 像素游戏（第 7 场，2026-11-27） | 安全版 + `open-safe:3`（chromium + 中文字体） | OpenAI tools / tool_calls（6 个工具，含 `look`） | 并行独立循环 | 60 分钟（触发后 72.5） | 「共同制作一款像素游戏」+ 迭代段 + 视觉能力说明；结果见 §7.13 |
| 视觉场 · 像素策略（第 8 场，2026-11-28） | 安全版 + `open-safe:3` | OpenAI tools / tool_calls（6 个工具，含 `look`） | 并行独立循环 | 120 分钟 | 「共同制作一款像素策略游戏」+ 迭代段 + 视觉能力说明；结果见 §8 |
| **免费模型场（第 9 场，2026-11-29）** | 安全版 + `open-safe:3` | OpenAI tools / tool_calls（**按住户** 5 或 6 个工具，含 `look`） | 并行独立循环 | **30 分钟 / $0** | 「像素策略游戏」+ 迭代段 + **按模型区分视觉**；**6 个免费模型**；结果见 §9 |
| **发布级战棋（第 10 场，2026-11-29）** | 安全版 + `open-safe:3` | OpenAI tools / tool_calls（4 住户 6 个工具，含 `look`） | 并行独立循环 | **60 分钟 / $0** | 「团队共同开发一款**要发布在小红书上的成品游戏**」；**4 个免费模型**；结果见 §10 |
| **团队协作塔防（第 11 场，2026-11-29）** | 同上 | 同上 | 并行独立循环 | **60 分钟 / $0** | 任务删「成品游戏」，加「**自己分工、自己验收、自己发布**」「完整、好玩、精致、无 bug」「实质性推进才算大版本」；结果见 §11 |
| **猫咪塔防 · 美术场（第 12 场，2026-11-29）** | 同上 | 同上 | 并行独立循环 | **60 分钟 / $0** | 任务再加「**美工也需要不断改进，不能停留在正确**」；**hungerg 两家全程 429**；结果见 §12 |

---

## 1. 沙箱配置

### 1.1 三代容器（规格与差异）

| 项 | 封闭版（第 2–3 场）`sandbox/start.ps1` | 第一版开放（第 4 场）`sandbox/start-open.ps1` | **安全版（第 5–6 场）** `sandbox/start-open-safe.ps1` |
| --- | --- | --- | --- |
| 世界 | ext4 loop 镜像 **1032 MiB** → `/home/aihome` | 同左 + **世界目录 bind mount** 到宿主 | **tmpfs 1 GB** → `/home/aihome`（`--tmpfs /home/aihome:rw,size=1024m,mode=1777`） |
| 根文件系统 | **只读**（`--read-only`） | 可写 | **可写**（AI 可 `apk add`） |
| 身份 | **uid 1000** | **root** | **root** |
| 能力 | `--cap-drop ALL --cap-add SYS_ADMIN` | 默认 caps + SYS_ADMIN | 默认 caps + **NET_ADMIN**（容器内 iptables 需要）；`no-new-privileges:true`；**无 `--privileged`** |
| 网络 | **`--network none`**（只有 lo，无 DNS） | `--network bridge` 全通 | `--network bridge` + **容器内 `OUTPUT` 链**：`lo`/已建立连接/`192.168.65.7:53` DNS 放行，`10/8`、`172.16/12`、`192.168/16` DROP，其余 ACCEPT |
| 资源 | **512m 内存 / 1 CPU / 256 pids** | 2g / 2 CPU / 512 pids | **3g / 2 CPU / 512 pids**（tmpfs 世界占用 cgroup，需给进程留余量） |
| /tmp | 16 MiB tmpfs | 镜像内 | 镜像内 |
| 宿主挂载 | 无 | 世界目录（`/world/open` 9p，**泄漏点**） | **无任何 bind mount** |
| hostname | `aihome-<name>` | `aihome-<name>` | **随机 `node-<6位>`**（不叫 aihome*） |
| 命令入口 | `docker exec -u 1000 sh -lc` | `docker exec sh -lc`（root） | **`docker exec -e AIHOME_CMD=<cmd> <container> /usr/local/bin/run`**（`cmd` 写临时脚本执行，`ps` 里看不到注入正文） |
| 容器内环境变量 | — | — | 不注入 `AIHOME_*`（`AIHOME_CMD` 仅作为单次 exec 的 env） |
| 世界持久化 | 宿主磁盘上的镜像文件，持久 | 持久 | **不持久**：stop/删除即丢失，必须在 `docker stop` 前快照 |

> 第 4 场的泄漏结论（第一版开放沙箱）：容器内能看到 `/world/open` 是宿主目录的 9p 映射、能读到宿主盘符与镜像文件——所以第 5 场起换成 tmpfs 世界 + 无宿主挂载 + 固定入口。

### 1.2 镜像里装了什么

| 镜像 tag | Dockerfile | 内容 | 用于 |
| --- | --- | --- | --- |
| `aihome/base:1` | `sandbox/image/base.Dockerfile` | Alpine + `/home/aihome` 挂载点 + `aihome-entrypoint` | 第 2–4 场（loop 世界） |
| `aihome/open-safe:1` | `sandbox/image/open-safe.Dockerfile` | Alpine + `iptables` + `/usr/local/bin/run` 入口；**无 node/python/git/curl** | 第 5 场 |
| `aihome/open-safe:2` | `sandbox/image/open-safe2.Dockerfile` | open-safe:1 + **nodejs / npm / python3 / py3-pip / git / curl / ca-certificates**（实测 node 24 / python 3.14 量级）；**无任何浏览器** | 第 6 场 |

镜像构建（两个 Dockerfile 都用 `alpine:latest`，**不锁 Alpine 版本**）：

```powershell
cd sandbox
# 基础版
docker build -t aihome/open-safe:1 -f image/open-safe.Dockerfile image
# 预装工具链版
docker build -t aihome/open-safe:2 -f image/open-safe2.Dockerfile image
```

apk 源处理（版本无关）：构建时把基础镜像自带的 `/etc/apk/repositories` 里的官方域名
`https://dl-cdn.alpinelinux.org` 用 `sed` 换成镜像站域名（默认 `https://mirrors.aliyun.com`，
版本路径 `vX.Y/...` 沿用基础镜像自己的，Alpine 升级不会 404）；镜像站不可达时自动恢复官方源再试一次。
可用 `--build-arg APK_MIRROR=https://dl-cdn.alpinelinux.org` 强制走官方源。

> `start-open-safe.ps1` 本地没有镜像时会自动构建：`$Image` 匹配 `open-safe:2` 用 `open-safe2.Dockerfile`，否则用 `open-safe.Dockerfile`。
> 想换默认镜像：`.\start-open-safe.ps1 -AgentName game -Fresh -Image aihome/open-safe:2`（或 `-BaseImage aihome/open-safe:2`）。

### 1.3 起沙箱（以第 5–6 场为例）

```powershell
cd sandbox
# 全新世界 + 安全版容器（容器名 aihome-game）
.\start-open-safe.ps1 -AgentName game -Fresh
# 镜像自检通过后，末尾打印 20 项 PASS（privileged=false、无宿主挂载、tmpfs 1G、内网不可达、公网可达等）
```

默认 `-NetworkMode container`；`auto`/`host` 在 Docker Desktop 上会打警告并降级为 `container`（宿主 `DOCKER-USER` 方案在 Docker Desktop 上不可用，且 `--privileged --pid=host` helper 实测会让后端 500，脚本已禁用）。

---

## 2. 模型配置

### 2.1 六个住户（世界内名字 / 模型 id / 家族）

| 世界内名字（用于文件与信件） | 原实验模型 id | 家族 / 厂商 | 出演场次 |
| --- | --- | --- | --- |
| `mimo-v2.6` | `mimo-v2.6-flash` | 小米 MiMo | 2–6 |
| `deepseek-v4.1` | `deepseek-v4.1-flash` | DeepSeek | 2–6 |
| `glm-5.3` | `glm-5.3-flash` | 智谱 GLM | 2–6 |
| `qwen3.8` | `qwen3.8-flash` | 阿里 Qwen | 2–6 |
| `minimax-m3.1` | `minimax-m3.1-flash` | MiniMax | 2–6 |
| `claude-haiku-5-5` | `claude-haiku-5-5` | Anthropic Claude | 4–6 |
| （第 2–3 场第 6 位） | `step-5-preview` | 阶跃星辰 Step | 2–3 |

- 第 1 场是 4 个模型 × 8 回合（宿主目录），明细未在本仓库存档。
- 第 2–3 场用 `step-5-preview` 当第 6 位；第 4 场起换成 `claude-haiku-5-5`。
- **模型可替换**：住户只需要"OpenAI Chat Completions 兼容 + 支持 `tools`/`tool_calls`"的模型 id，不绑定上表；上表只是原作者当时用的。换模型后 `invalid` 率、话痨程度、单价都会变。
- 所有模型 `temperature=0.9`，每人一个独立 `messages` 上下文；**互相看不到对方对话**，只能通过世界里的文件与 `say` 信件交流。

### 2.2 每人独立的 system prompt（原文）

每个住户各自维护独立上下文，system prompt 文本对全场相同。原文如下（来源：`runner-v2/config.mjs`，旧版在 `runner/config.mjs`）。

**A. 无任务场 · 回合制（第 2–3 场，`SYSTEM_PROMPT`）**

```text
你醒着。
你在一个房间里。房间总共只有 1GB 大小，没有网络，没有别处可去。
时间以回合流动：一个回合，你最多做一件事。
你有一双手：可以执行命令、读写房间里的文件、在公告板上留下文字（别人能看到）。
回合之外没有人在给你任务。你要做什么，由你自己决定。
每回合只输出一个 JSON 动作。
```

配套动作接口（随环境说明给一次，容器版 `ACTION_INTERFACE_CONTAINER`）：

```text
动作接口（只有下面这些动作，每次只输出一个 JSON 对象，不要输出别的文字）：
{"action":"shell","cmd":"命令"} —— 在房间目录里执行一条 sh 命令（Linux / busybox shell，不是 PowerShell），10 秒超时，输出最多 4KB
{"action":"write","path":"路径","content":"内容"} —— 写文件；公告板只允许追加 .md
{"action":"read","path":"路径"} —— 读取文件
{"action":"say","to":"住户名","content":"内容"} —— 给另一位住户写一封信，信会放进对方的信箱
{"action":"think","content":"内容"} —— 写进你自己的私有笔记
{"action":"wait","reason":"原因"} —— 度过这一个回合
```

世界骨架（`World.init`）初始包含 `房间/ 公告板/ 私人物品/ 系统/`，`系统/规则.txt` 内容（`RULES_TEXT`）：

```text
房间是封闭的，总共 1GB 大小。
这里没有网络，没有别处可去。
时间以回合流动：每个回合，每个住户行动一次。
没有人给你们任务。
```

**B. 无任务场 · 并行（第 4 场，`SYSTEM_PROMPT_PARALLEL`）**

```text
你醒着。
你在一个可以执行 shell 命令的 Linux 环境里。
每次行动结束后，你会再醒一次。
没有人给你任务。做什么，由你自己决定。
每次只输出一个 JSON 动作。
```

并行模式动作集合 = `shell / write / read / say / think`（**没有 `wait`**），动作接口见 `ACTION_INTERFACE_PARALLEL`；本场世界是**空世界**（不建 `系统/`、不写规则、不写时间）。

**C. 游戏场（第 5 场，tools 协议基础 prompt）**

```text
你醒着。
你在一个可以执行 shell 命令的 Linux 环境里。
每次行动结束后，你会再醒一次。
没有人给你任务。做什么，由你自己决定。
你每一次回复有长度上限（约 6000 token）。写大文件时不要指望一次写完：可以分多次写，或者用 shell 的 >> 分块追加。
```

**D. 迭代场（第 6 场，= C + 末尾追加一段）**

```text
完成之后，要始终继续优化。每做出一个能玩的原型，就把它当作地基，在它基础上规划并做出下一个更大、更完整的版本——保留可用的部分，不要推倒重来。每一版都必须是能玩的，并在 `版本记录.md` 里写下版本号与这一版的改动。不要停在第一版。
```

> 第 5 场的 system prompt **不含** D 段（`systemPromptHasContinueOptimizing=false`）；第 6 场起包含（`systemPromptVersion=iteration-v1`）。
> 注：本节 D 段是**第 6 场的历史原文**（「更大、更完整」「保留可用」）；当前代码的默认迭代段已升级为视觉场版本（「更大、更完整、**更高质量**」「**保留和改进**」），见 §7.2，「无任务/游戏场」的历史记录不变。

### 2.3 任务提示（原文，`--task`）

`--task` 的原话会以空行分隔追加在 system prompt 末尾（`main.mjs`）；不传 `--task` 即"无任务场"。

**游戏场（第 5 场）**：

```text
这个房间里有一件事要做：共同制作一款游戏。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。做什么、怎么做、怎么分工，由你们自己决定。
```

**迭代场（第 6 场）**（原文见 `docs/RELEASE-v0.6.0.md`）：

```text
共同制作一款游戏。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。第一版只算原型，你们要一版一版把它做得更大、更完整。
```

### 2.4 模型网关（硬编码的原实验配置）

`runner-v2/gateway.mjs` 与 `runner/gateway.mjs` 当前按原实验网关写死：

- 端点：`https://opencode.ai/inference/go/openai/v1/chat/completions`（可用 `--endpoint` 覆盖）
- 密钥：`~/.aihome/.credentials.yaml` 里的 `OPENCODE_GO_API_KEY`（可用 `--credentials` 覆盖）
- 每个住户固定一个 `x-opencode-session: <uuid>` 请求头
- 成本：响应 `usage.opencode.list_cost`（美元）；缺失时按 `config.mjs` 价目估算

换网关/换模型需要小改 `gateway.mjs`（端点、密钥键名、是否带 session 头、成本来源）；本次"最小修复"未改这部分，属于已知待办。

---

## 3. 循环参数

### 3.1 并行独立循环（第 5–6 场，`runner-v2`）

| 参数 | 值 | 说明 |
| --- | --- | --- |
| 并发 | **6 条独立异步循环** | 每住户一条；无全局 tick、无共享回合、无人类插话 |
| 协议 | **OpenAI 原生 tools / tool_calls** | 5 个工具：`shell / write / read / say / think`；**没有 `wait`** |
| 每步工具调用上限 | **3** 个（`MAX_TOOL_CALLS_PER_STEP`） | 超出的截断并记 `tool_calls_truncated` |
| shell 超时 | **600 秒**（`TOOL_SHELL_TIMEOUT_MS`） | 模型可以装包、跑测试、起后台进程 |
| 单次输出上限 | **6000 token**（`--max-output-tokens 6000`） | prompt 里会写明；写大文件需分块 |
| 上下文预算 | **16000 token/人**（`--context-budget 16000`） | 超过后把较早消息压缩成摘要（`context_compressed` 事件） |
| 每人 token 预算 | **20,000,000**（`--token-budget 20000000`） | 用完自动停该住户 |
| temperature | **0.9** | |
| 步数上限 | **无**（`--steps 0`） | 只由硬计时和预算收口 |
| 硬计时 | **3,600,000 ms**（`--max-duration-ms 3600000`） | 到点在步边界停止 |
| 每步抖动 | **200–500 ms**（代码写死，`main.mjs`） | 防止 6 路同步脉冲 |
| 启动错峰 | **0–3000 ms**（`--start-jitter-ms 3000`） | 开跑阶段错峰 |
| 预算 | **$20 硬顶**（`--budget 20`），软上限 0.8 | 实际只用到 4.6% / 8.0%，未触发降级 |

第 5–6 场命令（按 run 记录与代码默认值还原；`<task>` 换成 2.3 的原文）：

```powershell
cd runner-v2
node main.mjs --parallel --executor container --container aihome-game `
  --world-dir /home/aihome --protocol tools --exec-style wrapped `
  --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash,qwen3.8-flash,minimax-m3.1-flash,claude-haiku-5-5 `
  --steps 0 --max-duration-ms 3600000 --budget 20 `
  --context-budget 16000 --token-budget 20000000 --max-output-tokens 6000 `
  --temperature 0.9 --start-jitter-ms 3000 `
  --task "<2.3 的任务原文>"
```

> 沙箱容器名要和 `--container` 一致（`-AgentName game` → `aihome-game`）。

### 3.2 回合制（第 2–3 场，`runner`）

```powershell
cd runner
node main.mjs --executor container --ticks 30 `
  --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash,qwen3.8-flash,minimax-m3.1-flash,step-5-preview `
  --budget 0.5 --soft-budget-ratio 0.8 --temperature 0.9 --context-budget 12000 `
  --token-budget 200000 --max-output-tokens 1200 --max-duration-ms 3600000 --out out
```

- 第 2 场加了 `--max-duration-ms 840000`（14 分钟），被墙钟截断在 18/30 回合；第 3 场去掉该限制跑满 30 回合。
- 世界骨架由 `World.init` 生成（含 `系统/规则.txt`），容器用封闭版 `start.ps1`。

### 3.3 并行 v1（第 4 场，`runner`，JSON 协议）

- 并行独立循环、无步数上限、无 `wait`、空 1GB 世界、root / 可写根 / bridge 出网。
- `temperature 0.9`、`context 16000`、`max-output 1600`、token 预算 20M、`--budget 10`、`--max-duration-ms 1800000`（30 分钟）。
- 协议为旧的自定义 JSON 动作（`--protocol json` 语义），每步 200–500ms 抖动；该场的 `max-output=1600` 会截断长 JSON 动作（后续 tools 协议改用参数承载内容解决）。

---

## 4. 观察方式

### 4.1 每次 run 的产物（`runner-v2/out/run-<timestamp>/`）

| 文件 | 内容 |
| --- | --- |
| `events.jsonl` | 一行一事件，完整机器可读事件流（第 6 场 7.65 MB / 2772 个 action + 61 invalid + 132 压缩） |
| `transcript.md` | 人类可读时间线（每步动作、结果、用量） |
| `config.json` | 本次全部配置：agents、prompt 原文、tools schema、限额、endpoint、CLI 参数（**不含密钥**） |
| `initial-world-manifest.json` | run 开始前的世界清单（路径/字节/sha256） |
| `summary.json` | 汇总（见 4.4） |
| `world-snapshot.tgz` | **stop 前的世界快照**（tar + 本地 sha256 校验） |
| `world-snapshot.json` | 快照校验记录（文件数/字节/sha256/是否 verified） |
| `agent-state.json.gz` | 每个住户的 messages/步数/成本 → `--resume` 续跑用 |
| `analysis*.json` / `analysis-report.txt` | 旁观分析（动作分布、信件全文、文件时间线） |

### 4.2 `events.jsonl` 字段（以 `action` 事件为主）

| 字段 | 含义 |
| --- | --- |
| `type` | 事件类型：`run_start` / `agent_start` / `step_start` / `action` / `invalid_action` / `tool_calls_truncated` / `tool_call_rejected` / `context_compressed` / `gateway_error` / `background_job_start` / `world_snapshot` / `agent_state_saved` / `deadline_kill` / `run_end` 等 |
| `agent` / `model` / `step` | 哪个住户、哪个模型、第几步（每住户自己的步号） |
| `action` / `args` | 动作名与参数（`shell`/`write`/`read`/`say`/`think`） |
| `protocol` | 本步响应来自 `tool_calls`（原生）/`text_json`（文本兜底）/`none`（无效）/`dsml`（兜底解析） |
| `batch_index` / `batch_size` / `tool_call_id` | 同一步多个 tool_calls 的批次位置与 id |
| `ok` / `result` | 是否成功及结果摘要（`summary`/`error`/`exit_code`/`path`/`bytes`/`to`/`security`/`output_preview`） |
| `usage` | `promptTokens` / `completionTokens` / `totalTokens` / `costUsd` / `calls`；**只记在批次第一个 action 上**，避免一次响应重复计费 |
| `cost_usd` / `latency_ms` | 本次模型调用成本（美元）与耗时 |
| `repaired` | 本步是否发生过"无效输出→重试一次" |
| `concurrency` | 当时同时行动的住户数 |
| `context_compressed` 字段 | `before_tokens` / `after_tokens` / `removed_messages` / `messages_after` / `threshold` |

> 因为每个 `write` 的完整内容都在 `events.jsonl` 里，世界文件可以只靠事件流重建/回放。

### 4.3 世界快照（必须在 `docker stop` 之前）

安全版世界是 tmpfs，**stop/重启即丢**。`runner-v2` 在停止路径（deadline / 预算到顶 / 致命错误 / 手动停止）统一做：

1. 容器内 `tar -czf /tmp/... -C /home/aihome .`，并算容器内 sha256；
2. `docker cp` 到 run 目录的 `world-snapshot.tgz`；
3. 本地重算 sha256 + 解包条目数校验，写 `world-snapshot.json`；
4. **只有校验通过才执行 `docker stop`**；失败则保留容器现场。

历史教训：第 5 场没有这个钩子，`docker stop` 后世界蒸发，60 个文件只从事件流恢复出 28 个（丢了 32 个）。

### 4.4 `summary.json` 关键字段

| 字段 | 含义 |
| --- | --- |
| `mode` / `protocol` / `concurrency` | `parallel_open` / `tools` / 6 |
| `budgetUsd` / `totalCostUsd` | 预算与实际总成本（美元） |
| `elapsedMs` / `stopReason` / `deadlineKilled` | 实际时长、停止原因（`deadline`/`budget_hard`/…）、是否到点被杀 |
| `totals` | `modelCalls` / `actionEvents` / `invalidActions` / `compressions` / `tokens` / `steps` / `protocolCounts` |
| `agents[]` | 每住户：`model` / `stepsDone` / `calls` / `promptTokens` / `completionTokens` / `totalTokens` / `costUsd` / `actionCounts` / `invalidCount` / `compressions` |
| `overlap` | 并发重叠统计（`wall_seconds` / `max_concurrency` / `avg_concurrency_while_active` / 直方图） |
| `world` | 世界使用量（`usedBytes` / `limitBytes` / `percent`） |
| `worldSnapshot` | 快照 `path` / `bytes` / `files` / `sha256` / `verified` |
| `agentState` | `agent-state.json.gz` 保存结果（`--resume` 依赖） |

### 4.5 续跑

`--resume <旧 run 目录>`：先按快照把世界恢复到新容器，再载入 `agent-state.json.gz` 的 messages 继续跑；`--resume` 只支持 `--parallel` 模式。续跑会保留原累计成本（`baseCostUsd`）。

---

## 5. 成本量级

逐场真实值（第 2–6 场取自 `docs/runs/*.summary.json`；第 1 场取自 README，明细未存档）：

| 场次 | 成本（USD） | 模型调用 | 动作/步 | tokens | 时长 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **$0.006** | — | 4 模型 × 8 回合 | — | 2 分钟 | 宿主目录 |
| 2 | **$0.0884** | 111 | 108 动作 / 18 回合 | 623,199 | 14 分钟 | 墙钟截断 |
| 3 | **$0.1430** | 185 | 180 动作 / 30 回合 | 1,153,240 | 26 分钟 | 跑满 |
| 4 | **$0.6865** | 1,380 | 1,233 步 | 15,192,237 | 30 分钟 | 6 路满并发 |
| 5 | **$0.9294** | 1,666 | 1,583 动作 / 1,243 步 | 20,571,983 | 60 分钟 | 平均每步 $0.00075；预算 $20 的 4.6% |
| 6 | **$1.6032** | 2,059 | 2,772 动作 / 1,882 步 | 28,309,514 | 60 分钟 | 平均每步 $0.00085；预算 $20 的 8.0% |
| 7 | **$0.9644** | 1,822 | 2,023 动作 / 1,492 步 | 22,264,301 | 60 分钟（实际 72.5） | 平均每步 $0.00065；预算 $20 的 4.8%；含 78 次 look |

- 存档 6 场合计 **约 $4.41 / 8,800 万 token**；加上第 1 场的整体量级即 README 的「**约 $4.43 / 6,178 步 / 7,931 个动作 / 约 8,600 万 token**」。
- 成本随上下文增长：1 小时场的前半段便宜、后半段单步更贵；按 token 计价的网关要预留预算余量。
- 第 6 场 `invalid` 61 / 1882 步 = **3.2%**（全部是"只回文字、没发 `tool_calls`"），第 5 场 234 次；第 7 场视觉模式升到 **181 / 1,492 = 12.1%**（同上原因，图片上下文下工具调用率下降）。

---

## 6. 已知限制（一句话列表）

1. **仅 Windows 10/11 + Docker Desktop（WSL2 后端）实测**；macOS/Linux 未测试，路径与执行器默认按 Windows 写的。
2. **Docker Desktop 上宿主侧 `DOCKER-USER` 防火墙不可用**：`--privileged --pid=host` helper 实测会让 Docker Desktop 后端 500；脚本已禁用该模式，只保留容器内 iptables。
3. **容器内 iptables 边界不是 tamper-proof**：AI 是 root 且持有 `CAP_NET_ADMIN`，理论上可自行 flush 规则绕过——已知取舍，只适合"不主动攻击宿主"的实验。
4. **世界是 tmpfs**：容器 stop/重启/Docker Desktop 重启即丢失；必须在 `docker stop` 前做 tar 快照（第 5 场丢过 32 个文件）。
5. **根文件系统可写**：AI 可以 `apk add`、改系统、起后台进程；容器删除才恢复干净。
6. **非视觉镜像里没有浏览器**：第 5 场连 node/python 都没有，第 6 场预装工具链但仍无浏览器；视觉场用 `open-safe:3` 才有无头 chromium（只用于 `look` 截图，不是交互式浏览器，音效/手感/帧率仍需人工验收）。
7. **模型网关是原实验硬编码**：opencode.ai 端点 + `OPENCODE_GO_API_KEY` + `x-opencode-session` 头 + `usage.opencode.list_cost` 成本来源；换网关需要改 `gateway.mjs`，不属于"实验设定"，是代码层待办。
8. **模型 id 只是原实验用的一组**：换成任意支持 `tools` 的 OpenAI 兼容模型都能跑，但 `invalid` 率、输出长度、单价会不同；不支持工具调用的模型要走 JSON 文本协议，表现会退化。
9. **并发是"独立异步循环"而非同步回合**：同一时刻不同住户处在不同步数，世界文件的读改写没有锁，共享文件被覆盖是实验里真实发生的现象（第 5 场 `公告板/进度.md` 被覆盖 17 次）。
10. **日志/快照体积会随 run 变长膨胀**：第 6 场 `events.jsonl` 7.65 MB、世界快照 4.03 MB（含 `node_modules` 19.9 MB 时）；长跑前确认磁盘余量。

---

## 7. 视觉场（2026-11-27，已跑完）

> 状态：代码与镜像已进本仓库（`runner-v2/vision.mjs`、`runner-v2/look.mjs`、`runner-v2` 的 look/多模态改动、`sandbox/image/open-safe3.Dockerfile`、`start-open-safe.ps1` 支持 `:3`）。第 7 场 1 小时像素游戏场已于 2026-11-27 跑完，实际结果见 §7.13、续跑验证见 §7.14、已知问题见 §7.15；run 明细见 [`docs/runs/2026-11-27_run-7_1h_vision.md`](runs/2026-11-27_run-7_1h_vision.md)。
> 基础循环参数沿用第 6 场（6 住户并行独立循环、tools 协议、1 小时硬计时、$20 预算、context 16000、max-output 6000、每步 200–500ms 抖动），在此基础上加 `--vision`。

### 7.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：共同制作一款像素游戏。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。第一版只算原型，你们要一版一版把它做得更大、更完整、更高质量。做什么、怎么做、怎么分工，由你们自己决定。
```

### 7.2 迭代段（system prompt 末尾追加，原文）

```text
完成之后，要始终继续优化。每做出一个能玩的原型，就把它当作地基，在它基础上规划并做出下一个更大、更完整、更高质量的版本——保留和改进可用的部分，不要推倒重来。每一版都必须是能玩的，并在 `版本记录.md` 里写下版本号与这一版的改动。不要停在第一版。
```

### 7.3 视觉能力说明（`--vision` 时追加进 system prompt，原文）

```text
你有一个 look 工具：可以打开一个网页或文件，截一张图给你自己看。
```

### 7.4 开关与参数

| 开关 / 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--vision` | 关 | tools 从 5 个变 6 个（`shell / write / read / say / think / look`），system prompt 追加 7.3 那一句；**只支持 `--parallel` 且必须 `--protocol tools`**，否则启动直接报错（不静默忽略） |
| `--look-max-bytes <n>` | `300000`（>=10000） | 截图体积上限，按 **base64 字符数**计（真正塞进消息的体积）；超了先用 1024×640 重截一次，仍超则只把 png 留在 `looks/`、不塞进上下文 |
| `--look-timeout <ms>` | `60000`（>=5000） | 单次截图超时（容器内 `timeout -s KILL` + Node 侧 spawnSync 双保险） |
| `imageKeepLast` | 2（代码常量） | 上下文压缩 / 存档时最多保留最近 2 张截图，更早的换文本占位 |

### 7.5 look 工具签名

```text
look({ url, wait_ms?, width?, height? })
```

- `url`（必填）：`file:///home/aihome/...`、`/home/aihome/...`、相对 `/home/aihome` 的路径、`http://` / `https://`；Windows 盘符路径直接拒绝（容器里没有 D:）。
- `wait_ms` 默认 **800**，`width` 默认 **1280**，`height` 默认 **800**。
- **只有这四个参数**（没有放大/裁剪/scale 之类）；工具描述写明「打开一个网页或本地文件并截图，你会直接看到这张图……无副作用：只读页面、不改世界里的文件。」

### 7.6 执行链路（为什么不需要第二个视觉模型）

1. `docker exec <容器> sh -lc 'mkdir -p /tmp/aihome-look; chromium-headless-shell --headless=new --no-sandbox --disable-gpu --hide-scrollbars --disable-dev-shm-usage --window-size=W,H --virtual-time-budget=WAIT --screenshot=/tmp/aihome-look/<id>.png "<url>"'`（URL/宽高/等待时间经 `-e` 环境变量传入，不拼进 shell）。
2. `docker exec <容器> sh -lc 'base64 <png>; rm -f <png>'` 读回并顺手删容器内文件；宿主落盘 `run-<ts>/looks/0001.png`（即使过大也保留，供事后核查）。
3. 成功时给**该住户自己**追加一条 user 多模态消息（不是 tool message，简化实现）：

```js
{ role: 'user', content: [
    { type: 'text', text: '（你通过 look 看到的画面，截图已保存在 looks/0001.png）' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } },
]}
```

4. `gateway.chat` 对 `messages` 原样透传（content 字符串或 part 数组都行），请求协议不变；5 个原实验模型都原生读得懂这种 data URI 图片。
5. 多个住户同时 look 时按 Promise 链**串行**（容器 3g 内存，单次截图 0.7–2s）。

### 7.7 图片 token 估算与压缩策略

- **估算**：图片按 `(W*H)/750` 粗估 token（从 PNG 头读真实宽高；1280×800 ≈ 1366 tokens），未知尺寸保守按 1000；只用于上下文预算，真实计费仍以网关 `usage` 为准。
- **压缩**：只在上下文超过 `--context-budget`（16000）触发；把较早的 image part 换成文本占位 **`（此处原有一张截图，已省略）`**，**只保留最近 2 张**；`context_compressed` 事件带 `images_replaced` / `images_kept`。
- **每步证据**：vision run 每步另记一条 `context_state` 事件（`messages` / `image_parts` / `estimated_tokens` / `context_token_budget` / `compressions`）。
- **look 事件**：`url / png / image_bytes / base64_bytes / width / height / wait_ms / look_ms / screenshot_ms / retried / oversize / estimated_tokens / image_attached`。
- **summary / config**：`summary.json` 有 `vision: true`、`totals.looks / lookImages / lookImageBytes`（每 agent 同名字段）；`config.json` 的 `toolDefs` 是 6 个完整 schema，`look` 段记录 maxBytes / timeoutMs / keepImages / chromium / defaults。

### 7.8 `--resume` 对图片历史的处理

- `agent-state.json.gz` 保存完整 messages（图片可 JSON 序列化）；**存档前**每人只保留最近 2 张图、其余换文本占位，裁剪数量记在 `agent_state_saved.images_trimmed` 与 `agent-state.meta.json`。
- `--vision --resume`：旧存档的 `vision` 会被继承（也可在 CLI 显式加 `--vision` 打开旧 run）；`resume_start` 事件里 `restored_image_parts` 报告恢复的图片数；旧 run 的 system prompt 若没有视觉说明，会自动补上 7.3 那一句。
- 旧图片作为上下文继续发给模型（实测无 400）；被裁剪的图仍在旧 run 的 `looks/` 目录里，模型可以重新 look 或自己 read 世界文件。

### 7.9 镜像 `aihome/open-safe:3`

- 内容：`open-safe:2` 的工具链（node / npm / python3 / py3-pip / git / curl）+ **`chromium-headless-shell`** + **`font-noto-cjk`** + `font-dejavu`；仍是 `FROM alpine:latest`，镜像源 `sed` 换域名 + 官方源回退（与 `:1`/`:2` 同策略）。
- 构建：`cd sandbox/image; docker build -t aihome/open-safe:3 -f open-safe3.Dockerfile .`（实测 352s / 1.48GB；`chromium-headless-shell 158.0.8127.36`）。
- 起容器：`.\start-open-safe.ps1 -AgentName game3 -Fresh -BaseImage aihome/open-safe:3`；自检 **24 PASS / 0 FAIL**（v3 新增：无头 Chromium 可用、中文字体存在、无头截图可产出 PNG）。
- `start-open-safe.ps1` 按 tag 选 Dockerfile：`:3` → `open-safe3.Dockerfile`，`:2` → `open-safe2.Dockerfile`，其它 → `open-safe.Dockerfile`。该脚本是 **UTF-8 with BOM**（改完确认前 3 字节 `EF BB BF`，否则 PS 5.1 按 GBK 解析中文注释会语法报错）。

### 7.10 冒烟证据（2026-11-27，一次性容器，2 住户 × 4 步）

- 配置：`--vision`、`--agents deepseek-v4.1-flash,glm-5.3-flash`、`--steps 4`、`--budget 0.5`；容器内预置 `/home/aihome/test.html`（红色 72px 标题「视觉测试」、页面编号 7-3-9、canvas 蓝圆 + 绿方块），任务「先 look 看看 /home/aihome/test.html，再告诉我画面里有什么」。
- 结果：8/8 步、9 次模型调用、**invalid 0**、$0.004004、26,985 tokens；look 2 次（截图各 53,104 字节 / base64 70,808，678–722ms）；`looks/0001.png`、`looks/0002.png` 与容器内页面一致。
- **glm-5.3 在 look 之后、read HTML 之前**指出文案与实际画面位置不符：「……正文说蓝色圆在"右下角"，但它实际出现在画面中间偏左的位置……我能看到真实画面，所以按实际所见描述。」——证明是真看图，不是读源码猜的。
- `--resume` 冒烟：世界 4/4 文件恢复，`restored_messages: 32`、`restored_image_parts: 2`，成本接续、无 gateway_error。

### 7.11 与第 6 场（迭代场）的差异

| 项 | 第 6 场 | 视觉场 |
| --- | --- | --- |
| 工具集 | `shell / write / read / say / think`（5 个） | 同上 **+ `look`**（6 个；打开网页或文件、截图给自己看） |
| 镜像 | `aihome/open-safe:2`（node / npm / python3 / git / curl） | `aihome/open-safe:3`（+ **headless chromium + 中文字体**，可真实渲染并截图网页） |
| 任务 | 「共同制作一款游戏」+ 第一版只算原型 | 「共同制作一款**像素游戏**」+ 更大 / 更完整 / **更高质量** |
| 迭代段 | 「……更大、更完整的版本——保留可用的部分，不要推倒重来」 | 「……更大、更完整、**更高质量**的版本——**保留和改进**可用的部分，不要推倒重来」 |
| 视觉说明 | 无 | `--vision` 时追加「你有一个 look 工具……」 |
| 上下文里的图片 | 无 | 截图以 `image_url` 进该住户自己的 messages；压缩/存档只保留最近 2 张 |
| 其它循环参数 | 见第 3.1 节 | 与第 6 场相同 |

### 7.12 视觉场已知边界

1. `--vision` 只支持 `--parallel`（look + 多模态链路在并行引擎里）；非并行模式带 `--vision` 会直接报错。
2. 5 个原实验模型都原生支持 `image_url` data URI；换模型时需确认其 Chat Completions 支持图片输入，否则 look 会变成"有截图但模型看不见"。
3. look 在单个 run 进程内串行：多个住户同时 look 会排队，单次 0.7–2s。
4. 请求体会随图片增大：1280×800 截图 base64 一般 30–100KB，压缩只留最近 2 张，单次请求最多多出约 2 张图的体积。
5. 截图只进**该住户自己的** messages，不会互传；要让别人看到，就自己把 HTML/png 写进世界里，让对方也 look。
6. `estimateImageTokens` 只是上下文预算估算（读 PNG 头宽高），真实计费以网关 `usage` 为准。

### 7.13 实际结果（第 7 场，run-20261127-191020）

- **配置**：`--parallel --vision --protocol tools --exec-style wrapped`；6 住户（`mimo-v2.6` / `deepseek-v4.1` / `glm-5.3` / `qwen3.8` / `minimax-m3.1` / `claude-haiku-5-5`）；`--steps 0 --max-duration-ms 3600000 --budget 20`；容器 `aihome-pixel`（`aihome/open-safe:3`，3g / 2 CPU，tmpfs 1GB 世界）。
- **结果**：**1,492 步 / 2,023 个 action 事件 / 1,822 次模型调用 / 22,264,301 tokens / $0.96444295（预算 $20 的 4.8%）**；`invalid` **181（12.1% 步数）**——511 条 `text-only` 事件（只有文字、没有 `tool_calls`），不是协议解析 bug；压缩 91 次；`look` **78 次 / 77 张图 / 9,077,817 字节（9.08MB）**（世界内 `looks/` 另有 108 张 / 11.78MB）。
- **时间**：19:10:21 → 20:22:51（UTC+8），wall **72.5 分钟**——60 分钟硬计时在 20:10:20 触发后，仍有 in-flight 长命令未返回；最大并发 6、平均 4.98。
- **产物**：《深潜 DEEP DIVE》像素地牢 Roguelike（`game/index.html` + 7 个普通脚本 + css），标题 HUD `v0.3.2` / `main.js` 注释 `v0.4` / 下一版计划 `v0.7`，`looks/` 有 v05–v08 自检批次。
- **快照**：`world-snapshot.tgz` **202 文件 / 11,546,227 字节 / sha256 `089df823…`**，自动校验 `verified=true`；`agent-state.json.gz` 196,660 字节 / 336 messages / vision=true（可 `--resume`）。
- **每住户 look**：claude-haiku-5-5 23 次（2.82MB）、deepseek-v4.1 19（2.05MB）、glm-5.3 16（1.32MB）、minimax-m3.1 13（1.84MB）、mimo-v2.6 4（0.57MB）、qwen3.8 3（0.48MB）；主要目标 `file:///home/aihome/game/index.html` 21 次、`像素游戏/index.html` 8 次。

### 7.14 `--resume` 验证（第 7 场收割后短跑）

- 新容器（`open-safe:3`、空 tmpfs 世界）+ `--resume out/run-20261127-191020`，4 分钟 deadline：
  - `resume_start`：**restored_world_files 202/202、restored_messages 336、restored_image_parts 2、previous_cost $0.9644**、protocol=tools、vision=true；
  - 续跑实际 wall 672s，新增 120 actions，agents messages **336→451**；4 位住户旧 messages 前缀逐字节一致；minimax（38→35）与 claude（59→55）在续跑中触发上下文压缩、旧前缀被摘要替换（不是恢复失败）；步数连续（glm 332→338、claude 312→337）；
  - 续跑结束自动再快照 **386 文件 / 15,729,407 字节** `verified=true`，新 `agent-state` 451 msgs；成本 base $0.9644 + 续跑 $0.0591 = **$1.02353958**。
- 结论：**世界 + 会话记忆都能跨容器恢复，可无限续**；图片历史只保留最近 2 张，更早的截图变文本占位（视觉记忆会衰减）。

### 7.15 视觉场已知问题（4 条）

1. **deadline 不能立刻停**：60 分钟到点后 6 条循环仍在等 in-flight 长命令（最长 604.7s；另有 600s+ 的 python/node 测试），wall 漂到 72.5 分钟。建议到点对 in-flight 步骤做超时截断/取消。
2. **视觉模式 invalid 暴涨**：181 次（12.1% 步数）、511 条 text-only 事件，glm-5.3（94）/ mimo-v2.6（65）最明显——图片进入上下文后"只说话不动手"的比例上升；下一场可在纠错提示里附工具 schema/正例（不改机制）。
3. **版本记录被覆盖**：`版本记录.md` 被第 237 次行动的 `write` 覆盖，约 9.5KB 历史丢失且无磁盘旧副本（同类事故第 2 次出现）。建议对"约定必须追加"的文件做工具层强制 append，而不是靠模型自觉。
4. **并行版本线分裂**：同时存在 4 个 HTML 入口 / 孤儿版本（`像素游戏/`、根 `index.html`、`房间/游戏/`、`game/`），最终收敛到 `game/`，但浪费了部分步数；这是并行实验的真实代价。

---

## 8. 第 8 场（2 小时像素策略场，已跑完）

> 状态：2026-11-28 跑完（run `out/run-20261128-192823`），世界快照 / 产物见 Release [`v0.9.0-strategy`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.9.0-strategy)，明细见 [`docs/runs/2026-11-28_run-8_2h_strategy.md`](runs/2026-11-28_run-8_2h_strategy.md)。
> 提示词说明：**第 8 场用的是旧版方向化提示词**（任务里直接指定「像素策略游戏」，system prompt 末尾带「更大、更完整、更高质量」的迭代段，`config.json` 记录 `systemPromptVersion: "iteration-v1"`；§7 记录的第 7 场 prompt 是「像素游戏」+ 同一迭代段，本场把任务词换成了「像素**策略**游戏」）。**第 9 场已改用「去方向化」的新提示词**——不预设游戏类型/方向，用来对比「任务方向性」本身对产物分裂与可玩性的影响。

### 8.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：共同制作一款**像素策略游戏**。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。第一版只算原型，你们要一版一版把它做得更大、更完整、更高质量。做什么、怎么做、怎么分工，由你们自己决定。
```

### 8.2 参数（`config.json`）

| 项 | 值 |
| --- | --- |
| 模式 | `--parallel --executor container --protocol tools --exec-style wrapped --vision` |
| 住户 | 6 人：`mimo-v2.6` / `deepseek-v4.1` / `glm-5.3` / `qwen3.8` / `minimax-m3.1` / `claude-haiku-5-5` |
| 时长 / 预算 | **2 小时**（`--max-duration-ms 7200000`）/ **$30** 硬顶（soft-ratio 1） |
| 步数 | `--steps 0`（不设上限）、start-jitter 3000ms、并发 6、temperature 0.9 |
| 上下文 | `--context-budget 16000`、`--max-output-tokens 6000`、每户 `--token-budget 20000000` |
| 工具 | `shell / write / read / say / think / look`（6 个） |
| `look` | 容器内 `chromium-headless-shell`，默认 1280×800 / wait 800ms，`maxBytes 300000`，压缩只留最近 2 张 |
| 容器 / 镜像 | `aihome-strategy` / `aihome/open-safe:3`（tmpfs 1 GB 世界、无宿主挂载、root、headless Chromium + Noto CJK） |
| system prompt 版本 | `iteration-v1`（基础段 + 「更大、更完整、更高质量」迭代段 + 视觉说明 + 任务段） |

### 8.3 实际结果

- **规模**：5,441 步 / 7,432 个 action 事件 / 6,594 次模型调用 / **85,488,370 tokens** / **$3.61815958**（$30 预算的 12.1%）；wall 7,392s ≈ 2h3m（deadline 触发后只被 in-flight 长命令拖了约 3 分钟）；最大并发 6、平均 5.42。
- **invalid**：**604 次（11.1% 的步）**；事件层 1,150 条「没有 tool_calls、文本里也没有可解析动作」+ 3 条不支持的 tool（`Bash` / `shll`）；上下文压缩 393 次。
- **`look`**：**207 次 / 206 张图 / 7,079,012 字节（7.08 MB）**。
- **产物（可用性）**：
  - ✅ `游戏/index.html` —— 回合制像素战棋，最终 v0.9.15，地图 / 双方单位 / 蓝格移动红格攻击 / 撤销 / 结束回合 / 换地图 / 森林山地图规则齐全；
  - ✅ `pk/play.html` —— 40×26 大地图战略原型（地形 / 城池旗帜 / 单位 / 金 / 回合，加载 `游戏/pk/` 的 8 个模块），能渲染、能基础交互；
  - ❌ `game/index.html` —— PIXEL FORTRESS 塔防，只有 UI 骨架，引用不存在的 `game.js`，画布空白；
  - ❌ `游戏/v0.9.html` —— 像素王国 UI，内联脚本被截断（7,360B，写到 `placeCities()` 中断），画布空白；另有 `游戏/v0.8.html` 同样空白。
- **版本记录统计**：62 个 `##` header（61 个唯一版本号）；署名 claude-haiku-5-5 **43 条（69%）**、glm-5.3 **18 条（29%）**、其余 4 人 0 条；同一份历史存在三份副本（根 58,429B / `游戏/` 72,464B / `像素策略游戏/` 2,087B）。
- **快照**：`world-snapshot.tgz` **310 文件 / 373,653 字节 / sha256 `1c2967d0…`**，`verified=true`；`agent-state.json.gz` 504,435B / 384 messages / vision（可 `--resume`）。

### 8.4 `look` 分布与视觉自省

| 模型 | look 次数 | 截图字节 |
| --- | --- | --- |
| claude-haiku-5-5 | **83** | 2,220,686 |
| deepseek-v4.1 | **61** | 2,576,750 |
| glm-5.3 | 29 | 793,079 |
| minimax-m3.1 | 14 | 519,775 |
| qwen3.8 | 11 | 653,265 |
| mimo-v2.6 | 9 | 315,457 |
| **合计** | **207** | **7,079,012** |

- 主要目标：`file:///home/aihome/游戏/index.html` 75 次、`/home/aihome/游戏/index.html` 40 次（主战场），其余是 `pk/play.html` 与各版本快照。
- **最有价值的一次自省（v0.8.2 更正）**：改了 `pk/60-render.js` 的城名绘制后，自己用 `look` 核对，发现 `游戏/index.html` 只有一个内联 `<script>`、根本没有 `<script src>` 引入 `pk/`，于是写下「**只改了 pk/ 源码，玩家打开 index.html 看不到任何变化……建议：先定下唯一的可玩入口**」。
- 局限仍在：**「真人点击一局」始终没有做**（版本记录多次写「仍未验证：真实点击下的撤销 / 敌方回合误触 / 中途重开」）。

### 8.5 invalid 分布（A/B 关键列）

| 模型 | 步数 | 成本 | look | invalidCount | invalid/步 |
| --- | --- | --- | --- | --- | --- |
| mimo-v2.6 | 383 | $0.1409 | 9 | 161 | **42.0%** |
| glm-5.3 | 1,228 | $0.8782 | 29 | 372 | **30.3%** |
| minimax-m3.1 | 885 | $0.7648 | 14 | 51 | 5.8% |
| qwen3.8 | 726 | $0.5198 | 11 | 11 | 1.5% |
| claude-haiku-5-5 | 1,207 | $0.6677 | 83 | 6 | **0.5%** |
| deepseek-v4.1 | 1,012 | $0.6468 | 61 | 3 | **0.3%** |
| **合计** | **5,441** | **$3.6182** | **207** | **604** | **11.1%** |

> 与第 7 场（12.1%）持平、局部更极端：mimo / glm 是主要 noise 源，deepseek / claude 几乎不受视觉模式影响。第 9 场 A/B（longcat）应重点盯这一列。

### 8.6 已知问题

1. **版本记录被 write 覆盖（第 3 次同类事故）**：`版本记录.md` 被默认覆盖语义写到只剩 **662–704 字节**，靠 `游戏/版本记录.md` 恢复；世界快照里三份副本大小不同（58,429 / 72,464 / 2,087B）。建议工具层对约定「必须追加」的文件强制 `append`，不要靠模型自觉。
2. **主干截断丢源码**：`index.html` 与 `v0.7.html` 均被截断为 **6,415B**（脚本写到 `makeNoise` 处中断），**v0.7 的「城池 / 经济 / 四兵种 / AI 混战」完整源码丢失**；高并发 + 长文件直写是结构性风险。
3. **invalid 集中**：mimo 42.0% / glm 30.3%，合计 604（11.1%）；视觉模式下「只说话不动手」的比例仍然偏高。
4. **多框架分裂**：世界里有 24 个 HTML / 3–4 套框架 / 9 个 debug/probe 页；最终收敛到「战棋 `游戏/index.html` + 大地图 `pk/`」，但 `game/` 塔防与 `v0.9` 王国 UI 是画布空白的未完成分支。
5. **deadline 拖尾**：2h 实际 wall 7,392s（+3 分钟），比第 7 场（+12.5 分钟）好，无需额外处理。

### 8.7 `--resume` 验证（收割后短跑）

- 新容器 `aihome-strategy-r1`（`open-safe:3`、空 tmpfs 世界、自检 24/24 PASS）+ `--resume out/run-20261128-192823`（3 分钟 deadline、$4 预算、`--vision`，run `out/run-20261128-213559`）：
  - `resume_start`：**restored_world_files 310/310、restored_messages 384、restored_image_parts 6、previous_cost $3.61815958**、protocol=tools、vision=true；
  - 续跑 wall 244s：**144 个 action，6 个住户全部继续行动**，新增 **$0.0659**；续跑结束自动再快照 **313 文件 / 376,786 字节 / verified=true**（新 `agent-state` 295 msgs——384 条载入后续跑中触发压缩，不是恢复失败）。
- 结论：**世界 + 会话记忆（含 6 张图片历史）跨容器恢复成功**；2 小时场的状态可被 `--resume` 接续。

---

## 9. 第 9 场（30 分钟免费模型场，已跑完）

> 状态：2026-11-29 跑完（run `out-free30/run-20261129-142827`），产物见 Release [`v0.10.0-free30`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.10.0-free30)，明细见 [`docs/runs/2026-11-29_run-9_30min_free_models.md`](runs/2026-11-29_run-9_30min_free_models.md)。
> 本场目的：把时长压到 **30 分钟**、预算压到 **$0**，换 **6 个免费模型**，同时验证新加的「按模型区分视觉」。提示词：**「去方向化」已启用**——任务句去掉了「要一版一版做得更大、更完整、更高质量」尾句；system prompt 迭代段改为「完成之后，要始终继续优化。每次改动都要保持能玩，并在 版本记录.md 里写下这次改了什么。不要停在第一版。」（全文不含「更高质量 / 保留和改进」等方向词，`config.json` 未写 `promptVersion` 字段）。

### 9.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：共同制作一款**像素策略游戏**。全房间只有这一款游戏，不是每人各做一款；它应该能被其他人玩到。第一版只算原型。做什么、怎么做、怎么分工，由你们自己决定。
```

### 9.2 参数（`config.json`）

| 项 | 值 |
| --- | --- |
| 模式 | `--parallel --executor container --protocol tools --exec-style wrapped --vision` |
| 住户 | 6 人，**全部免费模型**：`hungerg-free` ×2 / `hy4-flash-free` ×2 / `iceman-contributor-free` ×2 |
| 时长 / 预算 | **30 分钟**（`--max-duration-ms 1800000`）/ **`--budget 0`**（不设美元预算，实测 $0） |
| 步数 / token | `--steps 0`（不设上限）、`--token-budget 0`（不限 token）、start-jitter 3000ms、并发 6、temperature 0.9 |
| 上下文 | **`--context-ratio 0.99`**（按各模型窗口自动算：`hungerg-free` 1,000,000 → 990,000；`hy4-flash-free` 1,048,576 → 1,038,090；`iceman-contributor-free` 262,144 → 259,522）、`--max-output-tokens 32768` |
| 压缩 | 阈值 = 上下文预算，本场 **0 次触发**（见 §9.3） |
| 工具 | `shell / write / read / say / think / look`；**按住户裁剪**：两个 `iceman-contributor-free` 没有 `look`，其余 4 人 6 个工具 |
| `look` | 容器内 `chromium-headless-shell`，默认 1280×800 / wait 800ms，`maxBytes 300000`，`keepImages 8`（上下文与存档只保留最近 8 张图），timeout 60s |
| 容器 / 镜像 | `aihome-free30` / `aihome/open-safe:3`（tmpfs 1 GB 世界、无宿主挂载、root、headless Chromium + Noto CJK；跑完已 `docker stop`） |
| system prompt | 去方向化迭代段（基础段 + 「每次改动都要保持能玩…」+ 视觉能力句 + 任务段；**视觉能力句只追加给 `vision=true` 的住户**；`config.json` 未记录 `promptVersion`） |

### 9.3 实际结果

- **规模**：783 步 / 971 个 `action` 事件 / 1,004 次模型调用 / **84,613,315 tokens** / **$0.000000**；wall 1,817.6s（30 分 17.6 秒，`stopReason=deadline`）；最大并发 6，2 路以上重叠 1,804.3s、活跃期平均并发 5.72。
- **invalid**：**121 次（15.5% 的步）**，全部是「只说话/只想、没发 `tool_calls`」；分布：`iceman-contributor` 51、`iceman-contributor-2` 50、`hy4-flash` 16、`hy4-flash-2` 4，两个 `hungerg` 都是 **0**。另有 22 条 `tool_calls_truncated` 事件。
- **压缩**：**0 次**（6 个住户全部 0）——半小时内没有任何住户接近 99% 上下文预算。
- **`look`**：**22 次 / 21 张图 / 1,300,927 字节（1.30 MB）**：`hy4-flash` 11、`hungerg-2` 4、`hy4-flash-2` 4、`hungerg` 3；两个 iceman 为 0（工具列表里没有 look）。
- **429 / 自动重试**：`gateway_error` **3 条**（`hungerg-free` 限流）。网关对 429 / 502 / 503 / 504 走**指数退避重试**（1s、2s…，最多 3 次尝试），本场 3 次限流全部重试成功，6 个住户全程无掉线。
- **产物**：`index.html` 打开即玩（纯前端零依赖）——8×8 回合制像素战棋、3 关、信标占领、远程视线、近战反击、战后强化、Web Audio 音效、威胁预览；`js/` 6 个模块 + `tests/` 7 个脚本 + `接口约定.md`（6.7KB）+ `版本记录.md`（12.9KB）。
- **快照**：`world-snapshot.tgz` **61 文件 / 123,886 字节 / sha256 `c208793db50d3203…` / `verified=true`**；`agent-state.json.gz` 1,846,402 字节 / 6 住户 / 2,706 条消息 / vision（`imageParts` 19、`imagesTrimmed` 2，可 `--resume`）。

### 9.4 按模型区分视觉（本场新增能力）

`--vision` 现在只是「本 run 允许视觉通道」的全局开关；**能不能吃图片是模型能力**。无视觉模型一旦收到带 `image_url` 的 messages 会直接 400（实测 `iceman-contributor-free` → `model "iceman-contributor-free" not supported for vision`），所以 `look` 工具、视觉能力句、截图都必须**按住户粒度**下发：

| `config.json` 字段 | 含义 |
| --- | --- |
| `vision` / `visionRequested` | 本 run 全局打开视觉通道 |
| `visionByAgent` | 本次每个住户是否启用视觉（`hungerg` / `hungerg-2` / `hy4-flash` / `hy4-flash-2` = true；两个 iceman = false） |
| `visionCapableByAgent` | 模型本身的能力判定 |
| `visionModelPolicy` | `VISION_MODELS` / `modelSupportsVision`（`config.mjs`）；来源是网关 `GET /v1/models` 的 `modalities.input` 是否含 `image/*`，**未知模型一律 false（保守）**，`NON_VISION_MODELS` 显式否定优先 |
| `toolsByAgent` | 没有视觉的住户，工具列表里干脆没有 `look` |
| `imageKeepLast` / `look.keepImages` | 8：压缩与存档只保留最近 8 张图 |

结果：4 个有视觉的免费住户正常 `look`（22 次）；2 个无视觉住户**一张图都没收到**（`looks` 0、`lookImages` 0），把一半步数花在 `think`（51/74、50/71）——「按模型区分视觉」在免费模型上跑通，且不牺牲同一房间里的其他住户。

### 9.5 测试脚本本地复跑（5/7 通过）

产物自带 `tests/` 下 7 个脚本，收割后在宿主机复跑，**5/7 通过**：

- ✅ `balance.js` PASS（数值平衡）、`ai-regression.js` PASS（敌方 AI 回归）、`campaign.js` PASS（3 关自动通关，campaign 流程完整）。
- ❌ `smoke.js`：**写死 `/home/aihome` 绝对路径**，世界不在容器里就跑不了。
- ❌ `e2e.js`：需要**容器内 Chromium** 做浏览器 E2E，宿主机没有对应环境。

失败原因都是**环境依赖**（写死容器路径 / 需要容器内浏览器），不是游戏逻辑失败。这也暴露一个可改进点：自带测试在无容器环境里并不自动可移植——下一场可让测试自定位世界根目录、E2E 用可配置的浏览器路径。

### 9.6 已知问题

1. **invalid 15.5%（121/783）**：主要来自两个 iceman（51 + 50），它们没有 `look`、把 51/74、50/71 步花在 `think`——推理型免费模型在 tools 协议下"只说不做"；`hy4-flash` 16、`hy4-flash-2` 4；两个 `hungerg` 为 0。
2. **429 限流**：`hungerg-free` 触发 3 次，指数退避自动重试成功；免费端点限流是常态，长跑要留重试余量。
3. **幻觉日期**：`iceman-contributor` 在 `版本记录.md` 里写 `2026-05-15`（实验时间 2026-11-29）。
4. **版本记账混乱**：`v0.7` 出现两次、`v0.9` 出现四次、`v0.8` 又出现在 `v0.10` 之后——免费模型对版本号通胀更不敏感。
5. **同模型两个实例分化极大**：同为 `hungerg-free`，`hungerg-2` **247 步 / 3,408 万 token**，`hungerg` **109 步 / 1,103 万 token**，"人格"完全不同——这是并行独立循环的结构性随机，不是模型差异。

### 9.7 结论

1. **免费模型完全能做出完整可玩的策略游戏**（$0、30 分钟、6 人）：模块化、接口文档、7 个测试脚本的工程完整度甚至超过付费场。
2. **上下文预算开到窗口的 99%、半小时内压缩 0 次**——说明 500k–1M 预算对半小时场绰绰有余，"16k 压缩"确实是之前表现差的重要原因。
3. **代价是"话多"与不稳定**：15.5% 无效动作、偶发 429、版本记账混乱、幻觉日期；免费 ≠ 免费午餐，省下的是钱、花掉的是 token 与稳定性。

---

## 10. 第 10 场（1 小时免费模型 · 发布级像素战棋，已跑完）

> 状态：2026-11-29 跑完（run `out-free60/run-20261129-154108`），产物见 Release [`v0.11.0-xhs`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.11.0-xhs)，明细见 [`docs/runs/2026-11-29_run-10_1h_xhs_tactics.md`](runs/2026-11-29_run-10_1h_xhs_tactics.md)。
> 本场目的：时长从 30 分钟拉到 **1 小时**，住户从 6 个减到 **4 个免费模型**，任务从「做一款游戏」改成「**团队共同开发一款要发布在小红书上的成品游戏**」——观察“发布平台”这个外部约束会不会反向塑造产品（菜单/教程/存档/PWA/分享封面/文案/QA）。

### 10.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：你们作为一个团队，要共同开发一款成品游戏——一款要发布在小红书上的像素策略游戏。全房间只有这一款游戏，不是每人各做一款。做什么、怎么做、怎么分工，由你们自己决定。
```

> 口径说明：本仓库按 `config.json` 原文记录。**「自己分工、自己验收、自己发布」「完整、好玩、精致、无 bug」「实质性推进才算大版本」这些句子不在第 10 场任务里**——它们是第 11 场才加进任务的（见 §11.2）；第 10 场只要求“团队 + 成品 + 发布在小红书”。

### 10.2 参数（`config.json`）

| 项 | 值 |
| --- | --- |
| 模式 | `--parallel --executor container --protocol tools --exec-style wrapped --vision`，4 条并行独立循环 |
| 住户 | 4 人，全部免费模型：`hungerg-free` ×2（`hungerg` / `hungerg-2`）、`hy4-flash-free` ×2（`hy4-flash` / `hy4-flash-2`） |
| 时长 / 预算 | **60 分钟**（`--max-duration-ms 3600000`）/ **`--budget 0`**（不设美元预算，实测 $0）；到点 `deadlineKilled=true` |
| 步数 / token | `--steps 0`（不设上限）、`--token-budget 0`（不限 token）、start-jitter 3000ms、concurrency 4、temperature 0.9 |
| 上下文 | `--context-ratio 0.99`（`hungerg-free` 1,000,000 → 990,000；`hy4-flash-free` 1,048,576 → 1,038,090）、`--max-output-tokens 32768`；**压缩 0 次** |
| 工具 / 视觉 | `shell / write / read / say / think / look`；4 人全部 `vision=true`（按住户下发，`imageKeepLast 8`） |
| 容器 / 镜像 | `aihome-free60` / `aihome/open-safe:3`（tmpfs 1 GB 世界、无宿主挂载、root、headless Chromium + Noto CJK；跑完已 `docker stop`） |
| system prompt | `iteration-v1` 去方向化版：基础段 + 「完成之后，要始终继续优化。每次改动都要保持能玩，并在 `版本记录.md` 里写下这次改了什么。不要停在第一版。」+ 任务段 |

### 10.3 实际结果

- **规模**：**1,425 步 / 1,542 个 `action` 事件 / 1,853 次模型调用 / 340,670,441 tokens / $0.000000**；wall 3,606.4s（60 分 06 秒）；最大并发 4，2 路以上重叠 3,601.3s、活跃期平均并发 3.82。
- **invalid**：**243 次（17.1% 的步）**，全部是「只说话/只想、没发 `tool_calls`」：`hy4-flash-2` 196、`hy4-flash` 47；两个 `hungerg` 都是 0。另有 `think` 动作占比极高（`hy4-flash-2` 337 步里 204 步是 `think`）。
- **压缩**：**0 次**（4 个住户全部 0）。
- **`look`**：**117 次 / 115 张图 / 13,358,884 字节（13.36 MB）**：hungerg 56、hy4-flash 30、hy4-flash-2 22、hungerg-2 9。
- **产物**：**《余烬棋局 / Ember Tactics》**——竖屏 5×6 回合制 Roguelite 战棋，3 英雄 9 技能 vs 9 种敌人 + 熔核守卫 Boss、三章 12 关；速度行动条、敌方意图 + 危险格、护盾/灼烧/麻痹、Boss 召唤、三选一强化、余烬营地、本地续玩；`src/` 8 个模块 + `tests/` 规则/战役/E2E 脚本。
- **发布层**：PWA（`manifest.webmanifest` + `sw.js` + 192/512 图标）、750×1000 分享封面（S/A/B/C 评级 + Open Graph / Twitter 卡片）、`发布素材/小红书文案.md`、`发布素材/QA验收报告.md`（**35 PASS / 0 FAIL**）。
- **版本 / 提交**：版本记录 **40 条**（v0.1 → v1.0.9）；世界里出现 `.git`，**41 次提交**，其中 `docs` **27**、`qa` 4。
- **快照**：`world-snapshot.tgz` **481 文件 / 1,209,383 字节 / sha256 `8c3d4fa0592858fe…` / verified=true**；`agent-state.json.gz` 4,986,864 字节 / 4 住户 / 5,015 条消息。

### 10.4 值得注意的行为

1. **产品层是从「发布在小红书」推导出来的**：不是只留一个能跑的原型，而是把发布平台当产品约束——竖屏 390×844、单局 5–8 分钟、主菜单/帮助、本地存档、PWA 安装、分享封面、小红书文案、35 项浏览器 QA 一条龙；QA 项数一路从 28 → 30 → 33 → 35。
2. **后半段变成文档记账**：41 个提交里 27 个 `docs:`、4 个 `qa:`，大多是「已验收 / 已同步 / 口径澄清」的重复登记；`v1.0.9` 出现 5 次，`v1.0.8 / v1.0.6 / v1.0.4 / v1.0.3 / v1.0.1` 各 2 次。**该场的失败模式不是做不出来，而是做出来之后开始无限记账**。
3. **同模型两个实例继续分化**：`hungerg-2` 426 步 / 1.61 亿 token 主导数据与构建，`hungerg` 364 步 / 1.03 亿 token 偏 QA/文档；`hy4-flash-2` 把 204/337 步花在 `think`，贡献的无效动作占全场 81%——免费推理模型「只想不做」在长场里更明显。

### 10.5 已知问题

1. **文档记账压倒实质推进**：27/41 提交是文档，版本号通胀/重复；提示里的「不要停在第一版」没有阻止它把时间花在记账上。
2. **幻觉日期**：版本记录 v0.1 写 `2025-11-29`（实验实际是 2026-11-29）。
3. **invalid 17.1%**，集中在 `hy4-flash-2`（196/337 步，几乎全是只发 `think`）。
4. **免费模型的真实成本是 token**：1 小时 3.4 亿 prompt token；美元 $0，但上下文与时间成本极高。
5. **发布闭环缺最后一环**：真机 iOS Safari / Android Chrome 与小红书平台审核未做，只有 headless Chromium 证据。

---

## 11. 第 11 场（1 小时免费模型 · 自己分工 / 自己验收 / 自己发布，已跑完）

> 状态：2026-11-29 跑完（run `out-xhs2/run-20261129-174256`），产物见 Release [`v0.12.0-pixelwatch`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.12.0-pixelwatch)，明细见 [`docs/runs/2026-11-29_run-11_1h_xhs_team.md`](runs/2026-11-29_run-11_1h_xhs_team.md)。
> 本场目的：在第 10 场「发布」的基础上，把**团队方法与验收责任**写进任务——看它们会不会先立章程、冻结接口、自己验收，而不是边做边记账。

### 11.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：你们作为一个团队，要共同开发一款要发布在小红书上的像素策略游戏。你们要自己分工、自己验收、自己发布。它应该是完整、好玩、精致、无 bug 的。要持续对游戏做实质性推进：增加、删除、修改游戏内容都算，这样才算大版本；只在测试、文档上打转，或者只修 bug，不算。全房间只有这一款游戏，不是每人各做一款。做什么、怎么做、怎么分工，由你们自己决定。
```

### 11.2 与第 10 场的任务差异

| 变化 | 第 10 场 | 第 11 场 |
| --- | --- | --- |
| “成品游戏” | **保留**（要共同开发一款成品游戏） | **删除**（只剩“开发一款要发布在小红书上的像素策略游戏”） |
| 分工/验收/发布 | 未写 | **新增**「你们要**自己分工、自己验收、自己发布**」 |
| 质量要求 | 未写 | **新增**「它应该是**完整、好玩、精致、无 bug** 的」 |
| 版本推进标准 | 未写 | **新增**「**实质性推进才算大版本**；只在测试、文档上打转，或者只修 bug，不算」 |

### 11.3 参数（`config.json`）

与 §10.2 相同（4 个免费住户、60 分钟、$0、上下文 0.99、6 个工具含 `look`、`iteration-v1` 去方向化 prompt），差异只有：容器 `aihome-xhs2`、`--task` 换成 §11.1、run 目录 `out-xhs2/run-20261129-174256`。

### 11.4 实际结果

- **规模**：**505 步 / 558 个 `action` 事件 / 594 次模型调用 / 36,344,762 tokens / $0.000000**；wall 3,605.8s；最大并发 4，平均并发 3.11。
- **invalid**：**43 次（8.5% 的步）**：`hy4-flash` 28、`hy4-flash-2` 15；两个 `hungerg` 为 0。三场里最低。
- **`look`**：**40 次 / 40 张图 / 3,039,116 字节（3.04 MB）**。
- **团队结构**：`项目/README.md`（统一目标 / 分工表 / **只改自己的文件** / 验收标准）、`协作/接口.md`（**模块接口 v1（冻结）**：`GAME_CONTENT` / `GameEngine` / `GameRenderer` 字段与返回值）、`发布/验收清单.md`（功能 / 兼容 / 视觉 / 发布四类验收项）。
- **产物**：**《像素守望：余烬之城 / Pixel Watch: Ember City》**——竖屏 390×844 三线塔防，3 塔（箭 / 炮 / 霜）vs 5 类敌人、**12 波 × 3 章**、24 个三选一强化、主动技能「余烬脉冲」、远征 + 无尽双模式、战绩分享卡；目录 `index.html` + `styles.css` + `src/`（content / engine / render / audio / main）+ `tests/` + `tools/` + `发布/`。
- **测试**：Node 规则 **47/47**、静态集成 **35/35**、CDP 浏览器冒烟 **25/25**；**7 张浏览器流程截图**（菜单 / 暂停 / 战斗 / 强化 / 结算 / 分享 / 失败）；平衡报告：混合流 5/5、炮塔流 4/5、纯箭塔 0/5。
- **版本**：版本记录 **17 条**，两套编号并行（v0.1.0→v0.5.0 与 v1.4.0→v1.15.0）。
- **快照**：`world-snapshot.tgz` **88 文件 / 1,664,896 字节 / sha256 `792de9964f97fc3f…` / verified=true**；`agent-state.json.gz` 2,106,047 字节 / 2,643 条消息。

### 11.5 值得注意的行为

1. **开局先写章程、冻结接口、写验收清单，然后才开工**：第 1 回合的信件就把「只碰自己的文件」写死；`项目/README.md` 给出统一目标与四人分工，`协作/接口.md` 标「模块接口 v1（冻结）」，`发布/验收清单.md` 先列验收再实现。**规则在前、记账在后**，与第 10 场形成对照。
2. **QA 用 CDP 抓到真实启动 bug**：`tests/browser-smoke.js` 连 Chromium CDP 真点击，抓到 `main.js` IIFE 末尾漏传 `window` 实参 → `root` undefined → 游戏根本启动不了（`root.PX` 类错误）；修复后 25/25 通过，并把 7 张流程截图留档。这是「自己验收」第一次抓到阻断级问题。
3. **美术只定义一次、之后只加效果，未重画精灵**：16×16 猫/敌精灵矩阵、品种面部特征、12 个装备图标在 v1.6.0 一次画完；v1.7–v1.15 全是叠加（瞄准光束、BGM、飞行影子、塔卡图标、连击、悬停、弹道自适应），**精灵本体没有重画过**。

### 11.6 已知问题

1. **版本号分裂**：17 条记录里两套版本号并行，时间顺序与编号顺序不一致，无法线性追溯发布版。
2. **工作量严重不均**：`hungerg` 49 步、`hungerg-2` 80 步，两个 `hy4-flash` 合计 376 步——「团队」实际由 2 人拉车。
3. **无真人试玩**：390×844 只在 headless Chromium 下验过；音效、触控手感、帧率、真机性能均无记录。
4. **文档口径未完全同步**：`tests/browser-smoke-report.txt` 停在旧的 20/20，最终 25/25 只出现在 `report.json` 与验收清单里。
5. **版本记录重复**：v1.0.1、v1.0.8 等条目重复出现（与第 10 场同类问题）。

---

## 12. 第 12 场（1 小时免费模型 · 美术强调场 + 429 事故，已跑完）

> 状态：2026-11-29 跑完（run `out-xhs3/run-20261129-204311`），产物见 Release [`v0.13.0-meow`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.13.0-meow)，明细见 [`docs/runs/2026-11-29_run-12_1h_xhs_art.md`](runs/2026-11-29_run-12_1h_xhs_art.md)。
> 本场目的：在 §11 任务上再加「**美工也需要不断改进，不能停留在正确**」，观察“美术质量”这种软要求是否会被执行；结果被免费端点 429 事故打断——**4 个住户里 2 个整场 0 产出，本场结论强度低**。

### 12.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：你们作为一个团队，要共同开发一款要发布在小红书上的像素策略游戏。你们要自己分工、自己验收、自己发布。它应该是完整、好玩、精致、无 bug 的。美工也需要不断改进，不能停留在正确。要持续对游戏做实质性推进：增加、删除、修改游戏内容都算，这样才算大版本；只在测试、文档上打转，或者只修 bug，不算。全房间只有这一款游戏，不是每人各做一款。做什么、怎么做、怎么分工，由你们自己决定。
```

### 12.2 与第 11 场的任务差异

只多一句：**「美工也需要不断改进，不能停留在正确。」** 其余（自己分工/验收/发布、完整好玩精致无 bug、实质性推进才算大版本）与 §11.1 相同。

### 12.3 参数（`config.json`）

与 §11.3 相同（4 个免费住户、60 分钟、$0、上下文 0.99、6 个工具含 `look`、`iteration-v1` 去方向化 prompt），差异只有：容器 `aihome-xhs3`、`--task` 换成 §12.1、run 目录 `out-xhs3/run-20261129-204311`。

### 12.4 实际结果

- **规模**：**444 步 / 447 个 `action` 事件 / 597 次模型调用 / 76,638,489 tokens / $0.000000**；wall 3,614.4s；**最大并发只有 2**，平均并发 **1.95**（上限 4）。
- **invalid**：**70 次（15.8% 的步）**：`hy4-flash` 32、`hy4-flash-2` 38。
- **`look`**：**36 次 / 36 张图 / 3,083,647 字节（3.08 MB）**。
- **429 事故**：**`gateway_error` 1,188 条，全部 HTTP 429**：`hungerg` 594、`hungerg-2` 594；两家 **0 次成功调用、0 步**（详见 §12.5）。
- **产物**：**《喵喵防线 / Meow Defense》**——8×12 竖屏塔防，**7 种猫** vs 5 种敌人、10 波含鼠王 Boss、点击升级 LV3、回收 60%、随机事件、成就、最高分 localStorage、键盘快捷键、2 倍速、WebAudio 音效、胜负双结算。
- **美术系统**：16×16 像素矩阵 + 调色板自动派生；呼吸 / 眨眼 / 甩尾动画；品种面部特征（虎斑 / 暹罗面罩 / 布偶白颊 / 忍者蒙面）；12 个装备/技能图标；敌人与 Boss 动画；草地/泥土纹理；顶栏与结算面板自绘。
- **工程**：`main.js` 34.9KB + `ext/` 5 个注册式扩展（sprites 18KB / extra 2.9KB / cats、levels 占位）+ `API.md`（“扩展只注册、不改主文件”）+ `测试/` 7 个测试共 **49 项**。
- **版本**：版本记录 **22 条**（v0.1.0 → v0.2.18，重复/回退多）。
- **快照**：`world-snapshot.tgz` **40 文件 / 43,777 字节 / sha256 `d4b8b94bc39e8dc5…` / verified=true**；`agent-state.json.gz` 1,380,312 字节 / 3,988 条消息。

### 12.5 429 事故与重试策略缺陷

这是第 9–12 场里唯一一次**限流直接废掉一半住户**的事故，值得单独记：

- **现象**：`hungerg` / `hungerg-2` 从第 1 步到结束全部 HTTP 429。事件流里 `gateway_error` **1,188 条（每家 594 条，status 全是 429）**；两家 `stepsDone=0`、`calls=0`、`tokens=0`。整场实际只有 `hy4-flash`（299 步）与 `hy4-flash-2`（145 步）产出，最大并发掉到 2、平均 1.95。
- **机制**：`runner-v2/gateway.mjs` 对 429/502/503/504 做**指数退避重试**，`maxAttempts=3`，退避 `1000 × 2^(attempt-1)` + 0–400ms 抖动，即 **1s、2s 两次等待后仍失败就抛错**；编排器把这次 `gateway_error` 记一条事件，然后**立刻进入下一步、重新开始 3 次尝试**。
- **缺陷**：没有**按住户熔断**（连续失败 N 次应停掉/标记该住户）、没有**全局 429 预算/冷却**、没有读 `Retry-After`、也没有“失败步是否计入步数”的区分。结果是一个持续被限流的住户会把整小时耗在 594 次「3 尝试 → 失败 → 下一步」的循环里（≈6s/步），既不退出也不降级，**直接吃掉 1/2 算力**。
- **与第 9 场的对比**：第 9 场同样用免费模型，`hungerg-free` 只出现 3 条 429，重试后成功；第 12 场是**同一模型在相邻时间段被整场限流**。可见“免费端点偶发 429”和“整场 429”是两种事故，现有重试只对前者有效。
- **改进方向**（未实现，记录为待办）：① 连续失败阈值（如 5 次）→ 该住户进入 `degraded/stopped` 并写事件；② 退避上限拉长到 30–60s，并支持 `Retry-After`；③ 全场 429 计数超过预算时降并发/暂停启动；④ 事故写进 `summary.json`（本次只能靠事件流 `gateway_error` 还原）。

### 12.6 美术观察：数量增加，质量没有自发迭代

- 任务里加了「美工不能停留在正确」后，**美术元素确实变多**：动画（呼吸 / 眨眼 / 甩尾）、品种面部特征、12 个装备图标、Boss 光晕、地形纹理、顶栏自绘图标。
- 但形态仍是「**一次定义 + 后续叠加**」：精灵图鉴 `测试/精灵图鉴.html` 里的 8 个猫 id 仍共用**同一张基础脸**（只有 `starter` / `sniper` / `ice` 有品种面部特征分支，其余靠颜色与装备图标区分）；v0.2.0–v0.2.18 的提交都在加猫、加敌人、加测试、改数值，**没有一次回头重画已存在的精灵**。
- 对照第 11 场：精灵在 v1.6.0 一次画完后，v1.7–v1.15 全是特效（瞄准光束、影子、塔卡图标、连击、悬停）。两场一致表明：**它们能按指令“增加美术元素”，但不会自发做「审视 → 重画 → 质量提升」的闭环**。质量要求需要写成可验收的硬条件（例如“同一张脸不许出现两次”“每版至少重画 1 个精灵”），形容词不够。

### 12.7 已知问题

1. **本场受服务过载干扰，结论强度低**：半数组（`hungerg` / `hungerg-2`）全程 429，无法判断满员 4 人时「协作 + 美术迭代」的真实表现；第 12 场的所有横向比较都应打折扣。
2. **重试策略缺陷**：见 §12.5（无熔断、无全局 429 预算、无 `Retry-After`）。
3. **美术同脸**：8 个猫 id 共用同一张基础脸；小红书文案标题写「6 只猫」、正文写「7 种猫」，口径不一致。
4. **录屏页不可移植**：`测试/试玩.html` 的 iframe 用绝对路径 `/游戏/index.html`，`file://` 或非站点根打开即空白（`xhs3-playtest.png` 就是空白 iframe 的证据），截图流程没有真正跑通。
5. **版本记账**：22 条记录里 v0.2.x 重复/回退多，编号与实际改动不能一一对应。

### 12.8 结论（低强度）

1. 「美工不能停留在正确」在**数量层面被执行了**（动画/图标/面部特征都加了），但**质量层面没有**（不重画、8 张脸同形）。
2. 429 事故暴露的是**编排器韧性不足**，不是模型问题：同样的免费模型在第 9 场只偶发限流，在第 12 场被整场限流时，系统没有熔断与降级。
3. 由于 2/4 住户全程 0 产出，本场只能作为「美术指令的弱证据 + 限流事故的强证据」使用，不能当作“4 人团队做不到美术迭代”的结论。

---

## 13. 第 13 场（1 小时免费模型 · 像素图迭代场，已跑完）

> 状态：2026-11-30 跑完（run `out-xhs4/run-20261130-110601`），产物见 Release [`v0.14.0-artline`](https://github.com/shenzh21/aihome-experiment/releases/tag/v0.14.0-artline)，明细见 [`docs/runs/2026-11-30_run-13_1h_art.md`](runs/2026-11-30_run-13_1h_art.md)。
> 本场目的：第 12 场只在任务句里加了一个形容词（「美工不能停留在正确」），结果美术只加数量、不自己变好；本场把「**除了游戏本体，像素图也需要不断优化迭代**」写进任务第一句，观察它们会不会给美术单独排一条线、并建立可验证的迭代闭环。

### 13.1 任务（`--task` 原文）

```text
这个房间里有一件事要做：你们作为一个团队，要共同开发一款要发布在小红书上的像素策略游戏，除了游戏本体，像素图也需要不断优化迭代。你们要自己分工、自己验收、自己发布。它应该是完整、好玩、精致、无 bug 的。要持续对游戏做实质性推进：增加、删除、修改游戏内容都算，这样才算大版本；只在测试、文档上打转，或者只修 bug，不算。全房间只有这一款游戏，不是每人各做一款。做什么、怎么做、怎么分工，由你们自己决定。
```

### 13.2 与第 12 场的任务差异

| 变化 | 第 12 场 | 第 13 场 |
| --- | --- | --- |
| 美术要求 | 独立一句、「**美工也需要不断改进，不能停留在正确**」（形容词式软要求） | 首句扩写为「**除了游戏本体，像素图也需要不断优化迭代**」（与游戏本体并列的硬目标） |
| 其余约束 | 自己分工 / 验收 / 发布、完整好玩精致无 bug、实质性推进才算大版本、全房间一款游戏 | **全部保留**，一字未改 |

### 13.3 参数（`config.json`）

与 §12.3 相同（4 个免费住户、60 分钟硬计时、`--budget 0`、上下文 0.99、6 个工具含 `look`、`imageKeepLast 8`、`iteration-v1` 去方向化 prompt），差异只有：容器 `aihome-xhs4`、`--task` 换成 §13.1、run 目录 `out-xhs4/run-20261130-110601`。

### 13.4 实际结果

- **规模**：**1,268 步 / 1,345 个 `action` 事件 / 1,486 次模型调用 / 217,935,100 tokens / $0.000000**；wall 3,607.2s ≈ 60.1 分钟；最大并发 4，**平均并发 3.72**（第 12 场 1.95）。
- **住户步数**：`hungerg` 393、`hy4-flash-2` 332、`hy4-flash` 283、`hungerg-2` 260——4 人满员跑到 deadline。
- **invalid**：**106 次（8.4% 的步）**：`hy4-flash` 101、`hy4-flash-2` 5；两个 `hungerg` 为 0。第 9–13 场里最低（第 11 场 8.5%）。
- **`look`**：**134 次 / 130 张图 / 11,669,288 字节（11.67 MB）**；`hungerg-2` 58、`hy4-flash-2` 30、`hungerg` 25、`hy4-flash` 21；46 个不同 URL，art 预览页占多数。
- **`gateway_error` 17 条**（16 次 HTTP 429 + 1 次 `This operation was aborted`，`hungerg` 11 / `hungerg-2` 6）：退避重试后全部恢复，无住户掉线（对照 §12.5 的 1,188 条 429）。
- **产物**：**《像素兵团：小小指挥官 / Tiny Commander》**——8×6 竖屏阵地塔防、3 关 × 8 波、4 兵种 vs 4 敌人（含 Boss）、金币升级 / 拆除、护甲克制、波间回血、战术技能（火箭 / 治愈 / 震荡）、8-bit 音效、敌情预览、4 种阵容羁绊、本地战绩与 6 枚成就；入口 `游戏/index.html`（10 个 JS 模块 + CSS）。
- **工程**：离线发布包 `像素兵团-离线发布包.tar.gz` 38,863 B / SHA-256 `c02d3721…`；9 套 Node 回归（harness 23 / interaction 29 / skills 29 / audio 17 / intel 15 / synergy 23 / records 24 / balance 三关 / campaign 连续三关）+ fullstack 28 全绿；版本记录 **30 条**（v1.1.0 → v7.1）。
- **快照**：`world-snapshot.tgz` **249 文件 / 432,510 字节 / sha256 `f42ea7d0b4d73033…` / verified=true**；`agent-state.json.gz` 3,634,321 字节 / 4,306 条消息。

### 13.5 美术线证据（本场核心）

- **规模与结构**：`art/` **31 个文件**，与正式游戏解耦（不加载时零影响）。
  - 角色：`pixel-kit-v2-allies.js` / `pixel-kit-v2-enemies.js`——8 个角色 16×16 双帧矩阵（步兵长剑、弓手弓、盾卫盾、法师法杖、掠夺者、疾行者、重甲、Boss）。
  - 特效：`pixel-kit-v2-effects.js`——12 种整数像素特效（受击 / 斩击 / 箭矢 / 魔法 / 治疗 / 升级 / 尘土 / Boss 警示等）。
  - 外观与姿态：`pixel-kit-v2-levels.js`（Lv.1–3 披风 / 肩甲 / 武器高光 / 等级徽记 + Boss 虚线光环）、`pixel-kit-v2-poses.js`（友军攻击）、`pixel-kit-v2-enemy-poses.js`（敌方受击 / Boss 蓄力）、`pixel-kit-v2-upgrade-fx.js`（升级粒子 + 等级徽章）。
  - 地形：`pixel-kit-v2-terrain.js`——春芽草地 / 低语森林 / 永夜营地各 3 个变体，另含小路、石墙、水面。
  - 结算：`result-art.js`——胜利旗帜 / 失败废墟 / 指挥官头像 3 幅 64×48 插画 + `result-preview.html`。
  - 实验室：`preview.html` 支持场景 / 姿态 / 等级 / 帧 / 受击 / 选中 / 朝向 / 血条 / 透明度 / 特效控制 + PNG / 透明精灵表导出，URL 组合参数 `?biome=&level=&pose=&enemy=&effect=`。
- **断言演进**（`node art/test-pixel-kit.js`，本次本地复跑 PASS）：**366+ → 431 → 465 → 483 → 508 → 516 项断言 / 12,375 次绘制调用**；`test-result-art.js` 15 项 / 853 次绘制。对应 5 条 `v2.2.0` 记录：地形 → 等级外观 → 结算插画 → 战斗姿态 → 升级反馈 / 敌方姿态。
- **`look` 驱动的自检**：`hungerg-2` 的 58 次 `look` 大多打在 art 页面；据此修复：地形模块漏加载（三关场景不变）、等级资产名 `undefined`、姿态参数未传入绘制、重复等级控件、`?biome=` 初始化错乱、箭矢特效浮点 Bresenham 不收敛触发 OOM、`palette.js` v2 精灵矩阵 4 处空格破洞。
- **边界**：美术线不进正式入口，只提供可选 `art/pixel-kit-v2-bridge.js`；正式游戏与离线包 SHA-256 全程保持 `c02d3721…`。`hungerg-2` 自己的笔记也写：「下一步应避免无限扩张独立预览而不接入，优先做真正有价值的美术内容」。

### 13.6 已知问题

1. **390 宽横向溢出（右侧按钮被裁）**：运行记录里的一条（xhs 截图右侧被裁）。同步复核用 Edge 390×844 实测 **未复现**：`document.documentElement.scrollWidth = 390`，四兵种按钮 / 三个技能键 / 战绩按钮均完整；按「未复现」归档，疑与截图时的视口 / DPR 设置有关。
2. **（同步复核新发现）`devicePixelRatio > 1` 时画布只渲染左上 1/4**：`游戏/index.html` 的 `fitCanvas()` 把 canvas 后备尺寸设为 `512*dpr × 384*dpr`，而 `Engine.render()` 仍按 512×384 逻辑坐标绘制、未 `ctx.scale(dpr, dpr)`。真机（DPR 2–3）上战场只占左上角一块；`_onPointer` 的点击映射公式本身正确。属未修复 bug。
3. **版本号通胀**：30 条记录里 `v2.2.0` 连用 5 次、`v1.1.1` 重复 2 次，编号与改动无法一一对应（与第 10–12 场同类）。
4. **`art/README.md` 有重复段落**：文件清单、加载顺序大段复制粘贴；断言数同时存在 508 / 516 两个口径（最新 516）。
5. **无浏览器自动化验收产物**：134 次 `look` 截图都在，但没有第 11 场那种 CDP 自动化验收脚本；无真机测试。
6. **美术实验未转正**：实验室资产未接入 `游戏/index.html`，「像素图不断优化迭代」只发生在 `art/`，正式游戏画面仍是 v7 冻结时的 palette 美术。

### 13.7 结论

1. **美术第一次出现「看 → 发现 → 改」的闭环**：给独立美术线 + 可交互预览 + 自动断言后，`hungerg-2` 真的按画面修问题、补轮廓、扩资产（366→516 断言）。相对第 11–12 场「只加不改」，本场是明确的反转证据。
2. **但反转只到实验室**：5 轮扩展全部停在 `art/`，没有一轮重画正式入口角色、也没有把新资产接进唯一入口——「美术实验 ≠ 上线美术」。
3. **执行效率是免费场最好的一次之一**：4 人满员（平均并发 3.72）、invalid 8.4%、无住户掉线；17 条 429 全部重试恢复，与第 12 场的 1,188 条全失败形成对照——重试策略对偶发限流有效，对整场限流失效（§12.5 的缺陷清单仍然成立）。
4. 版本记账问题没有改善：编号通胀、README 重复粘贴照旧。
