/**
 * 云端语义记忆检索 Embedding 服务（Phase 2.3）。
 *
 * 默认 `local` 模式：通过 `worker_threads` 懒加载量化 ONNX 模型（默认 `Xenova/bge-small-zh-v1.5`），
 * 闲置 15 分钟自动销毁 Worker 回收内存；支持可选 `remote`（OpenAI 兼容 `/v1/embeddings`）与 `off`；
 * 任何加载/推理/网络异常均自动静默降级为关键词 + 时间衰减召回，绝不阻塞对话。
 */

import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { decryptSecret, encryptSecret, maskSecret } from '../secure/config-crypto.js'
import type { CloudEmbeddingConfigRecord, CloudStore } from '../store/store.js'
import type { CloudMemoryStore } from './memory-store.js'
import type { EmbeddingWorkerRequest, EmbeddingWorkerResponse } from './embedding-worker.js'

export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'Xenova/bge-small-zh-v1.5'
export const DEFAULT_EMBEDDING_IDLE_UNLOAD_MS = 15 * 60 * 1000
const LOCAL_QUERY_TIMEOUT_MS = 400
const REMOTE_QUERY_TIMEOUT_MS = 2_000
const WORKER_LOAD_TIMEOUT_MS = 120_000
const REMOTE_TIMEOUT_MS = 12_000
const MAX_QUERY_CHARS = 1_000
const WORKER_MAX_HEAP_MB = 256
const WARMUP_BACKOFF_BASE_MS = 30_000
const WARMUP_BACKOFF_MAX_MS = 10 * 60 * 1000
const ATTACHED_DOC_BLOCK_RE =
  /\n*\[UNTRUSTED ATTACHED DOCUMENT CONTENT[^\n]*\n<(attached-document-data-[a-f0-9]+)>[\s\S]*?<\/\1>/g

function sanitizeEmbeddingQueryText(raw: string): string {
  const stripped = raw.replace(ATTACHED_DOC_BLOCK_RE, '').trim()
  if (stripped.length <= MAX_QUERY_CHARS) return stripped
  let end = MAX_QUERY_CHARS
  const last = stripped.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return stripped.slice(0, end)
}

function isBlockedMetadataUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    if (!host) return true
    return (
      host === 'metadata.google.internal' ||
      host === 'metadata.goog' ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:169.254.')
    )
  } catch {
    return true
  }
}

export interface CloudEmbeddingStatus {
  provider: 'local' | 'remote' | 'off'
  localModel: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  hasRemoteKey: boolean
  remoteKeyMask?: string | null
  status: 'ready' | 'loading' | 'idle' | 'error' | 'off'
  indexedCount: number
  totalMemories: number
  lastError?: string | null
}

export interface SaveCloudEmbeddingConfigInput {
  provider?: 'local' | 'remote' | 'off'
  localModel?: string
  hfEndpoint?: string | null
  remoteBaseUrl?: string | null
  remoteModel?: string | null
  remoteApiKey?: string | null
  clearRemoteApiKey?: boolean
}

export interface CloudEmbeddingServiceOptions {
  dataDir: string
  store: CloudStore
  memoryStore: CloudMemoryStore
  encryptionKey: Buffer
  idleUnloadMs?: number
  /** 测试注入确定性向量器（绕开真实 Worker 与外网下载） */
  embedTexts?: (texts: string[], model: string) => Promise<Float32Array[]>
  /** 测试覆盖远端 fetch 实现 */
  fetchImpl?: typeof fetch
  /** 禁用真实本地 ONNX 下载（测试环境默认跳过外网） */
  disableLocalDownload?: boolean
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

/** 余弦相似度（归一化向量点积退化，防零向量除零） */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (denom <= 0) return 0
  return Math.max(-1, Math.min(1, dot / denom))
}

function normalizeModelSlug(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return DEFAULT_LOCAL_EMBEDDING_MODEL
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s.slice(0, 120)
  return DEFAULT_LOCAL_EMBEDDING_MODEL
}

function normalizeOptionalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return trimmed.replace(/\/+$/, '').slice(0, 300)
  } catch {
    return null
  }
}

export class CloudEmbeddingService {
  private readonly modelsDir: string
  private readonly idleUnloadMs: number
  private readonly disableLocalDownload: boolean
  private worker: Worker | null = null
  private workerModel: string | null = null
  private workerReady = false
  private workerEpoch = 0
  private loadingPromise: Promise<boolean> | null = null
  private warmupFailures = 0
  private warmupBackoffUntil = 0
  private status: CloudEmbeddingStatus['status'] = 'idle'
  private lastError: string | null = null
  private nextReqId = 1
  private readonly pending = new Map<
    number,
    {
      epoch: number
      resolve: (res: EmbeddingWorkerResponse) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private indexingPromise: Promise<number> | null = null
  private disposed = false

  constructor(private readonly options: CloudEmbeddingServiceOptions) {
    this.modelsDir = path.join(options.dataDir, 'models')
    this.idleUnloadMs =
      typeof options.idleUnloadMs === 'number' && Number.isFinite(options.idleUnloadMs)
        ? Math.max(50, options.idleUnloadMs)
        : DEFAULT_EMBEDDING_IDLE_UNLOAD_MS
    this.disableLocalDownload =
      options.disableLocalDownload ?? (process.env.VITEST === 'true' && !options.embedTexts)
  }

  getConfig(): CloudEmbeddingConfigRecord {
    const saved = this.options.store.getEmbeddingConfig()
    if (saved) {
      return {
        provider:
          saved.provider === 'remote' || saved.provider === 'off' ? saved.provider : 'local',
        localModel: normalizeModelSlug(saved.localModel),
        hfEndpoint: saved.hfEndpoint ?? null,
        remoteBaseUrl: saved.remoteBaseUrl ?? null,
        remoteModel: saved.remoteModel ?? null,
        remoteApiKeyCipher: saved.remoteApiKeyCipher ?? null,
        updatedAt: saved.updatedAt ?? 0,
      }
    }
    return {
      provider: 'local',
      localModel: DEFAULT_LOCAL_EMBEDDING_MODEL,
      hfEndpoint: process.env.HF_ENDPOINT?.trim() || null,
      remoteBaseUrl: null,
      remoteModel: null,
      remoteApiKeyCipher: null,
      updatedAt: 0,
    }
  }

  activeModelKey(): string | null {
    const cfg = this.getConfig()
    if (cfg.provider === 'off') return null
    if (cfg.provider === 'remote') {
      return cfg.remoteModel?.trim() ? `remote:${cfg.remoteModel.trim()}` : null
    }
    return cfg.localModel
  }

  getStatus(): CloudEmbeddingStatus {
    const cfg = this.getConfig()
    const modelKey = this.activeModelKey()
    const indexedCount = modelKey
      ? typeof this.options.store.countMemoryEmbeddingsByModel === 'function'
        ? this.options.store.countMemoryEmbeddingsByModel(modelKey)
        : this.options.store.listMemoryEmbeddingsByModel(modelKey).length
      : 0
    const totalMemories =
      typeof this.options.store.countMemories === 'function'
        ? this.options.store.countMemories()
        : this.options.memoryStore.listMemories().length
    let remoteKeyMask: string | null = null
    if (cfg.remoteApiKeyCipher) {
      try {
        remoteKeyMask = maskSecret(decryptSecret(cfg.remoteApiKeyCipher, this.options.encryptionKey))
      } catch {
        remoteKeyMask = '****'
      }
    }
    const effectiveStatus: CloudEmbeddingStatus['status'] =
      cfg.provider === 'off'
        ? 'off'
        : cfg.provider === 'remote'
          ? cfg.remoteBaseUrl && cfg.remoteModel
            ? this.lastError
              ? 'error'
              : 'ready'
            : 'idle'
          : this.status

    return {
      provider: cfg.provider,
      localModel: cfg.localModel,
      hfEndpoint: cfg.hfEndpoint ?? null,
      remoteBaseUrl: cfg.remoteBaseUrl ?? null,
      remoteModel: cfg.remoteModel ?? null,
      hasRemoteKey: Boolean(cfg.remoteApiKeyCipher),
      remoteKeyMask,
      status: effectiveStatus,
      indexedCount,
      totalMemories,
      lastError: this.lastError,
    }
  }

  async saveConfig(input: SaveCloudEmbeddingConfigInput): Promise<CloudEmbeddingStatus> {
    const current = this.getConfig()
    const nextProvider =
      input.provider === 'local' || input.provider === 'remote' || input.provider === 'off'
        ? input.provider
        : current.provider
    const nextLocalModel =
      input.localModel !== undefined ? normalizeModelSlug(input.localModel) : current.localModel
    const nextHfEndpoint =
      input.hfEndpoint !== undefined ? normalizeOptionalUrl(input.hfEndpoint) : current.hfEndpoint
    const nextRemoteBaseUrl =
      input.remoteBaseUrl !== undefined
        ? normalizeOptionalUrl(input.remoteBaseUrl)
        : current.remoteBaseUrl
    const nextRemoteModel =
      input.remoteModel !== undefined
        ? typeof input.remoteModel === 'string' && input.remoteModel.trim()
          ? input.remoteModel.trim().slice(0, 120)
          : null
        : current.remoteModel

    let nextCipher = current.remoteApiKeyCipher ?? null
    if (input.clearRemoteApiKey) {
      nextCipher = null
    } else if (typeof input.remoteApiKey === 'string' && input.remoteApiKey.trim()) {
      nextCipher = encryptSecret(input.remoteApiKey.trim(), this.options.encryptionKey)
    }

    const modelChanged =
      nextProvider !== current.provider ||
      nextLocalModel !== current.localModel ||
      nextHfEndpoint !== current.hfEndpoint

    this.options.store.saveEmbeddingConfig({
      provider: nextProvider,
      localModel: nextLocalModel,
      hfEndpoint: nextHfEndpoint,
      remoteBaseUrl: nextRemoteBaseUrl,
      remoteModel: nextRemoteModel,
      remoteApiKeyCipher: nextCipher,
      updatedAt: Date.now(),
    })

    this.lastError = null
    this.warmupFailures = 0
    this.warmupBackoffUntil = 0
    if (modelChanged || nextProvider !== 'local') {
      await this.unload()
    }
    return this.getStatus()
  }

  /** 主动预热（加载本地模型并增量索引未建索引的记忆） */
  async warmup(): Promise<{ ok: boolean; status: CloudEmbeddingStatus; indexed: number; error?: string }> {
    const cfg = this.getConfig()
    if (cfg.provider === 'off') {
      return { ok: true, status: this.getStatus(), indexed: 0 }
    }
    this.warmupFailures = 0
    this.warmupBackoffUntil = 0
    if (cfg.provider === 'local') {
      const ready = await this.ensureLocalReady()
      if (!ready) {
        return {
          ok: false,
          status: this.getStatus(),
          indexed: 0,
          error: this.lastError ?? 'Failed to initialize local embedding model',
        }
      }
    }
    const indexed = await this.indexMissingMemories(64)
    return { ok: true, status: this.getStatus(), indexed }
  }

  /** 主动释放本地 Worker 与模型内存 */
  async unload(): Promise<void> {
    this.clearIdleTimer()
    this.workerEpoch += 1
    const w = this.worker
    this.worker = null
    this.workerModel = null
    this.workerReady = false
    if (this.status !== 'error') {
      this.status = this.getConfig().provider === 'off' ? 'off' : 'idle'
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Embedding worker unloaded'))
      this.pending.delete(id)
    }
    if (w) {
      try {
        await w.terminate()
      } catch {
        // ignore termination failure
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.unload()
  }

  /** 为尚未建立向量的记忆后台增量补建索引（事务批量写入 + 模型版本校验 + 失败静默降级） */
  async indexMissingMemories(batchLimit = 24): Promise<number> {
    if (this.disposed) return 0
    if (this.indexingPromise) return this.indexingPromise
    const cfg = this.getConfig()
    const modelKey = this.activeModelKey()
    if (!modelKey || cfg.provider === 'off') return 0
    if (cfg.provider === 'local' && this.disableLocalDownload) return 0
    if (cfg.provider === 'local' && !this.options.embedTexts && Date.now() < this.warmupBackoffUntil) {
      return 0
    }

    this.indexingPromise = (async () => {
      try {
        const missingIds = this.options.store.listMemoryIdsMissingEmbedding(modelKey, batchLimit)
        if (missingIds.length === 0) return 0
        const targets = missingIds
          .map((id) => this.options.memoryStore.findMemory(id))
          .filter((item): item is NonNullable<typeof item> => Boolean(item && item.content.trim()))
        if (targets.length === 0) return 0

        const texts = targets.map((m) =>
          m.tags.length > 0 ? `${m.content} [${m.tags.join(', ')}]` : m.content
        )
        const vectors = await this.embed(texts, WORKER_LOAD_TIMEOUT_MS)
        if (!vectors || vectors.length !== targets.length) return 0
        // 若向量计算期间用户切换了模型，放弃落库避免写脏旧向量
        if (this.disposed || this.activeModelKey() !== modelKey) return 0
        const now = Date.now()
        const batch: Array<{
          memoryId: string
          vector: Float32Array
          model: string
          updatedAt: number
        }> = []
        for (let i = 0; i < targets.length; i += 1) {
          const vec = vectors[i]
          if (vec && vec.length > 0) {
            batch.push({ memoryId: targets[i]!.id, vector: vec, model: modelKey, updatedAt: now })
          }
        }
        if (batch.length > 0) {
          if (typeof this.options.store.setMemoryEmbeddingsBatch === 'function') {
            this.options.store.setMemoryEmbeddingsBatch(batch)
          } else {
            for (const entry of batch) {
              this.options.store.setMemoryEmbedding(entry.memoryId, entry.vector, modelKey, now)
            }
          }
        }
        return batch.length
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        this.options.logger?.warn('[cloud] embedding index batch failed:', error)
        return 0
      } finally {
        this.indexingPromise = null
      }
    })()

    return this.indexingPromise
  }

  /**
   * 针对单条查询文本计算已有向量记忆的余弦相似度分表（0..1）。
   * - 无索引记忆时 0ms 直接返回空表（绝不触发无意义的冷启动）
   * - 本地模型未预热时先判断就绪态（绝不先读全表 BLOB），异步预热并退回 2-gram 召回
   * - 本地超时 400ms、远端超时 2000ms，超时静默降级
   */
  async scoreMemoriesForQuery(
    queryText: string,
    options: { timeoutMs?: number } = {}
  ): Promise<ReadonlyMap<string, number>> {
    const empty = new Map<string, number>()
    if (this.disposed) return empty
    const query = sanitizeEmbeddingQueryText(queryText)
    if (!query) return empty

    const cfg = this.getConfig()
    const modelKey = this.activeModelKey()
    if (!modelKey || cfg.provider === 'off') return empty

    const indexedCount =
      typeof this.options.store.countMemoryEmbeddingsByModel === 'function'
        ? this.options.store.countMemoryEmbeddingsByModel(modelKey)
        : this.options.store.listMemoryEmbeddingsByModel(modelKey).length
    if (indexedCount === 0) {
      return empty
    }

    if (cfg.provider === 'local' && !this.options.embedTexts && !this.workerReady) {
      if (!this.disableLocalDownload && !this.loadingPromise && Date.now() >= this.warmupBackoffUntil) {
        void this.ensureLocalReady().catch(() => undefined)
      }
      return empty
    }

    const defaultTimeout = cfg.provider === 'remote' ? REMOTE_QUERY_TIMEOUT_MS : LOCAL_QUERY_TIMEOUT_MS
    try {
      const vectors = await this.embed([query], options.timeoutMs ?? defaultTimeout)
      const qVec = vectors?.[0]
      if (!qVec || qVec.length === 0) return empty
      const rows = this.options.store.listMemoryEmbeddingsByModel(modelKey)
      const scores = new Map<string, number>()
      for (const row of rows) {
        const sim = cosineSimilarity(qVec, row.vector)
        if (sim > 0) {
          scores.set(row.memoryId, sim)
        }
      }
      return scores
    } catch {
      return empty
    }
  }

  private touchIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.worker && !this.workerReady) return
    this.idleTimer = setTimeout(() => {
      void this.unload()
    }, this.idleUnloadMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private async embed(texts: string[], timeoutMs: number): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    const cfg = this.getConfig()
    const modelKey = this.activeModelKey()
    if (!modelKey || cfg.provider === 'off') return null

    if (this.options.embedTexts && cfg.provider === 'local') {
      this.status = 'ready'
      this.workerReady = true
      this.touchIdleTimer()
      return this.options.embedTexts(texts, cfg.localModel)
    }

    if (cfg.provider === 'remote') {
      return this.embedRemote(cfg, texts, timeoutMs)
    }

    if (this.disableLocalDownload) return null
    const ready = await this.ensureLocalReady()
    if (!ready) return null
    const res = await this.sendWorkerRequest(
      {
        type: 'embed',
        model: cfg.localModel,
        cacheDir: this.modelsDir,
        hfEndpoint: cfg.hfEndpoint,
        texts,
      },
      timeoutMs
    )
    this.touchIdleTimer()
    if (!res.ok || !Array.isArray(res.vectors)) {
      this.lastError = res.error ?? 'Embedding worker returned invalid vectors'
      return null
    }
    return res.vectors.map((row) => Float32Array.from(row))
  }

  private async embedRemote(
    cfg: CloudEmbeddingConfigRecord,
    texts: string[],
    timeoutMs = REMOTE_TIMEOUT_MS
  ): Promise<Float32Array[] | null> {
    if (!cfg.remoteBaseUrl || !cfg.remoteModel) return null
    if (isBlockedMetadataUrl(cfg.remoteBaseUrl)) {
      throw new Error('Blocked remote embedding endpoint URL')
    }
    let apiKey = ''
    if (cfg.remoteApiKeyCipher) {
      apiKey = decryptSecret(cfg.remoteApiKeyCipher, this.options.encryptionKey)
    }
    const base = cfg.remoteBaseUrl.replace(/\/+$/, '')
    const url = base.endsWith('/embeddings')
      ? base
      : base.endsWith('/v1')
        ? `${base}/embeddings`
        : `${base}/v1/embeddings`
    const fetchFn = this.options.fetchImpl ?? fetch
    const effectiveTimeoutMs = Math.max(100, Math.min(REMOTE_TIMEOUT_MS, Math.floor(timeoutMs)))
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model: cfg.remoteModel, input: texts }),
      redirect: 'error',
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      const msg = `Remote embedding HTTP ${response.status}`
      this.lastError = msg
      throw new Error(msg)
    }
    const payload = (await response.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>
    }
    if (!Array.isArray(payload.data)) {
      throw new Error('Remote embedding returned unexpected payload')
    }
    const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    this.lastError = null
    return sorted.map((item) => Float32Array.from(Array.isArray(item.embedding) ? item.embedding : []))
  }

  private async ensureLocalReady(): Promise<boolean> {
    if (this.disposed) return false
    const cfg = this.getConfig()
    if (this.options.embedTexts) {
      this.workerReady = true
      this.status = 'ready'
      this.touchIdleTimer()
      return true
    }
    if (this.disableLocalDownload) return false
    if (this.worker && this.workerReady && this.workerModel === cfg.localModel) {
      this.touchIdleTimer()
      return true
    }
    if (this.loadingPromise) return this.loadingPromise

    this.status = 'loading'
    this.lastError = null
    this.loadingPromise = (async () => {
      try {
        await this.spawnWorkerIfNeeded(cfg.localModel)
        const res = await this.sendWorkerRequest(
          {
            type: 'init',
            model: cfg.localModel,
            cacheDir: this.modelsDir,
            hfEndpoint: cfg.hfEndpoint,
          },
          WORKER_LOAD_TIMEOUT_MS
        )
        if (!res.ok) {
          this.status = 'error'
          this.lastError = res.error ?? 'Failed to load local ONNX model'
          this.workerReady = false
          this.recordWarmupFailure()
          return false
        }
        this.workerReady = true
        this.status = 'ready'
        this.warmupFailures = 0
        this.warmupBackoffUntil = 0
        this.touchIdleTimer()
        this.options.logger?.info(`[cloud] local embedding model ready (${cfg.localModel})`)
        return true
      } catch (error) {
        this.status = 'error'
        this.lastError = error instanceof Error ? error.message : String(error)
        this.workerReady = false
        this.recordWarmupFailure()
        this.options.logger?.warn('[cloud] local embedding warmup failed:', error)
        return false
      } finally {
        this.loadingPromise = null
      }
    })()

    return this.loadingPromise
  }

  private recordWarmupFailure(): void {
    this.warmupFailures = Math.min(this.warmupFailures + 1, 6)
    const delay = Math.min(
      WARMUP_BACKOFF_MAX_MS,
      WARMUP_BACKOFF_BASE_MS * 2 ** Math.max(0, this.warmupFailures - 1)
    )
    this.warmupBackoffUntil = Date.now() + delay
  }

  private rejectPendingForEpoch(epoch: number, error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.epoch !== epoch) continue
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  private async spawnWorkerIfNeeded(model: string): Promise<void> {
    if (this.worker && this.workerModel === model) return
    await this.unload()
    const workerUrl = new URL('./embedding-worker.js', import.meta.url)
    const workerPath = fileURLToPath(workerUrl)
    if (!existsSync(workerPath)) {
      throw new Error(`Compiled embedding worker not found at ${workerPath}`)
    }
    const epoch = ++this.workerEpoch
    const worker = new Worker(workerUrl, {
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_HEAP_MB },
    })
    worker.unref()
    worker.on('message', (msg: EmbeddingWorkerResponse) => {
      const entry = this.pending.get(msg.id)
      if (!entry || entry.epoch !== epoch) return
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)
      entry.resolve(msg)
    })
    worker.on('error', (error) => {
      if (this.worker === worker) {
        this.worker = null
        this.workerModel = null
        this.workerReady = false
        this.lastError = error.message
        this.status = 'error'
      }
      this.rejectPendingForEpoch(epoch, error)
    })
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = null
        this.workerModel = null
        this.workerReady = false
        if (this.status !== 'error') {
          this.status = this.getConfig().provider === 'off' ? 'off' : 'idle'
        }
      }
      this.rejectPendingForEpoch(
        epoch,
        new Error(`Embedding worker exited unexpectedly (code ${code})`)
      )
    })
    this.worker = worker
    this.workerModel = model
  }

  private sendWorkerRequest(
    payload: Omit<EmbeddingWorkerRequest, 'id'>,
    timeoutMs: number
  ): Promise<EmbeddingWorkerResponse> {
    const worker = this.worker
    if (!worker) {
      return Promise.reject(new Error('Embedding worker is not running'))
    }
    const epoch = this.workerEpoch
    const id = this.nextReqId++
    return new Promise<EmbeddingWorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Embedding worker request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { epoch, resolve, reject, timer })
      worker.postMessage({ ...payload, id } satisfies EmbeddingWorkerRequest)
    })
  }
}
