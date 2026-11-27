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
