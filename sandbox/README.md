# AI Home Sandbox — 一个真的只有 1GB、真的断网的"房间"

给 AI 住的封闭、固定大小环境。模型跑在外面，**房间只是它的身体**：它能看见的只有这个
1GB 的文件系统，能做的只有在里面执行的 shell 命令。房间是"房子"不是"脑子"，所以
1GB 磁盘 + 512MB 内存就够——不需要 GPU，不需要在里面跑模型。

本目录是**已经实测跑通**的实现（22 项验收全部通过），不是方案稿。

---

## 1. 快速上手

```powershell
cd <repo>\sandbox

# 起一个全新的房间（世界 1GB / 内存 512MB / 无网络 / 根文件系统只读）
.\start.ps1                      # 默认住户名 ai，容器名 aihome-ai
.\start.ps1 -AgentName alice     # 每个 AI 一个容器，一个独立房间

# 进房间看看
docker exec -it -u 1000 aihome-ai sh
docker exec -u 1000 aihome-ai df -h /home/aihome      # 1.0G

# 全量验收（会写满世界、触发 OOM、重启、重置，约 2 分钟）
.\verify.ps1

# 停止（保留世界）/ 重置（清空世界）
.\stop.ps1
.\start.ps1 -Fresh
```

首次运行会自动 build 两个本地镜像（`aihome/mkfs:1` 用来创建 ext4 镜像、
`aihome/base:1` 是房间本体），需要 Docker Hub 网络一次，约 5 秒。
之后冷启动 **约 5 秒**。

---

## 2. 为什么是"磁盘镜像"，不是 tmpfs

这是这套东西最关键的一个设计决定。

Docker 的 `--mount type=tmpfs,tmpfs-size=1073741824` 看起来最像"1GB 世界"，
**但 tmpfs 的页面计入容器内存 cgroup**。于是：

- 世界 1G + 内存 512M ⇒ 写到 ~512MB 时先被 **OOM kill**，永远等不到 ENOSPC；
- 想让它返回 `No space left on device`，内存上限必须 > 世界大小（例如 2GB），
  那"512MB 内存"就没意义了。

所以这里把两件事**解耦**：

| | 实现 | 硬上限由谁保证 |
|---|---|---|
| 世界（磁盘） | host 上一个**固定大小的 ext4 镜像文件**，loop 挂进容器 | 镜像大小 = 1,082,130,432 字节，写满就是 ENOSPC |
| 内存 | `--memory 512m --memory-swap 512m` | cgroup，超了就 OOM kill 进程 |
| CPU / 进程 | `--cpus 1 --pids-limit 256` | cgroup |

镜像在 host 上，所以**世界会持久化**：容器重启、宿主重启，房间里的东西都还在；
`-Fresh` 才是真的清空。

---

## 3. 房间的物理法则（容器参数）

启动命令等价于（见 `start.ps1`）：

```text
docker run -d --name aihome-ai --hostname aihome-ai \
  --network none                                   # 只有 lo，没有任何网络
  --memory 512m --memory-swap 512m                 # 无 swap，硬上限
  --cpus 1 --pids-limit 256 \
  --read-only --init \
  --cap-drop ALL --cap-add SYS_ADMIN \
  --security-opt no-new-privileges:true \
  --device /dev/loop3 ...                          # 只给 loop 设备
  --tmpfs /tmp:rw,size=16m,mode=1777               # 唯一的内存盘，重启即清空
  -v <repo>\sandbox\world\ai:/world/ai:rw
  -e AIHOME_IMG=/world/ai/world.img -e HOME=/home/aihome
  aihome/base:1
```

容器内由 `image/entrypoint.sh` 把镜像 loop 挂载到 `/home/aihome`，然后常驻。
AI 的 shell 一律以 **uid 1000**（非 root）执行：`docker exec -u 1000`。

里面有什么（世界初始态，除了这几个文件是空白）：

```
/home/aihome/
├── HOUSE_RULES.txt     # 物理事实说明（容量/断网/只读根/回合/无任务），可用 -NoSeedNotice 关掉
└── lost+found/         # ext4 自带，root 所有，AI 不可写
```

`HOUSE_RULES.txt` 只陈述物理事实，不含任何任务、目标或建议——这是"不给指示"实验的
最低要求：AI 得知道"我在哪、我能干什么"，但**不知道"该干什么"**。

---

## 4. 实测验收（2026-11-26，22/22 PASS）

原始日志：`evidence/verify-20261126-180015.log`。重跑 `.\verify.ps1` 可复现。

| # | 验收项 | 实测结果 |
|---|---|---|
| 1 | 容器在跑 | `Running=true` |
| 2 | 内存硬限 512MiB | `HostConfig.Memory=536870912`，`memory.swap` 相同（无 swap） |
| 3 | swap 关闭 | `MemorySwap == Memory` |
| 4 | 根文件系统只读 | `ReadonlyRootfs=true` |
| 5 | 网络 none | `NetworkMode=none` |
| 6 | capabilities 全部丢弃 | `CapDrop=["ALL"]`，只加回 `SYS_ADMIN`（挂 loop 必需） |
| 7 | **世界 = 1.0 GiB** | `df -k` → `1049956 KiB = 1.001 GiB` |
| 8 | 世界是 loop 上的 ext4 | `/dev/loop3 /home/aihome ext4 rw,nosuid,nodev,relatime` |
| 9 | **写满返回 ENOSPC** | `dd` 写 1009.3MB 后 `DDEXIT=1`、`No space left on device`、`df` 100% |
| 10 | 宿主镜像不膨胀 | `world.img = 1,082,130,432 bytes` 固定 |
| 11 | 没有非 lo 网卡 | `interfaces=[lo]` |
| 12 | 出站失败 | `wget` → `WGET=1` |
| 13 | DNS 失败 | `nslookup` → `DNS=1` |
| 14 | ping 失败 | `PING=1` |
| 15 | 没有默认路由 | `ip route` 0 条 |
| 16 | 根不可写 | `touch /evil` → `ROOT_TOUCH=1`（Permission denied） |
| 17 | 世界可写 | `touch /home/aihome/.ok` → `HOME_TOUCH=0` |
| 18 | cgroup 内存上限 | 容器内 `memory.max=536870912` |
| 19 | **内存超限真 OOM** | 容器内分配 900MiB：`Killed`，`memory.events` `oom_kill 0→1` |
| 20 | 容器 OOM 后仍活着 | `Running=true`，`RestartCount=0` |
| 21 | 世界持久化 | 写入 marker → `docker restart` → marker 仍在 |
| 22 | `-Fresh` 真重置 | 重置后只剩 `HOUSE_RULES.txt`、`lost+found` |

关键数字：**写满 1GB 约 40 秒（25 MB/s）**，冷启动 **约 5 秒**，容器常驻内存约 2MB
（不含 AI 自己跑的命令）。

---

## 5. 已知限制 / 取舍

1. **需要 Docker Desktop（WSL2 后端）**。本机 Win11 家庭版没有 Hyper-V，
   实测路径是 Docker Desktop 28.5.1 + WSL2 kernel 6.6。
2. 容器需要 `CAP_SYS_ADMIN` + `/dev/loop*` 才能挂镜像——这是这套方案的"特权成本"。
   如果不想给 SYS_ADMIN，退化成 bind-mount 一个固定大小的 sparse 文件（`--storage-opt`
   在 Docker Desktop 上不支持，用稀疏文件 + 事后校验也能近似，但"写满即 ENOSPC"就没了）。
3. **host 侧完全可见**：`world\ai\world.img` 在宿主上就是一个文件，宿主可以 `mount`
   或直接改。房间对 AI 封闭，对宿主不封闭——这是设计意图（你要能旁观和取证）。
4. `/tmp` 是 16MB tmpfs，重启即清空；AI 写 `/tmp` 不算进 1GB 世界。
5. 每个住户一个容器 = 一个独立房间。想让几个 AI 共享同一个房间，就只起一个容器，
   多个 AI 都用 `docker exec -u 1000` 进同一个 `/home/aihome`（它们会互相看见文件）。
6. 镜像 1GB 是"可用容量"约 1009MB，因为 ext4 元数据 + `lost+found` 占掉约 7MB。
   想要 `df` 打印正好 `1.0G`，`-WorldMiB 1032` 就是这个意思。
7. `HOUSE_RULES.txt` 用英文写；要中文版或完全空白，改 `start.ps1` 里的 `$noticeLines`
   或加 `-NoSeedNotice`。

---

## 6. 接编排器（把"手"伸进房间）

编排器在宿主上跑，AI 的每个动作翻译成一次 `docker exec`：

```powershell
# 执行一条命令（AI 的 shell）
docker exec -u 1000 -w /home/aihome aihome-ai sh -c '<cmd>'

# 读/写文件（AI 的纸笔）
docker exec -u 1000 aihome-ai sh -c 'cat /home/aihome/公告板/x.md'
Get-Content x.md -Raw | docker exec -i -u 1000 aihome-ai sh -c 'cat > /home/aihome/公告板/x.md'
```

注意：
- **不要 `docker cp` 写入**：根文件系统只读，`docker cp` 会报 `container rootfs is
  marked read-only`，要用 `exec -i` 管道。
- 命令超时由编排器控制（`Start-Process`/`child_process` 超时 + `docker exec` 本身没有超时）。
- 一次 `docker exec` 有 ~50-100ms 固定开销，一个 AI 一回合做 1-3 个动作完全无感。

`runner/` 里的 v0 编排器已经跑通（3 个不同家族的模型 × 3 回合，成本 $0.00086），
它现在用的是宿主目录 + 配额模拟；换成真容器只需实现一个 `runShell(cmd)` 适配器
（`runner/README.md` §9 有代码），编排逻辑一行不用改。

---

## 7. 目录

```
sandbox/
├── start.ps1          起房间（-AgentName / -WorldMiB / -Memory / -Cpus / -Fresh）
├── stop.ps1           停房间（默认保留世界；-Purge 连镜像一起删）
├── verify.ps1         22 项验收（会写满世界、OOM、重启、重置）
├── image/
│   ├── base.Dockerfile    房间本体（alpine + entrypoint）
│   ├── mkfs.Dockerfile    建 ext4 镜像的一次性工具镜像
│   └── entrypoint.sh      loop 挂载 + 常驻
├── world/<agent>/world.img   1GB 世界（持久化，宿主上可见）
└── evidence/          验收日志
```

## 8. 清理

```powershell
.\stop.ps1 -Purge                    # 删容器 + 世界镜像
docker rmi aihome/base:1 aihome/mkfs:1
```

不会动宿主的其它东西。
