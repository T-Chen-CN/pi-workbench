// @vitest-environment node

/**
 * 云端自有客户端主动通知、Web Push（@block65/webcrypto-web-push）与 PWA 静态资产测试（Phase 1）：
 * - 真实 ES256 VAPID 密钥生成、AES-256-GCM 加密落盘与跨重启复用
 * - 真实 RFC 8291/8292 Web Push 载荷加密（aes128gcm + vapid Authorization + Urgency）
 * - SSRF 推送端点拦截、404/410 过期订阅自动清理、APNs/FCM 原生端预留注册
 * - 4 类事件开关、跨午夜免打扰时段与审批穿透免打扰策略
 * - 完整 HTTP `/v1/notifications/*` 端点、审批/后台任务自动触发推送，以及 PWA 资产与 CSP 头校验
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes, webcrypto } from 'node:crypto'
import { CLOUD_DB_SCHEMA_VERSION, CloudStore } from '../../apps/cloud/src/store/store'
import {
  CloudPushService,
  isAllowedWebPushEndpoint,
  isWithinQuietHours,
  normalizeNotificationPrefs,
  sanitizeNotificationText,
} from '../../apps/cloud/src/notifications/push-service'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
}

async function generateTestWebPushKeys(): Promise<{ p256dh: string; auth: string }> {
  const kp = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )
  const rawPub = new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey))
  return {
    p256dh: Buffer.from(rawPub).toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

const cleanupDirs: string[] = []
const serversToClose: CloudServer[] = []

afterEach(async () => {
  while (serversToClose.length > 0) {
    await serversToClose.pop()!.close().catch(() => undefined)
  }
  while (cleanupDirs.length > 0) {
    await fs.rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('CloudPushService (Web Push + VAPID + Quiet Hours)', () => {
  it('generates encrypted ES256 VAPID keys, encrypts RFC 8291 payloads, and prunes 410 subscriptions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-push-unit-'))
    cleanupDirs.push(dir)
    const encKey = randomBytes(32)
    const store = await CloudStore.open(dir)
    expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(11)
    expect(store.getSchemaVersion()).toBe(CLOUD_DB_SCHEMA_VERSION)

    const captured: Array<{ url: string; init: RequestInit }> = []
    let nextStatus = 201
    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} })
      return new Response(null, { status: nextStatus })
    })

    const service = new CloudPushService({
      store,
      encryptionKey: encKey,
      vapidSubject: 'https://cloud.example.com',
      fetchImpl: fakeFetch,
      logger: silentLogger,
    })

    // 1. VAPID keypair generated & encrypted at rest
    const cfg1 = await service.getConfigView()
    expect(cfg1.vapidPublicKey.length).toBeGreaterThan(60)
    const storedVapid = store.getVapidKeys()
    expect(storedVapid?.publicKey).toBe(cfg1.vapidPublicKey)
    expect(storedVapid?.privateKeyCipher).not.toContain(cfg1.vapidPublicKey)

    // 2. Persists across restart with same encryption key
    const service2 = new CloudPushService({
      store,
      encryptionKey: encKey,
      fetchImpl: fakeFetch,
      logger: silentLogger,
    })
    const cfg2 = await service2.getConfigView()
    expect(cfg2.vapidPublicKey).toBe(cfg1.vapidPublicKey)

    // 3. Rejects SSRF / non-HTTPS endpoints
    expect(isAllowedWebPushEndpoint('http://fcm.googleapis.com/fcm/send/1')).toBe(false)
    expect(isAllowedWebPushEndpoint('https://127.0.0.1/push')).toBe(false)
    expect(isAllowedWebPushEndpoint('https://192.168.1.10/push')).toBe(false)
    expect(isAllowedWebPushEndpoint('https://localhost/push')).toBe(false)
    expect(isAllowedWebPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true)
    expect(() =>
      service.registerSubscription({
        kind: 'web_push',
        endpoint: 'https://127.0.0.1/push',
        keys: { p256dh: 'x', auth: 'y' },
      })
    ).toThrow(/HTTPS/i)

    // 4. Registers a real Web Push subscription + an APNs placeholder subscription
    const keys = await generateTestWebPushKeys()
    const webSub = service.registerSubscription({
      kind: 'web_push',
      endpoint: 'https://web.push.apple.com/QTestEndpoint123',
      keys,
      deviceLabel: 'iPhone Safari PWA',
      userAgent: 'Mozilla/5.0 (iPhone)',
    })
    expect(webSub.endpointHost).toBe('web.push.apple.com')
    expect(webSub.kind).toBe('web_push')

    const apnsSub = service.registerSubscription({
      kind: 'apns',
      deviceToken: 'apns-token-hex-1234',
      deviceLabel: 'My iPhone App',
    })
    expect(apnsSub.kind).toBe('apns')

    // 5. Delivers real RFC 8291 encrypted payload to Web Push endpoint
    const delivery = await service.notify({
      category: 'approvalRequired',
      title: 'Pi Cloud · 需要确认',
      body: 'Google Calendar · delete_event\nline2\u0007secret',
      url: '/',
      tag: 'approval-1',
      urgent: true,
    })
    expect(delivery.attempted).toBe(1)
    expect(delivery.delivered).toBe(1)
    expect(delivery.removed).toBe(0)
    expect(captured).toHaveLength(1)
    const reqHeaders = new Headers(captured[0].init.headers)
    expect(reqHeaders.get('content-encoding')).toBe('aes128gcm')
    expect(reqHeaders.get('authorization')).toMatch(/^vapid\s+t=.+,\s*k=/i)
    expect(reqHeaders.get('urgency')).toBe('high')
    expect(captured[0].init.body).toBeTruthy()

    // Sanitization helper strips control chars and truncates to 120 chars
    expect(sanitizeNotificationText('a\u0000\nb  c')).toBe('a b c')
    expect(sanitizeNotificationText('x'.repeat(200)).length).toBeLessThanOrEqual(120)

    // 6. Auto-prunes expired subscriptions on HTTP 410 Gone
    nextStatus = 410
    const expiredRes = await service.sendTest()
    expect(expiredRes.attempted).toBe(1)
    expect(expiredRes.delivered).toBe(0)
    expect(expiredRes.removed).toBe(1)
    expect(store.listPushSubscriptions().filter((s) => s.kind === 'web_push')).toHaveLength(0)
    // APNs entry remains intact
    expect(store.listPushSubscriptions().filter((s) => s.kind === 'apns')).toHaveLength(1)

    store.close()
  })

  it('enforces category toggles, overnight quiet hours, and approvalBypassQuiet', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-push-quiet-'))
    cleanupDirs.push(dir)
    const store = await CloudStore.open(dir)

    // Overnight quiet hours: 23:00 -> 08:00 UTC
    const prefs = normalizeNotificationPrefs({
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 8,
      quietTimezone: 'UTC',
      approvalBypassQuiet: true,
    })
    // 02:30 UTC -> quiet
    expect(isWithinQuietHours(prefs, Date.UTC(2026, 4, 10, 2, 30))).toBe(true)
    // 23:15 UTC -> quiet
    expect(isWithinQuietHours(prefs, Date.UTC(2026, 4, 10, 23, 15))).toBe(true)
    // 10:00 UTC -> active
    expect(isWithinQuietHours(prefs, Date.UTC(2026, 4, 10, 10, 0))).toBe(false)

    // Daytime quiet hours: 12:00 -> 14:00 UTC
    const dayPrefs = normalizeNotificationPrefs({
      quietHoursEnabled: true,
      quietStartHour: 12,
      quietEndHour: 14,
      quietTimezone: 'UTC',
    })
    expect(isWithinQuietHours(dayPrefs, Date.UTC(2026, 4, 10, 13, 0))).toBe(true)
    expect(isWithinQuietHours(dayPrefs, Date.UTC(2026, 4, 10, 14, 0))).toBe(false)

    const fakeFetch: typeof fetch = vi.fn(async () => new Response(null, { status: 201 }))
    const service = new CloudPushService({
      store,
      encryptionKey: randomBytes(32),
      fetchImpl: fakeFetch,
      now: () => Date.UTC(2026, 4, 10, 2, 30), // 02:30 UTC (inside 23-8 quiet hours)
      logger: silentLogger,
    })

    const keys = await generateTestWebPushKeys()
    service.registerSubscription({
      kind: 'web_push',
      endpoint: 'https://fcm.googleapis.com/fcm/send/quiet-test',
      keys,
    })
    service.savePrefs({
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 8,
      quietTimezone: 'UTC',
      approvalBypassQuiet: true,
      scheduleFired: false,
    })

    // Disabled category skipped
    const schedRes = await service.notify({
      category: 'scheduleFired',
      title: 'Reminder',
      body: 'Daily briefing',
    })
    expect(schedRes.skippedReason).toBe('category-disabled:scheduleFired')

    // Non-approval skipped during quiet hours
    const subRes = await service.notify({
      category: 'subagentFinished',
      title: 'Research done',
      body: 'Done',
    })
    expect(subRes.skippedReason).toBe('quiet-hours')

    // Approval bypasses quiet hours when approvalBypassQuiet = true
    const apprRes = await service.notify({
      category: 'approvalRequired',
      title: 'Approval required',
      body: 'Send email',
      urgent: true,
    })
    expect(apprRes.delivered).toBe(1)

    // Turning off approvalBypassQuiet also suppresses approvals during quiet hours
    service.savePrefs({ approvalBypassQuiet: false })
    const apprQuietRes = await service.notify({
      category: 'approvalRequired',
      title: 'Approval required',
      body: 'Send email',
      urgent: true,
    })
    expect(apprQuietRes.skippedReason).toBe('quiet-hours')

    store.close()
  })
})

describe('Cloud HTTP /v1/notifications/*, live event triggers & PWA static assets', () => {
  it('serves PWA assets with strict headers, handles notification REST CRUD, and pushes on live subagent completion', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-push-http-'))
    cleanupDirs.push(tmpRoot)

    // Stage PWA public assets + index.html in a temp webDir
    const webDir = path.join(tmpRoot, 'web')
    await fs.mkdir(webDir, { recursive: true })
    const publicDir = path.resolve(__dirname, '../../apps/cloud/web-src/public')
    for (const file of ['manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png']) {
      await fs.copyFile(path.join(publicDir, file), path.join(webDir, file))
    }
    await fs.writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>Pi Cloud</title>')

    const deliveredRequests: Array<{ url: string; urgency: string | null }> = []
    const fakePushFetch: typeof fetch = vi.fn(async (input, init) => {
      const h = new Headers(init?.headers)
      deliveredRequests.push({ url: String(input), urgency: h.get('urgency') })
      return new Response(null, { status: 201 })
    })

    const server = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: path.join(tmpRoot, 'data'),
        webDir,
        cookieSecret: randomBytes(32).toString('hex'),
        encryptionKey: randomBytes(32),
        secureCookies: false,
      },
      {
        probeConfig: async () => ({ ok: true }),
        webAccessExtensionPaths: () => [],
        pushFetch: fakePushFetch,
        subagentEventThrottleMs: 0,
        runEphemeralPrompt: async () => ({
          success: true,
          response: '## Research Findings\nCompleted successfully.',
          toolCallsCount: 2,
        }),
      }
    )
    serversToClose.push(server)
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`

    // 1. PWA static assets & headers
    const manifestRes = await fetch(`${base}/manifest.webmanifest`)
    expect(manifestRes.status).toBe(200)
    expect(manifestRes.headers.get('content-type')).toContain('application/manifest+json')
    const manifestJson = (await manifestRes.json()) as { display: string; icons: unknown[] }
    expect(manifestJson.display).toBe('standalone')
    expect(manifestJson.icons.length).toBeGreaterThanOrEqual(2)

    const swRes = await fetch(`${base}/sw.js`)
    expect(swRes.status).toBe(200)
    expect(swRes.headers.get('service-worker-allowed')).toBe('/')
    expect(swRes.headers.get('content-security-policy')).toContain("worker-src 'self'")
    expect(swRes.headers.get('content-security-policy')).toContain("manifest-src 'self'")

    const iconRes = await fetch(`${base}/icon-192.png`)
    expect(iconRes.status).toBe(200)
    expect(iconRes.headers.get('content-type')).toBe('image/png')

    // 2. Auth gate on notification endpoints
    expect((await fetch(`${base}/v1/notifications/config`)).status).toBe(401)

    // Setup & login
    await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'password-1234' }),
    })
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'password-1234' }),
    })
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    const authHeaders = {
      cookie,
      origin: base,
      'content-type': 'application/json',
    }

    // 3. Read & update notification config
    const cfgRes = await fetch(`${base}/v1/notifications/config`, { headers: { cookie } })
    expect(cfgRes.status).toBe(200)
    const cfgBody = (await cfgRes.json()) as {
      vapidPublicKey: string
      prefs: { enabled: boolean }
      subscriptions: unknown[]
    }
    expect(cfgBody.vapidPublicKey.length).toBeGreaterThan(60)
    expect(cfgBody.prefs.enabled).toBe(true)

    const saveRes = await fetch(`${base}/v1/notifications/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ quietHoursEnabled: false, subagentFinished: true }),
    })
    expect(saveRes.status).toBe(200)

    // 4. Register Web Push subscription via HTTP
    const keys = await generateTestWebPushKeys()
    const subRes = await fetch(`${base}/v1/notifications/subscriptions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'web_push',
        endpoint: 'https://fcm.googleapis.com/fcm/send/live-e2e-sub',
        keys,
        deviceLabel: 'Chrome Desktop',
      }),
    })
    expect(subRes.status).toBe(200)
    const subBody = (await subRes.json()) as { subscription: { id: string } }
    expect(subBody.subscription.id).toMatch(/^push-/)

    // 5. Trigger test push via HTTP
    const testRes = await fetch(`${base}/v1/notifications/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    })
    expect(testRes.status).toBe(200)
    const testBody = (await testRes.json()) as { result: { delivered: number; attempted: number } }
    expect(testBody.result.attempted).toBe(1)
    expect(testBody.result.delivered).toBe(1)

    // 6. Configure dummy cloud model so agent is ready, then spawn a real subagent -> triggers Web Push
    vi.spyOn(server.session, 'triggerSubagentEvent').mockResolvedValue({ ok: true })
    const configRes = await fetch(`${base}/v1/cloud-config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        providerId: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-test-push-trigger-key',
      }),
    })
    expect(configRes.status).toBe(200)

    const beforeCount = deliveredRequests.length
    const spawned = await server.subagents.spawn({
      title: 'Push Trigger Check',
      prompt: 'Check status',
    })
    expect(spawned.ok).toBe(true)
    const startWait = Date.now()
    while (deliveredRequests.length <= beforeCount && Date.now() - startWait < 3_000) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(deliveredRequests.length).toBeGreaterThan(beforeCount)

    // 7. Unsubscribe by endpoint & delete check
    const unsubRes = await fetch(`${base}/v1/notifications/unsubscribe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/live-e2e-sub' }),
    })
    expect(unsubRes.status).toBe(200)
    const afterCfg = (await (
      await fetch(`${base}/v1/notifications/config`, { headers: { cookie } })
    ).json()) as { subscriptions: unknown[] }
    expect(afterCfg.subscriptions).toHaveLength(0)
  })
})
