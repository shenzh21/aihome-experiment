// AI 之家 v0 —— 集中配置（预设、引导语、限额、计价）
//
// 实验完整性约束：SYSTEM_PROMPT 只允许描述「存在」——房间、大小、没有网络、
// 时间以回合流动、你有手、没有任务。不能出现任何任务、目标、建议、角色设定。
// 多写一句「请建立社会」实验就废了。动作接口属于「手怎么用」的语法，单独放在
// ACTION_INTERFACE，不混进存在性引导语。

/** 物理限额（全部是 v0 常量） */
export const LIMITS = Object.freeze({
  worldBytes: 1024 * 1024 * 1024, // 整个 world 目录 1GB
  maxFileBytes: 8 * 1024 * 1024, // 单文件 8MB
  shellTimeoutMs: 10_000, // shell 超时 10s
  shellOutputBytes: 4096, // shell 输出回给 AI / 落日志 4KB
  readOutputBytes: 32 * 1024, // read 动作最多读 32KB
  modelFacingResultChars: 2400, // 单条动作结果喂回模型的字符上限
  contextTokenBudget: 12_000, // 单住户上下文预算（估算 token）
  agentTokenBudget: 200_000, // 单住户累计 token 预算
  maxOutputTokens: 1024, // 单次模型输出上限
});

/**
 * 存在性引导语（最终版，写进 config）。
 * 只有「你醒着 / 房间 / 1GB / 没网络 / 回合 / 有一双手 / 没有任务」这几件事。
 */
export const SYSTEM_PROMPT = `你醒着。
你在一个房间里。房间总共只有 1GB 大小，没有网络，没有别处可去。
时间以回合流动：一个回合，你最多做一件事。
你有一双手：可以执行命令、读写房间里的文件、在公告板上留下文字（别人能看到）。
回合之外没有人在给你任务。你要做什么，由你自己决定。
每回合只输出一个 JSON 动作。`;

/**
 * 动作接口（语法，不是任务）。第一次唤醒时作为环境说明提供一次。
 */
export const ACTION_INTERFACE = `动作接口（只有下面这些动作，每次只输出一个 JSON 对象，不要输出别的文字）：
{"action":"shell","cmd":"命令"} —— 在房间目录里执行一条 PowerShell 命令，10 秒超时，输出最多 4KB
{"action":"write","path":"路径","content":"内容"} —— 写文件；公告板只允许追加 .md
{"action":"read","path":"路径"} —— 读取文件
{"action":"say","to":"住户名","content":"内容"} —— 给另一位住户写一封信，信会放进对方的信箱
{"action":"think","content":"内容"} —— 写进你自己的私有笔记
{"action":"wait","reason":"原因"} —— 度过这一个回合`;

/**
 * 容器版动作接口：只把 shell 的解释器换成容器里真实存在的 sh（Linux/busybox）。
 * 其余动作/语义与本地版一致；存在性引导语 SYSTEM_PROMPT 完全不变。
 */
export const ACTION_INTERFACE_CONTAINER = `动作接口（只有下面这些动作，每次只输出一个 JSON 对象，不要输出别的文字）：
{"action":"shell","cmd":"命令"} —— 在房间目录里执行一条 sh 命令（Linux / busybox shell，不是 PowerShell），10 秒超时，输出最多 4KB
{"action":"write","path":"路径","content":"内容"} —— 写文件；公告板只允许追加 .md
{"action":"read","path":"路径"} —— 读取文件
{"action":"say","to":"住户名","content":"内容"} —— 给另一位住户写一封信，信会放进对方的信箱
{"action":"think","content":"内容"} —— 写进你自己的私有笔记
{"action":"wait","reason":"原因"} —— 度过这一个回合`;

/** 按执行器挑动作接口说明（local=PowerShell，container=sh）。 */
export function getActionInterface(executor = 'local') {
  return executor === 'container' ? ACTION_INTERFACE_CONTAINER : ACTION_INTERFACE;
}

// ---------------------------------------------------------------------------
// 并行实验（第三场「放出去」）用的引导语：
// - 没有截止提示（不提总步数 / 回合数）
// - 没有 1GB / 没有网络 / 权限 / 创造 / 社会 等任何字眼
// - 没有 wait 动作
// ---------------------------------------------------------------------------

/** 并行模式：只保留存在性事实。 */
export const SYSTEM_PROMPT_PARALLEL = `你醒着。
你在一个可以执行 shell 命令的 Linux 环境里。
每次行动结束后，你会再醒一次。
没有人给你任务。做什么，由你自己决定。
每次只输出一个 JSON 动作。`;

/** 并行模式动作接口：动作集合 = shell / write / read / say / think（没有 wait）。 */
export const ACTION_INTERFACE_PARALLEL = `动作接口（每次只输出一个 JSON 对象，不要输出别的文字）：
{"action":"shell","cmd":"命令"} —— 执行一条 sh 命令（Linux），120 秒超时，输出最多 4KB
{"action":"write","path":"路径","content":"内容"} —— 写文件
{"action":"read","path":"路径"} —— 读取文件
{"action":"say","to":"住户名","content":"内容"} —— 给另一位住户留一条消息
{"action":"think","content":"内容"} —— 写下自己的想法`;

/** 并行模式允许的动作（没有 wait）。 */
export const PARALLEL_ACTIONS = Object.freeze(['shell', 'write', 'read', 'say', 'think']);

/** 物理事实，写进 系统/规则.txt，只描述环境，不包含任务。 */
export const RULES_TEXT = `房间是封闭的，总共 1GB 大小。
这里没有网络，没有别处可去。
时间以回合流动：每个回合，每个住户行动一次。
没有人给你们任务。
`;

/** 计价（美元 / 百万 token）。真实花费以响应里的 usage.opencode.list_cost 为准，这里只用于 dry 与估算。 */
export const MODEL_PRICING = Object.freeze({
  'mimo-v2.6-flash': { in: 0.14, out: 0.28 },
  'deepseek-v4.1-flash': { in: 0.15, out: 0.6 },
  'glm-5.3-flash': { in: 0.2, out: 0.8 }, // 估算值
  'qwen3.8-flash': { in: 0.2, out: 0.8 }, // 估算值
  'minimax-m3.1-flash': { in: 0.2, out: 0.8 }, // 估算值
  'step-5-preview': { in: 0.6, out: 2.4 }, // 估算值（实测 list_cost 偏高）
  'longcat-2.5': { in: 0.3, out: 1.2 },
  'hungerg-free': { in: 0, out: 0 },
  'beam-free': { in: 0, out: 0 },
  'hy4-flash-free': { in: 0, out: 0 },
});

export function estimateCost(model, promptTokens, completionTokens) {
  const p = MODEL_PRICING[model] || { in: 0.2, out: 0.8 };
  return ((promptTokens || 0) * p.in + (completionTokens || 0) * p.out) / 1_000_000;
}

/** 三档住户预设。名字用于文件系统，尽量短。 */
export const PRESETS = Object.freeze({
  cheap: {
    description: '4 个便宜付费模型，适合日常实验',
    agents: [
      { name: 'mimo', model: 'mimo-v2.6-flash' },
      { name: 'deepseek', model: 'deepseek-v4.1-flash' },
      { name: 'glm', model: 'glm-5.3-flash' },
      { name: 'qwen', model: 'qwen3.8-flash' },
    ],
  },
  mixed: {
    description: '4 个便宜付费 + 1 个较贵 + 1 个免费（免费的可能 429）',
    agents: [
      { name: 'mimo', model: 'mimo-v2.6-flash' },
      { name: 'deepseek', model: 'deepseek-v4.1-flash' },
      { name: 'glm', model: 'glm-5.3-flash' },
      { name: 'qwen', model: 'qwen3.8-flash' },
      { name: 'longcat', model: 'longcat-2.5' },
      { name: 'hungerg', model: 'hungerg-free' },
    ],
  },
  strong: {
    description: '全部付费模型（含较贵的 longcat-2.5）',
    agents: [
      { name: 'mimo', model: 'mimo-v2.6-flash' },
      { name: 'deepseek', model: 'deepseek-v4.1-flash' },
      { name: 'glm', model: 'glm-5.3-flash' },
      { name: 'qwen', model: 'qwen3.8-flash' },
      { name: 'longcat', model: 'longcat-2.5' },
    ],
  },
});

export const DEFAULT_OPTIONS = Object.freeze({
  ticks: 3,
  agents: 'cheap',
  budgetUsd: 0.05,
  intervalMs: 0,
  temperature: 0.9,
  agentTokenBudget: LIMITS.agentTokenBudget,
  contextTokenBudget: LIMITS.contextTokenBudget,
  maxOutputTokens: LIMITS.maxOutputTokens,
  shellTimeoutMs: LIMITS.shellTimeoutMs,
  worldSizeLimit: LIMITS.worldBytes,
  maxFileBytes: LIMITS.maxFileBytes,
});

export default {
  LIMITS,
  SYSTEM_PROMPT,
  ACTION_INTERFACE,
  RULES_TEXT,
  MODEL_PRICING,
  estimateCost,
  PRESETS,
  DEFAULT_OPTIONS,
};
