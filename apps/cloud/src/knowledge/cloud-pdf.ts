/**
 * 云端 PDF 文本提取器：复用随 `pi-web-access` 一同分发的纯 JS `unpdf`，
 * 无需向 VPS 运行包塞入桌面端体积庞大的 `pdfjs-dist`。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { ExtractPdfResult } from 'pi-bridge/documents'

interface PdfTextItem {
  str?: string
  hasEOL?: boolean
}

interface UnpdfModule {
  getDocumentProxy: (
    data: Uint8Array,
    options?: { verbosity?: number }
  ) => Promise<{
    numPages: number
    getPage: (pageNum: number) => Promise<{
      getTextContent: () => Promise<{ items: PdfTextItem[] }>
      cleanup?: () => void
    }>
    destroy?: () => Promise<void> | void
  }>
}

let cachedUnpdf: Promise<UnpdfModule> | null = null

async function loadUnpdf(): Promise<UnpdfModule> {
  if (!cachedUnpdf) {
    const loader = (async () => {
      try {
        return (await import('unpdf')) as unknown as UnpdfModule
      } catch {
        const req = createRequire(import.meta.url)
        const webAccessPkg = req.resolve('pi-web-access/package.json')
        const nestedReq = createRequire(webAccessPkg)
        const unpdfPath = nestedReq.resolve('unpdf')
        return (await import(pathToFileURL(unpdfPath).href)) as unknown as UnpdfModule
      }
    })().catch((error) => {
      // 瞬时加载失败必须清空缓存，避免永久负缓存导致后续所有 PDF 解析必败
      if (cachedUnpdf === loader) cachedUnpdf = null
      throw error
    })
    cachedUnpdf = loader
  }
  return cachedUnpdf
}

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

/** 按 hasEOL 与 CJK 相邻规则拼接 PDF 文本片段，避免中文逐字被插空格导致 FTS 检索失效 */
export function joinPdfTextItems(items: readonly PdfTextItem[]): string {
  const lines: string[] = []
  let current = ''
  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : ''
    if (str) {
      if (!current) {
        current = str
      } else {
        const prevLast = current[current.length - 1] ?? ''
        const nextFirst = str[0] ?? ''
        const needsNoSpace =
          /\s/.test(prevLast) ||
          /\s/.test(nextFirst) ||
          (CJK_CHAR_RE.test(prevLast) && CJK_CHAR_RE.test(nextFirst))
        current = needsNoSpace ? `${current}${str}` : `${current} ${str}`
      }
    }
    if (item.hasEOL) {
      const cleaned = current.replace(/[ \t]+/g, ' ').trim()
      if (cleaned) lines.push(cleaned)
      current = ''
    }
  }
  const tail = current.replace(/[ \t]+/g, ' ').trim()
  if (tail) lines.push(tail)
  return lines.join('\n')
}

export async function extractCloudPdfText(
  bytes: Buffer,
  maxPages = 100,
  maxChars = 0
): Promise<ExtractPdfResult> {
  const { getDocumentProxy } = await loadUnpdf()
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 })
  try {
    const pageLimit = Math.min(pdf.numPages, Math.max(1, maxPages))
    const sections: string[] = []
    let collectedChars = 0
    for (let i = 1; i <= pageLimit; i += 1) {
      const page = await pdf.getPage(i)
      try {
        const content = await page.getTextContent()
        const body = joinPdfTextItems(content.items)
        if (body) {
          const section = `## Page ${i}\n${body}`
          sections.push(section)
          collectedChars += section.length + 2
          if (maxChars > 0 && collectedChars >= maxChars) break
        }
      } finally {
        try {
          page.cleanup?.()
        } catch {
          // ignore page cleanup error
        }
      }
    }
    return {
      text: sections.join('\n\n'),
      pages: pdf.numPages,
    }
  } finally {
    await pdf.destroy?.()
  }
}
