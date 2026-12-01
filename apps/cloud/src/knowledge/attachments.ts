/**
 * 云端多模态附件存储（Personal Agent M3）：
 * - 图片（PNG / JPEG / WebP / GIF，≤ 5 MB，严格魔数校验）与文档（PDF / Office / EPUB / 纯文本，≤ 15 MB）；
 * - 二进制文件落盘 `${dataDir}/attachments/<id>.<ext>`，元信息与提取文本缓存入 `cloud.db`；
 * - 聊天时图片直传 `AgentManager.chat(..., { images })`，文档提取文本经不可信 XML + nonce 隔离注入。
 */

import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { CloudAttachmentMeta } from 'pi-bridge'
import { validateChatImages, type ChatImageInput } from 'pi-bridge/images'
import { extractDocumentTextFromBuffer, type ExtractPdfResult } from 'pi-bridge/documents'
import type { CloudAttachmentRecord, CloudStore } from '../store/store.js'
import { extractCloudPdfText } from './cloud-pdf.js'

export const MAX_CLOUD_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_CLOUD_DOCUMENT_BYTES = 15 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 6
export const MAX_ATTACHMENT_TEXT_CHARS = 32_000
const UNUSED_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** 通过文件头魔数严格识别常见安全图片格式，不盲信客户端 Content-Type */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length < 12) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  // GIF: GIF87a / GIF89a
  const gifHead = bytes.subarray(0, 6).toString('ascii')
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') {
    return 'image/gif'
  }
  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw.trim() || 'attachment')
  let out = ''
  for (const ch of base) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || '/\\:*?"<>|'.includes(ch)) {
      out += '_'
    } else {
      out += ch
    }
    if (out.length >= 160) break
  }
  return out || 'attachment'
}

function safeExt(filename: string, fallback: string): string {
  const ext = path.extname(filename).replace(/^\./, '').toLowerCase()
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : fallback
}

export interface AttachmentUploadResult {
  attachment: CloudAttachmentMeta & { createdAt: number; excerpt?: string }
}

export interface ResolvedChatAttachments {
  images: ChatImageInput[]
  documentBlocks: Array<{ id: string; filename: string; text: string }>
  metas: CloudAttachmentMeta[]
}

const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

function sanitizeDeclaredMime(raw?: string): string {
  const clean = String(raw ?? '').split(';')[0].trim().toLowerCase()
  return SAFE_MIME_RE.test(clean) ? clean : ''
}

export interface CloudAttachmentStoreOptions {
  extractPdf?: (bytes: Buffer, maxPages: number, maxChars?: number) => Promise<ExtractPdfResult>
  now?: () => number
}

export class CloudAttachmentStore {
  private readonly dir: string

  constructor(
    dataDir: string,
    private readonly store: CloudStore,
    private readonly options: CloudAttachmentStoreOptions = {}
  ) {
    this.dir = path.join(dataDir, 'attachments')
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private extractPdf = (bytes: Buffer, maxPages: number, maxChars?: number) =>
    (this.options.extractPdf ?? extractCloudPdfText)(bytes, maxPages, maxChars)

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true })
  }

  async saveUpload(input: {
    bytes: Buffer
    filename: string
    mimeType?: string
  }): Promise<AttachmentUploadResult> {
    const bytes = input.bytes
    if (!bytes || bytes.length === 0) {
      throw new Error('Uploaded file is empty.')
    }
    const filename = sanitizeFilename(input.filename)
    const detectedImageMime = sniffImageMime(bytes)
    const rawDeclaredMime = String(input.mimeType ?? '').split(';')[0].trim().toLowerCase()
    const declaredMime = sanitizeDeclaredMime(input.mimeType)

    const id = `att-${randomBytes(6).toString('hex')}`
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const now = this.now()

    if (detectedImageMime) {
      if (bytes.length > MAX_CLOUD_IMAGE_BYTES) {
        throw new Error(`Image exceeds the ${Math.round(MAX_CLOUD_IMAGE_BYTES / 1024 / 1024)} MB limit.`)
      }
      await this.init()
      const ext = IMAGE_EXT_BY_MIME[detectedImageMime] ?? 'bin'
      const storageName = `${id}.${ext}`
      const targetPath = path.join(this.dir, storageName)
      await fs.writeFile(targetPath, bytes)
      const record: CloudAttachmentRecord = {
        id,
        filename,
        mimeType: detectedImageMime,
        kind: 'image',
        sizeBytes: bytes.length,
        sha256,
        storageName,
        extractedText: null,
        createdAt: now,
        usedAt: null,
      }
      try {
        this.store.insertAttachment(record)
      } catch (error) {
        await fs.unlink(targetPath).catch(() => undefined)
        throw error
      }
      return {
        attachment: {
          id: record.id,
          filename: record.filename,
          mimeType: record.mimeType,
          kind: record.kind,
          sizeBytes: record.sizeBytes,
          createdAt: record.createdAt,
        },
      }
    }

    // 非图片：先校验格式与大小并提取文本，全部通过后再落盘与入库，失败回滚磁盘文件
    if (rawDeclaredMime.startsWith('image/')) {
      throw new Error('Unsupported or corrupted image format. Only PNG, JPEG, WebP, and GIF are allowed.')
    }
    if (bytes.length > MAX_CLOUD_DOCUMENT_BYTES) {
      throw new Error(
        `Document exceeds the ${Math.round(MAX_CLOUD_DOCUMENT_BYTES / 1024 / 1024)} MB limit.`
      )
    }

    const extracted = await extractDocumentTextFromBuffer(bytes, filename, {
      extractPdf: this.extractPdf,
      maxChars: MAX_ATTACHMENT_TEXT_CHARS,
    })
    await this.init()
    const ext = safeExt(filename, 'txt')
    const storageName = `${id}.${ext}`
    const targetPath = path.join(this.dir, storageName)
    await fs.writeFile(targetPath, bytes)

    const resolvedMime =
      declaredMime && declaredMime !== 'application/octet-stream'
        ? declaredMime
        : extracted.format === 'pdf'
          ? 'application/pdf'
          : extracted.format === 'text'
            ? 'text/plain'
            : 'application/octet-stream'

    const record: CloudAttachmentRecord = {
      id,
      filename,
      mimeType: resolvedMime,
      kind: 'document',
      sizeBytes: bytes.length,
      sha256,
      storageName,
      extractedText: extracted.text,
      createdAt: now,
      usedAt: null,
    }
    try {
      this.store.insertAttachment(record)
    } catch (error) {
      await fs.unlink(targetPath).catch(() => undefined)
      throw error
    }
    return {
      attachment: {
        id: record.id,
        filename: record.filename,
        mimeType: record.mimeType,
        kind: record.kind,
        sizeBytes: record.sizeBytes,
        createdAt: record.createdAt,
        excerpt: extracted.text.slice(0, 200),
      },
    }
  }

  async readBinary(id: string): Promise<{ record: CloudAttachmentRecord; bytes: Buffer } | null> {
    const record = this.store.getAttachment(id)
    if (!record) return null
    const filePath = path.join(this.dir, path.basename(record.storageName))
    try {
      const bytes = await fs.readFile(filePath)
      return { record, bytes }
    } catch {
      return null
    }
  }

  async delete(id: string): Promise<boolean> {
    const record = this.store.getAttachment(id)
    if (!record) return false
    const deleted = this.store.deleteAttachment(id)
    if (deleted) {
      await fs.unlink(path.join(this.dir, path.basename(record.storageName))).catch(() => undefined)
    }
    return deleted
  }

  /** 将用户 `say` 帧携带的 attachmentIds 解析为多模态图片载荷 + 文档文本块 + 轻量化展示元数据 */
  async resolveForChat(attachmentIds: readonly string[]): Promise<ResolvedChatAttachments> {
    const uniqueIds = [...new Set(attachmentIds.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      MAX_ATTACHMENTS_PER_MESSAGE
    )
    const rawImages: ChatImageInput[] = []
    const documentBlocks: Array<{ id: string; filename: string; text: string }> = []
    const metas: CloudAttachmentMeta[] = []
    const resolvedIds: string[] = []

    for (const id of uniqueIds) {
      const record = this.store.getAttachment(id)
      if (!record) {
        throw new Error(`Attachment not found or expired: ${id}`)
      }
      if (record.kind === 'image') {
        const loaded = await this.readBinary(record.id)
        if (!loaded) {
          throw new Error(`Attachment file is missing on disk: ${record.filename}`)
        }
        rawImages.push({
          data: loaded.bytes.toString('base64'),
          mimeType: record.mimeType,
        })
      } else if (record.extractedText) {
        documentBlocks.push({
          id: record.id,
          filename: record.filename,
          text: record.extractedText,
        })
      }
      resolvedIds.push(record.id)
      metas.push({
        id: record.id,
        filename: record.filename,
        mimeType: record.mimeType,
        kind: record.kind,
        sizeBytes: record.sizeBytes,
      })
    }

    // 必须先完成图片校验，再把附件标记为已使用，否则超限失败时孤儿附件将被永久保留
    const validated = validateChatImages(rawImages)
    if (validated.error) {
      throw new Error(validated.error)
    }

    const now = this.now()
    for (const id of resolvedIds) {
      this.store.markAttachmentUsed(id, now)
    }

    return {
      images: validated.images,
      documentBlocks,
      metas,
    }
  }

  /** 清理超过 TTL 仍未被消息引用的孤儿上传附件（原子条件删库，防与 resolveForChat 竞态） */
  async pruneUnused(maxAgeMs = UNUSED_ATTACHMENT_TTL_MS): Promise<number> {
    const cutoff = this.now() - maxAgeMs
    const stale = this.store.listStaleUnusedAttachments(cutoff)
    let removed = 0
    for (const item of stale) {
      const deleted =
        typeof this.store.deleteAttachmentIfUnused === 'function'
          ? this.store.deleteAttachmentIfUnused(item.id)
          : this.store.deleteAttachment(item.id)
      if (deleted) {
        await fs.unlink(path.join(this.dir, path.basename(item.storageName))).catch(() => undefined)
        removed += 1
      }
    }
    return removed
  }
}
