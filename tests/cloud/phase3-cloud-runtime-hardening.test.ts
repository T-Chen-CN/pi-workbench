/**
 * Phase 3 云端运行时加固回归测试：
 * - 决策 #1：附件 Range 206/416 流式下载、7 天已用附件自动清理、删除角色联动清理角色附件
 * - 决策 #2：voice-cache 7 天 + LRU 容量上限清理
 * - 决策 #4A：主动关怀锁屏推送通用文案（不泄漏内部 hint）+ followedUpAt 保留 livingState.updatedAt + DST 当日零点
 * - 决策 #5：记忆注入 24K 总预算 + 3000 token 动态记忆保底额度
 * - 决策 #6：定时任务连续失败达到阈值后自动暂停并回调熔断通知创建角色
 */

// @vitest-environment node

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLOUD_VOLATILE_MEMORY_RESERVE_TOKENS,
  DEFAULT_CLOUD_ROLE_CAPABILITIES,
  DEFAULT_COMPANION_MODE_CONFIG,
} from 'pi-bridge'
import type { CloudSessionPool } from '../../apps/cloud/src/agent/session-pool'
import { CloudProactiveEngine } from '../../apps/cloud/src/companion/proactive-engine'
import { CloudVoiceService } from '../../apps/cloud/src/companion/voice-service'
import { CloudAttachmentStore } from '../../apps/cloud/src/knowledge/attachments'
import { createCloudServer, type CloudServer } from '../../apps/cloud/src/main'
import { buildCloudPromptLayers } from '../../apps/cloud/src/memory/memory-engine'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import { CloudPushService } from '../../apps/cloud/src/notifications/push-service'
import { CloudScheduler, startOfLocalDayUtcMs } from '../../apps/cloud/src/scheduler/scheduler'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'

const tempDirs: string[] = []
const openStores: CloudStore[] = []
const openServers: CloudServer[] = []
const silentLogger = { info: () => undefined, warn: () => undefined }

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function extractSessionCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? ''
  return header.split(';')[0]?.trim() ?? ''
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()?.close().catch(() => undefined)
  }
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      .catch(() => undefined)
  }
})

describe('Phase 3 云端运行时与产品决策回归测试', () => {
  it('决策 #1：支持 Range 206/416 流式附件下载、7 天已用附件清理与删除角色联动清理附件', async () => {
    const dir = await makeTempDir('pi-p3-attach-')
    const srv = await createCloudServer(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        encryptionKey: randomBytes(32),
        cookieSecret: randomBytes(32).toString('hex'),
      },
      { probeConfig: async () => ({ ok: true }), webAccessExtensionPaths: () => [] }
    )
    openServers.push(srv)
    const port = await srv.listen()
    const base = `http://127.0.0.1:${port}`

    await fetch(`${base}/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'p3-test-password' }),
    })
    const loginRes = await fetch(`${base}/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ password: 'p3-test-password' }),
    })
    const cookie = extractSessionCookie(loginRes)
    const headers = { cookie, origin: base, 'sec-fetch-site': 'same-origin' }

    const roleRes = await fetch(`${base}/v1/roles`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '附件角色', systemPrompt: 'test' }),
    })
    expect(roleRes.status).toBe(200)
    const { role } = (await roleRes.json()) as { role: { id: string } }

    const payload = Buffer.from('0123456789abcdefghij', 'utf-8')
    const upRoleRes = await fetch(`${base}/v1/attachments`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('role-note.txt'),
        'x-mime-type': 'text/plain',
        'x-role-id': role.id,
      },
      body: payload,
    })
    expect(upRoleRes.status).toBe(200)
    const upRole = (await upRoleRes.json()) as { attachment: { id: string } }

    const upDefaultRes = await fetch(`${base}/v1/attachments`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent('default-note.txt'),
        'x-mime-type': 'text/plain',
        'x-role-id': 'default',
      },
      body: payload,
    })
    expect(upDefaultRes.status).toBe(200)
    const upDefault = (await upDefaultRes.json()) as { attachment: { id: string } }

    // RFC 7233 Range: 206 Partial Content
    const rangeRes = await fetch(`${base}/v1/attachments/${upRole.attachment.id}`, {
      headers: { cookie, range: 'bytes=2-6' },
    })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes')
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 2-6/${payload.length}`)
    expect(await rangeRes.text()).toBe('23456')

    // Range 越界返回 416
    const badRangeRes = await fetch(`${base}/v1/attachments/${upRole.attachment.id}`, {
      headers: { cookie, range: 'bytes=999-1005' },
    })
    expect(badRangeRes.status).toBe(416)
    expect(badRangeRes.headers.get('content-range')).toBe(`bytes */${payload.length}`)

    // 删除角色时一并清理归属该角色的附件（不影响默认角色附件）
    const delRoleRes = await fetch(`${base}/v1/roles/${encodeURIComponent(role.id)}`, {
      method: 'DELETE',
      headers,
    })
    expect(delRoleRes.status).toBe(200)
    expect(srv.store.getAttachment(upRole.attachment.id)).toBeNull()
    expect(srv.store.getAttachment(upDefault.attachment.id)).not.toBeNull()

    // 7 天已用附件自动清理
    const dir2 = await makeTempDir('pi-p3-attach-prune-')
    const store = await CloudStore.open(dir2)
    openStores.push(store)
    let fakeNow = Date.parse('2026-12-01T00:00:00Z')
    const svc = new CloudAttachmentStore(dir2, store, { now: () => fakeNow })
    await svc.init()
    const oldAtt = await svc.saveUpload({
      filename: 'old.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('old content'),
      roleId: 'default',
    })
    svc.markUsed([oldAtt.attachment.id], 'default')

    fakeNow += 5 * 24 * 60 * 60 * 1000
    const freshAtt = await svc.saveUpload({
      filename: 'fresh.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('fresh content'),
      roleId: 'default',
    })
    svc.markUsed([freshAtt.attachment.id], 'default')

    fakeNow += 3 * 24 * 60 * 60 * 1000
    const pruned = await svc.pruneExpiredUsed()
    expect(pruned).toBe(1)
    expect(store.getAttachment(oldAtt.attachment.id)).toBeNull()
    expect(store.getAttachment(freshAtt.attachment.id)).not.toBeNull()
  })

  it('决策 #2：voice-cache 按 7 天 TTL 与 LRU 容量上限清理', async () => {
    const dir = await makeTempDir('pi-p3-voice-prune-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const voice = new CloudVoiceService({
      dataDir: dir,
      store,
      encryptionKey: randomBytes(32),
      logger: silentLogger,
    })
    const cacheDir = path.join(dir, 'voice-cache')
    await fs.mkdir(cacheDir, { recursive: true })

    const now = Date.parse('2026-12-10T00:00:00Z')
    const oldFile = path.join(cacheDir, 'old.mp3')
    const midFile = path.join(cacheDir, 'mid.mp3')
    const newFile = path.join(cacheDir, 'new.mp3')
    await fs.writeFile(oldFile, Buffer.alloc(100, 1))
    await fs.writeFile(midFile, Buffer.alloc(100, 2))
    await fs.writeFile(newFile, Buffer.alloc(100, 3))

    const dayMs = 24 * 60 * 60 * 1000
    await fs.utimes(oldFile, (now - 8 * dayMs) / 1000, (now - 8 * dayMs) / 1000)
    await fs.utimes(midFile, (now - 3 * dayMs) / 1000, (now - 3 * dayMs) / 1000)
    await fs.utimes(newFile, (now - 1 * dayMs) / 1000, (now - 1 * dayMs) / 1000)

    const removed = await voice.pruneCache(7 * dayMs, 150, now)
    expect(removed).toBe(2)
    const remaining = await fs.readdir(cacheDir)
    expect(remaining).toEqual(['new.mp3'])
  })

  it('决策 #6：定时任务连续失败达到阈值后自动暂停并唤醒创建角色说明原因', async () => {
    const dir = await makeTempDir('pi-p3-sched-breaker-')
    const store = await CloudStore.open(dir)
    openStores.push(store)

    const breakerEvents: Array<{ roleId: string; failures: number; lastError: string }> = []
    let failCount = 0
    const scheduler = new CloudScheduler({
      store,
      logger: silentLogger,
      circuitBreakerThreshold: 3,
      onFire: async () => {
        failCount += 1
        return { ok: false, error: `upstream failed #${failCount}` }
      },
      onCircuitBreak: async (schedule, lastError, consecutiveFailures) => {
        breakerEvents.push({
          roleId: schedule.roleId ?? 'default',
          failures: consecutiveFailures,
          lastError,
        })
      },
    })
    scheduler.start()

    try {
      const created = scheduler.create({
        title: 'Flaky Monitor',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        prompt: 'Check status',
        roleId: 'default',
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return

      await scheduler.runNow(created.schedule.id)
      expect(scheduler.get(created.schedule.id)?.enabled).toBe(true)
      expect(scheduler.get(created.schedule.id)?.consecutiveFailures).toBe(1)

      await scheduler.runNow(created.schedule.id)
      expect(scheduler.get(created.schedule.id)?.enabled).toBe(true)
      expect(scheduler.get(created.schedule.id)?.consecutiveFailures).toBe(2)

      // 第 3 次失败触发熔断：自动暂停 + 回调唤醒创建角色
      await scheduler.runNow(created.schedule.id)
      await scheduler.awaitIdle()
      const paused = scheduler.get(created.schedule.id)!
      expect(paused.enabled).toBe(false)
      expect(paused.nextRunAt).toBeNull()
      expect(paused.consecutiveFailures).toBe(3)
      expect(breakerEvents).toHaveLength(1)
      expect(breakerEvents[0]).toEqual({
        roleId: 'default',
        failures: 3,
        lastError: 'upstream failed #3',
      })
    } finally {
      scheduler.stop()
    }
  })

  it('决策 #4A：主动关怀锁屏推送采用通用文案不泄漏 hint，且 followedUpAt 保留 livingState.updatedAt 与 DST 零点正确', async () => {
    const dir = await makeTempDir('pi-p3-proactive-4a-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const pushService = new CloudPushService({
      store,
      encryptionKey: randomBytes(32),
      logger: silentLogger,
    })
    const pushedPayloads: Array<{ title: string; body: string }> = []
    pushService.notify = vi.fn(async (payload) => {
      pushedPayloads.push({ title: payload.title, body: payload.body })
      return { attempted: 1, delivered: 1, removed: 0, errors: [] }
    })

    const noonShanghai = Date.parse('2026-12-02T04:00:00Z')
    const role: CloudRoleRecord = {
      id: 'role-xiaoman',
      slug: 'xiaoman',
      name: '小满',
      avatar: 'heart',
      description: '老友',
      systemPrompt: '真诚轻松。',
      isDefault: false,
      archived: false,
      sortOrder: 1,
      modelId: null,
      thinkingLevel: 'off',
      memoryPolicy: 'role_only',
      knowledgeTags: [],
      capabilities: { ...DEFAULT_CLOUD_ROLE_CAPABILITIES, desktopDispatch: false, mcpMode: 'none' },
      companionConfig: {
        ...DEFAULT_COMPANION_MODE_CONFIG,
        proactive: { level: 'events_only', maxPerDay: 2, minGapHours: 4 },
      },
      sessionId: null,
      lastMessageAt: noonShanghai - 8 * 3600_000,
      createdAt: noonShanghai - 86_400_000,
      updatedAt: noonShanghai - 86_400_000,
    }
    store.upsertRole(role)
    store.setRoleLastUserMessageAt(role.id, noonShanghai - 8 * 3600_000)
    const initialUpdatedAt = noonShanghai - 2 * 3600_000
    store.upsertRoleLivingState({
      roleId: role.id,
      summary: '准备体检',
      moodHint: '有点紧张',
      openThreads: [
        {
          id: 'th-med',
          topic: '医院复查报告结果',
          createdAt: initialUpdatedAt,
          dueAt: noonShanghai - 3600_000,
          followedUpAt: null,
        },
      ],
      lastExtractedEntryId: 'e-1',
      updatedAt: initialUpdatedAt,
    })

    const sendProactiveTurn = vi.fn(async () => ({ ok: true }))
    const sessionPool = {
      getIfLoaded: vi.fn(() => null),
      ensureOpen: vi.fn(async () => ({ ok: true as const, session: { sendProactiveTurn } })),
    } as unknown as CloudSessionPool
    const engine = new CloudProactiveEngine({
      store,
      memoryStore,
      sessionPool,
      pushService,
      completeAuxiliary: vi.fn(async () =>
        JSON.stringify({
          action: 'send',
          trigger: 'open_thread',
          threadId: 'th-med',
          reason: '复查时间已过',
          hint: '私密敏感提示：问问医院复查报告指标是不是正常',
        })
      ),
      isAgentReady: () => true,
      logger: silentLogger,
    })

    const res = await engine.evaluateRole(role.id, noonShanghai)
    expect(res.status).toBe('sent')
    expect(pushedPayloads).toHaveLength(1)
    expect(pushedPayloads[0].body).toBe('小满 发来了一条消息')
    expect(pushedPayloads[0].body).not.toContain('医院复查')

    const stateAfter = store.getRoleLivingState(role.id)!
    expect(stateAfter.openThreads[0].followedUpAt).toBe(noonShanghai)
    expect(stateAfter.updatedAt).toBe(initialUpdatedAt)

    const nyMiddayDst = Date.parse('2026-03-08T18:00:00Z')
    expect(startOfLocalDayUtcMs(nyMiddayDst, 'America/New_York')).toBe(
      Date.parse('2026-03-08T05:00:00Z')
    )
  })

  it('决策 #5：静态文档过大时仍为动态记忆保留至少 3000 token 保底额度', async () => {
    const dir = await makeTempDir('pi-p3-mem-budget-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)

    // 写入近 60 KB（远超 7500 token 窗口配额）的大 USER.md
    await memoryStore.writeDoc('USER.md', '用户长期背景档案。'.repeat(2_000))
    memoryStore.addMemory({
      kind: 'fact',
      content: '用户本周五下午三点在杭州有一场重要评审会议，必须提前准备材料。',
      tags: ['hangzhou', 'review'],
      source: 'manual',
      pinned: true,
    })

    const layers = await buildCloudPromptLayers(memoryStore, '杭州评审会议', {
      contextWindowTokens: 30_000,
    })
    expect(CLOUD_VOLATILE_MEMORY_RESERVE_TOKENS).toBe(3_000)
    expect(layers.volatileContext).toContain('杭州有一场重要评审会议')
  })
})
