// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes, webcrypto } from 'node:crypto'
import { createRequire } from 'node:module'
import { WebSocket } from 'ws'
import {
  isAllowedCloudFetchUrl,
  isPublicIpAddress,
  WEB_SEARCH_TOOL_NAMES,
} from 'pi-bridge/web-search'
import { CLOUD_PROTOCOL_VERSION } from 'pi-bridge'
import { sanitizeAgentShellEnv } from '../../pi-bridge/src/agent-runtime-types'
import { sanitizeChildEnv } from '../../electron/env-sanitize'
import {
  createCloudWebGuardExtension,
  saveCloudWebSearchConfig,
} from '../../apps/cloud/src/agent/web-search'
import { loadConfig } from '../../apps/cloud/src/config'
import {
  CloudPushService,
  isAllowedWebPushEndpoint,
  normalizeNotificationPrefs,
  sanitizeNotificationText,
} from '../../apps/cloud/src/notifications/push-service'
import { CLOUD_DB_SCHEMA_VERSION, CloudStore } from '../../apps/cloud/src/store/store'
import { CloudKnowledgeService } from '../../apps/cloud/src/knowledge/knowledge-service'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'

const requireFromHere = createRequire(import.meta.url)

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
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

describe('Phase 1: Security, Data-Loss Prevention & Infinite-Loop Stop-Gap', () => {
  it('blocks private/reserved IPv4, IPv6, IPv4-mapped IPv6, CGNAT, and trailing-dot local hostnames', () => {
    // Public IPs allowed
    expect(isPublicIpAddress('8.8.8.8')).toBe(true)
    expect(isPublicIpAddress('1.1.1.1')).toBe(true)
    expect(isPublicIpAddress('2001:4860:4860::8888')).toBe(true)
    expect(isPublicIpAddress('::ffff:8.8.8.8')).toBe(true)

    // Private / reserved / loopback / metadata / CGNAT blocked
    for (const ip of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.1.2.3',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '224.0.0.1',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
    ]) {
      expect(isPublicIpAddress(ip), `expected ${ip} to be non-public`).toBe(false)
    }

    for (const url of [
      'http://127.0.0.1:8787/v1/health',
      'http://10.0.0.1/admin',
      'http://100.64.0.10/internal',
      'http://172.16.0.5/secret',
      'http://192.168.1.1/router',
      'http://0.0.0.0:8787/',
      'http://[::1]:8787/',
      'http://[::ffff:127.0.0.1]:8787/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://localhost.:8787/',
      'http://sub.localhost./',
      'http://metadata.google.internal./',
      'http://service.local/',
      'http://0x7f000001/',
    ]) {
      expect(isAllowedCloudFetchUrl(url), `expected ${url} to be blocked`).toBe(false)
    }

    expect(isAllowedCloudFetchUrl('https://docs.python.org/3/')).toBe(true)
    expect(isAllowedCloudFetchUrl('https://[2001:4860:4860::8888]/')).toBe(true)
    expect(isAllowedWebPushEndpoint('https://[::ffff:127.0.0.1]/push')).toBe(false)
    expect(isAllowedWebPushEndpoint('https://100.64.0.1/push')).toBe(false)
  })

  it('blocks custom proxy parameter across all web search tools and preserves endpoint when omitted', async () => {
    let handler: ((event: { toolName: string; input: unknown }) => Promise<{ block?: boolean; reason?: string } | undefined>) | null =
      null
    createCloudWebGuardExtension(silentLogger)({
      on(eventName: string, fn: typeof handler) {
        if (eventName === 'tool_call') handler = fn
      },
    } as never)
    expect(handler).toBeTruthy()

    for (const toolName of WEB_SEARCH_TOOL_NAMES) {
      const blocked = await handler!({
        toolName,
        input: { url: 'https://example.com', query: 'news', proxy: 'http://127.0.0.1:8787' },
      })
      expect(blocked?.block, `${toolName} must block proxy param`).toBe(true)
    }

    const allowed = await handler!({
      toolName: 'fetch_content',
      input: { url: 'https://example.com/article' },
    })
    expect(allowed).toBeUndefined()

    const dir = await makeTempDir('pi-cloud-ws-endpoint-')
    const store = await CloudStore.open(dir)
    try {
      const key = randomBytes(32)
      const first = await saveCloudWebSearchConfig(store, key, {
        provider: 'zai',
        endpoint: 'global',
        keys: { zai: 'zai-secret-1' },
      })
      expect(first.ok).toBe(true)
      if (first.ok) expect(first.config.endpoint).toBe('global')

      const second = await saveCloudWebSearchConfig(store, key, {
        provider: 'zai',
        keys: { tavily: 'tvly-key-2' },
      })
      expect(second.ok).toBe(true)
      if (second.ok) expect(second.config.endpoint).toBe('global')
    } finally {
      store.close()
    }
  })

  it('strips PI_CLOUD_* and cloud secret suffixes in both sanitizeAgentShellEnv and sanitizeChildEnv', () => {
    const dirty: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      NODE_ENV: 'production',
      PI_CLOUD_ENC_KEY: 'super-secret-enc-key',
      PI_CLOUD_COOKIE_SECRET: 'super-secret-cookie',
      PI_CLOUD_SETUP_TOKEN: 'setup-tok',
      CUSTOM_ENC_KEY: 'k1',
      APP_COOKIE_SECRET: 'k2',
      BOOT_SETUP_TOKEN: 'k3',
      JWT_SIGNING_KEY: 'k4',
    }
    for (const sanitized of [sanitizeAgentShellEnv(dirty), sanitizeChildEnv(dirty)]) {
      expect(sanitized.PATH).toBe('/usr/bin')
      expect(sanitized.NODE_ENV).toBe('production')
      expect(sanitized.PI_CLOUD_ENC_KEY).toBeUndefined()
      expect(sanitized.PI_CLOUD_COOKIE_SECRET).toBeUndefined()
      expect(sanitized.PI_CLOUD_SETUP_TOKEN).toBeUndefined()
      expect(sanitized.CUSTOM_ENC_KEY).toBeUndefined()
      expect(sanitized.APP_COOKIE_SECRET).toBeUndefined()
      expect(sanitized.BOOT_SETUP_TOKEN).toBeUndefined()
      expect(sanitized.JWT_SIGNING_KEY).toBeUndefined()
    }
  })

  it('enforces Web Push DNS SSRF checks, redirect: error, key validation, VAPID rotation pruning, and clampHour/surrogate safety', async () => {
    // loadConfig derives https://<domain> VAPID subject & validates port / encryptionKey
    const cfg = loadConfig({
      domain: 'cloud.demo.org',
      encryptionKey: randomBytes(32),
      cookieSecret: 'cookie-secret-test',
    })
    expect(cfg.vapidSubject).toBe('https://cloud.demo.org')
    expect(() =>
      loadConfig({ port: 70_000, encryptionKey: randomBytes(32), cookieSecret: 's' })
    ).toThrow(/PI_CLOUD_PORT/)
    expect(() =>
      loadConfig({ encryptionKey: Buffer.alloc(16), cookieSecret: 's' })
    ).toThrow(/32-byte/)

    // clampHour rejects null / empty / boolean instead of turning them into 0
    const prefs = normalizeNotificationPrefs({
      quietStartHour: null as unknown as number,
      quietEndHour: '' as unknown as number,
    })
    expect(prefs.quietStartHour).toBe(23)
    expect(prefs.quietEndHour).toBe(8)

    // Surrogate-safe truncation never leaves a lone high surrogate
    const emojiText = '😀'.repeat(20)
    const truncated = sanitizeNotificationText(emojiText, 5)
    expect(Array.from(truncated)).toHaveLength(5)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncated)).toBe(false)

    const dir = await makeTempDir('pi-cloud-push-p1-')
    const encKey1 = randomBytes(32)
    const store = await CloudStore.open(dir)
    try {
      const fetchCalls: RequestInit[] = []
      let status = 201
      const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
        fetchCalls.push(init ?? {})
        return new Response(null, { status })
      })

      let resolvedIps = [{ address: '127.0.0.1' }]
      const svc = new CloudPushService({
        store,
        encryptionKey: encKey1,
        vapidSubject: 'https://cloud.demo.org',
        fetchImpl: fakeFetch,
        lookupImpl: async () => resolvedIps,
        logger: silentLogger,
      })

      // Rejects invalid key lengths / formats
      expect(() =>
        svc.registerSubscription({
          kind: 'web_push',
          endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
          keys: { p256dh: 'short', auth: 'short' },
        })
      ).toThrow(/invalid/i)

      const validKeys = await generateTestWebPushKeys()
      svc.registerSubscription({
        kind: 'web_push',
        endpoint: 'https://fcm.googleapis.com/fcm/send/rebind-test',
        keys: validKeys,
      })

      // DNS resolves to loopback -> blocked without calling fetch
      const blocked = await svc.sendTest()
      expect(blocked.delivered).toBe(0)
      expect(blocked.errors[0]?.message).toMatch(/non-public/i)
      expect(fetchCalls).toHaveLength(0)

      // DNS resolves to public IP -> fetch called with redirect: 'error'
      resolvedIps = [{ address: '142.250.72.206' }]
      const ok = await svc.sendTest()
      expect(ok.delivered).toBe(1)
      expect(fetchCalls[0]?.redirect).toBe('error')

      // Two consecutive 401 responses prune unauthorized subscription
      status = 401
      const first401 = await svc.sendTest()
      expect(first401.removed).toBe(0)
      expect(store.listPushSubscriptions()).toHaveLength(1)
      const second401 = await svc.sendTest()
      expect(second401.removed).toBe(1)
      expect(store.listPushSubscriptions()).toHaveLength(0)

      // Re-register, then reopen with a different encryption key -> VAPID regeneration prunes stale web_push subs
      svc.registerSubscription({
        kind: 'web_push',
        endpoint: 'https://fcm.googleapis.com/fcm/send/stale-sub',
        keys: validKeys,
      })
      expect(store.listPushSubscriptions()).toHaveLength(1)
      const svcRotated = new CloudPushService({
        store,
        encryptionKey: randomBytes(32),
        vapidSubject: 'https://cloud.demo.org',
        fetchImpl: fakeFetch,
        lookupImpl: async () => resolvedIps,
        logger: silentLogger,
      })
      await svcRotated.ensureVapidKeys()
      expect(store.listPushSubscriptions().filter((s) => s.kind === 'web_push')).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('prevents knowledge base >30-chunk data loss, preserves markdown headings, enforces schema forward guard, and avoids note clobbering upload', async () => {
    const dir = await makeTempDir('pi-cloud-kb-v10-')
    const store = await CloudStore.open(dir)
    const kb = new CloudKnowledgeService(store)

    try {
      expect(CLOUD_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(11)
      expect(store.getSchemaVersion()).toBe(CLOUD_DB_SCHEMA_VERSION)

      // Build a large markdown note producing > 35 chunks
      const sections: string[] = []
      for (let i = 1; i <= 40; i += 1) {
        sections.push(`# Section ${i}\n\nParagraph ${i} ${'content '.repeat(140)}END_MARKER_${i}.`)
      }
      const originalMarkdown = sections.join('\n\n')
      const created = kb.addNote({
        title: 'Large Architecture Spec',
        content: originalMarkdown,
        tags: ['arch'],
      })
      expect(created.doc.chunkCount).toBeGreaterThan(30)

      // Lossless read returns exact original markdown including headings and tail section 40
      const fullBefore = kb.readFullDocument(created.doc.id)
      expect(fullBefore?.content).toBe(originalMarkdown)
      expect(fullBefore?.content).toContain('# Section 1')
      expect(fullBefore?.content).toContain('END_MARKER_40.')

      // Metadata-only edit (title/tags) must NOT truncate chunks or alter raw_content, and updates FTS title
      const metaUpdated = kb.updateDocument(created.doc.id, {
        title: 'Renamed Architecture Blueprint',
        tags: ['arch', 'v2'],
      })
      expect(metaUpdated?.doc.chunkCount).toBe(created.doc.chunkCount)
      expect(store.readAllKnowledgeChunks(created.doc.id)).toHaveLength(created.doc.chunkCount)
      expect(kb.readFullDocument(created.doc.id)?.content).toBe(originalMarkdown)
      expect(kb.search('Renamed Architecture Blueprint').length).toBeGreaterThan(0)

      // Uploading a file and then creating a note with identical text must NOT overwrite the upload record
      const sharedText = 'Shared exact document text for dedup isolation test.'
      const uploaded = await kb.addFromBuffer({
        bytes: Buffer.from(sharedText, 'utf8'),
        filename: 'original-spec.txt',
        tags: ['orig'],
      })
      const note = kb.addNote({
        title: 'Copied Note',
        content: sharedText,
        tags: ['note'],
      })
      expect(note.deduplicated).toBe(false)
      expect(note.doc.id).not.toBe(uploaded.doc.id)
      expect(kb.get(uploaded.doc.id)?.source).toBe('upload')
      expect(kb.get(note.doc.id)?.source).toBe('note')
    } finally {
      store.close()
    }

    // Forward schema version guard rejects opening a newer schema version
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite')
    const rawDb = new DatabaseSync(path.join(dir, 'cloud.db'))
    rawDb.exec('PRAGMA user_version = 99;')
    rawDb.close()
    await expect(CloudStore.open(dir)).rejects.toThrow(/Unsupported cloud\.db schema version 99/i)
  })

  it('rejects cross-origin /v1/pair, preserves sessionVersion on password rehash, and stops non-default mark_read storm after restart', async () => {
    const dir = await makeTempDir('pi-cloud-p1-server-')
    const encKey = randomBytes(32)
    const cookieSecret = 'phase1-cookie-secret-32-chars-minimum!'

    // Pre-populate store with an account (sessionVersion=3), a second role, a persisted read baseline,
    // and a terminal task finished AFTER lastReadAt (simulating restart with persisted task unread)
    const seedStore = await CloudStore.open(dir)
    const t0 = Date.now() - 60_000
    await seedStore.createAccount({
      passwordHash: 'old-hash',
      salt: 'old-salt',
      createdAt: t0,
      updatedAt: t0,
      sessionVersion: 3,
    })
    await seedStore.updateAccountPasswordHash('new-hash', 'new-salt', t0 + 100)
    const acct = seedStore.getAccount()
    expect(acct?.passwordHash).toBe('new-hash')
    expect(acct?.sessionVersion).toBe(3)

    seedStore.upsertRole({
      id: 'architect',
      slug: 'architect',
      name: '架构师',
      avatar: 'cpu',
      description: 'Architecture specialist',
      systemPrompt: '',
      sessionId: null,
      modelId: null,
      thinkingLevel: null,
      capabilities: {
        webSearch: true,
        knowledgeRead: true,
        knowledgeWrite: true,
        memoryReadWrite: true,
        schedules: true,
        desktopDispatch: false,
        subagents: true,
        mcpMode: 'all',
        allowAsSubagent: true,
      },
      memoryPolicy: 'global_plus_role',
      knowledgeTags: [],
      isDefault: false,
      archived: false,
      sortOrder: 1,
      createdAt: t0,
      updatedAt: t0,
    })
    await seedStore.setReadState(0, t0)
    seedStore.setRoleReadState('default', 0, t0)
    seedStore.setRoleReadState('architect', 0, t0)
    await seedStore.saveTask({
      id: 'T-1',
      status: 'done',
      idempotencyKey: 'idem-1',
      spec: {
        workUnitId: 'u-1',
        deviceId: 'dev-1',
        repo: { workspacePath: '/repo' },
        title: 'Finished task',
        background: 'bg',
        goal: 'goal',
        acceptance: 'acc',
        output: { summary: true, changeList: false, testResult: false },
        commit: false,
        authorizationId: 'auth-1',
      },
      createdAt: t0 + 1_000,
      updatedAt: t0 + 5_000,
      finishedAt: t0 + 5_000,
      progress: { step: 1, lastEventAt: t0 + 5_000, changedFiles: [], secretHits: [] },
    })
    seedStore.close()

    const srv = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        encryptionKey: encKey,
        cookieSecret,
      },
      { webAccessExtensionPaths: () => [] }
    )
    serversToClose.push(srv)
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`

    // 1. Cross-origin POST /v1/pair is rejected with 403
    const crossSitePair = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.attacker.example',
      },
      body: JSON.stringify({ code: '123456', deviceName: 'Evil' }),
    })
    expect(crossSitePair.status).toBe(403)

    // 2. Restarted server reports unreadCount = 1 from persisted task; marking architect read clears it cleanly (no storm)
    const snapBefore = await srv.snapshot()
    expect(snapBefore.unreadCount).toBe(1)

    // Connect a paired desktop client token to test WS mark_read on non-default role
    const { createToken, hashToken } = await import('../../apps/cloud/src/auth/credentials')
    const clientToken = createToken()
    await srv.store.addDevice({
      id: 'dev-client',
      name: 'Desktop',
      platform: 'win32',
      token: hashToken(createToken()),
      clientToken: hashToken(clientToken),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      workspaces: [],
      revokedAt: null,
    })

    const ws = new WebSocket(`ws://127.0.0.1:${port}/client/ws`, {
      headers: { authorization: `Bearer ${clientToken}` },
    })
    const waitFrame = (pred: (f: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting ws frame')), 5_000)
        const onMsg = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>
          if (pred(parsed)) {
            clearTimeout(timer)
            ws.off('message', onMsg)
            resolve(parsed)
          }
        }
        ws.on('message', onMsg)
      })

    try {
      await waitFrame((f) => f.type === 'snapshot')

      // 2. Restarted server buckets the persisted default-role task into `default` (not global),
      // so marking `architect` read leaves `default`'s unread intact (no cross-role wipe & no storm),
      // and marking `default` read clears it cleanly to 0.
      const defaultBefore = snapBefore.roles?.find((r) => r.id === 'default')
      const archBefore = snapBefore.roles?.find((r) => r.id === 'architect')
      expect(defaultBefore?.unreadCount).toBe(1)
      expect(archBefore?.unreadCount).toBe(0)

      const readStatePromise = waitFrame(
        (f) => f.type === 'event' && (f.event as { type?: string })?.type === 'read_state'
      )
      ws.send(
        JSON.stringify({
          v: CLOUD_PROTOCOL_VERSION,
          type: 'mark_read',
          seq: snapBefore.lastSeq,
          roleId: 'architect',
          at: Date.now(),
        })
      )
      const readFrame = await readStatePromise
      const evt = readFrame.event as { roleId?: string; unreadCount?: number; roleUnreadCount?: number }
      expect(evt.roleId).toBe('architect')
      expect(evt.roleUnreadCount).toBe(0)
      expect(evt.unreadCount).toBe(1)

      const defaultReadPromise = waitFrame(
        (f) => f.type === 'event' && (f.event as { type?: string })?.type === 'read_state'
      )
      ws.send(
        JSON.stringify({
          v: CLOUD_PROTOCOL_VERSION,
          type: 'mark_read',
          seq: snapBefore.lastSeq,
          roleId: 'default',
          at: Date.now(),
        })
      )
      const defaultReadFrame = await defaultReadPromise
      const defaultEvt = defaultReadFrame.event as {
        roleId?: string
        unreadCount?: number
        roleUnreadCount?: number
      }
      expect(defaultEvt.roleId).toBe('default')
      expect(defaultEvt.roleUnreadCount).toBe(0)
      expect(defaultEvt.unreadCount).toBe(0)
    } finally {
      ws.close()
    }
  })
})
