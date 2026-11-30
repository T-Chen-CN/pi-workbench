/**
 * 云端个人知识库服务（Personal Agent M3）：
 * - 基于 Node 24 内置 SQLite FTS5 (`trigram`) + `<3` 字符 LIKE 降级检索；
 * - 复用 `pi-bridge/documents` 解析 PDF / Office / EPUB / Markdown / 纯文本，支持纯文本笔记入库；
 * - SHA-256 内容去重 + 按标题/段落语义分块 + 原子写索引。
 */

import { createHash, randomBytes } from 'node:crypto'
import * as path from 'node:path'
import { extractDocumentTextFromBuffer, type ExtractPdfResult } from 'pi-bridge/documents'
import type {
  CloudKnowledgeChunkRecord,
  CloudKnowledgeDocRecord,
  CloudKnowledgeSearchHit,
  CloudStore,
} from '../store/store.js'
import { chunkDocumentText } from './chunker.js'
import { extractCloudPdfText } from './cloud-pdf.js'

export const MAX_KNOWLEDGE_FILE_BYTES = 15 * 1024 * 1024
export const MAX_KNOWLEDGE_DOC_CHARS = 300_000

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, 32)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 12) break
  }
  return out
}

function defaultTitleFromFilename(filename: string): string {
  const base = path.basename(filename).trim()
  const ext = path.extname(base)
  const stem = ext ? base.slice(0, -ext.length) : base
  return (stem || base || 'Untitled').slice(0, 120)
}

export interface CloudKnowledgeServiceOptions {
  extractPdf?: (bytes: Buffer, maxPages: number) => Promise<ExtractPdfResult>
  now?: () => number
}

export class CloudKnowledgeService {
  constructor(
    private readonly store: CloudStore,
    private readonly options: CloudKnowledgeServiceOptions = {}
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private extractPdf = (bytes: Buffer, maxPages: number) =>
    (this.options.extractPdf ?? extractCloudPdfText)(bytes, maxPages)

  list(): CloudKnowledgeDocRecord[] {
    return this.store.listKnowledgeDocs()
  }

  get(docId: string): CloudKnowledgeDocRecord | null {
    return this.store.getKnowledgeDoc(docId)
  }

  delete(docId: string): boolean {
    return this.store.deleteKnowledgeDoc(docId)
  }

  search(
    query: string,
    options?: { tag?: string; limit?: number }
  ): CloudKnowledgeSearchHit[] {
    return this.store.searchKnowledge(query, options)
  }

  readChunks(docId: string, startIndex = 0, count = 5): CloudKnowledgeChunkRecord[] {
    return this.store.readKnowledgeChunks(docId, startIndex, count)
  }

  async addFromBuffer(input: {
    bytes: Buffer
    filename: string
    mimeType?: string
    title?: string
    tags?: unknown
  }): Promise<{ doc: CloudKnowledgeDocRecord; deduplicated: boolean }> {
    if (!input.bytes || input.bytes.length === 0) {
      throw new Error('Uploaded knowledge file is empty.')
    }
    if (input.bytes.length > MAX_KNOWLEDGE_FILE_BYTES) {
      throw new Error(
        `Knowledge file exceeds the ${Math.round(MAX_KNOWLEDGE_FILE_BYTES / 1024 / 1024)} MB limit.`
      )
    }
    const filename = path.basename(input.filename.trim() || 'document.txt').slice(0, 160)
    const extracted = await extractDocumentTextFromBuffer(input.bytes, filename, {
      extractPdf: this.extractPdf,
      maxChars: MAX_KNOWLEDGE_DOC_CHARS,
    })
    const text = extracted.text.trim()
    if (!text) {
      throw new Error('No readable text could be extracted from this file.')
    }

    const title = (input.title?.trim() || defaultTitleFromFilename(filename)).slice(0, 120)
    const tags = normalizeTags(input.tags)
    const mimeType =
      String(input.mimeType ?? '').split(';')[0].trim().toLowerCase() ||
      (extracted.format === 'pdf' ? 'application/pdf' : 'text/plain')

    return this.ingestText({
      title,
      filename,
      mimeType,
      sizeBytes: input.bytes.length,
      tags,
      text,
      source: 'upload',
    })
  }

  addNote(input: {
    title: string
    content: string
    tags?: unknown
  }): { doc: CloudKnowledgeDocRecord; deduplicated: boolean } {
    const title = String(input.title ?? '').trim().slice(0, 120)
    if (!title) throw new Error('title is required.')
    const text = String(input.content ?? '').trim().slice(0, MAX_KNOWLEDGE_DOC_CHARS)
    if (!text) throw new Error('content is required.')
    const tags = normalizeTags(input.tags)
    return this.ingestText({
      title,
      filename: `${title.replace(/[/\\:*?"<>|]/g, '_').slice(0, 80)}.md`,
      mimeType: 'text/markdown',
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      tags,
      text,
      source: 'note',
    })
  }

  private ingestText(input: {
    title: string
    filename: string
    mimeType: string
    sizeBytes: number
    tags: string[]
    text: string
    source: 'upload' | 'note'
  }): { doc: CloudKnowledgeDocRecord; deduplicated: boolean } {
    const now = this.now()
    const contentHash = createHash('sha256').update(input.text, 'utf8').digest('hex')
    const chunks = chunkDocumentText(input.text)
    if (chunks.length === 0) {
      throw new Error('Document content produced no indexable chunks.')
    }

    const existing = this.store.findKnowledgeDocByHash(contentHash)
    const doc: CloudKnowledgeDocRecord = existing
      ? {
          ...existing,
          title: input.title,
          tags: input.tags.length > 0 ? input.tags : existing.tags,
          chunkCount: chunks.length,
          charCount: input.text.length,
          updatedAt: now,
        }
      : {
          id: `kb-${randomBytes(5).toString('hex')}`,
          title: input.title,
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          tags: input.tags,
          chunkCount: chunks.length,
          charCount: input.text.length,
          contentHash,
          source: input.source,
          createdAt: now,
          updatedAt: now,
        }

    this.store.saveKnowledgeDocWithChunks(doc, chunks)
    return { doc, deduplicated: Boolean(existing) }
  }
}
