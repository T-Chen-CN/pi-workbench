/**
 * 云端自有客户端通知与 Web Push 分发服务（Personal Agent Phase 1）：
 * - 基于成熟轻量的 `@block65/webcrypto-web-push`（纯 W3C Web Crypto，RFC 8291/8292，
 *   严格 4096-octet padding 兼容 Safari iOS 16.4+ PWA，经 Node 24 原生 `fetch()` 投递，
 *   自动遵守 VPS 的 `NODE_USE_ENV_PROXY=1` 出口代理）；
 * - 零第三方外部推送通道（专注自有 Web PWA、桌面端 Electron 与未来自有 Mobile App）；
 * - VAPID 私钥使用 AES-256-GCM 加密存 `kv_state`，绝不落盘明文，响应仅透出公钥与脱敏设备摘要；
 * - 锁屏安全：通知正文强制清洗控制字符并截断至 120 字符，绝不泄露完整命令或敏感数据。
 */

import { randomBytes, webcrypto } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { buildPushPayload, type PushSubscription as WebPushTarget, type VapidKeys } from '@block65/webcrypto-web-push'
import { isAllowedCloudFetchUrl, isPublicIpAddress } from 'pi-bridge/web-search'
import { decryptSecret, encryptSecret } from '../secure/config-crypto.js'
import type {
  CloudNotificationPrefsRecord,
  CloudPushSubscriptionKind,
  CloudPushSubscriptionRecord,
  CloudStore,
} from '../store/store.js'

export type CloudNotificationCategory =
  | 'approvalRequired'
  | 'subagentFinished'
  | 'scheduleFired'
  | 'taskAttention'
  | 'companionCheckin'

export interface CloudNotificationPayload {
  category: CloudNotificationCategory
  title: string
  body: string
  /** 点击通知后在 Web PWA 中定位的相对路径/哈希（如 `/` 或 `/#subtasks`） */
  url?: string
  /** 通知折叠标签（同 tag 合并展示，避免刷屏） */
  tag?: string
  /** 审批类等高优事件设为 true（忽略免打扰时受 approvalBypassQuiet 控制） */
  urgent?: boolean
}

export interface CloudPushSubscriptionView {
  id: string
  kind: CloudPushSubscriptionKind
  deviceLabel: string
  endpointHost: string
  userAgent: string | null
  createdAt: number
  lastOkAt: number | null
}

export interface CloudNotificationConfigView {
  prefs: CloudNotificationPrefsRecord
  vapidPublicKey: string
  subscriptions: CloudPushSubscriptionView[]
}

export interface SaveNotificationPrefsInput {
  enabled?: boolean
  approvalRequired?: boolean
  subagentFinished?: boolean
  scheduleFired?: boolean
  taskAttention?: boolean
  companionCheckin?: boolean
  quietHoursEnabled?: boolean
  quietStartHour?: number
  quietEndHour?: number
  quietTimezone?: string
  approvalBypassQuiet?: boolean
}

export interface RegisterPushSubscriptionInput {
  kind?: CloudPushSubscriptionKind
  endpoint?: string
  keys?: {
    p256dh?: string
    auth?: string
  }
  deviceToken?: string
  deviceLabel?: string
  userAgent?: string
}

export interface NotificationDeliveryResult {
  attempted: number
  delivered: number
  removed: number
  skippedReason?: string
  errors: Array<{ id: string; status?: number; message: string }>
}

export interface CloudPushServiceDeps {
  store: CloudStore
  encryptionKey: Buffer
  /** VAPID `sub` 标识（如 `https://cloud.example.com` 或 `mailto:admin@example.com`） */
  vapidSubject?: string
  fetchImpl?: typeof fetch
  /** 可选 DNS 解析注入（供单测验证 DNS SSRF 拦截；生产缺省走 `dns.promises.lookup`） */
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>
  now?: () => number
  logger: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
  }
}

export const DEFAULT_NOTIFICATION_PREFS: Omit<CloudNotificationPrefsRecord, 'updatedAt'> = {
  enabled: true,
  approvalRequired: true,
  subagentFinished: true,
  scheduleFired: true,
  taskAttention: true,
  companionCheckin: true,
  quietHoursEnabled: false,
  quietStartHour: 23,
  quietEndHour: 8,
  quietTimezone: 'Asia/Shanghai',
  approvalBypassQuiet: true,
}

const DEFAULT_VAPID_SUBJECT = 'https://cloud.example.com'
const PUSH_REQUEST_TIMEOUT_MS = 10_000
const DNS_LOOKUP_TIMEOUT_MS = 3_000
const DNS_POSITIVE_CACHE_TTL_MS = 60_000
const PUSH_MAX_CONCURRENCY = 6
const URGENT_RETRY_DELAYS_MS = [300, 1_000] as const
const MAX_BODY_CHARS = 120
const MAX_TITLE_CHARS = 80
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/
const MAX_CONSECUTIVE_AUTH_FAILURES = 2

/** 锁屏安全短摘要：移除控制字符与换行，按 Unicode 码点安全截断至上限（不劈断代理对） */
export function sanitizeNotificationText(raw: string, maxChars = MAX_BODY_CHARS): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const codePoints = Array.from(clean)
  if (codePoints.length <= maxChars) return clean
  return `${codePoints.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

function clampHour(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback
  if (typeof raw === 'string' && raw.trim() === '') return fallback
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(23, Math.max(0, Math.floor(n)))
}

function normalizeTimezone(raw: unknown, fallback: string): string {
  const tz = typeof raw === 'string' ? raw.trim() : ''
  if (!tz || tz.length > 64) return fallback
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date())
    return tz
  } catch {
    return fallback
  }
}

export function normalizeNotificationPrefs(
  raw: Partial<CloudNotificationPrefsRecord> | null | undefined,
  now = Date.now()
): CloudNotificationPrefsRecord {
  const src = raw ?? {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_NOTIFICATION_PREFS.enabled,
    approvalRequired:
      typeof src.approvalRequired === 'boolean'
        ? src.approvalRequired
        : DEFAULT_NOTIFICATION_PREFS.approvalRequired,
    subagentFinished:
      typeof src.subagentFinished === 'boolean'
        ? src.subagentFinished
        : DEFAULT_NOTIFICATION_PREFS.subagentFinished,
    scheduleFired:
      typeof src.scheduleFired === 'boolean'
        ? src.scheduleFired
        : DEFAULT_NOTIFICATION_PREFS.scheduleFired,
    taskAttention:
      typeof src.taskAttention === 'boolean'
        ? src.taskAttention
        : DEFAULT_NOTIFICATION_PREFS.taskAttention,
    companionCheckin:
      typeof src.companionCheckin === 'boolean'
        ? src.companionCheckin
        : DEFAULT_NOTIFICATION_PREFS.companionCheckin,
    quietHoursEnabled:
      typeof src.quietHoursEnabled === 'boolean'
        ? src.quietHoursEnabled
        : DEFAULT_NOTIFICATION_PREFS.quietHoursEnabled,
    quietStartHour: clampHour(src.quietStartHour, DEFAULT_NOTIFICATION_PREFS.quietStartHour),
    quietEndHour: clampHour(src.quietEndHour, DEFAULT_NOTIFICATION_PREFS.quietEndHour),
    quietTimezone: normalizeTimezone(src.quietTimezone, DEFAULT_NOTIFICATION_PREFS.quietTimezone),
    approvalBypassQuiet:
      typeof src.approvalBypassQuiet === 'boolean'
        ? src.approvalBypassQuiet
        : DEFAULT_NOTIFICATION_PREFS.approvalBypassQuiet,
    updatedAt: typeof src.updatedAt === 'number' && Number.isFinite(src.updatedAt) ? src.updatedAt : now,
  }
}

/** 判定当前时刻是否处于用户配置的免打扰时段内（支持跨午夜区间，如 23:00–08:00） */
export function isWithinQuietHours(prefs: CloudNotificationPrefsRecord, nowMs = Date.now()): boolean {
  if (!prefs.quietHoursEnabled) return false
  if (prefs.quietStartHour === prefs.quietEndHour) return false
  let currentHour: number
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: prefs.quietTimezone,
      hour: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const hourStr = parts.find((p) => p.type === 'hour')?.value
    currentHour = Number(hourStr)
    if (!Number.isFinite(currentHour)) return false
  } catch {
    currentHour = new Date(nowMs).getUTCHours()
  }
  if (prefs.quietStartHour < prefs.quietEndHour) {
    return currentHour >= prefs.quietStartHour && currentHour < prefs.quietEndHour
  }
  // 跨午夜区间（例如 23 -> 8）
  return currentHour >= prefs.quietStartHour || currentHour < prefs.quietEndHour
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function extractEndpointHost(sub: CloudPushSubscriptionRecord): string {
  if (sub.kind !== 'web_push') return sub.kind.toUpperCase()
  try {
    return new URL(sub.endpoint).host
  } catch {
    return 'web_push'
  }
}

function toSubscriptionView(sub: CloudPushSubscriptionRecord): CloudPushSubscriptionView {
  return {
    id: sub.id,
    kind: sub.kind,
    deviceLabel: sub.deviceLabel || extractEndpointHost(sub),
    endpointHost: extractEndpointHost(sub),
    userAgent: sub.userAgent,
    createdAt: sub.createdAt,
    lastOkAt: sub.lastOkAt,
  }
}

/** 校验 Web Push 端点：必须为公开 HTTPS URL（RFC 8030 §2）且通过防 SSRF 校验 */
export function isAllowedWebPushEndpoint(raw: string): boolean {
  if (!isAllowedCloudFetchUrl(raw)) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 校验 Web Push 订阅密钥格式：p256dh 必须为 65 字节未压缩 P-256 公钥点（首字节 0x04），auth 必须为 16 字节 */
function isValidWebPushKeys(p256dh: string, auth: string): boolean {
  if (!p256dh || !auth || p256dh.length > 256 || auth.length > 128) return false
  if (!BASE64URL_RE.test(p256dh) || !BASE64URL_RE.test(auth)) return false
  const pubBytes = Buffer.from(p256dh, 'base64url')
  const authBytes = Buffer.from(auth, 'base64url')
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) return false
  if (authBytes.length !== 16) return false
  return true
}

function isStandardWebPushErrorStatus(status: number): boolean {
  return (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 410 ||
    status === 413 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  )
}

export class CloudPushService {
  private cachedVapid: VapidKeys | null = null
  private initVapidPromise: Promise<VapidKeys> | null = null
  private readonly authFailuresBySubId = new Map<string, number>()
  private readonly dnsCache = new Map<string, { expiresAt: number }>()
  private readonly activeNotifies = new Set<Promise<unknown>>()

  constructor(private readonly deps: CloudPushServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private get fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? fetch
  }

  /** 停机等待在途推送请求收尾（带超时防阻塞退出） */
  async awaitIdle(timeoutMs = 2_000): Promise<void> {
    if (this.activeNotifies.size === 0) return
    await Promise.race([
      Promise.allSettled([...this.activeNotifies]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  /**
   * 投递前解析端点主机名的全部 A/AAAA 记录并逐一核验公网属性，阻断 DNS 重绑定 / 内网域名 SSRF。
   * 仅在生产直连（未注入 fetchImpl）或显式注入 lookupImpl 时执行，避免离线单测依赖外网 DNS。
   */
  private async verifyEndpointPublicIps(endpoint: string): Promise<'ok' | 'blocked' | 'dns-error'> {
    if (!this.deps.lookupImpl && this.deps.fetchImpl) return 'ok'
    let parsed: URL
    try {
      parsed = new URL(endpoint)
    } catch {
      return 'blocked'
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
    if (!host) return 'blocked'
    if (host.startsWith('[') || host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host)) {
      return isPublicIpAddress(host) ? 'ok' : 'blocked'
    }
    // 仅在真实生产 DNS 路径启用 60s 正向缓存（注入 lookupImpl 的单测每次实测）
    if (!this.deps.lookupImpl) {
      const cached = this.dnsCache.get(host)
      if (cached && cached.expiresAt > this.now()) {
        return 'ok'
      }
    }
    try {
      const lookupPromise = this.deps.lookupImpl
        ? this.deps.lookupImpl(host)
        : dnsLookup(host, { all: true })
      const records = await Promise.race([
        lookupPromise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('DNS lookup timeout')), DNS_LOOKUP_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      if (!Array.isArray(records) || records.length === 0) return 'dns-error'
      const allPublic = records.every((entry) => isPublicIpAddress(entry.address))
      if (!allPublic) return 'blocked'
      if (!this.deps.lookupImpl) {
        if (this.dnsCache.size > 128) this.dnsCache.clear()
        this.dnsCache.set(host, { expiresAt: this.now() + DNS_POSITIVE_CACHE_TTL_MS })
      }
      return 'ok'
    } catch {
      return 'dns-error'
    }
  }

  getPrefs(): CloudNotificationPrefsRecord {
    return normalizeNotificationPrefs(this.deps.store.getNotificationPrefs(), this.now())
  }

  savePrefs(input: SaveNotificationPrefsInput): CloudNotificationPrefsRecord {
    const current = this.getPrefs()
    const next = normalizeNotificationPrefs(
      {
        ...current,
        ...input,
        updatedAt: this.now(),
      },
      this.now()
    )
    this.deps.store.saveNotificationPrefs(next)
    return next
  }

  /** 获取或按需生成加密存储的 ES256 VAPID 密钥对 */
  async ensureVapidKeys(): Promise<VapidKeys> {
    if (this.cachedVapid) return this.cachedVapid
    if (this.initVapidPromise) return this.initVapidPromise
    this.initVapidPromise = (async () => {
      const stored = this.deps.store.getVapidKeys()
      let regeneratedAfterFailure = false
      if (stored?.publicKey && stored?.privateKeyCipher) {
        try {
          const privateKey = decryptSecret(stored.privateKeyCipher, this.deps.encryptionKey)
          const resolved: VapidKeys = {
            subject: this.deps.vapidSubject || stored.subject || DEFAULT_VAPID_SUBJECT,
            publicKey: stored.publicKey,
            privateKey,
          }
          this.cachedVapid = resolved
          return resolved
        } catch (error) {
          regeneratedAfterFailure = true
          this.deps.logger.warn('[cloud] failed to decrypt stored VAPID key; regenerating:', error)
        }
      }

      const keyPair = await webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      )
      const rawPub = new Uint8Array(await webcrypto.subtle.exportKey('raw', keyPair.publicKey))
      const jwkPriv = await webcrypto.subtle.exportKey('jwk', keyPair.privateKey)
      if (!jwkPriv.d) {
        throw new Error('Failed to export VAPID private key')
      }
      const publicKey = toBase64Url(rawPub)
      const privateKey = jwkPriv.d
      const subject = this.deps.vapidSubject || DEFAULT_VAPID_SUBJECT
      this.deps.store.saveVapidKeys({
        subject,
        publicKey,
        privateKeyCipher: encryptSecret(privateKey, this.deps.encryptionKey),
        createdAt: this.now(),
      })
      if (regeneratedAfterFailure) {
        // 旧 Web Push 订阅与原 VAPID 公钥强绑定，重生成密钥后必须清理失效订阅
        const staleWebSubs = this.deps.store
          .listPushSubscriptions()
          .filter((sub) => sub.kind === 'web_push')
        for (const sub of staleWebSubs) {
          this.deps.store.deletePushSubscription(sub.id)
          this.authFailuresBySubId.delete(sub.id)
        }
        if (staleWebSubs.length > 0) {
          this.deps.logger.info(
            `[cloud] pruned ${staleWebSubs.length} stale Web Push subscription(s) after VAPID regeneration`
          )
        }
      }
      const generated: VapidKeys = { subject, publicKey, privateKey }
      this.cachedVapid = generated
      this.deps.logger.info('[cloud] generated encrypted ES256 VAPID keypair for Web Push')
      return generated
    })()
    try {
      return await this.initVapidPromise
    } finally {
      this.initVapidPromise = null
    }
  }

  async getConfigView(): Promise<CloudNotificationConfigView> {
    const vapid = await this.ensureVapidKeys()
    return {
      prefs: this.getPrefs(),
      vapidPublicKey: vapid.publicKey ?? '',
      subscriptions: this.deps.store.listPushSubscriptions().map(toSubscriptionView),
    }
  }

  registerSubscription(input: RegisterPushSubscriptionInput): CloudPushSubscriptionView {
    const kind: CloudPushSubscriptionKind =
      input.kind === 'apns' || input.kind === 'fcm' ? input.kind : 'web_push'
    const deviceLabel = sanitizeNotificationText(input.deviceLabel ?? '', 64)
    const userAgent =
      typeof input.userAgent === 'string' && input.userAgent.trim()
        ? sanitizeNotificationText(input.userAgent, 180)
        : null

    if (kind === 'web_push') {
      const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : ''
      const p256dh = typeof input.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : ''
      const auth = typeof input.keys?.auth === 'string' ? input.keys.auth.trim() : ''
      if (!endpoint || !isAllowedWebPushEndpoint(endpoint)) {
        throw new Error('Web Push subscription requires a valid public HTTPS endpoint.')
      }
      if (!isValidWebPushKeys(p256dh, auth)) {
        throw new Error('Web Push subscription keys (p256dh and auth) are invalid.')
      }
      const saved = this.deps.store.upsertPushSubscription({
        id: `push-${randomBytes(6).toString('hex')}`,
        kind: 'web_push',
        endpoint,
        p256dh,
        auth,
        deviceToken: null,
        deviceLabel: deviceLabel || extractEndpointHost({ kind: 'web_push', endpoint } as CloudPushSubscriptionRecord),
        userAgent,
        createdAt: this.now(),
        lastOkAt: null,
      })
      this.authFailuresBySubId.delete(saved.id)
      return toSubscriptionView(saved)
    }

    // 预留给未来自有原生 iOS (APNs) / Android (FCM) 客户端注册
    const deviceToken = typeof input.deviceToken === 'string' ? input.deviceToken.trim() : ''
    if (!deviceToken || deviceToken.length > 512) {
      throw new Error(`${kind.toUpperCase()} subscription requires a valid deviceToken.`)
    }
    const saved = this.deps.store.upsertPushSubscription({
      id: `push-${randomBytes(6).toString('hex')}`,
      kind,
      endpoint: `${kind}:${deviceToken}`,
      p256dh: null,
      auth: null,
      deviceToken,
      deviceLabel: deviceLabel || `${kind.toUpperCase()} Device`,
      userAgent,
      createdAt: this.now(),
      lastOkAt: null,
    })
    this.authFailuresBySubId.delete(saved.id)
    return toSubscriptionView(saved)
  }

  deleteSubscription(id: string): boolean {
    this.authFailuresBySubId.delete(id)
    return this.deps.store.deletePushSubscription(id)
  }

  deleteSubscriptionByEndpoint(endpoint: string): boolean {
    const existing = this.deps.store.listPushSubscriptions().find((s) => s.endpoint === endpoint)
    if (existing) this.authFailuresBySubId.delete(existing.id)
    return this.deps.store.deletePushSubscriptionByEndpoint(endpoint)
  }

  /** 向所有匹配的已订阅客户端分发推送通知（受开关与免打扰时段控制） */
  async notify(
    payload: CloudNotificationPayload,
    options: { ignorePrefs?: boolean; subscriptionId?: string } = {}
  ): Promise<NotificationDeliveryResult> {
    const task = this.notifyInternal(payload, options)
    this.activeNotifies.add(task)
    const cleanup = () => {
      this.activeNotifies.delete(task)
    }
    void task.then(cleanup, cleanup)
    return task
  }

  private async notifyInternal(
    payload: CloudNotificationPayload,
    options: { ignorePrefs?: boolean; subscriptionId?: string } = {}
  ): Promise<NotificationDeliveryResult> {
    const prefs = this.getPrefs()
    if (!options.ignorePrefs) {
      if (!prefs.enabled) {
        return { attempted: 0, delivered: 0, removed: 0, skippedReason: 'disabled', errors: [] }
      }
      if (!prefs[payload.category]) {
        return {
          attempted: 0,
          delivered: 0,
          removed: 0,
          skippedReason: `category-disabled:${payload.category}`,
          errors: [],
        }
      }
      const bypass = payload.category === 'approvalRequired' && prefs.approvalBypassQuiet
      if (!bypass && isWithinQuietHours(prefs, this.now())) {
        return { attempted: 0, delivered: 0, removed: 0, skippedReason: 'quiet-hours', errors: [] }
      }
    }

    const allSubs = this.deps.store.listPushSubscriptions()
    const targets = allSubs.filter((sub) => {
      if (sub.kind !== 'web_push') return false
      if (options.subscriptionId && sub.id !== options.subscriptionId) return false
      return Boolean(sub.endpoint && sub.p256dh && sub.auth)
    })
    if (targets.length === 0) {
      return { attempted: 0, delivered: 0, removed: 0, skippedReason: 'no-subscriptions', errors: [] }
    }

    const vapid = await this.ensureVapidKeys()
    const cleanTitle = sanitizeNotificationText(payload.title, MAX_TITLE_CHARS) || 'Pi Cloud'
    const cleanBody = sanitizeNotificationText(payload.body, MAX_BODY_CHARS)
    const urgency: 'high' | 'normal' =
      payload.urgent || payload.category === 'approvalRequired' || payload.category === 'taskAttention'
        ? 'high'
        : 'normal'
    const ttl = payload.category === 'approvalRequired' ? 300 : 3_600
    const wireData = {
      title: cleanTitle,
      body: cleanBody,
      category: payload.category,
      url: payload.url || '/',
      tag: payload.tag || `pi-cloud-${payload.category}`,
      at: this.now(),
    }

    let delivered = 0
    let removed = 0
    const errors: Array<{ id: string; status?: number; message: string }> = []
    const retryDelays = payload.urgent ? URGENT_RETRY_DELAYS_MS : []

    const deliverOne = async (sub: CloudPushSubscriptionRecord): Promise<void> => {
      if (
        !isAllowedWebPushEndpoint(sub.endpoint) ||
        !sub.p256dh ||
        !sub.auth ||
        !isValidWebPushKeys(sub.p256dh, sub.auth)
      ) {
        errors.push({ id: sub.id, message: 'Invalid subscription endpoint or keys' })
        return
      }
      const dnsState = await this.verifyEndpointPublicIps(sub.endpoint)
      if (dnsState === 'blocked') {
        errors.push({ id: sub.id, message: 'Push endpoint resolved to a non-public address' })
        this.deps.logger.warn(`[cloud] blocked Web Push delivery to non-public DNS target for ${sub.id}`)
        return
      }
      if (dnsState === 'dns-error') {
        errors.push({ id: sub.id, message: 'Push endpoint DNS lookup failed' })
        this.deps.logger.warn(`[cloud] Web Push DNS lookup failed for ${sub.id}`)
        return
      }
      const target: WebPushTarget = {
        endpoint: sub.endpoint,
        expirationTime: null,
        keys: {
          p256dh: sub.p256dh,
          auth: sub.auth,
        },
      }
      let built: Awaited<ReturnType<typeof buildPushPayload>>
      try {
        built = await buildPushPayload(
          {
            data: wireData,
            options: {
              ttl,
              urgency,
              ...(payload.tag ? { topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
            },
          },
          target,
          vapid
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        errors.push({ id: sub.id, message: 'Push delivery failed' })
        this.deps.logger.warn(`[cloud] Web Push payload build failed for ${sub.id}: ${message}`)
        return
      }

      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        try {
          const res = await this.fetchFn(sub.endpoint, {
            method: built.method,
            headers: built.headers,
            body: built.body,
            redirect: 'error',
            signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
          })
          // 必须消费/取消响应体，否则 Undici 连接池在高并发或失败重试时会泄漏套接字
          await res.body?.cancel().catch(() => undefined)
          if (res.status >= 200 && res.status < 300) {
            delivered += 1
            this.authFailuresBySubId.delete(sub.id)
            this.deps.store.markPushSubscriptionDelivered(sub.id, this.now())
            return
          }
          if (res.status === 404 || res.status === 410) {
            this.deps.store.deletePushSubscription(sub.id)
            this.authFailuresBySubId.delete(sub.id)
            removed += 1
            this.deps.logger.info(`[cloud] pruned expired Web Push subscription ${sub.id} (HTTP ${res.status})`)
            errors.push({ id: sub.id, status: res.status, message: 'Subscription expired and removed' })
            return
          }
          if (res.status === 401 || res.status === 403) {
            const failures = (this.authFailuresBySubId.get(sub.id) ?? 0) + 1
            if (failures >= MAX_CONSECUTIVE_AUTH_FAILURES) {
              this.deps.store.deletePushSubscription(sub.id)
              this.authFailuresBySubId.delete(sub.id)
              removed += 1
              this.deps.logger.info(
                `[cloud] pruned unauthorized Web Push subscription ${sub.id} after ${failures} auth failures (HTTP ${res.status})`
              )
              errors.push({
                id: sub.id,
                status: res.status,
                message: 'Subscription authorization rejected and removed',
              })
              return
            }
            this.authFailuresBySubId.set(sub.id, failures)
            errors.push({ id: sub.id, status: res.status, message: `Push service returned HTTP ${res.status}` })
            return
          }
          const isRetryable = res.status === 429 || (res.status >= 500 && res.status <= 599)
          if (isRetryable && attempt < retryDelays.length) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, retryDelays[attempt]!)
              t.unref?.()
            })
            continue
          }
          if (isStandardWebPushErrorStatus(res.status)) {
            errors.push({ id: sub.id, status: res.status, message: `Push service returned HTTP ${res.status}` })
          } else {
            errors.push({ id: sub.id, message: 'Push delivery rejected by endpoint' })
          }
          return
        } catch (error) {
          if (attempt < retryDelays.length) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, retryDelays[attempt]!)
              t.unref?.()
            })
            continue
          }
          const message = error instanceof Error ? error.message : String(error)
          errors.push({ id: sub.id, message: 'Push delivery failed' })
          this.deps.logger.warn(`[cloud] Web Push delivery failed for ${sub.id}: ${message}`)
          return
        }
      }
    }

    // 限流并发池（上限 6），防止多订阅突发推送压垮 VPS 出口连接池
    const workerCount = Math.min(PUSH_MAX_CONCURRENCY, targets.length)
    let cursor = 0
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const next = targets[cursor++]
          if (next) await deliverOne(next)
        }
      })
    )

    return {
      attempted: targets.length,
      delivered,
      removed,
      errors,
    }
  }

  /** 发送一条测试推送（忽略当前静音偏好，专门校验本机/已订阅通道连通性） */
  async sendTest(subscriptionId?: string): Promise<NotificationDeliveryResult> {
    return this.notify(
      {
        category: 'subagentFinished',
        title: 'Pi Cloud 测试通知',
        body: '推送通道连通正常，后台调研、定时提醒与操作确认均可及时触达。',
        url: '/',
        tag: 'pi-cloud-test',
        urgent: true,
      },
      { ignorePrefs: true, subscriptionId }
    )
  }
}
