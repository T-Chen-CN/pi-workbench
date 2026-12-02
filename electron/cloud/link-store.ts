/**
 * 云端连接凭据（F-05 的本机落盘侧）。
 *
 * 只保存「哪台云端 + 本机是哪台设备 + token」；token 用 safeStorage 加密，
 * 与 API Key 同一套 `enc:` 口径。设备名在配对时上报，之后不再变。
 */

import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { getAppDir } from '../app-paths.js'
import { readJsonWithBackup, writeJsonAtomic, writeJsonAtomicAsync } from '../atomic-json.js'
import { decryptSecret, encryptSecret } from '../secret-crypto.js'

export interface CloudLinkRecord {
  /** 云端根地址，如 https://cloud.example.com（不带尾斜杠） */
  baseUrl: string
  deviceId: string
  deviceName: string
  /** safeStorage 加密后的设备执行 token（`enc:` 前缀，仅用于 /device/ws 与工作区上报） */
  token: string
  /** safeStorage 加密后的桌面用户控制面 token（`enc:` 前缀，用于 /client/ws 与管理 REST；缺省时回退 token 兼容旧配对） */
  clientToken?: string
  pairedAt: number
  /** 上次成功连上的时间，用于 UI 展示 */
  lastConnectedAt?: number
}

export interface CloudLinkView {
  linked: boolean
  baseUrl?: string
  deviceId?: string
  deviceName?: string
  pairedAt?: number
  lastConnectedAt?: number
}

const FILE_NAME = 'cloud-link.json'

/** 内存凭据缓存：按文件路径 + mtime/size 缓存解密结果，避免高频 IPC/WS 反复读盘与调用 safeStorage 解密 */
let cachedLink: {
  file: string
  mtimeMs: number
  size: number
  record: CloudLinkRecord | null
} | null = null
const decryptedTokenCache = new Map<string, string>()

function invalidateLinkCache(): void {
  cachedLink = null
  decryptedTokenCache.clear()
}

function decryptCached(cipher: string): string {
  if (!cipher) return ''
  const hit = decryptedTokenCache.get(cipher)
  if (hit !== undefined) return hit
  const plain = decryptSecret(cipher)
  if (plain) {
    if (decryptedTokenCache.size > 16) decryptedTokenCache.clear()
    decryptedTokenCache.set(cipher, plain)
  }
  return plain
}

function linkPath(): string {
  return path.join(getAppDir(), 'config', FILE_NAME)
}

export function readCloudLink(): CloudLinkRecord | null {
  const file = linkPath()
  if (!existsSync(file)) {
    cachedLink = { file, mtimeMs: -1, size: -1, record: null }
    return null
  }
  let stat: { mtimeMs: number; size: number } | null = null
  try {
    const s = statSync(file)
    stat = { mtimeMs: s.mtimeMs, size: s.size }
    if (
      cachedLink &&
      cachedLink.file === file &&
      cachedLink.mtimeMs === s.mtimeMs &&
      cachedLink.size === s.size
    ) {
      return cachedLink.record
    }
  } catch {
    // fallback to disk read
  }
  const result = readJsonWithBackup<CloudLinkRecord>(file)
  if (!result.data || typeof result.data !== 'object') {
    cachedLink = stat ? { file, mtimeMs: stat.mtimeMs, size: stat.size, record: null } : null
    return null
  }
  const record = result.data
  if (!record.baseUrl || !record.deviceId || !record.token) {
    cachedLink = stat ? { file, mtimeMs: stat.mtimeMs, size: stat.size, record: null } : null
    return null
  }
  cachedLink = stat ? { file, mtimeMs: stat.mtimeMs, size: stat.size, record } : null
  return record
}

/** 解密后的设备执行 token；解不出来（换机 / 系统密钥失效）时返回空串，调用方按未连接处理 */
export function readCloudToken(record: CloudLinkRecord | null): string {
  if (!record) return ''
  return decryptCached(record.token)
}

/** 解密后的桌面控制面 token；老配对记录没有独立 clientToken 时回退设备 token */
export function readCloudClientToken(record: CloudLinkRecord | null): string {
  if (!record) return ''
  if (record.clientToken) return decryptCached(record.clientToken)
  return decryptCached(record.token)
}

export function toLinkView(record: CloudLinkRecord | null): CloudLinkView {
  if (!record) return { linked: false }
  return {
    linked: true,
    baseUrl: record.baseUrl,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    pairedAt: record.pairedAt,
    lastConnectedAt: record.lastConnectedAt,
  }
}

export async function saveCloudLink(input: {
  baseUrl: string
  deviceId: string
  deviceName: string
  token: string
  clientToken?: string
}): Promise<CloudLinkRecord> {
  const normalizedBaseUrl = normalizeBaseUrl(input.baseUrl)
  if (!normalizedBaseUrl) throw new Error('Invalid cloud base URL')
  const record: CloudLinkRecord = {
    baseUrl: normalizedBaseUrl,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    token: encryptSecret(input.token),
    ...(input.clientToken ? { clientToken: encryptSecret(input.clientToken) } : {}),
    pairedAt: Date.now(),
  }
  invalidateLinkCache()
  await writeJsonAtomic(linkPath(), record)
  return record
}

export async function touchCloudLink(record: CloudLinkRecord): Promise<void> {
  // CAS 复检：若期间已解绑或切换为其它设备，绝不把陈旧连接记录写回覆盖磁盘
  const current = readCloudLink()
  if (
    !current ||
    current.deviceId !== record.deviceId ||
    current.baseUrl !== record.baseUrl ||
    current.token !== record.token
  ) {
    return
  }
  const updated: CloudLinkRecord = { ...current, lastConnectedAt: Date.now() }
  const file = linkPath()
  await writeJsonAtomic(file, updated)
  try {
    const s = statSync(file)
    cachedLink = { file, mtimeMs: s.mtimeMs, size: s.size, record: updated }
  } catch {
    cachedLink = null
  }
}

export async function clearCloudLink(): Promise<void> {
  invalidateLinkCache()
  const file = linkPath()
  if (existsSync(file)) {
    // 清理连接凭据不能写 .bak，否则旧加密 token 会滞留磁盘
    await writeJsonAtomicAsync(file, {}, { backup: false })
  }
  await fs.rm(`${file}.bak`, { force: true }).catch(() => undefined)
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

/** 拒绝云厂商链路本地元数据地址（AWS/GCP/Azure IMDS 等），避免误连或 SSRF 暴露本机凭据 */
function isBlockedMetadataHost(hostname: string): boolean {
  const unbracketed = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  if (!unbracketed) return true
  if (
    unbracketed === 'metadata.google.internal' ||
    unbracketed.endsWith('.metadata.google.internal') ||
    unbracketed === 'metadata.goog' ||
    unbracketed === 'fd00:ec2::254'
  ) {
    return true
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(unbracketed)) return true
  // IPv6 映射的 169.254.0.0/16（WHATWG URL 会归一化成 ::ffff:a9fe:xxxx）与 fe80::/10 链路本地地址
  if (/^::ffff:(?:a9fe:[0-9a-f]{1,4}|169\.254\.\d{1,3}\.\d{1,3})$/.test(unbracketed)) return true
  if (/^fe[89ab][0-9a-f]:/.test(unbracketed)) return true
  return false
}

export function normalizeBaseUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    if (!parsed.hostname) return ''
    if (isBlockedMetadataHost(parsed.hostname)) return ''
    // 远程主机必须走 HTTPS；仅回环开发地址允许明文 HTTP
    if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) return ''
    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/** ws(s) 根地址：保留反向代理子路径，并与云端同源；非法地址必须明确报错而非抛未捕获 URL 异常 */
export function wsUrl(baseUrl: string, pathname: string): string {
  const normalized = normalizeBaseUrl(baseUrl)
  if (!normalized) {
    throw new Error('Invalid cloud base URL')
  }
  const url = new URL(normalized)
  const basePathname = url.pathname.replace(/\/+$/, '')
  const wsPath = pathname.startsWith('/') ? pathname : `/${pathname}`
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  url.pathname = `${basePathname}${wsPath}`
  url.search = ''
  return url.toString()
}
