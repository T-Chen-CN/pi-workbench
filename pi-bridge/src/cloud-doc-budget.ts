/**
 * 云端配置类 Markdown 文档与记忆上下文的统一估算 Token 预算与截断工具（前后端单一真相源）。
 *
 * 设计依据：
 * - 纯字符上限会严重惩罚英文（同样 2,000 字符在中文约 1,500–2,000 字，在英文仅 ~300 词）；
 * - 借鉴 OpenClaw / 现代 Letta / SillyTavern：区分「软建议精简区间（保遵循度）」与「宽松硬上限（防事故）」；
 * - 超出硬上限时采用头 70% + 尾 25% 截断（而非纯截尾），尽量保留写在文末的红线 / Never 规则。
 */

export type CloudDocBudgetKey =
  | 'SOUL.md'
  | 'AGENTS.md'
  | 'USER.md'
  | 'ROLE_USER.md'
  | 'EXAMPLES.md'

export interface CloudDocBudgetSpec {
  /** 推荐精简区上限（软建议，超出仅温和提醒，仍全量注入） */
  recommendedTokens: number
  /** 单份硬注入上限（超出时发送给模型前按头尾保留截断中间部分） */
  maxTokens: number
}

export const CLOUD_DOC_BUDGETS: Readonly<Record<CloudDocBudgetKey, CloudDocBudgetSpec>> = {
  'SOUL.md': { recommendedTokens: 1_200, maxTokens: 4_000 },
  'AGENTS.md': { recommendedTokens: 1_200, maxTokens: 4_000 },
  'USER.md': { recommendedTokens: 800, maxTokens: 2_500 },
  'ROLE_USER.md': { recommendedTokens: 600, maxTokens: 2_500 },
  'EXAMPLES.md': { recommendedTokens: 1_000, maxTokens: 3_500 },
}

/** 助理模式整块记忆/文档上下文默认总注入上限（估算 Token） */
export const CLOUD_MEMORY_CONTEXT_MAX_TOKENS = 24_000

/** 陪伴模式纯净系统提示默认总注入上限（估算 Token） */
export const CLOUD_COMPANION_CONTEXT_MAX_TOKENS = 24_000

/** 为动态记忆（置顶 / 边界 / 相关召回）预留的保底预算（估算 Token），防止超长静态文档挤空记忆 */
export const CLOUD_VOLATILE_MEMORY_RESERVE_TOKENS = 3_000

/** 随模型上下文窗口动态保护总注入预算（128K+ 模型取满默认值，16K/32K 小窗口按 25% 缩放） */
export function resolveEffectiveContextTokenBudget(
  defaultMaxTokens: number,
  contextWindowTokens?: number | null
): number {
  if (
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
  ) {
    return Math.max(
      2_000,
      Math.min(defaultMaxTokens, Math.floor(contextWindowTokens * 0.25))
    )
  }
  return defaultMaxTokens
}

function isCjkOrFullWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x3000 && cp <= 0x30ff) || // CJK Punctuation + Hiragana + Katakana
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff00 && cp <= 0xffef) // Fullwidth forms
  )
}

function codePointTokenWeight(cp: number): number {
  if (cp <= 0x7f) return 0.25 // ASCII：约 4 字符 ≈ 1 token
  if (cp > 0xffff) return 1.5 // Emoji / 扩展平面字符
  if (isCjkOrFullWidthCodePoint(cp)) return 1.0 // 中日韩全角：约 1 字 ≈ 1 token
  return 0.5 // 其他非 ASCII（拉丁扩展、西里尔、数学符号等）
}

/**
 * 快速、无外部依赖的跨语言 Token 估算（UTF-16 代理对安全）：
 * - 1 个汉字 ≈ 1 token，4 个英文 ASCII 字符 ≈ 1 token，保证中英文信息容量对等。
 */
export function estimateCloudPromptTokens(text: string): number {
  if (!text) return 0
  let total = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    total += codePointTokenWeight(cp)
    i += cp > 0xffff ? 2 : 1
  }
  return Math.ceil(total)
}

export type CloudDocBudgetStatus = 'ok' | 'advisory' | 'truncated'

export interface CloudDocBudgetEvaluation {
  docName: CloudDocBudgetKey
  chars: number
  estimatedTokens: number
  recommendedTokens: number
  maxTokens: number
  status: CloudDocBudgetStatus
}

export function evaluateCloudDocBudget(
  docName: CloudDocBudgetKey,
  content: string
): CloudDocBudgetEvaluation {
  const spec = CLOUD_DOC_BUDGETS[docName]
  const trimmed = content.trim()
  const estimatedTokens = estimateCloudPromptTokens(trimmed)
  const status: CloudDocBudgetStatus =
    estimatedTokens > spec.maxTokens
      ? 'truncated'
      : estimatedTokens > spec.recommendedTokens
        ? 'advisory'
        : 'ok'
  return {
    docName,
    chars: content.length,
    estimatedTokens,
    recommendedTokens: spec.recommendedTokens,
    maxTokens: spec.maxTokens,
    status,
  }
}

/** 按目标估算 Token 数从头部安全截取（UTF-16 代理对安全，优先在换行边界收口） */
function takePrefixByTokenBudget(text: string, tokenBudget: number): string {
  if (tokenBudget <= 0 || !text) return ''
  let acc = 0
  let endIdx = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    const step = cp > 0xffff ? 2 : 1
    const weight = codePointTokenWeight(cp)
    if (acc + weight > tokenBudget) break
    acc += weight
    endIdx = i + step
    i += step
  }
  if (endIdx >= text.length) return text
  // 若末尾 12% 内有换行符，优先在换行处整齐截断，避免把句子拦腰截断
  const snapMin = Math.floor(endIdx * 0.88)
  const nl = text.lastIndexOf('\n', endIdx)
  if (nl >= snapMin) {
    return text.slice(0, nl).trimEnd()
  }
  return text.slice(0, endIdx)
}

/** 按目标估算 Token 数从尾部安全截取（UTF-16 代理对安全，优先在换行边界起头） */
function takeSuffixByTokenBudget(text: string, tokenBudget: number): string {
  if (tokenBudget <= 0 || !text) return ''
  let acc = 0
  let startIdx = text.length
  let i = text.length
  while (i > 0) {
    let step = 1
    const low = text.charCodeAt(i - 1)
    if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
      const high = text.charCodeAt(i - 2)
      if (high >= 0xd800 && high <= 0xdbff) {
        step = 2
      }
    }
    const cp = text.codePointAt(i - step)
    if (cp === undefined) break
    const weight = codePointTokenWeight(cp)
    if (acc + weight > tokenBudget) break
    acc += weight
    startIdx = i - step
    i -= step
  }
  if (startIdx <= 0) return text
  const snapMax = startIdx + Math.floor((text.length - startIdx) * 0.12)
  const nl = text.indexOf('\n', startIdx)
  if (nl >= 0 && nl <= snapMax) {
    return text.slice(nl + 1).trimStart()
  }
  return text.slice(startIdx)
}

export interface ClipToTokenBudgetResult {
  text: string
  truncated: boolean
  originalTokens: number
  keptTokens: number
}

/**
 * 将文本裁剪到指定估算 Token 预算内：
 * - `preserveTail: true`（默认，且预算 ≥ 160 tokens）时采用头 70% + 尾 25% + 截断标记，保留文末硬规则；
 * - 极小预算或 `preserveTail: false` 时采用纯头部截断。
 */
export function clipTextToTokenBudget(
  text: string,
  maxTokens: number,
  options: { preserveTail?: boolean } = {}
): ClipToTokenBudgetResult {
  const originalTokens = estimateCloudPromptTokens(text)
  if (maxTokens <= 0) {
    return { text: '', truncated: Boolean(text), originalTokens, keptTokens: 0 }
  }
  if (originalTokens <= maxTokens) {
    return { text, truncated: false, originalTokens, keptTokens: originalTokens }
  }

  const preserveTail = options.preserveTail !== false && maxTokens >= 160
  if (!preserveTail) {
    const suffix = '\n...[truncated]'
    const markerTokens = estimateCloudPromptTokens(suffix)
    const bodyBudget = Math.max(1, maxTokens - markerTokens)
    const head = takePrefixByTokenBudget(text, bodyBudget)
    const out = `${head}${suffix}`
    return {
      text: out,
      truncated: true,
      originalTokens,
      keptTokens: estimateCloudPromptTokens(out),
    }
  }

  const marker = `\n\n...[truncated: omitted middle section to fit ~${maxTokens} token budget]\n\n`
  const markerTokens = estimateCloudPromptTokens(marker)
  const available = Math.max(16, maxTokens - markerTokens)
  const headBudget = Math.floor(available * 0.72)
  const tailBudget = Math.max(1, available - headBudget)
  const head = takePrefixByTokenBudget(text, headBudget)
  const tail = takeSuffixByTokenBudget(text, tailBudget)
  const out = `${head}${marker}${tail}`
  return {
    text: out,
    truncated: true,
    originalTokens,
    keptTokens: estimateCloudPromptTokens(out),
  }
}
