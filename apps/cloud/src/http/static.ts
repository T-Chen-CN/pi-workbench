/**
 * Web 客户端静态文件服务（D-19 修订版 / D-26）。
 *
 * 本地由 Vite + React 构建纯静态产物到 `apps/cloud/web-dist/`（部署包位于 `web/`），
 * 服务器端零构建、固定白名单路由与严格单段 `/assets/<file>` 校验，彻底防路径穿越并强制 CSP。
 */

import { createHash } from 'crypto'
import { existsSync, promises as fs } from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import type { ServerResponse } from 'http'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * 默认静态产物目录：
 * - 生产运行包（`cache/cloud-bundle/`）：`dist/http → ../../web`
 * - 开发仓库（`apps/cloud/`）：`dist/http` 或 `src/http` → `../../web-dist`
 */
export function defaultWebDir(): string {
  const built = path.resolve(HERE, '..', '..', 'web-dist')
  if (existsSync(path.join(built, 'index.html'))) return built
  return path.resolve(HERE, '..', '..', 'web')
}

const ROOT_FILES: Record<string, { file: string; type: string; serviceWorker?: boolean }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/manifest.webmanifest': {
    file: 'manifest.webmanifest',
    type: 'application/manifest+json; charset=utf-8',
  },
  '/sw.js': {
    file: 'sw.js',
    type: 'text/javascript; charset=utf-8',
    serviceWorker: true,
  },
}

const ASSET_MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

/** 仅允许单段安全文件名（无 `/`、`..` 等），防止路径穿越 */
const SAFE_ASSET_FILE = /^[a-zA-Z0-9._-]+\.(?:js|css|woff2|woff|ttf|svg|png)$/

/**
 * 严格 CSP：零 `eval`、零 `wasm-unsafe-eval`、零外网资源；
 * `img-src` 与 `media-src` 允许 `blob:` / `data:` 以支持 Mermaid 预览及语音条 / TTS 播放。
 */
const CSP_HEADER =
  "default-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"

const COMPRESSIBLE_EXTS = new Set(['.js', '.css', '.html', '.svg', '.webmanifest'])

interface CachedStaticEntry {
  body: Buffer
  br?: Buffer
  gzip?: Buffer
  etagRaw: string
  etagBr?: string
  etagGzip?: string
  type: string
  immutable?: boolean
  compressible: boolean
  serviceWorker?: boolean
}

export interface ServeStaticOptions {
  method?: string
  ifNoneMatch?: string | string[]
}

const MAX_STATIC_CACHE_ENTRIES = 256
const cache = new Map<string, CachedStaticEntry>()
const inflightLoads = new Map<string, Promise<CachedStaticEntry | null>>()

export function clearStaticCache(): void {
  cache.clear()
  inflightLoads.clear()
}

function setStaticCache(key: string, entry: CachedStaticEntry): void {
  if (cache.size >= MAX_STATIC_CACHE_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, entry)
}

function computeEtag(body: Buffer, suffix?: 'br' | 'gzip'): string {
  const hash = createHash('sha256').update(body).digest('base64url').slice(0, 16)
  return suffix ? `"${hash}-${suffix}"` : `"${hash}"`
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    const normalized = token.startsWith('W/') ? token.slice(2).trim() : token
    if (normalized === etag) return true
  }
  return false
}

async function buildCachedEntry(
  body: Buffer,
  type: string,
  ext: string,
  immutable?: boolean,
  serviceWorker?: boolean
): Promise<CachedStaticEntry> {
  const etagRaw = computeEtag(body)
  const compressible = COMPRESSIBLE_EXTS.has(ext)
  if (!compressible) {
    return { body, etagRaw, type, immutable, compressible: false, serviceWorker }
  }
  // 异步卸载压缩至 libuv 线程池，避免冷启动大包同步压缩阻塞事件循环与 WS 心跳
  const [br, gz] = await Promise.all([
    brotliCompressAsync(body, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
      },
    }),
    gzipAsync(body, { level: 6 }),
  ])
  return {
    body,
    br,
    gzip: gz,
    etagRaw,
    etagBr: computeEtag(body, 'br'),
    etagGzip: computeEtag(body, 'gzip'),
    type,
    immutable,
    compressible: true,
    serviceWorker,
  }
}

async function loadStaticEntrySingleFlight(
  key: string,
  loader: () => Promise<CachedStaticEntry | null>
): Promise<CachedStaticEntry | null> {
  const cached = cache.get(key)
  if (cached) return cached
  const inflight = inflightLoads.get(key)
  if (inflight) return inflight
  const task: Promise<CachedStaticEntry | null> = loader()
    .then((entry) => {
      if (entry) setStaticCache(key, entry)
      return entry
    })
    .finally(() => {
      if (inflightLoads.get(key) === task) {
        inflightLoads.delete(key)
      }
    })
  inflightLoads.set(key, task)
  return task
}

function negotiateEncoding(acceptEncoding?: string | string[]): 'br' | 'gzip' | null {
  if (!acceptEncoding) return null
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding
  if (!header.trim()) return null

  let acceptsBr = false
  let acceptsGzip = false
  for (const part of header.split(',')) {
    const segments = part.split(';').map((s) => s.trim().toLowerCase())
    const token = segments[0]
    if (token !== 'br' && token !== 'gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      if (segments[i].startsWith('q=')) {
        const parsed = Number(segments[i].slice(2))
        q = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (q <= 0) continue
    if (token === 'br') acceptsBr = true
    else if (token === 'gzip') acceptsGzip = true
  }

  if (acceptsBr) return 'br'
  if (acceptsGzip) return 'gzip'
  return null
}

function writeResponse(
  res: ServerResponse,
  cached: CachedStaticEntry,
  acceptEncoding?: string | string[],
  options: ServeStaticOptions = {}
): void {
  let payload = cached.body
  let contentEncoding: 'br' | 'gzip' | undefined
  let etag = cached.etagRaw
  if (cached.compressible) {
    const encoding = negotiateEncoding(acceptEncoding)
    if (encoding === 'br' && cached.br) {
      payload = cached.br
      contentEncoding = 'br'
      etag = cached.etagBr ?? cached.etagRaw
    } else if (encoding === 'gzip' && cached.gzip) {
      payload = cached.gzip
      contentEncoding = 'gzip'
      etag = cached.etagGzip ?? cached.etagRaw
    }
  }

  const baseHeaders: Record<string, string> = {
    etag,
    'cache-control': cached.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy': CSP_HEADER,
  }
  if (cached.serviceWorker) {
    baseHeaders['service-worker-allowed'] = '/'
  }
  if (cached.compressible) {
    baseHeaders['vary'] = 'Accept-Encoding'
  }

  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) {
    res.writeHead(304, baseHeaders)
    res.end()
    return
  }

  const headers: Record<string, string> = {
    'content-type': cached.type,
    'content-length': String(payload.length),
    ...baseHeaders,
  }
  if (contentEncoding) {
    headers['content-encoding'] = contentEncoding
  }

  res.writeHead(200, headers)
  if ((options.method ?? 'GET').toUpperCase() === 'HEAD') {
    res.end()
    return
  }
  res.end(payload)
}

export async function serveStatic(
  webDir: string,
  pathname: string,
  res: ServerResponse,
  acceptEncoding?: string | string[],
  options: ServeStaticOptions = {}
): Promise<boolean> {
  // 统一规范化 webDir 作为缓存隔离前缀，避免多实例或相对路径互相污染缓存
  const dirKey = path.resolve(webDir)
  const isHead = (options.method ?? 'GET').toUpperCase() === 'HEAD'

  if (pathname.startsWith('/assets/')) {
    const fileName = pathname.slice('/assets/'.length)
    if (!SAFE_ASSET_FILE.test(fileName)) return false
    const ext = path.extname(fileName).toLowerCase()
    const mime = ASSET_MIME[ext]
    if (!mime) return false
    const key = `${dirKey}:asset:${fileName}`
    const cached = await loadStaticEntrySingleFlight(key, async () => {
      try {
        const body = await fs.readFile(path.join(dirKey, 'assets', fileName))
        return await buildCachedEntry(body, mime, ext, true)
      } catch {
        return null
      }
    })
    if (!cached) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(isHead ? undefined : 'Not found')
      return true
    }
    writeResponse(res, cached, acceptEncoding, options)
    return true
  }

  const entry = ROOT_FILES[pathname]
  if (!entry) return false
  const key = `${dirKey}:${entry.file}`
  const cached = await loadStaticEntrySingleFlight(key, async () => {
    try {
      const body = await fs.readFile(path.join(dirKey, entry.file))
      const ext = path.extname(entry.file).toLowerCase()
      return await buildCachedEntry(body, entry.type, ext, false, entry.serviceWorker)
    } catch {
      return null
    }
  })
  if (!cached) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(isHead ? undefined : 'Not found')
    return true
  }
  writeResponse(res, cached, acceptEncoding, options)
  return true
}
