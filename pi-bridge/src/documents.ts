/**
 * 跨端纯 Node 文档解析入口（`pi-bridge/documents`）：
 * 桌面端（`electron/documents/`）与云端（`apps/cloud`）共享同一套 ZIP / XML / OOXML / ODF / EPUB 解析器；
 * PDF 解析通过可插拔回调注入（桌面端用 `pdfjs-dist`，云端复用 `pi-web-access` 已带的 `unpdf`）。
 */

export * from './documents/errors.js'
export * from './documents/legacy.js'
export * from './documents/detect.js'
export * from './documents/zip.js'
export * from './documents/xml.js'
export * from './documents/ooxml.js'

import { DocumentError } from './documents/errors.js'
import { legacyOfficeMessage } from './documents/legacy.js'
import { sniffDocument, type DocumentFormat } from './documents/detect.js'
import { ZipArchive, ZipError } from './documents/zip.js'
import {
  readEpub,
  readOpenDocument,
  readPresentation,
  readSpreadsheet,
  readWordDocument,
} from './documents/ooxml.js'

export interface ExtractPdfResult {
  text: string
  pages?: number
}

export interface ExtractBufferDocumentOptions {
  /** 可插拔 PDF 文本提取后端 */
  extractPdf?: (bytes: Buffer, maxPages: number, maxChars?: number) => Promise<ExtractPdfResult>
  /** 最大提取字符数（默认 200,000 字符） */
  maxChars?: number
  /** PDF 最大解析页数（默认 100 页） */
  maxPdfPages?: number
}

export interface ExtractedBufferDocument {
  format: DocumentFormat | 'text'
  text: string
  truncated: boolean
  pages?: number
  sheets?: string[]
  slideCount?: number
}

const DEFAULT_MAX_CHARS = 200_000
const DEFAULT_MAX_PDF_PAGES = 100
const MAX_SHEET_ROWS = 2_000

function isLikelyPlainText(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192))
  if (sample.length === 0) return true
  let suspicious = 0
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i]
    if (b === 0) return false
    if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious += 1
  }
  return suspicious / sample.length < 0.05
}

function inferZipFormat(archive: ZipArchive): DocumentFormat {
  if (archive.has('word/document.xml')) return 'docx'
  if (archive.has('xl/workbook.xml')) return 'xlsx'
  if (archive.has('ppt/presentation.xml')) return 'pptx'
  if (archive.has('META-INF/container.xml')) return 'epub'
  if (archive.has('content.xml')) {
    const mime = archive.readText('mimetype')?.trim() ?? ''
    if (mime.includes('spreadsheet')) return 'ods'
    if (mime.includes('presentation')) return 'odp'
    return 'odt'
  }
  return 'unknown'
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  return {
    text: `${text.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars]`,
    truncated: true,
  }
}

/**
 * 从内存字节提取文档纯文本（支持 PDF / docx / xlsx / pptx / odt / ods / odp / epub / UTF-8 纯文本与代码）。
 */
export async function extractDocumentTextFromBuffer(
  bytes: Buffer,
  filename: string,
  options: ExtractBufferDocumentOptions = {}
): Promise<ExtractedBufferDocument> {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const maxPdfPages = options.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES
  const sniff = sniffDocument(filename, bytes.subarray(0, 4096))

  if (sniff.legacy) {
    throw new DocumentError(legacyOfficeMessage(sniff.extension), 'legacy')
  }

  if (sniff.format === 'pdf') {
    if (!options.extractPdf) {
      throw new DocumentError('PDF text extractor is not configured.', 'unsupported')
    }
    const pdf = await options.extractPdf(bytes, maxPdfPages, maxChars)
    const clipped = truncateText(pdf.text.trim(), maxChars)
    return {
      format: 'pdf',
      text: clipped.text,
      truncated: clipped.truncated,
      ...(pdf.pages !== undefined ? { pages: pdf.pages } : {}),
    }
  }

  if (sniff.isDocument) {
    let archive: ZipArchive
    try {
      archive = ZipArchive.open(bytes)
    } catch (error) {
      if (error instanceof ZipError) {
        throw new DocumentError(`文件容器损坏：${error.message}`, 'corrupt')
      }
      throw error
    }
    const format = sniff.format === 'unknown' ? inferZipFormat(archive) : sniff.format
    if (format === 'docx') {
      const model = readWordDocument(archive)
      const clipped = truncateText(model.lines.join('\n').trim(), maxChars)
      return { format: 'docx', text: clipped.text, truncated: clipped.truncated }
    }
    if (format === 'xlsx') {
      const model = readSpreadsheet(archive)
      const parts: string[] = []
      for (const sheet of model.sheets) {
        parts.push(`## ${sheet.name}`)
        for (const row of sheet.rows.slice(0, MAX_SHEET_ROWS)) {
          const line = row.join('\t').trimEnd()
          if (line) parts.push(line)
        }
        parts.push('')
      }
      const clipped = truncateText(parts.join('\n').trim(), maxChars)
      return {
        format: 'xlsx',
        text: clipped.text,
        truncated: clipped.truncated,
        sheets: model.sheets.map((s) => s.name),
      }
    }
    if (format === 'pptx') {
      // 仅需纯文本索引/对话上下文，必须跳过内嵌图片读取防大 PPTX 瞬时内存尖峰
      const model = readPresentation(archive, { includeImages: false })
      const parts: string[] = []
      for (const slide of model.slides) {
        parts.push(`## Slide ${slide.index}`)
        parts.push(...slide.lines)
        parts.push('')
      }
      const clipped = truncateText(parts.join('\n').trim(), maxChars)
      return {
        format: 'pptx',
        text: clipped.text,
        truncated: clipped.truncated,
        slideCount: model.slides.length,
      }
    }
    if (format === 'odt' || format === 'ods' || format === 'odp') {
      const model = readOpenDocument(archive)
      const clipped = truncateText(model.lines.join('\n').trim(), maxChars)
      return { format, text: clipped.text, truncated: clipped.truncated }
    }
    if (format === 'epub') {
      const model = readEpub(archive)
      const parts: string[] = []
      for (const chapter of model.chapters) {
        if (chapter.label) parts.push(`## ${chapter.label}`)
        parts.push(...chapter.lines)
        parts.push('')
      }
      const clipped = truncateText(parts.join('\n').trim(), maxChars)
      return { format: 'epub', text: clipped.text, truncated: clipped.truncated }
    }
    throw new DocumentError(`不支持的文档格式：${filename}`, 'unsupported')
  }

  if (!isLikelyPlainText(bytes)) {
    throw new DocumentError(`不支持的二进制文件格式：${filename}`, 'unsupported')
  }

  // 大纯文本文件（如 15MB 日志）先按估算字节上限切片再 UTF-8 解码，避免分配超大中间字符串
  const maxDecodeBytes = Math.min(bytes.length, Math.max(4096, maxChars * 4 + 64))
  let sliceEnd = maxDecodeBytes
  if (sliceEnd < bytes.length) {
    // 避免把末尾多字节 UTF-8 字符从中间腰斩（回退连续字节 10xxxxxx 及截断起始字节）
    let tail = sliceEnd
    while (tail > 0 && (bytes[tail - 1] & 0xc0) === 0x80) tail -= 1
    if (tail > 0 && (bytes[tail - 1] & 0x80) !== 0) tail -= 1
    if (tail > 0) sliceEnd = tail
  }
  const sliced = sliceEnd < bytes.length ? bytes.subarray(0, sliceEnd) : bytes
  const rawText = sliced.toString('utf-8').replace(/^\uFEFF/, '')
  const clipped = truncateText(rawText.trim(), maxChars)
  return {
    format: 'text',
    text: clipped.text,
    truncated: clipped.truncated || sliceEnd < bytes.length,
  }
}
