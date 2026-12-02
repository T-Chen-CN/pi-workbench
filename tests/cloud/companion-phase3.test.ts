/**
 * Companion AI Phase 3 回归测试：
 * - 主动关怀心跳引擎 5 道硬护栏（免打扰 / 最小间隔 / 单日配额 / 连续 2 次无回复退避 / 辅助模型 SKIP 否决）
 * - 成功触发后通过隐藏指令发送自然关怀、标记 openThread.followedUpAt、写审计日志并受 companionCheckin 推送开关约束
 */

import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COMPANION_MODE_CONFIG } from 'pi-bridge'
import { CloudStore, type CloudRoleRecord } from '../../apps/cloud/src/store/store'
import { CloudMemoryStore } from '../../apps/cloud/src/memory/memory-store'
import { CloudPushService } from '../../apps/cloud/src/notifications/push-service'
import { CloudProactiveEngine } from '../../apps/cloud/src/companion/proactive-engine'
import type { CloudSessionPool } from '../../apps/cloud/src/agent/session-pool'

const tempDirs: string[] = []
const openStores: CloudStore[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRole(
  overrides: Partial<CloudRoleRecord> & {
    proactive?: { level: 'off' | 'events_only' | 'gentle'; maxPerDay: number; minGapHours: number }
  } = {}
): CloudRoleRecord {
  const now = Date.parse('2026-12-02T04:00:00Z') // 12:00 Asia/Shanghai
  return {
    id: overrides.id ?? 'role-lin',
    slug: 'lin',
    name: '林深',
    avatar: 'heart',
    description: '朋友',
    systemPrompt: '温和真诚的朋友。',
    isDefault: false,
    archived: false,
    sortOrder: 1,
    modelId: null,
    thinkingLevel: 'off',
    memoryPolicy: 'role_only',
    knowledgeTags: [],
    capabilities: {
      webSearch: true,
      knowledgeRead: false,
      knowledgeWrite: false,
      memoryReadWrite: true,
      schedules: true,
      desktopDispatch: false,
      subagents: false,
      mcpMode: 'none',
      allowAsSubagent: false,
    },
    companionConfig: {
      ...DEFAULT_COMPANION_MODE_CONFIG,
      proactive: overrides.proactive ?? { level: 'events_only', maxPerDay: 2, minGapHours: 4 },
    },
    sessionId: null,
    lastMessageAt: overrides.lastMessageAt ?? now - 10 * 3600_000,
    createdAt: now - 86_400_000,
    updatedAt: now - 86_400_000,
    ...overrides,
  }
}

afterEach(async () => {
  while (openStores.length > 0) {
    openStores.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
  }
})

describe('Companion AI Phase 3 — Proactive Heartbeat Engine', () => {
  it('严格执行免打扰、最小间隔、单日配额与连续 2 次无回复退避 4 道硬护栏', async () => {
    const dir = await makeTempDir('pi-comp-p3-guard-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const encKey = randomBytes(32)
    const notifySpy = vi.fn(async () => ({ attempted: 0, delivered: 0, removed: 0, errors: [] }))
    const pushService = new CloudPushService({
      store,
      encryptionKey: encKey,
      logger: { info: vi.fn(), warn: vi.fn() },
    })
    pushService.notify = notifySpy

    const sendProactiveTurn = vi.fn(async () => ({ ok: true }))
    const sessionPool = {
      getIfLoaded: vi.fn(() => null),
      ensureOpen: vi.fn(async () => ({ ok: true as const, session: { sendProactiveTurn } })),
    } as unknown as CloudSessionPool
    const completeAuxiliary = vi.fn(async () =>
      JSON.stringify({
        action: 'send',
        trigger: 'open_thread',
        threadId: 'th-1',
        reason: '面试刚结束',
        hint: '问问今天的架构师面试感觉怎么样',
      })
    )

    const noonShanghai = Date.parse('2026-12-02T04:00:00Z') // 12:00 Asia/Shanghai
    const midnightShanghai = Date.parse('2026-12-02T16:30:00Z') // 00:30 Asia/Shanghai
    const role = makeRole({
      lastMessageAt: noonShanghai - 8 * 3600_000,
      proactive: { level: 'gentle', maxPerDay: 2, minGapHours: 4 },
    })
    store.upsertRole(role)
    store.setRoleLastUserMessageAt(role.id, noonShanghai - 8 * 3600_000)

    const engine = new CloudProactiveEngine({
      store,
      memoryStore,
      sessionPool,
      pushService,
      completeAuxiliary,
      isAgentReady: () => true,
      logger: { info: vi.fn(), warn: vi.fn() },
    })

    // 护栏 1：免打扰时段（23:00-08:00 Asia/Shanghai），即使 approvalBypassQuiet=true 也绝不绕过
    pushService.savePrefs({
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 8,
      quietTimezone: 'Asia/Shanghai',
      approvalBypassQuiet: true,
    })
    const quietOut = await engine.evaluateRole(role.id, midnightShanghai)
    expect(quietOut.status).toBe('suppressed_quiet')
    expect(completeAuxiliary).not.toHaveBeenCalled()

    // 护栏 2：最小间隔（距上次消息仅 2 小时 < minGapHours=4）
    store.updateRoleLastMessage(role.id, '刚刚聊过', noonShanghai - 2 * 3600_000)
    const cooldownOut = await engine.evaluateRole(role.id, noonShanghai)
    expect(cooldownOut.status).toBe('suppressed_cooldown')
    expect(completeAuxiliary).not.toHaveBeenCalled()

    // 护栏 3：单日配额（当日已发 2 条达到 maxPerDay=2）
    store.updateRoleLastMessage(role.id, '早安', noonShanghai - 8 * 3600_000)
    store.appendProactiveLog({
      id: 'p1',
      roleId: role.id,
      at: noonShanghai - 6 * 3600_000,
      status: 'sent',
      trigger: 'checkin',
      reason: 'r1',
      preview: 'p1',
    })
    store.appendProactiveLog({
      id: 'p2',
      roleId: role.id,
      at: noonShanghai - 5 * 3600_000,
      status: 'sent',
      trigger: 'checkin',
      reason: 'r2',
      preview: 'p2',
    })
    const quotaOut = await engine.evaluateRole(role.id, noonShanghai)
    expect(quotaOut.status).toBe('suppressed_quota')

    // 护栏 4：次日额度刷新，但最近 2 次 sent 均在用户最后一次发言之后 → 触发防骚扰退避
    const nextDayNoon = noonShanghai + 24 * 3600_000
    const backoffOut = await engine.evaluateRole(role.id, nextDayNoon)
    expect(backoffOut.status).toBe('suppressed_backoff')
    expect(sendProactiveTurn).not.toHaveBeenCalled()

    // 用户重新发言后（并过了最小间隔），退避解除，可以正常发送
    store.setRoleLastUserMessageAt(role.id, nextDayNoon + 1000)
    const afterUserReply = nextDayNoon + 6 * 3600_000
    store.updateRoleLastMessage(role.id, '我回来了', nextDayNoon + 1000)
    const sentOut = await engine.evaluateRole(role.id, afterUserReply)
    expect(sentOut.status).toBe('sent')
    expect(sendProactiveTurn).toHaveBeenCalledTimes(1)
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'companionCheckin',
        title: role.name,
      })
    )
  })

  it('events_only 无待跟进事项时零调用跳过；命中 openThread 时自动标记 followedUpAt 避免重复追问', async () => {
    const dir = await makeTempDir('pi-comp-p3-thread-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const pushService = new CloudPushService({
      store,
      encryptionKey: randomBytes(32),
      logger: { info: vi.fn(), warn: vi.fn() },
    })

    const sendProactiveTurn = vi.fn(async () => ({ ok: true }))
    const sessionPool = {
      getIfLoaded: vi.fn(() => null),
      ensureOpen: vi.fn(async () => ({ ok: true as const, session: { sendProactiveTurn } })),
    } as unknown as CloudSessionPool

    const now = Date.parse('2026-12-02T05:00:00Z') // 13:00 Asia/Shanghai
    const role = makeRole({
      lastMessageAt: now - 10 * 3600_000,
      proactive: { level: 'events_only', maxPerDay: 2, minGapHours: 4 },
    })
    store.upsertRole(role)
    store.setRoleLastUserMessageAt(role.id, now - 10 * 3600_000)

    const completeAuxiliary = vi.fn(async () =>
      JSON.stringify({
        action: 'send',
        trigger: 'open_thread',
        threadId: 'th-exam',
        reason: '考试结束了',
        hint: '顺口问问今天的考试顺不顺利',
      })
    )

    const engine = new CloudProactiveEngine({
      store,
      memoryStore,
      sessionPool,
      pushService,
      completeAuxiliary,
      isAgentReady: () => true,
      logger: { info: vi.fn(), warn: vi.fn() },
    })

    // 无 openThreads 且无 milestone → 零 LLM 调用直接跳过
    const noEvent = await engine.evaluateRole(role.id, now)
    expect(noEvent.status).toBe('skipped')
    expect(completeAuxiliary).not.toHaveBeenCalled()

    // 写入一条未跟进的 openThread 后再次评估 → 发送并标记 followedUpAt
    store.upsertRoleLivingState({
      roleId: role.id,
      summary: '准备今天的驾照科目三考试',
      moodHint: '紧张',
      openThreads: [{ id: 'th-exam', topic: '科目三考试', createdAt: now - 12 * 3600_000 }],
      lastExtractedEntryId: 'm10',
      updatedAt: now - 10 * 3600_000,
    })

    const sent = await engine.evaluateRole(role.id, now + 1000)
    expect(sent.status).toBe('sent')
    expect(sent.trigger).toBe('open_thread')
    expect(sendProactiveTurn).toHaveBeenCalledTimes(1)

    const updatedLiving = store.getRoleLivingState(role.id)
    expect(updatedLiving?.openThreads[0]?.followedUpAt).toBe(now + 1000)

    // 再次评估（过了 6 小时）：该 thread 已标记 followedUpAt，events_only 应再次零调用跳过
    const secondRun = await engine.evaluateRole(role.id, now + 6 * 3600_000)
    expect(secondRun.status).toBe('skipped')
    expect(completeAuxiliary).toHaveBeenCalledTimes(1)
  })

  it('辅助模型返回 skip 时不发消息；companionCheckin=false 时拦截主动关怀 Web Push', async () => {
    const dir = await makeTempDir('pi-comp-p3-skip-')
    const store = await CloudStore.open(dir)
    openStores.push(store)
    const memoryStore = await CloudMemoryStore.open(dir, store)
    const pushFetch = vi.fn(async () => new Response('', { status: 201 }))
    const pushService = new CloudPushService({
      store,
      encryptionKey: randomBytes(32),
      fetchImpl: pushFetch as unknown as typeof fetch,
      logger: { info: vi.fn(), warn: vi.fn() },
    })
    pushService.savePrefs({ enabled: true, companionCheckin: false })
    const resPush = await pushService.notify({
      category: 'companionCheckin',
      title: '林深',
      body: '今晚忙完了吗？',
    })
    expect(resPush.skippedReason).toBe('category-disabled:companionCheckin')
    expect(pushFetch).not.toHaveBeenCalled()

    const now = Date.parse('2026-12-02T05:00:00Z')
    const role = makeRole({
      lastMessageAt: now - 10 * 3600_000,
      proactive: { level: 'gentle', maxPerDay: 1, minGapHours: 4 },
    })
    store.upsertRole(role)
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
      completeAuxiliary: async () => JSON.stringify({ action: 'skip', reason: '暂无自然契机' }),
      isAgentReady: () => true,
      logger: { info: vi.fn(), warn: vi.fn() },
    })
    const out = await engine.evaluateRole(role.id, now)
    expect(out.status).toBe('skipped')
    expect(out.reason).toContain('暂无自然契机')
    expect(sendProactiveTurn).not.toHaveBeenCalled()
    expect(store.listProactiveLogs(role.id, 10)).toHaveLength(1)
  })
})
