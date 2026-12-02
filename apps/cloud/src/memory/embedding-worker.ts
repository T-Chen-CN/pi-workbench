/**
 * 本地量化 ONNX Embedding 独立工作线程（Phase 2.3）。
 *
 * 在 `worker_threads` 中加载 `@huggingface/transformers`（INT8 量化），
 * 限制 ONNX 单线程执行避免 2 vCPU 抢占主线程 HTTP/WS 响应；
 * 模型权重缓存在 `${dataDir}/models`，不随发版产物打包。
 */

import { parentPort } from 'node:worker_threads'

export interface EmbeddingWorkerRequest {
  id: number
  type: 'init' | 'embed' | 'unload'
  model?: string
  cacheDir?: string
  hfEndpoint?: string | null
  texts?: string[]
}

export interface EmbeddingWorkerResponse {
  id: number
  ok: boolean
  vectors?: number[][]
  error?: string
}

type FeatureExtractionFn = (
  inputs: string | string[],
  options?: { pooling?: 'mean' | 'cls' | 'none'; normalize?: boolean }
) => Promise<{
  tolist?: () => unknown
  data?: Float32Array | number[]
  dims?: number[]
}>

let cachedModel: string | null = null
let cachedExtractor: FeatureExtractionFn | null = null

async function ensureExtractor(
  model: string,
  cacheDir?: string,
  hfEndpoint?: string | null
): Promise<FeatureExtractionFn> {
  if (cachedExtractor && cachedModel === model) {
    return cachedExtractor
  }
  const transformers = await import('@huggingface/transformers')
  const { env, pipeline } = transformers
  if (cacheDir) {
    env.cacheDir = cacheDir
  }
  env.allowLocalModels = true
  env.allowRemoteModels = true
  const rawHost = hfEndpoint?.trim() || process.env.HF_ENDPOINT?.trim() || ''
  if (rawHost) {
    env.remoteHost = rawHost.endsWith('/') ? rawHost : `${rawHost}/`
  }
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.numThreads = 1
  }
  const extractor = (await pipeline('feature-extraction', model, {
    dtype: 'q8',
    session_options: {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    },
  })) as unknown as FeatureExtractionFn
  cachedModel = model
  cachedExtractor = extractor
  return extractor
}

function normalizeVectors(output: {
  tolist?: () => unknown
  data?: Float32Array | number[]
  dims?: number[]
}, expectedCount: number): number[][] {
  if (typeof output.tolist === 'function') {
    const raw = output.tolist()
    if (Array.isArray(raw)) {
      if (raw.length > 0 && Array.isArray(raw[0])) {
        return (raw as unknown[]).map((row) =>
          Array.isArray(row) ? row.map((v) => Number(v) || 0) : []
        )
      }
      if (expectedCount === 1 && raw.every((v) => typeof v === 'number')) {
        return [raw.map((v) => Number(v) || 0)]
      }
    }
  }
  if (output.data && Array.isArray(output.dims) && output.dims.length === 2) {
    const rows = output.dims[0] ?? 0
    const cols = output.dims[1] ?? 0
    const result: number[][] = []
    for (let r = 0; r < rows; r += 1) {
      const slice: number[] = []
      const base = r * cols
      for (let c = 0; c < cols; c += 1) {
        slice.push(Number(output.data[base + c]) || 0)
      }
      result.push(slice)
    }
    return result
  }
  return []
}

const port = parentPort
if (port) {
  port.on('message', (msg: EmbeddingWorkerRequest) => {
    void (async () => {
      try {
        if (msg.type === 'unload') {
          cachedExtractor = null
          cachedModel = null
          port.postMessage({ id: msg.id, ok: true } satisfies EmbeddingWorkerResponse)
          return
        }
        const model = (msg.model ?? '').trim()
        if (!model) {
          port.postMessage({
            id: msg.id,
            ok: false,
            error: 'Embedding model is required',
          } satisfies EmbeddingWorkerResponse)
          return
        }
        const extractor = await ensureExtractor(model, msg.cacheDir, msg.hfEndpoint)
        if (msg.type === 'init') {
          port.postMessage({ id: msg.id, ok: true } satisfies EmbeddingWorkerResponse)
          return
        }
        const texts = Array.isArray(msg.texts) ? msg.texts.map((t) => String(t ?? '')) : []
        if (texts.length === 0) {
          port.postMessage({ id: msg.id, ok: true, vectors: [] } satisfies EmbeddingWorkerResponse)
          return
        }
        const pooling = model.toLowerCase().includes('bge') ? 'cls' : 'mean'
        const output = await extractor(texts, { pooling, normalize: true })
        const vectors = normalizeVectors(output, texts.length)
        port.postMessage({ id: msg.id, ok: true, vectors } satisfies EmbeddingWorkerResponse)
      } catch (error) {
        port.postMessage({
          id: msg.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        } satisfies EmbeddingWorkerResponse)
      }
    })()
  })
}
