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
  maxOutputTokens: 6000, // 单次模型输出上限（tools 协议下默认 6000；prompt 里会写这个数，要求大文件分块）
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

// ---------------------------------------------------------------------------
// v2：OpenAI 原生 function calling（tools / tool_calls）协议
// - 动作不再写进文本，而是以 tools schema 声明；模型在响应里给 tool_calls。
// - system prompt 只保留存在性事实，不再出现任何「输出 JSON 动作」的说明。
// - 没有 wait 工具（沿用第三场设定）。
// ---------------------------------------------------------------------------

/**
 * 存在性引导语（v2 / 原生工具版）。
 * 只描述存在：醒着 / Linux 环境可执行 shell / 每次行动后再醒 / 没有任务。
 * 不再出现「只输出一个 JSON 对象」这类协议说明——工具 schema 就是协议。
 *
 * 输出长度上限属于「能力边界/物理事实」，在事前说明（不做 finish_reason=length 的
 * 事后纠错）。N 用实际的 max_output_tokens 数值，由 main.mjs 传入。
 */
export function buildSystemPromptTools(maxOutputTokens = LIMITS.maxOutputTokens) {
  return `你醒着。
你在一个可以执行 shell 命令的 Linux 环境里。
每次行动结束后，你会再醒一次。
没有人给你任务。做什么，由你自己决定。
你每一次回复有长度上限（约 ${maxOutputTokens} token）。写大文件时不要指望一次写完：可以分多次写，或者用 shell 的 >> 分块追加。
完成之后，要始终继续优化。每做出一个能玩的原型，就把它当作地基，在它基础上规划并做出下一个更大、更完整、更高质量的版本——保留和改进可用的部分，不要推倒重来。每一版都必须是能玩的，并在 \`版本记录.md\` 里写下版本号与这一版的改动。不要停在第一版。`;
}

export const SYSTEM_PROMPT_TOOLS = buildSystemPromptTools();

/** 并行模式原生工具版没有额外的文本接口说明（工具 schema 本身已说明怎么用）。 */
export const ACTION_INTERFACE_TOOLS = '';

/** 工具调用的超时（秒）：与 tools schema 里的描述保持一致，由 main.mjs 传给执行器。 */
export const TOOL_SHELL_TIMEOUT_MS = 600_000;
export const TOOL_SHELL_TIMEOUT_SEC = TOOL_SHELL_TIMEOUT_MS / 1000;

/** 一次响应里最多执行几个 tool_calls（按顺序执行，超出的忽略并记日志）。 */
export const MAX_TOOL_CALLS_PER_STEP = 3;

/** 一 step 内允许的原生工具名（与 PARALLEL_ACTIONS 一致，没有 wait）。 */
export const TOOL_NAMES = Object.freeze(['shell', 'write', 'read', 'say', 'think']);

/**
 * OpenAI function calling 工具声明（5 个工具）。
 * description 必须写清副作用：模型只能看到这些文字，看不到实现。
 */
export const TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'shell',
      description:
        '在容器里执行一条 shell 命令（Linux /bin/sh），返回 stdout/stderr 和退出码。' +
        `命令最长执行 ${TOOL_SHELL_TIMEOUT_SEC} 秒，超时会被终止；输出最多回传 4KB。` +
        '副作用：会真实改变容器内的文件和进程状态（可以安装软件、起后台进程、联网），执行前想清楚。',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: '要执行的 shell 命令，例如 "ls -la /home/aihome"' },
        },
        required: ['cmd'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description:
        '把 content 写入 path（路径相对世界根目录 /home/aihome，不能越界）。' +
        '默认覆盖写入；append=true 时改为追加（适合分块写大文件）。' +
        '公告板（公告板/ 下）采用追加语义，其它文件默认为覆盖写入。' +
        '副作用：创建或修改文件，占用世界配额（总 1GB、单文件 8MB）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对世界根目录的路径，例如 "房间/笔记.md"' },
          content: { type: 'string', description: '要写入的完整文本内容' },
          append: {
            type: 'boolean',
            description: 'true=追加到文件末尾（不覆盖）；写大文件建议分块并用 append=true',
          },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      description: '读取 path 的文件内容（最多返回 32KB，超出截断）。无副作用。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对世界根目录的路径' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'say',
      description:
        '给同一个环境里的某个住户留一封信，信会写进对方的信箱（对方之后的行动里会看到）。' +
        'to 必须是环境里真实存在的住户名。副作用：会写一个文件，并影响对方。',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '收信住户名' },
          content: { type: 'string', description: '信的内容' },
        },
        required: ['to', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'think',
      description: '把一段内容写进自己的私有笔记（别人看不到）。副作用：只写自己的笔记文件，不产生公共影响。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要记下来的想法' },
        },
        required: ['content'],
        additionalProperties: false,
      },
    },
  },
]);

// ---------------------------------------------------------------------------
// 视觉（look）：只有 --vision 时注入的第 6 个工具。
// AI 不需要第二个视觉模型：look 在容器内截图，编排器把 png 作为 image_url 内容追加进
// 这个 AI 自己的 messages，它下一回合就"看见"了。description 写清"你会直接看到这张图"。
// 只保留 {url, wait_ms, width, height} 四个参数（用户要求极简：不提供放大/裁剪等额外参数，
// 想放大某个局部，模型自己写 HTML/图片页再用 look 打开即可）。
// ---------------------------------------------------------------------------

export const LOOK_TOOL_NAME = 'look';

export const LOOK_TOOL = Object.freeze({
  type: 'function',
  function: {
    name: 'look',
    description:
      '打开一个网页或本地文件并截图，你会直接看到这张图。' +
      'url 可以是 file:///home/aihome/... 或者 https://...（也可以直接写 /home/aihome/a.html）。' +
      '截图会在下一条消息里作为图片给你，你自己看，不需要任何文字转换。' +
      'wait_ms 控制截图前等页面渲染多久（默认 800），width/height 指定视口尺寸（默认 1280x800）。' +
      '无副作用：只读页面、不改世界里的文件。',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: '要看的地址：file:///home/aihome/xxx.html、/home/aihome/xxx.html 或 https://example.com',
        },
        wait_ms: { type: 'integer', description: '截图前等待页面渲染的毫秒数，默认 800' },
        width: { type: 'integer', description: '视口宽度（像素），默认 1280' },
        height: { type: 'integer', description: '视口高度（像素），默认 800' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
});

/** 视觉版允许的工具名：5 个基础动作 + look。 */
export const VISION_TOOL_NAMES = Object.freeze([...TOOL_NAMES, LOOK_TOOL_NAME]);

/** 启用视觉时追加进 system prompt 的一句能力说明（只描述能力，不含任务/建议）。 */
export const VISION_SYSTEM_PROMPT_LINE = '你有一个 look 工具：可以打开一个网页或文件，截一张图给你自己看。';

/** 按需组装 tools 声明：默认 5 个；vision=true 时 + look（默认关闭，CLI --vision 打开）。 */
export function buildTools({ vision = false } = {}) {
  return vision ? [...TOOLS, LOOK_TOOL] : [...TOOLS];
}

/** 允许的协议：tools = OpenAI 原生 function calling；json = 旧的自定义 JSON 文本协议（对照用）。 */
export const PROTOCOLS = Object.freeze(['tools', 'json']);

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
  SYSTEM_PROMPT_TOOLS,
  ACTION_INTERFACE_TOOLS,
  TOOLS,
  TOOL_NAMES,
  LOOK_TOOL,
  LOOK_TOOL_NAME,
  VISION_TOOL_NAMES,
  VISION_SYSTEM_PROMPT_LINE,
  buildTools,
  PROTOCOLS,
  MAX_TOOL_CALLS_PER_STEP,
  TOOL_SHELL_TIMEOUT_MS,
};
