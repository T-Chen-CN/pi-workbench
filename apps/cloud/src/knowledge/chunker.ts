/**
 * 个人知识库文档分块器（纯函数）：
 * - 按 Markdown 标题与段落边界切分，识别代码围栏避免误判注释为标题；
 * - 默认复用 `pi-bridge` 的 `estimateCloudPromptTokens` 按估算 Token 分块（默认 600 tokens / 重叠 80 tokens），
 *   消除纯字符上限对英文/代码文档的过度切碎，同时保留 `maxChunkChars` 硬帽防畸形长行；
 * - 块间重叠同时保证 UTF-16 代理对安全与英文词边界对齐。
 */

import { estimateCloudPromptTokens } from 'pi-bridge'

export interface KnowledgeChunkDraft {
  chunkIndex: number
  heading: string
  content: string
  charCount: number
}

export interface ChunkOptions {
  /** 每块目标最大估算 Token 数（默认 600；显式只传 maxChunkChars 时自动切回字符模式） */
  maxChunkTokens?: number
  /** 相邻同章节分块重叠估算 Token 数（默认 80） */
  overlapTokens?: number
  /** 每块最大字符数（单传时启用字符模式；与 maxChunkTokens 同传时作为单块硬字符帽，默认 3600） */
  maxChunkChars?: number
  /** 字符模式下的相邻分块重叠字符数（默认 120） */
  overlapChars?: number
}

export const DEFAULT_MAX_CHUNK_TOKENS = 600
export const DEFAULT_OVERLAP_TOKENS = 80
export const DEFAULT_HARD_MAX_CHUNK_CHARS = 3_600
const DEFAULT_LEGACY_OVERLAP_CHARS = 120

const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/
const FENCE_RE = /^(`{3,}|~{3,})/
const ASCII_WORD_RE = /[A-Za-z0-9_]/
const MAX_WORD_SNAP_CHARS = 24

interface ResolvedChunkLimits {
  useTokenMode: boolean
  maxTokens: number
  overlapTokens: number
  hardMaxChars: number
  overlapChars: number
}

function resolveChunkLimits(options: ChunkOptions): ResolvedChunkLimits {
  const useTokenMode =
    options.maxChunkTokens !== undefined || options.maxChunkChars === undefined
  if (!useTokenMode) {
    const hardMaxChars = Math.max(200, Math.floor(options.maxChunkChars!))
    const overlapChars = Math.min(
      Math.floor(hardMaxChars / 3),
      Math.max(0, Math.floor(options.overlapChars ?? DEFAULT_LEGACY_OVERLAP_CHARS))
    )
    return {
      useTokenMode: false,
      maxTokens: Number.POSITIVE_INFINITY,
      overlapTokens: 0,
      hardMaxChars,
      overlapChars,
    }
  }
  const maxTokens = Math.max(100, Math.floor(options.maxChunkTokens ?? DEFAULT_MAX_CHUNK_TOKENS))
  const overlapTokens = Math.min(
    Math.floor(maxTokens / 3),
    Math.max(0, Math.floor(options.overlapTokens ?? DEFAULT_OVERLAP_TOKENS))
  )
  const hardMaxChars = Math.max(
    400,
    Math.floor(options.maxChunkChars ?? Math.max(DEFAULT_HARD_MAX_CHUNK_CHARS, maxTokens * 6))
  )
  return {
    useTokenMode: true,
    maxTokens,
    overlapTokens,
    hardMaxChars,
    overlapChars: 0,
  }
}

function fitsChunkLimit(text: string, limits: ResolvedChunkLimits): boolean {
  if (text.length > limits.hardMaxChars) return false
  if (!limits.useTokenMode) return true
  return estimateCloudPromptTokens(text) <= limits.maxTokens
}

/** 确保切片起止索引不落在 UTF-16 代理对中间 */
function safeEndIndex(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const prev = text.charCodeAt(end - 1)
  if (prev >= 0xd800 && prev <= 0xdbff) return end - 1
  return end
}

function safeStartIndex(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return start
  const cur = text.charCodeAt(start)
  if (cur >= 0xdc00 && cur <= 0xdfff) return start + 1
  return start
}

/** 避免在英文单词或标识符中间切开重叠起点 */
function snapOverlapStart(text: string, rawStart: number, end: number): number {
  const pos = safeStartIndex(text, rawStart)
  if (pos <= 0 || pos >= end) return pos
  if (ASCII_WORD_RE.test(text[pos - 1]!) && ASCII_WORD_RE.test(text[pos]!)) {
    const scanLimit = Math.min(end, pos + MAX_WORD_SNAP_CHARS)
    for (let i = pos; i < scanLimit; i += 1) {
      if (/\s/.test(text[i]!)) {
        let afterWs = i + 1
        while (afterWs < end && /\s/.test(text[afterWs]!)) afterWs += 1
        if (afterWs < end) return safeStartIndex(text, afterWs)
        break
      }
    }
  }
  return pos
}

function isCjkOrFullWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  )
}

function codePointTokenWeight(cp: number): number {
  if (cp <= 0x7f) return 0.25
  if (cp > 0xffff) return 1.5
  if (isCjkOrFullWidthCodePoint(cp)) return 1.0
  return 0.5
}

/** 单遍线性正向累计 Token 权重，等价于二分 estimateCloudPromptTokens 但零切片分配 */
function findSliceEnd(text: string, start: number, limits: ResolvedChunkLimits): number {
  const capEnd = safeEndIndex(text, Math.min(text.length, start + limits.hardMaxChars))
  if (!limits.useTokenMode) return capEnd
  let weight = 0
  let i = start
  let lastValid = start
  while (i < capEnd) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    const nextIdx = i + (cp > 0xffff ? 2 : 1)
    if (nextIdx > capEnd) break
    const nextWeight = weight + codePointTokenWeight(cp)
    if (Math.ceil(nextWeight) > limits.maxTokens) {
      break
    }
    weight = nextWeight
    i = nextIdx
    lastValid = i
  }
  return safeEndIndex(text, Math.max(start + 1, lastValid))
}

/** 单遍线性逆向累计 Token 权重，从 end 向前求 overlap 起点（零切片分配） */
function findOverlapStart(
  text: string,
  minStart: number,
  end: number,
  limits: ResolvedChunkLimits
): number {
  if (!limits.useTokenMode) {
    if (limits.overlapChars <= 0) return end
    return snapOverlapStart(text, Math.max(minStart, end - limits.overlapChars), end)
  }
  if (limits.overlapTokens <= 0) return end
  const lowerBound = Math.max(minStart, end - limits.hardMaxChars)
  let weight = 0
  let i = end
  let bestStart = end
  while (i > lowerBound) {
    let prev = i - 1
    const low = text.charCodeAt(prev)
    let cp: number
    if (low >= 0xdc00 && low <= 0xdfff && prev > lowerBound) {
      const high = text.charCodeAt(prev - 1)
      if (high >= 0xd800 && high <= 0xdbff) {
        prev -= 1
        cp = ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000
      } else {
        cp = low
      }
    } else {
      cp = low
    }
    const nextWeight = weight + codePointTokenWeight(cp)
    if (Math.ceil(nextWeight) > limits.overlapTokens) {
      break
    }
    weight = nextWeight
    i = prev
    bestStart = i
  }
  return snapOverlapStart(text, Math.max(minStart, bestStart), end)
}

function splitOversizedParagraph(text: string, limits: ResolvedChunkLimits): string[] {
  const parts: string[] = []
  let start = 0
  while (start < text.length) {
    let end = findSliceEnd(text, start, limits)
    if (end <= start) end = safeEndIndex(text, Math.min(text.length, start + 2))
    if (end <= start) end = Math.min(text.length, start + 1)
    if (end < text.length) {
      // 尽量在句末标点或换行处断开（覆盖中英文常见句末符号）
      const slice = text.slice(start, end)
      const breakIdx = Math.max(
        slice.lastIndexOf('\n'),
        slice.lastIndexOf('。'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('！'),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('？'),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('；'),
        slice.lastIndexOf('; ')
      )
      if (breakIdx > Math.floor(slice.length * 0.4)) {
        end = safeEndIndex(text, start + breakIdx + 1)
      }
    }
    const piece = text.slice(start, end).trim()
    if (piece) parts.push(piece)
    if (end >= text.length) break
    const overlapStart = findOverlapStart(text, start + 1, end, limits)
    start = overlapStart > start && overlapStart < end ? overlapStart : safeStartIndex(text, end)
  }
  return parts
}

function extractOverlapTail(text: string, limits: ResolvedChunkLimits): string {
  const overlapStart = findOverlapStart(text, 0, text.length, limits)
  if (overlapStart >= text.length) return ''
  return text.slice(overlapStart).trim()
}

export function chunkDocumentText(
  rawText: string,
  options: ChunkOptions = {}
): KnowledgeChunkDraft[] {
  const limits = resolveChunkLimits(options)

  const normalized = rawText.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  // 先按标题切分为语义段落列表，保留当前章节标题（代码围栏内不把 # 注释当标题）
  interface Segment {
    heading: string
    paragraphs: string[]
  }
  const segments: Segment[] = []
  let current: Segment = { heading: '', paragraphs: [] }
  let buffer: string[] = []
  let activeFence: { char: string; len: number } | null = null

  const flushParagraph = () => {
    const para = buffer.join('\n').trim()
    buffer = []
    if (para) current.paragraphs.push(para)
  }

  for (const line of normalized.split('\n')) {
    const trimmed = line.trim()
    const fenceMatch = FENCE_RE.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      const ch = marker[0]
      if (!activeFence) {
        activeFence = { char: ch, len: marker.length }
      } else if (
        activeFence.char === ch &&
        marker.length >= activeFence.len &&
        trimmed.slice(marker.length).trim() === ''
      ) {
        activeFence = null
      }
      buffer.push(line)
      continue
    }

    if (!activeFence) {
      const headingMatch = HEADING_RE.exec(trimmed)
      if (headingMatch) {
        flushParagraph()
        if (current.paragraphs.length > 0 || current.heading) {
          segments.push(current)
        }
        current = { heading: headingMatch[2].trim().slice(0, 160), paragraphs: [] }
        continue
      }
      if (!trimmed) {
        flushParagraph()
        continue
      }
    }
    buffer.push(line)
  }
  flushParagraph()
  if (current.paragraphs.length > 0 || current.heading) {
    segments.push(current)
  }

  const chunks: KnowledgeChunkDraft[] = []
  const pushChunk = (heading: string, text: string) => {
    const clean = text.trim()
    if (!clean) return
    chunks.push({
      chunkIndex: chunks.length,
      heading,
      content: clean,
      charCount: clean.length,
    })
  }

  for (const segment of segments) {
    if (segment.paragraphs.length === 0) {
      if (segment.heading) pushChunk(segment.heading, segment.heading)
      continue
    }
    let acc = ''
    for (const para of segment.paragraphs) {
      if (!fitsChunkLimit(para, limits)) {
        if (acc.trim()) {
          pushChunk(segment.heading, acc)
          acc = ''
        }
        for (const piece of splitOversizedParagraph(para, limits)) {
          pushChunk(segment.heading, piece)
        }
        continue
      }
      const candidate = acc ? `${acc}\n\n${para}` : para
      if (fitsChunkLimit(candidate, limits)) {
        acc = candidate
      } else {
        pushChunk(segment.heading, acc)
        const tail = extractOverlapTail(acc, limits)
        const withOverlap = tail ? `${tail}\n\n${para}` : para
        acc = tail && fitsChunkLimit(withOverlap, limits) ? withOverlap : para
      }
    }
    if (acc.trim()) {
      pushChunk(segment.heading, acc)
    }
  }

  return chunks
}
