/**
 * 云端 PDF 文本提取器：复用随 `pi-web-access` 一同分发的纯 JS `unpdf`，
 * 无需向 VPS 运行包塞入桌面端体积庞大的 `pdfjs-dist`。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { ExtractPdfResult } from 'pi-bridge/documents'

interface UnpdfModule {
  getDocumentProxy: (
    data: Uint8Array,
    options?: { verbosity?: number }
  ) => Promise<{
    numPages: number
    getPage: (pageNum: number) => Promise<{
      getTextContent: () => Promise<{ items: Array<{ str?: string }> }>
    }>
    destroy?: () => Promise<void> | void
  }>
}

let cachedUnpdf: Promise<UnpdfModule> | null = null

async function loadUnpdf(): Promise<UnpdfModule> {
  if (!cachedUnpdf) {
    cachedUnpdf = (async () => {
      try {
        return (await import('unpdf')) as unknown as UnpdfModule
      } catch {
        const req = createRequire(import.meta.url)
        const webAccessPkg = req.resolve('pi-web-access/package.json')
        const nestedReq = createRequire(webAccessPkg)
        const unpdfPath = nestedReq.resolve('unpdf')
        return (await import(pathToFileURL(unpdfPath).href)) as unknown as UnpdfModule
      }
    })()
  }
  return cachedUnpdf
}

export async function extractCloudPdfText(
  bytes: Buffer,
  maxPages = 100
): Promise<ExtractPdfResult> {
  const { getDocumentProxy } = await loadUnpdf()
  const pdf = await getDocumentProxy(new Uint8Array(bytes))
  try {
    const pageLimit = Math.min(pdf.numPages, Math.max(1, maxPages))
    const sections: string[] = []
    for (let i = 1; i <= pageLimit; i += 1) {
      const page = await pdf.getPage(i)
      const content = await page.getTextContent()
      const line = content.items
        .map((item) => (typeof item.str === 'string' ? item.str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (line) {
        sections.push(`## Page ${i}\n${line}`)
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
