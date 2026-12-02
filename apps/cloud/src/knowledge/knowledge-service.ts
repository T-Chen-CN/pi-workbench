/**
 * 云端个人知识库服务（Personal Agent M3）：
 * - 基于 Node 24 内置 SQLite FTS5 (`trigram`) + `<3` 字符 LIKE 降级检索；
 * - 复用 `pi-bridge/documents` 解析 PDF / Office / EPUB / Markdown / 纯文本，支持纯文本笔记入库；
 * - SHA-256 内容去重 + 按标题/段落语义分块 + 原子写索引。
 */

import { createHash, randomBytes } from 'node:crypto'
import * as path from 'node:path'
import type { ExtractPdfResult } from 'pi-bridge/documents'
import type {
  CloudKnowledgeChunkRecord,
  CloudKnowledgeDocRecord,
  CloudKnowledgeSearchHit,
  CloudStore,
} from '../store/store.js'
import { chunkDocumentText } from './chunker.js'
import { extractDocumentSafely } from './doc-extract-worker.js'

export const MAX_KNOWLEDGE_FILE_BYTES = 15 * 1024 * 1024
export const MAX_KNOWLEDGE_DOC_CHARS = 300_000
/** 知识库容量硬上限（不做自动删除，仅做防写爆磁盘保护） */
export const MAX_KNOWLEDGE_DOCS = 500
export const MAX_KNOWLEDGE_TOTAL_CHARS = 50_000_000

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
  extractPdf?: (bytes: Buffer, maxPages: number, maxChars?: number) => Promise<ExtractPdfResult>
  now?: () => number
  maxDocs?: number
  maxTotalChars?: number
}

export class CloudKnowledgeService {
  constructor(
    private readonly store: CloudStore,
    private readonly options: CloudKnowledgeServiceOptions = {}
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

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

  /** 读取整篇文档元信息与无损原文（优先读 `raw_content`，旧记录回退拼装全部分块且不受 30 块上限截断） */
  readFullDocument(docId: string): { doc: CloudKnowledgeDocRecord; content: string } | null {
    const doc = this.store.getKnowledgeDoc(docId)
    if (!doc) return null
    const rawContent = this.store.getKnowledgeDocRawContent(docId)
    if (typeof rawContent === 'string') {
      return { doc, content: rawContent }
    }
    const chunks = this.store.readAllKnowledgeChunks(docId)
    const content = chunks.map((chunk) => chunk.content).join('\n\n')
    return { doc, content }
  }

  /** 更新文档标题 / 标签；手工笔记（`source === 'note'`）同时支持修改正文并原子重建 FTS5 索引 */
  updateDocument(
    docId: string,
    input: { title?: string; tags?: unknown; content?: string }
  ): { doc: CloudKnowledgeDocRecord } | null {
    const existing = this.store.getKnowledgeDoc(docId)
    if (!existing) return null

    const nextTitle =
      input.title !== undefined
        ? String(input.title).trim().slice(0, 120)
        : existing.title
    if (!nextTitle) throw new Error('title is required.')
    const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags

    const now = this.now()
    if (input.content !== undefined) {
      if (existing.source !== 'note') {
        throw new Error('Only manual notes support editing content; uploaded files can update title and tags.')
      }
      const text = String(input.content).trim().slice(0, MAX_KNOWLEDGE_DOC_CHARS)
      if (!text) throw new Error('content is required.')
      const chunks = chunkDocumentText(text)
      if (chunks.length === 0) {
        throw new Error('Document content produced no indexable chunks.')
      }
      const updated: CloudKnowledgeDocRecord = {
        ...existing,
        title: nextTitle,
        filename: `${nextTitle.replace(/[/\\:*?"<>|]/g, '_').slice(0, 80)}.md`,
        sizeBytes: Buffer.byteLength(text, 'utf8'),
        tags: nextTags,
        chunkCount: chunks.length,
        charCount: text.length,
        contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
        updatedAt: now,
      }
      this.store.saveKnowledgeDocWithChunks(updated, chunks, text)
      return { doc: updated }
    }

    const updated: CloudKnowledgeDocRecord = {
      ...existing,
      title: nextTitle,
      tags: nextTags,
      updatedAt: now,
    }
    this.store.updateKnowledgeDocMetadata(docId, {
      title: nextTitle,
      tags: nextTags,
      updatedAt: now,
    })
    return { doc: updated }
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
    const extracted = await extractDocumentSafely(input.bytes, filename, {
      extractPdf: this.options.extractPdf,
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

    // 仅在来源类型一致时去重覆盖，避免手工笔记与已上传原件互相遮蔽
    const existing = this.store.findKnowledgeDocByHash(contentHash, input.source)
    if (!existing) {
      const maxDocs = this.options.maxDocs ?? MAX_KNOWLEDGE_DOCS
      const maxTotalChars = this.options.maxTotalChars ?? MAX_KNOWLEDGE_TOTAL_CHARS
      const stats = this.store.getKnowledgeStats()
      if (stats.docCount >= maxDocs) {
        throw new Error(
          `Knowledge base limit reached (${maxDocs} documents). Please delete old documents before adding new ones.`
        )
      }
      if (stats.totalChars + input.text.length > maxTotalChars) {
        throw new Error(
          `Knowledge base total character capacity exceeded (${Math.round(maxTotalChars / 1_000_000)}M chars). Please delete unused documents first.`
        )
      }
    }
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

    this.store.saveKnowledgeDocWithChunks(doc, chunks, input.text)
    return { doc, deduplicated: Boolean(existing) }
  }
}
