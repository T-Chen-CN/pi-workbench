/**
 * 云端文档文本提取独立工作线程（`worker_threads`）：
 * - 卸载重 CPU 的 PDF / DOCX / XLSX / PPTX / EPUB 解析到隔离线程，避免阻塞 HTTP/WS 事件循环；
 * - 强制单次 30s 硬超时（`worker.terminate()`）+ 192 MiB 堆上限 + 全局最多 2 并发；
 * - 单测环境注入自定义 `extractPdf` 或 TS 源码直跑时，在并发信号量保护下回退进程内执行。
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import {
  extractDocumentTextFromBuffer,
  type ExtractedBufferDocument,
  type ExtractPdfResult,
} from 'pi-bridge/documents'
import { extractCloudPdfText } from './cloud-pdf.js'

const MAX_CONCURRENT_EXTRACTIONS = 2
const DOC_EXTRACT_TIMEOUT_MS = 30_000
const WORKER_MAX_HEAP_MB = 192

let activeExtractions = 0
const waitQueue: Array<() => void> = []

async function withExtractionSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeExtractions >= MAX_CONCURRENT_EXTRACTIONS) {
    await new Promise<void>((resolve) => {
      waitQueue.push(resolve)
    })
  }
  activeExtractions += 1
  try {
    return await fn()
  } finally {
    activeExtractions -= 1
    const next = waitQueue.shift()
    next?.()
  }
}

interface DocExtractWorkerPayload {
  bytes: Uint8Array
  filename: string
  maxChars: number
}

interface DocExtractWorkerResponse {
  ok: boolean
  result?: ExtractedBufferDocument
  error?: string
}

export interface SafeDocExtractOptions {
  maxChars: number
  extractPdf?: (bytes: Buffer, maxPages: number, maxChars?: number) => Promise<ExtractPdfResult>
  timeoutMs?: number
}

/** 在并发信号量与隔离工作线程下安全提取文档文本 */
export async function extractDocumentSafely(
  bytes: Buffer,
  filename: string,
  options: SafeDocExtractOptions
): Promise<ExtractedBufferDocument> {
  return withExtractionSlot(async () => {
    const workerUrl = new URL('./doc-extract-worker.js', import.meta.url)
    const workerPath = fileURLToPath(workerUrl)
    const canUseWorker =
      isMainThread &&
      !options.extractPdf &&
      process.env.VITEST !== 'true' &&
      existsSync(workerPath)

    if (!canUseWorker) {
      return extractDocumentTextFromBuffer(bytes, filename, {
        extractPdf: options.extractPdf ?? extractCloudPdfText,
        maxChars: options.maxChars,
      })
    }

    const timeoutMs = options.timeoutMs ?? DOC_EXTRACT_TIMEOUT_MS
    return new Promise<ExtractedBufferDocument>((resolve, reject) => {
      let settled = false
      const worker = new Worker(workerUrl, {
        workerData: {
          bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          filename,
          maxChars: options.maxChars,
        } satisfies DocExtractWorkerPayload,
        resourceLimits: {
          maxOldGenerationSizeMb: WORKER_MAX_HEAP_MB,
        },
      })
      const finish = (cb: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cb()
      }
      const timer = setTimeout(() => {
        finish(() => {
          void worker.terminate().catch(() => undefined)
          reject(new Error(`Document extraction timed out after ${timeoutMs}ms.`))
        })
      }, timeoutMs)
      timer.unref?.()

      worker.once('message', (msg: DocExtractWorkerResponse) => {
        finish(() => {
          void worker.terminate().catch(() => undefined)
          if (msg.ok && msg.result) {
            resolve(msg.result)
          } else {
            reject(new Error(msg.error || 'Document extraction failed.'))
          }
        })
      })
      worker.once('error', (error) => {
        finish(() => {
          void worker.terminate().catch(() => undefined)
          reject(error)
        })
      })
      worker.once('exit', (code) => {
        finish(() => {
          reject(new Error(`Document extraction worker exited unexpectedly (code ${code}).`))
        })
      })
    })
  })
}

if (!isMainThread && parentPort) {
  const port = parentPort
  const payload = workerData as DocExtractWorkerPayload
  void (async () => {
    try {
      const result = await extractDocumentTextFromBuffer(
        Buffer.from(payload.bytes),
        payload.filename,
        {
          extractPdf: extractCloudPdfText,
          maxChars: payload.maxChars,
        }
      )
      port.postMessage({ ok: true, result } satisfies DocExtractWorkerResponse)
    } catch (error) {
      port.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies DocExtractWorkerResponse)
    }
  })()
}
