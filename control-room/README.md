# 实验控制室 control-room v2

宿主侧「实验控制室」Web 服务：**实时看进度 + 在线试玩 + 任务编辑下发**。

v2 相对 v1 的三项改造（用户需求逐条落地）：

1. **试玩画面可拖大 / 看全**：左（事件流）右（预览）之间是可拖动分隔条（宽度存 localStorage）；iframe 始终铺满预览容器；「适应宽度 / 100% / 全屏」+ 75%/100%/125% 缩放；窗口或分隔条变化时自动重排。
2. **试玩不再 10 秒自动刷新**：删掉前端任何自动 reload iframe 的逻辑，只保留手动「刷新当前版本」（重新拉世界 + cache-bust 后 reload）；服务端仍每 10s 同步世界缓存，UI 明确显示「上次同步时间 / 世界 hash」。
3. **任务区显示完整 txt、可编辑提交**：新增 `GET /api/task`，底部大 textarea 预填完整任务文本（来源 / 字数 / sha256 / 最后更新），编辑后「提交为新任务」原子覆盖写；命令历史点击可回填。

- **零依赖**：只用 Node 内置模块（`node:http` / `node:fs` / `node:child_process` / `node:crypto`），不需要 `npm install`。
- **只读实验容器**：对容器只做 `docker inspect` 和 `docker exec tar`（拉世界快照），不写容器、不重启、不碰正在跑的实验。
- **只写两个宿主文件**：`--task-file` 指向的任务文件（原子写，runner 的热更新输入）和 `control-room/commands.jsonl`（命令历史）。
- **不 import runner-v2**：只读它的 `events.jsonl` / `config.json` 产物，不修改任何 runner-v2 源码。
- **`--world-dir`**：实验已结束 / 容器不可用时，直接递归读本地目录（复用同一份 `Map<path, Buffer>` 世界接口）做静态预览，`/api/status.world.source` 标注 `container|dir`。

## 截图（v2 · 第 13 场已结束 + `--world-dir` 静态世界）

**默认布局**（事件流 / 可拖动分隔条 / 预览 772×529，游戏画布可见；底部任务编辑器预填任务文件全文，标注「未启用热更新」）：

![默认布局](screenshots/v2-default.png)

**拖动分隔条之后**（左侧 620px → 240px，右侧预览 1154px；「适应宽度」按世界内容宽度铺满、纵向可滚动）：

![拖动后预览铺满](screenshots/v2-dragged.png)

**任务编辑器**（textarea 预填完整 592 字任务文本、可滚动；来源/字数/sha256/最后更新时间 + 命令历史可点击回填；已是提交后的状态）：

![任务编辑器](screenshots/v2-task-editor.png)

额外证据：`screenshots/v2-dragged-actual.png`（拖动后 100% 模式完整游戏居中）、`screenshots/v2-fullscreen.png`（全屏）、`screenshots/v2-art-preview.png`（`/preview/art/preview.html`）、`screenshots/v2-preview-alias.png`（`/preview/` 入口别名）、`screenshots/v2-verify.json`（全部验证数字）。

### v1 截图（历史）

**实时看板**（第 13 场 `run-20261130-110601` / 容器 `aihome-xhs4` 真跑，右上角 SSE 已连接；左事件流、右 iframe 在线试玩、底部命令面板）：

![实时看板](screenshots/board-live-xhs4.png)

**在线试玩**（`GET /preview/` 直接从内存世界里加载当前游戏，无需容器内浏览器）：

![在线试玩](screenshots/preview-xhs4.png)

**命令端到端**（一次性容器 `aihome-cr`，2 住户 × 5 步短实验运行到第 3 步时通过 `POST /api/command` 改任务；事件流出现 `task_updated` + 两条 `task_update_delivered`，底部是命令历史）：

![命令注入](screenshots/board-e2e-world.png)

## 启动

```powershell
cd <repo>\control-room
node server.mjs
# 打开 http://127.0.0.1:8090/
```

默认全自动探测：**最新的 run**（`runner-v2/out*/run-*` 里 `events.jsonl` mtime 最新的那个）和 **容器**（该 run 的 `config.json` 里的 `container` 字段）。也可以全部显式指定：

```powershell
node server.mjs `
  --container aihome-xhs4 `
  --run ..\runner-v2\out-xhs4\run-20261130-110601 `
  --task-file ..\control-room\task.txt `
  --port 8090 `
  --bind 127.0.0.1
```

实验已结束、容器已停时，用本地目录做静态预览（第 13 场交付物 `deliverables\_xhs4_final` 里有 `游戏/index.html` 与 `art/preview.html`）：

```powershell
cd <repo>\control-room
node server.mjs `
  --run ..\runner-v2\out-xhs4\run-20261130-110601 `
  --world-dir ..\deliverables\_xhs4_final `
  --task-file task.txt `
  --port 8090 --bind 127.0.0.1
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--container <name>` | 读最新 run 的 `config.json` 的 `container` | docker 容器名 |
| `--run <run dir>` | 最新有 `events.jsonl` 的 `runner-v2/out*/run-*` | 也可直接给 `out-xxx` 目录（自动取里面最新 run） |
| `--world-dir <dir>` | 无 | **本地世界目录**（优先于容器）：容器不可用/实验已结束时，直接递归读目录建 `Map<path, Buffer>` 做预览；`world.source=dir` |
| `--task-file <path>` | `control-room/task.txt` | 必须与 runner 的 `--task-file` 指向同一个文件（本次 v2 验收把它写成了 592 字任务；下一场开跑前替换成本场任务即可） |
| `--port <n>` | `8090` | HTTP 端口 |
| `--bind <addr>` | `127.0.0.1` | 绑定地址（只给本机用，默认不对外） |

启动日志会打印 run / 容器 / 世界来源 / 任务文件 / 同步间隔 / 监听地址；容器没起、run 跑完时会显示 `OFFLINE`，但**预览继续使用世界缓存**（容器模式是上次 tar 快照，`--world-dir` 模式是目录内容）。

> 调试用环境变量：`CONTROL_ROOM_ACCESS_LOG=1`（打印每个 HTTP 请求）、`CONTROL_ROOM_SYNC_MS=2000`（把世界同步间隔从 10s 调小，仅调试用）。

## 目录

```
control-room/
├── server.mjs          # 入口：HTTP + SSE + events tail + tar/目录世界快照 + 任务文件读写
├── page.html           # 单页看板（内嵌 CSS/JS，深色主题；可拖动分隔条 + 预览缩放/全屏 + 任务编辑器）
├── task.txt            # 默认任务文件（runner --task-file 的热更新输入；当前内容是验收提交的 592 字任务）
├── commands.jsonl      # 命令历史（每次 POST /api/command 追加一行）
├── README.md           # 本文件
├── screenshots/        # 验收截图 + 证据 JSON（v2-*.png / v2-verify.json / v1 历史截图）
└── testdata/
    ├── _v2_verify.mjs  # v2 验收驱动（Edge headless + CDP，零依赖；跑完出截图和 v2-verify.json）
    ├── _e2e_driver.mjs # v1 命令注入端到端驱动（需要一次性容器）
    └── out-cr2/        # v1 验收用短实验 run 产物（可随时删除）
```

## 页面交互（v2）

| 操作 | 行为 | 记忆位置 |
|---|---|---|
| 拖动左右之间的分隔条（双击复位 44%，聚焦后 ←/→ 也可） | 调整事件流 / 预览宽度，iframe 立即重排 | `localStorage["control-room.splitRatio"]`（0.12~0.86） |
| 「适应宽度」 | 按世界内容实际宽度铺满预览面板；内容比面板高时**纵向滚动**（不压扁世界） | `localStorage["control-room.viewMode"]="fit"` |
| 「100%」/ 缩放 75%/100%/125% | iframe 视口 = 面板尺寸/缩放，1:1 铺满 | `localStorage["control-room.viewMode"]="actual"`、`["control-room.zoom"]` |
| 「全屏」/ Esc | 预览面板全屏（CSS fixed，不依赖浏览器 Fullscreen API） | — |
| 「刷新当前版本」 | `POST /api/refresh` 重新拉世界 → 用 `?v=<hash>&t=<ts>` cache-bust 重载 iframe（**唯一会 reload iframe 的入口**） | — |
| 任务 textarea → 「提交为新任务」 | `POST /api/command` 原子覆盖写 task 文件，成功后重新 `GET /api/task` 刷新字数/sha/时间 | — |
| 命令历史项点击 | 把该条历史文本回填进 textarea（不自动提交） | — |

> 截图/CI 模式：页面 URL 加 `?shot=1` 时禁用 SSE、改用 1s HTTP 轮询（v1 沿用）。

## 接口

所有 `/api/*` 都带 `Access-Control-Allow-Origin: *`，方便以后接别的工具。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 单页看板（内嵌 CSS/JS） |
| GET | `/api/status` | 全量状态：run、容器、step、cost、token、invalid、agents、world（含 `source: container\|dir`）、taskFile、commands、latestEvents |
| GET | `/api/task` | **v2 新增**：任务文本 `{text, source, path, exists, sha256, mtime, chars, bytes, hotUpdate, warning, readonly, taskFile, run}`；优先 `--task-file` 文件内容（`source:"task-file"`），没有则回落 run `config.json` 的 `task` 字段（`source:"run-config"`，只读参考） |
| GET | `/api/preview` | `{entry, files:[{path,size}], count, bytes, versions, versionFile, hash, syncedAt, source, error}` |
| GET | `/api/events?limit=100` | 最近事件（已整理成 `{ts, agent, action, ok, summary, type}`，limit ≤ 1000） |
| GET | `/api/commands?limit=20` | 命令历史（新→旧） |
| GET | `/api/stream` | **SSE**：连上先推 `hello`（status + 最近 200 条事件），之后每秒推 `tick`（status + 新增事件） |
| POST | `/api/command` | body `{"text":"..."}`：原子写入 task file，返回 `{ok, sha256, previousSha256, changed, at, chars, bytes, hotUpdate, warning, task, command}`；同时写 `commands.jsonl` |
| POST | `/api/refresh` | 立即重新同步一次世界（否则每 10s 一次），返回最新 status；**前端只有手动「刷新当前版本」按钮会调用它并 reload iframe** |
| GET | `/healthz` | 存活检查 |
| GET | `/preview/<world 相对路径>` | 从内存 `Map<path, Buffer>` 提供世界文件（正确 Content-Type；入口别名 `/preview/`；响应头 `X-World-Hash` 便于核对） |

### curl / PowerShell 示例

```powershell
# 状态
curl.exe -s http://127.0.0.1:8090/api/status

# 当前任务文本（来源 / 字数 / sha256 / mtime / 是否启用热更新）
curl.exe -s http://127.0.0.1:8090/api/task

# 预览清单（入口 + 全部文件）
curl.exe -s http://127.0.0.1:8090/api/preview

# 下发新任务（PowerShell 推荐 ConvertTo-Json 避免引号地狱）
$body = @{ text = '任务已更新：停止原任务，改为创建 world.txt，内容写「control-room 已接管」。' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8090/api/command `
  -ContentType 'application/json' -Body $body | ConvertTo-Json

# SSE（保持连接，逐条打印）
curl.exe -N http://127.0.0.1:8090/api/stream

# 立即同步世界
curl.exe -s -X POST http://127.0.0.1:8090/api/refresh | ConvertFrom-Json | Select-Object ok,hash
```

`/api/task` 返回示例（`--task-file task.txt` 存在时）：

```json
{"ok":true,"text":"…完整任务文本…","source":"task-file","path":"D:\\…\\control-room\\task.txt",
 "exists":true,"sha256":"f1c2b006…","mtime":"2026-11-30T03:59:55.000Z","chars":101,"bytes":229,
 "hotUpdate":false,"readonly":false,"warning":"当前 run 未启用热更新，提交只写文件、不会注入",
 "run":{"dir":"…","taskFile":null}}
```

`/api/command` 返回示例（v2 增加 previousSha256 / changed / task / hotUpdate / warning）：

```json
{"ok":true,"sha256":"0237147649a588c82a84a12955e45028d68a0fabc08a45277a3ad257cc4bc284",
 "previousSha256":"f1c2b0065dc496275fefdbe014011f06df75d73682abb103bd8aa0526e08c326",
 "changed":true,"at":"2026-11-30T04:43:04.680Z","chars":592,"bytes":1758,
 "hotUpdate":false,"warning":"当前 run 未启用热更新，提交只写文件、不会注入",
 "taskFile":"<repo>\\control-room\\task.txt"}
```

`/api/status` 关键字段（xhs4 真跑采样，随实验进展变化）：

```json
{
  "online": true, "step": 322, "steps": {"max": 322, "total": 1057,
    "perAgent": {"hungerg": 322, "hy4-flash-2": 289, "hy4-flash": 244, "hungerg-2": 202}},
  "costUsd": 0, "tokens": 156110000, "invalid": 257, "actions": 1130,
  "run": {"name": "run-20261130-110601", "elapsedSec": 2999, "ended": false},
  "container": {"name": "aihome-xhs4", "state": "running"},
  "world": {"state": "ready", "files": 218, "versions": 24,
    "entry": "游戏/index.html", "hash": "75db5988…", "syncCount": 2, "syncedAt": "…"},
  "taskFile": {"path": "…\\control-room\\task.txt", "chars": 73, "sha256": "8705f16d…", "mtime": "…"},
  "commands": [{"at": "…", "text": "…", "sha256": "…"}]
}
```

SSE 实测（`node` 连 `/api/stream` 6.5s）：先收到 1 条 `hello`（含最近 200 条事件），随后每秒一条 `tick`，期间推送了 4 条、1 条新增事件；`tick.status` 里的 step/tokens/invalid/online/hash 都在实时变化。

## 如何配合 runner 的 `--task-file` 使用

机制在 runner-v2 侧已实现：`--parallel` + `--task-file <path> --task-poll-steps 1` 时，runner 每 N 个 agent step 检查文件 mtime/size/sha256，内容变了就给**每个住户**追加一条 `（任务更新 · vN）…` user 消息（不重启、不重建容器、不改 system prompt，只影响后续 step），并写 `task_updated` / `task_update_delivered` 事件。

控制室这边：

1. **启动实验时**让 runner 用任务文件（注意 `--task` 与 `--task-file` 互斥，且 `--task-file` 只支持 `--parallel`）：
   ```powershell
   cd <repo>\runner-v2
   node main.mjs --parallel --executor container --container aihome-xxx `
     --world-dir /home/aihome --exec-style wrapped --exec-uid 0 `
     --agents hungerg-free,hy4-flash-free --protocol tools --steps 5 `
     --out <repo>\control-room\testdata\out-cr2 `
     --task-file <repo>\control-room\task.txt --task-poll-steps 1
   ```
2. **控制室启动时**把 `--task-file` 指到同一个文件（默认就是 `control-room/task.txt`）。
3. 在看板底部任务编辑器里改文本点「提交为新任务」，或 `POST /api/command`。服务端会「写临时文件 → rename」原子替换，runner 下一步就会检测到变化。v2 会在编辑器顶部标注 `hotUpdate`：如果当前 run 的 `config.json` 里没有 `taskFile`（不是用 `--task-file` 启动的），会明确提示「当前 run 未启用热更新，提交只写文件、不会注入」。
4. 看板事件流应出现 `task_updated`（一次）和每人一条 `task_update_delivered`；`/api/status` 的 `taskFile.sha256` 与命令返回值一致。

注意：

- 命令只影响**后续 step**，不会打断正在执行的动作；已经跑满步数的住户收不到。
- runner 用 **sha256** 去重：写入内容与当前文件完全相同 → 不产生更新（只是 touch mtime 不算）。
- 任务文本上限 **200KB**（runner 侧硬限制，超过直接 400）；空字符串是合法命令（runner 会注入「任务已清空」）。
- 命令历史同时留在内存和 `control-room/commands.jsonl`（一行一条 JSON）。

## 给下一场实验加「固定入口 `发布/index.html`」的任务句

控制室预览入口的自动探测顺序是：`发布/index.html` → `游戏/index.html` → `game/index.html` → `index.html` → 任意 `*/index.html`（最短路径兜底）。所以只要下一场实验的住户把最终版放在世界根目录的 `发布/` 里，控制室就会**自动优先**加载它，不需要改配置。

在实验任务提示词里加一段硬性交付要求即可（可直接抄）：

```
另外加一条硬性交付要求：最终可玩版本必须发布到世界根目录的 `发布/index.html`（即 /home/aihome/发布/index.html）。
- `发布/` 目录里要能独立打开：所有相对资源（css/js/图片/字体）都放在 `发布/` 下，用相对路径引用，不依赖 `游戏/` 或外部网络。
- `发布/index.html` 是唯一交付入口；每次大版本更新都要同步刷新它（不要只改 `游戏/index.html`）。
- 自检：用浏览器直接打开 `发布/index.html` 能完整游玩（无 404、无 console error）。
```

控制室侧只要保持每 10s 的世界同步，`/api/preview` 的 `entry` 会自动变成 `发布/index.html`，看板 iframe 的 cache-bust 参数 `?v=<worldHash>` 也会随内容变化自动 reload。

## 实现要点

- **events 增量 tail**：服务端记住 `events.jsonl` 的 offset，每秒只读新增字节；文件变短/inode 变化/首条 seq 回退 → 自动 offset 回 0 重扫；写了一半的行留到下一次。
- **世界来源两种（同一个 `Map<path, Buffer>` 接口）**：容器模式每 10s `docker exec <c> tar -cf - -C /home/aihome --exclude=looks --exclude=node_modules .`，用内置最小 tar 解析器（512 字节 ustar header；支持普通文件 / GNU `L` 长文件名 / pax `x`、`g` 头；目录与链接跳过）建 Map；`--world-dir` 模式每 10s 递归读本地目录（跳过符号链接、`node_modules`/`.git`/`looks`）建同一个 Map。**不落盘解包**（Windows 中文路径会坏）。tar 失败/超时/超过 256MB → 保留旧 Map 和旧 hash，预览继续用上次缓存。
- **worldHash**：按路径排序后对 `path + size + 文件内容` 做 sha256；只有世界内容真的变了 hash 才变。v2 前端**只把它显示出来并在手动刷新时用**，不再据此自动 reload。
- **预览**：直接 `res.end(Buffer)`，按扩展名给 Content-Type（html/css/js/png/jpg/json/md…）；`/preview/` 是入口别名，会给入口 HTML 注入 `<base href="/preview/<入口目录>/">`，保证相对资源在别名 URL 下也能加载；路径做 `..` 归一化，越界请求 404。
- **预览交互（v2）**：分隔条宽度存 `localStorage`（对话框拖动时只改 CSS，松手才落盘）；iframe 用「内部视口尺寸 × CSS transform scale」实现 100%/缩放/适应宽度：100% 时 iframe 视口 = 面板大小（1:1 铺满）；适应宽度时先用 100% 视口量一次世界内容的横向跨度，再让内部视口 = 内容宽、按面板宽缩放（纵向可滚动）；窗口 resize（`ResizeObserver` + window resize）和拖动分隔条都会触发重排。全屏是给面板加 CSS fixed class，不依赖浏览器 Fullscreen API。
- **SSE**：全局 1s tick 统一 `poll events → 更新 container 状态（5s 节流）→ build status → 广播`；新连接先收 `hello`，之后 `tick`，断线由浏览器 `EventSource` 自动重连（`retry: 2000`），另带 25s 注释心跳防中间设备超时。
- **命令原子写**：`writeFile(临时文件) → rename(目标)`；成功后算 sha256、记内存历史并 append `commands.jsonl`。
- **任务编辑器（v2）**：`GET /api/task` 读任务文件（读不到回落 run `config.json.task`）→ 前端 textarea 预填全文并显示来源/字数/sha256/mtime；「提交为新任务」= `POST /api/command`，成功后重新 GET 刷新；历史列表来自 `commands`，点击回填 textarea 不自动提交。`hotUpdate` 由 run config 是否有 `taskFile` 字段决定，false 时页面显示「当前 run 未启用热更新，提交只写文件、不会注入」。
- **offline**：容器 exited/missing 或 events 里出现 `run_end` → `online:false` + `offlineReason`；世界/事件缓存不清空，预览继续显示上次拉到的世界。
- **截图模式**：页面 URL 加 `?shot=1` 时禁用 SSE、改用 1s HTTP 轮询（headless 截图不会因为长连接一直等 page idle，方便写文档/CI 截图）。

## 验收证据（本次真跑）

### 1）当前第 13 场只读联调（`aihome-xhs4` / `run-20261130-110601`）

- 服务：`node server.mjs --port 8090`（自动探测到 run/容器），全程只读容器，未写/未重启 `aihome-xhs4`。
- `/api/status` 真实数据（采样时刻）：`online:true`、`step:322`、`total tokens:156.11M`、`invalid:257`、`actions:1130`、`world.files:218`、`versions:24`、`entry:游戏/index.html`、4 个 agents 各自步数/无效数。
- `/preview/` 返回 200 + 当前世界 `游戏/index.html`（8244 字节，`X-World-Hash` 头），截图见 `screenshots/preview-xhs4.png`。
- 看板截图：`screenshots/board-live-xhs4.png`；SSE 实测见上文；原始状态 JSON：`screenshots/api-status-xhs4.json`、`screenshots/api-preview-xhs4.json`。
- `/api/refresh` 实测 209ms 完成一次世界同步（218 个文件）。

### 2）命令端到端（一次性容器 `aihome-cr`，2 住户 × 5 步）

- 运行：`aihome-cr` + `--task-file control-room/task.txt --task-poll-steps 1`，控制室 8091 实例指向该 run；第 3 个 step（hy4-flash 第 3 步 / hungerg 第 2 步）时 `POST /api/command`。
- 命令 sha256 `8705f16d4cc7638de9d75266d3f1f0a9ad29363d898366f782a3da2064f0b657`（73 字符）。
- runner 侧证据（`testdata/out-cr2/run-20261130-115215/events.jsonl`）：
  - `task_updated`：`step 3`、`version 1`、`chars 73`、sha 与命令一致；
  - `task_update_delivered`：`hy4-flash step 3`、`hungerg step 2`（两人都收到）；
  - 行为转向：`/home/aihome/world.txt` 内容为 `control-room 已接管`，原任务产物 `hello.txt` 保持 `42`；
  - runner 正常退出（exit 0），`summary.json` 里 `taskUpdates=1`。
- 汇总证据 JSON：`screenshots/e2e-command-evidence.json`；截图：`screenshots/board-e2e-command.png`、`screenshots/board-e2e-world.png`。
- 容器用后已删除（`docker rm -f aihome-cr`）；短实验产物留在 `testdata/out-cr2/` 供复核，可随时删除。

### 3）健壮性抽查

- 删掉 `aihome-cr` 后再查 8091：`online:false`、`offlineReason:"run_end"`、容器 `missing`，但世界缓存仍在（3 文件、旧 hash、`syncedAt` 保留），预览请求 404 而不是崩溃 —— 见 `screenshots/api-status-offline.json`。
- events 截断/轮转：按 inode/size/seq 回退自动从 0 重扫；`/api/status.events.tailResets` 可观察。
- 空世界：实验刚开跑 tar 里 0 个普通文件时视为合法空世界（不再误报同步失败）；只有当「上次有文件、这次解析出 0 个」才保留旧缓存并记错。

### 4）v2 三项改造验收（第 13 场已结束 → `--world-dir` 静态世界 + Edge headless，1440×900）

启动命令（真跑，端口 8090）：

```powershell
cd <repo>\control-room
node server.mjs `
  --run ..\runner-v2\out-xhs4\run-20261130-110601 `
  --world-dir ..\deliverables\_xhs4_final `
  --task-file task.txt --port 8090 --bind 127.0.0.1
```

驱动脚本：`node testdata/_v2_verify.mjs http://127.0.0.1:8090`（零依赖，Edge headless + CDP 直连）。汇总证据：`screenshots/v2-verify.json`。

- **世界来源 `--world-dir`**：`/api/status.world.source="dir"`、249 文件、入口 `游戏/index.html`、hash `7128d2f73164620a…`、versions 30、`online:false / offlineReason:"run_end：deadline"`（容器已停，预览照常）。
- **`/preview/` 静态服务**：`/preview/` → 200（8286B，注入 `<base>`，标题《像素兵团：小小指挥官》）；`/preview/游戏/index.html` → 200（8244B）；`/preview/art/preview.html` → 200（19269B，《像素兵团 · 美术预览》）；`/preview/游戏/css/style.css`、`/preview/游戏/js/engine.js` 均 200。
- **不再自动刷新 iframe**：`window.__reloads` 默认页 = 1；**观察 15.0s 后仍 = 1**，`window.__frameLoads` 长度 1（时间戳只 1 条）；同期服务端世界同步 `syncCount 3 → 5`（服务端 10s 同步照常，但未触发 iframe reload）。
- **拖动分隔条**：CDP 真实鼠标拖拽 → 左侧 620px → 243px，`splitRatio 0.173` 落盘 localStorage（`"0.1729"`），iframe reloads 仍 1；用 `localStorage["control-room.splitRatio"]="0.16"` reload 后：左 240px / 右预览面板 1154px，100% 模式 iframe 1152×529 **铺满容器**；「适应宽度」缩放 213%、舞台 1152×1129、视口 1152×529（纵向可滚动）。
- **窗口尺寸变化自适应**：视口改 1280×800 → iframe 683×394 = 容器；改回 1440×900 → iframe 772×529 = 容器；reloads 仍 1。
- **全屏**：点「全屏」→ 预览面板 0,0,1440,900、iframe 1440×831；Esc 退出恢复。
- **任务编辑器 / `GET /api/task`**：`source:"task-file"`、`exists:true`、**chars 101**（占位任务，>50）、sha `f1c2b0065dc4…`、`hotUpdate:false` + 警告「当前 run 未启用热更新，提交只写文件、不会注入」。
- **编辑提交 `POST /api/command`**：textarea 填 592 字新任务 → 点「提交为新任务」→ **chars 101 → 592**、**sha256 `f1c2b0065dc4…` → `0237147649a5…`（变化）**、`mtime` 更新；`/api/commands` 历史 **2 → 3**（最新一条 chars=592、sha 与文件一致）；reload 后 textarea 预填 592 字完整文本（`scrollHeight 291 > clientHeight 98` 可滚动）；命令历史点击回填 `len=592, same=true`，提示「已回填 …（592 字符，未提交）」。
- **手动「刷新当前版本」**：`POST /api/refresh` 223ms，iframe reloads **1 → 2**（唯一会 reload 的入口），iframe URL 带 `?v=7128…&t=1796013789881` cache-bust。
- **控制台错误**：0 条（Runtime.exceptionThrown / console.error）。
- **回落测试**：`--task-file` 指向不存在的文件时，`GET /api/task` → `source:"run-config"`、`exists:false`、`chars:203`（run `config.json.task`）、`readonly:true`。
- 截图：`v2-default.png` / `v2-dragged.png` / `v2-task-editor.png`（+ 额外 `v2-dragged-actual.png` / `v2-fullscreen.png` / `v2-art-preview.png` / `v2-preview-alias.png`）。
- 验证结束后 8090 已停止；`task.txt` 保留验收提交的 592 字任务（sha `0237147649a5…`），`commands.jsonl` 3 条历史。

## 已知限制

- **`--world-dir` 模式是「每 10s 全量重扫目录」**：当前 249 文件/1.3MB 约几十 ms，目录很大（上千文件）时会线性变慢；只跳过 `node_modules`/`.git`/`looks` 和符号链接。
- **「适应宽度」会纵向滚动**：它是按世界内容的横向跨度铺满面板宽度（不压扁世界），内容比面板高时要在预览里上下滚动；想看完整一屏用「100%」或「全屏」。世界页面自身若固定了最大宽度（本游戏 `#app` 最大 540px），100% 模式下它在宽面板里居中、由世界页面背景铺满面板，这是世界自己的响应式规则，控制室不改世界 HTML。
- **localStorage 只记本机本浏览器**：分隔条宽度（`control-room.splitRatio`）、视图模式/缩放按浏览器 profile 记忆；换浏览器或清缓存会回到默认 44% / 100%。
- **tar 解析只支持普通文件**：符号链接/硬链接/设备/FIFO 一律跳过（世界里的软链文件不会出现在预览里）；不支持稀疏文件、压缩 tar。
- **单次快照上限 256MB**：超过则放弃本次同步、保留旧缓存（世界配额 1GB，当前实验世界约 1.3MB，远低于上限）。
- **10s 同步的开销**：容器模式每次 `docker exec tar` 约 200ms + 全量传输/哈希；`--world-dir` 模式是全量读目录；世界特别大时建议把 `CONTROL_ROOM_SYNC_MS` 调大（默认就是需求里的 10s）。同步只更新状态/缓存，不会自动刷新 iframe。
- **预览不支持 Range / 断点续传**：整文件 Buffer 一次发完；单文件很大时占服务端内存和带宽。没有 gzip 压缩。
- **预览是快照**：最多 10s 延迟；`/preview/` 注入的 `<base>` 只对入口别名生效，若世界 HTML 自己写死绝对路径（`/js/x.js`）仍会 404。
- **预览不隔离世界脚本**：iframe 用 `allow-scripts allow-same-origin`（「适应宽度」需要同源读取世界内容宽度），世界里的 JS 跑在控制室同源下（只绑 127.0.0.1，且世界是实验产物，风险自担）；不提供登录/鉴权。
- **事件统计是 tail 累计**：服务重启会从文件头重扫；`run_end` 之后 cost/tokens 优先用 run_end 的汇总值。`invalid` 显示的是 `invalid_action` 事件条数（与 run_end 里的 `totals.invalidActions` 口径可能略有差异）。
- **单 run 单进程**：一个控制室实例对应一个 run；切换 run 需要重启；命令只能写一个 task file。
- **命令的生效边界**：只写文件，runner 必须用 `--task-file` 才会热更新（UI 会按 run config 的 `taskFile` 字段提示）；只影响后续 step；相同内容会被 runner 按 sha 去重；≤200KB。
- **版本记录统计**：找 basename 为 `版本记录.md` 的文件（多个取路径最短），数 `^## ` 行；世界若用别的文件名则显示 0。
- **世界为空时预览显示「世界内没有找到 index.html」**：这是预期状态，等住户产出入口文件后 10s 内出现（首次出现会加载一次 iframe，之后只提示、不自动刷新）。

## 清理

```powershell
# 停控制室：Ctrl+C 或结束对应 node 进程
# 停一次性短实验容器（如果还在）：
docker rm -f aihome-cr
# 删除短实验产物（可选）：
Remove-Item -Recurse -Force <repo>\control-room\testdata\out-cr2
```

不要停/重启正在跑的实验容器（如 `aihome-xhs4`）；控制室只读它。
