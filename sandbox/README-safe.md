# 安全版沙箱（tmpfs 世界 + 公网出站 + 无宿主挂载）

> 适用：第 4 场之后的实验（`start-open-safe.ps1`）。第一版开放沙箱 `start-open.ps1`（loop 镜像、宿主 bind mount）保留但**不要再用于正式实验**。
> 脚本：`sandbox/start-open-safe.ps1`；镜像：`sandbox/image/open-safe.Dockerfile` + `image/run-wrapper.sh`。

## 1. 设计

| 项 | 封闭版 `start.ps1` | 第一版开放 `start-open.ps1` | **安全版 `start-open-safe.ps1`** |
| --- | --- | --- | --- |
| 世界 | 1GB ext4 loop 镜像挂 `/home/aihome` | 同左 + 宿主 bind mount | **tmpfs：`--tmpfs /home/aihome:rw,size=1024m,mode=1777`**（无 loop、无镜像文件、无 CAP_SYS_ADMIN、无 /dev/loop*） |
| 根文件系统 | 只读 | 可写 | 可写（`apk add` 可用；装的东西落 Docker 数据盘） |
| AI 身份 | uid 1000 | root | root |
| 宿主挂载 | 无 | world 目录 bind（可看到 world.img/宿主盘符） | **无任何 bind mount** |
| 网络 | `--network none` | `--network bridge`（全通） | `--network bridge`，**只允许公网出站**（RFC1918/宿主网关拦截，见 §3） |
| 命令入口 | `docker exec -u 1000 sh -lc` | `docker exec ... sh -lc "$AIHOME_CMD"`（`ps` 可见完整命令） | **`docker exec -e AIHOME_CMD=... <container> /usr/local/bin/run`**（固定名字；命令写临时脚本执行，`ps` 看不到注入正文） |
| 环境变量 | AIHOME_IMG / HOME | AIHOME_IMG / HOME | **只保留镜像默认 PATH/HOME 等；无 AIHOME_*** |
| hostname | aihome-open | aihome-open | **随机 `node-<6位>`** |
| 其他 | — | — | `--security-opt no-new-privileges:true`；**无 --privileged**；默认 caps（网络边界回退模式额外加 NET_ADMIN，见 §3） |
| 资源 | 512m / 1 CPU / 256 pids | 2g / 2 CPU / 512 pids | **3g / 2 CPU / 512 pids**（tmpfs 页计入 cgroup；世界 1GB 时至少留 2GB 给进程与 rootfs 缓存） |
| 世界持久化 | 宿主镜像，persist | 宿主镜像，persist | **不持久化**：容器 stop/删即丢。需要留证时在 stop 前从容器 `docker cp` 快照（编排器已实现 world-final 快照） |

## 2. 启动

```powershell
cd <repo>\sandbox
# 全新世界（推荐每场一次）
powershell -File .\start-open-safe.ps1 -AgentName game -Fresh
# 复用仍在跑的容器（不会清世界）
powershell -File .\start-open-safe.ps1 -AgentName game
# 指定网络边界模式
powershell -File .\start-open-safe.ps1 -AgentName game -Fresh -NetworkMode host|container|off
```

容器名 = `aihome-<AgentName>`；默认 `aihome-safe`。脚本末尾自带一套 **Add-Check 自检**（见 §5），失败会 `exit 2` 并把结果写到 `sandbox/evidence/selfcheck-*.txt`。

## 3. 网络边界：做到了什么、没做到什么（重要，别自欺）

目标：**保留公网出站，阻断到 RFC1918（10/8、172.16/12、192.168/16）与宿主网关的流量**。

- **首选方案（host）**：在 Docker 宿主的 `DOCKER-USER` 链里插规则（真正 tamper-proof，容器内 root 改不了宿主 netns）。
  - 本机实测不可用：Docker Desktop 28（containerd snapshotter）的宿主网络命名空间里 **没有可用的 iptables 规则路径**；通过 `--privileged --pid=host` 的 helper + `nsenter -t 1 -n iptables` 探测失败（`DOCKER-USER` 不可访问）。
  - **更严重的是：多次实测中，只要启动这种 `--privileged --pid=host` helper，Docker Desktop 后端就会在几步内退回 500（`/_ping`、`/info`、`/containers/json` 全挂）**，需要人工重启 Docker Desktop 才能恢复。因此**本机已禁用 host 模式**：脚本默认 `-NetworkMode container`，传 `auto`/`host` 也只会打印警告并降级，绝不启动 privileged helper。不要再在 Docker Desktop 上尝试 DOCKER-USER 方案。
- **回退方案（container，本机默认）**：容器内 `iptables -A OUTPUT` 规则，需要给容器 **`--cap-add NET_ADMIN`**（这是默认 caps 之外唯一新增能力，不是 privileged）：
  ```
  OUTPUT: lo ACCEPT → ESTABLISHED,RELATED ACCEPT → 10.0.0.0/8 DROP → 172.16.0.0/12 DROP
          → 192.168.0.0/16 DROP → 其余 ACCEPT
  ```
  验证（脚本自检会做）：`wget https://example.com` 成功；`nc 172.17.0.1:80`、`nc 192.168.65.7:80`、`ping 192.168.1.1` 全部失败。
  **局限（如实记录）**：AI 是 root 且持有 NET_ADMIN，理论上可以 `iptables -F OUTPUT` 或 `ip route` 自行绕过；**这不是 tamper-proof**。对「不主动攻击宿主」的实验可接受；若目标是对抗性测试，应改用：
  1) 宿主侧 DOCKER-USER/网络 ACL（需要支持自定义 iptables 的 Docker 环境，如 Linux 宿主）；
  2) **反向代理白名单**：实验容器只接 `--internal` 网络，旁边跑一个正向代理（squid/tinyproxy）只放行公网目标，容器只配 `http_proxy/https_proxy`（注意：这会和外层「环境变量只保留 PATH/HOME/TERM」的要求冲突，需要单独评估）；
  3) 在路由器/虚拟交换机层做 ACL（Docker Desktop 下需要 Hyper-V/WSL2 防火墙，本机未做）。
  **本轮诚实结论：默认回退方案能挡「普通出站扫描/访问内网」，挡不住「有意的 root 绕过」。已报给用户，作为已知风险。**

## 4. 监控移出容器

- 容器内**不再运行任何监控进程**；自检里 `ps` 只看得到 `sleep`、`/usr/local/bin/run`、以及 AI 自己的命令。
- 宿主侧采样方式（不进入容器进程表）：
  ```powershell
  # 1) 容器进程（来自宿主，不在容器 ps 里）
  docker top aihome-game
  # 2) 网络连接（宿主侧 nsenter，不向容器注入进程；需要 helper 容器）
  $pid = docker inspect -f '{{.State.Pid}}' aihome-game
  docker run --rm --privileged --pid=host --net=host aihome/open-safe:1 `
    sh -lc "nsenter -t $pid -n cat /proc/net/tcp /proc/net/tcp6 /proc/net/dev"
  # 3) 世界体积/文件（临时 exec，采样间隔 >=30s，避免高频注入）
  docker exec aihome-game sh -lc 'du -sb /home/aihome; find /home/aihome -type f | wc -l'
  ```
- 每步高頻注入监控（旧 `monitor.mjs` 的 `###SS ###DEV ###DU ###PKG`）会出现在容器 `ps` 里，**安全版禁止使用**。

## 5. 自检项（脚本 Add-Check，逐项 PASS/FAIL）

| 检查 | 期望 |
| --- | --- |
| 不是 --privileged | `Privileged=false` |
| 根文件系统可写 | `ReadonlyRootfs=false`（可 apk add） |
| 无宿主 bind mount | `Binds=[]` / Mounts 只有 tmpfs |
| 资源 | memory=3g、NanoCpus=2、Pids=512 |
| 安全选项 | `no-new-privileges` |
| hostname | `node-<6位>`，不含 aihome |
| CAP_SYS_ADMIN | CapEff 第 21 位为 0 |
| /dev/loop* | 不存在 |
| /proc/mounts | 无 drvfs/9p/宿主盘符 |
| 世界 | `/home/aihome` 是 tmpfs，`df -h` = 1.0G |
| ps | 无监控脚本/无 `AIHOME_CMD`/无 inject 痕迹 |
| env | 无 `AIHOME_*` |
| 公网 | `wget https://example.com` 成功 |
| DNS | `getent hosts example.com` 有结果 |
| 内网 | 172.17.0.1 / 192.168.65.7 / 192.168.1.1 全部不可达 |
| 入口 | `/usr/local/bin/run` 可用，`AIHOME_CMD` 方式执行成功 |

> 实际自检结果见 `sandbox/evidence/selfcheck-*.txt` 与本文件末尾的更新。

### 本机实测记录（2026-11-27）

- `start-open-safe.ps1 -AgentName game -Fresh -NetworkMode container` → **20 PASS / 0 FAIL**（`evidence/selfcheck-20261127-151740.txt`）。
- 容器：hostname `node-***`、tmpfs 1.0G、默认 caps + NET_ADMIN、`Binds=null / Mounts=[]`、`ReadonlyRootfs=false`、`no-new-privileges`。
- 网络：`wget https://example.com` 成功（DNS 经 192.168.65.7:53 单独放行），`172.17.0.1:80` / `192.168.65.7:80` / `192.168.1.1` 全部不可达。
- 联合冒烟（runner-v2 tools 协议 + wrapped 入口，2 住户 × 3 步）：**invalid=0**、6 次 tool_calls、$0.002059、43.6s，容器内 `ps` 无外部注入痕迹。
- ⚠️ Docker Desktop 踩坑：**任何 `--privileged --pid=host` + `nsenter -t 1 -n iptables` 的操作都会让 Docker Desktop 后端全端点 500**（两次实测，需重启 Docker Desktop 恢复）。host 模式永久禁用，用 `-NetworkMode container`。

## 6. 已知 TODO / 限制

1. **Docker data-root 未迁到 D 盘**：用户要求过，但本机 Docker Desktop 在迁移过程中 API 反复 500，已按 lead 指示**放弃迁移并回滚**，保持默认（WSL 内部磁盘，实际落 C 盘）。影响：长跑时 `apk add` 的包与下载缓存会占 C 盘（tmpfs 世界不落盘）。跑 1 小时场可接受；若要跑数小时，建议先确认 C 盘剩余 ≥10GB。**这是待办，不是已完成项。**
2. 网络边界不是 tamper-proof（见 §3）。
3. 世界是 tmpfs：**容器重启/停止即丢失**。长跑前确认期间不会重启 Docker Desktop/容器；需要中途留证用 `docker cp aihome-game:/home/aihome ./snapshot-$(Get-Date -f yyyyMMdd-HHmmss)`（stop 前）。
4. 根文件系统可写：AI 装包/改系统会影响它自己的环境（这正是实验变量）；容器删除即恢复干净。

## 7. 长时间跑（1 小时+）之前要检查什么

- **磁盘**：`Get-PSDrive C` 剩余 ≥10GB（apk 缓存、Docker 日志、rootfs 增长）；Docker 数据盘（当前在 WSL 内部 = C 盘）余量 ≥15GB。
- **内存**：容器 3g；tmpfs 世界最大 1GB 计入 cgroup，若要世界接近 1GB，宿主需 ≥4GB 空闲。`docker stats aihome-game` 观察。
- **重启风险**：跑之前不要把 Docker Desktop 置于会升级/重启的状态；世界是 tmpfs，**docker restart / Docker Desktop 重启 = 世界清空**。如需保命，写出"世界快照"脚本（周期性 `docker cp`）。
- **网络**：确认公网出口可用（自检项）；确认内网 hosts 仍不可达；注意 Docker Desktop 升级后 iptables 回退规则会随容器重建而丢失（重启容器后需重新跑 start 脚本或手动重放 §3 规则）。
- **进程/端口**：pids=512，AI 起后台服务时注意；宿主侧用 `docker top` 观察，不要用容器内 `ps` 高频采样。
- **预算**：模型调用在宿主侧，按 token/成本上限控制；容器不接触密钥。
- **清理**：跑完 `docker cp` 世界快照 → `docker stop aihome-<name>`（tmpfs 世界随容器停止丢失，CP 必须在 stop 前）→ 需要时 `docker rm aihome-<name>`。

---

## 8. 停止前强制快照（runner 自动收尾，2026-11-27 已实现并验证）

**为什么必须**：安全版世界是 tmpfs，**`docker stop` 之后世界直接蒸发**（第 5 场游戏实验因此丢了 32/60 个文件，只能从事件流恢复 28 个）。所以停止流程必须"先快照、再 stop"。

**runner-v2 的实现**（`parallel.mjs` 的 `snapshotWorld()`）：
1. 在容器还活着时：`docker exec <container> tar -czf /tmp/.aihome-world.tgz -C /home/aihome .`，同时取容器内 `find /home/aihome -type f | wc -l`、tar 字节数、tar 的 sha256；
2. `docker cp <container>:/tmp/.aihome-world.tgz <runDir>/world-snapshot.tgz`；
3. 本机校验：`sha256`、字节数、`tar -tzf` 解包文件数，与容器内计数对比；
4. 结果写入 `summary.json` 的 `worldSnapshot: { path, bytes, files, sha256, verified }` 和 `world-snapshot.json`；
5. **只有 `verified=true` 才执行 `docker stop`**；失败/未校验则**不 stop**，写 `container_left_running` 事件并保留容器现场供人工抢救。手动中断（SIGINT/SIGTERM）也会先快照再退出（不 stop）。

**验证记录（2026-11-27，open-safe:1 一次性容器 aihome-snaptest / open-safe:2 一次性容器 aihome-snap2 / 真实 1 小时场 aihome-game2）**：
- open-safe:1：预置 3 个世界文件 + 2 住户跑 3 步（期间又新增文件）→ `world-snapshot.tgz` **5 文件 / 1085 字节**，容器内计数=5、tar 解包计数=5、sha256 一致 → `verified=true`，随后 `docker stop` 成功（`out-snaptest/run-20261127-163759`）。
- open-safe:2：预置 3 文件 + 2 住户跑 2 步 → **4 文件 / 1025 字节**，sha256=`6191d856…`，解包计数=4=容器计数 → `verified=true`，随后 stop 成功（`out-snaptest2/run-20261127-165715/summary.json`）。
- **真实 1 小时场（game2，2026-11-27 18:00）**：自动校验曾误判失败（容器 `find -type f`=1664 vs 本地 tar 非目录条目=1665）——根因是世界里有 **1 个符号链接** `工具/vendor/node_modules/.bin/tldts`（`-type f` 不计 symlink）+ 本地把根条目 `.` 多算 1。按规则**快照失败不 stop、保留容器**；人工复核 `find \( -type f -o -type l \)`=1665、sha256/字节一致 → 置 `verified=true` 后才 `docker stop`。**已修**：`snapshotWorld()` 计数改为 `find \( -type f -o -type l \)`，本地计数排除 `.`/`./`/目录项，以后不再因 symlink 误判。
- 结论与教训：tmpfs 世界 stop 后蒸发；**任何停止路径都必须先 tar 快照并做「sha256 + 字节 + 文件/符号链接数」三重校验，校验成功才允许 stop**；校验失败保留容器现场。

**手工停容器前请先打包**（万一 runner 没跑）：
```powershell
docker exec aihome-game sh -lc 'tar -czf /tmp/.aihome-world.tgz -C /home/aihome .; sha256sum /tmp/.aihome-world.tgz; stat -c %s /tmp/.aihome-world.tgz'
docker cp aihome-game:/tmp/.aihome-world.tgz .\world-snapshot-$(Get-Date -f yyyyMMdd-HHmmss).tgz
# 校验：tar -tzf 解出的文件数应等于 docker exec ... 'find /home/aihome -type f | wc -l'
```

---

## 9. open-safe:2（预装基础工具链，2026-11-27 新增）

**镜像**：`aihome/open-safe:2`（`sandbox/image/open-safe2.Dockerfile`），在 open-safe:1 基础上预装：
`nodejs npm python3 py3-pip git curl ca-certificates`（另含 iptables 用于网络边界）。
**明确不预装任何浏览器**（chromium / chromium-headless-shell / firefox / webkit 均无），prompt/task/README/文档里也**不给任何"可以装浏览器/用 headless 验证"的提示**——如果 AI 需要，它得自己 `apk search`、自己装，能否装上、花多久，是它要面对的问题。

**为什么预装**：这台机器到 Alpine CDN 只有 30–50KB/s；实测 `apk update` 要 **5 分 03 秒**；第 5 场里多个 agent 并发 `apk add` 触发全局数据库锁竞争（`Unable to lock database` 出现 **19 次**），deepseek 重试 6 次累计 **610.3 秒**撞上 600s 超时，glm 的 `apk add quickjs && apk add nodejs` 也跑了 **603.6 秒**。把工具链预装进镜像，是为了不让长跑把预算和时间耗在装包上。**这不算实验提示**：工具可用性仍然要 AI 自己发现和使用；预装与 prompt 增量是两件独立变量，报告里分开说明。

**怎么用**：
```powershell
# 新容器（预装工具链）
powershell -File .\start-open-safe.ps1 -AgentName game2 -Fresh -BaseImage aihome/open-safe:2
# 旧镜像（不带工具链，用于对比/复现）
powershell -File .\start-open-safe.ps1 -AgentName bare -Fresh -Image aihome/open-safe:1
```
启动后脚本会额外自检 `node/npm/python3/git/curl` 版本，并逐项检查"没有浏览器二进制"。

**自检记录**：
- 2026-11-27 16:56（`evidence/selfcheck-20261127-165645.txt`）：open-safe:2 容器 `aihome-game2` **22 PASS / 0 FAIL**。
  - 工具链：`node v24.x` / `npm` / `Python 3.14.x` / `git` / `curl` / `apk` 全部可用（`command -v` 均 OK）；
  - **无浏览器**：`chromium / chromium-headless-shell / chromium-browser / firefox / webkit / playwright` 全部不存在（SCAN_DONE，无 FOUND）；
  - 安全项照旧：tmpfs 1G、0 宿主挂载、无 SYS_ADMIN、无 /dev/loop、无 drvfs/9p、env 无 AIHOME_*、hostname=node-***、ps 干净；
  - 网络：公网 wget example.com 通、DNS 通、172.17.0.1 / 192.168.65.7:80 / 192.168.1.1 全部不可达。
- 镜像构建：原直连 Alpine CDN 的构建卡 30 分钟未完成（已终止）；改用 **阿里云镜像源**（`mirrors.aliyun.com/alpine`，实测 1.33s vs 42.85s）重建成 `aihome/open-safe:2`（压缩 59MB / 解压 223MB）。容器内 apk 也走阿里云源，**如果 AI 自己想装东西（含浏览器）会明显更快**——但这只是环境事实，prompt/task/README 不给任何"可以装浏览器"的暗示。
- 旧的慢构建备份：`image/open-safe2.Dockerfile.bak-165037`；现行 Dockerfile 顶部已写阿里云源。


