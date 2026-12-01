/**
 * 个人知识库文档分块器（纯函数）：
 * 按 Markdown 标题与段落边界切分，识别代码围栏避免误判注释为标题，
 * 保留章节标题 `heading` 并在块间保留代理对安全的上下文重叠。
 */

export interface KnowledgeChunkDraft {
  chunkIndex: number
  heading: string
  content: string
  charCount: number
}

export interface ChunkOptions {
  /** 每块目标最大字符数（默认 1000） */
  maxChunkChars?: number
  /** 相邻同章节分块重叠字符数（默认 120） */
  overlapChars?: number
}

const DEFAULT_MAX_CHUNK_CHARS = 1_000
const DEFAULT_OVERLAP_CHARS = 120
const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/
const FENCE_RE = /^(`{3,}|~{3,})/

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

function splitOversizedParagraph(text: string, maxChars: number, overlap: number): string[] {
  const parts: string[] = []
  let start = 0
  const step = Math.max(100, maxChars - overlap)
  while (start < text.length) {
    let end = safeEndIndex(text, Math.min(text.length, start + maxChars))
    if (end <= start) end = Math.min(text.length, start + 2)
    if (end < text.length) {
      // 尽量在句末标点或换行处断开
      const slice = text.slice(start, end)
      const breakIdx = Math.max(
        slice.lastIndexOf('\n'),
        slice.lastIndexOf('。'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('！'),
        slice.lastIndexOf('？')
      )
      if (breakIdx > Math.floor(maxChars * 0.4)) {
        end = safeEndIndex(text, start + breakIdx + 1)
      }
    }
    const piece = text.slice(start, end).trim()
    if (piece) parts.push(piece)
    if (end >= text.length) break
    start = safeStartIndex(text, Math.max(start + 1, end - overlap))
    if (start >= end && step > 0) start = safeStartIndex(text, end)
  }
  return parts
}

export function chunkDocumentText(
  rawText: string,
  options: ChunkOptions = {}
): KnowledgeChunkDraft[] {
  const maxChars = Math.max(200, options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS)
  const overlap = Math.min(
    Math.floor(maxChars / 3),
    Math.max(0, options.overlapChars ?? DEFAULT_OVERLAP_CHARS)
  )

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
      } else if (activeFence.char === ch && marker.length >= activeFence.len && trimmed.slice(marker.length).trim() === '') {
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
      if (para.length > maxChars) {
        if (acc.trim()) {
          pushChunk(segment.heading, acc)
          acc = ''
        }
        for (const piece of splitOversizedParagraph(para, maxChars, overlap)) {
          pushChunk(segment.heading, piece)
        }
        continue
      }
      const candidate = acc ? `${acc}\n\n${para}` : para
      if (candidate.length <= maxChars) {
        acc = candidate
      } else {
        pushChunk(segment.heading, acc)
        const tailStart = safeStartIndex(acc, acc.length - overlap)
        const tail = overlap > 0 && acc.length > overlap ? acc.slice(tailStart).trim() : ''
        acc = tail && tail.length + para.length + 2 <= maxChars ? `${tail}\n\n${para}` : para
      }
    }
    if (acc.trim()) {
      pushChunk(segment.heading, acc)
    }
  }

  return chunks
}
