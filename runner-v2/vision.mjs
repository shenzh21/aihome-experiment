// vision.mjs —— 多模态（截图 → image_url）纯工具函数
//
// 为什么单独一个文件：这条链路上有三处都要用同一套规则——
//   - gateway.mjs：token 估算要能处理 content 为数组的消息，图片按 (W*H)/750 粗估；
//   - parallel.mjs：上下文压缩时把旧图片换成文本占位、只保留最近 N 张；存档时裁剪；
//   - look.mjs：截图读回后要解析真实 PNG 尺寸、构造 image_url part。
// 这里只做纯计算（不 import fs / 不跑 docker），方便自测与复用。
//
// 已验证的网关事实：5 个模型都原生支持图片输入；把 image_url data URI 放进 user 消息的
// content 数组，模型能正确读出截图里的文字。所以「看」不需要第二个视觉模型。

/** 历史图片被省略时替换用的文本占位（压缩/存档裁剪共用）。 */
export const IMAGE_PLACEHOLDER = '（此处原有一张截图，已省略）';

/** 图片 token 粗估公式的分母：官方经验值约 (W*H)/750。 */
export const IMAGE_TOKEN_DIVISOR = 750;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * 从 PNG 字节里读宽高（PNG 的 IHDR 固定是第一个 chunk：byte 16..23 是 width/height BE）。
 * @param {Buffer|Uint8Array} buf
 * @returns {{width:number,height:number}|null}
 */
export function readPngDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  const type = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (type !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!(width > 0 && height > 0 && width <= 100_000 && height <= 100_000)) return null;
  return { width, height };
}

/**
 * 从 data URI（或裸 base64）里读 PNG 宽高。只解前面 32 个 base64 字符（=24 字节），开销可忽略。
 * @param {string} url
 * @returns {{width:number,height:number}|null}
 */
export function imageDimensionsFromUrl(url) {
  const s = String(url || '');
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/i.exec(s);
  if (!m) return null;
  const prefix = m[1].slice(0, 32); // 32 base64 字符 → 24 字节，刚好覆盖签名 + IHDR 宽高
  try {
    return readPngDimensions(Buffer.from(prefix, 'base64'));
  } catch {
    return null;
  }
}

/**
 * 图片 token 粗估：已知尺寸用 (W*H)/750；未知尺寸（非 PNG / http URL）给保守默认 1000。
 * 说明：这只是给上下文预算用的估算，真实计费仍以网关返回的 usage 为准。
 */
export function estimateImageTokens(url, fallback = 1000) {
  const dims = imageDimensionsFromUrl(url);
  if (!dims) return fallback;
  return Math.max(1, Math.ceil((dims.width * dims.height) / IMAGE_TOKEN_DIVISOR));
}

/** 构造 OpenAI 多模态 image_url part。 */
export function makeImagePart(base64, mime = 'image/png') {
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${String(base64 || '')}` } };
}

/** 是否是 image_url part。 */
export function isImagePart(part) {
  return !!part && typeof part === 'object' && part.type === 'image_url' && typeof part.image_url?.url === 'string';
}

/** 统计 messages 里 image_url part 的个数（含 content 为字符串的消息 = 0）。 */
export function countImageParts(messages) {
  let n = 0;
  for (const m of messages || []) {
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) if (isImagePart(part)) n += 1;
  }
  return n;
}

/**
 * 把 messages 里除「最近 keepLast 张」之外的 image_url part 全部换成文本占位。
 * 返回新的 messages 数组，不修改入参；changed = 被替换掉的图片数。
 * 若一条消息替换后只剩文本，content 收成字符串（避免给网关留纯文本数组）。
 *
 * @param {Array} messages
 * @param {number} keepLast 保留最近几张图（默认 2）
 * @returns {{messages:Array, changed:number}}
 */
export function stripOldImages(messages, keepLast = 2) {
  const list = Array.isArray(messages) ? messages : [];
  // 从后往前数，保留最近 keepLast 张
  const replaceAt = new Set();
  let seen = 0;
  for (let mi = list.length - 1; mi >= 0; mi -= 1) {
    const content = list[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let pi = content.length - 1; pi >= 0; pi -= 1) {
      if (!isImagePart(content[pi])) continue;
      seen += 1;
      if (seen > keepLast) replaceAt.add(`${mi}:${pi}`);
    }
  }
  if (!replaceAt.size) return { messages: list, changed: 0 };

  const out = list.map((m, mi) => {
    if (!Array.isArray(m?.content)) return m;
    const parts = m.content.map((part, pi) =>
      replaceAt.has(`${mi}:${pi}`) ? { type: 'text', text: IMAGE_PLACEHOLDER } : part,
    );
    // 只剩文本时收成字符串：更省字节，也兼容不认「纯文本数组」的网关
    if (parts.every((p) => p?.type === 'text')) {
      return { ...m, content: parts.map((p) => p.text).join('\n') };
    }
    return { ...m, content: parts };
  });
  return { messages: out, changed: replaceAt.size };
}

export default {
  IMAGE_PLACEHOLDER,
  IMAGE_TOKEN_DIVISOR,
  readPngDimensions,
  imageDimensionsFromUrl,
  estimateImageTokens,
  makeImagePart,
  isImagePart,
  countImageParts,
  stripOldImages,
};
