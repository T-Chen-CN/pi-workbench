/**
 * 云端语音消息服务（Phase 4 — 微信式语音条 STT + TTS 磁盘缓存）。
 *
 * - 支持任意 OpenAI 兼容语音接口（`/audio/transcriptions` 与 `/audio/speech`），默认可选复用已保存的 OpenAI 云端密钥；
 * - API Key 经 AES-256-GCM 密文落盘 `kv_state`，响应与日志只返回掩码；
 * - TTS 合成音频按 `sha256(model + voice + speed + text)` 缓存至 `${dataDir}/voice-cache/`，二次播放零费用即时命中。
 */

import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { stripCompanionSplitMarkers } from 'pi-bridge'
import { decryptSecret, encryptSecret, maskSecret } from '../secure/config-crypto.js'
import type { CloudStore, CloudVoiceConfigRecord } from '../store/store.js'

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_STT_MODEL = 'whisper-1'
const DEFAULT_TTS_MODEL = 'tts-1'
const DEFAULT_VOICE = 'alloy'
const VOICE_REQUEST_TIMEOUT_MS = 30_000
const MAX_TTS_CHARS = 2_000
const MAX_TTS_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_STT_RESPONSE_BYTES = 256 * 1024
const MAX_CONCURRENT_VOICE_REQUESTS = 4
/** TTS 磁盘缓存默认保留 7 天，并受 200 MiB LRU 硬上限保护 */
export const DEFAULT_VOICE_CACHE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_VOICE_CACHE_MAX_BYTES = 200 * 1024 * 1024

export interface CloudVoiceConfigView {
  enabled: boolean
  baseUrl?: string | null
  sttModel: string
  ttsModel: string
  defaultVoice: string
  hasApiKey: boolean
  apiKeyMask?: string | null
  reuseCloudKey: boolean
}

export interface SaveCloudVoiceConfigInput {
  enabled?: boolean
  baseUrl?: string | null
  sttModel?: string
  ttsModel?: string
  defaultVoice?: string
  apiKey?: string | null
  clearApiKey?: boolean
  reuseCloudKey?: boolean
}

export interface CloudVoiceServiceOptions {
  dataDir: string
  store: CloudStore
  encryptionKey: Buffer
  fetchImpl?: typeof fetch
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

function isBlockedMetadataUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (!host) return true
    if (
      host === 'metadata.google.internal' ||
      host === 'metadata.goog' ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:169.254.')
    ) {
      return true
    }
    return false
  } catch {
    return true
  }
}

function clipCodePointSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

async function readResponseBytesWithCap(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Voice upstream response exceeds ${maxBytes} bytes limit`)
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > maxBytes) {
      throw new Error(`Voice upstream response exceeds ${maxBytes} bytes limit`)
    }
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`Voice upstream response exceeds ${maxBytes} bytes limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

function normalizeOptionalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (isBlockedMetadataUrl(trimmed)) return null
    return trimmed.replace(/\/+$/, '').slice(0, 300)
  } catch {
    return null
  }
}

export class CloudVoiceService {
  private readonly cacheDir: string
  private readonly inflightTts = new Map<
    string,
    Promise<{ bytes: Buffer; mimeType: string; cached: boolean }>
  >()
  private activeRequests = 0
  private readonly requestWaiters: Array<() => void> = []

  constructor(private readonly options: CloudVoiceServiceOptions) {
    this.cacheDir = path.join(options.dataDir, 'voice-cache')
  }

  private async withRequestSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeRequests >= MAX_CONCURRENT_VOICE_REQUESTS) {
      await new Promise<void>((resolve) => {
        this.requestWaiters.push(resolve)
      })
    }
    this.activeRequests += 1
    try {
      return await fn()
    } finally {
      this.activeRequests -= 1
      this.requestWaiters.shift()?.()
    }
  }

  getConfig(): CloudVoiceConfigRecord {
    const saved = this.options.store.getVoiceConfig()
    if (saved) {
      return {
        enabled: Boolean(saved.enabled),
        baseUrl: saved.baseUrl ?? null,
        sttModel: saved.sttModel?.trim() || DEFAULT_STT_MODEL,
        ttsModel: saved.ttsModel?.trim() || DEFAULT_TTS_MODEL,
        defaultVoice: saved.defaultVoice?.trim() || DEFAULT_VOICE,
        apiKeyCipher: saved.apiKeyCipher ?? null,
        reuseCloudKey: saved.reuseCloudKey !== false,
        updatedAt: saved.updatedAt ?? 0,
      }
    }
    return {
      enabled: false,
      baseUrl: null,
      sttModel: DEFAULT_STT_MODEL,
      ttsModel: DEFAULT_TTS_MODEL,
      defaultVoice: DEFAULT_VOICE,
      apiKeyCipher: null,
      reuseCloudKey: true,
      updatedAt: 0,
    }
  }

  getConfigView(): CloudVoiceConfigView {
    const cfg = this.getConfig()
    let apiKeyMask: string | null = null
    if (cfg.apiKeyCipher) {
      try {
        apiKeyMask = maskSecret(decryptSecret(cfg.apiKeyCipher, this.options.encryptionKey))
      } catch {
        apiKeyMask = '****'
      }
    }
    const cloudKeyAvailable = cfg.reuseCloudKey && Boolean(this.resolveCloudOpenAiKey())
    return {
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      sttModel: cfg.sttModel,
      ttsModel: cfg.ttsModel,
      defaultVoice: cfg.defaultVoice,
      hasApiKey: Boolean(cfg.apiKeyCipher) || cloudKeyAvailable,
      apiKeyMask,
      reuseCloudKey: cfg.reuseCloudKey,
    }
  }

  saveConfig(input: SaveCloudVoiceConfigInput): CloudVoiceConfigView {
    const current = this.getConfig()
    let nextCipher = current.apiKeyCipher
    if (input.clearApiKey) {
      nextCipher = null
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      nextCipher = encryptSecret(input.apiKey.trim(), this.options.encryptionKey)
    }

    const next: CloudVoiceConfigRecord = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
      baseUrl: input.baseUrl !== undefined ? normalizeOptionalUrl(input.baseUrl) : current.baseUrl,
      sttModel:
        typeof input.sttModel === 'string' && input.sttModel.trim()
          ? input.sttModel.trim().slice(0, 120)
          : current.sttModel,
      ttsModel:
        typeof input.ttsModel === 'string' && input.ttsModel.trim()
          ? input.ttsModel.trim().slice(0, 120)
          : current.ttsModel,
      defaultVoice:
        typeof input.defaultVoice === 'string' && input.defaultVoice.trim()
          ? input.defaultVoice.trim().slice(0, 80)
          : current.defaultVoice,
      apiKeyCipher: nextCipher,
      reuseCloudKey:
        typeof input.reuseCloudKey === 'boolean' ? input.reuseCloudKey : current.reuseCloudKey,
      updatedAt: Date.now(),
    }
    this.options.store.saveVoiceConfig(next)
    return this.getConfigView()
  }

  isConfigured(): boolean {
    const cfg = this.getConfig()
    if (!cfg.enabled) return false
    return Boolean(this.resolveApiKey(cfg) || cfg.baseUrl)
  }

  private resolveCloudOpenAiKey(): string | null {
    const cloudCfg = this.options.store.getCloudConfig()
    if (!cloudCfg || cloudCfg.providerId !== 'openai') return null
    try {
      const parsed = JSON.parse(
        decryptSecret(cloudCfg.credentialCipher, this.options.encryptionKey)
      ) as { type?: string; key?: string }
      if (parsed.type === 'api_key' && typeof parsed.key === 'string' && parsed.key.trim()) {
        return parsed.key.trim()
      }
    } catch {
      // ignore invalid cloud cipher
    }
    return null
  }

  private resolveApiKey(cfg: CloudVoiceConfigRecord): string {
    if (cfg.apiKeyCipher) {
      try {
        return decryptSecret(cfg.apiKeyCipher, this.options.encryptionKey)
      } catch {
        return ''
      }
    }
    if (cfg.reuseCloudKey) {
      return this.resolveCloudOpenAiKey() ?? ''
    }
    return ''
  }

  private resolveEndpoint(cfg: CloudVoiceConfigRecord, suffix: string): string {
    const base = (cfg.baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '')
    if (base.endsWith('/v1')) return `${base}${suffix}`
    return `${base}/v1${suffix}`
  }

  async transcribeAudio(input: {
    bytes: Buffer
    filename: string
    mimeType: string
  }): Promise<string> {
    const cfg = this.getConfig()
    if (!cfg.enabled) {
      throw new Error('Voice service is disabled')
    }
    const apiKey = this.resolveApiKey(cfg)
    if (!apiKey && !cfg.baseUrl) {
      throw new Error('Voice API key is not configured')
    }

    const url = this.resolveEndpoint(cfg, '/audio/transcriptions')
    if (isBlockedMetadataUrl(url)) {
      throw new Error('Blocked voice endpoint URL')
    }
    return this.withRequestSlot(async () => {
      const form = new FormData()
      const blob = new Blob([new Uint8Array(input.bytes)], { type: input.mimeType || 'audio/webm' })
      form.append('file', blob, input.filename || 'voice.webm')
      form.append('model', cfg.sttModel)

      const fetchFn = this.options.fetchImpl ?? fetch
      const response = await fetchFn(url, {
        method: 'POST',
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined,
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(VOICE_REQUEST_TIMEOUT_MS),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`STT request failed with HTTP ${response.status}`)
      }
      const rawBuf = await readResponseBytesWithCap(response, MAX_STT_RESPONSE_BYTES)
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('application/json')) {
        const data = JSON.parse(rawBuf.toString('utf8')) as { text?: unknown }
        return typeof data.text === 'string' ? data.text.trim() : ''
      }
      return rawBuf.toString('utf8').trim()
    })
  }

  async synthesizeSpeech(input: {
    text: string
    voiceId?: string
    speed?: number
  }): Promise<{ bytes: Buffer; mimeType: string; cached: boolean }> {
    const cfg = this.getConfig()
    if (!cfg.enabled) {
      throw new Error('Voice service is disabled')
    }
    const cleanText = clipCodePointSafe(stripCompanionSplitMarkers(input.text), MAX_TTS_CHARS).trim()
    if (!cleanText) {
      throw new Error('Text is required for speech synthesis')
    }
    const voice = input.voiceId?.trim() || cfg.defaultVoice
    const speed =
      typeof input.speed === 'number' && Number.isFinite(input.speed)
        ? Math.max(0.5, Math.min(2.0, Math.round(input.speed * 100) / 100))
        : 1.0
    const baseKey = (cfg.baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '')

    const cacheKey = createHash('sha256')
      .update(`${baseKey}|${cfg.ttsModel}|${voice}|${speed}|${cleanText}`)
      .digest('hex')
    const cacheFile = path.join(this.cacheDir, `${cacheKey}.mp3`)
    try {
      const cachedBytes = await fs.readFile(cacheFile)
      if (cachedBytes.length > 0) {
        const nowSec = Date.now() / 1000
        void fs.utimes(cacheFile, nowSec, nowSec).catch(() => undefined)
        return { bytes: cachedBytes, mimeType: 'audio/mpeg', cached: true }
      }
    } catch {
      // cache miss
    }

    const existing = this.inflightTts.get(cacheKey)
    if (existing) {
      return existing
    }

    const apiKey = this.resolveApiKey(cfg)
    if (!apiKey && !cfg.baseUrl) {
      throw new Error('Voice API key is not configured')
    }
    const url = this.resolveEndpoint(cfg, '/audio/speech')
    if (isBlockedMetadataUrl(url)) {
      throw new Error('Blocked voice endpoint URL')
    }

    const task = this.withRequestSlot(async () => {
      const fetchFn = this.options.fetchImpl ?? fetch
      const response = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: cfg.ttsModel,
          voice,
          speed,
          input: cleanText,
          response_format: 'mp3',
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(VOICE_REQUEST_TIMEOUT_MS),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`TTS request failed with HTTP ${response.status}`)
      }
      const bytes = await readResponseBytesWithCap(response, MAX_TTS_RESPONSE_BYTES)
      if (bytes.length === 0) {
        throw new Error('TTS returned empty audio')
      }
      await fs.mkdir(this.cacheDir, { recursive: true })
      const tmpFile = path.join(
        this.cacheDir,
        `.${cacheKey}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      )
      try {
        await fs.writeFile(tmpFile, bytes)
        await fs.rename(tmpFile, cacheFile)
      } catch {
        await fs.unlink(tmpFile).catch(() => undefined)
      }
      return { bytes, mimeType: 'audio/mpeg', cached: false }
    })

    this.inflightTts.set(cacheKey, task)
    const cleanup = () => {
      if (this.inflightTts.get(cacheKey) === task) {
        this.inflightTts.delete(cacheKey)
      }
    }
    void task.then(cleanup, cleanup)
    return task
  }

  /** 按保留期（默认 7 天）与容量上限（默认 200 MiB LRU）清理 `voice-cache/` */
  async pruneCache(
    maxAgeMs = DEFAULT_VOICE_CACHE_RETENTION_MS,
    maxBytes = DEFAULT_VOICE_CACHE_MAX_BYTES,
    now = Date.now()
  ): Promise<number> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.cacheDir)
    } catch {
      return 0
    }
    const cutoff = now - maxAgeMs
    const tmpCutoff = now - 10 * 60 * 1000
    const retained: Array<{ filePath: string; size: number; mtimeMs: number }> = []
    let totalBytes = 0
    let removed = 0

    for (const name of entries) {
      const filePath = path.join(this.cacheDir, name)
      let stat
      try {
        stat = await fs.lstat(filePath)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      if (name.endsWith('.tmp') && stat.mtimeMs < tmpCutoff) {
        await fs.unlink(filePath).catch(() => undefined)
        removed += 1
        continue
      }
      if (!name.endsWith('.mp3')) continue
      if (stat.mtimeMs < cutoff) {
        await fs.unlink(filePath).catch(() => undefined)
        removed += 1
        continue
      }
      retained.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs })
      totalBytes += stat.size
    }

    if (totalBytes > maxBytes) {
      retained.sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const item of retained) {
        if (totalBytes <= maxBytes) break
        await fs.unlink(item.filePath).catch(() => undefined)
        totalBytes -= item.size
        removed += 1
      }
    }
    return removed
  }
}
