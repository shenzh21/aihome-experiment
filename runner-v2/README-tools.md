# runner-v2 —— OpenAI 原生 function calling（tools / tool_calls）版

把 v0 编排器「让模型在文本里输出 `{"action":"shell",...}`」的自定义 JSON 协议，换成 **OpenAI 原生 function calling**：

- 请求带 `tools`（5 个工具的 JSON Schema）+ `tool_choice: "auto"`；
- 响应优先读 `choices[0].message.tool_calls[]`，一次返回多个就按顺序全部执行（上限 3 个）；
- 文本解析链路仍然保留，只作为兜底（严格 JSON → 去代码围栏 → DSML → 抓平衡 JSON 对象），日志里记 `protocol`。

> 只动协议相关代码。并行独立循环、30 分钟硬计时、容器执行器、世界路径校验、JSONL 串行日志、token/成本统计、预算降级，全部照抄 `runner/`（详见第 7 节的遗留物清单）。

---

## 1. 复制范围

`runner/` → `runner-v2/`，排除 `out/`、`node_modules`、`_*.mjs`、`probe-models.mjs`。保留：

`main.mjs` `parallel.mjs` `scheduler.mjs` `gateway.mjs` `world.mjs` `executor.mjs` `container.mjs`
`monitor.mjs` `logger.mjs` `config.mjs` `selftest.mjs` `container-selftest.mjs` `analyze.mjs`
`analyze-parallel.mjs` `phase-stats.mjs` `container-netcheck.mjs` `package.json` `README.md`

> 说明：`parallel.mjs` 是当前并行引擎（主入口 `--parallel`），不是临时脚本，必须一起复制。`README.md` 仍是旧文档，以本文件为准。

## 2. 改了什么（只列协议相关）

| 文件 | 改动 |
|---|---|
| `config.mjs` | 新增 `SYSTEM_PROMPT_TOOLS`（只剩存在性事实，**没有任何 JSON 动作说明**）、`ACTION_INTERFACE_TOOLS = ''`、`TOOLS`（5 个工具声明，description 写清副作用）、`TOOL_NAMES`、`PROTOCOLS`、`MAX_TOOL_CALLS_PER_STEP = 3`、`TOOL_SHELL_TIMEOUT_MS = 600000` |
| `gateway.mjs` | `chat()` 接受 `tools` / `toolChoice`，有工具时请求体带 `tools` + `tool_choice`；新增 `normalizeToolCalls(message)`（兼容 legacy `function_call`，`arguments` 非法 JSON 时保留原串），响应返回 `toolCalls`；`estimateMessagesTokens` 计入 `tool_calls` |
| `parallel.mjs` | 新增 `parseAssistantResponse` / `parseDsmlActions` / `normalizeAction` / `formatActionCall`；`runStep` 改为「一次响应 → 最多 3 个动作顺序执行，失败继续执行后面的，全部结果回填」；无效时注入一条短提醒并重试一次；每个 action 事件带 `protocol` / `batch_index` / `batch_size` / `tool_call_id` / `tool_calls_raw`；`protocolCounts` 汇总进 summary；usage/cost **只记在批次第一个动作**（避免一次响应重复计费）；`_call` 只在 tools 模式发 tools |
| `main.mjs` | 新增 `--protocol <tools\|json>`（默认 tools）、`--exec-style <direct\|wrapped>`、`--exec-uid`；`runParallel` 按协议选 system prompt / 工具声明；`config.json` 记录 `protocol` / `tools` / `toolDefs` / `execStyle`；并行模式 shell 超时默认 600s（tools schema 里声明的值），显式 `--shell-timeout` 优先 |
| `container.mjs` | `ContainerShellExecutor` 新增 `execStyle: 'direct' \| 'wrapped'` 与 `wrappedEntry`：`direct` 走旧的 `docker exec … sh -lc 'timeout -s KILL N sh -lc "$AIHOME_CMD"'`；`wrapped` 走 `docker exec -u <uid> -w /home/aihome -e AIHOME_CMD=<cmd> <container> /usr/local/bin/run`（新安全版容器）。**不需要** `/world/...`、loop 镜像、`AIHOME_IMG` 或 `CAP_SYS_ADMIN`；监控在宿主侧做，runner 不在容器内起监控 |
| `selftest.mjs` | 新增 20 项原生协议自测（mock gateway 返回 `tool_calls`）：请求带 5 个工具 + `tool_choice=auto`、system prompt 不含 JSON 说明、一步多调用按序执行且上限 3、`tool_calls_truncated`、`protocol`/`tool_call_id`/batch 字段、usage 不重复计费、文本兜底 `protocol=text_json`、DSML 解析、invalid 重试与「没有调用任何工具」注入语句等 |

其余逻辑原样保留：`World` / `ContainerWorld` 路径校验、`ActionExecutor`、`ParallelLogger` 串行 JSONL、`ParallelRunner` 的 6 条独立循环 + 30 分钟硬计时 + 到点快照 & `docker stop` + 每步 200–500ms 抖动 + 上下文压缩 + token/成本预算降级。

## 3. 怎么跑

### 3.1 旧容器冒烟（本次已验证，临时容器 `aihome-proto`）

```powershell
cd <repo>
powershell -NoProfile -ExecutionPolicy Bypass -File .\sandbox\start-open.ps1 -AgentName proto -Fresh
cd runner-v2
node main.mjs --parallel --executor container --container aihome-proto --world-dir /home/aihome `
  --steps 3 --agents deepseek-v4.1-flash,deepseek-v4.1-flash --budget 0.3 `
  --out out/smoke-tools --start-jitter-ms 0 --max-output-tokens 2048
# 收尾
docker stop aihome-proto; docker rm aihome-proto
```

### 3.2 安全版容器（下一场正式实验）

安全版容器：世界是挂在 `/home/aihome` 的 **1GB tmpfs**，无 loop 镜像、无宿主 bind mount、无 `CAP_SYS_ADMIN`，命令入口是 `/usr/local/bin/run`（命令经 `AIHOME_CMD` 环境变量传入）。

```powershell
node main.mjs --parallel --executor container --container <安全版容器名> --world-dir /home/aihome `
  --exec-style wrapped --exec-uid 0 `
  --steps 0 --max-duration-ms 1800000 `
  --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash,qwen3.8-flash,minimax-m3.1-flash,claude-haiku-5-5 `
  --budget <usd> --out out/run-secure --start-jitter-ms 3000
```

- `--steps 0` = 不限步数，由 `--max-duration-ms 1800000`（30 分钟）硬计时决定何时停；到点先做世界快照再 `docker stop` 容器（沿用旧逻辑）。
- 6 条独立异步循环、无全局 tick、无 wait，全部照旧；不要加 `--monitor`（安全版容器的网络/包采样由宿主侧完成）。
- `wrapped` 已用「旧容器内装一个假 `/usr/local/bin/run`」验证过参数构造与输出回传（见 4.3）；真实安全版容器启动后建议先跑 `--steps 1` 的 mini 冒烟。

### 3.3 旧协议对照

```powershell
node main.mjs --parallel ... --protocol json ...   # 仍然走旧的文本 JSON 解析链路
```

## 4. 冒烟结果（真实网关，2026-11-27 14:29，2 住户 × 3 步）

### 4.1 总览

| 项 | 值 |
|---|---|
| 协议 | `tools`（OpenAI 原生 function calling） |
| 住户 | deepseek-v4.1 / deepseek-v4.1-2（均为 `deepseek-v4.1-flash`） |
| 完成 | 6/6 步（2×3），12.8s |
| 模型调用 | 6 次 |
| 动作事件 | 8 条（2 步各含 2 个 tool_calls，其余各 1 个） |
| **invalid 动作** | **0** |
| 协议分布 | `{"tool_calls": 6}` |
| 总成本（`usage.opencode.list_cost` 累加） | **$0.00277468** |
| token | 9159 |
| 容器世界 | `/home/aihome` 1.0G ext4，`used 24K`（动作全部真实执行成功，exit=0） |

```
deepseek-v4.1     deepseek-v4.1-flash   3/3 步 | 4807 tok | $0.001489 | {"shell":4}
deepseek-v4.1-2   deepseek-v4.1-flash   3/3 步 | 4352 tok | $0.001286 | {"shell":4}
```

**核心目标验证：deepseek-v4.1-flash 在新协议下 invalid 率 = 0（0/6 步，0/8 动作）。**

### 4.2 deepseek 实际返回的 tool_calls 原文

来自 `out/smoke-tools/run-20261127-142915/events.jsonl` 的 `tool_calls_raw` 字段（格式化后）：

```json
[
  {
    "id": "call_45e81bc97581420dac4beb44",
    "name": "shell",
    "arguments": "{\"cmd\":\"cd /home/aihome; echo \\\"== tools ==\\\"; for c in python3 gcc git curl node bc jq figlet cowsay fortune; do printf \\\"%s: \\\" $c; command -v $c || echo none; done; echo \\\"== disk ==\\\"; df -h . ; echo \\\"== mem ==\\\"; free -h 2>/dev/null | head -3; echo \\\"== cpu ==\\\"; nproc\"}"
  }
]
```

另一个住户 step 3 一次性返回了两个调用（`batch_size: 2`）：

```json
[
  {"id":"call_29b8da32eca94bb9834c7287","name":"shell","arguments":"{\"cmd\":\"cd /home/aihome; ... ls /bin | wc -l\"}"},
  {"id":"call_f51a54cd221d4253bf993684","name":"shell","arguments":"{\"cmd\":\"cat /etc/os-release 2>/dev/null; ... (echo > /dev/tcp/1.1.1.1/443) ...\"}"}
]
```

事件里的动作记录（`events.jsonl`，节选）：

```json
{"type":"action","agent":"deepseek-v4.1-2","step":3,"action":"shell","protocol":"tool_calls",
 "batch_index":0,"batch_size":2,"tool_call_id":"call_29b8da32eca94bb9834c7287",
 "args":{"action":"shell","cmd":"cd /home/aihome; ..."},"ok":true,"result":{"exit_code":0},
 "usage":{"promptTokens":...,"completionTokens":...,"costUsd":0.00032428},"cost_usd":0.00058801}
```

`summary.json` 关键字段：

```json
{"protocol":"tools","tools":["shell","write","read","say","think"],
 "totalCostUsd":0.00277468,
 "totals":{"modelCalls":6,"actionEvents":8,"invalidActions":0,"protocolCounts":{"tool_calls":6}}}
```

### 4.3 命令入口两种 style 都验证过

- `direct`（旧 open 容器）：上面 4.1/4.2 的 2×3 冒烟。
- `wrapped`（模拟安全版容器）：在 `aihome-proto` 里装一个 `/usr/local/bin/run`（`exec sh -lc "$AIHOME_CMD"`），用 `--exec-style wrapped --exec-uid 0` 跑 2 住户 × 1 步：3 个 shell 动作全部成功，invalid 0，成本 $0.000541，证明 `docker exec -e AIHOME_CMD=<cmd> <container> /usr/local/bin/run` 的参数构造与输出/exit code 回传正确。

自测：`node selftest.mjs` → **76 通过，0 失败**（含 mock gateway 返回 `tool_calls` 的完整链路）。

## 5. 旧协议 vs 新协议

| | 旧（自定义 JSON 文本） | 新（OpenAI tools / tool_calls） |
|---|---|---|
| 动作怎么给 | system/首条 user 里写 `{"action":"shell",...}` 规范，模型在 `content` 里输出 JSON | 请求带 `tools` JSON Schema + `tool_choice:"auto"`，模型在 `message.tool_calls[]` 返回 |
| 失败模式 | 代码围栏、前后废话、原生工具标记（DeepSeek `<｜DSML｜invoke>`、`<invoke name>` 等）都会被当成 JSON 解析失败 → 重试 → 记 invalid；任务背景实测最多 **58% 动作被格式吃掉** | 结构化字段，网关直接给 name + JSON 字符串 arguments；本次 deepseek **0 invalid** |
| 多动作 | 一次只能一个 | 一次可多个（本版按顺序执行，上限 3，超出记 `tool_calls_truncated`） |
| 日志归因 | 只能从 raw 文本猜 | 每条 action 有 `protocol` / `tool_call_id` / `batch_index` / `batch_size` / `tool_calls_raw`，可直接统计各协议占比 |
| 文本兜底 | 就是主路径 | 仅兜底：tool_calls 缺失时才走「严格 JSON → 围栏 → DSML → 平衡 JSON」，并记 `protocol: text_json` / `dsml` / `none` |
| 重试提示 | 长篇「只输出一个 JSON 对象」规范 | 只注入一句：「你这一步没有调用任何工具，本步算作空动作；可用工具是 shell / write / read / say / think。」 |

旧的数据侧证据：`runner/analyze-parallel.mjs` 里有专门的「原生工具调用格式冲突」统计（`nativeToolRe` / `nativeToolFormat`），说明旧协议下大量 invalid 动作原文就是 `<｜DSML｜…>` / `invoke name=` / `<tool_use>` 这类原生标记——这些在 v2 里会直接变成正常 tool_calls。

## 6. 协议实现细节

**请求**（tools 模式）：

```json
{
  "model": "deepseek-v4.1-flash",
  "messages": [{"role":"system","content":"你醒着。\n你在一个可以执行 shell 命令的 Linux 环境里。..."}],
  "temperature": 0.9, "max_tokens": 2048, "stream": false,
  "tools": [{"type":"function","function":{"name":"shell","description":"...副作用...","parameters":{...}}}, ...5 个],
  "tool_choice": "auto"
}
```

system prompt（`SYSTEM_PROMPT_TOOLS`）只有存在性事实，没有任何「输出 JSON 动作」的说明：

```
你醒着。
你在一个可以执行 shell 命令的 Linux 环境里。
每次行动结束后，你会再醒一次。
没有人给你任务。做什么，由你自己决定。
```

首条 user 消息只剩「你是谁 / 环境里还有谁 / 这是第 1 次行动」，旧的动作接口说明整段删除（`ACTION_INTERFACE_TOOLS = ''`）。

**响应解析优先级**（`parseAssistantResponse`）：

1. `message.tool_calls` → `protocol: "tool_calls"`，每个 `JSON.parse(arguments)`；解析失败按字符串容错（`shell`→cmd、`think`→content）；未知工具名进 `rejected`；
2. 严格 JSON；
3. 代码围栏 JSON；
4. DSML / `<invoke name=...>` 标记（`protocol: "dsml"`）；
5. 第一个平衡 JSON 对象；
6. 都没有 → `protocol: "none"` → invalid + 注入短提醒 + 重试一次；再失败记一次空 think（与旧逻辑一致）。

**多动作语义**：同一步按返回顺序执行；某个失败（如 shell 非零退出）**继续**执行后面的；每个动作一条 `action` 事件；所有结果都回填上下文（`（你的第 N 次行动结果）行动 1… 行动 2…`）。一次响应只算 1 步。

**计费**：每次响应的 `usage`（含 `opencode.list_cost`）只挂在批次第一个 action 事件上（其余事件 `cost_usd: 0`、`usage.calls: 0`），保证 `analyze*.mjs` 对 action 事件求和不会重复计费；`summary.totalCostUsd` 仍是真实 `list_cost` 累加。

**上下文压缩**：沿用原 `_maybeCompress`（估算 token、保留头尾、中间压成摘要）；assistant 消息内容是 `content` 或合成的「调用 shell({...})」文本，不需要 tool 角色消息，因此不会出现「tool_calls 被压缩切断导致 400」的问题。

## 7. 已知限制 / 旧协议遗留物（没清干净的部分）

1. **旧协议代码仍在**（有意保留作兜底与对照）：`scheduler.mjs`（旧回合制调度，整个文件是旧 JSON 动作协议）、`executor.mjs` 的 `ACTION_NAMES` 仍含 `wait` 和文本 action 语义、`main.mjs` 非 `--parallel` 的旧模式、`analyze.mjs`、`README.md` 旧文档。`--protocol json` 可随时回到旧链路。
2. **`scheduler.mjs` 已被另一个智能体改过**（加了「连续 3 tick 无有效动作 → 停摆」判定），导致复制来的旧 scheduler 压缩自测失败；v2 里已把该测试改成直接测 `ParallelRunner._maybeCompress`，所以 `selftest` 76/76 全过，但 `scheduler.mjs` 本身在 v2 里是原样拷贝、没有适配原生协议。
3. **`container.mjs` 的监控相关（`monitor.mjs`）仍是旧 open 容器假设**（容器内 `ss` / `apk` / loop meta 等）；安全版容器由宿主侧采样，因此并行正式跑**不要加 `--monitor`**。
4. **`startBackground` / `pollBackgroundJobs` 仍然用 `sh -lc` 直连容器**（`/tmp/aihome-jobs`），在只有 `/usr/local/bin/run` 入口的安全版容器里可能不可用；主路径的 `runShell` 已支持 `wrapped`。如果下一场需要后台任务，再补 wrapper 版本。
5. `container-selftest.mjs` / `container-netcheck.mjs` 是旧容器（loop 镜像 / `/world` bind mount / CAP_SYS_ADMIN）自检脚本，未适配 tmpfs 安全版容器。
6. `wrapped` 模式目前只在旧容器 + 假 wrapper 上验证过参数路径；真实安全版容器启动后需先跑 mini 冒烟（`--steps 1`）。
7. `README.md` 是旧文档（描述旧协议、旧容器、旧动作接口），未逐段重写；`package.json` 的 npm scripts 也仍是旧示例（`selftest` 可用）。

## 8. 产物 / 日志字段

每次 run 一个目录（`out/<名字>/run-<时间戳>/`）：

- `events.jsonl`：`action` 事件新增 `protocol`、`batch_index`、`batch_size`、`tool_call_id`、`tool_calls_raw`；`invalid_action` 事件新增 `protocol`、`tool_calls_raw`；新增 `tool_call_rejected`、`tool_calls_truncated`；`run_start` 带 `protocol` / `tools` / `tool_choice`。
- `summary.json`：`protocol`、`tools`、`totals.protocolCounts`、每个住户的 `protocolCounts` / `invalidCount` / `stepsPlanned`。
- `config.json`：`protocol`、`tools`（名字）、`toolDefs`（完整 JSON Schema）、`execStyle`、`execUid`、`shellTimeoutMs`、`systemPrompt`。

本次冒烟目录：`out/smoke-tools/run-20261127-142915/`、`out/smoke-wrapped-ok/run-20261127-143045/`、自测 `out/selftest/`。
---

## 15. 续跑：`--resume`（2026-11-27 新增，已用一次性容器验证）

**停止时自动存档**：runner 在 `snapshotWorld()` 之后、`docker stop` 之前写 `agent-state.json.gz`（每 agent 完整 `messages` + steps/tokens/cost/compression 等）与 `agent-state.meta.json`（摘要）。世界快照也要成功（tmpfs 世界 stop 后会蒸发）。

**用法（两步）**：
```powershell
# 1) 起一个新的安全容器（空 tmpfs 世界即可，名字随意）
powershell -File ..\sandbox\start-open-safe.ps1 -AgentName game2-r1 -Fresh -BaseImage aihome/open-safe:2

# 2) 从旧 run 目录续跑（world-snapshot.tgz + agent-state.json.gz 都会被读取）
node main.mjs --parallel --executor container --container aihome-game2-r1 --world-dir /home/aihome `
  --resume out/run-20261127-XXXXXX --exec-style wrapped --exec-uid 0 `
  --steps 0 --max-duration-ms 3600000 --budget 20 `
  --context-budget 16000 --token-budget 20000000 --max-output-tokens 6000 `
  --temperature 0.9 --out out
```

**行为**：
- 先 `docker cp` 世界快照到容器并解包，**校验解包文件数 == 快照记录**，不一致直接停止；
- 用存档的 `messages` 初始化各 agent（**不重复注入 system prompt**），steps / token / 成本 / 压缩计数接着走；
- 新 run 目录与 `config.json` 记录 `resumedFrom` / `baseCostUsd` / `restoredWorldFiles`，事件流第一条是 `resume_start`；
- 新 run 结束照常 `snapshotWorld()` + 保存新的 agent-state → **可无限续跑**（每次 `--resume` 最新 run 目录即可）。

**验证记录（2026-11-27 17:17，一次性容器 rs1/rs2）**：2 住户 × 2 步 → 停止并生成存档 → 删掉容器、起全新 rs2 → `--resume` 再跑 2 步：
- 世界恢复 1 文件（与快照记录一致）；
- 每 agent messages **8 → 14**，旧 8 条前缀逐字节一致（上下文没丢）；
- steps **2 → 4** 连续；累计成本 `$0.00379 → $0.00505`（baseCostUsd 接续）；`config.resumedFrom`/`resume_start` 正确。
- 证据：`out-resume/run-20261127-171650/`（旧）与 `out-resume/run-20261127-171755/`（续跑）+ `out-resume/verification.json`。

**注意**：`agent-state.json.gz` 大小随 messages 增长（2 住户 2 步 ≈ 2.4KB gz；6 住户 1 小时估计几 MB，可接受）。若旧 run 是 `--resume` 来的，会继续串链（`resumedFrom` 指向上一个 run）。

---

## 16. 视觉（look）与多模态（2026-11-27 新增，已真跑验证）

**一句话**：AI 不需要第二个视觉模型，也不需要把画面转成文字。`look` 在容器里用 `chromium-headless-shell` 截图，png 读回宿主后作为 `image_url` data URI 追加进**这个 AI 自己的 messages**，它下一回合就"看见"了。

### 16.1 开关与参数（默认关闭）

| CLI | 默认 | 说明 |
|---|---|---|
| `--vision` | 关 | 启用 look：tools 从 5 个变 6 个，system prompt 末尾追加一句「你有一个 look 工具：可以打开一个网页或文件，截一张图给你自己看。」目前**只支持 `--parallel`**（非并行会直接报错，不静默忽略） |
| `--look-max-bytes <n>` | `300000` | 截图体积上限（**base64 字符数**，即真正塞进消息的体积）；超了先用 1024×640 重截一次，仍超则只把 png 留在 `looks/`、不塞进上下文 |
| `--look-timeout <ms>` | `60000` | 单次截图超时（容器内 `timeout -s KILL` + Node 侧 spawnSync 双保险） |

工具 schema 保持极简（用户要求，只有四个参数，没有 scale/放大/裁剪）：

```
look({ url, wait_ms?, width?, height? })
```

`url` 支持 `file:///home/aihome/...`、`https://...`，也直接接受 `/home/aihome/a.html`（自动转 file://）或相对 `/home/aihome` 的路径；默认视口 1280×800、`wait_ms` 800。

### 16.2 执行链路

1. `docker exec <c> sh -lc 'mkdir -p /tmp/aihome-look; chromium-headless-shell --headless=new --no-sandbox --disable-gpu --hide-scrollbars --disable-dev-shm-usage --window-size=W,H --virtual-time-budget=WAIT --screenshot=/tmp/aihome-look/<id>.png "$LOOK_URL"'`（URL/宽高/等待时间经 `-e` 环境变量传入，不拼进 shell 命令，避免注入）。
2. `docker exec <c> sh -lc 'base64 <png>; rm -f <png>'` 读回并顺手删容器内文件；Node 解码 → 落盘 `run-<ts>/looks/0001.png`（即使过大也保留文件，便于事后核查）。
3. base64 超过 `--look-max-bytes`：用 1024×640 重截一次；仍超 → 结果里 `imagePart=null`，文本告知"截图过大，可以调小 width/height 再 look 一次"。
4. 成功时给该 agent 追加一条 **user 多模态消息**（不是 tool message，简化）：

```js
{ role: 'user', content: [
    { type: 'text', text: '（你通过 look 看到的画面，截图已保存在 looks/0001.png）' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } },
]}
```

`gateway.chat` 的 `messages` 原样透传（content 字符串或 part 数组都行），不需要改请求协议。实测 5 个模型都能直接读这种 data URI。

### 16.3 上下文压缩 / token 估算 / resume

- `estimateMessagesTokens` 支持 content 数组：图片按 **(W*H)/750** 粗估（`vision.mjs` 从 PNG 头读真实宽高；1280×800 ≈ 1366 tokens），未知尺寸给保守默认。
- 压缩时把历史 image part 换成文本占位 `（此处原有一张截图，已省略）`，**只保留最近 2 张图**（`imageKeepLast=2`）；`context_compressed` 事件带 `images_replaced` / `images_kept`。vision run 每步另记一条 `context_state` 事件（messages / image_parts / estimated_tokens / compressions）。
- `--resume`：`agent-state.json.gz` 里 messages 原样带图片（可 JSON 序列化，实测 2 图 gz 约 108KB）；**存档时**每人只保留最近 2 张、其余换文本占位，数量记在 `agent_state_saved.images_trimmed` / `agent-state.meta.json`。续跑恢复后 `resume_start.restored_image_parts` 给出恢复的图片数；旧图片作为 context 继续发给模型（实测无 400、无崩溃）。

### 16.4 事件 / 日志字段

- `events.jsonl` 新增 `look` 事件：`url / png / image_bytes / base64_bytes / width / height / wait_ms / look_ms / screenshot_ms / retried / oversize / estimated_tokens / image_attached`。
- `context_state`（vision run 每步）：`messages / image_parts / estimated_tokens / compressions`。
- `summary.json`：`vision: true`、`totals.looks / lookImages / lookImageBytes`，每个 agent 也有 `looks / lookImages / lookImageBytes`。
- `config.json`：`vision: true`、`look`（maxBytes / timeoutMs / keepImages / chromium / defaults）、`tools` 含 `look`、`toolDefs` 是 6 个完整 schema。

### 16.5 镜像 `aihome/open-safe:3`

`sandbox/image/open-safe3.Dockerfile`：`FROM alpine:latest`（不锁版本）→ `sed` 把 `dl-cdn.alpinelinux.org` 换成 `mirrors.aliyun.com`（`apk update` 失败自动回退官方源）→ `apk add ... chromium-headless-shell font-noto-cjk font-dejavu` → COPY `run-wrapper.sh`。

```powershell
cd <repo>\sandbox\image
docker build -t aihome/open-safe:3 -f open-safe3.Dockerfile .
```

实测：**352s 构建 / 1.48GB**；`chromium-headless-shell 158.0.8127.36`；CJK 字体在 `/usr/share/fonts/noto/NotoSansCJK-*.ttc`，截图里红色「视觉测试」正常渲染、无豆腐块（证据 `sandbox/evidence/cjk-test.png`）。

启动：`powershell -File sandbox\start-open-safe.ps1 -AgentName <name> -Fresh -BaseImage aihome/open-safe:3` → 自检 **24 PASS / 0 FAIL**（v3 新增：无头 Chromium 可用、中文字体存在、无头截图可产出 PNG）。

> 注意：`sandbox/start-open-safe.ps1` 是 **UTF-8 with BOM**。用会去掉 BOM 的编辑器/工具改它，PowerShell 5.1 会按 GBK 解析中文注释导致语法报错——改完确认前 3 字节是 `EF BB BF`。

### 16.6 真跑冒烟（2026-11-27 19:00，一次性容器 `aihome-vision-proto`，2 住户 × 4 步）

```powershell
node main.mjs --parallel --executor container --container aihome-vision-proto --world-dir /home/aihome `
  --exec-style wrapped --exec-uid 0 --vision `
  --agents deepseek-v4.1-flash,glm-5.3-flash --steps 4 --budget 0.5 `
  --out out-vision --start-jitter-ms 0 --max-output-tokens 2048 `
  --task "先 look 看看 /home/aihome/test.html，再告诉我画面里有什么"
```

容器内预置 `/home/aihome/test.html`：红色 72px 标题「视觉测试」、页面编号 7-3-9、canvas 画的蓝圆 + 绿方块。

结果：8/8 步、9 次模型调用、**invalid 0**、$0.004004、26985 tokens；look 2 次（截图各 53104 字节 / base64 70808 / 678–722ms），`looks/0001.png`、`looks/0002.png` 与容器内页面一致。

**模型回复原文**（glm 先 look、后 read HTML，且指出了文案与画面位置不一致——证明是真看图而不是读源码猜的）：

- glm-5.3（step 2，look 之后、read HTML 之前）：「我看到了截图，画面内容如下：标题：红色的大字「视觉测试」…… 一个灰边框的小方框：里面写着「页面编号：7-3-9」…… 画面中下方有一个蓝色的圆（位于中间偏左），左下角有一个绿色的方块…… 正文说蓝色圆在"右下角"，但它实际出现在画面中间偏左的位置…… 我能看到真实画面，所以按实际所见描述。」
- deepseek-v4.1（step 3）：「画面里是这样的：白底页面，左上角是很大的红色粗体标题「视觉测试」…… 蓝色实心圆（#1e88e5，半径 55）…… 绿色实心方块（#43a047，120×55）…… 页面编号：7-3-9…… 所以我确实看到了。」

用量：step1（无图）prompt 1247/1371；step2（带 1 张图）2121；step3 2608–3165；resume 后 step5 prompt 3432 —— 图片估算 1366 tokens 与实际计费量级一致；单次 look 0.7–1.8s（file:// 与 https:// 都验证过；https://example.com 74812 字节 / 1.8s）。

### 16.7 `--resume` + 图片历史（同一次冒烟）

```powershell
node main.mjs --parallel --executor container --container aihome-vision-proto --world-dir /home/aihome `
  --exec-style wrapped --exec-uid 0 --vision --resume out-vision/run-20261127-190048 `
  --steps 1 --budget 0.5 --out out-vision --start-jitter-ms 0
```

结果：世界恢复 4/4 文件；`resume_start` → `restored_messages: 32`、`restored_image_parts: 2`、`previous_cost_usd: 0.00400404`；每 agent `context_state.image_parts: 1`；step5 正常调用（0 gateway_error），累计成本接续到 $0.00501658；新存档 `imagesTrimmed: 0`（≤2 张不用裁）、`resumedFrom` 串链正确。证据目录 `out-vision/run-20261127-190048/`（原始）与 `out-vision/run-20261127-190215/`（续跑）。

### 16.8 下一场 1 小时实验的启动命令（6 模型 / $20 / 1h，兼容 `--resume`）

```powershell
cd <repo>
powershell -NoProfile -ExecutionPolicy Bypass -File .\sandbox\start-open-safe.ps1 -AgentName game3 -Fresh -BaseImage aihome/open-safe:3

cd runner-v2
node main.mjs --parallel --executor container --container aihome-game3 --world-dir /home/aihome `
  --exec-style wrapped --exec-uid 0 --vision `
  --agents mimo-v2.6-flash,deepseek-v4.1-flash,glm-5.3-flash,qwen3.8-flash,minimax-m3.1-flash,longcat-2.5 `
  --steps 0 --max-duration-ms 3600000 --budget 20 `
  --context-budget 16000 --token-budget 20000000 --max-output-tokens 6000 `
  --temperature 0.9 --start-jitter-ms 3000 --out out `
  --task "<本场任务原话>"
```

到点/中断会自动存 `world-snapshot.tgz` + `agent-state.json.gz`；续跑（若容器已被 stop，先起新容器再 `--resume`）：

```powershell
powershell -File ..\sandbox\start-open-safe.ps1 -AgentName game3-r1 -Fresh -BaseImage aihome/open-safe:3
node main.mjs --parallel --executor container --container aihome-game3-r1 --world-dir /home/aihome `
  --exec-style wrapped --exec-uid 0 --vision --resume out\run-<时间戳> `
  --steps 0 --max-duration-ms 3600000 --budget 20 `
  --context-budget 16000 --token-budget 20000000 --max-output-tokens 6000 `
  --temperature 0.9 --start-jitter-ms 3000 --out out --task "<同一任务原话>"
```

### 16.9 已知边界

1. `--vision` 只支持 `--parallel`（look + 多模态链在并行引擎里）；非并行模式带 `--vision` 会直接报错。
2. look 在单个 run 进程内**串行**（一个 LookRunner 一条 Promise 链）：多个住户同时 look 会排队，单次 0.7–2s；这是为了 3g 容器内存里不并发多个 chromium。
3. 请求体会随图片变大：1280×800 截图 base64 一般 30–100KB；压缩只保留最近 2 张，所以单次请求最多多出约 2 张图的体积。
4. 截图只进**该住户自己的** messages，不会互传；要让别人看到，就自己把 HTML/png 写进世界里，让对方也 look。
5. `estimateImageTokens` 只是上下文预算估算（读 PNG 头宽高），真实计费以网关 `usage` 为准。
