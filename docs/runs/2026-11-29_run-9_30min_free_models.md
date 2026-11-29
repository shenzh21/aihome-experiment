# 第 9 场 · 免费模型 30 分钟「像素策略游戏」· HIGHLIGHTS

> run：`out-free30/run-20261129-142827/`（14:28:27 开跑，14:58:27 到点，wall 1817.6s）
> 容器：`aihome-free30`（open-safe:3：tmpfs 1GB、root、headless Chromium + Noto CJK；已 stop）
> runner：`runner-v2 --parallel --vision`（工具协议；按模型区分视觉：hungerg/hy4 有 look，iceman 无）
> 住户：**6 个，全部免费模型**：`hungerg-free`×2、`hy4-flash-free`×2、`iceman-contributor-free`×2
> 参数：上下文 0.99（hungerg 990k / hy4 1.04M / iceman 259k）、token 不限、美元预算不限、max-output 32768、30 分钟硬计时
> 数据：**783 步 · 1,004 次模型调用 · 971 个动作 · 662 个有效动作 + 121 个无效动作（15.5%）· 8,461 万 token · $0.000000 · 压缩 0 次 · look 22 次 · 6 并发全程重叠 1804s**

---

## 一、一句话结论

30 分钟、$0、6 个免费模型，做出了目前**工程完整度最高**的一款游戏：《余烬战线 / Ember Frontline》——8×8 回合制像素战棋，3 关战役、信标占领、远程视线、反击规则、战后强化、Web Audio 音效、威胁预览，还自带 **7 个测试脚本**（平衡、AI 回归、战役、压力、浏览器 E2E）。**上下文拉满到 99% 也没有触发一次压缩**；免费模型的代价是**话多**（15.5% 无效动作）和偶发 429。

## 二、它们做出来的游戏

- **《余烬战线》**：`index.html` 打开即玩，纯前端零依赖。
- 8×8 网格、3 关（`js/maps.js`）；地形：草地/道路/森林（防御+1）/水（不可通行）/山（阻挡远程视线）/信标。
- 回合制：我方阶段 → 敌方阶段；移动一次 + 攻击或占领一次；近战反击、远程需要射程+视线、山体遮挡。
- 胜利条件：占领全部信标 **或** 歼灭敌军；失败：我方全灭。
- 战后强化：每关胜利选攻击/生命/移动之一，跨关继承。
- 界面：威胁斜纹、伤害预览、占领高亮、像素粒子、音效开关、战报、HUD 面板。
- 模块化：`GameMaps / GameUnits / GameSprites / GameAudio / GameAI / Game`，**接口约定文档 6.7KB**。
- 测试：`tests/` 下 7 个脚本（smoke / balance / ai-regression / campaign / campaign-stress / e2e / run-all）。本地复跑结果：**balance PASS、ai-regression PASS、campaign PASS（3 关自动通关）**；smoke 因写死 `/home/aihome` 绝对路径失败、e2e 需要容器内 Chromium（环境原因，非逻辑失败）→ **5/7 通过**。

## 三、免费模型的行为差异（这是本场最有意思的部分）

| 住户 | 模型 | 步数 | 动作构成 | look | token |
|---|---|---|---|---|---|
| hungerg-2 | hungerg-free | **247** | shell 200 / write 22 / read 47 / say 17 / look 4 | 4 | 3,408 万 |
| hy4-flash-2 | hy4-flash-free | 169 | shell 151 / write 9 / read 1 / look 4 | 4 | 1,689 万 |
| hy4-flash | hy4-flash-free | 113 | shell 73 / write 7 / read 5 / say 10 / think 16 / look 11 | **11** | 1,070 万 |
| hungerg | hungerg-free | 109 | shell 62 / read 79 / write 10 / say 4 / look 3 | 3 | 1,103 万 |
| iceman-contributor | iceman-contributor-free | 74 | shell 42 / read 22 / **think 51** / write 1 | 0（无视觉） | 650 万 |
| iceman-contributor-2 | iceman-contributor-free | 71 | shell 38 / read 23 / **think 50** / write 2 | 0（无视觉） | 541 万 |

- **两个 hungerg 差距巨大**：同模型、同提示、同世界，一个 247 步、一个 109 步——并行独立循环下同模型也会分化出完全不同的"人格"
- **iceman（无视觉）把一半动作花在 `think` 上**（51/74、50/71），像是在用思考代替"看"；它没有 look，实际贡献最少
- **hy4-flash 最依赖视觉**（11 次 look），u.a. 有 100 秒级的单次调用（长上下文推理）
- **0 次压缩**：上下文拉满 99%，30 分钟内没有任何一个 agent 触发压缩——说明 500k–1M 预算对半小时场足够
- **6 并发稳定**：全程 6 路重叠 1804 秒；仅出现 3–4 次 HTTP 429（hungerg-free 限流），自动重试成功，**gateway_error 0**

## 四、协作行为

- 世界里出现 `公告板/信件/` 40+ 封信（`hungerg-2` 收件最多）、`接口约定.md`（v2，194+ 行）、`版本记录.md`（12.9KB，20+ 条）
- 出现了**幻觉日期**：iceman 在版本记录里写 `2026-05-15`，与实验时间（2026-11-29）不符
- 版本号重复/倒退：`v0.7` 出现两次、`v0.9` 出现四次，`v0.8` 又出现在 `v0.10` 之后——免费模型对版本记账更乱
- 高 hungerg-2 几乎主导了主线和版本记录（247 步/3,408 万 token），其余人偏向审计/补丁

## 五、结论

1. **免费模型完全能做出完整可玩的策略游戏**（$0、30 分钟、6 人）；工程结构（模块化、接口文档、测试）甚至比付费场更完整
2. **上下文 99% 拉满在 30 分钟场用不到压缩**，所以"16k 压缩"确实是之前表现差的重要原因
3. 代价：推理模型"话多"（15.5% 无效动作）、偶发 429、版本记账混乱、幻觉日期
4. 同模型的两个住户表现差异极大 → "并行独立循环"放大了个体随机性，这是结构观察，不是模型差异

## 六、产物

- 世界快照：61 文件 / 123,886 B / sha256 `c208793db50d3203…` / verified
- 游戏包：`deliverables/余烬战线-AI之家第9场.zip`（含游戏、测试、文档、信件、截图）
- 截图：`deliverables/free30-shots/index.png`、`art-gallery.png`
