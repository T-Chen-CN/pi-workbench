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
import type { ExtractPdfResult } from 'pi-bridge/documents'
import type { CloudAttachmentRecord, CloudStore } from '../store/store.js'
import { extractDocumentSafely } from './doc-extract-worker.js'

export const MAX_CLOUD_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_CLOUD_AUDIO_BYTES = 5 * 1024 * 1024
export const MAX_CLOUD_DOCUMENT_BYTES = 15 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 6
export const MAX_ATTACHMENT_TEXT_CHARS = 32_000
const UNUSED_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000
/** 已使用附件默认保留 7 天，到期由定时维护清理 */
export const DEFAULT_USED_ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
}

/** 识别常见浏览器录音与语音消息音频魔数（WebM/MP4/M4A/OGG/WAV/MP3/AAC），严格基于文件头魔数防止伪装音频上传 */
export function sniffAudioMime(bytes: Buffer, _declaredMime?: string): string | null {
  if (bytes.length < 4) return null
  // WebM / Matroska EBML header: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'audio/webm'
  }
  // Ogg: OggS
  if (bytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg'
  }
  // WAV: RIFF....WAVE
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav'
  }
  // MP4 / M4A: ....ftyp
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'audio/mp4'
  }
  // MP3 / ADTS AAC: ID3 tag or MPEG sync frame (FF FB / FF F3 / FF F2 / FF F1 / FF F9)
  if (
    bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg'
  }
  return null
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

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true })
  }

  async saveUpload(input: {
    bytes: Buffer
    filename: string
    mimeType?: string
    roleId?: string | null
  }): Promise<AttachmentUploadResult> {
    const bytes = input.bytes
    if (!bytes || bytes.length === 0) {
      throw new Error('Uploaded file is empty.')
    }
    const filename = sanitizeFilename(input.filename)
    const detectedImageMime = sniffImageMime(bytes)
    const rawDeclaredMime = String(input.mimeType ?? '').split(';')[0].trim().toLowerCase()
    const declaredMime = sanitizeDeclaredMime(input.mimeType)
    const roleId =
      typeof input.roleId === 'string' && input.roleId.trim() ? input.roleId.trim() : null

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
        roleId,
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

    // 音频附件（Phase 4 微信式语音条）：严格白名单 + ≤ 5 MB
    const detectedAudioMime =
      rawDeclaredMime.startsWith('audio/') ||
      /\.(webm|m4a|mp4|mp3|ogg|wav)$/i.test(filename)
        ? sniffAudioMime(bytes, rawDeclaredMime)
        : null
    if (detectedAudioMime) {
      if (bytes.length > MAX_CLOUD_AUDIO_BYTES) {
        throw new Error(
          `Audio exceeds the ${Math.round(MAX_CLOUD_AUDIO_BYTES / 1024 / 1024)} MB limit.`
        )
      }
      await this.init()
      const ext = AUDIO_EXT_BY_MIME[detectedAudioMime] ?? safeExt(filename, 'webm')
      const storageName = `${id}.${ext}`
      const targetPath = path.join(this.dir, storageName)
      await fs.writeFile(targetPath, bytes)
      const record: CloudAttachmentRecord = {
        id,
        filename,
        mimeType: detectedAudioMime,
        kind: 'audio',
        sizeBytes: bytes.length,
        sha256,
        storageName,
        extractedText: null,
        roleId,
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
    if (rawDeclaredMime.startsWith('audio/')) {
      throw new Error(
        'Unsupported or invalid audio format. Only WebM, MP4/M4A, MP3, OGG, and WAV are allowed.'
      )
    }

    // 非图片/音频：先校验格式与大小并提取文本，全部通过后再落盘与入库，失败回滚磁盘文件
    if (rawDeclaredMime.startsWith('image/')) {
      throw new Error('Unsupported or corrupted image format. Only PNG, JPEG, WebP, and GIF are allowed.')
    }
    if (bytes.length > MAX_CLOUD_DOCUMENT_BYTES) {
      throw new Error(
        `Document exceeds the ${Math.round(MAX_CLOUD_DOCUMENT_BYTES / 1024 / 1024)} MB limit.`
      )
    }

    const extracted = await extractDocumentSafely(bytes, filename, {
      extractPdf: this.options.extractPdf,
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
      roleId,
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

  /** 解析附件磁盘路径与真实大小（供 HTTP 流式下载与 RFC 7233 Range 分段响应使用，避免整文件读入内存） */
  async resolveFilePath(
    id: string
  ): Promise<{ record: CloudAttachmentRecord; filePath: string; sizeBytes: number } | null> {
    const record = this.store.getAttachment(id)
    if (!record) return null
    const filePath = path.join(this.dir, path.basename(record.storageName))
    try {
      const stat = await fs.stat(filePath)
      if (!stat.isFile()) return null
      return { record, filePath, sizeBytes: stat.size }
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

  /** 批量标记附件已实际被消息消费并绑定所属角色（若上传时未携带 roleId） */
  markUsed(ids: readonly string[], roleId?: string | null): void {
    const now = this.now()
    for (const id of ids) {
      this.store.markAttachmentUsed(id, now, roleId)
    }
  }

  setTranscript(id: string, transcript: string | null): void {
    const clean = transcript ? transcript.trim().slice(0, MAX_ATTACHMENT_TEXT_CHARS) : null
    this.store.updateAttachmentExtractedText(id, clean)
  }

  /** 将用户 `say` 帧携带的 attachmentIds 解析为多模态图片载荷 + 文档/语音转写文本块 + 轻量化展示元数据 */
  async resolveForChat(
    attachmentIds: readonly string[],
    options?: {
      transcribeAudio?: (input: {
        id: string
        bytes: Buffer
        filename: string
        mimeType: string
      }) => Promise<string | null>
      /** 缺省 true；CloudSession 可传 false 并在投递提交后再调用 markUsed 避免发送失败吞附件 */
      markUsed?: boolean
      roleId?: string | null
    }
  ): Promise<ResolvedChatAttachments> {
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
      let effectiveTranscript = record.extractedText
      if (record.kind === 'image') {
        const loaded = await this.readBinary(record.id)
        if (!loaded) {
          throw new Error(`Attachment file is missing on disk: ${record.filename}`)
        }
        rawImages.push({
          data: loaded.bytes.toString('base64'),
          mimeType: record.mimeType,
        })
      } else if (record.kind === 'audio') {
        if (!effectiveTranscript && options?.transcribeAudio) {
          const loaded = await this.readBinary(record.id)
          if (loaded) {
            const transcribed = await options
              .transcribeAudio({
                id: record.id,
                bytes: loaded.bytes,
                filename: record.filename,
                mimeType: record.mimeType,
              })
              .catch(() => null)
            if (transcribed && transcribed.trim()) {
              effectiveTranscript = transcribed.trim()
              this.setTranscript(record.id, effectiveTranscript)
            }
          }
        }
        if (effectiveTranscript) {
          documentBlocks.push({
            id: record.id,
            filename: `${record.filename} (语音转写)`,
            text: effectiveTranscript,
          })
        }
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
        ...(record.kind === 'audio' && effectiveTranscript
          ? { transcript: effectiveTranscript }
          : {}),
      })
    }

    // 必须先完成图片校验，再把附件标记为已使用，否则超限失败时孤儿附件将被永久保留
    const validated = validateChatImages(rawImages)
    if (validated.error) {
      throw new Error(validated.error)
    }

    if (options?.markUsed !== false) {
      this.markUsed(resolvedIds, options?.roleId)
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

  /** 按保留期（默认 7 天）自动清理已使用的旧附件（库行与磁盘文件同步删除，防止长期运行撑爆磁盘） */
  async pruneExpiredUsed(retentionMs = DEFAULT_USED_ATTACHMENT_RETENTION_MS): Promise<number> {
    const cutoff = this.now() - retentionMs
    const expired = this.store.listExpiredUsedAttachments(cutoff)
    let removed = 0
    for (const item of expired) {
      const deleted = this.store.deleteAttachment(item.id)
      if (deleted) {
        await fs.unlink(path.join(this.dir, path.basename(item.storageName))).catch(() => undefined)
        removed += 1
      }
    }
    return removed
  }

  /** 删除指定角色归属的全部附件（含磁盘文件与数据库记录，供硬删除角色时调用） */
  async deleteByRole(roleId: string): Promise<number> {
    const cleanRoleId = roleId.trim()
    if (!cleanRoleId) return 0
    const records = this.store.listAttachmentsByRole(cleanRoleId)
    if (records.length === 0) return 0
    const removedCount = this.store.deleteAttachmentsByRole(cleanRoleId)
    await Promise.allSettled(
      records.map((item) =>
        fs.unlink(path.join(this.dir, path.basename(item.storageName))).catch(() => undefined)
      )
    )
    return removedCount
  }

  /** 对账清理磁盘上无数据库记录且超过宽限期的孤儿文件 */
  async reconcileDiskOrphans(minAgeMs = 60 * 60 * 1000): Promise<number> {
    const known = this.store.listAllAttachmentStorageNames()
    let entries: string[]
    try {
      entries = await fs.readdir(this.dir)
    } catch {
      return 0
    }
    const cutoff = this.now() - minAgeMs
    let removed = 0
    for (const name of entries) {
      if (name.startsWith('.') || known.has(name)) continue
      const fullPath = path.join(this.dir, name)
      try {
        const stat = await fs.lstat(fullPath)
        if (!stat.isFile() || stat.mtimeMs > cutoff) continue
        await fs.unlink(fullPath)
        removed += 1
      } catch {
        // ignore concurrent deletion
      }
    }
    return removed
  }
}
