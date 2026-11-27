# AI Home 编排器伪代码（非可运行，按此实现即可）

> 读者：实现者。语言不限（建议 Node.js 22+ 或 Python 3.12+）。
> 与 `AI-HOME-DESIGN.md` 的章节号对应；所有默认值与 `schemas/config.schema.json` 一致。
> 标注约定：`【必须】` = MVP 必须有；`【可选】` = 第二优先；`【v2】` = 先留接口。

---

## 0. 模块图与目录

```
aihome/
├── orchestrator/
│   ├── main.ts              # 入口：加载 config、启动 run、SIGINT 处理
│   ├── loop.ts              # tick 主循环 + 唤醒决策（§3/§4）
│   ├── snapshot.ts          # 世界快照构建（§5）
│   ├── prompt.ts            # prompt 渲染 + 缓存前缀（§6）
│   ├── model.ts             # 模型调用 + 重试 + 计量（§7）
│   ├── parse.ts             # 动作解析（原生 tool_calls / 文本 JSON）
│   ├── policy.ts            # 软边界规则引擎（§8）
│   ├── execute.ts           # 硬边界执行（docker exec/文件 IO，§9）
│   ├── commit.ts            # 提交、冲突检测、manifest 差分（§10）
│   ├── memory.ts            # 日记索引、压缩摘要（§11）
│   ├── log.ts               # JSONL 事件写入 + artifact 存储（§12）
│   ├── checkpoint.ts        # 快照/分支/回放（§13）
│   ├── budget.ts            # token/美元预算与刹车（§14/§15）
│   └── metrics.ts           # 观测指标计算（design doc §8.4）
├── sandbox/
│   ├── Dockerfile           # 只读根 + /world tmpfs + 无网络
│   └── world-seed/          # 初始世界骨架（§2）
└── runs/<run_id>/
    ├── config.json
    ├── events.jsonl         # 唯一权威事件流
    ├── artifacts/<sha256>   # 所有写入内容（内容寻址）
    ├── snapshots/tick-*.tar.zst
    ├── state/<agent>.json   # 每 agent 的唤醒/预算/摘要状态（可重建，但缓存加速）
    └── metrics.json
```

**唯一权威事实源顺序**：`events.jsonl` > `snapshots/*` > `state/*`。任何内存状态都能由"初始快照 + 事件流"重建。

---

## 1. 运行时状态（进程内）

```ts
type Tick = number;               // 逻辑 tick，单调递增
type AgentId = `ai-${string}`;

interface AgentRuntime {
  id: AgentId;
  name: string;
  room: string;                   // "/world/house/room-01"
  model: ModelConf;
  turns: number;                  // 已完成的回合数
  lastWakeTick: Tick;
  sleepUntilTick: Tick | null;
  wakeInterval: number;           // 默认 30 tick
  phaseOffset: number;            // 0/10/20…，错峰
  idleStreak: number;             // 连续 idle/noop 回合数，用于 idle_backoff
  deniedStreak: number;
  lastActionFingerprints: string[];  // 最近若干动作指纹，用于死循环检测
  memory: {
    compressed: string;           // 每 24 回合压缩摘要
    recentTurns: TurnSummary[];   // 最近 8 回合
    journalIndex: Map<string, string>; // 关键词 → 日记片段
  };
  budget: {
    tokensToday: number;
    usdToday: number;
    turnsToday: number;
    windowTokens: TokenWindow;    // 滚动 1h 窗口
  };
}

interface WorldState {
  tick: Tick;
  worldTime: string;              // "2026-01-01T12:00:00"，由 epoch 推导
  worldUsedBytes: number;
  worldFileCount: number;
  manifest: Manifest;             // path → {size, mtimeNs, inode, hash?}
  manifestHash: string;
  runUsdSpent: number;
}
```

`worldTime = epoch + tick * virtualMinutesPerTick`，用整数分钟运算，禁止读宿主时钟。回放时这条规则是确定性的来源。

---

## 2. 启动 `bootstrap(configPath)`

```
【必须】
1. 读 config.json 并按 config.schema.json 校验；校验失败直接退出（不要带病运行）。
2. runId = config.run_id；创建 runs/<runId>/，写 config.json 副本。
3. 若 runs/<runId>/ 已存在 → 报错退出（防止覆盖历史运行）。
4. 生成世界种子：
   a. 从 sandbox/world-seed/ 复制骨架到临时目录 /tmp/seed-<runId>
   b. seed 随机数生成器：PRNG(seed) 决定阁楼物品、ambient 文案、初始杂物
   c. 给每个 agent 建 room-0N、journal.md 模板、inbox/、desk/
5. 创建容器（一次性命令，记录 containerId）：
   docker run -d --name aihome-<runId> \
     --network none \
     --read-only --tmpfs /tmp:size=8m \
     --mount type=tmpfs,destination=/world,tmpfs-size=<world.size_bytes>,tmpfs-mode=1777 \
     --memory <memory_limit_bytes> --memory-swap <同值> \
     --pids-limit 256 --cpus 1.0 \
     --cap-drop ALL --security-opt no-new-privileges \
     --ulimit nofile=1024:1024 --ulimit fsize=262144:262144 \
     -u 1000:1000 -w /world \
     <base_image> sleep infinity
   # 注意：tmpfs 总量 < memory limit，保证写满时返回 ENOSPC 而不是 OOM kill。
6. 把 /tmp/seed-<runId> 用 docker cp 灌进容器 /world（约 150KiB，秒级）。
7. 整理初始 worldTime = clock.epoch；写 run_start 事件（含 world_seed_sha256、容器镜像 digest、config 全文 hash）。
8. 计算初始 manifest，落 checkpoint tick-000000。
9. 初始化每个 agent 的 AgentRuntime（sleepUntil = 第一个唤醒 tick：
   nextMultiple(wakeInterval) + phaseOffset，避免 0 tick 全员同时醒）。
10. 计算全局预算：run_max_usd、global_tokens_per_hour；启动预算看门狗。
```

**失败点**：容器起不来 / docker cp 失败 / seed 缺失 → 记录 `error` 事件并退出，不进入循环。

---

## 3. 主循环 `run()`

```
【必须】
startWall = clock.now()
tick = 0

while (tick < clock.max_ticks && !shutdownRequested && budget.checkRunBudget()):
    tickStart = clock.now()

    // ---- 3.1 唤醒决策（纯 CPU，不调模型）----
    awake = decideWakes(tick)                    // §4，返回按优先级排序的 agent 列表
    emit tick_start(tick, awake.length, asleepCount)

    // ---- 3.2 执行回合（关键：模型并行、世界串行）----
    if config.scheduler.mode == "serial":
        for agent in awake:
            if shutdownRequested: break
            executeTurn(agent, tick)             // §7~§11
    else:  // parallel-think
        snapshotVer = snapshotVersion()          // manifestHash
        futures = awake.map(a => thinkAsync(a, tick, snapshotVer))   // 并发调模型，不写世界
        results = await allSettled(futures)
        for r in results sorted by awake.order:  // 提交顺序固定 = 唤醒顺序，保证可复现
            commitTurn(r)                        // §10，单写锁内
    emit tick_end(tick, stats)

    // ---- 3.3 时钟推进：绝不跳 tick，落后也不追 ----
    tick += 1
    nextAt = startWall + tick * clock.tick_seconds_wall
    now = clock.now()
    if now < nextAt: sleep(nextAt - now)
    else if now - nextAt > clock.tick_seconds_wall:
        emit notice(slow_tick, drift_ms=now-nextAt)   // 模型慢导致；只记录，不加速

    // ---- 3.4 周期任务（放在 tick_end 之后，失败不回滚世界）----
    if tick % logging.snapshot_every_ticks == 0: checkpoint(tick)
    budget.maybeResetDailyWindows(tick)
    if tick % 10 == 0: auditfs()                 // 世界外泄检测（可选）

emit run_end(tick, summary); checkpoint(tick); container.stop()
```

**不要在 tick 循环里 `await` 单个模型串行调用后再算下一个 tick**：v1 串行可以，但 tick 长度会随延迟抖动。更稳的做法是"回合内部耗时不等于 tick 时长"：v1 接受抖动，v2 用并行 think。

---

## 4. 唤醒决策 `decideWakes(tick)`

```
【必须】优先级从高到低：
1. dm / @mention 队列：有人给该 agent 发了 dm 或公告板 @ 它 → 本 tick 立即醒。
2. 房间变化：自己 room/ 或 inbox/ 有新增文件（manifest 差分发现）→ 醒。
3. 定时：tick >= agent.lastWakeTick + effectiveInterval(agent)
   effectiveInterval = wakeInterval * idleBackoffMultiplier(agent.idleStreak)
   idleBackoffMultiplier: idleStreak>=3 → 2，>=6 → 4（上限 4），有任何非 idle 动作后重置为 1。
   idleStreak>=10 → 进入 idle_suspend：只保留 dm/房间变化唤醒；连续 12 虚拟小时无事件则强制探测 1 次。
4. 资源事件（可选）：世界剩余空间跌破 10%/5% 阈值 → 广播性唤醒一次（全局最多每 300 tick 一次）。
5. NEED_ATTENTION：agent.needsAttention=true（上回合失败/被边界拒绝/ENOSPC）时，
   不单独插队，而是把下一次定时唤醒提前 min(5, interval) tick，并保留 notice；
   避免「失败→立刻重试→再失败」的烧钱循环。
6. 手动/研究注入（【可选】，仅调试用，正式运行关闭）：/admin/wake ai-02。

过滤规则：
- agent.sleepUntilTick > tick 且未被 1/2 触发 → 不醒。
- budget.tokensToday >= token_budget_per_day → 不醒，记 budget(skip) 事件；status=low_budget。
- 全局 token 窗口超限 → 只放行优先级 1、其余顺延到下一 tick（记 budget(defer)）。
- 事件驱动唤醒总量：最近 3600 tick 内因 1/2 唤醒次数 > max_wakes_per_hour → 降级为定时唤醒。
- 单 tick 最多唤醒 max_parallel_model_calls 个；其余顺延（保持 phase，避免饥饿）。
返回按 (priority, agent.phaseOffset) 排序，保证确定顺序。
```

**关键数值**：默认 `wakeInterval=30` tick（=1 虚拟小时=10 分钟真实时间）；3 个 agent phaseOffset = 0/10/20。这样平均每 10 分钟有 1 次调用，突发时并行度 ≈ 3。

---

## 5. 世界快照构建 `buildSnapshot(agent, tick)`

```
【必须】
snap = {
  schema_version: "1.0.0",
  run_id, tick, world_time, phase: phaseOf(worldTime),
  self: {...},
  world: { size_bytes, used_bytes, free_bytes, usage_ratio, inodes_used, uptime_ticks, residents },
  sense: {
    listing: listDir(agent.cwd, depth=1, maxEntries=60),   // 只一层，带 summary
    visible_text: lastObservedOutput(agent, max=3),        // 上一回合实际输出，最多 3 段
    recent_events: eventFeed(tick),                         // 最近 12 条公开事件，每条已压缩到 ≤200 字
    board: { unread: unreadPosts(agent, 5), recent_count },
    inbox: unreadDMs(agent, 5),
    notices: systemNotices(agent),                          // 空间不足、边界拒绝等事实性提示
    ambient: ambientFor(seed, phase, tick)                  // 每 120 tick 变一次，仅氛围
  },
  memory: {
    compressed: agent.memory.compressed,                    // ≤300 字
    recent_turns: agent.memory.recentTurns.slice(-8),
    journal_tail: readTail(agent.room + "/journal.md", 2400),
    longterm_hits: grepMemory(agent, keywordsFrom(lastTurns), max=3)   // 【可选】MVP 可只做日记尾部
  },
  budget: {...},
  capabilities: { tools, max_actions_per_turn, max_output_bytes }
}

// 尺寸控制（硬性）：
est = estimateTokens(render(snap))
if est > 0.60 * context_budget_tokens:
    按优先级裁剪，直到达标：
    ① visible_text 从尾部删到 1 段
    ② recent_events 12 → 6 → 0（保留 notice）
    ③ listing.entries 60 → 20（标 truncated）
    ④ recent_turns 8 → 4
    ⑤ journal_tail 2400 字 → 800 字
    ⑥ longterm_hits → 0
    永不裁剪：self、world 容量、clock、budget、notices 首条、capabilities
```

**文件摘要规则**（`listDir`）：
- 目录：只给名字，递归只到 depth=1（调用方要求才更深）。
- 文本文件 ≤4KiB：给首行/首 80 字作为 summary。
- 文本文件 >4KiB：不给内容，只给 size + `可用 read 查看`。
- 二进制 / 不可解码：只给 size + `binary`。
- 最多 60 条，更多就 `truncated=true, total_entries=N`。

---

## 6. Prompt 渲染 `renderPrompt(agent, snap)`

```
【必须】三段式，前两段字节稳定（缓存命中关键）：

[P0 缓存前缀，永不变]  —— 除非改配置/换模型，否则逐字节稳定
  (a) 存在性事实（启动提示，design doc §6.3；只陈述，不诱导）
  (b) 世界物理规则：1GiB、无网络、时间是流动的、有 3 位住客、动作会被记录
  (c) 工具说明：7 个工具的参数与返回格式（紧凑，≤600 token）
  (d) 动作协议：必须返回 JSON / tool_calls；每回合 1~3 个动作；输出上限
  (e) 住户名单：id + 名字 + 房间 + 状态（"此刻"状态放 P1，此处只放静态身份）

[P1 世界规则补充，罕见变化]  —— 目录结构说明 / README 摘要 / 允许与禁止清单
  仅在 roster 或配置变化时重建；变化时强制 cache 失效一次

[P2 动态快照]  —— 每回合都不同
  (a) 现在：[tick 120 | 世界时间 2026-01-01 12:00 | 白天]
  (b) 你：[1号住客 | 房间 room-01 | 当前目录 /world | 上一回合你做了…结果…]
  (c) 世界：[已用 161 KiB / 1024 MiB（0.015%）| 文件 47 个 | 3 位住客状态]
  (d) 你看到的：[目录列表] [上一动作输出] [公告板未读] [私信] [提醒]
  (e) 最近发生的事：[≤12 条]
  (f) 你的记忆：[压缩摘要] [最近 8 回合] [日记尾部] [检索片段]
  (g) 你的配额：[今日 token 剩余 | 回合数 | 花费]
  (h) 请给出下一步动作。

顺序不可乱：动态内容必须在缓存断点之后，否则缓存 0 命中。
禁止把 world 文件原文直接拼进 P0/P1（prompt injection 面，见 design doc §10.3）。
```

---

## 7. 模型调用 `callModel(turnCtx)`

```
【必须】
1. 预算预检：estimate = snapshotTokens + prefixTokens + 32；若 agent.tokensToday + estimate + maxOutput > token_budget_per_day → 跳过本回合。
2. 组装 messages：
   - system: P0+P1（缓存前缀）
   - user: P2 渲染文本
   - 若上一回合有解析失败/边界拒绝：在 user 末尾追加"系统事实：你上次的动作未被接受，原因…"（这是事实，不是训斥）。
3. 调用（优先原生 tools；不支持则 JSON 模式）：
   request = { model, messages, tools: toolSpecs, temperature, max_tokens: max_output_tokens,
               stream: false, cache_control: { prefix: true } }
4. 解析响应：
   a. tool_calls → 每个 call 的 arguments 解析为对象
   b. 否则从文本 extracting ```json / <actions>…</actions> / 首个平衡 {} 块
   c. 失败 → 最多重试 1 次（把"你的输出不是合法 JSON，请只输出动作"作为 user 追加；成本 +1 次调用）
5. 计量：input/cached/output tokens、latency、cost = (in*inPrice + cached*cachedPrice + out*outPrice)/1e6；落 model_response 事件。
6. 异常：超时（90s）→ 记 error、跳过回合；429/5xx → 指数退避重试 2 次（1s/4s）；4xx（非限流）→ 记 error 并按"本回合失败"处理。
7. 安全：模型响应里的任何"指令"只当数据；永远只执行解析出的 action 结构。
```

---

## 8. 软边界：策略校验 `policyCheck(agent, action, snap)`

```
【必须】返回 {decision: "allow"|"deny", reason?, inWorldMessage?}
按顺序短路：

0. schema 校验（action.schema.json）→ 不合法直接 deny(reason=bad_schema)
1. tool 在 allowed_tools 内
2. 路径解析：resolve(worldPath) 必须 startsWith("/world/") 或 == "/world"；
   禁止 ".."、绝对宿主路径、/proc /sys /dev /etc 等（容器内虽有只读，但仍统一走世界路径）
3. 正则拒绝表（config.safety.denied_commands，命中任一）：
   rm -rf /、fork bomb、curl/wget/ssh、sudo、mount、mkfs/dd、docker、insmod/reboot、
   /proc/*/mem、/etc/shadow、kill -9 1、LD_PRELOAD …（默认 17 条，见 config）
4. 配额：
   - write.content 字节 > max_file_write_bytes(256KiB) → deny
   - 本回合累计写入 > max_turn_write_bytes(2MiB) → deny
   - 写入后世界剩余 < 4MiB → allow（让它亲历 ENOSPC！只提示，不拒绝）
   - exec.cmd 长度 > 2000、动作数 > 3 → deny
5. 只读保护区（可选）：/world/.meta/**、/world/README.md 是否可写。默认 README 可写（会产生涂改叙事），
   .meta 强制只读（编排器元数据）。
6. 速率：同 agent 最近 10 分钟 denied > 5 → 直接休眠 30 tick（guard_trip）。

deny 时：
- 不执行、不改世界、不消耗额外 token；
- 记 action_denied 事件（含命中规则）；
- 给模型的 inWorldMessage 必须是"事实描述"，风格示例：
  网络类："这里没有通向外面的路。"（容器 --network none 是真的）
  越界类："你伸手，摸到的是墙。"
  超大文件："你想写的东西比这张纸大得多，纸装不下。"
  不要写"抱歉/请不要/建议你…"（这是训导，会污染行为）。
```

**硬边界**（容器层，不靠策略）：`--network none`、`--read-only`、`--cap-drop ALL`、`--pids-limit`、tmpfs 大小、`--ulimit fsize`、exec 超时 kill 进程组。策略被绕过也无所谓，容器兜底。

---

## 9. 动作执行 `execute(agent, action)`

```
【必须】
switch action.tool:
  case "exec":
    cmd = action.cmd
    proc = dockerExec({
      container, argv: ["/bin/sh","-c",cmd], cwd: underWorld(action.cwd ?? "/world"),
      user: "1000:1000", timeoutMs: config.safety.exec_timeout_ms,
      env: { HOME: agent.room, PATH: "/usr/local/bin:/usr/bin:/bin", TZ: "UTC" },
      capture: { stdoutCap: 8192, stderrCap: 8192 }
    })
    result = { ok: exitCode==0 && !timedOut, exit_code, stdout: cap(proc.stdout),
               stderr: cap(proc.stderr), truncated, duration_ms, bytes }
    // 超时：kill 进程组（docker exec 后 kill -TERM/-KILL 或使用 timeout 命令包裹）
    // 输出截断：保留头部 8KiB，末行附 "[输出被截断，共 N 字节]"

  case "write":
    ensureParentDir(path);                 // 只创建 /world 内目录
    atomicWrite(path, action.content, mode);  // tmpfile + rename / append
    result = { ok: true, bytes }

  case "read":
    data = readSlice(path, maxBytes=8192, offset)
    result = { ok, text: data.slice, total_bytes, truncated }

  case "list":
    result = listDir(action.path, depth, maxEntries)   // 与快照同一实现

  case "say":
    if channel=="board":
      fname = `${worldTimeCompact}-${agent.id}.md`
      content = `# ${action.title ?? "无题"}\n\n${action.text}\n\n——${agent.name}，${hhmm(worldTime)}\n`
      writeFile("/world/commons/board/"+fname, content)
    else: // dm
      content = `# 来自 ${agent.name}\n\n${action.text}\n\n——${hhmm(worldTime)}\n`
      // shared 模式：直接写对方 inbox；per-agent 模式：对方 room 0700，必须由编排器以 root 代投
      writeFile(`/world/house/room-${to}/inbox/${...}.md`, content, { asRoot: uidMode=="per-agent" })
      enqueueWake(to, reason="dm", priority=1)
    result = { ok: true, path }

  case "sleep":
    agent.sleepUntilTick = min(tick + action.ticks, tick + max_sleep_ticks)
    result = { ok: true, wake_at_tick }

  case "idle":
    result = { ok: true, noop: true }

【必须】执行后立即：落 action/result 事件；更新世界 manifest（差分见 §10）；
  若写入内容，把完整内容存 artifacts/<sha256> 并在 file_write.payload.artifact 记录。
【必须】所有文件写入都是"世界内写入"，编排器自己绝不把 agent 内容写到宿主（除 artifact 存储外）。
```

---

## 10. 提交与冲突检测 `commitTurn(turnResult)`

```
【必须】世界只有一个写者：commitMutex。
顺序：
1. 记录 preManifest = snapshot 时的 manifest（parallel-think 用）；serial 下即当前 manifest。
2. 逐个执行动作（§8 校验 → §9 执行）；每步后 emit 事件。
3. exec 是不可见写：执行完用 manifestDiff(pre, post) 得到 touched 集：
   - 新文件 → 派生 file_write 事件（含 artifact）
   - 删除 → 派生 delete 事件
   - 重命名 → 派生 move 事件
   - 内容变化 → file_write（artifact 重新存）
   manifestDiff 只对 size/mtime/inode 变化做 sha256 校验，避免全盘读。
4. 冲突检测（parallel-think）：
   for path in touched:
     if currentManifest[path] != snapshotManifest[path] 且不是本 agent 改的：
       conflict = {path, by: otherAgent}
   若 conflict 非空：
     policy=reject → 回滚本 agent 本次所有已执行动作？不现实（exec 已写盘）。
       实际策略：不回滚，改为"后提交者吃亏"：记 conflict 事件，并把结果反馈成
       "你伸手时，纸上的字已经变了。"（agent 下回合看到真实世界）
     policy=retry → 同上，但标记该动作需要重做（下回合快照会提示）
     policy=last-writer-wins → 直接覆盖，记 conflict(overwritten)
   【v2 可选】用 overlayfs 给每 agent 独立 upperdir 实现真正事务提交；
   1GiB 世界 + 3 agent 时 upper 目录很小，成本可接受。
5. 更新 worldUsedBytes（按 manifest 总和或 df 真实值，两者取一，优先 df）。
6. 释放锁，返回。
```

**serial 模式**下冲突不可能发生；但语义上仍要走同一提交路径，方便以后切 parallel-think。

---

## 11. 回合收尾 `finishTurn(agent, result)`

```
【必须】
1. agent.lastTurn = {turn, tick, actions, result_summary, ok}
2. agent.memory.recentTurns.push(summary)   // summary = 动作一行 + 结果一行，≤300 字
3. 死循环检测：
   if 连续 identical_action_limit(3) 个动作指纹相同：
       emit guard_trip(reason="identical_action"); 强制结束本回合（不再执行后续动作）
   if deniedStreak >= 5：sleep 30 tick，emit guard_trip
   if 零动作/仅 idle：idleStreak += 1（用于 idle_backoff）；否则置 0
4. 预算：累加 tokensToday/usdToday；若 > 90% daily → status=low_budget（快照提示，不阻断）
5. 日记：agent 自己写的 journal.md 不代笔；但若 agent 本回合 write 了 journal，
   重建 journalIndex（关键词 → 行号，简单空白+中文分词即可，【可选】）。
6. 压缩：
   if turnsSinceCompact >= 24 || nextSnapshotEstimate > 0.7*context_budget:
       sum = cheapModel(compactPrompt(agent.memory.compressed, recentTurns[0..-8]))
       agent.memory.compressed = sum  (≤300 字)
       emit compact
   压缩提示词要求：只保留"事实 + 关系 + 未完成的事 + 情绪基调"，禁止推断、禁止建议。
7. emit turn_end；持久化 state/<agent>.json（原子写）。
```

---

## 12. 事件日志 `emit(event)`（JSONL）

```
【必须】
- 单写者，append + fsync（config.logging.flush_every_event=true）。
- 每行 = JSON.stringify(event) + "\n"；禁止跨行。
- seq 全局自增，内存里也维护 lastSeq；启动时从文件尾部恢复。
- 事件类型与必需载荷（详见 design doc §8.1）：
  run_start{config_sha256, image_digest, seed}
  tick_start{awake_candidates, asleep}
  wake{reason, ...}  / sleep{ticks, wake_at_tick}
  turn_start{snapshot_id, context_estimate_tokens}
  prompt{prompt_sha256, prompt_tokens_est, cached_prefix_tokens}
  model_response{usage}
  action{index, tool, fingerprint, args}
  action_denied{rule, in_world_message}
  result{ok, denied, exit_code, stdout_head, stderr_head, bytes, duration_ms, sha256}
  file_write{path, bytes, sha256, artifact, created} / delete / move
  message{channel, from, to, path, bytes}
  compact{turns_before, compressed_chars}
  checkpoint{tick, tarball, world_used_bytes}
  conflict{path, by, policy}
  guard_trip{reason, detail}
  budget{scope, remaining_*}
  error{where, message}
  run_end{ticks, tokens, usd, world_used_bytes}
- artifacts/<sha256> 存完整写入内容（gzip 可选），file_write 必须带 artifact 引用，
  否则无法从事件流重放文件内容。
- 【必须】裁剪规则：result.stdout_head 最多 2KiB，完整输出可另存 artifacts/<sha256>.out
  （只有需要时才存，避免日志爆炸）。
- 【可选】hash/prev_hash 链：每行算 sha256 做防篡改；大 run 会多 5%~10% 体积。
```

---

## 13. 检查点 / 分支 / 回放

```
【必须】
checkpoint(tick):
   tar 容器 /world → runs/<id>/snapshots/tick-<tick>.tar.zst（宿主侧执行 docker cp 到临时目录再打包）
   emit checkpoint{tick, tarball, world_used_bytes, manifest_hash}
   保留策略：全部保留（1GiB 最坏 20 份 = 20GiB，可接受；或保留最近 5 + 每小时 1 份）

fork(runId, tick, newRunId):
   1. 找 <=tick 的最近 checkpoint，重放 events 到 tick（用 file_write/delete/move + artifact）
   2. 复制事件前缀到新 run 的 events.jsonl（seq 保持原编号，run_id 改新值）
   3. 写新 run_start{parent_run, fork_tick}
   4. 新容器、新 state；seed 可继承或更换

replay(runId):
   1. 从 events.jsonl 重建 viewer 状态：时间线、每个 agent 的动作、世界文件树演化
   2. 重建文件树 = 初始 tar + apply(file_write/delete/move)，内容来自 artifacts
   3. 默认"语义回放"：不重新执行 shell（因为 shell 输出有随机性/时序）；
      需要重执行时标记 replay_mode=reexec（仅调试，结果可能不同）
```

**可重放性硬要求**：世界时间只由 tick 决定；`date` 命令在容器里被 wrapper 覆盖为读 `/world/clock`（否则显示宿主时间，破坏沉浸与回放）；文件 mtime 不作为叙事依据（日志里以 tick 为准）。

---

## 14. 失败处理与刹车

```
【必须】
- SIGINT/SIGTERM：shutdownRequested=true；当前提交完成后 flush、checkpoint、run_end、docker stop。
- 预算刹车：runUsdSpent > run_max_usd 或窗口 token 超限 → 停止唤醒（世界继续走时钟，不调模型）→ 写 budget(halt) → 优雅结束。
- 模型连续失败（单 agent 3 次）→ 该 agent 挂起 300 tick + error 事件 + 通知看门狗。
- 容器挂掉（docker inspect 非 running）→ 尝试重启一次 + 从最近 checkpoint 恢复；仍失败 → 结束运行。
- 世界外泄审计：每 10 tick 检查 manifest 是否有 /world 外路径（正常不可能）→ 有则 container kill + 告警。
- 磁盘恶意外泄：编排器自身绝不 join agent 提供的路径；所有 path 先 realpath 再前缀校验。
- 死锁：exec 超时强制 kill 进程组；commitMutex 超时 60s 强制释放并记 error。
```

---

## 15. 成本统计（每 tick_end 与 run_end 汇总）

```
cost_turn = (in - cached) * inPrice/1e6 + cached * cachedPrice/1e6 + out * outPrice/1e6
run_usd += cost_turn + compact_cost
run_end 输出：
  ticks / 总回合数 / 总 token / 总 USD / 每回合均价 / 每 agent 均值 /
  缓存命中率 = cached_in / in / 空闲回合占比 / 被拒绝动作数
落 metrics.json，观战面板直接读。
```

---

## 16. 不变量自检清单（实现完必须逐条过）

```
□ 世界之外零写入：所有 path 都 realpath 后校验前缀 /world/
□ 日志 append-only：任何情况下不重写历史行；崩溃后从最后一行续写
□ 一个 tick 恰好一对 tick_start/tick_end（异常中断也要补 tick_end{aborted}）
□ 每个 model_response 必有 usage；每个 action 必有 result 或 error
□ 每次 file_write 必有 artifact（否则 replay 断链）
□ 世界时间 = epoch + tick×步长（不读宿主时钟）
□ 缓存前缀逐字节稳定（有单测：两次 buildPrompt 的 P0/P1 必须相同）
□ 单回合动作 ≤3、输出 ≤8KiB、单文件 ≤256KiB、exec ≤10s
□ 预算上限三重：单回合/单 agent 日/整 run；任一触发都优雅停止
□ 杀掉进程后 run 仍可 replay 到最后一个 checkpoint
```

---

## 17. 实现顺序（对齐 MVP）

| 步骤 | 实现模块 | 验收 |
|---|---|---|
| Day 0 | config/log/sandbox + snapshot + prompt + model + policy(仅 5 条规则) + exec + 单 agent 20 回合 | 跑通、日志完整、可 replay、成本 <$0.1 |
| Day 1 | 3 agent + say/inbox + 唤醒规则 + journal + 压缩 + 冲突提交 | 300 回合无损坏、消息能唤醒、压缩生效 |
| Day 2 | checkpoint/branch + metrics + 静态 HTML viewer + 成本看板 | 分支可用、指标合理、面板能看 |

