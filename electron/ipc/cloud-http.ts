/**
 * 桌面端云端代理 HTTP / 二进制上传下载 / 缩略图缓存 / 高危附件检测公共助手。
 *
 * 与 `electron/ipc/cloud.ts` 解耦，保持所有 IPC 通道字面量仍在 `cloud.ts` 中登记。
 */

import * as path from 'node:path'
import {
  normalizeBaseUrl,
  readCloudClientToken,
  readCloudLink,
} from '../cloud/link-store.js'

export const MAX_ATTACHMENT_OPEN_BYTES = 16 * 1024 * 1024
export const MAX_ATTACHMENT_THUMB_BYTES = 5 * 1024 * 1024
const MAX_ATTACHMENT_THUMB_CACHE_BYTES = 32 * 1024 * 1024
const MAX_INSPECTABLE_TEXT_BYTES = 8 * 1024

const HIGH_RISK_ATTACHMENT_EXTS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.msi',
  '.msp',
  '.lnk',
  '.scr',
  '.hta',
  '.com',
  '.pif',
  '.sh',
  '.command',
  '.app',
  '.dmg',
  '.pkg',
  '.jar',
  '.reg',
  '.wsf',
  '.wsh',
])

export function detectHighRiskAttachmentExt(filename: string): string | null {
  const lower = filename.trim().toLowerCase()
  const ext = path.extname(lower)
  if (ext && HIGH_RISK_ATTACHMENT_EXTS.has(ext)) return ext
  return null
}

export function extractInspectableTextPreview(bytes: Buffer): string | undefined {
  if (bytes.length === 0) return undefined
  const sample = bytes.subarray(0, Math.min(bytes.length, MAX_INSPECTABLE_TEXT_BYTES))
  // 含 NUL 字节视为二进制可执行体，不提取源码预览
  if (sample.includes(0)) return undefined
  return sample.toString('utf8')
}

export function isJsonContentType(response: Response): boolean {
  const ct = response.headers?.get?.('content-type') ?? ''
  return ct.toLowerCase().includes('application/json')
}

export type CloudRequestResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; status?: number; code?: string }

export type CloudBinaryFetchResult =
  | { ok: true; bytes: Buffer; contentType: string }
  | { ok: false; error: string }

export interface CloudHttpProxy {
  cloudRequest: (
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    apiPath: string,
    body?: unknown,
    timeoutMs?: number
  ) => Promise<CloudRequestResult>
  cloudBinaryUpload: (
    apiPath: string,
    bytes: Buffer,
    extraHeaders: Record<string, string>,
    timeoutMs?: number
  ) => Promise<CloudRequestResult>
  fetchCloudAttachmentBinary: (id: string, maxBytes: number) => Promise<CloudBinaryFetchResult>
  getAttachmentThumb: (key: string) => string | undefined
  setAttachmentThumb: (key: string, dataUrl: string) => void
  deleteAttachmentThumb: (key: string) => void
  clearAttachmentThumbCache: () => void
}

async function parseJsonResponse(response: Response): Promise<CloudRequestResult> {
  if (!response.ok) {
    if (isJsonContentType(response)) {
      const errPayload = (await response.json().catch(() => ({}))) as Record<string, unknown>
      return {
        ok: false,
        status: response.status,
        ...(typeof errPayload.code === 'string' ? { code: errPayload.code } : {}),
        error: String(errPayload.error ?? `HTTP ${response.status}`),
      }
    }
    await response.body?.cancel?.().catch(() => undefined)
    return { ok: false, status: response.status, error: `HTTP ${response.status}` }
  }
  if (response.status === 204) return { ok: true, data: {} }
  if (!isJsonContentType(response)) {
    await response.body?.cancel?.().catch(() => undefined)
    const ct = response.headers?.get?.('content-type') || 'unknown'
    return { ok: false, error: `Unexpected cloud response content-type: ${ct}` }
  }
  const parsed = (await response.json().catch(() => null)) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid JSON response from cloud' }
  }
  return { ok: true, data: parsed as Record<string, unknown> }
}

/** 创建带统一鉴权、重定向拦截、GET 瞬断重试及缩略图 LRU 缓存的云端 HTTP 代理 */
export function createCloudHttpProxy(): CloudHttpProxy {
  const attachmentThumbCache = new Map<string, { dataUrl: string; bytes: number }>()
  let attachmentThumbCacheBytes = 0

  const clearAttachmentThumbCache = () => {
    attachmentThumbCache.clear()
    attachmentThumbCacheBytes = 0
  }

  const deleteAttachmentThumb = (key: string) => {
    const existing = attachmentThumbCache.get(key)
    if (!existing) return
    attachmentThumbCache.delete(key)
    attachmentThumbCacheBytes = Math.max(0, attachmentThumbCacheBytes - existing.bytes)
  }

  const getAttachmentThumb = (key: string): string | undefined => {
    const existing = attachmentThumbCache.get(key)
    if (!existing) return undefined
    attachmentThumbCache.delete(key)
    attachmentThumbCache.set(key, existing)
    return existing.dataUrl
  }

  const setAttachmentThumb = (key: string, dataUrl: string) => {
    deleteAttachmentThumb(key)
    const bytes = Buffer.byteLength(dataUrl, 'utf8')
    attachmentThumbCache.set(key, { dataUrl, bytes })
    attachmentThumbCacheBytes += bytes
    while (
      attachmentThumbCache.size > 40 ||
      (attachmentThumbCacheBytes > MAX_ATTACHMENT_THUMB_CACHE_BYTES && attachmentThumbCache.size > 1)
    ) {
      const oldestKey = attachmentThumbCache.keys().next().value
      if (!oldestKey) break
      deleteAttachmentThumb(oldestKey)
    }
  }

  const cloudRequest: CloudHttpProxy['cloudRequest'] = async (
    method,
    apiPath,
    body,
    timeoutMs = 25_000
  ) => {
    const link = readCloudLink()
    if (!link) return { ok: false, error: 'This device is not paired' }
    const baseUrl = normalizeBaseUrl(link.baseUrl)
    if (!baseUrl) return { ok: false, error: 'Invalid cloud base URL; pair again.' }
    const token = readCloudClientToken(link)
    if (!token) return { ok: false, error: 'Saved token cannot be decrypted; pair again.' }
    const maxAttempts = method === 'GET' ? 2 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await fetch(`${baseUrl}${apiPath}`, {
          method,
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        })
        const result = await parseJsonResponse(response)
        if (
          !result.ok &&
          attempt < maxAttempts &&
          (result.status === 502 || result.status === 503 || result.status === 504)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 300))
          continue
        }
        return result
      } catch (error) {
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 300))
          continue
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    return { ok: false, error: 'Cloud request failed' }
  }

  const cloudBinaryUpload: CloudHttpProxy['cloudBinaryUpload'] = async (
    apiPath,
    bytes,
    extraHeaders,
    timeoutMs = 30_000
  ) => {
    const link = readCloudLink()
    if (!link) return { ok: false, error: 'This device is not paired' }
    const baseUrl = normalizeBaseUrl(link.baseUrl)
    if (!baseUrl) return { ok: false, error: 'Invalid cloud base URL; pair again.' }
    const token = readCloudClientToken(link)
    if (!token) return { ok: false, error: 'Saved token cannot be decrypted; pair again.' }
    try {
      const response = await fetch(`${baseUrl}${apiPath}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          ...extraHeaders,
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(timeoutMs),
      })
      return await parseJsonResponse(response)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const fetchCloudAttachmentBinary: CloudHttpProxy['fetchCloudAttachmentBinary'] = async (
    id,
    maxBytes
  ) => {
    const link = readCloudLink()
    if (!link) return { ok: false, error: 'This device is not paired' }
    const baseUrl = normalizeBaseUrl(link.baseUrl)
    if (!baseUrl) return { ok: false, error: 'Invalid cloud base URL' }
    const token = readCloudClientToken(link)
    if (!token) {
      return {
        ok: false,
        error: 'Cloud control credential missing or outdated; unpair and pair again.',
      }
    }
    try {
      const response = await fetch(`${baseUrl}/v1/attachments/${encodeURIComponent(id)}`, {
        method: 'GET',
        redirect: 'error',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined)
        return { ok: false, error: `HTTP ${response.status}` }
      }
      const contentLength = Number(response.headers?.get?.('content-length') ?? 0)
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel?.().catch(() => undefined)
        return { ok: false, error: 'Attachment exceeds maximum allowed download size' }
      }
      let bytes: Buffer
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            total += value.byteLength
            if (total > maxBytes) {
              await reader.cancel().catch(() => undefined)
              return { ok: false, error: 'Attachment exceeds maximum allowed download size' }
            }
            chunks.push(value)
          }
        } finally {
          reader.releaseLock?.()
        }
        bytes = Buffer.concat(chunks)
      } else {
        bytes = Buffer.from(await response.arrayBuffer())
      }
      if (bytes.length === 0) return { ok: false, error: 'Attachment file is empty' }
      if (bytes.length > maxBytes) {
        return { ok: false, error: 'Attachment exceeds maximum allowed download size' }
      }
      const contentType = String(response.headers?.get?.('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase()
      return { ok: true, bytes, contentType }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  return {
    cloudRequest,
    cloudBinaryUpload,
    fetchCloudAttachmentBinary,
    getAttachmentThumb,
    setAttachmentThumb,
    deleteAttachmentThumb,
    clearAttachmentThumbCache,
  }
}
