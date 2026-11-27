# AI 之家 · Schema 说明

四个 schema 文件与主文档章节的对应关系：

| 文件 | 内容 | 主文档章节 | 谁写 | 谁读 |
|---|---|---|---|---|
| `config.schema.json` | 一次 run 的全部可调参数与默认值 | §2、§4、§5、§9、附录 A | 实验设计者 | 编排器启动 |
| `world_snapshot.schema.json` | 每回合喂给模型的「感官数据」（结构化） | §3 | 编排器 | prompt renderer、日志 |
| `action.schema.json` | 模型返回的动作信封（7 种工具） | §4 | 模型 | 编排器解析/校验 |
| `event.schema.json` | JSONL 事件日志的一行 | §8.1 | 编排器 | replay、面板、指标 |

## 数据流

```
config.json ──→ 编排器
                  │
世界文件系统 ──→ buildSnapshot() ──→ world_snapshot（校验后渲染成 prompt）
                  │                        │
                  │                        ↓
                  │                    model ──→ action（校验、执行）
                  │                        │
                  └──→ 每一步 emit ──→ event（一行 JSONL）──→ replay / viewer / metrics
```

## 约定

1. **默认值只在 `config.schema.json` 里定义**；代码不得另设隐式默认值，否则回放不可复现。
2. `world_snapshot` 是**结构化**对象；实际 prompt 是它的固定模板渲染（见主文档 §3.4）。
   渲染器必须保证：同一快照 → 同一文本（缓存前缀稳定性）。
3. `action` 的 7 种工具与 `config.safety.allowed_tools` 一致；新增工具必须同时改三处：
   `action.schema.json`、`config.schema.json` 的 enum、主文档 §4.1。
4. `event` 的 `type` 是封闭枚举；新增类型需同时更新主文档 §8.1 表。
   `action` / `result` / `usage` 为可选出字段，但 `model_response` 必须带 `usage`，
   `action` 必须带 `fingerprint`，`file_write` 必须带 `artifact`（内容寻址，回放依赖它）。
5. 所有时间：`tick` 与 `world_time` 用于世界与回放；`wall_ts` 只用于性能/成本分析。
6. 校验工具：任何支持 draft-07 的库（ajv / jsonschema）均可；示例文件在 `examples/`，
   可直接当单元测试夹具。

## 示例文件

| 文件 | 说明 |
|---|---|
| `examples/config.example.json` | 默认三住客、便宜档预算的完整 run 配置，可直接复制修改 |
| `examples/turn-snapshot.example.json` | tick 120、ai-01 的一次真实形状快照 |
| `examples/action.example.json` | 3 个动作 + sleep 的合法信封 |
| `examples/events.example.jsonl` | 从唤醒到 tick_end 的完整事件片段，含一次边界拒绝与一次预算计量 |
